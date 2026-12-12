// Entry point for the dev-only Shader Sticker Lab.

import { render } from '@solidjs/web';
import { ShaderStickerLab } from './ShaderStickerLab';

const root = document.getElementById('lab-root');
if (!root) throw new Error('Missing #lab-root mount point');

render(() => <ShaderStickerLab />, root);
