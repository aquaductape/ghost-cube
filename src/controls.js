// Pointer and keyboard input.
//   drag a piece        twist the layer you grabbed (snaps to the nearest rest)
//   drag the background spin the whole puzzle
//   R L U D F B M E S   turn a layer clockwise, Shift for anticlockwise
//   x y z, arrow keys   turn the whole puzzle
//   G                   shift the layers in or out of alignment

const DRAG_THRESHOLD = 6;        // pixels before a press becomes a drag
const ORBIT_SPEED = 0.0075;      // radians per pixel

export function attachControls(cube, svg) {
  let press = null;

  const local = (event) => {
    const box = svg.getBoundingClientRect();
    return [event.clientX - box.left - box.width / 2, event.clientY - box.top - box.height / 2];
  };

  svg.addEventListener('pointerdown', (event) => {
    if (event.button || press) return;
    svg.setPointerCapture(event.pointerId);
    const at = local(event);
    const target = event.target.closest('[data-p]');
    press = { id: event.pointerId, start: at, last: at, mode: 'orbit' };
    if (target && !cube.busy) {
      const piece = +target.dataset.p;
      press.mode = 'pending';
      press.piece = piece;
      press.point = cube.renderer.hitPoint(piece, +target.dataset.f, at[0], at[1]);
    }
    svg.classList.add('grabbing');
  });

  svg.addEventListener('pointermove', (event) => {
    if (!press || event.pointerId !== press.id) return;
    const at = local(event);
    const travel = [at[0] - press.start[0], at[1] - press.start[1]];
    if (press.mode === 'pending' && Math.hypot(...travel) > DRAG_THRESHOLD) {
      press.mode = cube.beginDrag(press.piece, press.point, travel) ? 'twist' : 'idle';
    } else if (press.mode === 'twist') {
      cube.moveDrag(travel);
    } else if (press.mode === 'orbit') {
      cube.orbit((at[0] - press.last[0]) * ORBIT_SPEED, (at[1] - press.last[1]) * ORBIT_SPEED);
    }
    press.last = at;
  });

  const release = (event) => {
    if (!press || event.pointerId !== press.id) return;
    if (press.mode === 'twist') cube.endDrag();
    press = null;
    svg.classList.remove('grabbing');
  };
  svg.addEventListener('pointerup', release);
  svg.addEventListener('pointercancel', release);

  svg.addEventListener('wheel', (event) => {
    event.preventDefault();
    cube.zoomBy(Math.exp(-event.deltaY * 0.0012));
  }, { passive: false });

  window.addEventListener('keydown', (event) => {
    if (event.target.closest?.('input, textarea, dialog')) return;
    const { key } = event;
    if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'z') {
      event.preventDefault();
      cube.undo();
    } else if (event.metaKey || event.ctrlKey || event.altKey) {
      return;
    } else if (/^[rludfbmes]$/i.test(key)) {
      cube.twist(key.toUpperCase() + (event.shiftKey ? "'" : ''));
    } else if (/^[xyz]$/i.test(key)) {
      cube.twist(key.toLowerCase() + (event.shiftKey ? "'" : ''));
    } else if (key.toLowerCase() === 'g') {
      cube.shift();
    } else if (key.startsWith('Arrow')) {
      event.preventDefault();
      const turn = { ArrowLeft: [1, -1], ArrowRight: [1, 1], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
      cube.roll(...turn);
    }
  });
}
