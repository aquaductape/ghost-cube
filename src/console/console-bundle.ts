// Single lazy chunk bundling the full DevTools ASCII inspector (`./console` + `./ascii`)
// and the rich colour console API (`./color-console`). Never fetched until DevTools
// opens or a console API method/getter is accessed.

export { CubeletView, SliceView, inspectCube } from './console';
export { createColorConsole } from './color-console';
