import {
  appendErrorStack,
  requestIdleCallback,
  SafeOffscreenCanvas,
  wrapErrorHandler,
} from './generic';
import ErrorReporter from './errors/reporter';
import { workerFromCode } from './worker';

const workerCode = function () {
  class ImageHelper {
    imageData;
    channels = 4;

    get width() {
      return this.imageData?.width ?? 0;
    }

    get height() {
      return this.imageData?.height ?? 0;
    }

    getDataOffset(x, y) {
      return (y * this.width + x) * this.channels;
    }

    getPixel(x, y, data, dataOffset, alpha = true) {
      const returnValue = !data;
      if (returnValue) data = new Uint8Array(4);
      if (!dataOffset) dataOffset = 0;

      const offset = this.getDataOffset(x, y);
      const dataLength = this.imageData?.data?.length ?? 0;
      if (
        x < 0 ||
        y < 0 ||
        x >= this.width ||
        y >= this.height ||
        offset < 0 ||
        offset + 3 >= dataLength
      ) {
        data[dataOffset + 0] = 0;
        data[dataOffset + 1] = 0;
        data[dataOffset + 2] = 0;
        if (alpha) data[dataOffset + 3] = 0;
      } else {
        const pixels = this.imageData.data;
        data[dataOffset + 0] = pixels[offset];
        data[dataOffset + 1] = pixels[offset + 1];
        data[dataOffset + 2] = pixels[offset + 2];
        if (alpha) data[dataOffset + 3] = pixels[offset + 3];
      }

      if (returnValue) return data;
    }
  }

  let catchedWorkerCreationError = false;
  let canvas;
  let canvasIsCreatedInWorker = false;
  let captionCtx;
  let ctx;
  let globalRunId = 0;
  let globalXOffsetIndex = 0;
  const image = new ImageHelper();
  const scanlinesAmount = 11;
  const ignoreEdge = 2;
  const edgePointXRange = globalThis.BARDETECTION_EDGE_RANGE;

  const postError = (ex) => {
    if (!catchedWorkerCreationError) {
      catchedWorkerCreationError = true;
      this.postMessage({
        id: -1,
        error: ex,
      });
    }
  };

  function getLuma(color) {
    return 0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2];
  }

  function getChromaSpread(color) {
    return (
      Math.max(color[0], color[1], color[2]) -
      Math.min(color[0], color[1], color[2])
    );
  }

  function isDarkNeutral(color) {
    return (
      getLuma(color) <= 22 &&
      Math.max(color[0], color[1], color[2]) <= 26 &&
      getChromaSpread(color) <= 9
    );
  }

  function getL1Diff(a, b) {
    return (
      Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])
    );
  }

  function getBarTolerance(barColor) {
    const luma = getLuma(barColor);
    if (luma <= 24) {
      return { maxDiff: 10, l1: 20 };
    }
    if (luma <= 170) {
      return { maxDiff: 14, l1: 32 };
    }
    return { maxDiff: 22, l1: 54 };
  }

  function isBarPixel(r, g, b, barColor, tol) {
    const dr = Math.abs(r - barColor[0]);
    const dg = Math.abs(g - barColor[1]);
    const db = Math.abs(b - barColor[2]);
    return (
      Math.max(dr, dg, db) <= tol.maxDiff && dr + dg + db <= tol.l1
    );
  }

  function readAxisPixel(yAxis, along, pos, out) {
    if (yAxis === 'height') {
      image.getPixel(along, pos, out, 0, false);
    } else {
      image.getPixel(pos, along, out, 0, false);
    }
  }

  const estimatePixel = new Uint8Array(3);
  const sideSampleCount = 52 * 3;
  const sideSamplesA = new Uint8Array(sideSampleCount * 3);
  const sideSamplesB = new Uint8Array(sideSampleCount * 3);
  const combinedSamples = new Uint8Array(sideSampleCount * 2 * 3);
  const medianScratch = new Uint8Array(sideSampleCount * 2);
  const indexScratch = new Uint16Array(sideSampleCount * 2);
  const diffScratch = new Uint16Array(sideSampleCount * 2);

  function computeTrimmedMedianColor(samples, count) {
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < count; i++) {
        medianScratch[i] = samples[i * 3 + c];
      }
      const slice = medianScratch.subarray(0, count);
      slice.sort();
      indexScratch[c] = slice[Math.floor(count / 2)];
    }
    const medR = indexScratch[0];
    const medG = indexScratch[1];
    const medB = indexScratch[2];

    for (let i = 0; i < count; i++) {
      const off = i * 3;
      diffScratch[i] =
        Math.abs(samples[off] - medR) +
        Math.abs(samples[off + 1] - medG) +
        Math.abs(samples[off + 2] - medB);
      indexScratch[i] = i;
    }

    const indices = indexScratch.subarray(0, count);
    indices.sort((a, b) => diffScratch[a] - diffScratch[b]);

    const keepCount = Math.max(1, Math.floor(count * 0.5));
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let i = 0; i < keepCount; i++) {
      const off = indices[i] * 3;
      sumR += samples[off];
      sumG += samples[off + 1];
      sumB += samples[off + 2];
    }
    return [
      Math.round(sumR / keepCount),
      Math.round(sumG / keepCount),
      Math.round(sumB / keepCount),
    ];
  }

  function computeStripConsistency(samples, count, barColor, tol) {
    let matches = 0;
    for (let i = 0; i < count; i++) {
      const off = i * 3;
      if (
        isBarPixel(
          samples[off],
          samples[off + 1],
          samples[off + 2],
          barColor,
          tol
        )
      ) {
        matches++;
      }
    }
    return matches / count;
  }

  function estimateBarColor(yAxis, detectColored) {
    const maxY = image[yAxis];
    const maxX = image[yAxis === 'height' ? 'width' : 'height'];
    const linesK = [2, 4, 6];
    const samplesPerLine = 52;
    const marginX = Math.max(4, Math.floor(maxX * 0.04));
    const spanX = Math.max(1, maxX - 1 - 2 * marginX);

    let offsetA = 0;
    let offsetB = 0;
    for (let li = 0; li < linesK.length; li++) {
      const k = linesK[li];
      const posA = k;
      const posB = maxY - 1 - k;
      for (let s = 0; s < samplesPerLine; s++) {
        const along = Math.round(
          marginX + (s / (samplesPerLine - 1)) * spanX
        );
        readAxisPixel(yAxis, along, posA, estimatePixel);
        sideSamplesA[offsetA] = estimatePixel[0];
        sideSamplesA[offsetA + 1] = estimatePixel[1];
        sideSamplesA[offsetA + 2] = estimatePixel[2];
        combinedSamples[offsetA] = estimatePixel[0];
        combinedSamples[offsetA + 1] = estimatePixel[1];
        combinedSamples[offsetA + 2] = estimatePixel[2];
        offsetA += 3;

        readAxisPixel(yAxis, along, posB, estimatePixel);
        sideSamplesB[offsetB] = estimatePixel[0];
        sideSamplesB[offsetB + 1] = estimatePixel[1];
        sideSamplesB[offsetB + 2] = estimatePixel[2];
        const combOff = sideSampleCount * 3 + offsetB;
        combinedSamples[combOff] = estimatePixel[0];
        combinedSamples[combOff + 1] = estimatePixel[1];
        combinedSamples[combOff + 2] = estimatePixel[2];
        offsetB += 3;
      }
    }

    const sideAColor = computeTrimmedMedianColor(sideSamplesA, sideSampleCount);
    const sideBColor = computeTrimmedMedianColor(sideSamplesB, sideSampleCount);
    const barColor = computeTrimmedMedianColor(
      combinedSamples,
      sideSampleCount * 2
    );

    const tol = getBarTolerance(barColor);
    const sideAConsistency = computeStripConsistency(
      sideSamplesA,
      sideSampleCount,
      barColor,
      tol
    );
    const sideBConsistency = computeStripConsistency(
      sideSamplesB,
      sideSampleCount,
      barColor,
      tol
    );

    let valid = false;
    if (!detectColored) {
      valid =
        isDarkNeutral(sideAColor) &&
        isDarkNeutral(sideBColor) &&
        isDarkNeutral(barColor) &&
        sideAConsistency >= 0.6 &&
        sideBConsistency >= 0.6;
    } else {
      valid =
        getL1Diff(sideAColor, sideBColor) <= 30 &&
        sideAConsistency >= 0.6 &&
        sideBConsistency >= 0.6;
    }

    return {
      valid,
      barColor,
      sideAColor,
      sideBColor,
      sideAConsistency,
      sideBConsistency,
    };
  }

  const vitalityPixel = new Uint8Array(3);
  const vitalityDeltas = [];
  function hasActiveFrameContent(barColor) {
    const w = image.width;
    const h = image.height;
    const xStart = Math.floor(w * 0.2);
    const xEnd = Math.floor(w * 0.8);
    const yStart = Math.floor(h * 0.2);
    const yEnd = Math.floor(h * 0.8);
    const barLuma = getLuma(barColor);

    vitalityDeltas.length = 0;
    let activeCount = 0;
    let totalCount = 0;

    for (let y = yStart; y <= yEnd; y += 16) {
      for (let x = xStart; x <= xEnd; x += 16) {
        image.getPixel(x, y, vitalityPixel, 0, false);
        const r = vitalityPixel[0];
        const g = vitalityPixel[1];
        const b = vitalityPixel[2];
        const dr = Math.abs(r - barColor[0]);
        const dg = Math.abs(g - barColor[1]);
        const db = Math.abs(b - barColor[2]);
        const deltaMax = Math.max(dr, dg, db);
        const deltaL1 = dr + dg + db;
        if (deltaMax >= 18 || deltaL1 >= 36) {
          activeCount++;
        }
        const pixelLuma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        vitalityDeltas.push(Math.abs(pixelLuma - barLuma));
        totalCount++;
      }
    }

    if (!totalCount) return false;
    vitalityDeltas.sort((a, b) => a - b);
    const p90Index = Math.floor((vitalityDeltas.length - 1) * 0.9);
    const p90Delta = vitalityDeltas[p90Index];
    const activeRatio = activeCount / totalCount;

    return activeRatio >= 0.08 && p90Delta >= 20;
  }

  const profileSampleCount = 64;
  const profilePixel = new Uint8Array(3);
  const profileRingBar = [
    new Uint8Array(profileSampleCount),
    new Uint8Array(profileSampleCount),
    new Uint8Array(profileSampleCount),
    new Uint8Array(profileSampleCount),
  ];
  const profileRingDev = [
    new Uint8Array(profileSampleCount),
    new Uint8Array(profileSampleCount),
    new Uint8Array(profileSampleCount),
    new Uint8Array(profileSampleCount),
  ];
  const profileRingRGB = [
    new Uint8Array(profileSampleCount * 3),
    new Uint8Array(profileSampleCount * 3),
    new Uint8Array(profileSampleCount * 3),
    new Uint8Array(profileSampleCount * 3),
  ];

  function buildAxisProfile(yAxis, isSideB, barColor, tol, sampleX, scanLimit) {
    const maxY = image[yAxis];
    const maxX = image[yAxis === 'height' ? 'width' : 'height'];
    const wingLeft = (152 * maxX) / 512;
    const wingRight = (360 * maxX) / 512;
    const barRatio = new Float32Array(scanLimit + 1);
    const wingBarRatio = new Float32Array(scanLimit + 1);
    const edgeStep = new Float32Array(scanLimit + 1);
    const darkNeutral = new Uint8Array(scanLimit + 1);

    let wingTotal = 0;
    for (let i = 0; i < profileSampleCount; i++) {
      if (sampleX[i] < wingLeft || sampleX[i] > wingRight) {
        wingTotal++;
      }
    }

    for (let k = 0; k <= scanLimit; k++) {
      const pos = isSideB ? maxY - 1 - k : k;
      const ringIdx = k & 3;
      const barRow = profileRingBar[ringIdx];
      const devRow = profileRingDev[ringIdx];
      const rgbRow = profileRingRGB[ringIdx];
      let barMatches = 0;
      let wingMatches = 0;

      for (let i = 0; i < profileSampleCount; i++) {
        const along = sampleX[i];
        readAxisPixel(yAxis, along, pos, profilePixel);
        const r = profilePixel[0];
        const g = profilePixel[1];
        const b = profilePixel[2];
        const peak = Math.max(r, g, b);
        if (peak <= 38 && peak - Math.min(r, g, b) <= 8) darkNeutral[k]++;
        const rgbOff = i * 3;
        rgbRow[rgbOff] = r;
        rgbRow[rgbOff + 1] = g;
        rgbRow[rgbOff + 2] = b;

        const isBar = isBarPixel(r, g, b, barColor, tol) ? 1 : 0;
        barRow[i] = isBar;

        const dr = Math.abs(r - barColor[0]);
        const dg = Math.abs(g - barColor[1]);
        const db = Math.abs(b - barColor[2]);
        devRow[i] = dr + dg + db >= 24 || Math.max(dr, dg, db) >= 12 ? 1 : 0;

        if (isBar) {
          barMatches++;
          if (along < wingLeft || along > wingRight) {
            wingMatches++;
          }
        }
      }

      barRatio[k] = barMatches / profileSampleCount;
      wingBarRatio[k] = wingTotal > 0 ? wingMatches / wingTotal : barRatio[k];

      if (k >= 3) {
        const targetK = k - 1;
        const barPrev1 = profileRingBar[(targetK - 1) & 3];
        const barPrev2 = profileRingBar[(targetK - 2) & 3];
        const devCurr = profileRingDev[targetK & 3];
        const devNext = profileRingDev[(targetK + 1) & 3];
        const rgbPrev1 = profileRingRGB[(targetK - 1) & 3];
        const rgbPrev2 = profileRingRGB[(targetK - 2) & 3];
        const rgbCurr = profileRingRGB[targetK & 3];
        const rgbNext = profileRingRGB[(targetK + 1) & 3];
        let stepCount = 0;
        for (let i = 0; i < profileSampleCount; i++) {
          if ((barPrev1[i] || barPrev2[i]) && (devCurr[i] || devNext[i])) {
            const barRgb = barPrev1[i] ? rgbPrev1 : rgbPrev2;
            const picRgb = devCurr[i] ? rgbCurr : rgbNext;
            const off = i * 3;
            const jr = Math.abs(picRgb[off] - barRgb[off]);
            const jg = Math.abs(picRgb[off + 1] - barRgb[off + 1]);
            const jb = Math.abs(picRgb[off + 2] - barRgb[off + 2]);
            if (Math.max(jr, jg, jb) >= 12 || jr + jg + jb >= 24) {
              stepCount++;
            }
          }
        }
        edgeStep[targetK] = stepCount / profileSampleCount;
      }
    }

    return { barRatio, wingBarRatio, edgeStep, darkNeutral };
  }

  function detectSideBoundary(profile, maxDepth, maxY) {
    const { barRatio, wingBarRatio, edgeStep } = profile;
    const outerBarAvg = (barRatio[2] + barRatio[3] + barRatio[4]) / 3;
    const outerWingAvg =
      (wingBarRatio[2] + wingBarRatio[3] + wingBarRatio[4]) / 3;

    if (outerBarAvg < 0.65 && outerWingAvg < 0.8) {
      return {
        depth: 0,
        edgeStepScore: 1,
        outerBarAvg,
        rejected: false,
        ambiguous: false,
      };
    }

    let lastPureBarRow = 1;
    let nonPureStreak = 0;
    let firstPictureRow = -1;

    for (let k = ignoreEdge; k <= maxDepth; k++) {
      const br = barRatio[k];
      const wbr = wingBarRatio[k];
      if (br >= 0.92) {
        lastPureBarRow = k;
        nonPureStreak = 0;
      } else if (br >= 0.72 || (wbr >= 0.88 && br >= 0.42)) {
        nonPureStreak++;
        if (nonPureStreak > 32) {
          firstPictureRow = lastPureBarRow + 1;
          break;
        }
      } else {
        firstPictureRow = k;
        break;
      }
    }

    if (firstPictureRow === -1) {
      return {
        depth: 0,
        edgeStepScore: 0,
        outerBarAvg,
        rejected: true,
        ambiguous: outerBarAvg >= 0.5,
      };
    }

    const searchLo = Math.max(ignoreEdge, lastPureBarRow + 1);
    const searchHi = Math.min(maxDepth + 2, firstPictureRow + 2);
    let edgeK = -1;
    let bestStep = -1;

    for (let k = searchLo; k <= searchHi; k++) {
      if (
        barRatio[k - 1] >= 0.85 &&
        (barRatio[k] < 0.8 || barRatio[k + 1] < 0.75)
      ) {
        if (edgeStep[k] > bestStep) {
          bestStep = edgeStep[k];
          edgeK = k;
        }
      }
    }

    if (edgeK === -1) {
      for (let k = searchLo; k <= searchHi; k++) {
        if (
          wingBarRatio[k - 1] >= 0.85 &&
          (barRatio[k] < 0.8 || barRatio[k + 1] < 0.75)
        ) {
          if (edgeStep[k] > bestStep) {
            bestStep = edgeStep[k];
            edgeK = k;
          }
        }
      }
    }

    if (edgeK === -1) {
      edgeK = firstPictureRow;
      bestStep = edgeStep[edgeK];
    }

    if (edgeK <= ignoreEdge) {
      return {
        depth: 0,
        edgeStepScore: 1,
        outerBarAvg,
        rejected: false,
        ambiguous: false,
      };
    }

    const localMaxStep = Math.max(
      edgeStep[edgeK - 1],
      edgeStep[edgeK],
      edgeStep[edgeK + 1]
    );

    if (edgeK > 4) {
      // 1. Edge coherence & fallback for low-contrast interior transitions
      const intEnd14 = Math.min(edgeK + 14, Math.floor(maxY / 2));
      let intSum14 = 0;
      let intCount14 = 0;
      for (let k = edgeK + 2; k <= intEnd14; k++) {
        intSum14 += barRatio[k];
        intCount14++;
      }
      const intAvg14 = intCount14 > 0 ? intSum14 / intCount14 : 1;
      const ratioDrop =
        Math.max(barRatio[edgeK - 2], barRatio[edgeK - 1]) -
        Math.min(barRatio[edgeK + 1], barRatio[edgeK + 2]);
      const edgeCoherent =
        localMaxStep >= 0.35 ||
        (localMaxStep >= 0.25 && intAvg14 < 0.5 && ratioDrop >= 0.35);

      if (!edgeCoherent) {
        return {
          depth: 0,
          edgeStepScore: localMaxStep,
          outerBarAvg,
          rejected: true,
          ambiguous: outerBarAvg >= 0.5,
        };
      }

      // 2. Interior content check
      const intEnd24 = Math.min(edgeK + 24, Math.floor(maxY / 2));
      let intSum24 = 0;
      let intCount24 = 0;
      for (let k = edgeK + 2; k <= intEnd24; k++) {
        intSum24 += barRatio[k];
        intCount24++;
      }
      const intAvg24 = intCount24 > 0 ? intSum24 / intCount24 : 1;
      if (intAvg24 >= 0.75) {
        return {
          depth: 0,
          edgeStepScore: localMaxStep,
          outerBarAvg,
          rejected: true,
          ambiguous: outerBarAvg >= 0.5,
        };
      }

      // 3. Pre-edge purity check
      const preEnd = edgeK - 2;
      if (preEnd >= 2) {
        let compatRows = 0;
        const wingVals = [];
        for (let k = 2; k <= preEnd; k++) {
          const br = barRatio[k];
          const wbr = wingBarRatio[k];
          if (br >= 0.72 || (wbr >= 0.88 && br >= 0.42)) {
            compatRows++;
          }
          wingVals.push(wbr);
        }
        wingVals.sort((a, b) => a - b);
        const medianWing = wingVals[Math.floor(wingVals.length / 2)];
        const compatRatio = compatRows / (preEnd - 1);
        if (compatRatio < 0.9 || medianWing < 0.9) {
          return {
            depth: 0,
            edgeStepScore: localMaxStep,
            outerBarAvg,
            rejected: true,
            ambiguous: outerBarAvg >= 0.5,
          };
        }
      }
    }

    return {
      depth: edgeK,
      edgeStepScore: Math.max(localMaxStep, bestStep),
      outerBarAvg,
      rejected: false,
      ambiguous: false,
    };
  }

  const scanlinePixel = new Uint8Array(3);
  function buildScanlineEdges(
    linesX,
    yAxis,
    isSideB,
    edgeK,
    barColor,
    tol,
    maxY,
    maxDepth
  ) {
    const edges = [];
    if (edgeK <= 0) {
      for (let i = 0; i < linesX.length; i++) {
        edges.push({
          xIndex: linesX[i],
          yIndex: 0,
          certainty: 1,
          deviates: true,
        });
      }
      return edges;
    }

    const range = Math.max(
      1,
      Math.min(4, Math.floor((edgePointXRange || 32) / 8))
    );
    const searchLo = Math.max(ignoreEdge, edgeK - 3);
    const searchHi = Math.min(maxDepth + 2, edgeK + 3);

    for (let i = 0; i < linesX.length; i++) {
      const x = linesX[i];
      let localEdge = -1;

      for (let k = searchLo; k <= searchHi; k++) {
        const prevPos = isSideB ? maxY - 1 - (k - 1) : k - 1;
        const currPos = isSideB ? maxY - 1 - k : k;
        readAxisPixel(yAxis, x, prevPos, scanlinePixel);
        const prevIsBar = isBarPixel(
          scanlinePixel[0],
          scanlinePixel[1],
          scanlinePixel[2],
          barColor,
          tol
        );
        readAxisPixel(yAxis, x, currPos, scanlinePixel);
        const currIsBar = isBarPixel(
          scanlinePixel[0],
          scanlinePixel[1],
          scanlinePixel[2],
          barColor,
          tol
        );
        if (prevIsBar && !currIsBar) {
          localEdge = k;
          break;
        }
      }

      if (localEdge === -1) {
        edges.push({
          xIndex: x,
          yIndex: isSideB ? edgeK + 1 : edgeK,
          certainty: 0.2,
          deviates: true,
        });
        continue;
      }

      let matches = 0;
      let total = 0;
      for (let dx = -range; dx <= range; dx += 2) {
        const sx = x + dx;
        for (let dk = -2; dk <= 2; dk++) {
          const k = localEdge + dk;
          if (k < 0 || k >= maxY) continue;
          const pos = isSideB ? maxY - 1 - k : k;
          readAxisPixel(yAxis, sx, pos, scanlinePixel);
          const isBar = isBarPixel(
            scanlinePixel[0],
            scanlinePixel[1],
            scanlinePixel[2],
            barColor,
            tol
          );
          if ((dk < 0 && isBar) || (dk >= 0 && !isBar)) {
            matches++;
          }
          total++;
        }
      }
      const certainty =
        total > 0 ? Math.min(1, Math.max(0, matches / total)) : 0.5;
      const deviates = Math.abs(localEdge - edgeK) > 3 || certainty < 0.45;
      edges.push({
        xIndex: x,
        yIndex: isSideB ? localEdge + 1 : localEdge,
        certainty,
        deviates,
      });
    }

    return edges;
  }

  function makeRejectedEdges(linesX, certainty = 0) {
    const edges = [];
    for (let i = 0; i < linesX.length; i++) {
      edges.push({
        xIndex: linesX[i],
        yIndex: 0,
        certainty,
        deviates: true,
      });
    }
    return edges;
  }

  // Some decoders expose zero-filled YUV padding as a thin saturated green
  // strip. Require a nearly full-length run from the very outside in.
  // Keep the four sides independent, even when there are no black bars.
  function greenPadding(frame) {
    const { width, height, data } = frame;
    const scan = (vertical, end) => {
      const size = vertical ? width : height;
      const span = vertical ? height : width;
      const limit = Math.floor(size * 0.018);
      for (let k = 0; k <= limit; k++) {
        const pos = end ? size - 1 - k : k;
        let matches = 0;
        for (let j = 0; j < 64; j++) {
          const along = Math.floor(((j + 0.5) * span) / 64);
          const i = (vertical ? along * width + pos : pos * width + along) * 4;
          // Missing chroma can leave the underlying luma intact. Green
          // varies with the scene while red and blue remain pinned to zero.
          if (data[i] <= 14 && data[i + 2] <= 14 && data[i + 1] >= 75) matches++;
        }
        if (matches < 61) {
          // Require an abrupt end. Allow half a probe pixel for resampling.
          return k && matches < 16 ? (k + 0.5) / size : 0;
        }
      }
      return 0;
    };
    return [scan(false, false), scan(true, true), scan(false, true), scan(true, false)];
  }

  // The frame is either the 512px bar probe or just the two packed strips.
  // Coordinates in the returned mask always refer to the full decoded frame.
  function inspectBorder(frame, depth, end, barColor, fullHeight = frame.height) {
    const { data, width, height } = frame;
    const [r, g, b] = barColor;
    const offset = (x, k) => ((end ? height - 1 - k : k) * width + x) * 4;
    const ink = (i) => Math.max(data[i] - r, data[i + 1] - g, data[i + 2] - b);
    const minPixels = Math.max(2, Math.round(width * 0.002));
    const bands = [];
    let band;
    // Group adjacent ink rows before looking at horizontal extent. A logo,
    // codec ringing or a stray bright dot must not enlarge the text box.
    for (let k = 0; k < depth; k++) {
      let lit = 0;
      for (let i = offset(0, k), stop = i + width * 4; i < stop; i += 4) {
        if (ink(i) >= 32) lit++;
      }
      if (lit < minPixels || lit > width * 0.85) continue;
      if (!band || k - band.far > 2) {
        band = { near: k, far: k };
        bands.push(band);
      }
      band.far = k;
    }

    const lines = [];
    const gap = Math.round(width * 0.055);
    for (const { near, far } of bands) {
      const h = far - near + 1;
      if (h < Math.max(3, fullHeight * 0.006)) continue;
      const groups = [];
      let group;
      for (let x = 0; x < width; x++) {
        let count = 0, bright = 0;
        for (let k = near; k <= far; k++) {
          const value = ink(offset(x, k));
          if (value >= 32) count++;
          if (value >= 54) bright++;
        }
        if (!count) continue;
        if (!group || x - group.hi > gap) {
          group = { lo: x, hi: x, count: 0, bright: 0 };
          groups.push(group);
        }
        group.hi = x;
        group.count += count;
        group.bright += bright;
      }
      // Widely separated labels and dividers along the top are chapter
      // navigation, not a centered line. Ignore its moving grey progress fill.
      if (!end) {
        const middle = (near + far) >> 1;
        const track = ink(offset(0, middle));
        if (groups.length >= 3 || (track >= 22 && track <= 40)) continue;
      }
      for (const { lo, hi, count, bright } of groups) {
        const w = hi - lo + 1;
        const center = (lo + hi + 1) / (2 * width);
        const density = count / (w * h);
        if (
          center < 0.29 || center > 0.71 ||
          w < Math.max(3, h * 0.32) || w > width * 0.96 ||
          bright < Math.max(6, count * 0.18) ||
          density < 0.035 || density > 0.88
        ) continue;
        // A line touching the picture may straddle the cut. Never extract
        // just the bottom half or silently treat it as an empty strip.
        if (far >= depth - 1 || h > depth * 0.94) return { protectedContent: true };
        lines.push({ near, far, lo, hi });
      }
    }
    if (!lines.length) return {};

    const lo = Math.min(...lines.map((line) => line.lo));
    const hi = Math.max(...lines.map((line) => line.hi));
    const near = lines[0].near;
    const far = lines[lines.length - 1].far;
    const w = hi - lo + 1, h = far - near + 1;
    const pixels = new Uint8ClampedArray(w * h * 4);
    for (const line of lines) {
      for (let k = line.near; k <= line.far; k++) {
        for (let x = line.lo; x <= line.hi; x++) {
          const i = offset(x, k);
          const alpha = ink(i);
          if (alpha < 24) continue;
          const dst = ((end ? far - k : k - near) * w + x - lo) * 4;
          pixels[dst] = ((data[i] - r) * 255) / alpha;
          pixels[dst + 1] = ((data[i + 1] - g) * 255) / alpha;
          pixels[dst + 2] = ((data[i + 2] - b) * 255) / alpha;
          pixels[dst + 3] = alpha;
        }
      }
    }
    return {
      caption: {
        x: lo / width,
        y: (end ? fullHeight - 1 - far : near) / fullHeight,
        w, h, width, height: fullHeight, pixels, bottom: end,
      },
    };
  }

  // Subtitles and chapter indicators sit *between* clean rows of matte.
  // Ignore those isolated runs for geometry only. Still require the usual
  // coherent transition into a picture and matching opposite boundary.
  function excludeOverlays(profile, end, color, maxDepth) {
    const { barRatio, wingBarRatio, darkNeutral } = profile;
    let start = 0;
    for (let k = 3; k < maxDepth - 2; k++) {
      if (!start) {
        if (barRatio[k] < 0.96 && barRatio[k - 1] >= 0.96) start = k;
        continue;
      }
      if (k - start > image.height * 0.085) break;
      if (Math.min(barRatio[k], barRatio[k + 1], barRatio[k + 2]) < 0.96) continue;
      if (k - start >= 3) {
        // A chapter progress bar can span almost the entire upper matte.
        const chapter = !end && darkNeutral.subarray(start, k).every(
          (count) => count >= profileSampleCount * 0.65
        );
        if (!chapter) {
          const { caption } = inspectBorder(image.imageData, k + 2, end, color);
          if (!caption) break;
          const lastInk = Math.round((end ? 1 - caption.y : caption.y + caption.h / image.height) * image.height);
          if (lastInk < k - 2) break;
        }
        barRatio.fill(1, start, k);
        wingBarRatio.fill(1, start, k);
      }
      start = 0;
    }
  }

  const workerDetectBarSizeLinesX = new Uint16Array(scanlinesAmount);
  const profileSampleX = new Uint16Array(profileSampleCount);

  try {
    const workerDetectBarSize = (
      id,
      xLength,
      yAxis,
      scale,
      detectColored,
      offsetPercentage,
      currentPercentage,
      allowedAnomaliesPercentage,
      allowedUnevenBarsPercentage,
      xOffset
    ) => {
      if (id !== globalRunId) return undefined;

      const maxX = canvas[xLength];
      const maxY = image[yAxis];
      const partSizeBorderMultiplier =
        -0.1 + (2 * allowedAnomaliesPercentage) / 100;
      const partSize = Math.floor(
        maxX / (scanlinesAmount + partSizeBorderMultiplier * 2)
      );
      const linesX = workerDetectBarSizeLinesX;
      let linesXIndex = 0;
      for (
        let index =
          Math.ceil(partSize / 2) - 1 + partSizeBorderMultiplier * partSize;
        index < maxX - partSizeBorderMultiplier * partSize &&
        linesXIndex < scanlinesAmount;
        index += partSize
      ) {
        const xIndex = Math.min(
          Math.max(
            0,
            Math.round(
              index + Math.round(xOffset * (partSize / 2) - partSize / 4)
            )
          ),
          maxX - 1
        );
        linesX[linesXIndex] = xIndex;
        linesXIndex++;
      }

      const colorInfo = estimateBarColor(yAxis, detectColored);
      const color = colorInfo.barColor;

      if (!colorInfo.valid) {
        return {
          percentage: 0,
          certainty: 1,
          topEdges: makeRejectedEdges(linesX, 1),
          bottomEdges: makeRejectedEdges(linesX, 1),
          color,
        };
      }

      if (!hasActiveFrameContent(color)) {
        return {
          percentage: undefined,
          certainty: 0,
          isDarkFrame: true,
          topEdges: makeRejectedEdges(linesX, 0),
          bottomEdges: makeRejectedEdges(linesX, 0),
          color,
        };
      }

      const tol = getBarTolerance(color);
      const maxDepth = Math.floor(maxY * 0.4);
      const scanLimit = Math.min(Math.floor(maxY / 2), maxDepth + 26);

      const xMin = Math.min(16, Math.floor(maxX * 0.03));
      const xMax = Math.max(xMin + 1, maxX - xMin);
      for (let i = 0; i < profileSampleCount; i++) {
        profileSampleX[i] = Math.round(
          xMin + (i / (profileSampleCount - 1)) * (xMax - xMin)
        );
      }

      const profileA = buildAxisProfile(
        yAxis,
        false,
        color,
        tol,
        profileSampleX,
        scanLimit
      );
      const profileB = buildAxisProfile(
        yAxis,
        true,
        color,
        tol,
        profileSampleX,
        scanLimit
      );

      if (yAxis === 'height') {
        excludeOverlays(profileA, false, color, maxDepth);
        excludeOverlays(profileB, true, color, maxDepth);
      }
      const sideA = detectSideBoundary(profileA, maxDepth, maxY);
      const sideB = detectSideBoundary(profileB, maxDepth, maxY);

      if (sideA.rejected || sideB.rejected) {
        const nonBarOuter =
          sideA.outerBarAvg < 0.5 || sideB.outerBarAvg < 0.5;
        return {
          percentage: nonBarOuter ? 0 : undefined,
          certainty: nonBarOuter ? 0.9 : 0,
          topEdges: makeRejectedEdges(linesX, nonBarOuter ? 0.9 : 0),
          bottomEdges: makeRejectedEdges(linesX, nonBarOuter ? 0.9 : 0),
          color,
        };
      }

      const topEdge = sideA.depth;
      const bottomEdge = sideB.depth;

      // Reject extreme one-sided bars
      if (
        (topEdge < 4 && bottomEdge > 10) ||
        (bottomEdge < 4 && topEdge > 10)
      ) {
        const shallowSide = topEdge < 4 ? sideA : sideB;
        const activeNonBar = shallowSide.outerBarAvg < 0.5;
        return {
          percentage: activeNonBar ? 0 : undefined,
          certainty: activeNonBar ? 0.9 : 0,
          topEdges: makeRejectedEdges(linesX, activeNonBar ? 0.9 : 0),
          bottomEdges: makeRejectedEdges(linesX, activeNonBar ? 0.9 : 0),
          color,
        };
      }

      const diff = Math.abs(topEdge - bottomEdge);
      const baseMaxDiff = Math.max(
        3,
        maxY * (0.012 + allowedUnevenBarsPercentage * 0.001) * scale
      );
      const maxDiff =
        topEdge < maxY * 0.015 || bottomEdge < maxY * 0.015
          ? Math.max(2, maxY * 0.01)
          : baseMaxDiff;

      if (diff > maxDiff) {
        const nonBarOuter =
          sideA.outerBarAvg < 0.5 || sideB.outerBarAvg < 0.5;
        return {
          percentage: nonBarOuter ? 0 : undefined,
          certainty: nonBarOuter ? 0.9 : 0,
          topEdges: makeRejectedEdges(linesX, nonBarOuter ? 0.9 : 0),
          bottomEdges: makeRejectedEdges(linesX, nonBarOuter ? 0.9 : 0),
          color,
        };
      }

      const topEdges = buildScanlineEdges(
        linesX,
        yAxis,
        false,
        topEdge,
        color,
        tol,
        maxY,
        maxDepth
      );
      const bottomEdges = buildScanlineEdges(
        linesX,
        yAxis,
        true,
        bottomEdge,
        color,
        tol,
        maxY,
        maxDepth
      );

      const size = Math.min(topEdge, bottomEdge);
      let percentage =
        size <= 0
          ? 0
          : Math.round((size / maxY) * 10000) / 100 + offsetPercentage;
      percentage = Math.max(
        0,
        Math.min(38, Math.round(percentage * 100) / 100)
      );

      let certainty = 1;
      if (size > 0) {
        const validTop = topEdges.filter((e) => !e.deviates).length;
        const validBottom = bottomEdges.filter((e) => !e.deviates).length;
        const scanAgreement =
          (validTop + validBottom) / (linesX.length * 2);
        const stepConfidence = Math.min(
          1,
          Math.min(sideA.edgeStepScore, sideB.edgeStepScore) / 0.5
        );
        const symmetryConfidence = Math.max(
          0,
          1 - diff / (maxDiff * 1.5)
        );
        certainty = Math.max(
          0,
          Math.min(
            1,
            Math.round(
              (0.45 * stepConfidence +
                0.35 * scanAgreement +
                0.2 * symmetryConfidence) *
                100
            ) / 100
          )
        );
      }

      return {
        percentage,
        certainty,
        topEdges,
        bottomEdges,
        color,
      };
    };

    const createContext = () => {
      ctx = canvas.getContext('2d', {
        desynchronized: true,
        willReadFrequently: true,
      });
      ctx.imageSmoothingEnabled = false;
    };

    const createCanvas = (width, height) => {
      canvas = new OffscreenCanvas(width, height);
      canvas.addEventListener('contextlost', () => {
        try {
          canvas.width = 1;
          canvas.height = 1;
        } catch (ex) {
          postError(ex);
        }
      });
      canvas.addEventListener('contextrestored', () => {
        try {
          canvas.width = 1;
          canvas.height = 1;
        } catch (ex) {
          postError(ex);
        }
      });

      canvasIsCreatedInWorker = true;
      createContext();
    };

    this.onmessage = (e) => {
      if (e.data === false) {
        this.postMessage(false);
        return;
      }

      const id = e.data.id;
      if (e.data.type === 'captions') {
        const { bitmap, frame, depth, fullHeight, color } = e.data;
        try {
          let pixels = frame;
          if (bitmap) {
            if (captionCtx?.canvas.width !== bitmap.width ||
                captionCtx?.canvas.height !== bitmap.height) {
              captionCtx = new OffscreenCanvas(bitmap.width, bitmap.height)
                .getContext('2d', { willReadFrequently: true });
            }
            captionCtx.drawImage(bitmap, 0, 0);
            pixels = captionCtx.getImageData(0, 0, bitmap.width, bitmap.height);
          }
          const strips = [false, true].map((end) =>
            inspectBorder(pixels, depth, end, color, fullHeight)
          );
          const buffers = strips.filter((s) => s.caption).map((s) => s.caption.pixels.buffer);
          this.postMessage({ type: 'captions', id, strips }, buffers);
        } catch (error) {
          this.postMessage({ type: 'captions', id, error });
        } finally {
          bitmap?.close();
        }
        return;
      }
      globalRunId = id;

      try {
        if (e.data.type === 'cancellation') {
          globalXOffsetIndex = 0;
          return;
        }
        if (e.data.type === 'clear') {
          captionCtx = undefined;
          globalXOffsetIndex = 0;
          if (
            canvas &&
            canvasIsCreatedInWorker &&
            canvas.width !== 1 &&
            canvas.height !== 1
          )
            createCanvas(1, 1);
          return;
        }

        const {
          detectColored,
          detectHorizontal,
          detectVertical,
          offsetPercentage,
          currentHorizontalPercentage,
          currentVerticalPercentage,
          allowedAnomaliesPercentage,
          allowedUnevenBarsPercentage,
          canvasInfo,
          xOffsetSize,
        } = e.data;

        if (canvasInfo.bitmap) {
          const bitmap = canvasInfo.bitmap;
          if (!canvas) {
            createCanvas(512, 512);
          } else if (canvas.width !== 512 || canvas.height !== 512) {
            canvas.width = 512;
            canvas.height = 512;
            createContext();
          }
          ctx.drawImage(bitmap, 0, 0, 512, 512);
          bitmap.close();
        } else {
          canvas = canvasInfo.canvas;
          canvasIsCreatedInWorker = false;
          ctx = canvasInfo.ctx;
        }

        image.imageData = ctx.getImageData(0, 0, 512, 512);

        globalXOffsetIndex++;
        if (globalXOffsetIndex >= xOffsetSize) globalXOffsetIndex = 0;
        const xOffset =
          xOffsetSize === 1
            ? 0.5
            : xOffsetSize === 2
            ? globalXOffsetIndex
            : (Math.ceil(globalXOffsetIndex / 2) + (globalXOffsetIndex % 2)) /
              (xOffsetSize - 1);

        const horizontalBarSizeInfo = detectHorizontal
          ? workerDetectBarSize(
              id,
              'width',
              'height',
              1,
              detectColored,
              offsetPercentage,
              currentHorizontalPercentage,
              allowedAnomaliesPercentage,
              allowedUnevenBarsPercentage,
              xOffset
            )
          : undefined;
        const verticalBarSizeInfo = detectVertical
          ? workerDetectBarSize(
              id,
              'height',
              'width',
              1,
              detectColored,
              offsetPercentage,
              currentVerticalPercentage,
              allowedAnomaliesPercentage,
              allowedUnevenBarsPercentage,
              xOffset
            )
          : undefined;
        if (id !== globalRunId) {
          return;
        }

        // The first crop needs a mask immediately. Once locked, the fast
        // strip pass tracks subtitles even when a dark frame has no edges.
        const subtitleStrips = [];
        const depth = Math.floor(
          ((horizontalBarSizeInfo?.percentage || currentHorizontalPercentage || 0) *
            image.height) / 100
        );
        if (depth >= 7 && horizontalBarSizeInfo &&
            horizontalBarSizeInfo.percentage !== currentHorizontalPercentage) {
          for (const end of [false, true]) {
            subtitleStrips.push(inspectBorder(
              image.imageData, depth - 1, end, horizontalBarSizeInfo.color
            ));
          }
        }

        ctx.clearRect(0, 0, canvas.width, canvas.height);
        this.postMessage({
          id,
          greenEdges: greenPadding(image.imageData),
          horizontalBarSizeInfo,
          verticalBarSizeInfo,
          subtitleStrips,
        });
      } catch (ex) {
        if (id === globalRunId) {
          ctx?.clearRect?.(0, 0, canvas?.width ?? 0, canvas?.height ?? 0);
        }
        this.postMessage({
          id,
          error: ex,
        });
      }
    };
  } catch (ex) {
    postError(ex);
  }
};

export default class BarDetection {
  worker;
  runId = 0;
  canvas;
  ctx;
  catchedDetectBarSizeError = false;
  changes = [];
  history = {
    horizontal: [],
    vertical: [],
  };
  current = {
    horizontal: undefined,
    vertical: undefined,
  };

  constructor(ambientlight) {
    this.ambientlight = ambientlight;
  }

  reset = () => {
    this.clear();

    this.history = {
      horizontal: [],
      vertical: [],
    };
    this.current = {
      horizontal: undefined,
      vertical: undefined,
    };
    this.changes = [];
    this.captionCanvas = undefined;
    this.captionContext = undefined;
  };

  clear = () => {
    this.clearCaptions();
    this.runId++; // invalidate current worker processes
    if (this.worker) {
      this.worker.postMessage({
        id: this.runId,
        type: 'clear',
      });
    }

    this.running = false;
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = undefined;
    }
  };

  cancel = () => {
    this.clearCaptions();
    this.runId++; // invalidate current worker processes
    if (this.worker) {
      this.worker.postMessage({
        id: this.runId,
        type: 'cancellation',
      });
    }

    this.running = false;
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = undefined;
    }
  };

  captionId = 0;

  clearCaptions() {
    this.pendingCaption = undefined;
    this.lastCaptionTime = undefined;
  }

  // Sample only the two strips of the decoded video. This is deliberately
  // independent of the 800-1200ms geometry throttle and the blurred projector.
  detectCaptions(video, percentage, callback) {
    if (!this.worker || !percentage || !video.videoWidth || !video.videoHeight ||
        video.seeking || video.readyState < 2) return;
    const time = video.currentTime;
    // A final paused frame supersedes in-flight results from playback.
    if (this.pendingCaption && (!video.paused || this.pendingCaption.time === time)) return;
    if (time === this.lastCaptionTime ||
        (!video.paused && Math.abs(time - this.lastCaptionTime) < 0.075)) return;

    const scale = Math.min(1, 1440 / video.videoWidth, 900 / video.videoHeight);
    const width = Math.round(video.videoWidth * scale);
    const fullHeight = Math.round(video.videoHeight * scale);
    // Stay just inside the cut to avoid a row of resampled picture pixels.
    const depth = Math.floor(fullHeight * percentage / 100) - 1;
    if (depth < 4) return;
    if (this.captionCanvas?.width !== width || this.captionCanvas.height !== depth * 2) {
      this.captionCanvas = new SafeOffscreenCanvas(width, depth * 2);
      this.captionContext = this.captionCanvas.getContext('2d', {
        willReadFrequently: !!this.worker.isFallbackWorker,
      });
    }
    const ctx = this.captionContext;
    const srcDepth = depth * video.videoHeight / fullHeight;
    ctx.drawImage(video, 0, 0, video.videoWidth, srcDepth, 0, 0, width, depth);
    ctx.drawImage(video, 0, video.videoHeight - srcDepth, video.videoWidth, srcDepth,
      0, depth, width, depth);
    const bitmap = this.worker.isFallbackWorker
      ? undefined
      : this.captionCanvas.transferToImageBitmap?.();
    const frame = bitmap ? undefined : ctx.getImageData(0, 0, width, depth * 2);
    const id = ++this.captionId;
    this.lastCaptionTime = time;
    this.pendingCaption = { id, callback, video, time };
    try {
      this.worker.postMessage({
        type: 'captions', id, bitmap, frame, depth, fullHeight,
        color: this.current.horizontal?.color ?? [0, 0, 0],
      }, bitmap ? [bitmap] : undefined);
    } catch (error) {
      this.clearCaptions();
      bitmap?.close();
      throw error;
    }
  }

  receiveCaptions({ id, strips, error }) {
    const pending = this.pendingCaption;
    if (!pending || id !== pending.id) return;
    this.pendingCaption = undefined;
    if (error) {
      ErrorReporter.captureException(error);
      return;
    }
    if (pending.video.seeking || Math.abs(pending.video.currentTime - pending.time) > 0.3) return;
    pending.callback(undefined, undefined, strips);
  }

  detect = async (
    buffer,
    detectColored,
    offsetPercentage,
    detectHorizontal,
    currentHorizontalPercentage,
    detectVertical,
    currentVerticalPercentage,
    ratio,
    allowedToTransfer,
    averageHistorySize,
    allowedAnomaliesPercentage,
    allowedUnevenBarsPercentage,
    callback
  ) => {
    if (this.running) {
      return;
    }

    this.runId++;
    const runId = this.runId;
    this.running = true;

    if (!this.worker) {
      this.worker = await workerFromCode(workerCode);
      const stack = new Error().stack;
      this.worker.onmessage = (e) => {
        if (e.data.type === 'captions') return this.receiveCaptions(e.data);
        if (this.onWorkerMessageListener) {
          return this.onWorkerMessageListener(e);
        }
        if (e.data.id !== -1) {
          // console.warn('Ignoring old bar detection message:', e.data)
          return;
        }
        if (e.data.error) {
          appendErrorStack(stack, e.data.error);
          ErrorReporter.captureException(e.data.error);
        }
      };
      this.worker.onerror = (err) => {
        this.clearCaptions();
        if (!(err instanceof Error)) {
          const details = err;
          err = new Error(
            `bar-detection-worker.js: ${err.message ?? 'Unknown error'}`
          );
          err.details = details;
        }

        if (this.onWorkerRejectListener) {
          return this.onWorkerRejectListener(err);
        }
        ErrorReporter.captureException(err);
      };
    }

    // Ignore previous percentages in cases: new video src, seeked or setting changed
    if (this.history.horizontal.length === 0)
      currentHorizontalPercentage = undefined;
    if (this.history.vertical.length === 0)
      currentVerticalPercentage = undefined;

    requestIdleCallback(
      async function detectIdleCallback() {
        await this.idleHandler(
          runId,
          buffer,
          detectColored,
          offsetPercentage,
          detectHorizontal,
          currentHorizontalPercentage,
          detectVertical,
          currentVerticalPercentage,
          ratio,
          allowedToTransfer,
          averageHistorySize,
          allowedAnomaliesPercentage,
          allowedUnevenBarsPercentage,
          callback
        );
      }.bind(this),
      { timeout: 1 },
      true
    );
  };

  maxDivergencePercentage = 0.75;
  groupByPercentage = 0.5;
  averagePercentage(
    barSizeInfo = {},
    currentInfo = {},
    minPercentage,
    history,
    averageHistorySize
  ) {
    const { percentage, color, certainty, isDarkFrame } = barSizeInfo;
    const { percentage: currentPercentage } = currentInfo;

    if (percentage === undefined || isDarkFrame) {
      if (!history.length && !currentPercentage) {
        return 0;
      }
      return;
    }

    const detectedPercentage = percentage;
    const safeCertainty = certainty ?? 1;
    const safeHistorySize = Math.max(1, averageHistorySize || 1);

    history.push({
      percentage: detectedPercentage,
      certainty: safeCertainty,
      color,
    });
    if (history.length > safeHistorySize) {
      history.splice(0, history.length - safeHistorySize);
    }

    const finalize = (value) => {
      const rounded = Math.round(value * 100) / 100;
      const result = rounded < minPercentage ? 0 : rounded;
      if (
        currentPercentage > 0 &&
        result > 0 &&
        Math.abs(result - currentPercentage) < 0.6
      ) {
        return;
      }
      return result;
    };

    // Fast 2-frame un-crop
    if (currentPercentage > 0 && history.length >= 2) {
      const prev = history[history.length - 2];
      const curr = history[history.length - 1];
      const wPrev = prev.certainty ?? 1;
      const wCurr = curr.certainty ?? 1;
      if (
        wPrev >= 0.8 &&
        wCurr >= 0.8 &&
        Math.abs(prev.percentage - curr.percentage) <= 0.5 &&
        ((prev.percentage <= currentPercentage - 1.5 &&
          curr.percentage <= currentPercentage - 1.5) ||
          (prev.percentage < minPercentage &&
            curr.percentage < minPercentage))
      ) {
        const fastAvg =
          (prev.percentage * wPrev + curr.percentage * wCurr) / (wPrev + wCurr);
        return finalize(fastAvg);
      }
    }

    // Cluster history within groupByPercentage (0.5%) weighted by certainty
    let bestCluster = null;
    for (let i = 0; i < history.length; i++) {
      const center = history[i].percentage;
      let weight = 0;
      let count = 0;
      let weightedSum = 0;
      for (let j = 0; j < history.length; j++) {
        const entry = history[j];
        if (Math.abs(entry.percentage - center) <= this.groupByPercentage) {
          const w = entry.certainty ?? 1;
          weight += w;
          weightedSum += entry.percentage * w;
          count++;
        }
      }
      const weightedAvg = weight > 0 ? weightedSum / weight : center;
      if (
        !bestCluster ||
        weight > bestCluster.weight + 1e-9 ||
        (Math.abs(weight - bestCluster.weight) <= 1e-9 &&
          (count > bestCluster.count ||
            (count === bestCluster.count &&
              weightedAvg < bestCluster.weightedAvg)))
      ) {
        bestCluster = { weight, count, weightedAvg };
      }
    }

    if (currentPercentage === undefined) {
      return finalize(bestCluster.weightedAvg);
    }

    if (Math.abs(bestCluster.weightedAvg - currentPercentage) > this.groupByPercentage) {
      let currentWeight = 0;
      for (let i = 0; i < history.length; i++) {
        const entry = history[i];
        if (
          Math.abs(entry.percentage - currentPercentage) <=
          this.groupByPercentage
        ) {
          currentWeight += entry.certainty ?? 1;
        }
      }

      const requiredWeight =
        safeHistorySize === 1
          ? 0
          : Math.max(1.6, Math.min(history.length, safeHistorySize) * 0.55);
      const requiredCount = Math.min(2, safeHistorySize);
      const requiredMargin = safeHistorySize === 1 ? 0 : 0.6;

      if (
        bestCluster.weight < requiredWeight ||
        bestCluster.count < requiredCount ||
        bestCluster.weight - currentWeight < requiredMargin
      ) {
        return;
      }
    }

    return finalize(bestCluster.weightedAvg);
  }

  idleHandler = async (
    runId,
    buffer,
    detectColored,
    offsetPercentage,
    detectHorizontal,
    currentHorizontalPercentage,
    detectVertical,
    currentVerticalPercentage,
    ratio,
    allowedToTransfer,
    averageHistorySize,
    allowedAnomaliesPercentage,
    allowedUnevenBarsPercentage,
    callback
  ) => {
    if (this.runId !== runId) return;

    let canvasInfo;
    let bufferCtx;
    try {
      const start = performance.now();

      if (
        this.worker.isFallbackWorker ||
        !allowedToTransfer ||
        !buffer.transferToImageBitmap ||
        !buffer.getContext
      ) {
        if (!this.canvas) {
          this.canvas = new SafeOffscreenCanvas(
            512,
            512
            // Math.min(buffer.videoWidth || buffer.width || 512, 512),
            // Math.min(buffer.videoHeight || buffer.height || 512, 512)
          );
          // Smallest size to prevent many garbage collections caused by transferToImageBitmap
          this.ctx = undefined;
        }

        if (
          !this.ctx ||
          (this.ctx?.isContextLost && this.ctx.isContextLost())
        ) {
          this.ctx = this.canvas.getContext('2d', {
            // alpha: false, // Decreases performance on some platforms
            desynchronized: true,
          });
          this.ctx.imageSmoothingEnabled = true;
        }

        this.ctx.drawImage(buffer, 0, 0, this.canvas.width, this.canvas.height);
        canvasInfo =
          this.worker.isFallbackWorker || !this.canvas.transferToImageBitmap
            ? {
                canvas: this.canvas,
                ctx: this.ctx,
              }
            : {
                bitmap: this.canvas.transferToImageBitmap(),
              };
      } else {
        bufferCtx = buffer.getContext('2d');
        if (bufferCtx instanceof Promise) bufferCtx = await bufferCtx;
        if (
          bufferCtx &&
          (!bufferCtx.isContextLost || !bufferCtx.isContextLost())
        ) {
          canvasInfo = {
            bitmap: buffer.transferToImageBitmap(),
          };
        }
      }

      if (this.runId !== runId) {
        if (canvasInfo?.bitmap) {
          canvasInfo.bitmap.close();
        }
        return;
      }

      if (!canvasInfo) {
        this.running = false;
        return;
      }

      this.ambientlight.stats.updateBarDetectionImage(
        canvasInfo.bitmap ?? canvasInfo.canvas
      );

      const stack = new Error().stack;
      let latestHorizontalBarInfo;
      let latestVerticalBarInfo;
      const onMessagePromise = new Promise(
        function onMessagePromise(resolve, reject) {
          this.onWorkerRejectListener = (err) => reject(err);
          this.onWorkerMessageListener = async (e) => {
            try {
              if (e.data.id !== runId) return;
              if (runId !== this.runId || this.ambientlight.videoElem.seeking) {
                resolve();
                return;
              }
              if (e.data.error) {
                const error = e.data.error;
                // Readable name for the worker script
                error.stack = error.stack?.replace(
                  /blob:.+?:\/.+?:/g,
                  'extension://scripts/bar-detection-worker.js:'
                );
                appendErrorStack(stack, error);
                throw error;
              }

              const minPercentage = 1.25 + offsetPercentage;
              const { horizontalBarSizeInfo = {}, verticalBarSizeInfo = {} } =
                e.data;
              latestHorizontalBarInfo = horizontalBarSizeInfo;
              latestVerticalBarInfo = verticalBarSizeInfo;

              const firstDetection =
                this.history.horizontal.length === 0 &&
                this.history.vertical.length === 0;

              let horizontalPercentage = this.averagePercentage(
                horizontalBarSizeInfo,
                this.current.horizontal,
                minPercentage,
                this.history.horizontal,
                averageHistorySize
              );
              let verticalPercentage = this.averagePercentage(
                verticalBarSizeInfo,
                this.current.vertical,
                minPercentage,
                this.history.vertical,
                averageHistorySize
              );
              let barsFound =
                horizontalPercentage !== undefined ||
                verticalPercentage !== undefined;

              await this.ambientlight.stats.updateBarDetectionResult(
                barsFound,
                horizontalBarSizeInfo,
                verticalBarSizeInfo,
                horizontalPercentage ?? currentHorizontalPercentage ?? 0,
                verticalPercentage ?? currentVerticalPercentage ?? 0
              );

              if (runId !== this.runId || this.ambientlight.videoElem.seeking) {
                resolve();
                return;
              }

              if (firstDetection) {
                if (horizontalPercentage === undefined)
                  horizontalPercentage = 0;
                if (verticalPercentage === undefined) verticalPercentage = 0;
                barsFound = true;
              }

              const barsChanged =
                (barsFound &&
                  horizontalPercentage !== undefined &&
                  horizontalPercentage !== currentHorizontalPercentage) ||
                (verticalPercentage !== undefined &&
                  verticalPercentage !== currentVerticalPercentage);

              const detectedLargeChange =
                (horizontalBarSizeInfo.percentage > minPercentage &&
                  Math.abs(
                    horizontalBarSizeInfo.percentage -
                      (currentHorizontalPercentage || 0)
                  ) > 0.5) ||
                (verticalBarSizeInfo.percentage > minPercentage &&
                  Math.abs(
                    verticalBarSizeInfo.percentage -
                      (currentVerticalPercentage || 0)
                  ) > 0.5);
              if (barsChanged || detectedLargeChange) {
                const now = performance.now();
                if (
                  barsChanged ||
                  this.changes[this.changes.length - 1] < now - 3000
                ) {
                  this.changes.push(now);
                }
              }

              if (horizontalPercentage !== undefined) {
                this.current.horizontal = {
                  percentage: horizontalPercentage,
                  color: horizontalBarSizeInfo.color,
                };
              }
              if (verticalPercentage !== undefined) {
                this.current.vertical = {
                  percentage: verticalPercentage,
                  color: verticalBarSizeInfo.color,
                };
              }

              const greenEdges = e.data.greenEdges;
              const edgeChanged = greenEdges.some(
                (edge, i) => edge !== (this.ambientlight.greenEdges?.[i] || 0)
              );
              if (barsChanged || edgeChanged) {
                callback(horizontalPercentage, verticalPercentage,
                  horizontalPercentage !== undefined &&
                    horizontalPercentage !== currentHorizontalPercentage
                    ? e.data.subtitleStrips : undefined,
                  greenEdges);
              }

              resolve();
            } catch (ex) {
              reject(ex);
            }
          };
        }.bind(this)
      );
      this.worker.postMessage(
        {
          id: runId,
          canvasInfo,
          detectColored,
          offsetPercentage,
          detectHorizontal,
          currentHorizontalPercentage,
          detectVertical,
          currentVerticalPercentage,
          ratio,
          allowedAnomaliesPercentage,
          allowedUnevenBarsPercentage,
          xOffsetSize: averageHistorySize,
        },
        canvasInfo.bitmap ? [canvasInfo.bitmap] : undefined
      );
      await onMessagePromise;
      if (this.runId !== runId) return;

      const now = performance.now();
      const duration = now - start;
      this.ambientlight.stats.addBarDetectionDuration(duration);

      if (this.changes.length > 1) {
        const minuteAgo = performance.now() - 60000;
        this.changes = this.changes.filter((change) => change > minuteAgo);
      } else if (!this.changes.length) {
        this.changes.push(now - 3001);
      }

      const lastChange = this.changes[this.changes.length - 1];
      const horizontalPending =
        detectHorizontal &&
        (this.history.horizontal.length < 2 ||
          (latestHorizontalBarInfo?.percentage !== undefined &&
            !latestHorizontalBarInfo?.isDarkFrame &&
            Math.abs(
              latestHorizontalBarInfo.percentage -
                (this.current.horizontal?.percentage ??
                  currentHorizontalPercentage ??
                  0)
            ) > 1.5));
      const verticalPending =
        detectVertical &&
        (this.history.vertical.length < 2 ||
          (latestVerticalBarInfo?.percentage !== undefined &&
            !latestVerticalBarInfo?.isDarkFrame &&
            Math.abs(
              latestVerticalBarInfo.percentage -
                (this.current.vertical?.percentage ??
                  currentVerticalPercentage ??
                  0)
            ) > 1.5));

      let throttle;
      if (horizontalPending || verticalPending) {
        throttle = Math.max(150, Math.min(300, Math.round(duration * 4)));
      } else {
        const stableBase = lastChange + 15000 < now ? 1200 : 800;
        throttle = Math.max(
          stableBase,
          Math.min(5000, Math.pow(duration, 1.2) - 250)
        );
      }
      this.ambientlight.stats.updateBarDetectionInfo(
        throttle,
        this.changes[this.changes.length - 1]
      );

      this.timeout = setTimeout(
        wrapErrorHandler(() => {
          this.timeout = undefined;
          if (this.runId !== runId) return;

          this.running = false;
        }),
        throttle
      );
    } catch (ex) {
      // Happens when the video has been emptied or canvas is cleared before the idleCallback has been executed
      const isKnownError =
        ex.message?.includes('ImageBitmap construction failed') || // Chromium
        ex.name === 'DataCloneError'; // Firefox
      if (!isKnownError) {
        ex.details = {
          ...(ex.details ? { details: ex.details } : {}),
          detectColored,
          offsetPercentage,
          detectHorizontal,
          currentHorizontalPercentage,
          detectVertical,
          currentVerticalPercentage,
          ratio,
          allowedToTransfer,
          buffer: buffer
            ? {
                width: buffer.width,
                height: buffer.height,
                ctx: buffer.ctx?.constructor?.name,
                type: buffer.constructor?.name,
              }
            : undefined,
          bufferCtx: bufferCtx?.constructor?.name,
          canvasInfo: canvasInfo
            ? {
                canvas: canvasInfo?.canvas
                  ? {
                      width: canvasInfo.canvas.width,
                      height: canvasInfo.canvas.height,
                      type: canvasInfo.canvas.constructor?.name,
                    }
                  : undefined,
                ctx: canvasInfo.ctx?.constructor?.name,
                bitmap: canvasInfo?.bitmap
                  ? {
                      width: canvasInfo.bitmap.width,
                      height: canvasInfo.bitmap.height,
                      type: canvasInfo.bitmap.constructor?.name,
                    }
                  : undefined,
              }
            : undefined,
        };
      }

      if (this.runId === runId) {
        if (canvasInfo?.bitmap) {
          canvasInfo.bitmap.close();
        }
        this.running = false;
      }

      if (this.catchedDetectBarSizeError || isKnownError) return;

      this.catchedDetectBarSizeError = true;
      throw ex;
    }
  };
}
