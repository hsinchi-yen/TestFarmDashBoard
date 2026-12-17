package com.technexion.hermesagent;

import android.os.Build;
import android.view.View;
import android.webkit.WebSettings;
import android.webkit.WebView;

/** Lean WebView settings for the Hermes Agent shell on i.MX8MP. */
final class WebViewTune {
    private WebViewTune() {
    }

    static void apply(WebView webView) {
        // Avoid a full-screen HARDWARE layer; Chromium composites itself.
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
        if (Build.VERSION.SDK_INT >= 23) {
            settings.setOffscreenPreRaster(false);
        }
        try {
            settings.setRenderPriority(WebSettings.RenderPriority.HIGH);
        } catch (RuntimeException ignored) {
        }
    }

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
