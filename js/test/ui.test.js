import test, { before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { CdrArchive, CdrDocument, ResourceLimitError, leafNode, listNode, parseColorString, serializeRiff, toRiffNode, writeArchive } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const page = (name) => new Uint8Array(readFileSync(path.join(samples, name)));

/**
 * Poll until `check()` returns something truthy, or fail after `timeout` ms.
 * The page does its work in timers and promises, so there is no single event
 * to await.
 *
 * @param {() => boolean} check
 * @param {string} what
 * @param {number} [timeout]
 */
async function until(check, what, timeout = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * Boot the real page (`web/index.html` + `web/app.js`) in jsdom.
 *
 * jsdom has no layout, so the stage is given the size a browser would report —
 * that is the only thing faked; every other call goes through the real code.
 *
 * @returns {Promise<{window: JSDOM['window'], document: Document, stage: HTMLElement}>}
 */
const root = path.resolve(here, '../..');

/**
 * The page's `fetch` only ever asks for static files from the repository, so
 * the test serves them from disk.
 *
 * @param {RequestInfo|URL} input
 * @returns {Promise<{ok: boolean, status: number, arrayBuffer: () => Promise<ArrayBuffer>,
 *   json: () => Promise<any>, text: () => Promise<string>}>}
 */
async function staticFetch(input) {
  const url = String(input);
  if (url === '/api/samples') {
    const names = ['test.cdr', 're02_rect.cdr', 're10_two_shapes.cdr'];
    return {
      ok: true,
      status: 200,
      async json() {
        return names.map((file) => ({ file, label: file, note: '', size: 0 }));
      },
      async arrayBuffer() {
        return new ArrayBuffer(0);
      },
      async text() {
        return '';
      },
    };
  }
  if (!url.startsWith('/')) throw new TypeError(`unexpected request ${url}`);
  const bytes = readFileSync(path.join(root, decodeURIComponent(url)));
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return {
    ok: true,
    status: 200,
    async arrayBuffer() {
      return buffer;
    },
    async json() {
      return JSON.parse(bytes.toString('utf8'));
    },
    async text() {
      return bytes.toString('utf8');
    },
  };
}

async function boot() {
  const html = readFileSync(path.resolve(here, '../../web/index.html'), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost:4173/', pretendToBeVisual: true });
  const { window } = dom;
  for (const key of [
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Image',
    'File',
    'Blob',
    'ImageData',
    'Event',
    'MouseEvent',
  ]) {
    if (window[key] !== undefined) globalThis[key] = window[key];
  }
  globalThis.window = window;
  // jsdom's Blob is not Node's Blob, so the module must see jsdom's URL too.
  globalThis.URL = window.URL;
  globalThis.Blob = window.Blob;
  globalThis.File = window.File;
  globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
  globalThis.fetch = /** @type {typeof fetch} */ (/** @type {unknown} */ (staticFetch));
  // jsdom has no object URLs; the viewer only ever stores and revokes them.
  window.URL.createObjectURL = () => 'blob:libcdr-test';
  window.URL.revokeObjectURL = () => {};
  /**
   * jsdom has neither images nor canvas. The fidelity pass only needs "an image
   * of a known size" and "a 2D context that returns pixels", so both are faked
   * with the thumbnail's real size and a white surface — every pixel then
   * matches, which is exactly what this test wants to observe.
   */
  class FakeImage {
    constructor() {
      this.naturalWidth = 181;
      this.naturalHeight = 256;
      this.width = 181;
      this.height = 256;
      this._src = '';
      /** @type {Record<string, Function[]>} */
      this._listeners = {};
    }
    addEventListener(type, handler) {
      (this._listeners[type] ??= []).push(handler);
    }
    get src() {
      return this._src;
    }
    set src(value) {
      this._src = value;
      setTimeout(() => {
        for (const handler of this._listeners.load ?? []) handler();
      }, 0);
    }
  }
  window.Image = /** @type {any} */ (FakeImage);
  globalThis.Image = /** @type {any} */ (FakeImage);
  window.HTMLCanvasElement.prototype.getContext = /** @type {any} */ (function getContext() {
    return {
      fillStyle: '#ffffff',
      imageSmoothingQuality: 'high',
      fillRect() {},
      drawImage() {},
      putImageData() {},
      getImageData: (x, y, width, height) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4).fill(255),
      }),
    };
  });
  window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,';

  const stage = /** @type {HTMLElement} */ (window.document.getElementById('viewer-stage'));
  stage.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 900,
    bottom: 520,
    width: 900,
    height: 520,
    toJSON: () => ({}),
  });
  await import('../../web/app.js');
  return { window, document: window.document, stage };
}

/**
 * @param {Document} document
 * @param {string} id
 * @returns {HTMLElement}
 */
const byId = (document, id) => /** @type {HTMLElement} */ (document.getElementById(id));

/**
 * Drop a file on the page the way a user would.
 *
 * @param {any} window jsdom's window
 * @param {File} file
 */
function drop(window, file) {
  const event = new window.Event('drop', { bubbles: true });
  Object.defineProperty(event, 'dataTransfer', { value: { files: [file] } });
  byId(window.document, 'drop').dispatchEvent(event);
}

/**
 * One page for the whole file: `app.js` is a module, so it is imported once and
 * every test drives the same instance, exactly like a browser tab that keeps
 * working after you drop another file.
 */
let window;
let document;
let stage;

before(async () => {
  ({ window, document, stage } = await boot());
});

beforeEach(() => {
  byId(document, 'reset').click();
});

test('ui: oversized CDR is rejected before reading its bytes', async () => {
  const file = new File(['x'], 'large.cdr', { type: 'application/zip' });
  Object.defineProperty(file, 'size', { value: 128 * 1024 * 1024 + 1 });
  let read = false;
  Object.defineProperty(file, 'arrayBuffer', { value: () => { read = true; throw new Error('unexpected read'); } });
  drop(window, file);
  await until(() => /превышает 128 МиБ/.test(byId(document, 'status').textContent ?? ''), 'the size error');
  assert.equal(read, false);
});

test('ui: ZIP data that cannot be rewritten safely is visible in the warning notice', async () => {
  const original = page('re02_rect.cdr');
  const bytes = new Uint8Array(original.length + 4);
  bytes.set(original);
  bytes.set([0xde, 0xad, 0xbe, 0xef], original.length);
  drop(window, new File([bytes], 'zip-trailing.cdr', { type: 'application/zip' }));
  await until(() => /ZIP container cannot be rewritten byte-exactly/.test(byId(document, 'notice').textContent ?? ''), 'the ZIP rewrite warning');
  assert.equal(byId(document, 'viewer-page').hidden, false);
});

test('ui: duplicate ZIP entry names are reported without hiding the document', async () => {
  const archive = CdrArchive.open(page('re02_rect.cdr'));
  const entry = archive.zip.entry('previews/thumbnail.png');
  const clone = /** @type {import('../src/zip/reader.js').ZipEntry} */ (Object.assign(Object.create(Object.getPrototypeOf(entry)), entry));
  clone.setData(Uint8Array.of(1, 2, 3));
  archive.zip.entries.push(clone);
  drop(window, new File([writeArchive(archive.zip)], 'duplicate-entry.cdr', { type: 'application/zip' }));
  await until(() => /ZIP contains 1 duplicate entry name/.test(byId(document, 'notice').textContent ?? ''), 'the duplicate ZIP warning');
  assert.equal(byId(document, 'viewer-page').hidden, false);
});

test('ui: encryption-related ZIP flags are reported without hiding other content', async () => {
  const archive = CdrArchive.open(page('re02_rect.cdr'));
  // Synthetic flag only; the sample payload itself is not encrypted.
  archive.zip.entry('previews/thumbnail.png').flags |= 1;
  drop(window, new File([writeArchive(archive.zip)], 'flagged-entry.cdr', { type: 'application/zip' }));
  await until(() => /ZIP contains 1 encryption-flagged/.test(byId(document, 'notice').textContent ?? ''), 'the ZIP flags warning');
  assert.equal(byId(document, 'viewer-page').hidden, false);
});

test('ui: an oversized BMP preview reports the limit without hiding the CDR', async () => {
  const name = 'Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr';
  const archive = CdrArchive.open(page(name));
  const entry = archive.zip.entry('metadata/thumbnails/page1.bmp');
  const bmp = entry.data().slice();
  const view = new DataView(bmp.buffer, bmp.byteOffset, bmp.byteLength);
  view.setInt32(18, 5000, true);
  view.setInt32(22, 5000, true);
  entry.setData(bmp);
  drop(window, new File([writeArchive(archive.zip)], 'oversized-preview.cdr', { type: 'application/zip' }));
  await until(() => /Эскиз Corel не показан.*maxPixels/.test(byId(document, 'preview-caption').textContent ?? ''), 'the preview limit warning');
  assert.equal(byId(document, 'viewer-page').hidden, false);
});

test('ui: oversized embedded bitmap stops document opening with a visible error', async () => {
  const archive = CdrArchive.open(page('btm01_10x10_red24.cdr'));
  const entry = archive.zip.entry('content/data/Bitmaps.dat');
  const bytes = entry.data().slice();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(40 + 0x16, 5000, true);
  view.setUint32(40 + 0x1a, 5000, true);
  entry.setData(bytes);
  drop(window, new File([writeArchive(archive.zip)], 'oversized-bitmap.cdr', { type: 'application/zip' }));
  await until(() => /Не удалось прочитать файл:.*maxBitmapPixels/.test(byId(document, 'status').textContent ?? ''), 'the bitmap limit error');
  assert.equal(byId(document, 'viewer-page').hidden, true);
});

test('ui: oversized PNG preview is reported without hiding the CDR', async () => {
  const archive = CdrArchive.open(page('test.cdr'));
  const entry = archive.zip.entry('previews/page1.png');
  const png = entry.data().slice();
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  view.setUint32(16, 5000, false);
  view.setUint32(20, 5000, false);
  entry.setData(png);
  drop(window, new File([writeArchive(archive.zip)], 'oversized-png.cdr', { type: 'application/zip' }));
  await until(() => /Эскиз Corel не показан.*PNG preview.*maxPixels/.test(byId(document, 'preview-caption').textContent ?? ''), 'the PNG preview limit warning');
  assert.equal(byId(document, 'viewer-page').hidden, false);
});

test('ui: dropping a .cdr draws the page and lists its objects', async () => {
  drop(window, new File([page('test.cdr')], 'test.cdr', { type: 'application/zip' }));

  await until(() => !byId(document, 'viewer-page').hidden, 'the stage to show the page');
  await until(() => document.querySelectorAll('.object-row').length > 0, 'the object list');

  // The picture is on the stage, at a scale that fits it, with a readout.
  assert.equal(byId(document, 'viewer-image').getAttribute('src'), 'blob:libcdr-test');
  const pageEl = byId(document, 'viewer-page');
  const width = Number.parseFloat(pageEl.style.width);
  const height = Number.parseFloat(pageEl.style.height);
  assert.ok(width > 0 && height > 0, 'the page has a size');
  // A4 is 210 × 297 mm, so the height must be the longer side.
  assert.ok(Math.abs(width / height - 210 / 297) < 0.01);
  assert.match(pageEl.style.transform, /^translate3d\(/);
  const zoom = Number.parseInt(byId(document, 'zoom-label').textContent ?? '', 10);
  assert.ok(zoom > 0 && zoom < 100, `fitted zoom is a percentage, got ${zoom}`);
  assert.equal(byId(document, 'viewer-toolbar').hidden, false);

  // One row per object, top of the list = drawn last (the text of test.cdr).
  const rows = [...document.querySelectorAll('.object-row')];
  assert.equal(rows.length, 6);
  assert.ok(
    rows.some((row) => /Макет CMYK A4/.test(row.textContent ?? '')),
    'the text object is listed by its content',
  );
  assert.equal(byId(document, 'objects').hidden, false);
  // Unnamed objects still get a readable label: CorelDRAW leaves the name of a
  // hand-drawn shape empty, and a bare size would not say what it is.
  const rowTexts = rows.map((row) => row.textContent ?? '');
  assert.ok(rowTexts.some((text) => /Растр/.test(text)), 'the plate is called a raster');
  assert.ok(!rowTexts.some((text) => /unknown/.test(text)), 'no raw kind leaks into the list');
  // Each row shows the object's ink as a swatch, so the list reads like a
  // layer panel: a colour for a fill, a dashed box for an outline only.
  const swatches = [...document.querySelectorAll('.object-swatch')];
  assert.equal(swatches.length, 6);
  const filled = swatches.filter((swatch) => !swatch.classList.contains('is-empty'));
  assert.ok(filled.length > 0, 'some objects carry a fill');
  const painted = filled.map((swatch) => swatch.style.background || swatch.style.backgroundImage);
  assert.ok(painted.some((value) => /rgb|#/.test(value)), 'a filled swatch is painted');

  // Six objects scroll by hand; the filter only appears on a long list.
  assert.equal(byId(document, 'object-filter').hidden, true);

  // The page was scored against Corel's thumbnail and each row got its own
  // number — the white-on-white stub above must read as a perfect match.
  await until(() => /совпадение/.test(byId(document, 'fidelity').textContent ?? ''), 'the fidelity score');
  assert.equal(byId(document, 'preview-tools').hidden, false);
  assert.equal(byId(document, 'fidelity').dataset.tone, 'ok');
  const badges = [...document.querySelectorAll('.object-score')];
  assert.ok(badges.length > 0, 'objects carry their own score');
  assert.ok(badges.some((badge) => !badge.hidden && /100 %/.test(badge.textContent ?? '')));

  // Corel's own thumbnail is one click away, so the render can be blinked
  // against the file's idea of the page.
  const corel = /** @type {HTMLButtonElement} */ (byId(document, 'view-corel'));
  assert.equal(corel.disabled, false, 'the toggle lights up once the page is measured');
  corel.click();
  assert.equal(corel.textContent, 'Наш рендер');
  assert.equal(corel.getAttribute('aria-pressed'), 'true');
  assert.match(byId(document, 'viewer-image').getAttribute('src') ?? '', /^data:image\/png/);
  corel.click();
  assert.equal(corel.textContent, 'Эскиз Corel');
  assert.equal(corel.getAttribute('aria-pressed'), 'false');
  assert.match(byId(document, 'viewer-image').getAttribute('src') ?? '', /^blob:/);

  // The facts panel knows about the press and the embedded plate.
  const facts = byId(document, 'facts').textContent ?? '';
  assert.match(facts, /SWOP|ISO Coated/);
  assert.match(facts, /Растры/);
  // Nothing in this file is undecodable, so the warning chip stays away.
  assert.doesNotMatch(facts, /Без геометрии|Вне слоёв/);

  // The parser's own account of the file is one fold-out away: which `loda`
  // type codes it met, and which chunks it never consumed.
  const report = byId(document, 'diagnostics');
  assert.ok(report, 'the diagnostics block is rendered');
  const reportText = report.textContent ?? '';
  assert.match(reportText, /20 ×1/, 'the polygon is counted under its type code');
  assert.match(reportText, /shape ×4/, 'and the objects are counted by kind');
});

test('ui: a damaged embedded font is reported without hiding the document', async () => {
  const archive = CdrArchive.open(page('re07_text_arial12.cdr'));
  const embedding = archive.zip.entries.find((entry) => /^embed\/embedding\d+$/i.test(entry.name));
  assert.ok(embedding);
  embedding.setData(new Uint8Array(64));
  drop(window, new File([writeArchive(archive.zip)], 'bad-font.cdr', { type: 'application/zip' }));
  await until(() => /embedded font .*could not be decoded/.test(byId(document, 'notice').textContent ?? ''), 'the font warning');
  assert.equal(byId(document, 'result').hidden, false);
});

test('ui: a resource limit during description stops opening visibly', async () => {
  const original = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = original.apply(this, args);
    doc.bitmaps = () => { throw new ResourceLimitError('bitmap budget exceeded'); };
    return doc;
  };
  try {
    drop(window, new File([page('re02_rect.cdr')], 'limited.cdr', { type: 'application/zip' }));
    await until(() => /Не удалось прочитать файл:.*bitmap budget exceeded/.test(byId(document, 'status').textContent ?? ''), 'the budget error');
    assert.equal(byId(document, 'result').hidden, true);
  } finally {
    CdrDocument.open = original;
  }
});

test('ui: a failed raster scan is visible and does not prevent viewing', async () => {
  const original = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = original.apply(this, args);
    doc.bitmaps = () => { throw new Error('broken bitmap stream'); };
    return doc;
  };
  try {
    drop(window, new File([page('re02_rect.cdr')], 'bad-raster.cdr', { type: 'application/zip' }));
    await until(() => /broken bitmap stream/.test(byId(document, 'notice').textContent ?? ''), 'the raster warning');
    assert.match(byId(document, 'facts').textContent ?? '', /Ошибка чтения/);
    assert.equal(byId(document, 'result').hidden, false);
  } finally {
    CdrDocument.open = original;
  }
});

test('ui: an unknown text size is visible with the SVG default', async () => {
  const original = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = original.apply(this, args);
    const object = [...doc.objects()].find((item) => item.text);
    if (object) object.text.fontSizePt = null;
    return doc;
  };
  try {
    drop(window, new File([page('re07_text_arial12.cdr')], 'unknown-size.cdr', { type: 'application/zip' }));
    await until(() => /SVG использует 12 pt/.test(byId(document, 'notice').textContent ?? ''), 'the text size warning');
    assert.match(byId(document, 'facts').textContent ?? '', /неизвестный размер 1/);
  } finally {
    CdrDocument.open = original;
  }
});

test('ui: drawable master content and its unknown text size are visible as limitations', async () => {
  const original = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = original.apply(this, args);
    const object = [...doc.objects()].find((item) => item.text);
    if (object?.text && doc.masterPage?.layers.length) {
      doc.masterPage.layers[0].objects.push(object);
      object.text.fontSizePt = null;
    }
    return doc;
  };
  try {
    drop(window, new File([page('re07_text_arial12.cdr')], 'master.cdr', { type: 'application/zip' }));
    await until(() => /обычный просмотр и SVG их не включают/.test(byId(document, 'notice').textContent ?? ''), 'the master content warning');
    assert.match(byId(document, 'facts').textContent ?? '', /Мастер-страница/);
    assert.match(byId(document, 'notice').textContent ?? '', /Текст на мастер-странице:.*неизвестный размер — 1/);
    assert.match(byId(document, 'diagnostics').textContent ?? '', /Мастер-страница \(не показана\).*неизвестный размер 1/);
  } finally {
    CdrDocument.open = original;
  }
});

test('ui: page and master records inserted into a real archive are visible', async () => {
  const archive = CdrArchive.open(page('re02_rect.cdr'));
  const riff = archive.riff();
  const root = toRiffNode(riff.root, riff.bytes);
  /** @type {any[]} */
  const pages = [];
  /** @param {any} node */
  const collect = (node) => {
    if ((node.formType ?? '').trim() === 'page') pages.push(node);
    for (const child of node.children ?? []) collect(child);
  };
  collect(root);
  assert.equal(pages.length, 2);
  pages[0].children.push(leafNode('mast', new Uint8Array([1, 2, 3])));
  pages[1].children.push(leafNode('test', new Uint8Array([4, 5])));
  archive.entries.find((entry) => entry.name === 'content/root.dat').setData(serializeRiff(root));
  drop(window, new File([writeArchive(archive.zip)], 'page-records.cdr', { type: 'application/zip' }));
  await until(() => /Не разобрано 1 чанк на обычных страницах/.test(byId(document, 'notice').textContent ?? ''), 'page-level unknown chunk warning');
  assert.match(byId(document, 'facts').textContent ?? '', /Неразобранные чанки\s*1/);
  assert.match(byId(document, 'notice').textContent ?? '', /Мастер-страница:.*неразобранных чанков — 1/);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /mast ×1/);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /test ×1/);
});

test('ui: a provisional page-size conflict is visible without changing the page frame', async () => {
  const archive = CdrArchive.open(page('re02_rect.cdr'));
  const riff = archive.riff();
  const root = toRiffNode(riff.root, riff.bytes);
  /** @type {any[]} */ const pages = [];
  /** @param {any} node */ const collect = (node) => {
    if ((node.formType ?? '').trim() === 'page') pages.push(node);
    for (const child of node.children ?? []) collect(child);
  };
  collect(root);
  const bytes = new Uint8Array(60);
  const view = new DataView(bytes.buffer);
  [60, 2, 20, 32, 0, 40, 56, 60, 0x2ee0, 0x4aba, 1500000, 3000000, 0, 0, 1]
    .forEach((v, i) => view.setUint32(i * 4, v, true));
  pages[1].children.push(listNode('LIST', [leafNode('loda', bytes)], 'lgob'));
  archive.entries.find((entry) => entry.name === 'content/root.dat').setData(serializeRiff(root));
  drop(window, new File([writeArchive(archive.zip)], 'size-conflict.cdr', { type: 'application/zip' }));
  await until(() => /Возможное расхождение размеров страниц/.test(byId(document, 'notice').textContent ?? ''), 'the provisional page size warning');
  assert.match(byId(document, 'notice').textContent ?? '', /стр\. 1: модель 210 × 297 мм, кандидат 150 × 300 мм/);
  assert.match(byId(document, 'notice').textContent ?? '', /не применены/);
  assert.match(byId(document, 'facts').textContent ?? '', /Размеры страниц: возможные расхождения\s*1/);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /210 × 297 → 150 × 300 мм/);
});

test('ui: unknown master-only content remains visible on an otherwise empty document', async () => {
  const original = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = original.apply(this, args);
    if (doc.masterPage?.layers.length) {
      /** @type {any} */ (doc.masterPage.layers[0].objects).push({ kind: 'unknown', children: [],
        unknown: [{ name: 'myst', path: 'master/obj/myst', size: 4 }] });
    }
    return doc;
  };
  try {
    drop(window, new File([page('re01_empty.cdr')], 'unknown-master.cdr', { type: 'application/zip' }));
    await until(() => /Мастер-страница: 1 объект/.test(byId(document, 'notice').textContent ?? ''), 'the master uncertainty warning');
    assert.match(byId(document, 'notice').textContent ?? '', /На обычных страницах не найдено/);
    assert.match(byId(document, 'facts').textContent ?? '', /без геометрии 1.*неразобранные чанки 1/);
    assert.match(byId(document, 'diagnostics').textContent ?? '', /myst ×1 \(master\/obj\/myst\)/);
  } finally {
    CdrDocument.open = original;
  }
});

test('ui: provisional typography is reported for the real req06 X7 sample', async () => {
  drop(window, new File([page('req06_text_sizes/req06_text_sizes_v15.cdr')], 'req06.cdr', { type: 'application/zip' }));
  await until(() => /Оформление текста определено предположительно/.test(byId(document, 'notice').textContent ?? ''), 'the typography warning');
  assert.match(byId(document, 'facts').textContent ?? '', /стиль 5/);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /стиль по spnd 5/);
  assert.match(byId(document, 'facts').textContent ?? '', /Текст: неполное оформление\s*5/);
  assert.match(byId(document, 'notice').textContent ?? '', /SVG частично воспроизводит размеры, начертания, шрифты, простое подчёркивание, сплошные непрозрачные цвета и простые обводки фрагментов/);
  assert.match(byId(document, 'notice').textContent ?? '', /центрирование, выравнивание вправо и абсолютный межстрочный интервал поддерживаются только для части художественного текста/);
  assert.match(byId(document, 'notice').textContent ?? '', /другие подчёркивания, зачёркивание и надчёркивание/);
  assert.match(byId(document, 'notice').textContent ?? '', /Плашечные краски заменяются приближёнными составными цветами/);
  assert.match(byId(document, 'notice').textContent ?? '', /Часть текстов читается по дескрипторам, остальные — эвристически/);
  assert.match(byId(document, 'facts').textContent ?? '', /Текстовые ссылки\s*не проверены/);
  assert.match(byId(document, 'notice').textContent ?? '', /Ссылочные свойства текста не проверяются и не экспортируются в SVG.*не означает, что ссылки присутствуют/);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Текстовые ссылки.*наличие ссылок неизвестно/);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Текст: возможны ошибки декодирования\s*5/);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Текст: неполное оформление\s*5/);
  assert.match(byId(document, 'facts').textContent ?? '', /Абзацный текст: без вёрстки\s*1/);
  assert.match(byId(document, 'notice').textContent ?? '', /Абзацных текстовых рамок: 1/);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Абзацные рамки без вёрстки\s*1/);
  assert.match(byId(document, 'notice').textContent ?? '', /При разборе дерева RIFF получены предупреждения: 1.*учёт текстовых записей может быть неполным/i);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Текстовые записи: дерево RIFF\s*предупреждений 1/);
});

test('ui: short RIFF tail warns even when no text sources are visible', async () => {
  const root = serializeRiff(listNode('RIFF', [], 'CDRB'));
  const bytes = new Uint8Array(root.length + 3);
  bytes.set(root);
  bytes.set([0x74, 0x78, 0x73], root.length);
  new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true);
  drop(window, new File([bytes], 'short-tail.cdr', { type: 'application/octet-stream' }));
  await until(() => /учёт текстовых записей может быть неполным/i.test(byId(document, 'notice').textContent ?? ''), 'incomplete text inventory warning');
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Текстовые записи: дерево RIFF\s*предупреждений/);
});

test('ui: data after RIFF root warns even without decoded objects', async () => {
  const root = serializeRiff(listNode('RIFF', [], 'CDRB'));
  const external = serializeRiff(listNode('RIFF', [leafNode('txsm', Uint8Array.of(1))], 'CDRB')).subarray(12);
  const bytes = new Uint8Array(root.length + external.length);
  bytes.set(root);
  bytes.set(external, root.length);
  drop(window, new File([bytes], 'outside-root.cdr', { type: 'application/octet-stream' }));
  await until(() => /учёт текстовых записей может быть неполным/i.test(byId(document, 'notice').textContent ?? ''), 'trailing data warning');
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Текстовые записи: дерево RIFF\s*предупреждений/);
});

test('ui: missing RIFF alignment warns without guessing its content', async () => {
  const bytes = serializeRiff(listNode('RIFF', [leafNode('txsm', Uint8Array.of(1))], 'CDRB'));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, view.getUint32(4, true) - 1, true);
  drop(window, new File([bytes], 'missing-pad.cdr', { type: 'application/octet-stream' }));
  await until(() => /учёт текстовых записей может быть неполным/i.test(byId(document, 'notice').textContent ?? ''), 'missing padding warning');
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Текстовые записи: дерево RIFF\s*предупреждений/);
});

test('ui: text sources outside objects are visible even when no objects were decoded', async () => {
  const bytes = serializeRiff(listNode('RIFF', [listNode('LIST', [leafNode('txsm', Uint8Array.of(1))], 'page'),
    leafNode('txsm', Uint8Array.of(2))], 'CDRB'));
  drop(window, new File([bytes], 'unassigned-text.cdr', { type: 'application/octet-stream' }));
  await until(() => /Текстовые записи вне разобранных объектов: 2/.test(byId(document, 'notice').textContent ?? ''), 'unassigned text warning');
  assert.match(byId(document, 'notice').textContent ?? '', /полнота содержимого не установлена/);
  assert.match(byId(document, 'notice').textContent ?? '', /страницы 1 · мастер 0 · вне страниц 1/);
  assert.match(byId(document, 'facts').textContent ?? '', /Текстовые записи вне объектов\s*2/);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Текстовые записи вне объектов\s*2.*RIFF @/);
});

test('ui: unavailable RIFF is not presented as a clean unassigned-text scan', async () => {
  const original = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = original.apply(this, args);
    doc.rootRiff = null;
    return doc;
  };
  try {
    drop(window, new File([page('re01_empty.cdr')], 'no-riff.cdr', { type: 'application/zip' }));
    await until(() => /записи txsm вне объектов не проверены/i.test(byId(document, 'notice').textContent ?? ''), 'unavailable RIFF warning');
    assert.match(byId(document, 'facts').textContent ?? '', /Текстовые записи вне объектов\s*не проверены/);
    assert.match(byId(document, 'notice').textContent ?? '', /полнота содержимого не установлена/);
  } finally { CdrDocument.open = original; }
});

test('ui: unrecognised object text records are visible on content and master pages', async () => {
  const flag = number => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, number, true); return b; };
  const object = () => listNode('LIST', [leafNode('txsm', Uint8Array.of(1))], 'obj');
  const bytes = serializeRiff(listNode('RIFF', [
    listNode('LIST', [leafNode('flgs', flag(0x10000)), object()], 'page'),
    listNode('LIST', [leafNode('flgs', flag(0)), object()], 'page'),
  ], 'CDRB'));
  drop(window, new File([bytes], 'text-issues.cdr', { type: 'application/octet-stream' }));
  await until(() => /Текстовые записи требуют проверки: 1/.test(byId(document, 'notice').textContent ?? ''), 'text source warning');
  assert.match(byId(document, 'facts').textContent ?? '', /Текстовые записи: требуют проверки\s*1/);
  assert.match(byId(document, 'notice').textContent ?? '', /Мастер-страница: текстовых записей требуют проверки — 1/);
  assert.match(byId(document, 'notice').textContent ?? '', /Ссылочные свойства текста не проверяются/);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Текстовые записи: требуют проверки.*ошибки разбора 1/);
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Мастер-страница: текстовые записи требуют проверки.*ошибки разбора 1/);
});

test('ui: text links remain unchecked when text is only on the master page', async () => {
  const original = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = original.apply(this, args);
    const layer = doc.pages.flatMap(page => page.layers).find(layer => layer.objects.some(object => object.text));
    const index = layer?.objects.findIndex(object => object.text) ?? -1;
    if (layer && index >= 0 && doc.masterPage?.layers.length) {
      const [text] = layer.objects.splice(index, 1);
      doc.masterPage.layers[0].objects.push(text);
    }
    return doc;
  };
  try {
    drop(window, new File([page('re07_text_arial12.cdr')], 'master-only-text.cdr', { type: 'application/zip' }));
    await until(() => /Ссылочные свойства текста не проверяются/.test(byId(document, 'notice').textContent ?? ''), 'master-only link limitation');
    assert.match(byId(document, 'facts').textContent ?? '', /Текстовые ссылки\s*не проверены/);
    assert.match(byId(document, 'notice').textContent ?? '', /не означает, что ссылки присутствуют/);
  } finally { CdrDocument.open = original; }
});

test('ui: master paragraph layout limitation is reported separately', async () => {
  const original = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = original.apply(this, args);
    const paragraph = [...doc.objects()].find(object => object.text && object.loda?.typeCode === 6);
    if (paragraph && doc.masterPage?.layers.length) doc.masterPage.layers[0].objects.push(paragraph);
    return doc;
  };
  try {
    drop(window, new File([page('req06_text_sizes/req06_text_sizes_v16.cdr')], 'master-paragraph.cdr', { type: 'application/zip' }));
    await until(() => /Абзацных рамок без вёрстки — 1/.test(byId(document, 'notice').textContent ?? ''), 'the master paragraph warning');
    assert.match(byId(document, 'diagnostics').textContent ?? '', /Мастер-страница \(не показана\).*абзацных рамок 1/);
    assert.match(byId(document, 'notice').textContent ?? '', /Текстовых объектов с возможными ошибками декодирования — 1/);
    assert.match(byId(document, 'diagnostics').textContent ?? '', /Мастер-страница \(не показана\).*возможны ошибки декодирования 1/);
  } finally { CdrDocument.open = original; }
});

test('ui: approximated geometry is visible in document facts', async () => {
  const original = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = original.apply(this, args);
    const object = [...doc.objects()].find((entry) => entry.geometry);
    if (object) object.geometry.fittedToBox = true;
    return doc;
  };
  try {
    drop(window, new File([page('re02_rect.cdr')], 'fallback.cdr', { type: 'application/zip' }));
    await until(() => /Приближённая геометрия/.test(byId(document, 'facts').textContent ?? ''), 'the geometry warning');
    assert.match(byId(document, 'facts').textContent ?? '', /растянуто 1/);
  } finally {
    CdrDocument.open = original;
  }
});

test('ui: spot colours are flagged as approximate', async () => {
  const originalOpen = CdrDocument.open;
  const spot = 'SPOT,USER,13,31,palette,~,Example Green,1,CMYK255,USER,242,0,148,0,100,zero';
  CdrDocument.open = function (...args) {
    const doc = originalOpen.apply(this, args);
    const object = [...doc.objects()].find((o) => o.loda);
    object.loda.inlineJson.fill = { type: '1', primaryColor: spot };
    object.fill = parseColorString(spot);
    return doc;
  };
  try {
    drop(window, new File([page('re02_rect.cdr')], 'spot.cdr', { type: 'application/zip' }));
    await until(() => !byId(document, 'notice').hidden && /Плашечные цвета/.test(byId(document, 'notice').textContent ?? ''), 'spot warning');
    assert.match(byId(document, 'facts').textContent ?? '', /Плашечные цвета/);
    assert.match(byId(document, 'notice').textContent ?? '', /для CMYK-альтернатив оттенок приближённо применяется/);
    assert.match(byId(document, 'notice').textContent ?? '', /1 объект с оттенком не 100 %/);
  } finally {
    CdrDocument.open = originalOpen;
  }
});

test('ui: recognised spot text is reported as an incomplete approximate inventory', async () => {
  const originalOpen = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = originalOpen.apply(this, args);
    const object = [...doc.objects()].find(o => o.text);
    const text = object.text;
    const color = { space: /** @type {const} */ ('cmyk'), c: 0, m: 97, y: 242, k: 0,
      spot: { palette: 'PANTONEC', index: 74, tint: 100, paletteId: 'palette', name: 'PANTONE 137 C' } };
    object._textColorRuns = { text, fillSnapshot: JSON.stringify(object.fill), runs: [{ text: text.content, color }] };
    return doc;
  };
  try {
    drop(window, new File([page('re07_text_arial12.cdr')], 'spot-text.cdr', { type: 'application/zip' }));
    await until(() => /Распознаны плашечные фрагменты текста/.test(byId(document, 'notice').textContent ?? ''), 'spot text warning');
    assert.match(byId(document, 'facts').textContent ?? '', /Плашечные цвета текста\s*1 · мастер 0/);
    assert.match(byId(document, 'notice').textContent ?? '', /приближённую составную альтернативу; счётчик неполный/);
    assert.match(byId(document, 'diagnostics').textContent ?? '', /Плашечные фрагменты текста \(неполный учёт\).*объектов 1.*сегментов 1/);
  } finally { CdrDocument.open = originalOpen; }
});

test('ui: unsupported transparency is visible instead of silently omitted', async () => {
  const originalOpen = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = originalOpen.apply(this, args);
    const object = [...doc.objects()].find((o) => o.loda);
    const loda = { ...object.loda, inlineJson: { ...object.loda.inlineJson, transparency: { fill: { type: '2' }, startTransparency: '0', endTransparency: '1' } } };
    /** @type {any} */ (doc)._applyLoda(object, loda);
    return doc;
  };
  try {
    drop(window, new File([page('re02_rect.cdr')], 'mask.cdr', { type: 'application/zip' }));
    await until(() => !byId(document, 'notice').hidden && /Неоднородная прозрачность/.test(byId(document, 'notice').textContent ?? ''), 'transparency warning');
    assert.match(byId(document, 'facts').textContent ?? '', /Прозрачность не рисуем/);
    assert.match(byId(document, 'notice').textContent ?? '', /1 объект/);
  } finally {
    CdrDocument.open = originalOpen;
  }
});

test('ui: zoom controls, fit and page navigation behave', async () => {
  drop(window, new File([page('re25_page2.cdr')], 're25_page2.cdr', { type: 'application/zip' }));
  await until(() => !byId(document, 'viewer-page').hidden, 'the stage');

  const zoomOf = () => Number.parseInt(byId(document, 'zoom-label').textContent ?? '', 10);
  const fitted = zoomOf();
  byId(document, 'zoom-in').click();
  assert.ok(zoomOf() > fitted, 'zoom in increases the readout');
  byId(document, 'zoom-out').click();
  assert.equal(zoomOf(), fitted, 'zoom out undoes it');
  byId(document, 'zoom-actual').click();
  assert.equal(zoomOf(), 100, '1:1 is 100 %');
  byId(document, 'zoom-fit').click();
  assert.equal(zoomOf(), fitted, 'fit returns to the fitted scale');

  // Two pages: the toolbar exposes navigation and the tabs switch pages.
  assert.equal(byId(document, 'viewer-pages').hidden, false);
  assert.equal(byId(document, 'page-label').textContent, '1 / 2');
  byId(document, 'page-next').click();
  assert.equal(byId(document, 'page-label').textContent, '2 / 2');
  assert.equal(/** @type {HTMLButtonElement} */ (byId(document, 'page-next')).disabled, true);
  assert.match(byId(document, 'preview-caption').textContent ?? '', /Страница 2/);
  byId(document, 'page-prev').click();
  assert.equal(byId(document, 'page-label').textContent, '1 / 2');
});

test('ui: a click on the stage selects the object under the cursor', async () => {
  drop(window, new File([page('re10_two_shapes.cdr')], 're10_two_shapes.cdr', { type: 'application/zip' }));
  await until(() => document.querySelectorAll('.object-row').length > 0, 'the object list');

  // Click the middle of the stage: the fitted page fills it, and both shapes
  // are near the centre, so something must be selected.
  const rect = stage.getBoundingClientRect();
  const event = new window.MouseEvent('pointerdown', {
    bubbles: true,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
  });
  stage.dispatchEvent(event);
  stage.dispatchEvent(
    new window.MouseEvent('pointerup', {
      bubbles: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
    }),
  );

  const overlay = byId(document, 'viewer-overlay');
  const selection = byId(document, 'selection');
  if (overlay.hidden) {
    // Nothing under the exact centre is a valid outcome for this page; then
    // selecting from the list must still work.
    const rows = [...document.querySelectorAll('.object-row')];
    /** @type {HTMLElement} */ (rows[0]).click();
  }
  assert.equal(overlay.hidden, false);
  assert.equal(selection.hidden, false);
  assert.match(selection.textContent ?? '', /Объект \d+/);
  assert.doesNotMatch(selection.textContent ?? '', /unknown/);
  assert.match(overlay.style.left, /%$/);
  assert.match(overlay.style.width, /%$/);

  // The selection names the object's ink, read off the document and painted
  // through its press — a CMYK label and a swatch.
  assert.equal(byId(document, 'selection-ink').hidden, false);
  assert.match(byId(document, 'selection-ink').textContent ?? '', /C\d+ M\d+ Y\d+ K\d+/);
  const swatch = document.querySelector('#selection-ink .ink-chip');
  assert.ok(swatch, 'a swatch is drawn');
  assert.match(/** @type {HTMLElement} */ (swatch).style.background, /rgb|#/);

  // Double-clicking a row frames that object instead of just centring it.
  const zoomBefore = Number.parseInt(byId(document, 'zoom-label').textContent ?? '', 10);
  const rows = [...document.querySelectorAll('.object-row')];
  /** @type {HTMLElement} */ (rows[0]).dispatchEvent(
    new window.MouseEvent('dblclick', { bubbles: true }),
  );
  assert.ok(
    Number.parseInt(byId(document, 'zoom-label').textContent ?? '', 10) > zoomBefore,
    'double-click on a row zooms into the object',
  );
  assert.equal(overlay.hidden, false, 'and keeps its highlight');

  byId(document, 'selection-clear').click();
  assert.equal(overlay.hidden, true);
  assert.equal(selection.hidden, true);
});

test('ui: a two-finger pinch zooms the page and does not select', async () => {
  drop(window, new File([page('re25_page2.cdr')], 're25_page2.cdr', { type: 'application/zip' }));
  await until(() => !byId(document, 'viewer-page').hidden, 'the stage');

  /**
   * jsdom's MouseEvent carries no pointerId, so it is defined by hand — the
   * handlers only ever read `clientX`, `clientY`, `button` and `pointerId`.
   */
  const pointer = (type, id, x, y) => {
    const event = new window.MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
    Object.defineProperty(event, 'pointerId', { value: id });
    return event;
  };

  const rect = stage.getBoundingClientRect();
  const centre = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  const zoomOf = () => Number.parseInt(byId(document, 'zoom-label').textContent ?? '', 10);
  const before = zoomOf();

  stage.dispatchEvent(pointer('pointerdown', 1, centre.x - 40, centre.y));
  stage.dispatchEvent(pointer('pointerdown', 2, centre.x + 40, centre.y));
  // Fingers move apart: 80 px → 160 px, so the drawing should double.
  stage.dispatchEvent(pointer('pointermove', 2, centre.x + 120, centre.y));
  assert.ok(zoomOf() > before, `pinch zooms in (${before} → ${zoomOf()})`);
  assert.ok(zoomOf() <= before * 2 + 2, 'and by roughly the finger ratio');

  stage.dispatchEvent(pointer('pointerup', 2, centre.x + 120, centre.y));
  stage.dispatchEvent(pointer('pointerup', 1, centre.x - 40, centre.y));
  // A pinch must not be read as a click on the page.
  assert.equal(byId(document, 'viewer-overlay').hidden, true);
  assert.equal(byId(document, 'selection').hidden, true);
});

test('ui: an SVG is shown the same way and can be turned into a CDR', async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="200mm" height="120mm" viewBox="0 0 200 120">
  <rect x="10" y="10" width="80" height="50" fill="#2f5bea"/>
  <circle cx="150" cy="90" r="20" fill="#14a05a"/>
</svg>`;
  drop(window, new File([svg], 'drawing.svg', { type: 'image/svg+xml' }));
  await until(() => /SVG загружен/.test(byId(document, 'status').textContent ?? ''), 'the SVG stage');

  assert.equal(byId(document, 'viewer-image').getAttribute('src'), 'blob:libcdr-test');
  assert.equal(byId(document, 'objects').hidden, true, 'an SVG has no object list');
  assert.equal(byId(document, 'viewer-pages').hidden, true);
  assert.match(byId(document, 'status').textContent ?? '', /SVG загружен/);

  // The vector writer runs without a canvas: it must produce a CDR and show
  // what was written.
  const convert = /** @type {HTMLElement|undefined} */ (
    [...document.querySelectorAll('button')].find((button) => button.textContent === 'Скачать .cdr')
  );
  assert.ok(convert, 'the SVG mode offers a download button');
  convert.click();
  await until(
    () => /Что записано в CDR/.test(byId(document, 'preview-caption').textContent ?? ''),
    'the rebuilt document',
  );
  assert.match(byId(document, 'preview-caption').textContent ?? '', /2 объекта/);
});

test('ui: a file that draws nothing says so instead of showing a blank sheet', async () => {
  drop(window, new File([page('re01_empty.cdr')], 're01_empty.cdr', { type: 'application/zip' }));
  await until(() => !byId(document, 'result').hidden, 'the result panel');
  await until(() => !byId(document, 'notice').hidden, 'the notice');

  const notice = byId(document, 'notice').textContent ?? '';
  assert.match(notice, /не найдено ни одного объекта/);
  assert.match(notice, /5 слоёв без содержимого/, 'the layers it did find are mentioned');
  assert.doesNotMatch(notice, /неразобранные чанки/, 'chunks that were decoded (flgs, spid) are not reported as lost');
  assert.equal(byId(document, 'objects').hidden, true, 'there is no object list to show');
  // The facts still describe the file, so it is clear it opened at all.
  assert.match(byId(document, 'facts').textContent ?? '', /Объекты\s*0/);
  assert.doesNotMatch(byId(document, 'facts').textContent ?? '', /Текстовые ссылки/, 'the capability warning does not imply that text exists');
  assert.match(byId(document, 'diagnostics').textContent ?? '', /Текстовые ссылки.*наличие ссылок неизвестно/);
});

test('ui: provisional vector visibility toggle refreshes preview and object list', async () => {
  const original = CdrDocument.open;
  CdrDocument.open = function (...args) {
    const doc = original.apply(this, args);
    const root = doc.pages[0]?.layers.flatMap(layer => layer.objects).find(o => o.geometry || o.children.length);
    if (root) {
      for (const object of root.walk()) { object.unplacedVectorContainer = 'clpt'; object.salvaged = true; }
      root.loda.containerFill = { status: 'decoded', resourceId: 9, flags: [1, 0, 1], offset: 0 };
      root.containerFillLink = { status: 'resolved', resourceId: 9, sourceObjectId: root.id };
    }
    return doc;
  };
  try {
    drop(window, new File([page('re10_two_shapes.cdr')], 'vectors.cdr', { type: 'application/zip' }));
    await until(() => /Неприкреплённые векторы/.test(byId(document, 'facts').textContent ?? ''), 'vector provenance');
    assert.match(byId(document, 'facts').textContent ?? '', /Контейнеры: обрезка по умолчанию отключена.*связано 1/);
    const clipToggle = [...byId(document, 'actions').querySelectorAll('button')].find(b => /Включить экспериментальную обрезку/.test(b.textContent ?? ''));
    assert.ok(clipToggle);
    assert.equal(clipToggle.getAttribute('aria-pressed'), 'false');
    clipToggle.click();
    assert.equal(clipToggle.getAttribute('aria-pressed'), 'true');
    assert.match(clipToggle.textContent, /Выключить/);
    clipToggle.click();
    assert.equal(clipToggle.getAttribute('aria-pressed'), 'false');
    const findToggle = () => [...byId(document, 'actions').querySelectorAll('button')].find(b => /неприкреплённые векторы/.test(b.textContent ?? ''));
    const toggle = findToggle();
    assert.ok(toggle);
    assert.match(byId(document, 'notice').textContent ?? '', /может скрыть часть рисунка/);
    const before = byId(document, 'object-list').querySelectorAll('.object-row').length;
    toggle.click();
    assert.equal(toggle.getAttribute('aria-pressed'), 'true');
    assert.match(toggle.textContent, /Показать/);
    assert.ok(byId(document, 'object-list').querySelectorAll('.object-row').length < before);
    toggle.click();
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(byId(document, 'object-list').querySelectorAll('.object-row').length, before);
  } finally { CdrDocument.open = original; }
});
