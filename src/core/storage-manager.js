/**
 * Storage Manager for isomorphic-jj
 *
 * Manages JSON storage in .jj directory with atomic writes and caching.
 */

import { JJError } from '../utils/errors.js';
import { KeyedMutex } from '../utils/mutex.js';
import { isMetadataError } from '../utils/metadata-fs.js';
import { mkdirp } from '../utils/mkdirp.js';
import { isBusy, settled } from '../utils/settled.js';

/** What a killed process leaves behind while it replaces a file. Nothing else has such a name. */
const TEMPORARY = /\.tmp\.[0-9a-z.-]+$/i;
const DAY = 24 * 60 * 60 * 1000;

export class Storage {
  /**
   * @param {any} fs - Filesystem implementation (Node fs, LightningFS, etc.)
   * @param {string} dir - Repository directory path
   */
  constructor(fs, dir) {
    this.fs = fs;
    this.dir = dir;
    this.jjDir = `${dir}/.jj`;
    this.repoDir = `${dir}/.jj/repo`; // Core repo data
    this.workingCopyDir = `${dir}/.jj/working_copy`; // Default workspace working copy
    this.cache = new Map();
    /** Of the files in `cache`, see versionOf(). @type {Map<string, string|null>} */
    this.versions = new Map();

    // Serializes write()/appendLine() critical sections per path so that
    // concurrent same-process callers (e.g. a user command racing
    // BackgroundOps's autosnapshot) can't interleave a read-modify-write
    // cycle and silently lose an update. This only protects callers that
    // share this Storage instance — cross-process locking is out of scope.
    this._locks = new KeyedMutex();

    /**
     * Paths whose content undo() has to be able to bring back.
     * @type {Set<string>}
     */
    this.undoPaths = new Set();
    /**
     * What each of those paths held before its first write since the last
     * recorded operation (`null`: it did not exist).
     * @type {Map<string, any>}
     */
    this.beforeImages = new Map();
    /** Whether .jj has its .gitignore. */
    this.isHidden = false;
  }

  /**
   * Keep what `path` holds now, unless a write since the last recorded
   * operation already did. Read from the filesystem, not from the cache:
   * callers change cached objects in place before they write them.
   *
   * @param {string} path - Relative path within .jj/
   * @returns {Promise<boolean>} Whether it is kept only now
   */
  async keepBeforeImage(path) {
    if (!this.undoPaths.has(path) || this.beforeImages.has(path)) return false;
    let before = null;
    try {
      before = JSON.parse(await this.text(path));
    } catch (error) {
      if (isBusy(error)) throw error;
      // Missing or damaged: there is nothing to bring back.
    }
    this.beforeImages.set(path, before);
    return true;
  }

  /**
   * Hand over the before images and start again.
   *
   * @returns {Map<string, any>}
   */
  takeBeforeImages() {
    const taken = this.beforeImages;
    this.beforeImages = new Map();
    return taken;
  }

  /**
   * Initialize .jj directory structure (JJ workspace model)
   *
   * Structure:
   * .jj/
   *   repo/           - Core repository data (shared by all workspaces)
   *     store/        - Change graph, operations, bookmarks
   *   working_copy/   - Default workspace working copy state
   */
  async init() {
    try {
      // Create main directories
      await mkdirp(this.fs, this.jjDir);
      await mkdirp(this.fs, this.repoDir);
      await mkdirp(this.fs, this.workingCopyDir);

      // Create repo subdirectories
      await mkdirp(this.fs, `${this.repoDir}/store`);
      await mkdirp(this.fs, `${this.repoDir}/op_log`);
      await mkdirp(this.fs, `${this.repoDir}/conflicts`);

      // Create default workspace directory
      await mkdirp(this.fs, `${this.workingCopyDir}/default`);
    } catch (error) {
      throw new JJError(
        'STORAGE_INIT_FAILED',
        `Failed to initialize .jj directory: ${error.message}`,
        {
          dir: this.jjDir,
          originalError: error,
        }
      );
    }
  }

  /**
   * Delete temporary files that are older than a day. Newer ones can be in use by another
   * process. It never fails: the next one that opens the repository tries again.
   *
   * @returns {Promise<void>}
   */
  async removeLeftovers() {
    const { promises } = this.fs;
    const namesIn = (/** @type {string} */ dir) =>
      promises.readdir(dir).catch(() => /** @type {string[]} */ ([]));
    const store = `${this.repoDir}/store`;
    const shards = (await namesIn(`${store}/files`)).filter((/** @type {string} */ name) =>
      /^[0-9a-f]{2}$/.test(name)
    );
    const places = [
      ...[this.jjDir, this.repoDir, store, `${this.repoDir}/op_log`, `${this.repoDir}/conflicts`],
      ...[this.workingCopyDir, `${this.workingCopyDir}/default`, `${store}/files`],
      ...shards.map((/** @type {string} */ name) => `${store}/files/${name}`),
    ];
    for (const place of places) {
      for (const name of await namesIn(place)) {
        if (!TEMPORARY.test(name)) continue;
        try {
          const stats = await (promises.lstat || promises.stat).call(promises, `${place}/${name}`);
          const isOld = Date.now() - new Date(stats.mtime).getTime() > DAY;
          if (isOld && stats.isFile()) await promises.unlink(`${place}/${name}`);
        } catch {
          // Gone meanwhile, or the repository is read-only.
        }
      }
    }
  }

  /** @param {string} path - Relative path from .jj directory @returns {Promise<string>} */
  text(path) {
    const file = `${this.jjDir}/${path}`;
    return settled(this.fs, file, () => this.fs.promises.readFile(file, 'utf8'));
  }

  /**
   * Read and parse JSON file
   *
   * @param {string} path - Relative path from .jj directory
   * @returns {Promise<Object|null>} Parsed JSON or null if file doesn't exist
   */
  async read(path) {
    const version = await this.versionOf(path);
    // Another process, or another instance, may have written it.
    if (this.cache.has(path) && [null, version].includes(this.versions.get(path) ?? null)) {
      return this.cache.get(path);
    }

    try {
      const data = JSON.parse(await this.text(path));
      this.cache.set(path, data);
      this.versions.set(path, version);
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw this.readFailed(path, error);
    }
  }

  /**
   * @param {string} path - Relative path from .jj directory
   * @param {any} error
   * @returns {Error}
   */
  readFailed(path, error) {
    if (error instanceof JJError) return error;
    return new JJError('STORAGE_READ_FAILED', `Failed to read ${path}: ${error.message}`, {
      path: `${this.jjDir}/${path}`,
      originalError: error,
    });
  }

  /**
   * @param {string} path - Relative path from .jj directory
   * @returns {Promise<string|null>} Different after every write, empty when there is no file,
   *   null when the filesystem does not know
   */
  async versionOf(path) {
    const file = `${this.jjDir}/${path}`;
    try {
      const { ino, size, mtimeMs } = await settled(this.fs, file, () =>
        this.fs.promises.stat(file)
      );
      return mtimeMs === undefined ? null : `${ino} ${size} ${mtimeMs}`;
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return '';
      // Not null: what is in the cache would count as the newest then.
      if (error.code) throw this.readFailed(path, error);
      return null;
    }
  }

  /**
   * Write JSON file atomically
   *
   * @param {string} path - Relative path from .jj directory
   * @param {Object|string} data - Data to write (object will be stringified)
   */
  async write(path, data) {
    return this._locks.run(path, () => this._writeLocked(path, data));
  }

  /**
   * Unlocked implementation of write(). Only call this from within a
   * `this._locks.run(path, ...)` critical section (directly from write()
   * itself, or from appendLine() which holds the same path's lock already).
   *
   * @param {string} path - Relative path from .jj directory
   * @param {Object|string} data - Data to write (object will be stringified)
   */
  async _writeLocked(path, data) {
    const fullPath = `${this.jjDir}/${path}`;
    // Random suffix (not just a millisecond timestamp) so two concurrent
    // writes to the same path never collide on the temp filename — a
    // collision would let one write's error-cleanup unlink() delete the
    // other's still in-flight temp file.
    const tmpSuffix =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    const tmpPath = `${fullPath}.tmp.${Date.now()}.${tmpSuffix}`;
    const jsonData = typeof data === 'string' ? data : JSON.stringify(data, null, 2);

    let isKeptNow = false;
    try {
      isKeptNow = await this.keepBeforeImage(path);
      // Ensure parent directory exists
      const dirPath = fullPath.substring(0, fullPath.lastIndexOf('/'));
      await mkdirp(this.fs, dirPath);
      await this._hideFromGit();

      // Write to temp file
      await this.fs.promises.writeFile(tmpPath, jsonData, 'utf8');

      // Atomic rename. Windows refuses it while another process has the file open.
      await settled(this.fs, fullPath, () => this.fs.promises.rename(tmpPath, fullPath));

      // Update cache
      if (typeof data !== 'string') {
        const version = await this.versionOf(path).catch(() => '');
        this.cache.set(path, data);
        this.versions.set(path, version); // An empty one is another one at the next look
      }
    } catch (error) {
      // Nothing was written. Another process may change the file before the next write.
      if (isKeptNow) this.beforeImages.delete(path);
      // Clean up temp file
      try {
        await this.fs.promises.unlink(tmpPath);
      } catch {
        // Best-effort cleanup; ignore if the temp file is already gone.
      }

      if (isMetadataError(error)) throw error;
      throw new JJError('STORAGE_WRITE_FAILED', `Failed to write ${path}: ${error.message}`, {
        path: fullPath,
        originalError: error,
      });
    }
  }

  /**
   * Keep .jj out of `git add .`, as jj does. Git may come later than init(), and a
   * repository made by 2.0.0 or earlier without Git does not have the file.
   *
   * @returns {Promise<void>}
   */
  async _hideFromGit() {
    if (this.isHidden) return;
    const file = `${this.jjDir}/.gitignore`;
    try {
      await this.fs.promises.stat(file);
    } catch (error) {
      if (error.code !== 'ENOENT') return;
      await this.fs.promises.writeFile(file, '/*\n');
    }
    this.isHidden = true;
  }

  /**
   * Read JSONL file (newline-delimited JSON)
   *
   * @param {string} path - Relative path from .jj directory
   * @returns {Promise<Array<any>>} Array of parsed JSON objects
   */
  async readLines(path) {
    try {
      const content = await this.text(path);
      return content
        .trim()
        .split('\n')
        .filter((/** @type {any} */ line) => line.length > 0)
        .map((/** @type {any} */ line) => JSON.parse(line));
    } catch (error) {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw this.readFailed(path, error);
    }
  }

  /**
   * Append line to JSONL file
   *
   * @param {string} path - Relative path from .jj directory
   * @param {string} line - JSON string to append
   */
  async appendLine(path, line) {
    const fullPath = `${this.jjDir}/${path}`;

    try {
      // Hold the same per-path lock write() uses for the *entire*
      // read-modify-write cycle (not just the write half). Without this,
      // two concurrent appendLine() calls on the same path can both read
      // the pre-append content, and the loser's write silently drops its
      // line even though both calls report success.
      await this._locks.run(path, async () => {
        // Read existing content
        let existing = '';
        try {
          existing = await this.text(path);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }

        // Write atomically (already inside this path's lock, so use the
        // unlocked implementation to avoid deadlocking on a non-reentrant
        // per-key mutex).
        await this._writeLocked(path, existing + line + '\n');
      });
    } catch (error) {
      if (isMetadataError(error)) throw error;
      throw new JJError('STORAGE_WRITE_FAILED', `Failed to append to ${path}: ${error.message}`, {
        path: fullPath,
        originalError: error,
      });
    }
  }

  /**
   * Check if file exists
   *
   * @param {string} path - Relative path from .jj directory
   * @returns {Promise<boolean>}
   */
  async exists(path) {
    const fullPath = `${this.jjDir}/${path}`;

    try {
      await settled(this.fs, fullPath, () => this.fs.promises.stat(fullPath));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Invalidate cache
   *
   * @param {string} [path] - Specific path to invalidate, or all if not provided
   */
  invalidateCache(path) {
    if (path) {
      this.cache.delete(path);
    } else {
      this.cache.clear();
    }
  }
}
