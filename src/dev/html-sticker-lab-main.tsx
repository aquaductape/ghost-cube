// Entry point for the dev-only HTML Sticker Lab.

import { render } from '@solidjs/web';
import { HtmlStickerLab } from './HtmlStickerLab';

const root = document.getElementById('lab-root');
if (!root) throw new Error('Missing #lab-root mount point');

render(() => <HtmlStickerLab />, root);
