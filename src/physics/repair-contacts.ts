import init from '../../wasm/repair-contacts/repair-contacts.wasm?init';
import type { Vec3 } from '../math';

interface ContactExports {
  memory: WebAssembly.Memory;
  create(count: number): number;
  bodies(handle: number): number;
  body_stride(): number;
  body_flags_offset(): number;
  order(handle: number): number;
  hull(handle: number, index: number, vertices: number, normals: number, edges: number): number;
  sweep(handle: number, passes: number, floor: number): void;
}

export async function loadRepairContacts() {
  const { exports } = await init({ math: { hypot2: Math.hypot, hypot3: Math.hypot } });
  const wasm = exports as unknown as ContactExports;

  // Each repair worker handles one plan and owns this instance and its memory.
  return function prepareContacts(
    radii: readonly number[], order: readonly number[], dock: readonly Vec3[],
  ) {
    const n = radii.length;
    const context = wasm.create(n);
    const data = wasm.bodies(context);
    const byteStride = wasm.body_stride();
    const flagsOffset = wasm.body_flags_offset();
    // Rust Body stores binary64 fields first, followed by its four state bytes.
    const stride = byteStride / Float64Array.BYTES_PER_ELEMENT;
    const first = data / Float64Array.BYTES_PER_ELEMENT;
    new Uint32Array(wasm.memory.buffer, wasm.order(context), n).set(order);
    const initial = new Float64Array(wasm.memory.buffer);
    for (let i = 0; i < n; i++) {
      const at = first + i * stride;
      initial.set(dock[i], at + 6);
      initial[at + 9] = radii[i];
      const angle = (i * 2.39996) % (Math.PI * 2);
      initial[at + 11] = Math.cos(angle);
      initial[at + 12] = Math.sin(angle);
    }
    const uploaded = new Array<readonly Vec3[]>(n);

    return function sweepContacts(
      passes: number, floor: number, vertices: readonly Vec3[][], normals: readonly Vec3[][],
      edges: readonly Vec3[][], minY: Float64Array,
      state: Uint8Array, inPlace: Uint8Array, woke: Uint8Array,
      pos: Vec3[], vel: [number, number, number][], prereqs: readonly number[][],
    ): void {
      // Refresh geometry only when the planner has rotated a hull.
      for (let i = 0; i < n; i++) {
        if (uploaded[i] === vertices[i]) continue;
        uploaded[i] = vertices[i];
        const pointer = wasm.hull(context, i, vertices[i].length, normals[i].length, edges[i].length);
        const buffer = new Float64Array(wasm.memory.buffer);
        let at = pointer / Float64Array.BYTES_PER_ELEMENT;
        for (const group of [vertices[i], normals[i], edges[i]]) {
          for (const v of group) {
            buffer[at++] = v[0];
            buffer[at++] = v[1];
            buffer[at++] = v[2];
          }
        }
      }

      const floats = new Float64Array(wasm.memory.buffer);
      const flags = new Uint8Array(wasm.memory.buffer);
      for (let i = 0; i < n; i++) {
        const at = first + i * stride;
        const status = data + i * byteStride + flagsOffset;
        floats.set(pos[i], at);
        floats.set(vel[i], at + 3);
        floats[at + 10] = minY[i];
        flags[status] = state[i];
        flags[status + 1] = inPlace[i];
        flags[status + 2] = woke[i];
        flags[status + 3] = +prereqs[i].some((j) => state[j] !== 3);
      }

      wasm.sweep(context, passes, floor);

      // Allocating a projection cache entry can grow memory during the sweep.
      const result = new Float64Array(wasm.memory.buffer);
      const afterFlags = new Uint8Array(wasm.memory.buffer);
      for (let i = 0; i < n; i++) {
        const at = first + i * stride;
        const status = data + i * byteStride + flagsOffset;
        const x = result[at], y = result[at + 1], z = result[at + 2];
        if (!Object.is(pos[i][0], x) || !Object.is(pos[i][1], y) || !Object.is(pos[i][2], z)) pos[i] = [x, y, z];
        vel[i][0] = result[at + 3];
        vel[i][1] = result[at + 4];
        vel[i][2] = result[at + 5];
        woke[i] = afterFlags[status + 2];
      }
    };
  };
}

export type PrepareRepairContacts = Awaited<ReturnType<typeof loadRepairContacts>>;
