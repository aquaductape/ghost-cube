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

import org.json.JSONObject;

import java.io.IOException;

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
    public static final String EXTRA_PORT = "port";
    public static final String EXTRA_URL = "url";

    private static volatile BridgeService activeInstance;

    private VirtualWebViewHost webViewHost;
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
        Intent intent = new Intent(context, BridgeService.class);
        intent.setAction(ACTION_STOP);
        context.startService(intent);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        activeInstance = this;
        ensureNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_STOP.equals(action)) {
            shutdownAndStop();
            return START_NOT_STICKY;
        }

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
                    int seq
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
                    srv.broadcastJson(obj);
                } catch (Throwable ignored) {
                }
            }
        });
        webViewHost.ensureInitialized();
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

    private void stopServerOnly() {
        LocalBridgeServer srv = server;
        server = null;
        if (srv != null) {
            srv.stop();
        }
    }

    private void shutdownAndStop() {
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
        requestTileRefresh();
        stopForeground(true);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        stopServerOnly();
        VirtualWebViewHost host = webViewHost;
        webViewHost = null;
        if (host != null) {
            host.release();
        }
        if (activeInstance == this) {
            activeInstance = null;
        }
        BridgeState.update(
                false, activePort, 0, false, false,
                null, null, null, null, null, null, 0,
                null, false
        );
        requestTileRefresh();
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
    public void onClientStart(LocalBridgeServer.WsClient client, JSONObject msg) {
        ensureHost();
        if (webViewHost == null) return;
        String url = msg.has("url") ? msg.optString("url", null) : null;
        Boolean square = msg.has("square") ? msg.optBoolean("square", true) : null;
        Integer size = msg.has("size") ? msg.optInt("size", 0) : null;
        webViewHost.startSession(url, square, size);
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
        webViewHost.setViewport(square, size);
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
        BridgeState.Snapshot snap = BridgeState.get();
        if (!snap.running) return;
        String text;
        if (snap.clientCount > 0 && snap.streaming) {
            text = "Streaming " + snap.title + " • 127.0.0.1:" + snap.port;
        } else {
            text = "Ready on ws://127.0.0.1:" + snap.port + "/__remote-browser";
        }
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) {
            nm.notify(NOTIFICATION_ID, buildNotification(text));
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
