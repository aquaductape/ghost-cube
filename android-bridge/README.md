# Ghost Cube Android Bridge (`android-bridge/`)

Lightweight sideloaded companion Android app for **Ghost Cube Live Tab stickers** in **Mobile Chrome** (`https://aquaductape.github.io/ghost-cube/` or `http://localhost:5173/`).

Stay in Mobile Chrome — this app runs in the background as a Foreground Service, renders any live website inside an off-screen Android Chromium `WebView` (`VirtualDisplay` + `Presentation` @ `240 dpi` / `1.5×` scale + `ImageReader`), and streams frames over `ws://127.0.0.1:17420/__remote-browser` with zero root, zero Accessibility service, and zero "Draw over other apps" permission.

## Features

- **Foreground Service** with a persistent notification (`Sign in` and `Stop` quick actions)
- **Quick Settings Tile** (`Ghost Bridge`) for 1-tap start/stop without leaving Mobile Chrome
- **Deep links** (`ghostcube-bridge://start`, `ghostcube-bridge://stop`, `ghostcube-bridge://signin`) — starting bounces straight back to Chrome
- **Full-screen Sign-in View** inside `MainActivity` that temporarily reparents the live `WebView` for native autofill/OAuth sign-in with persistent cookies, then returns it to the `VirtualDisplay`
- **Protocol-compatible** with `scripts/remote-browser-server.mjs` and `src/live-tab/remote-browser-client.ts` (CORS + `Access-Control-Allow-Private-Network: true` for HTTPS → loopback)
- **Modular `FrameTransport` boundary** (`JpegFrameTransport` today; loopback WebRTC H.264 `Surface` encoder pluggable later)
- **Native input forwarding**: touch taps/drags (`MotionEvent`), smooth wheel scrolling (`ACTION_SCROLL`), text commit (`InputConnection.commitText`), `KeyEvent` (`Enter`, `Backspace`, etc.), navigation (`goto`/`back`/`forward`/`reload`), and dynamic Square `900×900` ↔ Wide `1280×720` `VirtualDisplay` resizing

## Build & Install (Offline, No Gradle Required)

Requires an Android SDK (`ANDROID_HOME` or `~/Library/Android/sdk` with platform + build-tools) and JDK 11+ (`JAVA_HOME` or Android Studio's bundled JRE):

```bash
./android-bridge/build-apk.sh
adb install -r android-bridge/build/ghost-cube-bridge-debug.apk
```

Standard Gradle files (`settings.gradle`, `build.gradle`, `app/build.gradle`) are also included if you prefer opening `android-bridge/` in Android Studio.

## Quick Verification via `adb`

```bash
# Start background service via deep link
adb shell am start -a android.intent.action.VIEW -d "ghostcube-bridge://start"

# Verify status & Private Network Access headers from your Mac
adb forward tcp:17420 tcp:17420
curl -i http://127.0.0.1:17420/__remote-browser/status

# Stop service
adb shell am start -a android.intent.action.VIEW -d "ghostcube-bridge://stop"
```

## Usage in Mobile Chrome

1. Start the bridge via the **Ghost Bridge** Quick Settings tile, the app UI, or the **Start Bridge** button in Ghost Cube's **Stickers** menu.
2. Stay in Mobile Chrome on `https://aquaductape.github.io/ghost-cube/` (or `http://localhost:5173/`).
3. Open **Stickers** → tap **Live tab** (or paste any URL and tap **Open Tab**). Ghost Cube auto-detects `127.0.0.1:17420`.
4. Tap **Type** in the Live Tab bar to send text/Enter/Backspace into focused web inputs, or tap **Sign in** to log into sites full-screen with persistent cookies.
