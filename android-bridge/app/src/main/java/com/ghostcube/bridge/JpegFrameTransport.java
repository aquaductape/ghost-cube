package com.ghostcube.bridge;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.util.Log;
import android.view.Surface;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * ImageReader-backed JPEG frame transport with single-slot drop-stale backpressure.
 *
 * Runs all pixel reads and JPEG compression on a dedicated HandlerThread so the
 * Android main thread / WebView UI thread is never blocked.
 */
public final class JpegFrameTransport implements FrameTransport {
    private static final String TAG = "GhostCubeJpeg";
    private static final int DEFAULT_JPEG_QUALITY = 80;
    private static final int SETTLE_JPEG_QUALITY = 94;
    private static final long SETTLE_DELAY_MS = 280L;
    private static final long MIN_FRAME_INTERVAL_MS = 16L; // Cap at ~60fps
    private static final int MAX_IMAGES = 3;

    private final int jpegQuality;
    private final HandlerThread encoderThread;
    private final Handler encoderHandler;
    private final Object readerLock = new Object();

    private ImageReader imageReader;
    private int currentWidth = 0;
    private int currentHeight = 0;

    // Reusable encoder buffers (accessed only on encoderThread).
    private Bitmap rawBitmap;
    private Bitmap croppedBitmap;
    private Bitmap lastCompressedBitmap;
    private int lastCompressedW = 0;
    private int lastCompressedH = 0;
    private Canvas cropCanvas;
    private final Rect cropRect = new Rect();
    private final ByteArrayOutputStream jpegStream = new ByteArrayOutputStream(65536);
    private long lastEmitMs = 0L;
    private long fpsWindowStartMs = 0L;
    private int fpsFrameCount = 0;
    private final Runnable settleRunnable = this::emitSettleFrameOnEncoderThread;

    private final AtomicBoolean active = new AtomicBoolean(false);
    private final AtomicBoolean released = new AtomicBoolean(false);
    private volatile FrameListener frameListener;
    private volatile FpsListener fpsListener;
    private volatile byte[] lastFrame;

    public JpegFrameTransport() {
        this(DEFAULT_JPEG_QUALITY);
    }

    public JpegFrameTransport(int jpegQuality) {
        this.jpegQuality = Math.max(40, Math.min(95, jpegQuality));
        this.encoderThread = new HandlerThread("GhostCubeFrameEncoder");
        this.encoderThread.start();
        this.encoderHandler = new Handler(this.encoderThread.getLooper());
    }

    @Override
    public String getTransportId() {
        return "ws-jpeg";
    }

    @Override
    public Surface configureSurface(int width, int height) {
        synchronized (readerLock) {
            if (released.get()) {
                return null;
            }
            if (imageReader != null && currentWidth == width && currentHeight == height) {
                return imageReader.getSurface();
            }
            final ImageReader oldReader = imageReader;
            ImageReader nextReader = ImageReader.newInstance(
                    width,
                    height,
                    PixelFormat.RGBA_8888,
                    MAX_IMAGES
            );
            nextReader.setOnImageAvailableListener(this::onImageAvailable, encoderHandler);
            imageReader = nextReader;
            currentWidth = width;
            currentHeight = height;
            lastFrame = null;
            encoderHandler.removeCallbacks(settleRunnable);
            encoderHandler.post(() -> {
                lastCompressedBitmap = null;
                lastCompressedW = 0;
                lastCompressedH = 0;
            });
            if (oldReader != null) {
                encoderHandler.post(() -> {
                    try {
                        oldReader.close();
                    } catch (Throwable ignored) {
                    }
                });
            }
            return nextReader.getSurface();
        }
    }

    @Override
    public void setActive(boolean isActive) {
        boolean prev = active.getAndSet(isActive);
        if (!isActive) {
            encoderHandler.removeCallbacks(settleRunnable);
        }
        if (!isActive && prev) {
            FpsListener fl = fpsListener;
            if (fl != null) fl.onFpsSample(0);
        }
    }

    @Override
    public void setFrameListener(FrameListener listener) {
        this.frameListener = listener;
    }

    @Override
    public void setFpsListener(FpsListener listener) {
        this.fpsListener = listener;
    }

    @Override
    public byte[] getLastFrame() {
        return lastFrame;
    }

    private void onImageAvailable(ImageReader reader) {
        if (released.get()) {
            drainQuietly(reader);
            return;
        }
        Image image = null;
        try {
            image = reader.acquireLatestImage();
            if (image == null) {
                return;
            }

            // If paused/idle and we already captured an initial snapshot, skip encoding to save CPU.
            boolean isActive = active.get();
            if (!isActive && lastFrame != null) {
                return;
            }

            long now = SystemClock.uptimeMillis();
            if (isActive && (now - lastEmitMs) < MIN_FRAME_INTERVAL_MS && lastFrame != null) {
                return;
            }

            int width = image.getWidth();
            int height = image.getHeight();
            if (width <= 0 || height <= 0) {
                return;
            }

            Image.Plane[] planes = image.getPlanes();
            if (planes == null || planes.length == 0) {
                return;
            }
            Image.Plane plane = planes[0];
            ByteBuffer buffer = plane.getBuffer();
            if (buffer == null) {
                return;
            }
            int pixelStride = plane.getPixelStride();
            int rowStride = plane.getRowStride();
            if (pixelStride <= 0 || rowStride < width * pixelStride) {
                return;
            }
            int rowPadding = rowStride - pixelStride * width;
            int strideWidth = width + (rowPadding / pixelStride);

            if (rawBitmap == null || rawBitmap.getWidth() != strideWidth || rawBitmap.getHeight() != height) {
                if (rawBitmap != null) rawBitmap.recycle();
                rawBitmap = Bitmap.createBitmap(strideWidth, height, Bitmap.Config.ARGB_8888);
            }
            buffer.rewind();
            rawBitmap.copyPixelsFromBuffer(buffer);

            Bitmap toCompress;
            if (strideWidth == width) {
                toCompress = rawBitmap;
            } else {
                if (croppedBitmap == null || croppedBitmap.getWidth() != width || croppedBitmap.getHeight() != height) {
                    if (croppedBitmap != null) croppedBitmap.recycle();
                    croppedBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
                    cropCanvas = new Canvas(croppedBitmap);
                }
                cropRect.set(0, 0, width, height);
                cropCanvas.drawBitmap(rawBitmap, cropRect, cropRect, null);
                toCompress = croppedBitmap;
            }

            jpegStream.reset();
            if (!toCompress.compress(Bitmap.CompressFormat.JPEG, jpegQuality, jpegStream)) {
                return;
            }
            byte[] jpeg = jpegStream.toByteArray();
            if (jpeg.length < 4) {
                return;
            }

            lastFrame = jpeg;
            lastEmitMs = now;
            lastCompressedBitmap = toCompress;
            lastCompressedW = width;
            lastCompressedH = height;

            encoderHandler.removeCallbacks(settleRunnable);
            if (isActive) {
                FrameListener listener = frameListener;
                if (listener != null) {
                    listener.onEncodedFrame(jpeg, width, height);
                }
                updateFps(now);
                if (jpegQuality < SETTLE_JPEG_QUALITY) {
                    encoderHandler.postDelayed(settleRunnable, SETTLE_DELAY_MS);
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "Frame encode skipped: " + t.getMessage());
        } finally {
            if (image != null) {
                try {
                    image.close();
                } catch (Throwable ignored) {
                }
            }
        }
    }

    private void emitSettleFrameOnEncoderThread() {
        if (released.get() || !active.get()) return;
        Bitmap bmp = lastCompressedBitmap;
        int w = lastCompressedW;
        int h = lastCompressedH;
        if (bmp == null || bmp.isRecycled() || w <= 0 || h <= 0) return;
        try {
            jpegStream.reset();
            if (!bmp.compress(Bitmap.CompressFormat.JPEG, SETTLE_JPEG_QUALITY, jpegStream)) {
                return;
            }
            byte[] jpeg = jpegStream.toByteArray();
            if (jpeg.length < 4) return;
            lastFrame = jpeg;
            FrameListener listener = frameListener;
            if (listener != null && active.get()) {
                listener.onEncodedFrame(jpeg, w, h);
            }
        } catch (Throwable ignored) {
        }
    }

    private void updateFps(long nowMs) {
        if (fpsWindowStartMs == 0L) {
            fpsWindowStartMs = nowMs;
            fpsFrameCount = 1;
            return;
        }
        fpsFrameCount++;
        long elapsed = nowMs - fpsWindowStartMs;
        if (elapsed >= 1000L) {
            int fps = Math.round((fpsFrameCount * 1000f) / Math.max(1L, elapsed));
            fpsWindowStartMs = nowMs;
            fpsFrameCount = 0;
            FpsListener fl = fpsListener;
            if (fl != null) {
                fl.onFpsSample(fps);
            }
        }
    }

    private void drainQuietly(ImageReader reader) {
        try {
            Image img = reader.acquireLatestImage();
            if (img != null) img.close();
        } catch (Throwable ignored) {
        }
    }

    @Override
    public void release() {
        if (!released.compareAndSet(false, true)) {
            return;
        }
        active.set(false);
        frameListener = null;
        fpsListener = null;
        encoderHandler.removeCallbacks(settleRunnable);
        synchronized (readerLock) {
            final ImageReader r = imageReader;
            imageReader = null;
            encoderHandler.post(() -> {
                lastCompressedBitmap = null;
                lastCompressedW = 0;
                lastCompressedH = 0;
                if (r != null) {
                    try {
                        r.close();
                    } catch (Throwable ignored) {
                    }
                }
                if (rawBitmap != null) {
                    rawBitmap.recycle();
                    rawBitmap = null;
                }
                if (croppedBitmap != null) {
                    croppedBitmap.recycle();
                    croppedBitmap = null;
                }
                encoderThread.quitSafely();
            });
        }
    }
}
