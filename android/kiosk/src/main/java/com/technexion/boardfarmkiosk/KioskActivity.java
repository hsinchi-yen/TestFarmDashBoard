package com.technexion.boardfarmkiosk;

import android.app.Activity;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.SslErrorHandler;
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
    private static final String CONFIG_URL =
            "http://" + WifiBootHelper.HOST + ":" + WifiBootHelper.PORT + "/config.html";
    /** Hermes via local HTTPS proxy so WebView mic (getUserMedia) is allowed. */
    private static final String HERMES_URL = LocalHttpsProxy.localOrigin() + "/";
    private static final String HERMES_USER = "admin";
    // Provision on the board; do not commit real passwords.
    private static final String HERMES_PASS = "";
    private static final long LOAD_WATCHDOG_MS = 15000L;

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
            new AppEntry("dashboard", "Dashboard", DASHBOARD_URL, false),
            new AppEntry("config", "Config", CONFIG_URL, false),
            new AppEntry("hermes", "Hermes", HERMES_URL, true),
    };

    private final Handler handler = new Handler(Looper.getMainLooper());
    private FrameLayout root;
    private LinearLayout chrome;
    private LinearLayout appRow;
    private Button kioskBtn;
    private TextView status;
    private WebView webView;
    private String activeAppId = "dashboard";
    private String activeUrl = DASHBOARD_URL;
    private boolean pageReady;
    private boolean webViewStarted;
    private boolean mainFrameFailed;
    private boolean kioskLocked = true;
    private boolean hermesLoginAttempted;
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
        // Do not start the local HTTPS proxy unless a secure-context path is needed;
        // keeping it off removes a permanent TLS accept loop on the panel SoC.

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

        WifiBootHelper.setListener(this::showActiveApp);
        WifiBootHelper.startAsync(this);
        watchNetwork();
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
        activeAppId = app.id;
        activeUrl = app.url;
        pageReady = false;
        webViewStarted = false;
        mainFrameFailed = false;
        hermesLoginAttempted = false;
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
            status.setText("Signing in to Hermes");
            HermesAutoLogin.signInAsync("10.20.30.205", 9120, HERMES_USER, HERMES_PASS,
                    new HermesAutoLogin.Callback() {
                        @Override
                        public void onDone(boolean signedIn) {
                            if (isFinishing()) {
                                return;
                            }
                            hermesLoginAttempted = signedIn;
                            status.setText("Loading Hermes");
                            // Prefer the LAN origin after cookies are seeded so the SPA renders.
                            webView.loadUrl("http://10.20.30.205:9120/");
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
        webView = new WebView(this);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT);
        lp.topMargin = dp(52);
        root.addView(webView, 0, lp);
        WebViewTune.apply(webView);
        MicAccess.attach(webView);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                if (mainFrameFailed || url == null || !url.startsWith(activeOrigin())) {
                    return;
                }
                maybeAutoLogin(view, url);
                if (url.startsWith(DASHBOARD_URL) || url.contains(":4000/")) {
                    view.evaluateJavascript(WebViewTune.DASHBOARD_PERF_JS, null);
                }
                pageReady = true;
                status.setVisibility(View.GONE);
                handler.removeCallbacks(loadWatchdog);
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
                // Local Hermes HTTPS proxy uses an embedded self-signed cert.
                if (handler != null) {
                    handler.proceed();
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (isActiveMainFrame(request)) {
                    mainFrameFailed = true;
                    view.stopLoading();
                    retry();
                }
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
                if (isActiveMainFrame(request)
                        && errorResponse != null && errorResponse.getStatusCode() >= 400) {
                    retry();
                }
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
        return "Dashboard";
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

    private void maybeAutoLogin(WebView view, String url) {
        if (hermesLoginAttempted || !"hermes".equals(activeAppId) || url == null) {
            return;
        }
        if (!(url.contains("/login")
                || url.endsWith(":9120/") || url.endsWith(":9120")
                || url.endsWith(":9443/") || url.endsWith(":9443")
                || (url.startsWith(LocalHttpsProxy.localOrigin()) && !url.contains("/#/")))) {
            return;
        }
        hermesLoginAttempted = true;
        String js = "(function(){"
                + "var u=document.querySelector('input[name=username]');"
                + "var p=document.querySelector('input[name=password]');"
                + "var f=document.querySelector('form.provider-form[data-provider=basic]');"
                + "if(!u||!p||!f){return 'no-form';}"
                + "u.value='" + HERMES_USER + "';"
                + "p.value='" + HERMES_PASS + "';"
                + "u.dispatchEvent(new Event('input',{bubbles:true}));"
                + "p.dispatchEvent(new Event('input',{bubbles:true}));"
                + "f.dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}));"
                + "return 'submitted';"
                + "})();";
        view.evaluateJavascript(js, null);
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
        // Allow the companion Hermes Agent APK to open while Boardfarm is locked.
        dpm.setLockTaskPackages(admin, new String[]{
                getPackageName(),
                "com.technexion.hermesagent"
        });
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
        getWindow().setDecorFitsSystemWindows(false);
        WindowInsetsController controller = getWindow().getInsetsController();
        if (controller == null) {
            return;
        }
        controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
        controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
    }

    private void showSystemBars() {
        getWindow().setDecorFitsSystemWindows(true);
        WindowInsetsController controller = getWindow().getInsetsController();
        if (controller == null) {
            return;
        }
        controller.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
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
