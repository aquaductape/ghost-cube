// On-demand async loader for the 5×5 Ghost Cube feature (`./ghost5x5`).
// Keeps the 5×5 geometry config, 5×5 scramble, and bare-minimum break/repair
// completely out of the initial 3×3 bundle until enabled via DevTools console
// or a shared ?size=5x5 link.

export type Ghost5x5Module = typeof import('./ghost5x5');

let cached: Ghost5x5Module | null = null;
let loading: Promise<Ghost5x5Module> | null = null;

export function getGhost5x5(): Ghost5x5Module | null {
  return cached;
}

export function loadGhost5x5(): Promise<Ghost5x5Module> {
  if (cached) return Promise.resolve(cached);
  if (!loading) {
    loading = import('./ghost5x5')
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
