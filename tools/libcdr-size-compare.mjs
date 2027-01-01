/** Compare the root SVG dimensions emitted by this libcdr wrapper, in inches.
 * Unknown units or malformed/missing sizes are deliberately not guessed.
 */
export function compareSvgPageSize(svg, modelMm, toleranceMm = 0.1) {
  const tag = svg.match(/<svg\b[^>]*>/)?.[0];
  const width = tag?.match(/\swidth="([\d.]+)([a-z]*)"/);
  const height = tag?.match(/\sheight="([\d.]+)([a-z]*)"/);
  if (!width || !height || width[2] !== 'in' || height[2] !== 'in' ||
      !Number.isFinite(Number(width[1])) || !Number.isFinite(Number(height[1])) ||
      Number(width[1]) <= 0 || Number(height[1]) <= 0) {
    return { status: 'unrecognised-svg-size' };
  }
  if (!modelMm || !Number.isFinite(modelMm.width) || !Number.isFinite(modelMm.height) ||
      modelMm.width <= 0 || modelMm.height <= 0) return { status: 'missing-model-page' };
  const oracleIn = { width: Number(width[1]), height: Number(height[1]) };
  const differenceMm = { width: oracleIn.width * 25.4 - modelMm.width, height: oracleIn.height * 25.4 - modelMm.height };
  const status = Math.abs(differenceMm.width) <= toleranceMm && Math.abs(differenceMm.height) <= toleranceMm ? 'within-tolerance' : 'different';
  return { status, oracleIn, differenceMm };
}
