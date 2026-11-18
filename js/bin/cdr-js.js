#!/usr/bin/env node
/**
 * `cdr-js` — command line front-end for `@libcdr/cdr`.
 *
 * Zero dependencies, Node.js ≥ 18. Every command works on bytes only; nothing is
 * written unless `-o/--out` is given (and `--in-place` exists for edits).
 *
 * ```text
 * cdr-js info    drawing.cdr
 * cdr-js tree    drawing.cdr [--chunks] [--depth 4]
 * cdr-js objects drawing.cdr
 * cdr-js json    drawing.cdr [-o graph.json]
 * cdr-js svg     drawing.cdr [-o preview.svg] [--page 2] [--master]
 * cdr-js streams drawing.cdr
 * cdr-js dump    drawing.cdr --chunk loda [--stream page1.dat] [--index 0]
 * cdr-js roundtrip drawing.cdr
 * cdr-js translate   drawing.cdr --dx 10 --dy 0 [--id 9] -o moved.cdr
 * cdr-js rotate      drawing.cdr --deg 45 [--id 9] -o rotated.cdr
 * cdr-js scale       drawing.cdr --sx 2 --sy 2 [--id 9] -o scaled.cdr
 * cdr-js fill        drawing.cdr --cmyk 0,255,0,0 [--id 9] -o filled.cdr
 * cdr-js stroke      drawing.cdr --cmyk 255,0,0,0 [--width 2] [--id 9] -o out.cdr
 * cdr-js build       template.cdr --shapes shapes.json -o new.cdr
 * ```
 */

import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { CdrDocument, CdrArchive, buildShapeDocument, rotatedExtents } from '../src/index.js';
import { collectIndirections, payloadOf } from '../src/indirection.js';
import { decodeLoda, lodaSummary } from '../src/payload/loda.js';
import { bitmapToPng, bitmapToPpm } from '../src/bitmap/bitmaps.js';
import { hexPreview } from '../src/payload/common.js';
import { objectTree } from '../src/export/json.js';

const USAGE = `cdr-js — CorelDRAW (CDR / ZCF) inspection and editing

Usage: cdr-js <command> <file.cdr> [options]

Inspection
  info <file>            container, version, page and object summary
  tree <file>            RIFF chunk tree of root.dat (--chunks for totals)
  objects <file>         page / layer / object tree
  json <file>            full document graph as JSON
  streams <file>         data streams with their sizes
  dump <file>            hex dump of a payload (--chunk <name>, --stream <basename>)
  bitmap <file>          list embedded rasters, or export one (--index N, -o out.png)
  roundtrip <file>       verify the file re-serializes byte-identically

Rendering
  svg <file>             SVG preview (--page N, --master, --background)

Building (experimental, writes nothing without -o)

  build <template.cdr>   new document from primitives in --shapes <file.json>
                         or repeated --rect x,y,w,h[,r,g,b][,stroke=r,g,b][,sw=mm],
                         --ellipse ... and --path "x1,y1 x2,y2 ...",
                         -o out.cdr   (--path-template <cdr>, --rotate DEG)

Editing (writes only with -o/--out or --in-place)
  translate <file>       --dx MM --dy MM
  rotate <file>          --deg DEG
  scale <file>           --sx N --sy N
  fill <file>            --cmyk C,M,Y,K          (0..255)
  stroke <file>          --cmyk C,M,Y,K and/or --width PT

Common options
  -o, --out <path>       output file (default: stdout for text commands)
      --in-place         overwrite the input file (edits only)
      --id <n>           object id to edit (default: first object with a bbox)
      --json             machine-readable output (info, objects, streams)
  -q, --quiet            suppress the trailing summary line
  -h, --help             this help
      --version          package version
`;

const COMMANDS = new Set([
  'info',
  'tree',
  'objects',
  'json',
  'streams',
  'dump',
  'bitmap',
  'roundtrip',
  'svg',
  'translate',
  'rotate',
  'scale',
  'fill',
  'stroke',
  'build',
]);

const VALUE_FLAGS = new Set([
  'out',
  'path-template',
  'rotate',
  'page',
  'master',
  'background',
  'chunk',
  'stream',
  'index',
  'depth',
  'id',
  'dx',
  'dy',
  'deg',
  'sx',
  'sy',
  'cmyk',
  'width',
  'shapes',
  'rect',
  'ellipse',
  'path',
]);

const BOOLEAN_FLAGS = new Set([
  'json',
  'quiet',
  'help',
  'version',
  'chunks',
  'in-place',
]);

/**
 * Parse `argv` into a command, a file and a flag map.
 *
 * @param {string[]} argv
 * @returns {{command: string|null, file: string|null, flags: Record<string, string|boolean|string[]>, errors: string[]}}
 */
export function parseArgs(argv) {
  /** @type {Record<string, string|boolean|string[]>} */
  const flags = {};
  /** @type {string[]} */
  const positional = [];
  /** @type {string[]} */
  const errors = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-q') {
      flags.quiet = true;
    } else if (arg === '-o') {
      const value = argv[i + 1];
      if (value === undefined) errors.push('-o requires a path');
      else {
        flags.out = value;
        i += 1;
      }
    } else if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      const name = eq >= 0 ? body.slice(0, eq) : body;
      const inline = eq >= 0 ? body.slice(eq + 1) : undefined;
      if (BOOLEAN_FLAGS.has(name)) {
        if (inline !== undefined) errors.push(`--${name} does not take a value`);
        flags[name] = true;
      } else if (VALUE_FLAGS.has(name)) {
        const value = inline ?? argv[i + 1];
        if (value === undefined) {
          errors.push(`--${name} requires a value`);
        } else if (name === 'rect' || name === 'ellipse' || name === 'path') {
          // Shape specs are repeatable: collect them into an array.
          const existing = flags[name];
          if (Array.isArray(existing)) existing.push(value);
          else flags[name] = [value];
          if (inline === undefined) i += 1;
        } else {
          flags[name] = value;
          if (inline === undefined) i += 1;
        }
      } else {
        errors.push(`unknown option --${name}`);
      }
    } else {
      positional.push(arg);
    }
  }

  const command = positional.length > 0 ? positional[0] : null;
  if (command && !COMMANDS.has(command)) errors.push(`unknown command '${command}'`);
  return { command, file: positional[1] ?? null, flags, errors };
}

/** @param {string} message */
function fail(message) {
  process.stderr.write(`cdr-js: ${message}\n`);
  process.exit(1);
}

/** @param {string} flag @returns {number} */
function numberFlag(flags, flag) {
  const raw = flags[flag];
  if (raw === undefined) fail(`--${flag} is required`);
  const value = Number(raw);
  if (!Number.isFinite(value)) fail(`--${flag} must be a number, got '${raw}'`);
  return value;
}

/**
 * @param {string} flag
 * @returns {[number, number, number, number]}
 */
function cmykFlag(flags, flag = 'cmyk') {
  const raw = flags[flag];
  if (raw === undefined) fail(`--${flag} is required`);
  const parts = String(raw).split(/[,/]/).map((part) => Number(part.trim()));
  if (parts.length !== 4 || parts.some((v) => !Number.isFinite(v))) {
    fail(`--${flag} expects four numbers: C,M,Y,K (got '${raw}')`);
  }
  if (parts.some((v) => v < 0 || v > 255)) fail(`--${flag} channels must be 0..255`);
  return /** @type {[number, number, number, number]} */ (parts);
}

/** @param {string} text @param {Record<string, string|boolean|string[]>} flags */
function emitText(text, flags) {
  if (typeof flags.out === 'string') {
    writeFileSync(flags.out, text);
    if (!flags.quiet) process.stderr.write(`wrote ${flags.out}\n`);
  } else {
    process.stdout.write(text.endsWith('\n') ? text : `${text}\n`);
  }
}

/** @param {string} file @returns {Uint8Array} */
function readInput(file) {
  try {
    return new Uint8Array(readFileSync(file));
  } catch (error) {
    fail(`cannot read '${file}': ${error.message}`);
  }
}

/**
 * Parse `--rect` / `--ellipse` specs:
 * `x,y,w,h[,r,g,b][,stroke=r,g,b][,sw=mm]`.
 *
 * @param {string} raw
 * @param {'rectangle'|'ellipse'} kind
 * @returns {import('../src/model/build.js').ShapeSpec}
 */
function parseShapeSpec(raw, kind) {
  const flagName = kind === 'rectangle' ? 'rect' : 'ellipse';
  const tokens = String(raw).split(',').map((part) => part.trim());
  const numbers = tokens.slice(0, 4).map(Number);
  if (numbers.length !== 4 || numbers.some((value) => !Number.isFinite(value))) {
    fail(`--${flagName} expects x,y,w,h (got '${raw}')`);
  }
  /** @type {import('../src/model/build.js').ShapeSpec} */
  const shape = {
    kind,
    box: { x: numbers[0], y: numbers[1], width: numbers[2], height: numbers[3] },
  };

  // Group the remaining tokens by their `key=` prefix; a bare group is a colour.
  /** @type {{key: string|null, values: string[]}[]} */
  const groups = [];
  for (const token of tokens.slice(4)) {
    if (token === '') continue;
    if (token.includes('=')) {
      const [key, value] = token.split('=');
      groups.push({ key, values: value ? [value] : [] });
    } else if (groups.length > 0) {
      groups[groups.length - 1].values.push(token);
    } else {
      groups.push({ key: null, values: [token] });
    }
  }

  /**
   * @param {string[]} values
   * @returns {[number, number, number]}
   */
  const rgb = (values) => {
    const channels = values.flatMap((value) => value.split(/[;,\s]+/)).filter(Boolean).map(Number);
    if (channels.length !== 3 || channels.some((value) => !Number.isFinite(value) || value < 0 || value > 255)) {
      fail(`--${flagName}: colour expects three 0..255 channels (got '${values.join(',')}')`);
    }
    return /** @type {[number, number, number]} */ (channels);
  };

  shape.fill = [200, 200, 200];
  for (const group of groups) {
    if (group.key === null) shape.fill = rgb(group.values);
    else if (group.key === 'fill') shape.fill = rgb(group.values);
    else if (group.key === 'none') shape.fill = null;
    else if (group.key === 'stroke') shape.stroke = rgb(group.values);
    else if (group.key === 'sw') {
      const width = Number(group.values[0]);
      if (!Number.isFinite(width) || width <= 0) fail(`--${flagName}: sw expects millimetres`);
      shape.strokeWidthMm = width;
    } else if (group.key === 'rotate') {
      const degrees = Number(group.values[0]);
      if (!Number.isFinite(degrees)) fail(`--${flagName}: rotate expects degrees`);
      shape.rotationDeg = degrees;
    } else if (group.key === 'r') {
      const radius = Number(group.values[0]);
      if (!Number.isFinite(radius) || radius <= 0) fail(`--${flagName}: r expects millimetres`);
      shape.cornerRadiusMm = radius;
    } else if (group.key === 'size') {
      const [width, height] = group.values
        .flatMap((value) => value.split(/[;,\sx]+/))
        .filter(Boolean)
        .map(Number);
      if (!Number.isFinite(width) || !Number.isFinite(height)) {
        fail(`--${flagName}: size expects w,h millimetres`);
      }
      shape.size = { width, height };
    } else fail(`unknown shape option '${group.key}='`);
  }

  // `rotate=25` on its own means "a w×h object turned by 25°": the size is the
  // object's own, and the box grows to the rotated extents around the centre.
  if (shape.rotationDeg !== undefined && shape.rotationDeg !== 0 && shape.size === undefined) {
    shape.size = { width: shape.box.width, height: shape.box.height };
    const angle = (shape.rotationDeg * Math.PI) / 180;
    const linear = {
      xx: Math.cos(angle),
      xy: -Math.sin(angle),
      yx: Math.sin(angle),
      yy: Math.cos(angle),
    };
    const extents = rotatedExtents(kind, shape.size.width, shape.size.height, linear);
    const width = extents.maxX - extents.minX;
    const height = extents.maxY - extents.minY;
    const centerX = shape.box.x + shape.box.width / 2;
    const centerY = shape.box.y + shape.box.height / 2;
    shape.box = { x: centerX - width / 2, y: centerY - height / 2, width, height };
  }
  return shape;
}

/**
 * Parse `--path "x1,y1 x2,y2 …"` (absolute page millimetres).
 *
 * @param {string} raw
 * @returns {import('../src/model/build.js').ShapeSpec}
 */
function parsePathSpec(raw) {
  const numbers = String(raw)
    .split(/[\s;]+/)
    .filter(Boolean)
    .flatMap((pair) => pair.split(',').map(Number));
  if (numbers.length < 4 || numbers.length % 2 !== 0 || numbers.some((value) => !Number.isFinite(value))) {
    fail(`--path expects pairs of millimetres, e.g. "0,0 40,0 20,30" (got '${raw}')`);
  }
  /** @type {{x: number, y: number}[]} */
  const points = [];
  for (let i = 0; i < numbers.length; i += 2) points.push({ x: numbers[i], y: numbers[i + 1] });
  return {
    kind: 'path',
    // Replaced with the real box by the writer.
    box: { x: 0, y: 0, width: 1, height: 1 },
    points,
    closed: !String(raw).trim().startsWith('open:'),
  };
}

/**
 * `build`: create a document from primitives by cloning template objects.
 *
 * @param {string} file template document
 * @param {Record<string, string|boolean|string[]>} flags
 * @returns {number}
 */
function runBuild(file, flags) {
  /** @type {import('../src/model/build.js').ShapeSpec[]} */
  const shapes = [];
  if (typeof flags.shapes === 'string') {
    /** @type {any} */
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(flags.shapes, 'utf8'));
    } catch (error) {
      process.stderr.write(
        `cdr-js: cannot read --shapes '${flags.shapes}': ${error instanceof Error ? error.message : error}\n`,
      );
      return 2;
    }
    const list = Array.isArray(parsed) ? parsed : parsed.shapes;
    if (!Array.isArray(list)) {
      process.stderr.write('cdr-js: --shapes must be an array or an object with a `shapes` array\n');
      return 2;
    }
    shapes.push(...list);
  }
  /** @param {string|boolean|string[]|undefined} value */
  const listOf = (value) => (value === undefined ? [] : Array.isArray(value) ? value : [String(value)]);
  for (const value of listOf(flags.rect)) shapes.push(parseShapeSpec(value, 'rectangle'));
  for (const value of listOf(flags.ellipse)) shapes.push(parseShapeSpec(value, 'ellipse'));
  for (const value of listOf(flags.path)) shapes.push(parsePathSpec(value));
  if (flags.rotate !== undefined) {
    const degrees = Number(flags.rotate);
    if (!Number.isFinite(degrees)) {
      process.stderr.write('cdr-js: --rotate expects degrees\n');
      return 2;
    }
    // `--rotate` is a document-wide default; per-shape `rotate=` wins.
    const unrotated = shapes.filter((shape) => shape.rotationDeg === undefined);
    for (const shape of unrotated) shape.rotationDeg = degrees;
  }
  if (shapes.length === 0) {
    process.stderr.write(
      'cdr-js: build needs --shapes <file.json> and/or --rect/--ellipse/--path\n',
    );
    return 2;
  }
  if (typeof flags.out !== 'string') {
    process.stderr.write('cdr-js: refusing to write — pass -o/--out\n');
    return 2;
  }
  /** @type {Uint8Array[]} */
  const templateDocuments = [];
  if (flags['path-template'] !== undefined) {
    if (typeof flags['path-template'] !== 'string') {
      process.stderr.write('cdr-js: --path-template expects a file\n');
      return 2;
    }
    templateDocuments.push(readInput(flags['path-template']));
  }
  let result;
  try {
    result = buildShapeDocument(readInput(file), shapes, { templateDocuments });
  } catch (error) {
    process.stderr.write(`cdr-js: build failed: ${error instanceof Error ? error.message : error}\n`);
    return 1;
  }
  writeFileSync(flags.out, result.bytes);
  if (!flags.quiet) {
    const lines = [
      `wrote ${flags.out} (${result.placed.length} object(s), ${result.bytes.length} bytes)`,
      ...result.placed.map(
        (item) =>
          `  ${item.kind}: ${item.boxMm.width} × ${item.boxMm.height} mm at ${item.boxMm.x}, ${item.boxMm.y}`,
      ),
      ...result.warnings.map((warning) => `  warning: ${warning}`),
    ];
    process.stderr.write(`${lines.join('\n')}\n`);
  }
  return 0;
}

/**
 * Pick the object to edit: `--id`, else the first object with a bbox.
 *
 * @param {CdrDocument} doc
 * @param {Record<string, string|boolean|string[]>} flags
 */
function selectObject(doc, flags) {
  if (flags.id !== undefined) {
    const id = Number(flags.id);
    if (!Number.isFinite(id)) fail(`--id must be a number, got '${flags.id}'`);
    const object = doc.findObject((candidate) => candidate.id === id);
    if (!object) fail(`object #${id} not found`);
    return object;
  }
  const object = doc.findObject((candidate) => candidate.kind !== 'group' && Boolean(candidate.bbox));
  if (!object) fail('no editable object found; pass --id');
  return object;
}

/** @param {CdrDocument} doc */
function formatInfo(doc) {
  const summary = doc.summary();
  const info = doc.archive.info();
  const rows = [
    ['file', info.entries.length ? `${info.entries.length} ZIP entries` : ''],
    ['mimetype', summary.mimetype],
    ['layout', `${summary.layout} (${summary.riffForm ?? 'no RIFF form'})`],
    ['version', summary.coreVersion === null ? 'unknown' : `${summary.product} (CorelVersion ${summary.coreVersion})`],
    ['pages', String(summary.pages)],
    ['layers', String(summary.layers)],
    ['objects', String(summary.objects)],
    ['page size', `${summary.pageSizeMm.width} × ${summary.pageSizeMm.height} mm`],
    ['fonts', summary.fonts.length ? summary.fonts.join(', ') : '—'],
    ['streams', info.dataFileList.join(', ') || '—'],
  ].filter(([, value]) => value !== '');

  const width = Math.max(...rows.map(([key]) => key.length));
  const lines = rows.map(([key, value]) => `${key.padEnd(width)}  ${value}`);
  if (info.warnings.length > 0) {
    lines.push('', 'warnings:');
    for (const warning of info.warnings) lines.push(`  - ${warning}`);
  }
  return lines.join('\n');
}

/** @param {CdrDocument} doc */
function formatStreams(doc) {
  const archive = doc.archive;
  const entries = new Map(archive.entries.map((entry) => [entry.name, entry]));
  const rows = archive.dataFileList.map((basename) => {
    const path = `content/data/${basename}`;
    const entry = entries.get(path);
    return {
      basename,
      path,
      size: entry ? entry.uncompressedSize : null,
    };
  });
  return rows;
}

/**
 * Resolve a payload for `dump`: either a chunk name in a specific stream, or the
 * first occurrence in any stream.
 *
 * @param {CdrArchive} archive
 * @param {string} chunkName
 * @param {string|undefined} streamName
 */
function findPayloads(archive, chunkName, streamName) {
  const riff = archive.riff();
  const entries = collectIndirections(riff.root, riff.bytes, archive.dataFileList);
  const streams = archive.dataStreams();
  const wanted = chunkName.trim();
  const out = [];
  for (const entry of entries) {
    if (entry.chunkId !== wanted) continue;
    if (streamName && entry.target.basename !== streamName) continue;
    const bytes = payloadOf(entry, (path) => streams.get(path));
    if (!bytes) continue;
    out.push({ entry, bytes });
  }
  return out;
}

/**
 * Run the CLI.
 *
 * @param {string[]} argv
 * @returns {number} exit code
 */
export function main(argv) {
  const { command, file, flags, errors } = parseArgs(argv);

  if (errors.length > 0) {
    for (const error of errors) process.stderr.write(`cdr-js: ${error}\n`);
    process.stderr.write('\nRun `cdr-js --help` for usage.\n');
    return 2;
  }
  if (flags.version) {
    process.stdout.write('@libcdr/cdr 0.1.0\n');
    return 0;
  }
  if (flags.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (command === null) {
    process.stderr.write(USAGE);
    return 2;
  }
  if (!file) {
    process.stderr.write(`cdr-js: ${command} requires a file\n`);
    return 2;
  }

  if (command === 'roundtrip') {
    const bytes = readInput(file);
    const doc = CdrDocument.open(bytes);
    const out = doc.write();
    const identical =
      out.length === bytes.length && bytes.every((byte, index) => byte === out[index]);
    const report = {
      file,
      size: bytes.length,
      identical,
      layout: doc.archive.layout,
      entries: doc.archive.entries.length,
      warnings: doc.warnings,
    };
    if (flags.json) emitText(JSON.stringify(report, null, 2), flags);
    else
      emitText(
        `round-trip ${identical ? 'OK' : 'DIFFERS'}  ${file}\n` +
          `  size     ${bytes.length} bytes\n` +
          `  layout   ${doc.archive.layout} (${doc.archive.entries.length} ZIP entries)`,
        flags,
      );
    return identical ? 0 : 1;
  }

  if (command === 'tree') {
    const archive = CdrArchive.open(readInput(file));
    const riff = archive.riff();
    const depth = flags.depth === undefined ? undefined : numberFlag(flags, 'depth');
    let text = riff.tree({ maxDepth: depth });
    if (flags.chunks) {
      text += '\n\nchunk histogram\n';
      const histogram = riff.histogram();
      const width = Math.max(...histogram.map((row) => row.id.length));
      text += histogram.map((row) => `  ${row.id.padEnd(width)}  ${row.count}`).join('\n');
    }
    emitText(text, flags);
    return 0;
  }

  if (command === 'build') {
    return runBuild(file, flags);
  }

  const doc = CdrDocument.open(readInput(file));

  switch (command) {
    case 'info': {
      emitText(flags.json ? JSON.stringify({ ...doc.summary(), container: doc.archive.info() }, null, 2) : formatInfo(doc), flags);
      return 0;
    }
    case 'objects': {
      if (flags.json) {
        emitText(JSON.stringify(doc.toJSON().pages, null, 2), flags);
      } else {
        const lines = [objectTree(doc)];
        lines.push('', `objects: ${doc.objectCount} on ${doc.pages.length} page(s)`);
        emitText(lines.join('\n'), flags);
      }
      return 0;
    }
    case 'json': {
      emitText(JSON.stringify(doc.toJSON(), null, 2), flags);
      return 0;
    }
    case 'streams': {
      const rows = formatStreams(doc);
      if (flags.json) emitText(JSON.stringify(rows, null, 2), flags);
      else {
        const width = Math.max(...rows.map((row) => row.path.length), 4);
        emitText(
          rows.map((row) => `${row.path.padEnd(width)}  ${row.size ?? '?'} bytes`).join('\n'),
          flags,
        );
      }
      return 0;
    }
    case 'dump': {
      if (typeof flags.chunk !== 'string') {
        process.stderr.write('cdr-js: dump requires --chunk <name>\n');
        return 2;
      }
      const streamName = typeof flags.stream === 'string' ? flags.stream : undefined;
      const payloads = findPayloads(doc.archive, flags.chunk, streamName);
      if (payloads.length === 0) {
        process.stderr.write(`cdr-js: no '${flags.chunk}' payload found\n`);
        return 1;
      }
      const index = flags.index === undefined ? 0 : numberFlag(flags, 'index');
      const chosen = payloads[index];
      if (!chosen) {
        process.stderr.write(`cdr-js: --index ${index} out of range (found ${payloads.length})\n`);
        return 1;
      }
      const { entry, bytes } = chosen;
      const lines = [
        `${flags.chunk}  stream=${entry.target.basename ?? 'inline'}  offset=${entry.record.offset}  size=${bytes.length}`,
        entry.record.summary(),
        '',
      ];
      if (flags.chunk === 'loda') {
        lines.push(JSON.stringify(lodaSummary(decodeLoda(bytes)), null, 2), '');
      }
      lines.push(hexPreview(bytes, Math.min(bytes.length, 512)));
      emitText(lines.join('\n'), flags);
      return 0;
    }
    case 'bitmap': {
      const bitmaps = doc.bitmaps();
      if (bitmaps.length === 0) {
        process.stderr.write('cdr-js: document has no embedded rasters\n');
        return 1;
      }
      if (flags.list || flags.out === undefined) {
        const rows = bitmaps.map((bitmap) => ({
          index: bitmap.index,
          width: bitmap.width,
          height: bitmap.height,
          bitsPerPixel: bitmap.bitsPerPixel,
          stride: bitmap.stride,
          bytes: bitmap.pixelBytes,
          padded: bitmap.hasRowPadding,
        }));
        if (flags.json) emitText(JSON.stringify(rows, null, 2), flags);
        else {
          emitText(
            rows
              .map(
                (row) =>
                  `#${row.index}  ${row.width}×${row.height}  ${row.bitsPerPixel} bpp  ` +
                  `${row.bytes} bytes${row.padded ? ' (padded rows)' : ''}`,
              )
              .join('\n'),
            flags,
          );
        }
        return 0;
      }
      const index = flags.index === undefined ? 0 : numberFlag(flags, 'index');
      const bitmap = bitmaps[index];
      if (!bitmap) {
        process.stderr.write(`cdr-js: --index ${index} out of range (found ${bitmaps.length})\n`);
        return 1;
      }
      const format = String(flags.format ?? (String(flags.out).toLowerCase().endsWith('.ppm') ? 'ppm' : 'png'));
      if (format !== 'png' && format !== 'ppm') {
        process.stderr.write(`cdr-js: unsupported --format '${format}' (png or ppm)\n`);
        return 2;
      }
      const bytes = format === 'ppm' ? bitmapToPpm(bitmap) : bitmapToPng(bitmap);
      writeFileSync(String(flags.out), bytes);
      if (!flags.quiet) {
        process.stderr.write(
          `wrote ${flags.out} (${bitmap.width}×${bitmap.height} ${format.toUpperCase()}, ${bytes.length} bytes)\n`,
        );
      }
      return 0;
    }
    case 'svg': {
      const options = {};
      if (flags.page !== undefined) options.pageIndex = numberFlag(flags, 'page');
      if (flags.master) options.includeMasterPage = true;
      if (typeof flags.background === 'string') options.background = flags.background;
      emitText(doc.toSVG(options), flags);
      return 0;
    }
    case 'translate':
    case 'rotate':
    case 'scale':
    case 'fill':
    case 'stroke': {
      const object = selectObject(doc, flags);
      const before = `${object.kind} #${object.id}`;
      if (command === 'translate') {
        doc.translateObjectMm(object, numberFlag(flags, 'dx'), numberFlag(flags, 'dy'));
      } else if (command === 'rotate') {
        doc.rotateObjectDeg(object, numberFlag(flags, 'deg'));
      } else if (command === 'scale') {
        doc.scaleObject(object, numberFlag(flags, 'sx'), numberFlag(flags, 'sy'));
      } else if (command === 'fill') {
        const [c, m, y, k] = cmykFlag(flags);
        doc.setObjectFill(object, { c, m, y, k });
      } else {
        const hasColor = flags.cmyk !== undefined;
        const hasWidth = flags.width !== undefined;
        if (!hasColor && !hasWidth) {
          process.stderr.write('cdr-js: stroke needs --cmyk and/or --width\n');
          return 2;
        }
        if (hasColor) {
          const [c, m, y, k] = cmykFlag(flags);
          doc.setObjectOutlineColor(object, { c, m, y, k });
        }
        if (hasWidth) doc.setObjectOutlineWidth(object, numberFlag(flags, 'width'));
      }

      if (flags['in-place']) {
        writeFileSync(file, doc.write());
        if (!flags.quiet) process.stderr.write(`updated ${file} (${before})\n`);
      } else if (typeof flags.out === 'string') {
        writeFileSync(flags.out, doc.write());
        if (!flags.quiet) process.stderr.write(`wrote ${flags.out} (${before})\n`);
      } else {
        process.stderr.write('cdr-js: refusing to write — pass -o/--out or --in-place\n');
        return 2;
      }
      return 0;
    }
    default:
      process.stderr.write(`cdr-js: unhandled command '${command}'\n`);
      return 2;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  process.exit(main(process.argv.slice(2)));
}
