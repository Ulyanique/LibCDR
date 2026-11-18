#!/usr/bin/env node
/**
 * libcdr as an oracle: run LibreOffice's `cdr2xhtml` over the corpus and
 * diff its element counts against this library's model.
 *
 * libcdr (MPL-2.0) is a *reference reader*, not a dependency: nothing here
 * links it, loads it, or ships it. Where the converter is installed, its
 * output is one more opinion about what a file contains; every row is a
 * lead, not a verdict — upstream has its own blind spots (modern JSON
 * layouts, `loda` type 22, the 45-byte gradient stop stride), and this
 * library has theirs. A mismatch means "look at this file", in whichever
 * direction it points.
 *
 * Setup (any normal dev machine):
 *   - distro package: `apt install libcdr-tools` / `brew install libcdr`
 *     (provides `cdr2xhtml`), or
 *   - build https://github.com/LibreOffice/libcdr and put `cdr2xhtml`
 *     on PATH or point CDR2XHTML at the binary.
 *
 * Usage: node oracle.mjs [file.cdr | directory ...]   (default: samples/)
 * Exit code is 0 when the binary is missing (reported as SKIP): the tool
 * must never make CI red just because the oracle is not installed.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../..');

function findConverter() {
  if (process.env.CDR2XHTML && existsSync(process.env.CDR2XHTML)) return process.env.CDR2XHTML;
  for (const dir of (process.env.PATH ?? '').split(':')) {
    const candidate = join(dir, 'cdr2xhtml');
    if (dir && existsSync(candidate)) return candidate;
  }
  return null;
}

function collectInputs(args) {
  const targets = args.length ? args : [join(root, 'samples')];
  const files = [];
  for (const target of targets) {
    const absolute = resolve(target);
    if (!existsSync(absolute)) continue;
    if (statSync(absolute).isDirectory()) {
      for (const name of readdirSync(absolute)) {
        if (/\.cdr$/i.test(name)) files.push(join(absolute, name));
      }
    } else files.push(absolute);
  }
  return files.sort();
}

/** Drawing elements in a cdr2xhtml XHTML document (raw tag census). */
function countUpstream(xhtml) {
  const count = (pattern) => (xhtml.match(pattern) ?? []).length;
  return (
    count(/<path[\s>]/g) +
    count(/<rect[\s>]/g) +
    count(/<ellipse[\s>]/g) +
    count(/<circle[\s>]/g) +
    count(/<line[\s>]/g) +
    count(/<polyline[\s>]/g) +
    count(/<polygon[\s>]/g) +
    count(/<image[\s>]/g) +
    count(/<text[\s>]/g)
  );
}

const converter = findConverter();
if (!converter) {
  console.log('SKIP: cdr2xhtml not found (set CDR2XHTML or install libcdr-tools).');
  console.log('The oracle is a reference reader only; the library does not depend on it.');
  process.exit(0);
}

const { CdrDocument } = await import(join(root, 'js/src/index.js'));
const files = collectInputs(process.argv.slice(2));
const outDir = join(tmpdir(), 'libcdr-oracle');
let upstreamMore = 0;
let oursMore = 0;

console.log(`oracle: ${converter}`);
console.log(`${'file'.padEnd(28)} ${'upstream'.padStart(8)} ${'ours'.padStart(6)}  verdict`);
for (const file of files) {
  const name = basename(file);
  let upstream = null;
  try {
    // The converter writes XHTML to stdout when given just the input.
    const text = execFileSync(converter, [file], { maxBuffer: 64 * 1024 * 1024 }).toString();
    upstream = countUpstream(text);
  } catch {
    try {
      // Other builds take an explicit output file as second argument.
      execFileSync('mkdir', ['-p', outDir]);
      const out = join(outDir, `${name}.xhtml`);
      execFileSync(converter, [file, out], { maxBuffer: 64 * 1024 * 1024 });
      upstream = countUpstream(readFileSync(out, 'utf8'));
    } catch {
      upstream = null;
    }
  }
  let ours = null;
  try {
    const doc = CdrDocument.open(new Uint8Array(readFileSync(file)));
    ours = doc.diagnostics().drawable;
  } catch {
    ours = null;
  }
  let verdict = '—';
  if (upstream !== null && ours !== null) {
    if (upstream > ours * 1.2 + 2) {
      verdict = 'UPSTREAM-MORE (look for our gap)';
      upstreamMore += 1;
    } else if (ours > upstream * 1.2 + 2) {
      verdict = 'OURS-MORE (upstream gap or our overcount)';
      oursMore += 1;
    } else verdict = 'agree (within tolerance)';
  } else if (upstream === null && ours === null) verdict = 'BOTH-FAIL';
  else if (upstream === null) verdict = 'UPSTREAM-FAIL';
  else verdict = 'OURS-FAIL';
  console.log(
    `${name.padEnd(28)} ${String(upstream ?? '—').padStart(8)} ${String(ours ?? '—').padStart(6)}  ${verdict}`,
  );
}
console.log(`\n${files.length} file(s): ${upstreamMore} upstream-more, ${oursMore} ours-more.`);
console.log('Element counts are a census, not a render score: see tools/render for fidelity.');
