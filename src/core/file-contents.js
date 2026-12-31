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
import { lstat, readLink } from '../utils/lstat.js';
import { mkdirp } from '../utils/mkdirp.js';
import { isWorkingCopyPath, withSlashes } from '../utils/validation.js';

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
 * Windows has one kind of link to a file and another to a directory, and looks at the target
 * when the link is made. So what a link leads to has to be there first.
 *
 * @param {string[]} names
 * @param {Record<string, string>} files - path -> entry
 * @returns {string[]} The same names, each link after the others that its target is in
 */
export function linksLast(names, files) {
  /** @type {Map<string, string>} */
  const links = new Map();
  for (const name of names) {
    const target = linkTarget(files[name]);
    if (target !== null) links.set(name, path.join(path.dirname(name), target));
  }
  if (links.size === 0) return names;
  /** @type {Set<string>} */
  const sorted = new Set(names.filter((name) => !links.has(name)));
  for (const name of links.keys()) {
    /** @type {string[]} */
    const waiting = [];
    /** @type {string|undefined} */
    let next = name;
    while (next !== undefined && !sorted.has(next) && !waiting.includes(next)) {
      waiting.push(next);
      let at = /** @type {string} */ (links.get(next));
      while (!links.has(at) && at !== path.dirname(at)) at = path.dirname(at);
      next = links.has(at) ? at : undefined;
    }
    for (const link of waiting.reverse()) sorted.add(link);
  }
  return [...sorted];
}

/**
 * @param {string} target
 * @returns {string} The entry of a symbolic link
 */
export function linkEntry(target) {
  return LINK + target;
}

/**
 * @param {string} entry
 * @returns {{ hash: string, size: number } | null} null also for a malformed one
 */
function storedReference(entry) {
  if (!entry.startsWith(STORED)) return null;
  const match = /^([0-9a-f]{64}):(\d+)$/.exec(entry.slice(STORED.length));
  return match && { hash: match[1], size: Number(match[2]) };
}

/** @param {string} filePath @returns {string} The path without leading slashes */
export const withoutLeadingSlash = (filePath) => filePath.replace(/^\/+/, '');

/** @param {number} mode @param {boolean} executable @returns {number} As `chmod +x` or `-x` */
export const withExecutable = (mode, executable) =>
  executable ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;

/** Code of the error for a copy that could not be written, for example on a full disk. */
export const STORE_WRITE_FAILED = 'STORAGE_WRITE_FAILED';

const randomName = () => bytesToHex(crypto.getRandomValues(new Uint8Array(8)));

/**
 * @param {any} stats
 * @returns {boolean} True for a pipe, a socket or a device
 */
const isSpecial = (stats) =>
  stats.isFile?.() === false && !stats.isDirectory() && !stats.isSymbolicLink?.();

/** Largest file that can be read in one piece, in bytes. */
const MAX_FILE_SIZE = 2 ** 31 - 1;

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
    /** Set once an entry other than plain text was made, which 1.15.0 cannot read. */
    this.madeReference = false;
  }

  /**
   * @param {string} fullPath
   * @returns {Promise<any>} stat() of the path itself, null when there is nothing
   */
  async lstat(fullPath) {
    try {
      return await lstat(this.fs, fullPath);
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
   * @param {string} entry - Of a stored file
   * @returns {Promise<boolean>} True when a copy of that size is there
   */
  async isStored(entry) {
    const { hash, size } = /** @type {{ hash: string, size: number }} */ (storedReference(entry));
    return (await this.lstat(this.storedPath(hash)))?.size === size;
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
    this.madeReference = true;

    if (!(await this.readStored({ hash, size: bytes.length }))) {
      const target = this.storedPath(hash);
      const temporary = `${target}.tmp.${randomName()}`;
      try {
        await mkdirp(this.fs, path.dirname(target));
        await this.fs.promises.writeFile(temporary, bytes);
        await this.fs.promises.rename(temporary, target);
      } catch (error) {
        await this.fs.promises.unlink(temporary).catch(() => {});
        throw new JJError(
          STORE_WRITE_FAILED,
          `Could not store a copy of a file: ${error.message}. The files are unchanged`,
          { path: target, originalError: error }
        );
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
   *   there is no such file. Throws when the file was read but no copy could be
   *   stored: going on would lose what it holds
   */
  async capture(filePath, { like, inline = true } = {}) {
    const fullPath = path.join(this.dir, filePath);
    let stats = null;
    try {
      stats = await this.lstat(fullPath);
      // A directory in its place means that the file is gone. So does a pipe or a socket,
      // and reading one can wait forever.
      if (!stats || isSpecial(stats) || stats.isDirectory()) return null;
      if (stats.isSymbolicLink?.()) {
        this.madeReference = true;
        return { entry: linkEntry(await readLink(this.fs, fullPath)), stats };
      }

      const known = this.known.get(filePath);
      const stamp = [stats.mtimeMs, stats.ctimeMs, stats.size, stats.ino].join(' ');
      const mayInline = stats.size <= MAX_INLINE_SIZE && (inline || isInlineText(like));
      if (known?.stamp === stamp && !mayInline && (await this.isStored(known.entry))) {
        return { entry: known.entry, stats };
      }
      if (stats.size > MAX_FILE_SIZE) {
        throw new Error('it is larger than 2 GiB. Move it out of the repository directory');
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
      if (error.code === STORE_WRITE_FAILED) throw error;
      this.madeReference = true;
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
    if (isInlineText(entry) || linkTarget(entry) !== null) return true;
    const reference = storedReference(entry);
    return reference !== null && Boolean(await this.readStored(reference));
  }

  /**
   * Look for a linked directory above files. What is behind one is not part of the
   * repository, only the link is.
   *
   * @param {string} [dir] - Checked out here instead
   * @returns {(filePath: string) => Promise<string|null>} The first link on the way
   *   to a file. It remembers what it saw, so ask for a new one after a change
   */
  linkFinder(dir = this.dir) {
    /** @type {Map<string, string|null>} */
    const seen = new Map([
      ['.', null],
      ['/', null],
    ]);
    /** @type {(filePath: string) => Promise<string|null>} */
    const find = async (filePath) => {
      const parent = path.dirname(filePath);
      const known = seen.get(parent);
      if (known !== undefined) return known;
      let link = await find(parent);
      if (!link && (await this.lstat(path.join(dir, parent)))?.isSymbolicLink?.()) link = parent;
      seen.set(parent, link);
      return link;
    };
    return (filePath) => find(withSlashes(filePath));
  }

  /**
   * What has to go before a file can be written: the files in a directory with its name, or
   * what has the name of a directory that it is in. Also a directory that cannot be read,
   * and anything that is not a file, a link or a directory.
   *
   * @param {string} filePath - Path relative to the repository
   * @param {Set<string>} [directories] - Those found, to look at each one only once
   * @returns {Promise<string[]>}
   */
  async inTheWay(filePath, directories = new Set()) {
    for (let end = filePath.indexOf('/'); end > 0; end = filePath.indexOf('/', end + 1)) {
      const parent = filePath.slice(0, end);
      if (directories.has(parent)) continue;
      const stats = await this.lstat(path.join(this.dir, parent));
      if (!stats) return [];
      if (!stats.isDirectory()) return [parent];
      directories.add(parent);
    }
    const listFiles = async (/** @type {string} */ name) => {
      const stats = await this.lstat(path.join(this.dir, name));
      if (!stats?.isDirectory()) return [name];
      /** @type {string[]} */
      const found = [];
      const children = await this.fs.promises.readdir(path.join(this.dir, name)).catch(() => null);
      if (!children) return [name];
      for (const child of children) {
        found.push(...(await listFiles(`${name}/${child}`)));
      }
      return found;
    };
    const stats = await this.lstat(path.join(this.dir, filePath));
    if (stats?.isDirectory()) return await listFiles(filePath);
    return stats && isSpecial(stats) ? [filePath] : [];
  }

  /**
   * @param {string} filePath - Path relative to the repository
   * @returns {Promise<boolean>} Whether a snapshot can hold all of what is there. It is
   *   looked at first, and only then read
   */
  async canCapture(filePath) {
    const stats = await this.lstat(path.join(this.dir, filePath));
    if (!stats || stats.isDirectory() || isSpecial(stats)) return false;
    const captured = await this.capture(filePath);
    return Boolean(captured && !captured.error);
  }

  /**
   * @param {string} filePath - Path relative to the repository
   * @param {string} [dir] - Checked out here instead
   * @returns {Promise<string|null>} See linkFinder()
   */
  async linkAbove(filePath, dir) {
    return this.linkFinder(dir)(filePath);
  }

  /**
   * @param {string} filePath - Path relative to the repository
   * @returns {Promise<string[]|null>} The path itself and, when it is a symbolic
   *   link, what that leads to. null when a directory on the way is a link, or when
   *   it leads to a place outside the repository
   */
  async followLinks(filePath) {
    if (!isWorkingCopyPath(filePath) || (await this.linkAbove(filePath))) return null;
    const stats = await this.lstat(path.join(this.dir, filePath));
    if (!stats?.isSymbolicLink?.()) return [filePath];
    const paths = await this.readLinks(filePath);
    const real = await this.realPath(filePath);
    if (real === undefined) return paths;
    if (real === null || !isWorkingCopyPath(real)) return null;
    return paths ?? [filePath, real];
  }

  /**
   * Follow links by their text. Only where that is what the system does: `a/..` is
   * not the directory of `a` when `a` is a link.
   *
   * @param {string} filePath
   * @returns {Promise<string[]|null>} Every path on the way, null when not sure
   */
  async readLinks(filePath) {
    /** @type {string[]} */
    const paths = [];
    for (let at = filePath; ;) {
      if (!isWorkingCopyPath(at) || paths.includes(at) || (await this.linkAbove(at))) return null;
      paths.push(at);
      const fullPath = path.join(this.dir, at);
      if (!(await this.lstat(fullPath))?.isSymbolicLink?.()) return paths;
      let target = await readLink(this.fs, fullPath);
      const dir = withSlashes(this.dir);
      const inside = target.startsWith(`${dir}/`);
      if (inside) target = target.slice(dir.length + 1);
      else if (target.startsWith('/')) return null;
      const names = target.split('/').filter((name) => name !== '' && name !== '.');
      const goesBack = names.some((name, i) => i > 0 && name === '..' && names[i - 1] !== '..');
      if (goesBack || target.includes('\\')) return null;
      at = path.join(inside ? '' : path.dirname(at), ...names);
    }
  }

  /**
   * Where a path leads to according to the filesystem.
   *
   * @param {string} filePath - Path relative to the repository
   * @returns {Promise<string|null|undefined>} Relative to the repository, null when
   *   it is outside, undefined when the filesystem cannot tell
   */
  async realPath(filePath) {
    const { promises } = this.fs;
    if (!promises.realpath) return undefined;
    const fullPath = path.join(this.dir, filePath);
    try {
      const root = withSlashes(await promises.realpath(this.dir)).replace(/\/$/, '');
      const real = (await this.lstat(fullPath))
        ? await promises.realpath(fullPath)
        : path.join(
            await promises.realpath(path.dirname(fullPath)),
            String(fullPath.split('/').at(-1))
          );
      const slashed = withSlashes(real);
      return slashed.startsWith(`${root}/`) ? slashed.slice(root.length + 1) : null;
    } catch {
      return undefined;
    }
  }

  /**
   * Remove a directory that holds nothing but directories. With anything else in it, or a
   * `.git` or `.jj` at any depth, nothing is removed: Git needs the empty ones in there.
   *
   * @param {string} fullPath
   */
  async removeEmptyDirectories(fullPath) {
    const { promises } = this.fs;
    /** @type {string[]} */
    const found = [];
    const isEmpty = async (/** @type {string} */ place) => {
      if (!isWorkingCopyPath(String(place.split('/').at(-1)), false)) return false;
      if (!(await this.lstat(place))?.isDirectory()) return false;
      for (const name of await promises.readdir(place)) {
        if (!(await isEmpty(`${place}/${name}`))) return false;
      }
      found.push(place); // after those in it
      return true;
    };
    if (!(await isEmpty(fullPath))) return;
    for (const place of found) await promises.rmdir?.(place).catch(() => {});
  }

  /**
   * Write what an entry stands for to a file, replacing a symbolic link
   * itself and not the file it points to. The file has either its old or its new
   * content at any time, also when the disk is full or the process ends.
   *
   * @param {string} fullPath
   * @param {string} entry
   * @param {number} [mode] - Permissions, when there is no file yet
   * @param {boolean} [executable] - Whether it has to be, whatever it was
   * @returns {Promise<void>}
   */
  async write(fullPath, entry, mode, executable) {
    const { promises } = this.fs;
    const target = linkTarget(entry);
    const data = isInlineText(entry) || target !== null ? entry : await this.bytes(entry);
    await mkdirp(this.fs, path.dirname(fullPath));

    let there = await this.lstat(fullPath);
    if (there?.isDirectory()) {
      await this.removeEmptyDirectories(fullPath);
      there = null;
    }
    const isLink = Boolean(there?.isSymbolicLink?.());
    // Before the file gets its name, as this can stop right after that.
    let wanted = there ? (isLink ? undefined : there.mode & 0o777) : mode;
    if (executable) wanted = withExecutable(wanted ?? 0o666, true);
    else if (executable === false && wanted) wanted = withExecutable(wanted, false);
    if (target !== null) {
      if (there) await promises.unlink(fullPath);
      await promises.symlink(target, fullPath).catch(async (/** @type {any} */ error) => {
        // Windows: a junction needs no special right, and is what this one may be.
        if (error.code !== 'EPERM' || !/^[a-z]:[\\/]/i.test(target)) throw error;
        await promises.symlink(target, fullPath, 'junction');
      });
      return;
    }

    // Not next to the file, where a leftover would become part of the change.
    const temporary = `${this.storeDir}/checkout.tmp.${randomName()}`;
    try {
      await mkdirp(this.fs, this.storeDir);
      await promises.writeFile(temporary, data, ...(wanted ? [{ mode: wanted }] : []));
      // The umask is only for a new file.
      if (there && !isLink && wanted && promises.chmod) await promises.chmod(temporary, wanted);
      await promises.rename(temporary, fullPath);
    } catch (error) {
      await promises.unlink(temporary).catch(() => {});
      if (['ENOSPC', 'EDQUOT', 'EFBIG', 'EIO', 'EROFS'].includes(error.code)) throw error;
      // The directory may be read-only or on another disk, or the file open in
      // another program, while the file itself can be written.
      if (isLink) await promises.unlink(fullPath);
      await promises.writeFile(fullPath, data);
    }
  }
}
