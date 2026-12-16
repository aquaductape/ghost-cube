// Extension popup entrypoint — mounts SolidJS <PopupApp /> into `#app`.

import { render } from '@solidjs/web';
import { PopupApp } from './PopupApp';

const mount = document.getElementById('app');
if (!mount) throw new Error('Missing #app mount element');

render(() => <PopupApp />, mount);
