/**
 * LibCDR web app — UI glue only.
 *
 * All document work lives in `convert.js` / `svg-to-cdr.js`; this file wires the
 * DOM, drag & drop and downloads around them.
 */

import { bitmapToPng, cmykToCss, inkTargetsFor, BinaryError } from '../js/src/index.js';
import { approximateSpotCmyk } from '../js/src/payload/common.js';
import {
  openDocument,
  describe,
  pageSvg,
  pageObjects,
  chunkTree,
  bitmapPreview,
  splitName,
  formatBytes,
} from './convert.js';
import {
  PX_PER_MM,
  actualView,
  boxPercent,
  boxView,
  centredView,
  clampView,
  fitView,
  hitTest,
  matchesRow,
  objectRows,
  panView,
  percentForScale,
  scaleForPercent,
  stagePointToMm,
  zoomView,
} from './viewer.js';
import {
  RASTER_TEMPLATES,
  VECTOR_TEMPLATE,
  VECTOR_MARGIN_MM,
  PATH_TEMPLATE,
  buildRasterCdr,
  buildVectorCdr,
} from './svg-to-cdr.js';
import {
  compareColumns,
  comparePixels,
  contentCrop,
  diffOverlay,
  pngDataUrl,
  previewPng,
  regionStats,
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
  viewer: $('viewer'),
  toolbar: $('viewer-toolbar'),
  stage: $('viewer-stage'),
  pageEl: $('viewer-page'),
  image: /** @type {HTMLImageElement} */ ($('viewer-image')),
  overlay: $('viewer-overlay'),
  hover: $('viewer-hover'),
  hint: $('viewer-hint'),
  zoomLabel: $('zoom-label'),
  zoomIn: /** @type {HTMLButtonElement} */ ($('zoom-in')),
  zoomOut: /** @type {HTMLButtonElement} */ ($('zoom-out')),
  zoomFit: /** @type {HTMLButtonElement} */ ($('zoom-fit')),
  zoomActual: /** @type {HTMLButtonElement} */ ($('zoom-actual')),
  pageGroup: $('viewer-pages'),
  pagePrev: /** @type {HTMLButtonElement} */ ($('page-prev')),
  pageNext: /** @type {HTMLButtonElement} */ ($('page-next')),
  pageLabel: $('page-label'),
  corelView: /** @type {HTMLButtonElement} */ ($('view-corel')),
  selectionClear: /** @type {HTMLButtonElement} */ ($('selection-clear')),
  selection: $('selection'),
  selectionInk: $('selection-ink'),
  objectFilter: /** @type {HTMLInputElement} */ ($('object-filter')),
  objects: $('objects'),
  objectList: $('object-list'),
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
  /** @type {{page: number, svg: string|null, sizeMm: {width: number, height: number}, frame?: 'page'|'content'}[]} */
  pages: [],
  /** @type {string|null} object URL of the SVG a user dropped, kept for the round-trip score */
  sourceSvgUrl: null,
  page: 1,
  includeUnplacedVectors: true,
  experimentalContainerClips: false,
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

/**
 * The page viewer: what is on the stage, at which zoom, and what is selected.
 *
 * `size` is in *page units* — millimetres for a CDR page, CSS pixels for a
 * plain SVG — and `mmPerUnit` converts a unit into millimetres, which is what
 * turns a scale into a percentage ("100 %" = 96 dpi).
 */
const viewer = {
  page: 1,
  size: { width: 210, height: 297 },
  mmPerUnit: 1,
  view: { scale: PX_PER_MM, x: 0, y: 0 },
  /** @type {{x: number, y: number, view: {scale: number, x: number, y: number}, moved: number}|null} */
  drag: null,
  /** @type {number|null} */
  selection: null,
  /** @type {Map<number, import('../js/src/model/document.js').CdrObject>} */
  objects: new Map(),
  /** object URL of the page currently on the stage */
  pageUrl: /** @type {string|null} */ (null),
  /** data URL of CorelDRAW's own thumbnail for the page, once measured */
  corelUrl: /** @type {string|null} */ (null),
  /** pointers currently down on the stage, by pointerId (pinch needs them) */
  pointers: /** @type {Map<number, {x: number, y: number}>} */ (new Map()),
  /** the pinch in progress: finger distance and midpoint, or null */
  pinch: /** @type {{distance: number, mid: {x: number, y: number}}|null} */ (null),
  /** object-list rows paired with their <li>, so the filter can hide them */
  rowItems:
    /** @type {Array<{item: HTMLLIElement, row: ReturnType<typeof objectRows>[number]}>} */ ([]),
  showingCorel: false,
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

/** @param {import('../js/src/model/document.js').TextSourceIssueCounts} issues */
function describeTextSourceIssues(issues) {
  const count = issues.unavailable + issues.invalid + issues.empty + issues.skipped + issues.truncated;
  return { count, detail: `недоступны ${issues.unavailable} · ошибки разбора ${issues.invalid} · пусты или не распознаны ${issues.empty} · пропущены ${issues.skipped} · обрезаны ${issues.truncated}` };
}

/** @param {ReturnType<import('../js/src/model/document.js').CdrDocument['diagnostics']>['unassignedTextSources']} sources */
function describeUnassignedTextSources(sources) {
  return { count: sources.page + sources.master + sources.outside + sources.unknown,
    detail: `страницы ${sources.page} · мастер ${sources.master} · вне страниц ${sources.outside} · область неизвестна ${sources.unknown}` };
}

/** @param {string} label @param {string} value @param {string} [tone] @returns {HTMLElement} */
function fact(label, value, tone) {
  const wrapper = document.createElement('div');
  if (tone) wrapper.className = `is-${tone}`;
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
  state.includeUnplacedVectors = true;
  state.experimentalContainerClips = false;
  ui.result.hidden = true;
  viewer.objects = new Map();
  viewer.selection = null;
  viewer.pageUrl = null;
  viewer.corelUrl = null;
  viewer.showingCorel = false;
  viewer.page = 1;
  ui.corelView.disabled = true;
  ui.corelView.setAttribute('aria-pressed', 'false');
  ui.corelView.textContent = 'Эскиз Corel';
  viewer.drag = null;
  ui.pageEl.hidden = true;
  ui.image.removeAttribute('src');
  ui.overlay.hidden = true;
  ui.hover.hidden = true;
  ui.toolbar.hidden = true;
  ui.hint.hidden = true;
  ui.selection.hidden = true;
  ui.selectionClear.hidden = true;
  ui.objects.hidden = true;
  ui.objectList.replaceChildren();
  ui.pageGroup.hidden = true;
  ui.facts.replaceChildren();
  ui.notice.hidden = true;
  ui.notice.replaceChildren();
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

/** Build preview frames consistently with the provisional-vector visibility option. */
function makeCdrPageEntries(doc) {
  return doc.pages.map((page) => {
    // A page whose drawing lives entirely on the pasteboard (modern Corel
    // files do this) would open as a blank sheet: frame the content instead
    // and size the stage by the framed area, not the sheet.
    const frame = doc.pageFrame(page.index, { includeUnplacedVectors: state.includeUnplacedVectors });
    let sizeMm = { width: page.size?.width ?? 0, height: page.size?.height ?? 0 };
    if (frame === 'content') {
      const box = doc.contentBox(page.index, { includeUnplacedVectors: state.includeUnplacedVectors });
      if (box) {
        const { width: w, height: h } = sizeMm;
        sizeMm = {
          width: Math.max(w / 2, box.x + box.width) - Math.min(-w / 2, box.x),
          height: Math.max(h / 2, box.y + box.height) - Math.min(-h / 2, box.y),
        };
      }
    }
    return { page: page.index, svg: null, sizeMm, frame };
  });
}

/* -------------------------------------------------------------- CDR → SVG */

/**
 * @param {File} file
 */
async function loadCdr(file) {
  clearResult();
  setStatus('Разбираем контейнер и строим граф документа…');
  let doc;
  let info;
  let bytes;
  try {
    // Reject oversized uploads before File.arrayBuffer allocates a copy.
    if (file.size > 128 * 1024 * 1024) throw new Error('размер CDR превышает 128 МиБ');
    bytes = await readFileBytes(file);
    doc = openDocument(bytes);
    info = describe(doc);
  } catch (error) {
    setStatus(`Не удалось прочитать файл: ${messageOf(error)}`, 'error');
    return;
  }
  state.doc = doc;
  state.info = info;
  state.fileName = file.name;
  // Pages are exported on first use: a ten-page document with rasters would
  // otherwise pay for all ten SVGs before the first one is on screen.
  state.pages = makeCdrPageEntries(doc);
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
  if (info.diagnosticsError !== null) {
    ui.facts.append(fact('Диагностика', 'Ошибка', 'warn'));
  }
  const unsupported = info.diagnostics?.unsupported ?? 0;
  if (unsupported > 0) {
    // Say it out loud: a file that draws nothing is a decoder gap, not a bug
    // in the viewer, and the count is what a bug report needs.
    ui.facts.append(fact('Без геометрии', String(unsupported), 'warn'));
  }
  const guides = info.diagnostics?.guides ?? 0;
  if (guides > 0) {
    // Understood but not printed: saying so keeps them out of the "lost" tally
    // without pretending they were drawn.
    ui.facts.append(fact('Направляющие', String(guides)));
  }
  const unknownChunkCount = info.diagnostics?.unknownChunkCount ?? 0;
  if (unknownChunkCount) {
    ui.facts.append(fact('Неразобранные чанки', String(unknownChunkCount), 'warn'));
  }
  const pageSizeConflicts = info.diagnostics?.pageSizeCandidates.conflicts ?? [];
  if (pageSizeConflicts.length) {
    ui.facts.append(fact('Размеры страниц: возможные расхождения', String(pageSizeConflicts.length), 'warn'));
  }
  const salvaged = info.diagnostics?.salvaged ?? 0;
  if (salvaged > 0) {
    ui.facts.append(fact('Вне слоёв', String(salvaged), 'warn'));
  }
  const outsidePage = info.diagnostics?.outsidePage ?? 0;
  if (outsidePage > 0) {
    // Decoded and drawable, just not on the sheet: the viewer frames the
    // content so it is seen, and this fact says why the frame is not the page.
    ui.facts.append(fact('Вне листа', String(outsidePage), 'warn'));
  }
  const fallback = info.diagnostics?.geometryFallbacks;
  if (fallback && (fallback.shifted || fallback.stretched || fallback.synthesized)) {
    ui.facts.append(fact('Приближённая геометрия',
      `смещено ${fallback.shifted} · растянуто ${fallback.stretched} · восстановлено ${fallback.synthesized}`, 'warn'));
  }
  const textFallbacks = info.diagnostics?.textFallbacks;
  if (textFallbacks && (textFallbacks.spndStyle || textFallbacks.documentSize || textFallbacks.missingSize)) {
    ui.facts.append(fact('Текст: предположения',
      `стиль ${textFallbacks.spndStyle} · общий размер ${textFallbacks.documentSize} · неизвестный размер ${textFallbacks.missingSize}`, 'warn'));
  }
  const textSourceIssues = info.diagnostics ? describeTextSourceIssues(info.diagnostics.textDecoding.sourceIssues) : null;
  if (textSourceIssues?.count) {
    ui.facts.append(fact('Текстовые записи: требуют проверки', String(textSourceIssues.count), 'warn'));
  }
  const unassignedText = info.diagnostics?.unassignedTextSources;
  const unassignedSummary = unassignedText ? describeUnassignedTextSources(unassignedText) : null;
  if (unassignedText && (!unassignedText.available || unassignedSummary?.count)) {
    ui.facts.append(fact('Текстовые записи вне объектов', unassignedText.available ? String(unassignedSummary.count) : 'не проверены', 'warn'));
  }
  const uniformStyleObjects = info.diagnostics?.textLayout.uniformStyleObjects ?? 0;
  if (uniformStyleObjects) {
    ui.facts.append(fact('Текст: неполное оформление', String(uniformStyleObjects), 'warn'));
  }
  if (info.diagnostics?.unplacedVectorObjects) {
    ui.facts.append(fact('Неприкреплённые векторы', String(info.diagnostics.unplacedVectorObjects), 'warn'));
  }
  const containerFills = info.diagnostics?.containerFills;
  if (containerFills && (containerFills.resolved || containerFills.unresolved)) {
    ui.facts.append(fact('Контейнеры: обрезка по умолчанию отключена',
      `связано ${containerFills.resolved} · не распознано ${containerFills.unresolved} · вложено ${containerFills.nested}`, 'warn'));
  }
  const paragraphFrames = info.diagnostics?.textLayout.paragraphFrames ?? 0;
  if (paragraphFrames) {
    ui.facts.append(fact('Абзацный текст: без вёрстки', String(paragraphFrames), 'warn'));
  }
  const master = info.diagnostics?.master;
  const masterSourceIssues = master ? describeTextSourceIssues(master.textDecoding.sourceIssues) : null;
  const hasTextEvidence = Boolean(info.diagnostics?.textDecoding.textObjects || master?.textDecoding.textObjects ||
    textSourceIssues?.count || masterSourceIssues?.count || unassignedSummary?.count);
  if (hasTextEvidence && info.diagnostics?.textLinks.checked === false) {
    ui.facts.append(fact('Текстовые ссылки', 'не проверены', 'warn'));
  }
  if (master && (master.drawable || master.unsupported || master.chunks)) {
    ui.facts.append(fact('Мастер-страница',
      `содержимое ${master.drawable} · без геометрии ${master.unsupported} · неразобранные чанки ${master.chunks}`, 'warn'));
  }
  const spotColors = info.diagnostics?.spotColors;
  if (spotColors?.objects) {
    ui.facts.append(fact('Плашечные цвета', String(spotColors.objects), 'warn'));
  }
  const textSpotCount = info.diagnostics?.textSpotColors.objects ?? 0;
  const masterTextSpotCount = master?.textSpotColors.objects ?? 0;
  if (textSpotCount || masterTextSpotCount) {
    ui.facts.append(fact('Плашечные цвета текста', `${textSpotCount} · мастер ${masterTextSpotCount}`, 'warn'));
  }
  const effects = info.diagnostics?.transparencyEffects;
  const unrenderedTransparency = (effects?.gradient ?? 0) + (effects?.other ?? 0);
  if (unrenderedTransparency > 0) {
    ui.facts.append(fact('Прозрачность не рисуем', String(unrenderedTransparency), 'warn'));
  }
  const patternFills = info.diagnostics?.patternFills ?? 0;
  if (patternFills > 0) {
    // The records exist (pattern / bitmap fills) but are not painted yet:
    // name the loss instead of letting the shapes look merely unfilled.
    ui.facts.append(fact('Паттерны не рисуем', String(patternFills), 'warn'));
  }
  if (info.bitmapError !== null) {
    ui.facts.append(fact('Растры', 'Ошибка чтения', 'warn'));
  }
  if (info.bitmaps.length > 0) {
    ui.facts.append(
      fact('Растры', `${info.bitmaps.length} · ${info.bitmaps[0].width}×${info.bitmaps[0].height}`),
    );
  }
  if (info.fonts.length > 0) {
    ui.facts.append(fact('Шрифты', info.fonts.slice(0, 3).join(', ')));
  }
  if (info.colorProfile?.cmyk) {
    // The document names its press; that is what the CMYK preview is printed
    // through, so it explains a colour that looks "off" in another viewer.
    const { cmyk, rgb } = info.colorProfile;
    ui.facts.append(fact('CMYK-профиль', cmyk.replace(' (ECI)', '')));
    if (rgb) ui.facts.append(fact('RGB-профиль', rgb));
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

  // Unhide first: the viewer fits the page to the stage it can measure.
  ui.result.hidden = false;
  selectPage(state.page);

  const primary = action('Скачать SVG');
  primary.classList.add('btn-primary');
  primary.addEventListener('click', () => {
    const current = state.pages.find((entry) => entry.page === state.page);
    if (!current) return;
    const suffix = state.pages.length > 1 ? `-page${current.page}` : '';
    download(new Blob([svgForPage(current)], { type: 'image/svg+xml' }), `${base}${suffix}.svg`);
  });
  ui.actions.append(primary);

  if (info.diagnostics?.unplacedVectorObjects) {
    const toggle = action('Скрыть неприкреплённые векторы');
    toggle.setAttribute('aria-pressed', 'false');
    toggle.title = 'Расположение этих объектов не подтверждено; скрытие может убрать часть рисунка';
    toggle.addEventListener('click', () => {
      state.includeUnplacedVectors = !state.includeUnplacedVectors;
      toggle.textContent = state.includeUnplacedVectors ? 'Скрыть неприкреплённые векторы' : 'Показать неприкреплённые векторы';
      toggle.setAttribute('aria-pressed', String(!state.includeUnplacedVectors));
      state.pages = makeCdrPageEntries(doc);
      selectPage(state.page);
    });
    ui.actions.append(toggle);
  }

  if (info.diagnostics?.containerFills.resolved) {
    const toggleClips = action('Включить экспериментальную обрезку контейнеров');
    toggleClips.setAttribute('aria-pressed', 'false');
    toggleClips.title = 'Приблизительная обрезка только части X7-контейнеров; результат может быть хуже оригинала';
    toggleClips.addEventListener('click', () => {
      state.experimentalContainerClips = !state.experimentalContainerClips;
      toggleClips.textContent = state.experimentalContainerClips ? 'Выключить экспериментальную обрезку контейнеров' : 'Включить экспериментальную обрезку контейнеров';
      toggleClips.setAttribute('aria-pressed', String(state.experimentalContainerClips));
      state.pages = makeCdrPageEntries(doc);
      selectPage(state.page);
    });
    ui.actions.append(toggleClips);
  }

  if (state.pages.length > 1) {
    const all = action('Скачать все страницы');
    all.addEventListener('click', () => {
      for (const entry of state.pages) {
        download(
          new Blob([svgForPage(entry)], { type: 'image/svg+xml' }),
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
  /** @type {HTMLElement} */
  let anchor = ui.actions;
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
    anchor.after(details);
    anchor = details;
  }
  const report = diagnosticsBlock(doc);
  if (report) {
    anchor.after(report);
    anchor = report;
  }

  if (info.bitmapError === null) renderRasters(doc);

  /** @type {string[]} */
  const notes = [];
  if (info.layout === 'legacy-x7') {
    notes.push(
      'Документ CorelDRAW X7 (CorelVersion 1500): блоки `LIST cmpr` распакованы, ' +
        'размеры чанков взяты из таблицы, заливка и обводка — из таблиц стилей `fild`/`outl`.',
    );
  }
  if (info.layout === 'raw-riff') {
    notes.push(
      'Файл без ZIP-контейнера (`RIFF CDRB`, CorelDRAW до X7): блоки `LIST cmpr` распакованы, ' +
        'обводка прочитана из позиционных записей `outl`/`fild`, а размер листа взят по границам ' +
        'рисунка — своей бумаги такой файл не хранит.',
    );
  }
  if (info.objects === 0) {
    // An empty page with no explanation is indistinguishable from a broken
    // viewer, so name what the parser did find: layers, and the chunks nothing
    // consumed — the one useful thing a bug report can carry.
    const layers = info.layers ?? 0;
    const chunks = (info.diagnostics?.unknownChunks ?? []).map(
      (entry) => `${entry.name} ×${entry.count}`,
    );
    const parts = [unassignedSummary?.count || (unassignedText && !unassignedText.available)
      ? 'На обычных страницах модель не обнаружила объектов; полнота содержимого не установлена'
      : 'На обычных страницах не найдено ни одного объекта: страница пустая'];
    if (layers > 0) parts.push(`${layers} ${plural(layers, 'слой', 'слоя', 'слоёв')} без содержимого`);
    if (chunks.length > 0) parts.push(`неразобранные чанки: ${chunks.join(', ')}`);
    notes.push(`${parts.join(' · ')}.`);
  }
  if ((info.diagnostics?.unsupported ?? 0) > 0) {
    notes.push(
      `${info.diagnostics.unsupported} объектов не удалось нарисовать: у них нет ни контура, ни растра, ни текста — они есть в списке, но на странице их не видно.`,
    );
  }
  if (unknownChunkCount && info.objects > 0) {
    notes.push(`Не разобрано ${unknownChunkCount} ${plural(unknownChunkCount, 'чанк', 'чанка', 'чанков')} на обычных страницах. Их имена и пути приведены в диагностике; часть записей может быть служебной.`);
  }
  if (pageSizeConflicts.length) {
    const examples = pageSizeConflicts.slice(0, 3).map((entry) =>
      `стр. ${entry.page}: модель ${round(entry.modelMm.width)} × ${round(entry.modelMm.height)} мм, кандидат ${round(entry.candidateMm.width)} × ${round(entry.candidateMm.height)} мм`).join('; ');
    notes.push(`Возможное расхождение размеров страниц (${pageSizeConflicts.length}): ${examples}${pageSizeConflicts.length > 3 ? '; остальные — в диагностике' : ''}. Размеры-кандидаты не применены; для raw RIFF рамка может намеренно строиться по рисунку.`);
  }
  if (info.bitmaps.length > 0) {
    notes.push(
      'Растры попадают в SVG как встроенные PNG (до 512 px по длинной стороне); ' +
        'полноразмерные копии — ниже.',
    );
  }
  if (textFallbacks && (textFallbacks.spndStyle || textFallbacks.documentSize || textFallbacks.missingSize)) {
    notes.push(`Оформление текста определено предположительно: стиль по spnd — ${textFallbacks.spndStyle}, размер по общему значению — ${textFallbacks.documentSize}, неизвестный размер — ${textFallbacks.missingSize}. Для неизвестного размера SVG использует 12 pt; возможны неверные размеры или начертание.`);
  }
  if (unassignedText && !unassignedText.available) {
    notes.push('Записи txsm вне объектов не проверены: дерево RIFF недоступно.');
  } else if (unassignedSummary?.count) {
    notes.push(`Текстовые записи вне разобранных объектов: ${unassignedSummary.count} (${unassignedSummary.detail}). Они не показаны как текст; их назначение не установлено. Эти записи могут также входить в неразобранные чанки.`);
  }
  if (unassignedText?.available && unassignedText.riffWarnings) {
    notes.push(`При разборе дерева RIFF получены предупреждения: ${unassignedText.riffWarnings}. Учёт текстовых записей может быть неполным, даже если найдено ноль записей вне объектов.`);
  }
  if (textSourceIssues?.count) {
    notes.push(`Текстовые записи требуют проверки: ${textSourceIssues.count} (${textSourceIssues.detail}). Пустая запись может быть намеренной; пропущенные записи не проверены после уже найденного текста.`);
  }
  if (uniformStyleObjects) {
    notes.push(`Текстовых объектов: ${uniformStyleObjects}. SVG частично воспроизводит размеры, начертания, шрифты, простое подчёркивание, сплошные непрозрачные цвета и простые обводки фрагментов; центрирование, выравнивание вправо и абсолютный межстрочный интервал поддерживаются только для части художественного текста. Плашечные краски заменяются приближёнными составными цветами; другие подчёркивания, зачёркивание и надчёркивание, оттенки не 100 %, другие заливки и обводки, а также вёрстка могут передаваться неверно. Это не означает, что каждый объект содержит разные стили.`);
  }
  if (hasTextEvidence && info.diagnostics?.textLinks.checked === false) {
    notes.push('Ссылочные свойства текста не проверяются и не экспортируются в SVG. Это ограничение не означает, что ссылки присутствуют.');
  }
  const decodingObjects = info.diagnostics?.textDecoding.textObjects ?? 0;
  if (decodingObjects) {
    notes.push(`Текстовых объектов с возможными ошибками декодирования: ${decodingObjects}. Часть текстов читается по дескрипторам, остальные — эвристически; ошибки декодирования по-прежнему возможны. Счётчик не означает, что все объекты содержат ошибки.`);
  }
  if (info.diagnostics?.unplacedVectorObjects) {
    notes.push('Объекты из clpt/vect размещены предварительно на первой странице. Их можно скрыть кнопкой; это также может скрыть часть рисунка. Экспериментальная обрезка поддерживает лишь некоторые контейнеры, может ухудшить изображение и не меняет список объектов.');
  }
  if (paragraphFrames) {
    notes.push(`Абзацных текстовых рамок: ${paragraphFrames}. Размеры прочитаны: ${info.diagnostics.textLayout.paragraphFrameSizeDecoded}; не определены: ${info.diagnostics.textLayout.paragraphFrameSizeUnresolved}. JSON стиля рамки прочитан: ${info.diagnostics.textLayout.paragraphFrameStyleJsonParsed}; не прочитан: ${info.diagnostics.textLayout.paragraphFrameStyleJsonUnresolved}. SVG не выполняет перенос и выравнивание по рамке; расположение строк может отличаться от оригинала.`);
  }
  if (master?.drawable) {
    const text = master.textFallbacks;
    notes.push(`На мастер-странице есть ${master.drawable} объектов с содержимым; обычный просмотр и SVG их не включают. Их принадлежность страницам не определена.` +
      (text.spndStyle || text.documentSize || text.missingSize
        ? ` Текст на мастер-странице: стиль по spnd — ${text.spndStyle}, общий размер — ${text.documentSize}, неизвестный размер — ${text.missingSize}.` : '') +
      (master.textLayout.paragraphFrames ? ` Абзацных рамок без вёрстки — ${master.textLayout.paragraphFrames}.` : '') +
      (master.textLayout.uniformStyleObjects ? ` Текстовых объектов с неполным оформлением — ${master.textLayout.uniformStyleObjects}.` : '') +
      (master.textDecoding.textObjects ? ` Текстовых объектов с возможными ошибками декодирования — ${master.textDecoding.textObjects}.` : ''));
  }
  if (master) {
    const issues = describeTextSourceIssues(master.textDecoding.sourceIssues);
    if (issues.count) notes.push(`Мастер-страница: текстовых записей требуют проверки — ${issues.count} (${issues.detail}). Пустая запись может быть намеренной; пропущенные записи не проверены.`);
  }
  if (master && (master.unsupported || master.chunks)) {
    notes.push(`Мастер-страница: ${master.unsupported} ${plural(master.unsupported, 'объект', 'объекта', 'объектов')} без контура, растра или текста; неразобранных чанков — ${master.chunks}. Некоторые записи могут быть служебными; их назначение не установлено.`);
  }
  if (unrenderedTransparency > 0) {
    notes.push(`Неоднородная прозрачность: ${unrenderedTransparency} ${plural(unrenderedTransparency, 'объект', 'объекта', 'объектов')}; эффект сохранён в модели, но пока не отображается в SVG.`);
  }
  if (textSpotCount || masterTextSpotCount) {
    notes.push(`Распознаны плашечные фрагменты текста: ${textSpotCount} объектов, мастер — ${masterTextSpotCount}. SVG использует приближённую составную альтернативу; счётчик неполный и не включает неразобранные записи и оттенки не 100 %.`);
  }
  if (info.diagnostics?.spotColors?.objects) {
    const spot = info.diagnostics.spotColors;
    notes.push(`Плашечные цвета: ${spot.objects} объектов. Вместо краски используется приближённый составной цвет; для CMYK-альтернатив оттенок приближённо применяется, для RGB-альтернатив не применяется${spot.tinted ? ` (${spot.tinted} ${plural(spot.tinted, 'объект', 'объекта', 'объектов')} с оттенком не 100 %)` : ''}${spot.missingAlternate ? `; у ${spot.missingAlternate} ${plural(spot.missingAlternate, 'объекта', 'объектов', 'объектов')} альтернативный цвет не распознан` : ''}.`);
  }
  if (info.diagnosticsError !== null) {
    notes.push(`Не удалось выполнить диагностику разбора: ${info.diagnosticsError}. Полнота отображения неизвестна.`);
  }
  if (info.bitmapError !== null) {
    notes.push(`Не удалось прочитать растры: ${info.bitmapError}. Наличие и полнота растров неизвестны.`);
  }
  if (info.warnings.length > 0) {
    notes.push(`Предупреждения парсера: ${info.warnings.join('; ')}`);
  }
  setNotice(notes);

  setStatus(
    `Готово: ${info.objects} ${plural(info.objects, 'объект', 'объекта', 'объектов')} на ${info.pages} ${plural(info.pages, 'странице', 'страницах', 'страницах')}.`,
    'ok',
  );
}

/**
 * What the parser understood, as a fold-out block.
 *
 * Every number here is something the viewer could not show if it were wrong:
 * the `loda` type histogram says which shapes the decoder recognises, and the
 * unconsumed chunk list says what to look at next when a file is only half
 * drawn. Kept behind a `<details>` so it never competes with the drawing.
 *
 * @param {import('../js/src/index.js').CdrDocument} doc
 * @returns {HTMLElement|null}
 */
function diagnosticsBlock(doc) {
  let report;
  try {
    report = doc.diagnostics();
  } catch {
    return null;
  }
  const unassigned = describeUnassignedTextSources(report.unassignedTextSources);
  if (report.objects === 0 && report.unknownChunks.length === 0 &&
      report.master.drawable === 0 && report.master.unsupported === 0 && report.master.chunks === 0 &&
      report.unassignedTextSources.available && !report.unassignedTextSources.riffWarnings && !unassigned.count) return null;
  const details = document.createElement('details');
  details.className = 'tree';
  details.id = 'diagnostics';
  const summary = document.createElement('summary');
  summary.textContent = 'Диагностика разбора: типы объектов и неразобранные чанки';
  const list = document.createElement('dl');
  list.className = 'diagnostics-list';
  /** @param {string} label @param {string} value */
  const row = (label, value) => {
    if (!value) return;
    const dt = document.createElement('dt');
    dt.textContent = label;
    const dd = document.createElement('dd');
    dd.textContent = value;
    list.append(dt, dd);
  };
  row(
    'Объекты',
    `${report.objects} всего · ${report.drawable} с геометрией · ${report.unsupported} без неё` +
      (report.guides > 0 ? ` · ${report.guides} направляющих (не печатаются)` : '') +
      (report.salvaged > 0 ? ` · ${report.salvaged} вне слоёв` : ''),
  );
  const kinds = Object.entries(report.kinds)
    .map(([kind, count]) => `${kind} ×${count}`)
    .join(', ');
  row('Виды', kinds);
  const types = Object.entries(report.types)
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([code, count]) => `${code} ×${count}`)
    .join(', ');
  row('Коды loda', types);
  const fallback = report.geometryFallbacks;
  if (fallback && (fallback.shifted || fallback.stretched || fallback.synthesized)) {
    row('Приближённая геометрия', `смещено ${fallback.shifted} · растянуто ${fallback.stretched} · восстановлено ${fallback.synthesized}`);
  }
  if (report.textFallbacks.spndStyle || report.textFallbacks.documentSize || report.textFallbacks.missingSize) {
    row('Текст: предположения', `стиль по spnd ${report.textFallbacks.spndStyle} · общий размер ${report.textFallbacks.documentSize} · неизвестный размер ${report.textFallbacks.missingSize}`);
  }
  if (report.textLayout.uniformStyleObjects) {
    row('Текст: неполное оформление', String(report.textLayout.uniformStyleObjects));
  }
  if (report.textDecoding.textObjects) {
    row('Текст: возможны ошибки декодирования', String(report.textDecoding.textObjects));
  }
  if (report.textSpotColors.objects || report.master.textSpotColors.objects) {
    row('Плашечные фрагменты текста (неполный учёт)', `объектов ${report.textSpotColors.objects} · сегментов ${report.textSpotColors.segments} · мастер: объектов ${report.master.textSpotColors.objects} · сегментов ${report.master.textSpotColors.segments}`);
  }
  if (!report.textLinks.checked) {
    row('Текстовые ссылки', 'не проверены и не экспортируются в SVG; наличие ссылок неизвестно');
  }
  if (!report.unassignedTextSources.available) {
    row('Текстовые записи вне объектов', 'не проверены: дерево RIFF недоступно');
  } else if (unassigned.count) {
    const examples = report.unassignedTextSources.examples.map(e => `@${e.chunkOffset} (${e.scope})`).join(', ');
    row('Текстовые записи вне объектов', `${unassigned.count} · ${unassigned.detail} · RIFF ${examples}${report.unassignedTextSources.truncated ? ' …' : ''}`);
  }
  if (report.unassignedTextSources.available && report.unassignedTextSources.riffWarnings) {
    row('Текстовые записи: дерево RIFF', `предупреждений ${report.unassignedTextSources.riffWarnings}; учёт может быть неполным`);
  }
  const textIssues = describeTextSourceIssues(report.textDecoding.sourceIssues);
  if (textIssues.count) row('Текстовые записи: требуют проверки', `${textIssues.count} · ${textIssues.detail}`);
  const masterTextIssues = describeTextSourceIssues(report.master.textDecoding.sourceIssues);
  if (masterTextIssues.count) row('Мастер-страница: текстовые записи требуют проверки', `${masterTextIssues.count} · ${masterTextIssues.detail}`);
  if (report.textLayout.paragraphFrames) {
    row('Абзацные рамки без вёрстки', String(report.textLayout.paragraphFrames));
  }
  if (report.pageSizeCandidates.conflicts.length) {
    row('Размеры страниц: кандидаты (не применены)', report.pageSizeCandidates.conflicts.slice(0, 10).map((entry) =>
      `стр. ${entry.page}: ${round(entry.modelMm.width)} × ${round(entry.modelMm.height)} → ${round(entry.candidateMm.width)} × ${round(entry.candidateMm.height)} мм${entry.rawRiff ? ' (raw RIFF)' : ''}`).join('; '));
  }
  if (report.master.drawable || report.master.unsupported || report.master.chunks) {
    const text = report.master.textFallbacks;
    row('Мастер-страница (не показана)', `${report.master.drawable} объектов с содержимым · без геометрии ${report.master.unsupported} · направляющих ${report.master.guides} · неразобранных чанков ${report.master.chunks} · текст: стиль по spnd ${text.spndStyle} · общий размер ${text.documentSize} · неизвестный размер ${text.missingSize} · абзацных рамок ${report.master.textLayout.paragraphFrames} · текстовых объектов с неполным оформлением ${report.master.textLayout.uniformStyleObjects} · возможны ошибки декодирования ${report.master.textDecoding.textObjects}`);
    if (report.master.unknownChunks.length) {
      row('Мастер-страница: не разобрано', report.master.unknownChunks.slice(0, 10)
        .map((entry) => `${entry.name} ×${entry.count} (${entry.path})`).join(', '));
    }
  }
  if (report.unknownChunks.length > 0) {
    const top = report.unknownChunks
      .slice(0, 10)
      .map((entry) => `${entry.name} ×${entry.count} (${entry.path})`)
      .join(', ');
    row('Не разобрано', top);
  }
  details.append(summary, list);
  return details;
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

/* ------------------------------------------------------------------ viewer */

/**
 * The stage's size in CSS pixels. The element must be laid out already; while
 * the result panel is hidden we fall back to something sane so the maths never
 * divides by zero.
 *
 * @returns {{width: number, height: number}}
 */
function stageSize() {
  const box = ui.stage.getBoundingClientRect();
  return {
    width: Math.max(160, Math.round(box.width)),
    height: Math.max(160, Math.round(box.height)),
  };
}

/**
 * Put the page on the stage at `view` (clamped so it can never be lost) and
 * update the readout.
 *
 * @param {{scale: number, x: number, y: number}} view
 */
function applyView(view) {
  const size = stageSize();
  viewer.view = clampView(view, viewer.size, size, 48);
  const { scale, x, y } = viewer.view;
  ui.pageEl.style.width = `${viewer.size.width * scale}px`;
  ui.pageEl.style.height = `${viewer.size.height * scale}px`;
  ui.pageEl.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  ui.zoomLabel.textContent = `${percentForScale(scale, viewer.mmPerUnit)} %`;
  // A selected box is positioned in percentages, so it follows for free.
  if (viewer.selection !== null) drawSelection();
}

/** Show the whole page. */
function fitPage() {
  applyView(fitView(viewer.size, stageSize(), 24));
}

/** Zoom to 100 %: one millimetre of paper on one millimetre of screen. */
function actualSize() {
  applyView(centredView(viewer.size, stageSize(), scaleForPercent(100, viewer.mmPerUnit)));
}

/**
 * @param {number} factor
 * @param {{x: number, y: number}} [anchor] stage pixels; defaults to the middle
 */
function zoomBy(factor, anchor) {
  const size = stageSize();
  applyView(zoomView(viewer.view, factor, anchor ?? { x: size.width / 2, y: size.height / 2 }));
}

/**
 * Show a page image on the stage.
 *
 * @param {string} url object URL of an SVG (or PNG)
 * @param {string} alt
 * @param {{width: number, height: number}} size page units
 * @param {number} mmPerUnit millimetres in one unit (1 for a CDR page)
 * @param {{fit?: boolean}} [options]
 */
function showPageImage(url, alt, size, mmPerUnit, options = {}) {
  viewer.size = size;
  viewer.mmPerUnit = mmPerUnit;
  ui.image.src = url;
  ui.image.alt = alt;
  ui.pageEl.hidden = false;
  ui.toolbar.hidden = false;
  ui.hint.hidden = false;
  ui.pageGroup.hidden = state.pages.length <= 1;
  ui.pageLabel.textContent = `${viewer.page} / ${Math.max(1, state.pages.length)}`;
  if (options.fit !== false) {
    // The result panel is already visible at this point, so the stage can be
    // measured right away; the extra frame only covers a browser that has not
    // laid the panel out yet.
    fitPage();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fitPage);
  }
}

/**
 * What a row is called when the document gives it no name of its own.
 *
 * CorelDRAW names most objects, but a shape drawn by hand usually arrives with
 * an empty name — showing a bare size would leave the list unreadable.
 *
 * @param {ReturnType<typeof objectRows>[number]} row
 * @returns {string}
 */
function rowLabel(row) {
  if (row.group) return 'Группа';
  if (row.text !== null) return 'Текст';
  if (row.bitmap) return 'Растр';
  switch (row.geometry) {
    case 'rect':
      return 'Прямоугольник';
    case 'ellipse':
      return 'Эллипс';
    case 'path':
      return 'Контур';
    default:
      return 'Объект';
  }
}

/** Rebuild the object list for the page on the stage. */
function renderObjects() {
  viewer.objects = new Map();
  viewer.rowItems = [];
  viewer.selection = null;
  ui.overlay.hidden = true;
  ui.hover.hidden = true;
  ui.selection.hidden = true;
  ui.selectionInk.hidden = true;
  ui.selectionInk.replaceChildren();
  ui.selectionClear.hidden = true;
  ui.objectList.replaceChildren();
  if (!state.doc) {
    ui.objects.hidden = true;
    return;
  }
  const roots = pageObjects(state.doc, viewer.page).filter(root => state.includeUnplacedVectors || !root.unplacedVectorContainer);
  if (roots.length === 0) {
    ui.objects.hidden = true;
    return;
  }
  for (const root of roots) {
    for (const object of root.walk()) viewer.objects.set(object.id, object);
  }
  const rows = objectRows(roots);
  // A filter only earns its space once the list is long enough to scroll.
  ui.objectFilter.hidden = rows.length <= 8;
  ui.objectFilter.value = '';
  ui.objectFilter.placeholder = 'Найти по имени или тексту';
  viewer.rowItems = [];
  const targets = inkTargetsFor(state.doc?.metadata?.colorProfile);
  for (const row of rows) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'object-row';
    button.dataset.id = String(row.id);
    button.style.setProperty('--depth', String(row.depth));
    // A dot of the object's own ink turns the list into a layer swatch column.
    const swatch = document.createElement('span');
    swatch.className = 'object-swatch';
    const ink = rowInk(viewer.objects.get(row.id), targets);
    if (ink?.to) {
      swatch.style.backgroundImage = `linear-gradient(90deg, ${ink.css}, ${ink.to})`;
      swatch.title = `${ink.label} → ${ink.toLabel}`;
    } else if (ink) {
      swatch.style.background = ink.css;
      swatch.title = ink.label;
    } else {
      swatch.classList.add('is-empty');
      swatch.title = 'без заливки';
    }
    const name = document.createElement('span');
    name.className = 'object-name';
    name.textContent = row.name || rowLabel(row);
    const meta = document.createElement('span');
    meta.className = 'object-meta';
    if (row.text) {
      meta.textContent = `«${row.text.length > 28 ? `${row.text.slice(0, 27)}…` : row.text}»`;
    } else if (row.box) {
      meta.textContent = `${round(row.box.width)} × ${round(row.box.height)} мм`;
    } else {
      meta.textContent = row.kind;
    }
    const score = document.createElement('span');
    score.className = 'object-score';
    score.hidden = true;
    button.append(swatch, name, meta, score);
    button.addEventListener('click', () => {
      selectObject(row.id);
      if (row.box) centreOn(row.box);
    });
    button.addEventListener('dblclick', () => frameObject(row.id));
    button.addEventListener('mouseenter', () => hoverObject(row.id));
    button.addEventListener('focus', () => hoverObject(row.id));
    button.addEventListener('mouseleave', () => hoverObject(null));
    button.addEventListener('blur', () => hoverObject(null));
    item.append(button);
    ui.objectList.append(item);
    viewer.rowItems.push({ item, row });
  }
  ui.objects.hidden = false;
}

/**
 * Hide the rows that do not match, and say how many survived.
 *
 * @param {string} query
 */
function filterObjects(query) {
  let shown = 0;
  for (const { item, row } of viewer.rowItems) {
    const match = matchesRow(row, query);
    item.hidden = !match;
    if (match) shown += 1;
  }
  ui.objectFilter.placeholder =
    query.trim() === '' ? 'Найти по имени или тексту' : `${shown} из ${viewer.rowItems.length}`;
}

/**
 * Zoom until one object fills the stage, the way double-clicking the page
 * zooms at a point: the row list becomes a way to inspect details.
 *
 * @param {number} id
 */
function frameObject(id) {
  const object = viewer.objects.get(id);
  const size = stageSize();
  if (!object?.bbox || !size.width || !size.height) return;
  selectObject(id);
  applyView(boxView(object.bbox, viewer.size, size, 32));
}

/**
 * Centre the current zoom on a box without changing the scale.
 *
 * @param {{x: number, y: number, width: number, height: number}} box page units
 */
function centreOn(box) {
  const size = stageSize();
  const { scale } = viewer.view;
  applyView({
    scale,
    x: size.width / 2 - (box.x + box.width / 2 + viewer.size.width / 2) * scale,
    y: size.height / 2 - (viewer.size.height / 2 - (box.y + box.height / 2)) * scale,
  });
}

/**
 * Highlight one object, or clear the highlight with `null`.
 *
 * @param {number|null} id
 */
function selectObject(id) {
  viewer.selection = id ?? null;
  const object = id === null ? null : viewer.objects.get(id);
  for (const button of ui.objectList.querySelectorAll('.object-row')) {
    if (!(button instanceof HTMLElement)) continue;
    button.classList.toggle('is-selected', button.dataset.id === String(id));
  }
  if (!object || !object.bbox) {
    ui.overlay.hidden = true;
    ui.selection.hidden = true;
    ui.selectionInk.hidden = true;
    ui.selectionInk.replaceChildren();
    ui.selectionClear.hidden = true;
    ui.selectionClear.setAttribute('aria-pressed', 'false');
    return;
  }
  drawSelection();
  ui.selectionClear.hidden = false;
  ui.selectionClear.setAttribute('aria-pressed', 'true');
  ui.selection.hidden = false;
  const row = viewer.rowItems.find((entry) => entry.row.id === object.id)?.row;
  const bits = [`Объект ${object.id}`, object.name || (row ? rowLabel(row) : 'объект')];
  if (object.text?.content) bits.push(`«${object.text.content.slice(0, 40)}»`);
  else bits.push(`${round(object.bbox.width)} × ${round(object.bbox.height)} мм`);
  ui.selection.textContent = bits.join(' · ');
  showInk(object);
}

/**
 * The selected object's ink, with the document's press behind the numbers.
 *
 * Reading a CMYK value off a drawing is the other thing a viewer is for: the
 * swatch is the colour our export paints, the text is what CorelDRAW stored.
 *
 * @param {any} object a raw `CdrObject`
 */
function showInk(object) {
  const targets = inkTargetsFor(state.doc?.metadata?.colorProfile);
  /** @type {Array<[string, any, string|null]>} */
  const entries = [];
  if (object.fillGradient?.stops?.length > 2) {
    // A three-stop ramp (a colour bar's tile is blue → white → blue) has no
    // "two ends" to show; list every stop with the position the file stores.
    object.fillGradient.stops.forEach((stop, index) => {
      if (!stop.color) return;
      const note = `${Math.round(stop.offset * 100)} %`;
      entries.push([index === 0 ? 'Заливка' : '', stop.color, index === 0 ? `фонтан, ${note}` : note]);
    });
  } else if (object.fillGradient?.from) {
    // A fountain has no single ink; show the ramp's two ends.
    entries.push(['Заливка', object.fillGradient.from, 'фонтан']);
    if (object.fillGradient.to) entries.push(['', object.fillGradient.to, '']);
  } else if (object.fill) {
    entries.push(['Заливка', object.fill, null]);
  }
  if (object.stroke?.color) {
    const width = object.stroke.widthMm;
    entries.push([
      'Обводка',
      object.stroke.color,
      width === null || width === undefined ? null : `${width.toFixed(width < 1 ? 2 : 1)} мм`,
    ]);
  }
  ui.selectionInk.replaceChildren();
  for (const [label, color, note] of entries) {
    const ink = previewInk(color, targets);
    if (!ink) continue;
    const group = document.createElement('span');
    group.className = 'ink';
    const chip = document.createElement('span');
    chip.className = 'ink-chip';
    chip.style.background = ink.css;
    chip.title = ink.css;
    const value = document.createElement('span');
    value.className = 'ink-value';
    value.textContent = [label, ink.label, note].filter(Boolean).join(' ');
    group.append(chip, value);
    ui.selectionInk.append(group);
  }
  const empty = entries.length === 0;
  ui.selectionInk.hidden = empty;
  if (empty) {
    ui.selectionInk.textContent = '';
    return;
  }
  // "Без заливки" is information too: an outline-only shape has to say so.
  if (!object.fill && !object.fillGradient && object.stroke) {
    const note = document.createElement('span');
    note.className = 'ink';
    note.textContent = 'без заливки';
    ui.selectionInk.prepend(note);
  }
}

/**
 * The ink for one row: a solid colour, or both ends of a fountain.
 *
 * @param {any} object
 * @param {ReturnType<typeof inkTargetsFor>|undefined} targets
 * @returns {{css: string, label: string, to?: string, toLabel?: string}|null}
 */
function rowInk(object, targets) {
  if (!object) return null;
  const gradient = object.fillGradient;
  if (gradient?.from && gradient.to) {
    const from = previewInk(gradient.from, targets);
    const to = previewInk(gradient.to, targets);
    if (!from || !to) return null;
    return { css: from.css, label: from.label, to: to.css, toLabel: to.label };
  }
  return object.fill ? previewInk(object.fill, targets) : null;
}

/**
 * A CSS swatch and a readable label for one stored colour.
 *
 * @param {any} color
 * @param {ReturnType<typeof inkTargetsFor>|undefined} targets
 * @returns {{css: string, label: string}|null}
 */
function previewInk(color, targets) {
  if (!color) return null;
  if (color.space === 'rgb' || 'r' in color) {
    const hex =
      '#' +
      [color.r, color.g, color.b]
        .map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, '0'))
        .join('');
    const label = color.spot ? `${color.spot.name} ${color.spot.tint}% (альтернатива ${hex.toUpperCase()})` : hex.toUpperCase();
    return { css: hex, label };
  }
  if (!('c' in color)) return null;
  const pct = (value) => Math.round(((value ?? 0) / 255) * 100);
  const process = `C${pct(color.c)} M${pct(color.m)} Y${pct(color.y)} K${pct(color.k)}`;
  const label = color.spot ? `${color.spot.name} ${color.spot.tint}% (альтернатива ${process})` : process;
  return { css: cmykToCss(approximateSpotCmyk(color), targets), label };
}

/** Position the highlight over the selected object's box. */
function drawSelection() {
  const object = viewer.selection === null ? null : viewer.objects.get(viewer.selection);
  if (!object?.bbox) {
    ui.overlay.hidden = true;
    return;
  }
  const percent = boxPercent(object.bbox, viewer.size);
  ui.overlay.hidden = false;
  ui.overlay.style.left = `${percent.left}%`;
  ui.overlay.style.top = `${percent.top}%`;
  ui.overlay.style.width = `${percent.width}%`;
  ui.overlay.style.height = `${percent.height}%`;
}

/**
 * Dashed outline around an object while its row is hovered.
 *
 * @param {number|null} id
 */
function hoverObject(id) {
  const object = id === null ? null : viewer.objects.get(id);
  if (!object?.bbox) {
    ui.hover.hidden = true;
    return;
  }
  const percent = boxPercent(object.bbox, viewer.size);
  ui.hover.hidden = false;
  ui.hover.style.left = `${percent.left}%`;
  ui.hover.style.top = `${percent.top}%`;
  ui.hover.style.width = `${percent.width}%`;
  ui.hover.style.height = `${percent.height}%`;
}

/**
 * A click (not a drag) on the stage selects the topmost object under it.
 *
 * @param {PointerEvent} event
 */
function handleStageClick(event) {
  if (!state.doc) return;
  const rect = ui.stage.getBoundingClientRect();
  const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
  const at = stagePointToMm(point, viewer.view, viewer.size);
  const roots = pageObjects(state.doc, viewer.page).filter(root => state.includeUnplacedVectors || !root.unplacedVectorContainer);
  const hit = hitTest(roots, at);
  selectObject(hit?.id ?? null);
}

/**
 * The SVG for one page, exported on first use and cached afterwards.
 *
 * @param {{page: number, svg: string|null, frame?: 'page'|'content'}} entry
 * @returns {string}
 */
function svgForPage(entry) {
  if (entry.svg === null) entry.svg = pageSvg(state.doc, entry.page, { frame: entry.frame, includeUnplacedVectors: state.includeUnplacedVectors, experimentalContainerClips: state.experimentalContainerClips });
  return entry.svg;
}

/**
 * Export the next page while the machine is idle, so paging feels instant.
 *
 * @param {number} page
 */
function warmNextPage(page) {
  const index = state.pages.findIndex((entry) => entry.page === page);
  const next = state.pages[index + 1];
  if (!next || next.svg !== null) return;
  const run = () => {
    try {
      svgForPage(next);
    } catch {
      /* a page that fails to export simply fails again when it is opened */
    }
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 2000 });
  else setTimeout(run, 400);
}

/**
 * @param {number} page
 */
function selectPage(page) {
  state.page = page;
  viewer.page = page;
  const entry = state.pages.find((candidate) => candidate.page === page);
  if (!entry) return;
  for (const button of ui.pageTabs.querySelectorAll('.page-tab')) {
    const isActive = button.textContent === `Страница ${page}`;
    button.classList.toggle('is-active', isActive);
    button.setAttribute('aria-selected', String(isActive));
  }
  // Free the previous page's blob, unless the difference map still points at
  // it (the toggle would then break).
  if (viewer.pageUrl && viewer.pageUrl !== state.fidelity?.svgUrl) {
    URL.revokeObjectURL(viewer.pageUrl);
  }
  const svgUrl = svgImageUrl(svgForPage(entry));
  viewer.pageUrl = svgUrl;
  // Use this page's own millimetres, not the document's first page.
  const { width, height } = entry.sizeMm ?? state.info?.pageSizeMm ?? { width: 0, height: 0 };
  showPageImage(svgUrl, `Страница ${page}`, { width, height }, 1);
  ui.caption.textContent =
    entry.frame === 'content'
      ? `Страница ${page} · содержимое вне листа · кадр ${round(width)} × ${round(height)} мм · SVG`
      : `Страница ${page} · ${round(width)} × ${round(height)} мм · SVG`;
  viewer.corelUrl = null;
  viewer.showingCorel = false;
  ui.corelView.disabled = true;
  ui.corelView.setAttribute('aria-pressed', 'false');
  ui.corelView.textContent = 'Эскиз Corel';
  ui.pageLabel.textContent = `${page} / ${Math.max(1, state.pages.length)}`;
  ui.pagePrev.disabled = page <= 1;
  ui.pageNext.disabled = page >= state.pages.length;
  renderObjects();

  // Corel's own thumbnail is the only ground truth we have for the page; score
  // against it in the background so the picture is never blocked by it.
  ui.tools.hidden = true;
  ui.fidelity.textContent = '';
  state.fidelity = null;
  const token = (state.fidelityToken += 1);
  warmNextPage(page);
  void measureFidelity(page, svgUrl, token, { width, height }).catch(() => {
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
async function measureFidelity(page, svgUrl, token, pageMm) {
  const doc = state.doc;
  if (!doc) return;
  let preview;
  try {
    preview = previewPng(doc, page);
  } catch (error) {
    if (!(error instanceof BinaryError)) throw error;
    const warning = `Эскиз Corel не показан: ${error.message}`;
    if (!doc.warnings.includes(warning)) doc.warnings.push(warning);
    if (token === state.fidelityToken) ui.caption.textContent += ` · ${warning}`;
    return;
  }
  if (!preview) return;
  const previewUrl = pngDataUrl(preview.bytes);
  const size = await imageSize(previewUrl);
  if (!size || size.width === 0 || size.height === 0) return;
  // Corel's own render of the page, one click away from ours.
  viewer.corelUrl = previewUrl;
  ui.corelView.disabled = false;
  const scored = await score(svgUrl, previewUrl, size.width, size.height, token, pageMm);
  if (!scored) return;
  showScore(scored, svgUrl, 'превью Corel', pageMm);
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
  showScore(
    { stats: { ...stats, coarse: false, height: plan.reference.height }, diffUrl },
    rebuiltUrl,
    'исходным SVG',
  );
}

/**
 * Rasterise both sides at one size and score them.
 *
 * Two shapes need care. A page much wider than it is tall — a 726 × 8 mm strip
 * of colour bars — is stored as a 256 × 2 thumbnail, so each bar is two pixels
 * wide and per-pixel comparison measures the resampler: those pages are scored
 * column by column, and `stats.coarse` says the preview was thinner than the
 * drawing even for that. And our SVG must be letterboxed by the page's own
 * proportions: its pixel size is a rounded number of pixels, and at thumbnail
 * scale that rounding squeezes the drawing horizontally.
 *
 * @param {string} oursUrl
 * @param {string} referenceUrl
 * @param {number} width
 * @param {number} height
 * @param {number} token guards against a page switch during the work
 * @param {{width: number, height: number}|null} [pageMm]
 * @returns {Promise<{stats: ReturnType<typeof compareColumns>, diffUrl: string,
 *   actual: Uint8ClampedArray, expected: Uint8ClampedArray, width: number}|null>}
 */
async function score(oursUrl, referenceUrl, width, height, token, pageMm = null) {
  const aspect = pageMm?.width && pageMm?.height ? pageMm.width / pageMm.height : 0;
  /** @type {ImageData|null} */
  let ours = null;
  /** @type {ImageData|null} */
  let theirs = null;
  try {
    [ours, theirs] = await Promise.all([
      rasterize(oursUrl, width, height, undefined, { aspect }),
      rasterize(referenceUrl, width, height),
    ]);
  } catch {
    return null;
  }
  if (!ours || !theirs || token !== state.fidelityToken) return null;

  const thin = height <= 4 && width / Math.max(1, height) >= 6;
  const stats = thin
    ? compareColumns(ours.data, theirs.data, width)
    : { ...comparePixels(ours.data, theirs.data), coarse: false, height };
  /** @type {string} */
  let diffUrl = '';
  try {
    diffUrl = pngUrlFromPixels(diffOverlay(ours.data, theirs.data), width, height);
  } catch {
    diffUrl = '';
  }
  if (token !== state.fidelityToken) return null;
  // The buffers are kept so each object can be scored on its own region; they
  // are a thumbnail (≈180 KB each) and released by the caller.
  return { stats, diffUrl, actual: ours.data, expected: theirs.data, width };
}

/**
 * Put a match percentage on every row of the object list.
 *
 * The whole page was scored already; the same two buffers answer the narrower
 * question "how does *this* object look against Corel?", which is what tells a
 * reader that the text is off while the rectangle is exact.
 *
 * @param {Uint8ClampedArray} actual our render, whole thumbnail
 * @param {Uint8ClampedArray} expected Corel's thumbnail, same size
 * @param {number} width thumbnail width in pixels
 * @param {{width: number, height: number}} page this page's size in millimetres
 */
function scoreObjects(actual, expected, width, page) {
  if (!page?.width) return;
  for (const button of ui.objectList.querySelectorAll('.object-row')) {
    if (!(button instanceof HTMLElement)) continue;
    const object = viewer.objects.get(Number(button.dataset.id));
    const badge = button.querySelector('.object-score');
    if (!object?.bbox || !(badge instanceof HTMLElement)) continue;
    const stats = regionStats(actual, expected, width, object.bbox, page);
    if (!stats) continue;
    badge.hidden = false;
    badge.textContent = `${stats.matchPct.toFixed(0)} %`;
    badge.dataset.tone = stats.matchPct >= 99 ? 'ok' : stats.matchPct >= 90 ? 'warn' : 'off';
    badge.title =
      `совпадение с превью Corel ${stats.matchPct.toFixed(1)} % · ` +
      `${stats.differingPixels} из ${stats.pixels} px · ` +
      `среднее отклонение ${stats.meanError.toFixed(1)}/255`;
  }
}

/**
 * @param {{stats: ReturnType<typeof compareColumns>, diffUrl: string,
 *   actual?: Uint8ClampedArray, expected?: Uint8ClampedArray, width?: number}} scored
 * @param {string} svgUrl what the toggle should restore
 * @param {string} reference what we compared against, for the label
 */
function showScore(scored, svgUrl, reference, pageMm = null) {
  const check = verdict(scored.stats, reference);
  ui.fidelity.textContent = check.label;
  ui.fidelity.dataset.tone = check.tone;
  ui.tools.hidden = false;
  // A page whose thumbnail has two rows cannot be judged bar by bar: saying so
  // is better than printing a number that is really about resampling.
  const coarse = Boolean(scored.stats.coarse);
  if (coarse) {
    ui.fidelity.textContent =
      `тонкая страница: превью ${scored.width}×${scored.stats.height} px ` +
      'слишком мелкое для попиксельной оценки — бары сверены по колонкам';
    ui.fidelity.dataset.tone = 'warn';
  }
  if (!coarse && scored.actual && scored.expected && state.doc && pageMm) {
    scoreObjects(scored.actual, scored.expected, scored.width, pageMm);
  }
  if (!scored.diffUrl) {
    state.fidelity = null;
    return;
  }
  state.fidelity = { svgUrl, diffUrl: scored.diffUrl, showingDiff: false };
  ui.diffToggle.textContent = 'Показать различия';
  ui.diffToggle.setAttribute('aria-pressed', 'false');
}

/**
 * Load an image, giving up instead of waiting forever.
 *
 * A page that never fires `load` (a broken blob, a browser that refuses the
 * SVG) must not leave the viewer hanging: after `timeout` the caller gets
 * `null` and carries on without the picture.
 *
 * @param {string} url
 * @param {number} [timeout] ms
 * @returns {Promise<HTMLImageElement|null>}
 */
function loadImage(url, timeout = 5000) {
  return new Promise((resolve) => {
    const image = new Image();
    let settled = false;
    /** @type {ReturnType<typeof setTimeout>} */
    let timer = setTimeout(() => {}, 0);
    /** @param {HTMLImageElement|null} value */
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    image.addEventListener('load', () => finish(image), { once: true });
    image.addEventListener('error', () => finish(null), { once: true });
    timer = setTimeout(() => finish(null), timeout);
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
 * @param {{aspect?: number}} [options] `aspect` letterboxes the image inside the
 *   canvas by the *page's* proportions instead of stretching it: an SVG's own
 *   pixel size is a rounded number of pixels, so at thumbnail scale that
 *   rounding is a visible horizontal squeeze.
 * @returns {Promise<ImageData|null>}
 */
async function rasterize(url, width, height, crop, options = {}) {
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
  const aspect = options.aspect ?? 0;
  if (aspect > 0) {
    const scale = Math.min(width / aspect, height);
    const drawWidth = scale * aspect;
    context.drawImage(image, (width - drawWidth) / 2, (height - scale) / 2, drawWidth, scale);
  } else {
    context.drawImage(image, 0, 0, width, height);
  }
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

  state.sourceSvgUrl = svgImageUrl(text);
  // Unhide before drawing: the viewer fits the page to the stage it measures.
  ui.result.hidden = false;
  // An SVG has no paper size, so the viewer works in its own pixels: 100 %
  // means one image pixel per screen pixel.
  const natural = await imageSize(state.sourceSvgUrl);
  showPageImage(
    state.sourceSvgUrl,
    'Исходный SVG',
    { width: natural?.width || 800, height: natural?.height || 600 },
    1 / PX_PER_MM,
  );
  ui.caption.textContent = 'Исходный SVG';
  ui.tools.hidden = true;
  ui.selection.hidden = true;
  ui.selectionClear.hidden = true;
  ui.objects.hidden = true;
  viewer.objects = new Map();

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
  const rebuiltUrl = svgImageUrl(pageSvg(built, built.pages[0]?.index ?? 1, { background: null }));
  const pageMm = built.pageSizeMm();
  viewer.page = built.pages[0]?.index ?? 1;
  showPageImage(
    rebuiltUrl,
    'Векторный CDR, прочитанный обратно',
    { width: pageMm.width, height: pageMm.height },
    1,
  );
  ui.pageGroup.hidden = true;
  ui.objects.hidden = true;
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
    showPageImage(
      previewUrl,
      'Растр, который попадёт в CDR',
      { width: template.width, height: template.height },
      1 / PX_PER_MM,
    );
    ui.pageGroup.hidden = true;
    ui.objects.hidden = true;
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

// Ctrl/Cmd+O opens the picker, the way every document app does. The page has
// no other use for the shortcut and the file never leaves the machine.
window.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'o') return;
  event.preventDefault();
  ui.file.click();
});

ui.reset.addEventListener('click', () => {
  clearResult();
  setStatus('');
});

/* -------------------------------------------------------- viewer controls */

ui.zoomIn.addEventListener('click', () => zoomBy(1.25));
ui.zoomOut.addEventListener('click', () => zoomBy(1 / 1.25));
ui.zoomFit.addEventListener('click', () => fitPage());
ui.zoomActual.addEventListener('click', () => actualSize());

ui.selectionClear.addEventListener('click', () => selectObject(null));

/**
 * Swap between our render and the thumbnail CorelDRAW stored in the file.
 *
 * The thumbnail is the ground truth for "what should this look like", so being
 * able to blink between the two is more useful than any single percentage.
 *
 * @param {boolean} show
 */
function showCorel(show) {
  if (show && !viewer.corelUrl) return;
  const fidelity = state.fidelity;
  if (fidelity?.showingDiff) {
    fidelity.showingDiff = false;
    ui.diffToggle.textContent = 'Показать различия';
    ui.diffToggle.setAttribute('aria-pressed', 'false');
  }
  viewer.showingCorel = show;
  const url = show ? viewer.corelUrl : viewer.pageUrl;
  if (url) ui.image.src = url;
  ui.corelView.setAttribute('aria-pressed', String(show));
  ui.corelView.textContent = show ? 'Наш рендер' : 'Эскиз Corel';
  ui.image.alt = show ? 'Эскиз CorelDRAW' : `Страница ${viewer.page}`;
}

ui.corelView.addEventListener('click', () => showCorel(!viewer.showingCorel));

ui.objectFilter.addEventListener('input', () => filterObjects(ui.objectFilter.value));

ui.pagePrev.addEventListener('click', () => {
  if (state.page > 1) selectPage(state.page - 1);
});
ui.pageNext.addEventListener('click', () => {
  if (state.page < state.pages.length) selectPage(state.page + 1);
});

// Wheel zooms towards the cursor, the way image viewers do; preventing the
// default keeps the page behind from scrolling away under the pointer.
ui.stage.addEventListener(
  'wheel',
  (event) => {
    if (ui.pageEl.hidden) return;
    event.preventDefault();
    const rect = ui.stage.getBoundingClientRect();
    const anchor = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const step = event.deltaMode === 1 ? 0.05 : 0.0015;
    zoomBy(Math.exp(-event.deltaY * step), anchor);
  },
  { passive: false },
);

/**
 * Distance and midpoint of the two fingers currently on the stage.
 *
 * @returns {{distance: number, mid: {x: number, y: number}}|null}
 */
function pinchGesture() {
  if (viewer.pointers.size < 2) return null;
  const [first, second] = [...viewer.pointers.values()];
  return {
    distance: Math.hypot(second.x - first.x, second.y - first.y) || 1,
    mid: { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 },
  };
}

ui.stage.addEventListener('pointerdown', (event) => {
  if (ui.pageEl.hidden || event.button !== 0) return;
  viewer.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (typeof ui.stage.setPointerCapture === 'function') {
    try {
      ui.stage.setPointerCapture(event.pointerId);
    } catch {
      /* older browsers: dragging still works without capture */
    }
  }
  if (viewer.pointers.size === 1) {
    viewer.drag = { x: event.clientX, y: event.clientY, view: viewer.view, moved: 0 };
    viewer.pinch = null;
    return;
  }
  // A second finger turns the gesture into pinch-to-zoom; the click that would
  // normally follow must not fire, so the drag is dropped.
  viewer.drag = null;
  viewer.pinch = pinchGesture();
  ui.stage.classList.add('is-panning');
});

ui.stage.addEventListener('pointermove', (event) => {
  if (viewer.pointers.has(event.pointerId)) {
    viewer.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  }
  if (viewer.pointers.size >= 2) {
    const gesture = pinchGesture();
    const previous = viewer.pinch;
    if (!gesture) return;
    if (previous) {
      const rect = ui.stage.getBoundingClientRect();
      // Move with the midpoint, then scale around it — the order matters,
      // because zoomView anchors in stage coordinates.
      const moved = panView(viewer.view, gesture.mid.x - previous.mid.x, gesture.mid.y - previous.mid.y);
      applyView(
        zoomView(moved, gesture.distance / previous.distance, {
          x: gesture.mid.x - rect.left,
          y: gesture.mid.y - rect.top,
        }),
      );
    }
    viewer.pinch = gesture;
    return;
  }
  const drag = viewer.drag;
  if (!drag) return;
  const dx = event.clientX - drag.x;
  const dy = event.clientY - drag.y;
  drag.moved = Math.max(drag.moved, Math.hypot(dx, dy));
  if (drag.moved > 3) {
    ui.stage.classList.add('is-panning');
    applyView(panView(drag.view, dx, dy));
  }
});

ui.stage.addEventListener('pointerup', (event) => {
  viewer.pointers.delete(event.pointerId);
  const wasPinching = viewer.pinch !== null;
  if (viewer.pointers.size === 1) {
    // One finger is still down: keep panning from where it is now.
    const [remaining] = [...viewer.pointers.values()];
    viewer.drag = { x: remaining.x, y: remaining.y, view: viewer.view, moved: 4 };
    viewer.pinch = null;
    return;
  }
  if (viewer.pointers.size > 1) return;
  viewer.pinch = null;
  const drag = viewer.drag;
  viewer.drag = null;
  ui.stage.classList.remove('is-panning');
  if (!drag || wasPinching) return;
  if (drag.moved <= 3) handleStageClick(event);
});

// Double-click zooms in at the point, the usual viewer gesture; with Shift it
// zooms out.
ui.stage.addEventListener('dblclick', (event) => {
  if (ui.pageEl.hidden) return;
  event.preventDefault();
  const rect = ui.stage.getBoundingClientRect();
  zoomBy(event.shiftKey ? 1 / 1.6 : 1.6, { x: event.clientX - rect.left, y: event.clientY - rect.top });
});

ui.stage.addEventListener('pointercancel', (event) => {
  viewer.pointers.delete(event.pointerId);
  viewer.drag = null;
  if (viewer.pointers.size < 2) viewer.pinch = null;
  ui.stage.classList.remove('is-panning');
});

ui.stage.addEventListener('keydown', (event) => {
  if (ui.pageEl.hidden) return;
  const size = stageSize();
  const pan = 60;
  switch (event.key) {
    case '+':
    case '=':
      zoomBy(1.25);
      break;
    case '-':
    case '_':
      zoomBy(1 / 1.25);
      break;
    case '0':
      actualSize();
      break;
    case 'f':
    case 'F':
      fitPage();
      break;
    case 'ArrowLeft':
      applyView(panView(viewer.view, pan, 0));
      break;
    case 'ArrowRight':
      applyView(panView(viewer.view, -pan, 0));
      break;
    case 'ArrowUp':
      applyView(panView(viewer.view, 0, pan));
      break;
    case 'ArrowDown':
      applyView(panView(viewer.view, 0, -pan));
      break;
    case 'Escape':
      selectObject(null);
      break;
    default:
      return;
  }
  if (event.key !== 'Escape') event.preventDefault();
});

// A stage whose size changed (window resize, panel layout) keeps the page
// fitted rather than clipped.
let resizeTimer = 0;
window.addEventListener('resize', () => {
  if (ui.pageEl.hidden) return;
  window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => fitPage(), 120);
});

// The preview toggles between our SVG and the difference map, so the "score"
// above can be inspected instead of taken on faith.
ui.diffToggle.addEventListener('click', () => {
  const fidelity = state.fidelity;
  const image = ui.image;
  if (!fidelity || !image) return;
  fidelity.showingDiff = !fidelity.showingDiff;
  viewer.showingCorel = false;
  ui.corelView.setAttribute('aria-pressed', 'false');
  ui.corelView.textContent = 'Эскиз Corel';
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
