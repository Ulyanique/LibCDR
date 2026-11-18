/**
 * JSON export helpers.
 *
 * @module export/json
 */

/**
 * Full Document Graph JSON.
 *
 * @param {import('../model/document.js').CdrDocument} doc
 * @param {{pretty?: boolean}} [options]
 * @returns {string|object} string when `pretty` is not set, object otherwise
 */
export function documentToJson(doc, options = {}) {
  const json = doc.toJSON();
  return options.pretty ? json : JSON.stringify(json, null, 2);
}

/**
 * Compact ASCII tree of pages / layers / objects.
 *
 * @param {import('../model/document.js').CdrDocument} doc
 * @returns {string}
 */
export function objectTree(doc) {
  const lines = [];
  for (const page of doc.pages) {
    lines.push(`page ${page.index}${page.stream ? ` (${page.stream})` : ''}`);
    for (const layer of page.layers) {
      lines.push(`  layer "${layer.name ?? ''}" objects=${layer.objectCount}`);
      for (const object of layer.objects) walk(object, 2);
    }
  }
  if (doc.masterPage) {
    lines.push('master page');
    for (const layer of doc.masterPage.layers) {
      lines.push(`  layer "${layer.name ?? ''}" objects=${layer.objectCount}`);
      for (const object of layer.objects) walk(object, 2);
    }
  }
  return lines.join('\n');

  /**
   * @param {import('../model/document.js').CdrObject} object
   * @param {number} depth
   */
  function walk(object, depth) {
    const pad = '  '.repeat(depth);
    const parts = [`#${object.id}`, object.kind];
    if (object.name) parts.push(JSON.stringify(object.name));
    if (object.geometry?.type) parts.push(object.geometry.type);
    if (object.bbox) {
      parts.push(
        `bbox=${object.bbox.width.toFixed(2)}×${object.bbox.height.toFixed(2)}mm@(${object.bbox.x.toFixed(2)},${object.bbox.y.toFixed(2)})`,
      );
    }
    lines.push(`${pad}${parts.join(' ')}`);
    for (const child of object.children) walk(child, depth + 1);
  }
}
