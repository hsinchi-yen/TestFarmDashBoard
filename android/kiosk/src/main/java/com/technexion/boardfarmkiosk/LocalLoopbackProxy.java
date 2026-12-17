package com.technexion.boardfarmkiosk;

import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.BindException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.Charset;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Plain HTTP loopback front for Hermes. Hermes enables mic for {@code 127.0.0.1}
 * tunnel origins; Chromium is also flagged to treat that origin as secure.
 *
 * <p>Plain-HTTP exchanges keep the upstream socket alive and park it for reuse,
 * but only when the response was framed exactly (Content-Length, or a status that
 * carries no body). Chunked and EOF-delimited responses close instead, because the
 * chunk scanner is best-effort and a stream left mid-body would desync the next
 * request. The response is always forwarded frame-aware so a keep-alive upstream
 * cannot stall the WebView. WebSocket upgrades stay bidirectional and unpooled.
 *
 * <p>Fail closed on {@link BindException}: never treat an unknown process bound to
 * {@code 127.0.0.1:9120} as this proxy (that would hand Hermes cookies / mic to a
 * foreign listener).
 */
final class LocalLoopbackProxy {
    private static final String TAG = "BoardfarmLoopback";
    static final int PORT = 9120;
    private static final Charset ASCII = Charset.forName("US-ASCII");

    private static final AtomicBoolean started = new AtomicBoolean(false);
    private static volatile CountDownLatch ready = new CountDownLatch(1);
    /** True only after this process successfully bound and is accepting. */
    private static volatile boolean listening = false;
    private static volatile String upstreamHost = "10.20.30.205";
    private static volatile int upstreamPort = 9120;
    private static final ExecutorService WORKERS = Executors.newCachedThreadPool(new ThreadFactory() {
        @Override
        public Thread newThread(Runnable r) {
            Thread t = new Thread(r, "bf-loopback-pool");
            t.setDaemon(true);
            return t;
        }
    });

    /**
     * Idle upstream sockets, newest first. Every request used to open its own TCP
     * connection to Hermes: measured from the page, a /api/health round trip cost a
     * median 18 ms through here against 3 ms direct, and the Hermes SPA issues a lot
     * of small API calls. Reuse removes one handshake per call.
     *
     * <p>Only sockets whose response was framed exactly are returned here. Anything
     * else is closed, because a stream left mid-body would desync the next request on
     * it — a far worse failure than the handshake it saves.
     */
    private static final java.util.ArrayDeque<Idle> IDLE = new java.util.ArrayDeque<Idle>();
    private static final int MAX_IDLE = 4;
    /**
     * Must stay well under the upstream's own keep-alive timeout. Hermes runs on
     * uvicorn, whose default is 5s, so parking for 5s raced it and the reused socket
     * was already closed about as often as not.
     */
    private static final long IDLE_TTL_MS = 2000;

    private static final class Idle {
        final Socket socket;
        final long parkedAt;
        final String host;
        final int port;

        Idle(Socket socket, String host, int port) {
            this.socket = socket;
            this.parkedAt = System.currentTimeMillis();
            this.host = host;
            this.port = port;
        }
    }

    /** @return a live pooled socket for the current upstream, or null to dial a new one. */
    private static Socket takeIdle() {
        long now = System.currentTimeMillis();
        synchronized (IDLE) {
            while (!IDLE.isEmpty()) {
                Idle idle = IDLE.pollFirst();
                boolean fresh = now - idle.parkedAt < IDLE_TTL_MS;
                boolean sameTarget = idle.host.equals(upstreamHost) && idle.port == upstreamPort;
                boolean usable = !idle.socket.isClosed() && idle.socket.isConnected()
                        && !idle.socket.isInputShutdown() && !idle.socket.isOutputShutdown();
                if (fresh && sameTarget && usable) {
                    return idle.socket;
                }
                closeQuietly(idle.socket);
            }
        }
        return null;
    }

    private static void giveIdle(Socket socket) {
        synchronized (IDLE) {
            if (IDLE.size() >= MAX_IDLE) {
                closeQuietly(socket);
                return;
            }
            IDLE.addFirst(new Idle(socket, upstreamHost, upstreamPort));
        }
    }

    private LocalLoopbackProxy() {
    }

    static String localOrigin() {
        return "http://127.0.0.1:" + PORT;
    }

    static boolean isListening() {
        return listening;
    }

    /**
     * Waits until the start attempt finishes. Returns true only if <em>this</em>
     * process owns the loopback listener.
     */
    static boolean awaitReady(long timeoutMs) {
        try {
            if (!ready.await(timeoutMs, TimeUnit.MILLISECONDS)) {
                return false;
            }
            return listening;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    static void start(String host, int port) {
        upstreamHost = host;
        upstreamPort = port;
        if (listening) {
            return;
        }
        if (!started.compareAndSet(false, true)) {
            return;
        }
        listening = false;
        ready = new CountDownLatch(1);
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    serve();
                } catch (Exception e) {
                    Log.e(TAG, "loopback proxy failed", e);
                    listening = false;
                    started.set(false);
                    ready.countDown();
                }
            }
        }, "boardfarm-loopback-proxy");
        t.setDaemon(true);
        t.start();
    }

    private static void serve() throws Exception {
        ServerSocket server;
        try {
            server = new ServerSocket(PORT, 128, InetAddress.getByName("127.0.0.1"));
        } catch (BindException e) {
            // Fail closed: another UID may own :9120. Do not probe-and-trust it.
            Log.e(TAG, "bind failed on " + localOrigin()
                    + " — refusing to use a foreign listener (EADDRINUSE)");
            listening = false;
            started.set(false);
            ready.countDown();
            return;
        }
        listening = true;
        Log.i(TAG, "listening on " + localOrigin() + " -> " + upstreamHost + ":" + upstreamPort);
        ready.countDown();
        while (true) {
            final Socket client = server.accept();
            WORKERS.execute(new Runnable() {
                @Override
                public void run() {
                    handle(client);
                }
            });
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
            String requestLine = firstLine(head);
            boolean isWebSocket = containsIgnoreCase(head, "\r\nUpgrade: websocket");
            byte[] rewritten = rewriteRequest(headAndBody);

            // A pooled socket can be closed by the far end between parking and reuse,
            // and that only shows up on write. Fall back to a fresh dial once.
            boolean pooled = false;
            if (!isWebSocket) {
                upstream = takeIdle();
                pooled = upstream != null;
            }
            if (upstream == null) {
                upstream = new Socket(upstreamHost, upstreamPort);
            }
            upstream.setTcpNoDelay(true);
            upstream.setSoTimeout(60000);
            try {
                OutputStream uout = upstream.getOutputStream();
                uout.write(rewritten);
                uout.flush();
            } catch (IOException e) {
                if (!pooled) {
                    throw e;
                }
                closeQuietly(upstream);
                pooled = false;
                upstream = new Socket(upstreamHost, upstreamPort);
                upstream.setTcpNoDelay(true);
                upstream.setSoTimeout(60000);
                OutputStream uout = upstream.getOutputStream();
                uout.write(rewritten);
                uout.flush();
            }

            if (isWebSocket) {
                Log.i(TAG, "ws " + requestLine);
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
                upToClient.join(120000);
            } else {
                // [0] socket may be pooled, [1] nothing was written to the client yet
                boolean[] reusable = new boolean[]{false, false};
                int status = forwardHttpResponse(upstream.getInputStream(),
                        client.getOutputStream(), reusable);
                // A pooled socket the far end had already closed still accepts the
                // write, so staleness only surfaces here as EOF before any response
                // byte (status -1). Nothing has been sent to the client yet, so the
                // request is safe to replay once on a fresh connection.
                if (status < 0 && pooled && reusable[1]) {
                    closeQuietly(upstream);
                    upstream = new Socket(upstreamHost, upstreamPort);
                    upstream.setTcpNoDelay(true);
                    upstream.setSoTimeout(60000);
                    OutputStream retryOut = upstream.getOutputStream();
                    retryOut.write(rewritten);
                    retryOut.flush();
                    reusable[0] = false;
                    reusable[1] = false;
                    pooled = false;
                    status = forwardHttpResponse(upstream.getInputStream(),
                            client.getOutputStream(), reusable);
                }
                if (status >= 400 || status < 200) {
                    Log.i(TAG, "http " + requestLine + " -> " + status);
                }
                if (reusable[0]) {
                    giveIdle(upstream);
                    upstream = null;   // parked, not ours to close
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "conn error: " + e.getMessage());
        } finally {
            closeQuietly(client);
            closeQuietly(upstream);
        }
    }

    /**
     * Copy one HTTP response, rewriting hop-by-hop headers and absolute
     * Location/Set-Cookie values back onto the loopback origin. Stops after the
     * framed body so a keep-alive upstream cannot hang the client socket.
     */
    private static int forwardHttpResponse(InputStream in, OutputStream out, boolean[] reusable)
            throws IOException {
        ByteArrayOutputStream headerBuf = new ByteArrayOutputStream();
        byte[] tmp = new byte[16384];
        int headerEnd = -1;
        int prevLen = 0;
        while (headerEnd < 0) {
            int n = in.read(tmp);
            if (n < 0) {
                if (headerBuf.size() > 0) {
                    out.write(headerBuf.toByteArray());
                    out.flush();
                } else if (reusable.length > 1) {
                    // Nothing reached the client, so the caller may replay the request.
                    reusable[1] = true;
                }
                return -1;
            }
            headerBuf.write(tmp, 0, n);
            byte[] all = headerBuf.toByteArray();
            headerEnd = indexOfFrom(all, new byte[]{'\r', '\n', '\r', '\n'}, Math.max(0, prevLen - 3));
            prevLen = all.length;
            if (headerBuf.size() > 1024 * 1024) {
                throw new IOException("response headers too large");
            }
        }
        byte[] raw = headerBuf.toByteArray();
        String rawHeaders = new String(raw, 0, headerEnd, ASCII);
        int status = parseStatusCode(rawHeaders);
        boolean chunked = containsIgnoreCase(rawHeaders, "\r\nTransfer-Encoding: chunked");
        int contentLength = parseContentLength(rawHeaders);
        boolean noBody = status == 204 || status == 304 || (status >= 100 && status < 200);
        // Upstream gets the final say: honour Connection: close even though we asked
        // for keep-alive, and treat HTTP/1.0 without explicit keep-alive as closing.
        boolean keepAlive = !containsIgnoreCase(rawHeaders, "\r\nConnection: close")
                && (!rawHeaders.startsWith("HTTP/1.0")
                    || containsIgnoreCase(rawHeaders, "\r\nConnection: keep-alive"));
        byte[] newHead = rewriteResponseHeaders(rawHeaders).getBytes(ASCII);
        out.write(newHead);
        out.flush();

        int bodyStart = headerEnd + 4;
        int already = raw.length - bodyStart;
        if (noBody) {
            reusable[0] = keepAlive;
            return status;
        }
        if (chunked) {
            if (already > 0) {
                out.write(raw, bodyStart, already);
                out.flush();
            }
            // After any buffered prefix, copy until the terminal chunk (best-effort via EOF
            // after Connection: close request) — still frame-aware for logging.
            copyChunkedRemainder(in, out, already > 0 ? slice(raw, bodyStart) : new byte[0]);
            // Deliberately not reusable: copyChunkedRemainder is best-effort about the
            // terminal chunk, so the socket may still hold trailer bytes.
            return status;
        }
        if (contentLength >= 0) {
            if (already > 0) {
                int use = Math.min(already, contentLength);
                out.write(raw, bodyStart, use);
                out.flush();
                already = use;
            }
            int remaining = contentLength - Math.max(0, already);
            copyFixed(in, out, remaining);
            // Exactly framed unless the upstream sent more than it declared, which
            // would leave the next response's first bytes sitting in this socket.
            reusable[0] = keepAlive && raw.length - bodyStart <= contentLength;
            return status;
        }
        // HTTP/1.0 style: no length — drain until EOF.
        if (already > 0) {
            out.write(raw, bodyStart, already);
            out.flush();
        }
        pipe(in, out);
        return status;
    }

    private static String rewriteResponseHeaders(String headers) {
        String[] lines = headers.split("\r\n");
        if (lines.length == 0) {
            return headers + "\r\n\r\n";
        }
        StringBuilder out = new StringBuilder();
        out.append(lines[0]).append("\r\n");
        String loopHost = "127.0.0.1:" + PORT;
        String upHost = upstreamHost + ":" + upstreamPort;
        for (int i = 1; i < lines.length; i++) {
            String line = lines[i];
            if (line.regionMatches(true, 0, "Connection:", 0, 11)
                    || line.regionMatches(true, 0, "Keep-Alive:", 0, 11)
                    || line.regionMatches(true, 0, "Proxy-Connection:", 0, 17)
                    || line.regionMatches(true, 0, "Transfer-Encoding:", 0, 18)
                    || line.regionMatches(true, 0, "Content-Length:", 0, 15)) {
                // Re-emit framing headers below from the original values we still need.
                // Content-Length / Transfer-Encoding must be preserved for the body we forward.
                if (line.regionMatches(true, 0, "Content-Length:", 0, 15)
                        || line.regionMatches(true, 0, "Transfer-Encoding:", 0, 18)) {
                    out.append(line).append("\r\n");
                }
                continue;
            }
            if (line.regionMatches(true, 0, "Location:", 0, 9)) {
                out.append("Location: ")
                        .append(rewriteAbsoluteUrl(line.substring(9).trim(), upHost, loopHost))
                        .append("\r\n");
            } else if (line.regionMatches(true, 0, "Set-Cookie:", 0, 11)) {
                out.append("Set-Cookie: ")
                        .append(rewriteSetCookie(line.substring(11).trim(), upHost, loopHost))
                        .append("\r\n");
            } else {
                out.append(line).append("\r\n");
            }
        }
        out.append("Connection: close\r\n");
        out.append("\r\n");
        return out.toString();
    }

    private static String rewriteAbsoluteUrl(String value, String upHost, String loopHost) {
        if (value == null) {
            return "";
        }
        String v = value;
        v = v.replace("http://" + upHost, "http://" + loopHost);
        v = v.replace("https://" + upHost, "http://" + loopHost);
        v = v.replace("http://" + upstreamHost + "/", "http://" + loopHost + "/");
        return v;
    }

    private static String rewriteSetCookie(String cookie, String upHost, String loopHost) {
        // Drop Domain= so the cookie defaults to the request host (127.0.0.1).
        StringBuilder sb = new StringBuilder();
        String[] parts = cookie.split(";");
        for (int i = 0; i < parts.length; i++) {
            String part = parts[i].trim();
            if (part.regionMatches(true, 0, "Domain=", 0, 7)
                    || part.regionMatches(true, 0, "Domain =", 0, 8)) {
                continue;
            }
            if (sb.length() > 0) {
                sb.append("; ");
            }
            sb.append(part);
        }
        return sb.toString();
    }

    private static void copyFixed(InputStream in, OutputStream out, int remaining) throws IOException {
        byte[] buf = new byte[16 * 1024];
        while (remaining > 0) {
            int n = in.read(buf, 0, Math.min(buf.length, remaining));
            if (n < 0) {
                break;
            }
            out.write(buf, 0, n);
            out.flush();
            remaining -= n;
        }
    }

    private static void copyChunkedRemainder(InputStream in, OutputStream out, byte[] prefix)
            throws IOException {
        // prefix already written; continue until we observe a terminal chunk or EOF.
        ByteArrayOutputStream window = new ByteArrayOutputStream();
        if (prefix != null && prefix.length > 0) {
            window.write(prefix);
        }
        byte[] buf = new byte[16 * 1024];
        while (true) {
            if (chunkedComplete(window.toByteArray(), 0)) {
                return;
            }
            int n = in.read(buf);
            if (n < 0) {
                return;
            }
            out.write(buf, 0, n);
            out.flush();
            // Keep a trailing window for terminal-chunk detection only.
            if (window.size() > 64) {
                byte[] w = window.toByteArray();
                window.reset();
                window.write(w, Math.max(0, w.length - 64), Math.min(64, w.length));
            }
            window.write(buf, 0, n);
        }
    }

    private static byte[] slice(byte[] data, int from) {
        byte[] out = new byte[data.length - from];
        System.arraycopy(data, from, out, 0, out.length);
        return out;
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
            // Keep-alive upstream so the pool can reuse this socket. Safe only because
            // forwardHttpResponse stops exactly on the framed body, and reuse is refused
            // for any response it cannot frame exactly (see reusableUpstream).
            out.append("Connection: keep-alive\r\n");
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
        byte[] tmp = new byte[8192];
        int headerEnd = -1;
        int contentLength = -1;
        boolean chunked = false;
        int prevLen = 0;
        while (headerEnd < 0) {
            int n = in.read(tmp);
            if (n < 0) {
                break;
            }
            buf.write(tmp, 0, n);
            byte[] all = buf.toByteArray();
            headerEnd = indexOfFrom(all, new byte[]{'\r', '\n', '\r', '\n'}, Math.max(0, prevLen - 3));
            prevLen = all.length;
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
            // A request with neither Content-Length nor Transfer-Encoding has a
            // zero-length body (RFC 7230 3.3.3) whatever its method. Reading to EOF
            // here is what used to hang the WebView: a browser holds the connection
            // open, so the read blocked until the socket timeout and the request
            // never reached upstream. "Read until EOF" is a response-only rule.
            return trimTo(all, bodyStart);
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

    private static byte[] trimTo(byte[] all, int length) {
        if (all.length == length) {
            return all;
        }
        byte[] out = new byte[length];
        System.arraycopy(all, 0, out, 0, length);
        return out;
    }

    private static byte[] readChunkedBody(InputStream in, ByteArrayOutputStream buf, int bodyStart)
            throws IOException {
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
        byte[] end = new byte[]{'\r', '\n', '0', '\r', '\n'};
        return indexOfFrom(data, end, Math.max(0, bodyStart - 2)) >= 0
                || indexOfFrom(data, new byte[]{'0', '\r', '\n', '\r', '\n'}, bodyStart) >= 0;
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

    private static int parseStatusCode(String head) {
        String line = firstLine(head);
        String[] parts = line.split(" ");
        if (parts.length >= 2) {
            try {
                return Integer.parseInt(parts[1]);
            } catch (NumberFormatException ignored) {
            }
        }
        return -1;
    }

    private static String firstLine(String head) {
        int nl = head.indexOf('\r');
        if (nl < 0) {
            nl = head.indexOf('\n');
        }
        return nl >= 0 ? head.substring(0, nl) : head;
    }

    private static String headerText(byte[] message) {
        int headerEnd = indexOf(message, new byte[]{'\r', '\n', '\r', '\n'});
        if (headerEnd < 0) {
            return new String(message, ASCII);
        }
        return new String(message, 0, headerEnd, ASCII);
    }

    private static boolean containsIgnoreCase(String hay, String needle) {
        return hay.toLowerCase(Locale.US).contains(needle.toLowerCase(Locale.US));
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
