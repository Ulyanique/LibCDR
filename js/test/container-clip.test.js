import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CdrDocument, CdrLayer, CdrObject, CdrPage } from '../src/index.js';

function fixture() {
  const doc = CdrDocument.open(readFileSync(new URL('../../samples/re02_rect.cdr', import.meta.url)));
  const owner = new CdrObject({ id: 1001, kind: 'shape',
    geometry: { type: 'rectangle', width: 10, height: 8, localX: 1, localY: -8, localWidth: 10, localHeight: 8 },
    bbox: { x: 3, y: -5, width: 10, height: 8 },
    transform: { matrix: { xx: 1, xy: 0, yx: 0, yy: 1, tx: 20000, ty: 30000 } },
    fill: { space: 'rgb', r: 255, g: 0, b: 0 } });
  owner.loda = { containerFill: { status: 'decoded', resourceId: 9, flags: [1, 0, 1], offset: 0 } };
  owner.containerFillLink = { status: 'resolved', resourceId: 9, sourceObjectId: 1002 };
  const child = new CdrObject({ id: 1003, kind: 'shape', geometry: { type: 'rectangle', width: 20, height: 15 },
    bbox: { x: 0, y: -15, width: 20, height: 15 }, fill: { space: 'rgb', r: 0, g: 0, b: 255 } });
  child.unplacedVectorContainer = 'clpt';
  const source = new CdrObject({ id: 1002, kind: 'group', children: [child], bbox: child.bbox,
    transform: { matrix: { xx: 1, xy: 0, yx: 0, yy: 1, tx: 0, ty: 0 } } });
  source.unplacedVectorContainer = 'clpt'; source.unplacedVectorId = 9;
  doc.pages[0].layers[0].objects = [owner, source];
  return { doc, owner, source, child };
}

test('experimental container clip draws the source once at the owner and never changes the model', () => {
  const { doc, owner, source } = fixture();
  const originalFile = doc.write();
  const regular = doc.toSVG();
  assert.doesNotMatch(regular, /container-clip-/);
  assert.match(regular, /data-id="1002"/);
  const clipped = doc.toSVG({ experimentalContainerClips: true });
  assert.match(clipped, /<clipPath id="container-clip-1001" clipPathUnits="userSpaceOnUse">/);
  assert.match(clipped, /<rect x="1" y="-8" width="10" height="8" transform="matrix\(1 0 0 1 2 3\)"/);
  assert.match(clipped, /data-container-preview="1001" clip-path="url\(#container-clip-1001\)"/);
  assert.equal([...clipped.matchAll(/data-id="1002"/g)].length, 1);
  assert.ok(clipped.indexOf('data-id="1001"') < clipped.indexOf('data-container-preview="1001"'));
  assert.ok(clipped.indexOf('data-container-preview="1001"') < clipped.indexOf('data-id="1003"'));
  assert.match(doc.toSVG({ experimentalContainerClips: true, includeUnplacedVectors: false }), /data-id="1003"/);
  assert.doesNotMatch(doc.toSVG({ includeUnplacedVectors: false }), /data-id="1003"/);
  assert.deepEqual(doc.write(), originalFile);
  assert.deepEqual(owner.containerFillLink, { status: 'resolved', resourceId: 9, sourceObjectId: source.id });
  assert.equal(doc.toSVG(), regular, 'the option does not affect subsequent exports');
});

test('nested, shared, unsupported or changed links are left in the provisional layer', () => {
  for (const alter of [
    ({ source }) => { source.children[0].loda = { containerFill: { status: 'unresolved', reason: 'unknown' } }; },
    ({ owner }) => { owner.geometry.cornerRadius = 0.2; },
    ({ owner }) => { owner.loda.containerFill.flags = [1, 0, 0]; },
    ({ owner }) => { owner.transform.matrix.xy = 0.5; },
    ({ source }) => { source.transform.matrix.tx = 1; },
    ({ owner }) => { owner.loda.containerFill.resourceId = 10; },
    ({ doc, owner }) => { const other = new CdrObject({ id: 1004, kind: 'shape' }); other.containerFillLink = owner.containerFillLink; doc.pages[0].layers[0].objects.push(other); },
  ]) {
    const data = fixture(); alter(data);
    const svg = data.doc.toSVG({ experimentalContainerClips: true });
    assert.doesNotMatch(svg, /container-clip-/);
    assert.match(svg, /data-id="1002"/, 'unsupported source remains visible in the provisional layer');
  }
});

test('experimental source fonts are included even if its provisional layer is hidden', () => {
  const { doc, source } = fixture();
  source.children[0].text = { content: 'test', fontFamily: 'TestFace', fontSizePt: 12, bold: false, italic: false, spnd: null, txtjField: null };
  const svg = doc.toSVG({ experimentalContainerClips: true, includeUnplacedVectors: false,
    fontData: new Map([['TestFace', Uint8Array.of(0, 1, 2, 3)]]) });
  assert.match(svg, /@font-face/);
  assert.match(svg, /TestFace/);
});


test('a source on the provisional first page is clipped on its owner page only', () => {
  const { doc, owner, source } = fixture();
  doc.pages[0].layers[0].objects = [source];
  doc.pages.push(new CdrPage({ index: 2, size: doc.pages[0].size, layers: [new CdrLayer({ id: 42, objects: [owner] })] }));
  const page1 = doc.toSVG({ pageIndex: 1, experimentalContainerClips: true });
  const page2 = doc.toSVG({ pageIndex: 2, experimentalContainerClips: true });
  assert.doesNotMatch(page1, /container-clip-/);
  assert.match(page1, /data-id="1002"/, 'other pages retain their provisional source');
  assert.match(page2, /container-clip-1001/);
  assert.equal([...page2.matchAll(/data-id="1002"/g)].length, 1);
  assert.match(doc.toSVG({ pageIndex: 2, experimentalContainerClips: true, includeUnplacedVectors: false }), /data-id="1003"/);
});
