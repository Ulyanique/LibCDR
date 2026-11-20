#!/usr/bin/env node
/** Research-only multiset comparison, not a style resolver or a renderer.
 * Usage: node tools/compare-text-style-sizes.mjs style-inventory.json libcdr-first-page.svg
 * The SVG is untrusted; this tool parses it as XML and never renders it.
 */
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_BYTES = 16 * 1024 * 1024;
const quantize = n => Math.round(n * 100) / 100;
const key = (text, size) => JSON.stringify([text, quantize(size)]);
const add = (map, k) => map.set(k, (map.get(k) ?? 0) + 1);

/** Compare multisets: matching text does not establish object identity or scope. */
export function compareTextStyleSizes(inventory, svgDocument) {
  const expected = new Map(), actual = new Map();
  const stories = inventory.stories;
  if (!Array.isArray(stories) || !Array.isArray(inventory.tables) || inventory.tables.length !== 1 ||
      inventory.tables[0].error || inventory.tables[0].remainingBytes !== 0 ||
      !Array.isArray(inventory.tables[0].styles) || !Array.isArray(inventory.tables[0].fonts)) {
    throw new Error('expected one complete style table and a story inventory');
  }
  const unique = entries => {
    const map = new Map();
    for (const entry of entries) {
      if (!entry.id || map.has(entry.id)) throw new Error('duplicate or zero table ID');
      map.set(entry.id, entry);
    }
    return map;
  };
  const styles = unique(inventory.tables[0].styles), fonts = unique(inventory.tables[0].fonts);
  let uninspectedStories = 0;
  for (const story of stories) {
    const style = styles.get(story.styleId), font = style && fonts.get(style.fontRecord);
    const run = story.runs?.[0];
    if (story.error || typeof story.text !== 'string' || !story.text || story.remainingBytes !== 0 ||
        story.runCount !== 1 || !Number.isInteger(story.characterCount) || story.characterCount <= 0 ||
        !Number.isInteger(story.twoByteCharacters) || story.twoByteCharacters < 0 ||
        story.styleIndices?.length !== 1 || story.styleIndices[0] !== 0 ||
        story.textBytes !== story.characterCount + story.twoByteCharacters ||
        !run || run.flags !== 0 || (run.flags2 !== 0 && run.flags2 !== 8) ||
        !font || !Number.isFinite(font.sizeRaw) || font.sizeRaw <= 0) {
      uninspectedStories++; continue;
    }
    add(expected, key(story.text, font.sizeRaw * 72 / 254000));
  }
  const root = svgDocument.documentElement;
  if (!root || root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') throw new Error('not an SVG document');
  let uninspectedSvgTexts = 0;
  const textNodes = [...root.getElementsByTagNameNS('http://www.w3.org/2000/svg', 'text')];
  for (const text of textNodes) {
    const spans = [...text.children];
    if (!spans.length || spans.some(s => s.localName !== 'tspan' || s.namespaceURI !== root.namespaceURI || s.children.length) ||
        [...text.childNodes].some(n => n.nodeType === 3 && n.nodeValue.trim())) {
      uninspectedSvgTexts++; continue;
    }
    const sizes = spans.map(s => s.getAttribute('font-size'));
    if (sizes.some(s => !s || !/^(?:\d+\.?\d*|\.\d+)$/.test(s) || !Number.isFinite(Number(s)) || Number(s) <= 0) ||
        sizes.some(s => Number(s) !== Number(sizes[0]))) {
      uninspectedSvgTexts++; continue;
    }
    // RVNG SVG generator emits a formatting newline before each tspan text.
    const value = spans.map(s => s.textContent.startsWith('\n') ? s.textContent.slice(1) : s.textContent).join('');
    if (!value) { uninspectedSvgTexts++; continue; }
    add(actual, key(value, Number(sizes[0])));
  }
  const keys = new Set([...expected.keys(), ...actual.keys()]);
  let matched = 0, expectedOnly = 0, svgOnly = 0;
  const differences = [];
  for (const k of keys) {
    const a = expected.get(k) ?? 0, b = actual.get(k) ?? 0;
    matched += Math.min(a, b); expectedOnly += Math.max(0, a - b); svgOnly += Math.max(0, b - a);
    if (a !== b) { const [text, sizePt] = JSON.parse(k); differences.push({ text, sizePt, expected: a, svg: b }); }
  }
  return { stories: stories.length, inspectedStories: stories.length - uninspectedStories, uninspectedStories,
    svgTextElements: textNodes.length, uninspectedSvgTexts, matched, expectedOnly, svgOnly, differences,
    limitations: ['Document-wide stories are compared with one SVG page; scope and identity are not established',
      'Uses only direct font records, not resolved parent or run styles',
      'Sizes rounded to 0.01 pt; repeated text and size pairs are indistinguishable',
      'This is a multiset comparison with libcdr, not a Corel rendering or layout validation'] };
}

function readBounded(file) {
  if (statSync(file).size > MAX_BYTES) throw new Error('input exceeds 16 MiB');
  const buffer = readFileSync(file);
  if (buffer.length > MAX_BYTES) throw new Error('input exceeds 16 MiB');
  return buffer.toString('utf8');
}
function main() {
  if (process.argv.length !== 4) throw new Error('Usage: compare-text-style-sizes.mjs style-inventory.json libcdr-first-page.svg');
  const inventory = JSON.parse(readBounded(process.argv[2]));
  const svg = readBounded(process.argv[3]);
  if (/<!DOCTYPE/i.test(svg)) throw new Error('DOCTYPE is not accepted');
  const require = createRequire(new URL('../js/package.json', import.meta.url));
  const moduleName = 'jsdom'; // resolved from js/; development dependency, not shipped
  const { JSDOM } = require(moduleName);
  const dom = new JSDOM(svg, { contentType: 'image/svg+xml' });
  try { console.log(JSON.stringify(compareTextStyleSizes(inventory, dom.window.document), null, 2)); }
  finally { dom.window.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
