#!/usr/bin/env node
/** Research-only comparison of one modern text story with one supplied SVG page.
 * Usage: node tools/compare-modern-text-segments.mjs inventory.json page.svg chunkOffset
 * Compares size, font-family and opaque solid RGB hypotheses independently.
 * This is not a complete style resolver or a Corel rendering check.
 */
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_INPUT = 16 * 1024 * 1024;
const MAX_UNITS = 100000;
const MAX_EXAMPLES = 20;
const normalize = text => text.replace(/\r/g, '\n');
const sizePt = raw => {
  if ((typeof raw !== 'string' && typeof raw !== 'number') || !/^\d+(?:\.\d+)?$/.test(String(raw))) return null;
  const n = Number(raw) * 72 / 254000;
  return Number.isFinite(n) && Math.round(n * 100) > 0 && n <= 100000 ? n : null;
};
const limitations = [
  'Experimental direct-run size with base-style fallback; inheritance and unknown flags are not resolved',
  'Offsets count UTF-16 units, not Unicode code points, glyphs or shaped characters',
  'One SVG page and unique equal text do not prove object identity, page scope or document completeness',
  'Font family and opaque RGB are compared separately when explicitly available; weight, italic, layout and Corel output are not validated',
  'Half-point rounding is a separate hypothesis for libcdr 0.1.7, not a correction or proof of oracle provenance',
  'Line endings CR and LF are normalized; CRLF stories and unsupported SVG text structures are excluded',
];

/** @param {any} inventory @param {any} svgDocument @param {number} chunkOffset */
export function compareModernSegments(inventory, svgDocument, chunkOffset) {
  if (!Array.isArray(inventory?.stories) || !Number.isSafeInteger(chunkOffset) || chunkOffset < 0) throw new Error('invalid inventory or chunk offset');
  const root = svgDocument?.documentElement;
  if (!root || root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') throw new Error('not an SVG document');
  /** @returns {Record<string, any>} */
  const result = (status, reason, details = {}) => ({ chunkOffset, status, reason, ...details, limitations });
  const matches = inventory.stories.filter(s => s?.chunkOffset === chunkOffset);
  if (matches.length !== 1) return result('unresolved', 'chunk offset is missing or ambiguous');
  const story = matches[0], candidate = story.descriptorText;
  if (story.status !== 'inspected' || candidate?.status !== 'candidate' || typeof candidate.text !== 'string' || !candidate.text)
    return result('unresolved', 'story or candidate is not inspected');
  const text = candidate.text;
  if (text.length > MAX_UNITS || text.length !== story.characterCount || text.includes('\r\n'))
    return result('unresolved', 'unsupported text length or CRLF');
  if (inventory.stories.filter(s => s?.descriptorText?.status === 'candidate' && typeof s.descriptorText.text === 'string' &&
      normalize(s.descriptorText.text) === normalize(text)).length !== 1)
    return result('unresolved', 'candidate text is not unique in inventory');
  if (!Array.isArray(story.keySegments) || story.keySegmentsTruncated !== false || story.keySegments.length > 32 ||
      !Number.isSafeInteger(story.segmentCount) || story.segmentCount !== story.keySegments.length ||
      !Number.isSafeInteger(story.runCount) || story.runCount < 1 || story.runCount > 128 ||
      !Array.isArray(story.runs) || story.runs.length !== story.runCount)
    return result('unresolved', 'incomplete segments or run table');
  const runs = new Map();
  for (const run of story.runs) {
    if (!Number.isInteger(run?.key) || run.key < 0 || run.key > 254 || run.key % 2 || runs.has(run.key))
      return result('unresolved', 'invalid or duplicate run key');
    runs.set(run.key, run);
  }
  const expected = [], halfPointExpected = [], expectedFamilies = [], expectedColors = [];
  let position = 0, previous = null;
  for (const segment of story.keySegments) {
    if (!Number.isSafeInteger(segment?.startUnit) || segment.startUnit !== position ||
        !Number.isSafeInteger(segment.unitCount) || segment.unitCount <= 0 || segment.unitCount > text.length - position ||
        segment.key === previous || !runs.has(segment.key)) return result('unresolved', 'invalid segment coverage or unknown key');
    const run = runs.get(segment.key);
    const size = sizePt(run.override?.sizeRaw ?? story.baseStyle?.sizeRaw);
    if (size === null) return result('unresolved', 'missing or invalid size hypothesis');
    const rawFamily = run.override?.font ?? story.baseStyle?.font;
    const family = typeof rawFamily === 'string' && rawFamily.trim() && rawFamily.length <= 256 &&
      !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(rawFamily) ? rawFamily.trim() : null;
    const fill = run.override?.fill ?? story.baseStyle?.fill;
    const color = fill?.status === 'rgb' && /^#[0-9a-f]{6}$/i.test(fill.color) ? fill.color.toLowerCase() : null;
    for (let i = 0; i < segment.unitCount; i++) {
      expected.push(Math.round(size * 100) / 100);
      halfPointExpected.push(Math.round(size * 2) / 2);
      expectedFamilies.push(family);
      expectedColors.push(color);
    }
    position += segment.unitCount;
    previous = segment.key;
  }
  if (position !== text.length) return result('unresolved', 'incomplete segment coverage');

  const svgMatches = [];
  const texts = [...root.getElementsByTagNameNS('http://www.w3.org/2000/svg', 'text')];
  let unsupported = 0;
  for (const element of texts) {
    const spans = [...element.children];
    if (!spans.length || spans.some(s => s.localName !== 'tspan' || s.namespaceURI !== 'http://www.w3.org/2000/svg' || s.children.length) ||
        [...element.childNodes].some(n => (n.nodeType === 3 || n.nodeType === 4) && n.nodeValue.trim())) {
      unsupported++; continue;
    }
    let actualText = '';
    const sizes = [], families = [], colors = [];
    let valid = true;
    for (const span of spans) {
      const rawSize = span.getAttribute('font-size');
      const size = rawSize && /^(?:\d+\.?\d*|\.\d+)$/.test(rawSize) ? Number(rawSize) : NaN;
      if (!Number.isFinite(size) || size <= 0 || size > 100000) { valid = false; break; }
      const value = span.textContent.startsWith('\n') ? span.textContent.slice(1) : span.textContent;
      if (value.includes('\r\n') || actualText.length + value.length > MAX_UNITS) { valid = false; break; }
      actualText += value;
      if (actualText.includes('\r\n')) { valid = false; break; }
      const family = span.getAttribute('font-family');
      const fill = span.getAttribute('fill');
      const color = fill && /^#[0-9a-f]{6}$/i.test(fill) ? fill.toLowerCase() : null;
      for (let i = 0; i < value.length; i++) {
        sizes.push(Math.round(size * 100) / 100);
        families.push(family && family.trim() ? family.trim() : null);
        colors.push(color);
      }
    }
    if (!valid) { unsupported++; continue; }
    if (normalize(actualText) === normalize(text)) svgMatches.push({ sizes, families, colors });
  }
  if (unsupported) return result('unresolved', 'SVG contains unsupported text elements', { svgTexts: texts.length, unsupportedSvgTexts: unsupported });
  if (svgMatches.length !== 1) return result('unresolved', 'matching SVG text is missing or ambiguous', { svgTexts: texts.length, matchingSvgTexts: svgMatches.length });
  const actual = svgMatches[0].sizes;
  const measure = hypothesis => {
    const examples = [];
    let mismatches = 0;
    for (let i = 0; i < hypothesis.length; i++) {
      if (hypothesis[i] !== actual[i]) {
        mismatches++;
        if (examples.length < MAX_EXAMPLES) examples.push({ unitOffset: i, expectedSizePt: hypothesis[i], svgSizePt: actual[i] ?? null });
      }
    }
    return { matchingUnits: hypothesis.length - mismatches, mismatches, examples, examplesTruncated: mismatches > examples.length };
  };
  const actualFamilies = svgMatches[0].families;
  let familyComparison;
  if (expectedFamilies.includes(null) || actualFamilies.includes(null) || actualFamilies.length !== expectedFamilies.length) {
    familyComparison = { status: 'unresolved', reason: 'missing font family in candidate or SVG' };
  } else {
    const examples = [];
    let mismatches = 0;
    for (let i = 0; i < expectedFamilies.length; i++) {
      if (expectedFamilies[i] !== actualFamilies[i]) {
        mismatches++;
        if (examples.length < MAX_EXAMPLES) examples.push({ unitOffset: i, expectedFamily: expectedFamilies[i], svgFamily: actualFamilies[i] });
      }
    }
    familyComparison = { status: 'compared', matchingUnits: expectedFamilies.length - mismatches, mismatches,
      examples, examplesTruncated: mismatches > examples.length };
  }
  const actualColors = svgMatches[0].colors;
  let colorComparison;
  if (expectedColors.includes(null) || actualColors.includes(null) || actualColors.length !== expectedColors.length) {
    colorComparison = { status: 'unresolved', reason: 'missing or unsupported RGB fill in candidate or SVG' };
  } else {
    const examples = [];
    let mismatches = 0;
    for (let i = 0; i < expectedColors.length; i++) {
      if (expectedColors[i] !== actualColors[i]) {
        mismatches++;
        if (examples.length < MAX_EXAMPLES) examples.push({ unitOffset: i, expectedColor: expectedColors[i], svgColor: actualColors[i] });
      }
    }
    colorComparison = { status: 'compared', matchingUnits: expectedColors.length - mismatches, mismatches,
      examples, examplesTruncated: mismatches > examples.length };
  }
  return result('compared', null, { units: expected.length, ...measure(expected),
    halfPointHypothesis: measure(halfPointExpected), familyComparison, colorComparison, svgTexts: texts.length, matchingSvgTexts: 1 });
}

function readBounded(file) {
  if (statSync(file).size > MAX_INPUT) throw new Error('input exceeds 16 MiB');
  const data = readFileSync(file);
  if (data.length > MAX_INPUT) throw new Error('input exceeds 16 MiB');
  return data.toString('utf8');
}
function main() {
  const args = process.argv.slice(2);
  if (args.length !== 3 || !/^\d+$/.test(args[2]) || !Number.isSafeInteger(Number(args[2])))
    throw new Error('Usage: compare-modern-text-segments.mjs inventory.json page.svg chunkOffset');
  const inventory = JSON.parse(readBounded(args[0]));
  const svg = readBounded(args[1]);
  if (/<!DOCTYPE/i.test(svg)) throw new Error('DOCTYPE is not accepted');
  const require = createRequire(new URL('../js/package.json', import.meta.url));
  const moduleName = 'jsdom'; // development dependency resolved from js/
  const { JSDOM } = require(moduleName);
  const dom = new JSDOM(svg, { contentType: 'image/svg+xml' });
  try {
    const report = compareModernSegments(inventory, dom.window.document, Number(args[2]));
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'compared') process.exitCode = 1;
  } finally { dom.window.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
