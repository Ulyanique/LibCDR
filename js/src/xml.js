/**
 * Minimal, dependency-free XML helpers for CDR sidecar files.
 *
 * CorelDRAW stores document metadata as XMP/RDF XML. Modern files
 * (`META-INF/metadata.xml`) use namespaces (`cdr:`, `cdrinfo:`, `crl:`), while
 * CorelDRAW X7 files (`metadata/metadata.xml`) use a default namespace without
 * prefixes — helpers below match on the *local* name, so both work.
 *
 * @module xml
 */

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/**
 * Decode the five predefined XML entities plus numeric character references.
 * @param {string} text
 * @returns {string}
 */
export function decodeEntities(text) {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[body] ?? match;
  });
}

/**
 * Escape text for XML content.
 * @param {string} text
 * @returns {string}
 */
export function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Test whether a fully-qualified tag name matches a local name.
 * @param {string} tagName
 * @param {string} localName
 */
function matchesLocal(tagName, localName) {
  if (tagName === localName) return true;
  const colon = tagName.indexOf(':');
  return colon >= 0 && tagName.slice(colon + 1) === localName;
}

/**
 * First text content of an element by local name.
 *
 * @param {string} xml
 * @param {string} localName
 * @returns {string|null}
 */
export function xmlText(xml, localName) {
  const re = new RegExp(
    `<([A-Za-z_][\\w.:-]*:)?${escapeRegExp(localName)}\\b[^>]*>([\\s\\S]*?)</(?:[A-Za-z_][\\w.:-]*:)?${escapeRegExp(localName)}\\s*>`,
  );
  const match = re.exec(xml);
  return match ? decodeEntities(match[2].trim()) : null;
}

/**
 * All text contents of elements by local name.
 *
 * @param {string} xml
 * @param {string} localName
 * @returns {string[]}
 */
export function xmlTexts(xml, localName) {
  const re = new RegExp(
    `<([A-Za-z_][\\w.:-]*:)?${escapeRegExp(localName)}\\b[^>]*>([\\s\\S]*?)</(?:[A-Za-z_][\\w.:-]*:)?${escapeRegExp(localName)}\\s*>`,
    'g',
  );
  const out = [];
  for (const match of xml.matchAll(re)) out.push(decodeEntities(match[2].trim()));
  return out;
}

/**
 * Numeric content of an element.
 * @param {string} xml
 * @param {string} localName
 * @returns {number|null}
 */
export function xmlNumber(xml, localName) {
  const text = xmlText(xml, localName);
  if (text === null || text === '') return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/**
 * Attributes of the first element whose local name matches, keyed by local name.
 *
 * Self-closing elements (`<cdrinfo:ColorInfo inClr:… />`) carry no text, so they
 * are invisible to {@link xmlFields}; this reads them directly.
 *
 * @param {string} xml
 * @param {string} localName
 * @returns {Record<string, string>|null}
 */
export function xmlAttributes(xml, localName) {
  const tag = new RegExp(`<([A-Za-z_][\\w.-]*:)?${localName}\\b([^>]*)\\/?>`).exec(xml);
  if (!tag) return null;
  /** @type {Record<string, string>} */
  const out = {};
  const re = /([A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)\s*=\s*"([^"]*)"/g;
  for (const match of tag[2].matchAll(re)) {
    // Namespace *declarations* (`xmlns`, `xmlns:inClr`) are plumbing, not data.
    if (match[1] === 'xmlns:' || match[2] === 'xmlns') continue;
    out[match[2]] = decodeEntities(match[3]);
  }
  return out;
}

/**
 * Colour-management settings the document was saved with.
 *
 * Corel records the active profiles in a single self-closing `ColorInfo`
 * element, e.g.
 *
 * ```xml
 * <cdrinfo:ColorInfo inClr:CmykProfileName="ISO Coated v2 (ECI)"
 *   inClr:ColorMode="1" inClr:GrayscaleProfileName="Dot Gain 15%"
 *   inClr:RenderingIntent="1" inClr:RgbProfileName="sRGB IEC61966-2.1" />
 * ```
 *
 * The ICC profiles themselves are **not** embedded, so the names are all the
 * file carries; {@link import('./payload/common.js').inkTargetsFor} maps the
 * CMYK one onto measured ink patches.
 *
 * @typedef {object} DocumentColorProfile
 * @property {string|null} cmyk `inClr:CmykProfileName`
 * @property {string|null} rgb `inClr:RgbProfileName`
 * @property {string|null} grayscale `inClr:GrayscaleProfileName`
 * @property {number|null} mode `inClr:ColorMode` (1 = CMYK document)
 * @property {number|null} intent `inClr:RenderingIntent`
 */

/**
 * @param {string} xml
 * @returns {DocumentColorProfile|null}
 */
export function xmlColorProfile(xml) {
  const attrs = xmlAttributes(xml, 'ColorInfo');
  if (!attrs) return null;
  const number = (name) => {
    const value = Number(attrs[name]);
    return Number.isFinite(value) ? value : null;
  };
  return {
    cmyk: attrs.CmykProfileName ?? null,
    rgb: attrs.RgbProfileName ?? null,
    grayscale: attrs.GrayscaleProfileName ?? null,
    mode: number('ColorMode'),
    intent: number('RenderingIntent'),
  };
}

/**
 * Read all simple leaf elements (`<name>text</name>`) as a flat map keyed by the
 * full tag name. Repeated names are collected into arrays.
 *
 * @param {string} xml
 * @returns {Record<string, string|string[]>}
 */
export function xmlFields(xml) {
  /** @type {Record<string, string|string[]>} */
  const out = {};
  const re = /<([A-Za-z_][\w.:-]*)\b[^>]*>([^<]*)<\/\1\s*>/g;
  for (const match of xml.matchAll(re)) {
    const name = match[1];
    const value = decodeEntities(match[2].trim());
    const existing = out[name];
    if (existing === undefined) out[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[name] = [existing, value];
  }
  return out;
}

/**
 * Normalised document metadata extracted from `metadata.xml`.
 *
 * Both modern (`cdr:CoreVersion`, `cdrinfo:NumPages`) and X7 (`CoreVersion`,
 * `NumPages`) spellings are understood.
 *
 * @typedef {object} DocumentMetadata
 * @property {number|null} coreVersion file-format version (1500, 1600, … 2600)
 * @property {number|null} appVersion writer application version (e.g. 2620)
 * @property {number|null} buildNumber
 * @property {string|null} productName
 * @property {number|null} numPages
 * @property {number|null} numLayers
 * @property {number|null} pageWidth page width in 0.1 µm units
 * @property {number|null} pageHeight page height in 0.1 µm units
 * @property {string|null} pageSizeName e.g. `A4`
 * @property {string|null} title
 * @property {string|null} author
 * @property {string|null} lastAuthor
 * @property {number|null} revision
 * @property {string[]} fontsUsed
 * @property {boolean|null} fontsEmbedded
 * @property {boolean|null} embeddedOleObjects
 * @property {DocumentColorProfile|null} colorProfile active ICC profile names
 * @property {Record<string, string|string[]>} fields all leaf fields
 */

/**
 * Parse CDR metadata XML into a normalised shape.
 *
 * @param {string} xml
 * @returns {DocumentMetadata}
 */
export function parseMetadata(xml) {
  const fields = xmlFields(xml);
  const bool = (name) => {
    const raw = xmlText(xml, name);
    if (raw === null) return null;
    const lower = raw.toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
    return null;
  };

  return {
    coreVersion: xmlNumber(xml, 'CoreVersion'),
    appVersion: xmlNumber(xml, 'AppVersion'),
    buildNumber: xmlNumber(xml, 'BuildNumber'),
    productName: xmlText(xml, 'ProductName'),
    numPages: xmlNumber(xml, 'NumPages'),
    numLayers: xmlNumber(xml, 'NumLayers'),
    pageWidth: xmlNumber(xml, 'PageWidth'),
    pageHeight: xmlNumber(xml, 'PageHeight'),
    pageSizeName: xmlText(xml, 'PageSizeName'),
    title: xmlText(xml, 'title') || null,
    author: xmlText(xml, 'creator') || xmlText(xml, 'Author'),
    lastAuthor: xmlText(xml, 'LastAuthor'),
    revision: xmlNumber(xml, 'Revision'),
    fontsUsed: xmlTexts(xml, 'li').filter((t) => t.length > 0),
    fontsEmbedded: bool('FontsEmbedded'),
    embeddedOleObjects: bool('EmbeddedOleObjects'),
    colorProfile: xmlColorProfile(xml),
    fields,
  };
}

/**
 * Page size in millimetres from metadata (units are 0.1 µm).
 *
 * @param {{pageWidth?: number, pageHeight?: number}} metadata
 * @returns {{width: number, height: number}|null}
 */
export function pageSizeMm(metadata) {
  if (typeof metadata.pageWidth === 'number' && typeof metadata.pageHeight === 'number') {
    return { width: metadata.pageWidth / 10_000, height: metadata.pageHeight / 10_000 };
  }
  return null;
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
