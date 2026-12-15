package com.technexion.boardfarmkiosk;

import android.Manifest;
import android.app.Activity;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.ConsoleMessage;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebView;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Lets the Boardfarm WebView use the Hermes page microphone over known lab HTTP origins.
 * Hermes gates Dictate on a secure context; {@code http://127.0.0.1} is the intended path.
 */
final class MicAccess {
    private static final String TAG = "BoardfarmMic";
    private static final String[] ORIGINS = new String[]{
            "http://127.0.0.1:9120",
            "http://10.20.30.205:9120",
            "http://10.88.95.1:9120",
    };
    private static final Set<String> ALLOWED = new HashSet<String>(Arrays.asList(ORIGINS));
    private static final int REQ_MIC = 4401;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    /**
     * Logs secure-context / mediaDevices state, then optionally warms getUserMedia so
     * {@link #onPermissionRequest} is exercised without a manual tap (kiosk verify).
     */
    static final String PROBE_AND_WARM_JS =
            "(function(){"
                    + "try{"
                    + "var info={"
                    + "href:location.href,"
                    + "secure:!!window.isSecureContext,"
                    + "md:!!(navigator.mediaDevices&&navigator.mediaDevices.getUserMedia),"
                    + "mr:(typeof MediaRecorder),"
                    + "perm:(navigator.permissions?'yes':'no')"
                    + "};"
                    + "console.log('BoardfarmMicProbe '+JSON.stringify(info));"
                    + "if(!info.md){return 'no-mediadevices '+JSON.stringify(info);}"
                    + "navigator.mediaDevices.getUserMedia({audio:true,video:false})"
                    + ".then(function(s){"
                    + "try{s.getTracks().forEach(function(t){t.stop();});}catch(e){}"
                    + "console.log('BoardfarmMicProbe gUM ok');"
                    + "})"
                    + ".catch(function(e){"
                    + "console.log('BoardfarmMicProbe gUM err '+(e&&e.name)+' '+(e&&e.message));"
                    + "});"
                    + "return 'warm-started '+JSON.stringify(info);"
                    + "}catch(e){return 'probe-err:'+e;}"
                    + "})();";

    private MicAccess() {
    }

    /**
     * Intentionally a no-op on the production mic path.
     * Hermes Dictate uses {@code http://127.0.0.1:9120}, which Chromium already treats as a
     * potentially trustworthy origin — no device-wide
     * {@code --unsafely-treat-insecure-origin-as-secure} flag file is required, and writing
     * world-readable command-line files under {@code /data/local/tmp} is avoided.
     */
    static void prepareWebViewFlags() {
        Log.i(TAG, "skip Chromium insecure-origin flag files (loopback is already trustworthy)");
    }

    static void requestRuntimePermission(Activity activity) {
        if (Build.VERSION.SDK_INT < 23) {
            return;
        }
        DevicePolicyManager dpm = (DevicePolicyManager) activity.getSystemService(Activity.DEVICE_POLICY_SERVICE);
        if (dpm != null && dpm.isDeviceOwnerApp(activity.getPackageName())) {
            try {
                ComponentName admin = new ComponentName(activity, DeviceAdmin.class);
                dpm.setPermissionGrantState(admin, activity.getPackageName(),
                        Manifest.permission.RECORD_AUDIO,
                        DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED);
            } catch (RuntimeException e) {
                Log.w(TAG, "DPM mic grant failed: " + e.getMessage());
            }
        }
        int state = activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO);
        Log.i(TAG, "RECORD_AUDIO granted=" + (state == PackageManager.PERMISSION_GRANTED));
        if (state == PackageManager.PERMISSION_GRANTED) {
            return;
        }
        activity.requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
    }

    static boolean hasRecordAudio(Activity activity) {
        return Build.VERSION.SDK_INT < 23
                || activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
    }

    static WebChromeClient chromeClient(final Activity activity) {
        return new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage consoleMessage) {
                // Verbose console→logcat only on debuggable builds (may include page content).
                if (consoleMessage != null
                        && (activity.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
                    Log.i("BoardfarmConsole", consoleMessage.messageLevel()
                            + " " + consoleMessage.sourceId() + ":" + consoleMessage.lineNumber()
                            + " " + consoleMessage.message());
                }
                return true;
            }

            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                if (request == null) {
                    return;
                }
                MAIN.post(new Runnable() {
                    @Override
                    public void run() {
                        handlePermissionRequest(activity, request);
                    }
                });
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                Log.w(TAG, "permission canceled"
                        + (request != null && request.getOrigin() != null
                        ? (" origin=" + request.getOrigin()) : ""));
            }
        };
    }

    private static void handlePermissionRequest(Activity activity, PermissionRequest request) {
        try {
            Uri origin = request.getOrigin();
            String originStr = origin == null ? null : origin.toString();
            if (originStr != null && originStr.endsWith("/")) {
                originStr = originStr.substring(0, originStr.length() - 1);
            }
            String[] resources = request.getResources();
            Log.i(TAG, "onPermissionRequest origin=" + originStr
                    + " resources=" + Arrays.toString(resources)
                    + " recordAudio=" + hasRecordAudio(activity));
            if (originStr == null || !ALLOWED.contains(originStr)) {
                Log.w(TAG, "deny: origin not allowlisted");
                request.deny();
                return;
            }
            if (!hasRecordAudio(activity)) {
                Log.w(TAG, "deny: RECORD_AUDIO not granted to app");
                request.deny();
                MicAccess.requestRuntimePermission(activity);
                return;
            }
            if (resources == null || resources.length == 0) {
                Log.w(TAG, "deny: empty resources");
                request.deny();
                return;
            }
            List<String> granted = new ArrayList<String>();
            for (String resource : resources) {
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) {
                    granted.add(resource);
                }
            }
            if (granted.isEmpty()) {
                Log.w(TAG, "deny: no AUDIO_CAPTURE in " + Arrays.toString(resources));
                request.deny();
            } else {
                Log.i(TAG, "grant AUDIO_CAPTURE for " + originStr);
                request.grant(granted.toArray(new String[granted.size()]));
            }
        } catch (Exception e) {
            Log.e(TAG, "permission handling failed", e);
            try {
                request.deny();
            } catch (Exception ignored) {
            }
        }
    }

    static void attach(Activity activity, WebView webView) {
        webView.setWebChromeClient(chromeClient(activity));
        webView.getSettings().setMediaPlaybackRequiresUserGesture(false);
    }

    /** After Hermes SPA is interactive: log secure-context state and warm getUserMedia. */
    static void probeAndWarm(WebView webView) {
        if (webView == null) {
            return;
        }
        webView.evaluateJavascript(PROBE_AND_WARM_JS, new ValueCallback<String>() {
            @Override
            public void onReceiveValue(String value) {
                // Minimal smoke tag for board verify; full payload only when debuggable.
                boolean verbose = webView.getContext() != null
                        && (webView.getContext().getApplicationInfo().flags
                        & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
                if (verbose) {
                    Log.i(TAG, "probe result=" + value);
                } else {
                    boolean ok = value != null && value.contains("warm-started");
                    Log.i(TAG, "probe " + (ok ? "ok" : "fail"));
                }
            }
        });
    }
}
