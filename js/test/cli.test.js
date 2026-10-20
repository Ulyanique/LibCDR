/**
 * CLI tests — the `cdr-js` binary is exercised as a subprocess, exactly as a
 * user would run it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CdrDocument } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const cli = path.join(root, 'bin/cdr-js.js');
const sample = (name) => path.resolve(here, '../../samples', name);

const tmp = mkdtempSync(path.join(tmpdir(), 'cdr-js-'));
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));

/** @param {string[]} args */
function run(args) {
  return execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}

/** @param {string[]} args */
function runRaw(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}

test('cli: --help and --version', () => {
  const help = run(['--help']);
  assert.match(help, /Usage: cdr-js <command> <file\.cdr>/);
  assert.match(help, /roundtrip/);
  assert.match(run(['--version']), /@libcdr\/cdr 0\.1\.0/);
});

test('cli: usage errors exit with code 2', () => {
  const unknown = runRaw(['frobnicate', sample('re02_rect.cdr')]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command 'frobnicate'/);

  const badFlag = runRaw(['info', sample('re02_rect.cdr'), '--nope']);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /unknown option --nope/);

  assert.equal(runRaw(['info']).status, 2);
});

test('cli: info prints a human summary and --json a machine one', () => {
  const text = run(['info', sample('re02_rect.cdr')]);
  assert.match(text, /layout\s+modern \(CDRT\)/);
  assert.match(text, /version\s+2026 \(CorelVersion 2600\)/);
  assert.match(text, /page size\s+210 × 297 mm/);
  assert.match(text, /objects\s+1/);

  const json = JSON.parse(run(['info', sample('re02_rect.cdr'), '--json']));
  assert.equal(json.coreVersion, 2600);
  assert.equal(json.pageSizeMm.width, 210);
  assert.equal(json.container.layout, 'modern');
});

test('cli: objects / json / tree / streams', () => {
  const objects = run(['objects', sample('re13_group.cdr')]);
  assert.match(objects, /page 1 \(page1\.dat\)/);
  assert.match(objects, /#9 group/);
  assert.match(objects, /objects: 3 on 1 page/);

  const json = JSON.parse(run(['json', sample('re02_rect.cdr')]));
  assert.equal(json.metadata.coreVersion, 2600);
  assert.equal(json.pages[0].layers.length, 5);

  const tree = run(['tree', sample('re02_rect.cdr')]);
  assert.match(tree, /RIFF 'CDRT'/);
  assert.match(tree, /LIST 'page'/);

  const histogram = run(['tree', sample('re02_rect.cdr'), '--chunks']);
  assert.match(histogram, /chunk histogram/);

  const streams = JSON.parse(run(['streams', sample('test.cdr'), '--json']));
  assert.ok(streams.some((row) => row.basename === 'page1.dat' && row.size > 1000));
});

test('cli: dump resolves an indirection payload', () => {
  const dump = run(['dump', sample('re03_rect_fill_c100.cdr'), '--chunk', 'loda', '--stream', 'page1.dat', '--index', '4']);
  assert.match(dump, /loda\s+stream=page1\.dat\s+offset=\d+\s+size=\d+/);
  assert.match(dump, /"objectKind": "rectangle"/);
  assert.match(dump, /"fill"/);

  const missing = runRaw(['dump', sample('re02_rect.cdr'), '--chunk', 'zzzz']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no 'zzzz' payload found/);
});

test('cli: bitmap lists and exports embedded rasters', () => {
  const list = run(['bitmap', sample('btm06_64x64_checker.cdr')]);
  assert.match(list, /#0\s+64×64\s+24 bpp\s+12288 bytes/);

  const json = JSON.parse(run(['bitmap', sample('btm04_256x256_red24.cdr'), '--json']));
  assert.equal(json.length, 1);
  assert.equal(json[0].width, 256);

  const out = path.join(tmp, 'raster.png');
  run(['bitmap', sample('btm03_64x64_red24.cdr'), '-o', out, '--quiet']);
  const png = readFileSync(out);
  assert.deepEqual(Array.from(png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ppm = path.join(tmp, 'raster.ppm');
  run(['bitmap', sample('btm01_10x10_red24.cdr'), '-o', ppm, '--quiet']);
  assert.equal(readFileSync(ppm, 'latin1').slice(0, 9), 'P6\n10 10\n');

  const missing = runRaw(['bitmap', sample('re02_rect.cdr')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no embedded rasters/);
});

test('cli: roundtrip exits 0 when bytes are identical', () => {
  const out = run(['roundtrip', sample('test.cdr')]);
  assert.match(out, /round-trip OK/);
  assert.equal(runRaw(['roundtrip', sample('test.cdr')]).status, 0);

  const json = JSON.parse(run(['roundtrip', sample('re02_rect.cdr'), '--json']));
  assert.equal(json.identical, true);
});

test('cli: svg renders to stdout or a file', () => {
  const svg = run(['svg', sample('re04_rect_fill_m100.cdr')]);
  assert.match(svg, /<svg[^>]+viewBox="0 0 210 297"/);
  assert.match(svg, /fill="#ff00ff"/i);

  const out = path.join(tmp, 'preview.svg');
  run(['svg', sample('re25_page2.cdr'), '--page', '2', '-o', out]);
  const written = readFileSync(out, 'utf8');
  assert.equal((written.match(/<g id="page-/g) ?? []).length, 1);
});

test('cli: edit commands write a valid file (-o)', () => {
  const out = path.join(tmp, 'moved.cdr');
  run(['translate', sample('re02_rect.cdr'), '--dx', '10', '--dy', '0', '-o', out]);

  const doc = CdrDocument.open(new Uint8Array(readFileSync(out)));
  const object = [...doc.objects()].find((candidate) => candidate.bbox);
  assert.ok(Math.abs(object.bbox.x - (-75.0713)) < 0.01, `x=${object.bbox.x}`);

  // Round-trip of the edited file is stable.
  assert.equal(run(['roundtrip', out]).includes('round-trip OK'), true);
});

test('cli: edits refuse to write without --out or --in-place', () => {
  const result = runRaw(['rotate', sample('re02_rect.cdr'), '--deg', '45']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /refusing to write/);
});

test('cli: --in-place edits the input file', () => {
  const copy = path.join(tmp, 'inplace.cdr');
  const original = readFileSync(sample('re02_rect.cdr'));
  writeFileSync(copy, original);

  run(['translate', copy, '--dx', '0', '--dy', '-10', '--in-place', '--quiet']);
  const edited = readFileSync(copy);
  assert.notDeepEqual(edited, original);

  const doc = CdrDocument.open(new Uint8Array(edited));
  const object = [...doc.objects()].find((candidate) => candidate.bbox);
  assert.ok(object.bbox.y < 98.4947, `y=${object.bbox.y}`);
});

test('cli: fill and stroke honour --id and colour parsing', () => {
  const out = path.join(tmp, 'filled.cdr');
  run(['fill', sample('re03_rect_fill_c100.cdr'), '--cmyk', '0,255,0,0', '--id', '9', '-o', out]);
  const doc = CdrDocument.open(new Uint8Array(readFileSync(out)));
  const object = doc.findObject((candidate) => candidate.id === 9);
  assert.deepEqual(object.fill, { space: 'cmyk', c: 0, m: 255, y: 0, k: 0 });

  const bad = runRaw(['fill', sample('re03_rect_fill_c100.cdr'), '--cmyk', '1,2,3', '-o', out]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /expects four numbers/);
});

test('cli: build creates a document from --rect/--ellipse specs', () => {
  const out = path.join(tmp, 'built.cdr');
  const result = runRaw([
    'build',
    sample('re10_two_shapes.cdr'),
    '--rect',
    '-80,40,60,40,47,91,234',
    '--ellipse',
    '10,40,40,40,230,60,40',
    '--rect',
    '-80,-60,120,50,20,160,90,stroke=0,0,0,sw=0.5',
    '-o',
    out,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /3 object\(s\)/);

  const doc = CdrDocument.open(new Uint8Array(readFileSync(out)));
  const objects = [...doc.objects()].filter((object) => object.bbox);
  assert.equal(objects.length, 3);
  assert.deepEqual(
    objects.map((object) => [object.bbox.x, object.bbox.y, object.bbox.width, object.bbox.height]),
    [
      [-80, 40, 60, 40],
      [-80, -60, 120, 50],
      [10, 40, 40, 40],
    ],
  );
  assert.equal(objects[1].stroke.widthMm.toFixed(2), '0.50');
  assert.equal(run(['roundtrip', out]).includes('round-trip OK'), true);
});

test('cli: build accepts a shapes JSON file and validates its input', () => {
  const shapes = path.join(tmp, 'shapes.json');
  writeFileSync(
    shapes,
    JSON.stringify({
      shapes: [
        {
          kind: 'ellipse',
          box: { x: 0, y: 0, width: 30, height: 20 },
          fill: [0, 0, 255],
        },
      ],
    }),
  );
  const out = path.join(tmp, 'from-json.cdr');
  const ok = runRaw(['build', sample('re10_two_shapes.cdr'), '--shapes', shapes, '-o', out]);
  assert.equal(ok.status, 0, ok.stderr);
  const doc = CdrDocument.open(new Uint8Array(readFileSync(out)));
  assert.equal(doc.summary().objects, 1);

  // No shapes at all.
  const none = runRaw(['build', sample('re10_two_shapes.cdr'), '-o', out]);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /needs --shapes/);

  // No output path.
  const noOut = runRaw(['build', sample('re10_two_shapes.cdr'), '--rect', '0,0,10,10']);
  assert.equal(noOut.status, 2);
  assert.match(noOut.stderr, /refusing to write/);

  // Template without the required primitive.
  const badTemplate = runRaw(['build', sample('re02_rect.cdr'), '--ellipse', '0,0,10,10', '-o', out]);
  assert.equal(badTemplate.status, 1);
  assert.match(badTemplate.stderr, /no ellipse object/);

  // Malformed colour.
  const badColour = runRaw(['build', sample('re10_two_shapes.cdr'), '--rect', '0,0,10,10,1,2', '-o', out]);
  assert.equal(badColour.status, 1);
  assert.match(badColour.stderr, /colour expects three/);
});

test('cli: build writes paths, rotation and rounded corners', () => {
  const out = path.join(tmp, 'advanced.cdr');
  const result = runRaw([
    'build',
    sample('re10_two_shapes.cdr'),
    '--rect',
    '-80,40,60,40,47,91,234,rotate=25',
    '--ellipse',
    '10,40,40,40,230,60,40',
    '--path',
    '-70,-90 10,-100 -20,-30',
    '--path-template',
    sample('re17_polyline_3pts.cdr'),
    '-o',
    out,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /3 object\(s\)/);
  assert.match(result.stderr, /rectangle: 71\.\d+ × 61\.\d+ mm/);

  const doc = CdrDocument.open(new Uint8Array(readFileSync(out)));
  const objects = [...doc.objects()].filter((object) => object.bbox);
  assert.equal(objects.length, 3);

  // The rectangle carries a real rotation matrix.
  const matrix = objects[0].transform.matrix;
  assert.ok(Math.abs(matrix.xx - Math.cos((25 * Math.PI) / 180)) < 1e-6);
  assert.ok(Math.abs(matrix.yx - Math.sin((25 * Math.PI) / 180)) < 1e-6);

  // The path is a closed triangle with four stored points.
  const triangle = objects[2];
  assert.equal(triangle.geometry.type, 'path');
  assert.equal(triangle.loda.geometry.closed, true);
  assert.equal(triangle.loda.geometry.points.length, 4);

  assert.equal(run(['roundtrip', out]).includes('round-trip OK'), true);

  // Bad path data is rejected before anything is written.
  const badPath = path.join(tmp, 'bad-path.cdr');
  const bad = runRaw(['build', sample('re10_two_shapes.cdr'), '--path', '1,2,3', '-o', badPath]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--path expects pairs/);

  // A path without a path template fails with a clear message.
  const noTemplate = runRaw(['build', sample('re10_two_shapes.cdr'), '--path', '0,0 10,0 5,8', '-o', badPath]);
  assert.equal(noTemplate.status, 1);
  assert.match(noTemplate.stderr, /no path object/);
});
