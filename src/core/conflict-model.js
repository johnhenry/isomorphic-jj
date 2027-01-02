/**
 * ConflictModel - First-class conflict handling
 *
 * In JJ, conflicts are not errors but structured data that can be:
 * - Stored in commits
 * - Rebased along with changes
 * - Resolved incrementally
 * - Committed and shared
 *
 * This matches JJ's philosophy: conflicts never block you.
 */

import * as path from '../utils/posix-path.js';
import { JJError } from '../utils/errors.js';
import { isBytes } from '../utils/bytes.js';
import { generateId } from '../utils/id-generation.js';
import { isWorkingCopyPath } from '../utils/validation.js';
import { entryOf, isInlineText, linkTarget } from './file-contents.js';
import { filesAt, isAt } from './file-or-directory.js';
import { mkdirp } from '../utils/mkdirp.js';
import { isBusy } from '../utils/settled.js';

/**
 * Conflict types supported by JJ
 */
export const ConflictType = {
  CONTENT: 'content', // File content conflicts (3-way merge)
  PATH: 'path', // Path/rename conflicts
  DELETE_MODIFY: 'delete-modify', // File deleted in one side, modified in other
  MODIFY_DELETE: 'modify-delete', // File modified in one side, deleted in other
  ADD_ADD: 'add-add', // Same path added in both sides
};

/**
 * ConflictModel manages conflict detection, storage, and resolution
 */
export class ConflictModel {
  /**
   * @param {any} storage
   * @param {any} fs
   * @param {any} [mergeDriverRegistry]
   * @param {import('./file-contents.js').FileContents|null} [contents] - Needed for
   *   snapshot entries that are not plain text
   */
  constructor(storage, fs, mergeDriverRegistry = null, contents = null) {
    this.storage = storage;
    this.fs = fs;
    /** @type {any} */
    this.mergeDriverRegistry = mergeDriverRegistry; // v0.5: merge drivers
    this.contents = contents;
    this.conflicts = new Map(); // conflictId -> Conflict
    this.fileConflicts = new Map(); // path -> conflictId
    /** While together() runs: nothing is written, and it is not loaded again. */
    this.isHeld = false;
    this.isUnsaved = false;
  }

  /**
   * Write the conflicts once, when `write` is done. Until then a stop leaves them as they were.
   *
   * @template T
   * @param {() => Promise<T>} write - Saves the changes that the conflicts are in
   * @returns {Promise<T>}
   */
  async together(write) {
    if (this.isHeld) return await write();
    this.isHeld = true;
    try {
      return await write();
    } catch (error) {
      if (this.isUnsaved) {
        this.isHeld = this.isUnsaved = false;
        this.storage.invalidateCache('repo/conflicts/conflicts.json');
        await this.load();
      }
      throw error;
    } finally {
      this.isHeld = false;
      if (this.isUnsaved) await this.save();
    }
  }

  /**
   * Initialize conflict storage
   */
  async init() {
    try {
      const data = await this.storage.read('repo/conflicts/conflicts.json');
      if (data) {
        // storage.read() already parses JSON
        this.conflicts = new Map(Object.entries(data.conflicts || {}));
        this.fileConflicts = new Map(Object.entries(data.fileConflicts || {}));
      } else {
        // There was none yet. What is in memory can be of a command that failed.
        this.conflicts = new Map();
        this.fileConflicts = new Map();
      }
    } catch (error) {
      if (isBusy(error)) throw error; // It is there, and must not be replaced
      // No conflicts file yet, that's fine
      this.conflicts = new Map();
      this.fileConflicts = new Map();
    }
  }

  /**
   * Load conflicts from storage
   */
  async load() {
    if (this.isHeld && this.isUnsaved) return;
    await this.init();
  }

  /**
   * Save conflicts to storage
   */
  async save() {
    this.isUnsaved = this.isHeld;
    if (this.isHeld) return;
    const data = {
      conflicts: Object.fromEntries(this.conflicts),
      fileConflicts: Object.fromEntries(this.fileConflicts),
    };
    // storage.write() will handle JSON stringification
    await this.storage.write('repo/conflicts/conflicts.json', data);
  }

  /**
   * Detect conflicts during merge/rebase operations
   *
   * @param {Object} opts - Merge options
   * @param {string} opts.baseChange - Common ancestor change
   * @param {string} opts.leftChange - Left side change
   * @param {string} opts.rightChange - Right side change
   * @param {Map<any, any>} opts.baseFiles - Files in base
   * @param {Map<any, any>} opts.leftFiles - Files in left
   * @param {Map<any, any>} opts.rightFiles - Files in right
   * @param {Object} opts.drivers - Custom merge drivers (v0.5)
   * @param {string} opts.workingCopyDir - Working copy directory for file writes (v0.5)
   * @param {Array<() => Promise<void>>} [opts.writes] - Collects the file writes, for
   *   the caller to run, instead of doing them
   * @returns {Promise<any[]>} Detected conflicts
   */
  async detectConflicts(opts) {
    const {
      baseFiles,
      leftFiles,
      rightFiles,
      drivers = {},
      workingCopyDir,
      baseChange,
      leftChange,
      rightChange,
      writes,
    } = opts;
    const write = async (/** @type {() => Promise<void>} */ run) => {
      if (writes) writes.push(run);
      else await run();
    };
    /** @type {any[]} */
    const conflicts = [];

    // Get all unique paths across all versions
    const allPaths = new Set([...baseFiles.keys(), ...leftFiles.keys(), ...rightFiles.keys()]);

    for (const path of allPaths) {
      const baseContent = baseFiles.get(path);
      const leftContent = leftFiles.get(path);
      const rightContent = rightFiles.get(path);

      // v0.5: Try merge driver first if available
      if (this.mergeDriverRegistry) {
        const mergeResult = await this._tryMergeDriver(
          path,
          { base: baseContent, ours: leftContent, theirs: rightContent },
          drivers,
          { baseChange, leftChange, rightChange }
        );

        if (mergeResult) {
          // Driver handled it
          if (mergeResult.hasConflict) {
            // Driver produced a conflict (possibly partial merge)
            // Use conflict info from driver result if available
            if (mergeResult.conflicts && mergeResult.conflicts.length > 0) {
              // Driver provided detailed conflict info
              for (const driverConflict of mergeResult.conflicts) {
                const conflict = this._createConflict({
                  type: driverConflict.type || 'driver-conflict',
                  path,
                  sides: { base: baseContent, left: leftContent, right: rightContent },
                  message:
                    driverConflict.message ||
                    mergeResult.message ||
                    `Merge driver detected conflicts`,
                  driverResult: mergeResult,
                  driverFailed: mergeResult.driverFailed,
                  driverError: mergeResult.driverError,
                });
                conflicts.push(conflict);
              }
            } else {
              // Driver didn't provide detailed conflicts, create generic one
              const conflict = this._createConflict({
                type: 'driver-conflict',
                path,
                sides: { base: baseContent, left: leftContent, right: rightContent },
                message: mergeResult.message || `Merge driver detected conflicts`,
                driverResult: mergeResult,
                driverFailed: mergeResult.driverFailed,
                driverError: mergeResult.driverError,
              });
              conflicts.push(conflict);
            }
          } else {
            // Driver successfully merged - write result to working copy
            if (workingCopyDir && mergeResult.content !== null) {
              await write(() => this._writeDriverResult(workingCopyDir, path, mergeResult));
            }
          }
          continue; // Driver handled this file, skip default detection
        }
      }

      // Fall back to default conflict detection
      const conflict = this._detectPathConflict(path, baseContent, leftContent, rightContent);
      if (conflict) {
        conflicts.push(conflict);
      } else if (workingCopyDir) {
        // No conflict, but "no conflict" doesn't mean "nothing to do": of
        // _detectPathConflict's null-returning cases, every one *except*
        // "right side changed, left didn't" already matches what's on disk,
        // because `leftContent` **is** what's on disk (read straight from
        // the working copy above) -- so only that one case needs a write.
        if (baseContent === leftContent && baseContent !== rightContent) {
          await write(() => this._applyCleanResolution(workingCopyDir, path, rightContent));
        }
      }
    }

    return conflicts;
  }

  /**
   * Detect conflict for a single path
   *
   * @param {any} path
   * @param {any} base
   * @param {any} left
   * @param {any} right
   */
  _detectPathConflict(path, base, left, right) {
    const baseExists = base !== undefined;
    const leftExists = left !== undefined;
    const rightExists = right !== undefined;

    // No conflict if all three are the same
    if (base === left && left === right) {
      return null;
    }

    // No conflict if only one side changed
    if (base === left && base !== right) {
      return null; // Right side wins
    }
    if (base === right && base !== left) {
      return null; // Left side wins
    }
    if (base !== left && base !== right && left === right) {
      return null; // Both sides made the same change
    }

    // Now we have actual conflicts
    if (!baseExists && leftExists && rightExists) {
      // File added in both sides
      if (left === right) {
        return null; // Same content, no conflict
      }
      return this._createConflict({
        type: ConflictType.ADD_ADD,
        path,
        sides: { left, right },
        message: `File added with different content in both sides`,
      });
    }

    if (baseExists && !leftExists && !rightExists) {
      // File deleted in both sides
      return null; // No conflict
    }

    if (baseExists && !leftExists && rightExists) {
      // Deleted on left, modified on right
      return this._createConflict({
        type: ConflictType.DELETE_MODIFY,
        path,
        sides: { base, right },
        message: `File deleted on one side but modified on the other`,
      });
    }

    if (baseExists && leftExists && !rightExists) {
      // Modified on left, deleted on right
      return this._createConflict({
        type: ConflictType.MODIFY_DELETE,
        path,
        sides: { base, left },
        message: `File modified on one side but deleted on the other`,
      });
    }

    if (baseExists && leftExists && rightExists) {
      // Content conflict - all three versions exist but differ
      return this._createConflict({
        type: ConflictType.CONTENT,
        path,
        sides: { base, left, right },
        message: `Conflicting changes to file content`,
      });
    }

    return null;
  }

  /**
   * Create a content conflict with more than two disagreeing versions —
   * every other conflict in this module has exactly two sides (`left`/
   * `right`, or `left`/`right` on an add-add), because every OTHER caller
   * (merge, rebase) only ever three-way-merges two changes at a time.
   * converge() (issue #32) can face more than two divergent copies of one
   * change in a single call, so `sides` here is `{ base, versions }`
   * instead: `versions` is every distinct value found across all copies
   * that differs from `base`, each paired with (one of) the commitId(s)
   * that has it.
   *
   * @param {string} path
   * @param {any} base
   * @param {Array<{commitId: string, content: any}>} versions
   */
  createNWayConflict(path, base, versions) {
    return this._createConflict({
      type: ConflictType.CONTENT,
      path,
      sides: { base, versions },
      message: `${versions.length} divergent copies disagree on this file's content`,
    });
  }

  /**
   * The left side is a change that keeps its version, with everything that it has there: one
   * side has a file, or a link, where the other one has a directory, or both changed a file in
   * ways that cannot be merged.
   *
   * @param {string} name
   * @param {{ files: Record<string, string> }} base
   * @param {{ id: string, files: Record<string, string>, executables: string[] }} left
   * @param {{ id: string, files: Record<string, string>, executables: string[] }} right
   */
  createPathConflict(name, base, left, right) {
    const what = (/** @type {Record<string, string>} */ files) => {
      const entry = entryOf(files, name);
      if (entry === undefined) return isDirectory(files) ? 'a directory' : 'deleted';
      return linkTarget(entry) === null ? 'a file' : 'a link';
    };
    const executables = (/** @type {{ executables: string[] }} */ side) =>
      side.executables.filter((file) => isAt(file, name));
    const isDirectory = (/** @type {Record<string, string>} */ files) =>
      entryOf(files, name) === undefined && Object.keys(filesAt(files, name)).length > 0;
    const isGone = (/** @type {{ files: Record<string, string> }} */ side) =>
      entryOf(side.files, name) === undefined;
    let type = ConflictType.CONTENT;
    if (isDirectory(left.files) || isDirectory(right.files)) type = ConflictType.PATH;
    else if (isGone(left)) type = ConflictType.DELETE_MODIFY;
    else if (isGone(right)) type = ConflictType.MODIFY_DELETE;
    else if (isGone(base)) type = ConflictType.ADD_ADD;
    const isBoth = type === ConflictType.CONTENT || type === ConflictType.ADD_ADD;
    const one = left.id.slice(0, 8);
    // Without one, the change is at the bottom now, as what was below it is abandoned.
    const other = right.id ? `change ${right.id.slice(0, 8)}` : 'no change below it';
    const conflict = this._createConflict({
      type,
      path: name,
      sides: {
        base: entryOf(base.files, name),
        left: entryOf(left.files, name),
        right: entryOf(right.files, name),
      },
      message:
        (isBoth
          ? `${name} is different in change ${one} and ${other}. `
          : `${name} is ${what(left.files)} in change ${one} and ${what(right.files)} in ` +
            `${other}. `) + `Change ${one} keeps its own`,
    });
    conflict.changeId = left.id;
    conflict.files = { left: filesAt(left.files, name), right: filesAt(right.files, name) };
    conflict.executables = { left: executables(left), right: executables(right) };
    return conflict;
  }

  /**
   * Create a conflict object
   *
   * @param {{ type: any, path: any, sides: any, message: any, driverFailed?: any, driverError?: any, driverResult?: any }} args
   */
  _createConflict({ type, path, sides, message, driverFailed, driverError }) {
    const conflictId = generateId('conflict');
    /** @type {Record<string, any>} */
    const conflict = {
      conflictId,
      type,
      path,
      sides,
      message,
      resolved: false,
      timestamp: new Date().toISOString(),
    };

    // Add driver failure metadata if present
    if (driverFailed !== undefined) {
      conflict.driverFailed = driverFailed;
    }
    if (driverError !== undefined) {
      conflict.driverError = driverError;
    }

    return conflict;
  }

  /**
   * Store a conflict
   *
   * @param {any} conflict
   */
  async addConflict(conflict) {
    this.conflicts.set(conflict.conflictId, conflict);
    this.fileConflicts.set(conflict.path, conflict.conflictId);
    await this.save();
    return conflict;
  }

  /**
   * Get conflict by ID
   *
   * @param {any} conflictId
   */
  getConflict(conflictId) {
    return this.conflicts.get(conflictId);
  }

  /**
   * Get conflict for a file path
   *
   * @param {any} path
   */
  getConflictForPath(path) {
    const conflictId = this.fileConflicts.get(path);
    if (!conflictId) return null;
    return this.conflicts.get(conflictId);
  }

  /**
   * List all conflicts
   *
   * @param {Record<string, any>} [opts]
   */
  listConflicts(opts = {}) {
    let conflicts = Array.from(this.conflicts.values());

    if (opts.resolved !== undefined) {
      conflicts = conflicts.filter((c) => c.resolved === opts.resolved);
    }

    if (opts.type) {
      conflicts = conflicts.filter((c) => c.type === opts.type);
    }

    return conflicts;
  }

  /**
   * Mark a conflict as resolved
   *
   * @param {any} conflictId
   * @param {any} resolution
   */
  async resolveConflict(conflictId, resolution) {
    const conflict = this.conflicts.get(conflictId);
    if (!conflict) {
      throw new JJError('CONFLICT_NOT_FOUND', `Conflict ${conflictId} not found`);
    }

    // Support both object-based and legacy string resolutions
    let resolvedContent;

    if (typeof resolution === 'string') {
      // Legacy string format: 'manual', 'ours', 'theirs', etc.
      resolvedContent = { type: 'manual', value: resolution };
    } else if (resolution && typeof resolution === 'object') {
      // New object-based format
      if (resolution.side) {
        // { side: 'ours' | 'theirs' | 'base' }
        if (!['ours', 'theirs', 'base'].includes(resolution.side)) {
          throw new JJError('INVALID_RESOLUTION', `Invalid side: ${resolution.side}`, {
            suggestion: 'Use "ours", "theirs", or "base"',
          });
        }
        resolvedContent = { type: 'side', side: resolution.side };
      } else if (resolution.content !== undefined) {
        // { content: string | Uint8Array }
        resolvedContent = { type: 'content', content: resolution.content };
      } else if (resolution.hunks) {
        // { hunks: [...] } for partial resolution
        resolvedContent = { type: 'hunks', hunks: resolution.hunks };
      } else {
        // Store as-is for extensibility
        resolvedContent = resolution;
      }
    } else {
      throw new JJError('INVALID_RESOLUTION', 'Resolution must be a string or object');
    }

    conflict.resolved = true;
    conflict.resolution = resolvedContent;
    conflict.resolvedAt = new Date().toISOString();

    await this.save();
    return conflict;
  }

  /**
   * Remove a conflict (after resolution is committed)
   *
   * @param {any} conflictId
   */
  async removeConflict(conflictId) {
    const conflict = this.conflicts.get(conflictId);
    if (!conflict) return;

    this.conflicts.delete(conflictId);
    this.fileConflicts.delete(conflict.path);
    await this.save();
  }

  /**
   * Check if a change has conflicts
   */
  hasConflicts() {
    return this.listConflicts({ resolved: false }).length > 0;
  }

  /**
   * Create conflict markers for a content conflict (like Git's <<<<<<<, =======, >>>>>>>)
   *
   * @param {any} conflict
   */
  generateConflictMarkers(conflict) {
    if (conflict.type !== ConflictType.CONTENT) {
      throw new JJError('INVALID_CONFLICT_TYPE', 'Can only generate markers for content conflicts');
    }

    const { base, left, right } = conflict.sides;

    return [
      '<<<<<<< Left',
      left || '',
      '||||||| Base',
      base || '',
      '=======',
      right || '',
      '>>>>>>> Right',
    ].join('\n');
  }

  /**
   * Parse conflict markers from file content
   *
   * @param {any} content
   */
  parseConflictMarkers(content) {
    const markerRegex =
      /^<{7} Left\n([\s\S]*?)\n\|{7} Base\n([\s\S]*?)\n={7}\n([\s\S]*?)\n>{7} Right$/gm;
    const matches = markerRegex.exec(content);

    if (!matches) {
      return null;
    }

    return {
      left: matches[1],
      base: matches[2],
      right: matches[3],
    };
  }

  /**
   * Clear all conflicts
   */
  async clear() {
    this.conflicts.clear();
    this.fileConflicts.clear();
    await this.save();
  }

  /**
   * Try to use a merge driver for a file (v0.5)
   *
   * @param {string} path - File path
   * @param {{ base?: string, ours?: string, theirs?: string }} content - Content versions { base, ours, theirs }
   * @param {Object} customDrivers - Per-merge custom drivers
   * @param {Object} metadata - Merge metadata
   * @returns {Promise<Record<string, any>|null>} Merge result or null if no driver
   */
  async _tryMergeDriver(path, content, customDrivers, metadata) {
    if (!this.mergeDriverRegistry) {
      return null; // No registry available
    }

    // Drivers get the content itself, not a reference to it. Load it only for
    // a file that has a driver: it can be large.
    const registry = this.mergeDriverRegistry;
    const isReference = (/** @type {any} */ side) =>
      typeof side === 'string' && !isInlineText(side);
    if (this.contents && Object.values(content).some(isReference)) {
      const drivers = [true, false].map((isBinary) =>
        registry.findDriver(path, customDrivers, isBinary)
      );
      if (drivers.every((driver) => driver === registry.defaultDriver)) return null;
      const values = new Map();
      for (const side of Object.values(content).filter(isReference)) {
        if (!values.has(side)) values.set(side, await this.contents.value(side));
      }
      content = /** @type {any} */ (
        Object.fromEntries(
          Object.entries(content).map(([name, side]) => [name, values.get(side) ?? side])
        )
      );
    }

    // Check if file is binary
    const isBinary = this.mergeDriverRegistry.isBinaryFile(
      path,
      content.ours || content.theirs || content.base
    );

    // Find appropriate driver
    const driver = this.mergeDriverRegistry.findDriver(path, customDrivers, isBinary);

    if (!driver || driver === this.mergeDriverRegistry.defaultDriver) {
      return null; // No custom driver found
    }

    // Execute driver (errors are handled by wrapDriver)
    // In non-strict mode: returns result with driverFailed metadata
    // In strict mode: throws error
    const result = await this.mergeDriverRegistry.executeDriver(
      driver,
      { path, ...content, metadata },
      isBinary
    );

    return result;
  }

  /**
   * Apply a clean (non-conflicting) three-way resolution to the working
   * copy, for the default (no merge driver) path in detectConflicts(): the
   * "right side wins" case, where the resolved content differs from what's
   * currently on disk (see the call site for why this is the only clean
   * case that needs one).
   *
   * @param {string} workingCopyDir - Working copy directory
   * @param {string} filePath - File path
   * @param {any} content - The winning (right) side's content, or
   *   `undefined` to mean the file was deleted on that side
   */
  async _applyCleanResolution(workingCopyDir, filePath, content) {
    if (!(await this._isInWorkingCopy(filePath))) return;
    const fullPath = path.join(workingCopyDir, filePath);

    if (content === undefined) {
      await this.fs.promises.unlink(fullPath).catch(() => {});
      return;
    }

    if (this.contents && typeof content === 'string') {
      await this.contents.write(fullPath, content);
      return;
    }

    const dir = path.dirname(fullPath);
    await mkdirp(this.fs, dir);
    await this._removeLink(fullPath);

    if (isBytes(content)) {
      await this.fs.promises.writeFile(fullPath, content);
    } else {
      await this.fs.promises.writeFile(fullPath, content, 'utf8');
    }
  }

  /**
   * @param {string} filePath
   * @returns {Promise<boolean>}
   */
  async _isInWorkingCopy(filePath) {
    return isWorkingCopyPath(filePath) && !(await this.contents?.linkAbove(filePath));
  }

  /**
   * Make sure that writing to a path does not change the file a symbolic link leads to.
   *
   * @param {string} fullPath
   */
  async _removeLink(fullPath) {
    const stats = await this.contents?.lstat(fullPath);
    if (stats?.isSymbolicLink?.()) await this.fs.promises.unlink(fullPath);
  }

  /**
   * Write merge driver result to working copy (v0.5)
   *
   * @param {string} workingCopyDir - Working copy directory
   * @param {string} filePath - File path
   * @param {Record<string, any>} result - Merge result
   */
  async _writeDriverResult(workingCopyDir, filePath, result) {
    if (!(await this._isInWorkingCopy(filePath))) return;
    const fullPath = path.join(workingCopyDir, filePath);

    // Ensure directory exists
    const dir = path.dirname(fullPath);
    await mkdirp(this.fs, dir);

    // Write main file
    if (result.content !== null && result.content !== undefined) {
      await this._removeLink(fullPath);
      if (isBytes(result.content)) {
        await this.fs.promises.writeFile(fullPath, result.content);
      } else {
        await this.fs.promises.writeFile(fullPath, result.content, 'utf8');
      }
    }

    // Write additional files if driver provided them
    if (result.additionalFiles) {
      for (const [additionalPath, additionalContent] of Object.entries(result.additionalFiles)) {
        if (!(await this._isInWorkingCopy(additionalPath))) continue;
        const additionalFullPath = path.join(workingCopyDir, additionalPath);
        const additionalDir = path.dirname(additionalFullPath);
        await mkdirp(this.fs, additionalDir);
        await this._removeLink(additionalFullPath);

        if (isBytes(additionalContent)) {
          await this.fs.promises.writeFile(additionalFullPath, additionalContent);
        } else {
          await this.fs.promises.writeFile(additionalFullPath, additionalContent, 'utf8');
        }
      }
    }
  }
}
