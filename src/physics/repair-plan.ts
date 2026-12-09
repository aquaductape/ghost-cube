import { mat3 } from '../math';
import type { Mat3, Vec3 } from '../math';

export const REPAIR_FPS = 60;

export interface RepairPieceInput {
  readonly localVerts: readonly Vec3[];
  readonly localNormals: readonly Vec3[];
  readonly localEdges: readonly Vec3[];
  readonly radius: number;
  readonly fallen: boolean;
  readonly repairStartPosS: Vec3;
  readonly repairStartRotS: Mat3;
}

export interface RepairPiecePlan {
  repairOrder: number;
  repairTargetPosS: Vec3;
  repairTargetRotS: Mat3;
  repairRotAxis: Vec3;
  repairRotAngle: number;
  repairFramesPos: Vec3[];
  repairFramesRotU: number[];
  repairLaunchFrame: number;
  repairEndFrame: number;
}

export interface RepairPlanInput {
  readonly pieces: readonly RepairPieceInput[];
  readonly targetCentersS: readonly Vec3[];
  readonly targetRotsS: readonly Mat3[];
  readonly mechDirsS: readonly Vec3[];
  readonly layerAxesS: readonly (readonly [Vec3, Vec3, Vec3])[];
  readonly floorY: number;
  readonly compact: boolean;
}

export interface RepairPlan {
  pieces: RepairPiecePlan[];
  totalSec: number;
  precise: boolean;
  clearance: { startSec: number; speed: number } | null;
}

type RepairRotation = Pick<RepairPieceInput, 'repairStartRotS'>
  & Pick<RepairPiecePlan, 'repairTargetRotS' | 'repairRotAxis' | 'repairRotAngle'>;

export function evalPieceRot(p: RepairRotation, u: number): Mat3 {
  if (u <= 0) return p.repairStartRotS;
  if (u >= 1 || p.repairRotAngle <= 1e-5) return p.repairTargetRotS;
  return mat3.orthonormalize(
    mat3.mul(mat3.rotation(p.repairRotAxis, p.repairRotAngle * u), p.repairStartRotS),
  );
}
