// The opening: how the puzzle arrives when the page loads.
//
// It follows the entrance on iamthecu.be, where the cube rises from below
// the page, spinning down to rest, while its cubelets fly in from far apart:
// centres first, then edges, then corners. This puzzle has a move of its own
// to add. Its pieces come together with the cuts lined up, which is the one
// arrangement that is not a cube, and as they finish gathering the layers glide
// smoothly into their offset and the cube takes shape.
//
// Everything here is a function of the time since the opening began, so the
// same moment always draws the same picture.

import { AXES, DEG, clamp, ease, mat3, normalize } from './math';
import type { Mat3, Vec3 } from './math';
import type { Piece, Puzzle } from './puzzle';
import type { Staged } from './renderer';

// A pulse: every piece breathes swiftly out from the middle of the puzzle and
// draws smoothly back in with a quiet tactile settle. Nothing but the pieces
// moves, and each moves only out and in along its own direction, slightly
// staggered from the middle outward so the motion feels organic rather than
// mechanical. Used once in the story when the puzzle introduces itself.
const LEAD = 0.14;       // seconds of subtle wind-up before the pieces part
const ATTACK = 0.10;     // ...smooth, swift expansion
const RETURN = 0.52;     // ...magnetic draw back together
const SETTLE = 0.22;     // ...one whisper-soft secondary settle
const TRAVEL = 0.022;    // seconds per unit of distance from the middle, for the wave to spread
export const SNAP = LEAD;                                   // when, into a pulse, the pieces part
export const BURST_SECONDS = LEAD + (ATTACK + RETURN + SETTLE) * 1.15 + 0.12;
export const BURST = 0.22;                                  // how far a pulse parts the pieces, as the explode setting has it
export const KICK = 5.5 * DEG;                              // how far the whole puzzle recoils during a pulse
export const KICK_AXIS: Vec3 = normalize([0.28, 1, 0.12]);  // ...and about what, on the screen

// A number from 0 to 1 that is always the same for the same piece and purpose,
// so that everything here is the same every time.
function lot(piece: Piece, purpose: number): number {
  const [x, y, z] = piece.home;
  const mixed = Math.sin((x + 2) * 12.9898 + (y + 2) * 78.233 + (z + 2) * 37.719 + purpose * 4.1414) * 43758.5453;
  return mixed - Math.floor(mixed);
}

// How far out a pulse has a piece, from 0 to 1, `seconds` after it is set off.
// Smooth in value and slope everywhere (no sharp bounce cusps).
export function burstAt(seconds: number, piece: Piece): number {
  const reach = Math.hypot(...piece.pos);
  // Subtle organic variation: slightly later and slower further from the core.
  const pace = 1 + 0.06 * (reach - 1) + 0.06 * (lot(piece, 7) - 0.5);
  const since = (seconds - LEAD - reach * TRAVEL) / pace;
  const total = ATTACK + RETURN + SETTLE;
  if (since <= 0 || since >= total) return 0;
  if (since < ATTACK) {
    // Smooth ease-out to peak 1 (zero slope at peak).
    return 1 - (1 - since / ATTACK) ** 3;
  }
  const back = since - ATTACK;
  if (back < RETURN) {
    // Magnetic glide back shut (zero slope at both ends).
    return 1 - ease.smooth(back / RETURN);
  }
  // One subtle micro-settle as the pieces seat back home.
  const u = (back - RETURN) / SETTLE;
  return 0.055 * Math.sin(Math.PI * u) ** 2;
}

// How far round a pulse gently rocks the whole puzzle, as a share of KICK:
// drawn back subtly while it winds up, carried smoothly forward as the pieces
// part, and floating back to rest.
export function kickAt(seconds: number): number {
  if (seconds <= 0 || seconds >= BURST_SECONDS) return 0;
  if (seconds < LEAD) {
    return -0.28 * ease.smooth(seconds / LEAD);
  }
  const since = seconds - LEAD;
  const swing = 2 * Math.PI * 0.95 * since;
  const fade = ease.smooth(clamp((BURST_SECONDS - seconds) / 0.32, 0, 1));
  return fade * Math.exp(-3.5 * since) * (0.95 * Math.sin(swing) - 0.28 * Math.cos(swing));
}

// When things happen in the opening, in seconds from its start.
// The shift begins just as the last corners are settling home, while the
// arrival spin still carries gentle momentum, so the whole entrance reads
// as one continuous gesture rather than separate cuts.
const RISE = 2.15;                       // the puzzle comes up from below the page
const SPIN = 3.15;                       // ...and spins down to rest
const FLIGHT = 0.95;                     // how long one piece takes to fly home
const SHIFT = { at: 2.05, for: 0.98 };   // the layers glide from lined up to offset
export const OPENING_SECONDS = Math.max(SPIN, SHIFT.at + SHIFT.for) + 0.05;

// Where things start from.
const BELOW = 9.5;                       // units under its place
const AWAY = 8.5;                        // ...and behind it
const APART = 5.2;                       // how far out each piece stands, as a multiple of its place in the grid
const TURNS: Vec3 = [90 * DEG, 385 * DEG, 16 * DEG];   // the spin to lose, about the screen's x, y and z

// Leaving at speed and settling gently, more so the higher the power.
const settle = (power: number) => (t: number): number => 1 - (1 - clamp(t, 0, 1)) ** power;
const riseCurve = settle(3.6), spinCurve = settle(3.1), flightCurve = settle(3.8);

// When a piece sets off: centres, then edges, then corners, as on Cuber, each
// kind spread over a few tenths of a second.
function departure(piece: Piece): number {
  const when = lot(piece, 1);
  if (piece.type === 'center') return 0.10 + 0.25 * when;
  if (piece.type === 'edge') return 0.55 + 0.30 * when;
  return 0.95 + 0.35 * when;
}

export interface Moment {
  view: Mat3;
  angles: [number, number, number];   // of the bottom, middle and top Y layers
  staged: Staged[];
  offset: Vec3;
  shadow: number;
}

// What to draw `seconds` into the opening of a puzzle that will come to rest
// in the view `rest`: a cube, with its outer layers offset, unless it was
// brought back shuffled.
export function openingAt(seconds: number, puzzle: Puzzle, rest: Mat3): Moment {
  // The spin, lost about the screen's own axes on the way to the view at rest.
  const left = 1 - spinCurve(seconds / SPIN);
  const spin = mat3.mul(
    mat3.rotation(AXES[2], TURNS[2] * left),
    mat3.mul(mat3.rotation(AXES[0], TURNS[0] * left), mat3.rotation(AXES[1], TURNS[1] * left)),
  );

  // The shift. The outer layers stay where they will rest and the middle
  // turns smoothly under them, easing cleanly out of alignment and settling
  // gently into the ghost offset to form the cube. A puzzle brought back
  // shuffled with its layers lined up, or only one of them offset, has no
  // shift to make: its layers come in as they rest.
  const shifts = puzzle.offset[0] === 1 && puzzle.offset[1] === 1;
  const shifted = clamp((seconds - SHIFT.at) / SHIFT.for, 0, 1);
  const reached = shifts ? puzzle.ghost * ease.smooth(shifted) : 0;
  const { frame } = puzzle;
  const owed = shifts ? mat3.mul(mat3.mul(frame, mat3.rotation(AXES[1], puzzle.ghost - reached)), mat3.transpose(frame)) : mat3.identity();
  const view = mat3.orthonormalize(mat3.mul(mat3.mul(spin, rest), owed));

  const risen = riseCurve(seconds / RISE);
  const staged = puzzle.pieces.map((piece): Staged => {
    const flown = (seconds - departure(piece)) / FLIGHT;
    if (flown <= 0) return { spread: APART, tumble: null, opacity: 0 };
    if (flown >= 1) return { spread: 0, tumble: null, opacity: 1 };
    const home = flightCurve(flown);
    // Tumbling about an axis of its own, which unwinds smoothly as it lands.
    const axis = normalize([lot(piece, 2) - 0.5, lot(piece, 3) - 0.5, lot(piece, 4) - 0.5]);
    const turns = (lot(piece, 5) < 0.5 ? -1 : 1) * (1.0 + 0.8 * lot(piece, 6)) * 2 * Math.PI;
    return {
      spread: APART * (1 - home),
      tumble: mat3.rotation(axis, turns * (1 - home)),
      // Out of nothing: smoothly takes shape over the first part of its flight.
      opacity: ease.smooth(clamp(flown * 2.8, 0, 1)),
    };
  });
  const gathered = staged.reduce((sum, part) => sum + (part.opacity && part.tumble === null ? 1 : 1 - part.spread / APART), 0) / staged.length;

  return {
    view,
    angles: shifts ? [reached, 0, reached] : [puzzle.baseAngle(1, -1), 0, puzzle.baseAngle(1, 1)],
    staged,
    offset: [0, -BELOW * (1 - risen), -AWAY * (1 - riseCurve(seconds / (RISE * 1.1)))],
    // The shadow comes in smoothly under the puzzle as the pieces gather and it lands.
    shadow: ease.smooth(clamp(gathered * risen, 0, 1)),
  };
}
