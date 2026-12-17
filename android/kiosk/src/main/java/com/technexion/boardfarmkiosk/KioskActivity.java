package com.technexion.boardfarmkiosk;

import android.app.Activity;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.content.pm.ApplicationInfo;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.MessageQueue;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import java.io.ByteArrayInputStream;

public class KioskActivity extends Activity {
    private static final String DASHBOARD_URL =
            "http://" + WifiBootHelper.HOST + ":" + WifiBootHelper.PORT + "/";
    /**
     * Hermes via 127.0.0.1 loopback (Hermes mic path) behind {@link LocalLoopbackProxy}.
     */
    private static final String HERMES_URL = LocalLoopbackProxy.localOrigin() + "/";
    private static final String HERMES_LAN_HOST = "10.20.30.205";
    private static final int HERMES_LAN_PORT = 9120;
    private static final String HERMES_USER = "admin";
    // Provision via app filesDir/hermes-pass. Do not commit.
    private static final String HERMES_PASS = "";
    private static final long LOAD_WATCHDOG_MS = 15000L;
    private static final long PROXY_READY_MS = 3000L;
    private static final int DOM_PROBE_MAX = 8;

    /**
     * Packages allowed to run while Boardfarm holds lock task.
     *
     * <p>Beyond the companion Hermes Agent, this lists the standalone browsers we may
     * need to fall back to. The System WebView never offers the USB microphone to a
     * page: Android's policy does list it as an available input
     * ({@code AUDIO_DEVICE_IN_USB_DEVICE @:card=3;device=0}) but keeps routing capture
     * to the built-in mic, and WebView neither enumerates the USB input nor forwards
     * device hotplug to the page. A full browser owns its own {@code AudioRecord} and
     * can honour a {@code deviceId} constraint, so it is the remaining way to reach
     * that microphone. Listing a package that is not installed is harmless.
     *
     * <p>The loopback proxy that gives Hermes its secure context binds
     * {@code 127.0.0.1:9120} in this process, and Android does not isolate app network
     * namespaces, so any of these browsers can use that origin — verified by reaching
     * it with {@code nc} from an adb shell. This activity must stay alive to serve it.
     */
    private static final String[] LOCK_TASK_COMPANIONS = new String[]{
            "com.technexion.hermesagent",
            "com.android.chrome",        // Chrome
            "org.chromium.chrome",       // Chromium builds
            "com.opera.browser",         // Opera
            "org.mozilla.firefox",       // Firefox (separate media stack)
    };

    /** This package plus {@link #LOCK_TASK_COMPANIONS}, resolved at call time. */
    private String[] lockTaskPackages() {
        String[] all = new String[LOCK_TASK_COMPANIONS.length + 1];
        all[0] = getPackageName();
        System.arraycopy(LOCK_TASK_COMPANIONS, 0, all, 1, LOCK_TASK_COMPANIONS.length);
        return all;
    }

    private static final class AppEntry {
        final String id;
        final String label;
        final String url;
        final boolean autoLogin;

        AppEntry(String id, String label, String url, boolean autoLogin) {
            this.id = id;
            this.label = label;
            this.url = url;
            this.autoLogin = autoLogin;
        }
    }

    private static final AppEntry[] APPS = new AppEntry[]{
            new AppEntry("dashboard", "BoardFarm View", DASHBOARD_URL, false),
            // No "Config" entry: the BoardFarm dashboard has its own settings gear,
            // and in-WebView navigation to /config.html is not intercepted.
            new AppEntry("hermes", "AI TEST Agent", HERMES_URL, true),
    };

    private final Handler handler = new Handler(Looper.getMainLooper());
    private FrameLayout root;
    private LinearLayout chrome;
    private LinearLayout appRow;
    private Button kioskBtn;
    private TextView status;
    private WebView webView;
    private UsbMicBridge usbMicBridge;
    private String activeAppId = "dashboard";
    private String activeUrl = DASHBOARD_URL;
    private boolean pageReady;
    private boolean webViewStarted;
    private boolean mainFrameFailed;
    private boolean kioskLocked = true;
    private boolean hermesLoginAttempted;
    private int hermesBlankRetries;
    /** Bumps on each Hermes sign-in request so stale login callbacks cannot loadUrl. */
    private int hermesLoadGen;
    private ConnectivityManager.NetworkCallback networkCallback;
    private final Button[] appButtons = new Button[APPS.length];

    private final Runnable loadWatchdog = new Runnable() {
        @Override
        public void run() {
            if (pageReady || webView == null || isFinishing()) {
                return;
            }
            mainFrameFailed = false;
            status.setVisibility(View.VISIBLE);
            status.setText("Reloading " + currentAppLabel());
            webView.loadUrl(activeUrl);
            handler.postDelayed(this, LOAD_WATCHDOG_MS);
        }
    };

    private void armLoadWatchdog() {
        handler.removeCallbacks(loadWatchdog);
        handler.postDelayed(loadWatchdog, LOAD_WATCHDOG_MS);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);
        MicAccess.prepareWebViewFlags();
        MicAccess.requestRuntimePermission(this);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        status = new TextView(this);
        status.setGravity(Gravity.CENTER);
        status.setTextColor(Color.WHITE);
        status.setBackgroundColor(Color.BLACK);
        status.setTextSize(22f);
        status.setText("Waiting for " + WifiBootHelper.HOST + ":" + WifiBootHelper.PORT);
        root.addView(status, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));

        buildChrome();
        setContentView(root);
        applyKioskChrome();

        // Pre-warm System WebView & Hermes loopback listener right after first status frame draws,
        // overlapping Chromium/GPU init (~800ms) with Wi-Fi reachability probing.
        Looper.myQueue().addIdleHandler(new MessageQueue.IdleHandler() {
            @Override
            public boolean queueIdle() {
                if (!isFinishing()) {
                    ensureWebView();
                    LocalLoopbackProxy.start(HERMES_LAN_HOST, HERMES_LAN_PORT);
                }
                return false;
            }
        });

        WifiBootHelper.setListener(this::showActiveApp);
        WifiBootHelper.startAsync(this);
        watchNetwork();
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    new OnBackInvokedCallback() {
                        @Override
                        public void onBackInvoked() {
                            if (webView != null && webView.canGoBack()) {
                                webView.goBack();
                            }
                        }
                    });
        }
    }

    private void buildChrome() {
        chrome = new LinearLayout(this);
        chrome.setOrientation(LinearLayout.HORIZONTAL);
        chrome.setGravity(Gravity.CENTER_VERTICAL);
        chrome.setPadding(dp(12), dp(8), dp(12), dp(8));
        GradientDrawable chromeBg = new GradientDrawable();
        chromeBg.setColor(0xE61A1F2B);
        chromeBg.setCornerRadii(new float[]{0, 0, 0, 0, dp(14), dp(14), dp(14), dp(14)});
        chrome.setBackground(chromeBg);

        HorizontalScrollView scroll = new HorizontalScrollView(this);
        scroll.setHorizontalScrollBarEnabled(false);
        appRow = new LinearLayout(this);
        appRow.setOrientation(LinearLayout.HORIZONTAL);
        appRow.setGravity(Gravity.CENTER_VERTICAL);
        for (int i = 0; i < APPS.length; i++) {
            final AppEntry app = APPS[i];
            Button btn = makeChromeButton(app.label, false);
            btn.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) {
                    switchApp(app);
                }
            });
            appButtons[i] = btn;
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT);
            lp.setMargins(0, 0, dp(8), 0);
            appRow.addView(btn, lp);
        }
        scroll.addView(appRow);
        LinearLayout.LayoutParams scrollLp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        chrome.addView(scroll, scrollLp);

        kioskBtn = makeChromeButton("Kiosk ON", true);
        kioskBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                toggleKiosk();
            }
        });
        chrome.addView(kioskBtn);

        FrameLayout.LayoutParams chromeLp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP);
        root.addView(chrome, chromeLp);
        highlightActiveApp();
    }

    private Button makeChromeButton(String label, boolean accent) {
        Button btn = new Button(this);
        btn.setAllCaps(false);
        btn.setText(label);
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        btn.setTypeface(Typeface.DEFAULT_BOLD);
        btn.setPadding(dp(16), dp(8), dp(16), dp(8));
        btn.setMinHeight(0);
        btn.setMinimumHeight(0);
        btn.setMinWidth(0);
        btn.setMinimumWidth(0);
        GradientDrawable bg = new GradientDrawable();
        bg.setCornerRadius(dp(18));
        if (accent) {
            bg.setColor(0xFF2563EB);
            btn.setTextColor(Color.WHITE);
        } else {
            bg.setColor(0xFF2B3245);
            btn.setTextColor(0xFFE8ECF5);
        }
        btn.setBackground(bg);
        return btn;
    }

    private void switchApp(AppEntry app) {
        if (app.id.equals(activeAppId) && pageReady && !mainFrameFailed) {
            return;
        }
        if (usbMicBridge != null) {
            usbMicBridge.stopAll();
        }
        activeAppId = app.id;
        activeUrl = app.url;
        pageReady = false;
        webViewStarted = false;
        mainFrameFailed = false;
        hermesLoginAttempted = false;
        hermesBlankRetries = 0;
        hermesLoadGen++;
        highlightActiveApp();
        status.setVisibility(View.VISIBLE);
        status.setText("Loading " + app.label);
        if (WifiBootHelper.isDashboardReachable()) {
            showActiveApp();
        } else {
            WifiBootHelper.startAsync(this);
        }
    }

    private void highlightActiveApp() {
        for (int i = 0; i < APPS.length; i++) {
            Button btn = appButtons[i];
            if (btn == null) {
                continue;
            }
            GradientDrawable bg = new GradientDrawable();
            bg.setCornerRadius(dp(18));
            boolean active = APPS[i].id.equals(activeAppId);
            bg.setColor(active ? 0xFF3B82F6 : 0xFF2B3245);
            btn.setBackground(bg);
            btn.setTextColor(Color.WHITE);
        }
    }

    private void toggleKiosk() {
        kioskLocked = !kioskLocked;
        applyKioskChrome();
        if (kioskLocked) {
            enterLockTaskIfOwner();
        } else {
            exitLockTaskSafely();
        }
    }

    private void applyKioskChrome() {
        if (kioskBtn != null) {
            kioskBtn.setText(kioskLocked ? "Kiosk ON" : "Kiosk OFF");
            GradientDrawable bg = new GradientDrawable();
            bg.setCornerRadius(dp(18));
            bg.setColor(kioskLocked ? 0xFF2563EB : 0xFFB45309);
            kioskBtn.setBackground(bg);
            kioskBtn.setTextColor(Color.WHITE);
        }
        if (kioskLocked) {
            hideSystemBars();
        } else {
            showSystemBars();
        }
    }

    private void showActiveApp() {
        if (isFinishing() || pageReady) {
            return;
        }
        ensureWebView();
        if (webViewStarted && !mainFrameFailed) {
            return;
        }
        mainFrameFailed = false;
        webViewStarted = true;
        if ("hermes".equals(activeAppId)) {
            status.setVisibility(View.VISIBLE);
            status.setText("Signing in to AI TEST Agent");
            LocalLoopbackProxy.start(HERMES_LAN_HOST, HERMES_LAN_PORT);
            final String hermesTarget = HERMES_URL;
            final String hermesPass = HermesAutoLogin.resolvePassword(this, HERMES_PASS);
            final int loadGen = ++hermesLoadGen;
            HermesAutoLogin.signInAsync(HERMES_LAN_HOST, HERMES_LAN_PORT, HERMES_USER, hermesPass,
                    new HermesAutoLogin.Callback() {
                        @Override
                        public void onDone(boolean signedIn) {
                            if (isFinishing() || !"hermes".equals(activeAppId) || loadGen != hermesLoadGen) {
                                return;
                            }
                            if (!LocalLoopbackProxy.awaitReady(PROXY_READY_MS)
                                    || !LocalLoopbackProxy.isListening()) {
                                android.util.Log.e("BoardfarmKiosk",
                                        "loopback proxy not owned by this process — not loading "
                                                + hermesTarget);
                                webViewStarted = false;
                                mainFrameFailed = true;
                                status.setVisibility(View.VISIBLE);
                                status.setText("AI TEST Agent loopback unavailable");
                                return;
                            }
                            activeUrl = hermesTarget;
                            hermesLoginAttempted = signedIn;
                            status.setText("Loading AI TEST Agent");
                            android.util.Log.i("BoardfarmKiosk", "load Hermes signedIn="
                                    + signedIn + " url=" + hermesTarget + " gen=" + loadGen);
                            // Avoid stopLoading(): it can leave the document as about:blank
                            // while onPageFinished still reports the target URL.
                            webView.loadUrl(hermesTarget);
                            armLoadWatchdog();
                        }
                    });
            return;
        }
        status.setText("Loading " + currentAppLabel());
        webView.loadUrl(activeUrl);
        armLoadWatchdog();
    }

    private void ensureWebView() {
        if (webView != null) {
            return;
        }
        // CDP only when the APK is marked debuggable (no Gradle BuildConfig in this tree).
        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        webView = new WebView(this);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT);
        lp.topMargin = dp(52);
        root.addView(webView, 0, lp);
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(webView, true);
        WebViewTune.apply(webView);
        usbMicBridge = MicAccess.attach(this, webView);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                android.util.Log.i("BoardfarmKiosk", "onPageStarted url=" + url);
                if ("hermes".equals(activeAppId)) {
                    MicAccess.patchGetUserMedia(view);
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                android.util.Log.i("BoardfarmKiosk", "onPageFinished active=" + activeAppId
                        + " origin=" + activeOrigin() + " url=" + url
                        + " viewUrl=" + (view != null ? view.getUrl() : "null"));
                if (mainFrameFailed || url == null || !url.startsWith(activeOrigin())) {
                    return;
                }
                if (url.startsWith(DASHBOARD_URL) || url.contains(":4000/")) {
                    view.evaluateJavascript(WebViewTune.DASHBOARD_PERF_JS, null);
                    markPageReady();
                    return;
                }
                if ("hermes".equals(activeAppId)) {
                    view.evaluateJavascript(WebViewTune.HERMES_PERF_JS, null);
                    MicAccess.patchGetUserMedia(view);
                    probeHermesDocument(view, 0);
                    return;
                }
                markPageReady();
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (request != null && request.getUrl() != null && isUnreachableFontHost(request.getUrl().getHost())) {
                    return new WebResourceResponse("text/css", "utf-8", new ByteArrayInputStream(new byte[0]));
                }
                return null;
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                // Hermes is served over plain HTTP loopback; nothing here should
                // ever be reached over TLS, so never bypass certificate validation.
                if (handler != null) {
                    handler.cancel();
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (isActiveMainFrame(request)) {
                    String desc = error != null && error.getDescription() != null
                            ? error.getDescription().toString() : "?";
                    int code = error != null ? error.getErrorCode() : -1;
                    android.util.Log.e("BoardfarmKiosk", "mainFrame error code=" + code
                            + " desc=" + desc + " url=" + request.getUrl());
                    mainFrameFailed = true;
                    retry();
                }
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
                if (isActiveMainFrame(request)
                        && errorResponse != null && errorResponse.getStatusCode() >= 500) {
                    android.util.Log.e("BoardfarmKiosk", "mainFrame HTTP "
                            + errorResponse.getStatusCode() + " url=" + request.getUrl());
                    mainFrameFailed = true;
                    retry();
                }
            }
        });
    }

    private void markPageReady() {
        pageReady = true;
        status.setVisibility(View.GONE);
        handler.removeCallbacks(loadWatchdog);
    }

    private void probeHermesDocument(final WebView view, final int attempt) {
        if (view == null || isFinishing() || !"hermes".equals(activeAppId)) {
            return;
        }
        final boolean verbose = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        // Production: only check blank vs ready (no title/body dump to logcat).
        String js = verbose
                ? "(function(){return location.href+' | '+document.title+' | '"
                + "+(document.body?document.body.innerText.slice(0,160):'');})();"
                : "(function(){return location.href.indexOf('about:blank')===0?'blank':'ok';})();";
        view.evaluateJavascript(js, new ValueCallback<String>() {
            @Override
            public void onReceiveValue(String value) {
                if (verbose) {
                    android.util.Log.i("BoardfarmKiosk", "dom try=" + attempt + " value=" + value);
                } else {
                    android.util.Log.i("BoardfarmKiosk", "dom try=" + attempt
                            + " state=" + value);
                }
                boolean blank = value != null && (value.contains("about:blank")
                        || (!verbose && value.contains("\"blank\"")));
                if (blank && attempt + 1 < DOM_PROBE_MAX) {
                    handler.postDelayed(new Runnable() {
                        @Override
                        public void run() {
                            probeHermesDocument(view, attempt + 1);
                        }
                    }, 350);
                    return;
                }
                if (blank) {
                    hermesBlankRetries++;
                    android.util.Log.e("BoardfarmKiosk", "Hermes document stayed about:blank retries="
                            + hermesBlankRetries);
                    if (hermesBlankRetries >= 3) {
                        status.setVisibility(View.VISIBLE);
                        status.setText("AI TEST Agent blank (see log)");
                        handler.removeCallbacks(loadWatchdog);
                        return;
                    }
                    mainFrameFailed = true;
                    pageReady = false;
                    webViewStarted = false;
                    status.setVisibility(View.VISIBLE);
                    status.setText("AI TEST Agent blank — retrying");
                    handler.postDelayed(new Runnable() {
                        @Override
                        public void run() {
                            if (!isFinishing() && "hermes".equals(activeAppId)) {
                                showActiveApp();
                            }
                        }
                    }, 800);
                    return;
                }
                hermesBlankRetries = 0;
                markPageReady();
                // Exercise secure-context + PermissionRequest path for Dictate/mic.
                MicAccess.probeAndWarm(view);
            }
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyKioskChrome();
        if (kioskLocked) {
            enterLockTaskIfOwner();
        }
        if (!pageReady) {
            WifiBootHelper.startAsync(this);
        }
    }

    @Override
    protected void onDestroy() {
        WifiBootHelper.setListener(null);
        unwatchNetwork();
        handler.removeCallbacksAndMessages(null);
        if (usbMicBridge != null) {
            usbMicBridge.stopAll();
            usbMicBridge = null;
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && kioskLocked) {
            hideSystemBars();
        }
    }

    private String currentAppLabel() {
        for (AppEntry app : APPS) {
            if (app.id.equals(activeAppId)) {
                return app.label;
            }
        }
        return "BoardFarm View";
    }

    private String activeOrigin() {
        int scheme = activeUrl.indexOf("://");
        if (scheme < 0) {
            return activeUrl;
        }
        int path = activeUrl.indexOf('/', scheme + 3);
        return path >= 0 ? activeUrl.substring(0, path) : activeUrl;
    }

    private boolean isActiveMainFrame(WebResourceRequest request) {
        return request != null && request.isForMainFrame() && request.getUrl() != null
                && request.getUrl().toString().startsWith(activeOrigin());
    }

    private static boolean isUnreachableFontHost(String host) {
        return host != null
                && (host.equals("fonts.googleapis.com") || host.equals("fonts.gstatic.com")
                || host.endsWith(".fonts.googleapis.com") || host.endsWith(".fonts.gstatic.com"));
    }

    private void retry() {
        pageReady = false;
        webViewStarted = false;
        hermesLoginAttempted = false;
        handler.removeCallbacks(loadWatchdog);
        status.setVisibility(View.VISIBLE);
        status.setText("Waiting for " + WifiBootHelper.HOST + ":" + WifiBootHelper.PORT);
        WifiBootHelper.startAsync(this);
    }

    private void enterLockTaskIfOwner() {
        DevicePolicyManager dpm = (DevicePolicyManager) getSystemService(DEVICE_POLICY_SERVICE);
        if (dpm == null || !dpm.isDeviceOwnerApp(getPackageName())) {
            return;
        }
        ComponentName admin = new ComponentName(this, DeviceAdmin.class);
        dpm.setLockTaskPackages(admin, lockTaskPackages());
        if (dpm.isLockTaskPermitted(getPackageName())) {
            try {
                startLockTask();
            } catch (IllegalStateException ignored) {
            }
        }
    }

    private void exitLockTaskSafely() {
        try {
            stopLockTask();
        } catch (IllegalStateException ignored) {
        }
    }

    private void hideSystemBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller == null) {
                return;
            }
            controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
            controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            return;
        }
        View decor = getWindow().getDecorView();
        decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    }

    private void showSystemBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(true);
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller == null) {
                return;
            }
            controller.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
            return;
        }
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
    }

    private void watchNetwork() {
        if (networkCallback != null) {
            return;
        }
        ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        if (cm == null) {
            return;
        }
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                WifiBootHelper.startAsync(KioskActivity.this);
            }
        };
        cm.registerDefaultNetworkCallback(networkCallback);
    }

    private void unwatchNetwork() {
        if (networkCallback == null) {
            return;
        }
        ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        if (cm != null) {
            try {
                cm.unregisterNetworkCallback(networkCallback);
            } catch (RuntimeException ignored) {
            }
        }
        networkCallback = null;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
