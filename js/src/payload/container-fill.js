/** Bounded reader for the observed X7 container-fill argument. */
import { inspectPageLoda } from './page-loda.js';

/**
 * The last three words are retained as flags: their meanings are not established.
 * Unknown and malformed records are not interpreted as resource references.
 * @param {Uint8Array} bytes
 * @param {number|null|undefined} coreVersion
 * @returns {{status:'decoded', resourceId:number, flags:[number,number,number], offset:number}|{status:'unresolved', reason:string}|null}
 */
export function decodeContainerFill(bytes, coreVersion = null) {
  const record = inspectPageLoda(bytes);
  if (record.status === 'unresolved') return null;
  const matches = record.args.filter(arg => arg.type === 0x1f45);
  if (!matches.length) return null;
  if (matches.length !== 1) return { status: 'unresolved', reason: 'ambiguous-argument' };
  if (coreVersion !== 1700) return { status: 'unresolved', reason: 'unsupported-version' };
  const target = matches[0];
  const end = record.args.filter(arg => arg !== target && arg.offset > target.offset)
    .reduce((limit, arg) => Math.min(limit, arg.offset), bytes.length);
  if (end - target.offset !== 16 || record.args.some(arg => arg !== target && arg.offset === target.offset)) {
    return { status: 'unresolved', reason: 'invalid-argument-extent' };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const resourceId = view.getUint32(target.offset, true);
  if (!resourceId) return { status: 'unresolved', reason: 'zero-resource-id' };
  return { status: 'decoded', resourceId, flags: [view.getUint32(target.offset + 4, true),
    view.getUint32(target.offset + 8, true), view.getUint32(target.offset + 12, true)], offset: target.offset };
}
