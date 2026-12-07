// Ghost Cube entrypoint — mounts SolidJS 2.0 UI chrome onto `#ui-root` while
// keeping the imperative 3D SVG puzzle (`#cube`) and opening boards (`#story`) alive.

import { render } from '@solidjs/web';
import { App } from './App';

const mount = document.getElementById('ui-root');
if (!mount) throw new Error('Missing #ui-root mount element');

render(() => <App />, mount);
