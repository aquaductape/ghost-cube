# Ghost Cube Android Bridge (`android-bridge/`)

Lightweight sideloaded companion Android app for **Ghost Cube Live Tab stickers** — works both locally in **Mobile Chrome** (`https://aquaductape.github.io/ghost-cube/` or `http://localhost:5173/`) and cross-device to **iOS Safari / iPadOS / another phone / desktop** via 1-way QR P2P WebRTC Cast.

Stay in Mobile Chrome (or cast straight to an iPhone) — this app runs in the background as a Foreground Service, renders any live website inside an off-screen Android Chromium `WebView` (`VirtualDisplay` + `Presentation` @ `240 dpi` / `1.5×` scale + `ImageReader`), and streams frames locally over `ws://127.0.0.1:17420/__remote-browser` or cross-device via WebRTC with zero root, zero Accessibility service, and zero "Draw over other apps" permission.

## Features

- **Cross-device P2P WebRTC QR Cast (Android → iOS Safari / any browser):**
  - Tap **Cast to Another Device (iOS / QR)** inside the app (or **Cast** in Mobile Chrome's Stickers bar) to display a scannable `#cast=<room>.<key>` QR code + Copy Link / Android Share actions, a **Live / Local / LAN / Custom URL** target dropdown (updating the QR live without restarting relays), collapsible **Error details** (`Copy error` + `Retry`), and collapsible **Offline manual pairing** (`Generate & copy offer` + `Paste receiver answer code` + `Pair`)
  - Runs Ghost Cube's shared `cast-bundle.js` inside a hidden auxiliary Chromium `WebView` inside the `VirtualDisplay` `Presentation` (`canvas.captureStream(60)` + `RTCPeerConnection` + `RTCDataChannel`), keeping WebRTC streaming alive even when the app is backgrounded (~157 KB APK total, zero native WebRTC bloat) with an 18s connecting-state auto-recovery timeout
  - Works over Wi-Fi or cellular from HTTPS (`https://aquaductape.github.io/ghost-cube/`) or local LAN Vite with zero certificates or backend; forwards touch taps/drags, axis-latched hybrid smooth wheel scrolling, back/reload/goto navigation, `target="_blank"` / `window.open()` links, Square `900×900` ↔ `1280×720` viewport resizing (with `forceResync`), Desktop UA toggle, and synchronous iOS Safari soft keyboard (`input-focus` + `editable-rects` across Shadow DOM, same-origin iframes, and `role="textbox"`)
- **Desktop-bridge parity controls inside `MainActivity`:** Quick URL/Back/Reload bar, **Square 1:1** (`900×900` ↔ `1280×720`) and **Desktop UA / Mobile UA** toggles, high-quality `q=94` settle frames after motion stops, and full-screen Sign-in View reparenting with persistent cookies
- **Foreground Service** with a persistent notification (`Sign in` and `Stop` quick actions + live Cast status)
- **Quick Settings Tile** (`Ghost Bridge`) for 1-tap start/stop without leaving Mobile Chrome
- **Deep links** (`ghostcube-bridge://start`, `ghostcube-bridge://stop`, `ghostcube-bridge://signin`, `ghostcube-bridge://cast`) — starting bounces straight back to Chrome
- **Full-screen Sign-in View** inside `MainActivity` that temporarily reparents the live `WebView` for native autofill/OAuth sign-in with persistent cookies, then returns it to the `VirtualDisplay`
- **Protocol-compatible** with `scripts/remote-browser-server.mjs` and `src/live-tab/remote-browser-client.ts` (CORS + `Access-Control-Allow-Private-Network: true` for HTTPS → loopback), plus `/__remote-browser/cast/{status,start,stop,manual-offer,manual-answer}` HTTP controls
- **Modular `FrameTransport` boundary** (`JpegFrameTransport` with `q=80` 60fps motion + `q=94` settle frames today; loopback WebRTC H.264 `Surface` encoder pluggable later)
- **Native input forwarding**: touch taps/drags (`MotionEvent`), scroll-axis latching + smart hybrid smooth wheel (`__ghostFastWheel` with native `ACTION_SCROLL` fallback), text commit (`InputConnection.commitText`), `KeyEvent` (with full punctuation and macOS `Cmd`→`Ctrl` shortcut mapping), `target="_blank"` / `window.open()` handling, navigation (`goto`/`back`/`forward`/`reload`), Shadow DOM / iframe / `role="textbox"` editable focus & rect tracking, and dynamic Square `900×900` ↔ Wide `1280×720` `VirtualDisplay` resizing

## Build & Install (Offline, No Gradle Required)

Requires an Android SDK (`ANDROID_HOME` or `~/Library/Android/sdk` with platform + build-tools) and JDK 11+ (`JAVA_HOME` or Android Studio's bundled JRE). Run `npm run build:extension` whenever `src/cast/` changes to refresh `app/src/main/assets/cast-bundle.js`:

```bash
npm run build:extension
./android-bridge/build-apk.sh
adb install -r android-bridge/build/ghost-cube-bridge-debug.apk
```

Standard Gradle files (`settings.gradle`, `build.gradle`, `app/build.gradle`) are also included if you prefer opening `android-bridge/` in Android Studio.

## Quick Verification via `adb`

```bash
# Start background service + Cast QR via deep link
adb shell am start -a android.intent.action.VIEW -d "ghostcube-bridge://cast"

# Verify status, castHost capability, and active Cast QR URL from your Mac
adb forward tcp:17420 tcp:17420
curl -i http://127.0.0.1:17420/__remote-browser/status
curl -s http://127.0.0.1:17420/__remote-browser/cast/status

# Stop service
adb shell am start -a android.intent.action.VIEW -d "ghostcube-bridge://stop"
```

## Usage

### Same Phone (Mobile Chrome)
1. Start the bridge via the **Ghost Bridge** Quick Settings tile, the app UI, or the **Start Bridge** button in Ghost Cube's **Stickers** menu.
2. Stay in Mobile Chrome on `https://aquaductape.github.io/ghost-cube/` (or `http://localhost:5173/`).
3. Open **Stickers** → tap **Live tab** (or paste any URL and tap **Open Tab**). Ghost Cube auto-detects `127.0.0.1:17420`.
4. Tap any text field on the cube to open the soft keyboard automatically, tap **Sign in** to log into sites full-screen with persistent cookies, or tap **Cast** to share the bridge to another device.

### Another Device (Android Bridge → iOS Safari / iPad / Desktop)
1. Open **Ghost Cube Bridge** on Android and tap **Cast to Another Device (iOS / QR)** (or tap **Cast** in Mobile Chrome's Live Tab toolbar).
2. Scan the QR code with iPhone Camera (opens Ghost Cube in iOS Safari and connects straight to the live cast) or use **Copy link** / **Share** (AirDrop / Messages / etc.).
3. Tap, scroll, type, navigate, or toggle **Square** directly on the 3D cube in iOS Safari — everything runs P2P over WebRTC with zero backend, and **Open WebView (Sign in / Cookies)** stays available on Android anytime.
