package com.technexion.boardfarmkiosk;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.CookieManager;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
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
    /** Optional root-only staging path; read only via {@code su 0 cat}, never chmod 644. */
    private static final String STAGING_PASS_FILE = "/data/local/tmp/hermes-pass";
    private static final String PRIVATE_PASS_NAME = "hermes-pass";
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
     * Prefer compile-time value; else app-private {@code files/hermes-pass}; else
     * root-only staging via {@code su 0 cat /data/local/tmp/hermes-pass} (do not make
     * that staging file world-readable). Successful staging reads are copied into
     * app-private storage for later launches.
     */
    static String resolvePassword(Context context, String compiled) {
        if (compiled != null && compiled.length() > 0) {
            return compiled;
        }
        if (context != null) {
            String priv = readFile(privatePassFile(context));
            if (priv != null && priv.length() > 0) {
                return priv;
            }
        }
        String staged = readPassFileViaSu();
        if (staged != null && staged.length() > 0) {
            if (context != null) {
                writePrivatePass(context, staged);
            }
            return staged;
        }
        Log.w(TAG, "no password: put hermes-pass in app filesDir or root-only "
                + STAGING_PASS_FILE + " (su cat; not world-readable)");
        return "";
    }

    private static File privatePassFile(Context context) {
        return new File(context.getApplicationContext().getFilesDir(), PRIVATE_PASS_NAME);
    }

    private static String readFile(File file) {
        try {
            if (file == null || !file.isFile()) {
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
            Log.w(TAG, "private pass read failed: " + e.getMessage());
            return "";
        }
    }

    private static void writePrivatePass(Context context, String pass) {
        try {
            File out = privatePassFile(context);
            FileOutputStream fos = new FileOutputStream(out);
            try {
                fos.write(pass.getBytes(StandardCharsets.UTF_8));
            } finally {
                fos.close();
            }
            // App-private file; best-effort owner-only mode.
            //noinspection ResultOfMethodCallIgnored
            out.setReadable(false, false);
            //noinspection ResultOfMethodCallIgnored
            out.setWritable(false, false);
            //noinspection ResultOfMethodCallIgnored
            out.setReadable(true, true);
            //noinspection ResultOfMethodCallIgnored
            out.setWritable(true, true);
        } catch (Exception e) {
            Log.w(TAG, "private pass write failed: " + e.getMessage());
        }
    }

    private static String readPassFileViaSu() {
        Process p = null;
        try {
            p = Runtime.getRuntime().exec(new String[]{"su", "0", "cat", STAGING_PASS_FILE});
            InputStream in = p.getInputStream();
            byte[] buf = new byte[512];
            int n = in.read(buf);
            int code = p.waitFor();
            if (code != 0 || n <= 0) {
                return "";
            }
            return new String(buf, 0, n, StandardCharsets.UTF_8).trim();
        } catch (Exception e) {
            Log.w(TAG, "staging pass su cat failed: " + e.getMessage());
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
                        Log.w(TAG, "no password provisioned");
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
                    String sanitized = sanitizeSetCookie(raw);
                    if (sanitized == null) {
                        continue;
                    }
                    // Seed only the loopback mic origin. CookieManager keys by host (not port),
                    // so seeding the LAN Hermes host would also attach cookies to the dashboard
                    // WebView origin on the same host (e.g. :4000).
                    cookies.setCookie(LocalLoopbackProxy.localOrigin() + "/", sanitized);
                }
            }
        }
        cookies.flush();
        return code >= 200 && code < 300 && response != null && response.contains("\"ok\"");
    }

    /**
     * Keep name=value plus CookieManager-safe attributes (HttpOnly, Path, Max-Age,
     * Expires, SameSite=Lax/Strict). Drop Domain (wrong host when seeding loopback)
     * and Secure (cleartext http:// targets). Also drop {@code SameSite=None}, which
     * Chromium rejects without Secure — otherwise the whole cookie is discarded.
     */
    private static String sanitizeSetCookie(String setCookie) {
        if (setCookie == null || setCookie.length() == 0) {
            return null;
        }
        String[] parts = setCookie.split(";");
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < parts.length; i++) {
            String part = parts[i].trim();
            if (part.length() == 0) {
                continue;
            }
            if (part.regionMatches(true, 0, "Domain=", 0, 7)
                    || part.equalsIgnoreCase("Secure")) {
                continue;
            }
            if (part.regionMatches(true, 0, "SameSite=", 0, 9)) {
                String value = part.substring(9).trim();
                if (value.equalsIgnoreCase("None")) {
                    // SameSite=None requires Secure; cleartext seed cannot keep it.
                    continue;
                }
            }
            if (out.length() > 0) {
                out.append("; ");
            }
            out.append(part);
        }
        return out.length() == 0 ? null : out.toString();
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
