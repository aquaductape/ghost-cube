// Root SolidJS 2.0 application shell for Ghost Cube UI chrome.

import { createSignal, onSettled } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AboutDialog } from './components/AboutDialog';
import { BottomNav } from './components/BottomNav';
import { LegacyPopoverBridge } from './components/LegacyPopoverBridge';
import { Toast } from './components/Toast';
import { TopTools } from './components/TopTools';
import { AppContext } from './state/app-context';
import { createCubeStore } from './state/cube-store';
import { getOrCreateEngine } from './state/engine';
import { createSchemeStore } from './state/scheme-store';
import { createThemeStore } from './state/theme-store';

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

  onSettled(() => {
    if (import.meta.env.DEV && !document.querySelector('.dev-panel')) {
      void import('./dev').then(({ devPanel }) => devPanel(engine.input, engine.cube));
    }
  });

  return (
    <AppContext value={{ engine, scheme, cube, theme }}>
      <TopTools onOpenAbout={() => setAboutOpen(true)} />
      <BottomNav />
      <Toast />
      <AboutDialog open={aboutOpen()} onClose={() => setAboutOpen(false)} />
      <LegacyPopoverBridge />
    </AppContext>
  );
};
