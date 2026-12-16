// Bottom floating navigation bar hosting Main, Colors, Surface, Logo, and Pins views
// with directional slide transitions and Escape-key back navigation.

import { Match, Switch, createMemo, onSettled, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AppContext } from '../state/app-context';
import { remoteKeyboardOpen } from '../state/app-settings';
import { isMobileViewport, mobileTooltipPlacement } from '../state/picker-prefs';
import { ColorsMenu } from './ColorsMenu';
import { LogoMenu } from './LogoMenu';
import { MainMenu } from './MainMenu';
import { PinsMenu } from './PinsMenu';
import { SurfaceMenu } from './SurfaceMenu';

export const BottomNav: VoidComponent = () => {
  const { cube, theme } = useContext(AppContext);

  const coveredByBottomPopover = createMemo(() => (
    isMobileViewport() &&
    mobileTooltipPlacement() === 'bottom' &&
    theme.activePopover()?.kind === 'color'
  ));

  const hiddenForRemoteKeyboard = createMemo(() => remoteKeyboardOpen());
  const navHidden = createMemo(() => coveredByBottomPopover() || hiddenForRemoteKeyboard());

  onSettled(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || hiddenForRemoteKeyboard()) return;
      // Popovers listen in capture phase and stopImmediatePropagation when open.
      const view = theme.menuView();
      if (view === 'pins' || view === 'surface' || view === 'logo') {
        event.preventDefault();
        theme.setMenuView('colors');
      } else if (view === 'colors') {
        event.preventDefault();
        theme.setMenuView('main');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  return (
    <nav
      aria-label="Puzzle controls"
      data-view={theme.menuView()}
      data-navigated={theme.navDirection() ?? undefined}
      inert={cube.controlsHeld() || navHidden() || undefined}
      class={[
        'fixed left-1/2 bottom-[calc(18px+var(--kb-inset,0px))] -translate-x-1/2 w-max max-w-[calc(100vw-24px)] px-[14px] py-[9px] border border-line rounded-[14px] bg-panel backdrop-blur-[14px] shadow-[0_10px_30px_rgb(0_0_0/0.14)] max-sm:left-[8px] max-sm:right-[8px] max-sm:bottom-[calc(8px+var(--kb-inset,0px))] max-sm:translate-x-0 max-sm:w-auto max-sm:max-w-none max-sm:p-[8px] transition-[opacity,translate] duration-150',
        { 'opacity-0 invisible pointer-events-none translate-y-[12px]': navHidden() },
      ]}
    >
      <Switch>
        <Match when={theme.menuView() === 'main'}>
          <MainMenu />
        </Match>
        <Match when={theme.menuView() === 'colors'}>
          <ColorsMenu />
        </Match>
        <Match when={theme.menuView() === 'surface'}>
          <SurfaceMenu />
        </Match>
        <Match when={theme.menuView() === 'logo'}>
          <LogoMenu />
        </Match>
        <Match when={theme.menuView() === 'pins'}>
          <PinsMenu />
        </Match>
      </Switch>
    </nav>
  );
};
