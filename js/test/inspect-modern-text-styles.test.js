import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CdrDocument, decodeTxsm, leafNode, listNode, serializeRiff, walkRiff } from '../src/index.js';
import { boundedStreamReader, candidateText, inspectModernTxsm, inspectModernDocument, probeOptionalString } from '../../tools/inspect-modern-text-styles.mjs';
import { summarizeStories } from '../../tools/audit-modern-text-stories.mjs';
import { readModernStory, solidTextColor, solidTextStroke } from '../src/payload/modern-story.js';

const dir = fileURLToPath(new URL('../../samples/req06_text_sizes/', import.meta.url));
const script = fileURLToPath(new URL('../../tools/inspect-modern-text-styles.mjs', import.meta.url));
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
function synthetic(version = 1700, overrideSize = '84667', overrideItalic = '0', overrideFont = 'Other', fills = null) {
  const enc = version < 1700 ? 'utf16le' : 'utf8';
  const json = object => {
    const b = Buffer.from(JSON.stringify(object), enc);
    return Buffer.concat([u32(version < 1700 ? b.length / 2 : b.length), b]);
  };
  const base = { paragraph: fills?.paragraph ?? { justify: '2', leftMargin: '0' }, character: { latin: { font: 'Arial', size: '42333', weight: '64', italic: '0',
    ...(fills && 'baseUnderline' in fills ? { underline: fills.baseUnderline } : {}) },
    ...(fills && 'base' in fills ? { fill: fills.base } : {}), ...(fills && 'baseOutline' in fills ? { outline: fills.baseOutline } : {}) } };
  const override = { ...(fills && 'overrideParagraph' in fills ? { paragraph: fills.overrideParagraph } : {}), character: { latin: { font: overrideFont, weight: '1024', size: overrideSize, italic: overrideItalic,
    ...(fills && 'overrideUnderline' in fills ? { underline: fills.overrideUnderline } : {}) },
    ...(fills && 'override' in fills ? { fill: fills.override } : {}), ...(fills && 'overrideOutline' in fills ? { outline: fills.overrideOutline } : {}) } };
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
    assert.deepEqual(r.descriptorText, { status: 'candidate', text: 'AB' });
    assert.equal(r.remainingBytes, 2);
    assert.equal(r.remainingHexPrefix, 'aabb');
    assert.equal(r.remainingTruncated, false);
  }
});

test('descriptor key transitions distinguish ascending, reordered and re-entered keys', () => {
  const source = synthetic();
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1), Buffer.from([0xaa, 0xbb])]);
  assert.ok(source.subarray(source.length - oldTail.length).equals(oldTail));
  const make = keys => Buffer.concat([source.subarray(0, source.length - oldTail.length), u32(keys.length),
    ...keys.map(key => Buffer.concat([u32(key << 16), u32(0)])), u32(keys.length), Buffer.alloc(keys.length, 65), Buffer.alloc(1)]);
  for (const [keys, expected] of [
    [[], ['empty', 0, 0, 0]],
    [[0, 0, 2, 2, 4], ['ascending', 2, 0, 0]],
    [[2, 2, 0], ['nonmonotonic', 1, 1, 0]],
    [[0, 2, 0, 2], ['repeated', 3, 1, 2]],
  ]) {
    const r = inspectModernTxsm(make(keys), 1700);
    assert.deepEqual([r.keyOrder, r.keyTransitions, r.keyDecreases, r.keyReentries], expected);
  }
  const r = inspectModernTxsm(make([0, 0, 2, 0]), 1700);
  assert.deepEqual(r.keySegments, [{ key: 0, startUnit: 0, unitCount: 2 },
    { key: 2, startUnit: 2, unitCount: 1 }, { key: 0, startUnit: 3, unitCount: 1 }]);
  assert.equal(r.segmentCount, 3);
  assert.equal(r.keySegmentsTruncated, false);
  const many = inspectModernTxsm(make(Array.from({ length: 80 }, (_, i) => (i % 2) * 2)), 1700);
  assert.equal(many.segmentCount, 80);
  assert.equal(many.keySegments.length, 32);
  assert.deepEqual(many.keySegments[31], { key: 2, startUnit: 31, unitCount: 1 });
  assert.equal(many.keySegmentsTruncated, true);
});

test('key segment offsets count descriptor units and can split a surrogate pair', () => {
  const source = synthetic();
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1), Buffer.from([0xaa, 0xbb])]);
  assert.ok(source.subarray(source.length - oldTail.length).equals(oldTail));
  const payload = Buffer.concat([source.subarray(0, source.length - oldTail.length), u32(2),
    u32(1), u32(0), u32((2 << 16) | 1), u32(0), u32(4), Buffer.from([0x3d, 0xd8, 0, 0xde]), Buffer.alloc(1)]);
  const r = inspectModernTxsm(payload, 1700);
  assert.equal(r.descriptorText.text, '😀');
  assert.deepEqual(r.keySegments, [{ key: 0, startUnit: 0, unitCount: 1 }, { key: 2, startUnit: 1, unitCount: 1 }]);
});

test('descriptor text candidate handles mixed widths conservatively', () => {
  assert.deepEqual(candidateText([1, 2, 1], Uint8Array.of(65, 0x1f, 0x04, 33)), { status: 'candidate', text: 'AП!' });
  assert.deepEqual(candidateText([2, 2], Uint8Array.of(0x3d, 0xd8, 0x00, 0xde)), { status: 'candidate', text: '😀' });
  assert.equal(candidateText([1], Uint8Array.of(0xe9)).reason, 'unknown single-byte encoding');
  assert.equal(candidateText([2], Uint8Array.of(65)).reason, 'descriptor/text byte length mismatch');
  assert.equal(candidateText([2], Uint8Array.of(0, 0xd8)).reason, 'invalid UTF-16');
  assert.equal(candidateText([3], Uint8Array.of(65, 66, 67)).reason, 'invalid width');
});

test('production reads bounded descriptor text when the modern version is known', () => {
  const original = synthetic();
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1), Buffer.from([0xaa, 0xbb])]);
  const prefix = original.subarray(0, original.length - oldTail.length);
  const story = (descs, raw, suffix = Buffer.alloc(1)) => Buffer.concat([prefix, u32(descs.length),
    ...descs.map(desc => Buffer.concat([u32(desc), u32(0)])), u32(raw.length), raw, suffix]);
  const mixed = story([0, 1, 0], Buffer.from([65, 0x1f, 4, 66]));
  assert.equal(decodeTxsm(mixed, 1700).text, 'AПB');
  assert.equal(decodeTxsm(mixed, 1700).strings[0].encoding, 'mixed');
  assert.notEqual(decodeTxsm(mixed).text, 'AПB', 'unknown version uses the existing fallback');
  const utf16 = story([1, 1, 1, 1], Buffer.from(' AB ', 'utf16le'));
  assert.equal(decodeTxsm(utf16, 1700).text, ' AB ');
  assert.equal(decodeTxsm(story([1, 1], Buffer.from([0x3d, 0xd8, 0, 0xde])), 1700).text, '😀');
  const long = story(Array(4093).fill(0), Buffer.alloc(4093, 65));
  assert.equal(decodeTxsm(long, 1700).text, 'A'.repeat(4093));
  assert.equal(readModernStory(mixed, 1500), null);
  assert.equal(readModernStory(story([0], Buffer.from([0xe9])), 1700), null);
  assert.equal(readModernStory(story([1], Buffer.from([0, 0xd8])), 1700), null);
  assert.equal(readModernStory(story([1], Buffer.from([65])), 1700), null);
  assert.equal(readModernStory(story([0], Buffer.from('A'), Buffer.from([0, 1])), 1700), null);
  assert.equal(readModernStory(mixed.subarray(0, mixed.length - 1), 1700), null);
  const unknownFlag = Buffer.from(mixed);
  const marker = Buffer.concat([u32(2), u16(1), u16(0), u16(0), u16(1), u16(1), u16(0)]);
  const at = unknownFlag.indexOf(marker);
  assert.ok(at > 0);
  unknownFlag.writeUInt16LE(1, at + 8);
  assert.equal(readModernStory(unknownFlag, 1700), null);
});

test('size segments follow descriptor keys and reject unresolved or surrogate-splitting keys', () => {
  const original = synthetic();
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1), Buffer.from([0xaa, 0xbb])]);
  const prefix = original.subarray(0, original.length - oldTail.length);
  const story = (descs, raw) => Buffer.concat([prefix, u32(descs.length),
    ...descs.map(desc => Buffer.concat([u32(desc), u32(0)])), u32(raw.length), raw, Buffer.alloc(1)]);
  const parsed = decodeTxsm(story([0, 2 << 16, 0], Buffer.from('ABC')), 1700);
  assert.deepEqual(parsed.sizeRuns.map(x => x.text), ['A', 'B', 'C']);
  assert.ok(Math.abs(parsed.sizeRuns[0].fontSizePt - 12) < 0.01);
  assert.ok(Math.abs(parsed.sizeRuns[1].fontSizePt - 24) < 0.01);
  assert.equal(decodeTxsm(story([0, 4 << 16], Buffer.from('AB')), 1700).sizeRuns, null);
  assert.equal(decodeTxsm(story([1, (2 << 16) | 1], Buffer.from([0x3d, 0xd8, 0, 0xde])), 1700).sizeRuns, null);
  assert.deepEqual(parsed.styleRuns.map(r => [r.text, r.bold, r.italic]), [['A', false, false], ['B', true, false], ['C', false, false]]);
  assert.deepEqual(parsed.familyRuns, [{ text: 'A', fontFamily: 'Arial' }, { text: 'B', fontFamily: 'Other' }, { text: 'C', fontFamily: 'Arial' }]);
  assert.equal(decodeTxsm(story([0, 4 << 16], Buffer.from('AB')), 1700).familyRuns, null);
  assert.equal(decodeTxsm(story([0, 4 << 16], Buffer.from('AB')), 1700).styleRuns, null);
  assert.equal(decodeTxsm(story([1, (2 << 16) | 1], Buffer.from([0x3d, 0xd8, 0, 0xde])), 1700).styleRuns, null);
  assert.equal(decodeTxsm(story([1, (2 << 16) | 1], Buffer.from([0x3d, 0xd8, 0, 0xde])), 1700).familyRuns, null);
  const sameSize = synthetic(1700, '42333');
  const samePrefix = sameSize.subarray(0, sameSize.length - oldTail.length);
  const faceOnly = Buffer.concat([samePrefix, u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1)]);
  const decoded = decodeTxsm(faceOnly, 1700);
  assert.equal(decoded.sizeRuns, null);
  assert.deepEqual(decoded.styleRuns.map(r => [r.text, r.bold]), [['A', false], ['B', true]]);
  const bad = synthetic(1700, '84667', 'invalid');
  const badPrefix = bad.subarray(0, bad.length - oldTail.length);
  const badFace = Buffer.concat([badPrefix, u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1)]);
  assert.equal(decodeTxsm(badFace, 1700).styleRuns, null);
  assert.ok(decodeTxsm(badFace, 1700).sizeRuns, 'invalid italic does not discard otherwise usable sizes');
  assert.ok(decodeTxsm(badFace, 1700).familyRuns, 'invalid italic does not discard otherwise usable font families');
  for (const invalidFont of ['', 'Bad\0Font', 'A'.repeat(257), '\ud800']) {
    const invalid = synthetic(1700, '84667', '0', invalidFont);
    const invalidPrefix = invalid.subarray(0, invalid.length - oldTail.length);
    const payload = Buffer.concat([invalidPrefix, u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1)]);
    const result = decodeTxsm(payload, 1700);
    assert.equal(result.familyRuns, null);
    assert.ok(result.styleRuns, 'invalid family does not discard otherwise usable face and size');
  }
});

test('opaque CMYK and full-tint spots preserve process channels and spot identity', () => {
  assert.deepEqual(solidTextColor('CMYK,USER,100,50,0,0,100,guid'), { space: 'cmyk', c: 255, m: 128, y: 0, k: 0 });
  assert.deepEqual(solidTextColor('CMYK100,USER,255,97,242,0,100,guid'), { space: 'cmyk', c: 255, m: 97, y: 242, k: 0 });
  const spot = 'SPOT,PANTONEC,74,100,palette,~,PANTONE 137 C,2,CMYK255,USER,0,97,242,0,100,guid,~,RGB255,USER,247,163,10,100,guid,~,meta';
  assert.deepEqual(solidTextColor(spot), { space: 'cmyk', c: 0, m: 97, y: 242, k: 0,
    spot: { palette: 'PANTONEC', index: 74, tint: 100, paletteId: 'palette', name: 'PANTONE 137 C' } });
  assert.equal(solidTextColor(spot.replace(',74,100,', ',74,99,')), null);
  assert.equal(solidTextColor(spot.replace('CMYK255,USER,0,97,242,0,100', 'CMYK255,USER,999,97,242,0,100').replace('RGB255,USER,247,163,10,100', 'RGB255,USER,999,163,10,100')), null);
  assert.equal(solidTextColor(spot.replace('C,2,', 'C,4,')), null, 'alternate count must be satisfied');
  assert.equal(solidTextColor('CMYK,USER,101,0,0,0,100,guid'), null);
  assert.equal(solidTextColor('CMYK255,USER,0,0,0,0,99,guid'), null);
  assert.equal(solidTextColor('A'.repeat(4097)), null);
});

test('opaque RGB text colors follow descriptors and reject unsupported or ambiguous fills', () => {
  const blue = { type: '1', primaryColor: 'RGB255,USER,0,0,102,100,guid' };
  const red = { type: '1', primaryColor: 'RGB255,USER,255,0,0,100,guid' };
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1), Buffer.from([0xaa, 0xbb])]);
  const payload = (fills, descs = [0, 2 << 16, 0], raw = Buffer.from('ABC')) => {
    const original = synthetic(1700, '84667', '0', 'Other', fills);
    return Buffer.concat([original.subarray(0, original.length - oldTail.length), u32(descs.length),
      ...descs.map(desc => Buffer.concat([u32(desc), u32(0)])), u32(raw.length), raw, Buffer.alloc(1)]);
  };
  const bytes = payload({ base: blue, override: red });
  const observed = inspectModernTxsm(bytes, 1700);
  assert.deepEqual(observed.baseStyle.fill, { status: 'rgb', color: '#000066' });
  assert.deepEqual(observed.runs[1].override.fill, { status: 'rgb', color: '#ff0000' });
  const parsed = decodeTxsm(bytes, 1700);
  assert.deepEqual(parsed.colorRuns, [
    { text: 'A', color: { space: 'rgb', r: 0, g: 0, b: 102 } },
    { text: 'B', color: { space: 'rgb', r: 255, g: 0, b: 0 } },
    { text: 'C', color: { space: 'rgb', r: 0, g: 0, b: 102 } },
  ]);
  const uniformBlue = [{ text: 'ABC', color: { space: 'rgb', r: 0, g: 0, b: 102 } }];
  assert.deepEqual(decodeTxsm(payload({ base: blue }), 1700).colorRuns, uniformBlue, 'absent override inherits base');
  assert.deepEqual(decodeTxsm(payload({ base: blue, override: blue }), 1700).colorRuns, uniformBlue);
  assert.deepEqual(decodeTxsm(payload({ base: blue, override: red }, [2 << 16, 2 << 16, 2 << 16]), 1700).colorRuns,
    [{ text: 'ABC', color: { space: 'rgb', r: 255, g: 0, b: 0 } }], 'uniform override must not fall back to the base');
  const spot = { type: '1', primaryColor: 'SPOT,PANTONEC,1,100,guid,~,Ink,1,CMYK255,USER,0,97,242,0,100,guid' };
  const mixed = decodeTxsm(payload({ base: blue, override: spot }), 1700).colorRuns;
  assert.equal(mixed[1].color.space, 'cmyk');
  assert.equal(mixed[1].color.spot.name, 'Ink');
  const uniformSpot = decodeTxsm(payload({ base: spot }), 1700).colorRuns;
  assert.equal(uniformSpot.length, 1, 'uniform spot remains visible to diagnostics');
  assert.equal(uniformSpot[0].color.spot.tint, 100);
  const sameAlternate = { type: '1', primaryColor: spot.primaryColor.replace('~,Ink,', '~,Other Ink,') };
  assert.equal(decodeTxsm(payload({ base: spot, override: sameAlternate }), 1700).colorRuns.length, 3, 'different spot identities do not merge');
  const unsupported = [null, { type: '2', primaryColor: red.primaryColor },
    { type: '1', primaryColor: 'RGB255,USER,255,0,0,99,guid' },
    { type: '1', primaryColor: 'RGB255,USER,999,0,0,100,guid' },
    { type: '1', primaryColor: 'CMYK255,USER,0,0,0,256,100,guid' },
    { type: '1', primaryColor: 'SPOT,PANTONEC,1,50,guid,~,Ink,1,RGB255,USER,255,0,0,100,guid' }];
  for (const fill of unsupported) {
    const result = decodeTxsm(payload({ base: blue, override: fill }), 1700);
    assert.equal(result.colorRuns, null);
    assert.ok(result.styleRuns, 'unsupported fill does not discard independently resolved text styles');
  }
  assert.equal(decodeTxsm(payload({ base: blue, override: red }, [0, 4 << 16], Buffer.from('AB')), 1700).colorRuns, null);
  assert.equal(decodeTxsm(payload({ base: blue, override: red }, [1, (2 << 16) | 1], Buffer.from([0x3d, 0xd8, 0, 0xde])), 1700).colorRuns, null);
});

test('absolute artistic line spacing is bounded and independent from run styling', () => {
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1)]);
  const build = (paragraph, text = 'A\rB', extra = {}) => {
    const src = Buffer.from(synthetic(1700, '84667', '0', 'Other', { paragraph, ...extra }).subarray(0, -2));
    src.writeUInt32LE(0xffffffff, 0);
    const artistic = Buffer.concat([src.subarray(0, 109), src.subarray(129, 137), Buffer.alloc(1), src.subarray(137, src.length - oldTail.length)]);
    const descriptors = Array.from(text, (_, i) => Buffer.concat([u32(i === text.length - 1 ? 2 << 16 : 0), u32(0)]));
    return Buffer.concat([artistic, u32(descriptors.length), ...descriptors, u32(Buffer.byteLength(text)), Buffer.from(text), Buffer.alloc(1)]);
  };
  const valid = build({ spacingMethod: '1', interLineSpacing: '60068' });
  const result = decodeTxsm(valid, 1700);
  assert.equal(result.artisticLineSpacingMm, 6.0068);
  assert.ok(result.styleRuns, 'independent size and face runs remain available');
  assert.equal(decodeTxsm(build({ spacingMethod: 1, interLineSpacing: 29986 }), 1700).artisticLineSpacingMm, 2.9986);
  for (const p of [{ spacingMethod: '0', interLineSpacing: '60068' }, { interLineSpacing: '60068' },
    { spacingMethod: '2', interLineSpacing: '60068' }, { spacingMethod: '1', interLineSpacing: '0' },
    { spacingMethod: '1', interLineSpacing: '-1' }, { spacingMethod: '1', interLineSpacing: '1.2' },
    { spacingMethod: '1', interLineSpacing: '10000001' }]) assert.equal(decodeTxsm(build(p), 1700).artisticLineSpacingMm, null);
  for (const text of ['AB', '\rA', 'A\r', 'A\r\nB', 'A\r\rB', 'A\t\rB']) {
    assert.equal(decodeTxsm(build({ spacingMethod: '1', interLineSpacing: '60068' }, text), 1700).artisticLineSpacingMm, null);
  }
  assert.equal(decodeTxsm(build({ spacingMethod: '1', interLineSpacing: '60068' }, 'A\rB', { overrideParagraph: {} }), 1700).artisticLineSpacingMm, null);
  assert.equal(decodeTxsm(valid, 2700).artisticLineSpacingMm, null);
  const doc = CdrDocument.open(readFileSync(`${dir}/req06_text_sizes_v17.cdr`));
  const loda = [...doc.objects()].find(o => o.loda?.typeCode === 4).loda.raw;
  const riff = serializeRiff(listNode('RIFF', [listNode('LIST', [leafNode('loda', loda), leafNode('txsm', valid)], 'obj')], 'CDRT'));
  const object = /** @type {any} */ (doc)._lowerObject(walkRiff(riff).children[0],
    { payloadFor: chunk => chunk.name === 'loda' ? loda : valid, refFor: () => null }, new Set());
  doc.pages[0].layers[0].objects.push(object);
  assert.equal(object._textArtisticLineSpacing.spacingMm, 6.0068);
  assert.match(doc.toSVG(), /<tspan x="0" dy="6\.0068">/);
  object.text.content = 'edited\rtext';
  assert.doesNotMatch(doc.toSVG(), /dy="6\.0068"/);
});

test('simple artistic alignment is bounded to known center/right layout cases', () => {
  const artistic = options => {
    const source = Buffer.from(synthetic(1700, '84667', '0', 'Other', options).subarray(0, -2));
    source.writeUInt32LE(0xffffffff, 0);
    return Buffer.concat([source.subarray(0, 109), source.subarray(129, 137), Buffer.alloc(1), source.subarray(137)]);
  };
  const center = artistic({ paragraph: { justify: '2', leftMargin: '0', RTL: '0' } });
  assert.equal(decodeTxsm(center, 1700).artisticAlignment, 'center');
  assert.equal(decodeTxsm(center, 2700).artisticAlignment, null);
  const unknownFlags = Buffer.from(center);
  const marker = Buffer.concat([u32(2), u16(1), u16(0), u16(0)]);
  const at = unknownFlags.indexOf(marker);
  assert.ok(at > 0);
  unknownFlags.writeUInt16LE(2, at + 8);
  assert.equal(decodeTxsm(unknownFlags, 1700).artisticAlignment, null);
  assert.equal(decodeTxsm(artistic({ paragraph: { justify: 3 } }), 1700).artisticAlignment, 'right');
  for (const paragraph of [{ justify: '1' }, { justify: '4' }, { justify: '2', RTL: '1' },
    { justify: '2', firstLineIndent: '1' }, { justify: '3', restOfLinesIndent: '127000' }, { justify: '2', leftMargin: 'invalid' }]) {
    assert.equal(decodeTxsm(artistic({ paragraph }), 1700).artisticAlignment, null);
  }
  assert.equal(decodeTxsm(artistic({ paragraph: { justify: '2' }, overrideParagraph: { justify: '3' } }), 1700).artisticAlignment, null);
  assert.equal(decodeTxsm(synthetic(1700).subarray(0, -2), 1700).artisticAlignment, null, 'paragraph frame is not artistic text');
  const tail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1)]);
  const source = artistic({ paragraph: { justify: '2' } });
  const replaceTail = (descs, raw) => Buffer.concat([source.subarray(0, source.length - tail.length), u32(descs.length),
    ...descs.map(d => Buffer.concat([u32(d), u32(0)])), u32(raw.length), raw, Buffer.alloc(1)]);
  assert.equal(decodeTxsm(replaceTail([0, 2 << 16], Buffer.from('A\t')), 1700).artisticAlignment, null);
  assert.equal(decodeTxsm(replaceTail([1, (2 << 16) | 1], Buffer.from('אב', 'utf16le')), 1700).artisticAlignment, null);
  const doc = CdrDocument.open(readFileSync(`${dir}/req06_text_sizes_v17.cdr`));
  const sourceObject = [...doc.objects()].find(o => o.loda?.typeCode === 4);
  const loda = sourceObject.loda.raw;
  const riff = serializeRiff(listNode('RIFF', [listNode('LIST', [leafNode('loda', loda), leafNode('txsm', center)], 'obj')], 'CDRT'));
  const object = /** @type {any} */ (doc)._lowerObject(walkRiff(riff).children[0],
    { payloadFor: chunk => chunk.name === 'loda' ? loda : center, refFor: () => null }, new Set());
  doc.pages[0].layers[0].objects.push(object);
  assert.equal(object._textArtisticAlignment.alignment, 'center');
  assert.match(doc.toSVG(), /text-anchor="middle"[^>]*>.*A/);
  object.text.content = 'edited';
  assert.doesNotMatch(doc.toSVG(), /text-anchor="middle"[^>]*>edited/);
});

test('simple underline follows descriptors independently and rejects unsupported values', () => {
  const build = options => synthetic(1700, '84667', '0', 'Other', options).subarray(0, -2);
  const decoded = decodeTxsm(build({ baseUnderline: '0', overrideUnderline: '1' }), 1700);
  assert.deepEqual(decoded.underlineRuns, [{ text: 'A', underline: false }, { text: 'B', underline: true }]);
  assert.ok(decoded.styleRuns);
  assert.deepEqual(decodeTxsm(build({ baseUnderline: '1' }), 1700).underlineRuns, [{ text: 'AB', underline: true }]);
  assert.equal(decodeTxsm(build({ baseUnderline: 0, overrideUnderline: 0 }), 1700).underlineRuns, null);
  for (const invalid of ['2', '-1', true, '', {}, 3]) {
    const result = decodeTxsm(build({ baseUnderline: '0', overrideUnderline: invalid }), 1700);
    assert.equal(result.underlineRuns, null);
    assert.ok(result.styleRuns, 'unsupported underline does not discard independent styles');
  }
  assert.equal(decodeTxsm(build({ overrideUnderline: '1' }), 1700).underlineRuns, null, 'unknown base is not treated as none');
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1)]);
  const src = build({ baseUnderline: '0', overrideUnderline: '1' });
  const surrogateTail = Buffer.concat([u32(2), u32(1), u32(0), u32((2 << 16) | 1), u32(0), u32(4), Buffer.from([0x3d, 0xd8, 0, 0xde]), Buffer.alloc(1)]);
  assert.equal(decodeTxsm(Buffer.concat([src.subarray(0, src.length - oldTail.length), surrogateTail]), 1700).underlineRuns, null);
  const riff = serializeRiff(listNode('RIFF', [listNode('LIST', [leafNode('txsm', src)], 'obj')], 'CDRT'));
  const doc = CdrDocument.open(readFileSync(`${dir}/req06_text_sizes_v17.cdr`));
  const object = /** @type {any} */ (doc)._lowerObject(walkRiff(riff).children[0], { payloadFor: () => src, refFor: () => null }, new Set());
  doc.pages[0].layers[0].objects.push(object);
  assert.match(doc.toSVG(), /<tspan[^>]*>A<\/tspan><tspan[^>]* text-decoration="underline">B<\/tspan>/);
  object.text.content = 'edited';
  assert.doesNotMatch(doc.toSVG(), /text-decoration="underline">B/);
});

test('text stroke runs preserve supported solid outlines and reject unknown effects independently', () => {
  const none = { width: '0' };
  const white = { width: '8467', color: 'RGB255,USER,255,255,255,100,guid', endCaps: '1', joinType: '1',
    miterLimit: '45', behindFill: '1', dashDotSpec: '0', dotLength: '0', leftArrow: '|0', rightArrow: '|0',
    aspect: '100', matrix: '1,0,0,0,1,0', scaleWithObject: '1', angle: '0', justification: '0', type: '0' };
  const expected = { widthMm: 0.8467, color: { space: 'rgb', r: 255, g: 255, b: 255 }, caps: 1, join: 1, miterLimit: 45, behindFill: true };
  const clear = { widthMm: 0, color: null, caps: 0, join: 0, miterLimit: 4, behindFill: false };
  assert.deepEqual(solidTextStroke(none), clear);
  assert.deepEqual(solidTextStroke(white), expected);
  assert.deepEqual(solidTextStroke({ ...white, color: 'CMYK,USER,100,50,0,0,100,guid' }).color,
    { space: 'cmyk', c: 255, m: 128, y: 0, k: 0 });
  for (const invalid of [{ ...white, dashDotSpec: '1' }, { ...white, leftArrow: 'arrow' }, { ...white, matrix: '2,0,0,0,1,0' },
    { ...white, scaleWithObject: '0' }, { ...white, angle: '1' }, { ...white, justification: '1' },
    { ...white, color: 'RGB255,USER,255,255,255,50,guid' }, { ...white, width: '-1' }, { ...white, joinType: '3' }]) {
    assert.equal(solidTextStroke(invalid), null);
  }
  const original = synthetic(1700, '84667', '0', 'Other', { baseOutline: none, overrideOutline: white });
  const bytes = original.subarray(0, -2);
  const decoded = decodeTxsm(bytes, 1700);
  assert.deepEqual(decoded.strokeRuns, [{ text: 'A', stroke: clear }, { text: 'B', stroke: expected }]);
  assert.ok(decoded.styleRuns);
  const bad = synthetic(1700, '84667', '0', 'Other', { baseOutline: none, overrideOutline: { ...white, dashDotSpec: '1' } }).subarray(0, -2);
  assert.equal(decodeTxsm(bad, 1700).strokeRuns, null);
  assert.ok(decodeTxsm(bad, 1700).styleRuns, 'unsupported outline does not discard other styles');
  const surrogateTail = Buffer.concat([u32(2), u32(1), u32(0), u32((2 << 16) | 1), u32(0), u32(4), Buffer.from([0x3d, 0xd8, 0, 0xde]), Buffer.alloc(1)]);
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1)]);
  assert.equal(decodeTxsm(Buffer.concat([bytes.subarray(0, bytes.length - oldTail.length), surrogateTail]), 1700).strokeRuns, null);
  const riff = serializeRiff(listNode('RIFF', [listNode('LIST', [leafNode('txsm', bytes)], 'obj')], 'CDRT'));
  const doc = CdrDocument.open(readFileSync(`${dir}/req06_text_sizes_v17.cdr`));
  const object = /** @type {any} */ (doc)._lowerObject(walkRiff(riff).children[0], { payloadFor: () => bytes, refFor: () => null }, new Set());
  doc.pages[0].layers[0].objects.push(object);
  const svg = doc.toSVG();
  assert.match(svg, /stroke="none">A<\/tspan>/);
  assert.match(svg, /stroke="#ffffff" stroke-width="0\.8467" stroke-linecap="round" stroke-linejoin="round" stroke-miterlimit="45" paint-order="stroke fill">B<\/tspan>/);
  object.stroke = { color: { space: 'rgb', r: 0, g: 0, b: 0 }, widthMm: 1, widthPt: 72 / 25.4 };
  assert.doesNotMatch(doc.toSVG(), /stroke="#ffffff" stroke-width="0\.8467"/);
  object.stroke = null;
  object.text.content = 'edited';
  assert.doesNotMatch(doc.toSVG(), /stroke="#ffffff" stroke-width="0\.8467"/);
});

test('uniform descriptor override survives model lowering and SVG, and edits invalidate it', () => {
  const blue = { type: '1', primaryColor: 'RGB255,USER,0,0,102,100,guid' };
  const red = { type: '1', primaryColor: 'RGB255,USER,255,0,0,100,guid' };
  const original = synthetic(1700, '84667', '0', 'Other', { base: blue, override: red });
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1), Buffer.from([0xaa, 0xbb])]);
  const payload = Buffer.concat([original.subarray(0, original.length - oldTail.length), u32(2),
    u32(2 << 16), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1)]);
  const bytes = serializeRiff(listNode('RIFF', [listNode('LIST', [leafNode('txsm', payload)], 'obj')], 'CDRT'));
  const node = walkRiff(bytes).children[0];
  const doc = CdrDocument.open(readFileSync(`${dir}/Резервная_копия_req06_text_sizes_v21.cdr`));
  const object = /** @type {any} */ (doc)._lowerObject(node, { payloadFor: () => payload, refFor: () => null }, new Set());
  assert.equal(object.text.content, 'AB');
  assert.equal(object.fill, null, 'loda fill is independent from the story');
  assert.deepEqual(object._textColorRuns.runs, [{ text: 'AB', color: { space: 'rgb', r: 255, g: 0, b: 0 } }]);
  doc.pages[0].layers[0].objects.push(object);
  assert.match(doc.toSVG(), /fill="#ff0000"[^>]*>AB<\/tspan>/);
  object.fill = { space: 'rgb', r: 0, g: 255, b: 0 };
  assert.doesNotMatch(doc.toSVG(), /fill="#ff0000"[^>]*>AB<\/tspan>/);
});

test('descriptor candidate exposes a mixed-width heuristic mismatch without modifying production', () => {
  const original = synthetic();
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1), Buffer.from([0xaa, 0xbb])]);
  assert.ok(original.subarray(original.length - oldTail.length).equals(oldTail));
  const tail = Buffer.concat([u32(3), u32(0), u32(0), u32(1), u32(0), u32(0), u32(0),
    u32(4), Buffer.from([65, 0x1f, 0x04, 66]), Buffer.alloc(1)]);
  const payload = Buffer.concat([original.subarray(0, original.length - oldTail.length), tail]);
  assert.equal(inspectModernTxsm(payload, 1700).descriptorText.text, 'AПB');
  assert.notEqual(decodeTxsm(payload).text, 'AПB');
});

test('zero high byte at the end of text can send the heuristic to a trimming fallback', () => {
  const source = synthetic();
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1), Buffer.from([0xaa, 0xbb])]);
  assert.ok(source.subarray(source.length - oldTail.length).equals(oldTail));
  const text = ' AB ';
  const bytes = Buffer.from(text, 'utf16le');
  const descriptors = Buffer.concat([...text].map(() => Buffer.concat([u32(1), u32(0)])));
  const payload = Buffer.concat([source.subarray(0, source.length - oldTail.length),
    u32(text.length), descriptors, u32(bytes.length), bytes, Buffer.alloc(1)]);
  const parsed = inspectModernTxsm(payload, 1700);
  assert.equal(parsed.descriptorText.text, text);
  assert.equal(parsed.lastDescriptorWidth, 2);
  assert.equal(parsed.textEndsWithZero, true);
  assert.equal(decodeTxsm(payload).text, 'AB');
  const single = Buffer.concat([source.subarray(0, source.length - oldTail.length),
    u32(1), u32(1), u32(0), u32(2), Buffer.from([65, 0]), Buffer.alloc(1)]);
  assert.equal(inspectModernTxsm(single, 1700).descriptorText.text, 'A');
  assert.equal(decodeTxsm(single).text, null);
});

test('long synthetic stories expose the structured trailing-window boundary without changing decoding', () => {
  const original = synthetic();
  const oldTail = Buffer.concat([u32(2), u32(0), u32(0), u32(2 << 16), u32(0), u32(2), Buffer.from('AB'), Buffer.alloc(1), Buffer.from([0xaa, 0xbb])]);
  assert.ok(original.subarray(original.length - oldTail.length).equals(oldTail));
  for (const length of [4092, 4093]) {
    const text = 'A'.repeat(length);
    const payload = Buffer.concat([original.subarray(0, original.length - oldTail.length),
      u32(length), Buffer.alloc(length * 8), u32(length), Buffer.from(text), Buffer.alloc(1)]);
    const parsed = inspectModernTxsm(payload, 1700);
    assert.equal(parsed.descriptorText.text, text);
    assert.equal(parsed.textBytes, length);
    const decoded = decodeTxsm(payload);
    if (length === 4092) assert.equal(decoded.text, text);
    else assert.equal(decoded.text, null);
  }
});

test('uninterpreted run bits remain observations, not validation of flag semantics', () => {
  const payload = synthetic();
  const marker = Buffer.concat([u32(2), u16(1), u16(0), u16(0), u16(1), u16(1), u16(0)]);
  const at = payload.indexOf(marker);
  assert.ok(at > 0);
  assert.equal(payload.indexOf(marker, at + 1), -1);
  payload.writeUInt16LE(0x80, at + 8);
  const parsed = inspectModernTxsm(payload, 1700);
  assert.equal(parsed.runs[0].flags2, 0x80);
  assert.equal(parsed.descriptorText.text, 'AB');
  assert.deepEqual(parsed.speculativeFields, []);
});

test('run flags2 bit 0 is unresolved by default and an explicit bounded hypothesis only', () => {
  const source = synthetic();
  const marker = Buffer.concat([u32(2), u16(1), u16(0), u16(0), u16(1), u16(1), u16(0)]);
  const at = source.indexOf(marker);
  assert.ok(at > 0);
  assert.equal(source.indexOf(marker, at + 1), -1);
  const make = (extra, flags2 = 5) => Buffer.concat([
    source.subarray(0, at + 4), u16(1), u16(0), u16(flags2), extra,
    u32(3), Buffer.from('ENU', 'utf16le'), u32(2), Buffer.from('{}'), source.subarray(at + 10),
  ]);
  const payload = make(Buffer.concat([u32(1), Buffer.from('0')]));
  assert.throws(() => inspectModernTxsm(payload, 1700), /unsupported run flags2 bit 0 at run 0/);
  assert.throws(() => inspectModernTxsm(payload, 1800, { probeRunBit0: true }), /unsupported run flags2 bit 0/);
  const parsed = inspectModernTxsm(payload, 1700, { probeRunBit0: true });
  assert.equal(parsed.descriptorText.text, 'AB');
  assert.equal(parsed.speculativeFields.length, 1);
  assert.equal(parsed.speculativeFields[0].byteLength, 1);
  assert.equal(parsed.speculativeFields[0].hexPrefix, '30');
  assert.equal(parsed.speculativeFields[0].propertyCandidate, 'hotLink');
  assert.deepEqual(parsed.speculativeFields[0].stringCandidate, { status: 'candidate', encoding: 'utf-8', textPrefix: '0', codePoints: 1, truncated: false, containsNul: false });
  assert.equal(parsed.speculativeFields[0].runIndex, 0);
  const longField = inspectModernTxsm(make(Buffer.concat([u32(33), Buffer.alloc(33, 0xaa)])), 1700, { probeRunBit0: true }).speculativeFields[0];
  assert.equal(longField.hexPrefix.length, 64);
  assert.equal(longField.truncated, true);
  assert.throws(() => inspectModernTxsm(make(u32(4097)), 1700, { probeRunBit0: true }), /speculative run field exceeds size limit/);
  assert.throws(() => inspectModernTxsm(make(u32(4000)), 1700, { probeRunBit0: true }), /truncated/);
  assert.throws(() => inspectModernTxsm(make(u32(1), 1), 1700, { probeRunBit0: true }), /unsupported run flags2 bit 0/);
  const bytes = serializeRiff(listNode('RIFF', [leafNode('txsm', payload)], 'CDRT'));
  const mock = /** @type {any} */ ({ version: { coreVersion: 1700 }, rootRiff: { root: walkRiff(bytes), bytes },
    archive: { inlinePayloads: true, streamByPath: () => undefined } });
  assert.equal(inspectModernDocument(mock).stories[0].status, 'unresolved');
  const inventory = inspectModernDocument(mock, { probeRunBit0: true });
  assert.equal(inventory.stories[0].status, 'probed');
  const summary = summarizeStories(inventory);
  assert.equal(summary.counts.probed, 1);
  assert.equal(summary.counts.candidates, 0);
  assert.equal(summary.exceptions[0].speculativeFields[0].propertyCandidate, 'hotLink');
  assert.equal(summary.exceptions[0].probeObservation.descriptorUnits, 2);
  assert.equal(summary.exceptions[0].probeObservation.candidateStatus, 'candidate');
  assert.equal(summary.exceptions[0].probeObservation.heuristicComparison, 'equal');
});

test('production reads bounded X7 bit-0 fields without exporting link semantics', () => {
  const source = Buffer.from(synthetic().subarray(0, -2));
  source.writeUInt32LE(13, 20);
  const marker = Buffer.concat([u32(2), u16(1), u16(0), u16(0)]);
  const at = source.indexOf(marker);
  assert.ok(at > 0);
  const make = (field, flags2 = 5) => Buffer.concat([
    source.subarray(0, at + 4), u16(1), u16(0), u16(flags2), field,
    ...(flags2 & 4 ? [u32(3), Buffer.from('ENU', 'utf16le')] : []),
    u32(2), Buffer.from('{}'), source.subarray(at + 10),
  ]);
  const valid = make(Buffer.concat([u32(1), Buffer.from('0')]));
  assert.equal(readModernStory(valid, 1700).text, 'AB');
  assert.equal(decodeTxsm(valid, 1700).text, 'AB');
  assert.ok(decodeTxsm(valid, 1700).styleRuns, 'independent run styles are preserved');
  const riff = serializeRiff(listNode('RIFF', [listNode('LIST', [leafNode('txsm', valid)], 'obj')], 'CDRT'));
  const doc = CdrDocument.open(readFileSync(`${dir}/req06_text_sizes_v17.cdr`));
  const object = /** @type {any} */ (doc)._lowerObject(walkRiff(riff).children[0], { payloadFor: () => valid, refFor: () => null }, new Set());
  doc.pages[0].layers[0].objects.push(object);
  assert.equal(object.text.content, 'AB');
  assert.ok(object._textStyleRuns);
  assert.doesNotMatch(doc.toSVG(), /<a(?:\s|>)/i);
  assert.deepEqual(doc.diagnostics().textLinks, { checked: false, svgExports: false });
  assert.equal(readModernStory(valid, 1800), null);
  const otherInternal = Buffer.from(valid); otherInternal.writeUInt32LE(12, 20);
  assert.equal(readModernStory(otherInternal, 1700), null);
  assert.equal(readModernStory(make(Buffer.concat([u32(1), Buffer.from('0')]), 1), 1700), null);
  assert.equal(readModernStory(make(Buffer.concat([u32(1), Buffer.from([0xff])])), 1700), null);
  assert.equal(readModernStory(make(Buffer.concat([u32(1), Buffer.from([0])])), 1700), null);
  assert.equal(readModernStory(make(u32(4097)), 1700), null);
  assert.equal(readModernStory(make(u32(4096)), 1700), null, 'truncated field must not overrun');
});

test('optional field UTF-8 candidate is bounded and does not hide invalid bytes or NUL', () => {
  assert.deepEqual(probeOptionalString(Buffer.from('Я🙂\0', 'utf8')), {
    status: 'candidate', encoding: 'utf-8', textPrefix: 'Я🙂\0', codePoints: 3, truncated: false, containsNul: true,
  });
  assert.deepEqual(probeOptionalString(Uint8Array.of(0xff)), { status: 'unresolved', reason: 'invalid-utf8' });
  const long = probeOptionalString(Buffer.from('🙂'.repeat(129), 'utf8'));
  assert.equal(long.status, 'candidate');
  assert.equal(long.codePoints, 129);
  assert.equal(long.textPrefix, '🙂'.repeat(128));
  assert.equal(long.truncated, true);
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
    for (const story of r.stories) {
      if (story.status !== 'inspected') throw new Error('unexpected unresolved story');
      assert.equal(story.descriptorText.status, 'candidate', name);
      assert.equal(story.descriptorText.text, story.decodedText, name);
    }
    const p = r.stories.filter(x => x.frameFlag === 0);
    assert.equal(p.length, 1, name);
    assert.equal(p[0].baseStyle.justify, null, name);
    assert.equal(p[0].baseStyle.interLineSpacing, '1000000', name);
    assert.equal(p[0].runCount, 1, name);
    assert.equal(p[0].baseStyle.sizeRaw, '49389', name);
    assert.equal(doc.toSVG({ pageIndex: 1 }), before, 'inventory does not alter the model or SVG');
  }
});

test('real req06 backup uses descriptor text in the model and SVG', () => {
  const name = 'Резервная_копия_req06_text_sizes_v21.cdr';
  const doc = CdrDocument.open(readFileSync(`${dir}/${name}`), { verifyZipCrc: true });
  const svgBefore = doc.toSVG({ pageIndex: 1 });
  const inventory = inspectModernDocument(doc);
  const story = inventory.stories.find(s => s.chunkOffset === 3840);
  assert.ok(story && story.status === 'inspected');
  assert.equal(story.runCount, 4);
  assert.equal(story.descriptorText.text, 'Arial 12\rArial 24 Bold\rArial 48 Italic\rПривет, мир!');
  assert.equal(story.keySegmentsTruncated, false);
  assert.deepEqual(story.keySegments.map(s => [s.key, s.startUnit, s.unitCount]),
    [[4, 0, 9], [2, 9, 13], [4, 22, 1], [0, 23, 15], [4, 38, 1], [6, 39, 12]]);
  assert.deepEqual(story.keySegments.map(s => story.descriptorText.text.slice(s.startUnit, s.startUnit + s.unitCount)),
    ['Arial 12\r', 'Arial 24 Bold', '\r', 'Arial 48 Italic', '\r', 'Привет, мир!']);
  assert.deepEqual(story.runs.map(r => [r.key, r.override?.sizeRaw]),
    [[0, null], [2, '84667'], [4, '42333'], [6, '63500']]);
  assert.equal(story.baseStyle.sizeRaw, '169333');
  assert.notEqual(story.decodedText, story.descriptorText.text);
  const object = [...doc.objects()].find(o => o.text?.content === story.descriptorText.text);
  assert.ok(object);
  assert.match(svgBefore, /<tspan font-size="4\.2333" font-weight="normal" font-style="normal">Arial 12<\/tspan>/);
  assert.match(svgBefore, /<tspan font-size="8\.4667" font-weight="bold" font-style="normal">Arial 24 Bold<\/tspan>/);
  assert.match(svgBefore, /<tspan font-size="16\.9333" font-weight="normal" font-style="italic">Arial 48 Italic<\/tspan>/);
  assert.match(svgBefore, /<tspan font-size="6\.35" font-weight="normal" font-style="normal">Привет, мир!<\/tspan>/);
  assert.ok(!svgBefore.includes(story.decodedText));
  assert.equal(doc.toSVG({ pageIndex: 1 }), svgBefore);
  assert.equal(doc.diagnostics().textDecoding.textObjects, 2);
  object.text.content = 'edited';
  assert.doesNotMatch(doc.toSVG({ pageIndex: 1 }), /font-weight="bold" font-style="normal">Arial 24 Bold/);
  object.text.content = story.descriptorText.text;
  object.text.italic = false;
  const changedFace = doc.toSVG({ pageIndex: 1 });
  assert.doesNotMatch(changedFace, /font-weight="bold" font-style="normal">Arial 24 Bold/, 'edited object face suppresses stale face spans');
  assert.match(changedFace, /font-size="8\.4667">Arial 24 Bold/, 'independent size spans remain usable');
  object.text.fontSizePt = 15;
  assert.doesNotMatch(doc.toSVG({ pageIndex: 1 }), /font-size="4\.2333">Arial 12/, 'edited object size suppresses stale parsed spans');
});

test('stream cache evicts least recently used and does not retain empty or oversized streams', () => {
  const counts = new Map();
  const read = boundedStreamReader(path => {
    counts.set(path, (counts.get(path) ?? 0) + 1);
    return path === 'missing' ? undefined : new Uint8Array(path === 'big' ? 5 : path === 'empty' ? 0 : 2);
  }, 4);
  read('a'); read('b'); read('a'); read('c'); read('a'); read('b');
  assert.equal(counts.get('a'), 1);
  assert.equal(counts.get('b'), 2);
  read('big'); read('big'); read('empty'); read('empty'); read('missing'); read('missing');
  assert.equal(counts.get('big'), 2);
  assert.equal(counts.get('empty'), 2);
  assert.equal(counts.get('missing'), 2);
  assert.throws(() => boundedStreamReader(() => undefined, -1), /invalid/);
});

test('inventory reuses a bounded data stream cache within one document inspection', () => {
  const doc = CdrDocument.open(readFileSync(`${dir}/req06_text_sizes_v16.cdr`), { verifyZipCrc: true });
  const original = doc.archive.streamByPath.bind(doc.archive);
  const calls = new Map();
  doc.archive.streamByPath = path => { calls.set(path, (calls.get(path) ?? 0) + 1); return original(path); };
  const result = inspectModernDocument(doc);
  assert.equal(result.stories.length, 5);
  assert.ok(calls.size > 0);
  assert.ok([...calls.values()].every(count => count === 1));
  inspectModernDocument(doc);
  assert.ok([...calls.values()].every(count => count === 2), 'cache does not persist between inspections');
});

test('CLI rejects unknown version and reports X6 records with hash and CRC', () => {
  const output = JSON.parse(execFileSync(process.execPath, [script, `${dir}/req06_text_sizes_v16.cdr`], { encoding: 'utf8' }));
  assert.equal(output.coreVersion, 1600);
  assert.equal(output.zipIntegrity, 'verified');
  assert.equal(output.probeRunBit0, false);
  assert.equal(output.sha256, '49bd506d3519257cc79f4b82e7790c9adac21e9b60a2412dcd208584abbe578e');
  const probe = JSON.parse(execFileSync(process.execPath, [script, `${dir}/req06_text_sizes_v16.cdr`, '--probe-run-bit0'], { encoding: 'utf8' }));
  assert.equal(probe.probeRunBit0, true);
  assert.ok(probe.stories.every(s => s.status === 'inspected'));
  const badOption = spawnSync(process.execPath, [script, `${dir}/req06_text_sizes_v16.cdr`, '--unknown'], { encoding: 'utf8' });
  assert.notEqual(badOption.status, 0);
  assert.match(badOption.stderr, /Usage/);
  const bad = spawnSync(process.execPath, [script, `${dir}/req06_text_sizes_v27.cdr`], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /known CoreVersion/);
});

test('source paragraph alignment reads explicit values without claiming frame layout', () => {
  const frame = options => synthetic(1700, '84667', '0', 'Other', options).subarray(0, -2);
  for (const [raw, expected] of [[1, 'left'], ['2', 'center'], [3, 'right'], ['4', 'justify'], [5, 'force-justify']]) {
    const bytes = frame({ paragraph: { justify: raw } });
    assert.equal(decodeTxsm(bytes, 1700).sourceParagraphAlignment, expected);
    assert.equal(decodeTxsm(bytes, 1700).artisticAlignment, null);
    assert.equal(decodeTxsm(bytes, 2700).sourceParagraphAlignment, null);
  }
  for (const raw of [0, '0', '02', -1, 6, {}, true, null]) {
    assert.equal(decodeTxsm(frame({ paragraph: { justify: raw } }), 1700).sourceParagraphAlignment, null);
  }
  assert.equal(decodeTxsm(frame({ paragraph: { justify: '2' }, overrideParagraph: {} }), 1700).sourceParagraphAlignment, null);
  const bytes = frame({ paragraph: { justify: '2', RTL: '1', leftMargin: '100' } });
  assert.equal(decodeTxsm(bytes, 1700).sourceParagraphAlignment, 'center', 'source is not a computed position');
  const doc = CdrDocument.open(readFileSync(`${dir}/req06_text_sizes_v17.cdr`));
  const original = [...doc.objects()].find(o => o.loda?.typeCode === 6);
  const loda = original.loda.raw;
  const riff = serializeRiff(listNode('RIFF', [listNode('LIST', [leafNode('loda', loda), leafNode('txsm', bytes)], 'obj')], 'CDRT'));
  const lower = (truncated = false) => {
    const node = walkRiff(riff).children[0];
    if (truncated) node.children.find(chunk => chunk.name === 'txsm').truncated = true;
    return /** @type {any} */ (doc)._lowerObject(node,
      { payloadFor: chunk => chunk.name === 'loda' ? loda : bytes, refFor: () => null }, new Set());
  };
  assert.equal(lower(true).text.sourceParagraphAlignment, null);
  assert.equal(lower(true).text.sourceFrame, null);
  const object = lower();
  assert.equal(object.text.sourceParagraphAlignment, 'center');
  doc.pages[0].layers[0].objects.push(object);
  const svg = doc.toSVG();
  object.text.sourceParagraphAlignment = 'right';
  assert.equal(doc.toSVG(), svg, 'source metadata is not a layout editor');
  object.text.content = 'edited';
  assert.equal(object.text.sourceParagraphAlignment, 'right', 'source property does not claim to reflect edits');
});

test('modern paragraph frame source record retains bounded style data without layout assumptions', () => {
  const frame = (version, data, words = [0, -400000, 0, 1000000]) => {
    const src = Buffer.from(synthetic(version).subarray(0, -2));
    for (let i = 0; i < 4; i++) src.writeInt32LE(words[i], 109 + i * 4);
    const count = version < 1700 ? data.length / 2 : data.length;
    return Buffer.concat([src.subarray(0, 125), u32(count), data, src.subarray(129)]);
  };
  for (const version of [1600, 1700]) {
    const json = JSON.stringify({ frame: { v_justify: '1', future: 'preserved' } });
    const bytes = frame(version, Buffer.from(json, version < 1700 ? 'utf16le' : 'utf8'));
    assert.deepEqual(decodeTxsm(bytes, version).sourceFrame, {
      coordinateWords: [0, -400000, 0, 1000000],
      style: { status: 'parsed', json, verticalJustifyRaw: 1 },
    });
    assert.equal(decodeTxsm(bytes, version).text, 'AB');
    assert.equal(decodeTxsm(bytes, null).sourceFrame, null);
  }
  const json = v => Buffer.from(JSON.stringify(v));
  for (const bad of ['-1', '01', 4294967296, {}, null]) {
    const result = decodeTxsm(frame(1700, json({frame: {v_justify: bad}})), 1700).sourceFrame;
    assert.equal(result.style.status, 'parsed');
    assert.equal(result.style.verticalJustifyRaw, null);
    assert.equal(result.style.json, json({frame: {v_justify: bad}}).toString());
  }
  assert.equal(decodeTxsm(frame(1700, Buffer.alloc(0)), 1700).sourceFrame.style.status, 'empty');
  for (const data of [Buffer.from('{'), Buffer.from('[]'), Buffer.from([0xff])]) {
    const result = decodeTxsm(frame(1700, data), 1700);
    assert.equal(result.sourceFrame.style.status, 'invalid');
    assert.equal(result.text, 'AB', 'invalid frame metadata does not discard story');
  }
  const large = decodeTxsm(frame(1700, Buffer.alloc(65537, 32)), 1700);
  assert.equal(large.sourceFrame.style.status, 'too-large');
  assert.equal(large.sourceFrame.style.json, null);
  assert.equal(large.text, 'AB');
  const src = frame(1700, json({frame: {v_justify: 1}}));
  const broken = Buffer.from(src); broken.writeUInt32LE(0xffffffff, 125);
  assert.equal(decodeTxsm(broken, 1700).sourceFrame, null);
});

test('controlled req06 frame retains source record and does not use it as SVG layout', () => {
  for (const version of [16, 17, 21]) {
    const doc = CdrDocument.open(readFileSync(`${dir}/req06_text_sizes_v${version}.cdr`), { verifyZipCrc: true });
    const object = [...doc.objects()].find(o => o.loda?.typeCode === 6);
    assert.deepEqual(object.text.sourceFrame.coordinateWords, [0, -400000, 0, 1000000]);
    assert.equal(object.text.sourceFrame.style.status, 'parsed');
    assert.deepEqual(JSON.parse(object.text.sourceFrame.style.json), { frame: {} });
    assert.equal(object.text.sourceFrame.style.verticalJustifyRaw, null);
    const report = doc.diagnostics().textLayout;
    assert.equal(report.paragraphFrames, report.paragraphFrameStyleJsonParsed + report.paragraphFrameStyleJsonUnresolved);
    assert.ok(report.paragraphFrameStyleJsonParsed > 0);
    object.text.sourceFrame.style.status = 'invalid';
    assert.ok(doc.diagnostics().textLayout.paragraphFrameStyleJsonUnresolved > 0);
    const svg = doc.toSVG();
    object.text.sourceFrame.coordinateWords[1] = 0;
    object.text.sourceFrame.style.verticalJustifyRaw = 2;
    assert.equal(doc.toSVG(), svg);
  }
});
