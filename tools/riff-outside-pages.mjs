#!/usr/bin/env node
/** Report drawable-like RIFF lists outside any page, without inferring ownership.
 * Usage: node tools/riff-outside-pages.mjs path/to/file.cdr
 * Offsets refer to the decoded root RIFF, not necessarily the original file.
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { CdrDocument } from '../js/src/index.js';

/** Inspect outermost obj/grp/lnkg branches outside page lists.
 * Note: lnkg may describe a layer rather than a drawable; this is deliberately
 * a structural inventory, not the model's exact salvage algorithm.
 * @param {import('../js/src/riff.js').RiffChunk} root
 */
export function outsidePageBranches(root) {
  const drawableForms = new Set(['obj', 'grp', 'lnkg']);
  const results = [];
  for (const node of root.walk()) {
    if (!node.isList || !drawableForms.has(node.form)) continue;
    const ancestors = [];
    for (let parent = node.parent; parent; parent = parent.parent) ancestors.unshift(parent);
    if (ancestors.some((ancestor) => ancestor.isList &&
      (ancestor.form === 'page' || drawableForms.has(ancestor.form)))) continue;
    const descendants = [...node.walk()].filter((child) => child !== node && child.isList && drawableForms.has(child.form));
    results.push({
      offset: node.offset,
      form: node.form,
      ancestors: ancestors.map((ancestor) => ({ form: ancestor.form ?? ancestor.name, offset: ancestor.offset })),
      descendantLists: descendants.length,
    });
  }
  return results;
}

async function main() {
  if (process.argv.length !== 3) throw new Error('Usage: node tools/riff-outside-pages.mjs path/to/file.cdr');
  const doc = CdrDocument.open(new Uint8Array(await readFile(process.argv[2])));
  if (!doc.rootRiff) throw new Error('Document has no readable root RIFF');
  console.log(JSON.stringify({ branches: outsidePageBranches(doc.rootRiff.root), warnings: doc.diagnostics().warnings }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
