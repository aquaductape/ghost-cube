// Real mouse and wheel input in Safari, through SafariDriver's WebDriver
// actions (Selenium). The browser itself makes these events, so they arrive
// trusted, unlike events a script dispatches.
//
//   npm run dev                      (or any server for the site)
//   npm run test:safari              GHOST_URL=... to point elsewhere
//
// Needs Safari's "Allow remote automation" (Settings > Developer), and no
// other automation session open in Safari: it allows one at a time.
//
// It records which events reached the page, what they were aimed at and
// whether they were trusted; what each step did to the puzzle and to the
// page's scroll position; a screenshot after each step; and any action
// SafariDriver refused, with its error. A trackpad pinch or rotation cannot
// be made this way, since WebDriver has no input source for them: those stay
// unverified here.

import { Builder, Key, Origin } from 'selenium-webdriver';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL = process.env.GHOST_URL ?? 'http://localhost:5173/';
const OUT = process.env.GHOST_OUT ?? join(tmpdir(), `ghost-safari-${Date.now()}`);
const WIDTH = 1200, HEIGHT = 800;
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Listens, in the page, ahead of the page's own handlers, to every kind of
// input event the puzzle uses, and to scrolling.
const RECORDER = `
  if (window.__rec) return;
  window.__rec = [];
  const name = (t) => !t ? null : t === window ? 'window' : t === document ? 'document'
    : t.tagName.toLowerCase() + (t.id ? '#' + t.id : '') + (t.dataset?.p !== undefined ? '[p=' + t.dataset.p + ' f=' + t.dataset.f + ']' : '')
      + (typeof t.className === 'object' && t.className.baseVal ? '.' + t.className.baseVal.split(' ')[0] : '');
  const types = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'gotpointercapture', 'lostpointercapture',
    'mousedown', 'mouseup', 'click', 'wheel', 'gesturestart', 'gesturechange', 'gestureend', 'touchstart', 'touchmove', 'touchend'];
  for (const type of types) {
    window.addEventListener(type, (e) => __rec.push({ type, target: name(e.target), trusted: e.isTrusted,
      pointerType: e.pointerType, buttons: e.buttons, ctrl: e.ctrlKey, deltaX: e.deltaX, deltaY: e.deltaY, wheelDeltaY: e.wheelDeltaY, inverted: e.webkitDirectionInvertedFromDevice, x: e.clientX, y: e.clientY }), { capture: true, passive: true });
  }
  // After the page's handlers: whether the wheel's default (scrolling, zooming the page) was stopped.
  window.addEventListener('wheel', (e) => __rec.push({ type: 'wheel:after', prevented: e.defaultPrevented }), { passive: true });
  document.addEventListener('scroll', (e) => __rec.push({ type: 'scroll', target: name(e.target), trusted: e.isTrusted }), { capture: true, passive: true });
  window.addEventListener('scroll', () => __rec.push({ type: 'scroll', target: 'window' }), { passive: true });
`;

// The puzzle's state, the page's scroll position, and the events recorded
// since the last call.
const READ = `
  const pieces = JSON.stringify(cube.puzzle.pieces.map((p) => [p.pos, p.rot]));
  const se = document.scrollingElement;
  const events = window.__rec.splice(0);
  return {
    zoom: +cube.renderer.zoom.toFixed(4),
    view: cube.view.map((v) => +v.toFixed(4)),
    pieces,
    busy: cube.busy,
    grabbing: document.querySelector('#cube').classList.contains('grabbing'),
    scroll: [scrollX, scrollY, se.scrollLeft, se.scrollTop, visualViewport?.scale ?? 1, visualViewport?.offsetTop ?? 0],
    // Anything the drag selected on the page, which Safari shows highlighted.
    selection: (() => { const s = getSelection(); return { type: s.type, ranges: s.rangeCount, text: s.toString().slice(0, 60) }; })(),
    events,
  };
`;

// Centres of stickers that are the topmost thing at their own centre.
const STICKERS = `
  const out = [];
  for (const el of document.querySelectorAll('#cube [data-p]')) {
    const r = el.getBoundingClientRect();
    if (r.width < 30 || r.height < 30) continue;
    const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
    if (document.elementFromPoint(x, y) === el) out.push({ x, y, box: [r.left, r.top, r.right, r.bottom].map(Math.round) });
  }
  return out;
`;

// A point that shows the drawing's background, not a piece.
const BACKGROUND = `
  const svg = document.querySelector('#cube');
  for (let y = 120; y < innerHeight - 160; y += 20) for (let x = 20; x < innerWidth / 3; x += 20) {
    if (document.elementFromPoint(x, y) === svg) return { x, y };
  }
  return null;
`;

// What a run of events comes to: how many of each type, which were not
// trusted, and what they were aimed at.
function summarize(events) {
  const byType = {};
  for (const e of events) {
    const s = (byType[e.type] ??= { count: 0, untrusted: 0, targets: {} });
    s.count++;
    if (e.trusted === false) s.untrusted++;
    if (e.target) s.targets[e.target] = (s.targets[e.target] ?? 0) + 1;
    if (e.type === 'wheel') {
      s.deltaX = [...(s.deltaX ?? []), e.deltaX];
      s.deltaY = [...(s.deltaY ?? []), e.deltaY];
      s.wheelDeltaY = [...(s.wheelDeltaY ?? []), e.wheelDeltaY];
      s.inverted = [...new Set([...(s.inverted ?? []), e.inverted])];
      s.ctrl = [...new Set([...(s.ctrl ?? []), e.ctrl])];
    }
    if (e.type === 'wheel:after') s.prevented = [...new Set([...(s.prevented ?? []), e.prevented])];
    if (e.pointerType) s.pointerType = e.pointerType;
  }
  return byType;
}

const moved = (a, b) => a.view.some((v, i) => Math.abs(v - b.view[i]) > 0.01);
const scrolled = (a, b) => a.scroll.some((v, i) => v !== b.scroll[i]);

const report = { url: URL, out: OUT, steps: [], unsupported: [], unverified: [
  'Trackpad pinch and rotation: WebDriver has no input source for them, so this test cannot make them. The handler is covered only by script-made events elsewhere.',
] };

let driver;
try {
  try {
    driver = await new Builder().forBrowser('safari').build();
  } catch (error) {
    report.unsupported.push({ step: 'new session', error: `${error.name}: ${error.message}` });
    throw error;
  }
  const caps = await driver.getCapabilities();
  report.browser = `${caps.get('browserName')} ${caps.get('browserVersion')}`;
  await driver.manage().window().setRect({ width: WIDTH, height: HEIGHT });
  await driver.get(URL);
  await driver.wait(async () => driver.executeScript('return !!window.cube?.puzzle'), 10000);
  await driver.executeScript(RECORDER);
  report.viewport = await driver.executeScript('return [innerWidth, innerHeight, devicePixelRatio]');

  // Each step: run it, let animations settle, then read what it did.
  const step = async (name, run, { settle = 400, expect } = {}) => {
    const before = await driver.executeScript(READ);
    const result = { name };
    try {
      result.detail = await run();
    } catch (error) {
      result.error = `${error.name}: ${error.message.split('\n')[0]}`;
      report.unsupported.push({ step: name, error: result.error });
      // Leave nothing held down for the next step. WebDriver's "release
      // actions" should do it; if the page still sees the button held,
      // let go of it at a point inside the window.
      result.recovery = {};
      try {
        await driver.actions({ async: true }).clear();
        result.recovery.releaseActions = 'ok';
      } catch (e) {
        result.recovery.releaseActions = `${e.name}: ${e.message.split('\n')[0]}`;
      }
      await sleep(100);
      result.recovery.heldAfterReleaseActions = await driver.executeScript("return document.querySelector('#cube').classList.contains('grabbing')");
      if (result.recovery.heldAfterReleaseActions) {
        await driver.actions({ async: true }).move({ x: 20, y: 120, origin: Origin.VIEWPORT }).release().perform();
        await sleep(100);
        result.recovery.heldAfterExplicitRelease = await driver.executeScript("return document.querySelector('#cube').classList.contains('grabbing')");
      }
    }
    await sleep(settle);
    for (let i = 0; i < 20 && (await driver.executeScript('return cube.busy')); i++) await sleep(150);
    const after = await driver.executeScript(READ);
    Object.assign(result, {
      events: summarize(after.events),
      puzzle: { piecesMoved: before.pieces !== after.pieces, viewMoved: moved(before, after), zoom: [before.zoom, after.zoom], grabbingAfter: after.grabbing },
      page: { scrolled: scrolled(before, after), scroll: after.scroll, selected: after.selection.type === 'Range', selection: after.selection },
    });
    const shot = join(OUT, `${String(report.steps.length + 1).padStart(2, '0')}-${name.replace(/\W+/g, '-')}.png`);
    writeFileSync(shot, await driver.takeScreenshot(), 'base64');
    result.screenshot = shot;
    if (expect) result.checks = expect(result);
    result.checks = { ...result.checks, nothingSelected: !result.page.selected };
    await driver.executeScript('getSelection().removeAllRanges()');
    report.steps.push(result);
    return result;
  };
  const mouse = () => driver.actions({ async: true });
  const at = (x, y, duration = 0) => ({ x, y, origin: Origin.VIEWPORT, duration });

  // The first press ends the opening or the story, and does nothing else.
  // Press until the puzzle is ready for input.
  for (let i = 0; i < 4; i++) {
    const ready = await driver.executeScript('return !cube.opening && !document.querySelector("[data-story]")');
    if (ready) break;
    await step(`dismiss intro ${i + 1}`, async () => { await mouse().move(at(30, 140)).press().release().perform(); }, { settle: 1500 });
  }
  await driver.executeScript('cube.reset()');
  await sleep(800);
  await driver.executeScript('window.__rec.length = 0');

  // 1. Click a sticker: a click is not a drag, so nothing turns.
  const stickers = await driver.executeScript(STICKERS);
  report.stickers = stickers.length;
  const first = stickers[0];
  await step('click a sticker', async () => {
    await mouse().move(at(first.x, first.y)).press().release().perform();
    return { at: [first.x, first.y], box: first.box };
  }, { expect: (r) => ({
    pointerdownOnSticker: Object.keys(r.events.pointerdown?.targets ?? {}).some((t) => t.includes('[p=')),
    allTrusted: Object.values(r.events).every((s) => !s.untrusted),
    nothingTurned: !r.puzzle.piecesMoved && !r.puzzle.viewMoved,
    pageStill: !r.page.scrolled,
  }) });

  // 2. Press a sticker and drag well past its edges before letting go: the
  // layer turns and comes to rest. Try stickers until one is on a free layer.
  let turned = null;
  for (const s of stickers.slice(0, 10)) {
    for (const dx of [220, -220]) {
      const r = await step(`drag sticker ${s.x},${s.y} by ${dx}`, async () => {
        const chain = mouse().move(at(s.x, s.y)).press();
        for (let k = 1; k <= 10; k++) chain.move(at(Math.round(s.x + dx * k / 10), s.y, 30));
        await chain.release().perform();
        return { from: [s.x, s.y], to: [s.x + dx, s.y], stickerBox: s.box, endsOutsideSticker: s.x + dx < s.box[0] || s.x + dx > s.box[2] };
      }, { settle: 1200, expect: (r) => ({
        moveTargetsVaried: Object.keys(r.events.pointermove?.targets ?? {}).length > 1,
        allTrusted: Object.values(r.events).every((s) => !s.untrusted),
        layerTurned: r.puzzle.piecesMoved,
        released: !r.puzzle.grabbingAfter,
        pageStill: !r.page.scrolled,
      }) });
      if (r.puzzle.piecesMoved) { turned = r.name; break; }
    }
    if (turned) break;
  }
  report.layerTurnedBy = turned;
  await driver.executeScript('cube.reset()');
  await sleep(800);
  await driver.executeScript('window.__rec.length = 0');

  // 3. Drag the background: the puzzle spins.
  const bg = await driver.executeScript(BACKGROUND);
  await step('drag background', async () => {
    const chain = mouse().move(at(bg.x, bg.y)).press();
    for (let k = 1; k <= 10; k++) chain.move(at(bg.x + 25 * k, bg.y + 8 * k, 30));
    await chain.release().perform();
    return { from: [bg.x, bg.y] };
  }, { expect: (r) => ({ spun: r.puzzle.viewMoved, released: !r.puzzle.grabbingAfter, pageStill: !r.page.scrolled }) });

  // 3b. Drag the background down across the toolbar and its labels, and
  // on along it: the page's text must not get selected.
  const bar = await driver.executeScript(`const r = document.querySelector('nav').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };`);
  report.toolbar = bar;
  await step('drag background across the toolbar', async () => {
    const x = Math.round(bar.left + 40), y0 = Math.round(bar.top - 160), y1 = Math.round((bar.top + bar.bottom) / 2);
    const chain = mouse().move(at(x, y0)).press();
    for (let k = 1; k <= 8; k++) chain.move(at(x + 30 * k, Math.round(y0 + (y1 - y0) * k / 8), 30));
    for (let k = 1; k <= 8; k++) chain.move(at(x + 240 + 40 * k, y1, 30));
    await chain.release().perform();
    return { from: [x, y0], through: y1, startsOn: await driver.executeScript(`const e = document.elementFromPoint(${x}, ${y0}); return e && (e.id || e.tagName)`) };
  }, { expect: (r) => ({ spun: r.puzzle.viewMoved, released: !r.puzzle.grabbingAfter }) });

  // 4. Drag the background to the window's very edge, then try past it.
  // WebDriver may refuse a point outside the viewport: that is recorded.
  await step('drag background to the edge', async () => {
    const chain = mouse().move(at(bg.x, bg.y)).press();
    for (let k = 1; k <= 10; k++) chain.move(at(Math.round(bg.x + (report.viewport[0] - 1 - bg.x) * k / 10), bg.y, 30));
    await chain.release().perform();
  }, { expect: (r) => ({ spun: r.puzzle.viewMoved, released: !r.puzzle.grabbingAfter }) });
  await step('drag background past the window', async () => {
    await mouse().move(at(bg.x, bg.y)).press().move(at(report.viewport[0] + 60, bg.y, 200)).release().perform();
  }, { expect: (r) => ({ released: !r.puzzle.grabbingAfter }) });

  // 5. A wheel that looks like a mouse wheel zooms by exactly what the wheel
  // events that arrived call for (each step starts from zoom 1, well inside
  // the limits); one that looks like a trackpad's spins the puzzle instead.
  // Either way the page itself does not scroll or zoom. What arrives is recorded beside what was
  // asked for: SafariDriver has been seen to send each wheel action's delta
  // less the one before it.
  const wheelStep = (name, deltaY) => step(name, async () => {
    await driver.executeScript('cube.zoomBy(1 / cube.renderer.zoom)');
    await sleep(50);
    await driver.executeScript('window.__rec.length = 0');
    await mouse().scroll(600, 400, 0, deltaY, Origin.VIEWPORT, 300).perform();
    return { askedDeltaY: deltaY };
  }, { expect: (r) => {
    const delivered = r.events.wheel?.deltaY ?? [];
    const expected = Math.min(2.2, Math.max(0.5, Math.exp(-delivered.reduce((a, b) => a + b, 0) * 0.0012)));
    // As the page tells them apart: smooth scrolling gives the old wheelDeltaY as -3 times deltaY.
    const trackpadLike = (r.events.wheel?.wheelDeltaY ?? []).some((w, i) => w && w === -3 * delivered[i]);
    return {
      deliveredDeltaY: delivered,
      wheelDeltaY: r.events.wheel?.wheelDeltaY,
      looksLike: delivered.length ? (trackpadLike ? 'trackpad' : 'mouse wheel') : 'no event',
      // A trackpad's spins and keeps the zoom; a mouse wheel's zooms by the
      // events and does not spin; no event, nothing.
      actedAsItLooks: !delivered.length ? !r.puzzle.viewMoved && r.puzzle.zoom[1] === r.puzzle.zoom[0]
        : trackpadLike ? r.puzzle.viewMoved && r.puzzle.zoom[1] === r.puzzle.zoom[0]
          : !r.puzzle.viewMoved && Math.abs(r.puzzle.zoom[1] - expected) < 1e-3,
      deliveredAsAsked: delivered.reduce((a, b) => a + b, 0) === deltaY,
      zoom: r.puzzle.zoom[1],
      expectedZoom: +expected.toFixed(4),
      wheelTrusted: !r.events.wheel?.untrusted,
      defaultPrevented: r.events['wheel:after']?.prevented,
      pageStill: !r.page.scrolled,
    };
  } });
  await wheelStep('wheel up', -200);
  await wheelStep('wheel up again', -200);
  await wheelStep('wheel down', 200);

  // 5b. A sideways wheel, as two fingers dragged across a trackpad give:
  // the puzzle spins, the zoom stays, and the page does not go back.
  await step('wheel sideways', async () => {
    await driver.executeScript('window.__rec.length = 0');
    await mouse().scroll(600, 400, -120, 0, Origin.VIEWPORT, 300).perform();
    return { askedDeltaX: -120, url: await driver.getCurrentUrl() };
  }, { expect: (r) => ({
    deliveredDeltaX: r.events.wheel?.deltaX,
    spun: r.puzzle.viewMoved,
    zoomKept: r.puzzle.zoom[0] === r.puzzle.zoom[1],
    defaultPrevented: r.events['wheel:after']?.prevented,
    pageStill: !r.page.scrolled,
  }) });
  report.urlAfterSideways = await driver.getCurrentUrl();

  // 6. The wheel with Ctrl held, which is how Chrome sends a trackpad pinch:
  // here it shows whether Safari passes Ctrl through on a WebDriver wheel.
  // If it does the puzzle zooms; if not, the event is an ordinary wheel.
  await step('ctrl + wheel', async () => {
    await mouse().keyDown(Key.CONTROL).scroll(600, 400, 0, -100, Origin.VIEWPORT, 300).keyUp(Key.CONTROL).perform();
  }, { expect: (r) => {
    const ctrl = (r.events.wheel?.ctrl ?? []).includes(true);
    return { ctrlSeen: ctrl, zoomedIfCtrl: !ctrl || r.puzzle.zoom[1] !== r.puzzle.zoom[0], pageStill: !r.page.scrolled };
  } });

  report.pointerCapture = report.steps.flatMap((s) => ['gotpointercapture', 'lostpointercapture']
    .filter((t) => s.events[t]).map((t) => ({ step: s.name, type: t, ...s.events[t] })));
} catch (error) {
  report.fatal = `${error.name}: ${error.message.split('\n')[0]}`;
} finally {
  await driver?.quit().catch(() => {});
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log(`\nScreenshots and report.json in ${OUT}`);
  process.exitCode = report.fatal ? 1 : 0;
}
