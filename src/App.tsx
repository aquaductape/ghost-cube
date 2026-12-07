// Root SolidJS 2.0 application shell for Ghost Cube UI chrome.

import { Loading, createSignal, lazy } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AboutDialog } from './components/AboutDialog';
import { BottomNav } from './components/BottomNav';
import { PopoverHost } from './components/editors/PopoverHost';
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

  return (
    <AppContext value={{ engine, scheme, cube, theme }}>
      <TopTools onOpenAbout={() => setAboutOpen(true)} />
      <BottomNav />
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
