// On-demand async loader for the Ghost Cuboid engine (`./ghost2x2x3`: exact
// 2×2×3 plus auto-generated [num]×[num]×[num] cuboids). Zero bytes in the
// initial 3×3 bundle; loaded only when switched to via `cube.setSize('2x2x3')`
// / `cube.setSize('3x3x2')` / etc. or opened via `?size=AxBxC`.

export type Ghost2x2x3Module = typeof import('./ghost2x2x3');

let cached: Ghost2x2x3Module | null = null;
let loading: Promise<Ghost2x2x3Module> | null = null;

export function getGhost2x2x3(): Ghost2x2x3Module | null {
  return cached;
}

export function loadGhost2x2x3(): Promise<Ghost2x2x3Module> {
  if (cached) return Promise.resolve(cached);
  if (!loading) {
    loading = import('./ghost2x2x3')
      .then((mod) => {
        cached = mod;
        return mod;
      })
      .catch((err) => {
        loading = null;
        throw err;
      });
  }
  return loading;
}
