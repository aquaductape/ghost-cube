package com.ghostcube.bridge;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.service.quicksettings.TileService;
import android.util.Log;
import android.widget.FrameLayout;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;

/**
 * Foreground Service hosting the local 127.0.0.1 WebSocket server and the
 * VirtualDisplay-backed WebView so Mobile Chrome can stream live sites onto
 * Ghost Cube stickers while staying in the foreground.
 */
public final class BridgeService extends Service implements LocalBridgeServer.SessionDelegate {
    private static final String TAG = "GhostCubeService";
    private static final String CHANNEL_ID = "ghost_cube_bridge_channel";
    private static final int NOTIFICATION_ID = 17420;

    public static final String ACTION_START = "com.ghostcube.bridge.ACTION_START";
    public static final String ACTION_STOP = "com.ghostcube.bridge.ACTION_STOP";
    public static final String ACTION_START_CAST = "com.ghostcube.bridge.ACTION_START_CAST";
    public static final String ACTION_STOP_CAST = "com.ghostcube.bridge.ACTION_STOP_CAST";
    public static final String EXTRA_PORT = "port";
    public static final String EXTRA_URL = "url";
    public static final String EXTRA_CAST_APP_URL = "cast_app_url";

    private static volatile BridgeService activeInstance;

    private final Object notifLock = new Object();
    private volatile boolean stopping = false;
    private VirtualWebViewHost webViewHost;
    private CastHostManager castHostManager;
    private LocalBridgeServer server;
    private int activePort = BridgeState.DEFAULT_PORT;

    public static BridgeService getActiveInstance() {
        return activeInstance;
    }

    public static void startBridge(Context context, int port, String initialUrl) {
        Intent intent = new Intent(context, BridgeService.class);
        intent.setAction(ACTION_START);
        intent.putExtra(EXTRA_PORT, port);
        if (initialUrl != null && !initialUrl.isEmpty()) {
            intent.putExtra(EXTRA_URL, initialUrl);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    public static void stopBridge(Context context) {
        cancelNotificationStatic(context);
        Intent intent = new Intent(context, BridgeService.class);
        intent.setAction(ACTION_STOP);
        try {
            context.startService(intent);
        } catch (Throwable ignored) {
            // Service is already stopped (or background-start restricted); notification was already canceled.
        }
    }

    public static void cancelNotificationStatic(Context context) {
        if (context == null) return;
        try {
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.cancel(NOTIFICATION_ID);
            }
        } catch (Throwable ignored) {
        }
    }

    public static void startCastService(Context context, int port, String appUrl, String initialUrl) {
        Intent intent = new Intent(context, BridgeService.class);
        intent.setAction(ACTION_START_CAST);
        intent.putExtra(EXTRA_PORT, port);
        if (appUrl != null && !appUrl.isEmpty()) {
            intent.putExtra(EXTRA_CAST_APP_URL, appUrl);
        }
        if (initialUrl != null && !initialUrl.isEmpty()) {
            intent.putExtra(EXTRA_URL, initialUrl);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.startForegroundService(intent);
        } else {
            context.startService(intent);
        }
    }

    public static void stopCastService(Context context) {
        Intent intent = new Intent(context, BridgeService.class);
        intent.setAction(ACTION_STOP_CAST);
        context.startService(intent);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        activeInstance = this;
        android.content.SharedPreferences prefs = getSharedPreferences(BridgeState.PREFS_NAME, MODE_PRIVATE);
        String savedAppUrl = prefs.getString(BridgeState.PREF_CAST_APP_URL, null);
        if (savedAppUrl != null) {
            BridgeState.setCastAppUrl(savedAppUrl);
        }
        BridgeState.setDesktopUa(prefs.getBoolean(BridgeState.PREF_DESKTOP_UA, false));
        ensureNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            shutdownAndStop();
            return START_NOT_STICKY;
        }
        if (ACTION_STOP_CAST.equals(action)) {
            stopCast();
            return START_STICKY;
        }
        stopping = false;

        int requestedPort = intent != null
                ? intent.getIntExtra(EXTRA_PORT, BridgeState.DEFAULT_PORT)
                : BridgeState.DEFAULT_PORT;
        if (requestedPort < 1024 || requestedPort > 65535) {
            requestedPort = BridgeState.DEFAULT_PORT;
        }
        String initialUrl = intent != null ? intent.getStringExtra(EXTRA_URL) : null;

        startForeground(NOTIFICATION_ID, buildNotification("Starting on 127.0.0.1:" + requestedPort));

        if (server == null || activePort != requestedPort) {
            stopServerOnly();
            activePort = requestedPort;
            ensureHost();
            try {
                server = new LocalBridgeServer(activePort, this);
                server.start();
                BridgeState.update(
                        true, activePort, 0, null, null,
                        null, null, null, null, null, null, null,
                        null, true
                );
                updateNotification();
                requestTileRefresh();
            } catch (IOException e) {
                Log.e(TAG, "Failed to bind 127.0.0.1:" + activePort, e);
                BridgeState.update(
                        false, activePort, 0, false, false,
                        null, null, null, null, null, null, 0,
                        "Port " + activePort + " busy: " + e.getMessage(), false
                );
                shutdownAndStop();
                return START_NOT_STICKY;
            }
        } else {
            ensureHost();
        }

        if (initialUrl != null && !initialUrl.isEmpty() && webViewHost != null) {
            webViewHost.navigate("goto", initialUrl);
        }
        if (ACTION_START_CAST.equals(action)) {
            String castAppUrl = intent != null ? intent.getStringExtra(EXTRA_CAST_APP_URL) : null;
            startCast(castAppUrl);
        }
        return START_STICKY;
    }

    private void ensureHost() {
        if (webViewHost != null) return;
        JpegFrameTransport transport = new JpegFrameTransport(80);
        transport.setFrameListener((jpeg, w, h) -> {
            LocalBridgeServer srv = server;
            if (srv != null) {
                srv.broadcastFrame(jpeg);
            }
        });
        transport.setFpsListener(fps -> BridgeState.update(
                null, null, null, null, null,
                null, null, null, null, null, null, fps,
                null, false
        ));

        webViewHost = new VirtualWebViewHost(this, transport, new VirtualWebViewHost.StateCallback() {
            @Override
            public void onMetadataChanged(
                    String url,
                    String title,
                    int width,
                    int height,
                    boolean squareViewport,
                    int squareSize
            ) {
                LocalBridgeServer srv = server;
                if (srv != null) {
                    srv.broadcastState(null);
                }
                updateNotification();
            }

            @Override
            public void onError(String message) {
                LocalBridgeServer srv = server;
                if (srv != null) {
                    srv.broadcastState(message);
                }
                updateNotification();
            }

            @Override
            public void onInputFocusChanged(
                    boolean editable,
                    String inputType,
                    String inputMode,
                    String enterKeyHint,
                    boolean multiline,
                    int seq,
                    JSONObject rect
            ) {
                LocalBridgeServer srv = server;
                if (srv == null) return;
                try {
                    JSONObject obj = new JSONObject();
                    obj.put("type", "input-focus");
                    obj.put("editable", editable);
                    obj.put("inputType", inputType != null ? inputType : "");
                    obj.put("inputMode", inputMode != null ? inputMode : "");
                    obj.put("enterKeyHint", enterKeyHint != null ? enterKeyHint : "");
                    obj.put("multiline", multiline);
                    obj.put("seq", seq);
                    if (rect != null) {
                        obj.put("rect", rect);
                    }
                    srv.broadcastJson(obj);
                } catch (Throwable ignored) {
                }
            }

            @Override
            public void onEditableRectsChanged(JSONArray rects) {
                LocalBridgeServer srv = server;
                if (srv == null || rects == null) return;
                try {
                    JSONObject obj = new JSONObject();
                    obj.put("type", "editable-rects");
                    obj.put("rects", rects);
                    srv.broadcastJson(obj);
                } catch (Throwable ignored) {
                }
            }
        });
        webViewHost.ensureInitialized();
        if (castHostManager == null) {
            castHostManager = new CastHostManager(webViewHost, snap -> updateNotification());
        }
    }

    public void startCast(String appUrl) {
        ensureHost();
        String norm = BridgeState.normalizeCastAppUrl(appUrl);
        if (norm != null) {
            getSharedPreferences(BridgeState.PREFS_NAME, MODE_PRIVATE)
                    .edit()
                    .putString(BridgeState.PREF_CAST_APP_URL, norm)
                    .apply();
            BridgeState.setCastAppUrl(norm);
        } else {
            norm = BridgeState.get().castAppUrl;
        }
        if (castHostManager != null) {
            castHostManager.startCast(activePort, norm);
        }
    }

    public void setCastAppUrl(String appUrl) {
        String norm = BridgeState.normalizeCastAppUrl(appUrl);
        if (norm == null) return;
        getSharedPreferences(BridgeState.PREFS_NAME, MODE_PRIVATE)
                .edit()
                .putString(BridgeState.PREF_CAST_APP_URL, norm)
                .apply();
        BridgeState.setCastAppUrl(norm);
        if (castHostManager != null) {
            castHostManager.setAppUrl(norm);
        }
    }

    public void stopCast() {
        if (castHostManager != null) {
            castHostManager.stopCast();
        }
    }

    public void attachWebViewToActivity(Activity activity, FrameLayout hostContainer) {
        ensureHost();
        if (webViewHost != null) {
            webViewHost.attachToActivity(activity, hostContainer);
        }
    }

    public void detachWebViewFromActivity(FrameLayout hostContainer) {
        if (webViewHost != null) {
            webViewHost.detachFromActivity(hostContainer);
        }
    }

    public void navigateFromActivity(String action, String url) {
        ensureHost();
        if (webViewHost != null) {
            webViewHost.navigate(action, url);
        }
    }

    public void setViewportFromActivity(Boolean square, Integer size, boolean forceResync) {
        ensureHost();
        if (webViewHost != null) {
            webViewHost.setViewport(square, size, forceResync);
        }
    }

    public void setDesktopUaFromActivity(boolean enabled) {
        getSharedPreferences(BridgeState.PREFS_NAME, MODE_PRIVATE)
                .edit()
                .putBoolean(BridgeState.PREF_DESKTOP_UA, enabled)
                .apply();
        BridgeState.setDesktopUa(enabled);
        if (webViewHost != null) {
            webViewHost.setDesktopUa(enabled);
        }
    }

    public String createManualOfferBlocking(String appUrl) {
        return createCastManualOfferFromHttp(appUrl);
    }

    public boolean acceptManualAnswerBlocking(String answerCode) {
        return acceptCastManualAnswerFromHttp(answerCode);
    }

    private void stopServerOnly() {
        LocalBridgeServer srv = server;
        server = null;
        if (srv != null) {
            srv.stop();
        }
    }

    private void shutdownAndStop() {
        synchronized (notifLock) {
            stopping = true;
            if (activeInstance == this) {
                activeInstance = null;
            }
        }
        BridgeState.update(
                false, activePort, 0, false, false,
                null, null, null, null, null, null, 0,
                null, false
        );
        BridgeState.updateCast("idle", "", 0, 0, "", null, null);

        CastHostManager cm = castHostManager;
        castHostManager = null;
        if (cm != null) {
            cm.release();
        }
        stopServerOnly();
        VirtualWebViewHost host = webViewHost;
        webViewHost = null;
        if (host != null) {
            host.release();
        }
        requestTileRefresh();
        synchronized (notifLock) {
            stopForeground(true);
            cancelNotificationStatic(this);
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        synchronized (notifLock) {
            stopping = true;
            if (activeInstance == this) {
                activeInstance = null;
            }
        }
        CastHostManager cm = castHostManager;
        castHostManager = null;
        if (cm != null) {
            cm.release();
        }
        stopServerOnly();
        VirtualWebViewHost host = webViewHost;
        webViewHost = null;
        if (host != null) {
            host.release();
        }
        BridgeState.update(
                false, activePort, 0, false, false,
                null, null, null, null, null, null, 0,
                null, false
        );
        BridgeState.updateCast("idle", "", 0, 0, "", null, null);
        requestTileRefresh();
        synchronized (notifLock) {
            stopForeground(true);
            cancelNotificationStatic(this);
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // ---- LocalBridgeServer.SessionDelegate ----

    @Override
    public String getTransportId() {
        return webViewHost != null ? webViewHost.getFrameTransport().getTransportId() : "ws-jpeg";
    }

    @Override
    public JSONObject buildStatePayload(boolean streaming, String error) {
        JSONObject obj = new JSONObject();
        try {
            VirtualWebViewHost host = webViewHost;
            obj.put("type", "state");
            obj.put("streaming", streaming);
            obj.put("url", host != null ? host.getCurrentUrl() : BridgeState.DEFAULT_URL);
            obj.put("title", host != null ? host.getCurrentTitle() : "Android WebView");
            obj.put("width", host != null ? host.getWidth() : BridgeState.DEFAULT_SQUARE_SIZE);
            obj.put("height", host != null ? host.getHeight() : BridgeState.DEFAULT_SQUARE_SIZE);
            obj.put("squareViewport", host == null || host.isSquareViewport());
            obj.put("squareSize", host != null ? host.getSquareSize() : BridgeState.DEFAULT_SQUARE_SIZE);
            obj.put("desktopUa", host != null ? host.isDesktopUa() : BridgeState.get().desktopUa);
            obj.put("backend", "android-webview");
            if (error != null && !error.isEmpty()) {
                obj.put("error", error);
            }
        } catch (Throwable ignored) {
        }
        return obj;
    }

    @Override
    public byte[] getLastEncodedFrame() {
        return webViewHost != null ? webViewHost.getFrameTransport().getLastFrame() : null;
    }

    @Override
    public byte[] loadAssetBytes(String assetPath) {
        if (assetPath == null || assetPath.isEmpty()) return null;
        try (InputStream is = getAssets().open(assetPath)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream(16384);
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        } catch (IOException e) {
            Log.w(TAG, "Missing asset " + assetPath + ": " + e.getMessage());
            return null;
        }
    }

    @Override
    public JSONObject getCastStatusJson() {
        return snapshotToCastJson(BridgeState.get());
    }

    @Override
    public JSONObject startCastFromHttp(String appUrl) {
        CastHostManager cm = castHostManager;
        if (cm == null) {
            ensureHost();
            cm = castHostManager;
        }
        BridgeState.Snapshot snap = cm != null
                ? cm.startCastAndAwaitUrl(activePort, appUrl, 2500L)
                : BridgeState.get();
        return snapshotToCastJson(snap);
    }

    @Override
    public void stopCastFromHttp() {
        stopCast();
    }

    @Override
    public String createCastManualOfferFromHttp(String appUrl) {
        CastHostManager cm = castHostManager;
        if (cm == null) {
            ensureHost();
            cm = castHostManager;
        }
        return cm != null ? cm.createManualOffer(activePort, appUrl) : "";
    }

    @Override
    public boolean acceptCastManualAnswerFromHttp(String answerCode) {
        CastHostManager cm = castHostManager;
        return cm != null && cm.acceptManualAnswer(answerCode);
    }

    private static JSONObject snapshotToCastJson(BridgeState.Snapshot snap) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("state", snap.castState);
            obj.put("url", snap.castUrl);
            obj.put("relays", snap.castRelays);
            if (snap.castError != null && !snap.castError.isEmpty()) {
                obj.put("error", snap.castError);
            }
            if (snap.castErrorDetails != null && !snap.castErrorDetails.isEmpty()) {
                obj.put("errorDetails", snap.castErrorDetails);
            }
        } catch (Throwable ignored) {
        }
        return obj;
    }

    @Override
    public void onClientStart(LocalBridgeServer.WsClient client, JSONObject msg) {
        ensureHost();
        if (webViewHost == null) return;
        String url = msg.has("url") ? msg.optString("url", null) : null;
        Boolean square = msg.has("square") ? msg.optBoolean("square", true) : null;
        Integer size = msg.has("size") ? msg.optInt("size", 0) : null;
        webViewHost.startSession(url, square, size);
        JSONArray cachedRects = webViewHost.getLastEditableRects();
        if (cachedRects != null && cachedRects.length() > 0) {
            try {
                JSONObject rectMsg = new JSONObject();
                rectMsg.put("type", "editable-rects");
                rectMsg.put("rects", cachedRects);
                client.enqueueText(rectMsg.toString());
            } catch (Throwable ignored) {
            }
        }
        webViewHost.scheduleEditableRectsScan(250L, true);
    }

    @Override
    public void onClientNavigate(LocalBridgeServer.WsClient client, JSONObject msg) {
        ensureHost();
        if (webViewHost == null) return;
        String action = msg.optString("action", "");
        String url = msg.has("url") ? msg.optString("url", null) : null;
        webViewHost.navigate(action, url);
    }

    @Override
    public void onClientSetViewport(LocalBridgeServer.WsClient client, JSONObject msg) {
        ensureHost();
        if (webViewHost == null) return;
        Boolean square = msg.has("square") ? msg.optBoolean("square", true) : null;
        Integer size = msg.has("size") ? msg.optInt("size", 0) : null;
        boolean forceResync = msg.optBoolean("forceResync", false);
        webViewHost.setViewport(square, size, forceResync);
    }

    @Override
    public void onClientPause(LocalBridgeServer.WsClient client) {
        syncTransportActivity();
    }

    @Override
    public void onClientResume(LocalBridgeServer.WsClient client) {
        syncTransportActivity();
    }

    @Override
    public void onClientInput(LocalBridgeServer.WsClient client, JSONObject msg) {
        if (webViewHost != null) {
            webViewHost.dispatchInput(msg);
        }
    }

    @Override
    public void onClientCountChanged(int totalClients, int streamingClients) {
        BridgeState.update(
                null, null, totalClients, streamingClients > 0, null,
                null, null, null, null, null, null,
                streamingClients == 0 ? 0 : null, null, false
        );
        syncTransportActivity();
        updateNotification();
    }

    private void syncTransportActivity() {
        LocalBridgeServer srv = server;
        VirtualWebViewHost host = webViewHost;
        if (host != null) {
            boolean anyStreaming = srv != null && srv.getStreamingClientCount() > 0;
            host.setStreaming(anyStreaming);
        }
    }

    // ---- Persistent Notification & Tile Sync ----

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm == null) return;
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    getString(R.string.notif_channel_name),
                    NotificationManager.IMPORTANCE_LOW
            );
            ch.setDescription(getString(R.string.notif_channel_desc));
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
    }

    private void updateNotification() {
        synchronized (notifLock) {
            if (stopping || activeInstance != this) return;
            BridgeState.Snapshot snap = BridgeState.get();
            if (!snap.running) return;
            String text;
            if ("connected".equals(snap.castState)) {
                text = "Casting " + snap.title + " • P2P WebRTC";
            } else if ("waiting".equals(snap.castState) || "connecting".equals(snap.castState)) {
                text = "Cast ready — scan QR on iOS / another device";
            } else if (snap.clientCount > 0 && snap.streaming) {
                text = "Streaming " + snap.title + " • 127.0.0.1:" + snap.port;
            } else {
                text = "Ready on ws://127.0.0.1:" + snap.port + "/__remote-browser";
            }
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) {
                nm.notify(NOTIFICATION_ID, buildNotification(text));
            }
        }
    }

    private Notification buildNotification(String contentText) {
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent openPi = PendingIntent.getActivity(this, 1, openIntent, piFlags);

        Intent signinIntent = new Intent(this, MainActivity.class);
        signinIntent.putExtra(MainActivity.EXTRA_OPEN_SIGNIN, true);
        signinIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent signinPi = PendingIntent.getActivity(this, 2, signinIntent, piFlags);

        Intent stopIntent = new Intent(this, BridgeService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 3, stopIntent, piFlags);

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);

        builder.setSmallIcon(R.drawable.ic_bridge_tile)
                .setContentTitle(getString(R.string.app_name))
                .setContentText(contentText)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(openPi)
                .addAction(new Notification.Action.Builder(null, "Sign in", signinPi).build())
                .addAction(new Notification.Action.Builder(null, "Stop", stopPi).build());

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    private void requestTileRefresh() {
        try {
            TileService.requestListeningState(this, new ComponentName(this, BridgeTileService.class));
        } catch (Throwable ignored) {
        }
    }
}
