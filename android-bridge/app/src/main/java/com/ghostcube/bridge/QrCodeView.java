package com.ghostcube.bridge;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.view.View;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Lightweight native QR code View rendering the horizontal-run SVG path emitted
 * by Ghost Cube's ISO QR encoder (`M<x> <y>h<w>v1h-<w>z`) directly onto Canvas
 * with crisp module alignment for instant iPhone / Android camera scanning.
 */
public final class QrCodeView extends View {
    private static final Pattern RUN_PATTERN = Pattern.compile("M(\\d+) (\\d+)h(\\d+)");

    private final Paint bgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint fgPaint = new Paint();
    private final RectF cardRect = new RectF();
    private final List<int[]> runs = new ArrayList<>();

    private int viewSize = 0;
    private String lastPath = "";

    public QrCodeView(Context context) {
        super(context);
        bgPaint.setColor(Color.WHITE);
        bgPaint.setStyle(Paint.Style.FILL);
        fgPaint.setColor(Color.BLACK);
        fgPaint.setStyle(Paint.Style.FILL);
        fgPaint.setAntiAlias(false);
    }

    public void setQrData(int nextViewSize, String path) {
        String safePath = path != null ? path : "";
        if (nextViewSize == this.viewSize && safePath.equals(this.lastPath)) {
            return;
        }
        this.viewSize = Math.max(0, nextViewSize);
        this.lastPath = safePath;
        this.runs.clear();
        if (this.viewSize > 0 && !safePath.isEmpty()) {
            Matcher m = RUN_PATTERN.matcher(safePath);
            while (m.find()) {
                try {
                    int x = Integer.parseInt(m.group(1));
                    int y = Integer.parseInt(m.group(2));
                    int w = Integer.parseInt(m.group(3));
                    runs.add(new int[]{x, y, w});
                } catch (NumberFormatException ignored) {
                }
            }
        }
        invalidate();
    }

    @Override
    protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        int w = getWidth();
        int h = getHeight();
        if (w <= 0 || h <= 0) return;

        float radius = Math.min(w, h) * 0.055f;
        cardRect.set(0, 0, w, h);
        canvas.drawRoundRect(cardRect, radius, radius, bgPaint);

        if (viewSize <= 0 || runs.isEmpty()) {
            return;
        }

        float size = Math.min(w, h);
        float cell = size / (float) viewSize;
        float ox = (w - size) * 0.5f;
        float oy = (h - size) * 0.5f;

        for (int i = 0; i < runs.size(); i++) {
            int[] run = runs.get(i);
            float left = ox + run[0] * cell;
            float top = oy + run[1] * cell;
            float right = ox + (run[0] + run[2]) * cell;
            float bottom = oy + (run[1] + 1) * cell;
            canvas.drawRect(left, top, right, bottom, fgPaint);
        }
    }
}
