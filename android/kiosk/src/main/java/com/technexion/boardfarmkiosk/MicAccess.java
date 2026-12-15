package com.technexion.boardfarmkiosk;

import android.Manifest;
import android.app.Activity;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.pm.PackageManager;
import android.os.Build;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebView;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Lets the Boardfarm WebView use the Hermes page microphone over HTTP LAN origins.
 */
final class MicAccess {
    private static final String[] ORIGINS = new String[]{
            "http://10.20.30.205:9120",
            "http://10.88.95.1:9120",
    };
    private static final int REQ_MIC = 4401;

    private MicAccess() {
    }

    static void prepareWebViewFlags() {
        StringBuilder flag = new StringBuilder("_ --unsafely-treat-insecure-origin-as-secure=");
        for (int i = 0; i < ORIGINS.length; i++) {
            if (i > 0) {
                flag.append(',');
            }
            flag.append(ORIGINS[i]);
        }
        writeFlagFile(new File("/data/local/tmp/webview-command-line"), flag.toString());
        writeFlagFile(new File("/data/local/chrome-command-line"), flag.toString());
    }

    private static void writeFlagFile(File file, String content) {
        try {
            FileOutputStream out = new FileOutputStream(file);
            try {
                out.write(content.getBytes(StandardCharsets.UTF_8));
            } finally {
                out.close();
            }
        } catch (Exception ignored) {
        }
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
            } catch (RuntimeException ignored) {
            }
        }
        if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED) {
            return;
        }
        activity.requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
    }

    static WebChromeClient chromeClient() {
        return new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                if (request == null) {
                    return;
                }
                try {
                    String[] resources = request.getResources();
                    if (resources == null || resources.length == 0) {
                        request.deny();
                        return;
                    }
                    boolean wantsAudio = false;
                    for (String resource : resources) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) {
                            wantsAudio = true;
                            break;
                        }
                    }
                    if (wantsAudio) {
                        request.grant(resources);
                    } else {
                        request.deny();
                    }
                } catch (Exception e) {
                    try {
                        request.deny();
                    } catch (Exception ignored) {
                    }
                }
            }
        };
    }

    static void attach(WebView webView) {
        webView.setWebChromeClient(chromeClient());
        webView.getSettings().setMediaPlaybackRequiresUserGesture(false);
    }
}
