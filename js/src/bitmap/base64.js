/**
 * Base64 without `Buffer`, `btoa` or any other host API.
 *
 * The SVG exporter embeds rasters as `data:` URIs, and it runs both in Node and
 * in the browser, so the encoder lives here.
 */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function base64Encode(bytes) {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const chunk = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += ALPHABET[(chunk >> 18) & 63] + ALPHABET[(chunk >> 12) & 63] +
      ALPHABET[(chunk >> 6) & 63] + ALPHABET[chunk & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const chunk = bytes[i] << 16;
    out += ALPHABET[(chunk >> 18) & 63] + ALPHABET[(chunk >> 12) & 63] + '==';
  } else if (rest === 2) {
    const chunk = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += ALPHABET[(chunk >> 18) & 63] + ALPHABET[(chunk >> 12) & 63] +
      ALPHABET[(chunk >> 6) & 63] + '=';
  }
  return out;
}
