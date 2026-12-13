import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/scripts/libs/bar-detection.js', import.meta.url), 'utf8');
const context = vm.createContext({ BARDETECTION_EDGE_RANGE: 32, performance, setTimeout() {} });
const module = new vm.SourceTextModule(source + '\nexport { workerCode };', { context });
const deps = {
  './generic': { appendErrorStack() {}, requestIdleCallback() {}, SafeOffscreenCanvas: class {}, wrapErrorHandler: (fn) => fn },
  './errors/reporter': { default: {} },
  './worker': { workerFromCode() {} },
};
await module.link((path) => new vm.SyntheticModule(Object.keys(deps[path]), function () {
  for (const [name, value] of Object.entries(deps[path])) this.setExport(name, value);
}, { context }));
await module.evaluate();
const { workerCode, default: BarDetection } = module.namespace;

function frame({ vertical = false, edge = 0, margin = 64 } = {}) {
  const width = 512, height = 512, data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const axis = vertical ? x : y;
      const i = 4 * (y * width + x);
      data[i] = data[i + 1] = data[i + 2] = axis < margin || axis >= 512 - margin ? edge : 140;
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

async function run(image, { vertical = false, current = 0 } = {}) {
  let result;
  const worker = { postMessage: (value) => { result = value; } };
  workerCode.call(worker);
  await worker.onmessage({ data: {
    id: 1, detectColored: false, offsetPercentage: 0,
    detectHorizontal: !vertical, detectVertical: vertical,
    currentHorizontalPercentage: current, currentVerticalPercentage: current,
    allowedAnomaliesPercentage: 20, allowedUnevenBarsPercentage: 10, xOffsetSize: 1,
    canvasInfo: { canvas: image, ctx: { getImageData: () => image, clearRect() {} } },
  } });
  if (result.error) throw result.error;
  return { ...result, bar: vertical ? result.verticalBarSizeInfo : result.horizontalBarSizeInfo };
}

function drawPattern(image, xStart, xEnd, yStart, yEnd) {
  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      if (y % 3 && x % 7 > 1) continue;
      const i = (y * 512 + x) * 4;
      image.data[i] = image.data[i + 1] = image.data[i + 2] = 228;
    }
  }
}

test('upstream scanlines detect symmetric black bars on both axes', async () => {
  for (const vertical of [false, true]) {
    const { bar } = await run(frame({vertical}), {vertical});
    assert.ok(Math.abs(bar.percentage - 12.5) < 0.5, String(bar.percentage));
  }
});

test('upstream history keeps a stable crop through a stray measurement and a seek', () => {
  const detector = new BarDetection();
  const stable = { percentage: 12.5, certainty: 1, color: [0, 0, 0] };
  const history = detector.history.horizontal;
  for (let i = 0; i < 4; i++) detector.averagePercentage({...stable}, stable, 1.25, history, 4);
  detector.cancel();
  const percent = detector.averagePercentage({...stable, percentage: 3}, stable, 1.25, history, 4);
  assert.ok(percent === undefined || percent === stable.percentage);
  assert.equal(detector.history.horizontal, history);
  assert.equal(history.length, 4);
});

test('the subtitle pass leaves a corner logo out of the retained masks', async () => {
  const image = frame();
  drawPattern(image, 10, 96, 15, 34);
  const { bar, subtitleStrips } = await run(image);
  assert.ok(Math.abs(bar.percentage - 12.5) < 0.5, String(bar.percentage));
  assert.ok(subtitleStrips.every((strip) => !strip.caption && !strip.protectedContent));
});

test('glyphs within the detected bottom bar have a transparent matte', async () => {
  const image = frame();
  drawPattern(image, 178, 334, 469, 490);
  const { bar, subtitleStrips } = await run(image);
  assert.ok(Math.abs(bar.percentage - 12.5) < 0.5, String(bar.percentage));
  const masks = subtitleStrips.map((strip) => strip.caption).filter(Boolean);
  assert.equal(masks.length, 1);
  const [mask] = masks;
  assert.equal(mask.bottom, true);
  const alpha = mask.pixels.filter((_, index) => index % 4 === 3);
  assert.ok(alpha.some((value) => value === 0));
  assert.ok(alpha.some((value) => value > 200));
});

const ambientSource = readFileSync(new URL('../src/scripts/libs/ambientlight.js', import.meta.url), 'utf8');
const start = ambientSource.indexOf('  updateVideoScale() {');
const end = ambientSource.indexOf('\n  }', start) + '\n  }'.length;
const scaleVideo = new Function('return class {' + ambientSource.slice(start, end) + '}')();

test('the original contain zoom never cuts the retained picture to fill either dimension', () => {
  for (const [containerWidth, containerHeight, horizontal, vertical, zooms] of [
    [1280, 720, 12.5, 0, false],
    [1280, 720, 0, 12.5, false],
    [1280, 720, 12.5, 12.5, true],
    [1280, 800, 0, 12.5, true],
    [1440, 720, 12.5, 0, true],
  ]) {
    const player = Object.assign(new scaleVideo(), {
      getVideoContentRect: () => ({ width: 1280, height: 720 }),
      videoAreaElem: { offsetWidth: containerWidth, offsetHeight: containerHeight },
      settings: {
        detectVideoFillScaleEnabled: true,
        horizontalBarsClipPercentage: horizontal,
        verticalBarsClipPercentage: vertical,
      },
    });
    player.updateVideoScale();
    assert.equal(player.videoScale > 100, zooms);
    assert.ok(1280 * (1 - vertical / 50) * player.videoScale / 100 <= containerWidth);
    assert.ok(720 * (1 - horizontal / 50) * player.videoScale / 100 <= containerHeight);
  }
});

function noisyStudioFrame({ vertical = false, margin = 64 } = {}) {
  const width = 512, height = 512, data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const axis = vertical ? x : y;
      const i = 4 * (y * width + x);
      if (axis < margin || axis >= 512 - margin) {
        const base = 16 + (((x * 7 + y * 11) % 7) - 3);
        const shift = ((x + y) % 3) - 1;
        data[i] = base + shift;
        data[i + 1] = base - shift;
        data[i + 2] = base;
      } else {
        data[i] = 110 + (x % 40);
        data[i + 1] = 135 + (y % 40);
        data[i + 2] = 160;
      }
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

test('studio/TV-range compressed black bars with noise and chroma jitter detect ~12.5% on both axes', async () => {
  for (const vertical of [false, true]) {
    const { bar } = await run(noisyStudioFrame({ vertical }), { vertical });
    assert.ok(Math.abs(bar.percentage - 12.5) < 0.5, String(bar.percentage));
  }
});

test('one-sided dark night-sky scene is rejected as 0%', async () => {
  const width = 512, height = 512, data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const dark = y < 128;
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      data[i] = dark ? 12 : 90;
      data[i + 1] = dark ? 12 : 120;
      data[i + 2] = dark ? 16 : 70;
      data[i + 3] = 255;
    }
  }
  const { bar } = await run({ width, height, data });
  assert.equal(bar.percentage, 0);
});

test('organic dark vignette gradient does not falsely crop', async () => {
  const width = 512, height = 512, data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const dist = Math.min(y, height - 1 - y);
    const v = Math.round(10 + 130 * Math.min(1, dist / 160));
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      data[i] = data[i + 1] = data[i + 2] = v;
      data[i + 3] = 255;
    }
  }
  const { bar } = await run({ width, height, data });
  assert.ok(bar.percentage === 0 || bar.percentage === undefined, String(bar.percentage));
});

test('fade-to-black and sparse centered title card return undefined and hold locked crop', async () => {
  const allBlack = frame({ edge: 0, margin: 256 });
  const fadeResult = await run(allBlack);
  assert.equal(fadeResult.bar.percentage, undefined);

  const titleCard = frame({ edge: 16, margin: 256 });
  for (let y = 246; y < 266; y++) {
    for (let x = 216; x < 296; x++) {
      const i = (y * 512 + x) * 4;
      titleCard.data[i] = titleCard.data[i + 1] = titleCard.data[i + 2] = 220;
    }
  }
  const cardResult = await run(titleCard);
  assert.equal(cardResult.bar.percentage, undefined);

  const detector = new BarDetection();
  const stable = { percentage: 12.5, certainty: 1, color: [0, 0, 0] };
  const history = detector.history.horizontal;
  for (let i = 0; i < 4; i++) detector.averagePercentage({ ...stable }, stable, 1.25, history, 4);

  const heldFade = detector.averagePercentage(fadeResult.bar, stable, 1.25, history, 4);
  const heldCard = detector.averagePercentage(cardResult.bar, stable, 1.25, history, 4);
  assert.equal(heldFade, undefined);
  assert.equal(heldCard, undefined);
  assert.equal(history.length, 4);
  assert.ok(history.every((entry) => entry.percentage === 12.5));
});

test('subtitles inside pure black and studio black bottom bars stay ~12.5% with clean transparent matte', async () => {
  for (const edge of [0, 16]) {
    const image = frame({ edge });
    drawPattern(image, 178, 334, 469, 490);
    const { bar, subtitleStrips } = await run(image);
    assert.ok(Math.abs(bar.percentage - 12.5) < 0.5, `edge=${edge} percentage=${bar.percentage}`);
    const masks = subtitleStrips.map((strip) => strip.caption).filter(Boolean);
    assert.equal(masks.length, 1);
    const [mask] = masks;
    assert.equal(mask.bottom, true);
    const alpha = mask.pixels.filter((_, index) => index % 4 === 3);
    assert.ok(alpha.some((value) => value === 0), `edge=${edge} missing transparent background`);
    assert.ok(alpha.some((value) => value > 200), `edge=${edge} missing opaque glyph`);
  }
});

test('top-left and top-right corner watermarks do not drop crop or leak into caption masks', async () => {
  for (const [xStart, xEnd] of [[10, 96], [416, 502]]) {
    const image = frame();
    drawPattern(image, xStart, xEnd, 15, 34);
    const { bar, subtitleStrips } = await run(image);
    assert.ok(Math.abs(bar.percentage - 12.5) < 0.5, String(bar.percentage));
    assert.ok(subtitleStrips.every((strip) => !strip.caption && !strip.protectedContent));
  }
});

test('slight bar asymmetry crops conservatively to never over-crop the smaller bar', async () => {
  const width = 512, height = 512, data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const isBar = y < 56 || y >= height - 66;
    for (let x = 0; x < width; x++) {
      const i = 4 * (y * width + x);
      data[i] = data[i + 1] = data[i + 2] = isBar ? 0 : 140;
      data[i + 3] = 255;
    }
  }
  const { bar } = await run({ width, height, data });
  assert.ok(bar.percentage > 10 && bar.percentage <= 11.2, String(bar.percentage));
});

test('single-frame white flash does not drop a locked 12.5% crop', () => {
  const detector = new BarDetection();
  const stable = { percentage: 12.5, certainty: 1, color: [0, 0, 0] };
  const history = detector.history.horizontal;
  for (let i = 0; i < 4; i++) detector.averagePercentage({ ...stable }, stable, 1.25, history, 4);

  const flashResult = detector.averagePercentage(
    { percentage: 0, certainty: 1, color: [240, 240, 240] },
    stable,
    1.25,
    history,
    4
  );
  assert.ok(flashResult === undefined || Math.abs(flashResult - 12.5) < 0.5, String(flashResult));

  const nextResult = detector.averagePercentage({ ...stable }, stable, 1.25, history, 4);
  assert.ok(nextResult === undefined || Math.abs(nextResult - 12.5) < 0.5, String(nextResult));
});

test('fast aspect-ratio switch un-crops in 2 frames and locks in 2-3 frames', () => {
  const uncropDetector = new BarDetection();
  const crop125 = { percentage: 12.5, certainty: 1, color: [0, 0, 0] };
  const uncropHistory = uncropDetector.history.horizontal;
  for (let i = 0; i < 4; i++) uncropDetector.averagePercentage({ ...crop125 }, crop125, 1.25, uncropHistory, 4);

  const firstZero = uncropDetector.averagePercentage({ percentage: 0, certainty: 1, color: [120, 120, 120] }, crop125, 1.25, uncropHistory, 4);
  assert.notEqual(firstZero, 0);
  const secondZero = uncropDetector.averagePercentage({ percentage: 0, certainty: 1, color: [120, 120, 120] }, crop125, 1.25, uncropHistory, 4);
  assert.equal(secondZero, 0);

  const lockDetector = new BarDetection();
  const noBars = { percentage: 0, certainty: 1, color: [120, 120, 120] };
  const lockHistory = lockDetector.history.horizontal;
  for (let i = 0; i < 4; i++) lockDetector.averagePercentage({ ...noBars }, noBars, 1.25, lockHistory, 4);

  const firstLock = lockDetector.averagePercentage({ ...crop125 }, noBars, 1.25, lockHistory, 4);
  assert.ok(firstLock === undefined || firstLock === 0, String(firstLock));
  const secondLock = lockDetector.averagePercentage({ ...crop125 }, noBars, 1.25, lockHistory, 4);
  const thirdLock = secondLock === 12.5
    ? secondLock
    : lockDetector.averagePercentage({ ...crop125 }, noBars, 1.25, lockHistory, 4);
  assert.ok(Math.abs(thirdLock - 12.5) < 0.5, String(thirdLock));
});

const resetStart = ambientSource.indexOf('  async resetAutoCrop(draw = true) {');
const resetEnd = ambientSource.indexOf('\n  }', resetStart) + '\n  }'.length;
const cbStart = ambientSource.indexOf('  scheduleBarSizeDetectionCallback = async (');
const cbEnd = ambientSource.indexOf('\n  };', cbStart) + '\n  };'.length;
const AutoCropGuard = new Function(
  'return class {\n  protectedContentStreak = 0;\n  keepHorizontalBars = false;\n  hasBurnedCaptions = false;\n  burnedCaptionMasks = [];\n' +
  ambientSource.slice(resetStart, resetEnd) + '\n' +
  ambientSource.slice(cbStart, cbEnd) +
  '\n}'
)();

function cropPlayer() {
  return Object.assign(new AutoCropGuard(), {
    videoElem: { seeking: false },
    barDetection: { reset() {}, clearCaptions() {}, detectCaptions() {} },
    renderBurnedCaptions() {},
    resetVideoParentElemStyle() {},
    async optionalFrame() {},
    setHorizontalBars(percentage) {
      if (this.settings.horizontalBarsClipPercentage === percentage) return false;
      this.settings.horizontalBarsClipPercentage = percentage;
      return true;
    },
    setVerticalBars(percentage) {
      if (this.settings.verticalBarsClipPercentage === percentage) return false;
      this.settings.verticalBarsClipPercentage = percentage;
      return true;
    },
    settings: {
      autoCrop: true,
      enabled: true,
      horizontalBarsClipPercentage: 0,
      verticalBarsClipPercentage: 0,
    },
  });
}

test('protectedContentStreak requires 2 consecutive protected frames before latching keepHorizontalBars', async () => {
  const player = cropPlayer();
  // 1 stray protected frame must not latch keepHorizontalBars
  await player.scheduleBarSizeDetectionCallback(12.5, 0, [{ protectedContent: true }]);
  assert.equal(player.keepHorizontalBars, false);
  assert.equal(player.protectedContentStreak, 1);
  assert.equal(player.settings.horizontalBarsClipPercentage, 12.5);

  // A clean frame resets the streak
  await player.scheduleBarSizeDetectionCallback(12.5, 0, []);
  assert.equal(player.keepHorizontalBars, false);
  assert.equal(player.protectedContentStreak, 0);

  // Partially clipped caption hides burnedCaptionMasks on frame 1 without latching immediately
  const clippedMask = { bottom: true, y: 0.85, h: 40, height: 512, width: 512, x: 0.25, w: 200, pixels: [] };
  await player.scheduleBarSizeDetectionCallback(12.5, 0, [{ caption: clippedMask }]);
  assert.equal(player.keepHorizontalBars, false);
  assert.equal(player.protectedContentStreak, 1);
  assert.deepEqual(player.burnedCaptionMasks, []);

  // 2nd consecutive protected frame latches keepHorizontalBars and drops crop to 0
  await player.scheduleBarSizeDetectionCallback(12.5, 0, [{ protectedContent: true }]);
  assert.equal(player.keepHorizontalBars, true);
  assert.equal(player.protectedContentStreak, 2);
  assert.equal(player.settings.horizontalBarsClipPercentage, 0);

  // resetAutoCrop clears streak and keepHorizontalBars
  await player.resetAutoCrop(false);
  assert.equal(player.keepHorizontalBars, false);
  assert.equal(player.protectedContentStreak, 0);
});

function rectangle(image, x, y, width, height, color) {
  for (let row = y; row < y + height; row++) {
    for (let col = x; col < x + width; col++) {
      image.data.set(color, (row * image.width + col) * 4);
    }
  }
}

test('green padding is unilateral, follows changing luma and is independent of letterboxing', async () => {
  const image = frame({ margin: 0 });
  for (let x = 0; x < 512; x++) {
    rectangle(image, x, 0, 1, 4, [0, 110 + x % 140, 0]);
  }
  const result = await run(image);
  assert.equal(result.bar.percentage, 0);
  assert.deepEqual([...result.greenEdges], [4.5 / 512, 0, 0, 0]);
  const other = frame({ margin: 0 });
  rectangle(other, 509, 0, 3, 512, [0, 168, 0]);
  rectangle(other, 0, 510, 512, 2, [0, 168, 0]);
  assert.deepEqual([...(await run(other)).greenEdges], [0, 3.5 / 512, 2.5 / 512, 0]);
});

test('a green scene, small overlay or inset stripe must not change the frame', async () => {
  for (const [y, w, h, color] of [
    [0, 512, 120, [0, 168, 0]],
    [0, 390, 4, [0, 235, 0]],
    [3, 512, 4, [0, 168, 0]],
    [0, 512, 4, [38, 168, 23]],
  ]) {
    const image = frame({ margin: 0 });
    rectangle(image, 0, y, w, h, color);
    assert.ok((await run(image)).greenEdges.every((n) => n === 0));
  }
});

test('a moving chapter track and long lower caption do not collapse the measured crop', async () => {
  for (const fill of [0, 65, 255, 480]) {
    const image = frame();
    rectangle(image, 0, 16, fill, 33, [30, 30, 30]);
    for (const x of [35, 130, 280, 420]) {
      if (x > fill) drawPattern(image, x, x + 32, 24, 40);
    }
    drawPattern(image, 80, 432, 467, 489);
    const { bar, subtitleStrips } = await run(image);
    assert.equal(bar.percentage, 12.5);
    assert.equal(subtitleStrips[0].caption, undefined);
    assert.equal(subtitleStrips[1].caption?.w, 352);
  }
});

function sampleStrips(frame, depth = 64, fullHeight = 512, color = [0, 0, 0]) {
  let result;
  const worker = { postMessage(value) { result = value; } };
  workerCode.call(worker);
  worker.onmessage({ data: { type: 'captions', id: 7, frame, depth, fullHeight, color } });
  if (result.error) throw result.error;
  assert.equal(result.type, 'captions');
  assert.equal(result.id, 7);
  return result.strips;
}

test('packed strips use full-frame coordinates and separate short text from a logo or isolated noise', () => {
  const image = frame({ margin: 256, edge: 16 });
  image.height = 128;
  drawPattern(image, 250, 262, 94, 114);
  drawPattern(image, 418, 482, 94, 114);
  rectangle(image, 50, 120, 1, 1, [255, 255, 255]);
  const [, { caption }] = sampleStrips(image, 64, 512, [16, 16, 16]);
  assert.equal(caption.y, (512 - 34) / 512);
  assert.equal(caption.h, 20);
  assert.equal(caption.w, 12);
  assert.ok(caption.pixels.some((v, i) => i % 4 === 3 && v > 200));
});

test('two lines remain aligned in one transparent mask while crossing strokes trigger protection', () => {
  const image = frame({ margin: 256 });
  drawPattern(image, 110, 402, 459, 477);
  drawPattern(image, 185, 327, 485, 500);
  const [, { caption }] = sampleStrips(image);
  assert.equal(caption.h, 41);
  assert.equal(caption.w, 292);
  assert.ok(caption.pixels.slice(19 * 292 * 4, 24 * 292 * 4).every((v) => !v));
  drawPattern(image, 190, 322, 448, 467);
  assert.equal(sampleStrips(image)[1].protectedContent, true);
});

test('a missed sample is bridged briefly, new text wins immediately and a real gap clears it', async () => {
  const player = cropPlayer();
  const line = { bottom: true, y: 0.91, h: 20, height: 512 };
  const tick = async (time, caption) => {
    player.videoElem.currentTime = time;
    await player.scheduleBarSizeDetectionCallback(12.5, undefined, [{ caption }]);
    return player.burnedCaptionMasks[0];
  };
  assert.equal(await tick(1, line), line);
  assert.equal(await tick(1.09), line);
  const next = { ...line };
  assert.equal(await tick(1.18, next), next);
  assert.equal(await tick(1.36), undefined);
  await tick(2, line);
  player.videoElem.paused = true;
  assert.equal(await tick(2.06), undefined);
});

test('original bars are temporary when an inseparable caption is followed by clean strips', async () => {
  const player = cropPlayer();
  for (const t of [1, 1.1, 1.2, 2]) {
    player.videoElem.currentTime = t;
    await player.scheduleBarSizeDetectionCallback(t === 1 ? 12.5 : undefined, undefined,
      t < 1.2 ? [{ protectedContent: true }] : []);
    assert.equal(player.settings.horizontalBarsClipPercentage, t === 1 || t === 2 ? 12.5 : 0);
  }
});

test('late worker masks after seek or source reset never replace the new line', () => {
  const detector = new BarDetection();
  const video = { currentTime: 10, seeking: false };
  let calls = 0;
  const pending = (id) => ({ id, video, time: 10, callback: () => { calls++; } });
  detector.pendingCaption = pending(1);
  detector.cancel();
  detector.pendingCaption = pending(2);
  detector.receiveCaptions({ id: 1, strips: [] });
  assert.equal(calls, 0);
  detector.receiveCaptions({ id: 2, strips: [] });
  assert.equal(calls, 1);
  detector.pendingCaption = pending(3);
  detector.reset();
  detector.receiveCaptions({ id: 3, strips: [] });
  assert.equal(calls, 1);
});

test('the caption pass runs during geometry cooldown, samples strips only and refreshes a paused frame', () => {
  const detector = new BarDetection();
  detector.running = true;
  const video = { currentTime: 5, videoWidth: 1280, videoHeight: 720, readyState: 4 };
  const draws = [];
  const messages = [];
  const results = [];
  detector.captionCanvas = { width: 1280, height: 178 };
  detector.captionContext = {
    drawImage(...args) { draws.push(args); },
    getImageData(x, y, width, height) { return { width, height }; },
  };
  detector.worker = { isFallbackWorker: true, postMessage(data) { messages.push(data); } };
  const sample = () => detector.detectCaptions(video, 12.5, (h, v, strips) => results.push(strips));
  sample();
  assert.equal(draws.length, 2);
  assert.deepEqual(draws.map((args) => [args[2], args[4]]), [[0, 89], [631, 89]]);
  assert.equal(messages[0].frame.height, 178);
  video.currentTime = 5.1;
  sample();
  assert.equal(messages.length, 1);
  video.paused = true;
  sample();
  assert.equal(messages.length, 2);
  detector.receiveCaptions({ id: messages[0].id, strips: ['stale'] });
  detector.receiveCaptions({ id: messages[1].id, strips: ['paused'] });
  assert.deepEqual(results, [['paused']]);
});

test('a dark frame with subtitles still yields a mask at a locked crop', async () => {
  const image = frame({ margin: 256 });
  drawPattern(image, 96, 416, 470, 492);
  const { bar, subtitleStrips } = await run(image, { current: 12.5 });
  assert.equal(bar.percentage, undefined);
  assert.ok(subtitleStrips.some((s) => s.caption?.bottom));
  assert.ok(sampleStrips(image)[1].caption);
});

test('a seek while the worker is measuring cannot commit a crop the player never applied', async () => {
  const videoElem = { seeking: true };
  const detector = new BarDetection({
    videoElem,
    stats: {
      updateBarDetectionImage() {}, updateBarDetectionResult() {},
      addBarDetectionDuration() {}, updateBarDetectionInfo() {},
    },
  });
  const result = await run(frame());
  const samples = [];
  detector.canvas = { width: 512, height: 512 };
  detector.ctx = { drawImage() {} };
  detector.worker = {
    isFallbackWorker: true,
    postMessage({ id }) {
      detector.onWorkerMessageListener({ data: { ...result, id } });
    },
  };
  const measure = () => detector.idleHandler(++detector.runId, {}, false, 0, true, 0,
    false, 0, 1, false, 4, 20, 10, (h) => samples.push(h));
  await measure();
  assert.equal(detector.current.horizontal, undefined);
  assert.equal(detector.history.horizontal.length, 0);
  videoElem.seeking = false;
  await measure();
  assert.deepEqual(samples, [12.5]);
});
