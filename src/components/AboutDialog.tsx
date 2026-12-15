// About & Controls modal dialog (`<dialog id="about">`), centered cleanly on screen,
// with an in-modal Settings sub-view for user toggles.

import { Show, createEffect, createSignal, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AppContext } from '../state/app-context';
import {
  customFavicon,
  htmlInCanvasEnabled,
  roundedBevels,
  setCustomFavicon,
  setShowLiveTabButtons,
  showLiveTabButtons,
} from '../state/app-settings';
import { isHtmlInCanvasSupported } from '../textures/html-in-canvas-loader';
import { ChevronLeftIcon, CloseLargeIcon, SettingsIcon } from '../ui/icons';
import { BTN_BASE, BTN_ICON, ariaBool } from '../ui/styles';

export interface AboutDialogProps {
  open: boolean;
  onClose: () => void;
}

const KBD =
  'px-[5px] py-[1px] border border-line rounded-[5px] bg-well font-mono text-[0.85em]';

interface SettingToggleRowProps {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: (next: boolean) => void;
}

const SettingToggleRow: VoidComponent<SettingToggleRowProps> = (props) => (
  <button
    type="button"
    id={props.id}
    role="switch"
    aria-checked={ariaBool(props.checked)}
    disabled={props.disabled}
    class="flex items-center justify-between gap-[14px] w-full px-[14px] py-[11px] border-0 bg-transparent text-left text-ink cursor-pointer transition-colors duration-150 hover:enabled:bg-surface/70 disabled:opacity-50 disabled:cursor-default focus-visible:outline-2 focus-visible:outline-accent focus-visible:-outline-offset-2"
    onClick={() => {
      if (!props.disabled) props.onToggle(!props.checked);
    }}
  >
    <span class="min-w-0 flex-1">
      <span class="block text-[0.9rem] font-semibold leading-[1.3]">{props.label}</span>
      <span class="block mt-[2px] text-[0.78rem] text-muted leading-[1.35]">{props.description}</span>
    </span>
    <span
      aria-hidden="true"
      class={[
        'relative inline-flex items-center w-[38px] h-[22px] p-[2px] rounded-full flex-none transition-colors duration-150 border',
        props.checked
          ? 'bg-accent-fill border-accent-fill'
          : 'bg-surface border-line-strong',
      ]}
    >
      <span
        class={[
          'block w-[16px] h-[16px] rounded-full bg-white shadow-[0_1px_3px_rgb(0_0_0/0.3)] transition-transform duration-150',
          props.checked ? 'translate-x-[16px]' : 'translate-x-0',
        ]}
      />
    </span>
  </button>
);

export const AboutDialog: VoidComponent<AboutDialogProps> = (props) => {
  const { engine, cube } = useContext(AppContext);
  const hicSupported = isHtmlInCanvasSupported();
  const [view, setView] = createSignal<'help' | 'settings'>('help');
  let dialogEl: HTMLDialogElement | undefined;

  createEffect(
    () => props.open,
    (isOpen) => {
      const el = dialogEl;
      if (!el) return;
      if (isOpen && !el.open) {
        setView('help');
        el.showModal();
        el.scrollTop = 0;
      } else if (!isOpen && el.open) {
        el.close();
      }
    },
  );

  const handleClose = (): void => {
    setView('help');
    props.onClose();
  };

  const handleReplay = (): void => {
    handleClose();
    cube.playOpening();
  };

  const openSettings = (): void => {
    setView('settings');
    if (dialogEl) dialogEl.scrollTop = 0;
  };

  const backToHelp = (): void => {
    setView('help');
    if (dialogEl) dialogEl.scrollTop = 0;
  };

  return (
    <dialog
      id="about"
      ref={(el) => { dialogEl = el; }}
      onClose={handleClose}
      onClick={(event) => {
        if (event.target === dialogEl) handleClose();
      }}
      class="m-auto w-[min(34rem,calc(100vw-32px))] px-[26px] py-[24px] border-0 rounded-[16px] bg-raised text-ink shadow-[0_30px_80px_rgb(0_0_0/0.3)]"
    >
      <form method="dialog">
        {/* First in the dialog, and focused when it opens, so that a dialog
            taller than the screen opens at its top. */}
        <button
          class={[
            BTN_ICON,
            'close absolute top-[14px] right-[14px] !border-transparent !rounded-full !bg-transparent text-muted [@media(hover:hover)]:hover:!border-transparent [@media(hover:hover)]:hover:!bg-well [@media(hover:hover)]:hover:text-ink',
          ]}
          aria-label="Close"
          title="Close"
          autofocus
        >
          <CloseLargeIcon />
        </button>

        <Show
          when={view() === 'settings'}
          fallback={
            <>
              <h2 class="m-0 mb-[8px] pr-[40px] text-[1.3rem] font-bold">The Ghost Cube</h2>
              <p class="m-0 mb-[12px]">
                Adam G. Cowan’s Ghost Cube is an ordinary 3×3×3 mechanism hidden inside a cube that was
                cut at an angle, while two of its layers were part-way through a turn. So it is only a cube when
                those layers are <em>offset</em>, and in that position nothing else can move. Line the cuts up
                and every layer turns, but the cube shape is gone. All 26 pieces are different, there are no
                colors, and there is one solution.
              </p>

              <h3 class="mt-[18px] mb-[6px] text-[1rem] font-bold">Controls</h3>
              <dl class="grid grid-cols-[auto_1fr] gap-x-[16px] gap-y-[6px] m-0 mb-[14px]">
                <dt class="whitespace-nowrap">Drag a piece</dt>
                <dd class="m-0 text-muted">Twist the layer you grabbed</dd>

                <dt class="whitespace-nowrap">Drag the background</dt>
                <dd class="m-0 text-muted">
                  Spin the puzzle, as dragging anywhere with the mouse wheel pressed does; a mouse wheel zooms, and so does scrolling with <kbd class={KBD}>⌘</kbd> or <kbd class={KBD}>Ctrl</kbd> held. On a touch screen, flick to spin further
                </dd>

                <dt class="whitespace-nowrap">Two fingers</dt>
                <dd class="m-0 text-muted">Pinch to zoom, turn to turn the puzzle on the screen, drag to spin it</dd>

                <dt class="whitespace-nowrap">Double-tap / click &amp; drag</dt>
                <dd class="m-0 text-muted">Hold the second press and drag up/down to zoom or left/right to turn on the screen</dd>

                <dt class="whitespace-nowrap">Trackpad</dt>
                <dd class="m-0 text-muted">
                  Drag two fingers to spin the puzzle, as dragging the background does, or with <kbd class={KBD}>Shift</kbd> held to turn it on the screen; pinch to zoom, or two-finger tap &amp; slide up/down to zoom and left/right to turn on the screen
                </dd>

                <dt class="whitespace-nowrap"><kbd class={KBD}>G</kbd></dt>
                <dd class="m-0 text-muted">Shift the layers in or out of alignment</dd>

                <dt class="whitespace-nowrap">
                  <kbd class={KBD}>R</kbd> <kbd class={KBD}>L</kbd> <kbd class={KBD}>U</kbd> <kbd class={KBD}>D</kbd> <kbd class={KBD}>F</kbd> <kbd class={KBD}>B</kbd>
                </dt>
                <dd class="m-0 text-muted">
                  Turn the face on that side, as you see it. <kbd class={KBD}>Shift</kbd> reverses
                </dd>

                <dt class="whitespace-nowrap">
                  <kbd class={KBD}>M</kbd> <kbd class={KBD}>E</kbd> <kbd class={KBD}>S</kbd>
                </dt>
                <dd class="m-0 text-muted">Turn a middle slice</dd>

                <dt class="whitespace-nowrap">
                  <kbd class={KBD}>x</kbd> <kbd class={KBD}>y</kbd> <kbd class={KBD}>z</kbd> or arrows
                </dt>
                <dd class="m-0 text-muted">Turn the whole puzzle</dd>

                <dt class="whitespace-nowrap"><kbd class={KBD}>⌘Z</kbd></dt>
                <dd class="m-0 text-muted">Undo</dd>
              </dl>

              <p class="m-0 mb-[12px]">
                From the console: <code class={KBD}>cube.twist("R U R' U'")</code>, <code class={KBD}>cube.inspect()</code>, <code class={KBD}>cube.front.inspect()</code>.
              </p>
              <p class="m-0 mb-[12px] text-[0.85rem] text-muted">
                Built on the ideas of{' '}
                <a class="text-accent underline" href="https://iamthecu.be" target="_blank" rel="noopener">Cuber</a>{' '}
                by Stewart Smith and Mark Lundin (MIT). The geometry was measured from photographs of the Meffert’s puzzle.
              </p>
              <p class="m-0 mb-[12px] text-[0.85rem] text-muted">
                Source:{' '}
                <a class="text-accent underline" href="https://github.com/aquaductape/ghost-cube" target="_blank" rel="noopener">
                  github.com/aquaductape/ghost-cube
                </a>
              </p>

              <div class="flex flex-wrap items-center gap-[8px] pt-[2px]">
                <button
                  type="button"
                  id="about-settings"
                  class={[BTN_BASE, 'inline-flex items-center gap-[6px] px-[12px] py-[6px]']}
                  onClick={openSettings}
                >
                  <SettingsIcon class="w-[15px] h-[15px] flex-none" />
                  <span>Settings</span>
                </button>
                <button
                  class="px-[12px] py-[6px] border border-accent-fill rounded-[8px] bg-accent-fill text-white font-semibold cursor-pointer transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
                >
                  Close
                </button>
                <button
                  type="button"
                  id="replay"
                  class={[BTN_BASE, 'px-[12px] py-[6px]']}
                  onClick={handleReplay}
                >
                  Play the opening again
                </button>
              </div>
            </>
          }
        >
          <div id="about-settings-view">
            <div class="flex items-center gap-[8px] mb-[14px] pr-[40px]">
              <button
                type="button"
                id="about-settings-back"
                class={BTN_ICON}
                aria-label="Back to help"
                title="Back to help"
                onClick={backToHelp}
              >
                <ChevronLeftIcon />
              </button>
              <h2 class="m-0 text-[1.3rem] font-bold">Settings</h2>
            </div>

            <div class="overflow-hidden rounded-[12px] border border-line bg-well/60 divide-y divide-line mb-[16px]">
              <SettingToggleRow
                id="setting-custom-favicon"
                label="Custom favicon"
                description="Update the browser tab icon to match the current cube finish and stickers"
                checked={customFavicon()}
                onToggle={(next) => setCustomFavicon(next)}
              />
              <SettingToggleRow
                id="setting-rounded-bevels"
                label="Rounded bevels"
                description="Render rounded cubie bevel highlights along piece edges"
                checked={roundedBevels()}
                onToggle={(next) => {
                  engine.consoleCube.setRoundedBevels(next);
                }}
              />
              <SettingToggleRow
                id="setting-html-in-canvas"
                label="SVG cube in HTML-in-Canvas"
                description={
                  hicSupported
                    ? 'Composite the SVG cube inside HTML-in-Canvas for WebGL2 shading and HTML stickers'
                    : 'Requires Chrome with the #canvas-draw-element flag enabled'
                }
                checked={hicSupported && htmlInCanvasEnabled()}
                disabled={!hicSupported}
                onToggle={(next) => {
                  engine.consoleCube.setHtmlInCanvas(next ? 'always' : 'off');
                }}
              />
              <SettingToggleRow
                id="setting-show-live-tab"
                label='Show "Live tab" / "Start Bridge"'
                description='Display the Live tab and Android Start Bridge buttons in the Stickers menu'
                checked={showLiveTabButtons()}
                onToggle={(next) => setShowLiveTabButtons(next)}
              />
            </div>

            <div class="flex items-center gap-[8px] pt-[2px]">
              <button
                type="button"
                id="about-settings-done-back"
                class={[BTN_BASE, 'px-[12px] py-[6px]']}
                onClick={backToHelp}
              >
                Back
              </button>
              <button
                class="px-[12px] py-[6px] border border-accent-fill rounded-[8px] bg-accent-fill text-white font-semibold cursor-pointer transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
              >
                Close
              </button>
            </div>
          </div>
        </Show>
      </form>
    </dialog>
  );
};
