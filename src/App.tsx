// Root SolidJS 2.0 application shell for Ghost Cube UI chrome.

import { Loading, createEffect, createSignal, lazy, onSettled } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AboutDialog } from './components/AboutDialog';
import { BottomNav } from './components/BottomNav';
import { PopoverHost } from './components/editors/PopoverHost';
import { SharedHtmlPrompt } from './components/SharedHtmlPrompt';
import { Toast } from './components/Toast';
import { TopTools } from './components/TopTools';
import { AppContext } from './state/app-context';
import { getRemoteKeyboardOpen, remoteKeyboardOpen } from './state/app-settings';
import { createCubeStore } from './state/cube-store';
import { getOrCreateEngine } from './state/engine';
import { createSchemeStore } from './state/scheme-store';
import { createThemeStore } from './state/theme-store';
import { debugIosKb } from './dev/ios-kb-debug';

const LazyDevPanel = import.meta.env.DEV ? lazy(() => import('./dev/DevPanel')) : null;

const isEditableElement = (el: EventTarget | Element | null): boolean => (
  el instanceof HTMLInputElement
  || el instanceof HTMLTextAreaElement
  || el instanceof HTMLSelectElement
  || (el instanceof HTMLElement && el.isContentEditable)
);

export const App: VoidComponent = () => {
  const engine = getOrCreateEngine();
  const scheme = createSchemeStore();

  let resetMenuToMain: (() => void) | undefined;
  const cube = createCubeStore(engine, {
    onOpeningReset: () => resetMenuToMain?.(),
  });
  const theme = createThemeStore(engine, cube.say);
  resetMenuToMain = () => theme.setMenuView('main', false);

  const [aboutOpen, setAboutOpen] = createSignal(false);

  // Measure bottom menus and open popovers so the cube glides cleanly into the unobstructed view.
  let heldNow = false;
  let syncRaf = 0;
  let lastKbInset = 0;
  let resettingScroll = false;
  let lastScrollNudgeAt = 0;
  const scrollResetTimers: number[] = [];

  const clearScrollResetTimers = (): void => {
    while (scrollResetTimers.length) {
      clearTimeout(scrollResetTimers.pop());
    }
  };

  const applyKbInset = (px: number): void => {
    const rounded = Math.max(0, Math.round(px));
    if (rounded === lastKbInset) return;
    lastKbInset = rounded;
    if (rounded > 0) {
      document.documentElement.style.setProperty('--kb-inset', `${rounded}px`);
    } else {
      document.documentElement.style.removeProperty('--kb-inset');
    }
  };

  // Keep the app viewport anchored at (0, 0) when not pinch-zoomed so iOS Safari
  // does not overscroll past the bottom of the 100%-tall page into deadspace when
  // focusing inputs inside the bottom navigation bar.
  const resetPageScroll = (): void => {
    if (resettingScroll) return;
    const vv = window.visualViewport;
    if (vv && vv.scale > 1.01) return;
    const scrolled = window.scrollY !== 0 || window.scrollX !== 0;
    const shifted = vv ? (vv.offsetTop > 0.5 || vv.offsetLeft > 0.5) : false;
    if (!scrolled && !shifted) return;
    resettingScroll = true;
    try {
      window.scrollTo(0, 0);
      const now = performance.now();
      if (vv && vv.offsetTop > 1 && window.scrollY === 0 && now - lastScrollNudgeAt > 120) {
        lastScrollNudgeAt = now;
        window.scrollTo(0, 1);
        window.scrollTo(0, 0);
      }
    } catch { /* ignore */ } finally {
      resettingScroll = false;
    }
  };

  const measureFraming = (): void => {
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    if (!vh || !vw || heldNow) {
      applyKbInset(0);
      engine.cube.clearSafeArea();
      return;
    }

    const vv = window.visualViewport;
    const notZoomed = !vv || vv.scale <= 1.01;
    const visibleTop = vv && notZoomed ? Math.max(0, vv.offsetTop) : 0;
    const visibleBottom = vv && notZoomed ? Math.min(vh, vv.offsetTop + vv.height) : vh;
    const vk = (navigator as Navigator & { virtualKeyboard?: { boundingRect?: DOMRect } }).virtualKeyboard;
    const vkHeight = vk?.boundingRect?.height ?? 0;

    const nav = document.querySelector<HTMLElement>('nav');
    const pop = document.querySelector<HTMLElement>('.color-popover:not([data-no-reframe])');
    const kbOpen = getRemoteKeyboardOpen();
    // On browsers where the soft keyboard overlays without shrinking innerHeight
    // (e.g. iOS 15–18 Safari), lift bottom chrome above the visual viewport bottom.
    const kbBottomInset = vv && notZoomed && !kbOpen
      ? Math.max(0, vh - (vv.offsetTop + vv.height))
      : 0;
    applyKbInset(kbBottomInset);

    let blockerTop = Math.min(vh, visibleBottom, vkHeight > 0 ? vh - vkHeight : vh);

    if (nav && !kbOpen && !nav.inert) {
      const r = nav.getBoundingClientRect();
      if (r.height > 0) {
        const restingTop = vh - (vw < 640 ? 8 : 18) - kbBottomInset - r.height;
        blockerTop = Math.min(blockerTop, r.top, restingTop);
      }
    }
    if (pop) {
      const r = pop.getBoundingClientRect();
      if (r.height > 0 && r.bottom > vh * 0.25 && r.top < blockerTop) {
        blockerTop = r.top;
      }
    }

    const bottomGap = vw < 640 ? 12 : 16;
    const minSafeHeight = vw < 640 && !kbOpen ? 80 : 120;
    const safeBottom = Math.max(visibleTop + minSafeHeight, blockerTop - bottomGap);

    let safeTop = visibleTop + 18;
    if (vw < 640) {
      const tools = document.querySelector<HTMLElement>('.tools');
      const toolsBottom = tools ? tools.getBoundingClientRect().bottom : visibleTop + 56;
      const visibleToolsBottom = Math.max(visibleTop + 14, toolsBottom + 8);
      const minCubeBand = kbOpen ? 200 : 160;
      safeTop = Math.max(visibleTop + 12, Math.min(visibleToolsBottom, safeBottom - minCubeBand));
    }

    engine.cube.setSafeArea(safeTop, safeBottom);

    if (import.meta.env.DEV && vw < 640 && isEditableElement(document.activeElement) && !kbOpen) {
      const navRect = nav?.getBoundingClientRect();
      debugIosKb('ui.kb.viewport', {
        id: document.activeElement?.id || document.activeElement?.tagName || '',
        innerH: vh,
        docH: document.documentElement.clientHeight,
        vvH: vv ? Math.round(vv.height) : null,
        vvTop: vv ? Math.round(vv.offsetTop) : null,
        vvScale: vv ? Number(vv.scale.toFixed(2)) : null,
        scrollY: Math.round(window.scrollY),
        kbInset: Math.round(kbBottomInset),
        navTop: navRect ? Math.round(navRect.top) : null,
        navBot: navRect ? Math.round(navRect.bottom) : null,
        safeTop: Math.round(safeTop),
        safeBot: Math.round(safeBottom),
      });
    }
  };

  const scheduleFraming = (): void => {
    cancelAnimationFrame(syncRaf);
    syncRaf = requestAnimationFrame(measureFraming);
  };

  createEffect(
    () => ({
      held: cube.controlsHeld(),
      view: theme.menuView(),
      pop: theme.activePopover(),
      kb: remoteKeyboardOpen(),
    }),
    ({ held }) => {
      heldNow = held;
      scheduleFraming();
    },
  );

  onSettled(() => {
    const ro = new ResizeObserver(scheduleFraming);
    const nav = document.querySelector<HTMLElement>('nav');
    if (nav) ro.observe(nav);
    const vv = window.visualViewport;
    const vk = (navigator as Navigator & { virtualKeyboard?: EventTarget }).virtualKeyboard;

    const onViewportShift = (): void => {
      resetPageScroll();
      scheduleFraming();
    };

    const scheduleScrollSettle = (delays: readonly number[]): void => {
      clearScrollResetTimers();
      for (const delay of delays) {
        scrollResetTimers.push(window.setTimeout(() => {
          resetPageScroll();
          scheduleFraming();
        }, delay));
      }
    };

    const onFocusIn = (event: FocusEvent): void => {
      if (!isEditableElement(event.target) || getRemoteKeyboardOpen()) return;
      scheduleScrollSettle([0, 60, 180, 320]);
    };

    const onFocusOut = (event: FocusEvent): void => {
      if (!isEditableElement(event.target)) return;
      scheduleScrollSettle([60, 220]);
    };

    window.addEventListener('resize', onViewportShift);
    window.addEventListener('scroll', onViewportShift, { passive: true });
    window.addEventListener('ghost-overlay-layout', scheduleFraming);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    vv?.addEventListener('resize', onViewportShift);
    vv?.addEventListener('scroll', onViewportShift);
    vk?.addEventListener?.('geometrychange', scheduleFraming);
    scheduleFraming();

    return () => {
      cancelAnimationFrame(syncRaf);
      clearScrollResetTimers();
      ro.disconnect();
      window.removeEventListener('resize', onViewportShift);
      window.removeEventListener('scroll', onViewportShift);
      window.removeEventListener('ghost-overlay-layout', scheduleFraming);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      vv?.removeEventListener('resize', onViewportShift);
      vv?.removeEventListener('scroll', onViewportShift);
      vk?.removeEventListener?.('geometrychange', scheduleFraming);
      applyKbInset(0);
      engine.cube.clearSafeArea();
    };
  });

  return (
    <AppContext value={{ engine, scheme, cube, theme }}>
      <TopTools onOpenAbout={() => setAboutOpen(true)} />
      <BottomNav />
      <SharedHtmlPrompt />
      <Toast />
      <AboutDialog open={aboutOpen()} onClose={() => setAboutOpen(false)} />
      <PopoverHost />
      {LazyDevPanel && (
        <Loading>
          <LazyDevPanel settings={engine.input} cube={engine.cube} />
        </Loading>
      )}
    </AppContext>
  );
};
