/**
 * CorelDRAW file-format generation ↔ RIFF form-type letter.
 *
 * Corpus-verified (samples `версия файла 15..26`): the fourth character of the
 * root RIFF form type (`CDRF` … `CDRT`) is a **format-generation counter**
 * selected by `cdr:CoreVersion`. Minor format revisions consume intermediate
 * letters, so main-line product versions appear to skip some letters.
 *
 * Pre-ZIP generations follow the same arithmetic (`100 × (letter − 'A' + 10)`)
 * but are **not** covered by the corpus; they are marked `hypothesis`:
 *
 * | CoreVersion | Product     | RIFF form |
 * |-------------|-------------|-----------|
 * | 1000        | 10          | `CDRA`    |
 * | 1100        | 11          | `CDRB`    |
 * | 1200        | 12          | `CDRC`    |
 * | 1300        | X3          | `CDRD`    |
 * | 1400        | X4          | `CDRE`    |
 *
 * `CDRB` is confirmed by a real file (`targetMark.cdr`, §2.7 of the spec): its
 * `outl`/`fild`/`trfd` records use the positional pre-1300 layouts libcdr
 * documents, which only makes sense for a version ≥ 600.
 *
 * | CoreVersion | Product        | RIFF form |
 * |-------------|----------------|-----------|
 * | 1500        | X7             | `CDRF`    |
 * | 1600        | X8             | `CDRG`    |
 * | 1700        | 2017           | `CDRH`    |
 * | 1800        | 2018           | `CDRJ`    |
 * | 1900        | 2019           | `CDRK`    |
 * | 2000        | 2020           | `CDRL`    |
 * | 2100        | 2021           | `CDRM`    |
 * | 2200        | 2022           | `CDRN`    |
 * | 2300        | 2023           | `CDRO`    |
 * | 2400        | 2024           | `CDRP`    |
 * | 2430        | 2024 SP1       | `CDRQ`    |
 * | 2500        | 2025           | `CDRR`    |
 * | 2510        | 2025 update    | `CDRS`    |
 * | 2600        | 2026           | `CDRT`    |
 *
 * @module format-version
 */

/**
 * @typedef {object} FormatVersion
 * @property {number} coreVersion
 * @property {string} product
 * @property {string} form
 * @property {number} generation
 * @property {'modern'|'legacy-x7'|'raw-riff'} layout container layout used by this generation
 * @property {'verified'|'hypothesis'} confidence `verified` for corpus rows, `hypothesis` when only the letter rule matched
 */

/** Corpus-verified version table (see docs/CDR-FORMAT-SPEC.md §2).
 * @type {readonly FormatVersion[]} */
export const FORMAT_VERSIONS = Object.freeze([
  { coreVersion: 1000, product: '10', form: 'CDRA', generation: 10, layout: 'raw-riff', confidence: 'hypothesis' },
  { coreVersion: 1100, product: '11', form: 'CDRB', generation: 11, layout: 'raw-riff', confidence: 'hypothesis' },
  { coreVersion: 1200, product: '12', form: 'CDRC', generation: 12, layout: 'raw-riff', confidence: 'hypothesis' },
  { coreVersion: 1300, product: 'X3', form: 'CDRD', generation: 13, layout: 'raw-riff', confidence: 'hypothesis' },
  { coreVersion: 1400, product: 'X4', form: 'CDRE', generation: 14, layout: 'raw-riff', confidence: 'hypothesis' },
  { coreVersion: 1500, product: 'X7', form: 'CDRF', generation: 15, layout: 'legacy-x7', confidence: 'verified' },
  { coreVersion: 1600, product: 'X8', form: 'CDRG', generation: 16, layout: 'modern', confidence: 'verified' },
  { coreVersion: 1700, product: '2017', form: 'CDRH', generation: 17, layout: 'modern', confidence: 'verified' },
  { coreVersion: 1800, product: '2018', form: 'CDRJ', generation: 18, layout: 'modern', confidence: 'verified' },
  { coreVersion: 1900, product: '2019', form: 'CDRK', generation: 19, layout: 'modern', confidence: 'verified' },
  { coreVersion: 2000, product: '2020', form: 'CDRL', generation: 20, layout: 'modern', confidence: 'verified' },
  { coreVersion: 2100, product: '2021', form: 'CDRM', generation: 21, layout: 'modern', confidence: 'verified' },
  { coreVersion: 2200, product: '2022', form: 'CDRN', generation: 22, layout: 'modern', confidence: 'verified' },
  { coreVersion: 2300, product: '2023', form: 'CDRO', generation: 23, layout: 'modern', confidence: 'verified' },
  { coreVersion: 2400, product: '2024', form: 'CDRP', generation: 24, layout: 'modern', confidence: 'verified' },
  { coreVersion: 2430, product: '2024 SP1', form: 'CDRQ', generation: 24.3, layout: 'modern', confidence: 'verified' },
  { coreVersion: 2500, product: '2025', form: 'CDRR', generation: 25, layout: 'modern', confidence: 'verified' },
  { coreVersion: 2510, product: '2025 update', form: 'CDRS', generation: 25.1, layout: 'modern', confidence: 'verified' },
  { coreVersion: 2600, product: '2026', form: 'CDRT', generation: 26, layout: 'modern', confidence: 'verified' },
]);

const BY_CORE_VERSION = new Map(FORMAT_VERSIONS.map((v) => [v.coreVersion, v]));
const BY_FORM = new Map(FORMAT_VERSIONS.map((v) => [v.form, v]));

/**
 * RIFF form type for a `cdr:CoreVersion` value.
 *
 * Only corpus-verified pairs are returned: the letter sequence is a **format
 * generation counter**, and minor revisions (`24.3`, `25.1`) consume letters
 * that main-line versions appear to skip, so extrapolating would guess wrong.
 * Unknown versions return `null` and the caller keeps the letter read from the
 * file itself.
 *
 * @param {number} coreVersion
 * @returns {string|null}
 */
export function formTypeForCoreVersion(coreVersion) {
  if (!Number.isFinite(coreVersion)) return null;
  const exact = BY_CORE_VERSION.get(coreVersion);
  return exact ? exact.form : null;
}

/**
 * `cdr:CoreVersion` implied by a RIFF form type.
 *
 * @param {string} formType e.g. `CDRT`
 * @returns {number|null}
 */
export function coreVersionForFormType(formType) {
  const form = String(formType).trim();
  if (form.length !== 4 || !form.startsWith('CDR')) return null;
  const exact = BY_FORM.get(form);
  if (exact) return exact.coreVersion;
  const letter = form.charCodeAt(3) - 0x46;
  if (letter < 0) return null;
  return 1500 + letter * 100;
}

/**
 * Full record for a `CoreVersion` (or `null` when far outside the corpus).
 * @param {number} coreVersion
 * @returns {FormatVersion|null}
 */
export function versionInfo(coreVersion) {
  const exact = BY_CORE_VERSION.get(coreVersion);
  if (exact) return { ...exact };
  const form = formTypeForCoreVersion(coreVersion);
  if (!form) return null;
  return {
    coreVersion,
    product: 'unknown',
    form,
    generation: Math.floor(coreVersion / 100),
    layout: coreVersion >= MODERN_LAYOUT_MIN_CORE_VERSION ? 'modern' : 'legacy-x7',
    confidence: 'hypothesis',
  };
}

/**
 * Minimum `CoreVersion` that uses the modern container layout
 * (`content/root.dat` + `content/data/` + `dataFileList.dat`).
 */
export const MODERN_LAYOUT_MIN_CORE_VERSION = 1600;
