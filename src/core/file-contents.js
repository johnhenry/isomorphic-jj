/**
 * FileContents - What a file snapshot holds for each file
 *
 * A snapshot maps each path to a string, its entry:
 *   - the text itself, for a file that is valid UTF-8 and at most 1 MB;
 *   - a reference to a copy of the bytes under .jj/repo/store/files/, for
 *     every other file (binary, larger, or not valid UTF-8);
 *   - the target, for a symbolic link;
 *   - a note that the file was there but could not be read.
 *
 * All but the first start with a NUL prefix. A text file that starts with the
 * same prefix is stored by reference, so an entry is never ambiguous, and two
 * entries that are equal stand for equal files. Snapshots used to hold text
 * only and leave out what did not fit, which made undo() delete large files and
 * damage binary ones (issue #77).
 */

import * as path from '../utils/posix-path.js';
import { JJError } from '../utils/errors.js';
import { bytesToHex, utf8Encode } from '../utils/bytes.js';
import { mkdirp } from '../utils/mkdirp.js';

/** Largest text file kept in the snapshot itself, in bytes. */
export const MAX_INLINE_SIZE = 1024 * 1024;
/** Text files of one snapshot kept in the snapshot itself, in bytes in total. */
export const MAX_INLINE_TOTAL = 10 * 1024 * 1024;
/**
 * Written next to snapshots made this way. One without it comes from a version
 * that left files out and damaged binary ones without saying so.
 */
export const SNAPSHOT_FORMAT = 2;

const PREFIX = '\0isomorphic-jj:';
const STORED = `${PREFIX}stored:`;
const LINK = `${PREFIX}link:`;
const UNREADABLE = `${PREFIX}unreadable`;

/**
 * @param {Uint8Array} bytes
 * @returns {string|null} The text, or null when it would not encode to the same bytes
 */
function decodeExactly(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, any>|undefined} snapshot - path -> entry
 * @param {string} filePath - Any name, `constructor` included
 * @returns {string|undefined}
 */
export function entryOf(snapshot, filePath) {
  return snapshot && Object.prototype.hasOwnProperty.call(snapshot, filePath)
    ? snapshot[filePath]
    : undefined;
}

/**
 * @param {string|undefined} entry
 * @returns {boolean} True when the entry is the file's text itself
 */
export function isInlineText(entry) {
  return typeof entry === 'string' && !entry.startsWith(PREFIX);
}

/**
 * @param {string|undefined} entry
 * @returns {boolean} True when the file was there but could not be read
 */
export function isUnreadable(entry) {
  return entry === UNREADABLE;
}

/**
 * @param {string} entry
 * @returns {string|null} Target of a symbolic link, null for anything else
 */
export function linkTarget(entry) {
  return entry.startsWith(LINK) ? entry.slice(LINK.length) : null;
}

/**
 * @param {string} entry
 * @returns {{ hash: string, size: number } | null}
 */
function storedReference(entry) {
  if (!entry.startsWith(STORED)) return null;
  const [hash, size] = entry.slice(STORED.length).split(':');
  return { hash, size: Number(size) };
}

export class FileContents {
  /**
   * @param {any} fs - Filesystem implementation
   * @param {string} dir - Repository directory
   */
  constructor(fs, dir) {
    this.fs = fs;
    this.dir = dir;
    this.storeDir = `${dir}/.jj/repo/store/files`;
    /**
     * Entries of stored files by path, to not read them again while their
     * stat() stays the same.
     * @type {Map<string, { stamp: string, entry: string }>}
     */
    this.known = new Map();
  }

  /**
   * @param {string} fullPath
   * @returns {Promise<any>} stat() of the path itself, null when there is nothing
   */
  async lstat(fullPath) {
    const { promises } = this.fs;
    try {
      return await (promises.lstat ? promises.lstat(fullPath) : promises.stat(fullPath));
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    }
  }

  /**
   * @param {string} fullPath
   * @returns {Promise<Uint8Array>}
   */
  async readBytes(fullPath) {
    const data = await this.fs.promises.readFile(fullPath);
    return typeof data === 'string' ? utf8Encode(data) : data;
  }

  /**
   * @param {Uint8Array} bytes
   * @returns {Promise<string>}
   */
  async hash(bytes) {
    return bytesToHex(
      new Uint8Array(await crypto.subtle.digest('SHA-256', /** @type {any} */ (bytes)))
    );
  }

  /**
   * @param {string} hash
   * @returns {string}
   */
  storedPath(hash) {
    return `${this.storeDir}/${hash.slice(0, 2)}/${hash.slice(2)}`;
  }

  /**
   * @param {{ hash: string, size: number }} reference
   * @returns {Promise<Uint8Array|null>} The stored bytes, null when missing or damaged
   */
  async readStored({ hash, size }) {
    try {
      const bytes = await this.readBytes(this.storedPath(hash));
      return bytes.length === size && (await this.hash(bytes)) === hash ? bytes : null;
    } catch {
      return null;
    }
  }

  /**
   * Entry for the given content. Stores a copy when the entry only refers to it.
   *
   * @param {string|Uint8Array} data
   * @param {object} [options]
   * @param {string} [options.like] - Entry of an earlier version of the file. Used
   *   again when it stands for the same content, so that entries stay comparable
   * @param {boolean} [options.inline] - Keep small text in the entry (default true)
   * @returns {Promise<string>}
   */
  async encode(data, { like, inline = true } = {}) {
    const bytes = typeof data === 'string' ? utf8Encode(data) : data;
    const text = bytes.length <= MAX_INLINE_SIZE ? decodeExactly(bytes) : null;
    const canInline = text !== null && isInlineText(text);
    if (canInline && (like === text || (inline && !like?.startsWith(STORED)))) return text;

    const hash = await this.hash(bytes);
    const entry = `${STORED}${hash}:${bytes.length}`;
    if (canInline && inline && like !== entry) return text;

    if (!(await this.readStored({ hash, size: bytes.length }))) {
      const target = this.storedPath(hash);
      const temporary = `${target}.tmp.${bytesToHex(crypto.getRandomValues(new Uint8Array(8)))}`;
      await mkdirp(this.fs, path.dirname(target));
      try {
        await this.fs.promises.writeFile(temporary, bytes);
        await this.fs.promises.rename(temporary, target);
      } catch (error) {
        await this.fs.promises.unlink(temporary).catch(() => {});
        throw error;
      }
    }
    return entry;
  }

  /**
   * Entry for a file in the repository directory.
   *
   * @param {string} filePath - Path relative to the repository
   * @param {{ like?: string, inline?: boolean }} [options] - See encode()
   * @returns {Promise<{ entry: string, stats: any, error?: any } | null>} null when
   *   there is no such file
   */
  async capture(filePath, { like, inline = true } = {}) {
    const { promises } = this.fs;
    const fullPath = path.join(this.dir, filePath);
    let stats = null;
    try {
      stats = await this.lstat(fullPath);
      // A directory in its place means that the file is gone.
      if (!stats || stats.isDirectory()) return null;
      if (stats.isSymbolicLink?.()) {
        return { entry: LINK + (await promises.readlink(fullPath)), stats };
      }

      const known = this.known.get(filePath);
      const stamp = [stats.mtimeMs, stats.ctimeMs, stats.size, stats.ino].join(' ');
      const mayInline = stats.size <= MAX_INLINE_SIZE && (inline || isInlineText(like));
      if (known && known.stamp === stamp && !mayInline) {
        return { entry: known.entry, stats };
      }

      const entry = await this.encode(await this.readBytes(fullPath), { like, inline });
      this.known.delete(filePath);
      // A change right after this read can leave the same time stamp behind, so
      // a file changed moments ago is read again next time.
      if (entry.startsWith(STORED) && Date.now() - stats.ctimeMs > 2000) {
        this.known.set(filePath, { stamp, entry });
      }
      return { entry, stats };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      return { entry: UNREADABLE, stats, error };
    }
  }

  /**
   * The exact content an entry stands for.
   *
   * @param {string} entry
   * @returns {Promise<Uint8Array>} Throws CONTENT_NOT_AVAILABLE when it is not held
   */
  async bytes(entry) {
    if (isInlineText(entry)) return utf8Encode(entry);
    const target = linkTarget(entry);
    if (target !== null) return utf8Encode(target);
    const reference = storedReference(entry);
    const bytes = reference && (await this.readStored(reference));
    if (bytes) return bytes;
    throw new JJError(
      'CONTENT_NOT_AVAILABLE',
      reference
        ? `The stored copy ${reference.hash} is missing or damaged`
        : 'The file could not be read when the snapshot was made',
      { suggestion: 'Restore .jj/repo/store/files from a backup' }
    );
  }

  /**
   * @param {string} entry
   * @returns {Promise<string|null>} The text, null when the content is not valid UTF-8
   */
  async text(entry) {
    if (isInlineText(entry)) return entry;
    return decodeExactly(await this.bytes(entry));
  }

  /**
   * @param {string} entry
   * @returns {Promise<string|Uint8Array>} Text when it is valid UTF-8, bytes otherwise
   */
  async value(entry) {
    if (isInlineText(entry)) return entry;
    const bytes = await this.bytes(entry);
    return decodeExactly(bytes) ?? bytes;
  }

  /**
   * @param {string} entry
   * @returns {Promise<boolean>} True when write() can write the exact content
   */
  async isHeld(entry) {
    const reference = storedReference(entry);
    return reference ? Boolean(await this.readStored(reference)) : !isUnreadable(entry);
  }

  /**
   * Write what an entry stands for to a file, replacing a symbolic link
   * itself and not the file it points to.
   *
   * @param {string} fullPath
   * @param {string} entry
   * @returns {Promise<void>}
   */
  async write(fullPath, entry) {
    const { promises } = this.fs;
    const target = linkTarget(entry);
    const bytes = target === null && !isInlineText(entry) ? await this.bytes(entry) : null;
    await mkdirp(this.fs, path.dirname(fullPath));

    const there = await this.lstat(fullPath);
    if (there && (target !== null || there.isSymbolicLink?.())) await promises.unlink(fullPath);

    if (target !== null) await promises.symlink(target, fullPath);
    else if (bytes) await promises.writeFile(fullPath, bytes);
    else await promises.writeFile(fullPath, entry, 'utf8');
  }
}
