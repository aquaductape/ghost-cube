// Small vector / matrix toolkit. Vectors are [x, y, z]; matrices are
// row-major arrays of nine numbers. Everything returns new values.

export const DEG = Math.PI / 180;
export const QUARTER = Math.PI / 2;
export const AXES = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const length = (a) => Math.hypot(a[0], a[1], a[2]);
export const normalize = (a) => scale(a, 1 / (length(a) || 1));
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export const ease = {
  inOut: (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2),
  out: (t) => 1 - (1 - t) ** 3,
};

export const mat3 = {
  identity: () => [1, 0, 0, 0, 1, 0, 0, 0, 1],

  mul(a, b) {
    const r = new Array(9);
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
      }
    }
    return r;
  },

  apply: (m, v) => [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ],

  transpose: (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]],

  // Rotation by `angle` about an arbitrary axis (right-hand rule).
  rotation(axis, angle) {
    const [x, y, z] = normalize(axis);
    const c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
    return [
      t * x * x + c, t * x * y - s * z, t * x * z + s * y,
      t * x * y + s * z, t * y * y + c, t * y * z - s * x,
      t * x * z - s * y, t * y * z + s * x, t * z * z + c,
    ];
  },

  // Exact integer quarter turns about a coordinate axis.
  quarter(axis, turns) {
    const q = ((turns % 4) + 4) % 4;
    const c = [1, 0, -1, 0][q], s = [0, 1, 0, -1][q];
    if (axis === 0) return [1, 0, 0, 0, c, -s, 0, s, c];
    if (axis === 1) return [c, 0, s, 0, 1, 0, -s, 0, c];
    return [c, -s, 0, s, c, 0, 0, 0, 1];
  },

  // Inverse of `rotation`: recover an axis and an angle in [0, π].
  axisAngle(m) {
    const angle = Math.acos(clamp((m[0] + m[4] + m[8] - 1) / 2, -1, 1));
    const v = [m[7] - m[5], m[2] - m[6], m[3] - m[1]];
    const l = length(v);
    if (l > 1e-6) return { axis: scale(v, 1 / l), angle };
    if (angle < 1) return { axis: [0, 1, 0], angle: 0 };
    // Half turn: the axis is the eigenvector for +1, read off the diagonal.
    const d = [m[0], m[4], m[8]].map((e) => Math.sqrt(Math.max(0, (e + 1) / 2)));
    const i = d.indexOf(Math.max(...d));
    const axis = d.map((e, j) => (j === i ? e : Math.sign(m[i * 3 + j]) * e));
    return { axis: normalize(axis), angle };
  },

  // Repair the drift that builds up after many small multiplications.
  orthonormalize(m) {
    const r0 = normalize([m[0], m[1], m[2]]);
    const r2 = normalize(cross(r0, [m[3], m[4], m[5]]));
    const r1 = cross(r2, r0);
    return [...r0, ...r1, ...r2];
  },
};
