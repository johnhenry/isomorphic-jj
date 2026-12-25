/**
 * WorkingCopy - Manages working copy state and file tracking
 *
 * Tracks file states (mtime, size, mode) for efficient modification detection.
 */

import { JJError } from '../utils/errors.js';
import { isWorkingCopyPath, validateChangeId, validatePath } from '../utils/validation.js';

/** Size of a tracked file that no snapshot has seen: snapshot() reports it as added. */
export const NOT_RECORDED = -1;

/**
 * Normalize an mtime value to a millisecond epoch number so two stat()
 * results (or a stat() result and a stored value) can be compared by VALUE
 * instead of by object identity (see issue #41).
 *
 * `fs.promises.stat()` returns a fresh `Date` instance on every call, so two
 * separate stats of the same unchanged file are never `===`/`!==`-equal even
 * when the underlying timestamp is identical. Additionally, once a tracked
 * mtime has been through a `JSON.stringify`/`JSON.parse` round-trip (Storage
 * persists working-copy state as JSON), a `Date` becomes an ISO string, not a
 * `Date` — so the stored side of the comparison may be a `Date`, a plain
 * epoch-ms number (this module now stores numbers going forward), or an ISO
 * string (older/reloaded-from-disk state). This normalizes all three to a
 * comparable number.
 *
 * Deliberately duck-types the Date case (`typeof value.getTime ===
 * 'function'`) instead of `value instanceof Date`: Node's built-in `fs`
 * module constructs `Stats.mtime` using its own realm's `Date`, which is not
 * always the same `Date` constructor as this module's under test runners
 * that sandbox each test file in its own VM context (observed under Jest
 * with `--experimental-vm-modules`) — there, a real `Date` instance from
 * `fs.promises.stat()` fails `instanceof Date` here even though it's a
 * genuine Date. Duck-typing survives that realm mismatch.
 *
 * @param {Date|number|string|undefined} value
 * @returns {number}
 */
function mtimeMs(value) {
  if (value === null || value === undefined) return NaN;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return new Date(value).getTime();
  // Per the type contract above, anything left is Date-like -- duck-typed
  // (see the comment above) rather than `instanceof Date`, so no runtime
  // check is needed here either; a value outside this contract is a caller
  // bug, not something to silently coerce.
  return /** @type {any} */ (value).getTime();
}

export class WorkingCopy {
  /**
   * @param {Storage} storage - Storage manager instance
   * @param {any} fs - Filesystem implementation
   * @param {string} dir - Repository directory
   * @param {string} [workspaceId='default'] - Workspace identifier
   */
  constructor(storage, fs, dir, workspaceId = 'default') {
    this.storage = storage;
    this.fs = fs;
    this.dir = dir;
    this.workspaceId = workspaceId;
    this.state = null;
    /** @type {string[]} Files that the last snapshot() found and cannot record */
    this.refused = [];
    /**
     * Paths of the submodules of the change that is checked out. Nothing in them is a
     * file of the change.
     * @type {string[]}
     */
    this.submodules = [];

    /**
     * Names that are links in the change that is checked out, or in its parents.
     * @type {Set<string>}
     */
    this.links = new Set();
  }

  /**
   * Initialize working copy state
   *
   * @param {string} changeId - Initial change ID
   * @param {string} [operationId] - Operation ID that created this state
   */
  async init(changeId, operationId = '') {
    validateChangeId(changeId);

    this.state = {
      version: 1,
      workspaceId: this.workspaceId,
      changeId,
      operation: operationId,
      fileStates: {},
      sparsePatterns: [], // Empty array = full checkout
    };

    await this.save();
  }

  /**
   * Load working copy state from storage
   *
   * Workspace-specific path: working_copy/workspace_id/state.json
   */
  async load() {
    const workspacePath = `working_copy/${this.workspaceId}/state.json`;
    const data = await this.storage.read(workspacePath);

    if (!data) {
      throw new JJError('STORAGE_CORRUPT', `${workspacePath} not found`, {
        suggestion:
          'Initialize repository with init(). When there is a repository that lost this ' +
          'file, init() leaves it alone and says what to do',
        workspaceId: this.workspaceId,
      });
    }

    if (data.version !== 1) {
      throw new JJError(
        'STORAGE_VERSION_MISMATCH',
        `Unsupported working copy version: ${data.version}`,
        {
          version: data.version,
          suggestion: 'Upgrade isomorphic-jj or run migration tool',
        }
      );
    }

    this.state = data;
  }

  /**
   * Save working copy state to storage
   *
   * Workspace-specific path: working_copy/workspace_id/state.json
   */
  async save() {
    const workspacePath = `working_copy/${this.workspaceId}/state.json`;
    await this.storage.write(workspacePath, this.state);
  }

  /**
   * Get current working copy state
   *
   * @returns {Promise<Record<string, any>>} Working copy state
   */
  async getState() {
    if (!this.state) {
      await this.load();
    }
    return this.state;
  }

  /**
   * Get current change ID
   *
   * @returns {string} Current change ID
   */
  getCurrentChangeId() {
    if (!this.state) {
      throw new JJError('WORKING_COPY_NOT_LOADED', 'Working copy state not loaded', {
        suggestion: 'Call load() or init() first',
      });
    }
    return this.state.changeId;
  }

  /**
   * Set current change ID
   *
   * @param {string} changeId - New change ID
   */
  async setCurrentChange(changeId) {
    validateChangeId(changeId);

    if (!this.state) {
      await this.load();
    }

    this.state.changeId = changeId;
    await this.save();
  }

  /**
   * Track a file in the working copy
   *
   * @param {string} path - File path relative to repo root
   * @param {Object} fileState - File state (mtime, size, mode, hash)
   */
  async trackFile(path, fileState) {
    path = validatePath(path); // Normalize path

    if (!this.state) {
      await this.load();
    }

    this.state.fileStates[path] = fileState;
    await this.save();
  }

  /**
   * Track files that are about to be written, so that they are known also when
   * writing them stops halfway.
   *
   * @param {string[]} paths
   */
  async expectFiles(paths) {
    const states = this.state.fileStates;
    const unknown = paths.filter((path) => !Object.prototype.hasOwnProperty.call(states, path));
    for (const path of unknown) states[path] = { size: NOT_RECORDED };
    if (unknown.length > 0) await this.save();
  }

  /**
   * Untrack a file from the working copy
   *
   * @param {string} path - File path to untrack
   */
  async untrackFile(path) {
    path = validatePath(path); // Normalize path

    if (!this.state) {
      await this.load();
    }

    delete this.state.fileStates[path];
    await this.save();
  }

  /**
   * Remember which files are executable, also after they are untracked, so that
   * bringing one back can make it executable again.
   *
   * @param {Map<string, boolean>} seen - path -> executable; other paths keep
   *   what is known about them
   */
  async rememberExecutables(seen) {
    const before = this.state.executables || [];
    const now = new Set(before);
    for (const [path, executable] of seen) {
      if (executable) now.add(path);
      else now.delete(path);
    }
    if (now.size === before.length && before.every((/** @type {string} */ p) => now.has(p))) return;
    this.state.executables = [...now];
    await this.save();
  }

  /**
   * @param {string} path
   * @returns {boolean}
   */
  wasExecutable(path) {
    return (this.state.executables || []).includes(path);
  }

  /**
   * Remember the permissions of files that not everybody may read, so that one that is
   * brought back does not get open to all.
   *
   * @param {Map<string, number>} seen - path -> mode; other paths keep what is known
   */
  async rememberModes(seen) {
    const modes = { ...this.state.modes };
    let isChanged = false;
    for (const [path, mode] of seen) {
      const own = mode & 0o004 ? undefined : mode & 0o777;
      const known = Object.prototype.hasOwnProperty.call(modes, path) ? modes[path] : undefined;
      if (known === own) continue;
      isChanged = true;
      if (own === undefined) delete modes[path];
      else modes[path] = own;
    }
    if (!isChanged) return;
    this.state.modes = modes;
    await this.save();
  }

  /**
   * @param {string} path
   * @returns {number|undefined} Its permissions, if not everybody may read it
   */
  modeOf(path) {
    const modes = this.state.modes || {};
    return Object.prototype.hasOwnProperty.call(modes, path) ? modes[path] : undefined;
  }

  /**
   * Get list of modified files
   *
   * Uses mtime + size comparison for fast detection.
   *
   * @returns {Promise<Array<string>>} Array of modified file paths
   */
  async getModifiedFiles() {
    if (!this.state) {
      await this.load();
    }

    const modified = [];

    for (const [path, tracked] of Object.entries(this.state.fileStates)) {
      const fullPath = `${this.dir}/${path}`;

      try {
        const stats = await this.fs.promises.stat(fullPath);

        // Fast path: check mtime and size. Compare by VALUE (see mtimeMs
        // above) — comparing the raw stat()/stored values with !== is
        // always "different" even when nothing changed (issue #41).
        if (mtimeMs(stats.mtime) !== mtimeMs(tracked.mtime) || stats.size !== tracked.size) {
          modified.push(path);
        }
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
          // File was deleted, or its directory became a file
          modified.push(path);
        } else {
          throw new JJError('STORAGE_READ_FAILED', `Failed to stat ${path}: ${error.message}`, {
            path: fullPath,
            originalError: error,
          });
        }
      }
    }

    return modified;
  }

  /**
   * Recursively walk the working directory on disk and return every file path
   * relative to the repo root (v1.6).
   *
   * This is the foundation of automatic snapshotting: unlike listFiles() (which
   * only returns files already tracked in state), this discovers files created
   * out-of-band (editors, shell, git checkout). The .git and .jj metadata dirs
   * and node_modules are always excluded, and so is a Git repository in a
   * subdirectory, such as a submodule, as in Git and jj. One that has tracked files
   * already is not, unless it is in `submodules`.
   *
   * @param {object} [opts]
   * @param {string[]} [opts.exclude] - Additional top-level directory/file names to skip
   * @returns {Promise<Array<string>>} Repo-relative file paths (forward-slash separated)
   */
  async walk(opts = {}) {
    const exclude = new Set(['.git', '.jj', 'node_modules', ...(opts.exclude || [])]);
    /** @type {string[]} */
    const results = [];
    const hasTracked = (/** @type {string} */ prefix) =>
      !this.submodules.includes(prefix) &&
      Object.keys(this.state?.fileStates || {}).some((name) => name.startsWith(`${prefix}/`));

    /**
     * @param {string} current - Absolute directory path
     * @param {string} prefix - Repo-relative prefix
     */
    const recurse = async (current, prefix) => {
      /** @type {string[]} */
      let entries;
      try {
        entries = await this.fs.promises.readdir(current);
      } catch {
        return; // not a readable directory
      }
      if (prefix && entries.includes('.git') && !hasTracked(prefix)) return;
      for (const name of entries) {
        if (exclude.has(name)) continue;
        const full = `${current}/${name}`;
        const rel = prefix ? `${prefix}/${name}` : name;
        let stats;
        if (this.links.has(rel) && (await this.lstat(full))?.isSymbolicLink?.()) {
          results.push(rel);
          continue;
        }
        try {
          stats = await this.fs.promises.stat(full);
        } catch {
          // Some in-memory filesystems don't materialize directory entries;
          // treat an unstattable name as a possible directory and recurse.
          await recurse(full, rel);
          continue;
        }
        if (stats.isDirectory()) {
          await recurse(full, rel);
        } else if (stats.isFile()) {
          results.push(rel);
        }
      }
    };

    await recurse(this.dir, '');
    return results;
  }

  /**
   * @param {string} fullPath
   * @returns {Promise<any>} Its stats, of the link itself for a link, or null
   */
  async lstat(fullPath) {
    const { promises } = this.fs;
    return await (promises.lstat || promises.stat).call(promises, fullPath).catch(() => null);
  }

  /**
   * Snapshot the working directory: scan the disk, then reconcile tracked file
   * state with what actually exists (v1.6, mirrors jj's snapshot-before-command).
   *
   * Newly-seen files are tracked, changed files (by mtime/size) are updated, and
   * tracked-but-missing files are untracked. Sparse patterns are honored.
   *
   * @param {object} [opts]
   * @param {string[]} [opts.exclude] - Additional names to skip while walking
   * @returns {Promise<{added: string[], modified: string[], deleted: string[]}>}
   */
  async snapshot(opts = {}) {
    if (!this.state) {
      await this.load();
    }

    const onDisk = await this.walk(opts);
    const trackedBefore = new Set(Object.keys(this.state.fileStates));
    const seen = new Set();
    /** @type {string[]} */
    const added = [];
    /** @type {string[]} */
    const modified = [];

    /** @type {string[]} */
    const refused = [];

    for (const rel of onDisk) {
      // Respect sparse checkout: don't snapshot files outside the sparse set.
      if (!this.matchesSparsePatterns(rel)) continue;
      if (!isWorkingCopyPath(rel)) {
        refused.push(rel);
        continue;
      }
      seen.add(rel);

      let stats;
      try {
        const fullPath = `${this.dir}/${rel}`;
        if (this.links.has(rel)) stats = await this.lstat(fullPath);
        if (!stats?.isSymbolicLink?.()) stats = await this.fs.promises.stat(fullPath);
      } catch {
        continue;
      }

      const prev = this.state.fileStates[rel];
      // Store mtime as a plain epoch-ms number (not the raw stat() value):
      // numbers round-trip through JSON exactly, so state reloaded from disk
      // later compares identically to state still cached in-memory. Goes
      // through mtimeMs() rather than assuming `.getTime()` exists directly —
      // some fs implementations (e.g. the in-memory mock used in tests)
      // return mtime as a plain epoch-ms number already, not a Date (see
      // mtimeMs above and issue #41).
      const next = { mtime: mtimeMs(stats.mtime), size: stats.size, mode: stats.mode };

      if (!prev || prev.size === NOT_RECORDED) {
        this.state.fileStates[rel] = next;
        added.push(rel);
      } else if (mtimeMs(stats.mtime) !== mtimeMs(prev.mtime) || prev.size !== stats.size) {
        this.state.fileStates[rel] = next;
        modified.push(rel);
      }
    }

    const unreported = refused.filter((rel) => !this.refused.includes(rel));
    if (unreported.length > 0) {
      const more = unreported.length > 5 ? ` and ${unreported.length - 5} more` : '';
      console.warn(
        `Not recorded, as Windows or macOS would take the name for something else: ${unreported.slice(0, 5).join(', ')}${more}`
      );
    }
    this.refused = refused;

    /** @type {string[]} */
    const deleted = [];
    for (const rel of trackedBefore) {
      if (!seen.has(rel)) {
        delete this.state.fileStates[rel];
        // Tracked by an older version: it is still there.
        if (!refused.includes(rel)) deleted.push(rel);
      }
    }

    await this.save();
    return { added, modified, deleted };
  }

  /**
   * List all tracked files in working copy
   *
   * @returns {Promise<Array<string>>} Array of tracked file paths
   */
  async listFiles() {
    if (!this.state) {
      await this.load();
    }

    return Object.keys(this.state.fileStates);
  }

  /**
   * Clear all file states
   */
  async clearFileStates() {
    if (!this.state) {
      await this.load();
    }

    this.state.fileStates = {};
    await this.save();
  }

  /**
   * Get sparse patterns
   *
   * @returns {string[]} Array of sparse patterns
   */
  getSparsePatterns() {
    if (!this.state) {
      throw new JJError('WORKING_COPY_NOT_LOADED', 'Working copy state not loaded', {
        suggestion: 'Call load() or init() first',
      });
    }

    // Return empty array if not set (full checkout)
    return this.state.sparsePatterns || [];
  }

  /**
   * Set sparse patterns
   *
   * @param {string[]} patterns - Array of sparse patterns
   */
  async setSparsePatterns(patterns) {
    if (!this.state) {
      await this.load();
    }

    this.state.sparsePatterns = patterns;
    // Note: save() is called by the caller (repository API)
  }

  /**
   * Check if a file path matches sparse patterns
   *
   * @param {string} filePath - File path to check
   * @returns {boolean} True if file should be materialized
   */
  matchesSparsePatterns(filePath) {
    const patterns = this.getSparsePatterns();

    // Empty patterns = full checkout (all files match)
    if (patterns.length === 0) {
      return true;
    }

    // Check if file matches any pattern
    for (const pattern of patterns) {
      if (this._matchesPattern(filePath, pattern)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Simple glob pattern matching
   *
   * @private
   * @param {string} path - File path
   * @param {string} pattern - Glob pattern
   * @returns {boolean} True if path matches pattern
   */
  _matchesPattern(path, pattern) {
    // Exact match
    if (path === pattern) {
      return true;
    }

    // Directory match (pattern ending with /)
    if (pattern.endsWith('/') && path.startsWith(pattern)) {
      return true;
    }

    // Glob patterns
    if (pattern.includes('*')) {
      // Convert glob to regex
      const regexPattern = pattern
        .replace(/\./g, '\\.')
        .replace(/\*\*/g, '___DOUBLESTAR___')
        .replace(/\*/g, '[^/]*')
        .replace(/___DOUBLESTAR___/g, '.*');

      const regex = new RegExp(`^${regexPattern}$`);
      return regex.test(path);
    }

    return false;
  }
}
