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
 * - `<use>` references, including `<symbol viewBox>` scaling and nested groups,
 * - `width`/`height`/`viewBox` on the root, units `mm`, `cm`, `in`, `pt`, `px`,
 * - `rect` (including `rx`/`ry`), `circle`, `ellipse`,
 * - `path`, `polygon`, `polyline`, `line` — path data `M L H V C S Q T Z`
 *   plus elliptical arcs (`A`); curves and arcs are flattened to segments,
 * - rotation: the angle is kept and written as an object matrix,
 * - `fill` / `stroke` / `stroke-width` / `stroke-linecap` / `stroke-linejoin` /
 *   `stroke-miterlimit` (presentation attributes, `style` and `<style>` rules),
 * - colours `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`, a small
 *   set of names.
 *
 * Approximated, always with a warning: alpha is composited over the white page
 * (CDR's CMYK slots have no alpha), a gradient keeps the colour it shows in the
 * middle, a sheared shape becomes an exact contour, and a dashed stroke is
 * written solid.
 *
 * Not supported (counted and reported): `text`, `image`, gradients, patterns,
 * filters, clip paths and masks.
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

/** Elements that become closed primitives. */
const SHAPE_TAGS = new Set(['rect', 'circle', 'ellipse']);
/** Elements that become CDR path objects. */
const PATH_TAGS = new Set(['path', 'polygon', 'polyline', 'line']);

/**
 * @typedef {object} SvgShape
 * @property {'rectangle'|'ellipse'|'path'} kind
 * @property {{x: number, y: number, width: number, height: number}} box page mm,
 *   axis-aligned box of the **drawn** shape
 * @property {{width: number, height: number}} [size] untransformed size, mm
 * @property {number} [rotationDeg] counter-clockwise rotation in page space
 * @property {{x: number, y: number}[]} [points] absolute page mm, every
 *   subpath flattened into one list, `path` only
 * @property {{points: {x: number, y: number}[], closed: boolean}[]} [contours]
 *   subpaths of a `<path>` element; a hole is a subpath, not an object
 * @property {boolean} [closed] `path` only
 * @property {number} [cornerRadiusMm] `rect` only
 * @property {[number, number, number]|null} fill
 * @property {[number, number, number]|null} stroke
 * @property {number|undefined} strokeWidthMm
 * @property {number} [strokeCap] 0 butt, 1 round, 2 square
 * @property {number} [strokeJoin] 0 miter, 1 round, 2 bevel
 * @property {number} [miterLimit]
 * @property {boolean} [rounded] the rectangle has a corner radius
 * @property {{angleDeg: number, from: [number, number, number], to: [number, number, number]}}
 *   [fillGradient] two-stop linear gradient; `fill` then carries the mid colour
 */

/**
 * @typedef {object} SvgParseResult
 * @property {SvgShape[]} shapes
 * @property {{width: number, height: number, unit: string}} viewportMm physical size
 * @property {Record<string, number>} skipped elements that cannot be converted
 * @property {string[]} warnings
 * @property {number} rotated shapes that carry a rotation matrix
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

  const rawTokens = tokenize(text);
  if (rawTokens.length === 0) throw new Error('в файле нет элементов SVG');
  // `<use>` is how editors store repeated artwork (icon sprites, clones). The
  // reference is expanded into a `<g>` before the walk, so the rest of the
  // parser never needs to know that indirection exists.
  const tokens = expandUses(rawTokens);
  const gradients = readGradients(tokens);

  // Editors (Illustrator, Inkscape, Figma) rarely write presentation
  // attributes; they ship a `<style>` block with `.cls-1 { fill: … }`. Without
  // it every such shape would come out black and unfilled.
  const cssRules = parseStylesheet(text);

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

  // SVG is Y-down, the CDR page is Y-up: the page matrix flips the axis and
  // shifts the viewport into the fitted box.
  /** @type {{a: number, b: number, c: number, d: number, e: number, f: number}} */
  const pageMatrix = {
    a: scale,
    b: 0,
    c: 0,
    d: -scale,
    e: offset.x,
    f: offset.y + viewport.height * scale,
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
  let skewed = 0;
  let dashed = 0;
  let clipped = 0;
  let unresolvedUse = 0;
  let transparent = 0;
  let paintServers = 0;
  const gradientCounts = { carried: 0, trimmed: 0 };
  let hidden = 0;

  let defsDepth = 0;

  for (const token of tokens) {
    if (token.kind === 'close') {
      while (stack.length > 0 && stack[stack.length - 1].node.name !== token.name) stack.pop();
      stack.pop();
      if (token.name === 'defs') defsDepth = Math.max(0, defsDepth - 1);
      continue;
    }
    // `<defs>` holds paint servers and symbols: it is a library, not artwork,
    // so its children must not show up in the "skipped" histogram.
    if (defsDepth > 0) {
      if (token.name === 'defs' && !token.selfClosing) defsDepth += 1;
      if (!token.selfClosing) stack.push({ node: token, matrix: identity, style: {}, depth: 0 });
      continue;
    }
    const parent = stack[stack.length - 1];
    const parentMatrix = parent ? parent.matrix : identity;
    const parentStyle = parent ? parent.style : {};
    const matrix = multiply(parentMatrix, parseTransform(token.attrs.transform));
    const style = {
      ...parentStyle,
      ...cssStyleFor(cssRules, token),
      ...collectStyle(token.attrs),
    };
    if (style.display === 'none' || style.visibility === 'hidden') {
      hidden += 1;
      if (!token.selfClosing) stack.push({ node: token, matrix, style, depth: 0 });
      continue;
    }

    if (token.name === 'g' || token.name === 'svg') {
      if (!token.selfClosing) stack.push({ node: token, matrix, style, depth: 0 });
      continue;
    }
    if (token.name === 'defs') {
      if (!token.selfClosing) {
        defsDepth += 1;
        stack.push({ node: token, matrix, style, depth: 0 });
      }
      continue;
    }
    if (
      token.name === 'title' ||
      token.name === 'desc' ||
      token.name === 'metadata' ||
      token.name === 'style' ||
      token.name === 'script'
    ) {
      if (!token.selfClosing) stack.push({ node: token, matrix, style, depth: 0 });
      continue;
    }
    if (token.name === 'use') {
      // Only references that could not be resolved survive the expansion.
      unresolvedUse += 1;
      skipped[token.name] = (skipped[token.name] ?? 0) + 1;
      continue;
    }
    if (!SHAPE_TAGS.has(token.name) && !PATH_TAGS.has(token.name)) {
      skipped[token.name] = (skipped[token.name] ?? 0) + 1;
      continue;
    }

    const fillRef = gradientOf(style.fill, gradients);
    const fill = readPaintFrom(style.fill, gradients, [0, 0, 0]);
    const stroke = readPaintFrom(style.stroke, gradients, null);
    if (/url\(/.test(style.fill ?? '') || /url\(/.test(style.stroke ?? '')) paintServers += 1;

    // `oriented` maps user units straight onto the page: the root transform
    // (fit + Y flip) closes on the right, the element transform on the left.
    const oriented = multiply(pageMatrix, matrix);

    // `scale` maps user units to page millimetres; the element transform may
    // scale further, and `stroke-width` follows it (SVG scales strokes).
    const elementScale = Math.hypot(oriented.c, oriented.d) || scale;
    const strokeWidth = readLength(style['stroke-width'], 1); // user units
    const strokeWidthMm =
      stroke && Number.isFinite(strokeWidth) && strokeWidth > 0
        ? round(strokeWidth * elementScale)
        : undefined;
    // Alpha cannot be stored in the CMYK slots the templates carry, so a
    // translucent paint is composited over the white page instead: the colour
    // that reaches CorelDRAW is what the shape looks like in a browser.
    const groupOpacity = readAlpha(style.opacity, 1);
    const fillAlpha =
      fill === null ? 1 : groupOpacity * readAlpha(style['fill-opacity'], 1) * paintAlpha(style.fill);
    const strokeAlpha =
      stroke === null
        ? 1
        : groupOpacity * readAlpha(style['stroke-opacity'], 1) * paintAlpha(style.stroke);
    if (fillAlpha < 0.999 || strokeAlpha < 0.999) transparent += 1;
    if (style['clip-path'] || style.mask || style.filter) clipped += 1;
    const dashArray = String(style['stroke-dasharray'] ?? '').trim();
    if (stroke && dashArray && !/^(none|0)$/.test(dashArray)) dashed += 1;
    const common = {
      fill: flattenOverWhite(fill, fillAlpha),
      stroke: flattenOverWhite(stroke, strokeAlpha),
      strokeWidthMm,
      strokeCap: stroke ? capValue(style['stroke-linecap']) : undefined,
      strokeJoin: stroke ? joinValue(style['stroke-linejoin']) : undefined,
      miterLimit: stroke ? miterValue(style['stroke-miterlimit']) : undefined,
    };

    if (PATH_TAGS.has(token.name)) {
      const contours = readContours(token);
      if (!contours) {
        warnings.push(`<${token.name}> без данных о пути пропущен`);
        continue;
      }
      // All subpaths of one element stay in **one** object: a hole is a
      // reversed subpath, so splitting them would fill the hole solid.
      /** @type {{points: {x: number, y: number}[], closed: boolean}[]} */
      const kept = [];
      for (const contour of contours) {
        const points = contour.points.map(([x, y]) => transformPoint(oriented, x, y));
        if (points.length < 2) continue;
        kept.push({
          points: points.map((point) => ({ x: round(point.x), y: round(point.y) })),
          closed: contour.closed,
        });
      }
      const all = kept.flatMap((contour) => contour.points);
      const userBox = userBounds(contours);
      // A horizontal or vertical line has a zero-height (or zero-width) box,
      // which is exactly what Corel stores for a line object; only a point is
      // dropped.
      const box = all.length > 0 ? boxOf(all) : null;
      if (kept.length === 0 || !box || (box.width < 0.01 && box.height < 0.01)) {
        warnings.push(`<${token.name}> не дал ни одного контура`);
        continue;
      }
      shapes.push({
        kind: 'path',
        box: {
          x: round(box.x),
          y: round(box.y),
          width: round(box.width),
          height: round(box.height),
        },
        points: all,
        contours: kept,
        closed: kept.length === 1 ? kept[0].closed : kept.every((contour) => contour.closed),
        fillGradient: fillGradientOf(fillRef, userBox, oriented, gradientCounts),
        ...common,
      });
      if (shapes.length >= maxShapes) {
        truncated = true;
        break;
      }
      continue;
    }

    const geometry = readGeometry(token);
    if (!geometry) {
      warnings.push(`<${token.name}> без размеров пропущен`);
      continue;
    }

    const scaleX = Math.hypot(oriented.a, oriented.b);
    const scaleY = Math.hypot(oriented.c, oriented.d);
    const angle = Math.atan2(oriented.b, oriented.a);
    const isRotated = Math.abs(oriented.b) > 1e-9 * Math.max(1, scaleX);

    // Non-orthogonal axes cannot be a rotated rectangle or ellipse: a shear
    // turns the outline into a parallelogram / a tilted ellipse. Such a shape is
    // written as a contour instead, which the CDR object matrix expresses exactly.
    const dot = oriented.a * oriented.c + oriented.b * oriented.d;
    const sheared = Math.abs(dot) > 1e-6 * Math.max(1, scaleX * scaleY);
    if (sheared) {
      skewed += 1;
      const points = outlineOf(token, geometry).map(([x, y]) => {
        const point = transformPoint(oriented, x, y);
        return { x: round(point.x), y: round(point.y) };
      });
      const skewedBox = boxOf(points);
      shapes.push({
        kind: 'path',
        box: {
          x: round(skewedBox.x),
          y: round(skewedBox.y),
          width: round(skewedBox.width),
          height: round(skewedBox.height),
        },
        points,
        contours: [{ points, closed: true }],
        closed: true,
        ...common,
      });
      if (shapes.length >= maxShapes) {
        truncated = true;
        break;
      }
      continue;
    }

    if (isRotated) rotated += 1;
    const widthMm = geometry.width * scaleX;
    const heightMm = geometry.height * scaleY;
    const box =
      token.name === 'rect'
        ? boxOf(
            [
              [geometry.x, geometry.y],
              [geometry.x + geometry.width, geometry.y],
              [geometry.x + geometry.width, geometry.y + geometry.height],
              [geometry.x, geometry.y + geometry.height],
            ].map(([x, y]) => transformPoint(oriented, x, y)),
          )
        : ellipseBox(oriented, geometry);

    const rounded = token.name === 'rect' && readCornerRadius(token) > 0;
    shapes.push({
      kind: token.name === 'rect' ? 'rectangle' : 'ellipse',
      box: {
        x: round(box.x),
        y: round(box.y),
        width: round(box.width),
        height: round(box.height),
      },
      size: { width: round(widthMm), height: round(heightMm) },
      rotationDeg: isRotated ? round(angle * (180 / Math.PI)) : 0,
      // `scale` is millimetres per user unit on the page.
      cornerRadiusMm: rounded
        ? Math.min(readCornerRadius(token) * scale, Math.min(widthMm, heightMm) / 2)
        : undefined,
      fillGradient: fillGradientOf(
        fillRef,
        { width: geometry.width, height: geometry.height },
        oriented,
        gradientCounts,
      ),
      ...common,
      rounded,
    });

    if (shapes.length >= maxShapes) {
      truncated = true;
      break;
    }
  }

  if (rotated > 0) {
    warnings.push(
      `${rotated} ${rotated === 1 ? 'элемент повёрнут' : 'элементов повёрнуты'}: поворот записан матрицей объекта`,
    );
  }
  if (hidden > 0) {
    warnings.push(
      `скрытые элементы (${hidden}) пропущены: display:none / visibility:hidden не переносятся`,
    );
  }
  if (clipped > 0) {
    warnings.push(
      `обрезка/маска (${clipped}) не переносится: clip-path, mask и filter пропущены`,
    );
  }
  if (unresolvedUse > 0) {
    warnings.push(
      `<use> (${unresolvedUse}) не разрешён: ссылка не найдена в документе`,
    );
  }
  if (dashed > 0) {
    warnings.push(
      `пунктирная обводка (${dashed}) записана сплошной: шаблон CDR не хранит штриховку`,
    );
  }
  if (skewed > 0) {
    warnings.push(
      `${skewed} ${skewed === 1 ? 'скошенный элемент записан' : 'скошенных элементов записаны'} контуром: матрица CDR не хранит скос`,
    );
  }
  if (gradientCounts.carried > 0) {
    warnings.push(
      `фонтанная заливка (${gradientCounts.carried}): два крайних цвета и угол градиента`,
    );
  }
  if (gradientCounts.trimmed > 0) {
    warnings.push(
      `градиент (${gradientCounts.trimmed}) сведён к двум цветам: CDR-шаблон хранит две опорные точки`,
    );
  }
  const flatPaints = paintServers - gradientCounts.carried - gradientCounts.trimmed;
  if (flatPaints > 0) {
    warnings.push(
      `радиальный градиент/узор/градиентная обводка (${flatPaints}) заменены одним цветом — средним цветом градиента: шаблон хранит только линейную заливку`,
    );
  }
  if (transparent > 0) {
    warnings.push(
      `прозрачность (${transparent}) сведена к белому фону: альфа в CDR не записывается`,
    );
  }
  const rounded = shapes.filter((shape) => shape.rounded).length;
  if (rounded > 0) {
    warnings.push(`скруглённые углы (${rounded}) записаны радиусом в 1/10 000 мм`);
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
 * @typedef {object} CssRule
 * @property {string} selector raw selector text, e.g. `.cls-1`
 * @property {number} specificity
 * @property {Record<string, string>} declarations
 */

/**
 * Parse the `prop: value;` body of a CSS rule.
 *
 * @param {string} body
 * @returns {Record<string, string>}
 */
function parseDeclarations(body) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const declaration of body.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    const key = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).trim();
    if (key && value) out[key] = value;
  }
  return out;
}

/**
 * Read the simple rules of every `<style>` block.
 *
 * Only flat selectors are supported (`tag`, `.class`, `#id`, `tag.class`),
 * which is what the exporters emit; at-rules and descendant combinators are
 * ignored rather than misapplied.
 *
 * @param {string} text
 * @returns {CssRule[]}
 */
export function parseStylesheet(text) {
  /** @type {CssRule[]} */
  const rules = [];
  const blocks = text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi);
  for (const block of blocks) {
    const css = block[1].replace(/\/\*[\s\S]*?\*\//g, '');
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const declarations = parseDeclarations(rule[2]);
      if (Object.keys(declarations).length === 0) continue;
      for (const selector of rule[1].split(',')) {
        const clean = selector.trim();
        if (!clean || /[\s>+~*\[]/.test(clean)) continue; // combinators, universal, attributes
        const specificity =
          (clean.includes('#') ? 100 : 0) + (clean.includes('.') ? 10 : 0) + (clean.includes('#') || clean.includes('.') ? 0 : 1);
        rules.push({ selector: clean, specificity, declarations });
      }
    }
  }
  return rules;
}

/**
 * Declarations of every rule that matches an element, lowest priority first.
 *
 * @param {CssRule[]} rules
 * @param {Token} token
 * @returns {Record<string, string>}
 */
export function cssStyleFor(rules, token) {
  if (rules.length === 0) return {};
  const classes = new Set((token.attrs.class ?? '').split(/\s+/).filter(Boolean));
  const id = token.attrs.id ?? '';
  /** @type {{specificity: number, declarations: Record<string, string>, order: number}[]} */
  const matches = [];
  rules.forEach((rule, order) => {
    const selector = rule.selector;
    const tag = /^[a-zA-Z]/.test(selector) ? /^[a-zA-Z][\w-]*/.exec(selector)[0] : '';
    const ruleClass = [...selector.matchAll(/\.([\w-]+)/g)].map((match) => match[1]);
    const ruleId = [...selector.matchAll(/#([\w-]+)/g)].map((match) => match[1]);
    if (tag && tag !== token.name) return;
    if (ruleClass.some((name) => !classes.has(name))) return;
    if (ruleId.some((name) => name !== id)) return;
    matches.push({ specificity: rule.specificity, declarations: rule.declarations, order });
  });
  matches.sort((a, b) => a.specificity - b.specificity || a.order - b.order);
  /** @type {Record<string, string>} */
  const style = {};
  for (const match of matches) Object.assign(style, match.declarations);
  return style;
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
 * Axis-aligned box of a list of page points.
 *
 * @param {{x: number, y: number}[]} points
 * @returns {{x: number, y: number, width: number, height: number}}
 */
function boxOf(points) {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/**
 * Box of a (possibly rotated) ellipse. Rotating the bounding rectangle would
 * overstate the ellipse, so the half extents are computed analytically.
 *
 * @param {{a: number, b: number, c: number, d: number, e: number, f: number}} matrix
 * @param {{x: number, y: number, width: number, height: number}} geometry
 * @returns {{x: number, y: number, width: number, height: number}}
 */
function ellipseBox(matrix, geometry) {
  const rx = geometry.width / 2;
  const ry = geometry.height / 2;
  const center = transformPoint(matrix, geometry.x + rx, geometry.y + ry);
  const halfX = Math.hypot(matrix.a * rx, matrix.c * ry);
  const halfY = Math.hypot(matrix.b * rx, matrix.d * ry);
  return { x: center.x - halfX, y: center.y - halfY, width: halfX * 2, height: halfY * 2 };
}

/**
 * Corner radius of a `<rect>`, in user units.
 *
 * @param {Token} token
 * @returns {number}
 */
function readCornerRadius(token) {
  const rx = readLength(token.attrs.rx, 0);
  if (Number.isFinite(rx) && rx > 0) return rx;
  const ry = readLength(token.attrs.ry, 0);
  return Number.isFinite(ry) && ry > 0 ? ry : 0;
}

/**
 * Contours of a path-like element, in user units.
 *
 * @typedef {{points: [number, number][], closed: boolean}} Contour
 * @param {Token} token
 * @returns {Contour[]|null} `null` when the element carries no usable data
 */
function readContours(token) {
  if (token.name === 'path') return parsePathData(token.attrs.d ?? '');
  if (token.name === 'line') {
    const num = (key) => readLength(token.attrs[key], 0);
    return [
      {
        points: [
          [num('x1'), num('y1')],
          [num('x2'), num('y2')],
        ],
        closed: false,
      },
    ];
  }
  const values = (token.attrs.points ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number)
    .filter((value) => Number.isFinite(value));
  if (values.length < 4) return null;
  /** @type {[number, number][]} */
  const points = [];
  for (let i = 0; i + 1 < values.length; i += 2) points.push([values[i], values[i + 1]]);
  return [{ points, closed: token.name === 'polygon' }];
}

/**
 * Parse SVG path data into straight-line contours.
 *
 * `M/m L/l H/h V/v C/c S/s Q/q T/t Z/z` are supported; cubic and quadratic
 * segments are flattened to lines within a fraction of a millimetre, which is
 * the only geometry the CDR writer currently emits. Arcs (`A`) are flattened
 * directly from their centre parameterisation.
 *
 * @param {string} d
 * @returns {Contour[]|null}
 */
export function parsePathData(d) {
  const parts = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
  if (!parts || parts.length === 0) return null;

  /** @type {Contour[]} */
  const contours = [];
  /** @type {[number, number][]} */
  let current = [];
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let command = '';
  let index = 0;
  let lastCubic = null;
  let lastQuad = null;
  const tolerance = 0.05; // user units; the page scale is applied later

  const flush = (closed = false) => {
    if (current.length >= 2) contours.push({ points: current, closed });
    current = [];
  };
  const next = () => Number(parts[index++]);

  while (index < parts.length) {
    const token = parts[index];
    if (/^[a-zA-Z]$/.test(token)) {
      command = token;
      index += 1;
      if (command === 'Z' || command === 'z') {
        flush(true);
        x = startX;
        y = startY;
        lastCubic = null;
        lastQuad = null;
        continue;
      }
    } else if (command === '') {
      return null;
    }
    const relative = command === command.toLowerCase();
    const baseX = relative ? x : 0;
    const baseY = relative ? y : 0;
    const upper = command.toUpperCase();

    if (upper === 'M') {
      const nx = next() + baseX;
      const ny = next() + baseY;
      flush();
      x = nx;
      y = ny;
      startX = nx;
      startY = ny;
      current.push([x, y]);
      command = relative ? 'l' : 'L';
      lastCubic = null;
      lastQuad = null;
    } else if (upper === 'L') {
      x = next() + baseX;
      y = next() + baseY;
      current.push([x, y]);
      lastCubic = null;
      lastQuad = null;
    } else if (upper === 'H') {
      x = next() + baseX;
      current.push([x, y]);
      lastCubic = null;
      lastQuad = null;
    } else if (upper === 'V') {
      y = next() + baseY;
      current.push([x, y]);
      lastCubic = null;
      lastQuad = null;
    } else if (upper === 'C' || upper === 'S') {
      let c1x;
      let c1y;
      if (upper === 'C') {
        c1x = next() + baseX;
        c1y = next() + baseY;
      } else {
        c1x = lastCubic ? 2 * x - lastCubic[0] : x;
        c1y = lastCubic ? 2 * y - lastCubic[1] : y;
      }
      const c2x = next() + baseX;
      const c2y = next() + baseY;
      const ex = next() + baseX;
      const ey = next() + baseY;
      flattenCubic(
        [
          [x, y],
          [c1x, c1y],
          [c2x, c2y],
          [ex, ey],
        ],
        current,
        tolerance,
      );
      lastCubic = [c2x, c2y];
      lastQuad = null;
      x = ex;
      y = ey;
    } else if (upper === 'Q' || upper === 'T') {
      let qx;
      let qy;
      if (upper === 'Q') {
        qx = next() + baseX;
        qy = next() + baseY;
      } else {
        qx = lastQuad ? 2 * x - lastQuad[0] : x;
        qy = lastQuad ? 2 * y - lastQuad[1] : y;
      }
      const ex = next() + baseX;
      const ey = next() + baseY;
      flattenCubic(
        [
          [x, y],
          [x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y)],
          [ex + (2 / 3) * (qx - ex), ey + (2 / 3) * (qy - ey)],
          [ex, ey],
        ],
        current,
        tolerance,
      );
      lastQuad = [qx, qy];
      lastCubic = null;
      x = ex;
      y = ey;
    } else if (upper === 'A') {
      const rx = Math.abs(next());
      const ry = Math.abs(next());
      const rotation = next();
      const largeArc = next() !== 0;
      const sweep = next() !== 0;
      const ex = next() + baseX;
      const ey = next() + baseY;
      flattenArc(x, y, rx, ry, rotation, largeArc, sweep, ex, ey, current, tolerance);
      x = ex;
      y = ey;
      lastCubic = null;
      lastQuad = null;
    } else {
      return null; // unknown command: refuse the whole element
    }
  }
  flush();
  return contours.length > 0 ? contours : null;
}

/**
 * Flatten a cubic Bézier with recursive subdivision.
 *
 * @param {[number, number][]} points `[p0, c1, c2, p3]`
 * @param {[number, number][]} out destination, the start point is not added
 * @param {number} tolerance maximum deviation, user units
 * @param {number} [depth]
 */
function flattenCubic(points, out, tolerance, depth = 0) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = points;
  const dx = x3 - x0;
  const dy = y3 - y0;
  const d1 = Math.abs((x1 - x3) * dy - (y1 - y3) * dx);
  const d2 = Math.abs((x2 - x3) * dy - (y2 - y3) * dx);
  const length = Math.hypot(dx, dy) || 1;
  if (depth >= 12 || (d1 + d2) / length <= tolerance) {
    out.push([x3, y3]);
    return;
  }
  /**
   * @param {[number, number]} a
   * @param {[number, number]} b
   * @returns {[number, number]}
   */
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const p01 = mid(points[0], points[1]);
  const p12 = mid(points[1], points[2]);
  const p23 = mid(points[2], points[3]);
  const p012 = mid(p01, p12);
  const p123 = mid(p12, p23);
  const p0123 = mid(p012, p123);
  flattenCubic([points[0], p01, p012, p0123], out, tolerance, depth + 1);
  flattenCubic([p0123, p123, p23, points[3]], out, tolerance, depth + 1);
}

/**
 * Flatten an SVG elliptical arc using its centre parameterisation.
 *
 * @param {number} x1
 * @param {number} y1
 * @param {number} rx
 * @param {number} ry
 * @param {number} rotationDeg
 * @param {boolean} largeArc
 * @param {boolean} sweep
 * @param {number} x2
 * @param {number} y2
 * @param {[number, number][]} out
 * @param {number} tolerance
 */
function flattenArc(x1, y1, rx, ry, rotationDeg, largeArc, sweep, x2, y2, out, tolerance) {
  if (rx === 0 || ry === 0) {
    out.push([x2, y2]);
    return;
  }
  const phi = (rotationDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cosPhi * dx + sinPhi * dy;
  const y1p = -sinPhi * dx + cosPhi * dy;
  let radiusX = Math.abs(rx);
  let radiusY = Math.abs(ry);
  const lambda = (x1p * x1p) / (radiusX * radiusX) + (y1p * y1p) / (radiusY * radiusY);
  if (lambda > 1) {
    const factor = Math.sqrt(lambda);
    radiusX *= factor;
    radiusY *= factor;
  }
  const sign = largeArc === sweep ? -1 : 1;
  const numerator =
    radiusX * radiusX * radiusY * radiusY -
    radiusX * radiusX * y1p * y1p -
    radiusY * radiusY * x1p * x1p;
  const denominator = radiusX * radiusX * y1p * y1p + radiusY * radiusY * x1p * x1p;
  const coefficient = sign * Math.sqrt(Math.max(0, numerator / denominator));
  const cxp = (coefficient * radiusX * y1p) / radiusY;
  const cyp = (-coefficient * radiusY * x1p) / radiusX;
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;
  const angle = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const value = Math.acos(Math.max(-1, Math.min(1, dot / (len || 1))));
    return ux * vy - uy * vx < 0 ? -value : value;
  };
  const startAngle = angle(1, 0, (x1p - cxp) / radiusX, (y1p - cyp) / radiusY);
  let delta = angle(
    (x1p - cxp) / radiusX,
    (y1p - cyp) / radiusY,
    (-x1p - cxp) / radiusX,
    (-y1p - cyp) / radiusY,
  );
  if (!sweep && delta > 0) delta -= Math.PI * 2;
  if (sweep && delta < 0) delta += Math.PI * 2;
  const radius = Math.max(radiusX, radiusY);
  const step = Math.max(0.05, Math.min(0.5, Math.acos(Math.max(-1, 1 - tolerance / Math.max(radius, 1))) || 0.2));
  const count = Math.max(2, Math.ceil(Math.abs(delta) / step));
  for (let i = 1; i <= count; i += 1) {
    const theta = startAngle + (delta * i) / count;
    const px = cx + radiusX * Math.cos(theta) * cosPhi - radiusY * Math.sin(theta) * sinPhi;
    const py = cy + radiusX * Math.cos(theta) * sinPhi + radiusY * Math.sin(theta) * cosPhi;
    out.push([px, py]);
  }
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
 * @typedef {object} Gradient
 * @property {GradientStop[]} stops
 * @property {'linear'|'radial'} type
 * @property {'user'|'bbox'} units
 * @property {number} x1
 * @property {number} y1
 * @property {number} x2
 * @property {number} y2
 * @property {string} transform `gradientTransform`, applied before the matrix
 */

/**
 * @typedef {object} GradientStop
 * @property {number} offset 0..1
 * @property {[number, number, number]} rgb
 * @property {number} alpha
 */

/**
 * Extents of contour points in user units (before the element transform).
 *
 * @param {Contour[]} contours
 * @returns {{width: number, height: number}}
 */
function userBounds(contours) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const contour of contours) {
    for (const [x, y] of contour.points) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (!Number.isFinite(minX)) return { width: 0, height: 0 };
  return { width: maxX - minX, height: maxY - minY };
}

/**
 * Gradient for one element, with the counters the summary needs.
 *
 * @param {Gradient|null} gradient
 * @param {{width: number, height: number}} size user units
 * @param {Matrix} matrix
 * @param {{carried: number, trimmed: number}} counts
 * @returns {{angleDeg: number, from: [number, number, number], to: [number, number, number]}|undefined}
 */
function fillGradientOf(gradient, size, matrix, counts) {
  if (!gradient) return undefined;
  const spec = gradientSpec(gradient, size, matrix);
  if (!spec) return undefined;
  if (spec.stops > 2) counts.trimmed += 1;
  else counts.carried += 1;
  return { angleDeg: spec.angleDeg, from: spec.from, to: spec.to };
}

/**
 * Collect `<linearGradient>` / `<radialGradient>` definitions by id.
 *
 * A gradient without its own `<stop>` children inherits them through `href`
 * (Illustrator and Figma both emit that pattern), so the table is resolved
 * afterwards with a depth limit instead of during the scan.
 *
 * @param {Token[]} tokens
 * @returns {Map<string, Gradient>}
 */
function readGradients(tokens) {
  /** @type {Map<string, Gradient & {href: string}>} */
  const raw = new Map();
  /** @type {number[]} */
  const stack = [];
  const empty = () => ({
    stops: [],
    href: '',
    type: /** @type {'linear'|'radial'} */ ('linear'),
    units: /** @type {'user'|'bbox'} */ ('bbox'),
    x1: 0,
    y1: 0,
    x2: 1,
    y2: 0,
    transform: '',
  });
  const fraction = (value, fallback) => {
    if (value === undefined || value === '') return fallback;
    const text = String(value).trim();
    const percent = /%$/.test(text);
    const number = Number.parseFloat(text);
    if (!Number.isFinite(number)) return fallback;
    return percent ? number / 100 : number;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind === 'close') {
      stack.pop();
      continue;
    }
    if (token.name === 'stop') {
      const owner = stack[stack.length - 1];
      if (owner === undefined) continue;
      const gradient = tokens[owner];
      if (!gradient.attrs.id) continue;
      const entry = raw.get(gradient.attrs.id) ?? empty();
      const attrs = { ...token.attrs };
      const style = typeof attrs.style === 'string' ? parseDeclarations(attrs.style) : {};
      const colour = attrs['stop-color'] ?? style['stop-color'];
      const opacity = attrs['stop-opacity'] ?? style['stop-opacity'];
      const rgb = readPaint(colour, [0, 0, 0]) ?? [0, 0, 0];
      const offsetRaw = String(attrs.offset ?? '0').trim();
      const offset = /%$/.test(offsetRaw)
        ? Number.parseFloat(offsetRaw) / 100
        : Number.parseFloat(offsetRaw);
      entry.stops.push({
        offset: Number.isFinite(offset) ? Math.max(0, Math.min(1, offset)) : 0,
        rgb,
        alpha: readAlpha(opacity, 1),
      });
      raw.set(gradient.attrs.id, entry);
      continue;
    }
    if (token.name === 'lineargradient' || token.name === 'radialgradient') {
      const id = token.attrs.id;
      const href = (token.attrs.href ?? token.attrs['xlink:href'] ?? '').trim();
      if (id) {
        const entry = raw.get(id) ?? empty();
        if (href.startsWith('#')) entry.href = href.slice(1);
        entry.type = token.name === 'radialgradient' ? 'radial' : 'linear';
        entry.units = token.attrs.gradientUnits === 'userSpaceOnUse' ? 'user' : 'bbox';
        const transform = /** @type {string|undefined} */ (token.attrs.gradientTransform);
    if (typeof transform === 'string' && transform.trim() !== '') entry.transform = transform;
    if (entry.type === 'linear') {
          entry.x1 = fraction(token.attrs.x1, entry.x1);
          entry.y1 = fraction(token.attrs.y1, entry.y1);
          entry.x2 = fraction(token.attrs.x2, entry.x2);
          entry.y2 = fraction(token.attrs.y2, entry.y2);
        }
        raw.set(id, entry);
        if (!token.selfClosing) stack.push(i);
      }
    }
  }

  /** @type {Map<string, Gradient>} */
  const resolved = new Map();
  /**
   * @param {string} id
   * @param {number} depth
   * @returns {Gradient|null}
   */
  const resolve = (id, depth) => {
    if (resolved.has(id)) return resolved.get(id) ?? null;
    const entry = raw.get(id);
    if (!entry || depth > 8) return null;
    const inherited = entry.stops.length === 0 && entry.href ? resolve(entry.href, depth + 1) : null;
    const gradient = {
      stops: entry.stops.length > 0 ? entry.stops : (inherited?.stops ?? []),
      type: entry.type,
      units: entry.units,
      x1: entry.x1,
      y1: entry.y1,
      x2: entry.x2,
      y2: entry.y2,
      transform: entry.transform,
    };
    resolved.set(id, gradient);
    return gradient;
  };
  for (const id of raw.keys()) resolve(id, 0);
  return resolved;
}

/**
 * Paint that may reference a gradient: `url(#id)` resolves to the colour the
 * gradient shows at its midpoint, because a flat CMYK fill is all the template
 * can store.
 *
 * @param {string|undefined} raw
 * @param {Map<string, Gradient>} gradients
 * @param {[number, number, number]|null} fallback
 * @returns {[number, number, number]|null}
 */
function readPaintFrom(raw, gradients, fallback) {
  if (raw === undefined) return fallback;
  const value = String(raw).trim();
  const gradient = gradientOf(value, gradients);
  if (gradient) {
    const colour = gradientColorAt(gradient.stops, 0.5);
    return colour ?? readPaint(value, fallback);
  }
  return readPaint(value, fallback);
}

/**
 * Gradient referenced by a `url(#id)` paint.
 *
 * @param {string|undefined} raw
 * @param {Map<string, Gradient>} gradients
 * @returns {Gradient|null}
 */
function gradientOf(raw, gradients) {
  if (raw === undefined) return null;
  const reference = /^url\(\s*#([^)\s]+)\s*\)$/i.exec(String(raw).trim());
  return reference ? gradients.get(reference[1]) ?? null : null;
}

/**
 * Describe a linear gradient as the two-stop fountain fill a CDR object holds.
 *
 * The angle is the direction of the colour ramp in page space, in degrees
 * counter-clockwise from +X — the convention verified against
 * `samples/test.cdr` (Corel's 306.41° renders as a ramp towards the lower
 * right). Radial gradients have no such description here and stay flat.
 *
 * @param {Gradient} gradient
 * @param {{width: number, height: number}} size element size in user units
 * @param {Matrix} matrix element matrix (user → page, already Y-flipped)
 * @returns {{angleDeg: number, stops: number, from: [number, number, number], to: [number, number, number]}|null}
 */
function gradientSpec(gradient, size, matrix) {
  if (gradient.type !== 'linear' || gradient.stops.length < 2) return null;
  const width = size.width || 1;
  const height = size.height || 1;
  const dx =
    gradient.units === 'user'
      ? gradient.x2 - gradient.x1
      : (gradient.x2 - gradient.x1) * width;
  const dy =
    gradient.units === 'user'
      ? gradient.y2 - gradient.y1
      : (gradient.y2 - gradient.y1) * height;
  // `gradientTransform` rotates/skews the ramp inside the element; it is part
  // of the gradient definition, so it applies before the element matrix.
  // The ramp lives in gradient space, `gradientTransform` maps it into the
  // element's user space, and the element matrix maps that onto the page:
  // page = matrix · gradientTransform.
  const local = gradient.transform ? multiply(matrix, parseTransform(gradient.transform)) : matrix;
  const vx = local.a * dx + local.c * dy;
  const vy = local.b * dx + local.d * dy;
  if (Math.hypot(vx, vy) < 1e-9) return null;
  const angle = (Math.atan2(vy, vx) * 180) / Math.PI;
  const from = gradientColorAt(gradient.stops, 0);
  const to = gradientColorAt(gradient.stops, 1);
  if (!from || !to) return null;
  return {
    angleDeg: Math.round((((angle % 360) + 360) % 360) * 1000) / 1000,
    stops: gradient.stops.length,
    from,
    to,
  };
}

/**
 * Colour of a gradient at `position` (0..1), interpolated between stops.
 *
 * @param {GradientStop[]} stops
 * @param {number} position
 * @returns {[number, number, number]|null}
 */
function gradientColorAt(stops, position) {
  if (stops.length === 0) return null;
  const sorted = [...stops].sort((a, b) => a.offset - b.offset);
  // A translucent stop shows the page through it, so flatten each stop first.
  const flat = (stop) => stop.rgb.map((channel) => channel * stop.alpha + 255 * (1 - stop.alpha));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (position <= first.offset) return toRgb(flat(first));
  if (position >= last.offset) return toRgb(flat(last));
  for (let i = 1; i < sorted.length; i += 1) {
    const before = sorted[i - 1];
    const after = sorted[i];
    if (position > after.offset) continue;
    const span = after.offset - before.offset || 1;
    const t = (position - before.offset) / span;
    const left = flat(before);
    const right = flat(after);
    return toRgb(left.map((channel, index) => channel + (right[index] - channel) * t));
  }
  return toRgb(flat(last));
}

/**
 * @param {number[]} channels
 * @returns {[number, number, number]}
 */
function toRgb(channels) {
  const [r, g, b] = channels.map((value) => Math.max(0, Math.min(255, Math.round(value))));
  return [r, g, b];
}

/**
 * Expand every `<use>` into the element it references.
 *
 * The resolver keeps a token index (`id` → matching open/close pair), wraps the
 * referenced subtree in a `<g>` that carries the `x`/`y` offset and the
 * reference's own `transform`, and copies the `<use>` attributes onto that
 * group so inherited styles still cascade. Cycles are cut at depth 16.
 *
 * @param {Token[]} tokens
 * @returns {Token[]}
 */
function expandUses(tokens) {
  /** @type {Map<string, {start: number, end: number}>} */
  const ids = new Map();
  /** @type {number[]} */
  const stack = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.kind === 'close') {
      const start = stack.pop();
      if (start !== undefined) {
        const open = tokens[start];
        const id = open.attrs.id;
        if (id && !ids.has(id)) ids.set(id, { start, end: i });
      }
      continue;
    }
    if (token.selfClosing) {
      const id = token.attrs.id;
      if (id && !ids.has(id)) ids.set(id, { start: i, end: i });
      continue;
    }
    stack.push(i);
  }
  if (!tokens.some((token) => token.name === 'use')) return tokens;

  /**
   * @param {number} from
   * @param {number} to exclusive
   * @param {Set<string>} active
   * @param {number} depth
   * @returns {Token[]}
   */
  const expand = (from, to, active, depth) => {
    /** @type {Token[]} */
    const out = [];
    for (let i = from; i < to; i += 1) {
      const token = tokens[i];
      if (token.name !== 'use' || token.kind === 'close') {
        out.push(token);
        continue;
      }
      const reference = (token.attrs.href ?? token.attrs['xlink:href'] ?? '').trim();
      const id = reference.startsWith('#') ? reference.slice(1) : '';
      const target = id ? ids.get(id) : undefined;
      if (!target || active.has(id) || depth >= 16) {
        out.push(token); // left for the walk, which reports it as unresolved
        continue;
      }
      const use = token.attrs;
      const x = readLength(use.x, 0);
      const y = readLength(use.y, 0);
      const translate = [x, y].some((value) => Number.isFinite(value) && value !== 0)
        ? `translate(${Number.isFinite(x) ? x : 0} ${Number.isFinite(y) ? y : 0})`
        : '';
      // `<use width height>` on a `<symbol viewBox>` scales the artwork.
      let symbolic = '';
      const targetToken = tokens[target.start];
      if (targetToken.name === 'symbol' && targetToken.attrs.viewBox) {
        const viewBox = parseViewBox(targetToken.attrs.viewBox);
        const width = readLength(use.width, NaN);
        const height = readLength(use.height, NaN);
        if (viewBox && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
          const scaleX = width / viewBox.width;
          const scaleY = height / viewBox.height;
          symbolic = `scale(${scaleX} ${scaleY})`;
        }
      }
      const transform = [use.transform, symbolic, translate].filter(Boolean).join(' ');
      /** @type {Record<string, string>} */
      const attrs = { ...use };
      delete attrs.href;
      delete attrs['xlink:href'];
      delete attrs.x;
      delete attrs.y;
      delete attrs.width;
      delete attrs.height;
      delete attrs.id;
      delete attrs.transform;
      if (transform) attrs.transform = transform;

      const inner = expand(target.start + 1, target.end, new Set([...active, id]), depth + 1);
      out.push({ kind: 'open', name: 'g', attrs, selfClosing: false });
      out.push(...inner);
      out.push({ kind: 'close', name: 'g', attrs: {}, selfClosing: false });
    }
    return out;
  };

  return expand(0, tokens.length, new Set(), 0);
}

/**
 * Outline of a rectangle or ellipse as a closed polygon in user units.
 *
 * Used when the element transform shears the shape: a CDR rectangle holds only
 * a rotation and a scale, so the exact outline has to travel as a path.
 *
 * @param {Token} token
 * @param {{x: number, y: number, width: number, height: number}} geometry
 * @returns {[number, number][]}
 */
function outlineOf(token, geometry) {
  const { x, y, width, height } = geometry;
  if (token.name !== 'rect') {
    const rx = width / 2;
    const ry = height / 2;
    const cx = x + rx;
    const cy = y + ry;
    const steps = 64;
    /** @type {[number, number][]} */
    const points = [];
    for (let i = 0; i < steps; i += 1) {
      const angle = (2 * Math.PI * i) / steps;
      points.push([cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)]);
    }
    return points;
  }
  const radius = Math.min(readCornerRadius(token), width / 2, height / 2);
  if (!(radius > 0)) {
    return [
      [x, y],
      [x + width, y],
      [x + width, y + height],
      [x, y + height],
    ];
  }
  /** @type {[number, number][]} */
  const points = [];
  const steps = 8;
  const arc = (cx, cy, from) => {
    for (let i = 1; i <= steps; i += 1) {
      const angle = from + (Math.PI / 2) * (i / steps);
      points.push([cx + radius * Math.cos(angle), cy + radius * Math.sin(angle)]);
    }
  };
  points.push([x + radius, y]);
  points.push([x + width - radius, y]);
  arc(x + width - radius, y + radius, -Math.PI / 2);
  points.push([x + width, y + height - radius]);
  arc(x + width - radius, y + height - radius, 0);
  points.push([x + radius, y + height]);
  arc(x + radius, y + height - radius, Math.PI / 2);
  points.push([x, y + radius]);
  arc(x + radius, y + radius, Math.PI);
  return points;
}

/**
 * @param {Record<string, string>} attrs
 * @returns {Record<string, string>}
 */
function collectStyle(attrs) {
  /** @type {Record<string, string>} */
  const style = {};
  for (const key of [
    'fill',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'stroke-miterlimit',
    'stroke-dasharray',
    'clip-path',
    'mask',
    'filter',
    'fill-opacity',
    'stroke-opacity',
    'opacity',
    'display',
    'visibility',
  ]) {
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
 * Opacity-like CSS value to a 0..1 factor. Percentages are accepted because SVG
 * attributes allow them; anything unparsable falls back to `fallback`.
 *
 * @param {string|undefined} raw
 * @param {number} fallback
 * @returns {number}
 */
function readAlpha(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const text = String(raw).trim();
  const percent = /^([\d.]+)%$/.exec(text);
  const value = Number.parseFloat(percent ? percent[1] : text);
  if (!Number.isFinite(value)) return fallback;
  const scaled = percent ? value / 100 : value;
  return Math.max(0, Math.min(1, scaled));
}

/**
 * `stroke-linecap` → Corel's outline cap enum (0 butt, 1 round, 2 square).
 *
 * @param {string|undefined} raw
 * @returns {number|undefined}
 */
function capValue(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'round') return 1;
  if (value === 'square') return 2;
  return value === 'butt' ? 0 : undefined;
}

/**
 * `stroke-linejoin` → Corel's outline join enum (0 miter, 1 round, 2 bevel).
 *
 * @param {string|undefined} raw
 * @returns {number|undefined}
 */
function joinValue(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'round') return 1;
  if (value === 'bevel') return 2;
  return value === 'miter' ? 0 : undefined;
}

/**
 * `stroke-miterlimit` as a number; SVG's default is 4.
 *
 * @param {string|undefined} raw
 * @returns {number|undefined}
 */
function miterValue(raw) {
  if (raw === undefined || raw === '') return undefined;
  const value = Number.parseFloat(String(raw));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Alpha carried by the paint itself: `#rgba`, `#rrggbbaa` and the fourth
 * component of `rgba(...)`. `readPaint()` keeps only the RGB channels, so the
 * shape would otherwise turn opaque.
 *
 * @param {string|undefined} raw
 * @returns {number}
 */
function paintAlpha(raw) {
  if (raw === undefined || raw === null) return 1;
  const value = String(raw).trim().toLowerCase();
  const hex = /^#([0-9a-f]{3,8})$/.exec(value);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 4) return Number.parseInt(digits[3] + digits[3], 16) / 255;
    if (digits.length === 8) return Number.parseInt(digits.slice(6, 8), 16) / 255;
    return 1;
  }
  const rgba = /^rgba\(([^)]+)\)$/.exec(value);
  if (rgba) {
    const parts = rgba[1].split(/[,\s/]+/).filter(Boolean);
    return readAlpha(parts[3], 1);
  }
  return 1;
}

/**
 * Composite a colour over the white page.
 *
 * CDR stores CMYK without an alpha channel, so translucent paint cannot be
 * written as such. Blending keeps the shape's on-screen colour (the background
 * of the converter is always white) instead of turning it opaque.
 *
 * @param {[number, number, number]|null} rgb
 * @param {number} alpha
 * @returns {[number, number, number]|null}
 */
function flattenOverWhite(rgb, alpha) {
  if (!rgb) return null;
  const a = Math.max(0, Math.min(1, alpha));
  if (a >= 0.999) return rgb;
  if (a <= 0.004) return null;
  return /** @type {[number, number, number]} */ (
    rgb.map((channel) => Math.round(channel * a + 255 * (1 - a)))
  );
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
