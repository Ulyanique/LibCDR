/**
 * Viewer maths for the CDR page preview.
 *
 * The page is drawn as one `<img>` whose CSS size is `pageMm × scale`, moved by
 * `x`/`y` inside a fixed stage — no canvas, so the vector stays crisp at any
 * zoom and the browser can pan with a transform. Everything that needs a
 * number (fitting, zooming around the cursor, hit-testing a click) lives here,
 * DOM-free, so it can be unit-tested in Node.
 *
 * Coordinates:
 * * **view** — `{scale, x, y}`: `scale` is CSS pixels per millimetre, `x`/`y`
 *   are the offset of the page's top-left corner inside the stage.
 * * **mm** — page millimetres, the model's own space: origin at the page
 *   centre, Y up.
 * * **stage** — CSS pixels inside the stage element, origin at its top-left.
 *
 * @module web/viewer
 */

/** CSS pixels in one millimetre at 100 % (96 dpi). */
export const PX_PER_MM = 96 / 25.4;

/** Zoom limits, in CSS pixels per millimetre. */
export const MIN_SCALE = PX_PER_MM * 0.1;
export const MAX_SCALE = PX_PER_MM * 40;

/**
 * @typedef {{scale: number, x: number, y: number}} View
 * @typedef {{width: number, height: number}} Size
 * @typedef {{x: number, y: number, width: number, height: number}} Box
 * @typedef {object} ViewerObject everything the viewer needs from a model object
 * @property {number} id
 * @property {string|null} [name]
 * @property {string} [kind]
 * @property {Box|null} [bbox]
 * @property {number|null} [usdn]
 * @property {ViewerObject[]} [children]
 * @property {any} [geometry]
 * @property {{content?: string}|null} [text]
 * @property {any} [bitmap]
 */

/**
 * @param {number} value
 * @param {number} low
 * @param {number} high
 * @returns {number}
 */
function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

/**
 * Stage scale for a zoom percentage.
 *
 * `mmPerUnit` is how many millimetres one page unit stands for: 1 for a CDR
 * page (the model is in millimetres), `1 / PX_PER_MM` for a plain SVG whose
 * page is measured in pixels. At 100 % one millimetre of paper is one
 * millimetre on a 96 dpi screen.
 *
 * @param {number} percent
 * @param {number} [mmPerUnit]
 * @returns {number} CSS pixels per page unit
 */
export function scaleForPercent(percent, mmPerUnit = 1) {
  return clamp((percent / 100) * (PX_PER_MM * mmPerUnit), MIN_SCALE, MAX_SCALE);
}

/**
 * @param {number} scale CSS pixels per page unit
 * @param {number} [mmPerUnit]
 * @returns {number} zoom percentage, rounded to a whole number
 */
export function percentForScale(scale, mmPerUnit = 1) {
  return Math.round((scale / (PX_PER_MM * mmPerUnit)) * 100);
}

/**
 * The view that shows the whole page, centred, with a little air around it.
 *
 * @param {Size} pageMm
 * @param {Size} viewport CSS pixels
 * @param {number} [padding] CSS pixels kept free on every side
 * @returns {View}
 */
export function fitView(pageMm, viewport, padding = 24) {
  const width = Math.max(1, pageMm.width);
  const height = Math.max(1, pageMm.height);
  const availableWidth = Math.max(40, viewport.width - padding * 2);
  const availableHeight = Math.max(40, viewport.height - padding * 2);
  const scale = clamp(
    Math.min(availableWidth / width, availableHeight / height),
    MIN_SCALE,
    MAX_SCALE,
  );
  return {
    scale,
    x: (viewport.width - width * scale) / 2,
    y: (viewport.height - height * scale) / 2,
  };
}

/**
 * 100 % zoom — one millimetre on screen is one millimetre at 96 dpi — centred.
 *
 * @param {Size} pageMm
 * @param {Size} viewport
 * @returns {View}
 */
export function actualView(pageMm, viewport) {
  return centredView(pageMm, viewport, PX_PER_MM);
}

/**
 * Centre the page at a given scale.
 *
 * @param {Size} pageMm
 * @param {Size} viewport
 * @param {number} scale CSS pixels per millimetre
 * @returns {View}
 */
export function centredView(pageMm, viewport, scale) {
  const ratio = clamp(scale, MIN_SCALE, MAX_SCALE);
  return {
    scale: ratio,
    x: (viewport.width - pageMm.width * ratio) / 2,
    y: (viewport.height - pageMm.height * ratio) / 2,
  };
}

/**
 * Zoom by `factor` while keeping the page point under `anchor` in place.
 *
 * `anchor` is in stage CSS pixels — pass the cursor position and the picture
 * grows towards the mouse instead of the stage centre, which is what every
 * image viewer does.
 *
 * @param {View} view
 * @param {number} factor e.g. 1.2 to zoom in
 * @param {{x: number, y: number}} anchor stage pixels
 * @returns {View}
 */
export function zoomView(view, factor, anchor) {
  const scale = clamp(view.scale * factor, MIN_SCALE, MAX_SCALE);
  const ratio = scale / view.scale;
  return {
    scale,
    x: anchor.x - (anchor.x - view.x) * ratio,
    y: anchor.y - (anchor.y - view.y) * ratio,
  };
}

/**
 * @param {View} view
 * @param {number} dx CSS pixels
 * @param {number} dy CSS pixels
 * @returns {View}
 */
export function panView(view, dx, dy) {
  return { scale: view.scale, x: view.x + dx, y: view.y + dy };
}

/**
 * Keep the page reachable: it may hang over the edges, but never leave the
 * stage entirely (a lost page is a dead viewer).
 *
 * @param {View} view
 * @param {Size} pageMm
 * @param {Size} viewport
 * @param {number} [keep] CSS pixels of the page that must stay visible
 * @returns {View}
 */
export function clampView(view, pageMm, viewport, keep = 48) {
  const width = pageMm.width * view.scale;
  const height = pageMm.height * view.scale;
  const minVisible = Math.min(keep, width, height);
  return {
    scale: view.scale,
    x: clamp(view.x, minVisible - width, viewport.width - minVisible),
    y: clamp(view.y, minVisible - height, viewport.height - minVisible),
  };
}

/**
 * Stage pixels → page millimetres (the model's Y-up, centre-origin space).
 *
 * @param {{x: number, y: number}} point stage CSS pixels
 * @param {View} view
 * @param {Size} pageMm
 * @returns {{xMm: number, yMm: number}}
 */
export function stagePointToMm(point, view, pageMm) {
  return {
    xMm: (point.x - view.x) / view.scale - pageMm.width / 2,
    yMm: pageMm.height / 2 - (point.y - view.y) / view.scale,
  };
}

/**
 * A box in page millimetres → percentages of the page, ready for CSS
 * `left`/`top`/`width`/`height` on an overlay element.
 *
 * Percentages rather than pixels keep the highlight glued to the page at any
 * zoom, with no re-layout on every wheel tick.
 *
 * @param {Box} box mm, Y-up, page centre origin
 * @param {Size} pageMm
 * @returns {{left: number, top: number, width: number, height: number}}
 */
export function boxPercent(box, pageMm) {
  const width = Math.max(0, box.width);
  const height = Math.max(0, box.height);
  return {
    left: ((box.x + pageMm.width / 2) / pageMm.width) * 100,
    top: ((pageMm.height / 2 - (box.y + height)) / pageMm.height) * 100,
    width: (width / pageMm.width) * 100,
    height: (height / pageMm.height) * 100,
  };
}

/**
 * Paint order, shared with the exporter so the viewer can never disagree with
 * the picture it is showing: Corel numbers objects with `usdn` and the larger
 * number is drawn on top.
 */
import { paintOrder } from '../js/src/export/svg.js';

export { paintOrder };

/**
 * Flatten a page's object tree into rows for a list, depth-first, in reading
 * order (top of the list = drawn last = on top).
 *
 * @param {ViewerObject[]} objects
 * @param {number} [depth]
 * @returns {{id: number, name: string, kind: string, depth: number, group: boolean,
 *   box: Box|null, text: string|null, geometry: string|null, bitmap: boolean}[]}
 */
export function objectRows(objects, depth = 0) {
  /** @type {ReturnType<typeof objectRows>} */
  const rows = [];
  for (const object of [...paintOrder(objects)].reverse()) {
    const children = object.children ?? [];
    rows.push({
      id: object.id,
      name: object.name ?? '',
      kind: object.kind ?? 'unknown',
      depth,
      group: children.length > 0,
      box: object.bbox ?? null,
      text: object.text?.content ?? null,
      geometry: object.geometry?.type ?? null,
      bitmap: object.bitmap ? true : false,
    });
    if (children.length > 0) rows.push(...objectRows(children, depth + 1));
  }
  return rows;
}

/**
 * Does a row survive the object-list filter?
 *
 * People look for two things in a drawing: a name they know, and a word they
 * can see on the page. So the query is matched against the name, the text
 * content and (so "текст" finds text even when the content is empty) the kind.
 * Case and surrounding space are ignored; an empty query keeps everything.
 *
 * @param {{name: string, text: string|null, kind: string}} row only the fields
 *   the filter reads, so any row-like object works
 * @param {string} query
 * @returns {boolean}
 */
export function matchesRow(row, query) {
  const needle = query.trim().toLowerCase();
  if (needle === '') return true;
  return [row.name, row.text, row.kind]
    .filter((value) => typeof value === 'string')
    .some((value) => value.toLowerCase().includes(needle));
}

/**
 * The topmost object whose box contains a point, or `null`.
 *
 * Groups are searched first (a group's box contains its children's), then the
 * children themselves; a hit on a child is more useful than a hit on the group
 * that contains it.
 *
 * @param {ViewerObject[]} objects
 * @param {{xMm: number, yMm: number}} point
 * @returns {ViewerObject|null}
 */
export function hitTest(objects, point) {
  const ordered = paintOrder(objects);
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const object = ordered[index];
    const inside = contains(object.bbox ?? null, point);
    const children = object.children ?? [];
    if (children.length > 0) {
      const child = hitTest(children, point);
      // A group box can be larger than its children (spacing, empty corners);
      // only fall back to the group when the click is inside it.
      if (child) return child;
      if (inside) return object;
      continue;
    }
    if (inside) return object;
  }
  return null;
}

/**
 * @param {Box|null|undefined} box
 * @param {{xMm: number, yMm: number}} point
 * @returns {boolean}
 */
function contains(box, point) {
  if (!box || !(box.width > 0) || !(box.height > 0)) return false;
  return (
    point.xMm >= box.x &&
    point.xMm <= box.x + box.width &&
    point.yMm >= box.y &&
    point.yMm <= box.y + box.height
  );
}

/**
 * Rows that fit a zoom: the view that frames `box` with a margin.
 *
 * @param {Box} box page millimetres
 * @param {Size} pageMm
 * @param {Size} viewport
 * @param {number} [padding]
 * @returns {View}
 */
export function boxView(box, pageMm, viewport, padding = 32) {
  const width = Math.max(box.width, pageMm.width * 0.02);
  const height = Math.max(box.height, pageMm.height * 0.02);
  const scale = clamp(
    Math.min(
      (viewport.width - padding * 2) / width,
      (viewport.height - padding * 2) / height,
    ),
    MIN_SCALE,
    MAX_SCALE,
  );
  const centreX = box.x + box.width / 2;
  const centreY = box.y + box.height / 2;
  return {
    scale,
    x: viewport.width / 2 - (centreX + pageMm.width / 2) * scale,
    y: viewport.height / 2 - (pageMm.height / 2 - centreY) * scale,
  };
}
