// Live CSS -> SVG Gradient Comparison Lab (dev-only page), migrated to SolidJS 2.0 + Tailwind v4.

import { For, Show, createEffect, createMemo, createSignal, createStore, onSettled } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { cssToSvg } from '../textures/css-to-svg';
import type { ImageSize } from '../textures/css-to-svg';
import { mat3 } from '../math';
import { Puzzle } from '../puzzles/puzzle';
import { ariaBool } from '../ui/styles';
import { PatternEditor } from './PatternEditor';
import { PATTERN_PRESETS, cloneModel, patternToCss } from './pattern-model';
import type { PatternModel } from './pattern-model';

const FRONT = 2;
const puzzle = new Puzzle();
const GHOST_POLYS: string[] = puzzle.pieces.flatMap((piece) => {
  const solved = mat3.mul(puzzle.frame, mat3.rotation([0, 1, 0], piece.home[1] ? puzzle.ghost : 0));
  return piece.faces.filter((face) => face.shell === FRONT).flatMap((face) => {
    const outline = face.sticker?.top ?? face.bevelled.top;
    if (!outline) return [];
    const pts = outline.map((v) => mat3.apply(solved, v)).map(([x, , z]) => {
      const px = ((x + 1.6) / 3.2) * 240;
      const py = ((z + 1.6) / 3.2) * 240;
      return `${px.toFixed(1)},${py.toFixed(1)}`;
    });
    return [pts.join(' ')];
  });
});

type ViewMode = 'split' | 'swipe' | 'ghost';
type InputMode = 'editor' | 'raw';
type AspectKey = 'auto' | '1/1' | '4/3' | '16/9' | '3/4' | '9/16';
type BackdropKey = 'checker' | 'dark' | 'light';

const ASPECT_OPTIONS: readonly { key: AspectKey; label: string }[] = [
  { key: 'auto', label: 'Auto' },
  { key: '1/1', label: '1:1' },
  { key: '4/3', label: '4:3' },
  { key: '16/9', label: '16:9' },
  { key: '3/4', label: '3:4' },
  { key: '9/16', label: '9:16' },
];

const BACKDROP_OPTIONS: readonly { key: BackdropKey; label: string }[] = [
  { key: 'checker', label: 'Checker' },
  { key: 'dark', label: 'Dark' },
  { key: 'light', label: 'Light' },
];

const PILL_BTN_CLS =
  'px-[10px] py-[4px] border border-line rounded-full bg-transparent text-muted text-[0.78rem] font-[550] cursor-pointer transition-colors duration-150 hover:text-ink hover:border-line-strong aria-[pressed=true]:bg-ink aria-[pressed=true]:border-ink aria-[pressed=true]:text-ink-inverse aria-[selected=true]:bg-ink aria-[selected=true]:border-ink aria-[selected=true]:text-ink-inverse';

const ACTION_BTN_CLS =
  'px-[11px] py-[5px] border border-line rounded-[8px] bg-well text-ink text-[0.8rem] font-[550] cursor-pointer transition-colors duration-150 hover:border-line-strong data-[copied=true]:text-good data-[copied=true]:border-good';

function applyCssToBox(el: HTMLElement | undefined, props: Record<string, string>): void {
  if (!el) return;
  el.removeAttribute('style');
  for (const [prop, val] of Object.entries(props)) {
    el.style.setProperty(prop, val);
  }
}

export const GradientLab: VoidComponent = () => {
  const initialModel = cloneModel(PATTERN_PRESETS[0].model!);
  const [model, setModel] = createStore<PatternModel>(initialModel);
  const [usingModel, setUsingModel] = createSignal(true);
  const [rawCss, setRawCss] = createSignal(patternToCss(initialModel));
  const [presetRev, setPresetRev] = createSignal(0);
  const [activePreset, setActivePreset] = createSignal<number | null>(0);
  const [inputMode, setInputMode] = createSignal<InputMode>('editor');
  const [viewMode, setViewMode] = createSignal<ViewMode>('split');
  const [ratio, setRatio] = createSignal<AspectKey>('auto');
  const [backdrop, setBackdrop] = createSignal<BackdropKey>('checker');
  const [swipePct, setSwipePct] = createSignal(50);

  // Copy feedback timers
  const [copiedId, setCopiedId] = createSignal<string | null>(null);
  let copyTimer: number | undefined;
  const copyText = async (id: string, text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => setCopiedId(null), 1500);
    } catch { /* clipboard restricted */ }
  };

  // Theme synced with Ghost Cube's localStorage scheme
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const readScheme = (): 'light' | 'dark' => {
    const s = document.documentElement.dataset.scheme;
    return s === 'light' || s === 'dark' ? s : (systemDark.matches ? 'dark' : 'light');
  };
  const [scheme, setScheme] = createSignal<'light' | 'dark'>(readScheme());
  const toggleScheme = (): void => {
    const next = scheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.scheme = next;
    try { localStorage.setItem('ghost-cube-scheme', next); } catch { /* ignore */ }
    setScheme(next);
  };

  // Measured box dimensions (for 1:1 CSS/SVG pixel parity)
  const [splitDims, setSplitDims] = createSignal({ w: 480, h: 280 });
  const [swipeDims, setSwipeDims] = createSignal({ w: 480, h: 320 });

  let cssPreviewEl: HTMLDivElement | undefined;
  let svgPreviewEl: HTMLDivElement | undefined;
  let swipeCssEl: HTMLDivElement | undefined;
  let swipeSvgEl: HTMLDivElement | undefined;
  let ghostPreviewEl: HTMLDivElement | undefined;

  const measureBoxes = (): void => {
    if (cssPreviewEl) {
      const r = cssPreviewEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const w = Math.max(1, Math.ceil(r.width));
        const h = Math.max(1, Math.ceil(r.height));
        const cur = splitDims();
        if (cur.w !== w || cur.h !== h) setSplitDims({ w, h });
      }
    }
    if (swipeCssEl) {
      const r = swipeCssEl.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const w = Math.max(1, Math.ceil(r.width));
        const h = Math.max(1, Math.ceil(r.height));
        const cur = swipeDims();
        if (cur.w !== w || cur.h !== h) setSwipeDims({ w, h });
      }
    }
  };

  onSettled(() => {
    const ro = new ResizeObserver(measureBoxes);
    if (cssPreviewEl) ro.observe(cssPreviewEl);
    if (swipeCssEl) ro.observe(swipeCssEl);
    measureBoxes();
    return () => {
      ro.disconnect();
      clearTimeout(copyTimer);
    };
  });

  // Async image natural-size probing for `url(...)` layers
  const imageSizes: Record<string, ImageSize> = {};
  const imageFailed = new Set<string>();
  const imageLoading = new Set<string>();
  const [imgTick, setImgTick] = createSignal(0);

  const ensureImagesLoaded = (urls: readonly string[]): void => {
    for (const url of urls) {
      if (url in imageSizes || imageFailed.has(url) || imageLoading.has(url)) continue;
      imageLoading.add(url);
      const img = new Image();
      img.onload = () => {
        imageLoading.delete(url);
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          imageSizes[url] = { width: img.naturalWidth, height: img.naturalHeight };
        }
        setImgTick((t) => t + 1);
      };
      img.onerror = () => {
        imageLoading.delete(url);
        imageFailed.add(url);
        setImgTick((t) => t + 1);
      };
      img.src = url;
    }
  };

  const activeCss = createMemo(() => (usingModel() ? patternToCss(model) : rawCss()));

  const translated = createMemo(() => {
    imgTick(); // re-run when async images finish loading
    const raw = activeCss();
    const sd = splitDims();
    const sw = swipeDims();
    const splitResult = cssToSvg(raw, { width: sd.w, height: sd.h, idPrefix: 'main', imageSizes });
    const swipeResult = cssToSvg(raw, { width: sw.w, height: sw.h, idPrefix: 'swipe', imageSizes });
    const ghostResult = cssToSvg(raw, { width: 240, height: 240, idPrefix: 'ghost', imageSizes });
    const isSwipe = viewMode() === 'swipe';
    const activeW = isSwipe ? sw.w : sd.w;
    const activeH = isSwipe ? sw.h : sd.h;

    const statPills: string[] = [
      `${splitResult.layers.length} layer${splitResult.layers.length === 1 ? '' : 's'}`,
      `${activeW}×${activeH}px`,
      ...splitResult.layers.map((l) => {
        const tileDesc = l.tiled ? `tile ${Math.round(l.tileWidth)}×${Math.round(l.tileHeight)}` : 'full box';
        return `#${l.index + 1} ${l.kind} (${l.detail}, ${tileDesc})`;
      }),
    ];

    const warnings = [...splitResult.warnings];
    for (const url of splitResult.imageUrls) {
      if (imageFailed.has(url)) {
        warnings.push(`Image failed to load: "${url}" (use an accessible URL, data URI, or ./assets/favicon.svg).`);
      }
    }

    const clipPolys = GHOST_POLYS.map((pts) => `      <polygon points="${pts}"/>`).join('\n');
    const outlinePolys = GHOST_POLYS
      .map((pts) => `    <polygon points="${pts}" fill="none" stroke="rgba(255,255,255,0.12)" stroke-width="0.6"/>`)
      .join('\n');
    const ghostSvg = [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240">',
      '  <defs>',
      '    <clipPath id="ghost-stickers-clip">',
      clipPolys,
      '    </clipPath>',
      ghostResult.defs.replace(/^ {2}<\/?defs>$/gm, ''),
      '  </defs>',
      '  <rect width="240" height="240" rx="18" fill="#16181f"/>',
      '  <g clip-path="url(#ghost-stickers-clip)">',
      ghostResult.body,
      '  </g>',
      outlinePolys,
      '</svg>',
    ].join('\n');

    return {
      splitResult,
      swipeResult,
      ghostSvg,
      lastSvg: isSwipe ? swipeResult.svg : splitResult.svg,
      statPills,
      warnings,
    };
  });

  // Apply translated CSS & SVG output into preview containers
  createEffect(
    () => translated(),
    (res) => {
      ensureImagesLoaded(res.splitResult.imageUrls);
      applyCssToBox(cssPreviewEl, res.splitResult.appliedCss);
      applyCssToBox(swipeCssEl, res.splitResult.appliedCss);
      if (svgPreviewEl) svgPreviewEl.innerHTML = res.splitResult.svg;
      if (swipeSvgEl) swipeSvgEl.innerHTML = res.swipeResult.svg;
      if (ghostPreviewEl) ghostPreviewEl.innerHTML = res.ghostSvg;
    },
  );

  // Re-measure when switching viewMode or ratio (since hidden stages become visible)
  createEffect(
    () => [viewMode(), ratio()] as const,
    () => { requestAnimationFrame(measureBoxes); },
  );

  return (
    <div class="min-h-screen text-ink text-[14px] leading-[1.45]">
      <header class="flex flex-wrap items-center justify-between gap-[12px] px-[20px] py-[14px] border-b border-line bg-raised">
        <div class="flex items-center gap-[10px]">
          <span class="px-[6px] py-[2px] rounded-[5px] bg-[#d9822b] text-white text-[0.68rem] font-bold tracking-[0.06em] uppercase">
            Dev
          </span>
          <h1 class="m-0 text-[1rem] font-[650]">CSS → SVG Gradient Lab</h1>
        </div>
        <div class="flex items-center gap-[10px]">
          <a href="./" class="text-muted no-underline font-[550] hover:text-ink">
            ← Ghost Cube
          </a>
          <button type="button" class={ACTION_BTN_CLS} onClick={toggleScheme}>
            {scheme() === 'dark' ? 'Light mode' : 'Dark mode'}
          </button>
        </div>
      </header>

      <main class="max-w-[1120px] mx-auto px-[20px] pt-[18px] pb-[32px] grid gap-[16px]">
        {/* Input panel */}
        <section class="border border-line rounded-[14px] bg-raised px-[16px] py-[14px] min-w-0">
          <div class="flex flex-wrap items-center justify-between gap-[10px] mb-[10px]">
            <div class="flex flex-wrap items-center gap-[6px]" role="tablist" aria-label="Input mode">
              <button
                type="button"
                role="tab"
                aria-selected={ariaBool(inputMode() === 'editor')}
                class={PILL_BTN_CLS}
                onClick={() => setInputMode('editor')}
              >
                Pattern Editor
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={ariaBool(inputMode() === 'raw')}
                class={PILL_BTN_CLS}
                onClick={() => setInputMode('raw')}
              >
                Raw CSS
              </button>
            </div>
            <div class="flex flex-wrap items-center gap-[6px]">
              <button
                type="button"
                data-copied={copiedId() === 'css' ? 'true' : undefined}
                class={ACTION_BTN_CLS}
                onClick={() => void copyText('css', activeCss())}
              >
                {copiedId() === 'css' ? 'Copied' : 'Copy CSS'}
              </button>
              <button
                type="button"
                data-copied={copiedId() === 'cube' ? 'true' : undefined}
                title="Copy a cube.color(...) console command for Ghost Cube"
                class={ACTION_BTN_CLS}
                onClick={() => {
                  const body = activeCss().replace(/`/g, '\\`');
                  void copyText('cube', `cube.color(\`\n${body}\n\`)`);
                }}
              >
                {copiedId() === 'cube' ? 'Copied' : 'Copy cube.color()'}
              </button>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-x-[8px] gap-y-[6px] mb-[12px] pb-[10px] border-b border-line">
            <span class="text-[0.78rem] text-muted mr-[2px]">Presets</span>
            <div class="flex flex-wrap items-center gap-[6px]" role="group" aria-label="Pattern presets">
              <For each={PATTERN_PRESETS}>
                {(preset, i) => (
                  <button
                    type="button"
                    aria-pressed={ariaBool(activePreset() === i())}
                    class={PILL_BTN_CLS}
                    onClick={() => {
                      setActivePreset(i());
                      if (preset.model) {
                        setModel(() => cloneModel(preset.model!));
                        setUsingModel(true);
                        setPresetRev((r) => r + 1);
                      } else if (preset.rawCss !== undefined) {
                        setInputMode('raw');
                        setRawCss(preset.rawCss);
                        setUsingModel(false);
                      }
                    }}
                  >
                    {preset.name}
                  </button>
                )}
              </For>
            </div>
          </div>

          <div hidden={inputMode() !== 'editor'}>
            <PatternEditor
              model={model}
              onMutate={(fn) => {
                setModel(fn);
                setUsingModel(true);
              }}
              presetRev={presetRev()}
              visible={inputMode() === 'editor'}
            />
          </div>

          <textarea
            hidden={inputMode() !== 'raw'}
            spellcheck="false"
            aria-label="CSS gradient input"
            value={activeCss()}
            class="block w-full min-h-[118px] px-[12px] py-[10px] border border-line rounded-[10px] bg-well text-ink font-mono text-[12.5px] leading-[1.55] resize-y [tab-size:2] focus:outline-2 focus:outline-accent focus:outline-offset-1"
            onInput={(e) => {
              setRawCss(e.currentTarget.value);
              setUsingModel(false);
              setActivePreset(null);
            }}
          />

          <div class="flex flex-col gap-[6px] mt-[9px]">
            <div class="flex flex-wrap gap-x-[12px] gap-y-[6px] text-[0.78rem] text-muted">
              <For each={translated().statPills}>
                {(text) => (
                  <span class="px-[8px] py-[2px] rounded-full bg-well border border-line font-mono text-[0.73rem]">
                    {text}
                  </span>
                )}
              </For>
            </div>
            <Show when={translated().warnings.length > 0}>
              <div class="px-[10px] py-[7px] rounded-[8px] border border-[color-mix(in_oklab,var(--warn)_45%,transparent)] bg-[color-mix(in_oklab,var(--warn)_10%,transparent)] text-[var(--warn)] text-[0.78rem]">
                {translated().warnings.join(' · ')}
              </div>
            </Show>
          </div>
        </section>

        {/* Output comparison panel */}
        <section class="border border-line rounded-[14px] bg-raised px-[16px] py-[14px] min-w-0">
          <div class="flex flex-wrap items-center justify-between gap-[10px] mb-[10px]">
            <div class="flex flex-wrap items-center gap-[6px]" role="tablist" aria-label="Comparison mode">
              <button
                type="button"
                role="tab"
                aria-selected={ariaBool(viewMode() === 'split')}
                class={PILL_BTN_CLS}
                onClick={() => setViewMode('split')}
              >
                Side by side
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={ariaBool(viewMode() === 'swipe')}
                class={PILL_BTN_CLS}
                onClick={() => setViewMode('swipe')}
              >
                Swipe overlay
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={ariaBool(viewMode() === 'ghost')}
                class={PILL_BTN_CLS}
                onClick={() => setViewMode('ghost')}
              >
                Ghost face
              </button>
            </div>

            <div class="flex flex-wrap items-center gap-x-[14px] gap-y-[8px]">
              <div class="flex flex-wrap items-center gap-[6px]" role="group" aria-label="Render aspect ratio">
                <span class="text-[0.78rem] text-muted mr-[2px]">Aspect</span>
                <For each={ASPECT_OPTIONS}>
                  {(opt) => (
                    <button
                      type="button"
                      aria-pressed={ariaBool(ratio() === opt.key)}
                      class={PILL_BTN_CLS}
                      onClick={() => setRatio(opt.key)}
                    >
                      {opt.label}
                    </button>
                  )}
                </For>
              </div>
              <div class="flex flex-wrap items-center gap-[6px]" role="group" aria-label="Transparent backdrop">
                <span class="text-[0.78rem] text-muted mr-[2px]">Backdrop</span>
                <For each={BACKDROP_OPTIONS}>
                  {(opt) => (
                    <button
                      type="button"
                      aria-pressed={ariaBool(backdrop() === opt.key)}
                      class={PILL_BTN_CLS}
                      onClick={() => setBackdrop(opt.key)}
                    >
                      {opt.label}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </div>

          {/* Side by side stage */}
          <div
            hidden={viewMode() !== 'split'}
            class="grid grid-cols-2 max-[720px]:grid-cols-1 gap-[14px] [&[hidden]]:hidden"
          >
            <div class="flex flex-col gap-[8px] min-w-0">
              <div class="flex items-center justify-between text-[0.82rem] font-semibold">
                <span>CSS render</span>
                <span class="text-[0.72rem] font-medium text-muted font-mono">Browser CSS engine</span>
              </div>
              <div class="canvas-wrap" data-ratio={ratio()} data-backdrop={backdrop()}>
                <div ref={(el) => { cssPreviewEl = el; }} class="w-full h-full overflow-hidden" />
              </div>
            </div>

            <div class="flex flex-col gap-[8px] min-w-0">
              <div class="flex items-center justify-between text-[0.82rem] font-semibold">
                <span>SVG render</span>
                <span class="text-[0.72rem] font-medium text-muted font-mono">Translated &lt;svg&gt;</span>
              </div>
              <div class="canvas-wrap" data-ratio={ratio()} data-backdrop={backdrop()}>
                <div ref={(el) => { svgPreviewEl = el; }} class="svg-box w-full h-full overflow-hidden" />
              </div>
            </div>
          </div>

          {/* Swipe overlay stage */}
          <div hidden={viewMode() !== 'swipe'} class="[&[hidden]]:hidden">
            <div
              class="canvas-wrap swipe-wrap select-none"
              data-ratio={ratio()}
              data-backdrop={backdrop()}
            >
              <div ref={(el) => { swipeCssEl = el; }} class="absolute inset-0" />
              <div
                class="absolute inset-0"
                style={{ 'clip-path': `inset(0 0 0 ${swipePct()}%)` }}
              >
                <div ref={(el) => { swipeSvgEl = el; }} class="svg-box w-full h-full overflow-hidden" />
              </div>
              <div
                class="absolute top-0 bottom-0 w-[2px] bg-accent shadow-[0_0_0_1px_rgb(0_0_0/0.35)] pointer-events-none"
                style={{ left: `${swipePct()}%` }}
              >
                <span class="absolute top-[10px] right-[8px] px-[7px] py-[2px] rounded-full bg-[rgb(18_20_26/0.78)] text-white text-[0.7rem] font-[650] tracking-[0.04em]">
                  CSS
                </span>
                <span class="absolute top-[10px] left-[8px] px-[7px] py-[2px] rounded-full bg-[rgb(18_20_26/0.78)] text-white text-[0.7rem] font-[650] tracking-[0.04em]">
                  SVG
                </span>
              </div>
              <input
                type="range"
                min="0"
                max="100"
                value={swipePct()}
                aria-label="Swipe between CSS and SVG render"
                class="absolute inset-0 w-full h-full m-0 opacity-0 cursor-ew-resize"
                onInput={(e) => setSwipePct(Number(e.currentTarget.value))}
              />
            </div>
          </div>

          {/* Ghost face stage */}
          <div
            hidden={viewMode() !== 'ghost'}
            class="flex flex-col items-center gap-[10px] [&[hidden]]:hidden"
          >
            <div class="w-[280px] h-[280px] p-[18px] rounded-[14px] border border-line bg-[light-dark(#e9ecf2,#12151c)]">
              <div ref={(el) => { ghostPreviewEl = el; }} class="svg-box w-full h-full" />
            </div>
            <p class="m-0 text-[0.8rem] text-muted text-center">
              Translated SVG layers clipped onto the puzzle&apos;s real front-face sticker geometry (laying groundwork for custom pattern stickers).
            </p>
          </div>
        </section>

        {/* Generated SVG code panel */}
        <section class="border border-line rounded-[14px] bg-raised px-[16px] py-[14px] min-w-0">
          <div class="flex flex-wrap items-center justify-between gap-[10px] mb-[10px]">
            <h2 class="m-0 text-[0.86rem] font-[650] text-muted uppercase tracking-[0.05em]">Generated SVG</h2>
            <button
              type="button"
              data-copied={copiedId() === 'svg' ? 'true' : undefined}
              class={ACTION_BTN_CLS}
              onClick={() => void copyText('svg', translated().lastSvg)}
            >
              {copiedId() === 'svg' ? 'Copied' : 'Copy SVG'}
            </button>
          </div>
          <pre class="m-0 px-[14px] py-[12px] max-h-[260px] overflow-auto rounded-[10px] border border-line bg-well text-ink font-mono text-[12px] leading-[1.5] whitespace-pre">
            {translated().lastSvg}
          </pre>
        </section>
      </main>
    </div>
  );
};
