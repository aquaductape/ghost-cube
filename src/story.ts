// The story: what the puzzle says about itself once it has made its entrance.
//
// It follows the demo on iamthecu.be, where the cube introduces itself in a
// few words at a time, written beside it, and shows what it is talking about
// as it goes. This puzzle has its own things to say: that it only looks like
// a cube, that its 26 pieces are all different, that lining up its cuts frees
// every layer and costs it its shape, and that there is one way back.
//
// The story is a list of beats played one after another. Any of them can be
// the last: stopping it puts the puzzle straight back to rest.

import { AXES, clamp, ease } from './math';
import type { GhostCube } from './cube';

const TURN = Math.PI * 2;
const TYPING = 24;      // milliseconds a character, writing
const ERASING = 9;      // ...and rubbing out
const APART = 0.6;      // how far apart the pieces stand while they are counted
const FAINT = 0.07;     // how solid a piece is when it is not the one being talked about

// Room for the words. The puzzle, with its pieces apart, reaches about REACH
// cubies from the middle of the page, and a board needs this many pixels
// beside it or, failing that, above and below it.
const REACH = 3.7;
const ROOM = { beside: 260, stacked: 180 };

// Thrown through the story to end it early.
class Stopped extends Error {}

// Where the story is written: a board either side of the puzzle, inside `root`.
export interface Boards {
  root: HTMLElement;
  left: HTMLElement;
  right: HTMLElement;
}

export class Story {
  playing = false;

  readonly #cube: GhostCube;
  readonly #boards: Boards;
  #pace = 0;      // how fast the puzzle turned before the story changed it
  #zoom = 1;      // ...and how large it was
  #cancel: (() => void) | null = null;   // ends the wait the story is in, and with it the story
  readonly #fit = (): void => { this.#cube.zoomTo(this.#arrange(), 300); };

  constructor(cube: GhostCube, boards: Boards) {
    this.#cube = cube;
    this.#boards = boards;
  }

  // Tell the story from the start. Resolves true if it was told to the end.
  async play(): Promise<boolean> {
    this.stop();
    this.#pace = this.#cube.speed;
    this.#zoom = this.#cube.renderer.zoom;
    this.playing = true;
    // Told with some life in it: see the flags on the cube.
    this.#cube.flair = true;
    this.#cube.lively = true;
    // Make room for the words, and keep it if the window changes shape.
    this.#cube.zoomTo(this.#arrange(), 900);
    window.addEventListener('resize', this.#fit);
    try {
      await this.#tell();
      this.#finish();
      return true;
    } catch (error) {
      if (!(error instanceof Stopped)) throw error;
      return false;
    }
  }

  // Cut the story short and put the puzzle back to rest. Says whether it was playing.
  stop(): boolean {
    if (!this.playing) return false;
    this.#finish();
    this.#cancel?.();
    this.#wipe(this.#boards.left);
    this.#wipe(this.#boards.right);
    this.#cube.stage(() => ({}), 250);
    this.#cube.reset();
    return true;
  }

  // Hand the puzzle back as it was found: its speed and its size.
  #finish(): void {
    this.playing = false;
    window.removeEventListener('resize', this.#fit);
    this.#cube.flair = false;
    this.#cube.lively = false;
    this.#cube.speed = this.#pace;
    this.#cube.zoomTo(this.#zoom, 700);
  }

  // Decide where the boards go, and how large the puzzle can be drawn beside
  // them: either side of it if the page is wide enough for that at full
  // size, and otherwise whichever of beside or above-and-below leaves the
  // puzzle larger. Returns the zoom to draw it at.
  #arrange(): number {
    const { renderer } = this.#cube;
    const reach = REACH * (renderer.unit / renderer.zoom);   // in pixels, at a zoom of 1
    const beside = (window.innerWidth / 2 - ROOM.beside) / reach;
    const stacked = (window.innerHeight / 2 - ROOM.stacked) / reach;
    const stack = beside < 1 && stacked > beside;
    const zoom = clamp(stack ? stacked : beside, 0.5, 1);
    const { root } = this.#boards;
    root.dataset.layout = stack ? 'stack' : 'beside';
    root.style.setProperty('--reach', `${(reach * zoom).toFixed(0)}px`);
    return zoom;
  }

  // ───── The telling ─────

  async #tell(): Promise<void> {
    const cube = this.#cube;
    const { left, right } = this.#boards;
    // Every pause in the story is one of these, so stopping it takes effect at once.
    const sleep = (ms: number) => new Promise<void>((done, fail) => {
      const timer = setTimeout(() => { this.#cancel = null; done(); }, ms);
      this.#cancel = () => { this.#cancel = null; clearTimeout(timer); fail(new Stopped()); };
    });
    const say = async (board: HTMLElement, text: string, hold: number) => {
      await sleep(this.#write(board, text));
      await sleep(hold);
    };
    const clear = async (board: HTMLElement) => {
      await sleep(this.#erase(board));
      this.#wipe(board);
    };
    // Wait for the puzzle to finish whatever turns it has been given.
    const still = async () => { do await sleep(60); while (cube.busy); };

    await sleep(350);
    await say(right, 'Hi.', 1000);
    cube.burst();
    await say(right, 'I am\nthe Ghost\nCube.', 1700);
    await clear(right);

    // All the way round in one whip, to be looked at.
    cube.spin(AXES[1], TURN, 1500, ease.whip);
    await say(left, 'I look\nlike\na cube.', 1300);
    await clear(left);

    // Apart, so that the pieces can be seen for what they are, and all the way round.
    cube.stage(() => ({ spread: APART }), 1200);
    cube.spin(AXES[1], TURN, 6200);
    await say(right, 'Inside\nI am\na 3×3×3.', 1600);
    await clear(right);
    await say(left, '26 pieces.\nNo two\nalike.', 1700);
    await clear(left);

    // Kind by kind, the rest faded back.
    const only = (type: string) => cube.stage((piece) => ({ spread: APART, opacity: piece.type === type ? 1 : FAINT }), 450);
    only('center');
    await say(right, '6 centers.', 1000);
    only('edge');
    await say(right, '12 edges.', 1000);
    only('corner');
    await say(right, '8 corners.', 1000);
    await clear(right);
    cube.stage(() => ({}), 900);
    await say(left, 'No colors.\nOnly\nshape.', 1500);
    await clear(left);

    // The cut: line the layers up, and everything turns.
    await say(right, 'I was cut\nat an angle,\nmid-turn.', 1300);
    await clear(right);
    cube.speed = 520;
    cube.shift();
    await say(left, 'Line up\nmy cuts\nand every\nlayer turns.', 300);
    await still();
    cube.speed = 400;
    cube.twistSlice(0, 1, 1).twistSlice(2, 1, 1).twistSlice(0, -1, -1).twistSlice(1, 1, 1);
    await still();
    await sleep(400);
    await clear(left);
    await say(right, 'But then\nI am not\na cube.', 1500);
    await clear(right);

    // Further from home, and then all the way back.
    await say(left, 'Scramble me\nand there is\none way back.', 200);
    cube.speed = 190;
    cube.twistSlice(2, -1, 1).twistSlice(0, 1, -1).twistSlice(1, -1, 1).twistSlice(2, 1, -1).twistSlice(0, -1, 1).twistSlice(1, 1, 1);
    await still();
    await sleep(650);
    cube.speed = 300;
    cube.rewind();
    await still();
    // A cube again.
    cube.burst(0.5);
    await sleep(1300);
    await clear(left);

    await say(right, 'Your\nturn.', 1300);
    await clear(right);
  }

  // ───── Writing ─────

  // Write `text` on a board a character at a time. Returns how long it takes, in milliseconds.
  #write(board: HTMLElement, text: string): number {
    this.#wipe(board);
    board.setAttribute('aria-label', text.replaceAll('\n', ' '));
    let count = 0;
    for (const words of text.split('\n')) {
      const line = document.createElement('span');
      line.className = 'line';
      for (const character of words) {
        const span = document.createElement('span');
        span.className = 'ch';
        span.setAttribute('aria-hidden', 'true');
        span.style.setProperty('--after', `${count++ * TYPING}ms`);
        span.textContent = character;
        line.append(span);
      }
      board.append(line);
    }
    return count * TYPING + 350;
  }

  // Rub a board out, a character at a time from the front. Returns how long it takes.
  #erase(board: HTMLElement): number {
    const characters = [...board.querySelectorAll<HTMLElement>('.ch')];
    characters.forEach((span, i) => span.style.setProperty('--after', `${i * ERASING}ms`));
    board.classList.add('leaving');
    return characters.length * ERASING + 260;
  }

  #wipe(board: HTMLElement): void {
    board.classList.remove('leaving');
    board.removeAttribute('aria-label');
    board.replaceChildren();
  }
}
