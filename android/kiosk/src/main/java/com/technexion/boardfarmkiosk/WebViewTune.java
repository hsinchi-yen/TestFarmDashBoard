package com.technexion.boardfarmkiosk;

import android.os.Build;
import android.view.View;
import android.webkit.WebSettings;
import android.webkit.WebView;

/**
 * Lean WebView settings for the i.MX8MP kiosk panel.
 */
final class WebViewTune {
    private WebViewTune() {
    }

    static void apply(WebView webView) {
        // Chromium already composites; a full-screen HARDWARE layer on i.MX8MP
        // doubles GPU fill and shows up as "Slow issue draw commands".
        webView.setLayerType(View.LAYER_TYPE_NONE, null);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setScrollBarStyle(View.SCROLLBARS_INSIDE_OVERLAY);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        if (Build.VERSION.SDK_INT >= 26) {
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        }

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setGeolocationEnabled(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        if (Build.VERSION.SDK_INT >= 21) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }
        // Fullscreen + visible: pre-raster wastes GPU memory on this SoC.
        if (Build.VERSION.SDK_INT >= 23) {
            settings.setOffscreenPreRaster(false);
        }
        try {
            settings.setRenderPriority(WebSettings.RenderPriority.HIGH);
        } catch (RuntimeException ignored) {
        }
    }

    /** Soften dashboard animations / polling cost inside System WebView. */
    static final String DASHBOARD_PERF_JS =
            "(function(){"
                    + "try{"
                    + "document.documentElement.classList.add('kiosk-webview');"
                    + "if(!document.getElementById('kiosk-perf-css')){"
                    + "var s=document.createElement('style');s.id='kiosk-perf-css';"
                    + "s.textContent="
                    + "'.kiosk-webview .card{animation:none!important;transition:none!important;box-shadow:none;}"
                    + ".kiosk-webview .card:hover{transform:none!important;}"
                    + ".kiosk-webview .card__body{contain:paint;}"
                    + ".kiosk-webview .card--building .card__status-bar,"
                    + ".kiosk-webview [class*=\"Pulse\"],"
                    + ".kiosk-webview .chip--ai,"
                    + ".kiosk-webview .latest-badge,"
                    + ".kiosk-webview .card--latest{animation:none!important;}"
                    + ".kiosk-webview .card--latest{box-shadow:0 0 0 3px var(--card-accent)!important;}"
                    + ".kiosk-webview .toolbar,"
                    + ".kiosk-webview .latest-chip,"
                    + ".kiosk-webview .chip--ai,"
                    + ".kiosk-webview .modal__backdrop{"
                    + "backdrop-filter:none!important;-webkit-backdrop-filter:none!important;}"
                    + ".kiosk-webview *{scroll-behavior:auto!important;"
                    + "transition-duration:0s!important;}';"
                    + "document.head.appendChild(s);"
                    + "}"
                    + "if(window.__KIOSK_PERF__)return 'already';"
                    + "window.__KIOSK_PERF__=1;"
                    + "try{if(typeof DATA_REFRESH_MS!=='undefined'){DATA_REFRESH_MS=20000;}}catch(e){}"
                    + "try{if(typeof dataInterval!=='undefined'&&dataInterval&&typeof fetchDashboardData==='function'){"
                    + "clearInterval(dataInterval);dataInterval=setInterval(fetchDashboardData,20000);}}catch(e){}"
                    + "try{Object.defineProperty(window,'devicePixelRatio',{configurable:true,get:function(){return 1;}});}catch(e){}"
                    + "return 'ok';"
                    + "}catch(e){return 'err:'+e;}"
                    + "})();";

    /** Strip heavy blur/transitions on Hermes SPA inside System WebView. */
    static final String HERMES_PERF_JS =
            "(function(){"
                    + "try{"
                    + "if(!document.getElementById('hermes-perf-css')){"
                    + "var s=document.createElement('style');s.id='hermes-perf-css';"
                    + "s.textContent='*{scroll-behavior:auto!important;"
                    + "transition-duration:0s!important;animation-duration:0s!important;}"
                    + "[data-state=open]{transition:none!important;animation:none!important;}"
                    + "*:where([style*=\"backdrop\"],.backdrop,[class*=\"blur\"]){"
                    + "backdrop-filter:none!important;-webkit-backdrop-filter:none!important;}"
                    + "canvas{image-rendering:auto;}';"
                    + "document.head.appendChild(s);"
                    + "}"
                    + "try{Object.defineProperty(window,'devicePixelRatio',{configurable:true,get:function(){return 1;}});}catch(e){}"
                    + "return 'ok';"
                    + "}catch(e){return 'err:'+e;}"
                    + "})();";
}
