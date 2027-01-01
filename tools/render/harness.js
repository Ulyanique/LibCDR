/**
 * The browser half of `check.mjs`: everything that has to run inside a real
 * engine — `CdrDocument.open` on the library sources, `toSVG`, Corel's own
 * preview, canvas rasterisation and the fidelity comparison.
 *
 * This is deliberately the same code path the web app takes (`/js/src` is
 * imported from the static server, `/web/fidelity.js` scores it), so a number
 * produced here is a number the page itself would show — not a Node stand-in.
 *
 * The file is injected into the app page as an inline module by `check.mjs`,
 * which is why it exports nothing and hangs `inspect` off `globalThis`; its
 * imports are absolute paths served by the same origin.
 */

const WHITE = [255, 255, 255];

/**
 * @typedef {object} PageReport
 * @property {number} index 1-based
 * @property {string|null} preview name of Corel's preview, or null
 * @property {'page'|'ink'|'columns'|null} mode how the two renders were lined up
 * @property {{dx: number, error: number}|null} alignment best sub-pixel shift for a column comparison
 * @property {boolean} coarse the preview has too few rows to resolve the drawing
 * @property {number|null} matchPct
 * @property {number|null} meanError
 * @property {number} inkPixels pixels that are not page background in our render
 * @property {number} previewInkPixels same, in Corel's preview
 * @property {number} width comparison width
 * @property {number} height comparison height
 * @property {string|null} error why this page could not be scored
 */

/**
 * Open one document and score every page against the thumbnail Corel stored.
 *
 * @param {string} base64 `.cdr` bytes
 * @param {{maxPreviewWidth?: number, tolerance?: number, experimentalContainerClips?: boolean}} [options]
 * @returns {Promise<{summary: object, diagnostics: object, warnings: string[],
 *   pageTexts: number, pages: PageReport[],
 *   images: {page: number, ours: string, preview: string|null, diff: string|null}[]}>}
 */
async function inspect(base64, options = {}) {
  const { CdrDocument } = await import('/js/src/index.js');
  const fidelity = await import('/web/fidelity.js');
  const bytes = fromBase64(base64);
  const doc = CdrDocument.open(bytes);
  const summary = doc.summary();
  const diagnostics = doc.diagnostics();
  const maxPreviewWidth = options.maxPreviewWidth ?? 720;

  /** @type {PageReport[]} */
  const pages = [];
  /** @type {{page: number, ours: string, preview: string|null, diff: string|null}[]} */
  const images = [];

  for (const page of doc.pages) {
    const index = page.index;
    /** @type {PageReport} */
    const report = {
      index,
      preview: null,
      mode: null,
      matchPct: null,
      meanError: null,
      inkPixels: 0,
      previewInkPixels: 0,
      alignment: null,
      coarse: false,
      width: 0,
      height: 0,
      error: null,
    };
    pages.push(report);
    try {
      const svg = doc.toSVG({ pageIndex: index, experimentalContainerClips: options.experimentalContainerClips });
      const preview = fidelity.previewPng(doc, index);
      report.preview = preview?.name ?? null;

      // Ours at a fixed, generous scale: the comparison target is Corel's
      // thumbnail, which is small; rendering bigger and letting the canvas
      // downscale gives anti-aliasing closer to Corel's own.
      const pageWidth = page.size.width || summary.pageSizeMm?.width || 210;
      const pageHeight = page.size.height || summary.pageSizeMm?.height || 297;
      const oursWidth = Math.min(1600, Math.max(320, Math.round(pageWidth * 4)));
      const oursHeight = Math.max(1, Math.round((oursWidth * pageHeight) / pageWidth));
      const ours = await rasterizeSvg(svg, oursWidth, oursHeight);

      if (!preview) {
        images.push({ page: index, ours: toDataUrl(ours), preview: null, diff: null });
        report.inkPixels = countInk(ours);
        continue;
      }

      const previewImage = await rasterizeBytes(preview.bytes);
      report.previewInkPixels = countInk(previewImage);

      // `DISP` is cropped to the drawing, the ZIP thumbnails are whole pages:
      // an ink crop against a whole page would score the margins, and the
      // other way round would score nothing.
      const inkMode = preview.name === 'DISP';
      report.mode = inkMode ? 'ink' : 'page';

      const targetWidth = Math.min(maxPreviewWidth, Math.max(1, previewImage.imageData.width));
      const targetHeight = Math.max(
        1,
        Math.round((targetWidth * previewImage.imageData.height) / previewImage.imageData.width),
      );
      report.width = targetWidth;
      report.height = targetHeight;

      // The thumbnail of a thin strip is mostly white padding: Corel fits the
      // page into the bitmap keeping its aspect, so a 726 × 8 mm page on a
      // 256 × 2 bitmap is drawn 181.5 px wide, centred.
      const pageAspect = pageHeight > 0 ? pageWidth / pageHeight : 0;
      const reference = place(previewImage, targetWidth, targetHeight);
      const rendered = inkMode
        ? place(cropToInk(ours), targetWidth, targetHeight)
        : place(ours, targetWidth, targetHeight, 0, pageAspect);
      report.inkPixels = countInk(ours);

      // A print colour bar is a 726 × 8 mm strip whose thumbnail is 256 × 2:
      // per-pixel comparison there measures anti-aliasing, not whether the
      // bars are in the right place, so thin strips are compared column by
      // column (mean colour of each column, at the preview's own width).
      const thin = reference.imageData.height <= 4 &&
        previewImage.imageData.width / previewImage.imageData.height >= 6;
      let stats;
      if (thin) {
        // Both sides go through `place`, so the white padding Corel leaves
        // around a thin page is compared against the same padding on ours
        // instead of against the drawing itself.
        stats = fidelity.compareColumns(
          rendered.imageData.data,
          reference.imageData.data,
          targetWidth,
          { tolerance: options.tolerance },
        );
        report.mode = 'columns';
        // A 726 × 8 mm strip lands on a 256 × 2 thumbnail: each colour bar is
        // ~2 px wide there, so a half-pixel of quantisation is worth more than
        // any real error. The number is still computed — it tracks regressions
        // — but the report marks it as too coarse to read as fidelity.
        report.coarse = stats.coarse;
      } else {
        stats = fidelity.comparePixels(
          rendered.imageData.data,
          reference.imageData.data,
          { tolerance: options.tolerance },
        );
      }
      report.matchPct = stats.matchPct;
      report.meanError = stats.meanError;
      // A thumbnail of an older, smaller drawing is reported, not corrected:
      // the number still says what the two images have in common.
      // Thin strips are the hard case: a 726 × 8 mm page becomes a 256 × 2
      // thumbnail, so each colour bar is ~2 px wide and a half-pixel of phase
      // error swamps the score. Report the best alignment so a low number can
      // be told apart from a page that really is drawn wrong.
      if (report.mode === 'columns') {
        try {
          let best = { dx: 0, error: report.meanError };
          for (let dx = -3; dx <= 3.0001; dx += 0.25) {
            if (dx === 0) continue;
            const shifted = inkMode
              ? place(cropToInk(ours), targetWidth, targetHeight, dx)
              : place(ours, targetWidth, targetHeight, dx, pageAspect);
            const moved = fidelity.compareColumns(
              shifted.imageData.data,
              reference.imageData.data,
              targetWidth,
              { tolerance: options.tolerance },
            );
            if (moved.meanError < best.error) best = { dx, error: moved.meanError };
          }
          report.alignment = best;
        } catch {
          report.alignment = null;
        }
      }

      // The sheet is a courtesy for the eye: a page that could not be drawn
      // must not turn into an unscored page because of it.
      try {
        const diff =
          report.mode === 'columns'
            ? columnDiff(rendered, reference)
            : {
                data: fidelity.diffOverlay(rendered.imageData.data, reference.imageData.data),
                width: targetWidth,
                height: targetHeight,
              };
        images.push({
          page: index,
          ours: toDataUrl(inkMode && report.mode === 'columns' ? cropToInk(ours) : rendered),
          preview: toDataUrl(reference),
          diff: toDataUrl(paint(diff.data, diff.width, diff.height)),
        });
      } catch {
        /* a sheet is optional */
      }
    } catch (error) {
      report.error = String(error instanceof Error ? error.message : error);
    }
  }

  let pageTexts = 0;
  for (const page of doc.pages) {
    for (const layer of page.layers) {
      for (const object of layer.objects) if (object.text) pageTexts += 1;
    }
  }
  return { summary, diagnostics, warnings: doc.warnings, pageTexts, pages, images };
}

/**
 * Decode base64 the way the page's own `<input type=file>` path would.
 *
 * @param {string} base64
 * @returns {Uint8Array}
 */
function fromBase64(base64) {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * @param {string} svg
 * @param {number} width
 * @param {number} height
 * @returns {Promise<{imageData: ImageData, canvas: HTMLCanvasElement}>}
 */
async function rasterizeSvg(svg, width, height) {
  return rasterizeUrl(`data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`, width, height);
}

/**
 * @param {Uint8Array} bytes PNG (already re-encoded from DIB/BMP upstream)
 * @returns {Promise<{imageData: ImageData, canvas: HTMLCanvasElement}>}
 */
async function rasterizeBytes(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  const image = await loadImage(`data:image/png;base64,${btoa(binary)}`);
  return draw(image, image.naturalWidth, image.naturalHeight);
}

/**
 * @param {string} url
 * @param {number} width
 * @param {number} height
 * @returns {Promise<{imageData: ImageData, canvas: HTMLCanvasElement}>}
 */
async function rasterizeUrl(url, width, height) {
  const image = await loadImage(url);
  return draw(image, width, height);
}

/**
 * @param {HTMLImageElement} image
 * @param {number} width
 * @param {number} height
 * @returns {{imageData: ImageData, canvas: HTMLCanvasElement}}
 */
function draw(image, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('canvas 2d context is unavailable');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.drawImage(image, 0, 0, width, height);
  return { imageData: context.getImageData(0, 0, width, height), canvas };
}

/**
 * @param {string} url
 * @returns {Promise<HTMLImageElement>}
 */
async function loadImage(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

/**
 * Pixels that are not the page background: a white page is background, and a
 * "blank page" bug shows up as zero here while Corel's preview has ink.
 *
 * @param {{imageData: ImageData}} render
 * @returns {number}
 */
function countInk(render) {
  const data = render.imageData.data;
  let ink = 0;
  for (let at = 0; at < data.length; at += 4) {
    if (data[at] !== WHITE[0] || data[at + 1] !== WHITE[1] || data[at + 2] !== WHITE[2]) ink += 1;
  }
  return ink;
}

/**
 * Bounding box of the ink, with a one-pixel slack, in raster coordinates.
 *
 * @param {{imageData: ImageData}} render
 * @returns {{imageData: ImageData, canvas: HTMLCanvasElement}}
 */
function cropToInk(render) {
  const { width, height, data } = render.imageData;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      if (data[at] === WHITE[0] && data[at + 1] === WHITE[1] && data[at + 2] === WHITE[2]) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return render;
  const sx = Math.max(0, minX - 1);
  const sy = Math.max(0, minY - 1);
  const sw = Math.min(width - sx, maxX - sx + 2);
  const sh = Math.min(height - sy, maxY - sy + 2);
  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('canvas 2d context is unavailable');
  context.drawImage(render.canvas, sx, sy, sw, sh, 0, 0, sw, sh);
  return { imageData: context.getImageData(0, 0, sw, sh), canvas };
}

/**
 * Scale a render into a `width`×`height` box, letterboxed on white.
 *
 * @param {{imageData: ImageData, canvas: HTMLCanvasElement}} render
 * @param {number} width
 * @param {number} height
 * @returns {{imageData: ImageData, canvas: HTMLCanvasElement}}
 */
function place(render, width, height, dx = 0, aspect = 0) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('canvas 2d context is unavailable');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  const sw = render.imageData.width;
  const sh = render.imageData.height;
  // Letterbox by the *page's* aspect when the caller knows it: the raster's own
  // height is a rounded number of pixels (a 726 × 8 mm page at 1600 px wide is
  // 17.63 rows, so 18), and a 0.6 % aspect error spread over ninety colour bars
  // is worth more than any real error.
  const scale = aspect > 0 ? Math.min(width / aspect, height) : Math.min(width / sw, height / sh);
  const dw = Math.max(1, aspect > 0 ? scale * aspect : sw * scale);
  const dh = Math.max(1, aspect > 0 ? scale : sh * scale);
  context.drawImage(render.canvas, (width - dw) / 2 + dx, (height - dh) / 2, dw, dh);
  return { imageData: context.getImageData(0, 0, width, height), canvas };
}

/**
 * Difference map for a column comparison: a short strip with each column
 * painted red in proportion to its error.
 *
 * @param {{imageData: ImageData}} ours placed at the preview's size
 * @param {{imageData: ImageData}} preview same size
 * @returns {{data: Uint8ClampedArray, width: number, height: number}}
 */
function columnDiff(ours, preview) {
  const width = ours.imageData.width;
  const a = fidelity.columnMeans(ours.imageData.data, width);
  const b = fidelity.columnMeans(preview.imageData.data, width);
  const height = 24;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let column = 0; column < width; column += 1) {
    let error = 0;
    for (let channel = 0; channel < 3; channel += 1) {
      error = Math.max(error, Math.abs(a[column * 3 + channel] - b[column * 3 + channel]));
    }
    for (let y = 0; y < height; y += 1) {
      const at = (y * width + column) * 4;
      data[at] = 255;
      data[at + 1] = Math.round(230 * (1 - error / 255));
      data[at + 2] = Math.round(230 * (1 - error / 255));
      data[at + 3] = 255;
    }
  }
  return { data, width, height };
}

/**
 * Wrap a raw RGBA buffer in a canvas so it can be turned into a data URL.
 *
 * @param {Uint8ClampedArray} data
 * @param {number} width
 * @param {number} height
 * @returns {{imageData: ImageData, canvas: HTMLCanvasElement}}
 */
function paint(data, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('canvas 2d context is unavailable');
  const imageData = new ImageData(new Uint8ClampedArray(data), width, height);
  context.putImageData(imageData, 0, 0);
  return { imageData, canvas };
}

/**
 * @param {{canvas: HTMLCanvasElement}} render
 * @returns {string}
 */
function toDataUrl(render) {
  return render.canvas.toDataURL('image/png');
}

globalThis.__harness = { inspect };
