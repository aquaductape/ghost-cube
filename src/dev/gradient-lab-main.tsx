// Entry point for the dev-only CSS -> SVG Gradient Comparison Lab.

import { render } from '@solidjs/web';
import { GradientLab } from './GradientLab';

const root = document.getElementById('lab-root');
if (!root) throw new Error('Missing #lab-root mount point');

render(() => <GradientLab />, root);
