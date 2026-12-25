/**
 * The names of the files that Git tracks, read from the index and nothing else, so
 * that it takes no time in a large repository.
 */

import { isMetadataName } from './validation.js';

/**
 * Whether a `.jj` directly in `directory` is tracked, in any spelling that macOS or
 * Windows take for it.
 *
 * @param {Uint8Array} index - A Git index, version 2 to 4
 * @param {string} [directory] - Relative to the top of the repository, '' for the top
 * @returns {boolean} False also for something that is not an index
 */
export function tracksMetadata(index, directory = '') {
  const view = new DataView(index.buffer, index.byteOffset, index.byteLength);
  if (index.length < 12 || view.getUint32(0) !== 0x44495243) return false; // DIRC
  const version = view.getUint32(4);
  const above = new TextEncoder().encode(directory && `${directory}/`);
  const decoder = new TextDecoder();
  /** Of the entry before, in version 4. */
  let name = new Uint8Array(0);

  let at = 12;
  for (let left = view.getUint32(8); left > 0 && at + 62 < index.length; left--) {
    const start = at;
    at += view.getUint16(at + 60) & 0x4000 ? 64 : 62;
    let kept = 0;
    if (version === 4) {
      let byte = index[at++];
      let removed = byte & 0x7f;
      while (byte & 0x80) {
        byte = index[at++];
        removed = ((removed + 1) << 7) | (byte & 0x7f);
      }
      kept = name.length - removed;
    }
    const end = index.indexOf(0, at);
    if (end < 0) return false;
    if (version === 4) {
      const whole = new Uint8Array(kept + end - at);
      whole.set(name.subarray(0, kept));
      whole.set(index.subarray(at, end), kept);
      name = whole;
      at = end + 1;
    } else {
      name = index.subarray(at, end);
      at = start + ((end - start + 8) & ~7);
    }

    if (above.some((byte, i) => name[i] !== byte)) continue;
    // Only a dot, or a character that is ignored, can begin such a name.
    const first = name[above.length];
    if (first !== 0x2e && !(first >= 0x80)) continue;
    const slash = name.indexOf(0x2f, above.length);
    if (
      isMetadataName(decoder.decode(name.subarray(above.length, slash < 0 ? undefined : slash)))
    ) {
      return true;
    }
  }
  return false;
}
