package com.technexion.boardfarmkiosk;

import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.CookieManager;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

final class HermesAutoLogin {
    private static final String TAG = "HermesAutoLogin";
    private static final String PASS_FILE = "/data/local/tmp/hermes-pass";
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static final Object LOCK = new Object();
    private static final AtomicBoolean inFlight = new AtomicBoolean(false);
    /** Latest waiter while a login is already running; replaces any previous waiter. */
    private static Callback coalescedCallback;

    interface Callback {
        void onDone(boolean signedIn);
    }

    private HermesAutoLogin() {
    }

    /**
     * Prefer compile-time value; otherwise read device-local password file (not in git).
     * File must be readable by the app UID — prefer mode {@code 644} under
     * {@code /data/local/tmp}. Mode {@code 600} owned by root fails direct open; we then
     * try {@code su 0 cat}.
     */
    static String resolvePassword(String compiled) {
        if (compiled != null && compiled.length() > 0) {
            return compiled;
        }
        String direct = readPassFileDirect();
        if (direct != null && direct.length() > 0) {
            return direct;
        }
        String viaSu = readPassFileViaSu();
        if (viaSu != null && viaSu.length() > 0) {
            return viaSu;
        }
        Log.w(TAG, "pass file missing/unreadable (need " + PASS_FILE + " mode 644)");
        return "";
    }

    private static String readPassFileDirect() {
        try {
            File file = new File(PASS_FILE);
            if (!file.isFile()) {
                return "";
            }
            FileInputStream in = new FileInputStream(file);
            try {
                byte[] buf = new byte[512];
                int n = in.read(buf);
                if (n <= 0) {
                    return "";
                }
                return new String(buf, 0, n, StandardCharsets.UTF_8).trim();
            } finally {
                in.close();
            }
        } catch (Exception e) {
            Log.w(TAG, "pass file direct open failed: " + e.getMessage());
            return "";
        }
    }

    private static String readPassFileViaSu() {
        Process p = null;
        try {
            p = Runtime.getRuntime().exec(new String[]{"su", "0", "cat", PASS_FILE});
            InputStream in = p.getInputStream();
            byte[] buf = new byte[512];
            int n = in.read(buf);
            int code = p.waitFor();
            if (code != 0 || n <= 0) {
                return "";
            }
            return new String(buf, 0, n, StandardCharsets.UTF_8).trim();
        } catch (Exception e) {
            Log.w(TAG, "pass file su cat failed: " + e.getMessage());
            return "";
        } finally {
            if (p != null) {
                p.destroy();
            }
        }
    }

    static void signInAsync(final String upstreamHost, final int upstreamPort,
                            final String user, final String pass, final Callback callback) {
        if (!inFlight.compareAndSet(false, true)) {
            // Join the in-flight login. Do not fire onDone(false) here — that would
            // loadUrl before cookies exist and overlap with the original completion.
            synchronized (LOCK) {
                coalescedCallback = callback;
            }
            Log.i(TAG, "login already in flight; coalescing callback");
            return;
        }
        synchronized (LOCK) {
            coalescedCallback = null;
        }
        new Thread(new Runnable() {
            @Override
            public void run() {
                boolean ok = false;
                try {
                    if (pass == null || pass.length() == 0) {
                        Log.w(TAG, "no password provisioned (set " + PASS_FILE + ")");
                    } else {
                        ok = signInOnce(upstreamHost, upstreamPort, user, pass);
                    }
                } catch (Exception e) {
                    Log.w(TAG, "login failed: " + e.getMessage());
                } finally {
                    final boolean signedIn = ok;
                    final Callback deliver;
                    synchronized (LOCK) {
                        // Prefer the latest waiter if a second sign-in was requested.
                        deliver = coalescedCallback != null ? coalescedCallback : callback;
                        coalescedCallback = null;
                        inFlight.set(false);
                    }
                    main.post(new Runnable() {
                        @Override
                        public void run() {
                            if (deliver != null) {
                                deliver.onDone(signedIn);
                            }
                        }
                    });
                }
            }
        }, "hermes-auto-login").start();
    }

    private static boolean signInOnce(String host, int port, String user, String pass) throws Exception {
        URL url = new URL("http://" + host + ":" + port + "/auth/password-login");
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setConnectTimeout(5000);
        conn.setReadTimeout(8000);
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setInstanceFollowRedirects(false);
        conn.setRequestProperty("Content-Type", "application/json");
        conn.setRequestProperty("Accept", "application/json");

        JSONObject body = new JSONObject();
        body.put("provider", "basic");
        body.put("username", user);
        body.put("password", pass);
        body.put("next", "/");
        byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
        conn.setRequestProperty("Content-Length", String.valueOf(payload.length));
        OutputStream os = conn.getOutputStream();
        try {
            os.write(payload);
        } finally {
            os.close();
        }

        int code = conn.getResponseCode();
        InputStream stream = code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream();
        String response = readAll(stream);
        // Do not log response bodies — they can include session material.
        Log.i(TAG, "login HTTP " + code);

        Map<String, List<String>> headers = conn.getHeaderFields();
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        if (headers != null) {
            for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
                String key = entry.getKey();
                if (key == null || !key.equalsIgnoreCase("Set-Cookie")) {
                    continue;
                }
                for (String raw : entry.getValue()) {
                    String pair = cookiePair(raw);
                    if (pair == null) {
                        continue;
                    }
                    cookies.setCookie("http://" + host + ":" + port + "/", pair);
                    // Also seed the local loopback origin used by the WebView.
                    cookies.setCookie(LocalLoopbackProxy.localOrigin() + "/", pair);
                }
            }
        }
        cookies.flush();
        return code >= 200 && code < 300 && response != null && response.contains("\"ok\"");
    }

    private static String cookiePair(String setCookie) {
        if (setCookie == null || setCookie.length() == 0) {
            return null;
        }
        int semi = setCookie.indexOf(';');
        String pair = semi >= 0 ? setCookie.substring(0, semi) : setCookie;
        pair = pair.trim();
        return pair.length() == 0 ? null : pair;
    }

    private static String readAll(InputStream stream) throws Exception {
        if (stream == null) {
            return "";
        }
        BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8));
        try {
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null) {
                sb.append(line);
            }
            return sb.toString();
        } finally {
            reader.close();
        }
    }
}
