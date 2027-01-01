#!/usr/bin/env node
/**
 * Score how well the library reads real `.cdr` files — in a real browser.
 *
 * The corpus sweep (`js/test/sweep.test.js`) and `diagnostics()` score the
 * samples in Node, but only structurally ("which chunks did we understand").
 * This tool asks the other question: what does the page actually *look like*?
 * It opens each document through the browser build of the library
 * (`/js/src/index.js` served statically — exactly what the web app imports),
 * renders every page to SVG, rasterises it in headless Chromium and compares
 * the raster with the thumbnail CorelDRAW itself stored inside the file
 * (`previews/pageN.png`, `metadata/thumbnails/pageN.bmp` or, for pre-ZIP files,
 * the `DISP` DIB). The percentage is therefore "how much of this CDR do we
 * draw", measured against the only ground truth there is.
 *
 * The browser is `@sparticuz/chromium`: a Chromium built for AWS Lambda, so it
 * runs on a machine with no browser installed. It is linked against NSS, which
 * a slim Linux image does not ship; the package bundles those libraries in
 * `al2023.tar.br` and this script unpacks them next to the binary instead of
 * asking for a system package.
 *
 * Usage:
 *
 * ```bash
 * cd tools/render && npm install
 * node check.mjs                        # every sample in ../../samples
 * node check.mjs file.cdr dir/          # specific files and directories
 * node check.mjs --png out --json r.json samples/tests.cdr
 * ```
 *
 * Output: a table on stdout; with `--png` one side-by-side sheet per page
 * (ours · Corel · difference), with `--json` the full per-page report.
 */

import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBrotliDecompress } from 'node:zlib';
import { pipeline } from 'node:stream/promises';

import chromium from '@sparticuz/chromium';
import puppeteer from 'puppeteer-core';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../..');

/**
 * Unpack `@sparticuz/chromium`'s shared libraries and return what Chromium
 * needs to start. On Amazon Linux this is the package's own job; on anything
 * else `executablePath()` skips it and the binary dies with
 * `libnss3.so: cannot open shared object file`.
 *
 * @returns {Promise<{executablePath: string, env: NodeJS.ProcessEnv}>}
 */
async function prepareBrowser() {
  const executablePath = await chromium.executablePath();
  const libDir = join(tmpdir(), 'al2023', 'lib');
  if (!existsSync(join(libDir, 'libnss3.so'))) {
    const archive = join(here, 'node_modules/@sparticuz/chromium/bin/al2023.tar.br');
    const tar = join(tmpdir(), 'al2023.tar');
    await pipeline(createReadStream(archive), createBrotliDecompress(), createWriteStream(tar));
    await mkdir(join(tmpdir(), 'al2023'), { recursive: true });
    execFileSync('tar', ['-xf', tar, '-C', join(tmpdir(), 'al2023')]);
  }
  const env = {
    ...process.env,
    LD_LIBRARY_PATH: [libDir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':'),
    // Fonts the package also extracts: without them every text object falls
    // back to an empty family and a page of text scores like a blank one.
    FONTCONFIG_PATH: join(tmpdir(), 'fonts'),
  };
  return { executablePath, env };
}

/**
 * Serve the repository the way `web/server.js` does, on a free port.
 *
 * @returns {Promise<{origin: string, close: () => Promise<void>}>}
 */
async function staticServer() {
  const { server } = await import('../../web/server.js');
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

/**
 * Expand the command line into `.cdr` files: directories are walked, and no
 * arguments means the whole sample corpus.
 *
 * @param {string[]} inputs
 * @returns {Promise<string[]>}
 */
async function collect(inputs) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} path */
  const walk = async (path) => {
    const info = await stat(path).catch(() => null);
    if (!info) return;
    if (info.isFile()) {
      if (path.toLowerCase().endsWith('.cdr')) files.push(path);
      return;
    }
    for (const entry of await readdir(path, { withFileTypes: true })) {
      await walk(join(path, entry.name));
    }
  };
  const list = inputs.length > 0 ? inputs : [join(root, 'samples')];
  for (const input of list) await walk(resolve(input));
  return [...new Set(files)].sort((a, b) => a.localeCompare(b));
}

/**
 * Launch Chromium on the app page and inject the harness module into it.
 *
 * @param {string} origin
 * @param {{executablePath: string, env: NodeJS.ProcessEnv}} options
 * @returns {Promise<{browser: import('puppeteer-core').Browser, page: import('puppeteer-core').Page}>}
 */
async function openHarness(origin, options) {
  const browser = await puppeteer.launch({
    executablePath: options.executablePath,
    args: [...chromium.args, '--allow-file-access-from-files'],
    env: options.env,
    headless: true,
  });
  const page = await browser.newPage();
  page.on('pageerror', (error) => process.stderr.write(`  [browser] ${error.message}\n`));
  await page.goto(`${origin}/`, { waitUntil: 'load' });
  // Inline module: Chrome resolves its absolute imports against the document,
  // so the harness talks to the very same `/js/src` the page uses, without
  // widening the static server's allowlist for a dev-only file.
  const source = await readFile(join(here, 'harness.js'), 'utf8');
  await page.addScriptTag({ content: source, type: 'module' });
  await page.waitForFunction(() => Boolean(/** @type {any} */ (globalThis).__harness), { timeout: 30000 });
  return { browser, page };
}

/**
 * One side-by-side sheet per page: our render, Corel's preview, the difference.
 *
 * @param {import('puppeteer-core').Page} page
 * @param {{ours: string, preview: string|null, diff: string|null}} sheet
 * @returns {Promise<Uint8Array>}
 */
async function contactSheet(page, sheet) {
  const urls = ['ours', 'preview', 'diff'].map((key) => sheet[key]).filter(Boolean);
  if (urls.length === 0) throw new Error('nothing to draw');
  const base64 = await page.evaluate(async (list) => {
    const images = await Promise.all(
      list.map(async (url) => {
        const image = new Image();
        image.src = url;
        await image.decode();
        return image;
      }),
    );
    // Panes are fitted into a common box. A print colour bar is a 726 × 8 mm
    // strip whose thumbnail is 256 × 2 px: fitted by width it would be one row
    // of pixels per pane, so a strip is cut into segments and the segments are
    // stacked — a colour bar reads as a colour bar either way, but a stack is
    // actually visible.
    const box = 1200;
    const gap = 8;
    const layout = images.map((image) => {
      const scale = Math.min(box / image.naturalWidth, box / image.naturalHeight, 1);
      const width = Math.max(1, Math.round(image.naturalWidth * scale));
      const height = Math.max(1, Math.round(image.naturalHeight * scale));
      if (image.naturalWidth / image.naturalHeight <= 6) {
        return { image, segments: [{ sx: 0, sy: 0, sw: width, sh: height }], width, height };
      }
      const segmentWidth = Math.max(1, Math.round(box / 4));
      const segments = [];
      for (let sx = 0; sx < width; sx += segmentWidth) {
        segments.push({ sx, sy: 0, sw: Math.min(segmentWidth, width - sx), sh: height });
      }
      // A 2-pixel-tall thumbnail would be invisible on the sheet: rows are
      // stretched vertically (not smoothed) so the strip can be looked at.
      const rowHeight = Math.max(height, 24);
      return { image, segments, width: segmentWidth, height: rowHeight * segments.length, rowHeight };
    });
    const width = layout.reduce((sum, pane) => sum + pane.width, 0) + gap * (layout.length - 1);
    const height = Math.max(...layout.map((pane) => pane.height));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('canvas 2d context is unavailable');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    let x = 0;
    for (const pane of layout) {
      pane.segments.forEach((segment, row) => {
        context.imageSmoothingEnabled = pane.segments.length === 1;
        context.drawImage(
          pane.image,
          segment.sx,
          segment.sy,
          segment.sw,
          segment.sh,
          x,
          row * (pane.rowHeight ?? segment.sh),
          segment.sw,
          pane.rowHeight ?? segment.sh,
        );
      });
      x += pane.width + gap;
    }
    return canvas.toDataURL('image/png').split(',')[1];
  }, urls);
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

/**
 * @param {string} file
 * @param {any} report
 */
function formatRow(file, report) {
  const scored = report.pages.filter((/** @type {any} */ page) => page.matchPct !== null);
  const mean = scored.length > 0 ? scored.reduce((sum, page) => sum + page.matchPct, 0) / scored.length : null;
  const previews = new Set(report.pages.map((/** @type {any} */ page) => page.preview).filter(Boolean));
  return {
    file,
    pages: report.pages.length,
    objects: report.diagnostics.objects,
    drawable: report.diagnostics.drawable,
    unsupported: report.diagnostics.unsupported,
    texts: report.pageTexts,
    blank: report.pages.filter((/** @type {any} */ page) => page.inkPixels === 0).length,
    errors: report.pages.filter((/** @type {any} */ page) => page.error).length,
    previews: [...previews].join('+') || '—',
    scored: scored.length,
    // Pages whose thumbnail shows an older, smaller drawing: scored, but the
    // number is about the file's edit history, so it stays out of the mean.
    coarse: report.pages.filter((/** @type {any} */ page) => page.coarse).length,
    aligned: report.pages
      .map((/** @type {any} */ page) => page.alignment)
      .filter((/** @type {any} */ a) => a && Math.abs(a.dx) >= 0.5),
    mean,
    cells: report.pages
      .map((/** @type {any} */ page) =>
        page.matchPct === null
          ? (page.error ? 'ERR' : '—')
          : `${page.coarse ? '~' : ''}${page.matchPct.toFixed(1)}`,
      )
      .join(' '),
  };
}

/**
 * @param {ReturnType<typeof formatRow>} row
 * @param {number} width
 */
function formatLine(row, width) {
  const mean = row.mean === null ? '  —   ' : `${row.mean.toFixed(2).padStart(6)}%`;
  const cells = row.cells.length > 60 ? `${row.cells.slice(0, 57)}…` : row.cells;
  return [
    row.file.padEnd(width),
    `p${String(row.pages).padStart(2)}`,
    `obj ${String(row.objects).padStart(4)}`,
    `draw ${String(row.drawable).padStart(4)}`,
    `unsup ${String(row.unsupported).padStart(3)}`,
    `blank ${String(row.blank).padStart(2)}`,
    row.aligned.length > 0
      ? `align ${row.aligned
          .map((/** @type {any} */ a) => `${a.dx > 0 ? '+' : ''}${a.dx}:${a.error.toFixed(0)}`)
          .join(',')}`.padEnd(11)
      : '           ',
    `mean ${mean}`,
    cells,
  ].join('  ');
}

async function main() {
  const argv = process.argv.slice(2);
  /** @type {string[]} */
  const inputs = [];
  /** @type {string|null} */
  let jsonPath = null;
  /** @type {string|null} */
  let pngDir = null;
  let experimentalContainerClips = false;
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at];
    if (arg === '--json') jsonPath = argv[++at] ?? null;
    else if (arg === '--png') pngDir = argv[++at] ?? null;
    else if (arg === '--experimental-container-clips') experimentalContainerClips = true;
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else inputs.push(arg);
  }

  const files = await collect(inputs);
  if (files.length === 0) {
    process.stderr.write('no .cdr files to check\n');
    process.exitCode = 1;
    return;
  }

  if (!existsSync(join(here, 'node_modules/@sparticuz/chromium'))) {
    process.stderr.write('tools/render/node_modules is missing — run `npm install` in tools/render first\n');
    process.exitCode = 1;
    return;
  }

  const server = await staticServer();
  const { browser, page } = await openHarness(server.origin, await prepareBrowser());
  /** @type {any[]} */
  const results = [];
  try {
    for (const file of files) {
      const bytes = await readFile(file);
      const started = Date.now();
      const report = await page.evaluate(
        async (base64, experimentalContainerClips) => /** @type {any} */ (globalThis).__harness.inspect(base64, { experimentalContainerClips }),
        bytes.toString('base64'), experimentalContainerClips,
      );
      const row = formatRow(basename(file), report);
      results.push({
        ...row,
        experimentalContainerClips,
        ms: Date.now() - started,
        warnings: report.warnings,
        summary: report.summary,
        pageReports: report.pages,
      });

      if (pngDir) {
        await mkdir(pngDir, { recursive: true });
        const slug = basename(file, extname(file)).replace(/[^\w.-]+/g, '_');
        for (const sheet of report.images) {
          await writeFile(join(pngDir, `${slug}-p${sheet.page}.png`), await contactSheet(page, sheet));
        }
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }

  const nameWidth = Math.max(...results.map((row) => row.file.length), 12);
  process.stdout.write('\n');
  for (const row of results) process.stdout.write(`${formatLine(row, nameWidth)}\n`);

  const scoredRows = results.filter((row) => row.mean !== null);
  /** @type {any[]} pages scored against a thumbnail too small to resolve them */
  const coarse = results.flatMap((row) =>
    row.pageReports.filter((/** @type {any} */ page) => page.coarse),
  );
  if (scoredRows.length > 0) {
    // Coarse pages are listed with a `~` and kept out of the headline: their
    // preview is thinner than the drawing's own features.
    const fine = scoredRows.filter((row) => row.coarse === 0);
    const basis = fine.length > 0 ? fine : scoredRows;
    const mean = basis.reduce((sum, row) => sum + row.mean, 0) / basis.length;
    const worst = basis.reduce((low, row) => (row.mean < low.mean ? row : low), basis[0]);
    process.stdout.write(
      `\n${basis.length} of ${results.length} file(s) scored against a Corel preview:` +
        ` mean ${mean.toFixed(2)} %, worst ${worst.file} ${worst.mean.toFixed(2)} %\n` +
        `${results.filter((row) => row.blank > 0).length} file(s) with a blank page,` +
        ` ${results.length - scoredRows.length} without any preview to compare against` +
        `${coarse.length > 0 ? `, ${coarse.length} page(s) marked ~ (thumbnail thinner than the drawing)` : ''}\n`,
    );
    const rest = scoredRows.filter((row) => row.coarse > 0);
    if (rest.length > 0) {
      // Still printed: these are the files a regression would show up in first.
      process.stdout.write(
        `  coarse thumbnails only: ${rest
          .map((row) => `${row.file.replace(/\.cdr$/, '')} ${row.mean.toFixed(1)}`)
          .join(', ')}\n`,
      );
    }
  }

  if (jsonPath) {
    await writeFile(jsonPath, `${JSON.stringify(results, null, 2)}\n`);
    process.stdout.write(`report: ${jsonPath}\n`);
  }
}

await main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
