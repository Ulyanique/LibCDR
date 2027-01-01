/**
 * SVG export from the Document Graph.
 *
 * This is a **preview** output for visual verification, not a round-trip format.
 * Coordinate handling:
 *
 * - CDR page units are Y-up, SVG is Y-down.
 * - The corpus puts the page origin at the **page centre** (verified: a 100 × 100
 *   mm circle "in the middle of A4" has the bbox `(-50, -50) … (50, 50)`), so the
 *   document is wrapped in `translate(W/2 H/2) scale(1 -1)`. Use
 *   `origin: 'bottom-left'` for documents authored with a bottom-left origin.
 * - Object transforms are written as `matrix(a b c d e f)` with millimetre
 *   translations.
 * - Text is counter-flipped (`scale(1 -1)`) so glyphs read upright.
 *
 * @module export/svg
 */

import { approximateSpotCmyk, cmykToCss, cmykToRgb, inkTargetsFor, UNITS_PER_MM } from '../payload/common.js';
import { bitmapThumbnail } from '../bitmap/bitmaps.js';
import { encodePng } from '../bitmap/png.js';
import { base64Encode } from '../bitmap/base64.js';
import { escapeXml } from '../xml.js';

/**
 * @typedef {object} SvgOptions
 * @property {number} [pageIndex] export a single 1-based page
 * @property {string} [defaultStroke] stroke used when an object has no fill
 * @property {number} [defaultStrokeWidth] mm
 * @property {boolean} [includeMasterPage] also render master-page objects
 * @property {'center'|'bottom-left'} [origin] where CDR `(0, 0)` sits on the page.
 * @property {string} [background] optional page background colour
 * @property {string} [title]
 * @property {boolean} [bitmaps] embed raster objects as `<image>` (default true)
 * @property {number} [maxBitmapPx] longest edge of an embedded raster in pixels
 *   (default 512: the preview carries the PNG inline, so full resolution would
 *   cost megabytes of base64)
 * @property {typeof import('../payload/common.js').INK_TARGETS} [inkTargets]
 * @property {((color: {c: number, m: number, y: number, k: number}) => {r: number, g: number, b: number})} [cmykTransform]
 *   CMYK → sRGB through the document's embedded ICC profile; wins over
 *   `inkTargets` when present
 * @property {boolean} [includeUnplacedVectors] render provisional `clpt`/`vect` subtrees (default true)
 * @property {boolean} [experimentalContainerClips] attempt a restricted, unverified X7 container clip (default false)
 * @property {boolean} [sortByUsdn] order objects by `usdn` (default true; X7
 *   documents pass `false` because their `usdn` contradicts the stored order)
 * @property {Map<string, Uint8Array>} [fontData] decoded sfnt bytes by family
 *   name (the document's own embedded fonts); families the page's text uses
 *   are inlined as `@font-face` so the SVG renders in the document's faces
 *   even where they are not installed
 *   press to render CMYK through; defaults to the document's own profile
 * @property {'page'|'content'} [frame] `'page'` (default) frames the sheet;
 *   `'content'` widens the viewBox to the union of the sheet and everything
 *   drawn on the pasteboard around it, so a document whose drawing lives
 *   entirely off the page still shows its content
 */

/** @type {Required<Pick<SvgOptions, 'defaultStroke'|'defaultStrokeWidth'|'includeMasterPage'|'origin'|'bitmaps'|'maxBitmapPx'|'sortByUsdn'>>} */
const DEFAULTS = {
  defaultStroke: '#222222',
  defaultStrokeWidth: 0.2,
  includeMasterPage: false,
  origin: 'center',
  bitmaps: true,
  maxBitmapPx: 512,
  sortByUsdn: true,
};

/**
 * Render a document to an SVG string.
 *
 * @param {import('../model/document.js').CdrDocument} doc
 * @param {SvgOptions} [options]
 * @returns {string}
 */
export function documentToSvg(doc, options = {}) {
  // CMYK is rendered through the press the document was saved for: Corel
  // records the profile name in `metadata.xml` and previews with it, so the
  // same ink numbers land on different pixels under ISO Coated and SWOP.
  const opts = {
    ...DEFAULTS,
    inkTargets: inkTargetsFor(doc.metadata?.colorProfile?.cmyk),
    ...options,
  };
  // A single-page export must use that page's model size, not the document's
  // first-page/metadata size. A multi-page composite retains the shared frame.
  const selectedPage = opts.pageIndex ? doc.pages.find((page) => page.index === opts.pageIndex) : null;
  const { width, height } = selectedPage?.size ?? doc.pageSizeMm();
  const body = [];
  /** @type {string[]} gradient definitions, gathered while rendering */
  const defs = [];
  /** @type {Map<unknown, string>} encoded rasters, one data URI per bitmap */
  const rasters = new Map();

  const pages = opts.pageIndex
    ? doc.pages.filter((p) => p.index === opts.pageIndex)
    : doc.pages;

  // Built per export, never stored on the document; unsupported references stay
  // untouched in the provisional layer. This deliberately only handles direct
  // rectangular page owners with a single, non-nested clpt source.
  const clips = opts.experimentalContainerClips ? planContainerClips(doc, pages) : null;

  if (pages.length === 0 && opts.pageIndex) {
    throw new Error(`page ${opts.pageIndex} not found (document has ${doc.pages.length} pages)`);
  }

  const originX = opts.origin === 'bottom-left' ? 0 : width / 2;
  const originY = opts.origin === 'bottom-left' ? height : height / 2;
  body.push(
    `  <g transform="translate(${fmt(originX)} ${fmt(originY)}) scale(1 -1)">`,
  );
  if (opts.background) {
    body.push(
      `    <rect x="0" y="0" width="${fmt(width)}" height="${fmt(height)}" fill="${escapeXml(opts.background)}"/>`,
    );
  }

  if (opts.includeMasterPage && doc.masterPage) {
    body.push('    <g id="master-page" data-spread="master">');
    for (const layer of doc.masterPage.layers) {
      for (const object of paintOrder(layer.objects, opts.sortByUsdn)) {
        renderObject(object, opts, body, defs, rasters, clips);
      }
    }
    body.push('    </g>');
  }

  for (const page of pages) {
    body.push(`    <g id="page-${page.index}" data-page="${page.index}">`);
    for (const layer of page.layers) {
      body.push(`      <g class="layer" data-layer="${escapeXml(layer.name ?? '')}">`);
      for (const object of paintOrder(layer.objects, opts.sortByUsdn)) {
        renderObject(object, opts, body, defs, rasters, clips);
      }
      body.push('      </g>');
    }
    body.push('    </g>');
  }

  body.push('  </g>');

  // The frame: the sheet by default; with `frame: 'content'` the union of
  // the sheet and the drawing's own extent, so pasteboard content (a whole
  // poster can live off the page in modern files) stays visible.
  let frameW = width;
  let frameH = height;
  let viewX = 0;
  let viewY = 0;
  if (opts.frame === 'content') {
    let minX = -width / 2;
    let maxX = width / 2;
    let minY = -height / 2;
    let maxY = height / 2;
    for (const page of pages) {
      const box = doc.contentBox(page.index, { includeUnplacedVectors: opts.includeUnplacedVectors });
      if (!box) continue;
      minX = Math.min(minX, box.x);
      maxX = Math.max(maxX, box.x + box.width);
      minY = Math.min(minY, box.y);
      maxY = Math.max(maxY, box.y + box.height);
    }
    viewX = originX + minX;
    viewY = originY - maxY;
    frameW = maxX - minX;
    frameH = maxY - minY;
  }

  // Embedded fonts: inline the faces this export's text actually uses.
  // An SVG shown through <img> cannot reach the host's font registry,
  // so the data has to travel inside the file.
  if (opts.fontData && opts.fontData.size > 0) {
    const byFamily = new Map([...opts.fontData.entries()].map(([name, bytes]) => [name.toLowerCase(), bytes]));
    const used = new Set();
    const collect = (objects) => {
      for (const object of objects) {
        if (opts.includeUnplacedVectors === false && object.unplacedVectorContainer) continue;
        if (object.text?.fontFamily) used.add(object.text.fontFamily);
        for (const run of activeFamilyRuns(object) ?? []) used.add(run.fontFamily);
        collect(object.children ?? []);
      }
    };
    for (const page of pages) for (const layer of page.layers) collect(layer.objects);
    if (clips) {
      // Sources may belong to another page or a hidden provisional layer.
      const collectClip = objects => {
        for (const object of objects) {
          if (object.text?.fontFamily) used.add(object.text.fontFamily);
          for (const run of activeFamilyRuns(object) ?? []) used.add(run.fontFamily);
          collectClip(object.children ?? []);
        }
      };
      for (const source of clips.sources) collectClip([source]);
    }
    if (opts.includeMasterPage && doc.masterPage) for (const layer of doc.masterPage.layers) collect(layer.objects);
    const rules = [];
    for (const family of used) {
      const bytes = byFamily.get(family.trim().toLowerCase());
      if (!bytes) continue;
      const opentype = bytes.length >= 4 && String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === 'OTTO';
      rules.push(
        `    @font-face { font-family: ${escapeXml(cssQuotedFont(family))}; src: url(data:font/${opentype ? 'otf' : 'ttf'};base64,${base64Encode(bytes)}) format('${opentype ? 'opentype' : 'truetype'}'); }`,
      );
    }
    if (rules.length > 0) defs.push('  <style>', ...rules, '  </style>');
  }

  const title = opts.title ?? doc.metadata.title ?? '';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(frameW)}mm" height="${fmt(frameH)}mm" viewBox="${fmt(viewX)} ${fmt(viewY)} ${fmt(frameW)} ${fmt(frameH)}">`,
    '  <!-- Generated by @libcdr/cdr — preview export, not a round-trip format -->',
    title ? `  <title>${escapeXml(String(title))}</title>` : null,
    ...(defs.length > 0 ? ['  <defs>', ...defs, '  </defs>'] : []),
    ...body,
    '</svg>',
    '',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

/**
 * Provisional, deliberately narrow placement plan. Owners must be direct page
 * objects; sources must be unique root groups with identity transforms and no
 * nested references. The observed flags are a filter, not decoded semantics.
 * @param {import('../model/document.js').CdrDocument} doc
 * @param {import('../model/document.js').CdrPage[]} pages
 */
function planContainerClips(doc, pages) {
  const roots = doc.pages.flatMap(page => page.layers.flatMap(layer => layer.objects));
  const byId = new Map(roots.filter(root => root.unplacedVectorContainer === 'clpt' && root.unplacedVectorId !== null)
    .map(root => [root.id, root]));
  /** @type {Map<number, number>} */
  const uses = new Map();
  const allRoots = [...roots, ...(doc.masterPage?.layers.flatMap(layer => layer.objects) ?? [])];
  for (const root of allRoots) for (const object of root.walk()) {
    const link = object.containerFillLink;
    if (link?.status === 'resolved') uses.set(link.sourceObjectId, (uses.get(link.sourceObjectId) ?? 0) + 1);
  }
  /** @type {Map<import('../model/document.js').CdrObject, import('../model/document.js').CdrObject>} */
  const owners = new Map();
  /** @type {Set<import('../model/document.js').CdrObject>} */
  const sources = new Set();
  for (const page of pages) for (const layer of page.layers) for (const owner of layer.objects) {
    const link = owner.containerFillLink, geometry = owner.geometry, matrix = owner.transform?.matrix;
    if (owner.unplacedVectorContainer || owner.kind !== 'shape' || owner.children.length || link?.status !== 'resolved' || uses.get(link.sourceObjectId) !== 1 ||
        geometry?.type !== 'rectangle' || geometry.cornerRadius || !matrix ||
        ![matrix.xx, matrix.xy, matrix.yx, matrix.yy, matrix.tx, matrix.ty].every(Number.isFinite) ||
        matrix.xx <= 0 || matrix.yy <= 0 || matrix.xy !== 0 || matrix.yx !== 0 ||
        owner.loda?.containerFill?.status !== 'decoded' || owner.loda.containerFill.resourceId !== link.resourceId ||
        owner.loda.containerFill.flags.join(',') !== '1,0,1') continue;
    const w = geometry.localWidth ?? geometry.width, h = geometry.localHeight ?? geometry.height;
    const x = geometry.localX ?? 0, y = geometry.localY ?? -h;
    if (![w, h, x, y].every(Number.isFinite) || w <= 0 || h <= 0) continue;
    const source = byId.get(link.sourceObjectId);
    if (!source || source.unplacedVectorId !== link.resourceId || source.kind !== 'group' || !source.children.length ||
        [...source.walk()].some(child => child.loda?.containerFill)) continue;
    const sm = source.transform?.matrix;
    if (sm && (sm.xx !== 1 || sm.yy !== 1 || sm.xy !== 0 || sm.yx !== 0 || sm.tx !== 0 || sm.ty !== 0)) continue;
    owners.set(owner, source);
    sources.add(source);
  }
  return { owners, sources };
}

/**
 * @param {import('../model/document.js').CdrObject} object
 * @param {SvgOptions} options
 * @param {string[]} out
 * @param {string[]} defs
 * @param {Map<unknown, string>} rasters
 * @param {{owners: Map<import('../model/document.js').CdrObject, import('../model/document.js').CdrObject>, sources: Set<import('../model/document.js').CdrObject>}|null} clips
 * @param {boolean} [insideClip]
 */
function renderObject(object, options, out, defs, rasters, clips, insideClip = false) {
  // A guideline is drawing furniture Corel never prints: `tests2.cdr` keeps
  // forty blue hairlines in a `Guides` layer, and the stored thumbnail has none
  // of them. Drawing them would be a difference from Corel, not a fidelity.
  if (object.kind === 'guide' || (!insideClip && clips?.sources.has(object)) ||
      (!insideClip && options.includeUnplacedVectors === false && object.unplacedVectorContainer)) return;
  const source = !insideClip ? clips?.owners.get(object) : null;
  if (source && object.geometry?.type === 'rectangle') {
    const g = object.geometry;
    const w = g.localWidth ?? g.width, h = g.localHeight ?? g.height;
    const x = g.localX ?? 0, y = g.localY ?? -h;
    const id = `container-clip-${object.id}`;
    defs.push(`    <clipPath id="${id}" clipPathUnits="userSpaceOnUse"><rect x="${fmt(x, 4)}" y="${fmt(y, 4)}" width="${fmt(w, 4)}" height="${fmt(h, 4)}"${transformAttr(object)}/></clipPath>`);
    // Approximation: the owner paints first, then its contents. Paint the
    // outline once more over the contents unless it is explicitly behind fill.
    renderObject(object, options, out, defs, rasters, clips, true);
    out.push(`        <g data-container-preview="${object.id}" clip-path="url(#${id})">`);
    renderObject(source, options, out, defs, rasters, clips, true);
    out.push('        </g>');
    if (!object.stroke?.behindFill) {
      const stroke = strokePaint(object, !object.fill && !object.fillGradient, options);
      out.push(`        <rect x="${fmt(x, 4)}" y="${fmt(y, 4)}" width="${fmt(w, 4)}" height="${fmt(h, 4)}" fill="none" stroke="${stroke.color}" stroke-width="${fmt(stroke.width, 4)}"${stroke.attrs}${transformAttr(object)}/>`);
    }
    return;
  }
  if (object.kind === 'group') {
    // A group's `trfd` repeats where its children already are: each child's own
    // matrix maps its local geometry straight onto the page, and the group box
    // is just the union of the children (`re10`, `re13`, `re24` — measured
    // against Corel's previews). Applying it again shifts the whole group by
    // its translation, so it is emitted only when the children really are
    // relative to it, which no corpus file needs.
    out.push(`        <g data-id="${object.id}"${groupTransformAttr(object)}>`);
    for (const child of paintOrder(object.children, options.sortByUsdn)) {
      renderObject(child, options, out, defs, rasters, clips, insideClip);
    }
    out.push('        </g>');
    return;
  }

  if (object.text) {
    renderText(object, options, out);
    return;
  }

  if (object.bitmap && options.bitmaps) {
    renderBitmap(object, options, out, rasters);
    return;
  }

  const stroke = strokePaint(object, !object.fill && !object.fillGradient, options);
  const attrs = transformAttr(object);
  const id = ` data-id="${object.id}"`;

  const geometry = object.geometry;
  const flatFill = object.fill ? colorToCss(object.fill, options.inkTargets, options.cmykTransform) : 'none';
  // Fill opacity (`0x1f40` argument): only the fill fades; the outline stays
  // at full strength, as upstream's `collectFillOpacity` has it.
  const opacityAttr =
    typeof object.opacity === 'number' && object.opacity < 1 ? ` fill-opacity="${fmt(object.opacity, 3)}"` : '';
  if (geometry?.type === 'path' && geometry.commands?.length) {
    const d = pathData(geometry.commands, geometry.closed);
    const fill = fillPaint(object, defs, pathBox(geometry), options, rasters) ?? flatFill;
    out.push(
      `        <path${id} d="${d}" fill="${fill}"${opacityAttr} stroke="${stroke.color}" stroke-width="${fmt(stroke.width, 4)}"${stroke.attrs}${attrs}/>`,
    );
    return;
  }
  if (geometry?.type === 'rectangle') {
    // Local box: the object's transform carries the scale, `localX`/`localY`
    // the corner the box starts at. Corel stores the corner **opposite** the
    // object origin, so the box starts at `w` on one object and at `-w` on the
    // next (`colorBarR5.cdr`'s colour patches); without the offset half of the
    // patches would land on their neighbours.
    const w = geometry.localWidth ?? geometry.width;
    const h = geometry.localHeight ?? geometry.height;
    const x = geometry.localX ?? 0;
    const y = geometry.localY ?? -h;
    const rx = geometry.cornerRadius ? geometry.cornerRadius * Math.min(w, h) * 0.5 : 0;
    const fill =
      fillPaint(object, defs, { x, y, width: w, height: h }, options, rasters) ?? flatFill;
    out.push(
      `        <rect${id} x="${fmt(x, 4)}" y="${fmt(y, 4)}" width="${fmt(w, 4)}" height="${fmt(h, 4)}" rx="${fmt(rx, 4)}" fill="${fill}"${opacityAttr} stroke="${stroke.color}" stroke-width="${fmt(stroke.width, 4)}"${stroke.attrs}${attrs}/>`,
    );
    return;
  }
  if (geometry?.type === 'ellipse') {
    // The local ellipse fills the box `localX … localX + 2 rx`, and `localY` is
    // negative, so the centre sits at `(localX + rx, localY + ry)` with `y`
    // growing downwards.
    const rx = geometry.localRx ?? geometry.rx;
    const ry = geometry.localRy ?? geometry.ry;
    const x = geometry.localX ?? 0;
    const y = geometry.localY ?? -2 * ry;
    const fill =
      fillPaint(object, defs, { x, y, width: 2 * rx, height: 2 * ry }, options, rasters) ?? flatFill;
    out.push(
      `        <ellipse${id} cx="${fmt(x + rx, 4)}" cy="${fmt(y + ry, 4)}" rx="${fmt(rx, 4)}" ry="${fmt(ry, 4)}" fill="${fill}"${opacityAttr} stroke="${stroke.color}" stroke-width="${fmt(stroke.width, 4)}"${stroke.attrs}${attrs}/>`,
    );
    return;
  }
  if (object.bbox) {
    // No decodable geometry: the object is shown as its bounding box, so the
    // gradient axis is computed in page coordinates.
    const fill =
      fillPaint(
        object,
        defs,
        {
          x: object.bbox.x,
          y: object.bbox.y,
          width: object.bbox.width,
          height: object.bbox.height,
        },
        options,
        rasters,
      ) ?? flatFill;
    out.push(
      `        <rect${id} x="${fmt(object.bbox.x, 4)}" y="${fmt(object.bbox.y, 4)}" width="${fmt(object.bbox.width, 4)}" height="${fmt(object.bbox.height, 4)}" fill="${fill}"${opacityAttr} stroke="${stroke.color}" stroke-width="${fmt(stroke.width, 4)}"/>`,
    );
  }
}

/**
 * Fonts that keep a document's line lengths when the named face is missing.
 *
 * CorelDRAW stores one family name. A machine without it lands on the browser
 * default — usually a serif — and every line changes width, so the page stops
 * matching the file for reasons that have nothing to do with the converter
 * (`test.cdr`'s text block is the largest single difference in the corpus).
 * These pairs are metric-compatible: Liberation Sans for Arial/Helvetica,
 * Liberation Serif for Times, Carlito for Calibri, and so on, with the CJK
 * and system faces last.
 */
const FONT_FALLBACKS = new Map([
  ['arial', ['Helvetica Neue', 'Helvetica', 'Liberation Sans', 'DejaVu Sans', 'sans-serif']],
  ['arial narrow', ['Arial', 'Liberation Sans Narrow', 'DejaVu Sans Condensed', 'sans-serif']],
  ['helvetica', ['Arial', 'Liberation Sans', 'DejaVu Sans', 'sans-serif']],
  ['helvetica neue', ['Arial', 'Liberation Sans', 'DejaVu Sans', 'sans-serif']],
  ['times new roman', ['Times', 'Liberation Serif', 'DejaVu Serif', 'serif']],
  ['times', ['Times New Roman', 'Liberation Serif', 'DejaVu Serif', 'serif']],
  ['courier new', ['Courier', 'Liberation Mono', 'DejaVu Sans Mono', 'monospace']],
  ['courier', ['Courier New', 'Liberation Mono', 'DejaVu Sans Mono', 'monospace']],
  ['verdana', ['DejaVu Sans', 'Geneva', 'Liberation Sans', 'sans-serif']],
  ['tahoma', ['Geneva', 'DejaVu Sans', 'Liberation Sans', 'sans-serif']],
  ['trebuchet ms', ['DejaVu Sans', 'Liberation Sans', 'sans-serif']],
  ['georgia', ['Liberation Serif', 'DejaVu Serif', 'serif']],
  ['book antiqua', ['Palatino Linotype', 'URW Palladio L', 'Liberation Serif', 'serif']],
  ['palatino linotype', ['Book Antiqua', 'URW Palladio L', 'Liberation Serif', 'serif']],
  ['calibri', ['Carlito', 'Liberation Sans', 'DejaVu Sans', 'sans-serif']],
  ['cambria', ['Caladea', 'Liberation Serif', 'DejaVu Serif', 'serif']],
  ['lucida console', ['DejaVu Sans Mono', 'Liberation Mono', 'monospace']],
]);

const GENERIC_FAMILIES =
  /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif|ui-monospace|emoji|math)$/i;

/** One CSS font name: generics stay bare, anything else is quoted. */
function cssQuotedFont(name) {
  return `'${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
    .replace(/[\u0000-\u001f\u007f]/g, c => `\\${(c.charCodeAt(0) || 0xfffd).toString(16)} `)}'`;
}
function cssFontName(name) {
  if (GENERIC_FAMILIES.test(name)) return name;
  return cssQuotedFont(name);
}

/**
 * The document's family plus faces that keep its metrics, as a CSS list.
 *
 * @param {string|null|undefined} family
 * @returns {string}
 */
export function fontStack(family) {
  const name = (family ?? '').trim() || 'Arial';
  const known = FONT_FALLBACKS.get(name.toLowerCase());
  const generic = /mono|courier|console/i.test(name)
    ? 'monospace'
    : /serif|times|georgia|garamond|roman|antiqua|palatino|baskerville/i.test(name)
      ? 'serif'
      : 'sans-serif';
  const stack = [name, ...(known ?? [generic])];
  const seen = new Set();
  const kept = stack.filter((entry) => {
    const key = entry.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return kept.map(cssFontName).join(', ');
}

/**
 * @param {import('../model/document.js').CdrObject} object
 * @param {SvgOptions} options
 * @param {string[]} out
 */
function renderText(object, options, out) {
  const text = object.text;
  const fill = object.fill ? colorToCss(object.fill, options.inkTargets, options.cmykTransform) : '#000000';
  const sizeMm = text.fontSizePt ? (text.fontSizePt * 25.4) / 72 : (12 * 25.4) / 72;
  const family = fontStack(text.fontFamily);
  const spacing = object._textArtisticLineSpacing;
  const lineAdvance = spacing && object.loda?.typeCode === 4 && spacing.text === text && spacing.content === text.content &&
    Number.isFinite(spacing.spacingMm) && spacing.spacingMm > 0 && spacing.spacingMm <= 1000 ? fmt(spacing.spacingMm, 4) : '1.2em';
  // Unsupported line-spacing modes still use the preview's 1.2em fallback.
  const lines = String(text.content ?? '').split(/\r\n|\r|\n/);
  let body = lines
    .map((line, index) =>
      index === 0
        ? escapeXml(line)
        : `<tspan x="0" dy="${lineAdvance}">${escapeXml(line)}</tspan>`,
    )
    .join('');
  const styleRuns = object._textStyleRuns;
  const sizeRuns = object._textSizeRuns;
  /** @type {{text: string, fontSizePt?: number, bold?: boolean, italic?: boolean, fontFamily?: string, color?: import('../payload/modern-story.js').TextRunColor, stroke?: import('../payload/modern-story.js').TextRunStroke, underline?: boolean}[]|null} */
  let activeRuns = null;
  if (styleRuns && styleRuns.text === text && styleRuns.baseSize === text.fontSizePt &&
      styleRuns.baseBold === text.bold && styleRuns.baseItalic === text.italic &&
      styleRuns.runs.every(run => typeof run.text === 'string' && run.text.length > 0 && Number.isFinite(run.fontSizePt) && run.fontSizePt > 0 &&
        typeof run.bold === 'boolean' && typeof run.italic === 'boolean') &&
      styleRuns.runs.map(run => run.text).join('') === text.content) {
    activeRuns = styleRuns.runs;
  } else if (sizeRuns && sizeRuns.text === text && sizeRuns.baseSize === text.fontSizePt &&
      sizeRuns.runs.every(run => typeof run.text === 'string' && run.text.length > 0 && Number.isFinite(run.fontSizePt) && run.fontSizePt > 0) &&
      sizeRuns.runs.map(run => run.text).join('') === text.content) {
    activeRuns = sizeRuns.runs;
  }
  const familyRuns = activeFamilyRuns(object);
  if (familyRuns) activeRuns = mergeTextRuns(text.content, activeRuns, familyRuns);
  const colorRuns = activeColorRuns(object);
  if (colorRuns) activeRuns = mergeTextRuns(text.content, activeRuns, colorRuns);
  const strokeRuns = activeStrokeRuns(object);
  if (strokeRuns) activeRuns = mergeTextRuns(text.content, activeRuns, strokeRuns);
  const underlineRuns = activeUnderlineRuns(object);
  if (underlineRuns) activeRuns = mergeTextRuns(text.content, activeRuns, underlineRuns);
  if (activeRuns) body = renderTextSizeRuns(text.content, activeRuns, options, lineAdvance);
  const weightAttr = text.bold ? ' font-weight="bold"' : '';
  const styleAttr = text.italic ? ' font-style="italic"' : '';
  const alignment = object._textArtisticAlignment;
  const anchorAttr = alignment && object.loda?.typeCode === 4 && alignment.text === text && alignment.content === text.content
    ? alignment.alignment === 'center' ? ' text-anchor="middle"' : alignment.alignment === 'right' ? ' text-anchor="end"' : ''
    : '';
  // A text object may have a real outline just like a path. Do not use the
  // viewer's fallback stroke: unoutlined text should stay unoutlined.
  const stroke = strokePaint(object, false, options);
  const strokeAttr = stroke.color === 'none' ? ''
    : ` stroke="${stroke.color}" stroke-width="${fmt(stroke.width, 4)}"${stroke.attrs}`;
  const opacityAttr = typeof object.opacity === 'number' && object.opacity < 1
    ? ` fill-opacity="${fmt(object.opacity, 3)}"` : '';
  out.push(`        <g data-id="${object.id}"${transformAttr(object)}>`);
  out.push(
    `          <text x="0" y="0" fill="${fill}"${opacityAttr}${strokeAttr} font-family="${escapeXml(family)}" font-size="${fmt(sizeMm, 4)}"${weightAttr}${styleAttr}${anchorAttr} xml:space="preserve" transform="scale(1 -1)">${body}</text>`,
  );
  out.push('        </g>');
}

/** @param {import('../model/document.js').CdrObject} object
 * @returns {{text: string, fontFamily: string}[]|null}
 */
function activeFamilyRuns(object) {
  const source = object._textFamilyRuns, text = object.text;
  if (!source || !text || source.text !== text || source.baseFamily !== text.fontFamily || !Array.isArray(source.runs) ||
      !source.runs.length || source.runs.length > 4096 ||
      !source.runs.every(run => typeof run.text === 'string' && run.text.length > 0 && typeof run.fontFamily === 'string' &&
        run.fontFamily.length > 0 && run.fontFamily.length <= 256 && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(run.fontFamily)) ||
      source.runs.map(run => run.text).join('') !== text.content) return null;
  return source.runs;
}

/** @param {import('../model/document.js').CdrObject} object
 * @returns {{text: string, color: import('../payload/modern-story.js').TextRunColor}[]|null}
 */
function activeColorRuns(object) {
  const source = object._textColorRuns, text = object.text;
  if (!source || !text || source.text !== text || !Array.isArray(source.runs) || !source.runs.length || source.runs.length > 4096) return null;
  try { if (source.fillSnapshot !== JSON.stringify(object.fill)) return null; } catch { return null; }
  if (!source.runs.every(run => {
    if (typeof run.text !== 'string' || !run.text.length || !run.color) return false;
    if (run.color.spot && run.color.spot.tint !== 100) return false;
    const values = run.color.space === 'rgb' ? [run.color.r, run.color.g, run.color.b]
      : run.color.space === 'cmyk' ? [run.color.c, run.color.m, run.color.y, run.color.k] : [];
    return values.length > 0 && values.every(value => Number.isInteger(value) && value >= 0 && value <= 255);
  }) || source.runs.map(run => run.text).join('') !== text.content) return null;
  return source.runs;
}

/** @param {import('../model/document.js').CdrObject} object
 * @returns {{text: string, stroke: import('../payload/modern-story.js').TextRunStroke}[]|null}
 */
function activeStrokeRuns(object) {
  const source = object._textStrokeRuns, text = object.text;
  if (!source || !text || source.text !== text || !Array.isArray(source.runs) || !source.runs.length || source.runs.length > 4096) return null;
  try { if (source.strokeSnapshot !== JSON.stringify(object.stroke)) return null; } catch { return null; }
  if (!source.runs.every(run => {
    const s = run?.stroke;
    if (typeof run?.text !== 'string' || !run.text.length || !s || !Number.isFinite(s.widthMm) || s.widthMm < 0 || s.widthMm > 1000) return false;
    if (!s.widthMm) return true;
    if (![0, 1, 2].includes(s.caps) || ![0, 1, 2].includes(s.join) || !Number.isFinite(s.miterLimit) || s.miterLimit < 1 || s.miterLimit > 1000 || typeof s.behindFill !== 'boolean') return false;
    const c = s.color;
    if (!c || c.spot) return false;
    const values = c.space === 'rgb' ? [c.r, c.g, c.b] : c.space === 'cmyk' ? [c.c, c.m, c.y, c.k] : [];
    return values.length > 0 && values.every(value => Number.isInteger(value) && value >= 0 && value <= 255);
  }) || source.runs.map(run => run.text).join('') !== text.content) return null;
  return source.runs;
}

/** @param {import('../model/document.js').CdrObject} object
 * @returns {{text: string, underline: boolean}[]|null}
 */
function activeUnderlineRuns(object) {
  const source = object._textUnderlineRuns, text = object.text;
  if (!source || !text || source.text !== text || !Array.isArray(source.runs) || !source.runs.length || source.runs.length > 4096 ||
      !source.runs.every(run => typeof run?.text === 'string' && run.text.length > 0 && typeof run.underline === 'boolean') ||
      source.runs.map(run => run.text).join('') !== text.content) return null;
  return source.runs;
}

/** Merge independently resolved text-property boundaries in linear time.
 * @param {string} text
 * @param {{text: string, fontSizePt?: number, bold?: boolean, italic?: boolean, fontFamily?: string, color?: import('../payload/modern-story.js').TextRunColor, stroke?: import('../payload/modern-story.js').TextRunStroke, underline?: boolean}[]|null} styles
 * @param {{text: string, fontFamily?: string, color?: import('../payload/modern-story.js').TextRunColor, stroke?: import('../payload/modern-story.js').TextRunStroke, underline?: boolean}[]} overlay
 * @returns {{text: string, fontSizePt?: number, bold?: boolean, italic?: boolean, fontFamily?: string, color?: import('../payload/modern-story.js').TextRunColor, stroke?: import('../payload/modern-story.js').TextRunStroke, underline?: boolean}[]}
 */
function mergeTextRuns(text, styles, overlay) {
  const source = styles ?? [{ text }];
  const merged = [];
  let a = 0, b = 0, ai = 0, bi = 0;
  while (a < source.length && b < overlay.length) {
    const left = source[a], right = overlay[b];
    const count = Math.min(left.text.length - ai, right.text.length - bi);
    merged.push({ ...left, ...right, text: left.text.slice(ai, ai + count) });
    ai += count; bi += count;
    if (ai === left.text.length) { a++; ai = 0; }
    if (bi === right.text.length) { b++; bi = 0; }
  }
  return merged;
}

/** Render supported per-run size, face, family and colour; layout remains approximate.
 * @param {string} text
 * @param {{text: string, fontSizePt?: number, bold?: boolean, italic?: boolean, fontFamily?: string, color?: import('../payload/modern-story.js').TextRunColor, stroke?: import('../payload/modern-story.js').TextRunStroke, underline?: boolean}[]} runs
 * @param {SvgOptions} options
 * @param {string} lineAdvance
 * @returns {string}
 */
function renderTextSizeRuns(text, runs, options, lineAdvance) {
  const lines = [];
  let lineStart = 0, runIndex = 0, runStart = 0;
  const appendLine = end => {
    const spans = [];
    while (runIndex < runs.length && runStart + runs[runIndex].text.length <= lineStart) {
      runStart += runs[runIndex++].text.length;
    }
    while (runIndex < runs.length && runStart < end) {
      const run = runs[runIndex], runEnd = runStart + run.text.length;
      const part = text.slice(Math.max(lineStart, runStart), Math.min(end, runEnd));
      if (part) {
        const size = typeof run.fontSizePt === 'number' ? ` font-size="${fmt(run.fontSizePt * 25.4 / 72, 4)}"` : '';
        const weight = typeof run.bold === 'boolean' ? ` font-weight="${run.bold ? 'bold' : 'normal'}"` : '';
        const style = typeof run.italic === 'boolean' ? ` font-style="${run.italic ? 'italic' : 'normal'}"` : '';
        const family = run.fontFamily ? ` font-family="${escapeXml(fontStack(run.fontFamily))}"` : '';
        const fill = run.color ? ` fill="${colorToCss(run.color, options.inkTargets, options.cmykTransform)}"` : '';
        const s = run.stroke;
        const stroke = !s ? '' : s.widthMm === 0 ? ' stroke="none"' :
          ` stroke="${colorToCss(s.color, options.inkTargets, options.cmykTransform)}" stroke-width="${fmt(s.widthMm, 4)}" stroke-linecap="${['butt', 'round', 'square'][s.caps]}" stroke-linejoin="${['miter', 'round', 'bevel'][s.join]}" stroke-miterlimit="${fmt(s.miterLimit, 4)}" paint-order="${s.behindFill ? 'stroke fill' : 'normal'}"`;
        const underline = run.underline ? ' text-decoration="underline"' : '';
        spans.push(`<tspan${size}${weight}${style}${family}${fill}${stroke}${underline}>${escapeXml(part)}</tspan>`);
      }
      if (runEnd > end) break;
      runStart = runEnd; runIndex++;
    }
    lines.push(spans.join(''));
  };
  for (const match of text.matchAll(/\r\n|\r|\n/g)) {
    appendLine(match.index);
    lineStart = match.index + match[0].length;
  }
  appendLine(text.length);
  return lines.map((line, i) => i ? `<tspan x="0" dy="${lineAdvance}">${line}</tspan>` : line).join('');
}

/**
 * @param {import('../model/document.js').CdrObject} object
 * @returns {string}
 */
function transformAttr(object) {
  const matrix = object.transform?.matrix;
  if (!matrix) return '';
  // SVG matrix(a b c d e f): x' = a·x + c·y + e, y' = b·x + d·y + f
  // Corel: x' = xx·x + xy·y + tx, y' = yx·x + yy·y + ty
  return ` transform="matrix(${fmt(matrix.xx, 6)} ${fmt(matrix.yx, 6)} ${fmt(matrix.xy, 6)} ${fmt(matrix.yy, 6)} ${fmt(matrix.tx / UNITS_PER_MM, 6)} ${fmt(matrix.ty / UNITS_PER_MM, 6)})"`;
}

/**
 * Objects in paint order: bottom first.
 *
 * Corel numbers objects with `usdn` and the larger number is drawn on top — the
 * orange triangle of `test.cdr` (usdn 14) sits above the black plate (usdn 13),
 * and inside the `re13` group the cyan circle (usdn 14) covers the magenta
 * square (usdn 13). The object arrays arrive top-first, so the exporter walks
 * them in ascending `usdn`; objects without one keep their relative position.
 *
 * X7-era documents are the exception. `tests3.cdr` carries `usdn` values that
 * contradict the stored order, and its stored order (top first) is the one
 * Corel's own preview agrees with: honouring `usdn` scores 14.64 %, reversing
 * the list scores 94.00 %. `CdrDocument#paintByUsdn` is `false` for that
 * layout, so callers get the right answer without knowing about versions.
 *
 * @template {{usdn?: number|null}} T
 * @param {T[]} objects
 * @param {boolean} [byUsdn] `false` draws in reverse array order instead
 * @returns {T[]}
 */
export function paintOrder(objects, byUsdn = true) {
  if (!byUsdn) return [...objects].reverse();
  return [...objects].sort((left, right) => {
    const a = left.usdn ?? Number.NaN;
    const b = right.usdn ?? Number.NaN;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    return a - b;
  });
}

/**
 * Transform for a group, or an empty string.
 *
 * The children of a CDR group store absolute page matrices, so the group's own
 * matrix is redundant; it is kept only for a hypothetical group whose children
 * do not cover the group box, where relative placement is the only reading that
 * makes sense.
 *
 * @param {import('../model/document.js').CdrObject} object
 * @returns {string}
 */
function groupTransformAttr(object) {
  const box = object.bbox;
  if (!box || object.children.length === 0) return '';
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const child of object.children) {
    const childBox = child.bbox;
    if (!childBox) continue;
    minX = Math.min(minX, childBox.x);
    minY = Math.min(minY, childBox.y);
    maxX = Math.max(maxX, childBox.x + childBox.width);
    maxY = Math.max(maxY, childBox.y + childBox.height);
  }
  if (!Number.isFinite(minX)) return '';
  const covers =
    Math.abs(minX - box.x) < 0.05 &&
    Math.abs(minY - box.y) < 0.05 &&
    Math.abs(maxX - (box.x + box.width)) < 0.05 &&
    Math.abs(maxY - (box.y + box.height)) < 0.05;
  return covers ? '' : transformAttr(object);
}

/**
 * @param {import('../payload/loda.js').LodaPathCommand[]} commands
 * @param {boolean} closed
 * @returns {string}
 */
function pathData(commands, closed) {
  const parts = [];
  for (const command of commands) {
    if (command.op === 'move') {
      parts.push(`M ${fmt(command.x / UNITS_PER_MM, 4)} ${fmt(command.y / UNITS_PER_MM, 4)}`);
    } else if (command.op === 'line') {
      parts.push(`L ${fmt(command.x / UNITS_PER_MM, 4)} ${fmt(command.y / UNITS_PER_MM, 4)}`);
    } else if (command.op === 'cubic') {
      parts.push(
        `C ${fmt(command.c1x / UNITS_PER_MM, 4)} ${fmt(command.c1y / UNITS_PER_MM, 4)} ` +
          `${fmt(command.c2x / UNITS_PER_MM, 4)} ${fmt(command.c2y / UNITS_PER_MM, 4)} ` +
          `${fmt(command.x / UNITS_PER_MM, 4)} ${fmt(command.y / UNITS_PER_MM, 4)}`,
      );
    }
  }
  if (closed) parts.push('Z');
  return parts.join(' ');
}

/**
 * Emit a raster object as `<image>` with an inline PNG.
 *
 * The bitmap fills the object's page-space box (`bbox`), which is what Corel's
 * own preview shows; a rotation stored in the object matrix is not applied to
 * the raster yet. The group flips Y locally, because the whole page is Y-up
 * while image rows run downwards.
 *
 * @param {import('../model/document.js').CdrObject} object
 * @param {SvgOptions} options
 * @param {string[]} out
 * @param {Map<unknown, string>} rasters
 */
function renderBitmap(object, options, out, rasters) {
  const box = object.bbox;
  const bitmap = object.bitmap;
  if (!box || !bitmap) return;
  const maxPx = options.maxBitmapPx ?? 512;
  let href = rasters.get(bitmap);
  if (!href) {
    const thumb = bitmapThumbnail(bitmap, maxPx, options.inkTargets);
    const png = encodePng({
      width: thumb.width,
      height: thumb.height,
      pixels: thumb.pixels,
      channels: thumb.channels ?? 3,
    });
    href = `data:image/png;base64,${base64Encode(png)}`;
    rasters.set(bitmap, href);
  }
  out.push(
    `        <g data-id="${object.id}" transform="translate(${fmt(box.x, 4)} ${fmt(box.y + box.height, 4)}) scale(1 -1)">`,
    `          <image width="${fmt(box.width, 4)}" height="${fmt(box.height, 4)}" preserveAspectRatio="none" href="${href}"/>`,
    '        </g>',
  );
}

/**
 * Local bounding box of a path from its commands (control points included —
 * good enough to place a gradient axis), in millimetres like `pathData`.
 *
 * @param {{commands: {x: number, y: number}[]}} geometry
 * @returns {{x: number, y: number, width: number, height: number}|null}
 */
function pathBox(geometry) {
  const points = geometry.commands.filter(
    (command) => Number.isFinite(command.x) && Number.isFinite(command.y),
  );
  if (points.length === 0) return null;
  const xs = points.map((point) => point.x / UNITS_PER_MM);
  const ys = points.map((point) => point.y / UNITS_PER_MM);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/**
 * Stops for a fountain fill.
 *
 * Corel ramps a fountain **in ink**, not in RGB: the black → white tile of
 * `samples/test.cdr` measures 57 / 153 / 233 at 8 / 50 / 80 % of the ramp,
 * which is exactly the CMYK conversion applied to a linearly interpolated K
 * (a linear RGB ramp would give 71 / 155 / 215). The SVG gradient therefore
 * samples the ramp in CMYK — eleven stops keep the error under two levels of
 * 255, and two stops are emitted when the ends are plain RGB.
 *
 * @param {{from: any, to: any, stops?: {offset: number, color: any}[]}} gradient
 * @param {typeof import('../payload/common.js').INK_TARGETS} targets press to render through
 * @returns {[number, string][]}
 */
function gradientStops(gradient, targets, transform) {
  // A style-record fountain carries its own stops (a colour bar's tile is
  // blue → white → blue, which two ends cannot express), so they win.
  if (Array.isArray(gradient.stops) && gradient.stops.length > 2) {
    return gradient.stops
      .filter((stop) => stop.color)
      .map((stop) => [Math.max(0, Math.min(1, stop.offset)), colorToCss(stop.color, targets, transform)]);
  }
  let from = gradient.from;
  let to = gradient.to;
  if (!from || !to) return [[0, '#000000'], [1, '#ffffff']];
  if (from.space !== 'cmyk' || to.space !== 'cmyk') {
    return [
      [0, colorToCss(from, targets, transform)],
      [1, colorToCss(to, targets, transform)],
    ];
  }
  // Tint the process alternates before interpolating; the interpolated colour
  // is not itself tagged as a spot and must not be tinted a second time.
  from = approximateSpotCmyk(from);
  to = approximateSpotCmyk(to);
  /** @type {[number, string][]} */
  const stops = [];
  const count = 10;
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    stops.push([
      t,
      colorToCss(
        {
          space: 'cmyk',
          c: from.c + (to.c - from.c) * t,
          m: from.m + (to.m - from.m) * t,
          y: from.y + (to.y - from.y) * t,
          k: from.k + (to.k - from.k) * t,
        },
        targets,
        transform,
      ),
    ]);
  }
  return stops;
}

/**
 * Emit a `<linearGradient>` for an object's fountain fill and return the
 * `url(#…)` reference, or `null` when the object has no gradient.
 *
 * Corel stores the fill angle in degrees counter-clockwise from +X **in the
 * object's normalised box space**, i.e. the rotation is applied before the box
 * is scaled to its millimetre size. Because a box of `W × H` scales the axes
 * unevenly, a stored angle `a` reaches the page as
 * `atan2(sin a · W, cos a · H)`; the direction below is derived that way.
 * (Fitting the preview of `samples/test.cdr`, whose rects are 85.35 × 59.14 mm,
 * gives 117.0° on Corel's side against 126.4° for the raw angle — exactly the
 * 1.44 aspect factor.)
 *
 * The gradient runs from `primaryColor` to `secondaryColor`, and the SVG
 * gradient line is the projection of the local box onto that direction, so the
 * object matrix (rotation, scale) carries it along unchanged.
 *
 * @param {import('../model/document.js').CdrObject} object
 * @param {string[]} defs
 * @param {{x: number, y: number, width: number, height: number}|null} box local mm
 * @param {typeof import('../payload/common.js').INK_TARGETS} targets press to render through
 * @returns {string|null}
 */
function gradientFill(object, defs, box, targets, transform) {
  const gradient = object.fillGradient;
  if (!gradient || !box || box.width <= 0 || box.height <= 0) return null;
  const angle = (gradient.angle * Math.PI) / 180;
  // Rotate in normalised box space: the axis scale below is what turns the
  // stored angle into the angle that reaches the page.
  const dx = Math.cos(angle) * box.height;
  const dy = Math.sin(angle) * box.width;
  if (Math.abs(dx) < 1e-12 && Math.abs(dy) < 1e-12) return null;
  const scale = Math.hypot(dx, dy);
  const ux = dx / scale;
  const uy = dy / scale;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const corners = [
    [box.x, box.y],
    [box.x + box.width, box.y],
    [box.x, box.y + box.height],
    [box.x + box.width, box.y + box.height],
  ];
  const projections = corners.map(([x, y]) => (x - cx) * ux + (y - cy) * uy);
  const min = Math.min(...projections);
  const max = Math.max(...projections);
  if (!(max - min > 1e-9)) return null;
  const id = `grad-${object.id}`;
  defs.push(
    `    <linearGradient id="${escapeXml(id)}" gradientUnits="userSpaceOnUse" ` +
      `x1="${fmt(cx + min * ux, 4)}" y1="${fmt(cy + min * uy, 4)}" ` +
      `x2="${fmt(cx + max * ux, 4)}" y2="${fmt(cy + max * uy, 4)}">`,
  );
  for (const [offset, colour] of gradientStops(gradient, targets, transform)) {
    defs.push(`      <stop offset="${fmt(offset, 4)}" stop-color="${colour}"/>`);
  }
  defs.push('    </linearGradient>');
  return `url(#${id})`;
}

/**
 * Emit a `<pattern>` for an object's pattern fill and return the `url(#…)`
 * reference, or `null` when the object has none. The tile travels inside the
 * SVG as a PNG, the same way bitmap objects do: a two-colour tile is
 * recoloured from its 1-bit rows (a set bit takes the background ink, a
 * clear bit the foreground — the order Corel's own pattern generator uses),
 * a bitmap tile is the document raster itself.
 *
 * Tile size is in the object's local millimetres (`userSpaceOnUse`), so the
 * object's transform carries the tiling along.
 *
 * @param {import('../model/document.js').CdrObject} object
 * @param {string[]} defs
 * @param {SvgOptions} options
 * @param {Map<unknown, string>} rasters encoded tiles, one data URI per tile object
 * @returns {string|null}
 */
function patternFill(object, defs, options, rasters) {
  const pattern = object.fillPattern;
  if (!pattern || !(pattern.widthMm > 0) || !(pattern.heightMm > 0)) return null;
  let href = rasters.get(pattern);
  if (!href) {
    /** @type {{width: number, height: number, pixels: Uint8Array, channels: number}|null} */
    let tile = null;
    if (pattern.tile) {
      const { width, height, bits } = pattern.tile;
      const foreground = colorToRgb(pattern.color1, options.inkTargets, options.cmykTransform);
      const background = colorToRgb(pattern.color2, options.inkTargets, options.cmykTransform);
      const rowBytes = Math.ceil(width / 8);
      const pixels = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const byte = bits[y * rowBytes + (x >> 3)] ?? 0;
          const rgb = byte & (0x80 >> (x & 7)) ? background : foreground;
          const at = (y * width + x) * 4;
          pixels[at] = rgb[0];
          pixels[at + 1] = rgb[1];
          pixels[at + 2] = rgb[2];
          pixels[at + 3] = 255;
        }
      }
      tile = { width, height, pixels, channels: 4 };
    } else if (pattern.bitmap) {
      tile = bitmapThumbnail(pattern.bitmap, Math.max(pattern.bitmap.width, 1), options.inkTargets);
    }
    if (!tile) return null;
    const png = encodePng({
      width: tile.width,
      height: tile.height,
      pixels: tile.pixels,
      channels: tile.channels ?? 3,
    });
    href = `data:image/png;base64,${base64Encode(png)}`;
    rasters.set(pattern, href);
  }
  const id = `pat-${object.id}`;
  // The tile size is stored in page millimetres, but `userSpaceOnUse`
  // measures in the referencing element's local units, which the object
  // matrix scales (the req01 squares store their 60 mm as 107 local units
  // under a 0.559 matrix). Without the division the tiles paint at
  // matrix-scaled size — visibly finer than Corel's.
  const scaleX = Math.abs(object.transform?.scaleX ?? 1) || 1;
  const scaleY = Math.abs(object.transform?.scaleY ?? 1) || 1;
  const tileW = pattern.widthMm / scaleX;
  const tileH = pattern.heightMm / scaleY;
  defs.push(
    `    <pattern id="${escapeXml(id)}" patternUnits="userSpaceOnUse" width="${fmt(tileW, 4)}" height="${fmt(tileH, 4)}">`,
    `      <image width="${fmt(tileW, 4)}" height="${fmt(tileH, 4)}" preserveAspectRatio="none" href="${href}"/>`,
    '    </pattern>',
  );
  return `url(#${id})`;
}

/**
 * An object's fill paint: its pattern if it has one, else its fountain
 * gradient, else `null` (the caller falls back to the flat colour).
 *
 * @param {import('../model/document.js').CdrObject} object
 * @param {string[]} defs
 * @param {{x: number, y: number, width: number, height: number}|null} box local mm
 * @param {SvgOptions} options
 * @param {Map<unknown, string>} rasters
 * @returns {string|null}
 */
function fillPaint(object, defs, box, options, rasters) {
  return (
    patternFill(object, defs, options, rasters) ??
    gradientFill(object, defs, box, options.inkTargets, options.cmykTransform)
  );
}

/**
 * A model colour as an `[r, g, b]` triplet, through the same ink targets /
 * ICC transform the flat fills use.
 *
 * @param {object|null} color
 * @param {typeof import('../payload/common.js').INK_TARGETS} targets
 * @param {SvgOptions['cmykTransform']} transform
 * @returns {[number, number, number]}
 */
function colorToRgb(color, targets, transform) {
  if (!color) return [0, 0, 0];
  if (color.space === 'rgb') return [color.r, color.g, color.b];
  if (color.space === 'cmyk') {
    color = approximateSpotCmyk(color);
    if (transform) {
      const { r, g, b } = transform(color);
      return /** @type {[number, number, number]} */ (
        [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))))
      );
    }
    const { r, g, b } = cmykToRgb(color, targets);
    return [r, g, b];
  }
  return [0, 0, 0];
}

/**
 * @param {object} object
 * @param {boolean} fillIsNone
 * @param {SvgOptions} options
 * @returns {{color: string, width: number, attrs: string}}
 */
function strokePaint(object, fillIsNone, options) {
  const stroke = object.stroke;
  if (stroke && stroke.widthMm !== null && stroke.widthMm !== undefined) {
    if (stroke.widthMm > 0) {
      return {
        color: stroke.color ? colorToCss(stroke.color, options.inkTargets, options.cmykTransform) : '#000000',
        width: stroke.widthMm,
        attrs: strokeAttrs(stroke),
      };
    }
    return { color: 'none', width: 0, attrs: '' };
  }
  if (fillIsNone) {
    return { color: options.defaultStroke, width: options.defaultStrokeWidth, attrs: '' };
  }
  return { color: 'none', width: 0, attrs: '' };
}

/**
 * `stroke-linecap` / `stroke-linejoin` / `stroke-miterlimit` for an outline.
 *
 * Corel numbers caps 0 butt / 1 round / 2 square and joins 0 miter / 1 round /
 * 2 bevel, i.e. the SVG order, so the values travel unchanged. Defaults are
 * omitted to keep the markup quiet.
 *
 * @param {{caps?: number|null, join?: number|null, miterLimit?: number|null, behindFill?: boolean|null}} stroke
 * @returns {string}
 */
function strokeAttrs(stroke) {
  const caps = ['butt', 'round', 'square'][stroke.caps ?? 0] ?? 'butt';
  const join = ['miter', 'round', 'bevel'][stroke.join ?? 0] ?? 'miter';
  let attrs = '';
  if (stroke.behindFill === true) attrs += ' paint-order="stroke fill"';
  if (caps !== 'butt') attrs += ` stroke-linecap="${caps}"`;
  if (join !== 'miter') attrs += ` stroke-linejoin="${join}"`;
  if (Number.isFinite(stroke.miterLimit) && stroke.miterLimit !== 4) {
    attrs += ` stroke-miterlimit="${fmt(stroke.miterLimit, 4)}"`;
  }
  return attrs;
}

/**
 * @param {object} color
 * @param {typeof import('../payload/common.js').INK_TARGETS} [targets] press to render through
 * @param {Function} [transform] embedded-ICC CMYK → sRGB, when the file carries one
 * @returns {string}
 */
function colorToCss(color, targets, transform) {
  if (!color) return 'none';
  if (color.space === 'cmyk') {
    color = approximateSpotCmyk(color);
    if (transform) {
      const { r, g, b } = transform(color);
      return `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
    }
    return cmykToCss(color, targets);
  }
  if (color.space === 'rgb') {
    return `#${[color.r, color.g, color.b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
  }
  return 'none';
}

/**
 * @param {number} value
 * @param {number} [digits]
 * @returns {string}
 */
function fmt(value, digits = 3) {
  if (!Number.isFinite(value)) return '0';
  const rounded = Number(value.toFixed(digits));
  return String(rounded);
}
