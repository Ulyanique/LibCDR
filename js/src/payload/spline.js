/** Decode the 32-bit `ppdt` spline payload used by CDR type 38 objects.
 * Coordinates remain in CDR units. A nonzero knot flag ends a segment; each
 * segment is a clamped, uniform cubic B-spline (or a line/quadratic when it
 * has fewer control points). See LibreOffice/libcdr's readPpdt and spline
 * handling for the format, not its implementation.
 */

/** @typedef {{x: number, y: number}} Point */

/** Evaluate a clamped uniform cubic B-spline using de Boor's algorithm.
 * @param {Point[]} points
 * @param {number} t parameter in [0, points.length - 3]
 * @returns {Point}
 */
function evaluate(points, t) {
  const degree = 3;
  const last = points.length - degree;
  const knot = (i) => Math.max(0, Math.min(last, i - degree));
  const span = t === last ? points.length - 1 : Math.floor(t) + degree;
  const values = points.slice(span - degree, span + 1).map((p) => ({ ...p }));
  for (let level = 1; level <= degree; level++) {
    for (let j = degree; j >= level; j--) {
      const i = span - degree + j;
      const left = knot(i);
      const right = knot(i + degree + 1 - level);
      const a = right === left ? 0 : (t - left) / (right - left);
      values[j] = {
        x: (1 - a) * values[j - 1].x + a * values[j].x,
        y: (1 - a) * values[j - 1].y + a * values[j].y,
      };
    }
  }
  return values[degree];
}

/** @param {Uint8Array} bytes */
export function decodeSpline(bytes) {
  if (bytes.length < 6) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(0, true);
  // Do not accept a truncated table or mistake another payload for a spline.
  if (count < 2 || count > 10000 || bytes.length < 6 + count * 12) return null;
  /** @type {Point[]} */
  const points = [];
  const flags = [];
  for (let i = 0; i < count; i++) {
    points.push({ x: view.getInt32(6 + i * 8, true), y: view.getInt32(10 + i * 8, true) });
    flags.push(view.getUint32(6 + count * 8 + i * 4, true));
  }
  /** @type {import('./loda.js').LodaPathCommand[]} */
  const commands = [{ op: 'move', ...points[0] }];
  /** @param {Point[]} segment */
  const appendSegment = (segment) => {
    const n = segment.length;
    if (n === 2) commands.push({ op: 'line', ...segment[1] });
    else if (n === 3) {
      const [a, b, c] = segment;
      commands.push({ op: 'cubic', c1x: a.x + 2 * (b.x - a.x) / 3, c1y: a.y + 2 * (b.y - a.y) / 3,
        c2x: c.x + 2 * (b.x - c.x) / 3, c2y: c.y + 2 * (b.y - c.y) / 3, ...c });
    } else if (n > 3) {
      // Each unit interval is a cubic polynomial. Sampling at thirds gives
      // its exact cubic Bézier control points without approximating the curve.
      for (let t = 0; t < n - 3; t++) {
        const p0 = evaluate(segment, t), p1 = evaluate(segment, t + 1 / 3);
        const p2 = evaluate(segment, t + 2 / 3), p3 = evaluate(segment, t + 1);
        const control = (axis) => {
          const a = 27 * p1[axis] - 8 * p0[axis] - p3[axis];
          const b = 27 * p2[axis] - p0[axis] - 8 * p3[axis];
          return [(2 * a - b) / 18, (2 * b - a) / 18];
        };
        const [c1x, c2x] = control('x'), [c1y, c2y] = control('y');
        commands.push({ op: 'cubic', c1x, c1y, c2x, c2y, ...p3 });
      }
    }
  };
  let start = 0;
  for (let i = 1; i < count; i++) {
    if (flags[i]) {
      appendSegment(points.slice(start, i + 1));
      start = i;
    }
  }
  appendSegment(points.slice(start));
  return { kind: /** @type {const} */ ('path'), points: points.map((p) => ({ ...p, flag: 0 })), commands,
    closed: points[0].x === points[count - 1].x && points[0].y === points[count - 1].y,
    hasBezier: commands.some((c) => c.op === 'cubic') };
}
