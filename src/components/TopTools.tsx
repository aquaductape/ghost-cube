// Fixed top-right utility buttons: 5×5 share link (when active), light/dark
// theme toggle, and About dialog trigger.

import { Show, useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AppContext } from '../state/app-context';
import { CheckIcon, SchemeIcon, ShareIcon } from '../ui/icons';
import { BTN_ROUND } from '../ui/styles';

export interface TopToolsProps {
  onOpenAbout: () => void;
}

export const TopTools: VoidComponent<TopToolsProps> = (props) => {
  const { scheme, cube } = useContext(AppContext);

  const schemeLabel = () => `Switch to ${scheme.scheme() === 'dark' ? 'light' : 'dark'} mode`;
  const sizeLabel = () => cube.size().replaceAll('x', '×');

  return (
    <div
      class="tools fixed top-[20px] right-[24px] flex gap-[8px]"
      inert={cube.controlsHeld() || undefined}
    >
      <Show when={cube.size() !== '3x3'}>
        <button
          id="share-cube"
          type="button"
          data-copied={cube.cubeShareCopied() ? 'true' : undefined}
          class={[
            BTN_ROUND,
            { '!text-good !border-good': cube.cubeShareCopied() },
          ]}
          aria-label={`Share ${sizeLabel()} Ghost Cube link`}
          title={`Copy ${sizeLabel()} share link`}
          onClick={() => cube.copyCubeShareLink()}
        >
          <Show when={cube.cubeShareCopied()} fallback={<ShareIcon />}>
            <CheckIcon />
          </Show>
        </button>
      </Show>
      <button
        id="scheme"
        type="button"
        class={BTN_ROUND}
        aria-label={schemeLabel()}
        title={schemeLabel()}
        onClick={() => scheme.toggleScheme()}
      >
        <SchemeIcon />
      </button>
      <button
        id="help"
        type="button"
        class={BTN_ROUND}
        aria-label="About and controls"
        onClick={() => props.onOpenAbout()}
      >
        ?
      </button>
    </div>
  );
};
