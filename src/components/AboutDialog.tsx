// About & Controls modal dialog (`<dialog id="about">`), centered cleanly on screen.

import { createEffect, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AppContext } from '../state/app-context';
import { CloseLargeIcon } from '../ui/icons';
import { BTN_BASE, BTN_ICON } from '../ui/styles';

export interface AboutDialogProps {
  open: boolean;
  onClose: () => void;
}

const KBD =
  'px-[5px] py-[1px] border border-line rounded-[5px] bg-well font-mono text-[0.85em]';

export const AboutDialog: VoidComponent<AboutDialogProps> = (props) => {
  const { cube } = useContext(AppContext);
  let dialogEl: HTMLDialogElement | undefined;

  createEffect(
    () => props.open,
    (isOpen) => {
      const el = dialogEl;
      if (!el) return;
      if (isOpen && !el.open) el.showModal();
      else if (!isOpen && el.open) el.close();
    },
  );

  const handleReplay = (): void => {
    props.onClose();
    cube.playOpening();
  };

  return (
    <dialog
      id="about"
      ref={(el) => { dialogEl = el; }}
      onClose={() => props.onClose()}
      onClick={(event) => {
        if (event.target === dialogEl) props.onClose();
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
            Spin the puzzle, as dragging anywhere with the mouse wheel pressed does; a mouse wheel zooms, and so does scrolling with <kbd class={KBD}>⌘</kbd> or <kbd class={KBD}>Ctrl</kbd> held. With a thumb, swipe again quickly the same way to spin further each time, the quicker the further
          </dd>

          <dt class="whitespace-nowrap">Two fingers</dt>
          <dd class="m-0 text-muted">Pinch to zoom, turn to turn the puzzle on the screen, drag to spin it</dd>

          <dt class="whitespace-nowrap">Double-tap / click &amp; drag</dt>
          <dd class="m-0 text-muted">Hold the second press and drag up/down to zoom or left/right to turn on the screen; with a thumb, repeat it quickly the same way to turn further each time</dd>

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

        <div class="flex items-center gap-[8px] pt-[2px]">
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
      </form>
    </dialog>
  );
};
