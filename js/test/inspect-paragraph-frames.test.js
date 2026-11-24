import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CdrDocument } from '../src/index.js';
import { candidateFrameAabb, inspectParagraphFrames, inspectParagraphLoda } from '../../tools/inspect-paragraph-frames.mjs';

const dir = fileURLToPath(new URL('../../samples/req06_text_sizes/', import.meta.url));
const script = fileURLToPath(new URL('../../tools/inspect-paragraph-frames.mjs', import.meta.url));
function synthetic() {
  const b = new Uint8Array(52), v = new DataView(b.buffer);
  // Two arguments: type table is stored in reverse order.
  [52, 2, 20, 28, 6, 36, 48, 0xc8, 0x1e, 0, 100000, 200000, 1]
    .forEach((n, i) => v.setUint32(i * 4, n, true));
  return b;
}

test('paragraph frame candidates are bounded and not a layout result', () => {
  const r = inspectParagraphLoda(synthetic());
  assert.equal(r.status, 'candidate');
  assert.deepEqual(r.localMm, { width: 10, height: 20 });
  assert.equal(r.argumentOffset, 36);
  const transform = { xx: 0, xy: -1, yx: 1, yy: 0, tx: 50000, ty: 30000 };
  assert.deepEqual(candidateFrameAabb(r.localMm, transform), { x: 5, y: 3, width: 20, height: 10 });
  assert.equal(candidateFrameAabb(r.localMm, { ...transform, xx: NaN }), null);
});

test('paragraph frame parser refuses malformed, ambiguous and overlapping data', () => {
  assert.match(inspectParagraphLoda(new Uint8Array(5)).reason, /truncated-header/);
  let b = synthetic(); new DataView(b.buffer).setUint32(16, 4, true);
  assert.equal(inspectParagraphLoda(b).reason, 'not-paragraph-type');
  b = synthetic(); new DataView(b.buffer).setUint32(28, 0x1e, true);
  assert.equal(inspectParagraphLoda(b).reason, 'missing-or-ambiguous-coordinate-argument');
  b = synthetic(); new DataView(b.buffer).setUint32(24, 40, true);
  assert.equal(inspectParagraphLoda(b).reason, 'truncated-or-overlapping-coordinate-argument');
  b = synthetic(); new DataView(b.buffer).setInt32(40, -1, true);
  assert.equal(inspectParagraphLoda(b).reason, 'nonpositive-frame-dimensions');
  b = synthetic(); new DataView(b.buffer).setUint32(32, 0x63, true);
  assert.equal(inspectParagraphLoda(b).reason, 'missing-or-ambiguous-coordinate-argument');
});

test('all 15 controlled req06 versions carry the same local candidate and transformed bounds', () => {
  const files = readdirSync(dir).filter(name => /^req06_text_sizes_v.*\.cdr$/.test(name));
  assert.equal(files.length, 15);
  for (const name of files) {
    const doc = CdrDocument.open(readFileSync(`${dir}/${name}`), { verifyZipCrc: true });
    const before = doc.toSVG({ pageIndex: 1 });
    const report = inspectParagraphFrames(doc);
    assert.equal(report.frames.length, 1, name);
    const frame = report.frames[0];
    assert.equal(frame.candidate.status, 'candidate', name);
    assert.deepEqual(frame.candidate.localMm, { width: 80.4763, height: 46.5016 }, name);
    assert.ok(Math.abs(frame.candidateAabbMm.width - 100) < 0.001, name);
    assert.ok(Math.abs(frame.candidateAabbMm.height - 40) < 0.001, name);
    assert.ok(Math.abs(frame.candidateAabbMm.x - frame.modelBboxMm.x) < 0.001, name);
    assert.ok(Math.abs(frame.candidateAabbMm.y - frame.modelBboxMm.y) < 0.001, name);
    assert.equal(doc.toSVG({ pageIndex: 1 }), before, 'research did not change SVG');
  }
});

test('paragraph inventory separates master pages and declines old coordinate versions', () => {
  const bytes = readFileSync(`${dir}/req06_text_sizes_v16.cdr`);
  const doc = CdrDocument.open(bytes);
  const paragraph = [...doc.objects()].find(object => object.loda?.typeCode === 6);
  assert.ok(paragraph && doc.masterPage?.layers.length);
  doc.masterPage.layers[0].objects.push(paragraph);
  const frames = inspectParagraphFrames(doc).frames;
  assert.equal(frames.length, 2);
  assert.deepEqual(frames.map(f => f.spread).sort(), ['master', 'page']);
  doc.version = { ...doc.version, coreVersion: 500 };
  for (const frame of inspectParagraphFrames(doc).frames) {
    assert.equal(frame.candidate.reason, 'unsupported-coordinate-version');
    assert.equal(frame.candidateAabbMm, null);
  }
});

test('CLI includes SHA-256 and preserves unknown version as unknown', () => {
  const report = JSON.parse(execFileSync(process.execPath, [script, `${dir}/req06_text_sizes_v27.cdr`], { encoding: 'utf8' }));
  assert.equal(report.coreVersion, null);
  assert.equal(report.zipIntegrity, 'verified');
  assert.equal(report.sha256, '12aa5fea9de1246a92452b9e73166b40b217fae1f4670dc423711d1466e03cae');
  assert.ok(report.limitations.some(s => s.includes('unknown versions')));
});
