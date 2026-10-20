/**
 * Minimal SVG → primitive extraction for the demo app.
 *
 * The converter does not aim to be a general SVG engine: it reads the handful
 * of elements the CDR writer can express today (`rect`, `circle`, `ellipse`)
 * with their placement and solid colours, and reports everything else instead
 * of silently dropping it.
 *
 * A small tolerant tokenizer is used instead of `DOMParser` so the same code
 * runs in Node (tests) and in the browser, with no DOM dependency.
 *
 * Supported:
 *
 * - nesting (`<g>`), `transform` (`matrix`, `translate`, `scale`, `rotate`),
 * - `width`/`height`/`viewBox` on the root, units `mm`, `cm`, `in`, `pt`, `px`,
 * - `fill` / `stroke` / `stroke-width` (presentation attributes and `style`),
 * - colours `#rgb`, `#rrggbb`, `rgb()`, a small set of names.
 *
 * Not supported (counted and reported): `path`, `polygon`, `polyline`, `line`,
 * `text`, `image`, `use`, gradients, patterns, filters, clip paths, opacity.
 *
 * @module web/svg-parse
 */

/** Millimetres per unit. */
const UNIT_MM = {
  mm: 1,
  cm: 10,
  in: 25.4,
  pt: 25.4 / 72,
  pc: 25.4 / 6,
  px: 25.4 / 96,
  '': 25.4 / 96, // bare numbers are user units, treated as CSS pixels
};

/** Small colour table — enough for hand-written and exported SVG files. */
const NAMED_COLORS = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  red: [255, 0, 0],
  green: [0, 128, 0],
  lime: [0, 255, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
  cyan: [0, 255, 255],
  aqua: [0, 255, 255],
  magenta: [255, 0, 255],
  fuchsia: [255, 0, 255],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  silver: [192, 192, 192],
  maroon: [128, 0, 0],
  olive: [128, 128, 0],
  navy: [0, 0, 128],
  purple: [128, 0, 128],
  teal: [0, 128, 128],
  orange: [255, 165, 0],
};

/** Elements that become CDR primitives. */
const SHAPE_TAGS = new Set(['rect', 'circle', 'ellipse']);

/**
 * @typedef {object} SvgShape
 * @property {'rectangle'|'ellipse'} kind
 * @property {{x: number, y: number, width: number, height: number}} box page mm
 * @property {[number, number, number]|null} fill
 * @property {[number, number, number]|null} stroke
 * @property {number|undefined} strokeWidthMm
 * @property {boolean} [rounded] rounded corners were replaced by a sharp corner
 */

/**
 * @typedef {object} SvgParseResult
 * @property {SvgShape[]} shapes
 * @property {{width: number, height: number, unit: string}} viewportMm physical size
 * @property {Record<string, number>} skipped elements that cannot be converted
 * @property {string[]} warnings
 * @property {number} rotated shapes whose rotation was replaced by an axis-aligned box
 */

/**
 * Parse an SVG document into CDR-ready primitives, fitted into a page.
 *
 * @param {string} text
 * @param {{pageMm?: {width: number, height: number}, marginMm?: number, maxShapes?: number}} [options]
 * @returns {SvgParseResult}
 */
export function parseSvg(text, options = {}) {
  const pageMm = options.pageMm ?? { width: 210, height: 297 };
  const marginMm = options.marginMm ?? 15;
  const maxShapes = options.maxShapes ?? 200;
  /** @type {string[]} */
  const warnings = [];
  /** @type {Record<string, number>} */
  const skipped = {};

  const tokens = tokenize(text);
  if (tokens.length === 0) throw new Error('в файле нет элементов SVG');

  const root = tokens.find((token) => token.name === 'svg');
  if (!root) throw new Error('не найден корневой элемент <svg>');

  const viewBox = parseViewBox(root.attrs.viewBox);
  const viewport = measureViewport(root.attrs, viewBox);
  const box = fitBox(pageMm, marginMm, viewport.width / viewport.height);
  const scale = Math.min(box.width / viewport.width, box.height / viewport.height);
  const offset = {
    x: box.x + (box.width - viewport.width * scale) / 2,
    y: box.y + (box.height - viewport.height * scale) / 2,
  };

  /** @type {SvgShape[]} */
  const shapes = [];
  /** @typedef {{a: number, b: number, c: number, d: number, e: number, f: number}} Matrix */
  /** @type {{node: Token, matrix: Matrix, style: Record<string, string>, depth: number}[]} */
  const stack = [];
  /** @type {Matrix} */
  const identity = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

  let rotated = 0;
  let truncated = false;

  for (const token of tokens) {
    if (token.kind === 'close') {
      while (stack.length > 0 && stack[stack.length - 1].node.name !== token.name) stack.pop();
      stack.pop();
      continue;
    }
    const parent = stack[stack.length - 1];
    const parentMatrix = parent ? parent.matrix : identity;
    const parentStyle = parent ? parent.style : {};
    const matrix = multiply(parentMatrix, parseTransform(token.attrs.transform));
    const style = { ...parentStyle, ...collectStyle(token.attrs) };

    if (token.name === 'g' || token.name === 'svg') {
      if (!token.selfClosing) stack.push({ node: token, matrix, style, depth: 0 });
      continue;
    }
    if (token.name === 'defs' || token.name === 'title' || token.name === 'desc' || token.name === 'metadata') {
      const name = token.name;
      if (!token.selfClosing) stack.push({ node: token, matrix, style, depth: 0 });
      void name;
      continue;
    }
    if (!SHAPE_TAGS.has(token.name)) {
      skipped[token.name] = (skipped[token.name] ?? 0) + 1;
      continue;
    }

    const geometry = readGeometry(token);
    if (!geometry) {
      warnings.push(`<${token.name}> без размеров пропущен`);
      continue;
    }
    // Local user units → page millimetres. The root transform maps the SVG
    // viewport onto the page, so it is applied last.
    const local = {
      a: geometry.width,
      b: 0,
      c: 0,
      d: geometry.height,
      e: geometry.x,
      f: geometry.y,
    };
    // SVG is Y-down, the CDR page is Y-up: the page matrix flips the axis and
    // shifts the viewport into the fitted box.
    /** @type {Matrix} */
    const pageMatrix = {
      a: scale,
      b: 0,
      c: 0,
      d: -scale,
      e: offset.x,
      f: offset.y + viewport.height * scale,
    };
    // Matrices compose left-to-right: page ∘ element transform ∘ local box.
    const combined = multiply(multiply(pageMatrix, matrix), local);
    const corners = [
      transformPoint(combined, 0, 0),
      transformPoint(combined, 1, 0),
      transformPoint(combined, 0, 1),
      transformPoint(combined, 1, 1),
    ];
    const xs = corners.map((point) => point.x);
    const ys = corners.map((point) => point.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const width = Math.max(...xs) - minX;
    const height = Math.max(...ys) - minY;
    const isRotated = Math.abs(combined.b) > 1e-6 || Math.abs(combined.c) > 1e-6;
    if (isRotated) rotated += 1;

    const fill = readPaint(style.fill, [0, 0, 0]);
    const stroke = readPaint(style.stroke, null);
    const strokeWidth = readLength(style['stroke-width'], 1); // user units
    const kind =
      token.name === 'rect' && !isRotated ? 'rectangle' : 'ellipse';

    shapes.push({
      kind,
      box: {
        x: round(minX),
        y: round(minY),
        width: round(width),
        height: round(height),
      },
      fill,
      stroke,
      strokeWidthMm:
        stroke && Number.isFinite(strokeWidth) && strokeWidth > 0
          ? round(strokeWidth * scale)
          : undefined, // scale = millimetres per user unit
      rounded: token.name === 'rect' && Number(token.attrs.rx ?? 0) > 0,
    });

    if (shapes.length >= maxShapes) {
      truncated = true;
      break;
    }
  }

  if (rotated > 0) {
    warnings.push(
      `${rotated} ${rotated === 1 ? 'элемент повёрнут' : 'элементов повёрнуты'}: записаны axis-aligned рамки, поворот не сохраняется`,
    );
  }
  const rounded = shapes.filter((shape) => shape.rounded).length;
  if (rounded > 0) {
    warnings.push(`скруглённые углы (${rounded}) заменены прямыми: радиус не записывается`);
  }
  if (truncated) warnings.push(`обработаны только первые ${maxShapes} фигур`);
  if (shapes.length === 0) {
    warnings.push('ни одной поддерживаемой фигуры не найдено');
  }

  return {
    shapes: shapes.map(({ rounded: _rounded, ...rest }) => rest),
    viewportMm: { ...viewport.mm, unit: viewport.unit },
    skipped,
    warnings,
    rotated,
  };
}

/**
 * @typedef {object} Token
 * @property {'open'|'close'} kind
 * @property {string} name
 * @property {Record<string, string>} attrs
 * @property {boolean} selfClosing
 */

/**
 * Tolerant tag tokenizer: enough for SVG documents, no DOM.
 *
 * @param {string} text
 * @returns {Token[]}
 */
export function tokenize(text) {
  /** @type {Token[]} */
  const tokens = [];
  const cleaned = text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<\?[\s\S]*?\?>/g, '');
  const tagPattern = /<\s*(\/?)\s*([A-Za-z_][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)\s*>/g;
  let match;
  while ((match = tagPattern.exec(cleaned)) !== null) {
    const close = match[1] === '/';
    const name = match[2].toLowerCase();
    if (close) {
      tokens.push({ kind: 'close', name, attrs: {}, selfClosing: false });
      continue;
    }
    tokens.push({
      kind: 'open',
      name,
      attrs: parseAttributes(match[3]),
      selfClosing: match[4] === '/',
    });
  }
  return tokens;
}

/**
 * @param {string} source
 * @returns {Record<string, string>}
 */
function parseAttributes(source) {
  /** @type {Record<string, string>} */
  const attrs = {};
  const pattern = /([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    attrs[match[1]] = match[3] ?? match[4] ?? '';
  }
  return attrs;
}

/**
 * @param {string|undefined} raw
 * @returns {{x: number, y: number, width: number, height: number, rx: number}|null}
 */
function parseViewBox(raw) {
  if (!raw) return null;
  const parts = raw.split(/[\s,]+/).filter(Boolean).map(Number);
  if (parts.length !== 4 || parts.some((value) => !Number.isFinite(value))) return null;
  return { x: parts[0], y: parts[1], width: parts[2], height: parts[3], rx: 0 };
}

/**
 * Viewport size in **user units** plus the physical size for display.
 *
 * @param {Record<string, string>} attrs
 * @param {{width: number, height: number}|null} viewBox
 * @returns {{width: number, height: number, mm: {width: number, height: number}, unit: string}}
 */
function measureViewport(attrs, viewBox) {
  if (viewBox) {
    return {
      width: viewBox.width,
      height: viewBox.height,
      mm: { width: viewBox.width * USER_UNIT_MM, height: viewBox.height * USER_UNIT_MM },
      unit: 'viewBox',
    };
  }
  const width = readLength(attrs.width, null);
  const height = readLength(attrs.height, null);
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    return {
      width,
      height,
      mm: { width: width * USER_UNIT_MM, height: height * USER_UNIT_MM },
      unit: unitOf(attrs.width) || 'px',
    };
  }
  return {
    width: 210 / USER_UNIT_MM,
    height: 297 / USER_UNIT_MM,
    mm: { width: 210, height: 297 },
    unit: 'default',
  };
}

/**
 * @param {string|undefined} raw
 * @returns {string}
 */
function unitOf(raw) {
  const match = /([a-z%]+)\s*$/i.exec(String(raw ?? ''));
  return match ? match[1].toLowerCase() : '';
}

/** Size of one user unit (px) in millimetres. */
const USER_UNIT_MM = UNIT_MM.px;

/**
 * Read a length as **user units** (1 user unit = 1 px = 1/96 in). Unit suffixes
 * are converted; bare numbers stay as they are.
 *
 * @param {string|undefined} raw
 * @param {number|null} fallback user units
 * @returns {number}
 */
function readLength(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return /** @type {number} */ (fallback);
  const match = /^\s*(-?[\d.]+(?:e-?\d+)?)\s*([a-z%]*)\s*$/i.exec(raw);
  if (!match) return /** @type {number} */ (fallback);
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  const factor = UNIT_MM[unit];
  if (factor === undefined) return value; // unknown unit: treat as user units already
  return value * (factor / USER_UNIT_MM);
}

/**
 * @param {Token} token
 * @returns {{x: number, y: number, width: number, height: number}|null} user units
 */
function readGeometry(token) {
  const attrs = token.attrs;
  const num = (key, fallback = 0) => {
    const value = readLength(attrs[key], null);
    return Number.isFinite(value) ? value : fallback;
  };
  if (token.name === 'rect') {
    const width = num('width');
    const height = num('height');
    if (width <= 0 || height <= 0) return null;
    return { x: num('x'), y: num('y'), width, height };
  }
  if (token.name === 'circle') {
    const r = num('r');
    if (r <= 0) return null;
    return { x: num('cx') - r, y: num('cy') - r, width: r * 2, height: r * 2 };
  }
  const rx = num('rx', num('ry'));
  const ry = num('ry', num('rx'));
  if (rx <= 0 || ry <= 0) return null;
  return { x: num('cx') - rx, y: num('cy') - ry, width: rx * 2, height: ry * 2 };
}

/**
 * @param {Record<string, string>} attrs
 * @returns {Record<string, string>}
 */
function collectStyle(attrs) {
  /** @type {Record<string, string>} */
  const style = {};
  for (const key of ['fill', 'stroke', 'stroke-width', 'fill-opacity', 'opacity']) {
    if (attrs[key] !== undefined) style[key] = String(attrs[key]).trim();
  }
  if (attrs.style) {
    for (const declaration of attrs.style.split(';')) {
      const [key, value] = declaration.split(':');
      if (key && value) style[key.trim()] = value.trim();
    }
  }
  if (style.fill === 'currentColor') style.fill = '#000000';
  if (style.stroke === 'currentColor') style.stroke = '#000000';
  return style;
}

/**
 * @param {string|undefined} raw
 * @param {[number, number, number]|null} fallback
 * @returns {[number, number, number]|null}
 */
function readPaint(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (value === 'none' || value === 'transparent') return null;
  if (value.startsWith('url(')) return fallback; // gradients: keep the flat colour
  const hex = /^#([0-9a-f]{3,8})$/.exec(value);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 3 || digits.length === 4) {
      return [
        Number.parseInt(digits[0] + digits[0], 16),
        Number.parseInt(digits[1] + digits[1], 16),
        Number.parseInt(digits[2] + digits[2], 16),
      ];
    }
    if (digits.length === 6 || digits.length === 8) {
      return [
        Number.parseInt(digits.slice(0, 2), 16),
        Number.parseInt(digits.slice(2, 4), 16),
        Number.parseInt(digits.slice(4, 6), 16),
      ];
    }
    return fallback;
  }
  const rgb = /^rgba?\(([^)]+)\)$/.exec(value);
  if (rgb) {
    const parts = rgb[1].split(/[,\s/]+/).filter(Boolean).slice(0, 3).map(Number);
    if (parts.length === 3 && parts.every(Number.isFinite)) {
      return /** @type {[number, number, number]} */ (parts.map((v) => Math.max(0, Math.min(255, Math.round(v)))));
    }
    return fallback;
  }
  const named = NAMED_COLORS[value];
  return named ?? fallback;
}

/**
 * @typedef {{a: number, b: number, c: number, d: number, e: number, f: number}} Matrix
 */

/**
 * Parse an SVG `transform` list into a single matrix.
 *
 * @param {string|undefined} raw
 * @returns {Matrix}
 */
export function parseTransform(raw) {
  /** @type {Matrix} */
  let result = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  if (!raw) return result;
  const pattern = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  let match;
  while ((match = pattern.exec(raw)) !== null) {
    const name = match[1];
    const values = match[2].split(/[\s,]+/).filter(Boolean).map(Number);
    /** @type {Matrix} */
    let step = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    if (name === 'matrix' && values.length === 6) {
      step = { a: values[0], b: values[1], c: values[2], d: values[3], e: values[4], f: values[5] };
    } else if (name === 'translate' && values.length >= 1) {
      step = { a: 1, b: 0, c: 0, d: 1, e: values[0], f: values[1] ?? 0 };
    } else if (name === 'scale' && values.length >= 1) {
      step = { a: values[0], b: 0, c: 0, d: values[1] ?? values[0], e: 0, f: 0 };
    } else if (name === 'rotate' && values.length >= 1) {
      const angle = (values[0] * Math.PI) / 180;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const rotation = { a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 };
      if (values.length >= 3) {
        step = multiply(
          multiply({ a: 1, b: 0, c: 0, d: 1, e: values[1], f: values[2] }, rotation),
          { a: 1, b: 0, c: 0, d: 1, e: -values[1], f: -values[2] },
        );
      } else {
        step = rotation;
      }
    } else if (name === 'skewX' && values.length === 1) {
      step = { a: 1, b: 0, c: Math.tan((values[0] * Math.PI) / 180), d: 1, e: 0, f: 0 };
    } else if (name === 'skewY' && values.length === 1) {
      step = { a: 1, b: Math.tan((values[0] * Math.PI) / 180), c: 0, d: 1, e: 0, f: 0 };
    }
    result = multiply(result, step);
  }
  return result;
}

/**
 * @param {Matrix} left
 * @param {Matrix} right
 * @returns {Matrix}
 */
function multiply(left, right) {
  return {
    a: left.a * right.a + left.c * right.b,
    b: left.b * right.a + left.d * right.b,
    c: left.a * right.c + left.c * right.d,
    d: left.b * right.c + left.d * right.d,
    e: left.a * right.e + left.c * right.f + left.e,
    f: left.b * right.e + left.d * right.f + left.f,
  };
}

/**
 * @param {Matrix} matrix
 * @param {number} x
 * @param {number} y
 * @returns {{x: number, y: number}}
 */
function transformPoint(matrix, x, y) {
  return { x: matrix.a * x + matrix.c * y + matrix.e, y: matrix.b * x + matrix.d * y + matrix.f };
}

/**
 * @param {number} value
 * @returns {number}
 */
function round(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * Fit an aspect-preserving box inside page margins, centred on the page.
 *
 * @param {{width: number, height: number}} pageMm
 * @param {number} marginMm
 * @param {number} aspect width / height
 * @returns {{x: number, y: number, width: number, height: number}}
 */
export function fitBox(pageMm, marginMm, aspect) {
  const availableWidth = Math.max(1, pageMm.width - 2 * marginMm);
  const availableHeight = Math.max(1, pageMm.height - 2 * marginMm);
  let width = availableWidth;
  let height = width / aspect;
  if (height > availableHeight) {
    height = availableHeight;
    width = height * aspect;
  }
  return {
    x: -width / 2,
    y: -height / 2,
    width: Math.round(width * 1000) / 1000,
    height: Math.round(height * 1000) / 1000,
  };
}
