package com.technexion.boardfarmkiosk;

import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.Charset;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Plain HTTP loopback front for Hermes. Hermes enables mic for {@code 127.0.0.1}
 * tunnel origins; Chromium is also flagged to treat that origin as secure.
 *
 * <p>Each client connection is one request/response with {@code Connection: close}
 * so keep-alive upstream sockets cannot stall the WebView on an open pipe.
 */
final class LocalLoopbackProxy {
    private static final String TAG = "BoardfarmLoopback";
    static final int PORT = 9120;
    private static final Charset ASCII = Charset.forName("US-ASCII");

    private static final AtomicBoolean started = new AtomicBoolean(false);
    private static volatile String upstreamHost = "10.20.30.205";
    private static volatile int upstreamPort = 9120;

    private LocalLoopbackProxy() {
    }

    static String localOrigin() {
        return "http://127.0.0.1:" + PORT;
    }

    static void start(String host, int port) {
        upstreamHost = host;
        upstreamPort = port;
        if (!started.compareAndSet(false, true)) {
            return;
        }
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    serve();
                } catch (Exception e) {
                    Log.e(TAG, "loopback proxy failed", e);
                    started.set(false);
                }
            }
        }, "boardfarm-loopback-proxy");
        t.setDaemon(true);
        t.start();
    }

    private static void serve() throws Exception {
        ServerSocket server = new ServerSocket(PORT, 50, InetAddress.getByName("127.0.0.1"));
        Log.i(TAG, "listening on " + localOrigin() + " -> " + upstreamHost + ":" + upstreamPort);
        while (true) {
            final Socket client = server.accept();
            Thread worker = new Thread(new Runnable() {
                @Override
                public void run() {
                    handle(client);
                }
            }, "bf-loopback-conn");
            worker.setDaemon(true);
            worker.start();
        }
    }

    private static void handle(Socket client) {
        Socket upstream = null;
        try {
            client.setTcpNoDelay(true);
            client.setSoTimeout(60000);
            InputStream cin = client.getInputStream();
            byte[] headAndBody = readHttpMessage(cin);
            if (headAndBody == null || headAndBody.length == 0) {
                return;
            }
            String head = headerText(headAndBody);
            boolean isWebSocket = containsIgnoreCase(head, "\r\nUpgrade: websocket");
            byte[] rewritten = rewriteRequest(headAndBody);

            upstream = new Socket(upstreamHost, upstreamPort);
            upstream.setTcpNoDelay(true);
            upstream.setSoTimeout(60000);
            OutputStream uout = upstream.getOutputStream();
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
                }, "bf-loopback-ws-up");
                upToClient.setDaemon(true);
                upToClient.start();
                pipe(client, upstream);
                upToClient.join(60000);
            } else {
                // Request was rewritten with Connection: close, so upstream EOF ends the response.
                pipe(upstream.getInputStream(), client.getOutputStream());
            }
        } catch (Exception e) {
            Log.w(TAG, "conn error: " + e.getMessage());
        } finally {
            closeQuietly(client);
            closeQuietly(upstream);
        }
    }

    private static void pipe(InputStream in, OutputStream out) {
        try {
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

    private static byte[] rewriteRequest(byte[] message) {
        int headerEnd = indexOf(message, new byte[]{'\r', '\n', '\r', '\n'});
        if (headerEnd < 0) {
            return message;
        }
        String headers = new String(message, 0, headerEnd, ASCII);
        boolean isWebSocket = containsIgnoreCase(headers, "\r\nUpgrade: websocket");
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
            } else if (!isWebSocket && (line.regionMatches(true, 0, "Connection:", 0, 11)
                    || line.regionMatches(true, 0, "Proxy-Connection:", 0, 17)
                    || line.regionMatches(true, 0, "Keep-Alive:", 0, 11))) {
                // drop — force close below for plain HTTP
            } else {
                out.append(line).append("\r\n");
            }
        }
        if (!hostWritten) {
            out.append("Host: ").append(upstreamHost).append(':').append(upstreamPort).append("\r\n");
        }
        if (!isWebSocket) {
            out.append("Connection: close\r\n");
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
            if (buf.size() > 8 * 1024 * 1024) {
                break;
            }
        }
        byte[] all = buf.toByteArray();
        if (headerEnd < 0) {
            return all;
        }
        int bodyStart = headerEnd + 4;
        if (chunked) {
            return readChunkedBody(in, buf, bodyStart);
        }
        if (contentLength < 0) {
            // no length (e.g. HTTP/1.0 close) — read until EOF
            pipeRemaining(in, buf);
            return buf.toByteArray();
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

    private static byte[] readChunkedBody(InputStream in, ByteArrayOutputStream buf, int bodyStart)
            throws IOException {
        // buf already has headers + partial body; ensure we have full chunked stream ending in 0\r\n
        byte[] tmp = new byte[4096];
        while (true) {
            byte[] all = buf.toByteArray();
            if (chunkedComplete(all, bodyStart)) {
                return all;
            }
            int n = in.read(tmp);
            if (n < 0) {
                return buf.toByteArray();
            }
            buf.write(tmp, 0, n);
            if (buf.size() > 16 * 1024 * 1024) {
                return buf.toByteArray();
            }
        }
    }

    private static boolean chunkedComplete(byte[] data, int bodyStart) {
        // Look for a terminal "\r\n0\r\n" somewhere in the body (best-effort).
        byte[] end = new byte[]{'\r', '\n', '0', '\r', '\n'};
        return indexOfFrom(data, end, Math.max(0, bodyStart - 2)) >= 0
                || indexOfFrom(data, new byte[]{'0', '\r', '\n', '\r', '\n'}, bodyStart) >= 0;
    }

    private static void pipeRemaining(InputStream in, ByteArrayOutputStream buf) throws IOException {
        byte[] tmp = new byte[4096];
        int n;
        while ((n = in.read(tmp)) >= 0) {
            buf.write(tmp, 0, n);
            if (buf.size() > 16 * 1024 * 1024) {
                break;
            }
        }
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
        return -1;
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
        return indexOfFrom(data, pattern, 0);
    }

    private static int indexOfFrom(byte[] data, byte[] pattern, int from) {
        outer:
        for (int i = from; i <= data.length - pattern.length; i++) {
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
            pipe(from.getInputStream(), to.getOutputStream());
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
