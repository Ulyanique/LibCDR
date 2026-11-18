/**
 * Zero-dependency static server for the LibCDR web app.
 *
 * It exposes exactly three trees — the page itself, the library sources (the
 * browser imports `js/src/index.js` directly, no bundler) and the sample corpus —
 * plus a tiny JSON index of the demo files. Everything else is 404.
 *
 *   node web/server.js            # http://0.0.0.0:4173
 *   PORT=8080 node web/server.js
 */

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '..');
const PORT = Number(process.env.PORT ?? 4173);
const HOST = process.env.HOST ?? '0.0.0.0';

/** Directories that may be served, relative to the repository root. */
const ALLOWED_PREFIXES = ['web', 'js/src', 'samples'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.cdr': 'application/x-vnd.corel.zcf.draw.document+zip',
  '.md': 'text/markdown; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

/** Demo documents shown as chips in the converter. */
const DEMOS = [
  { file: 're02_rect.cdr', label: 'Прямоугольник', note: 'вектор, 1 объект' },
  { file: 'test.cdr', label: 'Смешанный документ', note: '6 объектов, текст, растр' },
  { file: 're09_text_cyrillic.cdr', label: 'Кириллица', note: 'текстовый объект' },
  { file: 're25_page2.cdr', label: 'Две страницы', note: 'многостраничный' },
  {
    file: 'Лист А4 210x297 вертикальный чёрный круг 100x100 мм в центре CMYK 0-0-0-100 версия файла 15.cdr',
    label: 'CorelDRAW X7',
    note: 'сжатый контейнер риффа',
  },
  { file: 'btm04_256x256_red24.cdr', label: 'Растр 256 × 256', note: 'Bitmaps.dat' },
];

/**
 * Resolve a URL path to a file inside an allowed tree.
 *
 * @param {string} urlPath
 * @returns {string|null}
 */
function resolveStatic(urlPath) {
  const decoded = decodeURIComponent(urlPath);
  if (decoded.includes('\0')) return null;
  const relative = normalize(decoded.replace(/^\/+/, ''));
  if (relative.startsWith('..') || relative.includes(`..${sep}`)) return null;
  const firstSegment = relative.split(sep)[0];
  const allowed = ALLOWED_PREFIXES.some(
    (prefix) => relative === prefix || relative.startsWith(`${prefix}${sep}`),
  );
  if (!allowed || !firstSegment) return null;
  const absolute = resolve(root, relative);
  if (absolute !== root && !absolute.startsWith(`${root}${sep}`)) return null;
  return absolute;
}

/**
 * @param {import('node:http').ServerResponse} response
 * @param {number} status
 * @param {string} body
 * @param {string} [type]
 */
function sendText(response, status, body, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(body);
}

/**
 * @returns {Promise<{file: string, label: string, note: string, size: number}[]>}
 */
async function samplesIndex() {
  const entries = [];
  for (const demo of DEMOS) {
    try {
      const info = await stat(join(root, 'samples', demo.file));
      entries.push({ ...demo, size: info.size });
    } catch {
      /* missing sample: skip */
    }
  }
  return entries;
}

export const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    let pathname = url.pathname;

    if (pathname === '/api/samples') {
      const demos = await samplesIndex();
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(JSON.stringify(demos));
      return;
    }

    if (pathname === '/') pathname = '/web/index.html';

    const file = resolveStatic(pathname);
    if (!file) {
      sendText(response, 404, 'Not found');
      return;
    }
    const info = await stat(file).catch(() => null);
    if (!info || !info.isFile()) {
      sendText(response, 404, 'Not found');
      return;
    }
    const body = await readFile(file);
    response.writeHead(200, {
      'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': body.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    response.end(body);
  } catch (error) {
    sendText(response, 500, `Server error: ${error instanceof Error ? error.message : 'unknown'}`);
  }
});

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  server.listen(PORT, HOST, () => {
    process.stdout.write(`LibCDR web app on http://${HOST}:${PORT}\n`);
  });
}
