/**
 * isomorphic-git Backend Adapter
 *
 * Provides real Git object storage using isomorphic-git library.
 * Implements the JJBackend interface for Git interoperability.
 */

import git from 'isomorphic-git';
import { JJError } from '../utils/errors.js';
import { lstat } from '../utils/lstat.js';
import { JJCheckout } from '../core/jj-checkout.js';
import { JJTreeState } from '../core/jj-tree-state.js';
import { JJOperationStore } from '../core/jj-operation-store.js';
import { JJViewStore } from '../core/jj-view-store.js';
import { randomHex } from '../utils/id-generation.js';
import { assertOwnMetadata } from '../utils/metadata-fs.js';
import { mkdirp } from '../utils/mkdirp.js';
import { utf8Decode } from '../utils/bytes.js';

const DOTS_MARK = '\u0001';
/** In the `cache` of readCommitFiles(). */
const TREES = Symbol('trees');

/**
 * isIgnored() throws for a name such as `...`, which is an ordinary one. With a mark at its
 * end, in the rules too, it gets an answer.
 *
 * @param {string} text - A path, or the text of a file with rules
 */
const markDots = (text) => text.replace(/(^|[/!])(\.{3,})(?=\/|[ \t\r]*$)/gm, `$1$2${DOTS_MARK}`);

/** What isomorphic-git calls of a file system. */
const FS_COMMANDS = ['readFile', 'writeFile', 'mkdir', 'rmdir', 'unlink', 'stat', 'lstat'];
FS_COMMANDS.push('readdir', 'readlink', 'symlink', 'rm', 'cp');

/**
 * @param {any} fs - Of the user
 * @returns {any} The same one for isomorphic-git, without packs that Git is making. `git repack`,
 *   which Git runs by itself after some commands, has them as `.tmp-<pid>-pack-<hash>.idx`, and
 *   isomorphic-git would fail when one gets its name meanwhile. What is in them is elsewhere too
 */
export const forGit = (fs) => {
  const { promises } = fs;
  if (!promises) return fs;
  /** @type {Record<string, any>} */
  const bound = {};
  for (const command of FS_COMMANDS) {
    if (typeof promises[command] === 'function') bound[command] = promises[command].bind(promises);
  }
  bound.readdir = async (/** @type {string} */ folder, /** @type {any[]} */ ...rest) => {
    const names = await promises.readdir(folder, ...rest);
    if (!/[\\/]objects[\\/]pack$/.test(folder)) return names;
    return names.filter((/** @type {any} */ name) => !String(name).startsWith('.tmp-'));
  };
  return { promises: bound };
};

/**
 * @param {string} name - Of a ref
 * @returns {string[]} `a` and `a/b` for `a/b/c`. None of them can be a ref at the same time
 */
export const foldersOf = (name) => {
  const parts = name.split('/');
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
};

/**
 * Backend adapter for isomorphic-git
 *
 * @class IsomorphicGitBackend
 */
export class IsomorphicGitBackend {
  /**
   * Create isomorphic-git backend
   *
   * @param {Object} options - Backend options
   * @param {any} options.fs - Filesystem implementation (Node fs or LightningFS)
   * @param {any} [options.http] - HTTP client for network operations
   * @param {string} options.dir - Repository directory path
   */
  constructor({ fs, http, dir }) {
    if (!fs) {
      throw new JJError(
        'INVALID_BACKEND_CONFIG',
        'Filesystem (fs) is required for isomorphic-git backend',
        { suggestion: 'Provide fs option (Node fs or LightningFS)' }
      );
    }
    if (!dir) {
      throw new JJError('INVALID_BACKEND_CONFIG', 'Repository directory (dir) is required', {
        suggestion: 'Provide dir option with repository path',
      });
    }

    /** Of globalExcludes(), to warn once. @type {Set<string>} */
    this.unreadable = new Set();
    /** Of ignoredFiles(). @type {Map<string, { by: string, is: boolean }>} */
    this.ignoredBy = new Map();
    this.fs = fs;
    this.http = http;
    this.dir = dir;
    /** By commit ID. @type {Map<string, { parents: string[], time: number }>} */
    this.history = new Map();
  }

  /**
   * Initialize Git repository
   *
   * @param {Object} opts - Init options
   * @param {string} [opts.defaultBranch='main'] - Default branch name
   * @returns {Promise<void>}
   */
  async init(opts = {}) {
    await this.checkRepository();
    await assertOwnMetadata(this.fs, this.dir);
    try {
      await git.init({
        fs: this._wholeFilesFs(),
        dir: this.dir,
        defaultBranch: opts.defaultBranch || 'main',
      });
      // Left out above when an earlier init stopped before it.
      const { promises } = this.fs;
      const gitDir = await promises.stat(`${this.dir}/.git`);
      if (gitDir.isDirectory() && !(await promises.stat(`${this.dir}/.git/HEAD`).catch(() => null)))
        await this._writeWhole(
          `${this.dir}/.git/HEAD`,
          `ref: refs/heads/${opts.defaultBranch || 'main'}\n`
        );

      // Create .jj/repo structure for jj CLI compatibility
      await this._createJJRepoStructure();
    } catch (error) {
      throw new JJError('INIT_FAILED', `Failed to initialize Git repository: ${error.message}`, {
        dir: this.dir,
        originalError: error,
      });
    }
  }

  /**
   * Read Git object from storage
   *
   * @param {string} oid - Git object SHA-1 hash (40-char hex)
   * @param {object} [cache] - The same one for many objects. Without it, the index of a pack is
   *   read again for each
   * @returns {Promise<{type: string, data: any}>} Git object
   */
  async getObject(oid, cache = {}) {
    try {
      const { type, object } = await git.readObject({
        fs: forGit(this.fs),
        dir: this.dir,
        cache,
        oid,
      });
      return { type, data: object };
    } catch (error) {
      if (error.code === 'NotFoundError' || error.code === 'ReadObjectFail') {
        throw new JJError('NOT_FOUND', `Git object ${oid} not found`, {
          oid,
          suggestion: 'Ensure object exists in repository',
        });
      }
      throw new JJError('STORAGE_READ_FAILED', `Failed to read Git object: ${error.message}`, {
        oid,
        originalError: error,
      });
    }
  }

  /**
   * Whether an object is there. `git gc` deletes old ones that no ref leads to.
   *
   * @param {string} oid
   * @param {boolean} [looseOnly] - Only look for a file of its own, which is quick
   * @returns {Promise<boolean>}
   */
  async hasObject(oid, looseOnly = false) {
    const file = `${this.dir}/.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
    if (await this.fs.promises.stat(file).catch(() => null)) return true;
    if (looseOnly) return false;
    try {
      await git.readObject({ fs: forGit(this.fs), dir: this.dir, oid, format: 'content' });
      return true;
    } catch (error) {
      if (error.code === 'NotFoundError') return false;
      throw error;
    }
  }

  /**
   * Write Git object to storage
   *
   * @param {string} type - Object type ('blob', 'tree', 'commit', 'tag')
   * @param {Uint8Array} data - Object data
   * @returns {Promise<string>} Object SHA-1 hash
   */
  async putObject(type, data) {
    try {
      const oid = await git.writeObject({
        fs: this.fs,
        dir: this.dir,
        type: /** @type {any} */ (type),
        object: data,
      });
      return oid;
    } catch (error) {
      throw new JJError('STORAGE_WRITE_FAILED', `Failed to write Git object: ${error.message}`, {
        type,
        dataSize: data.length,
        originalError: error,
      });
    }
  }

  /**
   * Read Git reference
   *
   * @param {string} name - Full ref name (e.g., 'refs/heads/main')
   * @returns {Promise<string|null>} Commit SHA-1 or null if not found
   */
  async readRef(name) {
    try {
      const oid = await git.resolveRef({
        fs: this.fs,
        dir: this.dir,
        ref: name,
      });
      return oid;
    } catch (error) {
      if (error.code === 'NotFoundError' || error.code === 'ResolveRefError') {
        return null;
      }
      throw new JJError('STORAGE_READ_FAILED', `Failed to read Git ref: ${error.message}`, {
        ref: name,
        originalError: error,
      });
    }
  }

  /**
   * Create, update, or delete Git reference
   *
   * @param {string} name - Full ref name
   * @param {string|null} oid - Commit SHA-1 or null to delete
   * @returns {Promise<void>}
   */
  async updateRef(name, oid) {
    try {
      if (oid === null) {
        // Delete ref
        const refPath = `${this.dir}/.git/${name}`;
        try {
          await this.fs.promises.unlink(refPath);
        } catch (error) {
          // Ignore if ref doesn't exist
          if (error.code !== 'ENOENT') {
            throw error;
          }
        }
      } else {
        // Create or update ref
        const { fs, dir } = this;
        const write = () => git.writeRef({ fs, dir, ref: name, value: oid, force: true });
        await write().catch(async (error) => {
          // `a` after `a/b` went: Git leaves the folder sometimes, and takes it away here too.
          if (!(await this.removeEmpty(`${dir}/.git/${name}`))) throw error;
          await write();
        });
      }
    } catch (error) {
      throw new JJError('STORAGE_WRITE_FAILED', `Failed to update Git ref: ${error.message}`, {
        ref: name,
        oid,
        originalError: error,
      });
    }
  }

  /**
   * List Git references
   *
   * @param {string} [prefix=''] - Ref prefix filter
   * @returns {Promise<Array<{name: string, oid: string}>>} List of refs
   */
  async listRefs(prefix = '') {
    try {
      // Use expandRef to get all possible refs
      const result = [];
      const refDirs = ['refs/heads', 'refs/tags', 'refs/remotes'];

      for (const refDir of refDirs) {
        if (prefix && !refDir.startsWith(prefix) && !prefix.startsWith(refDir)) {
          continue;
        }

        try {
          // Also those that `git gc` moved to .git/packed-refs.
          const entries = await git.listRefs({ fs: this.fs, dir: this.dir, filepath: refDir });

          for (const entry of entries) {
            const refName = `${refDir}/${entry}`;
            if (prefix && !refName.startsWith(prefix)) {
              continue;
            }

            try {
              const oid = await this.readRef(refName);
              if (oid) {
                result.push({ name: refName, oid });
              }
            } catch (e) {
              // Skip refs that can't be read
            }
          }
        } catch (e) {
          // Directory doesn't exist, skip
        }
      }

      return result.sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      throw new JJError('STORAGE_READ_FAILED', `Failed to list Git refs: ${error.message}`, {
        prefix,
        originalError: error,
      });
    }
  }

  /**
   * The branches of a remote, as Git has them here. Reads `packed-refs` once, as there can be
   * thousands.
   *
   * @param {string} remote
   * @returns {Promise<Map<string, string>>} Commit by the name of the branch, without `HEAD`
   */
  async remoteBranches(remote) {
    const { fs, dir } = this;
    const prefix = `refs/remotes/${remote}`;
    const nested = await this.remotesIn(remote);
    const names = (await git.listRefs({ fs, dir, filepath: prefix })).filter(
      (/** @type {string} */ name) => !nested.some((other) => name.startsWith(`${other}/`))
    );
    const read = (/** @type {string} */ name) =>
      fs.promises.readFile(`${dir}/.git/${name}`, 'utf8').catch(() => '');
    const packed = new Map(
      [...String(await read('packed-refs')).matchAll(/^([0-9a-f]{40}) (\S+)\r?$/gm)].map(
        ([, oid, name]) => [name, oid]
      )
    );
    const found = new Map();
    for (const name of names) {
      const loose = String(await read(`${prefix}/${name}`)).trim();
      // Another one than a commit ID is `HEAD`, which names the default branch.
      const oid = loose || packed.get(`${prefix}/${name}`);
      if (oid && /^[0-9a-f]{40}$/.test(oid) && name !== 'HEAD') found.set(name, oid);
    }
    return found;
  }

  /**
   * @param {string} remote
   * @returns {Promise<string[]>} What comes after `a/` of remotes such as `a/b`, for the remote
   *   `a`: their branches are in the same directory as its own
   */
  async remotesIn(remote) {
    const remotes = await git.listRemotes({ fs: this.fs, dir: this.dir });
    return remotes
      .filter((/** @type {any} */ other) => other.remote.startsWith(`${remote}/`))
      .map((/** @type {any} */ other) => other.remote.slice(remote.length + 1));
  }

  /** @returns {Promise<string>} The remote of the branch that is checked out, or `origin` */
  async defaultRemote() {
    const { fs, dir } = this;
    const branch = await git.currentBranch({ fs, dir }).catch(() => undefined);
    const own = branch && (await git.getConfig({ fs, dir, path: `branch.${branch}.remote` }));
    return own || 'origin';
  }

  /** @param {string} name - Also one in `packed-refs`. Folders that are empty then go too */
  async deleteRef(name) {
    const { fs, dir } = this;
    await git.deleteRef({ fs, dir, ref: name });
    const parts = name.split('/');
    for (parts.pop(); parts.length > 3; parts.pop()) {
      const isGone = await fs.promises.rmdir(`${dir}/.git/${parts.join('/')}`).then(
        () => true,
        () => false
      );
      if (!isGone) return;
    }
  }

  /**
   * @param {string} folder
   * @returns {Promise<boolean>} Whether it was a folder with nothing but empty ones in it, and went
   */
  async removeEmpty(folder) {
    const { promises } = this.fs;
    try {
      if (!(await lstat(this.fs, folder)).isDirectory()) return false;
      for (const name of await promises.readdir(folder)) {
        if (!(await this.removeEmpty(`${folder}/${name}`))) return false;
      }
      await promises.rmdir(folder);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @param {string} remote
   * @returns {Promise<string|null>} What `refs/remotes/<remote>/HEAD` says: `ref: ` and the ref of
   *   the default branch, or a commit ID
   */
  async remoteHead(remote) {
    const file = `${this.dir}/.git/refs/remotes/${remote}/HEAD`;
    const text = await this.fs.promises.readFile(file, 'utf8').catch(() => '');
    return String(text).trim() || null;
  }

  /**
   * @param {string} remote
   * @param {string|null} head - As from remoteHead(). One that names no ref is not written, and
   *   one of that kind goes: `git fsck` takes it for an error
   */
  async setRemoteHead(remote, head) {
    const name = `refs/remotes/${remote}/HEAD`;
    const target = head?.startsWith('ref: ') ? head.slice(5) : null;
    if (!head || (target && !(await this.readRef(target)))) {
      if (await this.remoteHead(remote)) await this.deleteRef(name);
    } else if (target) {
      const { fs, dir } = this;
      await git.writeRef({ fs, dir, ref: name, value: target, symbolic: true, force: true });
    } else await this.updateRef(name, head);
  }

  /**
   * Whether `git fetch --prune` may take it: a refspec of the remote puts branches there, and it
   * came from one. Something else can be there too, such as `origin/pr/7` after
   * `git fetch origin refs/pull/7/head:refs/remotes/origin/pr/7`.
   *
   * @param {string} remote
   * @param {string} name
   * @returns {Promise<boolean>} Also false when that cannot be told
   */
  async isFetchedBranch(remote, name) {
    const { fs, dir } = this;
    const log = await fs.promises
      .readFile(`${dir}/.git/logs/refs/remotes/${remote}/${name}`, 'utf8')
      .catch(() => null);
    // `git clone` and isomorphic-git write no log, and they fetch only branches there.
    return log === null || /: storing head$|\tupdate by push$/m.test(String(log));
  }

  /**
   * @param {string} remote
   * @returns {Promise<(name: string) => boolean>} Whether `fetch` in the configuration puts a
   *   branch of the remote there
   */
  async coversBranch(remote) {
    const { fs, dir } = this;
    const specs = await git.getConfigAll({ fs, dir, path: `remote.${remote}.fetch` });
    const targets = specs
      .map((/** @type {string} */ spec) => spec.replace(/^\+/, '').split(':'))
      .filter(([from, to]) => from.startsWith('refs/heads/') && to)
      .map(([, to]) => to.split('*'));
    return (name) => {
      const ref = `refs/remotes/${remote}/${name}`;
      return targets.some(([start, end]) =>
        end === undefined
          ? ref === start
          : ref.length >= start.length + end.length && ref.startsWith(start) && ref.endsWith(end)
      );
    };
  }

  /**
   * The file system for a fetch. It sees what the fetch writes, which is all that the remote has,
   * and takes away what is in the way: the folder `a/` of a deleted branch `a/b` when there is a
   * branch `a` now, or the other way round. isomorphic-git would stop there, with a part written.
   *
   * @param {string} remote
   * @returns {Promise<{ fs: any, written: Set<string> }>}
   */
  async watchRefs(remote) {
    const { promises } = this.fs;
    const own = new Set((await this.remoteBranches(remote)).keys());
    const folders = new Set([...own].flatMap(foldersOf));
    const written = new Set();
    const marker = `/.git/refs/remotes/${remote}/`;
    const watched = forGit(this.fs).promises;
    watched.writeFile = async (/** @type {string} */ file, /** @type {any[]} */ ...rest) => {
      const at = String(file).indexOf(marker);
      const name = at < 0 ? 'HEAD' : file.slice(at + marker.length);
      if (name !== 'HEAD' && !written.has(name)) {
        written.add(name);
        const inTheWay = foldersOf(name).filter((folder) => own.has(folder));
        if (folders.has(name)) {
          inTheWay.push(...[...own].filter((other) => other.startsWith(`${name}/`)));
        }
        for (const other of inTheWay) {
          await this.deleteRef(`refs/remotes/${remote}/${other}`);
          own.delete(other);
        }
        await this.removeEmpty(file);
      }
      return promises.writeFile(file, ...rest);
    };
    return { fs: { promises: watched }, written };
  }

  /**
   * Create a Git commit
   *
   * @param {Object} opts - Commit options
   * @param {string} opts.message - Commit message
   * @param {Object} opts.author - Author info
   * @param {string} opts.author.name - Author name
   * @param {string} opts.author.email - Author email
   * @param {number} [opts.author.timestamp] - Author timestamp (milliseconds since epoch)
   * @param {number} [opts.author.timezoneOffset] - In minutes, as Date.getTimezoneOffset() has it
   * @param {{name: string, email: string, timestamp?: number, timezoneOffset?: number}} [opts.committer] - Committer info (defaults to author)
   * @param {string[]} [opts.parents=[]] - Parent commit SHAs
   * @param {string} [opts.tree] - Tree to commit, see writeTree(). Without it, the
   *   index is committed and the current branch moves to the new commit
   * @returns {Promise<string>} Commit SHA
   */
  async createCommit(opts) {
    try {
      const author = {
        name: opts.author.name,
        email: opts.author.email,
        timestamp: opts.author.timestamp
          ? Math.floor(opts.author.timestamp / 1000)
          : Math.floor(Date.now() / 1000),
        timezoneOffset: opts.author.timezoneOffset || 0,
      };

      const committer = opts.committer
        ? {
            name: opts.committer.name,
            email: opts.committer.email,
            timestamp: opts.committer.timestamp
              ? Math.floor(opts.committer.timestamp / 1000)
              : author.timestamp,
            timezoneOffset: opts.committer.timezoneOffset || 0,
          }
        : author;

      if (opts.tree) {
        return await git.writeCommit({
          fs: forGit(this.fs),
          dir: this.dir,
          commit: {
            message: opts.message,
            tree: opts.tree,
            parent: opts.parents || [],
            author,
            committer,
          },
        });
      }

      const commitSha = await git.commit({
        fs: forGit(this.fs),
        dir: this.dir,
        message: opts.message,
        author,
        committer,
        parent: opts.parents || [],
      });

      return commitSha;
    } catch (error) {
      throw new JJError('COMMIT_FAILED', `Failed to create Git commit: ${error.message}`, {
        message: opts.message,
        originalError: error,
      });
    }
  }

  /**
   * Get the current tree SHA for the staging area (git index).
   *
   * `git.writeTree()` writes exactly the flat `TreeObject` array it's given —
   * it does not build one from the working directory or index. To get "the
   * tree that would be committed right now", walk the index (STAGE) to
   * collect every staged blob's path/oid/mode, group them into a nested
   * directory structure, and write each subtree bottom-up.
   *
   * @returns {Promise<string>} Tree SHA
   */
  async getCurrentTree() {
    try {
      /** @type {Array<{path: string, oid: string, mode: number}>} */
      const flatEntries = (
        await git.walk({
          fs: forGit(this.fs),
          dir: this.dir,
          trees: [git.STAGE()],
          map: async (filepath, [stage]) => {
            if (!stage || filepath === '.') return undefined;
            const type = await stage.type();
            if (type !== 'blob') return undefined; // directory marker, not a leaf
            return { path: filepath, oid: await stage.oid(), mode: await stage.mode() };
          },
        })
      ).filter(Boolean);

      return await this.writeTree(
        new Map(
          // The walker returns the mode as a number, Git wants "100644".
          flatEntries.map(({ path, oid, mode }) => [path, { oid, mode: mode.toString(8) }])
        )
      );
    } catch (error) {
      throw new JJError('TREE_READ_FAILED', `Failed to get current tree: ${error.message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Write a tree, and the trees of its directories, for exactly these files.
   *
   * @param {Map<string, {oid: string, mode: string}>} files - Path to object ID and
   *   octal mode ("100644")
   * @returns {Promise<string>} Tree SHA
   */
  async writeTree(files) {
    /** @type {{dirs: Map<string, any>, files: Map<string, {oid: string, mode: string}>}} */
    const root = { dirs: new Map(), files: new Map() };
    for (const [filePath, file] of files) {
      const parts = filePath.split('/');
      const name = /** @type {string} */ (parts.pop());
      let node = root;
      for (const part of parts) {
        if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: new Map() });
        node = node.dirs.get(part);
      }
      node.files.set(name, file);
    }

    const writeDir = async (/** @type {any} */ node, /** @type {string} */ prefix) => {
      /** @type {any[]} */
      const tree = [];
      for (const [name, child] of node.dirs) {
        if (node.files.has(name)) {
          throw new JJError('INVALID_TREE', `${prefix}${name} is both a file and a directory`, {
            files: [`${prefix}${name}`],
          });
        }
        const oid = await writeDir(child, `${prefix}${name}/`);
        tree.push({ mode: '040000', path: name, oid, type: 'tree' });
      }
      for (const [name, { oid, mode }] of node.files) {
        tree.push({ mode, path: name, oid, type: mode === '160000' ? 'commit' : 'blob' });
      }
      return await git.writeTree({ fs: this.fs, dir: this.dir, tree });
    };
    return await writeDir(root, '');
  }

  /**
   * Read a commit and list every file in its tree.
   *
   * @param {string} commitId
   * @param {Record<string|symbol, any>} [cache] - As for getObject()
   * @returns {Promise<{tree: string, parents: string[], files: Map<string, {oid: string, mode: string}>, message: string, author: any, committer: any}>}
   */
  async readCommitFiles(commitId, cache = {}) {
    const { dir } = this;
    const fs = forGit(this.fs);
    const { commit } = await git.readCommit({ fs, dir, cache, oid: commitId });
    /** @type {Map<string, {oid: string, mode: string}>} */
    const files = new Map();
    /** Commits after each other have most of their trees in common. @type {Map<string, any[]>} */
    const trees = (cache[TREES] ??= new Map());
    const read = async (/** @type {string} */ oid, /** @type {string} */ prefix) => {
      if (!trees.has(oid)) trees.set(oid, (await git.readTree({ fs, dir, cache, oid })).tree);
      for (const entry of /** @type {any[]} */ (trees.get(oid))) {
        if (entry.type === 'tree') await read(entry.oid, `${prefix}${entry.path}/`);
        else files.set(prefix + entry.path, { oid: entry.oid, mode: entry.mode });
      }
    };
    await read(commit.tree, '');
    const { message, author, committer } = commit;
    return { tree: commit.tree, parents: commit.parent, files, message, author, committer };
  }

  /**
   * @param {string} commitId
   * @param {object} [cache] - As for getObject()
   * @returns {Promise<any>} What the commit says, in the form of a change. null for one that a
   *   shallow clone does not have
   */
  async readCommitInfo(commitId, cache = {}) {
    const { dir } = this;
    const fs = forGit(this.fs);
    const read = await git.readCommit({ fs, dir, cache, oid: commitId }).catch((error) => {
      if (error.code === 'NotFoundError') return null;
      throw error;
    });
    if (!read) return null;
    const { tree, parent, message, author, committer } = read.commit;
    const signature = (/** @type {any} */ { name, email, timestamp, timezoneOffset }) => ({
      name,
      email,
      timestamp: new Date(timestamp * 1000).toISOString(),
      ...(timezoneOffset && { timezoneOffset }),
    });
    return {
      parents: parent,
      tree,
      description: message.trimEnd(),
      author: signature(author),
      committer: signature(committer),
      timestamp: signature(committer).timestamp,
    };
  }

  /**
   * @param {string} commitId
   * @param {string} ancestor
   * @returns {Promise<boolean>} False also when the history is not there to tell
   */
  async descendsFrom(commitId, ancestor) {
    const { dir } = this;
    const fs = forGit(this.fs);
    return git.isDescendent({ fs, dir, oid: commitId, ancestor, depth: -1 }).catch(() => false);
  }

  /**
   * @param {string} commitId
   * @param {object} [cache] - The same one for all commits of a walk. Without it, the index
   *   of a pack is read again for each
   * @returns {Promise<{ parents: string[], time: number }|null>} null for a commit that a
   *   shallow clone does not have
   */
  async readHistory(commitId, cache = {}) {
    const { dir } = this;
    const fs = forGit(this.fs);
    let found = this.history.get(commitId);
    if (!found) {
      const read = await git.readCommit({ fs, dir, cache, oid: commitId }).catch(() => null);
      if (!read) return null;
      found = { parents: read.commit.parent, time: read.commit.committer.timestamp };
      this.history.set(commitId, found);
    }
    return found;
  }

  /**
   * Point the current branch, or a detached HEAD, at a commit, and make the
   * index follow: entries of files that differ between the two commits are set
   * to the new one. Any other entry stays, whatever the user has staged there.
   *
   * @param {string} commitId
   * @param {string} [indexAt] - The commit of the index, when only the branch was moved since
   * @returns {Promise<string|undefined>} The name of the branch that moved
   */
  async moveHead(commitId, indexAt) {
    const { fs, dir } = this;
    const before = await git.resolveRef({ fs, dir, ref: 'HEAD' }).catch(() => null);
    if (before === commitId) return undefined;
    const branch = await this.currentBranch();
    await git.writeRef({ fs, dir, ref: branch || 'HEAD', value: commitId, force: true });

    // The index has no say in what a commit holds, so a problem with it is
    // reported and does not fail the operation. See checkIndex() for a damaged one.
    try {
      // Without an index, Git takes every file for deleted: make all of it again.
      const isKept = before && (await this.checkIndex()) && (await this.hasObject(before));
      const old = isKept ? (await this.readCommitFiles(before)).files : new Map();
      if (isKept && indexAt && (await this.hasObject(indexAt))) {
        const { files: inIndex } = await this.readCommitFiles(indexAt);
        for (const filepath of new Set([...old.keys(), ...inIndex.keys()])) {
          const { oid, mode } = old.get(filepath) || {};
          const other = inIndex.get(filepath);
          // Not the same in both: set it again below.
          if (other?.oid !== oid || other?.mode !== mode) old.set(filepath, { oid: '', mode: '' });
        }
      }
      const { files } = await this.readCommitFiles(commitId);
      const cache = {};
      for (const filepath of old.keys()) {
        if (files.has(filepath)) continue;
        await git.updateIndex({ fs, dir, cache, filepath, remove: true, force: true });
      }
      for (const [filepath, { oid, mode }] of files) {
        const previous = old.get(filepath);
        if (previous?.oid === oid && previous.mode === mode) continue;
        await git.updateIndex({
          fs,
          dir,
          cache,
          filepath,
          oid,
          mode: parseInt(mode, 8),
          add: true,
        });
      }
    } catch (error) {
      console.warn(`Could not update the Git index: ${error.message}`);
    }
    return branch?.slice('refs/heads/'.length);
  }

  /** @returns {Promise<boolean>} Whether Git has files on disk here, and an index for them */
  async hasCheckout() {
    const { fs, dir } = this;
    if (String(await git.getConfig({ fs, dir, path: 'core.bare' })) === 'true') return false;
    return Boolean(await fs.promises.stat(`${dir}/.git/index`).catch(() => null));
  }

  /** @returns {Promise<string|undefined>} Such as `refs/heads/main`, or none */
  async currentBranch() {
    const { fs, dir } = this;
    return (await git.currentBranch({ fs, dir, fullname: true })) || undefined;
  }

  /**
   * Throw when the Git index is damaged. Called before an operation changes anything.
   *
   * @returns {Promise<boolean>} False when there is none
   */
  async checkIndex() {
    const file = `${this.dir}/.git/index`;
    if (!(await this.fs.promises.stat(file).catch(() => null))) return false;
    try {
      await git.listFiles({ fs: this.fs, dir: this.dir });
      return true;
    } catch (error) {
      const start = await this.fs.promises.readFile(file).catch(() => []);
      if (String.fromCharCode(...start.slice(0, 4)) === 'DIRC' && start[7] === 4) {
        throw new JJError('GIT_INDEX_DAMAGED', `The Git index ${file} has version 4`, {
          path: file,
          originalError: error,
          suggestion: 'Run "git update-index --index-version 2". That keeps what is staged',
        });
      }
      throw new JJError('GIT_INDEX_DAMAGED', `Cannot read the Git index ${file}`, {
        path: file,
        originalError: error,
        suggestion:
          'Delete the file. The next operation makes it again from the current commit. ' +
          'Only what you staged yourself is lost',
      });
    }
  }

  /**
   * @returns {Promise<boolean>} Whether `core.autocrlf` of this repository makes Git
   *   store text files with LF line endings
   */
  async convertsLineEndings() {
    const value = await git.getConfig({ fs: this.fs, dir: this.dir, path: 'core.autocrlf' });
    return /^(true|input|yes|on|1)$/i.test(String(value ?? '').trim());
  }

  /**
   * The rules for all repositories of the user: `core.excludesFile`, or `git/ignore` in his
   * configuration directory. Only where there are an environment and its files, so not in a
   * browser. `includeIf` is not followed.
   *
   * @returns {Promise<string>}
   */
  async globalExcludes() {
    const env = typeof process === 'undefined' ? undefined : process.env;
    if (!env) return '';
    // As Git for Windows: without HOME, a home directory on another drive goes first.
    const onDrive = env.HOMEDRIVE && env.HOMEPATH && `${env.HOMEDRIVE}${env.HOMEPATH}`;
    const isThere = async (/** @type {string} */ directory) =>
      this.fs.promises.stat(directory).then(
        (/** @type {any} */ stats) => stats.isDirectory(),
        () => false
      );
    const home =
      env.HOME || (onDrive && (await isThere(onDrive)) ? onDrive : undefined) || env.USERPROFILE;
    const configHome = env.XDG_CONFIG_HOME || (home && `${home}/.config`);
    /** @param {string} file @returns {Promise<string|null>} */
    const read = async (file) => {
      try {
        return await this.fs.promises.readFile(file, 'utf8');
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code) && !this.unreadable.has(file)) {
          this.unreadable.add(file);
          console.warn(
            `Cannot read ${file} (${error.code || error.message}), so files that only it ignores are not ignored`
          );
        }
        return null;
      }
    };
    const expand = (/** @type {string} */ file, /** @type {string} */ from) => {
      if (file.startsWith('~/')) return `${home}${file.slice(1)}`;
      return /^([\\/]|[A-Za-z]:)/.test(file) ? file : `${from}/${file}`;
    };
    /** @param {string|undefined} file @param {number} [depth] @returns {Promise<string|null>} */
    const settingIn = async (file, depth = 0) => {
      const text = file && depth < 10 ? await read(file) : null;
      if (text === null || !file) return null;
      const readFile = async () => text;
      const missing = async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      };
      const others = { writeFile: missing, mkdir: missing, rmdir: missing, unlink: missing };
      const more = { readdir: missing, readlink: missing, symlink: missing, stat: missing };
      const view = { promises: { ...others, ...more, lstat: missing, readFile } };
      const from = file.replace(/[\\/][^\\/]*$/, '');
      const all = async (/** @type {string} */ path) =>
        (await git.getConfigAll({ fs: view, gitdir: '/', path }).catch(() => [])) || [];
      const own = (await all('core.excludesFile')).pop();
      if (own !== undefined) return own === '' ? '' : expand(String(own), this.dir);
      for (const included of (await all('include.path')).reverse()) {
        const found = await settingIn(expand(String(included), from), depth + 1);
        if (found !== null) return found;
      }
      return null;
    };
    const programs = env.ProgramFiles || env.PROGRAMFILES;
    const system =
      env.GIT_CONFIG_SYSTEM !== undefined
        ? [env.GIT_CONFIG_SYSTEM]
        : [
            '/etc/gitconfig',
            '/usr/local/etc/gitconfig',
            '/opt/homebrew/etc/gitconfig',
            programs && `${programs}/Git/etc/gitconfig`,
            // Git for Windows that is installed for one user.
            env.LOCALAPPDATA && `${env.LOCALAPPDATA}/Programs/Git/etc/gitconfig`,
          ];
    const user =
      env.GIT_CONFIG_GLOBAL !== undefined
        ? [env.GIT_CONFIG_GLOBAL]
        : [home && `${home}/.gitconfig`, configHome && `${configHome}/git/config`];
    const hasSystem = !/^(1|true|yes|on)$/i.test(env.GIT_CONFIG_NOSYSTEM || '');
    // The first that has the setting wins.
    for (const file of [`${this.dir}/.git/config`, ...user, ...(hasSystem ? system : [])]) {
      const found = await settingIn(file || undefined);
      if (found !== null) return found === '' ? '' : ((await read(found)) ?? '');
    }
    return configHome ? ((await read(`${configHome}/git/ignore`)) ?? '') : '';
  }

  /**
   * @returns {Promise<string>} The `.git` directory, also when `.git` is a file that names it
   */
  async gitDirectory() {
    const own = `${this.dir}/.git`;
    const text = await this.fs.promises.readFile(own, 'utf8').catch(() => '');
    const target = /^gitdir: (.*)/.exec(String(text))?.[1].trim();
    if (!target) return own;
    return /^([\\/]|[A-Za-z]:)/.test(target) ? target : `${this.dir}/${target}`;
  }

  /**
   * Which of these files Git ignores, by the `.gitignore` files given, `.git/info/exclude`
   * and the rules for all repositories of the user.
   *
   * @param {Iterable<string>} files - Paths relative to the repository
   * @param {(path: string) => Promise<string|null>} readIgnoreFile - Text of a
   *   `.gitignore` file, by its path relative to the repository
   * @returns {Promise<Set<string>>}
   */
  async ignoredFiles(files, readIgnoreFile) {
    const missing = async () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    // A name of the view below. isomorphic-git writes the real one in another way on Windows,
    // with other slashes, so what is read there would not be found.
    const gitdir = '/.git';
    /** @type {Map<string, Promise<string|null>>} */
    const texts = new Map([[gitdir, Promise.resolve(null)]]);
    // Before those of the repository, as a later rule wins.
    const excludes = (async () => {
      const gitDirectory = await this.gitDirectory();
      const read = (/** @type {string} */ name) =>
        this.fs.promises.readFile(name, 'utf8').catch(() => '');
      // In a linked worktree, the one of the main repository, as in Git.
      const common = String(await read(`${gitDirectory}/commondir`)).trim();
      const above = /^([\\/]|[A-Za-z]:)/.test(common) ? common : `${gitDirectory}/${common || '.'}`;
      const own = await read(`${above}/info/exclude`);
      return markDots(`${await this.globalExcludes()}\n${own}`);
    })();
    texts.set(`${gitdir}/info/exclude`, excludes);
    const readFile = async (/** @type {string} */ marked) => {
      const fullPath = marked.split(DOTS_MARK).join('');
      if (!texts.has(fullPath)) {
        texts.set(
          fullPath,
          fullPath.endsWith('/.gitignore')
            ? readIgnoreFile(fullPath.slice(1)).then((text) => text && markDots(text))
            : this.fs.promises.readFile(fullPath, 'utf8').catch(() => null)
        );
      }
      return (await texts.get(fullPath)) ?? missing();
    };
    const stat = async (/** @type {string} */ fullPath) => {
      await readFile(fullPath);
      return { isFile: () => true, isDirectory: () => false };
    };
    // A view of the change as it would be on disk, at `/`.
    const view = {
      promises: {
        ...{ writeFile: missing, mkdir: missing, rmdir: missing, unlink: missing },
        ...{ readdir: missing, readlink: missing, symlink: missing },
        ...{ readFile, stat, lstat: stat },
      },
    };
    const directoryOf = (/** @type {string} */ file) =>
      file.slice(0, Math.max(file.lastIndexOf('/'), 0));
    // Every command asks again for all ignored files on disk, which can be many.
    /** @type {Map<string, Promise<string>>} */
    const rules = new Map();
    const rulesIn = async (/** @type {string} */ directory) => {
      const above = directory ? await rulesFor(directoryOf(directory)) : await excludes;
      const text = await readFile(`/${directory && `${directory}/`}.gitignore`).catch(() => '');
      return text ? `${above}\0${directory}\0${text}` : above;
    };
    const rulesFor = (/** @type {string} */ directory) => {
      if (!rules.has(directory)) rules.set(directory, rulesIn(directory));
      return /** @type {Promise<string>} */ (rules.get(directory));
    };
    const isIgnored = async (/** @type {string} */ filepath) => {
      const by = await rulesFor(directoryOf(filepath));
      const known = this.ignoredBy.get(filepath);
      if (known?.by === by) return known.is;
      const is = await git.isIgnored({ fs: view, dir: '/', gitdir, filepath: markDots(filepath) });
      if (this.ignoredBy.size >= 100000) this.ignoredBy.clear();
      this.ignoredBy.set(filepath, { by, is });
      return is;
    };
    // Everything in an ignored directory is ignored.
    /** @type {Map<string, Promise<boolean>>} */
    const directories = new Map([['', Promise.resolve(false)]]);
    /** @type {(directory: string) => Promise<boolean>} */
    const isDirectoryIgnored = (directory) => {
      const known = directories.get(directory);
      if (known) return known;
      const found = isDirectoryIgnored(directoryOf(directory)).then(
        (/** @type {boolean} */ above) => above || isIgnored(directory)
      );
      directories.set(directory, found);
      return found;
    };
    const ignored = new Set();
    for (const filepath of files) {
      // Not a path in the repository. No rule is about it, and nothing writes it.
      if (filepath.split('/').some((part) => ['', '.', '..'].includes(part))) continue;
      if ((await isDirectoryIgnored(directoryOf(filepath))) || (await isIgnored(filepath))) {
        ignored.add(filepath);
      }
    }
    return ignored;
  }

  /**
   * Stage all files in the working directory
   *
   * @returns {Promise<void>}
   */
  async stageAll() {
    try {
      // Get all files in the directory
      const files = await this._getAllFiles(this.dir);
      await this._removeReplaced(files);

      // Add each file to the index
      for (const filepath of files) {
        try {
          await git.add({
            fs: this.fs,
            dir: this.dir,
            filepath,
          });
        } catch (error) {
          // Skip files that can't be staged (like .git directory)
          if (error.code !== 'ENOENT') {
            throw new JJError(
              'STAGE_FILE_FAILED',
              `Could not stage ${filepath}: ${error.message}`,
              { filepath, originalError: error.message }
            );
          }
        }
      }
    } catch (error) {
      // A per-file STAGE_FILE_FAILED (thrown above) is already categorized —
      // re-throw it as-is instead of losing its specific code by re-wrapping
      // it in the more generic STAGE_FAILED (which is reserved for failures
      // in _getAllFiles() itself, e.g. an unreadable directory).
      if (error instanceof JJError) {
        throw error;
      }
      throw new JJError('STAGE_FAILED', `Failed to stage files: ${error.message}`, {
        originalError: error,
      });
    }
  }

  /**
   * Remove index entries that cannot exist next to the files on disk: those below a
   * path that is a file or a link now, and those that are a directory now.
   *
   * @private
   * @param {string[]} files - Paths on disk
   */
  async _removeReplaced(files) {
    const present = new Set(files);
    const directories = new Set();
    const parentsOf = (/** @type {string} */ filepath) => {
      const parts = filepath.split('/');
      return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'));
    };
    for (const filepath of files) for (const parent of parentsOf(filepath)) directories.add(parent);
    for (const filepath of await git.listFiles({ fs: this.fs, dir: this.dir })) {
      if (directories.has(filepath) || parentsOf(filepath).some((parent) => present.has(parent))) {
        await git.remove({ fs: this.fs, dir: this.dir, filepath });
      }
    }
  }

  /**
   * Get all files in a directory recursively (helper method)
   *
   * @private
   * @param {string} dir - Directory path
   * @param {string} [baseDir=''] - Base directory for relative paths
   * @returns {Promise<string[]>} Array of relative file paths
   */
  async _getAllFiles(dir, baseDir = '') {
    const files = [];
    const entries = await this.fs.promises.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const name = entry.name || entry;
      const fullPath = `${dir}/${name}`;
      const relativePath = baseDir ? `${baseDir}/${name}` : name;

      // Skip .git and .jj directories
      if (name === '.git' || name === '.jj') {
        continue;
      }

      try {
        const stats = await lstat(this.fs, fullPath);
        if (stats.isSymbolicLink?.()) {
          // Committed as the link it is. Its target may be outside the repository.
          files.push(relativePath);
        } else if (stats.isDirectory && stats.isDirectory()) {
          // Recurse into subdirectories
          const subFiles = await this._getAllFiles(fullPath, relativePath);
          files.push(...subFiles);
        } else if (stats.isFile && stats.isFile()) {
          files.push(relativePath);
        } else {
          // For simple objects without methods
          const isDir = (await this.fs.promises.readdir(fullPath).catch(() => null)) !== null;
          if (isDir) {
            const subFiles = await this._getAllFiles(fullPath, relativePath);
            files.push(...subFiles);
          } else {
            files.push(relativePath);
          }
        }
      } catch (error) {
        // Skip files we can't read
        continue;
      }
    }

    return files;
  }

  /**
   * Fetch objects and refs from remote repository
   *
   * @param {Object} opts - Fetch options
   * @param {string} opts.remote - Remote name or URL
   * @param {string[]} [opts.refs] - Ref specs to fetch. Without it all branches, and those that
   *   the remote has deleted go
   * @param {number} [opts.depth] - Create a shallow clone with history truncated to depth (v0.4)
   * @param {boolean} [opts.relative] - Depth measured from current shallow depth (v0.4)
   * @param {boolean} [opts.singleBranch] - Only fetch single branch (v0.4)
   * @param {boolean} [opts.noTags] - Don't fetch tags (v0.4)
   * @param {string} [opts.corsProxy] - CORS proxy URL
   * @param {any} [opts.onProgress] - Progress callback
   * @param {any} [opts.onAuth] - Authentication callback
   * @param {Set<string>} [opts.seen] - Gets the names of the branches that the remote has
   * @param {(name: string) => boolean|undefined} [opts.isBranch] - Whether the remote had a branch
   *   of that name, when that is known
   * @returns {Promise<{fetchedRefs: Array<any>, updatedRefs: Array<any>, prunedRefs?: string[]}>} Fetch result
   */
  async fetch(opts) {
    if (!this.http) {
      throw new JJError(
        'NETWORK_NOT_AVAILABLE',
        'HTTP client not provided - network operations unavailable',
        { suggestion: 'Provide http option when creating backend' }
      );
    }

    try {
      const fetchedRefs = [];
      const updatedRefs = [];

      if (!opts.refs && !opts.singleBranch) {
        const pruned = await this.fetchBranches(opts);
        for (const [name, oid] of await this.remoteBranches(opts.remote)) {
          fetchedRefs.push({ name: `refs/remotes/${opts.remote}/${name}`, oid });
        }
        updatedRefs.push(...fetchedRefs.map(({ name }) => name));
        return { fetchedRefs, updatedRefs, ...(pruned.length > 0 && { prunedRefs: pruned }) };
      }

      // Fetch each ref spec (isomorphic-git fetches one at a time)
      const refsToFetch = opts.refs || ['HEAD'];
      const { fs, written } = await this.watchRefs(opts.remote);
      for (const ref of refsToFetch) {
        await git.fetch({
          fs,
          http: this.http,
          dir: this.dir,
          remote: opts.remote,
          ref,
          depth: opts.depth, // v0.4: Shallow clone support
          relative: opts.relative, // v0.4: Relative depth
          singleBranch: opts.singleBranch, // v0.4: Single branch only
          tags: opts.noTags === true ? false : undefined, // v0.4: Skip tags
          corsProxy: opts.corsProxy,
          onProgress: opts.onProgress,
          onAuth: opts.onAuth,
        });

        // Track fetched ref
        const remoteRef = `refs/remotes/${opts.remote}/${ref.replace('refs/heads/', '')}`;
        const oid = await this.readRef(remoteRef);
        if (oid) {
          fetchedRefs.push({ name: remoteRef, oid });
          updatedRefs.push(remoteRef);
        }
      }

      for (const name of written) opts.seen?.add(name);
      return { fetchedRefs, updatedRefs };
    } catch (error) {
      if (error.code === 'HttpError' || error.code === 'NetworkError') {
        throw new JJError('NETWORK_ERROR', `Network error during fetch: ${error.message}`, {
          remote: opts.remote,
          originalError: error,
        });
      }
      if (error.code === 'AuthError') {
        throw new JJError('AUTH_FAILED', `Authentication failed: ${error.message}`, {
          remote: opts.remote,
          originalError: error,
        });
      }
      throw new JJError('FETCH_FAILED', `Fetch failed: ${error.message}`, {
        remote: opts.remote,
        originalError: error,
      });
    }
  }

  /**
   * Fetch all branches. Those that the remote has deleted go here too.
   *
   * @param {any} opts - As for fetch()
   * @returns {Promise<string[]>} The refs that went
   */
  async fetchBranches(opts) {
    const { http, dir } = this;
    const { remote, corsProxy, onAuth } = opts;
    const before = await this.remoteBranches(remote);
    const { fs, written } = await this.watchRefs(remote);
    let isEmpty;
    try {
      const { fetchHead } = await git.fetch({
        fs,
        http,
        dir,
        remote,
        remoteRef: 'HEAD',
        depth: opts.depth,
        relative: opts.relative,
        tags: opts.noTags === true ? false : undefined,
        corsProxy,
        onProgress: opts.onProgress,
        onAuth,
      });
      isEmpty = fetchHead === null;
    } catch (error) {
      if (error.code === 'NotFoundError') {
        error.message +=
          ' The default branch of the remote does not exist, and isomorphic-git cannot fetch ' +
          'without it. Choose another default branch on the remote';
      }
      throw error;
    }
    for (const name of written) opts.seen?.add(name);
    // Not with its own `prune`: that takes all that is not on the remote.
    if (isEmpty || written.size > 0) {
      const isCovered = await this.coversBranch(remote);
      // Those that were in the way went already.
      for (const name of (await this.remoteBranches(remote)).keys()) {
        if (!before.has(name) || written.has(name) || !isCovered(name)) continue;
        const isBranch = opts.isBranch?.(name) ?? (await this.isFetchedBranch(remote, name));
        if (isBranch) await this.deleteRef(`refs/remotes/${remote}/${name}`);
      }
    }
    const now = await this.remoteBranches(remote);
    const pruned = [...before.keys()].filter((name) => !now.has(name));
    if (pruned.length > 0) await this.setRemoteHead(remote, await this.remoteHead(remote));
    // A shallow clone can have got the history that it lacked.
    this.history.clear();
    return pruned.map((name) => `refs/remotes/${remote}/${name}`);
  }

  /**
   * Push objects and refs to remote repository
   *
   * @param {Object} opts - Push options
   * @param {string} opts.remote - Remote name or URL
   * @param {string[]} [opts.refs] - Ref specs to push
   * @param {boolean} [opts.force] - Allow non-fast-forward
   * @param {string} [opts.corsProxy] - CORS proxy URL
   * @param {any} [opts.onProgress] - Progress callback
   * @param {any} [opts.onAuth] - Authentication callback
   * @returns {Promise<{pushedRefs: Array<{name: string, oid: string}>, rejectedRefs: Array<{name: string, code: string, reason: string, message: string}>}>} Push result.
   *   Each rejected ref carries a `code` (one of `AUTH_FAILED`,
   *   `NETWORK_ERROR`, `NON_FAST_FORWARD`, `OTHER`) and a human-readable
   *   `reason`, so callers can tell an auth failure apart from a
   *   non-fast-forward rejection instead of guessing (see issue #14).
   */
  async push(opts) {
    if (!this.http) {
      throw new JJError(
        'NETWORK_NOT_AVAILABLE',
        'HTTP client not provided - network operations unavailable',
        { suggestion: 'Provide http option when creating backend' }
      );
    }

    try {
      const pushedRefs = [];
      const rejectedRefs = [];

      // Push each ref spec (isomorphic-git pushes one at a time)
      const refsToPush = opts.refs || [];
      for (const ref of refsToPush) {
        try {
          await git.push({
            fs: forGit(this.fs),
            http: this.http,
            dir: this.dir,
            remote: opts.remote,
            ref,
            force: opts.force || false,
            corsProxy: opts.corsProxy,
            onProgress: opts.onProgress,
            onAuth: opts.onAuth,
          });

          // Track pushed ref
          const oid = await this.readRef(ref);
          if (oid) {
            pushedRefs.push({ name: ref, oid });
          }
        } catch (pushError) {
          // Track rejected refs with the categorized reason so callers can
          // distinguish an auth failure from a non-fast-forward rejection
          // (or a network blip) instead of guessing — see issue #14. A
          // caller that blindly retries with force:true on every rejection
          // risks doing so on what was actually an auth/network problem.
          const { code, reason } = this._categorizePushError(pushError);
          rejectedRefs.push({ name: ref, code, reason, message: pushError.message });
        }
      }

      return { pushedRefs, rejectedRefs };
    } catch (error) {
      if (error.code === 'HttpError' || error.code === 'NetworkError') {
        throw new JJError('NETWORK_ERROR', `Network error during push: ${error.message}`, {
          remote: opts.remote,
          originalError: error,
        });
      }
      if (error.code === 'AuthError') {
        throw new JJError('AUTH_FAILED', `Authentication failed: ${error.message}`, {
          remote: opts.remote,
          originalError: error,
        });
      }
      if (error.code === 'PushRejectedError') {
        throw new JJError('PUSH_REJECTED', `Push rejected (non-fast-forward): ${error.message}`, {
          remote: opts.remote,
          suggestion: 'Use force option or pull first',
          originalError: error,
        });
      }
      throw new JJError('PUSH_FAILED', `Push failed: ${error.message}`, {
        remote: opts.remote,
        originalError: error,
      });
    }
  }

  /**
   * Categorize a per-ref push failure into a stable code/reason pair so
   * callers can distinguish auth failures, network errors, and
   * non-fast-forward rejections from each other and from other/unknown
   * failures — see issue #14. isomorphic-git doesn't throw a single
   * "AuthError" class; auth failures generally surface as an HttpError with
   * a 401/403 status code (or a UserCanceledError if onAuth cancels).
   *
   * @private
   * @param {any} error - Error thrown by git.push() for a single ref
   * @returns {{code: string, reason: string}}
   */
  _categorizePushError(error) {
    const errCode = error && error.code;

    if (errCode === 'PushRejectedError') {
      const reason = error.data && error.data.reason;
      return {
        code: 'NON_FAST_FORWARD',
        reason: reason === 'tag-exists' ? 'tag already exists on remote' : 'non-fast-forward',
      };
    }

    if (errCode === 'HttpError') {
      const status = error.data && error.data.statusCode;
      if (status === 401 || status === 403) {
        return { code: 'AUTH_FAILED', reason: `HTTP ${status}` };
      }
      return { code: 'NETWORK_ERROR', reason: status ? `HTTP ${status}` : 'HTTP error' };
    }

    if (
      errCode === 'AuthError' ||
      errCode === 'UserCanceledError' ||
      errCode === 'MissingUsernameError' ||
      errCode === 'MissingPasswordTokenError'
    ) {
      return { code: 'AUTH_FAILED', reason: errCode };
    }

    if (errCode === 'NetworkError' || errCode === 'UnknownTransportError') {
      return { code: 'NETWORK_ERROR', reason: errCode };
    }

    return { code: 'OTHER', reason: (error && error.message) || String(error) };
  }

  /**
   * Throw for a repository that isomorphic-git cannot work with. It would fail later,
   * with an error that does not say why.
   *
   * @returns {Promise<void>}
   */
  async checkRepository() {
    await this.checkSparseCheckout();
    if (await this._isLinkedWorktree()) {
      throw new JJError('GIT_WORKTREE_NOT_SUPPORTED', `${this.dir} is an additional Git worktree`, {
        dir: this.dir,
        suggestion:
          'isomorphic-git does not see the branches of the repository from there. Use the ' +
          'main worktree, and workspace.add() for more directories',
      });
    }
    const { fs, dir } = this;
    /** @type {Array<[string, string, string]>} */
    const formats = [
      ['extensions.objectformat', 'sha1', 'SHA-256 object IDs'],
      ['extensions.refstorage', 'files', 'refs stored as a reftable'],
    ];
    for (const [setting, known, description] of formats) {
      const value = await git.getConfig({ fs, dir, path: setting }).catch(() => undefined);
      if (value === undefined || String(value).toLowerCase() === known) continue;
      throw new JJError(
        'GIT_FORMAT_NOT_SUPPORTED',
        `The Git repository in ${dir} has ${description}, which isomorphic-git cannot read`,
        { dir, suggestion: `Use a clone without that setting (${setting} = ${value})` }
      );
    }
  }

  /**
   * Throw when `git sparse-checkout` leaves files out of the directory: they look like
   * files that were deleted, and the next commit would delete them.
   *
   * @returns {Promise<void>}
   */
  async checkSparseCheckout() {
    const gitDir = await this._gitDir();
    let isSparse = false;
    // The second one is where Git puts the setting. It counts more than the first.
    for (const name of ['config', 'config.worktree']) {
      const text = await this.fs.promises
        .readFile(`${gitDir}/${name}`, 'utf8')
        .catch((/** @type {any} */ error) => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return '';
          throw error;
        });
      const settings = String(text).matchAll(/^[ \t]*sparseCheckout\b[ \t]*(?:=[ \t]*"?(\w*))?/gim);
      for (const [, value = 'true'] of settings) isSparse = /^(true|yes|on|[1-9]\d*)$/i.test(value);
    }
    if (!isSparse) {
      // Whatever the configuration says, this is what Git goes by.
      const missing = [];
      for (const name of await this._skippedFiles(`${gitDir}/index`)) {
        const isMissing = await lstat(this.fs, `${this.dir}/${name}`).then(
          () => false,
          (error) => ['ENOENT', 'ENOTDIR'].includes(error.code)
        );
        if (isMissing) missing.push(name);
      }
      if (missing.length === 0) return;
      const some = `${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ', ...' : ''}`;
      throw new JJError(
        'GIT_SPARSE_CHECKOUT',
        `${missing.length} file(s) are not on disk, and Git was told not to look at them ` +
          `(skip-worktree): ${some}. The next commit would delete them, so nothing was changed`,
        {
          dir: this.dir,
          files: missing,
          suggestion:
            'Get them with "git sparse-checkout disable", or one of them with ' +
            '"git update-index --no-skip-worktree <file>" and "git checkout -- <file>". ' +
            'To delete it, run only the first of these two',
        }
      );
    }
    throw new JJError(
      'GIT_SPARSE_CHECKOUT',
      `Git has only some of the files of ${this.dir} checked out (git sparse-checkout), and ` +
        'the next commit would delete the others, so nothing was changed',
      { dir: this.dir, suggestion: 'Get all files with "git sparse-checkout disable"' }
    );
  }

  /**
   * isomorphic-git reads the flag and does not give it to anyone.
   *
   * @private
   * @param {string} file - The Git index
   * @returns {Promise<string[]>} The files in it with the flag skip-worktree
   */
  async _skippedFiles(file) {
    const bytes = await this.fs.promises.readFile(file).catch(() => null);
    // Only version 3 has such flags in a form that isomorphic-git reads. See checkIndex().
    if (!bytes || bytes.length < 12 || utf8Decode(bytes.slice(0, 4)) !== 'DIRC') return [];
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (view.getUint32(4) !== 3) return [];
    const names = [];
    let at = 12;
    for (let left = view.getUint32(8); left > 0 && at + 62 < bytes.length; left--) {
      const isExtended = (view.getUint16(at + 60) & 0x4000) !== 0;
      const start = at + (isExtended ? 64 : 62);
      const end = bytes.indexOf(0, start);
      if (end < 0) break;
      if (isExtended && (view.getUint16(at + 62) & 0x4000) !== 0) {
        names.push(utf8Decode(bytes.slice(start, end)));
      }
      at += (Math.floor((end - at) / 8) + 1) * 8; // 1 to 8 zeros
    }
    return names;
  }

  /**
   * @private
   * @returns {Promise<string>} `.git`, or the directory that a `.git` file names
   */
  async _gitDir() {
    const file = `${this.dir}/.git`;
    const text = await this.fs.promises.readFile(file, 'utf8').catch(() => null);
    if (text === null) return file;
    const gitdir = String(text)
      .replace(/^gitdir: /, '')
      .trimEnd();
    return /^([/\\]|[a-z]:)/i.test(gitdir) ? gitdir : `${this.dir}/${gitdir}`;
  }

  /**
   * @private
   * @returns {Promise<boolean>} Whether `git worktree add` made this directory
   */
  async _isLinkedWorktree() {
    try {
      await this.fs.promises.stat(`${await this._gitDir()}/commondir`);
      return true;
    } catch {
      return false; // no .git yet, a directory, or the .git file of a submodule
    }
  }

  /**
   * Create minimal .jj/repo structure for jj CLI compatibility
   * @private
   */
  async _createJJRepoStructure() {
    await assertOwnMetadata(this.fs, this.dir);
    const jjDir = `${this.dir}/.jj`;
    const jjRepo = `${jjDir}/repo`;

    // Create directory structure
    await mkdirp(this.fs, `${jjRepo}/store`);
    await mkdirp(this.fs, `${jjRepo}/store/extra/heads`);
    await mkdirp(this.fs, `${jjRepo}/op_store/operations`);
    await mkdirp(this.fs, `${jjRepo}/op_store/views`);
    await mkdirp(this.fs, `${jjRepo}/op_heads/heads`);
    await mkdirp(this.fs, `${jjRepo}/index`);
    await mkdirp(this.fs, `${jjRepo}/submodule_store`);
    await mkdirp(this.fs, `${jjDir}/working_copy`);

    // Write type files
    await this.fs.promises.writeFile(`${jjRepo}/store/type`, 'git');
    await this.fs.promises.writeFile(`${jjRepo}/store/git_target`, '../../../.git');
    await this.fs.promises.writeFile(`${jjRepo}/op_store/type`, 'simple_op_store');
    await this.fs.promises.writeFile(`${jjRepo}/op_heads/type`, 'simple_op_heads_store');
    await this.fs.promises.writeFile(`${jjRepo}/index/type`, 'default');
    await this.fs.promises.writeFile(`${jjRepo}/submodule_store/type`, 'default');
    await this.fs.promises.writeFile(`${jjDir}/working_copy/type`, 'local');

    // Create .jj/.gitignore to prevent git from tracking jj metadata
    await this.fs.promises.writeFile(`${jjDir}/.gitignore`, '/*\n');

    // Add .jj to root .gitignore if it doesn't exist
    await this._ensureGitignore();

    // Create initial protobuf files for jj CLI compatibility
    await this._createInitialJJState();
  }

  /**
   * Create initial JJ state (protobuf files)
   * @private
   */
  async _createInitialJJState() {
    const heads = `${this.dir}/.jj/repo/op_heads/heads`;
    // Written last, so an init() that stopped later, or a clone, has the rest too.
    if ((await this.fs.promises.readdir(heads)).length > 0) return;

    // Generate unique IDs for initial state
    const operationId = randomHex(64); // 512-bit = 128 hex chars
    const viewId = randomHex(64);
    const emptyTreeId = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'; // Git's empty tree hash

    // The root of jj. jj finds the commits of the Git repository itself.
    const initialCommitId = '0000000000000000000000000000000000000000';

    // Create checkout file
    const checkout = new JJCheckout(this.fs, this.dir);
    await checkout.writeCheckout(operationId, 'default');

    // Create tree_state file
    const treeState = new JJTreeState(this.fs, this.dir);
    await treeState.writeTreeState(emptyTreeId, []);

    // Create initial operation
    const opStore = new JJOperationStore(this.fs, this.dir);
    const metadata = {
      start_time: {
        millis_since_epoch: Date.now(),
        tz_offset: new Date().getTimezoneOffset(),
      },
      end_time: {
        millis_since_epoch: Date.now(),
        tz_offset: new Date().getTimezoneOffset(),
      },
      description: 'initialize repo',
      hostname: 'localhost',
      username: 'user',
      is_snapshot: false,
      tags: {},
    };
    await opStore.writeOperation(operationId, viewId, [], metadata);

    // Create initial view
    const viewStore = new JJViewStore(this.fs, this.dir);
    await viewStore.writeView(viewId, [initialCommitId], { default: initialCommitId });

    // Write operation head - the filename IS the operation ID
    const opHeadPath = `${heads}/${operationId}`;
    await this.fs.promises.writeFile(opHeadPath, '');
  }

  /**
   * Ensure .gitignore has .jj/ entry
   * @private
   */
  async _ensureGitignore() {
    const gitignorePath = `${this.dir}/.gitignore`;
    // Not through a link. `.jj/.gitignore` keeps Git from seeing .jj as well.
    const stats = await lstat(this.fs, gitignorePath).catch(() => null);
    if (stats?.isSymbolicLink?.()) return;
    let content = '';

    try {
      content = await this.fs.promises.readFile(gitignorePath, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    // Check if .jj is already in .gitignore
    const lines = content.split('\n');
    const hasJJ = lines.some((line) => line.trim() === '.jj' || line.trim() === '.jj/');

    if (!hasJJ) {
      // Add .jj to .gitignore
      const newContent = content + (content && !content.endsWith('\n') ? '\n' : '') + '.jj/\n';
      await this._writeWhole(gitignorePath, newContent, stats?.mode);
    }
  }

  /**
   * Write a file outside of .jj so that a process that is killed does not leave half of it.
   *
   * @param {string} file
   * @param {string|Uint8Array} content
   * @param {number} [mode] - Of the file that is there
   * @private
   */
  async _writeWhole(file, content, mode) {
    const { promises } = this.fs;
    // Not next to the file, where a leftover would become part of a change.
    const temporary = `${this.dir}/.jj/init.tmp.${randomHex(16)}`;
    try {
      await mkdirp(this.fs, `${this.dir}/.jj`);
      await promises.writeFile(temporary, content);
      if (mode && promises.chmod) await promises.chmod(temporary, mode & 0o777);
      await promises.rename(temporary, file);
    } catch (error) {
      await promises.unlink(temporary).catch(() => {});
      if (['ENOSPC', 'EDQUOT', 'EIO', 'EROFS'].includes(error.code)) throw error;
      // The directory can be on another disk, or read-only, and the file not.
      await promises.writeFile(file, content);
    }
  }

  /**
   * For git.init(), which writes its two files in place.
   *
   * @returns {any} An fs whose writeFile() is _writeWhole()
   * @private
   */
  _wholeFilesFs() {
    /** @type {Record<string, any>} */
    const promises = {};
    const names = ['readFile', 'mkdir', 'rmdir', 'unlink', 'stat', 'lstat', 'readdir'];
    for (const name of [...names, 'readlink', 'symlink', 'rm']) {
      const method = this.fs.promises[name];
      if (typeof method === 'function') promises[name] = method.bind(this.fs.promises);
    }
    promises.writeFile = (/** @type {string} */ file, /** @type {any} */ content) =>
      this._writeWhole(file, content);
    return { promises };
  }
}
