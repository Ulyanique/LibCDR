#!/usr/bin/env node
/** Research-only first-page comparison with a separately obtained libcdr WASI.
 * Node WASI is NOT a security sandbox. Only run trusted binaries and inputs.
 * Usage: node tools/compare-libcdr-page-sizes.mjs cdr2svg.wasm file-or-directory
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareSvgPageSize } from './libcdr-size-compare.mjs';

const args = process.argv.slice(2);
const PINNED = 'c0534886a6ad5112d6e096ce8319073db77cafb534c506fe7b7c37e8aefea9b8';
const MAX_INPUT = 128 * 1024 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024;
const TIMEOUT_MS = 10000;

if (args[0] === '--worker') {
  if (args.length !== 3) throw new Error('invalid worker invocation');
  // This child has an otherwise empty environment, one input directory, and no
  // network imports. Still not a security boundary: see Node WASI documentation.
  const { WASI } = await import('node:wasi');
  const wasi = new WASI({ version: 'preview1', args: ['cdr2svg', '/input/in.cdr'], env: {},
    preopens: { '/input': args[2] }, returnOnExit: true });
  const module = await WebAssembly.compile(readFileSync(args[1]));
  const instance = await WebAssembly.instantiate(module, wasi.getImportObject());
  process.exitCode = wasi.start(instance);
} else {
  if (args.length !== 2) throw new Error('Usage: compare-libcdr-page-sizes.mjs cdr2svg.wasm file-or-directory');
  const wasmPath = resolve(args[0]), root = resolve(args[1]);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const wasmBytes = readFileSync(wasmPath);
  if (hash(wasmBytes) !== PINNED) throw new Error('unexpected WASM SHA-256');
  function filesAt(path) {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return [];
    if (info.isFile()) return /\.cdr$/i.test(path) ? [path] : [];
    if (!info.isDirectory()) return [];
    return readdirSync(path, { withFileTypes: true }).filter(e => e.isFile() || e.isDirectory())
      .flatMap(e => filesAt(join(path, e.name))).sort();
  }
  const files = filesAt(root);
  if (!files.length) throw new Error('no CDR inputs');
  const { CdrDocument } = await import('../js/src/index.js');
  const tmp = mkdtempSync(join(tmpdir(), 'libcdr-wasi-compare-'));
  const results = [];
  try {
    const inputDir = join(tmp, 'input');
    mkdirSync(inputDir);
    const checkedWasm = join(tmp, 'checked.wasm');
    writeFileSync(checkedWasm, wasmBytes);
    for (const file of files) {
      const report = { file: relative(root, file) || basename(file) };
      try {
        const info = lstatSync(file);
        if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_INPUT) throw new Error('not a regular file or exceeds input limit');
        const bytes = readFileSync(file);
        if (bytes.length > MAX_INPUT) throw new Error('input exceeds limit');
        report.sha256 = hash(bytes);
        const doc = CdrDocument.open(bytes, { verifyZipCrc: true, maxZipEntryBytes: MAX_INPUT,
          maxZipTotalBytes: 2 * MAX_INPUT, maxZipEntries: 10000, maxCpngFrameBytes: MAX_INPUT,
          maxCpngTotalBytes: 2 * MAX_INPUT, maxBitmapPixels: 16 * 1024 * 1024 });
        report.modelMm = doc.pages[0]?.size ?? null;
        report.pageCount = doc.pages.length;
        report.zipIntegrity = doc.archive.zip ? 'verified' : 'not-applicable';
        writeFileSync(join(inputDir, 'in.cdr'), bytes);
        const child = spawnSync(process.execPath, ['--no-warnings', fileURLToPath(import.meta.url), '--worker', checkedWasm, inputDir],
          { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, env: {}, cwd: tmp });
        if (child.error || child.status !== 0) {
          report.status = 'oracle-error';
          report.oracleError = { message: child.error?.message ?? null, exitCode: child.status,
            signal: child.signal, stderr: (child.stderr ?? '').slice(0, 1024) };
        } else {
          Object.assign(report, compareSvgPageSize(child.stdout, report.modelMm));
        }
      } catch (error) {
        report.status = 'input-error';
        report.error = error instanceof Error ? error.message : String(error);
      }
      results.push(report);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const summary = { files: results.length, 'within-tolerance': 0, different: 0, 'oracle-error': 0,
    'input-error': 0, 'unrecognised-svg-size': 0, 'missing-model-page': 0 };
  for (const report of results) summary[report.status]++;
  console.log(JSON.stringify({ oracleWasmSha256: PINNED, firstPageOnly: true, toleranceMm: 0.1,
    limitations: ['libcdr is not CorelDRAW', 'SVG dimensions are rounded', 'Node WASI is not a security sandbox',
      'Timeout and output limits do not constrain WASM memory', 'Matching dimensions do not validate contents or other pages'], summary, files: results }, null, 2));
  if (summary['oracle-error'] || summary['input-error'] || summary['unrecognised-svg-size'] || summary['missing-model-page']) process.exitCode = 1;
}
