package com.ghostcube.bridge;

import android.util.Base64;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CopyOnWriteArraySet;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Zero-dependency loopback (127.0.0.1) HTTP/1.1 + RFC 6455 WebSocket server.
 *
 * Implements Ghost Cube's remote-browser protocol (`/ __remote-browser/status`
 * and `/__remote-browser`) with CORS + Private Network Access (PNA) headers so
 * HTTPS origins (e.g. GitHub Pages) and localhost dev pages in Mobile Chrome
 * connect directly over loopback.
 */
public final class LocalBridgeServer {
    private static final String TAG = "GhostCubeServer";
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final String REMOTE_WS_PATH = "/__remote-browser";
    private static final String REMOTE_STATUS_PATH = "/__remote-browser/status";
    private static final String CAST_HOST_HTML_PATH = "/__cast-host";
    private static final String CAST_HOST_BUNDLE_PATH = "/__cast-host/cast-bundle.js";
    private static final String CAST_STATUS_PATH = "/__remote-browser/cast/status";
    private static final String CAST_START_PATH = "/__remote-browser/cast/start";
    private static final String CAST_STOP_PATH = "/__remote-browser/cast/stop";
    private static final String CAST_MANUAL_OFFER_PATH = "/__remote-browser/cast/manual-offer";
    private static final String CAST_MANUAL_ANSWER_PATH = "/__remote-browser/cast/manual-answer";
    private static final int MAX_WS_PAYLOAD_BYTES = 1024 * 1024;
    private static final int MAX_HTTP_BODY_BYTES = 128 * 1024;

    public interface SessionDelegate {
        String getTransportId();
        JSONObject buildStatePayload(boolean streaming, String error);
        byte[] getLastEncodedFrame();
        byte[] loadAssetBytes(String assetPath);
        JSONObject getCastStatusJson();
        JSONObject startCastFromHttp(String appUrl);
        void stopCastFromHttp();
        String createCastManualOfferFromHttp(String appUrl);
        boolean acceptCastManualAnswerFromHttp(String answerCode);
        void onClientStart(WsClient client, JSONObject msg);
        void onClientNavigate(WsClient client, JSONObject msg);
        void onClientSetViewport(WsClient client, JSONObject msg);
        void onClientPause(WsClient client);
        void onClientResume(WsClient client);
        void onClientInput(WsClient client, JSONObject msg);
        void onClientCountChanged(int totalClients, int streamingClients);
    }

    private final int port;
    private final SessionDelegate delegate;
    private final CopyOnWriteArraySet<WsClient> clients = new CopyOnWriteArraySet<>();
    private final AtomicBoolean running = new AtomicBoolean(false);

    private ServerSocket serverSocket;
    private Thread acceptThread;

    public LocalBridgeServer(int port, SessionDelegate delegate) {
        this.port = port;
        this.delegate = delegate;
    }

    public int getPort() {
        return port;
    }

    public void start() throws IOException {
        if (!running.compareAndSet(false, true)) {
            return;
        }
        ServerSocket ss = new ServerSocket(port, 16, InetAddress.getByName("127.0.0.1"));
        ss.setReuseAddress(true);
        serverSocket = ss;

        acceptThread = new Thread(() -> {
            Log.i(TAG, "Listening on http://127.0.0.1:" + port + REMOTE_WS_PATH);
            while (running.get()) {
                try {
                    Socket socket = ss.accept();
                    socket.setTcpNoDelay(true);
                    Thread t = new Thread(() -> handleConnection(socket), "GhostCubeClient");
                    t.setDaemon(true);
                    t.start();
                } catch (IOException e) {
                    if (running.get()) {
                        Log.w(TAG, "Accept error: " + e.getMessage());
                    }
                }
            }
        }, "GhostCubeAccept");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    public void stop() {
        if (!running.compareAndSet(false, false)) {
            // Ensure stop still cleans up even if already marked false.
        }
        running.set(false);
        ServerSocket ss = serverSocket;
        serverSocket = null;
        if (ss != null) {
            try {
                ss.close();
            } catch (IOException ignored) {
            }
        }
        for (WsClient client : clients) {
            client.close();
        }
        clients.clear();
        notifyClientCounts();
    }

    /** Push a newly encoded JPEG frame to every actively streaming WS client (latest-frame drop-stale). */
    public void broadcastFrame(byte[] jpegBytes) {
        if (jpegBytes == null || jpegBytes.length == 0 || clients.isEmpty()) {
            return;
        }
        for (WsClient client : clients) {
            if (client.isStreaming()) {
                client.offerBinaryFrame(jpegBytes);
            }
        }
    }

    /** Push a state snapshot JSON message to all connected WS clients. */
    public void broadcastState(String error) {
        if (clients.isEmpty()) {
            return;
        }
        for (WsClient client : clients) {
            JSONObject payload = delegate.buildStatePayload(client.isStreaming(), error);
            client.enqueueText(payload.toString());
        }
    }

    /** Push an arbitrary JSON control message (e.g. input-focus) to all connected WS clients. */
    public void broadcastJson(JSONObject payload) {
        if (payload == null || clients.isEmpty()) {
            return;
        }
        String raw = payload.toString();
        for (WsClient client : clients) {
            client.enqueueText(raw);
        }
    }

    public int getStreamingClientCount() {
        int count = 0;
        for (WsClient client : clients) {
            if (client.isStreaming()) count++;
        }
        return count;
    }

    private void notifyClientCounts() {
        delegate.onClientCountChanged(clients.size(), getStreamingClientCount());
    }

    private void handleConnection(Socket socket) {
        boolean upgradedToWs = false;
        try {
            InputStream in = new BufferedInputStream(socket.getInputStream(), 16384);
            OutputStream out = socket.getOutputStream();

            String requestLine = readAsciiLine(in);
            if (requestLine == null || requestLine.isEmpty()) {
                return;
            }
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                writeHttpResponse(out, 400, "Bad Request", "text/plain; charset=utf-8", "Bad Request".getBytes(StandardCharsets.UTF_8));
                return;
            }
            String method = parts[0].toUpperCase(Locale.US);
            String rawTarget = parts[1];
            int qIdx = rawTarget.indexOf('?');
            String path = qIdx >= 0 ? rawTarget.substring(0, qIdx) : rawTarget;

            Map<String, String> headers = new HashMap<>();
            String line;
            while ((line = readAsciiLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String name = line.substring(0, colon).trim().toLowerCase(Locale.US);
                    String val = line.substring(colon + 1).trim();
                    headers.put(name, val);
                }
            }

            if ("OPTIONS".equals(method)) {
                writeOptionsNoContent(out, headers.get("access-control-request-headers"));
                return;
            }

            String upgrade = headers.get("upgrade");
            String wsKey = headers.get("sec-websocket-key");
            if ("GET".equals(method)
                    && upgrade != null
                    && "websocket".equalsIgnoreCase(upgrade)
                    && wsKey != null
                    && !wsKey.isEmpty()
                    && (REMOTE_WS_PATH.equals(path) || "/".equals(path))) {
                String accept = computeWebSocketAccept(wsKey);
                String handshake = "HTTP/1.1 101 Switching Protocols\r\n"
                        + "Upgrade: websocket\r\n"
                        + "Connection: Upgrade\r\n"
                        + "Sec-WebSocket-Accept: " + accept + "\r\n"
                        + "Access-Control-Allow-Origin: *\r\n"
                        + "Access-Control-Allow-Private-Network: true\r\n"
                        + "\r\n";
                out.write(handshake.getBytes(StandardCharsets.US_ASCII));
                out.flush();

                upgradedToWs = true;
                WsClient client = new WsClient(socket, in, out);
                clients.add(client);
                notifyClientCounts();
                try {
                    client.runLoop();
                } finally {
                    clients.remove(client);
                    client.close();
                    notifyClientCounts();
                }
                return;
            }

            if ("GET".equals(method) && (REMOTE_STATUS_PATH.equals(path) || "/status".equals(path))) {
                byte[] body = buildStatusJson().getBytes(StandardCharsets.UTF_8);
                writeHttpResponse(out, 200, "OK", "application/json; charset=utf-8", body);
                return;
            }

            if ("GET".equals(method) && CAST_HOST_HTML_PATH.equals(path)) {
                byte[] html = delegate.loadAssetBytes("cast-host.html");
                if (html != null) {
                    writeHttpResponse(out, 200, "OK", "text/html; charset=utf-8", html);
                    return;
                }
            }

            if ("GET".equals(method) && CAST_HOST_BUNDLE_PATH.equals(path)) {
                byte[] js = delegate.loadAssetBytes("cast-bundle.js");
                if (js != null) {
                    writeHttpResponse(out, 200, "OK", "application/javascript; charset=utf-8", js);
                    return;
                }
            }

            if ("GET".equals(method) && CAST_STATUS_PATH.equals(path)) {
                JSONObject castSt = delegate.getCastStatusJson();
                byte[] body = (castSt != null ? castSt.toString() : "{\"state\":\"idle\"}").getBytes(StandardCharsets.UTF_8);
                writeHttpResponse(out, 200, "OK", "application/json; charset=utf-8", body);
                return;
            }

            if ("POST".equals(method) && CAST_START_PATH.equals(path)) {
                JSONObject reqBody = readJsonBody(in, headers);
                String appUrl = reqBody != null ? reqBody.optString("appUrl", null) : null;
                JSONObject castSt = delegate.startCastFromHttp(appUrl);
                byte[] body = (castSt != null ? castSt.toString() : "{\"state\":\"idle\"}").getBytes(StandardCharsets.UTF_8);
                writeHttpResponse(out, 200, "OK", "application/json; charset=utf-8", body);
                return;
            }

            if ("POST".equals(method) && CAST_STOP_PATH.equals(path)) {
                readJsonBody(in, headers);
                delegate.stopCastFromHttp();
                writeHttpResponse(out, 200, "OK", "application/json; charset=utf-8", "{\"ok\":true}".getBytes(StandardCharsets.UTF_8));
                return;
            }

            if ("POST".equals(method) && CAST_MANUAL_OFFER_PATH.equals(path)) {
                JSONObject reqBody = readJsonBody(in, headers);
                String appUrl = reqBody != null ? reqBody.optString("appUrl", null) : null;
                String offer = delegate.createCastManualOfferFromHttp(appUrl);
                JSONObject resp = new JSONObject();
                resp.put("offer", offer != null ? offer : "");
                writeHttpResponse(out, 200, "OK", "application/json; charset=utf-8", resp.toString().getBytes(StandardCharsets.UTF_8));
                return;
            }

            if ("POST".equals(method) && CAST_MANUAL_ANSWER_PATH.equals(path)) {
                JSONObject reqBody = readJsonBody(in, headers);
                String answer = reqBody != null ? reqBody.optString("answer", "") : "";
                boolean ok = delegate.acceptCastManualAnswerFromHttp(answer);
                JSONObject resp = new JSONObject();
                resp.put("ok", ok);
                writeHttpResponse(out, 200, "OK", "application/json; charset=utf-8", resp.toString().getBytes(StandardCharsets.UTF_8));
                return;
            }

            writeHttpResponse(out, 404, "Not Found", "text/plain; charset=utf-8", "Not found".getBytes(StandardCharsets.UTF_8));
        } catch (Throwable t) {
            if (running.get()) {
                Log.d(TAG, "Connection closed: " + t.getMessage());
            }
        } finally {
            if (!upgradedToWs) {
                try {
                    socket.close();
                } catch (IOException ignored) {
                }
            }
        }
    }

    private String buildStatusJson() {
        try {
            JSONObject caps = new JSONObject();
            caps.put("textInput", true);
            caps.put("squareViewport", true);
            caps.put("signinView", true);
            caps.put("castHost", true);
            caps.put("hybridWheel", true);
            caps.put("axisLatch", true);
            caps.put("desktopUa", true);
            caps.put("settleFrame", true);
            caps.put("editableRects", true);
            caps.put("manualPairing", true);

            JSONArray transports = new JSONArray();
            transports.put(delegate.getTransportId());

            JSONObject status = new JSONObject();
            status.put("ok", true);
            status.put("wsPath", REMOTE_WS_PATH);
            status.put("backend", "android-webview");
            status.put("version", BridgeState.VERSION);
            status.put("port", port);
            status.put("transport", transports);
            status.put("capabilities", caps);
            return status.toString();
        } catch (Throwable ignored) {
            return "{\"ok\":true,\"wsPath\":\"/__remote-browser\",\"backend\":\"android-webview\"}";
        }
    }

    private static void writeOptionsNoContent(OutputStream out, String requestedHeaders) throws IOException {
        String allowHeaders = (requestedHeaders != null && !requestedHeaders.isEmpty())
                ? requestedHeaders
                : "Content-Type";
        String resp = "HTTP/1.1 204 No Content\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                + "Access-Control-Allow-Headers: " + allowHeaders + "\r\n"
                + "Access-Control-Allow-Private-Network: true\r\n"
                + "Access-Control-Max-Age: 86400\r\n"
                + "Cache-Control: no-store\r\n"
                + "Content-Length: 0\r\n"
                + "Connection: close\r\n"
                + "\r\n";
        out.write(resp.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private static JSONObject readJsonBody(InputStream in, Map<String, String> headers) throws IOException {
        String lenStr = headers.get("content-length");
        if (lenStr == null || lenStr.isEmpty()) return null;
        int len;
        try {
            len = Integer.parseInt(lenStr.trim());
        } catch (NumberFormatException ignored) {
            return null;
        }
        if (len <= 0 || len > MAX_HTTP_BODY_BYTES) return null;
        byte[] buf = new byte[len];
        readFully(in, buf, len);
        try {
            return new JSONObject(new String(buf, StandardCharsets.UTF_8));
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static void writeHttpResponse(
            OutputStream out,
            int statusCode,
            String reason,
            String contentType,
            byte[] body
    ) throws IOException {
        String header = "HTTP/1.1 " + statusCode + " " + reason + "\r\n"
                + "Content-Type: " + contentType + "\r\n"
                + "Content-Length: " + body.length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "Access-Control-Allow-Origin: *\r\n"
                + "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                + "Access-Control-Allow-Headers: Content-Type\r\n"
                + "Access-Control-Allow-Private-Network: true\r\n"
                + "Connection: close\r\n"
                + "\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        out.write(body);
        out.flush();
    }

    private static String readAsciiLine(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream(128);
        int prev = -1;
        while (true) {
            int b = in.read();
            if (b == -1) {
                return buf.size() == 0 ? null : buf.toString("US-ASCII");
            }
            if (b == '\n') {
                byte[] arr = buf.toByteArray();
                int len = (prev == '\r' && arr.length > 0) ? arr.length - 1 : arr.length;
                return new String(arr, 0, len, StandardCharsets.US_ASCII);
            }
            buf.write(b);
            prev = b;
            if (buf.size() > 8192) {
                throw new IOException("HTTP header line too long");
            }
        }
    }

    private static String computeWebSocketAccept(String key) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-1");
            byte[] digest = md.digest((key.trim() + WS_GUID).getBytes(StandardCharsets.US_ASCII));
            return Base64.encodeToString(digest, Base64.NO_WRAP);
        } catch (Throwable t) {
            throw new RuntimeException(t);
        }
    }

    public final class WsClient {
        private final Socket socket;
        private final InputStream in;
        private final OutputStream out;
        private final Object outLock = new Object();
        private final Object sendSignal = new Object();
        private final ConcurrentLinkedQueue<String> textQueue = new ConcurrentLinkedQueue<>();
        private final AtomicReference<byte[]> pendingBinary = new AtomicReference<>(null);
        private final AtomicReference<byte[]> pendingPong = new AtomicReference<>(null);
        private final AtomicBoolean closed = new AtomicBoolean(false);
        private volatile boolean streaming = false;
        private Thread writerThread;

        WsClient(Socket socket, InputStream in, OutputStream out) {
            this.socket = socket;
            this.in = in;
            this.out = out;
        }

        public boolean isStreaming() {
            return streaming && !closed.get();
        }

        public void setStreaming(boolean active) {
            this.streaming = active;
            notifyClientCounts();
        }

        public void enqueueText(String json) {
            if (closed.get() || json == null) return;
            textQueue.add(json);
            wakeWriter();
        }

        public void offerBinaryFrame(byte[] jpegBytes) {
            if (closed.get() || jpegBytes == null) return;
            pendingBinary.set(jpegBytes); // Drop-stale single-slot latest frame.
            wakeWriter();
        }

        private void enqueuePong(byte[] payload) {
            if (closed.get()) return;
            pendingPong.set(payload != null ? payload : new byte[0]);
            wakeWriter();
        }

        private void wakeWriter() {
            synchronized (sendSignal) {
                sendSignal.notifyAll();
            }
        }

        void runLoop() {
            writerThread = new Thread(this::writerLoop, "GhostCubeWsWriter");
            writerThread.setDaemon(true);
            writerThread.start();

            ByteArrayOutputStream fragBuf = null;
            int fragOpcode = -1;

            try {
                while (!closed.get() && running.get()) {
                    int b0 = in.read();
                    if (b0 == -1) break;
                    int b1 = in.read();
                    if (b1 == -1) break;

                    boolean fin = (b0 & 0x80) != 0;
                    int opcode = b0 & 0x0F;
                    boolean masked = (b1 & 0x80) != 0;
                    long len = b1 & 0x7F;

                    if (len == 126) {
                        int hi = readByteOrEof(in);
                        int lo = readByteOrEof(in);
                        len = ((hi & 0xFF) << 8) | (lo & 0xFF);
                    } else if (len == 127) {
                        len = 0;
                        for (int i = 0; i < 8; i++) {
                            len = (len << 8) | (readByteOrEof(in) & 0xFFL);
                        }
                    }

                    if (len < 0 || len > MAX_WS_PAYLOAD_BYTES) {
                        break;
                    }

                    byte[] mask = null;
                    if (masked) {
                        mask = new byte[4];
                        readFully(in, mask, 4);
                    }

                    byte[] payload = new byte[(int) len];
                    if (len > 0) {
                        readFully(in, payload, (int) len);
                        if (mask != null) {
                            for (int i = 0; i < payload.length; i++) {
                                payload[i] = (byte) (payload[i] ^ mask[i & 3]);
                            }
                        }
                    }

                    if (opcode == 0x8) { // CLOSE
                        sendControlFrameDirect(0x8, new byte[0]);
                        break;
                    } else if (opcode == 0x9) { // PING
                        enqueuePong(payload);
                        continue;
                    } else if (opcode == 0xA) { // PONG
                        continue;
                    }

                    if (opcode == 0x1 || opcode == 0x2) {
                        if (fin) {
                            if (opcode == 0x1) {
                                handleTextMessage(new String(payload, StandardCharsets.UTF_8));
                            }
                        } else {
                            fragOpcode = opcode;
                            fragBuf = new ByteArrayOutputStream(payload.length);
                            fragBuf.write(payload);
                        }
                    } else if (opcode == 0x0 && fragBuf != null) {
                        if (fragBuf.size() + payload.length > MAX_WS_PAYLOAD_BYTES) {
                            break;
                        }
                        fragBuf.write(payload);
                        if (fin) {
                            if (fragOpcode == 0x1) {
                                handleTextMessage(new String(fragBuf.toByteArray(), StandardCharsets.UTF_8));
                            }
                            fragBuf = null;
                            fragOpcode = -1;
                        }
                    }
                }
            } catch (IOException ignored) {
                // Normal disconnect.
            } finally {
                close();
            }
        }

        private void writerLoop() {
            try {
                while (!closed.get()) {
                    byte[] pong = pendingPong.getAndSet(null);
                    if (pong != null) {
                        writeFrameLocked(0xA, pong);
                    }

                    String text;
                    while ((text = textQueue.poll()) != null) {
                        writeFrameLocked(0x1, text.getBytes(StandardCharsets.UTF_8));
                    }

                    byte[] bin = pendingBinary.getAndSet(null);
                    if (bin != null) {
                        writeFrameLocked(0x2, bin);
                    }

                    synchronized (sendSignal) {
                        if (!closed.get()
                                && pendingPong.get() == null
                                && textQueue.isEmpty()
                                && pendingBinary.get() == null) {
                            try {
                                sendSignal.wait(250L);
                            } catch (InterruptedException ignored) {
                                break;
                            }
                        }
                    }
                }
            } catch (IOException ignored) {
                close();
            }
        }

        private void writeFrameLocked(int opcode, byte[] payload) throws IOException {
            synchronized (outLock) {
                writeFrame(out, opcode, payload);
            }
        }

        private void sendControlFrameDirect(int opcode, byte[] payload) {
            try {
                writeFrameLocked(opcode, payload);
            } catch (IOException ignored) {
            }
        }

        private void handleTextMessage(String raw) {
            JSONObject msg;
            try {
                msg = new JSONObject(raw);
            } catch (Throwable ignored) {
                return;
            }
            String type = msg.optString("type", "");
            switch (type) {
                case "start":
                    streaming = true;
                    notifyClientCounts();
                    delegate.onClientStart(this, msg);
                    byte[] cached = delegate.getLastEncodedFrame();
                    if (cached != null) {
                        offerBinaryFrame(cached);
                    }
                    break;
                case "navigate":
                    delegate.onClientNavigate(this, msg);
                    break;
                case "set-viewport":
                    delegate.onClientSetViewport(this, msg);
                    break;
                case "resync-viewport": {
                    JSONObject resyncMsg = new JSONObject();
                    try {
                        resyncMsg.put("square", true);
                        resyncMsg.put("forceResync", true);
                    } catch (Throwable ignored) {
                    }
                    delegate.onClientSetViewport(this, resyncMsg);
                    break;
                }
                case "pause":
                    streaming = false;
                    notifyClientCounts();
                    delegate.onClientPause(this);
                    enqueueText(delegate.buildStatePayload(false, null).toString());
                    break;
                case "resume":
                    streaming = true;
                    notifyClientCounts();
                    delegate.onClientResume(this);
                    enqueueText(delegate.buildStatePayload(true, null).toString());
                    byte[] frame = delegate.getLastEncodedFrame();
                    if (frame != null) {
                        offerBinaryFrame(frame);
                    }
                    break;
                case "input":
                    delegate.onClientInput(this, msg);
                    break;
                case "stop":
                    streaming = false;
                    close();
                    break;
                default:
                    break;
            }
        }

        public void close() {
            if (!closed.compareAndSet(false, true)) {
                return;
            }
            streaming = false;
            pendingBinary.set(null);
            textQueue.clear();
            wakeWriter();
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
    }

    private static void writeFrame(OutputStream out, int opcode, byte[] payload) throws IOException {
        int len = payload.length;
        byte[] header;
        if (len <= 125) {
            header = new byte[2];
            header[0] = (byte) (0x80 | (opcode & 0x0F));
            header[1] = (byte) len;
        } else if (len <= 65535) {
            header = new byte[4];
            header[0] = (byte) (0x80 | (opcode & 0x0F));
            header[1] = 126;
            header[2] = (byte) ((len >>> 8) & 0xFF);
            header[3] = (byte) (len & 0xFF);
        } else {
            header = new byte[10];
            header[0] = (byte) (0x80 | (opcode & 0x0F));
            header[1] = 127;
            long l = len;
            for (int i = 0; i < 8; i++) {
                header[2 + i] = (byte) ((l >>> (56 - i * 8)) & 0xFF);
            }
        }
        out.write(header);
        if (len > 0) {
            out.write(payload);
        }
        out.flush();
    }

    private static int readByteOrEof(InputStream in) throws IOException {
        int b = in.read();
        if (b == -1) throw new EOFException();
        return b;
    }

    private static void readFully(InputStream in, byte[] dst, int len) throws IOException {
        int offset = 0;
        while (offset < len) {
            int n = in.read(dst, offset, len - offset);
            if (n == -1) throw new EOFException();
            offset += n;
        }
    }
}
