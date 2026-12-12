// Root SolidJS 2.0 application shell for Ghost Cube UI chrome.

import { Loading, createEffect, createSignal, lazy, onSettled } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AboutDialog } from './components/AboutDialog';
import { BottomNav } from './components/BottomNav';
import { PopoverHost } from './components/editors/PopoverHost';
import { ShaderFocusPill } from './components/ShaderFocusPill';
import { SharedHtmlPrompt } from './components/SharedHtmlPrompt';
import { Toast } from './components/Toast';
import { TopTools } from './components/TopTools';
import { AppContext } from './state/app-context';
import { createCubeStore } from './state/cube-store';
import { getOrCreateEngine } from './state/engine';
import { createSchemeStore } from './state/scheme-store';
import { createThemeStore } from './state/theme-store';

const LazyDevPanel = import.meta.env.DEV ? lazy(() => import('./dev/DevPanel')) : null;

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

  const measureFraming = (): void => {
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    if (!vh || !vw || heldNow) {
      engine.cube.clearSafeArea();
      return;
    }

    const nav = document.querySelector<HTMLElement>('nav');
    const pop = document.querySelector<HTMLElement>('.color-popover:not([data-no-reframe])');
    let blockerTop = vh;

    if (nav) {
      const r = nav.getBoundingClientRect();
      if (r.height > 0) {
        const restingTop = vh - (vw < 640 ? 8 : 18) - r.height;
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
    const safeBottom = Math.max(120, blockerTop - bottomGap);

    let safeTop = 18;
    if (vw < 640) {
      const tools = document.querySelector<HTMLElement>('.tools');
      const toolsBottom = tools ? tools.getBoundingClientRect().bottom : 56;
      safeTop = Math.min(toolsBottom + 8, Math.max(14, safeBottom - 160));
    }

    engine.cube.setSafeArea(safeTop, safeBottom);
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
    window.addEventListener('resize', scheduleFraming);
    window.addEventListener('ghost-overlay-layout', scheduleFraming);
    scheduleFraming();

    return () => {
      cancelAnimationFrame(syncRaf);
      ro.disconnect();
      window.removeEventListener('resize', scheduleFraming);
      window.removeEventListener('ghost-overlay-layout', scheduleFraming);
      engine.cube.clearSafeArea();
    };
  });

  return (
    <AppContext value={{ engine, scheme, cube, theme }}>
      <TopTools onOpenAbout={() => setAboutOpen(true)} />
      <BottomNav />
      <SharedHtmlPrompt />
      <ShaderFocusPill />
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
