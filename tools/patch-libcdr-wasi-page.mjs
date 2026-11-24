#!/usr/bin/env node
// Research only: patch a single, hash-pinned third-party WASM wrapper to select
// one output vector element. The CDR input is not changed. No WASM is shipped.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [input, output, pageText, wabtPath] = process.argv.slice(2);
if (process.argv.length !== 6 || !input || !output || !/^(0|[1-9]\d{0,2})$/.test(pageText ?? '') || Number(pageText) > 255 || !wabtPath) {
  throw new Error('usage: node tools/patch-libcdr-wasi-page.mjs input.wasm output.wasm PAGE_0_TO_255 /absolute/path/to/wabt/index.js');
}
const binary = readFileSync(input);
const hash = createHash('sha256').update(binary).digest('hex');
if (hash !== 'c0534886a6ad5112d6e096ce8319073db77cafb534c506fe7b7c37e8aefea9b8') {
  throw new Error('unexpected input WASM SHA-256');
}
const { default: initialize } = await import(pathToFileURL(wabtPath).href);
const wabt = await initialize();
const wasm = wabt.readWasm(binary, { readDebugNames: true, exceptions: true });
wasm.generateNames();
wasm.applyNames();
const wat = wasm.toText({ foldExprs: false, inlineExport: false });
const needle = 'local.get $l8\n                                                call $f142\n                                                call $f1195';
if (wat.split(needle).length !== 2) throw new Error('unexpected WASM disassembly; no patch applied');
const offset = Number(pageText) * 4;
// l8 points to the wrapper's string-vector implementation; its first two
// words are vector begin/end. Trap before indexing if the page is absent.
const replacement = `local.get $l8
                                                i32.load
                                                i32.load offset=4
                                                local.get $l8
                                                i32.load
                                                i32.load
                                                i32.sub
                                                i32.const ${offset + 4}
                                                i32.lt_u
                                                if
                                                  unreachable
                                                end
                                                local.get $l8
                                                call $f142
                                                i32.const ${offset}
                                                i32.add
                                                call $f1195`;
const patched = wabt.parseWat('page-selection.wat', wat.replace(needle, replacement), { exceptions: true });
const result = Buffer.from(patched.toBinary({}).buffer);
writeFileSync(output, result, { flag: 'wx' });
console.log(`Research-only WASM page ${pageText}; SHA-256 ${createHash('sha256').update(result).digest('hex')}`);
