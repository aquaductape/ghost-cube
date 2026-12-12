// Reactive bridge for GhostCube gameplay state, opening story, engagement,
// cubelet filter, toast notifications, and shuffle reload persistence.

import { createSignal, onSettled } from 'solid-js';
import type { CubeSize } from '../cube';
import type { Piece } from '../puzzles/puzzle';
import { requestedUrlSize } from './engine';
import type { GhostEngine } from './engine';
import { copyText } from './theme-store';

export type PieceKind = Piece['type'];

const CUBELET_FAINT = 0.10;
const SAVED_KEY = 'ghost-cube-shuffle';
const DRAGS_BEFORE_ENGAGING = { press: 5, trackpad: 8 };
const TRACKPAD_TOWARDS_PRESSES = 4;
const DRAG_PAUSE = 4000;

export interface CubeStore {
  readonly aligned: () => boolean;
  readonly solved: () => boolean;
  readonly canUndo: () => boolean;
  readonly atHome: () => boolean;
  readonly broken: () => boolean;
  readonly repairing: () => boolean;
  readonly engaged: () => boolean;
  readonly shiftHighlight: () => boolean;
  readonly activeCubelet: () => PieceKind | null;
  readonly controlsHeld: () => boolean;
  readonly toastText: () => string;
  readonly toastVisible: () => boolean;
  readonly size: () => CubeSize;
  readonly hasLogos: () => boolean;
  readonly cubeShareCopied: () => boolean;
  say(text: string): void;
  copyCubeShareLink(): void;
  shift(): void;
  shuffle(): void;
  undo(): void;
  reset(): void;
  realign(): void;
  repair(): void;
  toggleCubelet(type: PieceKind): void;
  setCubeletFilter(type: PieceKind | null): void;
  playOpening(): void;
}

export function createCubeStore(
  engine: GhostEngine,
  opts: { onOpeningReset?: () => void } = {},
): CubeStore {
  const { cube, svg, story } = engine;
  const page = document.documentElement;

  const [aligned, setAligned] = createSignal(cube.puzzle.aligned);
  const [solved, setSolved] = createSignal(cube.puzzle.isSolved());
  const [canUndo, setCanUndo] = createSignal(!cube.puzzle.isSolved() && cube.history.length > 0);
  const [atHome, setAtHome] = createSignal(cube.atHome);
  const [broken, setBroken] = createSignal(cube.broken);
  const [repairing, setRepairing] = createSignal(cube.repairing);
  const [engaged, setEngagedSignal] = createSignal(false);
  const [shiftHighlight, setShiftHighlight] = createSignal(false);
  const [activeCubelet, setActiveCubeletSignal] = createSignal<PieceKind | null>(null);
  const [controlsHeld, setControlsHeld] = createSignal(cube.opening);
  const [toastText, setToastText] = createSignal('');
  const [toastVisible, setToastVisible] = createSignal(false);
  const [size, setSizeSignal] = createSignal<CubeSize>(cube.size);
  const [hasLogos, setHasLogosSignal] = createSignal(cube.hasLogos);
  const [cubeShareCopied, setCubeShareCopied] = createSignal(false);

  // Synchronous backing mirrors for imperative event handlers (Solid 2.0 reads lag writes until flush).
  let engagedNow = false;
  let activeCubeletNow: PieceKind | null = null;
  let toastTimer: number | undefined;
  let cubeShareResetTimer: number | undefined;
  let shiftHighlightTimer: number | undefined;
  let dragPause: number | undefined;
  let touching = false;
  let resumed = false;
  let latestStory = 0;
  const drags = { press: 0, trackpad: 0 };

  const say = (text: string): void => {
    setToastText(text);
    setToastVisible(true);
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => setToastVisible(false), 2600);
  };

  const copyCubeShareLink = (): void => {
    const label = cube.size === '3x3' ? 'Cube' : cube.size.replaceAll('x', '×');
    void cube.shareUrlAsync().then((url) =>
      copyText(url).then((copied) => {
        say(copied ? `${label} link copied` : url);
        if (copied) {
          setCubeShareCopied(true);
          clearTimeout(cubeShareResetTimer);
          cubeShareResetTimer = window.setTimeout(() => setCubeShareCopied(false), 1600);
        }
      }),
    );
  };

  const setEngaged = (next: boolean): void => {
    if (engagedNow === next) return;
    engagedNow = next;
    setEngagedSignal(next);
  };

  const highlightShift = (mode: 'on' | 'linger' | 'off'): void => {
    clearTimeout(shiftHighlightTimer);
    shiftHighlightTimer = undefined;
    if (mode === 'off') {
      setShiftHighlight(false);
      return;
    }
    setShiftHighlight(true);
    if (mode === 'linger') {
      shiftHighlightTimer = window.setTimeout(() => setShiftHighlight(false), 2200);
    }
  };

  const setCubelet = (type: PieceKind | null, animate = true): void => {
    activeCubeletNow = type;
    setActiveCubeletSignal(type);
    if (!animate) return;
    if (type) cube.stage((piece) => ({ opacity: piece.type === type ? 1 : CUBELET_FAINT }), 400);
    else cube.stage(() => ({}), 400);
  };

  const hold = (held: boolean): void => {
    if (held) page.dataset.opening = '';
    else delete page.dataset.opening;
    setControlsHeld(held);
  };

  const moved = (): boolean => !cube.puzzle.isSolved() && cube.canRewind;

  const refresh = (): void => {
    const { puzzle } = cube;
    const isSolved = puzzle.isSolved();
    setSizeSignal(cube.size);
    setHasLogosSignal(cube.hasLogos);
    setAligned(puzzle.aligned);
    setSolved(isSolved);
    setCanUndo(!isSolved && cube.history.length > 0);
    setAtHome(cube.atHome);
    if (puzzle.aligned) highlightShift('off');
  };

  const keepShuffle = (): void => {
    if (!cube.puzzle.is3x3) return;
    try {
      if (cube.shuffled && !cube.puzzle.isSolved()) localStorage.setItem(SAVED_KEY, JSON.stringify(cube.save()));
      else localStorage.removeItem(SAVED_KEY);
    } catch { /* not kept, but still played */ }
  };

  const dragged = (): boolean => drags.press + drags.trackpad > 0;
  const tooMany = (kind: 'press' | 'trackpad'): boolean => (kind === 'press'
    ? drags.press + Math.min(drags.trackpad, TRACKPAD_TOWARDS_PRESSES) > DRAGS_BEFORE_ENGAGING.press
    : drags.press + drags.trackpad > DRAGS_BEFORE_ENGAGING.trackpad);

  const waitAfterDrag = (): void => {
    clearTimeout(dragPause);
    dragPause = window.setTimeout(() => {
      if (!cube.opening && !story.playing) setEngaged(true);
    }, DRAG_PAUSE);
  };

  const resume = (): void => {
    if (resumed && moved()) setEngaged(true);
    resumed = false;
  };

  const tell = async (): Promise<void> => {
    const telling = ++latestStory;
    page.dataset.story = '';
    await story.play();
    if (telling !== latestStory) return;
    delete page.dataset.story;
    hold(false);
  };

  onSettled(() => {
    page.dataset.ready = '';

    // Restore a saved shuffle across reload (once per engine lifetime; skipped for non-3×3 ?size= links).
    const urlSize = requestedUrlSize();
    if ((urlSize === null || urlSize === '3x3') && cube.puzzle.is3x3 && !cube.shuffled && cube.history.length === 0) {
      try {
        const kept = localStorage.getItem(SAVED_KEY);
        if (kept) {
          try { resumed = cube.restore(JSON.parse(kept)); } catch { /* unreadable */ }
          if (!resumed) localStorage.removeItem(SAVED_KEY);
        }
      } catch { /* storage unavailable */ }
    }

    if ('resumed' in page.dataset) {
      requestAnimationFrame(() => requestAnimationFrame(() => { delete page.dataset.resumed; }));
    }

    refresh();
    hold(cube.opening);
    if (!cube.opening) resume();

    const onChange = (): void => {
      refresh();
      keepShuffle();
      if (!cube.opening && !story.playing && moved()) setEngaged(true);
    };
    const onHome = (): void => { setAtHome(cube.atHome); };
    const onSolved = (): void => { if (!story.playing) say('Solved — a cube again.'); };
    const onBlocked = (): void => say(touching
      ? 'That layer is blocked. Align layers first.'
      : 'That layer is blocked. Align the layers first (G).');
    const onStrain = (event: Event): void => {
      const active = event instanceof CustomEvent && Boolean(event.detail?.active);
      highlightShift(active ? 'on' : 'linger');
    };
    const onBroken = (): void => {
      setBroken(true);
      setRepairing(false);
      highlightShift('off');
      if (activeCubeletNow) setCubelet(null, false);
      clearTimeout(toastTimer);
      setToastVisible(false);
    };
    const onRepairing = (): void => {
      setRepairing(true);
    };
    const onRepaired = (): void => {
      setBroken(false);
      setRepairing(false);
      refresh();
    };
    const onOpening = (): void => {
      latestStory++;
      resumed = false;
      story.stop();
      setCubelet(null, false);
      setEngaged(false);
      opts.onOpeningReset?.();
      drags.press = drags.trackpad = 0;
      clearTimeout(dragPause);
      highlightShift('off');
      delete page.dataset.story;
      hold(true);
    };
    const onOpened = (event: Event): void => {
      if (event instanceof CustomEvent && event.detail?.finished && !resumed && cube.puzzle.is3x3) void tell();
      else hold(false);
      resume();
    };
    const onSizeChange = (): void => {
      latestStory++;
      resumed = false;
      story.stop();
      delete page.dataset.story;
      hold(false);
      setSizeSignal(cube.size);
      setHasLogosSignal(cube.hasLogos);
      setBroken(false);
      setRepairing(false);
      setCubelet(null, false);
      highlightShift('off');
      refresh();
    };

    const onWindowPointerDown = (event: PointerEvent): void => {
      touching = event.pointerType === 'touch';
      if (story.stop()) {
        event.stopImmediatePropagation();
        event.preventDefault();
      }
    };
    const onWindowKeyDownCapture = (event: KeyboardEvent): void => {
      touching = false;
      if (event.metaKey || event.ctrlKey || event.altKey || ['Shift', 'Tab'].includes(event.key)) return;
      if (story.stop()) {
        event.stopImmediatePropagation();
        event.preventDefault();
      }
    };
    const onWindowKeyDownBubble = (event: KeyboardEvent): void => {
      if (engagedNow || cube.opening || story.playing) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select, dialog, .color-popover')) return;
      if (/^[rludfbmesxyzg]$/i.test(event.key)) setEngaged(true);
    };

    const onSvgPointerDown = (): void => clearTimeout(dragPause);
    const onSvgSpinStart = (): void => clearTimeout(dragPause);
    const onSvgPointerUp = (): void => { if (dragged() && !engagedNow) waitAfterDrag(); };
    const onSvgSpinEnd = (event: Event): void => {
      if (engagedNow || cube.opening || story.playing || !(event instanceof CustomEvent)) return;
      const kind = event.detail?.trackpad ? 'trackpad' : 'press';
      if (event.detail?.moved) drags[kind]++;
      if (tooMany(kind)) setEngaged(true);
      else if (dragged()) waitAfterDrag();
    };

    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') keepShuffle();
    };

    cube.addEventListener('change', onChange);
    cube.addEventListener('home', onHome);
    cube.addEventListener('solved', onSolved);
    cube.addEventListener('blocked', onBlocked);
    cube.addEventListener('strain', onStrain);
    cube.addEventListener('broken', onBroken);
    cube.addEventListener('repairing', onRepairing);
    cube.addEventListener('repaired', onRepaired);
    cube.addEventListener('opening', onOpening);
    cube.addEventListener('opened', onOpened);
    cube.addEventListener('sizechange', onSizeChange);

    svg.addEventListener('pointerdown', onSvgPointerDown);
    svg.addEventListener('spinstart', onSvgSpinStart);
    svg.addEventListener('pointerup', onSvgPointerUp);
    svg.addEventListener('spinend', onSvgSpinEnd);

    window.addEventListener('pointerdown', onWindowPointerDown, { capture: true });
    window.addEventListener('keydown', onWindowKeyDownCapture, { capture: true });
    window.addEventListener('keydown', onWindowKeyDownBubble);
    window.addEventListener('pagehide', keepShuffle);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      clearTimeout(toastTimer);
      clearTimeout(cubeShareResetTimer);
      clearTimeout(shiftHighlightTimer);
      clearTimeout(dragPause);
      cube.removeEventListener('change', onChange);
      cube.removeEventListener('home', onHome);
      cube.removeEventListener('solved', onSolved);
      cube.removeEventListener('blocked', onBlocked);
      cube.removeEventListener('strain', onStrain);
      cube.removeEventListener('broken', onBroken);
      cube.removeEventListener('repairing', onRepairing);
      cube.removeEventListener('repaired', onRepaired);
      cube.removeEventListener('opening', onOpening);
      cube.removeEventListener('opened', onOpened);
      cube.removeEventListener('sizechange', onSizeChange);

      svg.removeEventListener('pointerdown', onSvgPointerDown);
      svg.removeEventListener('spinstart', onSvgSpinStart);
      svg.removeEventListener('pointerup', onSvgPointerUp);
      svg.removeEventListener('spinend', onSvgSpinEnd);

      window.removeEventListener('pointerdown', onWindowPointerDown, { capture: true });
      window.removeEventListener('keydown', onWindowKeyDownCapture, { capture: true });
      window.removeEventListener('keydown', onWindowKeyDownBubble);
      window.removeEventListener('pagehide', keepShuffle);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  });

  const shift = (): void => {
    if (cube.celebrating || cube.resetting) return;
    highlightShift('off');
    setEngaged(true);
    cube.shift();
  };

  const shuffle = (): void => {
    if (cube.celebrating || cube.resetting) return;
    setEngaged(true);
    cube.shuffle();
  };

  const undo = (): void => { cube.undo(); };
  const realign = (): void => { cube.realign(); };
  const repair = (): void => { cube.repair(); };

  const reset = (): void => {
    if (cube.celebrating || cube.resetting || cube.broken) return;
    if (activeCubeletNow) setCubelet(null);
    highlightShift('off');
    cube.rewind({ resetView: true, interrupt: true });
  };

  const toggleCubelet = (type: PieceKind): void => {
    if (cube.broken) return;
    setCubelet(activeCubeletNow === type ? null : type);
  };

  const setCubeletFilter = (type: PieceKind | null): void => {
    if (cube.broken) return;
    setCubelet(type);
  };

  const playOpening = (): void => { cube.playOpening(); };

  return {
    aligned,
    solved,
    canUndo,
    atHome,
    broken,
    repairing,
    engaged,
    shiftHighlight,
    activeCubelet,
    controlsHeld,
    toastText,
    toastVisible,
    size,
    hasLogos,
    cubeShareCopied,
    say,
    copyCubeShareLink,
    shift,
    shuffle,
    undo,
    reset,
    realign,
    repair,
    toggleCubelet,
    setCubeletFilter,
    playOpening,
  };
}
