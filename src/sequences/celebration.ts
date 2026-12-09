// Solved celebration: played when the player solves a shuffled puzzle on their
// own. Uses a high-energy easeInOutBack coil-and-whip curve: the puzzle winds
// back with coiled torque, blasts through counter-rotating turns (top and
// bottom spinning left while the middle spins faster right) with 3D
// oscillation and rhythmic piece pulses, and snaps cleanly back into the cube.

import { AXES, DEG, clamp, mat3 } from '../math';
import type { Mat3, Vec3 } from '../math';
import type { Piece, Puzzle } from '../puzzles/puzzle';
import type { Staged } from '../renderer';

export const CELEBRATE_SECONDS = 6.6;
// Moments (in seconds) when a subtle silhouette echo radiates from behind the
// cube: as the easeInBack wind-up releases into the spin, at peak velocity,
// and right as all three layers lock back into the solved cube.
export const CELEBRATE_ECHOES = [
  CELEBRATE_SECONDS * 0.18,
  CELEBRATE_SECONDS * 0.49,
  CELEBRATE_SECONDS * 0.88,
] as const;

const TURN = Math.PI * 2;

function lot(piece: Piece): number {
  const [x, y, z] = piece.home;
  const mixed = Math.sin((x + 2) * 19.13 + (y + 2) * 73.91 + (z + 2) * 41.27) * 43758.5453;
  return mixed - Math.floor(mixed);
}

// Quartic easeInOutBack: coiled anticipation draw-back (like easeInBack),
// explosive high-speed spin through the middle, and crisp follow-through lock
// with C¹ continuity and zero velocity/acceleration at both ends.
function whipBack(t: number, back: number): number {
  const u = clamp(t, 0, 1) * 2;
  if (u < 1) return (u * u * u * ((back + 1) * u - back)) / 2;
  const w = 2 - u;
  return 1 - (w * w * w * ((back + 1) * w - back)) / 2;
}

// Smooth C¹ pulse bell on (0, 1) with zero value and zero slope at both ends.
const bell = (u: number): number => (u > 0 && u < 1 ? Math.sin(Math.PI * u) ** 2 : 0);

export interface CelebrationMoment {
  view: Mat3;
  angles: number[];   // per Y layer, bottom to top, about the free Y axis
  staged: Staged[];
  offset: Vec3;
}

// What to draw `seconds` into the celebration, starting from and returning
// pixel-for-pixel to `startView` with the puzzle at its solved Y offset.
export function celebrateAt(
  seconds: number,
  puzzle: Puzzle,
  startView: Mat3,
  baseExplode: number,
  baseOpacities: readonly number[] | null,
): CelebrationMoment {
  const t = clamp(seconds / CELEBRATE_SECONDS, 0, 1);
  // Smooth envelope: 0 value and 0 slope at both start and finish.
  const env = Math.sin(Math.PI * t) ** 2;

  // Whole-cube spin: coils back crisply, whips through 2 full turns (720°),
  // and locks home while oscillating smoothly in pitch & roll.
  const spinY = 2 * TURN * whipBack((t - 0.02) / 0.92, 1.55);
  const tiltX = env * (22 * DEG * Math.sin(Math.PI * 4 * t));
  const tiltZ = env * (15 * DEG * Math.sin(Math.PI * 3 * t));
  const whole = mat3.mul(
    mat3.rotation(AXES[2], tiltZ),
    mat3.mul(mat3.rotation(AXES[0], tiltX), mat3.rotation(AXES[1], spinY)),
  );
  const view = mat3.orthonormalize(mat3.mul(whole, startView));

  // Counter-rotating Y layers: top and bottom whip left 2 full turns in a
  // subtle cascade while the middle whips right 3 full turns (5 turns of
  // relative shear), all converging seamlessly back into the solved offset.
  const up = mat3.mul(startView, puzzle.frame)[4] >= 0 ? 1 : -1;
  const topTurn = -up * 2 * TURN * whipBack((t - 0.04) / 0.83, 1.45);
  const midTurn = up * 3 * TURN * whipBack((t - 0.06) / 0.82, 1.35);
  const botTurn = -up * 2 * TURN * whipBack((t - 0.08) / 0.81, 1.45);

  // Radially staggered rhythmic piece pulses scaled proportionally to the full
  // duration: coil release, high-speed climax, and final lock-in.
  const staged = puzzle.pieces.map((piece, p): Staged => {
    const reach = Math.hypot(...piece.pos);
    const delay = 0.022 * reach + 0.02 * lot(piece);
    const u = (seconds - delay) / CELEBRATE_SECONDS;
    const open = 0.22 * bell((u - 0.08) / 0.80);
    const p1 = 0.20 * bell((u - 0.14) / 0.15);
    const p2 = 0.22 * bell((u - 0.41) / 0.17);
    const p3 = 0.16 * bell((u - 0.82) / 0.15);
    return {
      spread: baseExplode + open + p1 + p2 + p3,
      tumble: null,
      opacity: baseOpacities?.[p] ?? 1,
    };
  });

  // Weightless levitation and vertical oscillation above the shadow.
  const lift = env * (0.32 + 0.14 * Math.sin(Math.PI * 6 * t));

  const innerTurnA = -up * TURN * whipBack((t - 0.05) / 0.83, 1.4);
  const innerTurnB = up * TURN * whipBack((t - 0.07) / 0.81, 1.35);
  const angles = puzzle.layers.map((layer, idx) => {
    const base = puzzle.ghostOf(layer);
    if (layer === -puzzle.radius) return base + botTurn;
    if (layer === puzzle.radius) return base + topTurn;
    if (layer === 0) return midTurn;
    if (!puzzle.isCuboid && puzzle.size <= 4) return base + midTurn;
    return base + (idx % 2 === 1 ? innerTurnA : innerTurnB);
  });

  return {
    view,
    angles,
    staged,
    offset: [0, lift, 0],
  };
}
