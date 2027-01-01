#!/usr/bin/env node
/** Research-only multiset comparison of modern txsm text with supplied libcdr SVG pages.
 * Usage: node tools/compare-modern-text-oracle.mjs inventory.json page1.svg [page2.svg ...]
 * SVG input is parsed as XML, never rendered. Matches do not establish object identity.
 */
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_BYTES = 16 * 1024 * 1024, MAX_TOTAL = 32 * 1024 * 1024, MAX_PAGES = 256;
const normalizeLineEndings = value => value.replace(/\r\n?|\n/g, '\n');
const add = (map, value) => map.set(value, (map.get(value) ?? 0) + 1);

/** Compare multiplicities, not objects: two inventories are compared independently against the same SVG multiset. */
export function compareModernText(inventory, svgDocument) {
  if (!Array.isArray(inventory?.stories)) throw new Error('expected modern story inventory');
  const docs = Array.isArray(svgDocument) ? svgDocument : [svgDocument];
  if (!docs.length || docs.length > MAX_PAGES) throw new Error('invalid SVG page count');
  const candidate = new Map(), heuristic = new Map(), oracle = new Map();
  let unresolvedStories = 0, unresolvedCandidates = 0, missingHeuristic = 0, differingStories = 0;
  for (const story of inventory.stories) {
    if (story?.status !== 'inspected') { unresolvedStories++; continue; }
    const descriptorText = story.descriptorText;
    const candidateValue = descriptorText?.status === 'candidate' && typeof descriptorText.text === 'string' && descriptorText.text
      ? normalizeLineEndings(descriptorText.text) : null;
    const heuristicValue = typeof story.decodedText === 'string' && story.decodedText ? normalizeLineEndings(story.decodedText) : null;
    if (candidateValue !== null) add(candidate, candidateValue); else unresolvedCandidates++;
    if (heuristicValue !== null) add(heuristic, heuristicValue); else missingHeuristic++;
    if (candidateValue !== null && heuristicValue !== null && candidateValue !== heuristicValue) differingStories++;
  }
  let svgTexts = 0, unsupportedSvgTexts = 0;
  for (const doc of docs) {
    const root = doc?.documentElement;
    if (!root || root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') throw new Error('not an SVG document');
    for (const text of root.getElementsByTagNameNS('http://www.w3.org/2000/svg', 'text')) {
      svgTexts++;
      const spans = [...text.children];
      if (!spans.length || spans.some(s => s.localName !== 'tspan' || s.namespaceURI !== 'http://www.w3.org/2000/svg' || s.children.length) ||
          [...text.childNodes].some(n => (n.nodeType === 3 || n.nodeType === 4) && n.nodeValue.trim())) {
        unsupportedSvgTexts++; continue;
      }
      // RVNG's SVG serializer prefixes each tspan with one formatting newline.
      const value = normalizeLineEndings(spans.map(s => s.textContent.startsWith('\n') ? s.textContent.slice(1) : s.textContent).join(''));
      if (!value) { unsupportedSvgTexts++; continue; }
      add(oracle, value);
    }
  }
  function compare(left) {
    const differences = [];
    let matched = 0, inventoryOnly = 0, svgOnly = 0;
    for (const text of new Set([...left.keys(), ...oracle.keys()])) {
      const a = left.get(text) ?? 0, b = oracle.get(text) ?? 0;
      matched += Math.min(a, b); inventoryOnly += Math.max(0, a - b); svgOnly += Math.max(0, b - a);
      if (a !== b) differences.push({ text, inventory: a, svg: b });
    }
    return { matched, inventoryOnly, svgOnly, differences };
  }
  return { stories: inventory.stories.length, unresolvedStories, unresolvedCandidates, missingHeuristic, differingStories,
    svgPages: docs.length, svgTexts, unsupportedSvgTexts, candidate: compare(candidate), heuristic: compare(heuristic),
    limitations: [
      'Document-wide stories are compared with supplied SVG pages; scope, completeness and object identity are not established',
      'Candidate and heuristic are independent multiset comparisons; duplicate texts cannot be attributed to individual stories',
      'Only simple RVNG text/tspan structure is inspected; CRLF, CR and LF are normalized, so their differences are not detected; other whitespace is preserved',
      'A match with libcdr is not proof of Corel output, correct typography or layout' ] };
}

function readBounded(file) {
  if (statSync(file).size > MAX_BYTES) throw new Error('input exceeds 16 MiB');
  const data = readFileSync(file);
  if (data.length > MAX_BYTES) throw new Error('input exceeds 16 MiB');
  return data.toString('utf8');
}
function main() {
  const files = process.argv.slice(3);
  if (process.argv.length < 4 || files.length > MAX_PAGES) throw new Error('Usage: compare-modern-text-oracle.mjs inventory.json page1.svg [page2.svg ...]');
  if (new Set(files.map(resolveFile => resolve(resolveFile))).size !== files.length) throw new Error('duplicate SVG path');
  const inventory = JSON.parse(readBounded(process.argv[2]));
  const require = createRequire(new URL('../js/package.json', import.meta.url));
  const moduleName = 'jsdom'; // development dependency resolved from js/
  const { JSDOM } = require(moduleName);
  const doms = [];
  let total = 0;
  try {
    for (const file of files) {
      const svg = readBounded(file);
      total += Buffer.byteLength(svg, 'utf8');
      if (total > MAX_TOTAL) throw new Error('total SVG input exceeds 32 MiB');
      if (/<!DOCTYPE/i.test(svg)) throw new Error('DOCTYPE is not accepted');
      doms.push(new JSDOM(svg, { contentType: 'image/svg+xml' }));
    }
    console.log(JSON.stringify({ ...compareModernText(inventory, doms.map(dom => dom.window.document)), svgFiles: files }, null, 2));
  } finally { for (const dom of doms) dom.window.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
