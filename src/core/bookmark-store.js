/**
 * BookmarkStore - Manages local and remote bookmarks
 *
 * Bookmarks are named pointers to changes, similar to Git branches.
 */

import { JJError } from '../utils/errors.js';
import { validateChangeId, validateBookmarkName } from '../utils/validation.js';

/** In a file of its own: 2.6 and earlier would make local branches of them. */
export const REMOTE_BOOKMARKS_PATH = 'repo/store/remote-bookmarks.json';

/**
 * Where a branch of a remote was at the last fetch, push or import.
 *
 * @typedef {{ changeId: string, commitId: string, isBranch?: boolean }} RemoteBookmark
 *   `isBranch`: a fetch saw it on the remote. false when Git put something else there
 */

/**
 * @param {Record<string, any>|null|undefined} [data]
 * @returns {Record<string, any>} A copy for names that somebody chose. `__proto__` is one of them
 */
export const withoutPrototype = (data) => {
  const copy = Object.create(null);
  for (const [name, value] of Object.entries(data || {})) copy[name] = value;
  return copy;
};

export class BookmarkStore {
  /**
   * @param {Storage} storage - Storage manager instance
   */
  constructor(storage) {
    this.storage = storage;
    this.local = new Map();
    this.remote = new Map(); // remote → (bookmark → changeId)
    /** @type {Record<string, any>} */
    this.tracking = Object.create(null); // bookmark → { remote, ref } tracking info (v0.35.0)
    /** From Git: remote → (branch → where it is). @type {Map<string, Map<string, RemoteBookmark>>} */
    this.fetched = new Map();
    /** By the IDs that one can have, see findFetched(). @type {Map<string, RemoteBookmark>|null} */
    this.fetchedById = null;
    /** What setFetched() replaced since the last takeReplaced(). @type {Record<string, any>} */
    this.replaced = Object.create(null);
    /** The change of such a commit now. @type {(bookmark: RemoteBookmark) => string} */
    this.idOf = ({ changeId }) => changeId;
  }

  /**
   * Put a remote bookmark where the branch is. Call saveFetched() after the last one.
   *
   * @param {string} remote
   * @param {string} name
   * @param {RemoteBookmark|null} bookmark - null when the remote does not have it any more
   * @param {string|null} [ref] - Where the ref in Git was before the operation, to take it back.
   *   Without it, the operation cannot be undone
   */
  setFetched(remote, name, bookmark, ref) {
    const was = this.fetched.get(remote)?.get(name) ?? null;
    this.fetchedById = null;
    if (ref !== undefined) this.keepReplaced(remote, name, { was, ref });
    if (bookmark) {
      if (!this.fetched.has(remote)) this.fetched.set(remote, new Map());
      this.fetched.get(remote)?.set(name, bookmark);
    } else this.fetched.get(remote)?.delete(name);
  }

  /**
   * @param {string} remote
   * @param {string} name - A branch, or `HEAD`, which is no bookmark
   * @param {{ was: RemoteBookmark|null, ref: string|null }} before - For undo()
   */
  keepReplaced(remote, name, before) {
    const replaced = (this.replaced[remote] ??= Object.create(null));
    replaced[name] ??= before;
  }

  async saveFetched() {
    const remotes = Object.fromEntries(
      [...this.fetched].map(([remote, bookmarks]) => [remote, Object.fromEntries(bookmarks)])
    );
    await this.storage.write(REMOTE_BOOKMARKS_PATH, { version: 1, remotes });
  }

  /** @returns {Record<string, Record<string, { was: RemoteBookmark|null, ref: string|null }>>} */
  takeReplaced() {
    const { replaced } = this;
    this.replaced = Object.create(null);
    return replaced;
  }

  async loadFetched() {
    const data = await this.storage.read(REMOTE_BOOKMARKS_PATH);
    this.fetchedById = null;
    this.fetched = new Map(
      Object.entries(data?.remotes || {}).map(([remote, bookmarks]) => [
        remote,
        new Map(Object.entries(bookmarks)),
      ])
    );
  }

  /**
   * @param {string} id - A change ID
   * @param {(commitId: string) => string} otherIdOf - The other ID that idOf() can give
   * @returns {RemoteBookmark|undefined} One at that change
   */
  findFetched(id, otherIdOf) {
    if (!this.fetchedById) {
      this.fetchedById = new Map();
      for (const bookmarks of this.fetched.values()) {
        for (const bookmark of bookmarks.values()) {
          this.fetchedById.set(bookmark.changeId, bookmark);
          this.fetchedById.set(otherIdOf(bookmark.commitId), bookmark);
        }
      }
    }
    return this.fetchedById.get(id);
  }

  /**
   * @param {string} name - As in list(), such as `origin/main`
   * @param {string} [remote] - Then `name` is only that of the branch
   * @returns {string[]} Change IDs. Several when a remote and a branch with slashes in their
   *   names read the same
   */
  findRemote(name, remote) {
    const found = new Set();
    for (const [from, bookmarks] of this.fetched) {
      if (remote !== undefined && from !== remote) continue;
      const branch = remote === undefined ? name.slice(from.length + 1) : name;
      if (remote === undefined && !name.startsWith(`${from}/`)) continue;
      const bookmark = bookmarks.get(branch);
      if (bookmark) found.add(this.idOf(bookmark));
    }
    return [...found];
  }

  /**
   * Initialize empty bookmark store
   */
  async init() {
    this.local.clear();
    this.remote.clear();
    this.fetched.clear();
    this.fetchedById = null;
    if (await this.storage.read(REMOTE_BOOKMARKS_PATH)) await this.saveFetched();

    await this.storage.write('repo/store/bookmarks.json', {
      version: 1,
      local: {},
      remote: {},
      tracked: {},
    });
  }

  /**
   * Load bookmarks from storage
   */
  async load() {
    const data = await this.storage.read('repo/store/bookmarks.json');

    if (!data) {
      throw new JJError('STORAGE_CORRUPT', 'repo/store/bookmarks.json not found', {
        suggestion: 'Initialize repository with init()',
      });
    }

    if (data.version !== 1) {
      throw new JJError(
        'STORAGE_VERSION_MISMATCH',
        `Unsupported bookmarks version: ${data.version}`,
        {
          version: data.version,
          suggestion: 'Upgrade isomorphic-jj or run migration tool',
        }
      );
    }

    this.local.clear();
    this.remote.clear();
    this.tracking = withoutPrototype(data.tracked); // Load tracking info (v0.35.0)

    // Load local bookmarks
    for (const [name, target] of Object.entries(data.local)) {
      this.local.set(name, target);
    }

    // Load remote bookmarks
    for (const [remoteName, bookmarks] of Object.entries(data.remote)) {
      const remoteBookmarks = new Map();
      for (const [name, target] of Object.entries(bookmarks)) {
        remoteBookmarks.set(name, target);
      }
      this.remote.set(remoteName, remoteBookmarks);
    }
    await this.loadFetched();
  }

  /**
   * Save bookmarks to storage
   */
  async save() {
    const local = Object.fromEntries(this.local);
    const remote = Object.fromEntries(
      [...this.remote].map(([name, bookmarks]) => [name, Object.fromEntries(bookmarks)])
    );

    await this.storage.write('repo/store/bookmarks.json', {
      version: 1,
      local,
      remote,
      tracked: this.tracking || {}, // Save tracking info (v0.35.0)
    });
  }

  /**
   * Set a local bookmark
   *
   * @param {string} name - Bookmark name
   * @param {string} target - Change ID to point to
   */
  async set(name, target) {
    validateBookmarkName(name);
    validateChangeId(target);

    if (this.local.has(name)) {
      throw new JJError('BOOKMARK_EXISTS', `Bookmark ${name} already exists`, {
        name,
        suggestion: 'Use move() to update existing bookmark',
      });
    }

    this.local.set(name, target);
    await this.save();
  }

  /**
   * Move an existing local bookmark
   *
   * @param {string} name - Bookmark name
   * @param {string} target - New change ID to point to
   */
  async move(name, target) {
    validateBookmarkName(name);
    validateChangeId(target);

    if (!this.local.has(name)) {
      throw new JJError('BOOKMARK_NOT_FOUND', `Bookmark ${name} not found`, {
        name,
        suggestion: 'Use set() to create a new bookmark',
      });
    }

    this.local.set(name, target);
    await this.save();
  }

  /**
   * Delete a local bookmark
   *
   * @param {string} name - Bookmark name
   */
  async delete(name) {
    validateBookmarkName(name);

    if (!this.local.has(name)) {
      throw new JJError('BOOKMARK_NOT_FOUND', `Bookmark ${name} not found`, {
        name,
      });
    }

    this.local.delete(name);
    await this.save();
  }

  /**
   * Get bookmark target
   *
   * @param {string} name - Bookmark name
   * @returns {Promise<string|null>} Change ID or null if not found
   */
  async get(name) {
    return this.local.get(name) || null;
  }

  /**
   * Set a remote bookmark
   *
   * @param {string} remoteName - Remote name
   * @param {string} name - Bookmark name
   * @param {string} target - Change ID to point to
   */
  async setRemote(remoteName, name, target) {
    validateBookmarkName(name);
    validateChangeId(target);

    if (!this.remote.has(remoteName)) {
      this.remote.set(remoteName, new Map());
    }

    this.remote.get(remoteName).set(name, target);
    await this.save();
  }

  /**
   * Get remote bookmark target
   *
   * @param {string} remoteName - Remote name
   * @param {string} name - Bookmark name
   * @returns {Promise<string|null>} Change ID or null if not found
   */
  async getRemote(remoteName, name) {
    const remoteBookmarks = this.remote.get(remoteName);
    const bookmark = this.fetched.get(remoteName)?.get(name);
    return remoteBookmarks?.get(name) || (bookmark ? this.idOf(bookmark) : null);
  }

  /**
   * List all bookmarks (local and remote)
   *
   * @returns {Promise<Array<any>>} Array of bookmark objects
   */
  async list() {
    const result = [];

    // Add local bookmarks with tracking info (v0.35.0)
    for (const [name, target] of this.local.entries()) {
      /** @type {Record<string, any>} */
      const bookmark = {
        name,
        changeId: target,
        remote: null,
      };

      // Include tracking info if available
      if (this.tracking && this.tracking[name]) {
        bookmark.tracking = {
          remote: this.tracking[name].remote,
          ref: this.tracking[name].remoteName || name,
        };
      }

      result.push(bookmark);
    }

    // Add remote bookmarks
    for (const [remoteName, bookmarks] of this.remote.entries()) {
      for (const [name, target] of bookmarks.entries()) {
        result.push({
          name: `${remoteName}/${name}`,
          changeId: target,
          remote: remoteName,
        });
      }
    }
    for (const [remote, bookmarks] of this.fetched) {
      for (const [name, bookmark] of bookmarks) {
        const { commitId } = bookmark;
        result.push({ name: `${remote}/${name}`, changeId: this.idOf(bookmark), remote, commitId });
      }
    }

    return result;
  }
}
