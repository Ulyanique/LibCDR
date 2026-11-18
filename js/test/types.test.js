/**
 * Declaration tests.
 *
 * The package ships hand-written `types/index.d.ts` and no build step, so the
 * only thing that can silently break for TypeScript users is drift between the
 * runtime export surface and the declarations. This suite pins both directions.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as api from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dtsPath = path.resolve(here, '../types/index.d.ts');
const dts = readFileSync(dtsPath, 'utf8');

/** A real document for instance-level checks. */
function sampleBytes() {
  return new Uint8Array(readFileSync(path.resolve(here, '../../samples/re02_rect.cdr')));
}

/** Value declarations (`export declare function|class|const`). */
const declaredValues = new Set(
  [...dts.matchAll(/export declare (?:function|class|const) ([A-Za-z0-9_]+)/g)].map((match) => match[1]),
);

/** All declarations, including type-only names (interfaces / aliases). */
const declared = new Set(
  [...dts.matchAll(/export (?:declare )?(?:function|class|const|interface|type) ([A-Za-z0-9_]+)/g)].map(
    (match) => match[1],
  ),
);

test('types: every runtime export is declared', () => {
  const missing = Object.keys(api).filter((name) => !declaredValues.has(name));
  assert.deepEqual(missing, [], `missing from types/index.d.ts: ${missing.join(', ')}`);
});

test('types: no declarations without a runtime export', () => {
  // Interfaces and type aliases have no runtime counterpart by design.
  const extra = [...declaredValues].filter((name) => !(name in api));
  assert.deepEqual(extra, [], `declared but not exported: ${extra.join(', ')}`);
});

test('types: package entry points exist', () => {
  const pkg = JSON.parse(readFileSync(path.resolve(here, '../package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.types, './types/index.d.ts');
  assert.equal(pkg.exports['.'].types, './types/index.d.ts');
  assert.equal(pkg.exports['.'].default, './src/index.js');
  assert.equal(pkg.bin['cdr-js'], './bin/cdr-js.js');
  assert.equal(pkg.dependencies, undefined, 'zero runtime dependencies');
});

test('types: the documented editing API stays present', () => {
  assert.equal(typeof api.CdrDocument.open, 'function', 'CdrDocument.open');
  for (const name of [
    'write',
    'toSVG',
    'toJSON',
    'summary',
    'findObject',
    'objects',
    'translateObjectMm',
    'rotateObjectDeg',
    'scaleObject',
    'setObjectFill',
    'setObjectOutlineColor',
    'setObjectOutlineWidth',
    'objectInlineJson',
  ]) {
    assert.equal(typeof api.CdrDocument.prototype[name], 'function', `CdrDocument#${name}`);
  }
  // Getters are checked through property descriptors so the prototype is never
  // evaluated outside a real instance.
  for (const name of ['toBytes', 'riff', 'dataStreams', 'info']) {
    assert.equal(typeof api.CdrArchive.prototype[name], 'function', `CdrArchive#${name}`);
  }
  assert.ok(
    Object.getOwnPropertyDescriptor(api.CdrArchive.prototype, 'metadata')?.get,
    'CdrArchive#metadata getter',
  );
  assert.equal(typeof api.CdrArchive.open, 'function', 'CdrArchive.open');

  // Container-level properties exist on a real instance.
  const archived = api.CdrArchive.open(sampleBytes());
  for (const name of ['layout', 'dataFileList', 'mimetype', 'metadata']) {
    assert.ok(archived[name] !== undefined, `CdrArchive#${name}`);
  }
});
