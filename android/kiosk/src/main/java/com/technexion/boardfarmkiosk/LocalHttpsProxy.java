package com.technexion.boardfarmkiosk;

import android.content.Context;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.Socket;
import java.nio.charset.Charset;
import java.security.KeyStore;
import java.util.concurrent.atomic.AtomicBoolean;

import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLServerSocketFactory;

/**
 * Local HTTPS front for the Hermes HTTP LAN server so WebView is a secure
 * context (microphone) while the upstream stays plain HTTP on the lab LAN.
 */
final class LocalHttpsProxy {
    private static final String TAG = "BoardfarmProxy";
    static final int PORT = 9443;
    private static final Charset ASCII = Charset.forName("US-ASCII");

    private static final AtomicBoolean started = new AtomicBoolean(false);
    private static volatile String upstreamHost = "10.20.30.205";
    private static volatile int upstreamPort = 9120;

    private LocalHttpsProxy() {
    }

    static String localOrigin() {
        // Cert is CN=localhost; WebView rejects 127.0.0.1 with CERTIFICATE_UNKNOWN.
        return "https://localhost:" + PORT;
    }

    static void start(Context context, String host, int port) {
        upstreamHost = host;
        upstreamPort = port;
        if (!started.compareAndSet(false, true)) {
            return;
        }
        final Context app = context.getApplicationContext();
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    serve(app);
                } catch (Exception e) {
                    Log.e(TAG, "proxy failed", e);
                    started.set(false);
                }
            }
        }, "boardfarm-https-proxy");
        t.setDaemon(true);
        t.start();
    }

    private static void serve(Context context) throws Exception {
        KeyStore ks = KeyStore.getInstance("PKCS12");
        InputStream in = context.getResources().openRawResource(
                context.getResources().getIdentifier("hermes_proxy_ks", "raw", context.getPackageName()));
        try {
            ks.load(in, "changeit".toCharArray());
        } finally {
            in.close();
        }
        KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        kmf.init(ks, "changeit".toCharArray());
        SSLContext ssl = SSLContext.getInstance("TLS");
        ssl.init(kmf.getKeyManagers(), null, null);
        SSLServerSocketFactory factory = ssl.getServerSocketFactory();
        SSLServerSocket server = (SSLServerSocket) factory.createServerSocket(
                PORT, 50, InetAddress.getByName("127.0.0.1"));
        Log.i(TAG, "listening on " + localOrigin() + " -> " + upstreamHost + ":" + upstreamPort);
        while (true) {
            final Socket client = server.accept();
            Thread worker = new Thread(new Runnable() {
                @Override
                public void run() {
                    handle(client);
                }
            }, "boardfarm-proxy-conn");
            worker.setDaemon(true);
            worker.start();
        }
    }

    private static void handle(Socket client) {
        Socket upstream = null;
        try {
            client.setTcpNoDelay(true);
            InputStream cin = client.getInputStream();
            OutputStream cout = client.getOutputStream();
            byte[] headAndBody = readHttpMessage(cin);
            if (headAndBody == null || headAndBody.length == 0) {
                return;
            }
            String head = headerText(headAndBody);
            boolean isWebSocket = containsIgnoreCase(head, "\r\nUpgrade: websocket");
            byte[] rewritten = rewriteRequest(headAndBody);

            upstream = new Socket(upstreamHost, upstreamPort);
            upstream.setTcpNoDelay(true);
            OutputStream uout = upstream.getOutputStream();
            InputStream uin = upstream.getInputStream();
            uout.write(rewritten);
            uout.flush();

            if (isWebSocket) {
                final Socket up = upstream;
                final Socket cl = client;
                Thread upToClient = new Thread(new Runnable() {
                    @Override
                    public void run() {
                        pipe(up, cl);
                    }
                }, "bf-proxy-ws-up");
                upToClient.setDaemon(true);
                upToClient.start();
                pipe(client, upstream);
                upToClient.join(30000);
            } else {
                // One HTTP response back to the client (supports keep-alive pages via new accepts).
                pipe(upstream, client);
            }
        } catch (Exception e) {
            Log.w(TAG, "conn error: " + e.getMessage());
        } finally {
            closeQuietly(client);
            closeQuietly(upstream);
        }
    }

    private static byte[] rewriteRequest(byte[] message) {
        int headerEnd = indexOf(message, new byte[]{'\r', '\n', '\r', '\n'});
        if (headerEnd < 0) {
            return message;
        }
        String headers = new String(message, 0, headerEnd, ASCII);
        String[] lines = headers.split("\r\n");
        if (lines.length == 0) {
            return message;
        }
        StringBuilder out = new StringBuilder();
        out.append(lines[0]).append("\r\n");
        boolean hostWritten = false;
        for (int i = 1; i < lines.length; i++) {
            String line = lines[i];
            if (line.regionMatches(true, 0, "Host:", 0, 5)) {
                out.append("Host: ").append(upstreamHost).append(':').append(upstreamPort).append("\r\n");
                hostWritten = true;
            } else if (line.regionMatches(true, 0, "Accept-Encoding:", 0, 16)) {
                // Keep responses plain so the simple proxy never mis-frames compressed bodies.
                out.append("Accept-Encoding: identity\r\n");
            } else {
                out.append(line).append("\r\n");
            }
        }
        if (!hostWritten) {
            out.append("Host: ").append(upstreamHost).append(':').append(upstreamPort).append("\r\n");
        }
        out.append("\r\n");
        byte[] newHead = out.toString().getBytes(ASCII);
        int bodyOffset = headerEnd + 4;
        byte[] result = new byte[newHead.length + (message.length - bodyOffset)];
        System.arraycopy(newHead, 0, result, 0, newHead.length);
        System.arraycopy(message, bodyOffset, result, newHead.length, message.length - bodyOffset);
        return result;
    }

    private static byte[] readHttpMessage(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] tmp = new byte[4096];
        int headerEnd = -1;
        int contentLength = -1;
        boolean chunked = false;
        while (headerEnd < 0) {
            int n = in.read(tmp);
            if (n < 0) {
                break;
            }
            buf.write(tmp, 0, n);
            byte[] all = buf.toByteArray();
            headerEnd = indexOf(all, new byte[]{'\r', '\n', '\r', '\n'});
            if (headerEnd >= 0) {
                String head = new String(all, 0, headerEnd, ASCII);
                contentLength = parseContentLength(head);
                chunked = containsIgnoreCase(head, "\r\nTransfer-Encoding: chunked");
                if (containsIgnoreCase(head, "\r\nUpgrade: websocket")) {
                    return all;
                }
            }
            if (buf.size() > 1024 * 1024) {
                break;
            }
        }
        byte[] all = buf.toByteArray();
        if (headerEnd < 0) {
            return all;
        }
        int bodyStart = headerEnd + 4;
        if (chunked) {
            // Rare on requests; just return what we have and let upstream handle.
            return all;
        }
        if (contentLength < 0) {
            return all;
        }
        int have = all.length - bodyStart;
        while (have < contentLength) {
            int n = in.read(tmp);
            if (n < 0) {
                break;
            }
            buf.write(tmp, 0, n);
            have += n;
        }
        return buf.toByteArray();
    }

    private static int parseContentLength(String head) {
        String[] lines = head.split("\r\n");
        for (String line : lines) {
            if (line.regionMatches(true, 0, "Content-Length:", 0, 15)) {
                try {
                    return Integer.parseInt(line.substring(15).trim());
                } catch (NumberFormatException e) {
                    return -1;
                }
            }
        }
        return 0;
    }

    private static String headerText(byte[] message) {
        int headerEnd = indexOf(message, new byte[]{'\r', '\n', '\r', '\n'});
        if (headerEnd < 0) {
            return new String(message, ASCII);
        }
        return new String(message, 0, headerEnd, ASCII);
    }

    private static boolean containsIgnoreCase(String hay, String needle) {
        return hay.toLowerCase().contains(needle.toLowerCase());
    }

    private static int indexOf(byte[] data, byte[] pattern) {
        outer:
        for (int i = 0; i <= data.length - pattern.length; i++) {
            for (int j = 0; j < pattern.length; j++) {
                if (data[i + j] != pattern[j]) {
                    continue outer;
                }
            }
            return i;
        }
        return -1;
    }

    private static void pipe(Socket from, Socket to) {
        try {
            InputStream in = from.getInputStream();
            OutputStream out = to.getOutputStream();
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = in.read(buf)) >= 0) {
                if (n == 0) {
                    continue;
                }
                out.write(buf, 0, n);
                out.flush();
            }
        } catch (IOException ignored) {
        }
    }

    private static void closeQuietly(Socket socket) {
        if (socket == null) {
            return;
        }
        try {
            socket.close();
        } catch (IOException ignored) {
        }
    }
}
