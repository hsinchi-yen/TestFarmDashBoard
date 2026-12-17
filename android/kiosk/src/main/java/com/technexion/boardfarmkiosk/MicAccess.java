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
     * Bridges {@code navigator.mediaDevices.getUserMedia} and {@code enumerateDevices}
     * to native {@link UsbMicBridge} ({@code window.__bfUsbMic}) whenever a USB microphone
     * is attached.
     *
     * <p>Supports both single-stream Dictate and dual-stream Voice Chat (main stream +
     * barge-in probe stream) via a ref-counted shared Web Audio fan-out node and a 300ms
     * teardown grace window so back-to-back permission probes reuse the open USB capture.
     */
    static final String PATCH_GUM_JS =
            "(function(){"
                    + "try{"
                    + "var md=navigator.mediaDevices;"
                    + "if(!md||!md.getUserMedia||md.__bfMicPatched){return 'skip';}"
                    + "md.__bfMicPatched=true;"
                    + "var orig=md.getUserMedia.bind(md);"
                    + "if(md.enumerateDevices&&!md.__bfEnumPatched){"
                    + "md.__bfEnumPatched=true;"
                    + "var origEnum=md.enumerateDevices.bind(md);"
                    + "md.enumerateDevices=function(){"
                    + "return origEnum().then(function(list){"
                    + "var br=window.__bfUsbMic;"
                    + "if(br&&br.hasUsbMic()){"
                    + "var lbl=br.getUsbMicLabel()||'USB Microphone';"
                    + "var item={deviceId:'usb-mic',kind:'audioinput',label:lbl,groupId:'usb-mic',"
                    + "toJSON:function(){return {deviceId:'usb-mic',kind:'audioinput',label:lbl,groupId:'usb-mic'};}};"
                    + "var out=[item];"
                    + "for(var i=0;i<list.length;i++){if(list[i].kind!=='audioinput'){out.push(list[i]);}}"
                    + "return out;"
                    + "}"
                    + "return list;"
                    + "});"
                    + "};"
                    + "}"
                    + "var nextSid=1;"
                    + "var shared=null;"
                    + "window.__bfUsbMicPush=function(sid,b64){"
                    + "var st=shared;if(!st||st.sid!==sid){return;}"
                    + "var bin=atob(b64);var n=bin.length>>1;"
                    + "var buf=st.buf,cap=st.cap,w=st.w,r=st.r;"
                    + "for(var i=0;i<n;i++){"
                    + "var lo=bin.charCodeAt(i*2),hi=bin.charCodeAt(i*2+1);"
                    + "var v=(hi<<8)|lo;if(v>=32768)v-=65536;"
                    + "buf[w]=v/32768.0;"
                    + "w=(w+1)%cap;"
                    + "if(w===r){r=(r+1)%cap;}"
                    + "}"
                    + "st.w=w;st.r=r;"
                    + "};"
                    + "function ensureShared(br){"
                    + "if(shared){"
                    + "if(shared.graceTimer){clearTimeout(shared.graceTimer);shared.graceTimer=null;}"
                    + "if(shared.refs===0){shared.r=shared.w;}"
                    + "if(shared.ctx&&shared.ctx.state==='suspended'&&shared.ctx.resume){try{shared.ctx.resume();}catch(e){}}"
                    + "return shared;"
                    + "}"
                    + "var sid=nextSid++;"
                    + "var sr=br.startCapture(sid);"
                    + "if(!(sr>0)){return null;}"
                    + "var AC=window.AudioContext||window.webkitAudioContext;"
                    + "var ctx;try{ctx=new AC({sampleRate:sr});}catch(e){ctx=new AC();}"
                    + "if(ctx.state==='suspended'&&ctx.resume){try{ctx.resume();}catch(e){}}"
                    + "var cap=sr*2;"
                    + "var st={sid:sid,sr:sr,ctx:ctx,buf:new Float32Array(cap),cap:cap,r:0,w:0,refs:0,graceTimer:null,proc:null,fanout:null};"
                    + "var proc=ctx.createScriptProcessor(2048,1,1);"
                    + "proc.onaudioprocess=function(ev){"
                    + "var out=ev.outputBuffer.getChannelData(0);"
                    + "var buf=st.buf,cap=st.cap,r=st.r,w=st.w;"
                    + "for(var i=0;i<out.length;i++){"
                    + "if(r!==w){out[i]=buf[r];r=(r+1)%cap;}else{out[i]=0;}"
                    + "}"
                    + "st.r=r;"
                    + "};"
                    + "var fanout=ctx.createGain();fanout.gain.value=1.0;"
                    + "proc.connect(fanout);"
                    + "st.proc=proc;st.fanout=fanout;"
                    + "shared=st;"
                    + "return st;"
                    + "}"
                    + "function releaseOne(st,br){"
                    + "st.refs=Math.max(0,st.refs-1);"
                    + "if(st.refs>0){return;}"
                    + "if(st.graceTimer){clearTimeout(st.graceTimer);}"
                    + "st.graceTimer=setTimeout(function(){"
                    + "if(st.refs>0){return;}"
                    + "if(shared===st){shared=null;}"
                    + "try{br.stopCapture(st.sid);}catch(e){}"
                    + "try{st.proc.disconnect();}catch(e){}"
                    + "try{st.fanout.disconnect();}catch(e){}"
                    + "try{st.ctx.close();}catch(e){}"
                    + "},300);"
                    + "}"
                    + "md.getUserMedia=function(constraints){"
                    + "try{"
                    + "var wantAudio=constraints&&(constraints.audio===true||typeof constraints.audio==='object');"
                    + "var wantVideo=constraints&&!!constraints.video;"
                    + "var br=window.__bfUsbMic;"
                    + "if(wantAudio&&!wantVideo&&br&&br.hasUsbMic()){"
                    + "var st=ensureShared(br);"
                    + "if(st){"
                    + "st.refs++;"
                    + "var dest=st.ctx.createMediaStreamDestination();"
                    + "st.fanout.connect(dest);"
                    + "var stream=dest.stream;"
                    + "var reqA=(typeof constraints.audio==='object'&&constraints.audio)?constraints.audio:{};"
                    + "var ecVal=(typeof reqA.echoCancellation==='boolean')?reqA.echoCancellation:true;"
                    + "var nsVal=(typeof reqA.noiseSuppression==='boolean')?reqA.noiseSuppression:true;"
                    + "var agcVal=(typeof reqA.autoGainControl==='boolean')?reqA.autoGainControl:true;"
                    + "var stopped=false;"
                    + "var cleanup=function(){"
                    + "if(stopped){return;}stopped=true;"
                    + "try{st.fanout.disconnect(dest);}catch(e){}"
                    + "releaseOne(st,br);"
                    + "};"
                    + "stream.getAudioTracks().forEach(function(tr){"
                    + "var origStop=tr.stop.bind(tr);"
                    + "var origSettings=tr.getSettings?tr.getSettings.bind(tr):function(){return {};};"
                    + "tr.getSettings=function(){"
                    + "var base={};try{base=Object.assign({},origSettings());}catch(e){}"
                    + "base.deviceId='usb-mic';base.groupId='usb-mic';base.channelCount=1;base.sampleRate=st.sr;"
                    + "base.echoCancellation=ecVal;base.noiseSuppression=nsVal;base.autoGainControl=agcVal;"
                    + "return base;"
                    + "};"
                    + "tr.stop=function(){cleanup();try{origStop();}catch(e){}};"
                    + "});"
                    + "console.log('BoardfarmUsbMic stream ready sid='+st.sid+' refs='+st.refs+' ec='+ecVal);"
                    + "return Promise.resolve(stream);"
                    + "}"
                    + "}"
                    + "}catch(e){console.log('BoardfarmUsbMic fallback '+e);}"
                    + "return orig(constraints);"
                    + "};"
                    + "return 'patched';"
                    + "}catch(e){return 'patch-err:'+e;}"
                    + "})();";

    /**
     * Logs secure-context / mediaDevices state, then briefly warms getUserMedia so
     * the USB mic bridge (or WebView permission path) is verified on Hermes load.
     */
    static final String PROBE_AND_WARM_JS =
            "(function(){"
                    + "try{"
                    + "var info={"
                    + "href:location.href,"
                    + "secure:!!window.isSecureContext,"
                    + "md:!!(navigator.mediaDevices&&navigator.mediaDevices.getUserMedia),"
                    + "mr:(typeof MediaRecorder),"
                    + "usbBridge:!!(window.__bfUsbMic&&window.__bfUsbMic.hasUsbMic()),"
                    + "patched:!!(navigator.mediaDevices&&navigator.mediaDevices.__bfMicPatched)"
                    + "};"
                    + "console.log('BoardfarmMicProbe '+JSON.stringify(info));"
                    + "if(!info.md){return 'no-mediadevices '+JSON.stringify(info);}"
                    + "navigator.mediaDevices.getUserMedia({audio:true,video:false})"
                    + ".then(function(s){"
                    + "setTimeout(function(){"
                    + "try{s.getTracks().forEach(function(t){t.stop();});}catch(e){}"
                    + "console.log('BoardfarmMicProbe gUM ok');"
                    + "},450);"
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

    static UsbMicBridge attach(Activity activity, WebView webView) {
        webView.setWebChromeClient(chromeClient(activity));
        webView.getSettings().setMediaPlaybackRequiresUserGesture(false);
        UsbMicBridge bridge = new UsbMicBridge(activity, webView);
        webView.addJavascriptInterface(bridge, "__bfUsbMic");
        return bridge;
    }

    /** Patch getUserMedia in the current document to disable AEC/NS/AGC (USB mic routing). */
    static void patchGetUserMedia(WebView webView) {
        if (webView == null) {
            return;
        }
        webView.evaluateJavascript(PATCH_GUM_JS, new ValueCallback<String>() {
            @Override
            public void onReceiveValue(String value) {
                Log.i(TAG, "patchGetUserMedia=" + value);
            }
        });
    }

    /** After Hermes SPA is interactive: patch getUserMedia, log secure-context state, and warm. */
    static void probeAndWarm(WebView webView) {
        if (webView == null) {
            return;
        }
        patchGetUserMedia(webView);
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
