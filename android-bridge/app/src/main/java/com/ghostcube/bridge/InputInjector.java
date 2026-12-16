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

import java.util.Locale;

/**
 * Translates Ghost Cube remote-browser / WebRTC Cast JSON input messages into
 * native Android MotionEvents, smart hybrid smooth scrolling (matching
 * `scripts/remote-browser-server.mjs`), scroll-axis latching (matching
 * `extension/background.js`), KeyEvents, and InputConnection text commits on
 * the hosted WebView. Must be invoked on the main thread.
 */
public final class InputInjector {
    private static final float WHEEL_PIXELS_PER_TICK = 64f;

    // Mirror desktop bridge scroll-axis latching so tiny diagonal drift over
    // horizontal `scroll-snap` carousels never locks vertical page scrolling.
    private static final long WHEEL_LATCH_IDLE_MS = 180L;
    private static final double WHEEL_LATCH_COMMIT_PX = 4.0;
    private static final double WHEEL_LATCH_BREAK_PX = 10.0;

    // Smart hybrid wheel helper matching scripts/remote-browser-server.mjs:
    // dispatches a real WheelEvent + instant scrollBy across Shadow DOM and
    // same-origin iframes (bypassing Android WebView's coarse discrete wheel
    // tick steps), and returns false to fall back to native ACTION_SCROLL for
    // <canvas>/WebGL maps, cross-origin iframes, and non-scrollable web apps.
    private static final String HYBRID_WHEEL_INSTALL_EXPR =
            "window.__ghostFastWheel || (window.__ghostFastWheel = (u, v, dx, dy) => {"
            + "try {"
            + "const vw = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);"
            + "const vh = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);"
            + "let doc = document;"
            + "let cx = Math.max(0, Math.min(vw - 1, u * vw));"
            + "let cy = Math.max(0, Math.min(vh - 1, v * vh));"
            + "let el = doc.elementFromPoint(cx, cy);"
            + "for (let d = 0; d < 8 && el; d++) {"
            + "  if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {"
            + "    const inner = el.shadowRoot.elementFromPoint(cx, cy);"
            + "    if (!inner || inner === el) break;"
            + "    el = inner; continue;"
            + "  }"
            + "  if (el.tagName === 'IFRAME') {"
            + "    try {"
            + "      const innerDoc = el.contentDocument;"
            + "      if (!innerDoc) return false;"
            + "      const r = el.getBoundingClientRect();"
            + "      cx -= r.left; cy -= r.top;"
            + "      const inner = innerDoc.elementFromPoint(cx, cy);"
            + "      if (!inner) return false;"
            + "      doc = innerDoc; el = inner; continue;"
            + "    } catch (_) { return false; }"
            + "  }"
            + "  break;"
            + "}"
            + "if (!el) el = doc.scrollingElement || doc.documentElement || doc.body;"
            + "if (!el || el.tagName === 'IFRAME' || el.tagName === 'OBJECT' || el.tagName === 'EMBED') return false;"
            + "const root = doc.scrollingElement || doc.documentElement;"
            + "if (el.tagName === 'CANVAS' && (!root || (root.scrollHeight <= root.clientHeight + 1 && root.scrollWidth <= root.clientWidth + 1))) return false;"
            + "const win = doc.defaultView || window;"
            + "const ev = new win.WheelEvent('wheel', { bubbles: true, cancelable: true, composed: true, view: win, clientX: cx, clientY: cy, deltaX: dx, deltaY: dy, deltaMode: 0 });"
            + "el.dispatchEvent(ev);"
            + "if (ev.defaultPrevented) return true;"
            + "let remX = dx, remY = dy, moved = false, cur = el;"
            + "while (cur && cur !== root && (remX !== 0 || remY !== 0)) {"
            + "  const st = win.getComputedStyle(cur);"
            + "  const canY = remY !== 0 && (st.overflowY === 'auto' || st.overflowY === 'scroll' || st.overflowY === 'overlay') && cur.scrollHeight > cur.clientHeight + 1;"
            + "  const canX = remX !== 0 && (st.overflowX === 'auto' || st.overflowX === 'scroll' || st.overflowX === 'overlay') && cur.scrollWidth > cur.clientWidth + 1;"
            + "  if (canY || canX) {"
            + "    const oy = cur.scrollTop, ox = cur.scrollLeft;"
            + "    cur.scrollBy({ left: canX ? remX : 0, top: canY ? remY : 0, behavior: 'instant' });"
            + "    if (canY && cur.scrollTop !== oy) { remY = 0; moved = true; }"
            + "    if (canX && cur.scrollLeft !== ox) { remX = 0; moved = true; }"
            + "    if (canY && (st.overscrollBehaviorY === 'contain' || st.overscrollBehaviorY === 'none')) remY = 0;"
            + "    if (canX && (st.overscrollBehaviorX === 'contain' || st.overscrollBehaviorX === 'none')) remX = 0;"
            + "  }"
            + "  cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;"
            + "}"
            + "if (root && (remX !== 0 || remY !== 0)) {"
            + "  const rootY = remY !== 0 && root.scrollHeight > root.clientHeight + 1;"
            + "  const rootX = remX !== 0 && root.scrollWidth > root.clientWidth + 1;"
            + "  if (rootY || rootX) {"
            + "    root.scrollBy({ left: rootX ? remX : 0, top: rootY ? remY : 0, behavior: 'instant' });"
            + "    return true;"
            + "  }"
            + "}"
            + "return moved;"
            + "} catch (_) { return false; }"
            + "})";

    private final KeyCharacterMap keyCharacterMap = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD);
    private boolean pointerDown = false;
    private long pointerDownTime = 0L;

    // Scroll-axis latch state (0 = none, 1 = y, 2 = x, 3 = free).
    private int wheelAxisLatch = 0;
    private long wheelAxisAt = 0L;
    private double wheelAccX = 0.0;
    private double wheelAccY = 0.0;
    private double wheelBufX = 0.0;
    private double wheelBufY = 0.0;
    private double wheelOppAcc = 0.0;

    public void reset() {
        pointerDown = false;
        pointerDownTime = 0L;
        resetWheelAxisLatch();
    }

    public void resetWheelAxisLatch() {
        wheelAxisLatch = 0;
        wheelAxisAt = 0L;
        wheelAccX = 0.0;
        wheelAccY = 0.0;
        wheelBufX = 0.0;
        wheelBufY = 0.0;
        wheelOppAcc = 0.0;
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
            resetWheelAxisLatch();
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
            double rawDx = msg.optDouble("deltaX", 0.0);
            double rawDy = msg.optDouble("deltaY", 0.0);
            if ((rawDx == 0.0 && rawDy == 0.0) || Double.isNaN(rawDx) || Double.isNaN(rawDy)) {
                return;
            }
            double[] latched = latchWheelAxes(rawDx, rawDy, now);
            double dx = latched[0];
            double dy = latched[1];
            if (dx == 0.0 && dy == 0.0) {
                return;
            }

            boolean hasMods = msg.optBoolean("ctrlKey", false)
                    || msg.optBoolean("altKey", false)
                    || msg.optBoolean("metaKey", false);

            if (!hasMods) {
                // Convert physical delta pixels into CSS pixels (240dpi = 1.5x) for crisp 1:1 scroll feel.
                float density = Math.max(1f, webView.getResources().getDisplayMetrics().density);
                double cssDx = dx / density;
                double cssDy = dy / density;
                String js = String.format(
                        Locale.US,
                        "(%s)(%.5f,%.5f,%.3f,%.3f)",
                        HYBRID_WHEEL_INSTALL_EXPR,
                        u,
                        v,
                        cssDx,
                        cssDy
                );
                try {
                    webView.evaluateJavascript(js, res -> {
                        if (!"true".equals(res)) {
                            dispatchNativeWheel(webView, x, y, dx, dy);
                        }
                    });
                    return;
                } catch (Throwable ignored) {
                    // Fall back to native wheel below.
                }
            }
            dispatchNativeWheel(webView, x, y, dx, dy);
        }
    }

    private void dispatchNativeWheel(WebView webView, float x, float y, double deltaX, double deltaY) {
        long now = SystemClock.uptimeMillis();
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

    private double[] latchWheelAxes(double rawDx, double rawDy, long now) {
        if (now - wheelAxisAt > WHEEL_LATCH_IDLE_MS) {
            wheelAxisLatch = 0;
            wheelAccX = 0.0;
            wheelAccY = 0.0;
            wheelBufX = 0.0;
            wheelBufY = 0.0;
            wheelOppAcc = 0.0;
        }
        wheelAxisAt = now;
        double ax = Math.abs(rawDx);
        double ay = Math.abs(rawDy);
        if (ax == 0.0 && ay == 0.0) {
            return new double[]{0.0, 0.0};
        }

        if (wheelAxisLatch == 0) {
            wheelAccX += ax;
            wheelAccY += ay;
            wheelBufX += rawDx;
            wheelBufY += rawDy;
            if (Math.max(wheelAccX, wheelAccY) >= WHEEL_LATCH_COMMIT_PX) {
                if (wheelAccY >= wheelAccX * 1.5) {
                    wheelAxisLatch = 1; // y
                } else if (wheelAccX >= wheelAccY * 1.5) {
                    wheelAxisLatch = 2; // x
                } else if ((wheelAccX >= 8.0 && wheelAccY >= 8.0) || Math.max(wheelAccX, wheelAccY) >= 10.0) {
                    wheelAxisLatch = 3; // free
                }
            }
            if (wheelAxisLatch == 0) {
                return new double[]{0.0, 0.0};
            }
            double bx = wheelBufX;
            double by = wheelBufY;
            wheelBufX = 0.0;
            wheelBufY = 0.0;
            if (wheelAxisLatch == 1) return new double[]{0.0, by};
            if (wheelAxisLatch == 2) return new double[]{bx, 0.0};
            return new double[]{bx, by};
        } else if (wheelAxisLatch == 1) {
            if (ax > ay * 2.0) {
                wheelOppAcc += ax;
                if (wheelOppAcc >= WHEEL_LATCH_BREAK_PX) {
                    wheelAxisLatch = 2;
                    wheelOppAcc = 0.0;
                }
            } else {
                wheelOppAcc = 0.0;
            }
        } else if (wheelAxisLatch == 2) {
            if (ay > ax * 2.0) {
                wheelOppAcc += ay;
                if (wheelOppAcc >= WHEEL_LATCH_BREAK_PX) {
                    wheelAxisLatch = 1;
                    wheelOppAcc = 0.0;
                }
            } else {
                wheelOppAcc = 0.0;
            }
        }

        if (wheelAxisLatch == 1) return new double[]{0.0, rawDy};
        if (wheelAxisLatch == 2) return new double[]{rawDx, 0.0};
        return new double[]{rawDx, rawDy};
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
        boolean ctrl = msg.optBoolean("ctrlKey", false);
        boolean alt = msg.optBoolean("altKey", false);
        boolean metaKey = msg.optBoolean("metaKey", false);
        boolean hasControlMod = ctrl || alt || metaKey;

        // When casting Android Bridge -> macOS desktop, map Cmd+A/C/V/X/Z/Y to Ctrl
        // so standard clipboard/select-all shortcuts work inside Android WebView.
        int meta = buildMetaState(msg);
        if (metaKey && !ctrl && key.length() == 1) {
            char lc = Character.toLowerCase(key.charAt(0));
            if (lc == 'a' || lc == 'c' || lc == 'v' || lc == 'x' || lc == 'z' || lc == 'y') {
                meta = (meta & ~(KeyEvent.META_META_ON | KeyEvent.META_META_LEFT_ON))
                        | KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON;
            }
        }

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
            case "-": return KeyEvent.KEYCODE_MINUS;
            case "=": return KeyEvent.KEYCODE_EQUALS;
            case "[": return KeyEvent.KEYCODE_LEFT_BRACKET;
            case "]": return KeyEvent.KEYCODE_RIGHT_BRACKET;
            case "\\": return KeyEvent.KEYCODE_BACKSLASH;
            case ";": return KeyEvent.KEYCODE_SEMICOLON;
            case "'": return KeyEvent.KEYCODE_APOSTROPHE;
            case ",": return KeyEvent.KEYCODE_COMMA;
            case ".": return KeyEvent.KEYCODE_PERIOD;
            case "/": return KeyEvent.KEYCODE_SLASH;
            case "`": return KeyEvent.KEYCODE_GRAVE;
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
