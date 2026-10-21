/**
 * LibCDR web app — UI glue only.
 *
 * All document work lives in `convert.js` / `svg-to-cdr.js`; this file wires the
 * DOM, drag & drop and downloads around them.
 */

import { bitmapToPng, inkTargetsFor } from '../js/src/index.js';
import {
  openDocument,
  describe,
  pageSvg,
  chunkTree,
  bitmapPreview,
  splitName,
  formatBytes,
} from './convert.js';
import {
  RASTER_TEMPLATES,
  VECTOR_TEMPLATE,
  VECTOR_MARGIN_MM,
  PATH_TEMPLATE,
  buildRasterCdr,
  buildVectorCdr,
} from './svg-to-cdr.js';
import {
  comparePixels,
  contentCrop,
  diffOverlay,
  pngDataUrl,
  previewPng,
  verdict,
} from './fidelity.js';

/** @typedef {'cdr'|'svg'} Mode */

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const ui = {
  drop: $('drop'),
  dropTitle: $('drop-title'),
  dropFormats: $('drop-formats'),
  file: /** @type {HTMLInputElement} */ ($('file')),
  browse: $('browse'),
  tabs: /** @type {HTMLElement[]} */ ([...document.querySelectorAll('.tab')]),
  examples: $('examples'),
  chips: $('example-chips'),
  status: $('status'),
  result: $('result'),
  name: $('result-name'),
  sub: $('result-sub'),
  facts: $('facts'),
  pages: $('pages'),
  pageTabs: $('page-tabs'),
  preview: $('preview'),
  caption: $('preview-caption'),
  tools: $('preview-tools'),
  fidelity: $('fidelity'),
  diffToggle: /** @type {HTMLButtonElement} */ ($('diff-toggle')),
  rasters: $('rasters'),
  rasterGrid: $('raster-grid'),
  actions: $('actions'),
  notice: $('notice'),
  reset: $('reset'),
};

const state = {
  /** @type {Mode} */
  mode: 'cdr',
  /** @type {import('../js/src/index.js').CdrDocument|null} */
  doc: null,
  /** @type {ReturnType<typeof describe>|null} */
  info: null,
  /** @type {string[]} */
  objectUrls: [],
  /** @type {{page: number, svg: string}[]} */
  pages: [],
  /** @type {string|null} object URL of the SVG a user dropped, kept for the round-trip score */
  sourceSvgUrl: null,
  page: 1,
  fileName: 'drawing.cdr',
  /** @type {string|null} */
  svgText: null,
  /** @type {string} */
  templateKey: 'draft',
  /** @type {'vector'|'raster'} how an SVG becomes a CDR */
  svgMode: 'vector',
  /** @type {{svgUrl: string, diffUrl: string, showingDiff: boolean}|null} */
  fidelity: null,
  /** @type {number} bumps on every page change so late results are dropped */
  fidelityToken: 0,
};

/** @type {Map<string, Uint8Array>} */
const templateCache = new Map();

/* ---------------------------------------------------------------- utilities */

/**
 * Read a `File` as bytes. `File.arrayBuffer()` is recent; `FileReader` covers
 * older Safari and the DOM shims used by the tests.
 *
 * @param {File} file
 * @returns {Promise<Uint8Array>}
 */
function readFileBytes(file) {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(/** @type {ArrayBuffer} */ (reader.result)));
    reader.onerror = () => reject(new Error('не удалось прочитать файл'));
    reader.readAsArrayBuffer(file);
  });
}

/**
 * @param {File} file
 * @returns {Promise<string>}
 */
function readFileText(file) {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('не удалось прочитать файл'));
    reader.readAsText(file);
  });
}

/**
 * @param {string} message
 * @param {'info'|'ok'|'error'} [tone]
 */
function setStatus(message, tone = 'info') {
  if (!message) {
    ui.status.hidden = true;
    ui.status.textContent = '';
    return;
  }
  ui.status.hidden = false;
  ui.status.textContent = message;
  ui.status.dataset.tone = tone;
}

/**
 * @param {BlobPart} data
 * @param {string} name
 * @param {string} [type]
 */
function download(data, name, type = 'application/octet-stream') {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function revokeUrls() {
  for (const url of state.objectUrls) URL.revokeObjectURL(url);
  state.objectUrls = [];
}

/**
 * @param {string} svgText
 * @returns {string} object URL for an `<img>` preview (SVG scripts never run)
 */
function svgImageUrl(svgText) {
  const url = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml' }));
  state.objectUrls.push(url);
  return url;
}

/**
 * @param {string} label
 * @param {string} value
 * @returns {HTMLElement}
 */
function fact(label, value) {
  const wrapper = document.createElement('div');
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = value;
  wrapper.append(dt, dd);
  return wrapper;
}

/**
 * @param {string} text
 * @param {string} [href]
 * @returns {HTMLButtonElement|HTMLAnchorElement}
 */
function action(text, href) {
  const element = href ? document.createElement('a') : document.createElement('button');
  element.className = 'btn';
  element.textContent = text;
  if (href) {
    /** @type {HTMLAnchorElement} */ (element).href = href;
    /** @type {HTMLAnchorElement} */ (element).download = '';
  } else {
    /** @type {HTMLButtonElement} */ (element).type = 'button';
  }
  return element;
}

/**
 * Compose the small print under the actions.
 *
 * @param {string[]} messages
 */
function setNotice(messages) {
  const lines = messages.filter(Boolean);
  if (lines.length === 0) {
    ui.notice.hidden = true;
    ui.notice.replaceChildren();
    return;
  }
  ui.notice.hidden = false;
  ui.notice.replaceChildren();
  lines.forEach((line, index) => {
    if (index > 0) ui.notice.append(document.createElement('br'));
    const strong = document.createElement('strong');
    strong.textContent = index === 0 ? 'Обратите внимание. ' : '';
    ui.notice.append(strong, document.createTextNode(line));
  });
}

function clearResult() {
  revokeUrls();
  state.doc = null;
  state.info = null;
  state.pages = [];
  state.svgText = null;
  state.page = 1;
  ui.result.hidden = true;
  ui.preview.replaceChildren();
  ui.facts.replaceChildren();
  ui.actions.replaceChildren();
  ui.rasterGrid.replaceChildren();
  ui.pageTabs.replaceChildren();
  ui.pages.hidden = true;
  ui.rasters.hidden = true;
  ui.notice.hidden = true;
  ui.caption.textContent = 'Предпросмотр';
  ui.tools.hidden = true;
  ui.fidelity.textContent = '';
  ui.diffToggle.textContent = 'Показать различия';
  ui.diffToggle.setAttribute('aria-pressed', 'false');
  state.fidelity = null;
  state.fidelityToken += 1;
  state.sourceSvgUrl = null;
}

/* -------------------------------------------------------------- CDR → SVG */

/**
 * @param {File} file
 */
async function loadCdr(file) {
  clearResult();
  setStatus('Разбираем контейнер и строим граф документа…');
  const bytes = await readFileBytes(file);
  let doc;
  try {
    doc = openDocument(bytes);
  } catch (error) {
    setStatus(`Не удалось прочитать файл: ${messageOf(error)}`, 'error');
    return;
  }
  const info = describe(doc);
  state.doc = doc;
  state.info = info;
  state.fileName = file.name;
  state.pages = doc.pages.map((page) => ({ page: page.index, svg: pageSvg(doc, page.index) }));
  state.page = state.pages[0]?.page ?? 1;

  const { base } = splitName(file.name);
  ui.name.textContent = file.name;
  const bits = [formatBytes(bytes.length)];
  if (info.product) bits.push(`CorelDRAW ${info.product}`);
  if (info.coreVersion) bits.push(`CorelVersion ${info.coreVersion}`);
  bits.push(`${info.pages} ${plural(info.pages, 'страница', 'страницы', 'страниц')}`);
  bits.push(`${info.objects} ${plural(info.objects, 'объект', 'объекта', 'объектов')}`);
  ui.sub.textContent = bits.join(' · ');

  ui.facts.replaceChildren(
    fact('Формат', info.form ? `${info.form} · ${info.layout}` : String(info.layout)),
    fact('Страницы', String(info.pages)),
    fact('Объекты', String(info.objects)),
    fact('Лист', `${round(info.pageSizeMm.width)} × ${round(info.pageSizeMm.height)} мм`),
  );
  if (info.bitmaps.length > 0) {
    ui.facts.append(
      fact('Растры', `${info.bitmaps.length} · ${info.bitmaps[0].width}×${info.bitmaps[0].height}`),
    );
  }
  if (info.fonts.length > 0) {
    ui.facts.append(fact('Шрифты', info.fonts.slice(0, 3).join(', ')));
  }

  if (state.pages.length > 1) {
    ui.pages.hidden = false;
    for (const { page } of state.pages) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'page-tab';
      button.role = 'tab';
      button.textContent = `Страница ${page}`;
      button.addEventListener('click', () => selectPage(page));
      ui.pageTabs.append(button);
    }
  }

  selectPage(state.page);

  const primary = action('Скачать SVG');
  primary.classList.add('btn-primary');
  primary.addEventListener('click', () => {
    const current = state.pages.find((entry) => entry.page === state.page);
    if (!current) return;
    const suffix = state.pages.length > 1 ? `-page${current.page}` : '';
    download(new Blob([current.svg], { type: 'image/svg+xml' }), `${base}${suffix}.svg`);
  });
  ui.actions.append(primary);

  if (state.pages.length > 1) {
    const all = action('Скачать все страницы');
    all.addEventListener('click', () => {
      for (const entry of state.pages) {
        download(
          new Blob([entry.svg], { type: 'image/svg+xml' }),
          `${base}-page${entry.page}.svg`,
        );
      }
    });
    ui.actions.append(all);
  }

  const json = action('Скачать JSON');
  json.addEventListener('click', () => {
    download(
      new Blob([JSON.stringify(doc.toJSON(), null, 2)], { type: 'application/json' }),
      `${base}.json`,
    );
  });
  ui.actions.append(json);

  const tree = chunkTree(doc);
  if (tree) {
    const details = document.createElement('details');
    details.className = 'tree';
    const summary = document.createElement('summary');
    summary.textContent = 'RIFF-дерево root.dat этого файла';
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.textContent = tree;
    pre.append(code);
    details.append(summary, pre);
    ui.actions.after(details);
  }

  renderRasters(doc);

  /** @type {string[]} */
  const notes = [];
  if (info.layout === 'legacy-x7') {
    notes.push(
      'Документ CorelDRAW X7 (CorelVersion 1500): блоки `LIST cmpr` распакованы, ' +
        'размеры чанков взяты из таблицы, заливка и обводка — из таблиц стилей `fild`/`outl`.',
    );
  }
  if (info.objects === 0) {
    notes.push('В документе не найдено ни одного объекта: страница пустая.');
  }
  if (info.bitmaps.length > 0) {
    notes.push(
      'Растры попадают в SVG как встроенные PNG (до 512 px по длинной стороне); ' +
        'полноразмерные копии — ниже.',
    );
  }
  if (info.warnings.length > 0) {
    notes.push(`Предупреждения парсера: ${info.warnings.join('; ')}`);
  }
  setNotice(notes);

  ui.result.hidden = false;
  setStatus(
    `Готово: ${info.objects} ${plural(info.objects, 'объект', 'объекта', 'объектов')} на ${info.pages} ${plural(info.pages, 'странице', 'страницах', 'страницах')}.`,
    'ok',
  );
}

/**
 * @param {import('../js/src/index.js').CdrDocument} doc
 */
function renderRasters(doc) {
  const bitmaps = doc.bitmaps();
  if (bitmaps.length === 0) return;
  ui.rasters.hidden = false;
  bitmaps.slice(0, 8).forEach((bitmap) => {
    const card = document.createElement('div');
    card.className = 'raster';

    // Same press as the vector page: a CMYK raster is ink.
    const preview = bitmapPreview(bitmap, 160, inkTargetsFor(doc.metadata?.colorProfile?.cmyk));
    const image = document.createElement('img');
    image.src = pngUrl(preview.png);
    image.alt = `Растр ${bitmap.width}×${bitmap.height}`;
    image.loading = 'lazy';

    const text = document.createElement('span');
    const title = document.createElement('b');
    title.textContent = `${bitmap.width} × ${bitmap.height}`;
    text.append(title, document.createElement('br'), document.createTextNode(
      `${bitmap.bitsPerPixel} бит · ${formatBytes(bitmap.pixelBytes)}`,
    ));

    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'link';
    save.textContent = 'PNG';
    save.title = 'Скачать PNG в полном размере';
    save.addEventListener('click', () => {
      const { base } = splitName(state.fileName);
      download(new Blob([bitmapToPng(bitmap)], { type: 'image/png' }), `${base}-bitmap${bitmap.index + 1}.png`);
    });

    card.append(image, text, save);
    ui.rasterGrid.append(card);
  });
}

/**
 * @param {Uint8Array} png
 * @returns {string}
 */
function pngUrl(png) {
  const url = URL.createObjectURL(new Blob([png], { type: 'image/png' }));
  state.objectUrls.push(url);
  return url;
}

/**
 * @param {number} page
 */
function selectPage(page) {
  state.page = page;
  const entry = state.pages.find((candidate) => candidate.page === page);
  if (!entry) return;
  for (const button of ui.pageTabs.querySelectorAll('.page-tab')) {
    const isActive = button.textContent === `Страница ${page}`;
    button.classList.toggle('is-active', isActive);
    button.setAttribute('aria-selected', String(isActive));
  }
  ui.preview.replaceChildren();
  const image = document.createElement('img');
  image.alt = `Страница ${page}`;
  const svgUrl = svgImageUrl(entry.svg);
  image.src = svgUrl;
  ui.preview.append(image);
  const { width, height } = state.info?.pageSizeMm ?? { width: 0, height: 0 };
  ui.caption.textContent = `Страница ${page} · ${round(width)} × ${round(height)} мм · SVG`;

  // Corel's own thumbnail is the only ground truth we have for the page; score
  // against it in the background so the picture is never blocked by it.
  ui.tools.hidden = true;
  ui.fidelity.textContent = '';
  state.fidelity = null;
  const token = (state.fidelityToken += 1);
  void measureFidelity(page, svgUrl, token).catch(() => {
    /* the score is a bonus: never let it break the preview */
  });
}

/**
 * Render our SVG and CorelDRAW's thumbnail at the same size and score them.
 *
 * The thumbnail is only ~180 px wide, so both sides are downscaled to exactly
 * that: comparing at a larger size would count resampling differences as
 * fidelity. Anything the browser objects to — a tainted canvas, an SVG it will
 * not draw — leaves the preview untouched and simply reports no score.
 *
 * @param {number} page
 * @param {string} svgUrl object URL of our export
 * @param {number} token guards against a page switch during the work
 * @returns {Promise<void>}
 */
async function measureFidelity(page, svgUrl, token) {
  const doc = state.doc;
  if (!doc) return;
  const preview = previewPng(doc, page);
  if (!preview) return;
  const previewUrl = pngDataUrl(preview.bytes);
  const size = await imageSize(previewUrl);
  if (!size || size.width === 0 || size.height === 0) return;
  const scored = await score(svgUrl, previewUrl, size.width, size.height, token);
  if (!scored) return;
  showScore(scored, svgUrl, 'превью Corel');
}

/**
 * Score what SVG → CDR actually wrote against the SVG the user handed us.
 *
 * The two renders are compared at the source SVG's own size (capped at 512 px
 * on the long edge): the rebuilt document goes through the same exporter, so
 * whatever differs is what the conversion dropped — text, clip paths,
 * transparency.
 *
 * @param {string} rebuiltUrl object URL of the SVG re-read from the new CDR
 * @returns {Promise<void>}
 */
async function measureRoundTrip(rebuiltUrl, pageMm) {
  const source = state.sourceSvgUrl;
  if (!source || !pageMm) return;
  const token = (state.fidelityToken += 1);
  const natural = await imageSize(source);
  if (!natural || natural.width === 0 || natural.height === 0) return;
  const aspect = natural.width / natural.height;
  const plan = contentCrop({
    pageMm,
    aspect,
    marginMm: VECTOR_MARGIN_MM,
    width: Math.min(512, natural.width),
  });
  /** @type {ImageData|null} */
  const built = await rasterize(rebuiltUrl, plan.reference.width, plan.reference.height, {
    ...plan.crop,
    canvas: plan.page,
  });
  const sourcePixels = await rasterize(source, plan.reference.width, plan.reference.height);
  if (!built || !sourcePixels || token !== state.fidelityToken) return;
  const stats = comparePixels(built.data, sourcePixels.data);
  /** @type {string} */
  let diffUrl = '';
  try {
    diffUrl = pngUrlFromPixels(
      diffOverlay(built.data, sourcePixels.data),
      plan.reference.width,
      plan.reference.height,
    );
  } catch {
    diffUrl = '';
  }
  if (token !== state.fidelityToken) return;
  showScore({ stats, diffUrl }, rebuiltUrl, 'исходным SVG');
}

/**
 * Rasterise both sides at one size and score them.
 *
 * @param {string} oursUrl
 * @param {string} referenceUrl
 * @param {number} width
 * @param {number} height
 * @param {number} token guards against a page switch during the work
 * @returns {Promise<{stats: ReturnType<typeof comparePixels>, diffUrl: string}|null>}
 */
async function score(oursUrl, referenceUrl, width, height, token) {
  /** @type {ImageData|null} */
  let ours = null;
  /** @type {ImageData|null} */
  let theirs = null;
  try {
    [ours, theirs] = await Promise.all([
      rasterize(oursUrl, width, height),
      rasterize(referenceUrl, width, height),
    ]);
  } catch {
    return null;
  }
  if (!ours || !theirs || token !== state.fidelityToken) return null;

  const stats = comparePixels(ours.data, theirs.data);
  /** @type {string} */
  let diffUrl = '';
  try {
    diffUrl = pngUrlFromPixels(diffOverlay(ours.data, theirs.data), width, height);
  } catch {
    diffUrl = '';
  }
  if (token !== state.fidelityToken) return null;
  return { stats, diffUrl };
}

/**
 * @param {{stats: ReturnType<typeof comparePixels>, diffUrl: string}} scored
 * @param {string} svgUrl what the toggle should restore
 * @param {string} reference what we compared against, for the label
 */
function showScore(scored, svgUrl, reference) {
  const check = verdict(scored.stats, reference);
  ui.fidelity.textContent = check.label;
  ui.fidelity.dataset.tone = check.tone;
  ui.tools.hidden = false;
  if (!scored.diffUrl) {
    state.fidelity = null;
    return;
  }
  state.fidelity = { svgUrl, diffUrl: scored.diffUrl, showingDiff: false };
  ui.diffToggle.textContent = 'Показать различия';
  ui.diffToggle.setAttribute('aria-pressed', 'false');
}

/**
 * @param {string} url
 * @returns {Promise<HTMLImageElement|null>}
 */
function loadImage(url) {
  return new Promise((resolve) => {
    const image = new Image();
    image.addEventListener('load', () => resolve(image), { once: true });
    image.addEventListener('error', () => resolve(null), { once: true });
    image.src = url;
  });
}

/**
 * @param {string} url
 * @returns {Promise<{width: number, height: number}|null>}
 */
async function imageSize(url) {
  const image = await loadImage(url);
  if (!image) return null;
  return {
    width: image.naturalWidth || image.width,
    height: image.naturalHeight || image.height,
  };
}

/**
 * Draw an image URL over white into an offscreen canvas and read it back.
 *
 * @param {string} url
 * @param {number} width
 * @param {number} height
 * @param {{sx: number, sy: number, sw: number, sh: number,
 *   canvas: {width: number, height: number}}} [crop] take a rectangle out of the
 *   image (in the canvas size given by `canvas`) and scale it to `width`×`height`
 * @returns {Promise<ImageData|null>}
 */
async function rasterize(url, width, height, crop) {
  const image = await loadImage(url);
  if (!image) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.imageSmoothingQuality = 'high';
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  if (crop) {
    // `sx…sh` are in the crop's own canvas space; drawImage wants the source
    // image's natural pixels, which the browser picks from the SVG's size.
    const scaleX = (image.naturalWidth || image.width) / crop.canvas.width;
    const scaleY = (image.naturalHeight || image.height) / crop.canvas.height;
    context.drawImage(
      image,
      crop.sx * scaleX,
      crop.sy * scaleY,
      crop.sw * scaleX,
      crop.sh * scaleY,
      0,
      0,
      width,
      height,
    );
    try {
      return context.getImageData(0, 0, width, height);
    } catch {
      return null;
    }
  }
  context.drawImage(image, 0, 0, width, height);
  try {
    return context.getImageData(0, 0, width, height);
  } catch {
    return null; // tainted canvas (an SVG that reaches outside its own bytes)
  }
}

/**
 * @param {Uint8ClampedArray} rgba
 * @param {number} width
 * @param {number} height
 * @returns {string} PNG data URL
 */
function pngUrlFromPixels(rgba, width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('canvas 2d context is unavailable');
  context.putImageData(new ImageData(rgba, width, height), 0, 0);
  return canvas.toDataURL('image/png');
}

/* -------------------------------------------------------------- SVG → CDR */

/**
 * @param {File} file
 */
async function loadSvg(file) {
  clearResult();
  const text = await readFileText(file);
  if (!/<svg[\s>]/i.test(text)) {
    setStatus('Это не похоже на SVG: не найден корневой элемент <svg>.', 'error');
    return;
  }
  if (/<parsererror/i.test(text)) {
    setStatus('SVG содержит ошибку разбора.', 'error');
    return;
  }
  state.svgText = text;
  state.fileName = file.name;
  state.doc = null;
  state.info = null;
  state.pages = [];

  const { base } = splitName(file.name);
  ui.name.textContent = file.name;
  ui.sub.textContent = `${formatBytes(new Blob([text]).size)} · SVG`;

  const image = document.createElement('img');
  image.alt = 'Предпросмотр SVG';
  state.sourceSvgUrl = svgImageUrl(text);
  image.src = state.sourceSvgUrl;
  ui.preview.replaceChildren(image);
  ui.caption.textContent = 'Исходный SVG';
  ui.tools.hidden = true;

  const lengths = [...text.matchAll(/<(rect|circle|ellipse|line|polyline|polygon|path|text|image|use)\b/gi)].length;
  ui.facts.replaceChildren(
    fact('Элементов', String(lengths)),
    fact('Размер', formatBytes(new Blob([text]).size)),
    fact('Режим', 'растр → CDR'),
  );

  // Two strategies: real vector primitives, or a raster embedded in a template.
  const modeGroup = document.createElement('div');
  modeGroup.className = 'segmented';
  modeGroup.setAttribute('role', 'radiogroup');
  modeGroup.setAttribute('aria-label', 'Способ сборки CDR');
  /** @type {Record<string, string>} */
  const MODE_LABEL = {
    vector: 'Вектор',
    raster: 'Растр',
  };
  /** @type {Record<string, string>} */
  const MODE_NOTE = {
    vector: 'прямоугольники и эллипсы становятся настоящими объектами CorelDRAW',
    raster: 'весь SVG встраивается картинкой — сохраняет вид, но не редактируется',
  };
  const modeButtons = Object.entries(MODE_LABEL).map(([mode, label]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'segment';
    button.role = 'radio';
    button.dataset.mode = mode;
    button.textContent = label;
    button.title = MODE_NOTE[mode];
    button.addEventListener('click', () => {
      state.svgMode = /** @type {'vector'|'raster'} */ (mode);
      sync();
    });
    modeGroup.append(button);
    return button;
  });

  const select = document.createElement('select');
  select.className = 'btn';
  select.setAttribute('aria-label', 'Качество растра');
  for (const [key, template] of Object.entries(RASTER_TEMPLATES)) {
    const option = document.createElement('option');
    option.value = key;
    option.textContent = `${template.label} · ${template.note}`;
    select.append(option);
  }
  select.value = state.templateKey;
  select.addEventListener('change', () => {
    state.templateKey = select.value;
  });

  const convert = document.createElement('button');
  convert.type = 'button';
  convert.className = 'btn btn-primary';
  convert.textContent = 'Скачать .cdr';
  convert.addEventListener('click', () => {
    void convertSvg(base, convert);
  });

  const sync = () => {
    for (const button of modeButtons) {
      const active = button.dataset.mode === state.svgMode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-checked', String(active));
      button.tabIndex = active ? 0 : -1;
    }
    select.hidden = state.svgMode !== 'raster';
    ui.caption.textContent =
      state.svgMode === 'vector'
        ? 'Предпросмотр SVG · будет собран векторный CDR'
        : 'Предпросмотр SVG · будет встроен растр';
    renderSvgNotice();
  };

  /** @returns {void} */
  function renderSvgNotice() {
    ui.notice.hidden = false;
    ui.notice.replaceChildren();
    const strong = document.createElement('strong');
    if (state.svgMode === 'vector') {
      strong.textContent = 'Векторный режим. ';
      ui.notice.append(
        strong,
        document.createTextNode(
          'Поддерживаются <rect> (в том числе со скруглением), <circle>, <ellipse>, <path>, ' +
            '<polygon>, <polyline>, <line>, группы и transform — включая поворот: он пишется ' +
            'матрицей объекта, а не рамкой. Кривые и дуги раскладываются в отрезки. Линейный ' +
            'градиент становится фонтанной заливкой Corel. Текст, радиальные градиенты, ' +
            'clip-path и прозрачность не конвертируются — о них сообщит отчёт после сборки. ' +
            'Объекты клонируются из Corel-шаблона, поэтому документ остаётся настоящим CDR; ' +
            'в CorelDRAW результат не проверялся.',
        ),
      );
    } else {
      strong.textContent = 'Растровый режим. ';
      ui.notice.append(
        strong,
        document.createTextNode(
          'SVG рисуется в canvas и встраивается в Bitmaps.dat шаблона: вид сохраняется полностью, ' +
            'но редактировать фигуры в CorelDRAW нельзя. Поля белые, прозрачность заменяется белым, ' +
            'previews/page1.png внутри файла остаётся старым.',
        ),
      );
    }
  }

  ui.actions.append(modeGroup, select, convert);
  sync();

  ui.result.hidden = false;
  setStatus('SVG загружен. Выберите способ сборки и скачайте CDR.');
}

/**
 * @param {string} base
 * @param {HTMLButtonElement} button
 */
async function convertSvg(base, button) {
  if (!state.svgText) return;
  button.disabled = true;
  try {
    if (state.svgMode === 'vector') await convertToVector(base);
    else await convertToRaster(base);
  } catch (error) {
    setStatus(`Не удалось собрать CDR: ${messageOf(error)}`, 'error');
  } finally {
    button.disabled = false;
  }
}

/**
 * Vector path: SVG primitives → cloned Corel objects.
 *
 * @param {string} base download name
 * @returns {Promise<void>}
 */
async function convertToVector(base) {
  setStatus('Разбираем SVG и собираем векторные объекты…');
  const [templateBytes, pathTemplateBytes] = await Promise.all([
    loadVectorTemplate(),
    loadPathTemplate(),
  ]);
  const result = buildVectorCdr(templateBytes, state.svgText, { pathTemplateBytes });
  download(new Blob([result.bytes], { type: 'application/zip' }), `${base}.cdr`);

  const skipped = Object.entries(result.skipped);
  const status = [
    `CDR готов: ${formatBytes(result.bytes.length)}`,
    `${result.placed.length} ${plural(result.placed.length, 'объект', 'объекта', 'объектов')}`,
    skipped.length > 0 ? `пропущено: ${skipped.map(([name, n]) => `${name}×${n}`).join(', ')}` : '',
    ...result.warnings,
  ].filter(Boolean);
  setStatus(status.join(' · '), skipped.length > 0 ? 'info' : 'ok');

  ui.facts.replaceChildren(
    fact('Объектов', String(result.placed.length)),
    fact('Пропущено', skipped.length > 0 ? skipped.map(([name, n]) => `${name}×${n}`).join(' ') : '—'),
    fact('Файл', formatBytes(result.bytes.length)),
    fact('Тип', 'вектор'),
  );

  // Show what was actually written, by re-reading the produced document.
  const built = openDocument(result.bytes);
  const image = document.createElement('img');
  image.alt = 'Векторный CDR, прочитанный обратно';
  const rebuiltUrl = svgImageUrl(pageSvg(built, built.pages[0]?.index ?? 1, { background: null }));
  image.src = rebuiltUrl;
  ui.preview.replaceChildren(image);
  ui.caption.textContent =
    `Что записано в CDR: ${result.placed.length} ` +
    `${plural(result.placed.length, 'объект', 'объекта', 'объектов')} · ` +
    result.placed
      .slice(0, 4)
      .map((item) => `${round(item.boxMm.width)}×${round(item.boxMm.height)} мм`)
      .join(', ');
  ui.tools.hidden = true;
  ui.fidelity.textContent = '';
  void measureRoundTrip(rebuiltUrl, built.pageSizeMm()).catch(() => {
    /* the score is a bonus: never let it break the conversion */
  });
}

/**
 * Raster path: the whole SVG becomes one picture in `Bitmaps.dat`.
 *
 * @param {string} base download name
 * @returns {Promise<void>}
 */
async function convertToRaster(base) {
  const template = RASTER_TEMPLATES[state.templateKey];
  setStatus(`Растеризуем SVG в ${template.width} × ${template.height}…`);
  const templateBytes = await loadTemplate(state.templateKey);
  const { rgb, previewUrl } = await rasterizeSvg(state.svgText, template.width, template.height);
  setStatus('Собираем CDR…');
  const result = buildRasterCdr(templateBytes, {
    rgb,
    width: template.width,
    height: template.height,
  });
  if (previewUrl) {
    const image = document.createElement('img');
    image.alt = 'Растр, который попадёт в CDR';
    image.src = previewUrl;
    ui.preview.replaceChildren(image);
    ui.caption.textContent =
      `Результат: ${template.width} × ${template.height} px, поля белые · ` +
      `на странице ${round(result.boxMm.width)} × ${round(result.boxMm.height)} мм`;
  }
  download(new Blob([result.bytes], { type: 'application/zip' }), `${base}.cdr`);
  const details = [
    `CDR готов: ${formatBytes(result.bytes.length)}`,
    `страница ${round(result.pageMm.width)} × ${round(result.pageMm.height)} мм`,
    `изображение ${round(result.boxMm.width)} × ${round(result.boxMm.height)} мм`,
    ...result.warnings,
  ];
  setStatus(details.join(' · '), 'ok');
  ui.facts.replaceChildren(
    fact('Файл', formatBytes(result.bytes.length)),
    fact('Растр', `${template.width} × ${template.height}`),
    fact('Место', `${round(result.boxMm.width)} × ${round(result.boxMm.height)} мм`),
    fact('Тип', 'растр'),
  );
}

/**
 * @param {string} key
 * @returns {Promise<Uint8Array>}
 */
async function loadTemplate(key) {
  const cached = templateCache.get(key);
  if (cached) return cached;
  const template = RASTER_TEMPLATES[key];
  const response = await fetch(template.path);
  if (!response.ok) throw new Error(`шаблон ${template.path} не найден (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  templateCache.set(key, bytes);
  return bytes;
}

/**
 * The vector template is a normal corpus document; it is cached like the rasters.
 *
 * @returns {Promise<Uint8Array>}
 */
async function loadVectorTemplate() {
  return loadTemplateFile('vector', VECTOR_TEMPLATE.path);
}

/**
 * Template for free-form contours; only fetched when the SVG has paths.
 *
 * @returns {Promise<Uint8Array>}
 */
async function loadPathTemplate() {
  return loadTemplateFile('path', PATH_TEMPLATE.path);
}

/**
 * @param {string} key
 * @param {string} path
 * @returns {Promise<Uint8Array>}
 */
async function loadTemplateFile(key, path) {
  const cached = templateCache.get(key);
  if (cached) return cached;
  const response = await fetch(path);
  if (!response.ok) throw new Error(`шаблон ${path} не найден (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  templateCache.set(key, bytes);
  return bytes;
}

/**
 * Draw an SVG into a white canvas of the template's exact pixel size.
 *
 * @param {string} svgText
 * @param {number} width
 * @param {number} height
 * @returns {Promise<{rgb: Uint8Array, previewUrl: string|null}>} top-down RGB pixels
 *   plus a PNG object URL of the rendered canvas (what the CDR will contain)
 */
async function rasterizeSvg(svgText, width, height) {
  const url = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    image.decoding = 'sync';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('браузер не отрисовал SVG за 15 с (внешние ссылки или шрифты?)')),
        15_000,
      );
      image.onload = () => {
        clearTimeout(timer);
        resolve(undefined);
      };
      image.onerror = () => {
        clearTimeout(timer);
        reject(new Error('браузер не смог отрисовать SVG (внешние ссылки?)'));
      };
      image.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('canvas 2d context недоступен');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    const sourceWidth = image.naturalWidth || width;
    const sourceHeight = image.naturalHeight || height;
    const scale = Math.min(width / sourceWidth, height / sourceHeight);
    const drawWidth = sourceWidth * scale;
    const drawHeight = sourceHeight * scale;
    context.drawImage(
      image,
      (width - drawWidth) / 2,
      (height - drawHeight) / 2,
      drawWidth,
      drawHeight,
    );
    const data = context.getImageData(0, 0, width, height).data;
    const rgb = new Uint8Array(width * height * 3);
    for (let source = 0, target = 0; source < data.length; source += 4, target += 3) {
      rgb[target] = data[source];
      rgb[target + 1] = data[source + 1];
      rgb[target + 2] = data[source + 2];
    }
    const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const previewUrl = png ? URL.createObjectURL(png) : null;
    if (previewUrl) state.objectUrls.push(previewUrl);
    return { rgb, previewUrl };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* --------------------------------------------------------------- plumbing */

/** @param {Mode} mode */
function setMode(mode) {
  state.mode = mode;
  clearResult();
  setStatus('');
  for (const tab of ui.tabs) {
    const active = tab.dataset.mode === mode;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  if (mode === 'cdr') {
    ui.dropTitle.textContent = 'Перетащите .cdr сюда';
    ui.dropFormats.textContent = '.cdr — CorelDRAW X7 … 2026, ZCF-контейнер';
    ui.file.accept = '.cdr,application/zip';
    ui.examples.hidden = false;
  } else {
    ui.dropTitle.textContent = 'Перетащите .svg сюда';
    ui.dropFormats.textContent = '.svg — векторный файл для растровой сборки CDR';
    ui.file.accept = '.svg,image/svg+xml';
    ui.examples.hidden = true;
  }
}

/**
 * @param {File} file
 */
async function handleFile(file) {
  const { ext } = splitName(file.name);
  if (ext === '.svg' || file.type === 'image/svg+xml') {
    if (state.mode !== 'svg') setMode('svg');
    await loadSvg(file);
    return;
  }
  if (state.mode !== 'cdr') setMode('cdr');
  await loadCdr(file);
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {number} value
 * @returns {string}
 */
function round(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace('.0', '');
}

/**
 * @param {number} count
 * @param {string} one
 * @param {string} few
 * @param {string} many
 */
function plural(count, one, few, many) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

/* ------------------------------------------------------------------ events */

for (const tab of ui.tabs) {
  tab.addEventListener('click', () => setMode(/** @type {Mode} */ (tab.dataset.mode)));
}

ui.browse.addEventListener('click', (event) => {
  event.stopPropagation();
  ui.file.click();
});

ui.drop.addEventListener('click', () => ui.file.click());
ui.drop.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    ui.file.click();
  }
});

ui.file.addEventListener('change', () => {
  const file = ui.file.files?.[0];
  if (file) void handleFile(file);
  ui.file.value = '';
});

for (const type of ['dragenter', 'dragover']) {
  ui.drop.addEventListener(type, (event) => {
    event.preventDefault();
    ui.drop.classList.add('is-over');
  });
}
for (const type of ['dragleave', 'drop']) {
  ui.drop.addEventListener(type, (event) => {
    event.preventDefault();
    ui.drop.classList.remove('is-over');
  });
}
ui.drop.addEventListener('drop', (event) => {
  const file = event.dataTransfer?.files?.[0];
  if (file) void handleFile(file);
});

window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => event.preventDefault());

ui.reset.addEventListener('click', () => {
  clearResult();
  setStatus('');
});

// The preview toggles between our SVG and the difference map, so the "score"
// above can be inspected instead of taken on faith.
ui.diffToggle.addEventListener('click', () => {
  const fidelity = state.fidelity;
  const image = ui.preview.querySelector('img');
  if (!fidelity || !image) return;
  fidelity.showingDiff = !fidelity.showingDiff;
  image.src = fidelity.showingDiff ? fidelity.diffUrl : fidelity.svgUrl;
  image.alt = fidelity.showingDiff
    ? 'Различия с превью CorelDRAW'
    : `Страница ${state.page}`;
  ui.diffToggle.textContent = fidelity.showingDiff ? 'Показать результат' : 'Показать различия';
  ui.diffToggle.setAttribute('aria-pressed', String(fidelity.showingDiff));
});

/**
 * Demo files come from the corpus served next to the app.
 *
 * @returns {Promise<void>}
 */
async function loadExamples() {
  try {
    const response = await fetch('/api/samples');
    if (!response.ok) return;
    /** @type {{file: string, label: string, note: string, size: number}[]} */
    const samples = await response.json();
    ui.chips.replaceChildren();
    for (const sample of samples) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.textContent = sample.label;
      chip.title = `${sample.file} · ${formatBytes(sample.size)} · ${sample.note}`;
      chip.addEventListener('click', async () => {
        chip.disabled = true;
        try {
          const fileResponse = await fetch(`/samples/${sample.file}`);
          if (!fileResponse.ok) throw new Error(`HTTP ${fileResponse.status}`);
          const bytes = new Uint8Array(await fileResponse.arrayBuffer());
          const file = new File([bytes], sample.file, { type: 'application/zip' });
          await handleFile(file);
        } catch (error) {
          setStatus(`Не удалось загрузить пример: ${messageOf(error)}`, 'error');
        } finally {
          chip.disabled = false;
        }
      });
      ui.chips.append(chip);
    }
  } catch {
    /* examples are optional */
  }
}

setMode('cdr');
void loadExamples();
