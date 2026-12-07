// Fixed top-right utility buttons: light/dark theme toggle and About dialog trigger.

import { useContext } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import { AppContext } from '../state/app-context';
import { SchemeIcon } from '../ui/icons';
import { BTN_ROUND } from '../ui/styles';

export interface TopToolsProps {
  onOpenAbout: () => void;
}

export const TopTools: VoidComponent<TopToolsProps> = (props) => {
  const { scheme, cube } = useContext(AppContext);

  const schemeLabel = () => `Switch to ${scheme.scheme() === 'dark' ? 'light' : 'dark'} mode`;

  return (
    <div
      class="tools fixed top-[20px] right-[24px] flex gap-[8px]"
      inert={cube.controlsHeld() || undefined}
    >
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
