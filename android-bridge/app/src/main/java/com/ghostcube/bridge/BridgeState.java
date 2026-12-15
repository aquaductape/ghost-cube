package com.ghostcube.bridge;

import android.os.Handler;
import android.os.Looper;

import java.util.concurrent.CopyOnWriteArraySet;

/**
 * Shared observable runtime state for the Ghost Cube Android Bridge.
 * Thread-safe; listeners are always dispatched on the Android main thread.
 */
public final class BridgeState {
    public static final String VERSION = "0.1.0";
    public static final int DEFAULT_PORT = 17420;
    public static final String DEFAULT_URL = "https://www.google.com/";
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
        public final int fps;
        public final String error;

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
                int fps,
                String error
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
            this.fps = fps;
            this.error = error;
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
            0,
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
                fps != null ? fps : prev.fps,
                clearError ? null : (error != null ? error : prev.error)
        );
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
}
