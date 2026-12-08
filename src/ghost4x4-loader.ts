// On-demand async loader for the 4×4 Ghost Cube feature (`./ghost4x4`).
// Keeps the 4×4 geometry config, 4×4 scramble, and bare-minimum break/repair
// completely out of the initial 3×3 bundle until enabled via DevTools console
// or a shared ?size=4x4 link.

export type Ghost4x4Module = typeof import('./ghost4x4');

let cached: Ghost4x4Module | null = null;
let loading: Promise<Ghost4x4Module> | null = null;

export function getGhost4x4(): Ghost4x4Module | null {
  return cached;
}

export function loadGhost4x4(): Promise<Ghost4x4Module> {
  if (cached) return Promise.resolve(cached);
  if (!loading) {
    loading = import('./ghost4x4')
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
