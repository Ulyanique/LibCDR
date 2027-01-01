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
    const modelFrame = [...doc.objects()].find(object => object.loda?.typeCode === 6)?.loda.paragraphFrame;
    if (doc.version?.coreVersion == null) {
      assert.equal(modelFrame?.status, 'unresolved', name);
    } else {
      assert.equal(modelFrame?.status, 'decoded', name);
      assert.equal(modelFrame?.widthMm, 80.4763, name);
      assert.equal(modelFrame?.heightMm, 46.5016, name);
    }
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

test('library frame sizes require a validated version and reject malformed input', async () => {
  const { decodeParagraphFrame, decodeLoda } = await import('../src/index.js');
  const b = synthetic();
  const unknown = decodeParagraphFrame(b);
  assert.equal(unknown.status, 'unresolved');
  if (unknown.status === 'unresolved') assert.equal(unknown.reason, 'unsupported-coordinate-version');
  for (const version of [500, 2601, NaN]) assert.equal(decodeParagraphFrame(b, version).status, 'unresolved');
  assert.deepEqual(decodeParagraphFrame(b, 1600), { status: 'decoded', argumentOffset: 36, prefixRaw: 0, widthRaw: 100000, heightRaw: 200000, widthMm: 10, heightMm: 20 });
  assert.equal(decodeLoda(b).paragraphFrame.status, 'unresolved');
  assert.equal(decodeLoda(b, 1600).paragraphFrame.widthMm, 10);
  for (const [offset, value] of [[28, 0x1e], [24, 40], [40, 0], [16, 4]]) {
    const bad = synthetic(); new DataView(bad.buffer).setUint32(offset, value, true);
    assert.equal(decodeParagraphFrame(bad, 1600).status, 'unresolved');
  }
  assert.equal(decodeParagraphFrame(b.subarray(0, 40), 1600).status, 'unresolved');
});

test('document exposes frame size and diagnostics without changing SVG', () => {
  const doc = CdrDocument.open(readFileSync(`${dir}/req06_text_sizes_v16.cdr`));
  const obj = [...doc.objects()].find(o => o.loda?.typeCode === 6);
  assert.equal(obj.loda.paragraphFrame.status, 'decoded');
  assert.equal(obj.loda.paragraphFrame.widthMm, 80.4763);
  assert.equal(obj.loda.paragraphFrame.heightMm, 46.5016);
  const report = doc.diagnostics();
  assert.equal(report.textLayout.paragraphFrames, report.textLayout.paragraphFrameSizeDecoded + report.textLayout.paragraphFrameSizeUnresolved);
  assert.ok(report.textLayout.paragraphFrameSizeDecoded > 0);
  const before = doc.toSVG({ pageIndex: 1 });
  obj.loda.paragraphFrame.widthMm = 1;
  assert.equal(doc.toSVG({ pageIndex: 1 }), before);
});

test('unknown version is unresolved in document model', () => {
  const doc = CdrDocument.open(readFileSync(`${dir}/req06_text_sizes_v27.cdr`));
  const frame = [...doc.objects()].find(o => o.loda?.typeCode === 6)?.loda.paragraphFrame;
  assert.equal(frame?.status, 'unresolved');
  assert.ok(doc.diagnostics().textLayout.paragraphFrameSizeUnresolved > 0);
});
