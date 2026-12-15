package com.ghostcube.bridge;

import android.os.SystemClock;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.webkit.WebView;

import org.json.JSONObject;

/**
 * Translates Ghost Cube remote-browser JSON input messages into native Android
 * MotionEvents, scroll events, KeyEvents, and InputConnection text commits on
 * the hosted WebView. Must be invoked on the main thread.
 */
public final class InputInjector {
    private static final float WHEEL_PIXELS_PER_TICK = 64f;

    private final KeyCharacterMap keyCharacterMap = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD);
    private boolean pointerDown = false;
    private long pointerDownTime = 0L;

    public void reset() {
        pointerDown = false;
        pointerDownTime = 0L;
    }

    public void dispatch(WebView webView, JSONObject msg, int vpWidth, int vpHeight) {
        if (webView == null || msg == null || vpWidth <= 0 || vpHeight <= 0) {
            return;
        }
        String kind = msg.optString("kind", "");
        if (kind.isEmpty()) {
            return;
        }

        switch (kind) {
            case "down":
            case "move":
            case "up":
            case "wheel":
                dispatchPointerOrWheel(webView, kind, msg, vpWidth, vpHeight);
                break;
            case "text":
                dispatchText(webView, msg.optString("text", ""));
                break;
            case "keydown":
            case "keyup":
                dispatchKey(webView, kind, msg);
                break;
            default:
                break;
        }
    }

    private void dispatchPointerOrWheel(
            WebView webView,
            String kind,
            JSONObject msg,
            int vpWidth,
            int vpHeight
    ) {
        double u = clamp01(msg.optDouble("u", 0.0));
        double v = clamp01(msg.optDouble("v", 0.0));
        float x = (float) Math.max(0.0, Math.min(vpWidth - 1.0, u * vpWidth));
        float y = (float) Math.max(0.0, Math.min(vpHeight - 1.0, v * vpHeight));
        long now = SystemClock.uptimeMillis();

        if ("down".equals(kind)) {
            if (!webView.hasFocus()) {
                webView.requestFocus();
            }
            pointerDownTime = now;
            pointerDown = true;
            MotionEvent ev = obtainTouchEvent(pointerDownTime, now, MotionEvent.ACTION_DOWN, x, y);
            try {
                webView.dispatchTouchEvent(ev);
            } finally {
                ev.recycle();
            }
            return;
        }

        if ("move".equals(kind)) {
            if (pointerDown) {
                MotionEvent ev = obtainTouchEvent(pointerDownTime, now, MotionEvent.ACTION_MOVE, x, y);
                try {
                    webView.dispatchTouchEvent(ev);
                } finally {
                    ev.recycle();
                }
            } else {
                MotionEvent ev = obtainMouseEvent(now, now, MotionEvent.ACTION_HOVER_MOVE, x, y, 0f, 0f);
                try {
                    webView.dispatchGenericMotionEvent(ev);
                } finally {
                    ev.recycle();
                }
            }
            return;
        }

        if ("up".equals(kind)) {
            if (pointerDown) {
                MotionEvent ev = obtainTouchEvent(pointerDownTime, now, MotionEvent.ACTION_UP, x, y);
                pointerDown = false;
                try {
                    webView.dispatchTouchEvent(ev);
                } finally {
                    ev.recycle();
                }
            }
            return;
        }

        if ("wheel".equals(kind)) {
            double deltaX = msg.optDouble("deltaX", 0.0);
            double deltaY = msg.optDouble("deltaY", 0.0);
            if (deltaX == 0.0 && deltaY == 0.0) {
                return;
            }
            // Browser positive deltaY scrolls down; Android positive AXIS_VSCROLL scrolls up.
            float vScroll = (float) (-deltaY / WHEEL_PIXELS_PER_TICK);
            float hScroll = (float) (deltaX / WHEEL_PIXELS_PER_TICK);
            MotionEvent ev = obtainMouseEvent(now, now, MotionEvent.ACTION_SCROLL, x, y, hScroll, vScroll);
            try {
                webView.dispatchGenericMotionEvent(ev);
            } finally {
                ev.recycle();
            }
        }
    }

    private void dispatchText(WebView webView, String text) {
        if (text == null || text.isEmpty()) {
            return;
        }
        if (!webView.hasFocus()) {
            webView.requestFocus();
        }
        EditorInfo editorInfo = new EditorInfo();
        InputConnection ic = webView.onCreateInputConnection(editorInfo);
        if (ic != null) {
            if (ic.commitText(text, 1)) {
                return;
            }
        }
        KeyEvent[] events = keyCharacterMap.getEvents(text.toCharArray());
        if (events != null) {
            for (KeyEvent event : events) {
                webView.dispatchKeyEvent(event);
            }
        }
    }

    private void dispatchKey(WebView webView, String kind, JSONObject msg) {
        String key = msg.optString("key", "");
        String code = msg.optString("code", "");
        boolean isDown = "keydown".equals(kind);
        int action = isDown ? KeyEvent.ACTION_DOWN : KeyEvent.ACTION_UP;
        int meta = buildMetaState(msg);
        boolean hasControlMod = msg.optBoolean("ctrlKey", false)
                || msg.optBoolean("altKey", false)
                || msg.optBoolean("metaKey", false);

        int keyCode = mapWebKeyToAndroidKeyCode(key, code);
        if (keyCode != KeyEvent.KEYCODE_UNKNOWN) {
            long now = SystemClock.uptimeMillis();
            int repeat = msg.optBoolean("repeat", false) ? 1 : 0;
            KeyEvent ev = new KeyEvent(now, now, action, keyCode, repeat, meta);
            webView.dispatchKeyEvent(ev);
            return;
        }

        // Single printable non-alphanumeric Unicode characters (punctuation, symbols, etc.).
        if (isDown && !hasControlMod && key.length() == 1) {
            dispatchText(webView, key);
        }
    }

    private static int buildMetaState(JSONObject msg) {
        int meta = 0;
        if (msg.optBoolean("shiftKey", false)) meta |= KeyEvent.META_SHIFT_ON | KeyEvent.META_SHIFT_LEFT_ON;
        if (msg.optBoolean("ctrlKey", false)) meta |= KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON;
        if (msg.optBoolean("altKey", false)) meta |= KeyEvent.META_ALT_ON | KeyEvent.META_ALT_LEFT_ON;
        if (msg.optBoolean("metaKey", false)) meta |= KeyEvent.META_META_ON | KeyEvent.META_META_LEFT_ON;
        return meta;
    }

    private static int mapWebKeyToAndroidKeyCode(String key, String code) {
        switch (key) {
            case "Enter": return KeyEvent.KEYCODE_ENTER;
            case "Backspace": return KeyEvent.KEYCODE_DEL;
            case "Delete": return KeyEvent.KEYCODE_FORWARD_DEL;
            case "Tab": return KeyEvent.KEYCODE_TAB;
            case "Escape": return KeyEvent.KEYCODE_ESCAPE;
            case "ArrowUp": return KeyEvent.KEYCODE_DPAD_UP;
            case "ArrowDown": return KeyEvent.KEYCODE_DPAD_DOWN;
            case "ArrowLeft": return KeyEvent.KEYCODE_DPAD_LEFT;
            case "ArrowRight": return KeyEvent.KEYCODE_DPAD_RIGHT;
            case "Home": return KeyEvent.KEYCODE_MOVE_HOME;
            case "End": return KeyEvent.KEYCODE_MOVE_END;
            case "PageUp": return KeyEvent.KEYCODE_PAGE_UP;
            case "PageDown": return KeyEvent.KEYCODE_PAGE_DOWN;
            case " ": return KeyEvent.KEYCODE_SPACE;
            default: break;
        }
        if (key.length() == 1) {
            char c = key.charAt(0);
            if (c >= 'a' && c <= 'z') return KeyEvent.KEYCODE_A + (c - 'a');
            if (c >= 'A' && c <= 'Z') return KeyEvent.KEYCODE_A + (c - 'A');
            if (c >= '0' && c <= '9') return KeyEvent.KEYCODE_0 + (c - '0');
        }
        if ("Space".equals(code)) return KeyEvent.KEYCODE_SPACE;
        return KeyEvent.KEYCODE_UNKNOWN;
    }

    private static MotionEvent obtainTouchEvent(long downTime, long eventTime, int action, float x, float y) {
        MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[1];
        props[0] = new MotionEvent.PointerProperties();
        props[0].id = 0;
        props[0].toolType = MotionEvent.TOOL_TYPE_FINGER;

        MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[1];
        coords[0] = new MotionEvent.PointerCoords();
        coords[0].x = x;
        coords[0].y = y;
        coords[0].pressure = action == MotionEvent.ACTION_UP ? 0f : 1f;
        coords[0].size = 0.1f;

        return MotionEvent.obtain(
                downTime,
                eventTime,
                action,
                1,
                props,
                coords,
                0,
                0,
                1f,
                1f,
                0,
                0,
                InputDevice.SOURCE_TOUCHSCREEN,
                0
        );
    }

    private static MotionEvent obtainMouseEvent(
            long downTime,
            long eventTime,
            int action,
            float x,
            float y,
            float hScroll,
            float vScroll
    ) {
        MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[1];
        props[0] = new MotionEvent.PointerProperties();
        props[0].id = 0;
        props[0].toolType = MotionEvent.TOOL_TYPE_MOUSE;

        MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[1];
        coords[0] = new MotionEvent.PointerCoords();
        coords[0].x = x;
        coords[0].y = y;
        if (action == MotionEvent.ACTION_SCROLL) {
            coords[0].setAxisValue(MotionEvent.AXIS_HSCROLL, hScroll);
            coords[0].setAxisValue(MotionEvent.AXIS_VSCROLL, vScroll);
        }

        return MotionEvent.obtain(
                downTime,
                eventTime,
                action,
                1,
                props,
                coords,
                0,
                0,
                1f,
                1f,
                0,
                0,
                InputDevice.SOURCE_MOUSE,
                0
        );
    }

    private static double clamp01(double v) {
        if (Double.isNaN(v) || Double.isInfinite(v)) return 0.0;
        return Math.max(0.0, Math.min(1.0, v));
    }
}
