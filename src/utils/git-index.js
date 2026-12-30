/**
 * The names of the files that Git tracks, read from the index and nothing else, so
 * that it takes no time in a large repository.
 */

import { foldedName, isMetadataName } from './validation.js';

/** Bytes of a hash: SHA-1, SHA-256. */
const HASH_SIZES = [20, 32];
/** Extensions that change what the entries mean. Others may be skipped. */
const KNOWN_REQUIRED = ['link', 'sdir'];

/**
 * @typedef {object} IndexResult
 * @property {boolean} tracked - Whether a `.jj` directly in the directory is tracked, in
 *   any spelling that macOS or Windows take for it
 * @property {boolean} folded - Whether a sparse index names the directory, or one above it,
 *   instead of the files in it. They may have a `.jj` then
 * @property {string|null} shared - Hash of the shared index that has more names, in the
 *   file `sharedindex.<hash>` next to this one
 */

/**
 * Look for `.jj` in a Git index, version 2 to 4.
 *
 * The index does not say how long its hashes are. It is read with both lengths, and
 * only a reading that ends exactly at the end of the file counts.
 *
 * @param {Uint8Array} index
 * @param {string} [directory] - Relative to the top of the repository, '' for the top
 * @returns {IndexResult|null} null when it cannot be read
 */
export function findMetadata(index, directory = '') {
  /** @type {IndexResult|null} */
  let found = null;
  for (const hashSize of HASH_SIZES) {
    try {
      const result = readIndex(index, directory, hashSize);
      if (!found || result?.tracked || result?.folded) found = result || found;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error; // It read past the end.
    }
  }
  return found;
}

/**
 * @param {Uint8Array} index
 * @param {string} directory
 * @param {number} hashSize
 * @returns {IndexResult|null}
 */
function readIndex(index, directory, hashSize) {
  const view = new DataView(index.buffer, index.byteOffset, index.byteLength);
  const end = index.length - hashSize;
  const version = view.getUint32(4);
  if (view.getUint32(0) !== 0x44495243 || version < 2 || version > 4) return null; // DIRC
  const isOurs = matcher(directory);
  const flagsAt = 40 + hashSize;
  /** Of the entry before, in version 4. */
  let name = new Uint8Array(0);
  let tracked = false;
  let folded = false;

  let at = 12;
  for (let left = view.getUint32(8); left > 0; left--) {
    const start = at;
    at += flagsAt + (view.getUint16(at + flagsAt) & 0x4000 ? 4 : 2);
    let kept = 0;
    if (version === 4) {
      let byte = view.getUint8(at++);
      let removed = byte & 0x7f;
      while (byte & 0x80) {
        byte = view.getUint8(at++);
        removed = (removed + 1) * 128 + (byte & 0x7f);
      }
      kept = name.length - removed;
      if (kept < 0) return null;
    }
    const nameEnd = index.indexOf(0, at);
    if (nameEnd < 0 || nameEnd >= end) return null;
    if (version === 4) {
      const whole = new Uint8Array(kept + nameEnd - at);
      whole.set(name.subarray(0, kept));
      whole.set(index.subarray(at, nameEnd), kept);
      name = whole;
      at = nameEnd + 1;
    } else {
      name = index.subarray(at, nameEnd);
      at = start + ((nameEnd - start + 8) & ~7);
    }
    const ours = isOurs(name);
    if (ours === 'folded') folded = true;
    else if (ours) tracked = true;
  }

  let shared = null;
  while (at < end) {
    const type = String.fromCharCode(...index.subarray(at, at + 4));
    const size = view.getUint32(at + 4);
    if (/^[^A-Z]/.test(type) && !KNOWN_REQUIRED.includes(type)) return null;
    if (type === 'link') {
      if (size < hashSize) return null;
      const hash = index.subarray(at + 8, at + 8 + hashSize);
      // All zeros: there is none.
      if (hash.some((byte) => byte !== 0)) {
        shared = [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      }
    }
    at += 8 + size;
  }
  return at === end ? { tracked, folded, shared } : null;
}

/**
 * @param {string} directory
 * @returns {(name: Uint8Array) => boolean|'folded'} Whether a name in the index is a `.jj`
 *   in the directory. 'folded': it is the directory, or one above it, for all files there
 */
function matcher(directory) {
  const decoder = new TextDecoder();
  const fold = (/** @type {string} */ path) => path.split('/').map(foldedName).join('/');
  const depth = directory ? directory.split('/').length : 0;
  const wanted = fold(directory);
  /** The directory of an entry is mostly the one of the entry before. */
  let above = '';
  let isSame = !directory;

  return (name) => {
    let start = 0;
    for (let i = 0; i < depth; i++) {
      const slash = name.indexOf(0x2f, start);
      if (slash < 0) return false;
      start = slash + 1;
      // A sparse index names a directory, with a slash at the end, for all below it.
      if (start === name.length) {
        const names = fold(decoder.decode(name.subarray(0, slash)));
        return `${wanted}/`.startsWith(`${names}/`) && 'folded';
      }
    }
    // Only a dot, or a character that is ignored, can begin such a name.
    if (name[start] !== 0x2e && !(name[start] >= 0x80)) return false;
    if (depth > 0) {
      const parent = decoder.decode(name.subarray(0, start - 1));
      if (parent !== above) [above, isSame] = [parent, fold(parent) === wanted];
    }
    if (!isSame) return false;
    const slash = name.indexOf(0x2f, start);
    return isMetadataName(decoder.decode(name.subarray(start, slash < 0 ? undefined : slash)));
  };
}
