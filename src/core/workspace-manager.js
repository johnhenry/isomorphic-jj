/**
 * WorkspaceManager - Manages multiple working copies (JJ workspaces)
 *
 * Allows multiple independent working directories to coexist,
 * each pointing to different changes in the repository.
 *
 * Note: JJ calls these "workspaces" not "worktrees" (Git terminology).
 */

import { JJError } from '../utils/errors.js';
import { validateChangeId } from '../utils/validation.js';
import { generateId } from '../utils/id-generation.js';
import * as path from '../utils/posix-path.js';
import { lstat } from '../utils/lstat.js';
import { mkdirp } from '../utils/mkdirp.js';
import { withSlashes, withoutTrailingSlash } from '../utils/validation.js';
import { isBusy } from '../utils/settled.js';

/** @param {string} place */
const isAbsolute = (place) => /^(\/|[a-z]:\/)/i.test(withSlashes(place));
/** @param {string} place */
const goesUp = (place) => place.split(/[/\\]/).includes('..');

export class WorkspaceManager {
  /**
   * @param {Storage} storage - Storage manager instance
   * @param {any} fs - Filesystem implementation
   * @param {string} repoDir - Repository directory
   */
  constructor(storage, fs, repoDir) {
    this.storage = storage;
    this.fs = fs;
    this.repoDir = repoDir;
    this.workspaces = new Map(); // workspaceId -> Workspace
  }

  /**
   * Initialize workspace manager
   */
  async init() {
    // Create default workspace (main working copy)
    const defaultWorkspace = {
      id: 'default',
      name: 'default',
      path: this.repoDir,
      changeId: null,
      created: new Date().toISOString(),
    };

    this.workspaces.set('default', defaultWorkspace);
    await this.save();
  }

  /**
   * Load workspaces from storage
   */
  async load() {
    try {
      const data = await this.storage.read('repo/store/workspaces.json');
      if (data) {
        this.workspaces = new Map(Object.entries(data.workspaces || {}));
      }
    } catch (error) {
      if (isBusy(error)) throw error; // It is there, and must not be replaced
      // No workspaces file yet, initialize with default
      await this.init();
    }
  }

  /**
   * Save workspaces to storage
   */
  async save() {
    const data = {
      workspaces: Object.fromEntries(this.workspaces),
    };
    await this.storage.write('repo/store/workspaces.json', data);
  }

  /**
   * Add a new workspace
   *
   * @param {Object} args - Workspace options
   * @param {string} args.path - Path for the new workspace
   * @param {string} [args.name] - Optional name for the workspace
   * @param {string} [args.changeId] - Change to check out in new workspace
   * @returns {Promise<Object>} Created workspace
   */
  async add(args) {
    if (!args || !args.path) {
      throw new JJError('INVALID_ARGUMENT', 'Missing path for workspace', {
        suggestion: 'Provide a path for the new workspace',
      });
    }

    // Workspace paths can be absolute (unlike regular file paths)
    // Just validate changeId if provided
    if (args.changeId) {
      validateChangeId(args.changeId);
    }

    // `..` in it, or a start in the current directory of the process, would mean
    // another place later.
    let place = path.withoutPrefix(args.path);
    if (goesUp(place) || !isAbsolute(place)) {
      await mkdirp(this.fs, place);
      place = (await this._realPath(place)) ?? place;
    }

    // Check if path already exists as a workspace
    for (const workspace of this.workspaces.values()) {
      if (workspace.path === place) {
        throw new JJError('WORKSPACE_EXISTS', `Workspace already exists at ${place}`, {
          path: place,
        });
      }
    }

    // They are written below, and writing would follow a link.
    for (const name of ['.git', '.jj']) {
      const fullPath = path.join(place, name);
      const stats = await lstat(this.fs, fullPath).catch(() => null);
      if (stats?.isSymbolicLink?.()) {
        throw new JJError('LINKED_METADATA', `${fullPath} is a symbolic link`, {
          path: fullPath,
          suggestion: 'Remove the link, or use another directory',
        });
      }
    }

    const workspaceId = generateId('workspace');
    const workspace = {
      id: workspaceId,
      name: args.name || `workspace-${workspaceId.slice(0, 8)}`,
      path: place,
      changeId: args.changeId || null,
      created: new Date().toISOString(),
    };

    // Create workspace directory
    await mkdirp(this.fs, place);

    // Create workspace-specific working_copy directory in .jj
    const workspaceCopyDir = path.join(this.repoDir, '.jj', 'working_copy', workspaceId);
    await mkdirp(this.fs, workspaceCopyDir);

    // Create .git file pointing to main repo's .git directory
    // This allows Git tools to work in the workspace
    // IMPORTANT: Must use absolute paths for Git compatibility
    const gitFilePath = path.join(place, '.git');
    const mainGitDir = await this._pointer('.git');
    const gitFileContent = `gitdir: ${mainGitDir}\n`;
    await this.fs.promises.writeFile(gitFilePath, gitFileContent, 'utf8');

    // Create .jj file pointing to main repo's .jj directory
    // This allows JJ tools to work in the workspace
    // IMPORTANT: Must use absolute paths for JJ CLI compatibility
    const jjFilePath = path.join(place, '.jj');
    const mainJJDir = await this._pointer('.jj');
    const jjFileContent = `jjdir: ${mainJJDir}\n`;
    await this.fs.promises.writeFile(jjFilePath, jjFileContent, 'utf8');

    this.workspaces.set(workspaceId, workspace);
    await this.save();

    return workspace;
  }

  /**
   * Remove a workspace
   *
   * @param {string} workspaceId - Workspace ID to remove
   * @param {boolean | ((place: string) => Promise<boolean>)} [force=false] - Force removal
   *   even if files exist. A function decides with the directory that would be deleted
   */
  async remove(workspaceId, force = false) {
    if (workspaceId === 'default') {
      throw new JJError('INVALID_OPERATION', 'Cannot remove default workspace', {
        suggestion: 'Use a different workspace ID',
      });
    }

    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) {
      throw new JJError('WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found`, {
        workspaceId,
      });
    }

    // Everything from here on uses this one path, so that what is checked is what is deleted.
    const place = await this._findOwn(workspace);
    if (place !== null) {
      const isForced = typeof force === 'function' ? await force(place) : force;
      if (!isForced && !(await this._isEmpty(place))) {
        throw new JJError('WORKSPACE_NOT_EMPTY', `Workspace at ${workspace.path} is not empty`, {
          path: workspace.path,
          suggestion: 'Use force=true to remove anyway',
        });
      }
      // Remove the workspace directory and all its contents
      try {
        await this.fs.promises.rm(place, { recursive: true, force: true });
      } catch (error) {
        // Ignore errors if directory doesn't exist
        if (error.code !== 'ENOENT') {
          throw new JJError(
            'WORKSPACE_REMOVAL_FAILED',
            `Failed to remove workspace directory: ${error.message}`,
            { path: workspace.path, originalError: error.message }
          );
        }
      }
    }

    this.workspaces.delete(workspaceId);
    await this.save();
  }

  /**
   * @param {string} place
   * @returns {Promise<boolean>} Also true when it is not there
   */
  async _isEmpty(place) {
    try {
      return (await this.fs.promises.readdir(place)).length === 0;
    } catch (error) {
      if (error.code === 'ENOENT') return true;
      throw error;
    }
  }

  /**
   * @param {string} place
   * @returns {Promise<string|null>} Without links and `..`, null when it is not known
   */
  async _realPath(place) {
    const real = await Promise.resolve(this.fs.promises.realpath?.(place)).catch(() => null);
    return real ? withSlashes(real) : null;
  }

  /**
   * @param {string} name - `.jj` or `.git`
   * @returns {Promise<string>} What the file with that name in a workspace leads to
   */
  async _pointer(name) {
    const root = this.repoDir;
    if (isAbsolute(root) && !goesUp(root)) return path.join(withSlashes(root), name);
    const real = await this._realPath(root);
    return real ? path.join(real, name) : path.resolve(root, name);
  }

  /**
   * Find the directory of a workspace, and throw unless it is one that add() made for
   * this repository. The list of workspaces alone is not enough to delete a directory.
   *
   * @param {{ path: string }} workspace
   * @returns {Promise<string|null>} Its real path, null when there is nothing
   */
  async _findOwn(workspace) {
    const refused = (/** @type {string} */ reason) =>
      new JJError('NOT_A_WORKSPACE', `${workspace.path} was not deleted: ${reason}`, {
        path: workspace.path,
        suggestion:
          'Look at the directory and delete it yourself if you do not need it, and use ' +
          'workspace.forget() to take it off the list',
      });
    if (typeof workspace.path !== 'string' || goesUp(workspace.path)) {
      throw refused('its path goes up with ".."');
    }
    // Not `C:` for `C:/`: that is the current directory of the drive.
    const given = withoutTrailingSlash(withSlashes(workspace.path)).replace(/^$|^[a-z]:$/i, '$&/');
    try {
      await lstat(this.fs, given);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; // Gone already
      throw error;
    }

    const root = (await this._realPath(this.repoDir)) ?? path.join(withSlashes(this.repoDir));
    const isIn = (/** @type {string} */ inner, /** @type {string} */ outer) =>
      `${inner}/`.startsWith(`${outer.replace(/\/$/, '')}/`);
    // A link further up is an ordinary thing, /tmp on macOS is one. One that can come
    // with the repository is not, and neither is one that cannot be followed.
    for (let at = given; at !== path.dirname(at); at = path.dirname(at)) {
      if (!(await lstat(this.fs, at)).isSymbolicLink?.()) continue;
      const above = await this._realPath(path.dirname(at));
      if (at === given || above === null || isIn(above, root)) {
        throw refused(`${at} is a symbolic link`);
      }
    }
    const place = (await this._realPath(given)) ?? given;
    if (isIn(root, place)) throw refused('the repository is in it');
    if ([given, place].some((top) => path.dirname(top).length >= top.length)) {
      throw refused('it is the top of a drive');
    }

    for (const [name, prefix] of [
      ['.jj', 'jjdir: '],
      ['.git', 'gitdir: '],
    ]) {
      const fullPath = path.join(place, name);
      const stats = await lstat(this.fs, fullPath).catch(() => null);
      if (!stats && name === '.git') continue;
      const text = stats?.isFile() ? String(await this.fs.promises.readFile(fullPath, 'utf8')) : '';
      const target = text.startsWith(prefix) ? text.slice(prefix.length).trim() : '';
      const own = [
        path.join(root, name),
        await this._pointer(name),
        path.resolve(this.repoDir, name), // what earlier versions wrote for a relative directory
      ];
      // add() never writes a relative path, so one like that is not followed. An absolute
      // one can name the repository in another way than it was opened now.
      const isOwn =
        own.includes(target) ||
        (isAbsolute(target) &&
          !goesUp(target) &&
          target.endsWith(`/${name}`) &&
          (await this._realPath(path.dirname(target))) === root);
      if (!isOwn) throw refused(`${name} there does not lead to this repository`);
    }
    return place;
  }

  /**
   * Forget a workspace without deleting files
   *
   * @param {string} workspaceId - Workspace ID to forget
   */
  async forget(workspaceId) {
    if (workspaceId === 'default') {
      throw new JJError('INVALID_OPERATION', 'Cannot forget default workspace', {
        suggestion: 'Use a different workspace ID',
      });
    }

    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) {
      throw new JJError('WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found`, {
        workspaceId,
      });
    }

    // Just remove from tracking, leave files alone
    this.workspaces.delete(workspaceId);
    await this.save();
  }

  /**
   * Get a workspace by ID
   *
   * @param {string} workspaceId - Workspace ID
   * @returns {Object|undefined} Workspace object
   */
  get(workspaceId) {
    return this.workspaces.get(workspaceId);
  }

  /**
   * Get workspace by path
   *
   * @param {string} path - Workspace path
   * @returns {Object|null} Workspace object or null
   */
  getByPath(path) {
    for (const workspace of this.workspaces.values()) {
      if (workspace.path === path) {
        return workspace;
      }
    }
    return null;
  }

  /**
   * List all workspaces
   *
   * @returns {Array<Object>} Array of workspaces
   */
  list() {
    return Array.from(this.workspaces.values());
  }

  /**
   * Update a workspace's change
   *
   * @param {string} workspaceId - Workspace ID
   * @param {string} changeId - New change ID
   */
  async updateChange(workspaceId, changeId) {
    validateChangeId(changeId);

    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) {
      throw new JJError('WORKSPACE_NOT_FOUND', `Workspace ${workspaceId} not found`, {
        workspaceId,
      });
    }

    workspace.changeId = changeId;
    await this.save();
  }

  /**
   * Clear all workspaces (except default)
   */
  async clear() {
    const defaultWorkspace = this.workspaces.get('default');
    this.workspaces.clear();
    if (defaultWorkspace) {
      this.workspaces.set('default', defaultWorkspace);
    }
    await this.save();
  }
}
