package com.ghostcube.bridge;

import android.os.Handler;
import android.os.Looper;

import java.util.concurrent.CopyOnWriteArraySet;

/**
 * Shared observable runtime state for the Ghost Cube Android Bridge.
 * Thread-safe; listeners are always dispatched on the Android main thread.
 */
public final class BridgeState {
    public static final String VERSION = "0.4.0";
    public static final int DEFAULT_PORT = 17420;
    public static final String DEFAULT_URL = "https://www.google.com/";
    public static final String DEFAULT_CAST_APP_URL = "https://aquaductape.github.io/ghost-cube/";
    public static final String LOCAL_CAST_APP_URL = "http://localhost:5173/";
    public static final String LAN_CAST_APP_URL = "http://192.168.1.195:5173/";
    public static final String PREFS_NAME = "ghost_cube_bridge_prefs";
    public static final String PREF_CAST_APP_URL = "cast_app_url";
    public static final String PREF_DESKTOP_UA = "desktop_ua";
    public static final int DEFAULT_SQUARE_SIZE = 900;
    public static final int WIDE_WIDTH = 1280;
    public static final int WIDE_HEIGHT = 720;
    public static final int VIEWPORT_MIN = 360;
    public static final int VIEWPORT_MAX = 1440;
    public static final int VIRTUAL_DENSITY_DPI = 240; // 1.5x scale (600x600 CSS px at 900x900)

    public static final class Snapshot {
        public final boolean running;
        public final int port;
        public final int clientCount;
        public final boolean streaming;
        public final boolean signinOpen;
        public final String url;
        public final String title;
        public final int width;
        public final int height;
        public final boolean squareViewport;
        public final int squareSize;
        public final boolean desktopUa;
        public final int fps;
        public final String error;

        // Cross-device P2P WebRTC Cast state (e.g. Android Bridge -> iOS Safari)
        public final String castAppUrl;
        public final String castState; // idle | waiting | connecting | connected | error
        public final String castUrl;
        public final int castRelays;
        public final int castQrViewSize;
        public final String castQrPath;
        public final String castError;
        public final String castErrorDetails;

        public Snapshot(
                boolean running,
                int port,
                int clientCount,
                boolean streaming,
                boolean signinOpen,
                String url,
                String title,
                int width,
                int height,
                boolean squareViewport,
                int squareSize,
                boolean desktopUa,
                int fps,
                String error,
                String castAppUrl,
                String castState,
                String castUrl,
                int castRelays,
                int castQrViewSize,
                String castQrPath,
                String castError,
                String castErrorDetails
        ) {
            this.running = running;
            this.port = port;
            this.clientCount = clientCount;
            this.streaming = streaming;
            this.signinOpen = signinOpen;
            this.url = url;
            this.title = title;
            this.width = width;
            this.height = height;
            this.squareViewport = squareViewport;
            this.squareSize = squareSize;
            this.desktopUa = desktopUa;
            this.fps = fps;
            this.error = error;
            this.castAppUrl = (castAppUrl != null && !castAppUrl.isEmpty()) ? castAppUrl : DEFAULT_CAST_APP_URL;
            this.castState = castState != null ? castState : "idle";
            this.castUrl = castUrl != null ? castUrl : "";
            this.castRelays = castRelays;
            this.castQrViewSize = castQrViewSize;
            this.castQrPath = castQrPath != null ? castQrPath : "";
            this.castError = castError;
            this.castErrorDetails = castErrorDetails;
        }
    }

    public interface Listener {
        void onStateChanged(Snapshot snapshot);
    }

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final CopyOnWriteArraySet<Listener> LISTENERS = new CopyOnWriteArraySet<>();

    private static volatile Snapshot current = new Snapshot(
            false,
            DEFAULT_PORT,
            0,
            false,
            false,
            DEFAULT_URL,
            "Android WebView",
            DEFAULT_SQUARE_SIZE,
            DEFAULT_SQUARE_SIZE,
            true,
            DEFAULT_SQUARE_SIZE,
            false,
            0,
            null,
            DEFAULT_CAST_APP_URL,
            "idle",
            "",
            0,
            0,
            "",
            null,
            null
    );

    private BridgeState() {}

    public static Snapshot get() {
        return current;
    }

    public static void addListener(Listener listener) {
        LISTENERS.add(listener);
        final Snapshot snap = current;
        MAIN.post(() -> listener.onStateChanged(snap));
    }

    public static void removeListener(Listener listener) {
        LISTENERS.remove(listener);
    }

    private static void publish(Snapshot next) {
        current = next;
        MAIN.post(() -> {
            for (Listener l : LISTENERS) {
                try {
                    l.onStateChanged(next);
                } catch (Throwable ignored) {
                    // Keep notifying remaining listeners.
                }
            }
        });
    }

    public static synchronized void update(
            Boolean running,
            Integer port,
            Integer clientCount,
            Boolean streaming,
            Boolean signinOpen,
            String url,
            String title,
            Integer width,
            Integer height,
            Boolean squareViewport,
            Integer squareSize,
            Integer fps,
            String error,
            boolean clearError
    ) {
        Snapshot prev = current;
        Snapshot next = new Snapshot(
                running != null ? running : prev.running,
                port != null ? port : prev.port,
                clientCount != null ? clientCount : prev.clientCount,
                streaming != null ? streaming : prev.streaming,
                signinOpen != null ? signinOpen : prev.signinOpen,
                url != null ? url : prev.url,
                title != null ? title : prev.title,
                width != null ? width : prev.width,
                height != null ? height : prev.height,
                squareViewport != null ? squareViewport : prev.squareViewport,
                squareSize != null ? squareSize : prev.squareSize,
                prev.desktopUa,
                fps != null ? fps : prev.fps,
                clearError ? null : (error != null ? error : prev.error),
                prev.castAppUrl,
                prev.castState,
                prev.castUrl,
                prev.castRelays,
                prev.castQrViewSize,
                prev.castQrPath,
                prev.castError,
                prev.castErrorDetails
        );
        publish(next);
    }

    public static synchronized void updateCast(
            String castState,
            String castUrl,
            int castRelays,
            int castQrViewSize,
            String castQrPath,
            String castError,
            String castErrorDetails
    ) {
        Snapshot prev = current;
        String nextState = (castState != null && !castState.isEmpty()) ? castState : "idle";
        boolean idle = "idle".equals(nextState);
        Snapshot next = new Snapshot(
                prev.running,
                prev.port,
                prev.clientCount,
                prev.streaming,
                prev.signinOpen,
                prev.url,
                prev.title,
                prev.width,
                prev.height,
                prev.squareViewport,
                prev.squareSize,
                prev.desktopUa,
                prev.fps,
                prev.error,
                prev.castAppUrl,
                nextState,
                idle ? "" : (castUrl != null ? castUrl : prev.castUrl),
                idle ? 0 : Math.max(0, castRelays),
                idle ? 0 : (castQrViewSize > 0 ? castQrViewSize : prev.castQrViewSize),
                idle ? "" : (castQrPath != null && !castQrPath.isEmpty() ? castQrPath : prev.castQrPath),
                idle ? null : (castError != null && !castError.isEmpty() ? castError : null),
                idle ? null : (castErrorDetails != null && !castErrorDetails.isEmpty() ? castErrorDetails : null)
        );
        publish(next);
    }

    public static String normalizeCastAppUrl(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
            return null;
        }
        try {
            java.net.URI uri = new java.net.URI(trimmed);
            String scheme = uri.getScheme();
            String authority = uri.getRawAuthority();
            if (scheme == null || authority == null || authority.isEmpty()) return null;
            String path = uri.getRawPath();
            if (path == null || path.isEmpty()) path = "/";
            return scheme.toLowerCase(java.util.Locale.US) + "://" + authority + path;
        } catch (Throwable ignored) {
            return null;
        }
    }

    public static synchronized void setCastAppUrl(String castAppUrl) {
        String norm = normalizeCastAppUrl(castAppUrl);
        if (norm == null) return;
        Snapshot prev = current;
        if (norm.equals(prev.castAppUrl)) return;
        Snapshot next = new Snapshot(
                prev.running,
                prev.port,
                prev.clientCount,
                prev.streaming,
                prev.signinOpen,
                prev.url,
                prev.title,
                prev.width,
                prev.height,
                prev.squareViewport,
                prev.squareSize,
                prev.desktopUa,
                prev.fps,
                prev.error,
                norm,
                prev.castState,
                prev.castUrl,
                prev.castRelays,
                prev.castQrViewSize,
                prev.castQrPath,
                prev.castError,
                prev.castErrorDetails
        );
        publish(next);
    }

    public static synchronized void setDesktopUa(boolean desktopUa) {
        Snapshot prev = current;
        if (desktopUa == prev.desktopUa) return;
        Snapshot next = new Snapshot(
                prev.running,
                prev.port,
                prev.clientCount,
                prev.streaming,
                prev.signinOpen,
                prev.url,
                prev.title,
                prev.width,
                prev.height,
                prev.squareViewport,
                prev.squareSize,
                desktopUa,
                prev.fps,
                prev.error,
                prev.castAppUrl,
                prev.castState,
                prev.castUrl,
                prev.castRelays,
                prev.castQrViewSize,
                prev.castQrPath,
                prev.castError,
                prev.castErrorDetails
        );
        publish(next);
    }
}
