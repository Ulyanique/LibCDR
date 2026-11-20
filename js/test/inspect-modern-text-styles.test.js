import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CdrDocument } from '../src/index.js';
import { inspectModernTxsm, inspectModernDocument } from '../../tools/inspect-modern-text-styles.mjs';

const dir = fileURLToPath(new URL('../../samples/req06_text_sizes/', import.meta.url));
const script = fileURLToPath(new URL('../../tools/inspect-modern-text-styles.mjs', import.meta.url));
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
function synthetic(version = 1700) {
  const enc = version < 1700 ? 'utf16le' : 'utf8';
  const json = object => {
    const b = Buffer.from(JSON.stringify(object), enc);
    return Buffer.concat([u32(version < 1700 ? b.length / 2 : b.length), b]);
  };
  const base = { paragraph: { justify: '2', leftMargin: '0' }, character: { latin: { font: 'Arial', size: '42333' } } };
  const override = { character: { latin: { font: 'Other', weight: '1024' } } };
  return Buffer.concat([
    u32(0), Buffer.alloc(37), u32(1), u32(42), Buffer.alloc(48), u32(0), Buffer.alloc(8),
    Buffer.alloc(16), u32(0), u32(1), u32(15), Buffer.alloc(1), json(base), u32(2),
    u16(1), u16(0), u16(0), u16(1), u16(1), u16(0), json(override),
    u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1),
    Buffer.from([0xaa, 0xbb]),
  ]);
}

test('modern txsm inventory reads bounded style records and descriptor usage', () => {
  for (const version of [1600, 1700]) {
    const r = inspectModernTxsm(synthetic(version), version);
    assert.equal(r.frameFlag, 0);
    assert.equal(r.frameId, 42);
    assert.equal(r.styleId, 15);
    assert.equal(r.baseStyle.justify, '2');
    assert.equal(r.baseStyle.font, 'Arial');
    assert.equal(r.runCount, 2);
    assert.equal(r.runs[1].override.font, 'Other');
    assert.equal(r.runs[1].override.weight, '1024');
    assert.deepEqual(r.usage.map(x => [x.key, x.describedCharacters]), [[0, 1], [2, 1]]);
    assert.deepEqual(r.unmatchedStyleIndices, []);
    assert.equal(r.remainingBytes, 2);
    assert.equal(r.remainingHexPrefix, 'aabb');
    assert.equal(r.remainingTruncated, false);
  }
});

test('modern txsm inventory rejects unknown versions and malformed layouts', () => {
  assert.throws(() => inspectModernTxsm(synthetic(), null), /known CoreVersion/);
  assert.throws(() => inspectModernTxsm(synthetic(), 1500), /known CoreVersion/);
  assert.throws(() => inspectModernTxsm(synthetic(), 2700), /known CoreVersion/);
  assert.throws(() => inspectModernTxsm(synthetic().subarray(0, 30), 1700), /truncated/);
  let b = synthetic(); b.writeUInt32LE(2, 41);
  assert.throws(() => inspectModernTxsm(b, 1700), /single-frame/);
  b = synthetic(); b.writeUInt32LE(1, 97);
  assert.throws(() => inspectModernTxsm(b, 1700), /text-on-path/);
  b = synthetic(); b.writeUInt32LE(0xffffffff, 138);
  assert.throws(() => inspectModernTxsm(b, 1700), /style exceeds size limit|truncated/);
});

test('known-version req06 files show one paragraph and explicit story records', () => {
  const names = readdirSync(dir).filter(n => /^req06_text_sizes_v.*\.cdr$/.test(n) && !/_v(15|27)\.cdr$/.test(n));
  assert.equal(names.length, 13);
  for (const name of names) {
    const doc = CdrDocument.open(readFileSync(`${dir}/${name}`), { verifyZipCrc: true });
    const before = doc.toSVG({ pageIndex: 1 });
    const r = inspectModernDocument(doc);
    assert.equal(r.stories.length, 5, name);
    assert.ok(r.stories.every(x => x.status === 'inspected'), name);
    const p = r.stories.filter(x => x.frameFlag === 0);
    assert.equal(p.length, 1, name);
    assert.equal(p[0].baseStyle.justify, null, name);
    assert.equal(p[0].baseStyle.interLineSpacing, '1000000', name);
    assert.equal(p[0].runCount, 1, name);
    assert.equal(p[0].baseStyle.sizeRaw, '49389', name);
    assert.equal(doc.toSVG({ pageIndex: 1 }), before, 'inventory does not alter the model or SVG');
  }
});

test('CLI rejects unknown version and reports X6 records with hash and CRC', () => {
  const output = JSON.parse(execFileSync(process.execPath, [script, `${dir}/req06_text_sizes_v16.cdr`], { encoding: 'utf8' }));
  assert.equal(output.coreVersion, 1600);
  assert.equal(output.zipIntegrity, 'verified');
  assert.equal(output.sha256, '49bd506d3519257cc79f4b82e7790c9adac21e9b60a2412dcd208584abbe578e');
  const bad = spawnSync(process.execPath, [script, `${dir}/req06_text_sizes_v27.cdr`], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /known CoreVersion/);
});
