/**
 * Error types and confidence labels.
 *
 * Every decoded value in this library carries a {@link Confidence} label so that
 * speculative structure is never presented as fact — the same rule the Rust
 * workspace in `crates/` follows.
 *
 * @module errors
 */

/**
 * Confidence attached to a decoded value.
 *
 * - `verified`    — confirmed on multiple independent samples and/or round-trip
 * - `likely`      — strong evidence, not fully proven
 * - `hypothesis`  — plausible guess, structure is a placeholder
 * - `unknown`     — seen but unexplained; bytes preserved verbatim
 *
 * @typedef {'verified'|'likely'|'hypothesis'|'unknown'} Confidence
 */

/** Ordered confidence labels. */
export const CONFIDENCE = Object.freeze({
  VERIFIED: 'verified',
  LIKELY: 'likely',
  HYPOTHESIS: 'hypothesis',
  UNKNOWN: 'unknown',
});

/** Numeric rank for sorting / comparisons. */
export const CONFIDENCE_RANK = Object.freeze({
  verified: 3,
  likely: 2,
  hypothesis: 1,
  unknown: 0,
});

/** Base error for every failure raised by this library. */
export class CdrError extends Error {
  /**
   * @param {string} message
   * @param {{cause?: unknown, offset?: number}} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    if (typeof options.offset === 'number') this.offset = options.offset;
  }
}

/** Malformed binary input (bad magic, out of bounds, truncated record). */
export class BinaryError extends CdrError {}

/** A configured decompression or resource limit was exceeded. */
export class ResourceLimitError extends BinaryError {}

/** The file is not a CorelDRAW ZCF archive we can handle. */
export class UnsupportedFormatError extends CdrError {}

/** A feature that is recognised but not implemented yet. */
export class NotImplementedError extends CdrError {}

/** Editing failed because the edit cannot be applied losslessly. */
export class EditError extends CdrError {}
