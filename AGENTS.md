# Workspace Agent Rules

## 1. Human Sticker Documentation (`docs/STICKERS.md`)
- **Code is the source of truth:** Do **not** read `docs/STICKERS.md` to understand, debug, or plan changes to stickers. Always inspect the actual source files (`src/textures/`, `src/live-tab/`, `src/cast/`, `src/extension/`, `src/renderer.ts`, `src/components/SurfaceMenu.tsx`).
- **Keep it updated on sticker changes:** Whenever you add, remove, or modify sticker types, rendering pipelines, settings, URL sharing behavior, the Ghost Cube Sticker API, live-tab capture/input, or Cast workflows, read only the relevant section(s) of `docs/STICKERS.md` at the end of your change and update it so the human documentation stays accurate.

## 2. `src/` Directory Organization (1-Level Domain Folders)
- Keep `src/` root minimal — reserve it strictly for core entry/engine files (`main.tsx`, `App.tsx`, `cube.ts`, `renderer.ts`, `controls.ts`, `math.ts`, `vite-env.d.ts`).
- Place every **newly created** source file into its appropriate **1-level domain folder** under `src/` rather than leaving loose modules in `src/` root (and avoid deep nesting beyond 1 level unless extending an existing subfolder like `src/components/editors/`):
  - `src/textures/` — colors, CSS/SVG translation, inset gradients, HTML-in-Canvas & HTML stickers, GLSL shader stickers, metallic shader, overlay blitting, cube sticker API, swatches, theme sharing, favicon
  - `src/live-tab/` — live tab capture, browser extension bridge, remote browser client
  - `src/cast/` — 1-way QR WebRTC P2P casting, signaling, crypto, QR SVG, extension bundle entry
  - `src/extension/` — Chrome MV3 Live Tab Bridge extension sources + static assets (`manifest.json`, `popup.html`, `offscreen.html`, `icons/`, strict TypeScript + SolidJS 2.0 popup, built into gitignored `extension/` via `npm run build:extension`)
  - `src/components/` — SolidJS UI components & menus (`src/components/editors/` for lazy editors/popovers)
  - `src/state/` — reactive stores, engine wiring, app context, preferences
  - `src/puzzles/` — puzzle geometry, variant loaders, solver & worker
  - `src/physics/` — break physics, Rapier integration, repair planner & worker
  - `src/sequences/` — opening, story, celebration sequences
  - `src/console/` — ASCII/color console & lazy loader
  - `src/dev/` — dev panel & standalone dev labs
  - `src/ui/` — shared low-level UI primitives, icons, style tokens
- Only introduce a new 1-level folder under `src/` when adding a genuinely distinct domain that does not fit any existing folder.
