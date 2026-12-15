package com.ghostcube.bridge;

import android.view.Surface;

/**
 * Modular frame transport boundary between the VirtualDisplay/WebView renderer
 * and the client streaming layer.
 *
 * The default implementation ({@link JpegFrameTransport}) captures RGBA frames
 * via ImageReader and encodes loopback JPEG payloads. A future WebRTC H.264
 * implementation can supply a hardware Surface encoder via the same interface.
 */
public interface FrameTransport {
    interface FrameListener {
        void onEncodedFrame(byte[] payload, int width, int height);
    }

    interface FpsListener {
        void onFpsSample(int fps);
    }

    /** Short protocol transport id advertised in /__remote-browser/status. */
    String getTransportId();

    /**
     * Returns a Surface sized to {@code width x height} for VirtualDisplay output.
     * Reallocates internal buffers when dimensions change.
     */
    Surface configureSurface(int width, int height);

    /** Enable or pause frame emission without tearing down the Surface. */
    void setActive(boolean active);

    /** Register callback invoked on an encoder thread for each encoded frame. */
    void setFrameListener(FrameListener listener);

    /** Optional FPS telemetry callback (invoked roughly once per second). */
    void setFpsListener(FpsListener listener);

    /** Returns the most recently encoded frame for instant replay on connect/resume. */
    byte[] getLastFrame();

    /** Release surfaces, buffers, and background threads. */
    void release();
}
