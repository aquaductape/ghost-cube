// Declarative wrapper around ghostOrbSvg() for main swatches, saved chips, and pin slots.

import { createEffect } from 'solid-js';
import type { VoidComponent } from 'solid-js';
import type { ImageSize } from '../textures/css-svg-loader';
import type { Puzzle } from '../puzzles/puzzle';
import type { CustomTheme } from '../renderer';
import { ghostOrbSvg } from '../textures/swatch';
import type { BuiltinTheme } from '../state/theme-store';

export interface SwatchOrbProps {
  puzzle: Puzzle;
  spec: BuiltinTheme | CustomTheme;
  imageSizes?: Readonly<Record<string, ImageSize>>;
  revision?: number;
  class?: string;
}

export const SwatchOrb: VoidComponent<SwatchOrbProps> = (props) => {
  let hostEl: HTMLSpanElement | undefined;

  createEffect(
    () => ({
      puzzle: props.puzzle,
      spec: props.spec,
      imageSizes: props.imageSizes,
      rev: props.revision ?? 0,
    }),
    ({ puzzle, spec, imageSizes }) => {
      const el = hostEl;
      if (!el) return;
      const svg = ghostOrbSvg(puzzle, spec, imageSizes);
      svg.setAttribute('class', 'w-full h-full block pointer-events-none');
      el.replaceChildren(svg);
    },
  );

  return (
    <span
      ref={(el) => { hostEl = el; }}
      aria-hidden="true"
      class={['block w-full h-full pointer-events-none', props.class]}
    />
  );
};
