import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdrDocument } from '../src/index.js';
import { pageObjects } from '../../web/convert.js';
import {
  MAX_SCALE,
  MIN_SCALE,
  PX_PER_MM,
  actualView,
  boxPercent,
  boxView,
  clampView,
  fitView,
  hitTest,
  matchesRow,
  objectRows,
  paintOrder,
  panView,
  percentForScale,
  scaleForPercent,
  stagePointToMm,
  zoomView,
} from '../../web/viewer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const samples = path.resolve(here, '../../samples');
const open = (name) => CdrDocument.open(new Uint8Array(readFileSync(path.join(samples, name))));

const page = { width: 210, height: 297 };
const stage = { width: 640, height: 480 };

/**
 * @param {Partial<{id: number, name: string, kind: string, bbox: object, usdn: number,
 *   children: any[], geometry: any, text: any}>} [overrides]
 */
function object(overrides = {}) {
  return {
    id: 1,
    name: 'Rectangle',
    kind: 'shape',
    bbox: { x: -10, y: -20, width: 20, height: 40 },
    usdn: 1,
    children: [],
    geometry: { type: 'rect' },
    text: null,
    ...overrides,
  };
}

test('viewer: a fitted view centres the page and leaves the padding free', () => {
  const view = fitView(page, stage, 20);
  assert.ok(view.scale > 0);
  const drawnWidth = page.width * view.scale;
  const drawnHeight = page.height * view.scale;
  assert.ok(drawnWidth <= stage.width - 40 + 1e-9, 'page fits horizontally');
  assert.ok(drawnHeight <= stage.height - 40 + 1e-9, 'page fits vertically');
  assert.equal(Math.round(view.x + drawnWidth / 2), Math.round(stage.width / 2));
  assert.equal(Math.round(view.y + drawnHeight / 2), Math.round(stage.height / 2));
  // A tall A4 page in a wide stage is limited by the height.
  assert.ok(Math.abs(drawnHeight - (stage.height - 40)) < 1e-6);
});

test('viewer: 100 % means one millimetre at 96 dpi, centred', () => {
  const view = actualView(page, stage);
  assert.equal(view.scale, PX_PER_MM);
  assert.equal(percentForScale(view.scale), 100);
  assert.equal(view.x, (stage.width - page.width * PX_PER_MM) / 2);
});

test('viewer: percentages and scales round-trip and clamp', () => {
  for (const percent of [10, 25, 50, 100, 200, 400]) {
    assert.equal(percentForScale(scaleForPercent(percent)), percent);
  }
  assert.equal(scaleForPercent(0), MIN_SCALE);
  assert.equal(scaleForPercent(10000), MAX_SCALE);
});

test('viewer: zooming keeps the point under the cursor in place', () => {
  const start = fitView(page, stage, 20);
  const anchor = { x: 200, y: 150 };
  for (const factor of [1.25, 1.25, 0.5, 3]) {
    const next = zoomView(start, factor, anchor);
    const before = stagePointToMm(anchor, start, page);
    const after = stagePointToMm(anchor, next, page);
    assert.ok(Math.abs(before.xMm - after.xMm) < 1e-9);
    assert.ok(Math.abs(before.yMm - after.yMm) < 1e-9);
  }
});

test('viewer: zoom stops at the limits instead of running away', () => {
  let view = fitView(page, stage);
  for (let i = 0; i < 40; i += 1) view = zoomView(view, 2, { x: 0, y: 0 });
  assert.equal(view.scale, MAX_SCALE);
  for (let i = 0; i < 80; i += 1) view = zoomView(view, 0.5, { x: 0, y: 0 });
  assert.equal(view.scale, MIN_SCALE);
});

test('viewer: panning moves the page and clamping keeps it reachable', () => {
  const start = fitView(page, stage);
  const moved = panView(start, 40, -25);
  assert.equal(moved.x, start.x + 40);
  assert.equal(moved.y, start.y - 25);
  const lost = clampView(panView(start, 100000, 100000), page, stage, 48);
  assert.ok(lost.x <= stage.width - 48 + 1e-9);
  assert.ok(lost.y <= stage.height - 48 + 1e-9);
  // Over-scrolling to the left keeps a sliver visible too.
  const far = clampView(panView(start, -100000, -100000), page, stage, 48);
  assert.ok(far.x >= 48 - page.width * start.scale - 1e-9);
  assert.ok(far.y >= 48 - page.height * start.scale - 1e-9);
});

test('viewer: stage pixels map back to model millimetres', () => {
  const view = fitView(page, stage);
  const centre = { x: view.x + (page.width * view.scale) / 2, y: view.y + (page.height * view.scale) / 2 };
  const at = stagePointToMm(centre, view, page);
  assert.ok(Math.abs(at.xMm) < 1e-9);
  assert.ok(Math.abs(at.yMm) < 1e-9);
  // Y is flipped: the top of the stage is +height/2 in the model.
  const topLeft = stagePointToMm({ x: view.x, y: view.y }, view, page);
  assert.equal(topLeft.xMm, -page.width / 2);
  assert.equal(topLeft.yMm, page.height / 2);
});

test('viewer: a box becomes page percentages with Y flipped', () => {
  // A box filling the top-right quarter of the page.
  const percent = boxPercent({ x: 0, y: 0, width: 105, height: 148.5 }, page);
  assert.deepEqual(percent, { left: 50, top: 0, width: 50, height: 50 });
  const centre = boxPercent({ x: -10, y: -10, width: 20, height: 20 }, page);
  assert.equal(Math.round(centre.left), 45);
  assert.equal(Math.round(centre.width), Math.round((20 / 210) * 100));
});

test('viewer: paint order is ascending usdn and is the exporter\'s own order', () => {
  const objects = [object({ id: 3, usdn: 20 }), object({ id: 1, usdn: 5 }), object({ id: 2, usdn: 12 })];
  assert.deepEqual(paintOrder(objects).map((o) => o.id), [1, 2, 3]);
  // Objects without a number are ties, so they keep the order they arrived in
  // — the same rule the SVG exporter uses, which is why both share the function.
  const mixed = [object({ id: 1, usdn: null }), object({ id: 2, usdn: 4 })];
  assert.deepEqual(paintOrder(mixed).map((o) => o.id), [1, 2]);
  // The input is never mutated.
  assert.deepEqual(objects.map((o) => o.id), [3, 1, 2]);
});

test('viewer: the object list is top-first and nests groups', () => {
  const pageObjects = [
    object({ id: 5, usdn: 10, bbox: { x: -50, y: 0, width: 20, height: 20 } }),
    object({
      id: 9,
      name: 'Group',
      kind: 'group',
      usdn: 20,
      bbox: { x: 0, y: 0, width: 40, height: 40 },
      children: [
        object({ id: 13, usdn: 13, bbox: { x: 0, y: 0, width: 40, height: 40 } }),
        object({ id: 14, usdn: 14, bbox: { x: 5, y: 5, width: 10, height: 10 } }),
      ],
    }),
  ];
  const rows = objectRows(pageObjects);
  assert.deepEqual(rows.map((row) => [row.id, row.depth]), [
    [9, 0],
    [14, 1],
    [13, 1],
    [5, 0],
  ]);
  assert.equal(rows[0].group, true);
  assert.equal(rows[1].group, false);
  assert.equal(rows[1].geometry, 'rect');
});

test('viewer: the object filter looks at name, text and kind', () => {
  const row = {
    id: 14,
    name: 'Макет',
    kind: 'unknown',
    depth: 0,
    group: false,
    box: null,
    text: 'Макет CMYK A4',
    geometry: 'path',
  };
  assert.equal(matchesRow(row, ''), true, 'an empty query keeps everything');
  assert.equal(matchesRow(row, '   '), true);
  assert.equal(matchesRow(row, 'макет'), true, 'case is ignored');
  assert.equal(matchesRow(row, 'CMYK'), true);
  assert.equal(matchesRow(row, 'a4'), true);
  assert.equal(matchesRow(row, 'unknown'), true, 'the kind is searchable too');
  assert.equal(matchesRow(row, 'эллипс'), false);
  // A shape with no name and no text can still be found by its kind.
  assert.equal(matchesRow({ ...row, name: '', text: null, kind: 'shape' }, 'shape'), true);
  assert.equal(matchesRow({ ...row, name: '', text: null }, 'null'), false);
});

test('viewer: clicking picks the topmost object, and children before groups', () => {
  const children = [
    object({ id: 13, usdn: 13, bbox: { x: 0, y: 0, width: 40, height: 40 } }),
    object({ id: 14, usdn: 14, bbox: { x: 20, y: 20, width: 20, height: 20 } }),
  ];
  const objects = [
    object({ id: 9, kind: 'group', usdn: 10, bbox: { x: 0, y: 0, width: 40, height: 40 }, children }),
    object({ id: 20, usdn: 30, bbox: { x: 25, y: 25, width: 10, height: 10 } }),
  ];
  // The last drawn object wins where it overlaps.
  assert.equal(hitTest(objects, { xMm: 30, yMm: 30 })?.id, 20);
  // Elsewhere inside the group the child wins over the group box.
  assert.equal(hitTest(objects, { xMm: 5, yMm: 5 })?.id, 13);
  // And the group itself is still selectable in a gap of its box.
  const gap = [object({ id: 9, kind: 'group', usdn: 10, bbox: { x: 0, y: 0, width: 40, height: 40 }, children: [] })];
  assert.equal(hitTest(gap, { xMm: 5, yMm: 5 })?.id, 9);
  // Outside every box there is nothing to select.
  assert.equal(hitTest(objects, { xMm: -500, yMm: -500 }), null);
});

test('viewer: framing a box fills the stage and centres on it', () => {
  const view = boxView({ x: 10, y: 20, width: 30, height: 10 }, page, stage, 40);
  const centre = stagePointToMm({ x: stage.width / 2, y: stage.height / 2 }, view, page);
  assert.ok(Math.abs(centre.xMm - 25) < 1e-6);
  assert.ok(Math.abs(centre.yMm - 25) < 1e-6);
  // Width is the binding dimension here, so the box spans the stage minus padding.
  assert.ok(Math.abs(30 * view.scale - (stage.width - 80)) < 1e-6);
  // A zero-sized box (a line) must not divide by zero.
  const line = boxView({ x: 0, y: 0, width: 0, height: 0 }, page, stage);
  assert.ok(Number.isFinite(line.scale) && line.scale > 0);
});

test('viewer: a real page lists and hit-tests the objects it renders', () => {
  // Integration with the model: the viewer must agree with the exporter about
  // what is on the page and what is on top.
  const doc = open('test.cdr');
  const roots = pageObjects(doc, 1);
  const rows = objectRows(roots);
  assert.equal(rows.length, roots.length, 'test.cdr is a flat page');
  assert.deepEqual(
    rows.map((row) => row.id),
    [...roots].sort((left, right) => (right.usdn ?? 0) - (left.usdn ?? 0)).map((object) => object.id),
  );

  const page = doc.pageSizeMm();
  // The top band of the plate is the wide black rectangle (usdn 13), the bottom
  // one the embedded raster (usdn 22); the middle of the page is paper.
  assert.equal(hitTest(roots, { xMm: 0, yMm: 30 })?.id, 13);
  // The orange triangle (usdn 14) sits on top of that rectangle.
  assert.equal(hitTest(roots, { xMm: 0, yMm: 50 })?.id, 12);
  assert.equal(hitTest(roots, { xMm: 0, yMm: -60 })?.kind, 'unknown');
  assert.equal(hitTest(roots, { xMm: 0, yMm: 0 }), null);
  // Far outside the page there is nothing.
  assert.equal(hitTest(roots, { xMm: page.width, yMm: page.height }), null);

  // Every row's box maps into the page's percentages, never off the page.
  for (const row of rows) {
    if (!row.box) continue;
    const percent = boxPercent(row.box, page);
    assert.ok(percent.left >= -50 && percent.left <= 150);
    assert.ok(percent.top >= -50 && percent.top <= 150);
    assert.ok(percent.width > 0 && percent.height > 0);
  }
});
