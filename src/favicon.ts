// The site icon: the cube's front face seen square-on, without its printed
// marks, drawn from the puzzle's own geometry in whichever finish is showing.
//
// assets/favicon.svg is this same drawing saved once for the default finish,
// so there is an icon before any script has run.

import { mat3 } from './math';
import type { Puzzle } from './puzzle';
import type { ThemeName } from './renderer';

const FRONT = 2;   // the shell's +Y face, which the default view shows as the front

// Each finish at icon size: the colour of the shapes, and of what lies between them.
const LOOKS: Record<ThemeName, { shapes: string; between: string }> = {
  white: { shapes: '#ecebe6', between: '#16181d' },
  black: { shapes: '#1b1d22', between: '#f3f2ee' },
  silver: { shapes: 'url(#shine)', between: '#878a92' },
};

// Plating, as far as sixteen pixels can show it: every shape with a sheen of its own.
const SHINE = '<defs><linearGradient id="shine" x1="0" y1="0" x2="1" y2="1">'
  + '<stop offset="0" stop-color="#fcfcfd"/><stop offset=".55" stop-color="#cfd2d8"/><stop offset="1" stop-color="#a3a7b0"/>'
  + '</linearGradient></defs>';

export function faviconSvg(puzzle: Puzzle, theme: ThemeName): string {
  const plated = theme === 'silver';
  const { shapes, between } = LOOKS[theme];
  const polygons = puzzle.pieces.flatMap((piece) => {
    // Where the piece sits when solved: at home, its outer layers offset.
    const solved = mat3.mul(puzzle.frame, mat3.rotation([0, 1, 0], piece.home[1] ? puzzle.ghost : 0));
    return piece.faces.filter((face) => face.shell === FRONT).flatMap((face) => {
      const outline = plated ? face.bevelled.top : face.sticker?.top;   // plated pieces have no stickers
      if (!outline) return [];
      // Looking straight at the face, x runs right and z runs down the page.
      const points = outline.map((v) => mat3.apply(solved, v)).map(([x, , z]) => `${x.toFixed(3)},${z.toFixed(3)}`);
      return [`<polygon points="${points.join(' ')}"/>`];
    });
  });
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1.6 -1.6 3.2 3.2">'
    + (plated ? SHINE : '')
    + `<rect x="-1.6" y="-1.6" width="3.2" height="3.2" rx=".22" fill="${between}"/>`
    + `<g fill="${shapes}">${polygons.join('')}</g></svg>`;
}

// Point the page's icon at the drawing for this finish.
export function setFavicon(puzzle: Puzzle, theme: ThemeName): void {
  let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'icon';
    document.head.append(link);
  }
  link.type = 'image/svg+xml';
  link.href = `data:image/svg+xml,${encodeURIComponent(faviconSvg(puzzle, theme))}`;
}
