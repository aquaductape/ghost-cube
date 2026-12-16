# Ghost Cube Stickers — Human Guide

> **Audience:** Human developers and sticker authors.
> **Note for AI agents:** Treat source code as the source of truth (do not rely on this doc for implementation details), and update this file whenever sticker behavior, types, APIs, or rendering pipelines change.

Ghost Cube supports seven sticker modes — from flat OKLCH colors to multi-pass WebGL2 raymarched worlds and live interactive browser tabs — all projected onto the asymmetric faces of the cube with 3D lighting, occlusion, folded edges, and logo decals.

---

## Quick Comparison of Sticker Types

| Type | How you apply it | Rendering engine | Interactive? | Cross-browser? | Shareable in URL? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Solid / Translucent Color** | Color picker or hex/CSS color | SVG polygons (or WebGL2 metallic pass) | No | All | Yes (`?color=`) |
| **CSS Gradient / Pattern / Image** | Paste CSS `linear-gradient(...)`, `background`, or `url(...)` | Compiled to pure SVG (`css-to-svg.ts`) | No | All | Yes (`?color=` / `#color=`) |
| **Inset Contour Gradient** | CSS `linear-gradient()` + **Inset** toggle | Per-polygon medial contour SVG (`sticker-inset.ts`) | No | All | Yes (`?color=` / `#color=`) |
| **Raw SVG** | Paste `<svg>...</svg>` | Embedded vector SVG `<pattern>` | No | All | Yes (`?color=` / `#color=`) |
| **HTML / CSS / JS** | Paste HTML markup (optional `<style>` / `<script>`) | Chrome HTML-in-Canvas (`drawElementImage`) + Canvas 2D composite | Yes (click, hover, scroll, keys, JS) | Chrome (`#canvas-draw-element`) | Yes (`#color=`, XSS prompt if scripted) |
| **GLSL / Shadertoy** | Paste `void mainImage(...)` or multi-pass `// @shadertoy` | WebGL2 offscreen `<canvas>` + Canvas 2D composite | Yes (`iMouse`, `256×3` keyboard, Cube API) | All (Chrome, Safari, Firefox) | Yes (`#color=`, zero XSS prompt) |
| **Live Tab / Website** | **Live tab**, **Open Tab** (URL), **Cast** (QR), or Remote Browser | `MediaStreamTrackProcessor` `VideoFrame` / `<video>` (`getDisplayMedia` / WebRTC) or MJPEG `ImageBitmap` + Canvas 2D composite | Yes (click, hover, drag, scroll, keys, nav) | Desktop Chrome + Mobile Chrome (Cast / Remote) | Session-only (`#cast=` for pairing) |

---

## How Stickers Project onto the 3D Cube

Every sticker type shares the same geometric foundation in `src/renderer.ts` (and `src/textures/sticker-overlay-blit.ts` for bitmap/live overlays):

```text
3D Piece Space (#tileFrame: origin, across, down)
       │  (includes Align faces, 90° per-face rotations, Sticker edge vs Body fit)
       ▼
Per-Frame Perspective Projection
       │  rotates 3 reference points through piece's live 3×3 orientation matrix
       │  projects via pinhole camera: focal / (CAMERA - z)
       ▼
Local 2D Affine Transform Matrix (a, b, c, d, e, f)
       │  maps 240×240 sticker texture space onto the projected polygon on screen
       ▼
Compositing:
  • Vector stickers (Color, CSS, Inset, SVG) → rendered directly inside #cube SVG
  • Bitmap/live stickers (HTML, Shader, Live Tab) → Canvas 2D loop per visible sticker:
      1. Clip to rounded sticker polygon
      2. Punch out closer overlapping cubies (evenodd occlusion)
      3. setTransform(a, b, c, d, e, f) → drawImage(source)
      4. Apply folded edges, directional 3D face lighting (d.lit), and vector logo decals
```

Because each Ghost Cube sticker is a relatively small flat polygon compared to camera distance, the per-sticker 2D affine matrix tracks the true 3D perspective tightly without requiring a separate WebGL 3D scene engine.

When Chrome's `#canvas-draw-element` (HTML-in-Canvas) flag is enabled, the cube SVG and bitmap stickers composite into a single canvas (optionally followed by a WebGL2 metallic / glossy + self-shadow pass). In Safari, Firefox, or Chrome without the flag, WebGL2 shaders and Live Tab streams use a lightweight transparent `<canvas>` overlay positioned directly over `#cube` running that exact same clip → occlude → transform → `drawImage` loop.

---

## Sticker Types in Detail

### 1. Solid, Translucent & Metallic Colors
- Backed by an OKLCH perceptual color engine (`src/textures/color.ts`) with automatic CSS Color 4 fallback (`oklch` → `display-p3` → `srgb`) and 17 color-space formats in the picker.
- Supports 8-digit hex alpha (`#rrggbbaa`) for translucent stickers and plastic rims, revealing internal piece geometry underneath.
- **Metallic mode** (`metallic: true`) switches stickers/body to a WebGL2 metallic chrome reflection shader (`src/textures/metallic-shader.ts`).

### 2. CSS Gradients, Patterns & Images
- Paste any CSS color, gradient (`linear`, `repeating-linear`, `radial`, `repeating-radial`, `conic`, `repeating-conic`), `url(...)` image, or full multi-layer `background` shorthand into the Stickers input bar.
- `src/textures/css-to-svg.ts` parses the CSS layers (`background-image`, `background-size`, `background-position`, `background-repeat`, `background-color`, `opacity`) and compiles them into pure SVG `<defs>`, `<pattern>`, `<image>`, and gradient nodes inside the `240×240` (`STICKER_TEX_SIZE`) face texture space.
- Stays vector-crisp at any zoom level and works in every browser.

### 3. Inset Contour Gradients
- Toggle **Inset** (`stickerInset: true`) when a CSS `linear-gradient()` or `repeating-linear-gradient()` is active.
- Instead of stretching one gradient across the whole face, `src/textures/sticker-inset.ts` computes inward-offset contour geometry for **each asymmetric sticker polygon individually**:
  - `0%` = outer sticker edge, `100%` = sticker incenter / medial axis.
  - `px` stops produce uniform physical border widths across both large and tiny Ghost Cube stickers.
- Editable directly via the **Inset Gradient** form in the Stickers menu.

### 4. Raw SVG Stickers
- Paste any `<svg>...</svg>` markup directly into the Stickers box.
- Compiled into the `240×240` face texture space and drawn natively as crisp vectors across every face (honoring **Align faces**, per-face 90° rotations, and **Edge** modes).

### 5. Interactive HTML / CSS / JS Stickers
- Paste any HTML document or snippet (supports `<style>`, `@layer`, `light-dark()`, CSS scroll containers, inline `<script>`, external `<script src>`, and ES modules).
- **Settings via `<meta>` tag:** Embed or adjust settings in the Stickers menu, serialized as:
  ```html
  <meta name="ghost-sticker" content="viewport=960; fit=sticker; alias=1; vunits=1; scroll=1; scheme=light; reset=1">
  ```
  - `viewport` (`120..2400`, presets `240`, `360`, `480`, `720`, `960`, `1200`): Virtual CSS viewport scaled into the sticker face.
  - `fit` (`sticker` | `body`): Fit to the outer sticker edge or full cube body edge.
  - `alias` (`0` | `1`): Aliases `:root`, `html`, `body` CSS selectors and `document.body`/`documentElement` into the isolated root.
  - `vunits` (`0` | `1`): Remaps `vw`/`vh`/`dvh` and `window.innerWidth`/`innerHeight` to the virtual viewport.
  - `scroll` (`0` | `1`): Enables scrolling inside overflowing HTML stickers.
  - `scheme` (`light` | `dark` | `auto`): Base color scheme.
  - `reset` (`0` | `1`): Applies `box-sizing: border-box` and root margin reset.
- **Isolation & Sharpness:** Mounted inside a Shadow DOM with CSS selector/unit rewriting and a scoped JS proxy (`src/textures/html-sticker-compat.ts`). Rendered via Chrome's `ctx.drawElementImage()` into quantized high-DPI offscreen snapshot buckets (`512` → `2560 px`) so small text stays Retina-sharp when zooming in.
- **Input routing:** Pointer clicks, drags, wheel scrolls, keyboard events, and single-finger mobile touches over a sticker inverse-project through that sticker's `a..f` matrix into the live DOM (keyboard events like Arrow keys and Spacebar don't scroll the host page; single-finger mobile swipes scroll when `scroll=1` or drag/click controls directly). Dragging the black cube body/seams, background, or using 2-finger pinch/orbit always controls the cube (configurable via **Interact**: `Sticker` / `Cube` / `Both`).
- **Security:** Shared links containing HTML `<script>` or `on*` handlers are statically scanned in an inert `<template>` (`inspectHtmlStickerScripts`) and require explicit user approval (`SharedHtmlPrompt.tsx`) before running.

### 6. WebGL2 GLSL / Shadertoy Stickers
- Paste raw single-pass Shadertoy GLSL (`void mainImage(out vec4 fragColor, in vec2 fragCoord)`), classic GLSL ES 1.00 (`void main()` + `gl_FragColor`), or a multi-pass `// @shadertoy` bundle.
- **Multi-pass pipeline (`src/textures/shader-runner.ts`):**
  - Supports `Common`, `Buffer A–D` (with `RGBA32F` float ping-pong framebuffers via `EXT_color_buffer_float`), and `Image`, executing in exact Shadertoy order (`A → B → C → D → Image`).
  - `iChannel0..3` bindings: `none`, `A`, `B`, `C`, `D`, `keyboard` (`256×3` key state texture: row 0 held, row 1 pressed this frame, row 2 toggle), and `noise` (`256×256` RGBA white noise).
  - Directive format:
    ```glsl
    // @shadertoy width=720 height=720 fit=sticker aspect=contain map=face gravity=0 mixed=0 tilt=31
    // @pass common
    // @pass bufferA ch0=A ch1=keyboard
    // @pass image ch0=A
    ```
- **Resolution defaults & presets:** Single-pass defaults to `720×720`; multi-pass defaults to `512×512` (presets: `256`, `360`, `512`, `720`, `1024`, `800×450`, clamped to `128..1200`).
- **Mapping modes:**
  - **Per face (`map=face`):** Renders one 2D image mapped onto every face.
  - **Whole cube (`map=cube`):** Automatically enabled when a shader uses `iCubeFace*` or `ghostCube*` helpers. Renders a 3×2 6-face GPU atlas (with `12 px` overscan padding per tile) so 3D raymarched scenes (e.g., volumetric water, interior dioramas) align continuously across all six faces.
- **Gravity (`gravity`, `mixed`, `tilt`):**
  - Anchors world-down gravity to the cube's starting home view (`tilt` defaults to `31°`, adjustable from `-90°` to `90°`), so rotating the cube tilts liquids/scenes in real time.
  - **Mixed pieces (`mixed`):** Controls whether scrambled cubies adjust their shader gravity individually or keep their face-local gravity.
- **Interaction:** Behaves like HTML stickers on both desktop and mobile — mouse and single-finger touch coords inverse-project into `iMouse`, keyboard events populate the `256×3` keyboard texture when focused, and dragging the black cube body/seams, background, or 2-finger pinch/orbit controls the cube normally (configurable via **Interact**: `Sticker` / `Cube` / `Both`). Shared links need no XSS prompt because shaders execute purely on the GPU.

### 7. Live Tab & Website Stickers
Streams a live interactive web page directly onto the cube (`src/live-tab/`, `src/cast/`, `src/extension/` → built into gitignored `extension/` via `npm run build:extension`):

- **Desktop Chrome (Tab Capture + Extension Bridge):**
  - Click **Live tab** to pick any open tab, or paste a website URL to switch the button to **Open Tab** (the **Ghost Cube Live Tab Bridge** extension opens the URL at index 0, animates a high-contrast blinking frame around its favicon + `▶`/`▷` title prefix so you can spot it immediately in Chrome's tab picker, binds it, and returns focus to Ghost Cube).
  - **Input forwarding modes:**
    - **CDP (default):** Uses `chrome.debugger` (`Input.dispatch*` with `isTrusted: true`) for real hover, clicks, drags, typing, maps/WebGL, and **Square 1:1** enabled by default (`900×900` CDP viewport override that temporarily restores widescreen if you click into the tab and snaps back to square when you leave).
    - **DOM:** Uses a lightweight `chrome.scripting` agent (`src/extension/target-dom-agent.ts` → `extension/target-dom-agent.js`) with no Chrome debugging banner.
  - **Low-latency frame delivery & smooth tab switching:** Uses `MediaStreamTrackProcessor` (`maxBufferSize: 1`) in Chrome to pull GPU `VideoFrame`s directly (falling back to a DOM-attached hidden `<video>` + `rVFC` in Safari/Firefox), pairs it with a background-only 5-region invisible anti-lockout pulse (`src/extension/editable-probe.ts` bundled into `extension/background.js`) so Chromium's Viz `AnimatedContentSampler` never locks onto a sub-region animation and stalls the first ~250ms of scroll frames, and suppresses transient widescreen bounce frames / skips unnecessary Square viewport resets when switching tabs.
  - **Scroll-axis latching:** Mirrors native macOS/iOS trackpad axis latching across client, extension, remote server, and Android Bridge so vertical scrolling over horizontal `scroll-snap` carousels doesn't lock up.
  - **Focus handoff:** Clicking into a live tab sticker (or focusing an editable field inside it) steals DOM focus away from Ghost Cube UI controls (such as `#surface-paste`) onto the cube stage (`tabindex="-1"`, `outline: none`) so keyboard input routes immediately into the live page; clicking back into a Ghost Cube text input blurs the live tab so only one focus ring is active at a time.
- **Mobile & Cross-Device — 1-Way QR P2P Cast (zero backend):**
  - Start from **Cast** inside Desktop Ghost Cube's Stickers menu, 1-click **Cast this tab to phone** from the extension toolbar popup (MV3 `tabCapture` + persistent `offscreen.html` with on-demand fresh `streamId` minting), or **Cast to Another Device (iOS / QR)** in the Android Bridge app (and **Cast** in Mobile Chrome when connected to the Android Bridge).
  - Pairs host and receiver (e.g., Desktop → Mobile or Android Bridge → iOS Safari / iPad / Desktop) over WebRTC via a single QR code (`#cast=...`, which skips the intro story on first load) using ephemeral public relays with end-to-end encrypted signaling (including immediate error propagation + collapsible error detail dropdowns, an 18s host-side `connecting` auto-recovery timeout, a `Live` / `Local` / `LAN` / `Custom URL` target dropdown, and an offline manual offer/answer fallback).
  - Streams live video P2P onto the receiver's 3D cube (auto-bouncing **Square 1:1** `900×900` on desktop CDP or resizing the Android `VirtualDisplay` dynamically between `900×900` and `1280×720`) and forwards single-finger taps, drags, scrolling, back/reload/goto navigation, and automatic mobile soft-keyboard typing (`input-focus` + synced `editable-rects` hit-map so iOS Safari opens the keyboard synchronously inside `touchend` while Chrome Android also handles async focus, plus text commit / `blur` over the WebRTC DataChannel) back to the host.
- **Mobile Chrome & Cross-Device Host — Companion Android Bridge (`android-bridge/`):**
  - Sideloaded Android Foreground Service app (`./android-bridge/build-apk.sh`, `adb install -r`) that hosts a hardware-accelerated Chromium `WebView` inside a private `VirtualDisplay` + `Presentation` (`240 dpi` / `1.5×`) backed by an `ImageReader`, so GPU layers, scrolling, animations, WebGL, and video keep rendering while **Mobile Chrome** stays in the foreground or while casting to another device (no root, no Accessibility service, no overlay permission).
  - Serves `http://127.0.0.1:17420/__remote-browser/status`, `ws://127.0.0.1:17420/__remote-browser`, and `/__remote-browser/cast/{status,start,stop,manual-offer,manual-answer}` with CORS + `Access-Control-Allow-Private-Network: true` so both `https://aquaductape.github.io/ghost-cube/` and `http://localhost:5173/` auto-discover and connect directly over loopback (re-probed automatically on `visibilitychange`/`focus`).
  - Embeds Ghost Cube's shared `cast-bundle.js` (`assets/cast-host.html`, synced via `npm run build:extension`) inside a hidden auxiliary `WebView` mounted behind the primary `WebView` on the `VirtualDisplay` (`canvas.captureStream(60)` + `RTCPeerConnection` + `RTCDataChannel`) so Android Bridge can cast directly to **iOS Safari** or any browser over Wi-Fi or cellular with zero backend or native WebRTC binary bloat (~157 KB APK).
  - Reaches parity with the desktop browser bridge: scroll-axis latching + smart hybrid smooth wheel (`__ghostFastWheel` with native `ACTION_SCROLL` fallback for maps/WebGL/cross-origin iframes/modifiers), `q=80` fast motion streaming + `q=94` idle settle frames, `target="_blank"` / `window.open()` in-WebView routing, deep Shadow DOM + same-origin `<iframe>` + `role="textbox"` editable focus & `editable-rects` sync, macOS `Cmd`→`Ctrl` shortcut mapping, a **Desktop UA** toggle, and a full native UI matching the extension popup (quick URL/Back/Reload bar, `Square 1:1` & `Desktop UA` toggles, `Live`/`Local`/`LAN`/`Custom URL` dropdown, Copy Link / Share, collapsible Error details with Copy Error + Retry, collapsible **Offline manual pairing**, persistent notification, **Ghost Bridge** Quick Settings tile, `ghostcube-bridge://start|stop|signin|cast` deep links, and full-screen Sign-in `WebView` reparenting with persistent cookies).
- **Desktop & Mobile — Local Remote Browser (optional, zero Chrome banners):**
  - `scripts/remote-browser-server.mjs` runs an opt-in local headless Chromium CDP server over WebSocket (`npm run dev:remote`, `npm run dev:lan:remote`, or standalone `npm run remote-browser` on port `5174`, auto-discovered on dev or via `?remote=...` in `src/live-tab/remote-browser-client.ts`). Because capture uses CDP `Page.startScreencast` on headless Chrome rather than `getDisplayMedia` + `chrome.debugger`, it streams with **no Chrome sharing or debugging banners** while keeping native hover, pipelined smart-hybrid scrolling (instant DOM `WheelEvent` + `scrollBy` with seamless CDP `mouseWheel` fallback for iframes/maps/modifiers), typing, `←`/`↻` navigation, Square 1:1, hybrid **2× Retina JPEG (`q=88`) in motion + lossless 2× PNG on settle** over loopback (auto-scaling to `1×` over LAN/mobile, with MIME sniffing for JPEG/PNG/WebP in `remote-browser-client.ts`), a persistent `--disk-cache-dir` for warm reloads, and an adaptive Viz anti-lock pulse that prevents `AnimatedContentSampler` scroll stalls on animated pages while dropping back to zero idle frames on static pages.
  - On desktop, whenever the Remote Browser bridge is active alongside native tab capture, clicking **Live tab**, **Open Tab** (or pressing Enter on a pasted URL), or **Switch** opens the **Choose live source** dialog (`src/components/LiveSourceDialog.tsx`) to pick between **Remote browser** (no banners) and **Browser tab** (existing Chrome tab/window with your logins & cookies).
- **Display controls:** `Apply to` (`Per face` / `Whole cube`), `Fit` (`Sticker edge` / `Body`), `Aspect` (`Cover` / `Contain` / `Stretch`), `Edge` (`Auto` / `Folded` / `Color`), `Viewport` (`Square` on by default), plus `Switch`, `Cast`, `Freeze`, `Stop`, `←`/`↻` navigation, and Android `Sign in`.
  - **Visibility toggle:** The **Live tab** / **Start Bridge** buttons in Stickers are hidden by default (`false`) and can be enabled under **Help → Settings → Show "Live tab" / "Start Bridge"** (joining a `#cast=` QR link or pasting a website URL still works).
  - **Mobile compact mode:** On mobile viewports (`< 640px`), an active Live Tab menu collapses to **3 compact rows** (status + `More`/`Less` expand toggle, playback/nav actions, and URL/paste bar) so the cube stays unobstructed; tapping **More** expands `Color`, `Align faces`, `Edge`, `Apply`, `Fit`, `Aspect`, `Interact`, and `Viewport`. Single-finger touch taps and drags on visible stickers forward clicks and wheel scrolls (matching desktop behavior), tapping an editable field automatically opens the native soft keyboard and hides the bottom menu until dismissed, while seams, background, and 2-finger pinch/orbit remain cube gestures.

---

## Shared Surface Controls

All sticker types share core surface options stored in `CustomTheme` (`src/renderer.ts`):

- **Align faces (`stickerAlign` + `stickerFaceRot`):** Aligns patterns continuously across adjacent cube edges and lets you rotate individual faces `[R, L, F, B, D, U]` in 90° clockwise steps.
- **Edge style (`stickerEdge`):**
  - **Auto (`null`):** Default chamfer/edge tone derived from sticker color.
  - **Folded (`'folded'`):** Wraps the sticker pattern/video/shader seamlessly over the beveled sticker edge.
  - **Color (`#rrggbb[aa]`):** Custom solid or translucent edge accent.
- **Logo decals (`logo`, `logoColor`, `logoFilmColor`, `logoOutline`):** Vector Meffert's / Adam decals composited cleanly on top of every sticker type (including HTML, Shaders, and Live Tabs).
- **Interact mode (`Sticker` / `Cube` / `Both`, `src/state/app-settings.ts`):** Shown in the Stickers menu for interactive sticker types (**HTML**, **GLSL Shaders**, and **Live Tab**) on both desktop and mobile:
  - **Sticker (default):** Touching, clicking, scrolling, or typing on stickers interacts with the sticker while black cube seams/body, empty background, and 2-finger pinch/orbit move the cube.
  - **Cube:** Ignores sticker input completely so gestures anywhere on stickers twist, orbit, or zoom the cube.
  - **Both:** Routes touches, clicks, drags, wheel scrolls, and keys to both the sticker and the cube simultaneously.

---

## Ghost Cube Sticker API (Cube State → Stickers)

Implemented in `src/textures/sticker-cube-api.ts` with a **near-zero-overhead** design: no per-frame heap allocations, unused GLSL uniforms are skipped completely, discrete HTML states only touch the DOM on flip, and 60 fps continuous CSS variables are opt-in (auto-detected once at mount time and epsilon-gated).

### HTML / CSS Stickers
- **Discrete attributes & CSS vars** (always synced on change):
  - Boolean attributes `data-cube-*` & `0`/`1` vars `--cube-*`: `solved`, `aligned`, `shuffled`, `broken`, `repairing`, `straining`, `celebrating`, `resetting`, `opening`, `focused`
  - `data-cube-scheme` (`light` | `dark`)
  - `--cube-progress` (`0.000..1.000`), `--cube-moves`, `--cube-size-x`, `--cube-size-y`, `--cube-size-z`
- **Opt-in continuous CSS vars** (only updated if referenced in your CSS):
  - Orientation: `--cube-rot-x`, `--cube-rot-y`, `--cube-rot-z` (deg)
  - Gravity (cube space): `--cube-grav-x`, `--cube-grav-y`, `--cube-grav-z`
  - Velocity / Motion: `--cube-vel-x`, `--cube-vel-y`, `--cube-vel-z`, `--cube-speed`, `--cube-turn-angle`, `--cube-turn-speed`
  - Mechanics / Camera: `--cube-strain` (`0..1`), `--cube-explode` (`0..1.5`), `--cube-zoom` (`0.5..2.2`)

### JavaScript Stickers (`ghostCube` global)
- Read-only live getters: `solved`, `aligned`, `shuffled`, `broken`, `repairing`, `straining`, `celebrating`, `resetting`, `opening`, `focused`, `scheme`, `strain`, `speed`, `turnAxis`, `turnAngle`, `turnSpeed`, `turning`, `explode`, `zoom`, `solvedRatio`, `moveCount`, `size`, `view`, `rotDeg`, `gravity`, `angularVelocity`, `cubelets`.
- Auto-cleaned events: `ghostCube.on(event, fn)` where `event` is `'change' | 'turn' | 'solved' | 'broken' | 'repairing' | 'repaired' | 'strain' | 'blocked' | 'opening' | 'opened' | 'sizechange' | 'scheme' | 'focus'`.

### GLSL Shader Uniforms & Helpers
- **Cube state uniforms:** `iCubeView` (`mat3`), `iCubeGravityFrame` (`mat3`), `iCubeGravity` (`vec3`), `iCubeVel` (`vec4`: xyz rad/s + speed), `iCubeTurn` (`vec4`), `iCubeState` (`vec4`), `iCubeFlags` (`vec4`), `iCubeStrain` (`float`), `iCubeProgress` (`vec4`), `iCubeCamera` (`vec4`), `iCubeSize` (`vec3`).
- **3D whole-cube face uniforms & helpers:** `iCubeFace` (`int 0..5`), `iCubeFaceNormal`, `iCubeFaceRight`, `iCubeFaceUp`, `iCubeMapping` (`vec4`), plus `ghostCubePos(fragCoord)`, `ghostCubeViewPos(fragCoord)`, and `ghostCubeRayDir(fragCoord)`.

---

## Sharing, Lazy Loading & Dev Labs

- **URL Sharing (`src/textures/theme-share.ts`):**
  - Short solid/CSS themes encode into `?color=...`.
  - Larger CSS/SVG/HTML/Shader payloads (> 160 B segments / > 1200 chars) compress with native `CompressionStream('deflate-raw')` (`~!<base64url>`) and travel in the URL hash (`#color=...`) so servers never reject them with HTTP 414/431.
- **Lazy Loading:**
  - Startup only loads tiny detection/meta helpers (`css-svg-loader.ts`, `sticker-inset-loader.ts`, `html-sticker-meta.ts`, `shader-sticker.ts`, `html-in-canvas-loader.ts`, `live-tab-loader.ts`).
  - Heavy runtimes (`css-to-svg.ts`, `sticker-inset.ts`, `html-in-canvas.ts`, `html-sticker-compat.ts`, `shader-runner.ts`, `live-tab-sticker-host.ts`, `webrtc-cast.ts`) are dynamically imported only when that sticker type is activated.
- **Standalone Dev Labs (dev server):**
  - `dev-gradients.html` — CSS-to-SVG & Inset Gradient Lab
  - `dev-html-stickers.html` — HTML Sticker Lab (with JSON drag-and-drop import & Cube State Simulator)
  - `dev-shader-stickers.html` — GLSL / Shadertoy Lab (Single-pass / Multi-pass toggle, channel bindings, presets, & Cube State Simulator)

---

## Source Code Map

- **Core theme & projection:** `src/renderer.ts`, `src/textures/sticker-overlay-blit.ts`, `src/textures/swatch.ts`, `src/textures/theme-share.ts`
- **Colors & vector patterns:** `src/textures/color.ts`, `src/textures/css-to-svg.ts`, `src/textures/sticker-inset.ts`, `src/textures/metallic-shader.ts`
- **HTML stickers:** `src/textures/html-in-canvas.ts`, `src/textures/html-sticker-meta.ts`, `src/textures/html-sticker-compat.ts`, `src/textures/html-sticker-properties.ts`
- **GLSL shader stickers:** `src/textures/shader-sticker.ts`, `src/textures/shader-runner.ts`, `src/textures/shader-sticker-host.ts`
- **Cube Sticker API:** `src/textures/sticker-cube-api.ts`
- **Live Tab & Cast:** `src/live-tab/`, `src/cast/`, `src/extension/` (TypeScript MV3 extension + SolidJS popup + static assets built into gitignored `extension/` via `scripts/build-extension.mjs`), `scripts/remote-browser-server.mjs`, `android-bridge/`
- **UI & Dev Labs:** `src/components/SurfaceMenu.tsx`, `src/components/SharedHtmlPrompt.tsx`, `src/components/ShaderFocusPill.tsx`, `src/components/editors/`, `src/dev/`
