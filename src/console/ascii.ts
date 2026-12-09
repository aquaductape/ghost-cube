// Pictures made of characters, for the console inspector: the same piece
// shapes the SVG cards draw, sampled onto a grid of text.

import { dot, mat3 } from '../math';
import type { Mat3, Vec2, Vec3 } from '../math';
import type { Face } from '../puzzles/geometry';
import type { Piece } from '../puzzles/puzzle';

// What one character of a picture landed on.
export interface Hit {
  piece: Piece;
  face: Face;
  sticker: boolean;   // on the face's sticker, rather than the plastic around it
  normal: Vec3;       // which way the face points, in view space
}

// A face turned towards the viewer, flattened onto the picture plane.
interface Flat {
  piece: Piece;
  face: Face;
  outline: Vec2[];
  sticker: Vec2[] | null;
  normal: Vec3;
  offset: number;   // normal · any point of the face, to recover depth
}

const flatten = ([x, y]: Vec3): Vec2 => [x, y];

// Is a point inside a convex outline that winds anticlockwise?
function inside(outline: readonly Vec2[], x: number, y: number): boolean {
  return outline.every(([ax, ay], i) => {
    const [bx, by] = outline[(i + 1) % outline.length];
    return (bx - ax) * (y - ay) - (by - ay) * (x - ax) >= -1e-9;
  });
}

// Look at some pieces straight down the view's z axis and report what each
// character cell sees: rows of cells, top to bottom, cropped to the pieces.
//
// `place` gives the rotation taking a piece's own coordinates into view space
// (x right, y up, z towards you), `scale` is rows per cubie, and `stickerOf`
// picks the outline that counts as a face's sticker, if it has one.
//
// A character is about twice as tall as it is wide, so the picture samples
// twice as often across as down to keep shapes in proportion.
export function rasterise(
  pieces: readonly Piece[],
  place: (piece: Piece) => Mat3,
  scale: number,
  stickerOf: (face: Face) => readonly Vec3[] | null,
): (Hit | null)[][] {
  const flats: Flat[] = [];
  let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
  for (const piece of pieces) {
    const world = place(piece);
    for (const face of piece.faces) {
      const normal = mat3.apply(world, face.normal);
      if (normal[2] <= 1e-4) continue;   // facing away
      const verts = face.verts.map((v) => mat3.apply(world, v));
      for (const [x, y] of verts) {
        left = Math.min(left, x); right = Math.max(right, x);
        bottom = Math.min(bottom, y); top = Math.max(top, y);
      }
      const sticker = stickerOf(face);
      flats.push({
        piece, face, normal,
        outline: verts.map(flatten),
        sticker: sticker ? sticker.map((v) => flatten(mat3.apply(world, v))) : null,
        offset: dot(normal, verts[0]),
      });
    }
  }
  if (!flats.length) return [];

  const columns = Math.ceil((right - left) * scale * 2) + 2;
  const rows = Math.ceil((top - bottom) * scale) + 2;
  const grid = Array.from({ length: rows }, (_, row) => Array.from({ length: columns }, (_, column) => {
    const x = left + (column - 0.5) / (scale * 2);
    const y = top - (row - 0.5) / scale;
    let nearest: Flat | null = null, depth = -Infinity;
    for (const flat of flats) {
      if (!inside(flat.outline, x, y)) continue;
      const z = (flat.offset - flat.normal[0] * x - flat.normal[1] * y) / flat.normal[2];
      if (z > depth) { depth = z; nearest = flat; }
    }
    return nearest && {
      piece: nearest.piece,
      face: nearest.face,
      normal: nearest.normal,
      sticker: !!nearest.sticker && inside(nearest.sticker, x, y),
    };
  }));

  // Crop to what was drawn, so that the picture's edges are the pieces' own.
  const used = grid.flatMap((line, row) => (line.some(Boolean) ? [row] : []));
  if (!used.length) return [];
  const filled = grid.flatMap((line) => line.flatMap((cell, column) => (cell ? [column] : [])));
  const first = Math.min(...filled), last = Math.max(...filled);
  return grid.slice(used[0], used[used.length - 1] + 1).map((line) => line.slice(first, last + 1));
}

// ───── Styled text ─────

// One character for the console, and the CSS it is printed with ('' for none).
export interface Glyph { char: string; style: string }
export type Line = readonly Glyph[];

export const plain = (text: string, style = ''): Line => [...text].map((char) => ({ char, style }));
const blank = (count: number): Line => plain(' '.repeat(Math.max(0, count)));

// Print lines as one console message, every stretch of like-styled characters
// after a `%c` of its own.
//
// The text goes into the format string itself, with each % doubled so that
// it is read as a plain %. Handing the text over as a `%s` argument does not
// protect it: Chrome scans substituted text for specifiers again, so a % at
// the end of one stretch pairs up with the `%c` after it, and from there on
// every style is printed as text.
export function print(lines: readonly (string | Line)[]): void {
  const runs: { text: string; style: string }[] = [];
  const add = (text: string, style: string) => {
    const last = runs[runs.length - 1];
    if (last?.style === style) last.text += text;
    else if (text) runs.push({ text, style });
  };
  lines.forEach((line, i) => {
    if (i) add('\n', '');
    if (typeof line === 'string') { add(line, ''); return; }
    let end = line.length;   // drop unstyled space off the end
    while (end && !line[end - 1].style && line[end - 1].char === ' ') end--;
    for (const { char, style } of line.slice(0, end)) add(char, style);
  });
  console.log(runs.map(({ text }) => `%c${text.replaceAll('%', '%%')}`).join(''), ...runs.map(({ style }) => style));
}

// ───── Laying out text ─────

export const centred = (text: string, width: number): string => {
  const room = Math.max(0, width - text.length);
  return ' '.repeat(Math.floor(room / 2)) + text + ' '.repeat(Math.ceil(room / 2));
};

export const indented = (lines: readonly Line[], by = 2): Line[] => lines.map((line) => [...blank(by), ...line]);

// A ruled grid of cells, each a list of lines, centred if they fall short of `width`.
export function ruled(rows: readonly (readonly (readonly Line[])[])[], width: number): Line[] {
  const rule = (left: string, joint: string, right: string): Line =>
    plain(left + rows[0].map(() => '─'.repeat(width)).join(joint) + right);
  const out = [rule('┌', '┬', '┐')];
  rows.forEach((row, i) => {
    const height = Math.max(...row.map((cell) => cell.length));
    for (let line = 0; line < height; line++) {
      out.push([...plain('│'), ...row.flatMap((cell) => {
        const text = cell[line] ?? [];
        const room = Math.max(0, width - text.length);
        return [...blank(Math.floor(room / 2)), ...text, ...blank(Math.ceil(room / 2)), ...plain('│')];
      })]);
    }
    out.push(i < rows.length - 1 ? rule('├', '┼', '┤') : rule('└', '┴', '┘'));
  });
  return out;
}

// ───── Labels on and around a picture ─────

// A label is a stack of lines, each centred on one column with a space either side.
const padded = (line: string): string => ` ${line} `;
const startOf = (text: string, column: number): number => column - Math.floor(text.length / 2);

// Where a label fits wholly on cells that `belongs` accepts, as near the
// middle of those cells as it can get: the column it centres on and its top
// row. Null if it fits nowhere.
export function roomFor<T>(
  cells: readonly (readonly (T | null)[])[],
  belongs: (cell: T) => boolean,
  lines: readonly string[],
): { column: number; row: number } | null {
  const own = (column: number, row: number): boolean => {
    const cell = cells[row]?.[column];
    return cell != null && belongs(cell);
  };
  let count = 0, midColumn = 0, midRow = 0;
  cells.forEach((line, row) => line.forEach((_, column) => {
    if (own(column, row)) { count++; midColumn += column; midRow += row; }
  }));
  if (!count) return null;
  midColumn /= count;
  midRow /= count;

  const texts = lines.map(padded);
  let best: { column: number; row: number } | null = null, nearest = Infinity;
  for (let row = 0; row + texts.length <= cells.length; row++) {
    for (let column = 0; column < cells[row].length; column++) {
      const fits = texts.every((text, i) =>
        [...text].every((_, j) => own(startOf(text, column) + j, row + i)));
      if (!fits) continue;
      // Rows count double: a character is twice as tall as it is wide.
      const distance = (column - midColumn) ** 2 + ((row + texts.length / 2 - midRow) * 2) ** 2;
      if (distance < nearest) { nearest = distance; best = { column, row }; }
    }
  }
  return best;
}

// Write a label over a grid of characters, where `roomFor` found room for it.
// Returns the cells it covered.
export function stamp(grid: string[][], lines: readonly string[], column: number, row: number): [row: number, column: number][] {
  return lines.map(padded).flatMap((text, i) => [...text].map((char, j): [number, number] => {
    grid[row + i][startOf(text, column) + j] = char;
    return [row + i, startOf(text, column) + j];
  }));
}

// ───── Pointers ─────

// A label standing beside the picture, pointing at one of its cells. From the
// left or right the line runs straight in. From above or below it comes in
// vertically, then bends and runs out to a label on the right.
export interface Pointer {
  text: string;
  row: number;
  column: number;   // the cell pointed at
  from: 'left' | 'right' | 'above' | 'below';
}

type Way = Omit<Pointer, 'text'>;

// The cells of the picture a pointer's line runs over, nearest its tip first.
export function pathOf({ row, column, from }: Way, height: number, width: number): [row: number, column: number][] {
  const path: [number, number][] = [];
  if (from === 'right') for (let c = column + 1; c < width; c++) path.push([row, c]);
  if (from === 'left') for (let c = column - 1; c >= 0; c--) path.push([row, c]);
  if (from === 'below') for (let r = row + 1; r < height; r++) path.push([r, column]);
  if (from === 'above') for (let r = row - 1; r >= 0; r--) path.push([r, column]);
  return path;
}

const BEND = 3;        // what a bend costs, in characters of line
const CROSSING = 20;   // ...and running over a cell that is not `crossable`

// What pointers are drawn with: box-drawing characters, which join up from
// one cell to the next and none of which is also an ink, and solid
// arrowheads, named here by the side the pointer comes in from.
const SHAFT = '─', RISER = '│';
const HEADS = { left: '►', right: '◄', above: '▼', below: '▲' } as const;
const ELBOWS = { above: '┌', below: '└' } as const;

// Choose how to point at some cells: from whichever side reaches them over
// the shortest clear line, a little in favour of the middle of the cells and
// of not bending. `crossable` says which cells a line may run over for free,
// and `taken` lists the pointers already placed, to keep clear of.
export function approach<T>(
  cells: readonly (readonly (T | null)[])[],
  target: (cell: T) => boolean,
  crossable: (cell: T | null, column: number, row: number) => boolean,
  taken: readonly Way[],
): Way | null {
  const height = cells.length, width = Math.max(0, ...cells.map((line) => line.length));
  const hit = (row: number, column: number): boolean => {
    const cell = cells[row]?.[column];
    return cell != null && target(cell);
  };
  let count = 0, midRow = 0, midColumn = 0;
  const ways: Way[] = [];
  for (let row = 0; row < height; row++) {
    const columns = cells[row].flatMap((_, column) => (hit(row, column) ? [column] : []));
    if (!columns.length) continue;
    for (const column of columns) { count++; midRow += row; midColumn += column; }
    ways.push({ row, column: columns[columns.length - 1], from: 'right' }, { row, column: columns[0], from: 'left' });
  }
  if (!count) return null;
  midRow /= count;
  midColumn /= count;
  for (let column = 0; column < width; column++) {
    const rows = cells.flatMap((_, row) => (hit(row, column) ? [row] : []));
    if (!rows.length) continue;
    ways.push({ row: rows[rows.length - 1], column, from: 'below' }, { row: rows[0], column, from: 'above' });
  }

  let best: Way | null = null, cheapest = Infinity;
  for (const way of ways) {
    const upright = way.from === 'above' || way.from === 'below';
    // Two labels cannot share a row of a margin, nor two bends sit side by side.
    const clash = taken.some((other) => other.from === way.from
      && (upright ? Math.abs(other.column - way.column) < 2 : other.row === way.row));
    if (clash) continue;
    const path = pathOf(way, height, width);
    const crossed = path.filter(([row, column]) => !crossable(cells[row][column] ?? null, column, row)).length;
    // A row is two characters tall, so a vertical line is twice as long as it looks.
    const cost = crossed * CROSSING
      + (upright ? path.length * 2 + BEND + Math.abs(way.column - midColumn) / 5 : path.length + Math.abs(way.row - midRow) / 2.5);
    if (cost < cheapest) { cheapest = cost; best = way; }
  }
  return best;
}

// A label with nothing to point at, which stands on one side of the picture:
// `at` is the row of the picture it would like or, above and below, the
// column it would like to be centred on.
export interface Note {
  text: string;
  side: Pointer['from'];
  at: number;
}

// A picture with its pointers drawn: each label beside it, joined to the cell
// it points at by a line with an arrowhead against that cell. Notes stand
// around it too. At the sides they are stacked, a word to a line, and tucked
// in against the picture where it stands back from its edge, so that they add
// as little width as they can; above and below they share a row of their
// own. The picture sits in the returned canvas `top` rows down and `margin`
// columns across.
export function pointed(
  picture: readonly (readonly string[])[],
  pointers: readonly Pointer[],
  notes: readonly Note[] = [],
  reach = 3,
): { canvas: string[][]; top: number; margin: number } {
  const size = (text: string) => [...text].length;
  const height = picture.length, width = Math.max(0, ...picture.map((line) => line.length));
  const from = (side: Pointer['from']) => pointers.filter((p) => p.from === side);
  const noted = (side: Pointer['from']) => notes.filter((n) => n.side === side).sort((a, b) => a.at - b.at);
  // Each bent pointer turns on a row of its own, outside the picture. The one
  // pointing furthest right turns nearest the picture, so no two lines cross.
  const above = from('above').sort((a, b) => b.column - a.column);
  const below = from('below').sort((a, b) => b.column - a.column);

  // A stack for each note at a side: on the free rows nearest the one it asked
  // for, and as far in as the picture is clear on all of those rows.
  const stacked = (side: 'left' | 'right') => {
    const taken = new Set(from(side).map((p) => p.row));   // rows that already have a label on this side
    return noted(side).map(({ text, at }) => {
      const lines = text.split(' ');
      const wide = Math.max(...lines.map(size)), half = Math.floor(lines.length / 2);
      const rowsFrom = (first: number) => lines.map((_, i) => first + i);
      const fits = (first: number) => rowsFrom(first).every((row) => row >= 0 && row < height && !taken.has(row));
      const wanted = Math.max(0, Math.min(height - lines.length, Math.round(at) - half));
      const first = Array.from({ length: height * 2 }, (_, i) => wanted + (i % 2 ? 1 : -1) * Math.ceil(i / 2)).find(fits) ?? wanted;
      // Keep the next stack a row clear of this one.
      for (let row = first - 1; row <= first + lines.length; row++) taken.add(row);
      const clear = Math.min(...rowsFrom(first).map((row) => {
        const drawn = (picture[row] ?? []).flatMap((char, column) => (char === ' ' ? [] : [column]));
        if (!drawn.length) return width;
        return side === 'left' ? drawn[0] : width - 1 - drawn[drawn.length - 1];
      }));
      return { lines: lines.map((line) => centred(line, wide)), wide, first, clear };
    });
  };
  const leftward = stacked('left'), rightward = stacked('right');

  const margin = Math.max(
    0,
    ...from('left').map((p) => size(p.text) + 1 + reach),
    ...leftward.map((stack) => stack.wide + 1 - stack.clear),
  );
  const overhead = noted('above').length ? 1 : 0;   // a row for the notes above, over any bent pointers
  const top = overhead + (above.length ? above.length + 1 : 0);
  const edge = margin + width;       // the first column right of the picture
  const label = edge + reach + 1;    // where labels on the right begin

  // Notes above and below share a row, each centred where it asked if the one before leaves room.
  const spread = (side: 'above' | 'below'): { text: string; column: number }[] => {
    let free = 0;
    return noted(side).map(({ text, at }) => {
      const column = Math.max(free, margin + Math.round(at - size(text) / 2));
      free = column + size(text) + 2;
      return { text, column };
    });
  };
  const over = spread('above'), under = spread('below');

  const canvas = Array.from(
    { length: top + height + (below.length ? below.length + 1 : 0) + (under.length ? 1 : 0) },
    () => Array<string>(Math.max(
      edge,
      ...from('right').map((p) => label + size(p.text)),
      ...[...above, ...below].map((p) => margin + p.column + reach + 2 + size(p.text)),
      ...rightward.map((stack) => edge - stack.clear + 1 + stack.wide),
      ...[...over, ...under].map((n) => n.column + size(n.text)),
    )).fill(' '),
  );
  const write = (text: string, row: number, column: number) => {
    [...text].forEach((char, i) => { canvas[row][column + i] = char; });
  };
  const line = (char: string, row: number, column: number, toRow: number, toColumn: number) => {
    for (let r = row; r <= toRow; r++) for (let c = column; c <= toColumn; c++) canvas[r][c] = char;
  };
  picture.forEach((chars, row) => write(chars.join(''), top + row, margin));

  for (const pointer of pointers) {
    const row = top + pointer.row, column = margin + pointer.column;
    if (pointer.from === 'right') {
      line(SHAFT, row, column + 2, row, label - 2);
      canvas[row][column + 1] = HEADS.right;
      write(pointer.text, row, label);
    } else if (pointer.from === 'left') {
      line(SHAFT, row, size(pointer.text) + 1, row, column - 2);
      canvas[row][column - 1] = HEADS.left;
      write(pointer.text, row, 0);
    } else {
      // Up or down to a row of its own, then a short way along to the label.
      const down = pointer.from === 'below';
      const turn = down ? top + height + 1 + below.indexOf(pointer) : top - 2 - above.indexOf(pointer);
      if (down) line(RISER, row + 2, column, turn - 1, column);
      else line(RISER, turn + 1, column, row - 2, column);
      canvas[down ? row + 1 : row - 1][column] = HEADS[pointer.from];
      canvas[turn][column] = ELBOWS[pointer.from];
      line(SHAFT, turn, column + 1, turn, column + reach);
      write(pointer.text, turn, column + reach + 2);
    }
  }
  for (const { text, column } of over) write(text, 0, column);
  for (const { text, column } of under) write(text, canvas.length - 1, column);
  for (const { lines, wide, first, clear } of leftward) {
    lines.forEach((text, i) => { if (canvas[top + first + i]) write(text, top + first + i, margin + clear - 1 - wide); });
  }
  for (const { lines, first, clear } of rightward) {
    lines.forEach((text, i) => { if (canvas[top + first + i]) write(text, top + first + i, edge - clear + 1); });
  }
  return { canvas, top, margin };
}
