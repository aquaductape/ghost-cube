// The opening: how the puzzle arrives when the page loads.
//
// It follows the entrance on iamthecu.be, where the cube rises from below
// the page, spinning down to rest, while its cubelets fly in from far apart:
// centres first, then edges, then corners. This puzzle has a move of its own
// to add. Its pieces come together with the cuts lined up, which is the one
// arrangement that is not a cube, and only then do the layers shift to their
// offset and the cube appears.
//
// Everything here is a function of the time since the opening began, so the
// same moment always draws the same picture.

import { AXES, DEG, clamp, mat3, normalize } from './math';
import type { Mat3, Vec3 } from './math';
import type { Piece, Puzzle } from './puzzle';
import type { Staged } from './renderer';

// A burst: every piece thrown out from the middle of the puzzle and pulled
// back in. Nothing but the pieces moves, and each moves only out and in along
// its own direction: none turns where it sits, which no real puzzle could.
//
// What keeps it from being stiff is its timing, taken from watching a cube
// do this in a film. It winds up before it goes. The pieces then leave in
// almost no time, and come back slowly. They do not come to rest when they
// meet but clack shut and bounce, less each time. And no two keep quite the
// same time, the outer ones starting later and swinging slower, so they
// never land together.
const LEAD = 0.17;       // seconds of winding up before the pieces go
const ATTACK = 0.055;    // ...which they do this quickly
const CLOSE = 0.44;      // seconds until they first clack shut
const DAMPING = 2.3;     // how fast the bouncing dies away
const TRAVEL = 0.028;    // seconds a unit of distance from the middle, for the burst to spread
export const SNAP = LEAD;                                   // when, into a burst, the pieces go
export const BURST_SECONDS = LEAD + ATTACK + 3 * CLOSE * 1.2 + 0.1;
export const BURST = 0.42;                                  // how far a full burst throws the pieces, as the explode setting has it
export const KICK = 11 * DEG;                               // how far the whole puzzle is knocked round by one
export const KICK_AXIS: Vec3 = normalize([0.3, 1, 0.12]);   // ...and about what, on the screen

// A number from 0 to 1 that is always the same for the same piece and purpose,
// so that everything here is the same every time.
function lot(piece: Piece, purpose: number): number {
  const [x, y, z] = piece.home;
  const mixed = Math.sin((x + 2) * 12.9898 + (y + 2) * 78.233 + (z + 2) * 37.719 + purpose * 4.1414) * 43758.5453;
  return mixed - Math.floor(mixed);
}

// How far out a burst has a piece, from 0 to 1, `seconds` after it is set off.
export function burstAt(seconds: number, piece: Piece): number {
  const reach = Math.hypot(...piece.pos);
  // Its own time: later the further out it is, and a little slower or faster than the next.
  const pace = 1 + 0.08 * (reach - 1) + 0.1 * (lot(piece, 7) - 0.5);
  const since = (seconds - LEAD - reach * TRAVEL) / pace;
  if (since <= 0 || since >= ATTACK + 3 * CLOSE) return 0;
  if (since < ATTACK) return 1 - (1 - since / ATTACK) ** 3;
  // Pulled back shut, to bounce off the pieces next to it: twice, each time less.
  const back = since - ATTACK;
  return Math.exp(-DAMPING * back) * Math.abs(Math.cos((Math.PI / 2) * (back / CLOSE)));
}

// How far round a burst has knocked the whole puzzle, as a share of KICK:
// drawn back while it winds up, thrown forward as the pieces go, and then
// swinging to rest.
export function kickAt(seconds: number): number {
  if (seconds <= 0 || seconds >= BURST_SECONDS) return 0;
  if (seconds < LEAD) {
    const drawn = seconds / LEAD;
    return -0.38 * drawn * drawn * (3 - 2 * drawn);
  }
  const since = seconds - LEAD, swing = 2 * Math.PI * 1.45 * since;
  const fade = Math.min(1, (BURST_SECONDS - seconds) / 0.3);   // to nothing by the end
  return fade * Math.exp(-3.8 * since) * (1.3 * Math.sin(swing) - 0.38 * Math.cos(swing));
}

// When things happen in the opening, in seconds from its start.
const RISE = 2.0;                        // the puzzle comes up from below the page
const SPIN = 3.2;                        // ...and spins down to rest
const FLIGHT = 1.0;                      // how long one piece takes to fly home
const SHIFT = { at: 2.5, for: 0.72 };    // the layers go from lined up to offset
const LOCK = SHIFT.at + SHIFT.for;       // ...and reach it, and the puzzle bursts
export const OPENING_SECONDS = LOCK - LEAD + BURST_SECONDS + 0.1;

// Where things start from.
const BELOW = 10;                        // units under its place
const AWAY = 9;                          // ...and behind it
const APART = 5.5;                       // how far out each piece stands, as a multiple of its place in the grid
const TURNS: Vec3 = [95 * DEG, 400 * DEG, 18 * DEG];   // the spin to lose, about the screen's x, y and z

// Leaving at speed and settling gently, more so the higher the power.
const settle = (power: number) => (t: number): number => 1 - (1 - clamp(t, 0, 1)) ** power;
const quartic = settle(4), quintic = settle(5);
// When a piece sets off: centres, then edges, then corners, as on Cuber, each
// kind spread over a few tenths of a second.
function departure(piece: Piece): number {
  const when = lot(piece, 1);
  if (piece.type === 'center') return 0.15 + 0.3 * when;
  if (piece.type === 'edge') return 0.75 + 0.25 * when;
  return 1.1 + 0.4 * when;
}

export interface Moment {
  view: Mat3;
  angles: [number, number, number];   // of the bottom, middle and top Y layers
  staged: Staged[];
  offset: Vec3;
  shadow: number;
  snapped: boolean;                   // the layers have locked, and the pieces have gone
}

// What to draw `seconds` into the opening of a puzzle that will come to rest
// in the view `rest`, a cube, with its outer layers offset.
export function openingAt(seconds: number, puzzle: Puzzle, rest: Mat3): Moment {
  // The spin, lost about the screen's own axes on the way to the view at rest.
  const left = 1 - quartic(seconds / SPIN);
  const spin = mat3.mul(
    mat3.rotation(AXES[2], TURNS[2] * left),
    mat3.mul(mat3.rotation(AXES[0], TURNS[0] * left), mat3.rotation(AXES[1], TURNS[1] * left)),
  );

  // The shift. The outer layers stay where they will rest and the middle
  // turns under them, as when the layers are shifted by hand: so the whole
  // puzzle is turned by what the outer layers still have to go. It gathers
  // speed all the way, and stops dead at the offset: that is the lock, and
  // the burst is timed to go off on it.
  const shifted = clamp((seconds - SHIFT.at) / SHIFT.for, 0, 1);
  const reached = puzzle.ghost * shifted ** 2.4;
  const { frame } = puzzle;
  const owed = mat3.mul(mat3.mul(frame, mat3.rotation(AXES[1], puzzle.ghost - reached)), mat3.transpose(frame));
  const bursting = seconds - (LOCK - LEAD);
  const kick = mat3.rotation(KICK_AXIS, KICK * kickAt(bursting));
  const view = mat3.orthonormalize(mat3.mul(kick, mat3.mul(mat3.mul(spin, rest), owed)));

  const risen = quartic(seconds / RISE);
  const staged = puzzle.pieces.map((piece): Staged => {
    const flown = (seconds - departure(piece)) / FLIGHT;
    if (flown <= 0) return { spread: APART, tumble: null, opacity: 0 };
    const home = quintic(flown);
    if (home >= 1) {
      // Home: it clacks against its neighbours as it lands, and once the layers lock it bursts with the rest.
      const landed = (flown - 1) * FLIGHT;
      const clack = 0.07 * Math.exp(-8 * landed) * Math.abs(Math.sin(15 * landed));
      return { spread: clack + BURST * burstAt(bursting, piece), tumble: null, opacity: 1 };
    }
    // Tumbling about an axis of its own, a turn or two, which runs out as it lands.
    const axis = normalize([lot(piece, 2) - 0.5, lot(piece, 3) - 0.5, lot(piece, 4) - 0.5]);
    const turns = (lot(piece, 5) < 0.5 ? -1 : 1) * (1.1 + 0.9 * lot(piece, 6)) * 2 * Math.PI;
    return {
      spread: APART * (1 - home),
      tumble: mat3.rotation(axis, turns * (1 - home)),
      // Out of nothing: it takes shape over the first part of its flight.
      opacity: clamp(flown * 3.2, 0, 1),
    };
  });
  const gathered = staged.reduce((sum, part) => sum + (part.opacity && part.tumble === null ? 1 : 1 - part.spread / APART), 0) / staged.length;

  return {
    view,
    angles: [reached, 0, reached],
    staged,
    offset: [0, -BELOW * (1 - risen), -AWAY * (1 - quartic(seconds / (RISE * 1.1)))],
    // The shadow comes in under the puzzle as the pieces gather and it lands.
    shadow: clamp(gathered * risen, 0, 1) ** 2,
    snapped: bursting >= SNAP,
  };
}
