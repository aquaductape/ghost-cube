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
const APART = 0.56;     // how far apart the pieces stand while they are counted
const FAINT = 0.10;     // how solid a piece is when it is not the one being talked about

// Room for the words. The puzzle, with its pieces apart, reaches about REACH
// cubies from the middle of the page. A board beside it needs BESIDE pixels.
// Above and below it, a board needs as many lines as the story ever writes
// on one, and the board below needs to stay clear of the line saying how to
// skip; those are measured, as they depend on the size the words are written.
const REACH = 3.7;
const BESIDE = 260;
const LINES = 4;     // the most the story writes on one board
const GAP = 8;       // pixels between the puzzle and a board above or below it, as styles/main.css has it
const MARGIN = 10;   // pixels kept clear at the edges of the page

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
  readonly #cancels = new Set<() => void>();   // ends every pending wait if the story is cut short
  readonly #fit = (): void => { this.#cube.zoomTo(this.#arrange(), 350); };

  constructor(cube: GhostCube, boards: Boards) {
    this.#cube = cube;
    this.#boards = boards;
  }

  // Tell the story from the start. Resolves true if it was told to the end.
  async play(): Promise<boolean> {
    if (this.#cube.puzzle.size !== 3) return false;
    this.stop();
    this.#pace = this.#cube.speed;
    this.#zoom = this.#cube.renderer.zoom;
    this.playing = true;
    // Told with some life in it: see the flags on the cube.
    this.#cube.flair = true;
    this.#cube.lively = true;
    // Make room for the words smoothly, and keep it if the window changes shape.
    this.#cube.zoomTo(this.#arrange(), 1050);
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
    for (const cancel of [...this.#cancels]) cancel();
    this.#wipe(this.#boards.left);
    this.#wipe(this.#boards.right);
    this.#cube.stage(() => ({}), 300);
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
    this.#cube.zoomTo(this.#zoom, 900);
  }

  // Decide where the boards go, and how large the puzzle can be drawn beside
  // them: either side of it if the page is wide enough for that at full
  // size, and otherwise whichever of beside or above-and-below leaves the
  // puzzle larger. Returns the zoom to draw it at.
  #arrange(): number {
    const { renderer } = this.#cube;
    const { root } = this.#boards;
    const reach = REACH * (renderer.unit / renderer.zoom);   // in pixels, at a zoom of 1
    const beside = (window.innerWidth / 2 - BESIDE) / reach;

    // Above and below: the words, and under the lower board the line saying
    // how to skip, measured as the stacked layout writes them. The puzzle has
    // to fit across the page too, which on a phone held upright is the
    // tighter of the two.
    root.dataset.layout = 'stack';
    const skip = root.querySelector('.skip')?.getBoundingClientRect();
    const foot = skip ? window.innerHeight - skip.top : MARGIN;
    const words = this.#tallest();
    const stacked = Math.min(
      (window.innerHeight / 2 - words - GAP - Math.max(foot, MARGIN)) / reach,
      (window.innerWidth / 2 - MARGIN) / reach,
    );

    const stack = beside < 1 && stacked > beside;
    const zoom = clamp(stack ? stacked : beside, 0.5, 1);
    root.dataset.layout = stack ? 'stack' : 'beside';
    root.style.setProperty('--reach', `${(reach * zoom).toFixed(0)}px`);
    return zoom;
  }

  // How tall, in pixels, a board is with the most lines the story writes on one.
  #tallest(): number {
    const probe = document.createElement('p');
    probe.className = 'board';
    probe.style.visibility = 'hidden';
    probe.textContent = Array(LINES).fill('M').join('\n');
    this.#boards.root.append(probe);
    const tall = probe.getBoundingClientRect().height;
    probe.remove();
    return tall;
  }

  // ───── The telling ─────

  async #tell(): Promise<void> {
    const cube = this.#cube;
    const { left, right } = this.#boards;
    // Every pause in the story is one of these, so stopping it takes effect at once.
    const sleep = (ms: number) => new Promise<void>((done, fail) => {
      const cancel = () => {
        this.#cancels.delete(cancel);
        clearTimeout(timer);
        fail(new Stopped());
      };
      const timer = setTimeout(() => {
        this.#cancels.delete(cancel);
        done();
      }, ms);
      this.#cancels.add(cancel);
    });
    const clear = async (board: HTMLElement) => {
      if (!board.childElementCount) return;
      await sleep(this.#erase(board));
      this.#wipe(board);
    };
    // Clear a board in the background while the opposite board begins writing,
    // without leaving an unhandled rejection if the story is skipped mid-fade.
    const fade = (board: HTMLElement): void => {
      void clear(board).catch((error) => { if (!(error instanceof Stopped)) throw error; });
    };
    const say = async (board: HTMLElement, text: string, hold: number) => {
      if (board.childElementCount) await clear(board);
      await sleep(this.#write(board, text));
      await sleep(hold);
    };
    // Wait for the puzzle to finish whatever turns it has been given.
    const still = async () => { do await sleep(60); while (cube.busy); };

    await sleep(280);
    await say(left, 'Hi.', 750);
    // Cross-fade into the introduction, with the story's one signature pulse.
    fade(left);
    await sleep(160);
    cube.burst();
    await say(right, 'I am\nthe Ghost\nCube.', 1750);
    await clear(right);

    // One unhurried turn all the way round, to be looked at.
    cube.spin(AXES[1], TURN, 2400, ease.smooth);
    await say(left, 'I look\nlike\na cube.', 1350);
    await clear(left);

    // Apart, so that the pieces can be seen for what they are, turning
    // continuously through the count and smoothly back into a cube.
    cube.stage(() => ({ spread: APART }), 1300);
    cube.spin(AXES[1], TURN * 2, 14400, ease.smooth);
    await say(right, 'Inside\nI am\na 3×3×3.', 1500);
    fade(right);
    await sleep(200);
    await say(left, '26 pieces.\nNo two\nalike.', 1600);
    await clear(left);

    // Kind by kind, the rest faded back, each line clearing cleanly before the next.
    const only = (type: string) => cube.stage((piece) => ({ spread: APART, opacity: piece.type === type ? 1 : FAINT }), 600);
    only('center');
    await say(right, '6 centers.', 950);
    await clear(right);
    only('edge');
    await say(right, '12 edges.', 950);
    await clear(right);
    only('corner');
    await say(right, '8 corners.', 950);
    await clear(right);
    cube.stage(() => ({}), 1050);
    await say(left, 'No colors.\nOnly\nshape.', 1400);
    await clear(left);

    // The cut: line the layers up, and everything turns.
    await say(right, 'I was cut\nat an angle,\nmid-turn.', 1250);
    fade(right);
    await sleep(180);
    cube.speed = 700;
    cube.shift();
    await say(left, 'Line up\nmy cuts\nand every\nlayer turns.', 250);
    await still();
    await sleep(220);
    cube.speed = 400;
    cube.twistSlice(0, 1, 1).twistSlice(2, 1, 1).twistSlice(0, -1, -1).twistSlice(1, 1, 1);
    await still();
    await sleep(420);
    fade(left);
    await sleep(180);
    await say(right, 'But then\nI am not\na cube.', 1450);
    await clear(right);

    // Further from home, and then smoothly all the way back to a cube.
    await say(left, 'Scramble me\nand there is\none way back.', 250);
    cube.speed = 480;
    cube
      .twistSlice(2, -1, 1, { fast: true })
      .twistSlice(0, 1, -1, { fast: true })
      .twistSlice(1, -1, 1, { fast: true })
      .twistSlice(2, 1, -1, { fast: true })
      .twistSlice(0, -1, 1, { fast: true })
      .twistSlice(1, 1, 1, { fast: true });
    await still();
    await sleep(580);
    cube.speed = 540;
    cube.rewind();
    await still();
    // Restored cleanly to a cube, with a quiet beat before handing over.
    await sleep(750);
    fade(left);
    await sleep(180);

    await say(right, 'Your\nturn.', 1200);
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
    return count * TYPING + 420;
  }

  // Rub a board out, a character at a time from the front. Returns how long it takes.
  #erase(board: HTMLElement): number {
    const characters = [...board.querySelectorAll<HTMLElement>('.ch')];
    characters.forEach((span, i) => span.style.setProperty('--after', `${i * ERASING}ms`));
    board.classList.add('leaving');
    return characters.length * ERASING + 360;
  }

  #wipe(board: HTMLElement): void {
    board.classList.remove('leaving');
    board.removeAttribute('aria-label');
    board.replaceChildren();
  }
}
