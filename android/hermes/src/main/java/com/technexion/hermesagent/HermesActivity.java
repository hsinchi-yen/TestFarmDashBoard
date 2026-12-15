package com.technexion.hermesagent;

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
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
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

public class HermesActivity extends Activity {
    /** Lab credentials supplied for the Hermes Agent portal. */
    private static final String LOGIN_USER = "admin";
    // Provision via app filesDir/hermes-pass (or root-only staging + su cat). Do not commit.
    private static final String LOGIN_PASS = "";
    private static final long LOAD_WATCHDOG_MS = 15000L;

    private static final class AppEntry {
        final String id;
        final String label;
        final String path;

        AppEntry(String id, String label, String path) {
            this.id = id;
            this.label = label;
            this.path = path;
        }
    }

    private static final AppEntry[] APPS = new AppEntry[]{
            new AppEntry("hermes", "Hermes", "/"),
            new AppEntry("login", "Login", "/login"),
    };

    private final Handler handler = new Handler(Looper.getMainLooper());
    private FrameLayout root;
    private LinearLayout chrome;
    private Button kioskBtn;
    private TextView status;
    private WebView webView;
    private String activeHost = HostReachHelper.LAN_HOST;
    private String activeAppId = "hermes";
    private String activePath = "/";
    private boolean pageReady;
    private boolean webViewStarted;
    private boolean mainFrameFailed;
    private boolean kioskLocked;
    private boolean loginAttempted;
    /** Bumps on each sign-in request so stale login callbacks cannot loadUrl. */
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
            webView.loadUrl(activeUrl());
            handler.postDelayed(this, LOAD_WATCHDOG_MS);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);
        MicAccess.prepareWebViewFlags();
        MicAccess.requestRuntimePermission(this);
        ProxyCaInstall.installIfOwner(this);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        status = new TextView(this);
        status.setGravity(Gravity.CENTER);
        status.setTextColor(Color.WHITE);
        status.setBackgroundColor(Color.BLACK);
        status.setTextSize(22f);
        status.setText("Waiting for Hermes " + HostReachHelper.LAN_HOST + ":" + HostReachHelper.PORT);
        root.addView(status, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));

        buildChrome();
        setContentView(root);
        applyKioskChrome();

        CookieManager.getInstance().setAcceptCookie(true);

        HostReachHelper.setListener(new HostReachHelper.ReadyListener() {
            @Override
            public void onHostReachable(String host) {
                activeHost = host;
                showActiveApp();
            }
        });
        HostReachHelper.startAsync(this);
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

    private String activeUrl() {
        // Load through the local HTTPS proxy so getUserMedia / Dictate work.
        return LocalLoopbackProxy.localOrigin() + activePath;
    }

    private String origin() {
        return LocalLoopbackProxy.localOrigin();
    }

    private String homeUrl() {
        return LocalLoopbackProxy.localOrigin() + "/";
    }

    private void buildChrome() {
        chrome = new LinearLayout(this);
        chrome.setOrientation(LinearLayout.HORIZONTAL);
        chrome.setGravity(Gravity.CENTER_VERTICAL);
        chrome.setPadding(dp(12), dp(8), dp(12), dp(8));
        GradientDrawable chromeBg = new GradientDrawable();
        chromeBg.setColor(0xE6170D02);
        chromeBg.setCornerRadii(new float[]{0, 0, 0, 0, dp(14), dp(14), dp(14), dp(14)});
        chrome.setBackground(chromeBg);

        HorizontalScrollView scroll = new HorizontalScrollView(this);
        scroll.setHorizontalScrollBarEnabled(false);
        LinearLayout appRow = new LinearLayout(this);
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
        chrome.addView(scroll, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

        Button reload = makeChromeButton("Reload", false);
        reload.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                loginAttempted = false;
                pageReady = false;
                webViewStarted = false;
                mainFrameFailed = false;
                if (HostReachHelper.isReachable()) {
                    showActiveApp();
                } else {
                    HostReachHelper.startAsync(HermesActivity.this);
                }
            }
        });
        LinearLayout.LayoutParams reloadLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        reloadLp.setMargins(0, 0, dp(8), 0);
        chrome.addView(reload, reloadLp);

        kioskBtn = makeChromeButton("Kiosk OFF", true);
        kioskBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                toggleKiosk();
            }
        });
        chrome.addView(kioskBtn);

        root.addView(chrome, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP));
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
        bg.setColor(accent ? 0xFFFFAC02 : 0xFF2B1A08);
        btn.setTextColor(accent ? 0xFF170D02 : Color.WHITE);
        btn.setBackground(bg);
        return btn;
    }

    private void switchApp(AppEntry app) {
        if (app.id.equals(activeAppId) && pageReady && !mainFrameFailed) {
            return;
        }
        activeAppId = app.id;
        activePath = app.path;
        pageReady = false;
        webViewStarted = false;
        mainFrameFailed = false;
        loginAttempted = false;
        hermesLoadGen++;
        highlightActiveApp();
        status.setVisibility(View.VISIBLE);
        status.setText("Loading " + app.label);
        if (HostReachHelper.isReachable()) {
            showActiveApp();
        } else {
            HostReachHelper.startAsync(this);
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
            bg.setColor(active ? 0xFFFFAC02 : 0xFF2B1A08);
            btn.setBackground(bg);
            btn.setTextColor(active ? 0xFF170D02 : Color.WHITE);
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
            bg.setColor(kioskLocked ? 0xFF2563EB : 0xFFFFAC02);
            kioskBtn.setBackground(bg);
            kioskBtn.setTextColor(kioskLocked ? Color.WHITE : 0xFF170D02);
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
        status.setVisibility(View.VISIBLE);
        status.setText("Signing in to Hermes");
        LocalLoopbackProxy.start(activeHost, HostReachHelper.PORT);
        final String pass = HermesAutoLogin.resolvePassword(this, LOGIN_PASS);
        final int loadGen = ++hermesLoadGen;
        // Prefer API login + cookies so the first paint is already authenticated.
        HermesAutoLogin.signInAsync(activeHost, HostReachHelper.PORT, LOGIN_USER, pass,
                new HermesAutoLogin.Callback() {
                    @Override
                    public void onDone(boolean signedIn) {
                        if (isFinishing() || loadGen != hermesLoadGen) {
                            return;
                        }
                        if (!LocalLoopbackProxy.awaitReady(3000L)
                                || !LocalLoopbackProxy.isListening()) {
                            android.util.Log.e("HermesAgent",
                                    "loopback proxy not owned by this process — not loading");
                            webViewStarted = false;
                            mainFrameFailed = true;
                            status.setVisibility(View.VISIBLE);
                            status.setText("Hermes loopback unavailable");
                            return;
                        }
                        loginAttempted = signedIn;
                        status.setText(signedIn ? "Loading Hermes" : "Loading " + currentAppLabel());
                        String target = "login".equals(activeAppId)
                                ? activeUrl()
                                : homeUrl();
                        webView.loadUrl(target);
                        armLoadWatchdog();
                    }
                });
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
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);
        WebViewTune.apply(webView);
        MicAccess.attach(this, webView);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                if (mainFrameFailed || url == null || !url.startsWith(origin())) {
                    return;
                }
                maybeAutoLogin(view, url);
                view.evaluateJavascript(WebViewTune.HERMES_PERF_JS, null);
                pageReady = true;
                status.setVisibility(View.GONE);
                handler.removeCallbacks(loadWatchdog);
                MicAccess.probeAndWarm(view);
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
                if (handler == null) {
                    return;
                }
                String url = error != null ? error.getUrl() : null;
                if (url != null && url.startsWith(LocalHttpsProxy.localOrigin())) {
                    handler.proceed();
                } else {
                    handler.cancel();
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
                        && errorResponse != null && errorResponse.getStatusCode() >= 500) {
                    mainFrameFailed = true;
                    view.stopLoading();
                    retry();
                }
            }
        });
    }

    private void maybeAutoLogin(final WebView view, String url) {
        if (url == null || !url.contains("/login")) {
            return;
        }
        // Fallback if API cookie login did not stick; retry until the form exists.
        final int[] attempt = new int[]{0};
        final Runnable[] box = new Runnable[1];
        box[0] = new Runnable() {
            @Override
            public void run() {
                if (view == null || isFinishing()) {
                    return;
                }
                attempt[0]++;
                String js = "(function(){"
                        + "var u=document.querySelector('input[name=username]');"
                        + "var p=document.querySelector('input[name=password]');"
                        + "var f=document.querySelector('form.provider-form[data-provider=basic]');"
                        + "if(!u||!p||!f){return 'no-form';}"
                        + "u.value=" + jsString(LOGIN_USER) + ";"
                        + "p.value=" + jsString(HermesAutoLogin.resolvePassword(HermesActivity.this, LOGIN_PASS)) + ";"
                        + "u.dispatchEvent(new Event('input',{bubbles:true}));"
                        + "p.dispatchEvent(new Event('input',{bubbles:true}));"
                        + "fetch('/auth/password-login',{method:'POST',headers:{'Content-Type':'application/json'},"
                        + " credentials:'same-origin',"
                        + " body:JSON.stringify({provider:'basic',username:u.value,password:p.value,next:'/'})})"
                        + ".then(function(r){return r.ok?r.json():Promise.reject(r.status);})"
                        + ".then(function(d){location.assign((d&&d.next)||'/');})"
                        + ".catch(function(){f.dispatchEvent(new Event('submit',{cancelable:true,bubbles:true}));});"
                        + "return 'ok';"
                        + "})();";
                view.evaluateJavascript(js, new android.webkit.ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String value) {
                        loginAttempted = true;
                        if (value != null && value.contains("no-form") && attempt[0] < 8) {
                            handler.postDelayed(box[0], 400);
                        }
                    }
                });
            }
        };
        handler.post(box[0]);
    }

    private static String jsString(String value) {
        return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'";
    }

    private void armLoadWatchdog() {
        handler.removeCallbacks(loadWatchdog);
        handler.postDelayed(loadWatchdog, LOAD_WATCHDOG_MS);
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyKioskChrome();
        if (kioskLocked) {
            enterLockTaskIfOwner();
        }
        if (!pageReady) {
            HostReachHelper.startAsync(this);
        }
    }

    @Override
    protected void onDestroy() {
        HostReachHelper.setListener(null);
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
        return "Hermes";
    }

    private boolean isActiveMainFrame(WebResourceRequest request) {
        return request != null && request.isForMainFrame() && request.getUrl() != null
                && request.getUrl().toString().startsWith(origin());
    }

    private static boolean isUnreachableFontHost(String host) {
        return host != null
                && (host.equals("fonts.googleapis.com") || host.equals("fonts.gstatic.com")
                || host.endsWith(".fonts.googleapis.com") || host.endsWith(".fonts.gstatic.com"));
    }

    private void retry() {
        pageReady = false;
        webViewStarted = false;
        loginAttempted = false;
        handler.removeCallbacks(loadWatchdog);
        status.setVisibility(View.VISIBLE);
        status.setText("Waiting for Hermes " + activeHost + ":" + HostReachHelper.PORT);
        HostReachHelper.startAsync(this);
    }

    private void enterLockTaskIfOwner() {
        DevicePolicyManager dpm = (DevicePolicyManager) getSystemService(DEVICE_POLICY_SERVICE);
        if (dpm == null || !dpm.isDeviceOwnerApp(getPackageName())) {
            return;
        }
        ComponentName admin = new ComponentName(this, DeviceAdmin.class);
        dpm.setLockTaskPackages(admin, new String[]{getPackageName()});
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
                HostReachHelper.startAsync(HermesActivity.this);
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
