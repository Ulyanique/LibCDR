import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { CdrDocument } from '../src/index.js';
import { inspectModernDocument } from '../../tools/inspect-modern-text-styles.mjs';
import { compareModernText } from '../../tools/compare-modern-text-oracle.mjs';

const tool = fileURLToPath(new URL('../../tools/compare-modern-text-oracle.mjs', import.meta.url));
const wrap = body => `<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
const doc = body => new JSDOM(wrap(body), { contentType: 'image/svg+xml' }).window.document;
const inspected = (candidate, decodedText) => ({ status: 'inspected', descriptorText: { status: 'candidate', text: candidate }, decodedText });

test('compares independent multisets including duplicate texts and normalizes line endings only', () => {
  const inventory = { stories: [inspected('A\rB', 'wrong'), inspected('A\rB', 'wrong'), inspected('C', 'C')] };
  const result = compareModernText(inventory, [doc('<text><tspan>\nA\n</tspan><tspan>\nB</tspan></text>'), doc('<text><tspan>\nC</tspan></text>')]);
  assert.equal(result.svgPages, 2);
  assert.equal(result.differingStories, 2);
  assert.deepEqual([result.candidate.matched, result.candidate.inventoryOnly, result.candidate.svgOnly], [2, 1, 0]);
  assert.deepEqual([result.heuristic.matched, result.heuristic.inventoryOnly, result.heuristic.svgOnly], [1, 2, 1]);
  assert.deepEqual(result.candidate.differences, [{ text: 'A\nB', inventory: 2, svg: 1 }]);
});

test('normalization retains leading breaks but can hide CRLF versus LF differences', () => {
  const leading = { stories: [inspected('\rЯНВАРЬ ', '\rЯНВАРЬ ')] };
  const preserved = compareModernText(leading, doc('<text><tspan>\n\n</tspan><tspan>\nЯНВАРЬ </tspan></text>'));
  assert.equal(preserved.candidate.matched, 1);
  const missing = compareModernText(leading, doc('<text><tspan>\nЯНВАРЬ </tspan></text>'));
  assert.equal(missing.candidate.matched, 0);
  assert.equal(missing.candidate.inventoryOnly, 1);
  assert.equal(missing.candidate.svgOnly, 1);
  const crlf = compareModernText({ stories: [inspected('A\r\nB', 'A\r\nB')] },
    doc('<text><tspan>\nA\nB</tspan></text>'));
  assert.equal(crlf.candidate.matched, 1, 'the comparator intentionally normalizes CRLF and LF');
});

test('speculative probe stories are excluded from oracle comparisons', () => {
  const story = { ...inspected('ok', 'ok'), status: 'probed', speculativeFields: [{ byteLength: 1 }] };
  const result = compareModernText({ stories: [story] }, doc('<text><tspan>ok</tspan></text>'));
  assert.equal(result.unresolvedStories, 1);
  assert.equal(result.candidate.matched, 0);
  assert.equal(result.heuristic.matched, 0);
  assert.equal(result.candidate.svgOnly, 1);
});

test('reports uninspected records and unsupported SVG separately', () => {
  const inventory = { stories: [{ status: 'unresolved', reason: 'path' }, { status: 'inspected', descriptorText: { status: 'unresolved' }, decodedText: null }] };
  const result = compareModernText(inventory, doc('<text>direct</text><text><![CDATA[direct]]><tspan>span</tspan></text><text><tspan><tspan>nested</tspan></tspan></text><text><tspan> </tspan></text>'));
  assert.equal(result.unresolvedStories, 1);
  assert.equal(result.unresolvedCandidates, 1);
  assert.equal(result.missingHeuristic, 1);
  assert.equal(result.unsupportedSvgTexts, 3);
  assert.equal(result.candidate.svgOnly, 1);
  assert.throws(() => compareModernText({}, doc('')), /inventory/);
  assert.throws(() => compareModernText(inventory, []), /page count/);
  assert.throws(() => compareModernText(inventory, new JSDOM('<html/>').window.document), /not an SVG/);
});

test('controlled real req06 stories match a synthetic SVG without applying candidates', () => {
  const bytes = readFileSync(new URL('../../samples/req06_text_sizes/req06_text_sizes_v16.cdr', import.meta.url));
  const cdr = CdrDocument.open(bytes, { verifyZipCrc: true });
  const inventory = inspectModernDocument(cdr);
  const lines = ['Arial 12', 'Arial 24 Bold', 'Arial 48 Italic', 'Привет, мир!',
    'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed consequat felis scelerisque eros mattis, eget porta sem'];
  const result = compareModernText(inventory, doc(lines.map(s => `<text><tspan>\n${s}</tspan></text>`).join('')));
  assert.equal(result.candidate.matched, 5);
  assert.equal(result.heuristic.matched, 5);
  assert.equal(result.unresolvedStories, 0);
});

test('real mixed-width req06 backup can be compared against a synthetic split-span SVG', () => {
  const bytes = readFileSync(new URL('../../samples/req06_text_sizes/Резервная_копия_req06_text_sizes_v21.cdr', import.meta.url));
  const inventory = inspectModernDocument(CdrDocument.open(bytes, { verifyZipCrc: true }));
  const text = '<text><tspan>\nArial 12\n</tspan><tspan>\nArial 24 Bold</tspan><tspan>\n\n</tspan>' +
    '<tspan>\nArial 48 Italic</tspan><tspan>\n\n</tspan><tspan>\nПривет, мир!</tspan></text>';
  const paragraph = '<text><tspan>\nLorem ipsum dolor sit amet, consectetur adipiscing elit. Sed consequat felis scelerisque eros mattis, eget porta sem</tspan></text>';
  const result = compareModernText(inventory, doc(text + paragraph));
  assert.equal(result.candidate.matched, 2);
  assert.equal(result.heuristic.matched, 1);
  assert.equal(result.differingStories, 1);
});

test('CLI accepts pages and rejects duplicates and XML doctype', () => {
  const dir = mkdtempSync(join(tmpdir(), 'libcdr-modern-oracle-'));
  try {
    const input = join(dir, 'in.json'), a = join(dir, 'a.svg'), b = join(dir, 'b.svg');
    writeFileSync(input, JSON.stringify({ stories: [inspected('ok', 'wrong')] }));
    writeFileSync(a, wrap('<text><tspan>\nok</tspan></text>'));
    writeFileSync(b, wrap(''));
    const run = (...args) => spawnSync(process.execPath, [tool, input, ...args], { encoding: 'utf8' });
    const good = run(a, b);
    assert.equal(good.status, 0, good.stderr);
    assert.equal(JSON.parse(good.stdout).candidate.matched, 1);
    const duplicate = run(a, a);
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /duplicate/);
    writeFileSync(b, '<!DOCTYPE svg>' + wrap(''));
    const bad = run(b);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /DOCTYPE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
