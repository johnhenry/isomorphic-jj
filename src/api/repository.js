/**
 * Repository API - Main factory function and repository operations
 */

import { Storage } from '../core/storage-manager.js';
import { ChangeGraph, markLegacySnapshot, upgradeGraphData } from '../core/change-graph.js';
import { NOT_RECORDED, WorkingCopy } from '../core/working-copy.js';
import { OperationLog } from '../core/operation-log.js';
import { BookmarkStore, REMOTE_BOOKMARKS_PATH, withoutPrototype } from '../core/bookmark-store.js';
import { TagStore } from '../core/tag-store.js';
import { RepositoryLock } from '../core/repository-lock.js';
import { Turns } from '../core/turns.js';
import { patientHttp } from '../utils/patient-http.js';
import { RevsetEngine } from '../core/revset-engine.js';
import { ConflictModel } from '../core/conflict-model.js';
import {
  FileContents,
  MAX_INLINE_TOTAL,
  SNAPSHOT_FORMAT,
  STORE_WRITE_FAILED,
  entryOf,
  isInlineText,
  isUnreadable,
  linkTarget,
  linksLast,
  withExecutable,
  withoutLeadingSlash,
} from '../core/file-contents.js';
import { CommitFiles, SUBMODULE, isCommitId } from '../core/commit-files.js';
import { filesAt, findBoth, isAt, placeFinder, withFilesAt } from '../core/file-or-directory.js';
import { MergeDriverRegistry } from '../core/merge-driver-registry.js';
import { WorkspaceManager } from '../core/workspace-manager.js';
import { BackgroundOps } from '../core/background-ops.js';
import { UserConfig } from '../core/user-config.js';
import { GitHistory } from '../core/git-history.js';
import { foldersOf, forGit, IsomorphicGitBackend } from '../backend/isomorphic-git-backend.js';
import { utf8Decode } from '../utils/bytes.js';
import { JJError } from '../utils/errors.js';
import {
  isTreePath,
  isWorkingCopyPath,
  validatePath,
  withoutTrailingSlash,
} from '../utils/validation.js';
import { changeIdOfCommit, generateChangeId, randomHex } from '../utils/id-generation.js';
import * as path from '../utils/posix-path.js';
import { lstat, readLink } from '../utils/lstat.js';
import { assertOwnMetadata, guardMetadata } from '../utils/metadata-fs.js';
import { diffLines, keepSharedLines, mergeLines, unchangedLines } from '../utils/line-diff.js';
import { mkdirp } from '../utils/mkdirp.js';
import { isBusy, settled } from '../utils/settled.js';

// Files under .jj/ whose previous content every operation records, so undo()
// can bring it back whatever the operation was.
const GRAPH_PATH = 'repo/store/graph.json';
const BOOKMARKS_PATH = 'repo/store/bookmarks.json';
const WORKSPACES_PATH = 'repo/store/workspaces.json';
const WORKING_COPY_PATH = 'working_copy/default/state.json';
/** Files that 1.15.0 recorded in changes, although they are ignored. Nothing else reads it. */
const LEFT_OUT_PATH = 'repo/store/left-out.json';
const TAGS_PATH = 'store/tags.json';
/** The commit that this library put HEAD on last. */
const GIT_HEAD_PATH = 'repo/git_head.json';
/** Per bookmark, the change and commit it had when the Git branch was last at the same place. */
const GIT_REFS_PATH = 'repo/git_refs.json';
/** There while init() makes a repository, and after one that was stopped halfway. */
const UNFINISHED_PATH = 'repo/init.json';
// Not a file under .jj/: the remotes in Git's own configuration.
const REMOTES_KEY = 'git/remotes';
/** In `stateBefore`: the remote bookmarks that an operation moved, see BookmarkStore.setFetched(). */
const REMOTE_BOOKMARKS_KEY = 'git/remote-bookmarks';
// Option of new() for abandon(): what else its operation does.
const JOINED = Symbol('joined');

/** How a conflict can be resolved without giving the content. @type {any[]} */
const STRATEGIES = ['ours', 'theirs', 'union'];

/**
 * Create and initialize a JJ repository instance
 *
 * @param {Object} options - Configuration options
 * @param {any} options.fs - Filesystem implementation (Node fs or LightningFS)
 * @param {string} options.dir - Repository directory path
 * @param {any} [options.git] - isomorphic-git instance (enables Git backend)
 * @param {any} [options.http] - HTTP client for network operations
 * @param {string} [options.corsProxy] - CORS proxy used by git.clone/fetch/push
 * @param {{ name?: string, email?: string }} [options.author] - Default author, used when
 *   the repository has no configured user
 * @param {(event: any) => void} [options.onProgress] - Default progress callback for
 *   git.clone/fetch/push
 * @param {string|any} [options.backend] - Backend name ('isomorphic-git', 'memory') or backend instance
 * @param {boolean} [options.autoSnapshot] - Auto-snapshot the working dir before read/commit ops (default true)
 * @param {number} [options.lockTimeout] - How long a method waits for another process that works
 *   on the repository, or for a method of this instance that does nothing, in milliseconds
 *   (default 60000)
 * @param {boolean} [options.gitHistory] - log() and revsets have all commits of the Git history,
 *   as in jj, and not only what was imported as a change. Default: false
 * @param {boolean} [options.followHead] - After a commit made with Git, put a new working-copy
 *   change on top of it, as `jj` does (default false)
 *
 * @returns {Promise<Record<string, any>>} Initialized JJ instance
 */
export async function createJJ(options) {
  if (!options) {
    throw new JJError('INVALID_CONFIG', 'Missing configuration options', {
      suggestion: 'Provide { fs, dir, git?, http? }',
    });
  }

  const dir = path.withoutPrefix(options.dir);
  // Who only reads goes on without the lock where that cannot be written, but writes nothing.
  /** @type {any} */
  const fs =
    options.fs &&
    guardMetadata(
      options.fs,
      dir,
      () => lock.refusal,
      // The lock has a life of its own.
      (used) => String(used).startsWith(lock.dir) || turns.goesOn()
    );
  const git = options.git;
  const http = patientHttp(options.http);
  const backend = options.backend;
  // v1.6: automatically snapshot the working directory (disk-walk) before
  // read/commit operations, so files created out-of-band (editor, shell, git
  // checkout) are picked up — matching jj's "snapshot before every command".
  // Enabled by default; pass { autoSnapshot: false } to opt out.
  const autoSnapshot = options.autoSnapshot !== false;

  if (!fs) {
    throw new JJError('INVALID_CONFIG', 'Missing fs', {
      suggestion: 'Provide a filesystem implementation (Node fs, LightningFS, etc.)',
    });
  }

  if (!dir) {
    throw new JJError('INVALID_CONFIG', 'Missing dir', {
      suggestion: 'Provide a repository directory path',
    });
  }

  await assertOwnMetadata(options.fs, dir);

  // The types have them, but no version on npm ran them (issue #235).
  if (/** @type {any} */ (options).hooks) {
    console.warn(
      'The option `hooks` of createJJ() does nothing: preCommit and postCommit never run. Use ' +
        "jj.addEventListener('change:updating', ...), where event.preventDefault() stops the " +
        "change, and 'change:updated'"
    );
  }

  // Create core components
  const storage = /** @type {any} */ (new Storage(fs, dir));
  const baseGraph = new ChangeGraph(storage);
  const workingCopy = new WorkingCopy(storage, fs, dir);
  const oplog = new OperationLog(storage);
  const bookmarks = new BookmarkStore(storage);
  const tags = new TagStore(fs, `${dir}/.jj`, () => storage.keepBeforeImage(TAGS_PATH));
  const mergeDrivers = new MergeDriverRegistry(); // v0.5: merge drivers
  const contents = new FileContents(fs, dir);
  baseGraph.hasReferences = () => contents.madeReference;
  const conflicts = new ConflictModel(storage, fs, mergeDrivers, contents); // v0.5: pass registry
  const workspaces = new WorkspaceManager(storage, fs, dir);
  const lock = new RepositoryLock(fs, dir, options.lockTimeout);
  const turns = new Turns(options.lockTimeout);
  mergeDrivers.aside = (callback) => turns.aside(callback);
  turns.isDue = () => (lock.isLong() ? () => lock.letOthersIn() : null);
  /**
   * For what is not in a turn of a method: streams, and what comes after the network.
   *
   * @template T
   * @param {() => Promise<T>} method
   * @param {boolean} [isReading]
   * @returns {Promise<T>}
   */
  const alone = async (method, isReading) => {
    const start = async () => {
      // Not every method does, and another process can have moved it (issue #245). Those that
      // cannot do without it say why.
      await workingCopy.load().catch(() => {});
      return await method();
    };
    // Outside, so that those that wait for their turn share the lock. Each taking it again
    // would cost time, and another process would hold up one after the other. Inside, as it can
    // have been given away meanwhile, see letOthersIn().
    return await lock.run(() => turns.run(() => lock.run(start, isReading), isReading), isReading);
  };
  const userConfig = new UserConfig(storage, options.author);

  storage.undoPaths = new Set([
    GRAPH_PATH,
    BOOKMARKS_PATH,
    WORKSPACES_PATH,
    WORKING_COPY_PATH,
    TAGS_PATH,
  ]);

  /** @returns {Promise<Array<{remote: string, url: string}>>} */
  const listGitRemotes = async () => {
    const isomorphicGit = (await import('isomorphic-git')).default;
    return isomorphicGit.listRemotes({ fs, dir });
  };

  /** Call before changing the Git remotes, so the operation can be undone. */
  const keepRemotes = async () => {
    if (!storage.beforeImages.has(REMOTES_KEY)) {
      storage.beforeImages.set(REMOTES_KEY, await listGitRemotes());
    }
  };

  /**
   * Turn the before images collected since the last operation into what an
   * operation records:
   *   - changeSnapshot: the previous record of every change it modified
   *   - createdChanges: the changes it added
   *   - stateBefore: bookmarks, tags, workspaces, sparse patterns and Git
   *     remotes, each only when the operation changed it
   */
  const describeStateChange = async () => {
    const images = storage.takeBeforeImages();
    const same = (/** @type {any} */ a, /** @type {any} */ b) =>
      JSON.stringify(a) === JSON.stringify(b);

    /** @type {Record<string, any>} */
    const changeSnapshot = {};
    /** @type {string[]} */
    const createdChanges = [];
    const graphBefore = images.get(GRAPH_PATH);
    if (graphBefore) {
      upgradeGraphData(graphBefore);
      for (const [key, change] of Object.entries(graphBefore.changes)) {
        if (!same(change, baseGraph.nodes.get(key))) changeSnapshot[key] = change;
      }
      for (const key of baseGraph.nodes.keys()) {
        if (!(key in graphBefore.changes)) createdChanges.push(key);
      }
    }

    /** @type {Record<string, any>} */
    const stateBefore = {};
    for (const path of [BOOKMARKS_PATH, WORKSPACES_PATH]) {
      if (images.has(path) && !same(images.get(path), await storage.read(path))) {
        stateBefore[path] = images.get(path);
      }
    }
    if (images.has(TAGS_PATH)) {
      const before = images.get(TAGS_PATH) || {};
      // tags.json used to be a plain { name: changeId } map (see TagStore).
      const normal = 'tags' in before ? before : { tags: before, tracked: {} };
      const now = await tags.load();
      if (!same([normal.tags, normal.tracked || {}], [now, tags.tracking])) {
        stateBefore[TAGS_PATH] = normal;
      }
    }
    const stateFile = images.get(WORKING_COPY_PATH);
    if (stateFile) {
      const patterns = stateFile.sparsePatterns || [];
      if (!same(patterns, workingCopy.getSparsePatterns())) {
        stateBefore[WORKING_COPY_PATH] = patterns;
      }
    }
    if (images.has(REMOTES_KEY) && !same(images.get(REMOTES_KEY), await listGitRemotes())) {
      stateBefore[REMOTES_KEY] = images.get(REMOTES_KEY);
    }
    const replaced = bookmarks.takeReplaced();
    if (Object.keys(replaced).length > 0) stateBefore[REMOTE_BOOKMARKS_KEY] = replaced;
    return { changeSnapshot, createdChanges, stateBefore };
  };

  /** Set while undo(), redo() or operations.restore() runs. */
  let isReversal = false;

  /**
   * HEAD, while a method runs that found no commit to protect there.
   * @type {string|null}
   */
  let checkedHead = null;

  /**
   * The conflicts before the running operation changed them, for the methods that do not
   * record that themselves, and when replaying changes adds more.
   * @type {any}
   */
  let conflictsBefore = null;

  /**
   * The files in a snapshot from disk that nothing tracked. After an undo(), redo() brings
   * them back so, or the redo() after it would take them for files of a change.
   * @type {WeakMap<Record<string, string>, string[]>}
   */
  const untrackedIn = new WeakMap();

  /**
   * The files outside the sparse patterns in a snapshot of the disk. It has the entry of
   * the change for them, and says nothing about what is on disk.
   *
   * @type {WeakMap<object, Set<string>>}
   */
  const outsideIn = new WeakMap();

  /**
   * @param {Record<string, string>} snapshot - From snapshotFilesystem(), or {}
   * @param {string} name
   * @returns {boolean} Whether it has what was on disk there
   */
  const hasFromDisk = (snapshot, name) =>
    entryOf(snapshot, name) !== undefined && !outsideIn.get(snapshot)?.has(name);

  /** WorkingCopy.own at a snapshot from disk. @type {WeakMap<object, Record<string, any>>} */
  const ownAt = new WeakMap();
  /** Which of its files were executable. @type {WeakMap<Record<string, string>, string[]>} */
  const executablesAt = new WeakMap();

  /**
   * What decided whether files were recorded in a snapshot decides whether they may go.
   * @type {WeakMap<Record<string, string>, ReturnType<typeof wayFinder>>}
   */
  const wayFinders = new WeakMap();

  /** Conflicts from separateFiles() that are not stored yet. @type {any[]} */
  let separated = [];
  /** Changes that need another Git commit, as theirs has not the files of the change. */
  const repaired = new Set();

  /**
   * No change may have a name both as a file and as a directory: Git has no such commits,
   * and it cannot be put on disk. squash() and rebase() of 1.15.0 could record that. The
   * directory is kept, and the file goes into a conflict.
   *
   * @param {any} change - Its files are separated
   */
  const separateFiles = (change) => {
    const both = findBoth(Object.keys(change.fileSnapshot || {}));
    for (const name of both) {
      const { [name]: entry, ...files } = change.fileSnapshot;
      const side = { id: change.changeId, executables: change.executables || [] };
      const conflict = conflicts.createPathConflict(
        name,
        { files: {} },
        { ...side, files },
        { ...side, files: { [name]: entry } }
      );
      // The same one each time that the repository is opened, until the graph is saved.
      conflict.conflictId = `conflict-${change.changeId}-${name}`;
      conflict.message =
        `Change ${change.changeId.slice(0, 8)} has ${name} both as a file and as a ` +
        'directory. The directory is kept';
      separated.push(conflict);
      change.fileSnapshot = files;
      change.executables &&= change.executables.filter(
        (/** @type {string} */ file) => file !== name
      );
      delete change.gitTree;
      repaired.add(change.changeId);
    }
  };

  /** @returns {Promise<boolean>} Whether separateFiles() found conflicts that are new */
  const addSeparated = async () => {
    const found = separated;
    separated = [];
    if (found.length === 0) return false;
    await conflicts.load();
    const added = found.filter((conflict) => {
      const known = conflicts.getConflict(conflict.conflictId);
      return !known || known.resolved;
    });
    if (added.length > 0) conflictsBefore ??= snapshotConflicts();
    for (const conflict of added) {
      await conflicts.addConflict(conflict);
      console.warn(
        `${conflict.message}. To have the file instead, call conflicts.resolve() with ` +
          `conflictId "${conflict.conflictId}" and strategy "theirs"`
      );
    }
    return added.length > 0;
  };

  /**
   * 1.15.0 and earlier recorded ignored files in a change too, and left them out of its commit
   * only. They do not belong to it.
   *
   * Without a Git repository no commit says which file was tracked before a rule named it.
   * Then it was in the parent already, and stays.
   *
   * @param {any} change - They are taken out of it. Its parents come first
   * @returns {Promise<{ files: Record<string, string>, unclear: string[] }>} `unclear` are
   *   those that may have been tracked: the commit is gone, or a parent has the file
   */
  const takeOutIgnored = async (change) => {
    const names = Object.keys(change.fileSnapshot || {});
    const ignored = [...(await ignoredIn(names, change.fileSnapshot))];
    if (ignored.length === 0) return { files: {}, unclear: [] };
    const commit = await commitFiles.commitOf(change);
    const parents = await commitFiles.parentCommits(change);
    const isInParent = (/** @type {string} */ name) =>
      !gitBackend &&
      (change.parents || []).some(
        (/** @type {string} */ id) =>
          entryOf(baseGraph.nodes.get(id)?.fileSnapshot, name) !== undefined
      );
    const out = ignored.filter((name) => !commit?.files.has(name) && !isInParent(name));
    if (out.length === 0) return { files: {}, unclear: [] };
    const pick = (/** @type {(name: string) => boolean} */ isIt) =>
      Object.fromEntries(Object.entries(change.fileSnapshot).filter(([name]) => isIt(name)));
    const files = pick((name) => out.includes(name));
    change.fileSnapshot = pick((name) => !out.includes(name));
    if (change.executables) {
      change.executables = change.executables.filter(
        (/** @type {string} */ name) => !out.includes(name)
      );
    }
    const isUnclear = (/** @type {string} */ name) =>
      !commit || parents.some((parent) => parent.files.has(name));
    return { files, unclear: out.filter(isUnclear) };
  };

  /** @returns {any[]} All changes, each after its parents */
  const parentsFirst = () => {
    const sorted = new Set();
    const seen = new Set();
    for (const first of baseGraph.nodes.values()) {
      const waiting = [first];
      while (waiting.length > 0) {
        const change = waiting[waiting.length - 1];
        const parents = seen.has(change)
          ? []
          : (change.parents || [])
              .map((/** @type {string} */ id) => baseGraph.nodes.get(id))
              .filter((/** @type {any} */ parent) => parent && !seen.has(parent));
        seen.add(change);
        if (parents.length > 0) waiting.push(...parents);
        else sorted.add(waiting.pop());
      }
    }
    return [...sorted];
  };

  /**
   * What is changed in memory when a repository of an older version is opened cannot be saved
   * where nothing can be written. Methods that only read work all the same. The graph must not
   * be saved without the rest, so that throws until the repository is read again.
   *
   * @param {any} error
   */
  const keepUnsaved = (error) => {
    const code = error.context?.originalError?.code;
    const isReadOnly =
      error.code === 'STORAGE_WRITE_FAILED' && ['EACCES', 'EPERM', 'EROFS'].includes(code);
    if (!isReadOnly) throw error;
    baseGraph.mustNotSave = error;
  };

  /** Of graph.json when upgradeOnce() has looked at it. @type {string|undefined} */
  let upgradedVersion;
  let isUnclearSaid = false;
  /**
   * When a repository of 1.15.0 or earlier is opened. An ignored file is on disk for the
   * change that is checked out. For the others its content is in the repository only, so it is
   * kept, and put back when the change is checked out.
   */
  const upgradeOnce = async () => {
    if (!baseGraph.isUpgraded) return;
    // Its commits say which files are tracked. A later instance reads them then.
    if (!gitBackend && (await fs.promises.stat(`${dir}/.git`).catch(() => null))) return;
    baseGraph.isUpgraded = false;
    const version = (await storage.versionOf(GRAPH_PATH)) ?? '';
    if (version === upgradedVersion) return;
    upgradedVersion = version;
    const state = await storage.read(WORKING_COPY_PATH.replace('default', workingCopy.workspaceId));
    /** @type {Record<string, Record<string, string>>} */
    const changes = {};
    const unclear = new Set();
    let isChanged = false;
    for (const change of parentsFirst()) {
      const found = await takeOutIgnored(change);
      if (Object.keys(found.files).length === 0) continue;
      found.unclear.forEach((name) => unclear.add(name));
      if (change.changeId !== state?.changeId) changes[change.changeId] = found.files;
      isChanged = true;
    }
    if (!isChanged) return;
    if (unclear.size > 0 && !isUnclearSaid) {
      isUnclearSaid = true;
      console.warn(
        `Ignored files that an older version recorded, and that may have been tracked: ${listNames([...unclear])}. ` +
          'They are not in the changes any more, and stay on disk. To put one in, call ' +
          'write({ path, data, track: true })'
      );
    }
    // First, as nothing else has the content once the graph is saved.
    const kept = (await storage.read(LEFT_OUT_PATH))?.changes || {};
    for (const [changeId, files] of Object.entries(changes)) {
      changes[changeId] = { ...kept[changeId], ...files };
    }
    try {
      await storage.write(LEFT_OUT_PATH, { version: 1, changes: { ...kept, ...changes } });
      await baseGraph.save();
    } catch (error) {
      keepUnsaved(error);
      upgradedVersion = undefined; // the next load() does it again
    }
  };

  /**
   * Put the ignored files back that upgradeOnce() kept for the change that is checked out now.
   *
   * @returns {Promise<string[]>} Those that were written
   */
  const putBackLeftOut = async () => {
    const changeId = workingCopy.getCurrentChangeId();
    const kept = await storage.read(LEFT_OUT_PATH);
    if (!kept?.changes?.[changeId]) return [];
    /** @type {Record<string, string>} */
    const left = {};
    const written = [];
    const { files } = checkPaths(kept.changes[changeId]);
    for (const [name, entry] of Object.entries(files)) {
      const fullPath = path.join(dir, name);
      const there = await contents.capture(name, { like: entry }).catch(() => null);
      if (there?.entry === entry) continue;
      const isFree = !there && (await contents.inTheWay(name)).length === 0;
      if (isFree && !(await contents.linkAbove(name)) && (await contents.isHeld(entry))) {
        await contents.write(fullPath, entry, workingCopy.modeOf(name));
        written.push(name);
      } else left[name] = entry; // another file has the place, so this is the only copy
    }
    const { [changeId]: _done, ...changes } = kept.changes;
    if (Object.keys(left).length > 0) changes[changeId] = left;
    await storage.write(LEFT_OUT_PATH, { version: 1, changes });
    return written;
  };

  /**
   * An operation of 1.15.0 or earlier also has the ignored files that were on disk. Those that
   * are there now stay as they are, and the others come back without being tracked.
   *
   * @param {Record<string, string>} fileSnapshot - From the operation
   * @param {any} change - That is checked out then
   * @returns {Promise<{ fileSnapshot: Record<string, string>, untracked: string[] }>}
   */
  const withoutIgnored = async (fileSnapshot, change) => {
    const record = structuredClone(change || {});
    if (record.legacySnapshot) await takeOutIgnored(record);
    const files = { ...fileSnapshot };
    /** @type {string[]} */
    const untracked = [];
    for (const name of await ignoredIn(Object.keys(files), files)) {
      if (entryOf(record.fileSnapshot, name) !== undefined) continue;
      if (await contents.lstat(path.join(dir, name)).catch(() => null)) delete files[name];
      else untracked.push(name);
    }
    return { fileSnapshot: files, untracked };
  };

  /**
   * @param {Awaited<ReturnType<typeof computeGraphReversal>>} reversal
   * @param {string|undefined} changeId - That is checked out then
   */
  const settleLegacyFiles = async (reversal, changeId) => {
    if (!reversal.legacyFiles || !reversal.fileSnapshot) return;
    const id = changeId || workingCopy.getCurrentChangeId();
    const change = reversal.changeSnapshotToApply[id] || baseGraph.nodes.get(id);
    const { fileSnapshot, untracked } = await withoutIgnored(reversal.fileSnapshot, change);
    Object.assign(reversal, { fileSnapshot, untracked: [...reversal.untracked, ...untracked] });
  };

  let isRepaired = false;
  /** Look for such changes when the repository is opened. */
  const repairOnce = async () => {
    if (isRepaired) return;
    isRepaired = true;
    await storage.removeLeftovers();
    for (const change of baseGraph.nodes.values()) separateFiles(change);
    // Not a part of the operation that is running.
    try {
      if (await addSeparated()) conflictsBefore = null;
    } catch (error) {
      keepUnsaved(error);
      isRepaired = false;
    }
  };

  // Every operation records what it changed here, in one place, instead of
  // each method remembering to: a method that forgot used to make undo()
  // report success and revert nothing (issue #71).
  const appendOperation = oplog.recordOperation.bind(oplog);
  oplog.recordOperation = async (/** @type {any} */ operation) => {
    await finishGitSync();
    await baseGraph.updateVersion();
    const { changeSnapshot, createdChanges, stateBefore } = await describeStateChange();
    await addSeparated();
    const before = conflictsBefore;
    conflictsBefore = null;
    return appendOperation({
      ...operation,
      ...(before && {
        conflictsSnapshot: before,
        conflictsSnapshotAfter: snapshotConflicts(),
      }),
      changeSnapshot: { ...operation.changeSnapshot, ...changeSnapshot },
      ...(untrackedIn.has(operation.view?.fileSnapshot) && {
        untracked: untrackedIn.get(operation.view.fileSnapshot),
      }),
      ...(ownAt.has(operation.view?.fileSnapshot) && {
        own: ownAt.get(operation.view.fileSnapshot),
      }),
      ...(executablesAt.has(operation.view?.fileSnapshot) && {
        executables: executablesAt.get(operation.view.fileSnapshot),
      }),
      ...(createdChanges.length > 0 && { createdChanges }),
      stateBefore,
      snapshotFormat: SNAPSHOT_FORMAT,
    });
  };

  /**
   * Put back bookmarks, tags, workspaces, sparse patterns and Git remotes from
   * a `stateBefore` record.
   *
   * @param {Record<string, any>} recorded
   * @returns {Promise<void>}
   */
  const applyState = async (recorded) => {
    const state = structuredClone(recorded);
    if (BOOKMARKS_PATH in state) {
      await storage.write(
        BOOKMARKS_PATH,
        state[BOOKMARKS_PATH] || { version: 1, local: {}, remote: {}, tracked: {} }
      );
      await bookmarks.load();
    }
    if (WORKSPACES_PATH in state) {
      await storage.write(WORKSPACES_PATH, state[WORKSPACES_PATH] || { workspaces: {} });
      await workspaces.load();
    }
    if (TAGS_PATH in state) {
      await tags.load();
      tags.tracking = state[TAGS_PATH].tracked || {};
      await tags.save(state[TAGS_PATH].tags || {});
    }
    if (WORKING_COPY_PATH in state) {
      await workingCopy.load();
      await applySparsePatterns(state[WORKING_COPY_PATH]);
    }
    if (REMOTES_KEY in state) {
      await keepRemotes();
      const isomorphicGit = (await import('isomorphic-git')).default;
      for (const { remote } of await listGitRemotes()) {
        await isomorphicGit.deleteRemote({ fs, dir, remote });
      }
      for (const { remote, url } of state[REMOTES_KEY]) {
        await isomorphicGit.addRemote({ fs, dir, remote, url });
      }
    }
    await takeBackRemoteBookmarks(state[REMOTE_BOOKMARKS_KEY] || {});
  };

  /**
   * The refs in Git that undo(), redo() or operations.restore() left where they are, as Git has
   * moved them since.
   * @type {Array<{ ref: string, commitId: string|null }>}
   */
  let leftRefs = [];

  /**
   * @param {Record<string, Record<string, { was: any, ref: string|null }>>} replaced - From
   *   BookmarkStore.takeReplaced()
   * @returns {Promise<void>}
   */
  const takeBackRemoteBookmarks = async (replaced) => {
    leftRefs = [];
    if (Object.keys(replaced).length === 0) return;
    await bookmarks.load();
    /** @type {Array<{ name: string, commitId: string|null }>} */
    const refs = [];
    const there = new Set();
    /** @type {Array<[string, string|null]>} */
    const heads = [];
    for (const [remote, names] of Object.entries(replaced)) {
      const inGit = await gitBackend.remoteBranches(remote);
      for (const name of inGit.keys()) there.add(`refs/remotes/${remote}/${name}`);
      let head = await gitBackend.remoteHead(remote);
      for (const [name, { was, ref: target }] of Object.entries(names)) {
        if (name === 'HEAD') {
          bookmarks.keepReplaced(remote, name, { was: null, ref: head });
          head = target;
          continue;
        }
        const ref = `refs/remotes/${remote}/${name}`;
        const commitId = inGit.get(name) ?? null;
        const given = bookmarks.fetched.get(remote)?.get(name)?.commitId ?? null;
        const isOwn = commitId === given && (!target || (await gitBackend.hasObject(target)));
        if (!isOwn && commitId !== target) leftRefs.push({ ref, commitId });
        else if (commitId !== target) refs.push({ name: ref, commitId: target });
        bookmarks.setFetched(remote, name, was, commitId);
      }
      heads.push([remote, head]);
    }
    // First those that go: `a` can be in the way of `a/b`.
    for (const { name } of refs.filter((ref) => !ref.commitId)) {
      await gitBackend.deleteRef(name);
      there.delete(name);
    }
    const folders = new Set([...there].flatMap(foldersOf));
    for (const { name, commitId } of refs) {
      if (!commitId) continue;
      // One that Git made since.
      const isBlocked = folders.has(name) || foldersOf(name).some((folder) => there.has(folder));
      if (isBlocked) leftRefs.push({ ref: name, commitId: null });
      else await gitBackend.updateRef(name, commitId);
    }
    for (const [remote, head] of heads) await gitBackend.setRemoteHead(remote, head);
    await bookmarks.saveFetched();
    if (leftRefs.length > 0) {
      console.warn(
        `Git moved these refs since, so they stay where they are: ${leftRefs
          .map(({ ref }) => ref)
          .join(', ')}`
      );
    }
  };

  /** @returns {Promise<string[]>} The Git remotes, when the backend says what they have */
  const remotesWithBranches = async () =>
    gitBackend.remoteBranches ? (await listGitRemotes()).map(({ remote }) => remote) : [];

  /**
   * After a remote got another name, or went: its bookmarks, its refs in Git, and what tracks it.
   *
   * @param {string} remote
   * @param {string|null} name - null when it went
   */
  const moveRemoteBookmarks = async (remote, name) => {
    if (!gitBackend.remoteBranches) return;
    await bookmarks.load();
    const known = new Map(bookmarks.fetched.get(remote));
    const inGit = await gitBackend.remoteBranches(remote);
    const head = await gitBackend.remoteHead(remote);
    const there = name ? await gitBackend.remoteBranches(name) : new Map();
    // Those of 2.6 and earlier are in Git only.
    for (const [branch, commitId] of inGit) {
      if (!known.has(branch)) known.set(branch, { changeId: changeIdOfCommit(commitId), commitId });
    }
    for (const [branch, bookmark] of known) {
      bookmarks.setFetched(remote, branch, null, inGit.get(branch) ?? null);
      if (!name) continue;
      // What tells it stays behind, at the old name.
      const isOther =
        bookmark.isBranch === undefined && !(await gitBackend.isFetchedBranch(remote, branch));
      const moved = { ...bookmark, ...(isOther && { isBranch: false }) };
      bookmarks.setFetched(name, branch, moved, there.get(branch) ?? null);
    }
    if (head) bookmarks.keepReplaced(remote, 'HEAD', { was: null, ref: head });
    if (head && name) {
      const ref = await gitBackend.remoteHead(name);
      bookmarks.keepReplaced(name, 'HEAD', { was: null, ref });
    }
    for (const branch of inGit.keys())
      await gitBackend.deleteRef(`refs/remotes/${remote}/${branch}`);
    await gitBackend.setRemoteHead(remote, null);
    for (const [branch, commitId] of name ? inGit : []) {
      await gitBackend.updateRef(`refs/remotes/${name}/${branch}`, commitId);
    }
    if (head && name) {
      const old = `ref: refs/remotes/${remote}/`;
      const branch = head.startsWith(old) && head.slice(old.length);
      await gitBackend.setRemoteHead(name, branch ? `ref: refs/remotes/${name}/${branch}` : head);
    }
    if (known.size > 0) await bookmarks.saveFetched();
    for (const [local, tracked] of Object.entries(bookmarks.tracking)) {
      if (tracked.remote !== remote) continue;
      if (name) tracked.remote = name;
      else delete bookmarks.tracking[local];
    }
    await bookmarks.save();
  };

  /** @returns {Record<string, any>} For the result of undo() and the others */
  const reportLeftRefs = () => (leftRefs.length > 0 ? { leftRefs } : {});

  /**
   * Put the remote bookmarks where Git has the branches of these remotes now, and the bookmarks
   * that track them too when the user has not moved them.
   *
   * @param {string[]} remotes
   * @param {{ before?: Map<string, string>, seen?: Set<string>, isPush?: boolean }} [options] -
   *   `before`: where the branches were before the operation, for a single remote. They are there
   *   already without it. `seen`: those that the remote has now
   * @returns {Promise<Record<string, string[]>>} Names of bookmarks: `created`, `moved`,
   *   `deleted`, and `diverged` for those that were moved on both sides. Only what there is
   */
  const takeRemoteBranches = async (remotes, { before, seen, isPush = false } = {}) => {
    await graph.load();
    await bookmarks.load();
    const steps = [];
    let isNews = false;
    for (const remote of remotes) {
      const inGit = await gitBackend.remoteBranches(remote);
      const known = bookmarks.fetched.get(remote) || new Map();
      for (const name of new Set([...known.keys(), ...inGit.keys()])) {
        const was = known.get(name);
        const commitId = inGit.get(name);
        const isBranch = seen?.has(name) || was?.isBranch;
        if (was?.commitId === commitId) {
          if (was.isBranch !== isBranch) known.set(name, { ...was, isBranch });
          isNews ||= was.isBranch !== isBranch;
          continue;
        }
        const kind = isBranch === undefined ? {} : { isBranch };
        const now = commitId ? { changeId: changeIdOfCommit(commitId), commitId, ...kind } : null;
        const ref = before ? before.get(name) : commitId;
        // What is on the remote stays there, whatever undo() does here.
        steps.push({ remote, name, was, now, ref: isPush ? undefined : (ref ?? null) });
      }
    }
    for (const { remote, name, now, ref } of steps) bookmarks.setFetched(remote, name, now, ref);
    if (steps.length === 0 || isPush) {
      if (isNews || steps.length > 0) await bookmarks.saveFetched();
      return {};
    }

    /** @type {Record<string, string[]>} */
    const report = { created: [], moved: [], deleted: [], diverged: [] };
    const branches = await readSyncedBranches();
    for (const [name, { remote, remoteName = name }] of Object.entries(bookmarks.tracking)) {
      const step = steps.find((other) => other.remote === remote && other.name === remoteName);
      if (!step) continue;
      const local = bookmarks.local.get(name);
      const was = step.was && bookmarks.idOf(step.was);
      const now = step.now && bookmarks.idOf(step.now);
      if (local === now || (!local && was)) continue; // the user deleted it
      if (now && local && local !== was && (await isBelow(now, local))) continue; // it has all
      const isFree = !local || local === was || Boolean(now && (await isBelow(local, now)));
      if (!isFree || !(await passBranch(branches, name, step))) {
        report.diverged.push(name);
        continue;
      }
      if (!now) {
        bookmarks.local.delete(name);
        report.deleted.push(name);
        continue;
      }
      if (await baseGraph.adopt(now)) await baseGraph.save();
      bookmarks.local.set(name, now);
      report[local ? 'moved' : 'created'].push(name);
    }
    // The remote bookmarks come last: when the process is killed before, the next fetch sees the
    // same steps again.
    await storage.write(GIT_REFS_PATH, branches);
    await bookmarks.save();
    await bookmarks.saveFetched();
    return Object.fromEntries(Object.entries(report).filter(([, names]) => names.length > 0));
  };

  /**
   * @returns {Promise<Record<string, any>>} By the name of a local branch in Git: the change and
   *   the commit at the last import or export, and what passBranch() noted
   */
  const readSyncedBranches = async () => withoutPrototype(await storage.read(GIT_REFS_PATH));

  /**
   * Before a bookmark follows its remote: whether Git's branch of that name can follow later. Not
   * when somebody made a commit there with Git that git.import() has not seen, as git.export()
   * would take it off the branch. When it can, note where the branch is, so that git.import()
   * does not take the bookmark back there.
   *
   * @param {Record<string, any>} branches - From readSyncedBranches(), and to be written
   * @param {string} name
   * @param {{ was?: any, now: any }} step - Where the remote had it, and has it
   * @returns {Promise<boolean>}
   */
  const passBranch = async (branches, name, { was, now }) => {
    const passed = await gitBackend.readRef(`refs/heads/${name}`);
    const last = branches[name];
    const local = bookmarks.local.get(name);
    const known = [last?.commitId, last?.passed, was?.commitId, now?.commitId];
    known.push(baseGraph.nodes.get(local)?.commitId);
    const isKnown =
      !passed ||
      known.includes(passed) ||
      (await isOwnCommit(passed)) ||
      (now && (await gitBackend.descendsFrom(now.commitId, passed)));
    if (!isKnown) return false;
    const passedTo = now ? bookmarks.idOf(now) : null;
    // Nothing is lost there when the remote had it. It may have been so before an earlier fetch.
    const isFree =
      (last?.isFree && last.passed === passed) ||
      Boolean(passed && was && (await isInHistory(was.commitId, passed)));
    branches[name] = { ...last, passed, passedTo, passedFrom: local, isFree };
    return true;
  };

  /**
   * @param {string} commitId
   * @param {string} ancestor
   * @returns {Promise<boolean>} Whether a commit has the other one in its history, or is the same
   */
  const isInHistory = async (commitId, ancestor) =>
    commitId === ancestor || Boolean(await gitBackend.descendsFrom?.(commitId, ancestor));

  /**
   * After undo() took bookmarks back from commits that git.import() had found in Git:
   * git.export() is not to take those off their branches, as the user did not move the bookmarks.
   *
   * @param {Map<string, string>} were - The local bookmarks before
   */
  const noteTakenBack = async (were) => {
    const branches = await readSyncedBranches();
    let isChanged = false;
    for (const [name, last] of Object.entries(branches)) {
      const now = bookmarks.local.get(name);
      if (!now || now === were.get(name) || now === last.changeId) continue;
      if (!last.isFound || (await wasMadeHere(last.commitId))) continue;
      branches[name] = { ...last, passedFrom: now };
      isChanged = true;
    }
    if (isChanged) await storage.write(GIT_REFS_PATH, branches);
  };

  /**
   * @param {string} commitId
   * @returns {Promise<boolean>} Whether a change has or had it, and Git did not make it. The
   *   branch that is checked out is at such a commit, as it follows the working copy
   */
  const isOwnCommit = async (commitId) => {
    const id = baseGraph.findByCommitId(commitId);
    const change = id && baseGraph.nodes.get(id);
    if (change?.commitId === commitId && !isImported(change)) return true;
    return await wasMadeHere(commitId);
  };

  /**
   * @param {string} changeId
   * @param {string} other
   * @returns {Promise<boolean>} Whether the other change is on top of it, or the same
   */
  const isBelow = async (changeId, other) => {
    for (const id of [changeId, other]) await baseGraph.getChange(id);
    const [line] = await linesOf([other, changeId]);
    return line.has(changeId);
  };

  /**
   * @param {BookmarkStore} store
   * @param {() => GitHistory|null} historyOf - Of the same graph
   * @returns {(changeId: string, cache?: object) => Promise<any>} For ChangeGraph.findElsewhere()
   */
  const findInRemotes = (store, historyOf) => async (changeId, cache) => {
    if (!gitBackend?.readCommitFiles) return null;
    if (store.fetched.size === 0) await store.loadFetched();
    let commitId = store.findFetched(changeId, otherIdOf)?.commitId;
    const below = commitId ? null : historyOf();
    if (below) {
      commitId = below.byId.get(changeId);
      if (!commitId) {
        // Not read yet, or new since then.
        await below.load();
        commitId = below.byId.get(changeId);
      }
    }
    if (!commitId) return null;
    const commit = await readGitCommit(commitId, cache).catch((error) => {
      // Git can have deleted it, when the ref was moved.
      if (error.code === 'NotFoundError') return null;
      throw error;
    });
    if (!commit) return null;
    const change = { ...commit, changeId };
    separateFiles(change);
    return change;
  };
  /** The ID of a commit that a remote still has, when its change was given another one here. */
  const otherIdOf = (/** @type {string} */ commitId) => commitId.slice(0, 32);
  /**
   * @param {{ nodes: Map<string, any> }} graph
   * @returns {(bookmark: import('../core/bookmark-store.js').RemoteBookmark) => string}
   */
  const idsIn =
    ({ nodes }) =>
    ({ changeId, commitId }) => {
      const known = baseGraph.findByCommitId(commitId);
      if (known && nodes.get(known)?.commitId === commitId) return known;
      const isOther = nodes.has(changeId) && nodes.get(changeId).commitId !== commitId;
      return isOther ? otherIdOf(commitId) : changeId;
    };
  /**
   * @param {ChangeGraph} graph
   * @param {BookmarkStore} store
   * @returns {GitHistory|null} With `gitHistory`, what is below these changes and bookmarks
   */
  const historyBelow = (graph, store) => {
    if (!options.gitHistory || !gitBackend?.readCommitInfo) return null;
    return new GitHistory({
      graph,
      storage,
      idOf: idsIn(graph),
      read: (commitId, cache) => gitBackend.readCommitInfo(commitId, cache),
      tips: async () => {
        // Those with parents here have these in place of the ones in Git.
        const isLowest = (/** @type {any} */ change) =>
          !change.abandoned && !(change.parents?.length > 0);
        const tips = [...graph.nodes.values()]
          .filter(isLowest)
          .flatMap((change) => change.importedParents || []);
        for (const branches of store.fetched.values()) {
          for (const { commitId } of branches.values()) tips.push(commitId);
        }
        return tips;
      },
    });
  };
  /** @type {GitHistory|null} */
  let history = null;
  /**
   * @param {GitHistory|null} below
   * @param {any} graph
   * @param {(change: any) => Promise<boolean>} isEmpty - For a change that has its files
   * @returns {(change: any) => Promise<boolean>} For RevsetEngine
   */
  const isEmptyIn = (below, graph, isEmpty) => async (change) => {
    if (!below?.byId.has(change.changeId)) return await isEmpty(change);
    return (await below.isEmpty(change)) ?? (await isEmpty(await graph.getChange(change.changeId)));
  };
  baseGraph.findElsewhere = findInRemotes(bookmarks, () => history);
  bookmarks.idOf = idsIn(baseGraph);

  /**
   * Helper to get user info for oplog operations
   * @returns {Promise<import('../types').OperationUser>}
   */
  const getUserOplogInfo = async () => {
    await userConfig.load();
    const user = /** @type {any} */ (userConfig.getUser());
    return { name: user.name, email: user.email, hostname: 'localhost' };
  };

  /** Names with the same result can be one file, on macOS and Windows. */
  const fold = (/** @type {string} */ name) => name.normalize('NFC').toLowerCase();

  /** @returns {Promise<(name: string) => string>} fold(), where `a` and `A` are one file */
  const foldOnDisk = async () => {
    const [one, other] = await Promise.all(
      ['.jj', '.JJ'].map((name) => contents.lstat(path.join(dir, name)).catch(() => null))
    );
    const isOne = one && other && one.ino === other.ino;
    return isOne ? fold : (/** @type {string} */ name) => name;
  };

  /** @param {string} filePath */
  const isInSparse = (filePath) =>
    !workingCopy.state || workingCopy.matchesSparsePatterns(filePath);

  /**
   * @param {string[]} paths - Files that a command is about to change
   */
  const assertInSparse = (paths) => {
    const outside = paths.filter((name) => !isInSparse(withoutLeadingSlash(name)));
    if (outside.length === 0) return;
    const names = outside.map((name) => `"${withoutLeadingSlash(name)}"`).join(', ');
    throw new JJError('FILE_NOT_IN_SPARSE', `Not in the sparse checkout: ${names}`, {
      path: outside[0],
      files: outside,
      suggestion: `Add them first: jj.sparse.add({ patterns: [${names}] })`,
    });
  };

  /**
   * Changes that 2.2.0 and earlier recorded with sparse patterns set lack the files outside
   * them. Their commits have those, and the record says which: put them in the changes.
   */
  const takeInOutside = async () => {
    if (!gitBackend?.readCommitFiles) return;
    let isChanged = false;
    for (const change of baseGraph.nodes.values()) {
      const lacks = Object.entries(change.outsideSparse || {}).filter(
        ([name, { mode }]) => mode !== SUBMODULE && entryOf(change.fileSnapshot, name) === undefined
      );
      if (lacks.length === 0 || !change.fileSnapshot || !isCommitId(change.commitId)) continue;
      if (!(await commitFiles.isThere(change.commitId))) continue;
      const commit = await commitFiles.read(change.commitId);
      const outsideSparse = { ...change.outsideSparse };
      const fileSnapshot = { ...change.fileSnapshot };
      const executables = [...(await commitFiles.executables(change))];
      for (const [name] of lacks) {
        const entry = entryOf(commit.fileSnapshot, name);
        if (entry === undefined) continue;
        fileSnapshot[name] = entry;
        if (commit.executables.includes(name)) executables.push(name);
        delete outsideSparse[name];
      }
      Object.assign(change, { fileSnapshot, executables, outsideSparse });
      if (Object.keys(outsideSparse).length === 0) delete change.outsideSparse;
      isChanged = true;
    }
    // Their commits have the files already.
    if (isChanged) await baseGraph.save();
  };

  /**
   * Change the sparse patterns. Files that are outside them from now on are no longer
   * tracked. Which content they had is kept, for those that stay on disk: as long as such
   * a file still has it when it gets inside again, it is only an old copy and no edit.
   *
   * Record the operation after this. Then call syncWorkingCopyFiles(), to write the files
   * that are inside again, and deleteOutside().
   *
   * @param {string[]} patterns
   */
  const applySparsePatterns = async (patterns) => {
    await takeInOutside();
    const { state } = workingCopy;
    // Until the files that get inside are on disk: that they are not does not mean that the
    // change deletes them.
    state.unfinishedSparse = [
      ...(state.unfinishedSparse || []),
      { sparsePatterns: workingCopy.getSparsePatterns() },
    ];
    await workingCopy.setSparsePatterns(patterns);
    const hashOnDisk = async (/** @type {string} */ filePath) => {
      const captured = await contents.capture(filePath);
      if (!captured || captured.error) return null;
      return await contents.hash(await contents.bytes(captured.entry));
    };
    const left = new Map(Object.entries(state.leftOnDisk || {}));
    gettingOutside = [];
    for (const filePath of await workingCopy.listFiles()) {
      if (isInSparse(filePath)) continue;
      gettingOutside.push(filePath);
      const hash = await hashOnDisk(filePath);
      if (hash) left.set(filePath, hash);
      delete state.fileStates[filePath];
    }
    for (const [filePath, hash] of left) {
      if (!isInSparse(filePath)) continue;
      left.delete(filePath);
      if ((await hashOnDisk(filePath)) === hash) await workingCopy.expectFiles([filePath]);
    }
    state.leftOnDisk = Object.fromEntries(left);
    await workingCopy.save();
  };

  /** @returns {Promise<Record<string, string>>} Those of the change that is checked out */
  const checkedOutFiles = async () => ({
    ...(await recordedFiles(baseGraph.nodes.get(workingCopy.getCurrentChangeId()))),
  });

  /** The files that the change of the patterns put outside. @type {string[]|null} */
  let gettingOutside = null;

  /** @param {string} filePath - Inside the sparse patterns */
  const isAwaited = (filePath) =>
    (workingCopy.state?.unfinishedSparse || []).some(
      (/** @type {{ sparsePatterns: string[] }} */ { sparsePatterns }) =>
        !workingCopy.matchesSparsePatterns(filePath, sparsePatterns)
    );

  const isIgnoreFile = (/** @type {string} */ name) => name.split('/').at(-1) === '.gitignore';

  /**
   * Delete what changing the sparse patterns left on disk outside of them, as jj does. Only
   * files that were tracked, and whose content is that of a change: an edit, a file that
   * nothing tracks and an ignored one stay. A `.gitignore` stays too, unlike in jj: without
   * it, Git and other tools would take the private files that it names for ordinary ones.
   *
   * Call it after the operation is recorded and the files inside are written. When it stops
   * halfway, the rest stays on disk until the patterns change again.
   *
   * @param {Array<Record<string, string>>} recorded - The files of changes
   * @returns {Promise<string[]>} Files that got outside and stay, as no change has them so
   */
  const deleteOutside = async (recorded) => {
    if (!gettingOutside) return []; // The patterns are the same.
    const { state } = workingCopy;
    const left = Object.keys(state.leftOnDisk || {}).filter(
      (name) => !isInSparse(name) && !isIgnoreFile(name)
    );
    const news = new Set(gettingOutside);
    gettingOutside = null;
    /** @type {string[]} */
    const kept = [];
    const linkAbove = contents.linkFinder();
    const others = new Map((await workingCopy.listFiles()).map((name) => [fold(name), name]));
    for (const name of left) {
      const fullPath = path.join(dir, name);
      if (await linkAbove(name)) continue;
      const entries = recorded.map((files) => entryOf(files, name)).filter(Boolean);
      const captured = await contents.capture(name, { like: entries[0] });
      if (!captured) {
        delete state.leftOnDisk[name];
        continue;
      }
      const { entry, error, stats } = captured;
      if (error || !entries.includes(entry) || !(await contents.isHeld(entry))) {
        if (news.has(name)) kept.push(name);
        continue;
      }
      // On macOS and Windows, a file inside the patterns can have another name for this one.
      const other = others.get(fold(name));
      const same = other && (await contents.lstat(path.join(dir, other)));
      if (same && same.ino === stats.ino) continue;
      try {
        await fs.promises.unlink(fullPath);
      } catch {
        if (news.has(name)) kept.push(name);
        continue;
      }
      delete state.leftOnDisk[name];
      for (let place = path.dirname(name); place && place !== '.'; place = path.dirname(place)) {
        // Fails when there is something in it.
        const isGone = await Promise.resolve(fs.promises.rmdir?.(path.join(dir, place))).then(
          () => true,
          () => false
        );
        if (!isGone) break;
      }
    }
    await workingCopy.save();
    return kept;
  };

  /**
   * A snapshot without the paths that are not files of the working copy, and
   * without those outside the sparse patterns.
   *
   * @param {Record<string, string>|undefined} snapshot - path -> entry
   * @returns {{ files: Record<string, string>, invalid: string[] }}
   */
  const checkPaths = (snapshot = {}) => {
    /** @type {Record<string, string>} */
    const files = {};
    /** @type {string[]} */
    const invalid = [];
    for (const [filePath, entry] of Object.entries(snapshot)) {
      const name = withoutLeadingSlash(filePath);
      if (!isWorkingCopyPath(name)) invalid.push(filePath);
      else if (!isInSparse(name)) continue;
      else if (name === filePath || entryOf(snapshot, name) === undefined) files[name] = entry;
    }
    return { files, invalid };
  };

  /**
   * Files that 1.15.0 or earlier wrote and then left out of the next snapshot,
   * because they were too large. That a snapshot of those versions does not have
   * such a file does not mean that the file was not there.
   *
   * @returns {Promise<Set<string>>}
   */
  const findLeftOut = async () => {
    await oplog.load();
    /** @type {Set<string>} */
    const leftOut = new Set();
    /** @type {Set<string>} */
    let written = new Set();
    for (const { snapshotFormat, view, description = '' } of await oplog.list()) {
      if (snapshotFormat === SNAPSHOT_FORMAT) break;
      if (view?.fileSnapshot) {
        for (const name of written) {
          if (entryOf(view.fileSnapshot, name) === undefined) leftOut.add(name);
        }
        written = new Set();
      }
      const [, name] = /^(?:write|move file .* to) (.+)$/s.exec(description) || [];
      if (name) written.add(withoutLeadingSlash(name));
      else written = new Set(); // it may have removed them
    }
    return leftOut;
  };

  /**
   * Tell the working copy which directories are checked-out submodules. They have a
   * repository of their own, and a commit names only which commit of it belongs there.
   */
  const findSubmodules = async () => {
    const change = baseGraph.nodes.get(workingCopy.state?.changeId);
    /** @type {string[]} */
    const found = [];
    // Making a commit fails and says why when Git's files are damaged. Do not do so here.
    for (const name of await commitFiles.submodules(change).catch(() => [])) {
      if (await contents.lstat(`${dir}/${name}/.git`)) found.push(name);
    }
    workingCopy.submodules = found;
  };

  /**
   * Helper to snapshot current filesystem state
   * This is called BEFORE every operation to enable undo
   *
   * Every tracked file on disk gets an entry (see FileContents), also when it is
   * large, binary or unreadable: what a snapshot leaves out, undo() deletes. Files
   * outside the sparse patterns have the entries of the working-copy change.
   *
   * @param {object} [options]
   * @param {(filePath: string, error: any) => void} [options.onUnreadable] - Called
   *   for a tracked file that cannot be read or is gone. It may throw
   * @param {Record<string, string>} [options.also] - Snapshot about to be written to
   *   disk: include files it would overwrite, also when nothing tracks them yet
   * @param {string[]} [options.replaces] - Files that the caller was told to write, move or
   *   remove. They are included in any case, or their content would be gone
   * @returns {Promise<Record<string, string>>}
   */
  const snapshotFilesystem = async ({ onUnreadable, also = {}, replaces = [] } = {}) => {
    const { files: replacedFiles } = checkPaths(
      Object.fromEntries(replaces.map((name) => [name, '']))
    );
    const alsoFiles = { ...checkPaths(also).files, ...replacedFiles };
    /** @type {Record<string, string>} */
    const fileSnapshot = {};
    /** @type {string[]} */
    let trackedFiles;
    try {
      await dropIgnored();
      trackedFiles = await workingCopy.listFiles();
    } catch (error) {
      if (error.code !== 'STORAGE_CORRUPT') throw error;
      return fileSnapshot; // no working copy yet
    }
    if (Object.keys(workingCopy.own).length > 0) ownAt.set(fileSnapshot, workingCopy.own);

    // Entries the working-copy change or its parent already has are used again
    // for the same content, so that unchanged files compare equal.
    const change = baseGraph.nodes.get(workingCopy.getCurrentChangeId());
    await findSubmodules();
    const inSubmodule = (/** @type {string} */ name) =>
      workingCopy.submodules.some((submodule) => name.startsWith(`${submodule}/`));
    const parent = change && baseGraph.nodes.get(change.parents?.[0]);
    const earlier = { ...parent?.fileSnapshot, ...change?.fileSnapshot };

    const executables = new Map();
    /** @type {Map<string, any>} */
    const inodes = new Map();
    /** @type {string[]} */
    const gone = [];
    let inlineSize = 0;
    const linkAbove = contents.linkFinder();
    /** @type {string[]} */
    const links = [];
    const modes = new Map();
    const names = new Set(trackedFiles);
    const mayGo = wayFinder();
    wayFinders.set(fileSnapshot, mayGo);
    for (const filePath of Object.keys(alsoFiles)) {
      const found = await mayGo(filePath);
      if (found.canGo) for (const name of [filePath, ...found.names]) names.add(name);
      else if (entryOf(replacedFiles, filePath) !== undefined) names.add(filePath);
    }
    for (const filePath of names) {
      if (!isWorkingCopyPath(filePath) || inSubmodule(filePath)) continue;
      if (!isInSparse(filePath)) continue;
      const link = await linkAbove(filePath);
      if (link) {
        // The link took the place of a directory, or 1.15.0 followed it.
        if (trackedFiles.includes(filePath) && !names.has(link)) {
          names.add(link); // visited later in this loop
          links.push(link);
        }
        continue;
      }
      const captured = await contents.capture(filePath, {
        like: entryOf(earlier, filePath),
        inline: inlineSize < MAX_INLINE_TOTAL,
      });
      if ((!captured || captured.error) && entryOf(alsoFiles, filePath) === undefined) {
        onUnreadable?.(filePath, captured?.error || new Error(`ENOENT: ${filePath} is gone`));
      }
      if (!captured) {
        gone.push(filePath);
        continue;
      }
      const { entry, stats } = captured;
      // Another name of a tracked file, on a filesystem that ignores case.
      const name = fold(filePath);
      if (stats?.ino && inodes.get(name) === stats.ino && !trackedFiles.includes(filePath)) {
        continue;
      }
      inodes.set(name, stats?.ino);
      fileSnapshot[filePath] = entry;
      if (isInlineText(entry)) inlineSize += entry.length;
      if (!stats) continue;
      executables.set(filePath, (stats.mode & 0o111) !== 0 && !linkTarget(entry));
      if (linkTarget(entry) === null) modes.set(filePath, stats.mode);
    }
    // Another process may have untracked a file meanwhile, and put another one there.
    const elsewhere = await workingCopy.untrackedElsewhere();
    const taken = await ignoredOnDisk(elsewhere);
    for (const name of taken) delete fileSnapshot[name];
    // An ignored file that is put there after this command is another one. Without a scan of
    // the disk, one that is not ignored would not be found again.
    await workingCopy.untrackFiles([...(await ignoredOnDisk(gone)), ...taken]);
    await workingCopy.expectFiles(links);
    const outside = new Set();
    outsideIn.set(fileSnapshot, outside);
    for (const [filePath, entry] of Object.entries(change?.fileSnapshot || {})) {
      const isMissing = isAwaited(filePath) && entryOf(fileSnapshot, filePath) === undefined;
      if (isInSparse(filePath) && !isMissing) continue;
      fileSnapshot[filePath] = entry;
      outside.add(filePath);
      if (change.executables) executables.set(filePath, change.executables.includes(filePath));
    }
    await workingCopy.rememberExecutables(executables);
    await workingCopy.rememberModes(modes);
    executablesAt.set(
      fileSnapshot,
      Object.keys(fileSnapshot).filter((name) => workingCopy.wasExecutable(name))
    );
    const known = new Set(trackedFiles);
    const untracked = Object.keys(fileSnapshot).filter(
      (name) => !known.has(name) && !outside.has(name)
    );
    if (untracked.length > 0) untrackedIn.set(fileSnapshot, untracked);
    return fileSnapshot;
  };

  /**
   * @param {string[]} names
   * @returns {Promise<Set<string>>} Those that Git ignores, by the `.gitignore` files on disk.
   *   A tracked file can be one of them, and stays tracked, as in Git
   */
  const ignoredOnDisk = async (names) => {
    if (names.length === 0) return new Set();
    // Not one that is a link: Git reads none, and it can lead to anything.
    const read = async (/** @type {string} */ name) =>
      (await contents.lstat(path.join(dir, name)).catch(() => null))?.isFile()
        ? fs.promises.readFile(path.join(dir, name), 'utf8').catch(() => null)
        : null;
    const ignored = await ignoreRules.ignoredFiles(names, read);
    // Outside the sparse patterns, the one on disk can be of another change, or gone.
    const change = baseGraph.nodes.get(workingCopy.state?.changeId);
    const rules = Object.keys(change?.fileSnapshot || {}).filter(
      (name) => isIgnoreFile(name) && !isInSparse(name)
    );
    if (rules.length === 0) return ignored;
    const inChange = await ignoreRules.ignoredFiles(names, async (/** @type {string} */ name) => {
      if (isInSparse(name)) return read(name);
      const entry = entryOf(change.fileSnapshot, name);
      if (entry === undefined || linkTarget(entry) !== null) return null;
      return contents.text(entry).catch(() => null);
    });
    return new Set([...ignored, ...inChange]);
  };

  /**
   * @param {string[]} names
   * @param {Record<string, string>|undefined} files - With the `.gitignore` files
   * @returns {Promise<Set<string>>} Those that Git ignores there
   */
  const ignoredIn = async (names, files) => {
    if (names.length === 0) return new Set();
    return ignoreRules.ignoredFiles(names, async (/** @type {string} */ name) => {
      const entry = entryOf(files, name);
      if (entry === undefined || linkTarget(entry) !== null) return null;
      return contents.text(entry).catch(() => null);
    });
  };

  /**
   * Which files belong to the change that is checked out is decided here and in dropIgnored(),
   * at the moment that they are found on disk, and nowhere else: everything that is tracked
   * gets into the snapshot of the change, and a snapshot is what its commit has. An ignored
   * file is not tracked, unless it was before, or a command put it there for the change.
   *
   * @param {string[]} fresh - Files on disk that are not tracked yet
   * @returns {Promise<Set<string>>} Those that stay so
   */
  workingCopy.leaveOut = async (fresh) => {
    const leftOut = new Set(Object.keys(workingCopy.own));
    const others = fresh.filter((name) => !leftOut.has(name));
    for (const name of await ignoredOnDisk(others)) leftOut.add(name);
    const change = baseGraph.nodes.get(workingCopy.getCurrentChangeId());
    const added = others.filter((name) => !leftOut.has(name));
    const before = added.length > 0 ? await ignoredIn(added, await recordedFiles(change)) : [];
    if (new Set(before).size > 0) {
      console.warn(
        `Not ignored any more, and now in the change: ${listNames([...before])}. To keep them ` +
          'out, call undo(), and put the rule back into .gitignore'
      );
    }
    return leftOut;
  };

  /** As filesOf(), also when they are gone. @param {any} change */
  const recordedFiles = async (change) => (change ? await filesOf(change).catch(() => ({})) : {});

  /**
   * Untrack what is ignored and in no change yet: written before `.gitignore` got the rule, or
   * tracked by 1.15.0, which did so with every file.
   */
  const dropIgnored = async () => {
    await workingCopy.listFiles();
    const names = workingCopy.unsettled();
    if (names.length === 0) return;
    const change = baseGraph.nodes.get(workingCopy.getCurrentChangeId());
    const recorded = await recordedFiles(change);
    const isRecorded = (/** @type {string} */ name) =>
      entryOf(recorded, name) !== undefined || entryOf(change?.outsideSparse, name) !== undefined;
    const ignored = await ignoredOnDisk(names.filter((name) => !isRecorded(name)));
    await workingCopy.untrackFiles([...ignored]);
  };

  /**
   * To call before a command writes or deletes files. When it takes away the rule in a
   * `.gitignore` that kept a file of the user out, the file stays out: nobody asked for it.
   *
   * @param {string[]} names - What the command writes or deletes
   * @returns {Promise<(own?: Record<string, string|null>, more?: string[]) => Promise<void>>}
   *   To call afterwards, with the candidates for findOwn()
   */
  const watchIgnored = async (names) => {
    const before = workingCopy.own;
    if (!names.some((name) => name.split('/').at(-1) === '.gitignore')) {
      return (own = before, more = []) => findOwn(own, more);
    }
    const tracked = new Set(await workingCopy.listFiles());
    const others = (await workingCopy.walk()).filter((name) => !tracked.has(name));
    const ignored = [...(await ignoredOnDisk(others))];
    // All of them until then, as the command can stop halfway.
    const all = Object.fromEntries(ignored.map((name) => [name, null]));
    await workingCopy.setOwn({ ...all, ...before });
    return (own = before, more = []) => findOwn(own, [...ignored, ...more]);
  };

  /**
   * Note which files on disk are the user's own, although the change that is checked out has a
   * file of that name or does not ignore them. The change keeps its version of the first.
   *
   * @param {Record<string, string|null>} candidates - With what the change has there
   * @param {string[]} [found] - Also candidates, which were ignored before
   */
  const findOwn = async (candidates, found = []) => {
    const names = [...new Set([...Object.keys(candidates), ...found])];
    const tracked = new Set(await workingCopy.listFiles());
    const ignored = await ignoredOnDisk(names);
    /** @type {Record<string, string|null>} */
    const own = {};
    for (const name of names) {
      const entry = entryOf(candidates, name) ?? null;
      if (tracked.has(name) || (entry === null && ignored.has(name))) continue;
      const isThere = await contents.lstat(path.join(dir, name)).catch(() => null);
      if (entry !== null || (isThere && !isThere.isDirectory())) own[name] = entry;
    }
    await workingCopy.setOwn(own);
    // Not what is under a name that was in the way: that is reported already.
    const isNews = (/** @type {string} */ name) =>
      entryOf(own, name) === null &&
      !Object.keys(candidates).some((other) => `${name}/`.startsWith(`${other}/`));
    const news = found.filter(isNews);
    if (news.length > 0) {
      console.warn(
        `No .gitignore names these files any more: ${listNames(news)}. They stay out of the ` +
          'change. write({ path, data, track: true }) puts one in'
      );
    }
  };

  /**
   * What the change that is checked out has with the files on disk: those, and its own version
   * of the names in WorkingCopy.own.
   *
   * @param {any} change
   * @param {Record<string, string>} disk - From snapshotFilesystem()
   * @returns {Promise<{ fileSnapshot: Record<string, string>, executables: string[] }>}
   */
  const contentWith = async (change, disk) => {
    const executables = Object.keys(disk).filter((name) => workingCopy.wasExecutable(name));
    const own = Object.entries(workingCopy.own);
    const ignored = await ignoredOnDisk(untrackedIn.get(disk) || []);
    if (own.length === 0 && ignored.size === 0) return { fileSnapshot: disk, executables };
    const isOut = (/** @type {string} */ name) => ignored.has(name) || workingCopy.isOwn(name);
    const fileSnapshot = Object.fromEntries(Object.entries(disk).filter(([name]) => !isOut(name)));
    const names = Object.keys(fileSnapshot);
    for (const [name, entry] of own) {
      const isTaken = names.some(
        (other) => other.startsWith(`${name}/`) || name.startsWith(`${other}/`)
      );
      if (entry !== null && !isTaken) fileSnapshot[name] = entry;
    }
    const before = own.length > 0 ? (await modesOf(change)).executables : [];
    return {
      fileSnapshot,
      executables: [
        ...executables.filter((name) => !isOut(name)),
        ...before.filter(
          (name) => workingCopy.isOwn(name) && entryOf(fileSnapshot, name) !== undefined
        ),
      ],
    };
  };

  /**
   * @param {string[]} names - That a command writes, as the user told it to
   * @param {boolean} [track] - Whether he wants them in the change
   * @returns {Promise<string[]>} Those that stay untracked
   */
  const staysOut = async (names, track) => {
    if (track) return [];
    const tracked = new Set(await workingCopy.listFiles());
    const others = names.filter((name) => !tracked.has(name));
    const ignored = await ignoredOnDisk(others);
    return others.filter((name) => ignored.has(name) || workingCopy.isOwn(name));
  };

  /**
   * Throw unless a file or directory can be put at a name: with a file where a directory has to
   * be, or the other way round, the filesystem refuses it. Empty directories go away. Called
   * before an operation is recorded.
   *
   * @param {string} name - Where it goes to
   * @param {string} verb - For the error: what cannot be done
   * @param {any} [source] - The stats of a directory that is moved there. It can only take the
   *   place of nothing, or of itself in other letters
   * @returns {Promise<void>}
   */
  const assertPlace = async (name, verb, source) => {
    const refuse = (/** @type {string} */ because, /** @type {string} */ inTheWay) => {
      throw new JJError('INVALID_PATH', `Cannot ${verb}: ${because}`, {
        path: name,
        inTheWay,
        suggestion: `Move or remove ${inTheWay} first, or take another name`,
      });
    };
    const isSource = (/** @type {any} */ stats) =>
      Boolean(source?.ino) && stats.ino === source.ino && stats.dev === source.dev;
    const parts = name.split('/');
    for (const end of parts.keys()) {
      if (end === 0) continue;
      const above = parts.slice(0, end).join('/');
      const stats = await fs.promises.stat(path.join(dir, above)).catch(() => null);
      if (!stats) break;
      if (!stats.isDirectory()) refuse(`${above} is a file`, above);
      if (isSource(stats)) refuse(`${name} is in that directory`, above);
    }
    const there = await contents.lstat(path.join(dir, name));
    if (!there || isSource(there)) return;
    if (!there.isDirectory()) {
      if (source) refuse(`${name} is a file`, name);
      return;
    }
    // One that the last file was taken out of, as Git and jj take it away.
    await contents.removeEmptyDirectories(path.join(dir, name));
    if (await contents.lstat(path.join(dir, name))) refuse(`${name} is a directory`, name);
  };

  /**
   * Record an operation for a file that is about to be written, with what is on disk now.
   * The content that is replaced may be nowhere else.
   *
   * @param {{ path: string, track?: boolean }} args - From the caller of an API method. The
   *   directory is made
   * @returns {Promise<() => Promise<void>>} To call afterwards: tracks the file
   */
  const recordBeforeWriting = async ({ path: filePath, track }) => {
    const isInRepository = isWorkingCopyPath(withoutLeadingSlash(filePath));
    const written = isInRepository ? await resolveInRepository(filePath, true) : [filePath];
    await assertPlace(String(written.at(-1)), `write ${filePath}`);
    assertInSparse(written);
    const fileSnapshot = await snapshotFilesystem({ replaces: written });
    const out = await staysOut(written, track);
    const directory = filePath.split('/').slice(0, -1).join('/');
    if (directory) await mkdirp(fs, `${dir}/${directory}`);
    const finish = async () => {
      if (out.includes(written[0])) return;
      const { mtime, size, mode } = await contents.lstat(`${dir}/${filePath}`);
      await workingCopy.trackFile(filePath, { mtime, size, mode }, { settled: track === true });
    };
    await workingCopy.expectFiles(written.filter((name) => !out.includes(name)));
    await oplog.recordOperation({
      timestamp: new Date().toISOString(),
      user: await getUserOplogInfo(),
      description: `write ${filePath}`,
      parents: [],
      created: out.filter((name) => entryOf(fileSnapshot, name) === undefined),
      view: {
        bookmarks: {},
        remoteBookmarks: {},
        heads: await computeCurrentHeads(),
        workingCopy: workingCopy.getCurrentChangeId(),
        fileSnapshot,
      },
    });
    return finish;
  };

  /**
   * Make a snapshot just taken from disk the content of the working-copy change.
   *
   * @param {any} change
   * @param {Record<string, string>} disk
   */
  const recordFiles = async (change, disk) => {
    Object.assign(change, await contentWith(change, disk));
    const isSparse = workingCopy.getSparsePatterns().length > 0;
    // Versions up to 1.15.0 left the files outside the patterns out of a snapshot.
    if (change.legacySnapshot && isSparse) change.lacksOutsideSparse = true;
    if (!isSparse) delete change.outsideSparse;
    delete change.legacySnapshot;
  };

  /**
   * The snapshot of a change, read from its Git commit when it has none: for a
   * change that older versions imported from Git.
   *
   * @param {any} change
   * @returns {Promise<Record<string, string>>}
   */
  const filesOf = async (change) => {
    if (change?.fileSnapshot) return change.fileSnapshot;
    if (!gitBackend?.readCommitFiles || !isCommitId(change?.commitId)) return {};
    return (await commitFiles.read(change.commitId)).fileSnapshot;
  };

  /**
   * @param {any} change
   * @returns {Promise<{ fileSnapshot: Record<string, string>, executables: string[] }>}
   *   For replayExecutables(): a copy that stays as it is when the change goes on
   */
  const modesOf = async (change) => ({
    fileSnapshot: change?.fileSnapshot || {},
    executables: change ? [...(await commitFiles.executables(change))] : [],
  });

  /**
   * As modesOf(), also for a change that has its files only in its Git commit.
   *
   * @param {any} change
   * @returns {Promise<{ fileSnapshot: Record<string, string>, executables: string[] }>}
   */
  const contentOf = async (change) => ({
    ...(await modesOf(change)),
    fileSnapshot: await filesOf(change),
  });

  /**
   * Which files are executable once what `own` did to `base` is done to `onto`.
   *
   * @param {{ fileSnapshot: Record<string, string>, executables: string[] }} own
   * @param {{ fileSnapshot: Record<string, string>, executables: string[] }} base
   * @param {{ fileSnapshot: Record<string, string>, executables: string[] }} onto
   * @returns {string[]}
   */
  const replayExecutables = (own, base, onto) => {
    const names = new Set([...own.executables, ...base.executables, ...onto.executables]);
    return [...names].filter((name) => {
      const wanted = own.executables.includes(name);
      if (entryOf(onto.fileSnapshot, name) === undefined) return wanted;
      const now = onto.executables.includes(name);
      if (entryOf(own.fileSnapshot, name) === undefined) return now;
      return wanted === base.executables.includes(name) ? now : wanted;
    });
  };

  /**
   * The one rule for a directory where a file has to be, or the other way round: it is
   * recorded completely and then replaced, or nothing there is touched. So it stays when
   * something in it cannot be recorded, belongs to another repository, or is ignored, and
   * with `autoSnapshot: false` also when something is not tracked.
   *
   * @returns {(filePath: string) => Promise<{
   *   names: string[], canGo: boolean, because: string
   * }>} For a file to write: what is in the way, whether that may go (or, with nothing in the
   *   way, an untracked file of that name), and otherwise the name because of which it stays.
   *   It remembers what it decided
   */
  const wayFinder = () => {
    const directories = new Set();
    /** @type {Map<string, string|undefined>} */
    const stays = new Map();
    /** @type {Set<string>|undefined} */
    let known;

    const findReason = async (/** @type {string[]} */ names) => {
      const tracked = (known ??= new Set((await workingCopy.listFiles()).map(fold)));
      const isForeign = (/** @type {string} */ name) =>
        !isWorkingCopyPath(name) ||
        workingCopy.submodules.some((submodule) => name.startsWith(`${submodule}/`)) ||
        (!tracked.has(fold(name)) && (!autoSnapshot || name.split('/').includes('node_modules')));
      const foreign = names.find((name) => isForeign(name) || workingCopy.isOwn(name));
      if (foreign !== undefined) return foreign;
      const [ignored] = await ignoredOnDisk(names.filter((name) => !tracked.has(fold(name))));
      if (ignored !== undefined) return ignored;
      for (const name of names) if (!(await contents.canCapture(name))) return name;
      return undefined;
    };

    return async (filePath) => {
      const names = await contents.inTheWay(filePath, directories);
      const place = filePath.startsWith(`${names[0]}/`) ? names[0] : filePath;
      if (names.length === 0) {
        known ??= new Set((await workingCopy.listFiles()).map(fold));
        // Not in the way: a tracked file, nothing, or an empty directory.
        const stats = known.has(fold(filePath)) || (await contents.lstat(path.join(dir, filePath)));
        if (stats === true || !stats || stats.isDirectory()) {
          return { names, canGo: true, because: '' };
        }
      }
      if (!stays.has(place)) {
        const link = names.length > 0 ? await contents.linkAbove(filePath) : null;
        known ??= new Set((await workingCopy.listFiles()).map(fold));
        // snapshotFilesystem() records a link that is tracked or took the place of tracked
        // files, also when it is ignored. If it stayed, the files would be gone from the
        // change that is checked out.
        const isRecorded =
          link !== null && [...known].some((name) => `${name}/`.startsWith(`${fold(link)}/`));
        stays.set(
          place,
          isRecorded ? undefined : await findReason(names.length ? names : [filePath])
        );
      }
      const because = stays.get(place);
      return { names, canGo: because === undefined, because: because || '' };
    };
  };

  /**
   * @param {Iterable<string>} names - Files that an operation replaces, and has recorded
   * @param {string} [wayBack]
   */
  const warnReplaced = async (names, wayBack = 'undo()') => {
    const tracked = new Set(await workingCopy.listFiles());
    const untracked = [...names].filter((name) => !tracked.has(name));
    if (untracked.length === 0) return;
    console.warn(
      `Replaced files that nothing tracked: ${listNames(untracked)}. ${wayBack} brings them back`
    );
  };

  /**
   * @param {string[]} names - Files that nothing tracks, and that go
   * @param {string} wayBack
   */
  const warnRemoved = (names, wayBack) => {
    if (names.length === 0) return;
    console.warn(
      `Removed files that nothing tracks: ${listNames(names)}. ${wayBack} brings them back`
    );
  };

  /** @param {string[]} names */
  const listNames = (names) =>
    names.slice(0, 10).join(', ') + (names.length > 10 ? ` and ${names.length - 10} more` : '');

  /**
   * @param {string[]} filePaths - Files to write
   * @param {Record<string, string>} recorded - What the operation records from disk
   * @returns {Promise<Set<string>>} The files that have to go first. Throws when one of
   *   them has to stay
   */
  const recordedInTheWay = async (filePaths, recorded) => {
    /** @type {Set<string>} */
    const found = new Set();
    const mayGo = wayFinders.get(recorded) || wayFinder();
    for (const filePath of filePaths) {
      const { names, canGo, because } = await mayGo(filePath);
      const missing = names.find((name) => !hasFromDisk(recorded, name));
      if (canGo && missing === undefined) names.forEach((name) => found.add(name));
      else {
        const name = because || missing;
        throw new JJError(
          'FILE_RESTORE_FAILED',
          `Cannot write ${filePath}: ${name} is in its place, and is not recorded. Nothing was changed`,
          { files: [name], suggestion: `Move ${name} somewhere else, and try again` }
        );
      }
    }
    return found;
  };

  /**
   * The older versions stopped at 1 MB per file and 10 MB in total.
   *
   * @param {Record<string, string>} snapshot - That one of them made
   * @returns {Promise<(name: string, size: number) => boolean>} Whether the change can have had
   *   the file, although the snapshot does not
   */
  const leftOutFinder = async (snapshot) => {
    const total = Object.values(snapshot).reduce((sum, entry) => sum + entry.length, 0);
    const leftOut = await findLeftOut();
    return (name, size) =>
      leftOut.has(name) || size > 1024 * 1024 || total + size > 10 * 1024 * 1024;
  };

  /**
   * Work out how to make the tracked files on disk match a snapshot, without
   * changing anything.
   *
   * A file is only written or deleted when the snapshot really says so and the
   * bytes on disk are held somewhere else by now. The others are listed in
   * `kept`, and stay as they are:
   *   - `legacy`: the snapshot comes from a version that left out large files and
   *     damaged binary ones, and this may be one of them;
   *   - `missing`: the snapshot's own copy is gone or damaged;
   *   - `unreadable`: the file cannot be read now, so it could not be brought back;
   *   - `unknown`: it could not be read when the snapshot was made;
   *   - `untracked`: nothing has recorded the file that is in the way;
   *   - `outside`: it is behind a linked directory, so not in this repository;
   *   - `link`: the snapshot comes from a version that left out links or recorded
   *     what they lead to, so it does not say that the link was not there.
   *
   * @param {Record<string, string>} snapshot - path -> entry, from checkPaths()
   * @param {boolean} legacy - The snapshot was made by 1.15.0 or earlier
   * @param {Record<string, string>} recorded - What the caller recorded from disk
   * @param {string[]} [remove] - Files that nothing tracks, but that have to go too
   * @returns {Promise<{
   *   writes: string[], deletes: string[], kept: Array<{ path: string, reason: string }>,
   *   waiting: string[], replaced: string[]
   * }>} `waiting` are the writes that need the deletes first, `replaced` the files that
   *   nothing tracks and that go or get other content
   */
  const planSync = async (snapshot, legacy, recorded, remove = []) => {
    const mayBeLeftOut = legacy ? await leftOutFinder(snapshot) : () => false;
    /** @type {string[]} */
    const writes = [];
    /** @type {string[]} */
    const deletes = [];
    /** @type {Array<{ path: string, reason: string }>} */
    const kept = [];

    const linkAbove = contents.linkFinder();

    // Nothing outside the sparse patterns is deleted, whatever the state file says.
    const tracked = new Set(
      (await workingCopy.listFiles()).filter((name) => isWorkingCopyPath(name) && isInSparse(name))
    );
    const trackedNames = new Set([...tracked].map(fold));
    const toRemove = remove.filter((name) => hasFromDisk(recorded, name) && isInSparse(name));
    for (const filePath of new Set([...tracked, ...toRemove])) {
      if (entryOf(snapshot, filePath) !== undefined) continue;
      const captured = (await linkAbove(filePath)) ? null : await contents.capture(filePath);
      const size = captured?.stats?.size;
      if (!captured) deletes.push(filePath);
      else if (legacy && linkTarget(captured.entry) !== null) {
        kept.push({ path: filePath, reason: 'link' });
      } else if (captured.error) kept.push({ path: filePath, reason: 'unreadable' });
      else if (mayBeLeftOut(filePath, size)) {
        kept.push({ path: filePath, reason: 'legacy' });
      } else deletes.push(filePath);
    }

    const toDelete = new Set(deletes);
    /** @type {string[]} */
    const waiting = [];
    /** @type {string[]} */
    const replaced = [];
    /** @type {Set<string>} */
    const staying = new Set();
    const mayGo = wayFinders.get(recorded) || wayFinder();
    const foldName = await foldOnDisk();
    const known = new Set([...Object.keys(recorded), ...tracked]);
    // What is in the way of `D/f` is found as `D/f/g`, and may be recorded as `d/f/g`.
    const knownNames = new Map([...known].map((name) => [foldName(name), name]));
    for (const [filePath, entry] of Object.entries(snapshot)) {
      const { names: found, canGo } = await mayGo(filePath);
      const names = found.map((name) =>
        known.has(name) ? name : (knownNames.get(foldName(name)) ?? name)
      );
      if (names.length > 0) {
        const isRecorded = (/** @type {string} */ name) =>
          hasFromDisk(recorded, name) && !tracked.has(name) && isInSparse(name);
        const mayAll = canGo || names.every((name) => remove.includes(name) || tracked.has(name));
        const all = mayAll && names.every((name) => toDelete.has(name) || isRecorded(name));
        if (all && !isUnreadable(entry) && (await contents.isHeld(entry))) {
          for (const name of names) {
            if (toDelete.has(name)) continue;
            toDelete.add(name);
            deletes.push(name);
            replaced.push(name);
          }
          writes.push(filePath);
          waiting.push(filePath);
          continue;
        }
        names.forEach((name) => staying.add(name));
        if (isUnreadable(entry)) kept.push({ path: filePath, reason: 'unknown' });
        else if (all) kept.push({ path: filePath, reason: 'missing' });
        else {
          const link = await linkAbove(filePath);
          kept.push({ path: filePath, reason: link ? 'outside' : 'untracked' });
        }
        continue;
      }
      const captured = await contents.capture(filePath, { like: entry });
      if (captured?.entry === entry && !captured.error) continue;
      if (isUnreadable(entry)) {
        if (!captured?.error) kept.push({ path: filePath, reason: 'unknown' });
      } else if (legacy && captured && linkTarget(captured.entry) !== null) {
        kept.push({ path: filePath, reason: 'link' });
      } else if (captured && !canGo && !hasFromDisk(recorded, filePath))
        kept.push({ path: filePath, reason: 'untracked' });
      else if (captured?.error) kept.push({ path: filePath, reason: 'unreadable' });
      else if (legacy && entry.includes('\ufffd')) {
        // What those versions made of a byte that is not UTF-8.
        const fullPath = path.join(dir, filePath);
        const same = captured && (await fs.promises.readFile(fullPath, 'utf8')) === entry;
        if (!same) kept.push({ path: filePath, reason: 'legacy' });
      } else if (!(await contents.isHeld(entry))) kept.push({ path: filePath, reason: 'missing' });
      else if (captured && !trackedNames.has(fold(filePath)) && !hasFromDisk(recorded, filePath)) {
        kept.push({ path: filePath, reason: 'untracked' });
      } else {
        writes.push(filePath);
        if (captured && !trackedNames.has(fold(filePath))) replaced.push(filePath);
      }
    }
    return {
      writes,
      deletes: deletes.filter((name) => !staying.has(name)),
      kept,
      waiting,
      replaced,
    };
  };

  /**
   * Fully sync the working directory to a target file snapshot: writes
   * every file the target has (create/update), AND deletes every currently
   * tracked file the target does NOT have.
   *
   * Both edit() and new() used to only overlay the target's files on top of
   * whatever was already on disk, so a file that existed in the previously
   * checked-out change but not in the target leaked into the next
   * snapshot — see issue #30. undo()/redo() had the same gap restoring
   * file state — see issue #29. This is the one place that does it
   * correctly, used by all four.
   *
   * It leaves alone what planSync() says to keep, and returns those paths.
   * Callers must have recorded the operation, with the files on disk before it, so
   * that undo() can bring them back when this stops halfway.
   *
   * @param {Record<string, string>} targetSnapshot - path -> entry
   * @param {boolean} [legacy] - See planSync()
   * @param {Record<string, string>} [recorded] - See planSync()
   * @param {string[]} [executables] - Which files of the target are executable.
   *   Without it, a file that comes back gets the mode it had last
   * @param {{ untracked?: string[], remove?: string[], own?: Record<string, any>,
   *   wayBack?: string }}
   *   [options] - Files of the target that nothing tracked, and are not tracked now either;
   *   others that nothing tracks, and have to go; WorkingCopy.own at the target; and what
   *   brings replaced files back
   * @returns {Promise<string[]>} Files that do not match the target now
   */
  const syncWorkingCopyFiles = async (
    targetSnapshot,
    legacy = false,
    recorded = {},
    executables = undefined,
    { untracked = [], remove = [], own, wayBack = 'undo()' } = {}
  ) => {
    const { files: snapshot, invalid } = checkPaths(targetSnapshot);
    const plan = await planSync(snapshot, legacy, recorded, remove);
    const { writes, deletes, kept, waiting } = plan;
    await warnReplaced(plan.replaced, wayBack);
    const tracked = new Set(await workingCopy.listFiles());
    warnRemoved(
      deletes.filter(
        (name) => remove.includes(name) && !tracked.has(name) && !plan.replaced.includes(name)
      ),
      wayBack
    );
    for (const filePath of invalid) kept.push({ path: filePath, reason: 'invalid' });
    await workingCopy.expectFiles(writes);
    const isOwn = (/** @type {{ reason: string }} */ { reason }) =>
      ['outside', 'untracked'].includes(reason);
    // Now, as writing the files can stop halfway.
    /** @type {Record<string, string|null>} */
    const ownNow = {
      // Of another change, so what that had there does not matter.
      ...(own || Object.fromEntries(Object.keys(workingCopy.own).map((name) => [name, null]))),
    };
    const noteOwn = () => {
      for (const { path: filePath } of kept.filter(isOwn)) {
        if (untracked.includes(filePath)) ownNow[filePath] ??= null;
        else ownNow[filePath] = snapshot[filePath];
      }
    };
    noteOwn();
    const settleOwn = await watchIgnored([...writes, ...deletes]);
    await workingCopy.setOwn({ ...workingCopy.own, ...ownNow });

    const wanted = executables && new Set(executables);
    const write = async (/** @type {string} */ filePath) => {
      // Again, because a link may have been written just before.
      if (await contents.linkAbove(filePath)) {
        kept.push({ path: filePath, reason: 'outside' });
        return;
      }
      const fullPath = path.join(dir, filePath);
      const isNew = !(await contents.lstat(fullPath));
      const executable = wanted?.has(filePath);
      await contents.write(fullPath, snapshot[filePath], workingCopy.modeOf(filePath), executable);
      if (isNew && !executables && workingCopy.wasExecutable(filePath)) {
        await setExecutable(filePath, true);
      }
    };

    const setExecutable = async (
      /** @type {string} */ filePath,
      /** @type {boolean} */ executable
    ) => {
      const fullPath = path.join(dir, filePath);
      const stats = await contents.lstat(fullPath);
      if (!fs.promises.chmod || !stats || stats.isSymbolicLink?.()) return;
      if (((stats.mode & 0o111) !== 0) === executable) return;
      await fs.promises.chmod(fullPath, withExecutable(stats.mode, executable));
    };

    // Write before deleting, so that a full disk stops this with every file
    // still there. Only a file that has to take the place of a directory, or
    // the other way round, waits.
    const blocked = [...waiting];

    // `a.txt` and `A.txt` can be one file on disk. Deleting one name of it would
    // delete the other, so write that one again.
    const names = new Map(Object.keys(snapshot).map((name) => [fold(name), name]));
    for (const filePath of deletes) {
      const other = names.get(fold(filePath));
      if (other === undefined) continue;
      if (kept.some((file) => file.path === other) || !(await contents.isHeld(snapshot[other]))) {
        kept.push({ path: filePath, reason: 'missing' });
      } else blocked.push(other);
    }

    for (const filePath of linksLast(writes, snapshot)) {
      if (blocked.includes(filePath)) continue;
      const link = await contents.linkAbove(filePath);
      if (link && deletes.includes(link)) {
        blocked.push(filePath);
        continue;
      }
      try {
        await write(filePath);
      } catch (error) {
        if (!['EISDIR', 'ENOTDIR', 'EEXIST', 'EPERM'].includes(error.code)) throw error;
        blocked.push(filePath);
      }
    }
    /** @type {string[]} */
    const gone = [];
    for (const filePath of deletes) {
      if (kept.some((file) => file.path === filePath)) continue;
      try {
        if (!(await contents.linkAbove(filePath))) {
          await fs.promises.unlink(path.join(dir, filePath));
        }
      } catch (error) {
        // Already gone / inaccessible — fine, we just want it absent.
      }
      gone.push(filePath);
    }
    await workingCopy.untrackFiles(gone);
    for (const filePath of linksLast(blocked, snapshot)) {
      await contents.removeEmptyDirectories(path.join(dir, filePath));
      if ((await contents.lstat(path.join(dir, filePath)))?.isDirectory()) {
        kept.push({ path: filePath, reason: 'untracked' }); // files that nothing else holds
        continue;
      }
      await write(filePath);
    }

    if (wanted) {
      const left = new Set(kept.map((file) => file.path));
      for (const filePath of Object.keys(snapshot)) {
        if (!left.has(filePath)) await setExecutable(filePath, wanted.has(filePath));
      }
    }
    const notOurs = new Set(kept.filter(isOwn).map((file) => file.path));
    /** @type {string[]} */
    const untrack = [];
    /** @type {Map<string, any>} */
    const track = new Map();
    for (const filePath of Object.keys(snapshot)) {
      if (notOurs.has(filePath)) continue;
      if (untracked.includes(filePath)) {
        untrack.push(filePath); // brought back as it was
        continue;
      }
      const fullPath = path.join(dir, filePath);
      const stats = await contents.lstat(fullPath);
      if (!stats || stats.isDirectory()) continue; // kept
      track.set(filePath, { mtime: stats.mtime, size: stats.size, mode: stats.mode });
    }
    await workingCopy.untrackFiles(untrack);
    await workingCopy.trackFiles(track);
    if (workingCopy.state?.unfinishedSparse) {
      delete workingCopy.state.unfinishedSparse;
      await workingCopy.save();
    }
    noteOwn();
    await settleOwn(ownNow, await putBackLeftOut());
    return kept.map((file) => file.path);
  };

  /**
   * Throw for a path with a symbolic link above it, also when that leads to another
   * place in the repository: only the link is recorded there.
   *
   * @param {string} filePath - From the caller of an API method
   * @param {boolean} [follow] - Also look at where the file itself leads to
   * @returns {Promise<string[]>} The files that writing to the path changes
   */
  const resolveInRepository = async (filePath, follow = false) => {
    const name = path.join(withoutLeadingSlash(withoutTrailingSlash(filePath)));
    const paths = follow
      ? await contents.followLinks(name)
      : (await contents.linkAbove(name)) === null && [name];
    if (paths) return paths;
    const real = await contents.realPath(name);
    throw new JJError('INVALID_PATH', `${filePath} is behind a symbolic link`, {
      path: filePath,
      suggestion:
        real && isWorkingCopyPath(real)
          ? `Use the path of the file itself: ${real}`
          : 'Use the path of the file itself, or replace the link',
    });
  };

  /**
   * Throw unless every file can be put back to what the snapshot holds. Called
   * by undo(), redo() and operations.restore() before they change anything.
   *
   * @param {Record<string, string>|undefined} snapshot
   * @param {boolean} legacy - See planSync()
   * @returns {Promise<void>}
   */
  const assertFilesRestorable = async (snapshot, legacy) => {
    await gitBackend?.checkSparseCheckout?.();
    await gitBackend?.checkIndex?.();
    if (!snapshot) return;
    const { files: valid, invalid } = checkPaths(snapshot);
    const { kept } = await planSync(valid, legacy, {});
    for (const filePath of invalid) kept.push({ path: filePath, reason: 'invalid' });
    /** @type {Record<string, string>} */
    const reasons = {
      legacy: 'the version that recorded the operation did not save their exact content',
      missing: 'their stored copy is missing or damaged',
      unreadable: 'they cannot be read, so their current content would be lost',
      invalid: 'they are not files of the working copy',
    };
    const blocking = kept.filter(({ reason }) => reason in reasons);
    if (blocking.length === 0) return;
    const files = blocking.map((file) => file.path);
    throw new JJError(
      'CANNOT_UNDO',
      `Cannot put back ${files.join(', ')}: ${reasons[blocking[0].reason]}. Nothing was changed`,
      {
        files,
        suggestion:
          'Move these files out of the working copy, try again, and put back the version you need',
      }
    );
  };

  /**
   * @param {string[]} files - Result of syncWorkingCopyFiles()
   * @returns {{ notRestored?: string[] }} To spread into a method's result
   */
  const reportKept = (files) => (files.length > 0 ? { notRestored: files } : {});

  /** @param {string[]} files - Result of syncWorkingCopyFiles() */
  const warnKept = async (files) => {
    if (files.length === 0) return;
    const tracked = new Set(await workingCopy.listFiles());
    const own = files.filter((name) => workingCopy.isOwn(name));
    const others = files.filter((name) => !own.includes(name));
    /** @type {string[]} */
    const untracked = [];
    for (const name of others) {
      const isThere = await contents.lstat(path.join(dir, name)).catch(() => null);
      if (isThere && !tracked.has(name)) untracked.push(name);
    }
    if (own.length > 0) {
      console.warn(
        'Files that nothing tracks are in the place of files of the change, and stay: ' +
          `${listNames(own)}. The change ` +
          'keeps its version of them. To get that, move yours somewhere else and call ' +
          'restore({ from, paths }) with the ID of the change. To put yours in the change, ' +
          'call write({ path, data, track: true })'
      );
    }
    if (untracked.length > 0) {
      console.warn(
        `Files that nothing tracks are in the place of others, and stay: ${listNames(untracked)}. ` +
          'They are not in the change'
      );
    }
    const unclear = others.filter((name) => !untracked.includes(name));
    if (unclear.length > 0) {
      console.warn(
        `Left as they are, their content is not in the change: ${listNames(unclear)}. The next ` +
          'command records what is on disk under these names, or the change without them. To ' +
          'keep it out, call undo() now, move it somewhere else and try again'
      );
    }
  };

  /**
   * @param {string|undefined} entry
   * @returns {boolean} Whether a file is what markersOf() made of a conflict, as a whole
   */
  const isMarked = (entry) =>
    typeof entry === 'string' &&
    entry.startsWith('<<<<<<< ours\n') &&
    entry.endsWith('>>>>>>> theirs');

  /**
   * One file of a descendant, replayed onto its parent's new content. An absent
   * file is `undefined`, which is not the same as an empty one.
   *
   * @param {string|undefined} own - The descendant's entry
   * @param {string|undefined} oldParent - The parent's entry before the change
   * @param {string|undefined} newParent - The parent's entry now
   * @returns {string|undefined}
   */
  const replayFile = (own, oldParent, newParent) => {
    // The descendant never touched this file relative to its old parent: follow
    // whatever the updated parent did with it.
    if (own === oldParent) return newParent;
    // Deleted by the descendant, or written by it alone. Content that is not
    // text cannot be merged by line: the descendant's own version stays.
    // Neither can two files that were added under one name, or conflict markers.
    if (own === undefined || oldParent === undefined || newParent === undefined) return own;
    if (![own, oldParent, newParent].every((entry) => isInlineText(entry) && !isMarked(entry))) {
      return own;
    }

    return mergeLines(oldParent, own, newParent);
  };

  /**
   * All files of a descendant, replayed onto its parent's new content. Where one of the
   * two has a file and the other one a directory, everything there stays the descendant's.
   *
   * @param {{ fileSnapshot: Record<string, string>, executables: string[] }} own
   * @param {{ fileSnapshot: Record<string, string>, executables: string[] }} was - The parent
   * @param {{ fileSnapshot: Record<string, string>, executables: string[] }} now - The parent
   * @returns {{ fileSnapshot: Record<string, string>, executables: string[], both: string[], kept: string[] }}
   *   `both` has the names for which that was so. `kept` has the other files that both changed
   *   and that cannot be merged: there the descendant's version, or that of the lines, stays
   */
  const replayFiles = (own, was, now) => {
    /** @type {string[]} */
    const kept = [];
    /** @type {Record<string, string>} */
    let fileSnapshot = {};
    let executables = replayExecutables(own, was, now);
    const files = { ...was.fileSnapshot, ...now.fileSnapshot, ...own.fileSnapshot };
    for (const name of Object.keys(files)) {
      const [mine, old, onto] = [own, was, now].map((from) => entryOf(from.fileSnapshot, name));
      // What the parent did not change stays, also in a merge that lacks it.
      const entry = old === onto ? mine : replayFile(mine, old, onto);
      if (entry !== undefined) fileSnapshot[name] = entry;
      const isTwice = old !== onto && mine !== old && mine !== onto;
      if (isTwice && mergeCleanly(old, mine, onto) === null) kept.push(name);
    }
    const both = findBoth(Object.keys(fileSnapshot));
    for (const name of both) {
      fileSnapshot = withFilesAt(fileSnapshot, name, filesAt(own.fileSnapshot, name));
      executables = executablesWith(executables, name, own.executables);
    }
    const isInBoth = (/** @type {string} */ file) => both.some((name) => isAt(file, name));
    return { fileSnapshot, executables, both, kept: kept.filter((file) => !isInBoth(file)) };
  };

  /**
   * @param {string[]} executables - Of a change that mergeFiles() gave its files
   * @param {any} conflict - From there
   * @returns {string[]}
   */
  const keptExecutables = (executables, conflict) =>
    conflict.files
      ? executablesWith(executables, conflict.path, conflict.executables.left)
      : executables;

  /**
   * @param {string[]} executables
   * @param {string} name
   * @param {string[]} from
   * @returns {string[]} The executable files, as in `from` at that name
   */
  const executablesWith = (executables, name, from) => [
    ...executables.filter((file) => !isAt(file, name)),
    ...from.filter((file) => isAt(file, name)),
  ];

  /**
   * Record that a change kept its own file or directory where the change that it was
   * replayed onto has the other one.
   *
   * @param {string[]} both - Names
   * @param {{ id: string|undefined, files: Record<string, string> }} base
   * @param {{ id: string, files: Record<string, string>, executables: string[] }} own
   * @param {{ id: string, files: Record<string, string>, executables: string[] }} other
   * @returns {Promise<any[]>} The conflicts
   */
  const addReplayConflicts = async (both, base, own, other) => {
    if (both.length === 0) return [];
    await conflicts.load();
    conflictsBefore ??= snapshotConflicts();
    const found = both.map((name) => conflicts.createPathConflict(name, base, own, other));
    for (const conflict of found) {
      await conflicts.addConflict(conflict);
      console.warn(`${conflict.message}. See conflicts.list()`);
    }
    return found;
  };

  /**
   * What a parent of a merge does not do any more stays in the merge when another parent
   * still does it. So leave out of the new files of the parent what it took back to the
   * common base and the other one has unchanged. All else is replayed as in a change with
   * one parent, whatever the merge itself has. So this makes a difference only for work that
   * both parents did.
   *
   * @param {any[]} bases - The files that both parents are on
   * @param {any} was - The files of the parent
   * @param {any} now
   * @param {any} other
   * @returns {any} `now`, with what the other parent still does
   */
  const keepShared = (bases, was, now, other) => {
    let fileSnapshot = { ...now.fileSnapshot };
    for (const name of Object.keys({ ...was.fileSnapshot, ...now.fileSnapshot })) {
      const [before, after, theirs] = [was, now, other].map((side) =>
        entryOf(side.fileSnapshot, name)
      );
      const [old, ...olds] = bases.map((base) => entryOf(base.fileSnapshot, name));
      if (before === after || olds.some((entry) => entry !== old)) continue;
      const texts = [old, before, after, theirs];
      if (before === theirs && after === old) {
        if (before === undefined) delete fileSnapshot[name];
        else fileSnapshot[name] = before;
        continue;
      }
      // Both added the file, each with lines of its own.
      if (old === undefined) texts[0] = '';
      if (old === undefined && after === undefined) texts[2] = '';
      if (!texts.every((text) => text !== undefined && isInlineText(text) && !isMarked(text)))
        continue;
      const kept = keepSharedLines(.../** @type {[any, any, any, any]} */ (texts));
      if (kept !== texts[2]) fileSnapshot[name] = kept;
    }
    // Where that gives a file and a directory with one name, all there is as in `now`.
    for (const name of findBoth(Object.keys(fileSnapshot))) {
      fileSnapshot = withFilesAt(fileSnapshot, name, filesAt(now.fileSnapshot, name));
    }
    const executables = Object.keys(fileSnapshot).filter((name) => {
      const [before, after, theirs, ...olds] = [was, now, other, ...bases].map((side) =>
        side.executables.includes(name)
      );
      if (entryOf(now.fileSnapshot, name) === undefined) return before;
      const isShared = entryOf(other.fileSnapshot, name) !== undefined && before === theirs;
      return isShared && olds.every((mode) => mode === after) ? before : after;
    });
    return { fileSnapshot, executables };
  };

  /**
   * What the running method reports as `keptVersions`: `<change ID>/<path>` -> path. Not set when
   * it does not report that.
   *
   * @type {Map<string, string>|undefined}
   */
  let keptVersions;

  /** @param {string} changeId @param {string[]} names */
  const noteKept = (changeId, names) => {
    for (const name of names) keptVersions?.set(`${changeId}/${name}`, name);
  };

  /**
   * After an operation gave changes other files or other parents: replay the changes
   * above them, parents first. Otherwise those look as if they took it back.
   *
   * @param {Record<string, any>} changeSnapshot - The changed ones as they were before.
   *   Gets those that this function changes
   * @param {string[]} settled - Changes that have the right files already
   * @param {Record<string, string[]>} [insteadOf] - For a change that is gone, those
   *   that the changes above it are on now
   * @returns {Promise<any[]>} The conflicts that this gave
   */
  const rebaseChangesAbove = async (changeSnapshot, settled, insteadOf = {}) => {
    /** @type {any[]} */
    const found = [];
    const above = new Set();
    for (const changeId of Object.keys(changeSnapshot)) {
      above.add(changeId);
      for (const id of await jj._findDescendants(changeId, /** @type {any} */ (null)))
        above.add(id);
    }
    const before = async (/** @type {string} */ id) =>
      contentOf(changeSnapshot[id] || (await graph.getChange(id)));
    const goesOnto = (/** @type {string} */ id) => insteadOf[id] || [id];

    for (const changeId of await jj._topologicalSort([...above])) {
      if (settled.includes(changeId)) continue;
      const change = await graph.getChange(changeId);
      let { fileSnapshot, executables } = await contentOf(change);
      const parents = (changeSnapshot[changeId] || change).parents || [];
      const ownConflicts = parents.length > 1 ? await conflictsIn(changeId) : [];
      /** @type {Array<{ parentId: string, onto: string[], was: any, now: any }>} */
      const steps = [];
      if (parents.length > 1) {
        // What the parents are together, before and after: what one of them does not do any
        // more stays when another one does it too.
        const onto = [...new Set(parents.flatMap(goesOnto))];
        const was = await mergeParents(parents, { id: changeId, past: changeSnapshot });
        const now = await mergeParents(onto, { id: changeId });
        const content = { fileSnapshot, executables };
        const names = [...was.conflicts, ...now.conflicts].map((conflict) => conflict.path);
        // new() of 1.15.0 and earlier left out what the other parents did. A merge that does not
        // have it gets what a parent takes over from another one now.
        const first = await before(parents[0]);
        const { isMerged } = changeSnapshot[changeId] || change;
        const hasOthers = (/** @type {string} */ name) => {
          if (isMerged) return true;
          const [alone, together, mine] = [first, was, content].map((side) =>
            entryOf(side.fileSnapshot, name)
          );
          if (alone === together || mine === together) return true;
          if (alone === undefined || together === undefined || mine === undefined) return false;
          return (
            [alone, together, mine].every((entry) => isInlineText(entry) && !isMarked(entry)) &&
            mergeLines(alone, mine, together) === mine
          );
        };
        for (const name of Object.keys({ ...first.fileSnapshot, ...was.fileSnapshot }))
          if (!hasOthers(name)) names.push(name);
        // Where they do not go together, each parent brings its own difference.
        const at = (/** @type {any} */ { fileSnapshot: files }, /** @type {string} */ name) =>
          JSON.stringify(Object.entries(filesAt(files, name)).sort());
        const differs = names.filter((name) => at(content, name) !== at(was, name));
        const only = (/** @type {any} */ from, /** @type {boolean} */ inConflict) => {
          const isOne = (/** @type {string} */ file) =>
            differs.some((name) => isAt(file, name)) === inConflict;
          return {
            ...from,
            fileSnapshot: Object.fromEntries(
              Object.entries(from.fileSnapshot).filter(([file]) => isOne(file))
            ),
            executables: from.executables.filter(isOne),
          };
        };
        steps.push({ parentId: parents[0], onto, was: only(was, false), now: only(now, false) });
        for (const [index, parentId] of differs.length > 0 ? parents.entries() : []) {
          const alone = await before(parentId);
          let next = /** @type {any} */ (await mergeParents(goesOnto(parentId), { id: changeId }));
          const { conflicts: found } = next;
          for (const [place, id] of parents.entries()) {
            if (id === parentId || isSameContent(alone, next)) continue;
            const past = changeSnapshot;
            const [below, line] = await linesOf([parentId, id], past);
            const base = await mergeParents(nearestIn(new Set(below.keys()), line), { past });
            // Those before this one have been replayed already.
            const other = await (place < index ? mergeParents(goesOnto(id)) : before(id));
            next = keepShared([base], alone, next, other);
          }
          steps.push({
            parentId,
            onto: goesOnto(parentId),
            was: only(alone, true),
            now: only({ ...next, conflicts: found }, true),
          });
        }
      } else if (parents.length === 1) {
        const onto = goesOnto(parents[0]);
        const now = await mergeParents(onto, { id: changeId });
        steps.push({ parentId: parents[0], onto, was: await before(parents[0]), now });
      }
      for (const { parentId, onto, was, now } of steps) {
        const own = { fileSnapshot, executables };
        const replayed = replayFiles(own, was, now);
        ({ fileSnapshot, executables } = replayed);
        noteKept(changeId, replayed.kept);
        const gets = (/** @type {any} */ { path: name }) => {
          const entry = entryOf(now.fileSnapshot, name);
          return entry !== entryOf(was.fileSnapshot, name) && entry === entryOf(fileSnapshot, name);
        };
        found.push(...(await storeConflicts((now.conflicts || []).filter(gets))));
        found.push(
          ...(await addReplayConflicts(
            replayed.both,
            { id: parentId, files: was.fileSnapshot },
            { id: changeId, files: own.fileSnapshot, executables: own.executables },
            { id: onto[0], files: now.fileSnapshot, executables: now.executables }
          ))
        );
      }
      if (isSameContent({ fileSnapshot, executables }, await contentOf(change))) continue;
      changeSnapshot[changeId] ??= structuredClone(change);
      change.fileSnapshot = fileSnapshot;
      change.executables = executables;
      await graph.updateChange(change);
      await dropConflicts(ownConflicts.filter((conflict) => !conflict.files));
    }
    return found;
  };

  /**
   * After a command recorded what is on disk in a change: carry the difference to the
   * changes above it.
   *
   * @param {string} changeId
   * @param {Record<string, any>} changeSnapshot - Has the change as it was before.
   *   Gets the changes above it as they were
   * @returns {Promise<void>}
   */
  const carryUp = async (changeId, changeSnapshot) => {
    const now = await contentOf(await graph.getChange(changeId));
    if (isSameContent(await contentOf(changeSnapshot[changeId]), now)) return;
    await rebaseChangesAbove(changeSnapshot, [changeId]);
  };

  /**
   * @param {{ fileSnapshot: Record<string, string>, executables: string[] }} a
   * @param {{ fileSnapshot: Record<string, string>, executables: string[] }} b
   * @returns {boolean}
   */
  const isSameContent = (a, b) =>
    a.executables.length === b.executables.length &&
    a.executables.every((name) => b.executables.includes(name)) &&
    Object.keys({ ...a.fileSnapshot, ...b.fileSnapshot }).every(
      (name) => entryOf(a.fileSnapshot, name) === entryOf(b.fileSnapshot, name)
    );

  /**
   * @param {any} change
   * @param {Record<string, any>} [past] - Changes as they were, to take instead
   * @returns {Promise<boolean>} Whether it does nothing, as in jj: it has the files, their
   *   modes and the submodules of its parents, merged
   */
  const isEmptyChange = async (change, past) => {
    // A change imported from Git has its history in the commit only.
    const parents = change.parents?.length ? madeFrom(change) : change.importedParents || [];
    const before = await mergeParents(parents, { id: change.changeId, past });
    if (!isSameContent(await contentOf(change), before)) return false;
    // Without a commit, nothing can have changed a submodule.
    if (!gitBackend?.readCommitFiles || !isCommitId(change.commitId)) return true;
    const now = await commitFiles.submodulesIn(change.commitId);
    const { submodules } = await mergeParents(parents, { complete: true, past });
    return Object.keys({ ...now, ...submodules }).every(
      (name) => now[name]?.oid === submodules[name]?.oid
    );
  };

  /**
   * @param {string|undefined} old
   * @param {string|undefined} ours
   * @param {string|undefined} theirs
   * @returns {string|null} null when both changed the same lines, or a side is not text
   */
  const mergeCleanly = (old, ours, theirs) => {
    if (old === undefined || ours === undefined || theirs === undefined) return null;
    if (![old, ours, theirs].every((entry) => isInlineText(entry) && !isMarked(entry))) return null;
    // On the same lines, the second one wins, so the order matters then.
    const merged = mergeLines(old, ours, theirs);
    return merged === mergeLines(old, theirs, ours) ? merged : null;
  };

  /** The sides of conflicts from mergeFiles(), by path and markers. @type {Map<string, any>} */
  const sidesOfMarked = new Map();

  /**
   * @param {string} name
   * @param {string|undefined} entry
   * @returns {Promise<any>} The sides of the conflict whose markers the file has, as they are
   */
  const originalSides = async (name, entry) => {
    if (entry === undefined || !isMarked(entry)) return null;
    const known = sidesOfMarked.get(`${name}\0${entry}`);
    if (known) return known;
    await conflicts.load();
    for (const conflict of conflicts.listConflicts()) {
      if (conflict.path !== name || conflict.files || conflict.sides?.versions) continue;
      if ((await markersOf(conflict)) === entry) return conflict.sides;
    }
    return null;
  };

  /**
   * Merge a file that has the markers of an unresolved conflict on some side, without putting
   * markers into markers. As in jj, a conflict stands for `ours - base + theirs`: what is
   * added on one side and taken away on another goes, and so does a change that both made.
   *
   * @param {string} name
   * @param {string|undefined} old
   * @param {string|undefined} ours
   * @param {string|undefined} theirs
   * @returns {Promise<Array<string|undefined>|null>} The base and the two sides to merge
   *   instead, or null when there are not two
   */
  const withoutMarkers = async (name, old, ours, theirs) => {
    /** @type {any[]} */
    const originals = [];
    for (const entry of [old, ours, theirs]) originals.push(await originalSides(name, entry));
    if (originals.every((sides) => sides === null)) return null;
    const [below, left, right] = [old, ours, theirs].map((entry, index) => {
      const sides = originals[index];
      return sides
        ? { added: [sides.left, sides.right], removed: [sides.base] }
        : { added: [entry], removed: [] };
    });
    const added = [...left.added, ...right.added, ...below.removed];
    const removed = [...left.removed, ...right.removed, ...below.added];
    const isTwice = (/** @type {any[]} */ list, /** @type {any} */ item) =>
      list.indexOf(item) !== list.lastIndexOf(item);
    for (const entry of [...removed]) {
      if (!added.includes(entry)) continue;
      added.splice(added.indexOf(entry), 1);
      removed.splice(removed.indexOf(entry), 1);
    }
    for (const entry of [...removed]) {
      const same = added.find((side) => isTwice(added, side));
      if (!isTwice(removed, entry) || !added.some((side) => isTwice(added, side))) continue;
      added.splice(added.lastIndexOf(same), 1);
      removed.splice(removed.lastIndexOf(entry), 1);
    }
    // Two that changed different lines are one.
    for (let index = 1; added.length > 2 && index < added.length; index++) {
      for (const entry of removed) {
        const merged = mergeCleanly(entry, added[index - 1], added[index]);
        if (merged === null) continue;
        added.splice(index - 1, 2, merged);
        removed.splice(removed.indexOf(entry), 1);
        index = 0;
        break;
      }
    }
    if (added.length === 1) return [added[0], added[0], added[0]];
    return added.length === 2 ? [removed[0], added[0], added[1]] : null;
  };

  /**
   * Three-way merge of the files of two changes. Edits to different lines of a text are
   * put together. Otherwise there is a conflict: it is recorded, and a text gets markers.
   *
   * @param {{ id: string|undefined, files: Record<string, string> }} base
   * @param {{ id: string, files: Record<string, string>, executables: string[] }} left - Is
   *   kept where a file that is not text differs, or where one side has a directory
   * @param {{ id: string, files: Record<string, string>, executables: string[] }} right
   * @param {boolean} [store] - false to return the conflicts without recording them
   * @returns {Promise<{ files: Record<string, string>, conflicts: any[] }>}
   */
  const mergeFiles = async (base, left, right, store = true) => {
    /** @type {Record<string, string>} */
    let files = {};
    const sides = [base.files, left.files, right.files].map(
      (side) => new Map(Object.entries(side))
    );
    const [baseFiles, leftFiles, rightFiles] = sides;
    for (const name of new Set(sides.flatMap((side) => [...side.keys()]))) {
      let [old, ours, theirs] = sides.map((side) => side.get(name));
      if (ours !== old && theirs !== old && ours !== theirs) {
        const originals = await withoutMarkers(name, old, ours, theirs);
        if (originals) {
          [old, ours, theirs] = originals;
          for (const [index, side] of sides.entries()) {
            const original = originals[index];
            if (original === undefined) side.delete(name);
            else side.set(name, original);
          }
        }
      }
      let entry = ours === old ? theirs : ours;
      if (ours !== old && theirs !== old && ours !== theirs) {
        const merged = mergeCleanly(old, ours, theirs);
        if (merged !== null) {
          entry = merged;
          leftFiles.set(name, merged);
          rightFiles.set(name, merged);
        }
      }
      if (entry !== undefined) files[name] = entry;
    }
    if (store) conflictsBefore ??= snapshotConflicts();
    const both = separateSides(baseFiles, leftFiles, rightFiles);
    for (const name of both) files = withFilesAt(files, name, filesAt(left.files, name));
    const found = await conflicts.detectConflicts({
      baseFiles,
      leftFiles,
      rightFiles,
      drivers: {},
      // Not necessarily the checked-out working copy, so don't let merge drivers
      // write to disk on its behalf.
      workingCopyDir: /** @type {any} */ (null),
      baseChange: /** @type {any} */ (base.id),
      leftChange: left.id,
      rightChange: right.id,
    });
    for (const [index, detected] of found.entries()) {
      // The same one can be there already, when this is done again after a stop.
      const conflict = store ? (await storeConflicts([detected]))[0] : detected;
      found[index] = conflict;
      // Markers only make sense in text. Anything else keeps its version.
      if (!(await isTextConflict(conflict))) continue;
      files[conflict.path] = await markersOf(conflict);
      sidesOfMarked.set(`${conflict.path}\0${files[conflict.path]}`, conflict.sides);
    }
    for (const name of both) {
      const conflict = conflicts.createPathConflict(name, base, left, right);
      if (store) await conflicts.addConflict(conflict);
      found.push(conflict);
    }
    return { files, conflicts: found };
  };

  /**
   * For each of these changes, what is below it with the parents of each, down to where all
   * of them have the same. Only the newest commit of an imported branch is a change; the ones
   * below that are here by commit ID.
   *
   * @param {string[]} ids - Of changes or commits
   * @param {Record<string, any>} [past] - Changes as they were, to take instead
   * @returns {Promise<Array<Map<string, string[]>>>} Nearest first
   */
  const linesOf = async (ids, past = {}) => {
    const cache = {};
    const changeOf = new Map();
    for (const id of ids) {
      const change = baseGraph.elsewhere.get(id);
      if (change) changeOf.set(change.commitId, id);
    }
    for (const [id, change] of baseGraph.nodes) {
      if (id === change.changeId) changeOf.set(change.commitId, id);
    }
    /** @type {Map<string, { on: Set<number>, parents: string[], time: number }>} */
    const seen = new Map();
    const waiting = new Set();
    const reach = async (/** @type {string} */ id, /** @type {Iterable<number>} */ lines) => {
      let node = seen.get(id);
      if (!node) {
        const change = past[id] || baseGraph.nodes.get(id) || baseGraph.elsewhere.get(id);
        const commit = change ? null : await gitBackend?.readHistory?.(id, cache);
        const commits = change ? change.importedParents : commit?.parents;
        const parents =
          change?.parents?.length > 0
            ? change.parents
            : (commits || []).map(
                (/** @type {string} */ commitId) => changeOf.get(commitId) || commitId
              );
        // Changes first: nothing has to be read for them. Then the newest commit, as Git does.
        node = { on: new Set(), parents, time: commit ? commit.time : Infinity };
        seen.set(id, node);
      }
      const before = node.on.size;
      for (const line of lines) node.on.add(line);
      if (node.on.size > before) waiting.add(id);
    };
    for (const [index, id] of ids.entries()) await reach(id, [index]);
    const all = new Set(ids).size === 1 ? 0 : ids.length;
    const timeOf = (/** @type {string} */ id) => /** @type {any} */ (seen.get(id)).time;
    // What is below something that all of them have, all of them have too.
    while ([...waiting].some((id) => /** @type {any} */ (seen.get(id)).on.size < all)) {
      let next;
      for (const id of waiting) {
        if (!next || timeOf(id) > timeOf(next)) next = id;
      }
      waiting.delete(next);
      const { parents, on } = /** @type {any} */ (seen.get(next));
      for (const id of parents) await reach(id, on);
    }
    return ids.map(
      (_, index) =>
        new Map(
          [...seen].filter(([, { on }]) => on.has(index)).map(([id, node]) => [id, node.parents])
        )
    );
  };

  /**
   * @param {Set<string>} below
   * @param {Map<string, string[]>} line - From linesOf()
   * @returns {string[]} The nearest ones of the line that are in the set
   */
  const nearestIn = (below, line) => {
    const common = [...line.keys()].filter((ancestor) => below.has(ancestor));
    const lower = new Set(common.flatMap((ancestor) => line.get(ancestor) || []));
    return common.filter((ancestor) => !lower.has(ancestor));
  };

  /**
   * @param {any} given - Files and directories. All, when it is undefined
   * @param {string} method - For the error
   * @returns {(file: string) => boolean}
   */
  const matcherOf = (given, method) => {
    if (given === undefined) return () => true;
    if (!Array.isArray(given) || given.some((name) => typeof name !== 'string')) {
      throw new JJError('INVALID_ARGUMENT', `${method}() takes the paths as a list of strings`, {
        suggestion: `For example ${method}({ paths: ['src', 'README.md'] })`,
      });
    }
    const names = given.map((name) => name.replace(/^(\.\/+)+/, '').replace(/\/+$/, ''));
    return (file) => names.some((name) => name === '' || name === '.' || isAt(file, name));
  };

  /**
   * What a change has when it does only what it did to some paths.
   *
   * @param {any} change
   * @param {{ fileSnapshot: Record<string, string>, executables: string[] }} whole - What it has
   * @param {(file: string) => boolean} isAsked
   * @returns {Promise<{ fileSnapshot: Record<string, string>, executables: string[] }>}
   */
  const takePaths = async (change, whole, isAsked) => {
    const parents = change.parents?.length > 0 ? madeFrom(change) : await parentsOf(change);
    const base = await mergeParents(parents, { id: change.changeId });
    /** @type {string[]} */
    let both = [];
    const isIn = (/** @type {string} */ file) =>
      isAsked(file) || both.some((name) => isAt(file, name));
    const take = () => {
      const pick = (/** @type {Record<string, string>} */ files, /** @type {boolean} */ wanted) =>
        Object.entries(files).filter(([file]) => isIn(file) === wanted);
      return Object.fromEntries([
        ...pick(base.fileSnapshot, false),
        ...pick(whole.fileSnapshot, true),
      ]);
    };
    let fileSnapshot = take();
    // A file cannot go without the directory that it replaces, or the other way round.
    both = findBoth(Object.keys(fileSnapshot));
    if (both.length > 0) fileSnapshot = take();
    const executables = Object.keys(fileSnapshot).filter((file) =>
      (isIn(file) ? whole : base).executables.includes(file)
    );
    if (isSameContent({ fileSnapshot, executables }, base)) {
      console.warn(
        `The first part of ${change.changeId.slice(0, 8)} is empty: ` +
          'the change does nothing to these paths'
      );
    }
    return { fileSnapshot, executables };
  };

  /**
   * What a change on top of these has before it does anything: the files of its parents,
   * merged one after the other, as in jj.
   *
   * @param {string[]} parents - Changes, or commits below imported ones
   * @param {{ id?: string, complete?: boolean, past?: Record<string, any> }} [options] - `id`: the change that gets the
   *   files, for its conflicts. `complete`: also what sparse patterns left out of the
   *   parents, and their submodules. `past`: changes as they were, to take instead
   * @returns {Promise<{ fileSnapshot: Record<string, string>, executables: string[], submodules: Record<string, any>, conflicts: any[] }>}
   *   The conflicts are not stored
   */
  const mergeParents = async (parents, { id = parents[0], complete = false, past } = {}) => {
    const read = async (/** @type {string} */ from) => {
      const change = past?.[from] || (await graph.getChange(from).catch(() => null));
      if (!change) {
        const isThere = gitBackend?.readCommitFiles && (await commitFiles.isThere(from));
        if (isThere) return { ...(await commitFiles.read(from)), commitId: from };
        return { fileSnapshot: {}, executables: [], submodules: {} };
      }
      const { commitId } = change;
      if (complete && Object.keys(change.outsideSparse || {}).length > 0) {
        return { ...(await commitFiles.read(commitId)), commitId };
      }
      return { ...(await contentOf(change)), commitId };
    };
    /** @type {(from: any) => Promise<Record<string, any>>} */
    const submodulesOf = async ({ commitId, submodules }) => {
      if (submodules) return submodules;
      return complete && gitBackend?.readCommitFiles ? commitFiles.submodulesIn(commitId) : {};
    };
    if (parents.length === 0) {
      return { fileSnapshot: {}, executables: [], submodules: {}, conflicts: [] };
    }

    const first = await read(parents[0]);
    let { fileSnapshot, executables } = first;
    const submodules = { ...(await submodulesOf(first)) };
    /** @type {any[]} */
    const found = [];
    const lines = parents.length > 1 ? await linesOf(parents, past) : [];
    const below = new Set(lines[0]?.keys());
    for (const [index, parentId] of parents.entries()) {
      if (index === 0) continue;
      const line = lines[index];
      const bases = nearestIn(below, line);
      for (const ancestor of line.keys()) below.add(ancestor);
      if (bases.includes(parentId)) continue; // It has nothing that the others lack.

      const left = { fileSnapshot, executables };
      const right = await read(parentId);
      const base =
        bases.length === 1 ? await read(bases[0]) : await mergeParents(bases, { complete, past });
      const merged = await mergeFiles(
        { id: bases[0], files: base.fileSnapshot },
        { id, files: fileSnapshot, executables },
        { id: parentId, files: right.fileSnapshot, executables: right.executables },
        false
      );
      const isCutOff = async (/** @type {Iterable<string>} */ ids) => {
        for (const from of ids) {
          if (!baseGraph.nodes.has(from) && !(await gitBackend?.readHistory?.(from))) return true;
        }
        return false;
      };
      if (merged.conflicts.length > 0 && (await isCutOff(bases.length > 0 ? bases : below))) {
        for (const conflict of merged.conflicts) {
          conflict.message +=
            '. The Git clone is shallow and does not have the common commit, so the whole files ' +
            'were compared. Run "git fetch --unshallow" and merge again to compare the changes';
        }
      }
      executables = merged.conflicts.reduce(keptExecutables, replayExecutables(left, base, right));
      fileSnapshot = merged.files;
      found.push(...merged.conflicts);

      const [was, theirs] = [await submodulesOf(base), await submodulesOf(right)];
      for (const name of Object.keys({ ...was, ...submodules, ...theirs })) {
        if (submodules[name]?.oid !== was[name]?.oid) continue; // the first one that changed it
        if (theirs[name]) submodules[name] = theirs[name];
        else delete submodules[name];
      }
    }
    executables = executables.filter((name) => entryOf(fileSnapshot, name) !== undefined);
    return { fileSnapshot, executables, submodules, conflicts: found };
  };

  /**
   * @param {any[]} found - From mergeParents()
   * @returns {Promise<any[]>} The same as they are in the list, where each is only once
   */
  const storeConflicts = async (found) => {
    if (found.length === 0) return [];
    await conflicts.load();
    conflictsBefore ??= snapshotConflicts();
    const stored = [];
    for (const conflict of found) {
      const known = conflicts
        .listConflicts({ resolved: false })
        .find(
          (/** @type {any} */ other) =>
            other.path === conflict.path &&
            other.type === conflict.type &&
            JSON.stringify(other.sides) === JSON.stringify(conflict.sides) &&
            (!conflict.files || other.changeId === conflict.changeId)
        );
      if (!known) await conflicts.addConflict(conflict);
      stored.push(known || conflict);
    }
    return stored;
  };

  /**
   * @param {string} changeId
   * @returns {Promise<any[]>} The unresolved conflicts that this change has
   */
  const conflictsIn = async (changeId) => {
    await conflicts.load();
    const found = [];
    for (const conflict of conflicts.listConflicts({ resolved: false })) {
      if ((await changesWith(conflict)).includes(changeId)) found.push(conflict);
    }
    return found;
  };

  /**
   * For a command that changes several changes: all of them are written at once, and then the
   * conflicts. A stop, or an error, before that leaves everything as it was (issue #221).
   *
   * @template T
   * @param {() => Promise<T>} write
   * @returns {Promise<T>}
   */
  const atOnce = (write) => conflicts.together(() => baseGraph.together(write));

  /**
   * After a change was abandoned: take those of its conflicts off the list that no other
   * change has.
   *
   * @param {any[]} found - From conflictsIn(), before that
   */
  const dropConflicts = async (found) => {
    const before = snapshotConflicts();
    let isChanged = false;
    for (const conflict of found) {
      const { conflictId, path: name } = conflict;
      if (!conflict.files && (await changesWith(conflict)).length > 0) continue;
      conflicts.conflicts.delete(conflictId);
      if (conflicts.fileConflicts.get(name) === conflictId) conflicts.fileConflicts.delete(name);
      isChanged = true;
    }
    if (!isChanged) return;
    conflictsBefore ??= before;
    await conflicts.save();
  };

  /**
   * The parents that a change got its files from. new() of 1.15.0 and earlier took those of
   * the first parent only. What the others have is not in such a merge, and that does not
   * mean that the merge took it out.
   *
   * @param {any} change
   * @returns {string[]}
   */
  const madeFrom = ({ parents = [], isMerged }) => (isMerged ? parents : parents.slice(0, 1));

  /**
   * Find the names that would be a file and a directory once two sides are merged, and
   * leave what is there out of the merge.
   *
   * @param {Map<string, any>} base
   * @param {Map<string, any>} left
   * @param {Map<string, any>} right
   * @returns {string[]} The names
   */
  const separateSides = (base, left, right) => {
    const names = [...new Set([...base.keys(), ...left.keys(), ...right.keys()])];
    const merged = names.filter((name) => {
      const [old, ours, theirs] = [base, left, right].map((side) => side.get(name));
      // Both changed it: at least one of them has it, and it becomes a conflict.
      if (ours !== old && theirs !== old) return ours !== undefined || theirs !== undefined;
      return (ours === old ? theirs : ours) !== undefined;
    });
    const both = findBoth(merged);
    for (const side of [base, left, right]) {
      for (const name of [...side.keys()]) {
        if (both.some((at) => isAt(name, at))) side.delete(name);
      }
    }
    return both;
  };

  /**
   * For each line of a file, the changes it was in since it was written.
   *
   * @param {string} filePath
   * @param {string} changeId - A change that has the file as text
   * @returns {Promise<Array<Map<string, number>> | null>} Per line: change ID -> index of
   *   the line in that change. The last one wrote it. null when that cannot be told
   */
  const traceLines = async (filePath, changeId) => {
    const textIn = async (/** @type {string} */ id) => {
      const entry = entryOf((await graph.getChange(id))?.fileSnapshot, filePath);
      return entry !== undefined && isInlineText(entry) ? entry.split('\n') : null;
    };
    const lines = await textIn(changeId);
    if (!lines) return null;
    const traces = lines.map(() => new Map());
    /** @type {Array<{ id: string, at: Map<number, number> }>} at: line there -> trace */
    const queue = [{ id: changeId, at: new Map(lines.map((_, i) => [i, i])) }];
    while (queue.length > 0) {
      const { id, at } = /** @type {{ id: string, at: Map<number, number> }} */ (queue.shift());
      for (const [index, trace] of at) {
        // Older versions could put a change on itself (issue #94).
        if (traces[trace].has(id)) at.delete(index);
        else traces[trace].set(id, index);
      }
      const content = /** @type {string[]} */ (await textIn(id));
      for (const parentId of (await graph.getChange(id)).parents || []) {
        const parent = await textIn(parentId);
        // A binary file or a link before: whoever made it text wrote its lines.
        if (!parent) continue;
        const above = new Map();
        for (const [line, i] of unchangedLines(parent, content)) {
          if (!at.has(line)) continue;
          above.set(i, at.get(line));
          at.delete(line);
        }
        if (above.size > 0) queue.push({ id: parentId, at: above });
      }
    }
    return traces;
  };

  /**
   * What absorb() makes of a file in the changes that wrote the lines which differ now.
   * As in jj, a difference stays where it is when the lines that it replaces, or the
   * lines around an insertion, come from more than one change.
   *
   * @param {string} filePath
   * @param {string} parentId - The change below the working copy
   * @param {string} current - What the file holds now
   * @returns {Promise<Map<string, string> | null>} Change ID -> new content, null when
   *   the file cannot be traced
   */
  const absorbLines = async (filePath, parentId, current) => {
    const traces = await traceLines(filePath, parentId);
    if (!traces) return null;
    const { fileSnapshot } = await graph.getChange(parentId);
    const before = fileSnapshot[filePath].split('\n');
    const now = current.split('\n');
    // The empty line that a final newline makes belongs to the line before it.
    const last = before.length > 1 && before.at(-1) === '' ? before.length - 1 : -1;
    /** @type {(line: number) => string} */
    const writer = (line) => {
      if (line === last && traces[last].has(writer(last - 1))) return writer(last - 1);
      return String([...traces[line].keys()].at(-1));
    };

    /** @type {Map<string, Array<{ index: number, remove: number, insert: string[] }>>} */
    const edits = new Map();
    const edit = (
      /** @type {string} */ id,
      /** @type {number} */ index,
      /** @type {number} */ remove,
      /** @type {string[]} */ insert
    ) => edits.set(id, [...(edits.get(id) || []), { index, remove, insert }]);

    for (const { start, end, newStart, newEnd } of diffLines(before, now)) {
      const insert = now.slice(newStart, newEnd);
      if (start === end) {
        const above = start > 0 ? writer(start - 1) : null;
        const below = start < before.length && start !== last ? writer(start) : null;
        const id = above ?? below ?? writer(start);
        if (above && below && above !== below) continue;
        const index = above ? Number(traces[start - 1].get(id)) + 1 : Number(traces[start].get(id));
        edit(id, index, 0, insert);
        continue;
      }
      const lines = Array.from({ length: end - start }, (_, i) => start + i);
      if (insert.length > 0 && new Set(lines.map(writer)).size > 1) continue;
      lines.forEach((line, i) => {
        const id = writer(line);
        edit(id, Number(traces[line].get(id)), 1, i === 0 ? insert : []);
      });
    }

    const result = new Map();
    for (const [id, list] of edits) {
      const lines = (await graph.getChange(id)).fileSnapshot[filePath].split('\n');
      // From the end, and at the same index the later one first.
      list.sort((a, b) => a.index - b.index);
      for (const { index, remove, insert } of list.reverse()) {
        lines.splice(index, remove, ...insert);
      }
      result.set(id, lines.join('\n'));
    }
    return result;
  };

  /**
   * @param {any} conflict
   * @returns {Promise<boolean>} False when a side is binary, a link or not held
   */
  const isTextConflict = async (conflict) => {
    for (const side of [conflict.sides.left, conflict.sides.right]) {
      if (side === undefined || side === null || isInlineText(side)) continue;
      if (linkTarget(side) !== null) return false;
      if (!(await contents.isHeld(side)) || (await contents.text(side)) === null) return false;
    }
    return true;
  };

  /**
   * @param {any} conflict
   * @returns {Promise<string>} The file with both sides and markers
   */
  const markersOf = async (conflict) => {
    // Generate standard conflict markers. Force a newline before each
    // boundary marker whenever there's non-empty content that doesn't
    // already end in one — otherwise the content fuses onto the
    // `=======`/`>>>>>>> theirs` marker, producing a corrupted/unparseable
    // line (see issue #15). Empty sides (e.g. a modify-delete conflict)
    // intentionally get no extra blank line before the marker.
    const text = async (/** @type {any} */ side) => {
      const value = await sideValue(side || '');
      return typeof value === 'string' ? value : `(binary, ${value.length} bytes)`;
    };
    const ours = await text(conflict.sides.left);
    const theirs = await text(conflict.sides.right);
    const oursSep = ours && !ours.endsWith('\n') ? '\n' : '';
    const theirsSep = theirs && !theirs.endsWith('\n') ? '\n' : '';

    return `<<<<<<< ours\n${ours}${oursSep}=======\n${theirs}${theirsSep}>>>>>>> theirs`;
  };

  /**
   * The changes in which a file still has the markers of a conflict: the one that got the
   * conflict, and those above it that have the file from there.
   *
   * @param {any} conflict
   * @returns {Promise<string[]>}
   */
  const changesWith = async (conflict) => {
    if (conflict.files) return [conflict.changeId];
    const marked = await markersOf(conflict);
    const ids = [];
    for (const change of graph.getAll()) {
      if (change.abandoned) continue;
      if (entryOf(change.fileSnapshot, conflict.path) === marked) ids.push(change.changeId);
    }
    return ids;
  };

  /**
   * The conflicts that wait for a decision. One between a file and a directory has no markers to
   * take out. The change got the left side of it, so with exactly the right side somebody has
   * decided. When the change goes back to the left side, or is not abandoned any more, the
   * conflict is open again.
   *
   * @returns {any[]}
   */
  const openConflicts = () =>
    conflicts.listConflicts({ resolved: false }).filter((/** @type {any} */ conflict) => {
      if (!conflict.files) return true;
      const change = baseGraph.nodes.get(conflict.changeId);
      if (!change || change.abandoned) return false;
      const now = filesAt(change.fileSnapshot || {}, conflict.path);
      const other = conflict.files.right;
      const names = Object.keys({ ...now, ...other });
      return names.some((name) => entryOf(now, name) !== entryOf(other, name));
    });

  /** @param {any[]} found @returns {Promise<any[]>} The conflicts with their `changes` */
  const withChanges = async (found) =>
    Promise.all(
      found.map(async (conflict) => {
        const changes = await changesWith(conflict);
        return changes.length > 0 ? { ...conflict, changes } : conflict;
      })
    );

  /**
   * @param {any} conflict
   * @param {string|undefined} onDisk - What the tracked file on disk has
   * @returns {Promise<Set<string>>} The changes that get its resolution
   */
  const changesToResolve = async (conflict, onDisk) => {
    const ids = new Set(await changesWith(conflict));
    // merge() leaves the conflict on disk only. And somebody can be at work on the markers.
    const isBeingEdited = typeof onDisk === 'string' && /^<<<<<<< /m.test(onDisk);
    if (ids.size === 0 || isBeingEdited) ids.add(workingCopy.getCurrentChangeId());
    return ids;
  };

  /**
   * What is on disk before conflicts are resolved. A file that nothing tracks can be at the
   * path of one, for example where the merge had deleted it. It is recorded when the
   * resolution takes its place.
   *
   * @param {any[]} toResolve
   * @returns {Promise<Record<string, string>>}
   */
  const recordBeforeResolving = async (toResolve) => {
    if (toResolve.some((conflict) => conflict.files)) return recordWorkingCopy();
    const files = await snapshotFilesystem();
    /** @type {Record<string, string>} */
    const also = {};
    for (const conflict of toResolve) {
      const name = conflict.path;
      const ids = await changesToResolve(conflict, entryOf(files, name));
      if (!ids.has(workingCopy.getCurrentChangeId()) || hasFromDisk(files, name)) continue;
      if ((await contents.inTheWay(name)).length === 0) also[name] = '';
    }
    return Object.keys(also).length > 0 ? snapshotFilesystem({ also }) : files;
  };

  /**
   * Put the resolution of a conflict into every change that has its markers, and on disk
   * when the checked-out change is one of them.
   *
   * @param {any} conflict
   * @param {string|Uint8Array|null} content - null when there is no file any more
   * @param {Record<string, any>} changeSnapshot - Gets the changes as they were
   * @param {Record<string, string>} recorded - From recordBeforeResolving()
   * @returns {Promise<() => Promise<void>>} To call when the operation is recorded: writes
   *   or deletes the file on disk
   */
  const applyResolution = async (conflict, content, changeSnapshot, recorded) => {
    const name = conflict.path;
    const wcId = workingCopy.getCurrentChangeId();
    const ids = await changesToResolve(conflict, entryOf(recorded, name));
    // The user's own file of that name stays, and the change gets the resolution.
    const isOnDisk = ids.has(wcId) && !workingCopy.isOwn(name);
    if (isOnDisk && content !== null) await assertCanResolve(name, recorded);
    const entry = content === null ? null : await contents.encode(content);
    for (const changeId of ids) {
      const change = await graph.getChange(changeId);
      if (!change) continue;
      changeSnapshot[changeId] ??= structuredClone(change);
      const { fileSnapshot, executables } = await contentOf(change);
      if (entry === null) {
        change.fileSnapshot = withFilesAt(fileSnapshot, name, {});
        change.executables = executablesWith(executables, name, []);
      } else change.fileSnapshot = { ...fileSnapshot, [name]: entry };
      await graph.updateChange(change);
    }
    if (!isOnDisk) {
      if (ids.has(wcId)) await workingCopy.setOwn({ ...workingCopy.own, [name]: entry });
      return async () => {};
    }
    const tracked = new Set(await workingCopy.listFiles());
    const isUntracked = hasFromDisk(recorded, name) && !tracked.has(name);
    if (entry === null) {
      // One that is not recorded belongs to the user, and stays.
      if (!hasFromDisk(recorded, name)) return async () => {};
      if (isUntracked) warnRemoved([name], 'undo()');
      return async () => {
        const settleOwn = await watchIgnored([name]);
        await fs.promises.unlink(path.join(dir, name));
        await workingCopy.untrackFiles([name]);
        await settleOwn();
      };
    }
    if (isUntracked) await warnReplaced([name]);
    await workingCopy.expectFiles([name]);
    return async () => {
      const settleOwn = await watchIgnored([name]);
      await contents.write(path.join(dir, name), entry);
      // Keep the tracker in line with this write (issue #48), or the next automatic
      // snapshot reports the file as modified and records another operation.
      const { mtime, size, mode } = await lstat(fs, path.join(dir, name));
      await workingCopy.trackFile(name, { mtime, size, mode });
      await settleOwn();
    };
  };

  /**
   * @param {any} conflict - Between a file and a directory
   * @returns {Promise<any>} The change that has it
   */
  const changeWith = async (conflict) => {
    const change = await graph.getChange(conflict.changeId);
    if (change && !change.abandoned) return change;
    throw new JJError(
      'CHANGE_NOT_FOUND',
      `Change ${conflict.changeId.slice(0, 8)}, which had the conflict, is gone`,
      { suggestion: 'conflicts.markResolved() takes the conflict off the list' }
    );
  };

  /**
   * Resolve a conflict between a file and a directory, in the change that has it. The
   * changes above follow.
   *
   * @param {any} conflict
   * @param {{ strategy?: string, resolution?: any }} args
   * @param {Record<string, any>} changeSnapshot - Gets the changes as they were
   * @returns {Promise<void>}
   */
  const applyPathResolution = async (conflict, { strategy, resolution }, changeSnapshot) => {
    const name = conflict.path;
    const isOurs = resolution === undefined && strategy === 'ours';
    if (isOurs) {
      // It has that already, with what was edited since. Unless what was on disk is other.
      const now = (await graph.getChange(conflict.changeId))?.fileSnapshot || {};
      const hasDirectory = (/** @type {Record<string, string>} */ some) =>
        Object.keys(some).some((file) => file.startsWith(`${name}/`));
      if (hasDirectory(now) === hasDirectory(conflict.files.left)) return;
    }
    const change = await changeWith(conflict);
    /** @type {Record<string, string>} */
    let files;
    /** @type {string[]} */
    let executables = [];
    if (resolution !== undefined) files = { [name]: await contents.encode(resolution) };
    else if (isOurs) ({ files, executables } = conflictSide(conflict, 'left'));
    else if (strategy === 'theirs') ({ files, executables } = conflictSide(conflict, 'right'));
    else {
      throw new JJError(
        'INVALID_STRATEGY',
        `Cannot combine both sides of ${name}: one is a directory`,
        { strategy, suggestion: 'Use "ours" or "theirs"' }
      );
    }
    const { files: allowed, invalid } = checkPaths(files);
    if (invalid.length > 0) {
      console.warn(
        `Left out of ${name}, they are not files of the working copy: ${listNames(invalid)}`
      );
    }
    changeSnapshot[change.changeId] ??= structuredClone(change);
    const before = await contentOf(change);
    change.fileSnapshot = withFilesAt(before.fileSnapshot, name, allowed);
    change.executables = executablesWith(before.executables, name, executables);
    await graph.updateChange(change);
    await rebaseChangesAbove(changeSnapshot, [change.changeId]);
  };

  /** @param {any} conflict @param {'left'|'right'} side */
  const conflictSide = (conflict, side) => ({
    files: conflict.files[side],
    executables: conflict.executables[side],
  });

  /**
   * Put the files of the checked-out change on disk, when an operation gave it others.
   *
   * @param {Record<string, any>} changeSnapshot - The changes that the operation changed
   * @returns {Promise<void>}
   */
  const checkOutAgain = async (changeSnapshot) => {
    const checkedOutId = workingCopy.getCurrentChangeId();
    if (!(checkedOutId in changeSnapshot)) return;
    const { fileSnapshot, legacySnapshot, executables } = await graph.getChange(checkedOutId);
    await warnKept(await syncWorkingCopyFiles(fileSnapshot || {}, legacySnapshot, {}, executables));
  };

  /** Conflict state in the form operations record it. */
  const snapshotConflicts = () =>
    structuredClone({
      conflicts: Object.fromEntries(conflicts.conflicts),
      fileConflicts: Object.fromEntries(conflicts.fileConflicts),
    });

  /**
   * Compute the ChangeGraph/file/conflicts state that existed right after
   * `landingOp` finished — i.e. what undo()/redo()/operations.restore()
   * need to re-establish when winding the repository forward or back to
   * that point (see issue #29).
   *
   * Every operation that mutates EXISTING change records in place records
   * (additively — most operations touch none of this and that's fine,
   * there's nothing to reverse for them):
   *   - changeSnapshot: { [changeId]: fullRecordBeforeThisOpRan }
   *   - view.fileSnapshot: on-disk file state right BEFORE this op ran
   *   - conflictsSnapshot: ConflictModel state right BEFORE this op ran
   *   - conflictsSnapshotAfter: ConflictModel state right AFTER this op ran
   *     (issue #48, R2) — conflicts.resolve()/merge()/converge()/
   *     moveChange() all record this alongside the "before" value, purely
   *     as a fallback for landing exactly ON that op with nothing LATER
   *     also touching conflicts (see below) — every other kind of state
   *     here only ever needs a "before" value, because it's recovered from
   *     a LATER op's own before-snapshot, not from itself.
   *
   * Deliberately NOT reverted: changes an operation newly *created* (via
   * graph.addChange() — new(), squash()'s synthetic empty working-copy
   * change, ...). Undoing their creation only un-refs them (restores the
   * working-copy pointer/heads that made them reachable) — it does not
   * delete the change record — matching real jj, where an "unreachable"
   * change stays resolvable by its change id (hidden, not gone) until
   * explicitly gc'd, and this package's own history-editing tests rely on
   * exactly that: rebasing onto a change created by a since-undone new()
   * must still work.
   *
   * "The state right after landingOp" is therefore exactly what the FIRST
   * operation after landingOp recorded as ITS "before" state, merged across
   * every operation between landingOp and the current head in case
   * different operations touched different changeIds (a single op's own
   * snapshot only covers what IT touched). Concretely, per field:
   *   - changeSnapshot: first (earliest / closest-to-landingOp) entry per
   *     changeId wins — later entries in the range reflect that changeId's
   *     state at a LATER point than we're restoring to.
   *   - stateBefore: first entry per store (bookmarks, tags, ...) wins, for
   *     the same reason (see describeStateChange()).
   *   - createdChanges: all of them; the caller hides them.
   *   - fileSnapshot / conflictsSnapshot: the first op in the range that
   *     recorded one, since whole-state snapshots aren't per-changeId and
   *     an op that didn't record one simply didn't change that state.
   *
   * This same helper backs undo() (landingOp = the parent of whatever's
   * being undone), redo() (landingOp = the operation a prior undo()
   * reverted), and operations.restore() (landingOp = the target operation
   * itself) — one reversal primitive, not three.
   *
   * @param {Array<any>} ops - Full chronological operation list (oplog.list())
   * @param {any} landingOp - The operation whose resulting state to recompute
   * @returns {Promise<{
   *   changeSnapshotToApply: Record<string, any>,
   *   fileSnapshot: Record<string, string>|undefined,
   *   untracked: string[], own: Record<string, any>,
   *   executables: string[]|undefined,
   *   touched: string[],
   *   legacyFiles: boolean,
   *   conflictsSnapshot: any,
   *   stateBefore: Record<string, any>,
   *   createdChanges: string[],
   * }>}
   */
  const computeGraphReversal = async (/** @type {any[]} */ ops, /** @type {any} */ landingOp) => {
    const landingIndex = ops.findIndex((op) => op.id === landingOp.id);

    /** @type {Record<string, any>} */
    const changeSnapshotToApply = {};
    /** @type {Record<string, string>|undefined} */
    let fileSnapshot;
    /** @type {string[]} */
    let untracked = [];
    /** @type {Record<string, any>} */
    let own = {};
    /** undefined for an operation that did not record it. @type {string[]|undefined} */
    let executables;
    /** Of those in contentBefore. @type {string[]} */
    const executablesBefore = [];
    /** Files that were created, or replaced, without being tracked. @type {Set<string>} */
    const touched = new Set();
    /** What was in them. @type {Record<string, string>} */
    const contentBefore = {};
    let legacyFiles = false;
    /** @type {any} */
    let conflictsSnapshot;
    /** @type {Record<string, any>} */
    const stateBefore = {};
    /** @type {string[]} */
    const createdChanges = [];

    for (let i = landingIndex + 1; i < ops.length; i++) {
      const op = ops[i];

      if (op.changeSnapshot) {
        for (const [changeId, snapshot] of Object.entries(op.changeSnapshot)) {
          if (!(changeId in changeSnapshotToApply)) {
            changeSnapshotToApply[changeId] =
              op.snapshotFormat === SNAPSHOT_FORMAT ? snapshot : markLegacySnapshot(snapshot);
          }
        }
      }

      for (const [key, before] of Object.entries(op.stateBefore || {})) {
        if (key === REMOTE_BOOKMARKS_KEY) {
          const first = (stateBefore[key] ??= Object.create(null));
          for (const [remote, names] of Object.entries(before)) {
            first[remote] = { ...names, ...first[remote] };
          }
        } else if (!(key in stateBefore)) stateBefore[key] = before;
      }
      createdChanges.push(...(op.createdChanges || []));

      // `!= null` (not `!== undefined`) on purpose: some operations record
      // an explicit `null` for "I ran, and I deliberately took no snapshot"
      // (e.g. describe() of a non-working-copy revision) — that's exactly
      // as uninformative as never having set the field, so keep scanning
      // rather than "finding" a null snapshot.
      if (fileSnapshot === undefined && op.view && op.view.fileSnapshot != null) {
        fileSnapshot = op.view.fileSnapshot;
        untracked = op.untracked || [];
        own = op.own || {};
        executables = op.executables;
        legacyFiles = op.snapshotFormat !== SNAPSHOT_FORMAT;
      }

      for (const name of [...(op.untracked || []), ...(op.created || [])]) {
        if (touched.has(name)) continue;
        touched.add(name);
        const entry = entryOf(op.view?.fileSnapshot, name);
        if (entry === undefined) continue;
        contentBefore[name] = entry;
        if (op.executables?.includes(name)) executablesBefore.push(name);
      }

      if (conflictsSnapshot === undefined && op.conflictsSnapshot != null) {
        conflictsSnapshot = op.conflictsSnapshot;
      }
    }

    // Not in the first snapshot, as nothing tracked them.
    if (fileSnapshot) {
      // One in a directory where there was a file then, or the other way round, came later.
      // What is on disk there now is recorded before it goes.
      const places = placeFinder(Object.keys(fileSnapshot), await foldOnDisk());
      const more = Object.entries(contentBefore).filter(
        ([name]) => entryOf(fileSnapshot, name) === undefined && places.take(name)
      );
      if (more.length > 0) {
        fileSnapshot = { ...fileSnapshot, ...Object.fromEntries(more) };
        const added = more.map(([name]) => name);
        untracked = [...untracked, ...added];
        executables &&= [
          ...executables,
          ...executablesBefore.filter((name) => added.includes(name)),
        ];
      }
    }

    // Issue #48 (R2): the loop above recovers "conflicts state right after
    // landingOp" from a LATER op's own "before" snapshot — but that only
    // exists if some later op also touched conflicts. When landingOp is
    // itself the last op to ever touch conflicts (routine for
    // conflicts.resolve()/merge()/converge()/moveChange() — nothing
    // naturally re-touches the ConflictModel afterward), the loop finds
    // nothing and this used to silently leave conflict state exactly as it
    // already happened to be, which is only correct by coincidence. Fall
    // back to landingOp's OWN recorded `conflictsSnapshotAfter` (the actual
    // result of the mutation IT performed), when present.
    if (conflictsSnapshot === undefined && landingOp.conflictsSnapshotAfter != null) {
      conflictsSnapshot = landingOp.conflictsSnapshotAfter;
    }

    return {
      changeSnapshotToApply,
      fileSnapshot,
      untracked,
      own,
      executables,
      touched: [...touched],
      legacyFiles,
      conflictsSnapshot,
      stateBefore,
      createdChanges,
    };
  };

  /**
   * Write change records back exactly as recorded.
   *
   * Bypasses the git-sync middleware (baseGraph, not the wrapped `graph`):
   * undo/redo/restore are pure reverts, and a record already carries the
   * change's ORIGINAL commitId from before the reverted operation(s) ran.
   * Going through graph.updateChange() would fire onUpdateChange ->
   * syncChangeToGit(), which mints a brand-new commit (and thus a new
   * commitId) from the CURRENT tree instead of restoring the one that was
   * actually there — see issue #37(c). Keys are graph keys, so a divergent
   * copy (see ChangeGraph.addDivergentCopy()) comes back too.
   *
   * @param {Record<string, any>} records
   * @returns {Promise<void>}
   */
  const putChanges = async (records) => {
    isReversal = true;
    if (Object.keys(records).length === 0) return;
    await graph.load();
    for (const [key, record] of Object.entries(records)) {
      const before = baseGraph.nodes.get(key)?.commitId;
      if (gitBackend && before !== record.commitId) replaced.set(before, record.changeId);
      restored.add(record.changeId);
      const change = structuredClone(record);
      if (change.legacySnapshot) await takeOutIgnored(change);
      separateFiles(change);
      baseGraph.nodes.set(key, change);
    }
    await baseGraph.save();
    await graph.load();
  };

  /**
   * Current records for the given graph keys (missing ones left out).
   *
   * @param {string[]} keys
   * @returns {Record<string, any>}
   */
  const pickChanges = (keys) =>
    Object.fromEntries(
      keys
        .filter((key) => baseGraph.nodes.has(key))
        .map((key) => [key, structuredClone(baseGraph.nodes.get(key))])
    );

  /**
   * Apply a reversal computed by computeGraphReversal() to the live graph,
   * bookmarks, tags and other recorded state, and conflict state. Does NOT touch
   * the files, which wait until the operation is recorded, nor the working-copy
   * pointer — callers set it
   * from the landing op's own `view` directly (it, unlike file/graph/conflict
   * content, is already correct as recorded, see computeGraphReversal's doc
   * comment).
   *
   * @param {Awaited<ReturnType<typeof computeGraphReversal>>} reversal
   * @returns {Promise<void>}
   */
  const applyGraphReversal = async (reversal) => {
    await putChanges(reversal.changeSnapshotToApply);
    const were = new Map(bookmarks.local);
    await applyState(reversal.stateBefore);
    await noteTakenBack(were);

    await conflicts.load();
    if (reversal.conflictsSnapshot !== undefined) {
      conflicts.conflicts = new Map(Object.entries(reversal.conflictsSnapshot.conflicts || {}));
      conflicts.fileConflicts = new Map(
        Object.entries(reversal.conflictsSnapshot.fileConflicts || {})
      );
      await conflicts.save();
    }
    // Else: no operation in the reverted range touched conflicts — leave
    // current conflict state alone. (Previously undo() unconditionally
    // cleared ALL conflicts whenever the op being undone hadn't recorded
    // its own conflictsSnapshot, which is nearly every non-merge() op —
    // undoing an unrelated describe() would silently wipe conflicts from
    // an earlier, unrelated merge(). Fixed as part of issue #29.)
  };

  /**
   * Compute the full current set of "head" changeIds — every non-abandoned
   * change with no non-abandoned child. Used to record an accurate
   * `view.heads` when an operation runs (issue #43).
   *
   * Before this helper existed, several oplog-recording call sites
   * (squash(), rebase()/moveChange(), abandon()) hand-wrote a single-
   * element or empty `heads` array covering only the changeId(s) that
   * specific call happened to touch. That silently dropped any OTHER
   * live head the operation didn't itself touch (e.g. a sibling branch
   * left untouched by an abandon()/squash() of a different branch — "two
   * sibling changes report only one head between them"), and squash() in
   * particular recorded the OLD destination changeId instead of the fresh
   * working-copy change it creates on top of it when squashing @ ("after
   * a squash [heads] points at the parent instead of the new tip").
   *
   * @returns {Promise<string[]>}
   */
  const computeCurrentHeads = async () => {
    await graph.load();
    const allChanges = await graph.getAllChanges();
    const nonAbandoned = allChanges.filter((/** @type {any} */ c) => !c.abandoned);
    const nonAbandonedIds = new Set(nonAbandoned.map((/** @type {any} */ c) => c.changeId));
    const heads = [];
    for (const change of nonAbandoned) {
      const children = graph.getChildren(change.changeId);
      const hasLiveChild = children.some((/** @type {string} */ id) => nonAbandonedIds.has(id));
      if (!hasLiveChild) heads.push(change.changeId);
    }
    return heads;
  };

  /**
   * @param {Iterable<string>} seeds - Change IDs
   * @returns {Set<string>} These and their ancestors
   */
  const withAncestors = (seeds) => {
    const seen = new Set();
    const stack = [...seeds];
    while (stack.length > 0) {
      const id = /** @type {string} */ (stack.pop());
      if (seen.has(id)) continue;
      seen.add(id);
      for (const parent of graph.getParents(id)) stack.push(parent);
    }
    return seen;
  };

  /**
   * @param {any[]} ops - All operations, the oldest first
   * @param {any} targetOp
   * @returns {Set<string>} The changes that the operations up to this one name, and those below
   */
  const knownAt = (ops, targetOp) => {
    const seeds = new Set();
    for (const op of ops.slice(0, ops.findIndex((o) => o.id === targetOp.id) + 1)) {
      const view = op.view || {};
      for (const id of view.heads || []) seeds.add(id);
      if (view.workingCopy) seeds.add(view.workingCopy);
      for (const id of Object.keys(op.changeSnapshot || {})) seeds.add(id);
      for (const id of op.createdChanges || []) seeds.add(id);
    }
    return withAncestors(seeds);
  };

  /**
   * Changes that `operations.restore(targetOp)` must hide (issue #56): every
   * change created after `targetOp` (i.e. not among the heads / working copy /
   * touched changes recorded up to targetOp, nor their ancestors) that is not
   * reachable from the restored working copy, bookmarks or tags. Hidden, not
   * deleted -- they reappear if a later operation makes them reachable again.
   * Previously hidden changes that targetOp's own view already hid stay hidden.
   *
   * @param {any[]} ops - Full operation list (chronological)
   * @param {any} targetOp
   * @returns {Promise<string[]>}
   */
  const computeRestoreHiddenChanges = async (ops, targetOp) => {
    await graph.load();
    const known = knownAt(ops, targetOp);

    const roots = new Set([workingCopy.getCurrentChangeId()]);
    await bookmarks.load();
    for (const { changeId, commitId } of await bookmarks.list()) if (!commitId) roots.add(changeId);
    for (const tag of await tags.list()) roots.add(tag.changeId);
    const reachable = withAncestors(roots);

    const hidden = new Set(
      ((targetOp.view && targetOp.view.hiddenChanges) || []).filter(
        (/** @type {string} */ id) => !reachable.has(id)
      )
    );
    for (const change of graph.getAll()) {
      if (!known.has(change.changeId) && !reachable.has(change.changeId)) {
        hidden.add(change.changeId);
      }
    }
    return [...hidden];
  };

  /**
   * The parents of a change, for changes that are to go onto them. Only the newest commit
   * of a Git branch is a change of its own; the commits below it become changes here, so
   * that the branch keeps its history (issue #125).
   *
   * @param {any} change
   * @returns {Promise<string[]>}
   */
  const parentsOf = async (change) => {
    if (change.parents?.length > 0) return change.parents;
    /** @type {string[]} */
    const parents = [];
    for (const commitId of change.importedParents || []) {
      let parent = /** @type {any} */ (await graph.findChangeByCommitId(commitId));
      // A shallow clone does not have it.
      if (!parent && !(await commitFiles.isThere(commitId))) continue;
      if (!parent) await graph.addChange((parent = await readGitCommit(commitId)));
      parents.push(...(parent.abandoned ? await parentsOf(parent) : [parent.changeId]));
    }
    return [...new Set(parents)];
  };

  /**
   * Re-parent every child of `changeId` onto `newParents` instead — used
   * when a change is being elided from the graph (abandon(), issue #30;
   * converge(), issue #32) so its children don't end up pointing at
   * something no longer meant to be there. Mutates `changeSnapshot` in
   * place, adding each touched child's PRE-reparent record so the caller's
   * own oplog entry lets undo()/redo()/operations.restore() reverse this
   * too (the same mechanism the caller already uses for the elided
   * change's own snapshot).
   *
   * @param {string} changeId - The change being elided
   * @param {string[]} newParents - What its children should point at instead
   * @param {Record<string, any>} changeSnapshot - Accumulator to add each touched child's pre-state to
   * @param {boolean} [isReplayed] - The children get the files of all these parents next
   * @returns {Promise<void>}
   */
  const reparentChildrenOnto = async (changeId, newParents, changeSnapshot, isReplayed) => {
    const childIds = graph.getChildren(changeId);
    const gone = await graph.getChange(changeId);
    const isWhole = isReplayed || gone.isMerged || !(gone.parents?.length > 1);
    for (const childId of childIds) {
      const child = await graph.getChange(childId);
      if (!child) continue;
      changeSnapshot[childId] = structuredClone(child);
      const reparented = child.parents.flatMap((/** @type {string} */ p) =>
        p === changeId ? newParents : [p]
      );
      // De-dupe (e.g. the child could already have one of the new parents
      // as another of its own parents) while preserving first-seen order.
      const wasWhole = child.isMerged || child.parents.length < 2;
      child.parents = [...new Set(reparented)];
      if (child.parents.length > 1 && isWhole && wasWhole) child.isMerged = true;
      await graph.updateChange(child);
    }
  };

  // NOTE (issue #43(5), punted — see PR description): an earlier version of
  // this file added a `rebaseDescendantsOntoUpdatedParent()` helper, called
  // from edit(), to propagate an edited ancestor's content onto descendants
  // automatically. It was reverted: it directly conflicts with absorb()'s
  // job (folding a working-copy edit back into an ancestor it actually
  // belongs to) — with the auto-rebase in place, edit()+write()+edit()-away
  // already changes the descendant before absorb() ever runs, so absorb()
  // finds nothing left to do (see tests/integration/absorb.test.js
  // "should work after edit()", which regressed against this). Fixing
  // #43(5) properly needs to account for that interaction rather than
  // duplicate it; left for a follow-up.

  const isUndoOrRedo = (/** @type {any} */ op) => ['undo', 'redo'].includes(op.eventType);

  /**
   * Determine which operation a fresh undo() call should revert, matching
   * real jj's progressive-undo semantics (`jj-undo(1)`: "If used once after
   * a normal operation, this will undo that last operation by restoring its
   * parent. If jj undo is used repeatedly, it will restore increasingly
   * older operations, going further back into the past.").
   *
   * The raw op-log parent chain can't answer this directly once undo/redo
   * bookkeeping operations are mixed into the log: an 'undo' operation's
   * own parent is the operation it just undid, so naively targeting
   * `ops[ops.length - 1]` on a SECOND undo() would undo the undo (toggle
   * back to the future) instead of stepping one further step into the past
   * — this was issue #29's "undo() twice only undoes the undo" bug.
   *
   * @param {Array<any>} ops - Full chronological operation list
   * @returns {any} The operation object undo() should revert
   */
  const resolveUndoTarget = (ops) => {
    const head = ops[ops.length - 1];
    const findOp = (/** @type {any} */ id) => ops.find((op) => op.id === id);

    if (head.eventType === 'undo') {
      // We're stepping further into the past: what should be undone now is
      // the operation right BEFORE the one `head` already undid — not
      // head's own parent, which IS the operation head undid (targeting it
      // again would just toggle back to the present).
      const previouslyUndone = head.targetOpId && findOp(head.targetOpId);
      const stepBack = previouslyUndone && findOp(previouslyUndone.parents[0]);
      return stepBack || previouslyUndone || head;
    }

    if (head.eventType === 'redo') {
      // A redo re-established some earlier operation as current; a fresh
      // undo right after it should behave exactly as if that operation
      // were freshly current and had never been touched by undo/redo at
      // all — i.e. undo it again (real jj: redo "moves in the direction of
      // the future"; undoing right after simply resumes stepping back).
      const redoneUndo = head.redoOf && findOp(head.redoOf);
      const target = redoneUndo && redoneUndo.targetOpId && findOp(redoneUndo.targetOpId);
      return target || head;
    }

    return head;
  };

  /**
   * Throw unless undo() can revert `op`. It must never report success for an
   * operation it leaves in place (issue #71).
   *
   * @param {any} op
   * @param {any} landingOp - The operation before it
   */
  const assertUndoable = (op, landingOp) => {
    const refuse = (/** @type {string} */ reason) => {
      throw new JJError('CANNOT_UNDO', `Cannot undo "${op.description}": ${reason}`, {
        operation: op.id,
        suggestion: landingOp
          ? `operations.restore({ operation: '${landingOp.id}' }) goes back to the operation before it and leaves in place what cannot be undone`
          : 'There is no earlier state to go back to',
      });
    };

    if (!landingOp) refuse('it is the first operation');
    if (op.irreversible) refuse(op.irreversible);

    // Written by 1.15.0 or earlier. Those versions recorded nothing about the
    // previous state for a number of operations, bookmarks and tags included.
    const recordsPreviousState =
      op.stateBefore ||
      op.eventType === 'undo' ||
      op.eventType === 'redo' ||
      Object.keys(op.changeSnapshot || {}).length > 0 ||
      op.conflictsSnapshot != null ||
      (op.view && op.view.fileSnapshot != null);
    if (!recordsPreviousState) {
      refuse('the version that recorded it did not save what it changed');
    }
  };

  /**
   * Track what is new on disk, if `autoSnapshot` is on, without recording it.
   *
   * @returns {Promise<{added: string[], modified: string[], deleted: string[]} | null>}
   */
  const trackWorkingCopy = async () => {
    if (!autoSnapshot) return null;
    try {
      await workingCopy.load();
    } catch {
      return null; // repo not initialized yet
    }
    try {
      await graph.load();
      await findSubmodules();
      return await workingCopy.snapshot();
    } catch {
      return null; // best-effort; don't let snapshotting break the operation
    }
  };

  /**
   * Automatic working-copy snapshot (v1.6).
   *
   * Walks the working directory on disk and reconciles tracked file state so
   * that files created/modified/deleted outside of jj.write() are reflected in
   * status/describe/diff/file.* . No-op when autoSnapshot is disabled or the
   * working copy isn't initialized yet. Best-effort: never throws.
   *
   * @returns {Promise<{added: string[], modified: string[], deleted: string[]} | null>}
   */
  const autoSnapshotWorkingCopy = async () => {
    const result = await trackWorkingCopy();

    // If the disk changed, refresh the working-copy change's content snapshot so
    // read()/file.list()/file.search()/diff() reflect out-of-band edits.
    if (result && (result.added.length || result.modified.length || result.deleted.length)) {
      try {
        await graph.load();
        // Recording makes a commit. The next operation says so, or records it.
        await gitBackend?.checkSparseCheckout?.();
        if (await findForeignHead()) return result;
        const wcId = workingCopy.getCurrentChangeId();
        const change = await graph.getChange(wcId);
        if (change) {
          // Issue #48 (R3 / "silent re-snapshot"): this used to mutate the
          // graph (and rebase descendants) with no operation recorded at
          // all — the comment above even called it out as reconciling
          // state "silently". That meant an out-of-band disk edit picked
          // up here was gone for good the moment a later undo()/redo()/
          // operations.restore() landed anywhere: there was no op in the
          // log capturing the transition, so nothing could reverse it, and
          // — since this is exactly what status()/describe()/read()/etc.
          // trigger on every call — it fired again on the very next such
          // call with no drift left to detect, making a real, one-time
          // content change look like it had simply never happened. Same
          // treatment as the explicit snapshot() API now gets: capture the
          // "before" state and record a real operation, so this is exactly
          // as reversible as calling jj.snapshot() by hand.
          /** @type {Record<string, any>} */
          const changeSnapshot = { [wcId]: structuredClone(change) };
          const newFileSnapshot = await snapshotFilesystem();
          await recordFiles(change, newFileSnapshot);
          await graph.updateChange(change);

          // Issue #45: if the working-copy change isn't a leaf (e.g. we
          // edit()'d into an older change earlier in the session), its
          // descendants' fileSnapshot still reflects the OLD content and
          // needs to be rebased onto the content just committed above —
          // matching real jj's automatic rebase-on-edit. edit() itself is a
          // pure checkout and never mutates content, so this is the actual
          // moment content changes and the right place to propagate. `jj`
          // (not `this`) is used here because this function is a plain
          // closure, not a method of the `jj` object — but `jj` is a const
          // in the same enclosing scope and this function only ever runs
          // after `jj` is fully constructed, so the self-reference is safe
          // (same pattern used elsewhere in this file, e.g. `jj.new(...)`).
          // Issue #48 (R1): `changeSnapshot` gets a rebased descendant's
          // pre-rebase state too.
          await carryUp(wcId, changeSnapshot);

          await oplog.recordOperation({
            timestamp: new Date().toISOString(),
            user: await getUserOplogInfo(),
            description: 'auto-snapshot working copy',
            parents: [],
            changeSnapshot,
            view: {
              bookmarks: {},
              remoteBookmarks: {},
              heads: await computeCurrentHeads(),
              workingCopy: wcId,
              fileSnapshot: newFileSnapshot,
            },
          });
        }
      } catch (error) {
        // Best-effort content refresh; tracking state is already updated. But the
        // command must not go on to change files whose content is recorded nowhere.
        if (error.code === STORE_WRITE_FAILED) throw error;
      }
    }

    return result;
  };

  /**
   * Record what is on disk in the working-copy change, as an operation of its own. For
   * operations that replace files: what no change has would be gone. autoSnapshotWorkingCopy()
   * is not enough, because it does not see what write() wrote. With `autoSnapshot: false`,
   * files that nothing tracks are left alone, on disk too.
   *
   * @param {Record<string, any>} [within] - The operation that this is part of records it.
   *   Gets the changes as they were
   * @returns {Promise<Record<string, string>>} The files
   */
  const recordWorkingCopy = async (within) => {
    const readFiles = () =>
      snapshotFilesystem({
        onUnreadable: (filePath, error) => {
          if (!/^ENOENT/.test(error.message)) throw snapshotFailed(filePath, error);
        },
      });
    await readFiles(); // it can fail, and nothing may be changed then
    await (within ? trackWorkingCopy() : autoSnapshotWorkingCopy());
    const files = await readFiles();
    const changeId = workingCopy.getCurrentChangeId();
    const change = await graph.getChange(changeId);
    if (!change) return files;
    const recorded = await filesOf(change);
    const { fileSnapshot: now } = await contentWith(change, files);
    const names = Object.keys({ ...now, ...recorded });
    if (names.every((name) => entryOf(now, name) === entryOf(recorded, name))) return files;

    const changeSnapshot = within || {};
    changeSnapshot[changeId] = structuredClone(change);
    await recordFiles(change, files);
    await graph.updateChange(change);
    await rebaseChangesAbove(changeSnapshot, [changeId]);
    if (within) return files;
    await oplog.recordOperation({
      timestamp: new Date().toISOString(),
      user: await getUserOplogInfo(),
      description: 'snapshot working copy',
      parents: [],
      changeSnapshot,
      view: {
        bookmarks: {},
        remoteBookmarks: {},
        heads: await computeCurrentHeads(),
        workingCopy: changeId,
        fileSnapshot: files,
      },
    });
    return files;
  };

  /**
   * @param {string} filePath
   * @param {any} error
   * @returns {JJError}
   */
  const snapshotFailed = (filePath, error) =>
    new JJError('SNAPSHOT_FILE_FAILED', `Could not snapshot file ${filePath}: ${error.message}`, {
      filePath,
      originalError: error.message,
      suggestion: 'File may be deleted or inaccessible',
    });

  /**
   * @param {string[]} patterns
   * @param {string} description - Of the operation
   * @returns {Promise<{ patterns: string[], notRestored?: string[] }>}
   */
  const changeSparsePatterns = async (patterns, description) => {
    await graph.load();
    await workingCopy.load();
    // Record the files first: those that get outside are not looked at any more.
    const fileSnapshot = await recordWorkingCopy();
    const changeId = workingCopy.getCurrentChangeId();

    await applySparsePatterns(patterns);
    await oplog.recordOperation({
      timestamp: new Date().toISOString(),
      user: await getUserOplogInfo(),
      description,
      parents: [],
      view: {
        bookmarks: {},
        remoteBookmarks: {},
        heads: [],
        workingCopy: changeId,
        fileSnapshot,
      },
    });
    const change = await graph.getChange(changeId);
    const kept = change
      ? await syncWorkingCopyFiles(
          await filesOf(change),
          change.legacySnapshot,
          {},
          await commitFiles.executables(change)
        )
      : [];
    kept.push(...(await deleteOutside([await checkedOutFiles()])));
    await warnKept(kept);
    return { patterns, ...reportKept(kept) };
  };

  /**
   * Helper to dispatch events with async listener support and error handling
   * Store listener errors in detail so we can check them after dispatch
   * @param {any} eventTarget
   * @param {string} eventName
   * @param {any} detail
   * @param {{ cancelable?: boolean }} [options]
   * @returns {Promise<any>}
   */
  const dispatchEventAsync = async (eventTarget, eventName, detail, options = {}) => {
    // Extend detail to track errors from listeners
    const enhancedDetail = {
      ...detail,
      __listenerError: null,
    };

    const event = new CustomEvent(eventName, {
      detail: enhancedDetail,
      cancelable: options.cancelable !== false, // Default to cancelable
    });

    // EventTarget swallows errors from listeners, so we need to wrap the original listeners
    // to catch errors. We'll use a temporary error-catching wrapper.
    const originalDispatch = eventTarget.dispatchEvent.bind(eventTarget);

    // Dispatch event - EventTarget will call all listeners synchronously
    const notCancelled = originalDispatch(event);

    // Check if a listener stored an error
    if (enhancedDetail.__listenerError) {
      throw enhancedDetail.__listenerError;
    }

    // Check if event was prevented (only relevant for cancelable events)
    if (!notCancelled && options.cancelable !== false) {
      throw new JJError('EVENT_CANCELLED', `Operation cancelled by ${eventName} event listener`, {
        eventName,
        detail,
      });
    }

    return event;
  };

  /** Changes that got a new commit since the last recorded operation. */
  const recommitted = new Set();
  /** Commits that those had before, and the change each was of. */
  const replaced = new Map();

  /** Changes whose records were put back, with commits that may be gone by now. */
  const restored = new Set();

  /** Changes that ensureCommit() is at: an older version could put a change on itself. */
  const ensuring = new Set();

  /**
   * Make the commit of a change again when Git has deleted it, or when it has none because a
   * command stopped before it made it, and those it needs. Nothing may name a commit that is
   * not there.
   *
   * @param {string} changeId
   * @returns {Promise<void>}
   */
  const ensureCommit = async (changeId) => {
    const change = baseGraph.nodes.get(changeId);
    if (!gitBackend?.writeTree || !change || ensuring.has(changeId)) return;
    if (isCommitId(change.commitId) && (await commitFiles.isThere(change.commitId))) return;
    ensuring.add(changeId);
    try {
      await commitChange(change);
      await baseGraph.updateChange(change);
    } finally {
      ensuring.delete(changeId);
    }
  };

  /** @param {any} change @returns {string[]} The parents its commit has to have */
  const commitParents = (change) =>
    change.parents.length > 0
      ? change.parents
          .map((/** @type {string} */ id) => baseGraph.nodes.get(id)?.commitId)
          .filter(isCommitId)
      : // A change imported from Git has its history in the commit only.
        change.importedParents || [];

  /**
   * Make the Git commit of a change, from the content of the change.
   *
   * @param {any} change
   * @param {string} [tree] - Its tree, when that is known already
   * @returns {Promise<void>}
   */
  const commitChange = async (change, tree) => {
    await takeMessage(change);
    for (const id of change.parents) await ensureCommit(id);
    /** @type {string[]} */
    let uncertain = [];
    if (!tree && gitBackend.writeTree) {
      const plan = await commitFiles.plan(change);
      uncertain = plan.uncertain;
      tree = await gitBackend.writeTree(plan.files);
    } else if (!tree) {
      // A custom backend that can only commit what is on disk.
      await gitBackend.stageAll?.();
    }

    let parents = commitParents(change);
    const person = (/** @type {any} */ { name, email, timestamp, timezoneOffset }) => ({
      name,
      email,
      timestamp: new Date(timestamp).getTime(),
      timezoneOffset,
    });
    // One that says the same already stays: it may be pushed, signed, or made by Git.
    const isSame = tree && (await commitFiles.isCommitOf(change, tree, parents));
    if (!isSame && change.parents.length === 0 && parents.length > 0) {
      // Git takes a commit of a shallow clone without parents, but not a new one that names
      // some it does not have. `git commit --amend` leaves them out too.
      const isThere = await Promise.all(parents.map((oid) => commitFiles.isThere(oid)));
      parents = parents.filter((_, index) => isThere[index]);
      change.importedParents = parents;
    }
    const commitId = isSame
      ? change.commitId
      : await gitBackend.createCommit({
          message: change.description,
          author: person(change.author),
          committer: person(change.committer),
          parents,
          ...(tree && { tree }),
        });

    if (change.commitId !== commitId) replaced.set(change.commitId, change.changeId);
    change.commitId = commitId;
    change.gitParents = parents;
    delete change.gitTree;
    delete change.commitIsOld;
    if (uncertain.length === 0 && tree) change.gitTree = tree;
    recommitted.add(change.changeId);
    if (uncertain.length > 0) {
      console.warn(
        `The Git commit of change ${change.changeId.slice(0, 8)} may not have the right content of ${uncertain.join(', ')}: the version of isomorphic-jj that recorded the change did not save it. Check these files before you push`
      );
    }
  };

  // Helper to sync a JJ change to a Git commit
  // In JJ, every change has a corresponding Git commit
  /** @param {any} change */
  const syncChangeToGit = async (change) => {
    if (!gitBackend || !gitBackend.createCommit) {
      return; // No Git backend, skip
    }

    await gitBackend.checkIndex?.();
    try {
      await commitChange(change);
      // Bypass middleware to avoid infinite loop
      await baseGraph.updateChange(change);
    } catch (error) {
      if (change.gitTree) {
        // The commit it still has is not the one of its content.
        delete change.gitTree;
        await baseGraph.updateChange(change);
      }
      // Throw error - Git sync failures should not be silent
      throw new JJError(
        'GIT_SYNC_FAILED',
        `Failed to sync change ${change.changeId.slice(0, 8)} to Git: ${error.message}`,
        {
          changeId: change.changeId,
          originalError: error.message,
          ...(error.context?.files && { files: error.context.files }),
          suggestion: 'Check Git backend configuration and repository state',
        }
      );
    }
  };

  /**
   * @param {string} commitId
   * @param {object} [cache] - As for CommitFiles.read()
   * @returns {Promise<any>} A change for a commit that was made with Git
   */
  const readGitCommit = async (commitId, cache) => ({
    // With its history, log() has shown it already.
    changeId: history ? history.changeIdOf(commitId) : generateChangeId(),
    commitId,
    parents: [],
    tree: commitId,
    ...(await readMessage(commitId, cache)),
    ...(await commitFiles.read(commitId, cache)),
  });

  /**
   * @param {string} commitId
   * @param {object} [cache] - Of isomorphic-git
   * @returns {Promise<any>} The description, the author and the dates of a commit
   */
  const readMessage = async (commitId, cache = {}) => {
    const { default: isomorphicGit } = await import('isomorphic-git');
    const { commit } = await isomorphicGit.readCommit({
      fs: forGit(fs),
      dir,
      cache,
      oid: commitId,
    });
    const signature = (/** @type {any} */ { name, email, timestamp, timezoneOffset }) => ({
      name,
      email,
      timestamp: new Date(timestamp * 1000).toISOString(),
      ...(timezoneOffset && { timezoneOffset }),
    });
    return {
      author: signature(commit.author),
      committer: signature(commit.committer),
      description: commit.message.trimEnd(),
      timestamp: signature(commit.committer).timestamp,
    };
  };

  /**
   * Up to 2.2.0, git.import() put a text of its own and the configured user in the place of
   * the message and the author. They are still in the commit, until it is made again.
   *
   * @param {any} change - Is changed, not saved
   * @returns {Promise<boolean>} Whether it was
   */
  const takeMessage = async (change) => {
    const isImported =
      /^Imported from Git ref refs\/heads\/\S+$/.test(change.description) &&
      isCommitId(change.commitId) &&
      change.importedCommit === change.commitId;
    if (!isImported || !(await commitFiles.isThere(change.commitId))) return false;
    Object.assign(change, await readMessage(change.commitId));
    return true;
  };

  /**
   * Throw when the commit that git.init() would start from is not in the Git repository, for
   * example after a copy without all objects. Nothing has been made then.
   */
  const assertHeadIsThere = async () => {
    if (!gitBackend.readCommitFiles || !gitBackend.hasObject) return;
    if (!(await contents.lstat(path.join(dir, '.git')).catch(() => null))) return;
    const commitId = await gitBackend.readRef('HEAD').catch(() => null);
    if (!commitId || (await gitBackend.hasObject(commitId))) return;
    throw new JJError(
      'GIT_OBJECT_MISSING',
      `The commit ${commitId}, which HEAD is at, is missing`,
      {
        dir,
        commitId,
        suggestion: 'Run "git fsck" to see what else is missing, or use a fresh clone',
      }
    );
  };

  /** init() has a repository now. It is all there with its first operation. */
  const finishInit = async () => {
    // One that stays says nothing: the operation log is not empty any more.
    await fs.promises.unlink(path.join(dir, '.jj', UNFINISHED_PATH)).catch(() => {});
  };

  /**
   * init() starts with an empty graph, so running it again would drop every change.
   * Only one that stopped halfway can run again: it has recorded no operation yet.
   */
  const assertNotInitialized = async () => {
    // Not `storage`, which remembers what it has read.
    const read = (/** @type {string} */ name) =>
      storage.text(name).then(String, (/** @type {any} */ error) => {
        if (isBusy(error)) throw storage.readFailed(name, error);
        return null;
      });
    const has = (/** @type {string} */ name) => {
      const file = path.join(dir, '.jj', name);
      const look = async () => {
        if (await contents.lstat(file)) return true;
        throw Object.assign(new Error(`ENOENT: ${name}`), { code: 'ENOENT' });
      };
      return settled(fs, file, look).catch((error) => {
        if (error.code === 'ENOENT') return false;
        throw storage.readFailed(name, error);
      });
    };

    const metadata = await contents.lstat(path.join(dir, '.jj'));
    if (!metadata) return;
    const madeByJj = () =>
      new JJError('ALREADY_INITIALIZED', `There is a repository made by jj in ${dir}`, {
        dir,
        suggestion:
          'isomorphic-jj cannot open it, and jj could not open it either after init(). ' +
          'Use a clone made with git',
      });
    if (metadata.isFile?.()) {
      const workspace = await has('repo').then(
        () => null,
        (error) => error
      );
      if (workspace?.code === 'NOT_MAIN_WORKSPACE') {
        throw new JJError('ALREADY_INITIALIZED', workspace.message, { dir, ...workspace.context });
      }
    } else {
      // In a second workspace of jj, a file leads to the repository.
      if ((await contents.lstat(path.join(dir, '.jj/repo')))?.isFile?.()) throw madeByJj();
      if (!(await has('repo/store/graph.json'))) {
        // The changes can still be found in the log.
        if ((await read('repo/op_log/oplog.jsonl'))?.trim()) {
          throw new JJError('ALREADY_INITIALIZED', `The repository in ${dir} is damaged`, {
            dir,
            suggestion:
              'Its graph.json is missing, and the operation log is there. Put .jj back from a ' +
              'backup, or move .jj away and run init() again: that keeps your files and the Git ' +
              'commits, but not the operation log',
          });
        }
        // A git.init() that stopped halfway makes op_log before the other directories.
        const heads = path.join(dir, '.jj/repo/op_heads/heads');
        if (await has('repo/op_log')) return;
        const list = (/** @type {string} */ name) =>
          fs.promises.readdir(name).catch(() => /** @type {string[]} */ ([]));
        if ((await list(heads)).length === 0) return;
        // git.clone() of 2.0.0 and earlier made this much and no more. jj always has more in
        // `index`, and an operation of its own as soon as it does anything there.
        const index = await list(path.join(dir, '.jj/repo/index'));
        const operations = await list(path.join(dir, '.jj/repo/op_store/operations'));
        const isUsed = await has('repo/workspace_store'); // Only jj makes it
        if (index.join() === 'type' && operations.length === 1 && !isUsed) return;
        throw madeByJj();
      }
      const isStarted = await has(UNFINISHED_PATH);
      const hasState = await has(`working_copy/${workingCopy.workspaceId}/state.json`);
      if (isStarted || !hasState) {
        const operations = await read('repo/op_log/oplog.jsonl');
        let count = Infinity;
        try {
          count = Object.keys(
            JSON.parse((await read('repo/store/graph.json')) || '').changes
          ).length;
        } catch {
          // Damaged. Nobody can tell what was in it.
        }
        // init() itself makes one change, and one for the commit it finds.
        if (!operations?.trim() && count <= 2) return;
        // It was killed when everything else was done.
        if (isStarted && hasState && operations?.trim()) await finishInit();
      }
      if (!hasState) {
        throw new JJError('ALREADY_INITIALIZED', `The repository in ${dir} is damaged`, {
          dir,
          suggestion:
            'Its state.json is missing. Put .jj back from a backup, or move .jj away and run ' +
            'init() again: that keeps your files and the Git commits, but not the operation log',
        });
      }
    }
    throw new JJError('ALREADY_INITIALIZED', `There is a repository in ${dir} already`, {
      dir,
      suggestion: 'Use it as it is: createJJ() is enough to open a repository',
    });
  };

  /**
   * The commit that HEAD was moved to here last, and the newest one that Git made below it.
   * Not through `storage`, which remembers what it read: another process may have moved
   * HEAD. Without a file, no version that writes it has moved HEAD yet.
   *
   * `exported` is where git.export() moved it since, and `indexAt` the commit that the Git index
   * was made for.
   *
   * @returns {Promise<{ commit: string|null, gitCommit?: string, exported?: string, indexAt?: string }|null>}
   */
  const readHeadMark = () =>
    storage
      .text(GIT_HEAD_PATH)
      .then((/** @type {any} */ text) => JSON.parse(String(text)))
      .catch((/** @type {any} */ error) => {
        if (isBusy(error)) throw storage.readFailed(GIT_HEAD_PATH, error);
        return null;
      });

  /** @param {any} change @returns {boolean} Whether it still has the commit it was imported with */
  const isImported = (change) => change?.commitId && change.importedCommit === change.commitId;

  /**
   * @param {any} change
   * @param {string} commitId
   * @returns {Promise<boolean>} Whether a new commit of the change keeps that one
   */
  const isOnTopOf = async (change, commitId) => {
    // Also when it is that commit, or was before it was edited here.
    if (change.commitId === commitId || change.importedCommit === commitId) return true;
    for (const parent of commitParents(change)) {
      if (parent === commitId || (await gitBackend.descendsFrom(parent, commitId))) return true;
    }
    return false;
  };

  /** @param {string} commitId */
  const warnLeft = (commitId) => {
    const short = commitId.slice(0, 7);
    console.warn(
      `The working copy is not on top of commit ${short} any more, which Git made. The Git ` +
        `branch goes where the working copy is. To keep a branch there: git branch <name> ${short}`
    );
  };

  /**
   * Whether a change had the commit earlier, for example after `git reset` to it. Then
   * git.import() can have imported it again.
   *
   * @param {string} commitId
   * @returns {Promise<boolean>}
   */
  const wasMadeHere = async (commitId) =>
    (await oplog.list()).some((/** @type {any} */ operation) =>
      Object.values(operation.changeSnapshot || {}).some(
        (earlier) => earlier?.commitId === commitId && !isImported(earlier)
      )
    );

  /**
   * @param {string} changeId
   * @param {string} commitId
   * @returns {Promise<boolean>} Whether the change had the commit before it got another one
   */
  const hadCommit = async (changeId, commitId) =>
    (await oplog.list()).some(
      (/** @type {any} */ { changeSnapshot }) => changeSnapshot?.[changeId]?.commitId === commitId
    );

  /**
   * The commit on the branch of HEAD that Git made, and that a new commit of the working
   * copy would leave behind: moving the branch there would take it off the branch.
   *
   * @param {Set<string>} [before] - Commits that were in the graph until now
   * @returns {Promise<string|null>} The commit
   */
  const findForeignHead = async (before) => {
    if (!gitBackend?.descendsFrom) return null;
    const head = await gitBackend.readRef('HEAD');
    const mark = head && (await readHeadMark());
    if (!mark) return null;
    const changes = [...baseGraph.nodes.values()];
    let found = head;
    if (mark.commit === head) {
      // Gone when its change was edited since.
      if (!changes.some((change) => change.commitId === mark.gitCommit)) return null;
      found = mark.gitCommit;
    } else {
      if (before?.has(head)) return null;
      const known = changes.filter((change) => change.commitId === head);
      if (known.some((change) => !isImported(change))) return null;
    }

    const change = baseGraph.nodes.get(workingCopy.state?.changeId);
    if (!change || (await isOnTopOf(change, found))) return null;
    if (found !== head) return found;
    return (await wasMadeHere(head)) ? null : head;
  };

  /**
   * @param {string[]} [onto] - Changes that the operation puts the working copy on
   * @returns {Promise<void>}
   */
  const assertNoForeignHead = async (onto = []) => {
    await gitBackend?.checkSparseCheckout?.();
    try {
      await graph.load();
      await workingCopy.load();
    } catch {
      return; // The operation itself says what is wrong.
    }
    const commitId = await findForeignHead();
    if (!commitId) return;
    for (const id of onto) {
      const parent = baseGraph.nodes.get(id);
      if (parent && (await isOnTopOf(parent, commitId))) return;
    }
    const steps =
      'First call git.import(), then new({ parents: [changeId] }) with the change that has ' +
      `commitId ${commitId}`;
    throw new JJError(
      'GIT_HEAD_MOVED',
      `Commit ${commitId.slice(0, 7)}, which Git made, belongs to the Git branch, and the ` +
        'working copy is not on top of it. The next commit would take it off the branch, so ' +
        `nothing was changed. ${steps}`,
      { commitId, suggestion: steps }
    );
  };

  /**
   * For `followHead`: the commit that Git has moved HEAD to since the last operation, also
   * when that is one that was made here, for example after `git switch` or `git reset`.
   *
   * @returns {Promise<string|null>}
   */
  const findMovedHead = async () => {
    const foreign = await findForeignHead();
    if (foreign) return foreign;
    const head = await gitBackend.readRef('HEAD');
    const mark = head && (await readHeadMark());
    if (!mark || [mark.commit, mark.exported].includes(head)) return null;
    const change = baseGraph.nodes.get(workingCopy.state?.changeId);
    if (!change || change.commitId === head) return null;
    // Before a new change has a commit of its own, HEAD is at the one below it.
    const isBelow = !isCommitId(change.commitId) && commitParents(change)[0] === head;
    return isBelow ? null : head;
  };

  /**
   * As `jj` does before every command: when Git has moved HEAD, import what is new, and put a
   * new change on top of that commit. Nothing on disk changes, as Git has put the files there.
   * What differs from the commit is in the new change, and not in the one that was checked out.
   *
   * @returns {Promise<void>}
   */
  const followHead = async () => {
    if (!gitBackend?.descendsFrom || !gitBackend.readCommitFiles) return;
    try {
      await graph.load();
      await workingCopy.load();
      await gitBackend.checkSparseCheckout?.();
    } catch {
      return; // The method itself says what is wrong.
    }
    if (!(await findMovedHead())) return;
    await jj.git.import();
    const commitId = await findMovedHead();
    if (!commitId) return;
    await userConfig.load();
    await conflicts.load();

    let parent = /** @type {any} */ (await graph.findChangeByCommitId(commitId));
    if (!parent) {
      parent = await readGitCommit(commitId);
      await baseGraph.addChange(parent);
    } else if (parent.abandoned) {
      parent.abandoned = false;
      await baseGraph.updateChange(parent);
    }
    const whole = await filesOf(parent);
    // What can be on disk: not what is outside the sparse patterns.
    const { files } = checkPaths(whole);

    // undo() leaves all of these on disk.
    await trackWorkingCopy();
    const fileSnapshot = await snapshotFilesystem({ also: files });

    // An ignored file that nothing tracked is the user's own, unless it is what the commit has.
    const tracked = await workingCopy.listFiles();
    const known = new Set(tracked);
    /** @type {Record<string, string|null>} */
    const own = {};
    const isOther = async (/** @type {string} */ name) => {
      const captured = await contents.capture(name, { like: entryOf(files, name) });
      return captured !== null && captured?.entry !== entryOf(files, name);
    };
    const untracked = Object.keys(files).filter((name) => !known.has(name));
    for (const name of [...Object.keys(workingCopy.own), ...(await ignoredOnDisk(untracked))]) {
      if (await isOther(name)) own[name] = entryOf(files, name) ?? null;
    }

    const left = await graph.getChange(workingCopy.getCurrentChangeId());
    const changeId = generateChangeId();
    const { name, email } = /** @type {any} */ (userConfig.getUser());
    const timestamp = new Date().toISOString();
    const change = {
      changeId,
      commitId: '0000000000000000000000000000000000000000',
      parents: [parent.changeId],
      tree: '0000000000000000000000000000000000000000',
      author: { name, email, timestamp },
      committer: { name, email, timestamp },
      description: '(no description)',
      timestamp,
      fileSnapshot: { ...whole },
      executables: await commitFiles.executables(parent),
      ...(parent.outsideSparse && { outsideSparse: { ...parent.outsideSparse } }),
      autoCreated: true,
    };
    // Not through `graph`: that makes a commit and moves the branch to it. As after
    // git.init(), the next command that records the change does.
    await baseGraph.addChange(change);
    const others = tracked.filter((name) => entryOf(files, name) === undefined);
    await workingCopy.untrackFiles([...(await ignoredOnDisk(others)), ...Object.keys(own)]);
    await workingCopy.setOwn(own);
    await workingCopy.expectFiles(Object.keys(files).filter((name) => !workingCopy.isOwn(name)));
    // Last: when this stops before it, the next command does all of it again.
    await workingCopy.setCurrentChange(changeId);
    await trackWorkingCopy();
    await recordFiles(change, await snapshotFilesystem());
    await baseGraph.updateChange(change);
    if (left && (await isUnused(left))) {
      left.abandoned = true;
      await baseGraph.updateChange(left);
    }

    const hidden = (await oplog.list()).at(-1)?.view?.hiddenChanges || [];
    await oplog.recordOperation({
      timestamp,
      user: await getUserOplogInfo(),
      description: `follow Git HEAD to ${commitId.slice(0, 7)}`,
      parents: [],
      view: {
        bookmarks: {},
        remoteBookmarks: {},
        heads: await computeCurrentHeads(),
        workingCopy: changeId,
        fileSnapshot,
        hiddenChanges: hidden.filter((/** @type {string} */ id) => id !== parent.changeId),
      },
    });
  };

  /**
   * @param {any} change
   * @returns {Promise<boolean>} Whether nothing would be lost with it: no description, no
   *   change of a file, nothing on top, and no name
   */
  const isUnused = async (change) => {
    const { changeId, description, parents } = change;
    if (!['', '(no description)'].includes(description || '')) return false;
    if (parents?.length !== 1 || graph.getChildren(changeId).length > 0) return false;
    if (
      conflicts
        .listConflicts({ resolved: false })
        .some((/** @type {any} */ { changeId: id }) => id === changeId)
    ) {
      return false;
    }
    await bookmarks.load();
    await tags.load();
    const isNamed = [...(await bookmarks.list()), ...(await tags.list())].some(
      (/** @type {any} */ named) => named.changeId === changeId
    );
    const parent = await graph.getChange(parents[0]);
    if (isNamed || !parent) return false;
    const [now, before] = [await filesOf(change), await filesOf(parent)];
    const modes = [await commitFiles.executables(change), await commitFiles.executables(parent)];
    return (
      Object.keys({ ...now, ...before }).every(
        (name) => entryOf(now, name) === entryOf(before, name)
      ) && modes[0].slice().sort().join('\n') === modes[1].slice().sort().join('\n')
    );
  };

  /**
   * Bring the Git side in line at the end of an operation. A commit names its
   * parents, so the descendants of a change with a new commit need one too; their
   * content stays the same. Then the current branch follows: to the commit of the
   * working-copy change when that is new, or else to the new commit of the change
   * it was at.
   *
   * @returns {Promise<void>}
   */
  const finishGitSync = async () => {
    if (!gitBackend?.writeTree) return;

    // Parents first.
    /** @type {Map<string, string[]>} */
    const children = new Map();
    /** @type {Map<string, number>} */
    const waitsFor = new Map();
    for (const [key, change] of baseGraph.nodes) {
      if (key !== change.changeId) continue; // a divergent copy
      const parents = change.parents.filter((/** @type {string} */ id) => baseGraph.nodes.has(id));
      waitsFor.set(key, parents.length);
      for (const id of parents) {
        if (!children.has(id)) children.set(id, []);
        children.get(id)?.push(key);
      }
    }
    let changed = false;
    const ready = [...waitsFor.keys()].filter((id) => waitsFor.get(id) === 0);
    for (const id of ready) {
      const change = baseGraph.nodes.get(id);
      // Older versions did not note the parents.
      const isStale = change.gitParents
        ? change.gitParents.join() !== commitParents(change).join()
        : change.parents.some((/** @type {string} */ parentId) => recommitted.has(parentId));
      const isGone =
        (isStale || restored.has(id)) &&
        isCommitId(change.commitId) &&
        !(await commitFiles.isThere(change.commitId));
      const isRepair = repaired.has(id) && isCommitId(change.commitId);
      if ((isStale && isCommitId(change.commitId)) || isGone || isRepair) {
        try {
          await commitChange(change, isGone ? undefined : change.gitTree);
        } catch (error) {
          const isContent = ['CONTENT_NOT_AVAILABLE', 'INVALID_TREE'].includes(error.code);
          const commit = isContent && (await commitFiles.commitOf(change));
          if (!commit && isContent && isReversal) {
            // undo() is the way out, so it has to go on.
            console.warn(
              `Change ${id.slice(0, 8)} has no Git commit with its content: ${error.message}`
            );
            continue;
          }
          if (!commit) throw error;
          console.warn(
            `The Git commit of change ${id.slice(0, 8)} may not have the content of the change: ${error.message}`
          );
          await commitChange(change, commit.tree);
          delete change.gitTree;
        }
        changed = true;
      }
      for (const child of children.get(id) || []) {
        waitsFor.set(child, /** @type {number} */ (waitsFor.get(child)) - 1);
        if (waitsFor.get(child) === 0) ready.push(child);
      }
    }
    if (changed) await baseGraph.save();

    const checkedOut = workingCopy.state?.changeId;
    const head = await gitBackend.readRef('HEAD');
    const target = recommitted.has(checkedOut) ? checkedOut : replaced.get(head);
    // Its change can have got another commit, for example with absorb().
    const newest = new Map(
      [...replaced].map(([old, id]) => [old, baseGraph.nodes.get(id)?.commitId])
    );
    let mark = await readHeadMark();
    if (mark?.gitCommit) mark.gitCommit = newest.get(mark.gitCommit) || mark.gitCommit;
    const indexAt = mark?.exported === head ? mark?.indexAt : undefined;
    // edit(), new() or rebase() to somewhere else: that is where the branch has to go.
    const previous = (await oplog.list()).at(-1)?.view?.workingCopy;
    const isMove = checkedHead || (previous && previous !== checkedOut);
    if (!isReversal && isMove && mark?.gitCommit && mark.commit === head) {
      const { gitCommit } = mark;
      const change = baseGraph.nodes.get(checkedOut);
      const isThere = [...baseGraph.nodes.values()].some((node) => node.commitId === gitCommit);
      if (change && isThere && !(await isOnTopOf(change, gitCommit))) {
        warnLeft(gitCommit);
        mark = { commit: head };
        await storage.write(GIT_HEAD_PATH, mark);
      }
    }
    const isReversed = isReversal;
    isReversal = false;
    const before = new Set(replaced.keys());
    recommitted.clear();
    replaced.clear();
    restored.clear();
    repaired.clear();
    const commitId = baseGraph.nodes.get(target)?.commitId;
    if (!isCommitId(commitId) || commitId === head) return;
    // The operation has been carried out by now, so leave the branch and go on.
    const foreign = await findForeignHead(before);
    if (foreign && !isReversed && checkedHead === head) {
      warnLeft(foreign);
    } else if (foreign) {
      console.warn(`The Git branch stays at ${foreign}, a commit that isomorphic-jj did not make`);
      return;
    }
    const branch = await gitBackend.moveHead(commitId, indexAt);
    const refs = branch ? await readSyncedBranches() : {};
    const last = refs[branch];
    if (last && baseGraph.nodes.get(last.changeId)?.commitId === commitId) {
      last.commitId = commitId;
      await storage.write(GIT_REFS_PATH, refs);
    }
    let gitCommit = mark?.commit === head ? mark?.gitCommit : undefined;
    const isFromGit = [...baseGraph.nodes.values()].some(
      (change) => change.importedCommit === head
    );
    if (mark?.commit !== head && isFromGit && !(await wasMadeHere(head))) {
      gitCommit = newest.get(head) || head;
    }
    const isAbove = gitCommit && (await isOnTopOf(baseGraph.nodes.get(checkedOut), gitCommit));
    await storage.write(GIT_HEAD_PATH, { commit: commitId, ...(isAbove && { gitCommit }) });
  };

  /**
   * Commits made by 1.15.0 or earlier hold what was on disk or in the Git index
   * (issue #82). Name the files, before such a commit is published.
   *
   * @param {string[]} changeIds
   * @returns {Promise<{ mismatched?: Array<{ changeId: string, commitId: string, files: string[] }> }>}
   *   To spread into a method's result
   */
  const reportMismatched = async (changeIds) => {
    if (!gitBackend.writeTree) return {};
    const ids = new Set(changeIds);
    for (const id of changeIds)
      graph.getAncestors(id).forEach((/** @type {string} */ ancestor) => ids.add(ancestor));
    const mismatched = [];
    await conflicts.load();
    const withDirectory = openConflicts().filter((conflict) => conflict.files);
    for (const changeId of ids) {
      const change = baseGraph.nodes.get(changeId);
      if (!change) continue;
      const names = withDirectory
        .filter((conflict) => conflict.changeId === changeId)
        .map((conflict) => conflict.path);
      if (names.length > 0) {
        console.warn(
          `Change ${changeId.slice(0, 8)} has an unresolved conflict between a file and a directory, and its Git commit has only one side: ${names.join(', ')}. conflicts.list() has both`
        );
      }
      const marked = Object.keys(change.fileSnapshot || {}).filter((name) =>
        isMarked(entryOf(change.fileSnapshot, name))
      );
      if (marked.length > 0) {
        console.warn(
          `Change ${changeId.slice(0, 8)} has an unresolved conflict, and its Git commit has the conflict markers: ${marked.join(', ')}`
        );
      }
      const files = await commitFiles.mismatches(change);
      if (files.length === 0) continue;
      mismatched.push({ changeId, commitId: change.commitId, files });
      console.warn(
        `Git commit ${change.commitId.slice(0, 8)} does not have the exact content of change ${changeId.slice(0, 8)}: ${files.join(', ')}. describe({ changeId: "${changeId}" }) makes the commit again`
      );
    }
    return mismatched.length > 0 ? { mismatched } : {};
  };

  /**
   * Create a middleware-wrapped graph that intercepts add/update operations
   * This allows pluggable backends without modifying core ChangeGraph logic
   */
  const createGraphWithMiddleware = (/** @type {any} */ baseGraph, /** @type {any} */ hooks) => {
    return {
      // Delegate all read operations directly to base graph
      async load() {
        await baseGraph.load();
        await upgradeOnce();
        await repairOnce();
        // A command stopped before it made their commits: the next operation does.
        for (const change of baseGraph.nodes.values()) {
          if (change.commitIsOld && gitBackend?.writeTree) repaired.add(change.changeId);
        }
      },
      getChange: (/** @type {any} */ changeId, /** @type {any} */ cache) =>
        baseGraph.getChange(changeId, cache),
      getAllChanges: () => baseGraph.getAll(), // Alias for compatibility
      getAll: () => baseGraph.getAll(), // Used by revset engine
      getAncestors: (/** @type {any} */ changeId) => baseGraph.getAncestors(changeId),
      getDescendants: (/** @type {any} */ changeId) => baseGraph.getDescendants(changeId),
      getParents: (/** @type {any} */ changeId) => baseGraph.getParents(changeId),
      getChildren: (/** @type {any} */ changeId) => baseGraph.getChildren(changeId),
      findChangeByCommitId: async (/** @type {any} */ commitId) => {
        const changeId = baseGraph.findByCommitId(commitId);
        return changeId ? await baseGraph.getChange(changeId) : null;
      },

      // Wrap write operations with middleware hooks
      async addChange(/** @type {any} */ change) {
        separateFiles(change);
        for (const id of change.parents || []) await baseGraph.adopt(id);
        const parent = baseGraph.nodes.get(change.parents?.[0]);
        // It starts from its parent's files.
        if (change.fileSnapshot && !change.executables && parent) {
          change.executables = await commitFiles.executables(parent);
        }
        if (parent?.outsideSparse) change.outsideSparse ??= { ...parent.outsideSparse };
        await baseGraph.addChange(change);
        // Imported from Git: it has its commit.
        if (hooks.onAddChange && !(change.gitTree && isCommitId(change.commitId))) {
          await hooks.onAddChange(change);
        }
      },

      async updateChange(/** @type {any} */ change) {
        // It says that the commit has the files of the change. That is known again when
        // the commit is made, which a kill can prevent, and which needs the Git backend.
        delete change.gitTree;
        if (gitBackend?.writeTree) change.commitIsOld = true;
        separateFiles(change);
        for (const id of change.parents || []) await baseGraph.adopt(id);
        await baseGraph.updateChange(change);
        if (hooks.onUpdateChange) {
          await hooks.onUpdateChange(change);
        }
      },

      // Used by undo()/redo()/operations.restore() to reverse an
      // addChange() when winding the graph back — see issue #29. No Git
      // sync hook: a change created after the operation being reverted was
      // never pushed anywhere to unwind, and the Git backend has no
      // "forget this commit" operation (nor should it — Git objects are
      // content-addressed and harmless to leave orphaned).
      deleteChange: (/** @type {any} */ changeId) => baseGraph.deleteChange(changeId),

      // See issue #32 / converge(): a divergent copy is another commit
      // claiming an existing changeId; no Git sync hook, for the same
      // reason addChange()'s primary copy already goes through
      // onAddChange() when it's first created — the divergent copy needs
      // no additional sync of its own.
      addDivergentCopy: (/** @type {any} */ change) => baseGraph.addDivergentCopy(change),
      getDivergentSiblings: (/** @type {any} */ changeId) =>
        baseGraph.getDivergentSiblings(changeId),
      deleteDivergentCopy: (/** @type {any} */ changeId, /** @type {any} */ commitId) =>
        baseGraph.deleteDivergentCopy(changeId, commitId),

      // Delegate other operations
      init: () => baseGraph.init(),
    };
  };

  // Create Git backend if specified
  // Auto-detect: if git instance provided, use isomorphic-git backend
  /** @type {any} */
  let gitBackend = null;
  workingCopy.isRefused = (name) => Boolean(gitBackend) && !isTreePath(name);
  if (git || backend === 'isomorphic-git' || backend === 'git') {
    gitBackend = new IsomorphicGitBackend({
      fs,
      dir,
      http,
    });
  } else if (backend && typeof backend === 'object') {
    // Custom backend instance provided
    gitBackend = backend;
  }
  // They apply without Git too, as in jj.
  const ignoreRules = gitBackend?.ignoredFiles
    ? gitBackend
    : new IsomorphicGitBackend({ fs, dir, http });
  const commitFiles = new CommitFiles({
    backend: gitBackend,
    contents,
    graph: baseGraph,
    workingCopy,
  });

  // Wrap the base graph with middleware that syncs to Git
  // This allows us to support different backends in the future
  const graph = createGraphWithMiddleware(baseGraph, {
    onAddChange: async (/** @type {any} */ change) => {
      // Sync new change to Git backend
      await syncChangeToGit(change);
    },
    onUpdateChange: async (/** @type {any} */ change) => {
      // Sync updated change to Git backend
      await syncChangeToGit(change);
    },
  });

  // Create revset engine with the middleware-wrapped graph (v0.4: added bookmarkStore)
  history = historyBelow(baseGraph, bookmarks);
  const seenGraph = history ? history.below(graph) : graph;
  const revset = new RevsetEngine(seenGraph, workingCopy, userConfig, bookmarks, tags, oplog);
  revset.isEmptyChange = isEmptyIn(history, graph, isEmptyChange);

  /**
   * What log() returns.
   *
   * @param {RevsetEngine} engine - For now, or for a time in the past
   * @param {Record<string, any>} args - `revset`, `count`, `offset` and `limit`
   * @returns {Promise<any>}
   */
  const pickLog = async (engine, args) => {
    const revsetExpr = args.revset || 'all()';
    const changeIds = await engine.evaluate(revsetExpr);

    // If count mode, return count early (v0.36.0 feature)
    if (args.count) {
      return changeIds.length;
    }

    let changes = [];
    const cache = {};
    for (const changeId of changeIds) {
      const change = await engine.graph.getChange(changeId, cache);
      if (change) {
        changes.push(change);
      }
    }

    // Sort by topological order (children before parents), then by timestamp
    // This matches jj's default log behavior
    changes.sort((a, b) => {
      // Primary: Topological order - children (descendants) before parents
      const aIsParentOfB = b.parents && b.parents.includes(a.changeId);
      const bIsParentOfA = a.parents && a.parents.includes(b.changeId);

      if (aIsParentOfB) return 1; // a is parent of b, so b comes first
      if (bIsParentOfA) return -1; // b is parent of a, so a comes first

      // Secondary: Sort by timestamp descending (newest first)
      const aTime = new Date(a.timestamp).getTime();
      const bTime = new Date(b.timestamp).getTime();
      return bTime - aTime;
    });

    if (args.offset > 0) changes = changes.slice(args.offset);

    // Apply limit if specified
    if (args.limit) {
      changes = changes.slice(0, args.limit);
    }

    return changes;
  };

  /**
   * The changes, bookmarks, tags and `@` right after an operation, in memory only.
   *
   * @param {any} targetOp
   * @returns {Promise<RevsetEngine>}
   */
  const lookBack = async (targetOp) => {
    await graph.load();
    await oplog.load();
    const ops = await oplog.list();
    const { changeSnapshotToApply, createdChanges, stateBefore } = await computeGraphReversal(
      ops,
      targetOp
    );

    const past = new ChangeGraph(storage);
    past.load = async () => {};
    past.nodes = new Map([...baseGraph.nodes, ...Object.entries(changeSnapshotToApply)]);
    for (const key of createdChanges) past.nodes.delete(key);
    // Operations of 1.15.0 and earlier do not say which changes they made, and nobody knows
    // that any more of one that was abandoned.
    const index = ops.findIndex((op) => op.id === targetOp.id);
    const later = ops.slice(index + 1);
    if (later.some((op) => !op.stateBefore || op.metadata?.abandonedOperation)) {
      const known = knownAt(ops, targetOp);
      for (const [key, change] of past.nodes) {
        if (!known.has(change.changeId)) past.nodes.delete(key);
      }
    }

    const remoteThen = structuredClone((await storage.read(REMOTE_BOOKMARKS_PATH)) || {});
    remoteThen.remotes = withoutPrototype(remoteThen.remotes);
    for (const [remote, names] of Object.entries(stateBefore[REMOTE_BOOKMARKS_KEY] || {})) {
      const branches = (remoteThen.remotes[remote] = withoutPrototype(remoteThen.remotes[remote]));
      for (const [name, { was }] of Object.entries(names)) {
        if (was) branches[name] = was;
        else delete branches[name];
      }
    }
    /** @type {Record<string, any>} */
    const then = { [REMOTE_BOOKMARKS_PATH]: remoteThen, ...stateBefore };
    const pastBookmarks = new BookmarkStore(
      /** @type {any} */ ({
        read: async (/** @type {string} */ name) => then[name] || (await storage.read(name)),
      })
    );
    const pastHistory = historyBelow(past, pastBookmarks);
    past.findElsewhere = findInRemotes(pastBookmarks, () => pastHistory);
    pastBookmarks.idOf = idsIn(past);
    const pastTags = new TagStore(fs, `${dir}/.jj`);
    const tagsThen = stateBefore[TAGS_PATH];
    if (tagsThen) {
      pastTags.load = async () => {
        pastTags.tracking = tagsThen.tracked || {};
        return tagsThen.tags;
      };
    }
    const engine = new RevsetEngine(
      pastHistory ? pastHistory.below(past) : past,
      /** @type {any} */ ({ getCurrentChangeId: () => targetOp.view?.workingCopy }),
      userConfig,
      pastBookmarks,
      pastTags,
      /** @type {any} */ ({ getHeadOperation: async () => targetOp })
    );
    const records = Object.fromEntries(past.nodes);
    engine.isEmptyChange = isEmptyIn(pastHistory, past, (change) => isEmptyChange(change, records));
    return engine;
  };

  /**
   * The one change a caller named: a change ID, a tag or bookmark name, the beginning of a
   * change or commit ID, or a revset with a single result. A name wins over a revset of the
   * same text (`a-b` is a valid bookmark name).
   *
   * @param {string} name
   * @returns {Promise<string>} Change ID
   */
  async function resolveOneChange(name) {
    if (/^[0-9a-f]{32}$/.test(name)) return name;
    const ids = await resolveChanges(name);
    if (ids.length !== 1) {
      throw new JJError('INVALID_REVSET', `"${name}" has to be one change, got ${ids.length}`, {
        expression: name,
        matches: ids,
        suggestion: 'Give a change ID, a bookmark or tag name, or a revset for one change',
      });
    }
    return ids[0];
  }

  /**
   * @param {string} name - As for resolveOneChange()
   * @returns {Promise<string[]>} Change IDs, none or several when it is not the name of one
   */
  async function resolveChanges(name) {
    // First as a whole: not every name can be written in a revset.
    const named = await revset.findNamed(name);
    if (named.length > 0) return named;
    return [...new Set(await revset.evaluate(name))];
  }

  /**
   * @param {string} changeId
   * @returns {Promise<void>} Throws when there is no such change
   */
  async function assertChange(changeId) {
    await graph.load();
    if (await graph.getChange(changeId)) return;
    throw new JJError('CHANGE_NOT_FOUND', `Change ${changeId} not found`, { changeId });
  }

  /**
   * Throw unless the strategy exists and can resolve the conflict.
   *
   * @param {any} conflict
   * @param {string} strategy
   */
  async function assertStrategy(conflict, strategy) {
    if (!STRATEGIES.includes(strategy)) {
      throw new JJError('INVALID_STRATEGY', `Unknown resolution strategy: ${strategy}`, {
        strategy,
        suggestion: 'Use "ours", "theirs", or "union"',
      });
    }
    if (conflict.sides?.versions) {
      // From converge(): it has no left and right, which is not the same as a deleted file.
      throw new JJError(
        'INVALID_STRATEGY',
        `Cannot take a side of ${conflict.path}: ` +
          `${conflict.sides.versions.length} divergent copies have it, and none is ours or theirs`,
        { strategy, suggestion: 'Pass the content of the file as `resolution`' }
      );
    }
    if (strategy !== 'union') return;
    const refuse = (/** @type {string} */ because) => {
      throw new JJError(
        'INVALID_STRATEGY',
        `Cannot combine both sides of ${conflict.path}: ${because}`,
        { strategy, suggestion: 'Use "ours" or "theirs"' }
      );
    };
    if (conflict.files) refuse('one is a directory');
    const { left, right } = conflict.sides;
    if (isGone(left) || isGone(right)) refuse('one side deleted the file');
    const isText = async (/** @type {any} */ side) => typeof (await sideValue(side)) === 'string';
    if (!(await isText(left)) || !(await isText(right))) refuse('it is not text');
  }

  /** @param {any} side - Of a conflict @returns {boolean} Whether it does not have the file */
  function isGone(side) {
    return side === undefined || side === null;
  }

  /**
   * Helper to resolve conflicts with different strategies (v0.5)
   *
   * @param {any} conflict - Conflict object
   * @param {string} strategy - Resolution strategy ('ours', 'theirs', 'union')
   * @returns {Promise<string|Uint8Array|null>} Resolved content, null when that side
   *   deleted the file
   */
  async function _resolveWithStrategy(conflict, strategy) {
    await assertStrategy(conflict, strategy);
    const { left, right } = conflict.sides;
    if (strategy === 'union') return (await sideValue(left)) + (await sideValue(right));
    const side = strategy === 'ours' ? left : right;
    return isGone(side) ? null : await sideValue(side);
  }

  /**
   * @param {any} side - One side of a conflict
   * @returns {Promise<any>} Its content: text, or bytes when it is not text
   */
  async function sideValue(side) {
    return typeof side === 'string' ? await contents.value(side) : side;
  }

  /**
   * @param {string} entry
   * @returns {Promise<{ text: string, binary: boolean }>} Its content, empty when it is
   *   not held. Bytes that are not UTF-8 are replaced, for binary content
   */
  async function diffSide(entry) {
    const value = (await contents.isHeld(entry)) ? await contents.value(entry) : '';
    return typeof value === 'string'
      ? { text: value, binary: false }
      : { text: utf8Decode(value), binary: true };
  }

  /**
   * Throw unless the resolution of a conflict can be written to a path, and what is there
   * now is recorded.
   *
   * @param {string} filePath
   * @param {Record<string, string>} recorded - From recordBeforeResolving()
   */
  async function assertCanResolve(filePath, recorded) {
    if (!isWorkingCopyPath(filePath) || (await contents.linkAbove(filePath))) {
      throw new JJError('INVALID_PATH', `Not a file of the working copy: ${filePath}`, {
        path: filePath,
      });
    }
    const [inTheWay] = await contents.inTheWay(filePath);
    if (inTheWay !== undefined) {
      throw new JJError('INVALID_PATH', `Cannot write ${filePath}: ${inTheWay} is in its place`, {
        path: filePath,
        suggestion: 'conflicts.markResolved() takes a conflict off the list',
      });
    }
    const there = await contents.lstat(path.join(dir, filePath));
    if (!there || there.isDirectory() || hasFromDisk(recorded, filePath)) return;
    throw new JJError(
      'FILE_RESTORE_FAILED',
      `Cannot write ${filePath}: a file that is not recorded is in its place. The conflict stays open`,
      { files: [filePath], suggestion: `Move ${filePath} somewhere else, and try again` }
    );
  }

  /**
   * Write the files of a new clone. Refuses, as jj does, a commit with a `.jj` in it
   * at any depth: the library would take it for its own, and follow its links. On
   * any error the clone is removed, or the error says what is left of it.
   *
   * @param {any} git - isomorphic-git
   * @param {string} cloneDir
   * @param {boolean} wasThere - The directory, before the clone, so it has to be kept
   * @param {any} onProgress
   */
  async function checkOutClone(git, cloneDir, wasThere, onProgress) {
    const at = { fs, dir: cloneDir, cache: {} };
    let isStarted = false;
    try {
      const head = await git.resolveRef({ ...at, ref: 'HEAD' }).catch(() => null);
      if (!head) return; // an empty repository
      /** @type {string[]} */
      const files = [];
      const check = async (/** @type {string} */ oid, /** @type {string} */ above) => {
        const { tree } = await git.readTree({ ...at, oid });
        for (const entry of tree) {
          const name = above + entry.path;
          if (!isWorkingCopyPath(entry.path)) files.push(name);
          else if (entry.type === 'tree') await check(entry.oid, `${name}/`);
        }
      };
      await check(head, '');
      if (files.length > 0) {
        throw new JJError(
          'INVALID_PATH',
          `The repository has files with names that are reserved: ${files.join(', ')}. ` +
            'It was not checked out',
          { files }
        );
      }
      isStarted = true;
      await git.checkout({ ...at, onProgress });
    } catch (error) {
      // That one is thrown before anything is written.
      if (wasThere && isStarted && error.code !== 'CheckoutConflictError') {
        error.message += `. Files that were already checked out are still in ${cloneDir}`;
        error.left = cloneDir;
      }
      const left = wasThere ? `${cloneDir}/.git` : cloneDir;
      await removeAll(left).catch((failure) => {
        error.message += `. ${left} could not be removed: ${failure.message}`;
        error.left ??= left;
      });
      throw error;
    }
  }

  /** @param {string} fullPath @returns {Promise<void>} */
  async function removeAll(fullPath) {
    if ((await contents.lstat(fullPath))?.isDirectory()) {
      for (const name of await fs.promises.readdir(fullPath))
        await removeAll(`${fullPath}/${name}`);
      await fs.promises.rmdir(fullPath);
    } else await fs.promises.unlink(fullPath);
  }

  /**
   * Whether a workspace directory holds only what workspace.add() put there:
   * the `.git`/`.jj` pointer files, which the caller has checked, and unmodified
   * checked-out files.
   *
   * @param {any} workspace
   * @param {string} place - The directory
   * @returns {Promise<boolean>}
   */
  const isUntouched = async (workspace, place) => {
    await graph.load();
    const change = workspace.changeId ? await graph.getChange(workspace.changeId) : null;
    const expected = new Map(Object.entries((change && change.fileSnapshot) || {}));
    const lstat = (fs.promises.lstat || fs.promises.stat).bind(fs.promises);

    const check = async (/** @type {string} */ current, /** @type {string} */ prefix) => {
      for (const name of await fs.promises.readdir(current)) {
        const full = `${current}/${name}`;
        const rel = prefix ? `${prefix}/${name}` : name;
        if (rel === '.git' || rel === '.jj') continue;
        const stats = await lstat(full);
        if (stats.isDirectory()) {
          if (!(await check(full, rel))) return false;
          continue;
        }
        const want = expected.get(rel);
        if (want === undefined || isUnreadable(want)) return false;
        const target = linkTarget(want);
        if (target !== null) {
          if (!stats.isSymbolicLink() || (await readLink(fs, full)) !== target) return false;
          continue;
        }
        if (!stats.isFile() || !(await contents.isHeld(want))) return false;
        // Compare bytes, so a binary file never matches by lossy decoding.
        const have = await contents.readBytes(full);
        const bytes = await contents.bytes(want);
        if (have.length !== bytes.length || !bytes.every((byte, i) => byte === have[i])) {
          return false;
        }
      }
      return true;
    };

    try {
      return await check(place, '');
    } catch (error) {
      if (error.code === 'ENOENT') return false; // remove() handles a missing directory
      throw error;
    }
  };

  // Create JJ instance (backgroundOps will be initialized after jj object is created)
  let jj = /** @type {any} */ ({
    storage,
    graph,
    workingCopy,
    oplog,
    bookmarks,
    revset,
    tags, // TagStore instance (raw); public API is the `tag` namespace below
    // NOTE: the raw ConflictModel is intentionally not exposed here because the
    // public `conflicts` namespace (defined below) uses the same key. It remains
    // accessible internally via the module closure.
    conflictModel: conflicts, // v1.5: advanced access to the raw ConflictModel
    workspaces,
    userConfig,
    mergeDrivers, // v0.5: expose merge driver registry
    backgroundOps: null, // Will be initialized below
    backend: gitBackend, // Expose backend for advanced users

    /**
     * Initialize a new JJ repository
     *
     * NOTE: This is a convenience alias. For Git-backed repos, prefer jj.git.init()
     * to match the JJ CLI semantics.
     */
    async init(/** @type {Record<string, any>} */ opts = {}) {
      await assertOwnMetadata(options.fs, dir);

      // If Git backend is available, delegate to jj.git.init()
      if (gitBackend) {
        return await jj.git.init(opts);
      }

      // Otherwise, initialize without Git backend (mock backend, etc.)
      await assertNotInitialized();
      await storage.init();
      await lock.begin();
      await assertNotInitialized(); // Another one can have made it meanwhile

      // Initialize user config first
      await userConfig.init({
        userName: opts.userName,
        userEmail: opts.userEmail,
      });

      // Initialize components
      await storage.write(UNFINISHED_PATH, {});
      await graph.init();
      await oplog.init();
      await bookmarks.init();
      await conflicts.init();
      await workspaces.init();

      // Create root change
      const rootChangeId = generateChangeId();
      const user = /** @type {any} */ (userConfig.getUser());
      const rootChange = {
        changeId: rootChangeId,
        commitId: '0000000000000000000000000000000000000000',
        parents: [],
        tree: '0000000000000000000000000000000000000000',
        author: {
          name: user.name,
          email: user.email,
          timestamp: new Date().toISOString(),
        },
        committer: {
          name: user.name,
          email: user.email,
          timestamp: new Date().toISOString(),
        },
        description: '(root)',
        timestamp: new Date().toISOString(),
      };

      await graph.addChange(rootChange);
      await workingCopy.init(rootChangeId);

      // Record init operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: {
          name: user.name,
          email: user.email,
          hostname: 'localhost',
        },
        description: 'initialize repository',
        parents: [],
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: [rootChangeId],
          workingCopy: rootChangeId,
        },
      });
      await finishInit();
    },

    /**
     * Write a file to the working copy
     *
     * Note (issue #30): this does NOT update the working-copy change's
     * `commitId`/`fileSnapshot` — those stay as they were until the next
     * command that snapshots the working copy (describe(), new(), edit(),
     * status(), or any other call that goes through
     * autoSnapshotWorkingCopy()/snapshot()). This is intentional, not a
     * bug: jj has no staging area, but it also doesn't recompute a git
     * tree/commit hash on every single file write (that would mean
     * hashing on every keystroke of an external editor) — real jj only
     * takes a fresh working-copy snapshot when an actual `jj` command
     * runs. write() is the equivalent of editing a file with your OS's own
     * tools outside of jj entirely; describe()/new()/edit()/status()/etc.
     * are the equivalent of running a jj command, which is what triggers
     * the (auto) snapshot in both real jj and here.
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<Object>} File information including path, size, and mode
     */
    async write(args) {
      if (!args || !args.path) {
        throw new JJError('INVALID_ARGUMENT', 'Missing path argument', {
          suggestion: 'Provide a path for the file to write',
        });
      }

      if (args.data === undefined) {
        throw new JJError('INVALID_ARGUMENT', 'Missing data argument', {
          suggestion: 'Provide data to write to the file',
        });
      }

      // Before anything is written, as trackFile() below would only then reject it.
      validatePath(args.path);
      args = { ...args, path: withoutTrailingSlash(args.path) };
      await workingCopy.load();
      assertInSparse([args.path]);

      const fullPath = `${dir}/${args.path}`;
      const finish = await recordBeforeWriting(/** @type {any} */ (args));
      await fs.promises.writeFile(fullPath, args.data, 'utf8');

      // Track the file in working copy
      const stats = await fs.promises.stat(fullPath);
      await finish();

      // Return useful information about the written file
      return {
        path: args.path,
        size: stats.size,
        mode: stats.mode,
        mtime: stats.mtime,
        type: typeof args.data === 'string' ? 'text' : 'binary',
      };
    },

    /**
     * Read a file from the working copy or from a specific change
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<string|Uint8Array>} File contents
     */
    async read(args) {
      if (!args || !args.path) {
        throw new JJError('INVALID_ARGUMENT', 'Missing path argument', {
          suggestion: 'Provide a path for the file to read',
        });
      }

      const encoding = args.encoding || 'utf-8';

      // Read from working copy if no changeId specified
      if (!args.changeId) {
        // v1.6: reflect out-of-band changes before reading the working copy.
        await autoSnapshotWorkingCopy();
        // Check sparse patterns
        await workingCopy.load();
        assertInSparse([args.path]);

        const fullPath = path.join(dir, args.path);
        try {
          if (encoding === 'utf-8' || encoding === 'utf8') {
            return await fs.promises.readFile(fullPath, 'utf8');
          } else {
            return await fs.promises.readFile(fullPath);
          }
        } catch (error) {
          if (error.code === 'ENOENT') {
            throw new JJError('FILE_NOT_FOUND', `File ${args.path} not found in working copy`, {
              path: args.path,
            });
          }
          throw error;
        }
      }

      // Read from a specific change
      await graph.load();
      const change = await graph.getChange(args.changeId);
      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${args.changeId} not found`, {
          changeId: args.changeId,
        });
      }

      // Try to read from fileSnapshot cache first
      const entry = entryOf(change.fileSnapshot, args.path);
      if (entry !== undefined) {
        if (encoding === 'binary') return await contents.bytes(entry);
        return isInlineText(entry) ? entry : utf8Decode(await contents.bytes(entry));
      }

      // Fallback: read from Git if we have a commitId
      if (
        gitBackend &&
        change.commitId &&
        change.commitId !== '0000000000000000000000000000000000000000'
      ) {
        try {
          const git = (await import('isomorphic-git')).default;
          const { blob } = await git.readBlob({
            fs: forGit(fs),
            dir,
            oid: change.commitId,
            filepath: args.path,
          });

          if (encoding === 'utf-8' || encoding === 'utf8') {
            return new TextDecoder().decode(blob);
          }
          return blob;
        } catch (error) {
          throw new JJError(
            'FILE_NOT_FOUND',
            `File ${args.path} not found in change ${args.changeId}`,
            {
              path: args.path,
              changeId: args.changeId,
              originalError: error,
            }
          );
        }
      }

      throw new JJError(
        'FILE_NOT_FOUND',
        `File ${args.path} not found in change ${args.changeId}`,
        {
          path: args.path,
          changeId: args.changeId,
          suggestion: 'File not in snapshot cache and no Git commit available',
        }
      );
    },

    /**
     * Alias for read() - matches jj CLI 'cat' command
     *
     * @param {Record<string, any>} args - Arguments (same as read())
     * @returns {Promise<string|Uint8Array>} File contents
     */
    async cat(args) {
      return await this.read(args);
    },

    /**
     * List files in the working copy or in a specific change
     *
     * @param {Record<string, any>} [args={}] - Arguments
     * @returns {Promise<Array<string>>} Array of file paths
     */
    async listFiles(args = {}) {
      // List working copy files if no changeId specified
      if (!args.changeId) {
        // v1.6: include files created on disk out-of-band.
        await autoSnapshotWorkingCopy();
        await workingCopy.load();
        return await workingCopy.listFiles();
      }

      // List files in a specific change
      await graph.load();
      const change = await graph.getChange(args.changeId);
      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${args.changeId} not found`, {
          changeId: args.changeId,
        });
      }

      // Try fileSnapshot first
      if (change.fileSnapshot) {
        return Object.keys(change.fileSnapshot);
      }

      // Fallback: read from Git tree
      if (
        gitBackend &&
        change.commitId &&
        change.commitId !== '0000000000000000000000000000000000000000'
      ) {
        try {
          const git = (await import('isomorphic-git')).default;
          const { tree } = await git.readTree({
            fs: forGit(fs),
            dir,
            oid: change.commitId,
          });

          return tree.filter((entry) => entry.type === 'blob').map((entry) => entry.path);
        } catch (error) {
          throw new JJError('TREE_READ_FAILED', `Failed to read tree for change ${args.changeId}`, {
            changeId: args.changeId,
            originalError: error,
          });
        }
      }

      return [];
    },

    /**
     * Create a readable stream for a file (Node.js only)
     *
     * For large files, use streaming to avoid loading entire file into memory.
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<ReadableStream>} Readable stream
     * @throws {JJError} If not in Node.js environment or file not found
     */
    async readStream(args) {
      if (!args || !args.path) {
        throw new JJError('INVALID_ARGUMENT', 'Missing path argument', {
          suggestion: 'Provide a path for the file to read',
        });
      }

      // Check if we're in Node.js
      if (typeof process === 'undefined' || !fs.createReadStream) {
        throw new JJError('UNSUPPORTED_OPERATION', 'readStream() is only supported in Node.js', {
          suggestion: 'Use read() instead for browser environments',
        });
      }

      // Reading from working copy
      if (!args.changeId) {
        const fullPath = path.join(dir, args.path);
        try {
          const stream = fs.createReadStream(
            fullPath,
            args.encoding ? { encoding: args.encoding } : {}
          );
          return stream;
        } catch (error) {
          throw new JJError('FILE_NOT_FOUND', `File ${args.path} not found in working copy`, {
            path: args.path,
            originalError: error.message,
          });
        }
      }

      // Reading from a specific change - for historical data, fall back to read()
      // Streaming from Git objects requires more complex implementation
      throw new JJError(
        'UNSUPPORTED_OPERATION',
        'Streaming from historical changes not yet supported',
        {
          suggestion:
            'Use read({ path, changeId }) for historical file access, or readStream({ path }) for working copy',
        }
      );
    },

    /**
     * Create a writable stream for a file (Node.js only)
     *
     * For large files, use streaming to avoid loading entire file into memory.
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<WritableStream>} Writable stream
     * @throws {JJError} If not in Node.js environment
     */
    async writeStream(args) {
      if (!args || !args.path) {
        throw new JJError('INVALID_ARGUMENT', 'Missing path argument', {
          suggestion: 'Provide a path for the file to write',
        });
      }

      validatePath(args.path);
      args = { ...args, path: withoutTrailingSlash(args.path) };

      // Check if we're in Node.js
      if (typeof process === 'undefined' || !fs.createWriteStream) {
        throw new JJError('UNSUPPORTED_OPERATION', 'writeStream() is only supported in Node.js', {
          suggestion: 'Use write() instead for browser environments',
        });
      }

      const fullPath = path.join(dir, args.path);
      const track = await alone(async () => {
        await workingCopy.load();
        assertInSparse([args.path]);
        return await recordBeforeWriting(/** @type {any} */ (args));
      });

      // Create writable stream
      const stream = fs.createWriteStream(
        fullPath,
        args.encoding ? { encoding: args.encoding } : {}
      );

      // Track file when stream finishes
      stream.on('finish', async () => {
        try {
          await alone(async () => {
            await workingCopy.load();
            await track();
          });
        } catch (error) {
          // Silently ignore - stream already finished, file tracking is best-effort
          // (Common in tests where temp directories are cleaned up quickly)
        }
      });

      return stream;
    },

    /**
     * Move/rename a file in the working copy OR move/rebase a change to a new parent
     *
     * This method is polymorphic and handles two distinct operations:
     *
     * 1. File operations (moving/renaming files):
     *    - Signature: { from: string, to: string }
     *    - Example: move({ from: 'old.js', to: 'new.js' })
     *    - Moves a file in the working directory and updates tracking
     *
     * 2. History operations (rebasing changes):
     *    - Signature: { changeId: ChangeID, newParent: ChangeID }
     *    - OR: { from: ChangeID, to: ChangeID, paths: string[] }
     *    - Example: move({ changeId: 'abc...', newParent: 'def...' })
     *    - Rebases a change to have a different parent
     *
     * The method automatically detects which operation based on:
     * - Presence of `changeId`, `newParent`, or `paths` → history operation
     * - Presence of only `from` and `to` → file operation
     * - Change IDs are 32-character hex strings; file paths are not
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<Object>} Returns change object for history operations, file info for file operations
     */
    /**
     * Move a file in the working copy
     *
     * @param {Record<string, any>} args - Move file arguments
     * @returns {Promise<Object>} Operation result including from, to paths and file stats
     */
    async moveFile(args) {
      if (!args.from || typeof args.from !== 'string') {
        throw new JJError('INVALID_ARGUMENT', 'Missing or invalid from path', {
          suggestion: 'Provide a valid source file path',
          provided: { from: args.from, type: typeof args.from },
        });
      }

      if (!args.to || typeof args.to !== 'string') {
        throw new JJError('INVALID_ARGUMENT', 'Missing or invalid to path', {
          suggestion: 'Provide a valid destination file path',
          provided: { to: args.to, type: typeof args.to },
        });
      }

      // Prevent moving to the same location
      if (args.from === args.to) {
        throw new JJError('INVALID_OPERATION', 'Source and destination paths are the same', {
          path: args.from,
          suggestion: 'Specify a different destination path',
        });
      }

      // Prevent absolute paths
      if (args.from.startsWith('/') || args.to.startsWith('/')) {
        throw new JJError('INVALID_PATH', 'Absolute paths are not allowed', {
          suggestion: 'Use paths relative to the repository root',
          provided: { from: args.from, to: args.to },
        });
      }

      // Prevent parent directory traversal
      if (args.from.includes('..') || args.to.includes('..')) {
        throw new JJError('INVALID_PATH', 'Parent directory traversal (..) is not allowed', {
          suggestion: 'Use paths within the repository',
          provided: { from: args.from, to: args.to },
        });
      }

      // Before anything is moved. Tracking the file would only then reject it.
      validatePath(args.from);
      validatePath(args.to);
      args = { ...args, from: withoutTrailingSlash(args.from), to: withoutTrailingSlash(args.to) };
      await workingCopy.load();
      await graph.load();
      const change = await graph.getChange(workingCopy.getCurrentChangeId());
      // A directory moves with all that the change has in it.
      const inside = Object.keys(await filesOf(change)).filter((name) => isAt(name, args.from));
      assertInSparse(
        inside.length > 0
          ? inside.flatMap((name) => [name, args.to + name.slice(args.from.length)])
          : [args.from, args.to]
      );
      const fromPath = `${dir}/${args.from}`;
      const toPath = `${dir}/${args.to}`;

      await resolveInRepository(args.from);
      await resolveInRepository(args.to);

      // Check if source file exists
      const source = await contents.lstat(fromPath);
      if (!source) {
        throw new JJError('FILE_NOT_FOUND', `Source file not found: ${args.from}`, {
          path: args.from,
          suggestion: 'Check that the source file exists',
        });
      }

      const isDirectory = source.isDirectory();
      if (isDirectory && `${args.to}/`.startsWith(`${args.from}/`)) {
        throw new JJError('INVALID_PATH', `Cannot move ${args.from} into itself: ${args.to}`, {
          path: args.to,
        });
      }
      const verb = `move ${args.from} to ${args.to}`;
      await assertPlace(withoutLeadingSlash(args.to), verb, isDirectory ? source : undefined);

      // Ensure destination directory exists
      const toDir = toPath.substring(0, toPath.lastIndexOf('/'));
      try {
        await mkdirp(fs, toDir);
      } catch (error) {
        throw new JJError(
          'FILE_SYSTEM_ERROR',
          `Failed to create destination directory: ${error.message}`,
          {
            path: toDir,
            error: error.message,
          }
        );
      }

      const fileSnapshotBefore = await snapshotFilesystem({
        replaces: [args.from, args.to],
      });
      const from = withoutLeadingSlash(args.from);
      const to = withoutLeadingSlash(args.to);
      // A directory moves with the files in it. Those that nothing tracks stay so, until the
      // next command finds them there.
      const moved = isDirectory
        ? (await workingCopy.listFiles()).filter((name) => name.startsWith(`${from}/`))
        : [from];
      const targets = moved.map((name) => to + name.slice(from.length));
      const out = await staysOut(targets, args.track);
      const wasTracked = new Set(await workingCopy.listFiles());
      const lost = targets.filter((name, i) => out.includes(name) && wasTracked.has(moved[i]));
      const onTracked = moved.filter(
        (name, i) => !wasTracked.has(name) && wasTracked.has(targets[i])
      );
      const ignored = await ignoredOnDisk(onTracked);
      const intoChange = onTracked.filter((name) => ignored.has(name) || workingCopy.isOwn(name));
      if (intoChange.length > 0 && !args.track) {
        const pairs = intoChange.map((name) => `${name} to ${to + name.slice(from.length)}`);
        console.warn(
          `Ignored files moved to a name that the change tracks: ${listNames(pairs)}. The next ` +
            'command that records the change puts their content in it, and in its commit. ' +
            'undo() before that takes the move back'
        );
      }
      const untracked = isDirectory
        ? (await workingCopy.walk()).filter((name) => name.startsWith(`${from}/`))
        : [from];
      const wereIgnored = await ignoredOnDisk(untracked.filter((name) => !wasTracked.has(name)));
      await workingCopy.expectFiles(targets.filter((name) => !out.includes(name)));
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: `move file ${args.from} to ${args.to}`,
        parents: [],
        created: out.filter((name) => entryOf(fileSnapshotBefore, name) === undefined),
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: await computeCurrentHeads(),
          workingCopy: workingCopy.getCurrentChangeId(),
          fileSnapshot: fileSnapshotBefore,
        },
      });

      // Move the file
      try {
        await fs.promises.rename(fromPath, toPath);
      } catch (error) {
        throw new JJError('FILE_SYSTEM_ERROR', `Failed to move file: ${error.message}`, {
          from: args.from,
          to: args.to,
          error: error.message,
        });
      }

      // Now, as a .gitignore can have moved too.
      const newNames = [...wereIgnored]
        .filter((name) => !intoChange.includes(name))
        .map((name) => [name, to + name.slice(from.length)]);
      const stillIgnored = await ignoredOnDisk(newNames.map(([, name]) => name));
      const notIgnored = newNames.filter(([, name]) => !stillIgnored.has(name));
      if (notIgnored.length > 0 && !args.track) {
        const pairs = notIgnored.map(([old, name]) => `${old} to ${name}`);
        console.warn(
          `Ignored files moved to a name that .gitignore does not have: ${listNames(pairs)}. The ` +
            'next command that records the change puts them in it, and in its commit. undo() ' +
            'before that takes the move back'
        );
      }

      // Update working copy tracking
      await workingCopy.load();
      // At once: what is put there before the next command is another file.
      await workingCopy.untrackFiles(moved);
      const stats = await contents.lstat(toPath); // it can be a link to itself now
      for (const name of targets) {
        const now = !out.includes(name) && (await contents.lstat(path.join(dir, name)));
        if (!now) continue;
        const { mtime, size, mode } = now;
        await workingCopy.trackFile(name, { mtime, size, mode }, { settled: args.track === true });
      }
      if (lost.length > 0) {
        console.warn(
          `Not in the change any more, as .gitignore names them: ${listNames(lost)}. undo() ` +
            'takes the move back, and move({ from, to, track: true }) keeps them in the change'
        );
      }

      return {
        from: args.from,
        to: args.to,
        size: stats.size,
        mode: stats.mode,
        mtime: stats.mtime,
      };
    },

    /**
     * Move (rebase) a change to a new parent
     *
     * @param {Record<string, any>} args - Move change arguments (changeId/from/source, newParent/to/destination)
     * @returns {Promise<Object>} Updated change object
     */
    async moveChange(args) {
      await graph.load();
      await workingCopy.load();

      // Support multiple parameter names for flexibility
      const changeId = args.changeId || args.from || args.source;
      const newParent = args.newParent || args.to || args.destination;

      if (!changeId || typeof changeId !== 'string') {
        throw new JJError('INVALID_ARGUMENT', 'Missing or invalid changeId', {
          suggestion: 'Provide a valid changeId (32-character hex string) for history operations',
          provided: { changeId, type: typeof changeId },
        });
      }

      if (!newParent || typeof newParent !== 'string') {
        throw new JJError('INVALID_ARGUMENT', 'Missing or invalid newParent', {
          suggestion: 'Provide a valid newParent change ID for history operations',
          provided: { newParent, type: typeof newParent },
        });
      }

      // Validate change ID format
      const changeIdPattern = /^[0-9a-f]{32}$/;
      if (!changeIdPattern.test(changeId)) {
        throw new JJError('INVALID_CHANGE_ID', `Invalid change ID format: ${changeId}`, {
          suggestion: 'Change IDs must be 32-character hex strings',
          provided: changeId,
        });
      }

      if (!changeIdPattern.test(newParent)) {
        throw new JJError(
          'INVALID_CHANGE_ID',
          `Invalid new parent change ID format: ${newParent}`,
          {
            suggestion: 'Change IDs must be 32-character hex strings',
            provided: newParent,
          }
        );
      }

      let change = await graph.getChange(changeId);

      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${changeId} not found`, {
          changeId,
          suggestion: 'Use log() to view available changes',
        });
      }

      // Validate new parent exists
      let newParentChange = await graph.getChange(newParent);
      if (!newParentChange) {
        throw new JJError('CHANGE_NOT_FOUND', `New parent change ${newParent} not found`, {
          newParent,
          suggestion: 'Use log() to view available changes',
        });
      }

      // Prevent moving a change to itself
      if (changeId === newParent) {
        throw new JJError('INVALID_OPERATION', 'Cannot move a change to itself as parent', {
          changeId,
          suggestion: 'Specify a different change as the new parent',
        });
      }

      if (graph.getAncestors(newParent).includes(changeId)) {
        throw new JJError(
          'INVALID_OPERATION',
          `Cannot rebase ${changeId.slice(0, 8)} onto its descendant ${newParent.slice(0, 8)}`,
          {
            changeId,
            newParent,
            suggestion: 'Rebase the changes between them first, or specify another change',
          }
        );
      }

      // Capture disk state right before this rebase mutates anything, so
      // undo()/redo()/operations.restore() can rewind past it — see issue
      // #43(1): rebase()/moveChange() previously recorded no "files
      // before" snapshot at all, so restoring to a point right before a
      // rebase ran had no on-disk state to fall back to and would instead
      // pick up whatever a LATER operation happened to record (the wrong
      // point in time).
      // It is part of this operation: undo() must not stop between the two, where the
      // change has its new files and its old parent.
      /** @type {Record<string, any>} */
      const recorded = {};
      const fileSnapshotBefore = await recordWorkingCopy(recorded);
      change = await graph.getChange(changeId);
      newParentChange = await graph.getChange(newParent);

      // Snapshot BEFORE mutating so undo()/redo()/operations.restore() can
      // reverse the reparenting — see issue #29.
      const changeSnapshot = { [changeId]: structuredClone(change) };

      // Three-way merge against the OLD base before reparenting (issue #31), as
      // jj's rebase: (new base) + (what the change did relative to its old base).
      const oldParentId = change.parents[0];
      const oldParentChange = oldParentId ? await graph.getChange(oldParentId) : null;

      await conflicts.load();
      const conflictsSnapshot = snapshotConflicts();
      /** @type {any[]} */
      let detectedConflicts = [];
      const contentChanged = Boolean(oldParentChange);
      const ownConflicts = (await conflictsIn(changeId)).filter((conflict) => !conflict.files);
      if (oldParentChange) {
        const base = await mergeParents(madeFrom(change));
        const own = await modesOf(change);
        const onto = await modesOf(newParentChange);
        change.executables = replayExecutables(own, base, onto);
        const merged = await mergeFiles(
          { id: oldParentId, files: base.fileSnapshot },
          { id: changeId, files: own.fileSnapshot, executables: own.executables },
          { id: newParent, files: onto.fileSnapshot, executables: onto.executables }
        );
        change.fileSnapshot = merged.files;
        change.executables = merged.conflicts.reduce(keptExecutables, change.executables);
        detectedConflicts = merged.conflicts;
      }

      // Update parent
      change.parents = [newParent];
      await graph.updateChange(change);
      detectedConflicts.push(...(await rebaseChangesAbove(changeSnapshot, [changeId])));
      await dropConflicts(ownConflicts);

      // Issue #48 (R2): the AFTER state, for landing exactly on THIS op
      // when nothing later also touches conflicts — see
      // computeGraphReversal's doc comment and conflicts.resolve()'s
      // matching `conflictsSnapshotAfter`, which this mirrors.
      const conflictsSnapshotAfter = {
        conflicts: Object.fromEntries(conflicts.conflicts),
        fileConflicts: Object.fromEntries(conflicts.fileConflicts),
      };

      // Record operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: `move change ${changeId.slice(0, 8)} to ${newParent.slice(0, 8)}`,
        parents: [],
        changeSnapshot: { ...changeSnapshot, ...recorded },
        conflictsSnapshot,
        conflictsSnapshotAfter,
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: await computeCurrentHeads(),
          workingCopy: workingCopy.getCurrentChangeId(),
          fileSnapshot: fileSnapshotBefore,
        },
      });

      // A checked-out change's files on disk are its content: bring them in
      // line with the rebased snapshot (markers included), tracked, so the
      // next command's auto-snapshot finds nothing to re-record.
      if (contentChanged) await checkOutAgain(changeSnapshot);

      return { ...change, conflicts: await withChanges(detectedConflicts) };
    },

    /**
     * @deprecated Use moveFile() for files or moveChange() for history operations
     * Move operation - delegates to moveFile or moveChange based on arguments
     * @param {Record<string, any>} args
     */
    async move(args) {
      if (!args || typeof args !== 'object') {
        throw new JJError('INVALID_ARGUMENT', 'Missing or invalid arguments', {
          suggestion:
            'Use moveFile({ from, to }) for files or moveChange({ changeId, newParent }) for history',
        });
      }

      // Detect operation type based on arguments
      const isHistoryOp = this._detectHistoryOperation(args);

      if (isHistoryOp) {
        return await this.moveChange(args);
      } else {
        return await this.moveFile(args);
      }
    },

    /**
     * Detect if move operation is for history (rebase) or files
     *
     * @private
     * @param {Record<string, any>} args - Move arguments
     * @returns {boolean} True if history operation, false if file operation
     */
    _detectHistoryOperation(args) {
      // Explicit history operation indicators
      if (args.paths || args.changeId || args.newParent) {
        return true;
      }

      // If only from/to are present, check if they look like change IDs
      if (args.from && args.to && !args.changeId && !args.newParent && !args.paths) {
        // Change IDs are 32-character hex strings
        const changeIdPattern = /^[0-9a-f]{32}$/;
        const fromLooksLikeChangeId = changeIdPattern.test(args.from);
        const toLooksLikeChangeId = changeIdPattern.test(args.to);

        // If both look like change IDs, it's likely a history operation
        // However, we err on the side of file operations to be safe
        // Users should use explicit { changeId, newParent } for clarity
        if (fromLooksLikeChangeId && toLooksLikeChangeId) {
          // This is ambiguous - throw a helpful error
          throw new JJError(
            'AMBIGUOUS_OPERATION',
            'Ambiguous move operation: arguments look like change IDs',
            {
              suggestion:
                "Use { changeId, newParent } for history operations or ensure file paths don't match change ID pattern",
              args,
            }
          );
        }

        return false; // Treat as file operation
      }

      return false;
    },

    /**
     * Remove a file from the working copy
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<Object>} Information about the removed file
     */
    async remove(args) {
      if (!args || !args.path) {
        throw new JJError('INVALID_ARGUMENT', 'Missing path argument', {
          suggestion: 'Provide a path for the file to remove',
        });
      }

      validatePath(args.path);
      args = { ...args, path: withoutTrailingSlash(args.path) };
      await workingCopy.load();
      assertInSparse([args.path]);
      const fullPath = `${dir}/${args.path}`;

      await resolveInRepository(args.path);

      // Get file stats before removing
      const stats = await lstat(fs, fullPath);
      if (stats.isDirectory()) {
        throw new JJError('INVALID_PATH', `Cannot remove ${args.path}: it is a directory`, {
          path: args.path,
          suggestion: 'Call remove() for each file in it',
        });
      }

      const fileSnapshotBefore = await snapshotFilesystem({
        replaces: [args.path],
      });

      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: `remove ${args.path}`,
        parents: [],
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: await computeCurrentHeads(),
          workingCopy: workingCopy.getCurrentChangeId(),
          fileSnapshot: fileSnapshotBefore,
        },
      });

      // Remove the file
      await fs.promises.unlink(fullPath);

      // Untrack from working copy
      await workingCopy.load();
      await workingCopy.untrackFile(args.path);

      // Return information about the removed file
      return {
        path: args.path,
        size: stats.size,
        mode: stats.mode,
        mtime: stats.mtime,
      };
    },

    /**
     * Describe the working copy change
     * @param {Record<string, any>} [args]
     */
    async describe(args = {}) {
      // Documented option is `changeId`; `revision` is the older spelling.
      const named = args.revision || args.changeId || args.change;
      if (named) args = { ...args, revision: named };

      await graph.load();
      await workingCopy.load();
      await userConfig.load();

      // v1.6: pick up files created/changed on disk out-of-band so they are
      // captured by this describe (unless another change is targeted).
      if (!args.revision || args.revision === workingCopy.getCurrentChangeId()) {
        await autoSnapshotWorkingCopy();
      }

      // Support describing specific revision (not just working copy)
      const targetChangeId = args.revision || workingCopy.getCurrentChangeId();
      const change = await graph.getChange(targetChangeId);
      const user = /** @type {any} */ (userConfig.getUser());

      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${targetChangeId} not found`, {
          changeId: targetChangeId,
        });
      }

      // Only snapshot filesystem if describing working copy
      const isWorkingCopy = targetChangeId === workingCopy.getCurrentChangeId();
      const fileSnapshotBefore = isWorkingCopy ? await snapshotFilesystem() : null;

      // Snapshot the change record itself from BEFORE this operation mutates
      // it in place, so undo() can restore ChangeGraph content (not just
      // on-disk files/working-copy pointer) — mirrors fileSnapshotBefore above.
      const changeSnapshot = { [targetChangeId]: structuredClone(change) };

      // Dispatch change:updating event (preventable)
      await dispatchEventAsync(jj, 'change:updating', {
        operation: 'describe',
        changeId: targetChangeId,
        change,
        message: args.message,
        timestamp: new Date().toISOString(),
      });

      // First, as it can fail, and nothing may be changed then.
      // Only snapshot files if describing working copy AND preserveSnapshot is not true
      if (isWorkingCopy && !args.preserveSnapshot) {
        // Snapshot current file contents for conflict detection
        // This allows us to load file contents during merge/rebase
        // Throw on file read errors - don't silently skip
        const fileSnapshot = await snapshotFilesystem({
          onUnreadable: (filePath, error) => {
            throw snapshotFailed(filePath, error);
          },
        });
        await recordFiles(change, fileSnapshot);
      }

      // Update description
      if (args.message !== undefined) {
        change.description = args.message;
        change.timestamp = new Date().toISOString();
      }

      // Update metadata
      if (args.metadata !== undefined) {
        change.metadata = args.metadata;
      }

      // Save the updated change (middleware will sync to Git)
      await graph.updateChange(change);
      await carryUp(targetChangeId, changeSnapshot);

      // Record operation with filesystem snapshot from BEFORE operation
      const record = async () => {
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: {
            name: user.name,
            email: user.email,
            hostname: 'localhost',
          },
          description: `describe change ${targetChangeId.slice(0, 8)}`,
          parents: [],
          // Snapshot of the affected ChangeGraph node from BEFORE this
          // operation ran, so undo() can restore in-place content mutations
          // (e.g. the description change below) — not just files/pointers.
          changeSnapshot,
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [targetChangeId],
            workingCopy: workingCopy.getCurrentChangeId(),
            fileSnapshot: fileSnapshotBefore, // Store filesystem state from before operation
          },
        });
      };
      // commit() records it together with the new change.
      const join = /** @type {any} */ (args)[JOINED];
      if (join) join({ changeSnapshot, record });
      else await record();

      // Dispatch change:updated event (informational)
      await dispatchEventAsync(
        jj,
        'change:updated',
        {
          operation: 'describe',
          changeId: targetChangeId,
          change,
          timestamp: new Date().toISOString(),
        },
        { cancelable: false }
      );

      return change;
    },

    /**
     * Edit change metadata without modifying content
     *
     * Allows updating author, committer, description, and optionally regenerating the change ID.
     * The file content and snapshot remain unchanged.
     *
     * @param {Record<string, any>} [args={}] - Arguments
     * @returns {Promise<Object>} Updated change object
     */
    async metaedit(args = {}) {
      // Normalize: accept 'change' / 'changeId' as aliases for 'revision'
      if (args.change && !args.revision) {
        args = { ...args, revision: args.change };
      }
      if (args.changeId && !args.revision) {
        args = { ...args, revision: args.changeId };
      }

      // Normalize: accept 'message' as alias for 'description'
      if (args.message && !args.description) {
        args = { ...args, description: args.message };
      }

      await graph.load();
      await workingCopy.load();
      await userConfig.load();

      // Determine which change to edit
      const changeId = args.revision || workingCopy.getCurrentChangeId();
      const change = await graph.getChange(changeId);
      const user = /** @type {any} */ (userConfig.getUser());

      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${changeId} not found`);
      }

      // Validate that at least one metadata field is being updated
      const hasAuthor = args.author && (args.author.name || args.author.email);
      const hasCommitter = args.committer && (args.committer.name || args.committer.email);
      const hasResetChangeId = args.resetChangeId === true;
      const hasDescription = args.description !== undefined;

      if (!hasAuthor && !hasCommitter && !hasResetChangeId && !hasDescription) {
        throw new JJError('INVALID_ARGUMENT', 'No metadata provided to update', {
          suggestion: 'Provide author, committer, description, or resetChangeId: true',
        });
      }

      // Store old change ID for potential regeneration
      const _oldChangeId = change.changeId;

      // Update author if provided
      if (args.author) {
        if (!change.author) {
          change.author = {
            name: user.name,
            email: user.email,
            timestamp: new Date().toISOString(),
          };
        }
        if (args.author.name !== undefined) {
          change.author.name = args.author.name;
        }
        if (args.author.email !== undefined) {
          change.author.email = args.author.email;
        }
        // Update timestamp to reflect the metadata change
        change.author.timestamp = new Date().toISOString();
      }

      // Update committer if provided
      if (args.committer) {
        if (!change.committer) {
          change.committer = {
            name: user.name,
            email: user.email,
            timestamp: new Date().toISOString(),
          };
        }
        if (args.committer.name !== undefined) {
          change.committer.name = args.committer.name;
        }
        if (args.committer.email !== undefined) {
          change.committer.email = args.committer.email;
        }
        change.committer.timestamp = new Date().toISOString();
      }

      // Update description if provided
      if (args.description !== undefined) {
        change.description = args.description;
      }

      // Regenerate change ID if requested
      if (args.resetChangeId) {
        // For now, resetChangeId is not fully implemented as it requires complex graph operations
        // Future implementation would need to handle:
        // - Updating all children to point to new change ID
        // - Updating all bookmarks pointing to old change ID
        // - Updating operation log references
        throw new JJError('UNSUPPORTED_OPERATION', 'resetChangeId is not yet implemented', {
          feature: 'metaedit resetChangeId',
          reason: 'Requires complex graph manipulation to update all references',
          suggestion: 'Create a new change with desired metadata instead',
        });
      }

      // Update the existing change
      await graph.updateChange(change);

      // Record operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: { name: user.name, email: user.email, hostname: 'localhost' },
        description: `metaedit change ${changeId.slice(0, 8)}`,
        parents: [],
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: [changeId],
          workingCopy: workingCopy.getCurrentChangeId(),
        },
      });

      return change;
    },

    /**
     * Create a new change
     *
     * @param {Record<string, any>} [args={}] - Arguments
     * @returns {Promise<Object>} The new change object including changeId, description, parents, author, and timestamp
     */
    async new(args = {}) {
      await graph.load();
      await workingCopy.load();
      await userConfig.load();

      // Determine parents
      let parents;
      if (args.insertAfter) {
        parents = [args.insertAfter];
      } else if (args.insertBefore) {
        const targetChange = await graph.getChange(args.insertBefore);
        if (!targetChange) {
          throw new JJError('CHANGE_NOT_FOUND', `Change ${args.insertBefore} not found`);
        }
        parents = await parentsOf(targetChange);
      } else if (args.parents) {
        parents = Array.isArray(args.parents) ? [...new Set(args.parents)] : [args.parents];
      } else if (args.from) {
        parents = [args.from];
      } else {
        parents = [workingCopy.getCurrentChangeId()];
      }
      for (const id of parents || []) await assertChange(id);
      if (args.insertBefore) {
        const target = args.insertBefore;
        await assertChange(target);
        const isLoop = (/** @type {string} */ id) =>
          id === target || graph.getAncestors(id).includes(target);
        if (parents.some(isLoop)) {
          throw new JJError(
            'INVALID_OPERATION',
            `Cannot insert a change after ${args.insertAfter.slice(0, 8)} and before ` +
              `${target.slice(0, 8)}: that one is below it already`,
            {
              insertAfter: args.insertAfter,
              insertBefore: target,
              suggestion: 'insertAfter names the lower change, and insertBefore the upper one',
            }
          );
        }
      }

      const first = parents?.length > 0 ? await graph.getChange(parents[0]) : null;
      /** @type {Record<string, string>} */
      let checkedOut = {};
      for (const id of parents || []) {
        checkedOut = { ...(await filesOf(await graph.getChange(id))), ...checkedOut };
      }

      // Snapshot filesystem BEFORE operation (for undo). With preserveSnapshot the
      // change does not get these files, and the checkout below replaces them, so
      // the operation is then the only place that has them.
      // With files that nothing tracks and the checkout below would write over.
      const fileSnapshot = await snapshotFilesystem({ also: checkedOut });
      /** @type {Record<string, any>} */
      const changeSnapshot = {};
      if (!args.preserveSnapshot) {
        // Update current working copy change with the file snapshot
        // This ensures files written before jj.new() are captured
        const currentChangeId = workingCopy.getCurrentChangeId();
        const currentChange = await graph.getChange(currentChangeId);
        if (currentChange && fileSnapshot) {
          // Snapshot BEFORE mutating so undo()/redo() can revert this
          // in-place update too, not just the pointer/new-change creation
          // below — see issue #29.
          changeSnapshot[currentChangeId] = structuredClone(currentChange);
          await recordFiles(currentChange, fileSnapshot);
          await graph.updateChange(currentChange);
          // The edit goes with the change that abandon() abandons.
          const joinedTo = /** @type {any} */ (args)[JOINED];
          if (!joinedTo || joinedTo.isCarriedUp) {
            await carryUp(currentChangeId, changeSnapshot);
          }
        }
      }

      const newChangeId = generateChangeId();
      const user = /** @type {any} */ (userConfig.getUser());

      // Initialize with parent's file snapshot
      /** @type {Record<string, string>} */
      let initialSnapshot = {};
      // Again, as it can have got the files above.
      if (first) initialSnapshot = { ...(await filesOf(await graph.getChange(parents[0]))) };
      const merged =
        first && parents.length > 1
          ? await mergeParents(parents, { id: newChangeId, complete: true })
          : null;
      if (merged) initialSnapshot = merged.fileSnapshot;

      const newChange = {
        changeId: newChangeId,
        commitId: '0000000000000000000000000000000000000000', // Placeholder
        parents: parents,
        tree: '0000000000000000000000000000000000000000', // Empty tree
        author: {
          name: user.name,
          email: user.email,
          timestamp: new Date().toISOString(),
        },
        committer: {
          name: user.name,
          email: user.email,
          timestamp: new Date().toISOString(),
        },
        description: args.message || '(no description)',
        timestamp: new Date().toISOString(),
        fileSnapshot: initialSnapshot, // Initialize with parent's snapshot
        ...(merged && { executables: merged.executables, isMerged: true }),
        ...(merged && gitBackend?.readCommitFiles && { outsideSparse: merged.submodules }),
        // Issue #43(2): marks this as an internal, synthetic artifact
        // rather than something the user actually created, so the revset
        // engine's orphan-visibility filter (_computeHiddenOrphans) can
        // still hide it after it's un-referenced by a later undo()/
        // operations.restore(), even if some out-of-band mutation (e.g.
        // write()+snapshot() before the undo unwinds this far) has since
        // made it look "non-empty" relative to its parent. A real
        // description (args.message, or a later describe()) still makes
        // it visible regardless, via the UNDESCRIBED check.
        autoCreated: true,
      };

      // Dispatch change:creating event (preventable)
      await dispatchEventAsync(jj, 'change:creating', {
        operation: 'new',
        changeId: newChangeId,
        parents: parents,
        change: newChange,
        message: args.message,
        timestamp: new Date().toISOString(),
      });

      await graph.addChange(newChange); // Middleware will sync to Git
      const newConflicts = await storeConflicts(merged?.conflicts || []);

      // As in jj, the new change takes the place of its own parents below the target. The other
      // parents of that stay.
      if (args.insertBefore) {
        const targetChange = await graph.getChange(args.insertBefore);
        const old = structuredClone(targetChange);
        const under = (await parentsOf(targetChange)).map((/** @type {string} */ id) =>
          parents.includes(id) ? newChangeId : id
        );
        const targetParents = [...new Set([...under, newChangeId])];
        const was = await mergeParents(madeFrom(old));
        targetChange.parents = targetParents;
        if (targetParents.length > 1 && !(old.parents?.length > 1)) targetChange.isMerged = true;
        const now = await mergeParents(madeFrom(targetChange), { id: old.changeId });
        // Not for a change imported from Git that has its history in the commit only.
        const isMoved =
          (old.parents?.length > 0 || !(old.importedParents?.length > 0)) &&
          !isSameContent(was, now);
        if (isMoved) {
          await conflicts.load();
          const own = await contentOf(old);
          const replayed = await mergeFiles(
            { id: old.parents?.[0], files: was.fileSnapshot },
            { id: old.changeId, files: own.fileSnapshot, executables: own.executables },
            { id: newChangeId, files: now.fileSnapshot, executables: now.executables }
          );
          targetChange.fileSnapshot = replayed.files;
          targetChange.executables = replayed.conflicts.reduce(
            keptExecutables,
            replayExecutables(own, was, now)
          );
          newConflicts.push(...(await storeConflicts(now.conflicts)), ...replayed.conflicts);
        }
        await graph.updateChange(targetChange);
        /** @type {Record<string, any>} */
        const above = { [old.changeId]: old };
        if (isMoved) newConflicts.push(...(await rebaseChangesAbove(above, [old.changeId])));
        for (const [id, record] of Object.entries(above)) changeSnapshot[id] ??= record;
      }

      await workingCopy.setCurrentChange(newChangeId);

      const joined = /** @type {any} */ (args)[JOINED];
      if (joined) await joined.apply(changeSnapshot);

      // Record operation with filesystem snapshot
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: {
          name: user.name,
          email: user.email,
          hostname: 'localhost',
        },
        description: joined?.description || `new change ${newChangeId.slice(0, 8)}`,
        parents: [],
        // See issue #29: lets undo()/redo()/operations.restore() reverse
        // the existing records this op updated in place (the old
        // working-copy change's refreshed fileSnapshot, and insertBefore's
        // target's reparented parents). The newly created change itself
        // (newChangeId) is intentionally NOT torn down on undo — see
        // computeGraphReversal's doc comment.
        changeSnapshot,
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: joined || args.insertBefore ? await computeCurrentHeads() : [newChangeId],
          workingCopy: newChangeId,
          fileSnapshot, // Store filesystem state before operation
        },
      });

      // Sync the working directory to the new change's snapshot: write
      // everything it has AND remove anything it doesn't (issue #30 — this
      // used to never touch disk at all, so `new({ parents: [...] })`
      // targeting anything other than the current head silently left the
      // OLD working copy's files in place instead of checking out the new
      // parent's).
      await warnKept(
        await syncWorkingCopyFiles(
          initialSnapshot,
          /** @type {any} */ (newChange).legacySnapshot,
          fileSnapshot,
          /** @type {any} */ (newChange).executables
        )
      );

      // Dispatch change:created event (informational)
      await dispatchEventAsync(
        jj,
        'change:created',
        {
          operation: 'new',
          changeId: newChangeId,
          parents: parents,
          change: newChange,
          timestamp: new Date().toISOString(),
        },
        { cancelable: false }
      );

      if (newConflicts.length === 0) return newChange;
      return { ...newChange, conflicts: await withChanges(newConflicts) };
    },

    /**
     * Get working copy status
     */
    async status() {
      await graph.load();
      await workingCopy.load();
      await conflicts.load();

      // Dirty tracked files (computed before reconciling so modifications to
      // already-tracked files are still reported).
      await dropIgnored();
      const modified = await workingCopy.getModifiedFiles();

      // v1.6: snapshot the working directory so files added/removed on disk
      // out-of-band show up in status.
      const snap = await autoSnapshotWorkingCopy();

      const currentChangeId = workingCopy.getCurrentChangeId();
      const change = await graph.getChange(currentChangeId);
      // Files written through write() are already tracked, so the disk walk
      // does not flag them; compare content with what the change records.
      const changed = new Set(modified);
      const added = new Set(snap ? snap.added : []);
      const recorded = (change && change.fileSnapshot) || {};
      const { fileSnapshot: now } = await contentWith(change, await snapshotFilesystem());
      for (const [filePath, content] of Object.entries(now)) {
        if (entryOf(recorded, filePath) === undefined) added.add(filePath);
        else if (recorded[filePath] !== content) changed.add(filePath);
      }
      // Only show unresolved conflicts in status
      const activeConflicts = await withChanges(openConflicts());

      return {
        workingCopy: change,
        modified: [...changed].filter((filePath) => !added.has(filePath)),
        added: [...added],
        removed: snap ? snap.deleted : [],
        notRecorded: [...workingCopy.refused, ...Object.keys(workingCopy.own)],
        conflicts: activeConflicts,
      };
    },

    /**
     * Explicitly snapshot the working directory (v1.6).
     *
     * Walks the working copy on disk and reconciles tracked file state and the
     * working-copy change's content, picking up files created/modified/deleted
     * outside of jj.write() (editor, shell, git checkout). This runs
     * automatically before status/describe/diff/read/file.* unless the repo was
     * created with `{ autoSnapshot: false }`; call this to trigger it manually.
     *
     * @returns {Promise<{added: string[], modified: string[], deleted: string[]}>}
     */
    async snapshot() {
      await graph.load();
      await workingCopy.load();
      await findSubmodules();
      const result = await workingCopy.snapshot();

      // Disk content itself is not mutated by this call (it's a read,
      // not a write) — the same value is therefore valid both as the
      // refreshed change.fileSnapshot AND as the recorded operation's
      // `view.fileSnapshot` "before" value (nothing on disk changes
      // between the two).
      const wcId = workingCopy.getCurrentChangeId();
      const currentDiskSnapshot = await snapshotFilesystem();

      // Refresh the working-copy change's content snapshot from disk.
      /** @type {Record<string, any>} */
      const changeSnapshot = {};
      try {
        const change = await graph.getChange(wcId);
        if (change) {
          // Snapshot BEFORE mutating so undo()/redo()/operations.restore()
          // can reverse this content refresh — see issue #43(1):
          // snapshot() previously mutated `change.fileSnapshot` in place
          // with no "before" capture and recorded no operation at all, so
          // computeGraphReversal() had nothing to find for this changeId
          // if a restore()/undo() landed between an out-of-band edit and
          // the next real command.
          changeSnapshot[wcId] = structuredClone(change);
          await recordFiles(change, currentDiskSnapshot);
          await graph.updateChange(change);

          // Issue #45: if the working-copy change isn't a leaf (e.g. we
          // edit()'d into an older change earlier in the session), its
          // descendants' fileSnapshot still reflects the OLD content and
          // needs to be rebased onto the content just committed above —
          // matching real jj's automatic rebase-on-edit. edit() itself is a
          // pure checkout and never mutates content, so this is the actual
          // moment content changes and the right place to propagate.
          // Issue #48 (R1/R3): a rebased descendant's pre-rebase state is
          // captured into the SAME op this method records below.
          await carryUp(wcId, changeSnapshot);
        }
      } catch {
        // Best-effort content refresh (including descendant propagation).
      }

      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: 'snapshot working copy',
        parents: [],
        changeSnapshot,
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: await computeCurrentHeads(),
          workingCopy: wcId,
          fileSnapshot: currentDiskSnapshot,
        },
      });

      return result;
    },

    /**
     * Get repository statistics and analytics
     *
     * @returns {Promise<Object>} Repository statistics
     */
    async stats() {
      await graph.load();
      await workingCopy.load();
      await oplog.load();
      await userConfig.load();
      await bookmarks.load();

      const all = graph.getAll();
      const ops = await oplog.list();
      const currentUser = /** @type {any} */ (userConfig.getUser());

      // Count by author
      /** @type {Record<string, any>} */
      const authorCounts = {};
      for (const change of all) {
        if (!change.abandoned && change.author) {
          const author = change.author.email || change.author.name;
          authorCounts[author] = (authorCounts[author] || 0) + 1;
        }
      }

      // Count files
      const allFiles = new Set();
      for (const change of all) {
        if (change.fileSnapshot) {
          for (const file of Object.keys(change.fileSnapshot)) {
            allFiles.add(file);
          }
        }
      }

      // Count merge commits
      const mergeCommits = all.filter(
        (/** @type {any} */ c) => c.parents && c.parents.length > 1
      ).length;

      // Count empty commits
      const emptyCommits = (await revset.evaluate('empty()')).length;

      // Count abandoned
      const abandonedCount = all.filter((/** @type {any} */ c) => c.abandoned).length;

      // My commits
      const myCommits = all.filter(
        (/** @type {any} */ c) =>
          c.author &&
          !c.abandoned &&
          (c.author.email === currentUser.email || c.author.name === currentUser.name)
      ).length;

      // Get bookmark statistics
      const allBookmarks = await bookmarks.list();
      const localBookmarks = allBookmarks.filter((b) => !b.remote);
      const remoteBookmarks = allBookmarks.filter((b) => b.remote);

      return {
        changes: {
          total: all.length,
          active: all.length - abandonedCount,
          abandoned: abandonedCount,
          merges: mergeCommits,
          empty: emptyCommits,
          mine: myCommits,
          byAuthor: authorCounts,
        },
        authors: {
          total: Object.keys(authorCounts).length,
          breakdown: authorCounts,
        },
        files: {
          total: allFiles.size,
          list: Array.from(allFiles).sort(),
          byExtension: {}, // Add file extension breakdown
        },
        bookmarks: {
          total: allBookmarks.length,
          local: localBookmarks.length,
          remote: remoteBookmarks.length,
        },
        operations: {
          total: ops.length,
          latest: ops[ops.length - 1]?.description || 'none',
        },
        currentUser: {
          name: currentUser.name,
          email: currentUser.email,
        },
      };
    },

    /**
     * View change history
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<Array<any>|number>} Array of changes or count if args.count is true
     */
    async log(args = {}) {
      await graph.load();
      await workingCopy.load();

      return await pickLog(revset, args);
    },

    /**
     * Show detailed information about a specific change
     *
     * @param {Record<string, any>} [args={}] - `change`, or `changeId`: default `@`
     * @returns {Promise<Object>} Detailed change information
     */
    async show(args = {}) {
      const isObject = args !== null && typeof args === 'object';
      const named = isObject ? ['change', 'changeId'].filter((name) => name in args) : [];
      // Not `@` for a variable that has nothing in it, or for a name that is not known.
      const isEmpty = isObject && Object.keys(args).length === 0;
      if (named.some((name) => !args[name]) || (named.length === 0 && !isEmpty)) {
        throw new JJError('INVALID_ARGUMENT', `Missing ${named[0] || 'change'} argument`, {
          suggestion: 'Provide { change: changeId }, or nothing for the working copy',
        });
      }
      if (named.length === 2 && args.change !== args.changeId) {
        throw new JJError('INVALID_ARGUMENT', '`change` and `changeId` name two changes', {
          suggestion: 'Provide one of them',
        });
      }
      args = { change: args.change || args.changeId || '@' };

      await graph.load();

      // Resolve revset if needed
      let changeId = args.change;
      if (args.change === '@') {
        await workingCopy.load();
        changeId = workingCopy.getCurrentChangeId();
      } else {
        // Try to resolve as revset
        try {
          const changes = await resolveChanges(args.change);
          if (changes.length > 1) {
            // An id-prefix (or other) revset that matches more than one
            // change must not silently pick a "winner" — see issue #13.
            throw new JJError(
              'AMBIGUOUS_ID',
              `"${args.change}" is ambiguous: it resolves to ${changes.length} changes (${changes.join(', ')})`,
              {
                expression: args.change,
                matches: changes,
                suggestion: 'Use a longer prefix or an exact change ID to disambiguate',
              }
            );
          }
          if (changes.length > 0) {
            changeId = changes[0];
          }
        } catch (error) {
          if (error instanceof JJError && error.code === 'AMBIGUOUS_ID') {
            throw error;
          }
          // Not a valid revset expression - use args.change as-is (e.g. a
          // literal change ID that revset parsing rejected).
        }
      }

      const change = await graph.getChange(changeId);
      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${changeId} not found`);
      }

      // Get additional context
      const children = seenGraph.getChildren(change.changeId);
      await oplog.load();
      await bookmarks.load();

      // Find bookmarks pointing to this change
      const allBookmarks = await bookmarks.list();
      const changeBookmarks = allBookmarks
        .filter((b) => b.changeId === change.changeId)
        .map((b) => b.name);

      // Find operations that modified this change
      const ops = await oplog.list();
      const relatedOps = ops.filter(
        (op) =>
          op.view &&
          (op.view.workingCopy === change.changeId ||
            (op.view.heads && op.view.heads.includes(change.changeId)))
      );

      return {
        ...change,
        ...(history && { parents: seenGraph.getParents(change.changeId) }),
        children,
        bookmarks: changeBookmarks,
        operations: relatedOps.map((op) => ({
          id: op.id,
          timestamp: op.timestamp,
          description: op.description,
        })),
      };
    },

    /**
     * Amend the working copy change
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<Object>} Updated change
     */
    async amend(args = {}) {
      // Amend is essentially the same as describe in JJ
      return await this.describe(args);
    },

    /**
     * Convenience: describe current change and create new one (jj commit)
     *
     * @param {Record<string, any>} [args={}] - Arguments
     * @returns {Promise<Object>} The newly created change
     */
    async commit(args = {}) {
      // One operation, so that one undo() takes it back (issue #80).
      /** @type {{ changeSnapshot: Record<string, any>, record: () => Promise<void> }} */
      let described = /** @type {any} */ (null);
      const change = /** @type {any} */ (
        await this.describe({
          message: args.message,
          author: args.author,
          metadata: args.metadata,
          preserveSnapshot: args.preserveSnapshot,
          [JOINED]: (/** @type {any} */ given) => (described = given),
        })
      );
      let isRecorded = false;
      try {
        return await this.new({
          message: args.nextMessage ?? args.newMessage,
          preserveSnapshot: args.preserveSnapshot,
          [JOINED]: {
            description: `commit change ${change.changeId.slice(0, 8)}`,
            isCarriedUp: true,
            apply: async (/** @type {Record<string, any>} */ changeSnapshot) => {
              Object.assign(changeSnapshot, described.changeSnapshot);
              isRecorded = true;
            },
          },
        });
      } catch (error) {
        // For example, a listener of change:creating refused the new change.
        if (!isRecorded) await described.record();
        throw error;
      }
    },

    /**
     * Edit a specific change (make it the working copy)
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<Object>} Information about the edited change including changeId, description, and file count
     */
    async edit(args) {
      // Normalize: accept both 'change' and 'changeId' parameters
      if (args && args.change && !args.changeId) {
        args = { ...args, changeId: args.change };
      }

      if (!args || !args.changeId) {
        throw new JJError('INVALID_ARGUMENT', 'Missing changeId argument', {
          suggestion: 'Provide a changeId (or change) to edit',
        });
      }

      await graph.load();
      await workingCopy.load();
      await userConfig.load();

      const change = await graph.getChange(args.changeId);
      const user = /** @type {any} */ (userConfig.getUser());
      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${args.changeId} not found`, {
          changeId: args.changeId,
        });
      }

      const describeEdited = (/** @type {any} */ edited) => ({
        changeId: edited.changeId,
        description: edited.description,
        parents: edited.parents,
        fileCount: Object.keys(edited.fileSnapshot || {}).length,
        timestamp: edited.timestamp,
      });

      const previousChangeId = workingCopy.getCurrentChangeId();

      // Already checked out: record what is on disk, as `jj edit @` does. Writing
      // the recorded files back would delete what no command has recorded yet.
      if (previousChangeId === args.changeId) {
        const { fileSnapshot: files } = await contentWith(change, await snapshotFilesystem());
        const recorded = change.fileSnapshot || {};
        const names = Object.keys({ ...recorded, ...files });
        if (names.some((name) => entryOf(files, name) !== entryOf(recorded, name))) {
          await this.snapshot();
        }
        return describeEdited(await graph.getChange(args.changeId));
      }

      /** @type {Record<string, any>} */
      const changeSnapshot = {};

      // Capture disk state right before we touch anything, for undo() —
      // see issue #29.
      const targetFiles = await filesOf(change);
      const fileSnapshotBeforeSwitch = await snapshotFilesystem({ also: targetFiles });

      // Commit the change being left: every tracked file on disk is its
      // content, as in new()/describe(). This used to first DELETE every
      // tracked file missing from the change's recorded fileSnapshot, as
      // "pollution" from an earlier checkout — but a switch now fully syncs
      // the working directory to its target (issue #30, below), so nothing
      // leaks that way any more, and what that cleanup actually deleted was
      // every new file write() had created in this change: write() tracks a
      // file without recording it in the change, so it is only committed
      // here, by the next command.
      const previousChange = await graph.getChange(previousChangeId);
      if (previousChange) {
        const isEmpty = Object.keys(fileSnapshotBeforeSwitch).length === 0;
        if (!isEmpty || Object.keys(workingCopy.own).length > 0) {
          changeSnapshot[previousChangeId] = structuredClone(previousChange);
          await recordFiles(previousChange, fileSnapshotBeforeSwitch);
          await graph.updateChange(previousChange);

          // Issue #45: this is the OTHER place a checked-out change's
          // content gets committed to the graph — not through snapshot()/
          // autoSnapshotWorkingCopy() at all, but here, inline, when
          // edit() leaves a change it was checked out on. If that change
          // isn't a leaf (we'd edit()'d into an ancestor), its descendants
          // still have the OLD content and need the same rebase-on-edit
          // treatment applied at the other two commit sites.
          //
          // Issue #48 (R1): pass `changeSnapshot` itself so every rebased descendant's pre-rebase state lands in the
          // SAME object this method already records into the op below —
          // previously only `previousChangeId`'s own before-state was
          // captured, so undo()/operations.restore() had no way to
          // reverse the descendant rebase itself.
          await carryUp(previousChangeId, changeSnapshot);
        }
      }

      // Dispatch workingcopy:switching event (preventable)
      await dispatchEventAsync(jj, 'workingcopy:switching', {
        operation: 'edit',
        fromChangeId: previousChangeId,
        toChangeId: args.changeId,
        change,
        timestamp: new Date().toISOString(),
      });

      // Set this change as the working copy
      await workingCopy.setCurrentChange(args.changeId);

      // Record operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: {
          name: user.name,
          email: user.email,
          hostname: 'localhost',
        },
        description: `edit change ${args.changeId.slice(0, 8)}`,
        parents: [],
        changeSnapshot,
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          // Issue #48: previously hardcoded to `[args.changeId]` -- correct
          // back when edit() was a pure checkout (the target WAS the only
          // thing that could plausibly have changed), but edit() now also
          // commits the change being left (see above), which can leave a
          // second, real, still-live tip that isn't the edit target at all
          // (e.g. `previousChangeId` itself, if it has no descendants).
          // Recording only the target here silently dropped that other
          // live head from `view.heads` -- see `_computeHiddenOrphans` in
          // revset-engine.js, which reads the latest op's `view.heads` as
          // one of its signals for "still actually in play."
          heads: await computeCurrentHeads(),
          workingCopy: args.changeId,
          fileSnapshot: fileSnapshotBeforeSwitch,
        },
      });

      // Fully sync the working directory to the target change's snapshot:
      // write everything it has AND remove anything it doesn't (issue #30
      // — this used to only overlay the target's files on top of whatever
      // was already on disk, so a file present in the PREVIOUS change but
      // absent from the target leaked into the next snapshot).
      /** @type {string[]} */
      let kept;
      try {
        kept = await syncWorkingCopyFiles(
          // The same change can have got new content by leaving the other one.
          change.fileSnapshot || targetFiles,
          change.legacySnapshot,
          fileSnapshotBeforeSwitch,
          await commitFiles.executables(change)
        );
      } catch (error) {
        throw new JJError('FILE_RESTORE_FAILED', `Failed to restore files: ${error.message}`, {
          originalError: error.message,
        });
      }

      // Dispatch workingcopy:switched event (informational)
      await dispatchEventAsync(
        jj,
        'workingcopy:switched',
        {
          operation: 'edit',
          fromChangeId: previousChangeId,
          toChangeId: args.changeId,
          change,
          timestamp: new Date().toISOString(),
        },
        { cancelable: false }
      );

      await warnKept(kept);
      return { ...describeEdited(change), ...reportKept(kept) };
    },

    /**
     * Undo last operation
     *
     * Reverts the most recent operation — including graph-rewriting ones
     * (squash/rebase/abandon/new/edit), not just working-copy/file state
     * (see issue #29). Matches real jj's progressive-undo semantics
     * (`jj-undo(1)`): called again with nothing else in between, it steps
     * one further operation into the past rather than undoing itself.
     *
     * Throws CANNOT_UNDO, and changes nothing, for an operation that cannot be
     * reverted (see assertUndoable()).
     *
     * @returns {Promise<Object>} Information about the undo including the undone operation and restored state
     */
    async undo() {
      await oplog.load();
      const ops = await oplog.list();
      if (ops.length === 0) {
        throw new JJError('NOTHING_TO_UNDO', 'No operations to undo');
      }

      const targetOp = resolveUndoTarget(ops);
      const landingOpId = targetOp.parents && targetOp.parents[0];
      const landingOp = landingOpId ? ops.find((op) => op.id === landingOpId) : null;
      assertUndoable(targetOp, landingOp);

      const reversal = await computeGraphReversal(ops, landingOp);
      const head = ops[ops.length - 1];
      const sinceUndo = ops.slice(ops.findIndex((op) => op.id === head.redoOf));
      if (
        reversal.fileSnapshot &&
        head.eventType === 'redo' &&
        sinceUndo.every(isUndoOrRedo) &&
        // The undo() before it can have gone further back than this one.
        !oplog.relinked.has(targetOp.id) &&
        head.view?.fileSnapshot
      ) {
        // This goes back to where the redo started, so with what was edited there and no
        // other operation has.
        reversal.fileSnapshot = head.view.fileSnapshot;
        reversal.untracked = head.untracked || [];
        reversal.own = head.own || {};
        reversal.executables = head.executables;
        reversal.touched = [...(head.untracked || []), ...(head.created || [])];
        reversal.legacyFiles = head.snapshotFormat !== SNAPSHOT_FORMAT;
      }
      const landingView = landingOp.view || {};
      await graph.load();
      await settleLegacyFiles(reversal, landingView.workingCopy);
      await assertFilesRestorable(reversal.fileSnapshot, reversal.legacyFiles);

      // Capture EXACTLY what's about to be overwritten, from ground truth,
      // before applying the reversal — this is what redo() re-applies
      // later. It can't just recompute "the state after targetOp" the way
      // undo() itself computes "the state after landingOp" (by scanning
      // for a LATER op that also touched the same changeId/files/
      // conflicts): that scan only works going backward, where "nothing
      // touched it since" means "it's already correct". Going forward,
      // "nothing touched it since targetOp" means the opposite — its
      // effect is still live and needs to be captured now, not rederived.
      await graph.load();
      const redoChangeSnapshot = pickChanges(Object.keys(reversal.changeSnapshotToApply));
      // Capture disk state right before this undo() runs. Used both as
      // `redoFileSnapshot` (for a later redo() — only meaningful when this
      // reversal actually touches files) AND, unconditionally, as THIS
      // undo operation's own `view.fileSnapshot` "before" value below —
      // see issue #43(1): undo()/redo()/operations.restore() used to
      // record `view: landingView` verbatim, i.e. reusing the LANDING
      // operation's own recorded fileSnapshot (disk state before THAT op
      // ran) instead of disk state before THIS undo ran. A later
      // restore()/undo() scanning forward past this one would then pick
      // up that stale, wrong snapshot instead of what was actually on disk
      // right before this undo executed.
      const diskSnapshotBeforeThisOp = await snapshotFilesystem({
        also: reversal.fileSnapshot,
        replaces: reversal.touched,
      });
      const redoFileSnapshot =
        reversal.fileSnapshot !== undefined ? diskSnapshotBeforeThisOp : undefined;
      let redoConflictsSnapshot;
      if (reversal.conflictsSnapshot !== undefined) {
        await conflicts.load();
        redoConflictsSnapshot = {
          conflicts: Object.fromEntries(conflicts.conflicts),
          fileConflicts: Object.fromEntries(conflicts.fileConflicts),
        };
      }

      const recordedBefore = await checkedOutFiles();
      if (landingView.workingCopy) {
        await workingCopy.setCurrentChange(landingView.workingCopy);
      }
      await applyGraphReversal(reversal);

      // Changes the undone operation created stay resolvable by ID but leave
      // log(), like the ones operations.restore() hides (issue #56).
      const hiddenChanges = [
        ...new Set([...(landingView.hiddenChanges || []), ...reversal.createdChanges]),
      ];

      // Record undo as its own operation (matching real jj) — tagged with
      // which operation it targeted so a following undo() can walk one
      // step further back (resolveUndoTarget) instead of toggling, and
      // carrying exactly what redo() needs to re-apply (captured above).
      //
      // Also record `changeSnapshot: redoChangeSnapshot` — the SAME
      // ground-truth-before-this-op values, but under the field name
      // computeGraphReversal() actually scans for. Without this, undo()
      // itself was the one mutating operation in the whole API that never
      // recorded its own changeSnapshot, so a LATER undo() targeting THIS
      // undo (to step back past it) had nothing to restore: it would
      // repoint the working copy and files, but leave whatever this
      // undo() overwrote (e.g. a change's description) exactly as this
      // undo() left it. See issue #37(a).
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: 'undo operation',
        eventType: 'undo',
        targetOpId: targetOp.id,
        undoneOpId: targetOp.id, // kept for API/type compatibility
        changeSnapshot: redoChangeSnapshot,
        redoChangeSnapshot,
        redoFileSnapshot,
        redoConflictsSnapshot,
        parents: [],
        view: {
          ...landingView,
          fileSnapshot: diskSnapshotBeforeThisOp,
          hiddenChanges,
        },
      });

      const kept =
        reversal.fileSnapshot === undefined
          ? []
          : await syncWorkingCopyFiles(
              reversal.fileSnapshot,
              reversal.legacyFiles,
              diskSnapshotBeforeThisOp,
              reversal.executables,
              {
                untracked: reversal.untracked,
                remove: reversal.touched,
                own: reversal.own,
                wayBack: 'redo()',
              }
            );
      kept.push(...(await deleteOutside([recordedBefore, await checkedOutFiles()])));
      await warnKept(kept);

      const restoredFileCount =
        reversal.fileSnapshot !== undefined ? Object.keys(reversal.fileSnapshot).length : 0;

      return {
        undoneOperation: {
          description: targetOp.description,
          timestamp: targetOp.timestamp,
          user: targetOp.user,
        },
        restoredState: {
          workingCopy: landingView.workingCopy,
          heads: landingView.heads,
          fileCount: restoredFileCount,
          ...reportKept(kept),
          ...reportLeftRefs(),
        },
      };
    },

    /**
     * Redo an operation previously undone with undo() (v1.5)
     *
     * Mirrors `jj redo` (jj v0.33): re-applies the operation that the most
     * recent not-yet-redone undo() reverted — including its graph rewrites,
     * not just working-copy/file state (see issue #29).
     *
     * @returns {Promise<Object>} Information about the redone operation
     */
    async redo() {
      await oplog.load();
      const ops = await oplog.list();

      // Operations already consumed by a prior redo.
      const alreadyRedone = new Set();
      for (const op of ops) {
        if (op.eventType === 'redo' && op.redoOf) {
          alreadyRedone.add(op.redoOf);
        }
      }

      // Find the most recent undo operation that has not yet been redone. What came after any
      // other operation is on top of new work, which it must not replace.
      let undoOp = null;
      for (let i = ops.length - 1; i >= 0 && isUndoOrRedo(ops[i]); i--) {
        if (ops[i].eventType === 'undo' && !alreadyRedone.has(ops[i].id)) {
          undoOp = ops[i];
          break;
        }
      }

      if (!undoOp) {
        throw new JJError('NOTHING_TO_REDO', 'No undone operations to redo', {
          suggestion:
            'redo() only reverses an undo() that no other operation came after. For an older one, ' +
            'see operations.list(), and operations.restore() to the operation before it',
        });
      }

      const undone = undoOp;
      const targetOpId = undoOp.targetOpId || undoOp.undoneOpId;
      const targetOp = targetOpId && ops.find((op) => op.id === targetOpId);
      const redoneView = (targetOp && targetOp.view) || {};
      const legacyFiles = undoOp.snapshotFormat !== SNAPSHOT_FORMAT;
      if (legacyFiles && undoOp.redoFileSnapshot) {
        await graph.load();
        const id = redoneView.workingCopy || workingCopy.getCurrentChangeId();
        const change = undoOp.redoChangeSnapshot?.[id] || baseGraph.nodes.get(id);
        const { fileSnapshot, untracked } = await withoutIgnored(undoOp.redoFileSnapshot, change);
        undoOp = { ...undoOp, redoFileSnapshot: fileSnapshot, untracked };
      }
      await assertFilesRestorable(undoOp.redoFileSnapshot, legacyFiles);

      // Capture disk state right before THIS redo() mutates it — see issue
      // #43(1)/the matching fix in undo(): `view: redoneView` below reuses
      // the ORIGINAL (re-applied) operation's own recorded pointers, but
      // its `fileSnapshot` sub-field must reflect disk state before THIS
      // redo ran, not before that original operation ran, or a later
      // restore()/undo() scanning forward past this redo would pick up a
      // stale, wrong snapshot.
      // Files that nothing tracked, and that the operation replaces or takes away again.
      const replaces = undoOp.redoFileSnapshot
        ? [
            ...(targetOp?.untracked || []),
            ...(targetOp?.created || []),
            ...(undoOp.untracked || []),
          ]
        : [];
      const diskSnapshotBeforeThisOp = await snapshotFilesystem({
        also: undoOp.redoFileSnapshot,
        replaces,
      });

      const recordedBefore = await checkedOutFiles();
      if (redoneView.workingCopy) {
        await workingCopy.setCurrentChange(redoneView.workingCopy);
      }

      // Re-apply exactly what this undo captured right before it reverted
      // things — NOT computeGraphReversal(ops, targetOp): that scans for a
      // LATER op touching the same changeId/files/conflicts, which is the
      // right question for undo() ("has anything since made my target
      // stale?") but the wrong one here — after an undo, NOTHING later
      // re-established targetOp's own effect, so there's nothing to find
      // by scanning forward. undo() captured it directly for exactly this
      // reason (see its own comment).
      await graph.load();

      // Capture ground truth right before overwriting, same as undo()
      // does for its own changeSnapshot (issue #37a) — lets a later
      // undo() targeting THIS redo op restore what redo() is about to
      // clobber, instead of finding no changeSnapshot at all.
      const undoChangeSnapshot = pickChanges(Object.keys(undoOp.redoChangeSnapshot || {}));

      if (legacyFiles) Object.values(undoOp.redoChangeSnapshot || {}).forEach(markLegacySnapshot);
      await putChanges(undoOp.redoChangeSnapshot || {});
      // What the undo recorded as the state before it is the state to return to.
      await applyState(undoOp.stateBefore || {});

      await conflicts.load();
      if (undoOp.redoConflictsSnapshot !== undefined) {
        conflicts.conflicts = new Map(Object.entries(undoOp.redoConflictsSnapshot.conflicts || {}));
        conflicts.fileConflicts = new Map(
          Object.entries(undoOp.redoConflictsSnapshot.fileConflicts || {})
        );
        await conflicts.save();
      }

      // Hidden now, except what the re-applied operation created or brought
      // back, plus what it hid. Changes created by operations that are still
      // undone stay hidden.
      const hiddenIn = (/** @type {any} */ op) => (op && op.view && op.view.hiddenChanges) || [];
      const landingOp = targetOp && ops.find((op) => op.id === targetOp.parents[0]);
      // One of 2.5.0 or earlier can have taken back more than one operation (issue #238).
      const hiddenBefore = hiddenIn(ops[ops.indexOf(undone) - 1]);
      const shown = new Set([
        ...((targetOp && targetOp.createdChanges) || []),
        ...hiddenIn(undone).filter((/** @type {string} */ id) => !hiddenBefore.includes(id)),
        ...hiddenIn(landingOp),
      ]);
      const hiddenChanges = [
        ...new Set([
          ...hiddenIn(ops[ops.length - 1]).filter((/** @type {string} */ id) => !shown.has(id)),
          ...hiddenIn(targetOp),
        ]),
      ];

      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: 'redo operation',
        eventType: 'redo',
        redoOf: undoOp.id,
        changeSnapshot: undoChangeSnapshot,
        // As the operation did, so undo() has to know them again.
        created: (targetOp?.created || []).filter(
          (/** @type {string} */ name) =>
            entryOf(diskSnapshotBeforeThisOp, name) === undefined &&
            entryOf(undoOp.redoFileSnapshot, name) !== undefined
        ),
        parents: [],
        view: {
          ...redoneView,
          fileSnapshot: diskSnapshotBeforeThisOp,
          hiddenChanges,
        },
      });

      const kept =
        undoOp.redoFileSnapshot === undefined
          ? []
          : await syncWorkingCopyFiles(
              undoOp.redoFileSnapshot,
              legacyFiles,
              diskSnapshotBeforeThisOp,
              undoOp.executables,
              { untracked: undoOp.untracked, remove: replaces, own: undoOp.own || {} }
            );
      kept.push(...(await deleteOutside([recordedBefore, await checkedOutFiles()])));
      await warnKept(kept);

      const restoredFileCount =
        undoOp.redoFileSnapshot !== undefined ? Object.keys(undoOp.redoFileSnapshot).length : 0;

      return {
        redoneOperation: {
          description: undoOp.description,
          undoneOpId: targetOpId,
        },
        restoredState: {
          workingCopy: redoneView.workingCopy,
          heads: redoneView.heads,
          fileCount: restoredFileCount,
          ...reportKept(kept),
          ...reportLeftRefs(),
        },
      };
    },

    /**
     * View operation log (operation history)
     *
     * @param {Record<string, any>} [opts] - Options
     * @returns {Promise<Array<any>>} Array of operations
     */
    async obslog(opts = {}) {
      await oplog.load();
      let operations = await oplog.list();

      // Support both changeId and change parameters
      const changeId = opts.changeId || opts.change;

      // Filter by change if specified
      if (changeId) {
        operations = operations.filter(
          (op) =>
            op.view &&
            (op.view.workingCopy === changeId ||
              (op.view.heads && op.view.heads.includes(changeId)))
        );
      }

      // Apply limit
      if (opts.limit && opts.limit > 0) {
        operations = operations.slice(-opts.limit);
      }

      // Transform to evolution events with operation field
      const events = operations.map((op) => ({
        eventType: op.eventType || 'modify',
        description: op.description,
        operation: op.id, // Add operation ID
        timestamp: op.timestamp,
        user: op.user,
      }));

      // Reverse to show newest first
      return events.reverse();
    },

    /**
     * Operations namespace for advanced operation log queries
     */
    operations: {
      /**
       * List all operations
       *
       * @param {Record<string, any>} [opts] - Options
       * @returns {Promise<Array<any>>} Array of operations
       */
      async list(opts = {}) {
        await oplog.load();
        // `oplog.list()` returns its OWN internal array by reference, not a
        // copy — discovered while fixing issue #48: calling this method
        // TWICE in the same session (e.g. once to capture a "before" op,
        // then again later to check what got recorded) used to reverse
        // that internal array a second time, silently un-reversing it and
        // scrambling the order any operation recorded in between landed
        // at. `.slice()` (with no args, i.e. a full copy) unconditionally,
        // before ever limiting or reversing, so `.reverse()` below always
        // mutates a throwaway copy — this method itself was the only
        // caller that needed to be non-destructive; `oplog.list()`'s own
        // contract (return the live list, oldest-first, for internal
        // reversal-computation callers like computeGraphReversal) is
        // unchanged.
        let ops = (await oplog.list()).slice();

        const offset = opts.offset || 0;
        if (offset > 0) ops = ops.slice(0, -offset);
        if (opts.limit && opts.limit > 0) {
          ops = ops.slice(-opts.limit);
        }

        return ops.reverse();
      },

      /**
       * View repository at a specific operation (time travel)
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Object>} Read-only repository view at that operation
       */
      async at(args) {
        if (!args || !args.operation) {
          throw new JJError('INVALID_ARGUMENT', 'Missing operation ID', {
            suggestion: 'Provide { operation: operationId }',
          });
        }

        await oplog.load();
        const ops = await oplog.list();
        const targetOp = ops.find((op) => op.id === args.operation);

        if (!targetOp) {
          throw new JJError('OPERATION_NOT_FOUND', `Operation ${args.operation} not found`);
        }

        // Create a read-only view at this operation
        return {
          async log(/** @type {Record<string, any>} */ logArgs = {}) {
            const found = await alone(async () => pickLog(await lookBack(targetOp), logArgs), true);
            // The records of the operation log are not for the caller to change.
            return structuredClone(found);
          },

          async status() {
            return {
              workingCopy: targetOp.view.workingCopy,
              operation: targetOp.id,
              timestamp: targetOp.timestamp,
              description: targetOp.description,
            };
          },

          // Other methods can be added as needed
        };
      },

      /**
       * Show changes in a specific operation (matches `jj operation show`)
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Object>} Operation details with changes made
       */
      async show(args) {
        if (!args || !args.operation) {
          throw new JJError('INVALID_ARGUMENT', 'Missing operation ID', {
            suggestion: 'Provide { operation: operationId }',
          });
        }

        await oplog.load();
        const ops = await oplog.list();
        const op = ops.find((o) => o.id === args.operation);

        if (!op) {
          throw new JJError('OPERATION_NOT_FOUND', `Operation ${args.operation} not found`);
        }

        // Get changes introduced by this operation
        await graph.load();
        const changes = [];
        if (op.view && op.view.heads) {
          for (const changeId of op.view.heads) {
            const change = await graph.getChange(changeId);
            if (change) {
              changes.push(change);
            }
          }
        }

        return {
          id: op.id,
          timestamp: op.timestamp,
          user: op.user,
          description: op.description,
          parents: op.parents || [],
          view: op.view,
          changes,
        };
      },

      /**
       * Compare repository state between two operations (matches `jj operation diff`)
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Object>} Differences between operations
       */
      async diff(args) {
        if (!args || !args.from || !args.to) {
          throw new JJError('INVALID_ARGUMENT', 'Missing from or to operation ID', {
            suggestion: 'Provide both { from: opId1, to: opId2 }',
          });
        }

        await oplog.load();
        const ops = await oplog.list();
        const fromOp = ops.find((o) => o.id === args.from);
        const toOp = ops.find((o) => o.id === args.to);

        if (!fromOp) {
          throw new JJError('OPERATION_NOT_FOUND', `Operation ${args.from} not found`);
        }
        if (!toOp) {
          throw new JJError('OPERATION_NOT_FOUND', `Operation ${args.to} not found`);
        }

        // Compare views
        const fromHeads = new Set(fromOp.view?.heads || []);
        const toHeads = new Set(toOp.view?.heads || []);

        const addedHeads = [...toHeads].filter((h) => !fromHeads.has(h));
        const removedHeads = [...fromHeads].filter((h) => !toHeads.has(h));

        // Compare bookmarks
        const fromBookmarks = fromOp.view?.bookmarks || {};
        const toBookmarks = toOp.view?.bookmarks || {};

        /** @type {Record<string, any>} */
        const bookmarkChanges = {};
        for (const name of new Set([...Object.keys(fromBookmarks), ...Object.keys(toBookmarks)])) {
          if (fromBookmarks[name] !== toBookmarks[name]) {
            bookmarkChanges[name] = {
              from: fromBookmarks[name],
              to: toBookmarks[name],
            };
          }
        }

        return {
          from: args.from,
          to: args.to,
          addedHeads,
          removedHeads,
          changes: [...addedHeads, ...removedHeads], // Combined for convenience
          bookmarkChanges,
          bookmarks: Object.keys(bookmarkChanges), // Array of changed bookmark names
          workingCopyChanged: fromOp.view?.workingCopy !== toOp.view?.workingCopy,
        };
      },

      /**
       * Restore repository to a specific operation (matches `jj operation restore`)
       *
       * Fully reverts everything recorded after the target operation —
       * including graph rewrites (squash/rebase/abandon/new/edit), working
       * copy files, and conflict state, not just bookmarks/the working-copy
       * pointer (see issue #29) — using the same reversal primitive as
       * undo()/redo().
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Object>} Restore result
       */
      async restore(args) {
        if (!args || !args.operation) {
          throw new JJError('INVALID_ARGUMENT', 'Missing operation ID', {
            suggestion: 'Provide { operation: operationId }',
          });
        }

        await oplog.load();
        const ops = await oplog.list();
        const targetOp = ops.find((o) => o.id === args.operation);

        if (!targetOp) {
          throw new JJError('OPERATION_NOT_FOUND', `Operation ${args.operation} not found`);
        }

        // Checked before anything below changes.
        const reversal = await computeGraphReversal(ops, targetOp);
        await graph.load();
        await settleLegacyFiles(reversal, targetOp.view?.workingCopy);
        await assertFilesRestorable(reversal.fileSnapshot, reversal.legacyFiles);

        // Capture disk state right before THIS restore() mutates it — see
        // issue #43(1)/the matching fix in undo()/redo(): recording
        // `view: targetOp.view` verbatim reused targetOp's OWN recorded
        // `fileSnapshot` (disk state before targetOp ran), not disk state
        // before THIS restore ran. A later restore()/undo() scanning
        // forward past this one would then pick up that stale, wrong
        // snapshot instead of what was actually on disk right before this
        // restore executed — this is exactly the "forward restore to
        // 'edit tip' lost style.css" repro.
        const diskSnapshotBeforeThisOp = await snapshotFilesystem({
          also: reversal.fileSnapshot,
          replaces: reversal.touched,
        });

        // Operations written by 1.15.0 or earlier say nothing about earlier
        // bookmarks except the ones the target itself set. Later versions
        // record them, and the reversal below brings all of them back.
        const legacy = ops.slice(ops.indexOf(targetOp) + 1).some((op) => !op.stateBefore);
        if (legacy && targetOp.view && targetOp.view.bookmarks) {
          await bookmarks.load();
          // Clear current bookmarks
          const currentBookmarks = await jj.bookmark.list();
          for (const bookmark of currentBookmarks) {
            if (bookmark.remote) continue;
            await bookmarks.delete(bookmark.name);
          }
          // Restore bookmarks from target operation
          for (const [name, changeId] of Object.entries(targetOp.view.bookmarks)) {
            await bookmarks.set(name, changeId);
          }
          await bookmarks.save();
        }

        const recordedBefore = await checkedOutFiles();
        // Restore working copy if specified
        if (targetOp.view && targetOp.view.workingCopy) {
          await workingCopy.load();
          await workingCopy.setCurrentChange(targetOp.view.workingCopy);
        }

        // `reversal` reverts the change graph, working-copy files, and conflict
        // state to exactly what they were right after targetOp ran.

        // Capture ground truth for every changeId this restore is about to
        // overwrite, BEFORE applying the reversal — exactly like undo()
        // does for its own changeSnapshot. Without this, restore()'s own
        // oplog entry carried no changeSnapshot at all, so undoing the
        // restore itself had nothing to put back: a later undo() would
        // repoint the working copy and files, but leave whatever the
        // restore had just overwritten (e.g. a change's description)
        // exactly as the restore left it. See issue #37(a).
        await graph.load();
        const changeSnapshot = pickChanges(Object.keys(reversal.changeSnapshotToApply));

        await applyGraphReversal(reversal);

        // Restoring the view hides (not deletes) every change that was
        // created after targetOp and is not reachable from the restored
        // working copy / bookmarks / tags -- see issue #56. The list is
        // recorded in the view so it survives later operations, and so
        // undo()/redo() of the restore bring the changes back.
        const hiddenChanges = await computeRestoreHiddenChanges(ops, targetOp);

        const checkedOut = await graph.getChange(workingCopy.getCurrentChangeId());

        // Record this restoration as a new operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `restore to operation ${args.operation}`,
          parents: [],
          changeSnapshot,
          // This writes them and the change does not have them, so undo() has to know them.
          created: Object.keys(reversal.fileSnapshot || {}).filter(
            (name) =>
              entryOf(diskSnapshotBeforeThisOp, name) === undefined &&
              entryOf(checkedOut?.fileSnapshot, name) === undefined
          ),
          view: { ...targetOp.view, fileSnapshot: diskSnapshotBeforeThisOp, hiddenChanges },
        });

        const kept =
          reversal.fileSnapshot === undefined
            ? []
            : await syncWorkingCopyFiles(
                reversal.fileSnapshot,
                reversal.legacyFiles,
                diskSnapshotBeforeThisOp,
                reversal.executables,
                {
                  untracked: reversal.untracked,
                  remove: reversal.touched,
                  own: reversal.own,
                }
              );
        kept.push(...(await deleteOutside([recordedBefore, await checkedOutFiles()])));
        await warnKept(kept);

        return {
          restoredTo: args.operation,
          timestamp: targetOp.timestamp,
          description: targetOp.description,
          ...reportKept(kept),
          ...reportLeftRefs(),
        };
      },

      /**
       * Revert a specific operation (create inverse operation)
       *
       * This creates a new operation that takes back what the given one did, and keeps what
       * came after it. It throws CANNOT_REVERT, and changes nothing, when a later operation
       * changed the same thing again.
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Object>} Revert result
       */
      async revert(args) {
        if (!args || !args.operation) {
          throw new JJError('INVALID_ARGUMENT', 'Missing operation ID', {
            suggestion: 'Provide { operation: operationId }',
          });
        }

        await oplog.load();
        const ops = await oplog.list();
        const targetOp = ops.find((o) => o.id === args.operation);

        if (!targetOp) {
          throw new JJError('OPERATION_NOT_FOUND', `Operation ${args.operation} not found`);
        }

        const targetIndex = ops.indexOf(targetOp);
        if (targetIndex === 0) {
          throw new JJError('CANNOT_REVERT', 'Cannot revert the first operation', {
            suggestion: 'Use operations.restore() to go back to the initial state',
          });
        }
        const refuse = (/** @type {string} */ reason) => {
          throw new JJError(
            'CANNOT_REVERT',
            `Cannot revert "${targetOp.description}": ${reason}. Nothing was reverted`,
            {
              operation: targetOp.id,
              suggestion:
                'undo() takes back the last operation. operations.restore() goes back to an earlier ' +
                'one, and takes back all that came after it',
            }
          );
        };
        if (targetOp.irreversible) refuse(targetOp.irreversible);
        if (targetOp.eventType) refuse('it is an undo() or a redo() itself');
        if (!targetOp.stateBefore)
          refuse('the version that recorded it did not save what it changed');

        await graph.load();
        await workingCopy.load();
        const same = (/** @type {any} */ a, /** @type {any} */ b) =>
          JSON.stringify(a) === JSON.stringify(b);
        const previousView = ops[targetIndex - 1].view || {};
        const view = targetOp.view || {};
        const before = targetOp.changeSnapshot || {};
        const created = targetOp.createdChanges || [];

        // What is as the operation left it was not changed later: the first later operation that
        // changed it has recorded how it was.
        let later = ops.slice(targetIndex + 1);
        const changeAfter = (/** @type {string} */ id) =>
          later.find((op) => id in (op.changeSnapshot || {}))?.changeSnapshot[id] ??
          baseGraph.nodes.get(id);
        const stateAfter = (/** @type {string} */ name, /** @type {any} */ now) =>
          later.find((op) => name in (op.stateBefore || {}))?.stateBefore[name] ?? now;

        const isSamePlace = (/** @type {any} */ a, /** @type {any} */ b) =>
          same(a.parents || [], b.parents || []) &&
          Boolean(a.isMerged) === Boolean(b.isMerged) &&
          Boolean(a.abandoned) === Boolean(b.abandoned);
        const isSameWork = async (/** @type {any} */ a, /** @type {any} */ b) =>
          isSamePlace(a, b) && isSameContent(await contentOf(a), await contentOf(b));

        // describe() and others also record what is on disk. That is no effect of the operation:
        // taking it back would take edits of the user out of the change.
        const isRecordingOnly = async () => {
          const own = before[view.workingCopy];
          if (created.length > 0 || !own || view.fileSnapshot == null) return false;
          const above = new Set(
            await jj._findDescendants(view.workingCopy, /** @type {any} */ (null))
          );
          for (const [id, old] of Object.entries(before)) {
            const after = changeAfter(id);
            if (!after || !isSamePlace(old, after)) return false;
            if (id !== view.workingCopy && !above.has(id)) return false;
          }
          const [was, is] = [await filesOf(own), await filesOf(changeAfter(view.workingCopy))];
          return Object.keys({ ...was, ...is }).every(
            (name) =>
              entryOf(was, name) === entryOf(is, name) ||
              entryOf(view.fileSnapshot, name) === entryOf(is, name)
          );
        };
        const isWork = async () => {
          for (const [id, old] of Object.entries(before)) {
            const after = changeAfter(id);
            if (!after || !(await isSameWork(old, after))) return !(await isRecordingOnly());
          }
          return false;
        };

        const isMoved =
          view.workingCopy &&
          previousView.workingCopy &&
          previousView.workingCopy !== view.workingCopy;
        const reversesWork = await isWork();
        if (isMoved || reversesWork) {
          // Files on disk change, so what is there has to be in a change first.
          await recordWorkingCopy();
          later = (await oplog.list()).slice(targetIndex + 1);
        }

        // 1. Changes. Each field goes back on its own, unless it is about files or parents:
        // these belong together, over all changes of the operation.
        const WORK = [
          ...['fileSnapshot', 'executables', 'outsideSparse', 'legacySnapshot'],
          ...['parents', 'isMerged', 'abandoned'],
        ];
        const SINGLE = ['description', 'author', 'committer', 'metadata', 'signed', 'signature'];
        const untimed = (/** @type {any} */ value) =>
          value && typeof value === 'object' ? { ...value, timestamp: undefined } : value;
        /** @type {Record<string, any>} */
        const reverted = {};
        for (const [id, old] of Object.entries(before)) {
          const now = baseGraph.nodes.get(id);
          const after = changeAfter(id);
          if (!now) refuse(`change ${id.slice(0, 8)} is not there any more`);
          const next = structuredClone(now);
          for (const field of SINGLE) {
            if (same(untimed(old[field]), untimed(after[field]))) continue;
            if (!same(untimed(now[field]), untimed(after[field]))) {
              refuse(`a later operation changed the ${field} of ${id.slice(0, 8)} again`);
            }
            next[field] = structuredClone(old[field]);
            if (old[field] === undefined) delete next[field];
          }
          if (reversesWork) {
            if (!(await isSameWork(now, after))) {
              refuse(`a later operation changed the files or the parents of ${id.slice(0, 8)}`);
            }
            for (const field of WORK) {
              next[field] = structuredClone(old[field]);
              if (old[field] === undefined) delete next[field];
            }
          }
          if (!same(next, now)) reverted[id] = next;
        }

        // 2. What it created goes, unless somebody has used it since.
        /** @type {string[]} */
        const hidden = [];
        for (const id of created) {
          const now = baseGraph.nodes.get(id);
          if (!now || now.abandoned) continue;
          const isUsed =
            later.some((op) => id in (op.changeSnapshot || {})) ||
            graph
              .getChildren(id)
              .some(
                (/** @type {string} */ child) =>
                  !created.includes(child) &&
                  !(reverted[child] || baseGraph.nodes.get(child))?.abandoned &&
                  (reverted[child] || baseGraph.nodes.get(child))?.parents.includes(id)
              );
          if (!isUsed) hidden.push(id);
          else if (reversesWork) refuse(`change ${id.slice(0, 8)}, which it made, was used since`);
        }

        // 3. Bookmarks and tags, one by one.
        const isThere = (/** @type {string} */ id) => {
          const change = reverted[id] || baseGraph.nodes.get(id);
          return change && !change.abandoned && !hidden.includes(id);
        };
        /**
         * @param {string} what
         * @param {[any, any, any]} states - Before the operation, after it, and now
         * @param {(name: string, change: any) => void} [note]
         */
        const takeBack = (what, [old = {}, after = {}, now = {}], note = () => {}) => {
          const next = { ...now };
          for (const name of Object.keys({ ...old, ...after })) {
            if (same(old[name], after[name])) continue;
            if (!same(now[name], after[name])) {
              refuse(`a later operation changed the ${what} ${name} again`);
            }
            if (old[name] === undefined) {
              delete next[name];
              note(name, { action: 'deleted' });
              continue;
            }
            next[name] = old[name];
            const isNew = after[name] === undefined;
            note(name, {
              action: isNew ? 'restored' : 'moved',
              ...(!isNew && { from: after[name] }),
              to: old[name],
            });
          }
          return next;
        };
        const inversChanges = /** @type {Record<string, any>} */ ({
          bookmarks: {},
          tags: {},
          heads: [],
        });
        const {
          [BOOKMARKS_PATH]: oldBookmarks,
          [TAGS_PATH]: oldTags,
          ...others
        } = targetOp.stateBefore;
        if (Object.keys(others).length > 0) {
          refuse(
            'it changed the workspaces, the sparse patterns, the Git remotes or their bookmarks'
          );
        }
        /** @type {Record<string, any>} */
        const state = {};
        const has = (/** @type {string} */ name) => name in targetOp.stateBefore;
        if (has(BOOKMARKS_PATH)) {
          const now = (await storage.read(BOOKMARKS_PATH)) || {};
          const after = stateAfter(BOOKMARKS_PATH, now) || {};
          const old = oldBookmarks || {};
          /** @type {Record<string, any>} */
          const remote = { ...now.remote };
          for (const name of Object.keys({ ...old.remote, ...after.remote })) {
            const sides = [old, after, now].map((side) => side.remote?.[name]);
            remote[name] = takeBack(`bookmark of ${name},`, /** @type {any} */ (sides));
          }
          state[BOOKMARKS_PATH] = {
            ...now,
            version: 1,
            local: takeBack('bookmark', [old.local, after.local, now.local], (name, change) => {
              if (change.to && !isThere(change.to)) {
                refuse(`the change that the bookmark ${name} was at is not there any more`);
              }
              inversChanges.bookmarks[name] = change;
            }),
            remote,
            tracked: takeBack('tracking of', [old.tracked, after.tracked, now.tracked]),
          };
        }
        if (has(TAGS_PATH)) {
          const now = { tags: await tags.load(), tracked: tags.tracking };
          const after = stateAfter(TAGS_PATH, now);
          state[TAGS_PATH] = {
            tags: takeBack('tag', [oldTags.tags, after.tags, now.tags], (name, change) => {
              inversChanges.tags[name] = change;
            }),
            tracked: takeBack('tracking of', [oldTags.tracked, after.tracked, now.tracked]),
          };
        }
        const localNow =
          state[BOOKMARKS_PATH]?.local ?? (await storage.read(BOOKMARKS_PATH))?.local;
        const held = hidden.find((id) => Object.values(localNow || {}).includes(id));
        if (held) refuse(`a bookmark is at change ${held.slice(0, 8)}, which it made`);

        // 4. The change that is checked out.
        const current = workingCopy.getCurrentChangeId();
        const goesBack = isMoved && current === view.workingCopy;
        if (goesBack && !isThere(previousView.workingCopy)) {
          refuse(`change ${previousView.workingCopy.slice(0, 8)} is not there any more`);
        }
        const landing = goesBack ? previousView.workingCopy : current;
        if (!isThere(landing))
          refuse(`change ${landing.slice(0, 8)}, which it made, is checked out`);

        // 5. Conflicts belong to the files.
        const undoesConflicts = reversesWork && targetOp.conflictsSnapshot != null;
        if (undoesConflicts && later.some((op) => op.conflictsSnapshot != null)) {
          refuse('a later operation changed the conflicts');
        }

        if (
          Object.keys(reverted).length + Object.keys(state).length + hidden.length === 0 &&
          !goesBack
        ) {
          refuse(
            isMoved
              ? 'another change was checked out later'
              : 'it changed only files on disk, which restore() can bring back'
          );
        }

        // Nothing was changed until here.
        const onDisk = await snapshotFilesystem({
          also: goesBack ? await filesOf(reverted[landing] || baseGraph.nodes.get(landing)) : {},
        });
        await conflicts.load();
        const conflictsSnapshot = snapshotConflicts();
        const were = new Map(bookmarks.local);
        await applyState(state);
        await noteTakenBack(were);
        if (undoesConflicts) {
          const old = targetOp.conflictsSnapshot;
          conflicts.conflicts = new Map(Object.entries(old.conflicts || {}));
          conflicts.fileConflicts = new Map(Object.entries(old.fileConflicts || {}));
          await conflicts.save();
        }
        for (const id of hidden) {
          reverted[id] = { ...structuredClone(baseGraph.nodes.get(id)), abandoned: true };
        }
        const changeSnapshot = pickChanges(Object.keys(reverted));
        for (const id of await jj._topologicalSort(Object.keys(reverted))) {
          await graph.updateChange(reverted[id]);
        }
        if (reversesWork) await rebaseChangesAbove(changeSnapshot, Object.keys(reverted));
        if (goesBack) await workingCopy.setCurrentChange(landing);

        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `revert operation ${args.operation}`,
          parents: [],
          changeSnapshot,
          ...(reversesWork && { conflictsSnapshot, conflictsSnapshotAfter: snapshotConflicts() }),
          view: {
            ...((goesBack || reversesWork) && { fileSnapshot: onDisk }),
            bookmarks: state[BOOKMARKS_PATH]?.local || {},
            tags: state[TAGS_PATH]?.tags || {},
            remoteBookmarks: {},
            heads: await computeCurrentHeads(),
            workingCopy: landing,
          },
        });
        if (goesBack) {
          const change = await graph.getChange(landing);
          const { fileSnapshot, executables } = await contentOf(change);
          await warnKept(
            await syncWorkingCopyFiles(fileSnapshot, change.legacySnapshot, onDisk, executables)
          );
        } else if (reversesWork) await checkOutAgain(changeSnapshot);

        return {
          reverted: args.operation,
          inverseChanges: inversChanges,
          description: targetOp.description,
        };
      },

      /**
       * Abandon an operation (remove from operation log)
       *
       * This is an advanced operation that permanently removes an operation from the log.
       * Children of the abandoned operation are automatically relinked to the abandoned
       * operation's parent to maintain chain integrity.
       *
       * WARNING: This is a destructive operation that cannot be undone. Use with caution.
       * In most cases, you should use undo(), restore(), or revert() instead.
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Object>} Abandon result with relinked children
       */
      async abandon(args) {
        if (!args || !args.operation) {
          throw new JJError('INVALID_ARGUMENT', 'Missing operation ID', {
            suggestion: 'Provide { operation: operationId }',
          });
        }

        await oplog.load();

        // Call the OperationLog abandon method
        const result = /** @type {any} */ (await oplog.abandon(args.operation));

        // Record a new operation about the abandonment
        // Note: This creates a meta-record that an operation was abandoned
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `abandon operation ${args.operation}`,
          irreversible: 'the operation is no longer in the log',
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
          metadata: {
            abandonedOperation: args.operation,
            relinkedChildren: result.relinkedChildren.map((/** @type {any} */ c) => c.operationId),
          },
        });

        return {
          abandoned: args.operation,
          description: result.abandoned.description,
          relinkedChildren: result.relinkedChildren,
          newHead: result.newHead,
        };
      },
    },

    // ========================================
    // v0.2 FEATURES: History Editing
    // ========================================

    /**
     * Squash source change into destination change
     *
     * @param {Record<string, any>} args - Arguments
     */
    async squash(args = {}) {
      // The names that jj has.
      args = {
        ...args,
        source: args.source || args.from,
        dest: args.into || args.dest || args.to,
      };
      // Check for interactive mode (not supported)
      if (args.interactive) {
        throw new JJError(
          'UNSUPPORTED_OPERATION',
          'Interactive mode not supported in library API',
          {
            feature: 'squash --interactive',
            reason: 'Interactive file/hunk selection requires terminal UI',
            alternative: 'Specify paths explicitly: squash({ paths: [...] })',
            suggestion: 'For interactive squashing, use JJ CLI',
          }
        );
      }

      await graph.load();
      await workingCopy.load();
      await userConfig.load();

      const wanted = args.dest;
      // As in jj: nothing moves. Without a message, there is nothing to undo either.
      if (wanted && wanted === (args.source || workingCopy.getCurrentChangeId())) {
        const same = await graph.getChange(wanted);
        if (!same) throw new JJError('CHANGE_NOT_FOUND', `Source change ${wanted} not found`);
        if (!args.message) return { ...same, conflicts: [] };
        const described = await jj.describe({ changeId: wanted, message: args.message });
        return { ...described, conflicts: [] };
      }

      // Capture disk state right before this squash mutates anything, so
      // undo()/redo()/operations.restore() can rewind past it — see issue
      // #43(1): squash() previously recorded no "files before" snapshot at
      // all, so restoring to a point right before a squash ran had no
      // recorded on-disk state and would fall through to whatever a LATER
      // operation happened to record instead (the repro: a forward
      // restore to "edit tip" lost `style.css`).
      const fileSnapshotBefore = await recordWorkingCopy();

      const dest = args.dest;

      // Default source to @ (working copy) if not provided
      const source = args.source || workingCopy.getCurrentChangeId();

      // If no dest specified and source is @, default dest to parent of @
      let destChangeId = dest;
      if (!destChangeId && source === workingCopy.getCurrentChangeId()) {
        const workingCopyChange = await graph.getChange(source);
        if (
          workingCopyChange &&
          workingCopyChange.parents &&
          workingCopyChange.parents.length > 0
        ) {
          destChangeId = workingCopyChange.parents[0];
        } else {
          throw new JJError('INVALID_ARGUMENTS', 'Cannot squash working copy: no parent found');
        }
      }

      if (!destChangeId) {
        throw new JJError('INVALID_ARGUMENTS', 'Destination (dest or into) is required');
      }

      const sourceChange = await graph.getChange(source);
      const destChange = await graph.getChange(destChangeId);

      if (!sourceChange) {
        throw new JJError('CHANGE_NOT_FOUND', `Source change ${source} not found`);
      }

      if (!destChange) {
        throw new JJError('CHANGE_NOT_FOUND', `Destination change ${destChangeId} not found`);
      }

      const currentWorkingCopyId = workingCopy.getCurrentChangeId();
      const isSquashingWorkingCopy = source === currentWorkingCopyId;

      // Dispatch change:squashing event (preventable)
      await dispatchEventAsync(jj, 'change:squashing', {
        operation: 'squash',
        sourceChangeId: source,
        destChangeId: destChangeId,
        sourceChange,
        destChange,
        timestamp: new Date().toISOString(),
      });

      // Snapshot BEFORE mutating so undo()/redo()/operations.restore() can
      // reverse the squash (un-abandon source, restore dest's description
      // and content) — see issue #29.
      /** @type {Record<string, any>} */
      const changeSnapshot = {
        [source]: structuredClone(sourceChange),
        [destChangeId]: structuredClone(destChange),
      };

      const ownConflicts = [
        ...(await conflictsIn(source)),
        ...(await conflictsIn(destChangeId)),
      ].filter((conflict) => !conflict.files);

      let newWorkingCopyId = currentWorkingCopyId;
      /** @type {any} */
      let newChangeToCheckOut = null;
      /** @type {any} */
      let conflictsSnapshot;
      /** @type {any[]} */
      let detectedConflicts = [];
      await atOnce(async () => {
        // Mark source as abandoned
        sourceChange.abandoned = true;
        await graph.updateChange(sourceChange);

        // Merge source's file content into dest (issue #30: squash() used to
        // only combine descriptions, leaving dest's tree untouched). Compute
        // what source itself actually changed relative to ITS OWN parent
        // (its "diff") and fold just that onto dest, rather than overwriting
        // dest's whole snapshot with source's — a path source never touched
        // (inherited unchanged from that parent) must not clobber a
        // dest-specific version of the same path.
        // Both can have changed a file: that is a three-way merge. A dest above the
        // source has its files already.
        const sourceParents = await parentsOf(sourceChange);
        const [sourceParentId] = sourceParents;
        const sourceBase =
          sourceChange.parents?.length > 0 ? madeFrom(sourceChange) : sourceParents;
        await conflicts.load();
        conflictsSnapshot = snapshotConflicts();
        if (!graph.getAncestors(destChangeId).includes(source)) {
          const from = await modesOf(sourceChange);
          const into = await modesOf(destChange);
          const base = await mergeParents(sourceBase);
          destChange.executables = replayExecutables(from, base, into);
          const merged = await mergeFiles(
            { id: sourceParentId, files: base.fileSnapshot },
            { id: destChangeId, files: into.fileSnapshot, executables: into.executables },
            { id: source, files: from.fileSnapshot, executables: from.executables }
          );
          destChange.fileSnapshot = merged.files;
          destChange.executables = merged.conflicts.reduce(keptExecutables, destChange.executables);
          detectedConflicts = merged.conflicts;
        }

        // Update description of dest to indicate squash (middleware will sync to Git)
        if (args.message) destChange.description = args.message;
        else destChange.description += `\n\n(squashed from ${source.slice(0, 8)})`;
        await graph.updateChange(destChange);
        // The source is gone: the changes above it go onto its parents, as in abandon().
        const destBefore = changeSnapshot[destChangeId];
        await reparentChildrenOnto(source, sourceParents, changeSnapshot, true);
        changeSnapshot[destChangeId] = destBefore;
        const above = await rebaseChangesAbove(changeSnapshot, [source, destChangeId], {
          ...(sourceParentId && { [source]: sourceParents }),
        });
        detectedConflicts.push(...above);
        // A conflict between a file and a directory goes with the files.
        const moved = conflicts
          .listConflicts({ resolved: false })
          .filter((/** @type {any} */ { files, changeId }) => files && changeId === source);
        for (const conflict of moved) conflict.changeId = destChangeId;
        if (moved.length > 0) await conflicts.save();
        await dropConflicts(ownConflicts);

        // If squashing the working copy, create a new empty working copy on top of dest
        if (isSquashingWorkingCopy) {
          const user = /** @type {any} */ (userConfig.getUser());
          const newChangeId = generateChangeId();
          const newChange = {
            changeId: newChangeId,
            commitId: '0000000000000000000000000000000000000000',
            parents: [destChangeId],
            tree: '0000000000000000000000000000000000000000',
            author: {
              name: user.name,
              email: user.email,
              timestamp: new Date().toISOString(),
            },
            committer: {
              name: user.name,
              email: user.email,
              timestamp: new Date().toISOString(),
            },
            description: '(no description set)',
            timestamp: new Date().toISOString(),
            // Start from the DESTINATION's tree (which now includes source's
            // folded-in changes, set above), not an empty object — matches
            // real `jj squash`, where the new working-copy change looks
            // identical to its new parent until you touch something. Issue
            // #39: this used to hard-code `{}`, so status()/snapshot() saw
            // every on-disk file as untracked/new until something re-wrote
            // it and triggered a fresh auto-snapshot.
            fileSnapshot: { ...destChange.fileSnapshot },
            // Marks this as an internal, synthetic artifact rather than
            // something the user actually created — issue #43(2): if this
            // squash is later undone, this change becomes unreferenced, and
            // by then `destChange` may have been reverted to pre-squash
            // content, making this change look "non-empty" relative to its
            // (now-reverted) parent even though it never held any real user
            // content of its own. The revset engine's orphan-visibility
            // filter (_computeHiddenOrphans) treats `autoCreated` as
            // sufficient on its own (given it's also unreferenced and
            // undescribed) rather than re-diffing against a parent that may
            // no longer resemble what this change was actually created from.
            autoCreated: true,
          };

          await graph.addChange(newChange); // Middleware will sync to Git
          newChangeToCheckOut = newChange;
          newWorkingCopyId = newChangeId;
        } else if (currentWorkingCopyId in changeSnapshot) {
          newChangeToCheckOut = await graph.getChange(currentWorkingCopyId);
        }
      });
      if (isSquashingWorkingCopy) await workingCopy.setCurrentChange(newWorkingCopyId);

      // Record operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: `squash ${source.slice(0, 8)} into ${destChangeId.slice(0, 8)}`,
        parents: [],
        changeSnapshot,
        conflictsSnapshot,
        conflictsSnapshotAfter: snapshotConflicts(),
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          // issue #43(1): this used to hard-code `[destChangeId]` — wrong
          // whenever squash() created a fresh working-copy change on top
          // of dest (the real new tip was `newWorkingCopyId`, not
          // `destChangeId` itself), and incomplete whenever a sibling head
          // elsewhere in the graph existed and wasn't touched by this
          // squash at all ("two sibling changes report only one head
          // between them"). computeCurrentHeads() reflects the WHOLE
          // repo's actual head set after this squash, not just the
          // changeId(s) this call happened to touch.
          heads: await computeCurrentHeads(),
          workingCopy: newWorkingCopyId,
          fileSnapshot: fileSnapshotBefore,
        },
      });

      // Sync the working directory to match (issue #30's fix for
      // new()/edit(); squash()'s own synthetic post-squash change never
      // did this) — a no-op when source's parent was already dest (the
      // common case), but necessary whenever source/dest aren't adjacent. Also
      // when dest is checked out: the next snapshot would drop what it got.
      if (newChangeToCheckOut) {
        const { fileSnapshot, legacySnapshot, executables } = newChangeToCheckOut;
        await warnKept(await syncWorkingCopyFiles(fileSnapshot, legacySnapshot, {}, executables));
      }

      // Dispatch change:squashed event (informational)
      await dispatchEventAsync(
        jj,
        'change:squashed',
        {
          operation: 'squash',
          sourceChangeId: source,
          destChangeId: destChangeId,
          sourceChange,
          destChange,
          timestamp: new Date().toISOString(),
        },
        { cancelable: false }
      );

      return { ...destChange, conflicts: await withChanges(detectedConflicts) };
    },

    /**
     * Rebase a change to a new parent (matches `jj rebase`)
     *
     * This is the proper JJ CLI semantic for moving changes in history. The whole change moves:
     * `paths` is ignored. To move some of its files only, split() the change first.
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<Object>} Updated change object
     *
     * @example
     * // Rebase a feature change onto updated main
     * await jj.rebase({ changeId: 'abc123', newParent: 'def456' });
     */
    async rebase(args) {
      return await this.moveChange(args);
    },

    /**
     * Abandon a change. What it did goes from the changes above it too, as in jj.
     *
     * @param {Record<string, any>} [args] - `changeId`, and `restoreDescendants` to leave the
     *   files of the changes above as they are
     * @returns {Promise<Object>} The abandoned change object including changeId, description, and abandoned flag
     */
    async abandon(args = {}) {
      await graph.load();
      await workingCopy.load();
      await userConfig.load();

      // Default to @ (working copy) if no target is provided
      const target = args.changeId || args.revision || args.change;
      const changeId = !target || target === '@' ? workingCopy.getCurrentChangeId() : target;

      const change = await graph.getChange(changeId);
      const user = /** @type {any} */ (userConfig.getUser());

      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${changeId} not found`);
      }

      // Captured BEFORE anything mutates — see issue #38: abandoning the
      // change @ currently points at must move @ off it (real jj checks
      // out a fresh empty change on the abandoned change's own parent(s));
      // abandoning any OTHER change must leave @ exactly where it was.
      const wasWorkingCopy = changeId === workingCopy.getCurrentChangeId();

      // Capture disk state right before this abandon mutates anything, so
      // undo()/redo()/operations.restore() can rewind past it — see issue
      // #43(1): abandon() previously recorded no "files before" snapshot
      // at all.
      //
      // The checked-out change may lose files here, so record what is on disk first.
      const isBelow = graph.getAncestors(workingCopy.getCurrentChangeId()).includes(changeId);
      const isReplayed = !args.restoreDescendants;
      const fileSnapshotBefore =
        isReplayed && isBelow ? await recordWorkingCopy() : await snapshotFilesystem();

      // Dispatch change:abandoning event (preventable)
      await dispatchEventAsync(jj, 'change:abandoning', {
        operation: 'abandon',
        changeId: changeId,
        change,
        timestamp: new Date().toISOString(),
      });

      const parents = await parentsOf(change);
      const description = `abandon change ${changeId.slice(0, 8)}`;
      /** @type {any[]} */
      const detectedConflicts = [];
      const changeAll = async (/** @type {Record<string, any>} */ changeSnapshot) => {
        // Snapshot BEFORE mutating so undo()/redo()/operations.restore() can
        // reverse the abandon (un-abandon this change, un-reparent children)
        // — see issue #29.
        changeSnapshot[changeId] ??= structuredClone(change);
        const ownConflicts = await conflictsIn(changeId);
        change.abandoned = true;
        await graph.updateChange(change);

        // Re-parent children onto the abandoned change's own parent(s)
        // (issue #30: this used to leave children pointing at the now-
        // abandoned commit). Matches real `jj abandon`: the abandoned
        // change is elided from the graph and its children attach directly
        // to whatever it was attached to. What it did goes from the files of
        // the changes above it too (issue #116).
        await reparentChildrenOnto(changeId, parents, changeSnapshot, isReplayed);
        if (isReplayed) {
          const insteadOf = { [changeId]: parents };
          detectedConflicts.push(
            ...(await rebaseChangesAbove(changeSnapshot, [changeId], insteadOf))
          );
        }
        await dropConflicts(ownConflicts);
      };
      const apply = (/** @type {Record<string, any>} */ changeSnapshot) =>
        atOnce(() => changeAll(changeSnapshot));

      // If @ is the change to abandon, it can't stay there — real jj moves @ to
      // a new empty change on the abandoned change's own parent(s) (issue #38).
      // That is one operation, so that one undo() reverts it (issue #80).
      let newWorkingCopyChange;
      if (wasWorkingCopy) {
        newWorkingCopyChange = await jj.new({
          parents,
          [JOINED]: { description, apply },
        });
      } else {
        /** @type {Record<string, any>} */
        const changeSnapshot = {};
        await apply(changeSnapshot);

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: { name: user.name, email: user.email, hostname: 'localhost' },
          description,
          parents: [],
          changeSnapshot,
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            // issue #43(1): this used to hard-code `[]`, dropping every live
            // head from the recorded operation (including any untouched
            // sibling branch — "two sibling changes report only one head
            // between them"). computeCurrentHeads() reflects the actual
            // repo-wide head set right after this abandon (and its
            // reparenting) ran.
            heads: await computeCurrentHeads(),
            workingCopy: workingCopy.getCurrentChangeId(),
            fileSnapshot: fileSnapshotBefore,
          },
        });
        if (isReplayed) await checkOutAgain(changeSnapshot);
      }

      // Dispatch change:abandoned event (informational)
      await dispatchEventAsync(
        jj,
        'change:abandoned',
        {
          operation: 'abandon',
          changeId: changeId,
          change,
          timestamp: new Date().toISOString(),
        },
        { cancelable: false }
      );

      return {
        ...change,
        ...(newWorkingCopyChange && { newWorkingCopyChangeId: newWorkingCopyChange.changeId }),
        ...(detectedConflicts.length > 0 && { conflicts: await withChanges(detectedConflicts) }),
      };
    },

    /**
     * Converge divergent copies of a change (matches `jj converge`, jj
     * v0.45.0+ — issue #32, extended for N-way per the isomorphic-jj v0.45
     * catch-up follow-up) — resolves ANY number of divergent copies of one
     * changeId in a single call. Real jj's own CLI currently only
     * converges one change-id per invocation (an explicit TODO in its own
     * source as of v0.45.1: "consider adding logic to deal with more than
     * one divergent change-id in one invocation"), which is what fixed
     * this package's own changeId-at-a-time API design — but its
     * underlying engine (`TruncatedEvolutionGraph`/`find_divergent_changes`)
     * already resolves every divergent revision of THAT one change-id
     * together, not just a pair. This generalizes the same per-path rule
     * accordingly: two-way "does the other side's value differ from base"
     * becomes N-way "how many DISTINCT values, across every copy, differ
     * from base" — 0 means nobody touched it, 1 means exactly one copy (or
     * several copies agreeing on the same new value) changed it and that
     * value wins, 2+ is a genuine conflict between that many copies.
     *
     * A change is divergent when more than one visible commit shares its
     * change id (see the `divergent()` revset, and
     * ChangeGraph.addDivergentCopy() for how a divergent copy gets added
     * in the first place — nothing in this library creates one on its
     * own yet; this resolves one once something has, e.g. a future git
     * fetch/concurrent-operation integration).
     *
     * Non-interactive-mode convention, matching this package's other
     * ambiguous-outcome APIs: like merge(), a genuine per-path conflict is
     * returned as data (`{ resolved: false, conflicts }`), not thrown —
     * you get a result back either way and decide what to do with
     * unresolved conflicts. What DOES throw is anything that isn't even a
     * well-formed convergence attempt (no divergence to resolve at all) —
     * the same category as merge()'s own `MERGE_ERROR` throw for "no
     * common ancestor found".
     *
     * @param {Record<string, any>|string} args - `{ changeId }`, or a bare changeId string
     * @returns {Promise<Object>} `{ changeId, resolved, conflicts, commitId? }`
     */
    async converge(args) {
      const changeId = typeof args === 'string' ? args : args && (args.changeId || args.change);
      if (!changeId || typeof changeId !== 'string') {
        throw new JJError('INVALID_ARGUMENT', 'Missing changeId argument', {
          suggestion: 'Provide the divergent changeId to converge: { changeId: "..." }',
        });
      }

      await graph.load();
      // Both outcomes below record the working copy in their operation —
      // a fresh instance hasn't loaded it yet.
      await workingCopy.load();
      await userConfig.load();
      const siblings = graph.getDivergentSiblings(changeId);

      if (siblings.length < 2) {
        throw new JJError(
          'NOT_DIVERGENT',
          `Change ${changeId} has no divergent copies to converge`,
          {
            changeId,
            suggestion:
              'converge() is only meaningful for a changeId the divergent() revset reports',
          }
        );
      }

      // The primary copy is whichever one getChange() resolves (stored
      // under the plain changeId key); every other one is a divergent copy
      // added via addDivergentCopy(). No cap on how many — see the doc
      // comment above.
      const primary = /** @type {any} */ (await graph.getChange(changeId));
      const others = siblings.filter((/** @type {any} */ s) => s.commitId !== primary.commitId);

      // Base for the N-way merge: what this change looked like before it
      // diverged. This package doesn't retain historical snapshots (only
      // current content), so — same pragmatic choice rebase() makes for
      // "old base" — use the shared parent's current content; divergent
      // copies realistically share the same parent, since they're all
      // rewrites of one prior position in history, not unrelated commits
      // that happen to collide. Applied uniformly to every copy, not
      // per-copy — the same simplification the original two-way version
      // made, just not newly introduced by going N-way.
      const baseParentId = primary.parents && primary.parents[0];
      const baseParentChange = baseParentId ? await graph.getChange(baseParentId) : null;
      const baseFiles = new Map(
        Object.entries((baseParentChange && baseParentChange.fileSnapshot) || {})
      );

      // Every copy (primary + others), each as its own file map, paired
      // with its commitId for conflict reporting.
      const copies = [primary, ...others].map((/** @type {any} */ c) => ({
        commitId: c.commitId,
        files: new Map(Object.entries(c.fileSnapshot || {})),
      }));

      await conflicts.load();
      const conflictsSnapshot = {
        conflicts: Object.fromEntries(conflicts.conflicts),
        fileConflicts: Object.fromEntries(conflicts.fileConflicts),
      };

      const allPaths = new Set([
        ...baseFiles.keys(),
        ...copies.flatMap((c) => [...c.files.keys()]),
      ]);

      /** @type {Record<string, string>} */
      const mergedSnapshot = {};
      /** @type {any[]} */
      const detectedConflicts = [];

      for (const filePath of allPaths) {
        const baseValue = baseFiles.get(filePath);
        // Every DISTINCT value across all copies that differs from base,
        // each paired with (one of) the commitId(s) that has it — mirrors
        // ConflictModel._detectPathConflict's two-way "no conflict" rules,
        // generalized: 0 distinct changed values means nobody touched it
        // (base wins, i.e. nothing to write), 1 means only one side (or
        // several copies agreeing) changed it (that value wins), 2+ is a
        // genuine conflict.
        const changed = new Map();
        for (const copy of copies) {
          const value = copy.files.get(filePath);
          if (value !== baseValue && !changed.has(value)) {
            changed.set(value, copy.commitId);
          }
        }

        if (changed.size === 0) {
          if (baseValue !== undefined) mergedSnapshot[filePath] = baseValue;
        } else if (changed.size === 1) {
          const [[value]] = changed;
          if (value !== undefined) mergedSnapshot[filePath] = value;
        } else {
          const versions = [...changed.entries()].map(([content, commitId]) => ({
            commitId,
            content,
          }));
          detectedConflicts.push(conflicts.createNWayConflict(filePath, baseValue, versions));
        }
      }

      const inConflict = detectedConflicts.map((conflict) => conflict.path);
      for (const name of findBoth([...Object.keys(mergedSnapshot), ...inConflict])) {
        const sides = await Promise.all(
          [primary, ...others].map(async (copy) => ({
            id: copy.changeId,
            files: copy.fileSnapshot || {},
            executables: (await modesOf(copy)).executables,
          }))
        );
        const [left] = sides;
        const isFile = (/** @type {any} */ side) => entryOf(side.files, name) !== undefined;
        const right = sides.find((side) => isFile(side) !== isFile(left)) || sides[1];
        detectedConflicts.push(
          conflicts.createPathConflict(
            name,
            { files: baseParentChange?.fileSnapshot || {} },
            left,
            right
          )
        );
      }

      if (detectedConflicts.length > 0) {
        // Matches real jj: non-interactive mode aborts automatic
        // resolution rather than guessing — but per this package's own
        // merge() convention, that's reported back as data, not thrown.
        for (const conflict of detectedConflicts) {
          await conflicts.addConflict(conflict);
        }
        // Issue #48 (R2): the AFTER state — see conflicts.resolve()'s
        // matching `conflictsSnapshotAfter` and computeGraphReversal's doc
        // comment for why landing exactly on this op needs it.
        const conflictsSnapshotAfter = {
          conflicts: Object.fromEntries(conflicts.conflicts),
          fileConflicts: Object.fromEntries(conflicts.fileConflicts),
        };
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `converge ${changeId.slice(0, 8)} (unresolved)`,
          parents: [],
          conflictsSnapshot,
          conflictsSnapshotAfter,
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });
        return { changeId, resolved: false, conflicts: detectedConflicts };
      }

      const user = /** @type {any} */ (userConfig.getUser());
      const changeSnapshot = { [changeId]: structuredClone(primary) };
      const otherIds = others.map((/** @type {any} */ o) => o.commitId.slice(0, 8)).join(', ');

      let modes = await modesOf(primary);
      for (const other of others) {
        const executables = replayExecutables(
          await modesOf(other),
          await modesOf(baseParentChange),
          modes
        );
        modes = { ...modes, executables };
      }

      const convergedChange = {
        ...primary,
        executables: modes.executables,
        commitId: randomHex(20),
        fileSnapshot: mergedSnapshot,
        description: primary.description + `\n\n(converged divergent copies: ${otherIds})`,
        timestamp: new Date().toISOString(),
        committer: {
          name: user.name,
          email: user.email,
          timestamp: new Date().toISOString(),
        },
        divergent: false,
      };
      await graph.updateChange(convergedChange);
      for (const other of others) {
        await graph.deleteDivergentCopy(changeId, other.commitId);
      }

      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: `converge ${changeId.slice(0, 8)}`,
        parents: [],
        changeSnapshot,
        conflictsSnapshot,
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: [changeId],
          workingCopy: workingCopy.getCurrentChangeId(),
        },
      });

      return { changeId, resolved: true, conflicts: [], commitId: convergedChange.commitId };
    },

    /**
     * Backout a change - create a new change that reverses the effect of the specified change
     *
     * Similar to `git revert`, this creates a new change that undoes the changes made
     * by the specified revision without modifying the original change.
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<Object>} The new backout change including changeId, description, and backedOut field
     */
    async backout(args) {
      // Normalize: accept common parameter aliases
      if (args && args.change && !args.revision) {
        args = { ...args, revision: args.change };
      } else if (args && args.changeId && !args.revision) {
        args = { ...args, revision: args.changeId };
      } else if (args && args.target && !args.revision) {
        args = { ...args, revision: args.target };
      }

      if (!args || !args.revision) {
        throw new JJError('INVALID_ARGUMENT', 'Missing revision argument', {
          suggestion:
            'Provide the change ID to back out: { revision: "abc123..." } (or use change/changeId/target)',
        });
      }

      await graph.load();
      await workingCopy.load();
      await userConfig.load();

      const originalChange = await graph.getChange(args.revision);
      const user = /** @type {any} */ (userConfig.getUser());

      if (!originalChange) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${args.revision} not found`);
      }

      // Create description
      const description =
        args.message ||
        `Backout change ${originalChange.changeId.slice(0, 8)}: ${originalChange.description || 'Untitled'}`;

      // From the working-copy change, take what the original did to its parents.
      /** @type {Record<string, any>} */
      const changeSnapshot = {};
      const filesBefore = await recordWorkingCopy(changeSnapshot);
      const backoutChangeId = generateChangeId();
      const did = await contentOf(await graph.getChange(args.revision));
      const below = await mergeParents(
        originalChange.parents?.length > 0
          ? madeFrom(originalChange)
          : await parentsOf(originalChange)
      );
      const now = await contentOf(await graph.getChange(workingCopy.getCurrentChangeId()));
      await conflicts.load();
      const merged = await mergeFiles(
        { id: args.revision, files: did.fileSnapshot },
        { id: backoutChangeId, files: now.fileSnapshot, executables: now.executables },
        { id: args.revision, files: below.fileSnapshot, executables: below.executables }
      );
      const executables = replayExecutables(below, did, now);

      // Create new change with the reversed snapshot
      const backoutChange = {
        changeId: backoutChangeId,
        commitId: '0000000000000000000000000000000000000000',
        parents: [workingCopy.getCurrentChangeId()],
        tree: '0000000000000000000000000000000000000000',
        description,
        fileSnapshot: merged.files,
        executables: merged.conflicts.reduce(keptExecutables, executables),
        author: {
          name: user.name,
          email: user.email,
          timestamp: new Date().toISOString(),
        },
        committer: {
          name: user.name,
          email: user.email,
          timestamp: new Date().toISOString(),
        },
        timestamp: new Date().toISOString(),
      };

      await graph.addChange(backoutChange);

      // Record operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: { name: user.name, email: user.email, hostname: 'localhost' },
        description: `backout ${args.revision.slice(0, 8)}`,
        parents: [],
        changeSnapshot,
        view: {
          fileSnapshot: filesBefore,
          bookmarks: {},
          remoteBookmarks: {},
          heads: [backoutChangeId],
          workingCopy: workingCopy.getCurrentChangeId(),
        },
      });

      return {
        changeId: backoutChangeId,
        description: backoutChange.description,
        backedOut: args.revision,
        fileSnapshot: backoutChange.fileSnapshot,
        ...(merged.conflicts.length > 0 && { conflicts: await withChanges(merged.conflicts) }),
      };
    },

    /**
     * Revert a change by creating a new change that undoes it (v1.5)
     *
     * This is the canonical name in modern Jujutsu (`jj revert`), which fully
     * replaced `jj backout` in jj v0.35. `backout()` remains as a deprecated
     * alias for backward compatibility.
     *
     * @param {Record<string, any>} args - Revert arguments
     * @returns {Promise<Object>} Result including `revertedFrom`
     */
    async revert(args) {
      const result = await jj.backout(args);
      return {
        changeId: result.changeId,
        description: result.description,
        revertedFrom: result.backedOut,
        // Keep the legacy field so existing callers keep working.
        backedOut: result.backedOut,
        fileSnapshot: result.fileSnapshot,
        ...(result.conflicts && { conflicts: result.conflicts }),
      };
    },

    /**
     * Sign a change (matches `jj sign`, jj v0.27)
     *
     * A pure-JS library cannot verify GPG/SSH keys the way the jj CLI does, so
     * this records signature *metadata* on the change (backend/key/status). This
     * makes changes discoverable via the `signed()` revset and lets tooling
     * round-trip signature intent. Pass a real signer via `args.backend`/`args.key`.
     *
     * @param {Record<string, any>} [args] - Arguments
     * @returns {Promise<Object>} { changeId, signed, signature }
     */
    async sign(args = {}) {
      await graph.load();
      await workingCopy.load();

      const revision =
        args.revision || args.change || args.changeId || workingCopy.getCurrentChangeId();
      const change = await graph.getChange(revision);
      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${revision} not found`);
      }

      const signature = {
        status: 'good',
        backend: args.backend || 'none',
        key: args.key || null,
        timestamp: new Date().toISOString(),
      };

      await graph.updateChange({ ...change, signed: true, signature });

      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: `sign ${revision.slice(0, 8)}`,
        parents: [],
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: [revision],
          workingCopy: workingCopy.getCurrentChangeId(),
        },
      });

      return { changeId: revision, signed: true, signature };
    },

    /**
     * Remove a signature from a change (matches `jj unsign`, jj v0.27)
     *
     * @param {Record<string, any>} [args] - Arguments
     * @returns {Promise<Object>} { changeId, signed }
     */
    async unsign(args = {}) {
      await graph.load();
      await workingCopy.load();

      const revision =
        args.revision || args.change || args.changeId || workingCopy.getCurrentChangeId();
      const change = await graph.getChange(revision);
      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${revision} not found`);
      }

      const updated = { ...change, signed: false };
      delete updated.signature;
      await graph.updateChange(updated);

      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: `unsign ${revision.slice(0, 8)}`,
        parents: [],
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: [revision],
          workingCopy: workingCopy.getCurrentChangeId(),
        },
      });

      return { changeId: revision, signed: false };
    },

    /**
     * Absorb working copy changes into ancestor changes
     *
     * Automatically identifies which ancestor change each file modification
     * belongs to and merges the changes back into those ancestors.
     * This is similar to `git absorb` or `git commit --fixup`.
     *
     * A changed line goes to the ancestor that wrote it, see `absorbLines()`. Anything
     * but text goes as a whole to the ancestor that wrote the file last. What has no
     * clear place stays in the working copy. The files on disk do not change.
     *
     * @param {Record<string, any>} [args] - Optional arguments. `changeId` or `destination`: only into
     *   this change. `paths`: only these files and directories
     * @returns {Promise<Object>} Result with affected changes
     */
    async absorb(args = {}) {
      await graph.load();
      await workingCopy.load();
      await userConfig.load();

      const into = args.changeId || args.destination;
      if (into) await assertChange(into);
      const isAsked = matcherOf(args.paths, 'absorb');

      const workingChangeId = workingCopy.getCurrentChangeId();
      let workingChange = await graph.getChange(workingChangeId);
      const user = /** @type {any} */ (userConfig.getUser());

      if (!workingChange) {
        // No working copy
        return {
          absorbed: args.dryRun ? undefined : false,
          wouldAbsorb: args.dryRun ? false : undefined,
          affectedChanges: [],
        };
      }

      const isEmpty = Object.keys(await snapshotFilesystem()).length === 0;
      if (isEmpty && Object.keys(workingCopy.own).length === 0) {
        // Empty working copy, nothing to absorb
        return {
          absorbed: args.dryRun ? undefined : false,
          wouldAbsorb: args.dryRun ? false : undefined,
          affectedChanges: [],
        };
      }

      // Nothing may be left to absorb. This is safe even in dry-run mode since we're
      // just syncing the graph with reality.
      await recordWorkingCopy();
      workingChange = await graph.getChange(workingChangeId);
      const currentSnapshot = { ...(await filesOf(workingChange)) };

      // Get parent snapshot to determine what's modified
      /** @type {Record<string, any>} */
      let parentSnapshot = {};
      if (workingChange.parents?.length > 0) {
        parentSnapshot = (await mergeParents(madeFrom(workingChange))).fileSnapshot;
      }

      // Find modified files (existed in parent AND content is different)
      /** @type {Record<string, any>} */
      const modifiedFiles = {};
      /** @type {string[]} */
      const leftOut = [];
      for (const name of Object.keys(parentSnapshot)) {
        if (entryOf(currentSnapshot, name) !== undefined) continue;
        if (!(await contents.lstat(path.join(dir, name)).catch(() => null))) continue;
        leftOut.push(name);
        currentSnapshot[name] = parentSnapshot[name];
      }
      if (leftOut.length > 0) {
        console.warn(
          `Not absorbed, as they are on disk and not tracked in the change: ${listNames(leftOut)}`
        );
      }
      for (const [filePath, content] of Object.entries(currentSnapshot)) {
        // Only count as modified if file existed in parent (not a new file)
        if (parentSnapshot[filePath] !== undefined && parentSnapshot[filePath] !== content) {
          modifiedFiles[filePath] = content;
        }
      }

      // Also check for deletions (files in parent but not in working copy)
      for (const filePath of Object.keys(parentSnapshot)) {
        if (currentSnapshot[filePath] === undefined) {
          modifiedFiles[filePath] = undefined; // Deletion
        }
      }

      for (const name of Object.keys(modifiedFiles)) if (!isAsked(name)) delete modifiedFiles[name];

      if (Object.keys(modifiedFiles).length === 0) {
        return {
          absorbed: args.dryRun ? undefined : false,
          wouldAbsorb: args.dryRun ? false : undefined,
          affectedChanges: [],
        };
      }

      // For each modified file, use line-level tracking to find which ancestor
      // modified each line, then group modifications by ancestor
      /** @type {Record<string, any>} */
      const ancestorModifications = {}; // ancestorId -> { filePath: content }

      for (const filePath of Object.keys(modifiedFiles)) {
        const currentContent = modifiedFiles[filePath];

        // Handle file deletion
        if (currentContent === undefined) {
          const ancestor = await this._findFileAncestor(filePath, workingChange.parents);
          if (ancestor) {
            if (!ancestorModifications[ancestor.changeId]) {
              ancestorModifications[ancestor.changeId] = {};
            }
            ancestorModifications[ancestor.changeId][filePath] = undefined;
          }
          continue;
        }

        // Text goes line by line, anything else as a whole to the change that wrote
        // it last.
        const parentContent = parentSnapshot[filePath];
        /** @type {string|undefined} */
        let from;
        for (const id of workingChange.parents) {
          const files = await filesOf(await graph.getChange(id));
          if (entryOf(files, filePath) === parentContent) from ??= id;
        }
        // Merged from several parents: none of them alone can take it.
        if (!from) continue;
        const byChange =
          isInlineText(currentContent) && isInlineText(parentContent)
            ? await absorbLines(filePath, from, currentContent)
            : null;
        if (!byChange) {
          const ancestor = await this._findFileAncestor(filePath, [from]);
          if (ancestor) {
            ancestorModifications[ancestor.changeId] ??= {};
            ancestorModifications[ancestor.changeId][filePath] = currentContent;
          }
          continue;
        }
        for (const [ancestorId, content] of byChange) {
          ancestorModifications[ancestorId] ??= {};
          ancestorModifications[ancestorId][filePath] = content;
        }
      }

      for (const id of Object.keys(ancestorModifications)) {
        if (into && id !== into) delete ancestorModifications[id];
      }
      const affectedChanges = Object.keys(ancestorModifications);

      if (affectedChanges.length === 0) {
        // No ancestors found for modifications
        return {
          absorbed: args.dryRun ? undefined : false,
          wouldAbsorb: args.dryRun ? false : undefined,
          affectedChanges: [],
        };
      }

      // Dry run mode - just return what would happen
      if (args.dryRun) {
        return {
          wouldAbsorb: true,
          affectedChanges,
          preview: ancestorModifications,
        };
      }

      // Capture original states of all changes BEFORE updating any ancestors
      // This is needed to properly track descendant modifications when rebuilding
      const allChanges = graph.getAll();
      const originalStates = new Map();
      for (const change of allChanges) {
        originalStates.set(change.changeId, {
          ...(await modesOf(change)),
          fileSnapshot: JSON.parse(JSON.stringify(change.fileSnapshot || {})),
          parents: change.parents ? [...change.parents] : [],
        });
      }

      // Apply modifications to ancestors
      for (const [ancestorId, modifications] of Object.entries(ancestorModifications)) {
        const ancestor = await graph.getChange(ancestorId);

        if (ancestor) {
          // Update fileSnapshot with modifications
          ancestor.fileSnapshot = { ...ancestor.fileSnapshot };

          for (const [filePath, content] of Object.entries(modifications)) {
            if (content === undefined) {
              // Deletion
              delete ancestor.fileSnapshot[filePath];
            } else {
              ancestor.fileSnapshot[filePath] = content;
            }
          }

          // Update timestamp but preserve original metadata
          ancestor.committer = {
            name: user.name,
            email: user.email,
            timestamp: new Date().toISOString(),
          };

          await graph.updateChange(ancestor);
        }
      }

      // Rebuild all descendants ONCE after all ancestors are updated
      // This includes changes that were directly updated by absorb
      const allAffectedDescendants = new Set();
      for (const ancestorId of affectedChanges) {
        const descendants = await this._findDescendants(ancestorId, workingChangeId);
        for (const desc of descendants) {
          allAffectedDescendants.add(desc);
        }
      }

      // Rebuild each affected descendant
      // For changes that were directly modified by absorb, we use their CURRENT state (post-absorb)
      // For changes that weren't directly modified, we use their original state
      if (allAffectedDescendants.size > 0) {
        await this._rebuildDescendantsWithStates(
          Array.from(allAffectedDescendants),
          originalStates,
          workingChangeId,
          new Set(affectedChanges) // Pass set of changes that were directly modified
        );
      }

      // The files on disk stay as they are. What was not absorbed is still the
      // difference to the parent.

      // Record operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: { name: user.name, email: user.email, hostname: 'localhost' },
        description: `absorb into ${affectedChanges.length} change(s)`,
        parents: [],
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: affectedChanges,
          workingCopy: workingChangeId,
        },
      });

      return {
        absorbed: true,
        affectedChanges,
      };
    },

    /**
     * Find the most recent ancestor that modified a file
     *
     * @private
     * @param {string} filePath - File path to search for
     * @param {string[]} startingPoints - Change IDs to start search from
     * @returns {Promise<Object|null>} The ancestor change that last modified the file
     */
    async _findFileAncestor(filePath, startingPoints) {
      if (!startingPoints || startingPoints.length === 0) {
        return null;
      }

      // BFS to find most recent ancestor that MODIFIED this file
      // (i.e., file content is different from its parent)
      const queue = [...startingPoints];
      const visited = new Set();

      while (queue.length > 0) {
        const changeId = queue.shift();

        if (visited.has(changeId)) {
          continue;
        }
        visited.add(changeId);

        const change = await graph.getChange(changeId);
        if (!change) {
          continue;
        }

        // Check if this change has the file
        if (change.fileSnapshot && change.fileSnapshot[filePath] !== undefined) {
          // Check if this change MODIFIED the file (different from parent)
          let isModified = false;

          if (change.parents && change.parents.length > 0) {
            const { fileSnapshot } = await mergeParents(madeFrom(change));
            const parentContent = entryOf(fileSnapshot, filePath);
            const changeContent = change.fileSnapshot[filePath];

            // This change modified the file if:
            // 1. Parent doesn't have the file (file was added)
            // 2. Content is different from parent
            if (parentContent === undefined || parentContent !== changeContent) {
              isModified = true;
            }
          } else {
            // No parent = root change, so this is where the file was added
            isModified = true;
          }

          if (isModified) {
            return change;
          }
        }

        // Continue to parents
        if (change.parents) {
          queue.push(...change.parents);
        }
      }

      return null;
    },

    /**
     * Find all descendants of a change
     *
     * @private
     * @param {string} changeId - The change to find descendants for
     * @param {string} stopAtChangeId - Don't include this change
     * @returns {Promise<string[]>} List of descendant change IDs
     */
    async _findDescendants(changeId, stopAtChangeId) {
      const allChanges = graph.getAll();
      const descendants = [];

      // BFS to find all descendants
      const queue = [changeId];
      const visited = new Set([changeId]);

      while (queue.length > 0) {
        const currentId = queue.shift();

        // Find children of current change
        for (const change of allChanges) {
          if (change.changeId === stopAtChangeId) {
            // Don't include this change
            continue;
          }

          if (
            change.parents &&
            change.parents.includes(currentId) &&
            !visited.has(change.changeId)
          ) {
            visited.add(change.changeId);
            queue.push(change.changeId);
            descendants.push(change.changeId);
          }
        }
      }

      return descendants;
    },

    /**
     * Rebuild descendants with captured original states
     *
     * @private
     * @param {string[]} descendantIds - List of descendant IDs to rebuild
     * @param {Map<any, any>} originalStates - Map of changeId -> original state before absorb
     * @param {string} stopAtChangeId - Don't rebuild this change
     * @param {Set<any>} directlyModified - Set of changeIds that were directly modified by absorb
     */
    async _rebuildDescendantsWithStates(
      descendantIds,
      originalStates,
      stopAtChangeId,
      directlyModified = new Set()
    ) {
      // Sort descendants by depth (parents before children)
      const sorted = await this._topologicalSort(descendantIds);

      // Rebuild each descendant by reapplying its modifications on top of updated parent
      for (const descendantId of sorted) {
        if (descendantId === stopAtChangeId) {
          continue;
        }

        const descendant = await graph.getChange(descendantId);
        if (!descendant || !descendant.parents || descendant.parents.length === 0) {
          continue;
        }

        // For changes that were directly modified by absorb, use their CURRENT state
        // For other changes, use their original state
        const useCurrentState = directlyModified.has(descendantId);
        const originalDescendantState = useCurrentState
          ? {
              fileSnapshot: descendant.fileSnapshot,
              parents: descendant.parents,
            }
          : originalStates.get(descendantId);

        if (!originalDescendantState) {
          continue;
        }

        // For each file, track which lines the descendant modified from each original parent
        // then reapply those modifications to the updated parent
        let { fileSnapshot, executables } = useCurrentState
          ? await modesOf(descendant)
          : originalDescendantState;
        for (const parentId of descendant.parents) {
          const parent = await graph.getChange(parentId);
          const was = originalStates.get(parentId);
          if (!parent || !was) continue;
          const now = await modesOf(parent);
          const own = { fileSnapshot, executables };
          const replayed = replayFiles(own, was, now);
          ({ fileSnapshot, executables } = replayed);
          noteKept(descendantId, replayed.kept);
          await addReplayConflicts(
            replayed.both,
            { id: parentId, files: was.fileSnapshot },
            { id: descendantId, files: own.fileSnapshot, executables: own.executables },
            { id: parentId, files: now.fileSnapshot, executables: now.executables }
          );
        }
        descendant.fileSnapshot = fileSnapshot;
        descendant.executables = executables;
        await graph.updateChange(descendant);
      }
    },

    /**
     * Topologically sort changes (parents before children)
     *
     * @private
     * @param {string[]} changeIds - List of change IDs to sort
     * @returns {Promise<string[]>} Sorted change IDs
     */
    async _topologicalSort(changeIds) {
      const changes = await Promise.all(changeIds.map((id) => graph.getChange(id)));

      /** @type {any[]} */
      const sorted = [];
      const visited = new Set();
      const inProgress = new Set();

      const visit = async (/** @type {any} */ change) => {
        if (!change || visited.has(change.changeId)) {
          return;
        }

        if (inProgress.has(change.changeId)) {
          // Cycle detected - shouldn't happen in a DAG
          return;
        }

        inProgress.add(change.changeId);

        // Visit parents first
        if (change.parents) {
          for (const parentId of change.parents) {
            if (changeIds.includes(parentId)) {
              const parent = await graph.getChange(parentId);
              await visit(parent);
            }
          }
        }

        inProgress.delete(change.changeId);
        visited.add(change.changeId);
        sorted.push(change.changeId);
      };

      for (const change of changes) {
        await visit(change);
      }

      return sorted;
    },

    /**
     * Simplify parent edges by removing redundant parents
     *
     * A parent is redundant if it's already an ancestor through another parent.
     * This operation optimizes the graph structure without changing the content.
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<{changeId: string, simplified: boolean, removedParents?: string[]}>}
     */
    async simplifyParents(args) {
      if (!args || !args.revision) {
        throw new JJError('INVALID_ARGUMENT', 'Missing revision argument', {
          suggestion: 'Provide: { revision: "abc123..." }',
        });
      }

      await graph.load();
      await userConfig.load();

      const change = await graph.getChange(args.revision);
      const user = /** @type {any} */ (userConfig.getUser());

      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${args.revision} not found`);
      }

      // If change has 0 or 1 parents, nothing to simplify
      if (!change.parents || change.parents.length <= 1) {
        return {
          changeId: args.revision,
          simplified: false,
        };
      }

      // Find redundant parents
      // A parent P is redundant if there exists another parent Q such that P is an ancestor of Q
      /** @type {any[]} */
      const redundantParents = [];
      // The same parent twice is an ancestor of itself, but one of them has to stay.
      const parents = [...new Set(change.parents)];

      for (let i = 0; i < parents.length; i++) {
        const parentP = parents[i];

        // Check if parentP is an ancestor of any other parent
        for (let j = 0; j < parents.length; j++) {
          if (i === j) continue;

          const parentQ = parents[j];

          // Get all ancestors of parentQ
          const ancestorIds = await revset.getAncestors(parentQ);

          // If parentP is in the ancestors of parentQ, then parentP is redundant
          if (ancestorIds.includes(parentP)) {
            if (!redundantParents.includes(parentP)) {
              redundantParents.push(parentP);
            }
            break;
          }
        }
      }

      // If no redundant parents found, nothing changed
      if (redundantParents.length === 0 && parents.length === change.parents.length) {
        return {
          changeId: args.revision,
          simplified: false,
        };
      }

      // Remove redundant parents
      change.parents = parents.filter((p) => !redundantParents.includes(p));
      await graph.updateChange(change);

      // Record operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: { name: user.name, email: user.email, hostname: 'localhost' },
        description: `simplify parents of ${args.revision.slice(0, 8)}`,
        parents: [],
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: [args.revision],
          workingCopy: workingCopy.getCurrentChangeId(),
        },
      });

      return {
        changeId: args.revision,
        simplified: true,
        removedParents: redundantParents,
      };
    },

    /**
     * Un-abandon a change (restore from abandoned state)
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<Object>} The un-abandoned change object including changeId, description, and abandoned flag (now false)
     */
    async unabandon(args) {
      // Normalize: accept both 'change' and 'changeId' parameters
      if (args && args.change && !args.changeId) {
        args = { ...args, changeId: args.change };
      }

      if (!args || !args.changeId) {
        throw new JJError('INVALID_ARGUMENT', 'Missing changeId argument', {
          suggestion: 'Provide a changeId (or change) to unabandon',
        });
      }

      if (typeof args.changeId !== 'string') {
        throw new JJError('INVALID_ARGUMENT', 'Change ID must be a string', {
          changeId: args.changeId,
        });
      }

      await graph.load();
      await userConfig.load();

      const change = await graph.getChange(args.changeId);
      const user = /** @type {any} */ (userConfig.getUser());

      if (!change) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${args.changeId} not found`);
      }

      // Dispatch change:unabandoning event (preventable)
      await dispatchEventAsync(jj, 'change:unabandoning', {
        operation: 'unabandon',
        changeId: args.changeId,
        change,
        timestamp: new Date().toISOString(),
      });

      change.abandoned = false;
      await graph.updateChange(change);

      // Record operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: { name: user.name, email: user.email, hostname: 'localhost' },
        description: `unabandon change ${args.changeId.slice(0, 8)}`,
        parents: [],
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: [],
          workingCopy: workingCopy.getCurrentChangeId(),
        },
      });

      // Dispatch change:unabandoned event (informational)
      await dispatchEventAsync(
        jj,
        'change:unabandoned',
        {
          operation: 'unabandon',
          changeId: args.changeId,
          change,
          timestamp: new Date().toISOString(),
        },
        { cancelable: false }
      );

      return change;
    },

    /**
     * Split a change in two, as `jj split` does. The change keeps its ID and is the first part,
     * with what it did to `paths`. The second part is a new change on top that has the rest, and
     * so all the files of the change before. What was on the change goes onto the second part:
     * the changes above it, its bookmarks and the working copies. No file on disk changes.
     *
     * @param {Record<string, any>} args - Arguments. `paths`: files and directories for the first
     *   part. Without it, the first part has all, and the second part does nothing
     */
    async split(args) {
      // Normalize: accept common parameter aliases
      if (args && args.change && !args.changeId) {
        args = { ...args, changeId: args.change };
      } else if (args && args.revision && !args.changeId) {
        args = { ...args, changeId: args.revision };
      } else if (args && args.target && !args.changeId) {
        args = { ...args, changeId: args.target };
      }

      // Check for interactive mode (not supported)
      if (args.interactive) {
        throw new JJError(
          'UNSUPPORTED_OPERATION',
          'Interactive mode not supported in library API',
          {
            feature: 'split --interactive',
            reason: 'Interactive file/hunk selection requires terminal UI',
            alternative: 'Specify paths explicitly: split({ changeId, paths: [...] })',
            suggestion: 'For interactive splitting, use JJ CLI',
          }
        );
      }

      const isAsked = matcherOf(args.paths, 'split');

      await graph.load();
      await workingCopy.load();

      const { changeId } = args;
      if (!(await graph.getChange(changeId))) {
        throw new JJError('CHANGE_NOT_FOUND', `Change ${changeId} not found`);
      }

      const filesBefore = await recordWorkingCopy();
      const originalChange = await graph.getChange(changeId);
      /** @type {Record<string, any>} */
      const changeSnapshot = { [changeId]: structuredClone(originalChange) };
      const whole = await contentOf(originalChange);
      const first = args.paths && (await takePaths(originalChange, whole, isAsked));

      const newChangeId = generateChangeId();
      const description1 = args.description1 || originalChange.description + ' (part 1)';
      const newChange = {
        changeId: newChangeId,
        commitId: '0000000000000000000000000000000000000000',
        parents: [changeId],
        tree: originalChange.tree,
        author: originalChange.author,
        committer: originalChange.committer,
        description: args.description2 || description1 + ' (part 2)',
        fileSnapshot: { ...whole.fileSnapshot },
        executables: [...whole.executables],
        ...(originalChange.outsideSparse && {
          outsideSparse: structuredClone(originalChange.outsideSparse),
        }),
        timestamp: new Date().toISOString(),
      };

      // The part with all the files comes first, so that a change has them at any time.
      const children = graph.getChildren(changeId);
      await graph.addChange(newChange);
      for (const id of children) {
        const child = await graph.getChange(id);
        if (!child) continue;
        changeSnapshot[id] = structuredClone(child);
        child.parents = child.parents.map((/** @type {string} */ parent) =>
          parent === changeId ? newChangeId : parent
        );
        await graph.updateChange(child);
      }
      originalChange.description = description1;
      if (first) {
        originalChange.fileSnapshot = first.fileSnapshot;
        originalChange.executables = first.executables;
      }
      await graph.updateChange(originalChange);

      // A conflict between a file and a directory is in the list with its change.
      await conflicts.load();
      const conflictsWere = snapshotConflicts();
      const moved = conflicts
        .listConflicts({ resolved: false })
        .filter(
          ({ files, changeId: id, path: name }) =>
            files &&
            id === changeId &&
            first &&
            JSON.stringify(filesAt(first.fileSnapshot, name)) !==
              JSON.stringify(filesAt(whole.fileSnapshot, name))
        );
      if (moved.length > 0) {
        conflictsBefore ??= conflictsWere;
        for (const conflict of moved) conflict.changeId = newChangeId;
        await conflicts.save();
      }

      await bookmarks.load();
      for (const { name, changeId: target, remote } of await bookmarks.list()) {
        if (target === changeId && !remote) await bookmarks.move(name, newChangeId);
      }
      await workspaces.load();
      const others = /** @type {any[]} */ (workspaces.list()).filter(
        (workspace) => workspace.changeId === changeId
      );
      for (const workspace of others) workspace.changeId = newChangeId;
      if (others.length > 0) await workspaces.save();

      if (workingCopy.getCurrentChangeId() === changeId) {
        await workingCopy.setCurrentChange(newChangeId);
      }

      // Record operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: `split change ${changeId.slice(0, 8)}`,
        parents: [],
        changeSnapshot,
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: await computeCurrentHeads(),
          workingCopy: workingCopy.getCurrentChangeId(),
          fileSnapshot: filesBefore,
        },
      });

      return { original: originalChange, new: newChange };
    },

    // ========================================
    // v0.3 FEATURES: Git Integration
    // ========================================

    /**
     * Git-specific operations (network, direct Git access)
     */
    git: {
      /**
       * Initialize a new Git-backed JJ repository
       * Matches `jj git init --colocate`. In a Git repository that has commits, the
       * working copy becomes a new change on top of the commit that is checked out.
       * No branch moves, and the files and the Git index stay as they are.
       *
       * @param {Record<string, any>} opts - Initialization options
       */
      async init(opts = {}) {
        if (!gitBackend) {
          throw new JJError('BACKEND_NOT_AVAILABLE', 'Git backend not configured', {
            suggestion: 'Provide git instance: createJJ({ fs, dir, git, http })',
          });
        }

        await assertOwnMetadata(options.fs, dir);
        await assertNotInitialized();
        await gitBackend.checkRepository?.();
        await assertHeadIsThere();
        await storage.init();
        await lock.begin();
        await assertNotInitialized(); // Another one can have made it meanwhile

        // Initialize Git backend
        await gitBackend.init({
          defaultBranch: opts.defaultBranch || 'main',
        });

        const headCommitId = gitBackend.readCommitFiles && (await gitBackend.readRef('HEAD'));
        const head = headCommitId ? await readGitCommit(headCommitId) : null;

        // Initialize user config first
        await userConfig.init({
          userName: opts.userName,
          userEmail: opts.userEmail,
        });

        // Initialize components
        await storage.write(UNFINISHED_PATH, {});
        await graph.init();
        await oplog.init();
        await bookmarks.init();
        await conflicts.init();
        await workspaces.init();

        // Create root change, or the working copy's change on top of HEAD
        const rootChangeId = generateChangeId();
        const user = /** @type {any} */ (userConfig.getUser());
        const rootChange = {
          changeId: rootChangeId,
          commitId: '0000000000000000000000000000000000000000',
          parents: head ? [head.changeId] : [],
          tree: '0000000000000000000000000000000000000000',
          author: {
            name: user.name,
            email: user.email,
            timestamp: new Date().toISOString(),
          },
          committer: {
            name: user.name,
            email: user.email,
            timestamp: new Date().toISOString(),
          },
          description: head ? '(no description)' : '(root)',
          timestamp: new Date().toISOString(),
        };

        if (head) {
          // Not through `graph`: that makes a commit and moves the branch to it. The
          // next command that records the change does.
          await baseGraph.addChange(head);
          // Git tracks these, also when they are ignored.
          const { files } = checkPaths(head.fileSnapshot || {});
          Object.assign(rootChange, { fileSnapshot: files, executables: head.executables });
          await baseGraph.addChange(rootChange);
          await workingCopy.init(rootChangeId);
          await findSubmodules();
          await workingCopy.expectFiles(Object.keys(files));
          await workingCopy.snapshot();
          await recordFiles(rootChange, await snapshotFilesystem());
          await baseGraph.updateChange(rootChange);
        } else {
          await graph.addChange(rootChange);
          await workingCopy.init(rootChangeId);
        }
        await storage.write(GIT_HEAD_PATH, { commit: headCommitId || null });
        await takeRemoteBranches(await remotesWithBranches());

        // Record init operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: {
            name: user.name,
            email: user.email,
            hostname: 'localhost',
          },
          description: 'initialize git-backed repository',
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [rootChangeId],
            workingCopy: rootChangeId,
          },
        });
        await finishInit();
      },

      /**
       * Fetch changes from remote Git repository
       *
       * @param {Record<string, any>} args - Fetch arguments
       */
      async fetch(args = {}) {
        if (!gitBackend) {
          throw new JJError('BACKEND_NOT_AVAILABLE', 'Git backend not configured', {
            suggestion: 'Provide git instance: createJJ({ fs, dir, git, http })',
          });
        }

        await alone(async () => {}); // Not only after the fetch, when it cannot be written
        const remote = args.remote ?? (await gitBackend.defaultRemote?.());
        const before = await gitBackend.remoteBranches?.(remote);
        if (before) await bookmarks.loadFetched();
        const earlier = bookmarks.fetched.get(remote);
        const seen = new Set();
        const result = await gitBackend.fetch({
          remote,
          refs: args.refs,
          ...(before && {
            seen,
            isBranch: (/** @type {string} */ name) => earlier?.get(name)?.isBranch,
          }),
          depth: args.depth, // v0.4: Shallow clone support
          relative: args.relative, // v0.4: Relative depth
          singleBranch: args.singleBranch, // v0.4: Single branch only
          noTags: args.noTags, // v0.4: Skip tags
          corsProxy: options.corsProxy,
          onProgress: args.onProgress || options.onProgress,
          onAuth: args.onAuth,
        });

        // Record operation
        const followed = await alone(async () => {
          const report = before ? await takeRemoteBranches([remote], { before, seen }) : {};
          await oplog.recordOperation({
            timestamp: new Date().toISOString(),
            user: await getUserOplogInfo(),
            description: `git fetch from ${remote}`,
            ...(!before && {
              irreversible: 'fetched objects and remote refs stay in the Git repository',
            }),
            parents: [],
            view: {
              bookmarks: {},
              remoteBookmarks: {},
              heads: [],
              workingCopy: workingCopy.getCurrentChangeId(),
            },
          });
          return report;
        });

        return { ...result, ...followed };
      },

      /**
       * Push changes to remote Git repository
       *
       * @param {Record<string, any>} args - Push arguments
       */
      async push(args) {
        if (!gitBackend) {
          throw new JJError('BACKEND_NOT_AVAILABLE', 'Git backend not configured', {
            suggestion: 'Provide git instance: createJJ({ fs, dir, git, http })',
          });
        }

        await alone(() => graph.load());
        const pushed = [];
        for (const ref of args.refs || []) {
          const oid = await gitBackend.readRef?.(ref);
          const change = oid && (await graph.findChangeByCommitId(oid));
          if (change) pushed.push(change.changeId);
        }
        const report = await reportMismatched(pushed);

        const remote = args.remote ?? (await gitBackend.defaultRemote?.());
        const result = await gitBackend.push({
          remote,
          refs: args.refs,
          force: args.force,
          corsProxy: options.corsProxy,
          onProgress: args.onProgress || options.onProgress,
          onAuth: args.onAuth,
        });

        // Record operation
        await alone(async () => {
          if (gitBackend.remoteBranches) await takeRemoteBranches([remote], { isPush: true });
          await oplog.recordOperation({
            timestamp: new Date().toISOString(),
            user: await getUserOplogInfo(),
            description: `git push to ${remote}`,
            irreversible: 'the remote already has the pushed commits',
            parents: [],
            view: {
              bookmarks: {},
              remoteBookmarks: {},
              heads: [],
              workingCopy: workingCopy.getCurrentChangeId(),
            },
          });
        });

        return { ...result, ...report };
      },

      /**
       * Clone a Git repository (matches `jj git clone`)
       *
       * @param {Record<string, any>} args - Clone arguments
       * @returns {Promise<Object>} Clone result with directory path
       */
      async clone(args) {
        if (!gitBackend) {
          throw new JJError('BACKEND_NOT_AVAILABLE', 'Git backend not configured', {
            suggestion: 'Provide git instance: createJJ({ fs, dir, git, http })',
          });
        }

        if (!args || !args.url) {
          throw new JJError('INVALID_ARGUMENT', 'Missing url argument', {
            suggestion: 'Provide a Git repository URL to clone from',
          });
        }

        if (!http) {
          throw new JJError('HTTP_NOT_AVAILABLE', 'HTTP client not provided', {
            suggestion: 'Provide http option when creating JJ: createJJ({ fs, dir, git, http })',
          });
        }

        // Determine clone directory
        const git = (await import('isomorphic-git')).default;
        const cloneDir =
          args.dir ||
          args.url
            .split('/')
            .pop()
            .replace(/\.git$/, '');
        const fullCloneDir = path.join(dir, cloneDir);

        await assertOwnMetadata(options.fs, fullCloneDir);
        // isomorphic-git deletes the .git it clones into when the clone fails.
        if (await contents.lstat(path.join(fullCloneDir, '.git'))) {
          throw new JJError('CLONE_FAILED', `${fullCloneDir} already has a Git repository`, {
            path: fullCloneDir,
            suggestion: 'Clone into another directory. To update this repository, use git.fetch()',
          });
        }
        // Before the download, as git.init() would refuse it after that.
        if (await contents.lstat(path.join(fullCloneDir, '.jj'))) {
          throw new JJError('ALREADY_INITIALIZED', `There is a .jj in ${fullCloneDir} already`, {
            path: fullCloneDir,
            suggestion: 'Clone into another directory',
          });
        }
        const wasThere = Boolean(await contents.lstat(fullCloneDir));

        // The directory that it is called from need not be a repository.
        const state = path.join(dir, `.jj/working_copy/${workingCopy.workspaceId}/state.json`);
        const isRepository = Boolean(await contents.lstat(state));
        const user = isRepository ? await getUserOplogInfo() : null;
        if (isRepository) await workingCopy.load();

        // isomorphic-git deletes the .git it clones into when that fails, also one that another
        // program has made there meanwhile. So into a directory of its own first, in the target
        // as that can be another file system. What a killed process leaves there is a Git
        // repository, which snapshots skip.
        const temporary = path.join(fullCloneDir, `.clone-${generateChangeId()}`);
        const target = path.join(fullCloneDir, '.git');
        const removeTemporary = async () => {
          if (await contents.lstat(temporary)) await removeAll(temporary);
        };
        try {
          await git.clone({
            fs,
            http,
            dir: temporary,
            url: args.url,
            ref: args.ref,
            depth: args.depth,
            singleBranch: args.singleBranch,
            noCheckout: true, // not before the names in it are checked
            noTags: args.noTags,
            corsProxy: options.corsProxy,
            onProgress: args.onProgress || options.onProgress,
            onAuth: args.onAuth,
          });
          if (await contents.lstat(target)) {
            throw new Error(`another program made a Git repository in ${fullCloneDir} meanwhile`);
          }
          await fs.promises.rename(path.join(temporary, '.git'), target);
          await removeTemporary();
          await checkOutClone(git, fullCloneDir, wasThere, args.onProgress || options.onProgress);
        } catch (error) {
          await removeTemporary().catch((/** @type {any} */ failure) => {
            error.message += `. ${temporary} could not be removed: ${failure.message}`;
            error.left ??= temporary;
          });
          // Only when it is empty.
          if (!wasThere) await fs.promises.rmdir?.(fullCloneDir).catch(() => {});
          const networkCodes = [
            'HttpError',
            'NetworkError',
            'ECONNREFUSED',
            'ECONNRESET',
            'ENOTFOUND',
            'ETIMEDOUT',
            'EAI_AGAIN',
          ];
          const code = networkCodes.includes(error.code) ? 'NETWORK_ERROR' : 'CLONE_FAILED';
          throw new JJError(code, `Clone failed: ${error.message}`, {
            ...(error.context?.files && { files: error.context.files }),
            ...(error.left && { left: error.left }),
            originalError: error,
          });
        }

        // Make a repository of it, on top of the commit that is checked out
        try {
          // A backend that was passed in belongs to this directory.
          const clone = await createJJ({
            ...options,
            .../** @type {any} */ ({ hooks: undefined }), // It has warned already
            git,
            backend: 'git',
            dir: fullCloneDir,
          });
          await clone.git.init({ userName: user?.name, userEmail: user?.email });
        } catch (error) {
          throw new JJError(
            error.code ?? 'INIT_FAILED',
            `Cloned into ${fullCloneDir}, but git.init() failed there: ${error.message}`,
            { left: fullCloneDir, originalError: error }
          );
        }

        // Record operation
        if (user) {
          const operation = {
            timestamp: new Date().toISOString(),
            user,
            description: `git clone from ${args.url}`,
            irreversible: 'the clone is a separate directory',
            parents: [],
            view: {
              bookmarks: {},
              remoteBookmarks: {},
              heads: [],
              workingCopy: workingCopy.getCurrentChangeId(),
            },
          };
          await alone(() => oplog.recordOperation(operation)).catch((/** @type {any} */ error) => {
            throw new JJError(
              error.code ?? 'STORAGE_WRITE_FAILED',
              `Cloned into ${fullCloneDir}, but not recorded in ${dir}: ${error.message}`,
              { left: fullCloneDir, originalError: error }
            );
          });
        }

        return {
          url: args.url,
          directory: fullCloneDir,
          ref: args.ref || 'HEAD',
        };
      },

      /**
       * Import Git refs into JJ bookmarks
       *
       * @returns {Promise<Object>} Import result
       */
      async import() {
        if (!gitBackend) {
          throw new JJError('BACKEND_NOT_AVAILABLE', 'Git backend not configured', {
            suggestion: 'Provide git instance: createJJ({ fs, dir, git, http })',
          });
        }

        await graph.load();
        await workingCopy.load();
        await userConfig.load();
        await bookmarks.load();

        // Get all Git refs
        const refs = await gitBackend.listRefs('refs/heads');
        const importedBookmarks = [];
        const synced = await readSyncedBranches();
        // A detached HEAD can be at a commit that no branch has.
        const head = gitBackend.readCommitFiles && (await gitBackend.readRef('HEAD'));
        if (
          head &&
          !refs.some((/** @type {any} */ ref) => ref.oid === head) &&
          !(await graph.findChangeByCommitId(head))
        ) {
          await graph.addChange(await readGitCommit(head));
        }

        for (const ref of refs) {
          const bookmarkName = ref.name.replace('refs/heads/', '');

          // Find or create change for this commit
          let change = /** @type {any} */ (await graph.findChangeByCommitId(ref.oid));
          if (!change && gitBackend.readCommitFiles) {
            change = await readGitCommit(ref.oid);
            await graph.addChange(change);
          } else if (!change) {
            // A custom backend that does not give what is in a commit.
            const changeId = generateChangeId();
            const user = /** @type {any} */ (userConfig.getUser());
            change = {
              changeId,
              commitId: ref.oid,
              parents: [],
              tree: ref.oid,
              author: { name: user.name, email: user.email, timestamp: new Date().toISOString() },
              committer: {
                name: user.name,
                email: user.email,
                timestamp: new Date().toISOString(),
              },
              description: `Imported from Git ref ${ref.name}`,
              timestamp: new Date().toISOString(),
            };
            await graph.addChange(change);
          } else if (gitBackend.readCommitFiles && (await takeMessage(change))) {
            await graph.updateChange(change);
          }

          // Create or update bookmark pointing to this change
          const existing = await bookmarks.get(bookmarkName);
          const { passed, passedTo } = synced[bookmarkName] || {};
          if (passed === ref.oid && (existing || passedTo === null)) {
            // git.fetch() moved or deleted the bookmark, and the branch is still where it was.
            if (existing) importedBookmarks.push(bookmarkName);
            continue;
          }
          if (existing) {
            await bookmarks.move(bookmarkName, change.changeId);
          } else {
            await bookmarks.set(bookmarkName, change.changeId);
          }
          importedBookmarks.push(bookmarkName);
          synced[bookmarkName] = { changeId: change.changeId, commitId: ref.oid, isFound: true };
        }

        await bookmarks.save();
        await storage.write(GIT_REFS_PATH, synced);
        // Note: graph.save() not needed - addChange() saves automatically
        const followed = await takeRemoteBranches(await remotesWithBranches());

        // The commit that GIT_HEAD_MOVED names has to be in log(), also when abandon() or
        // operations.restore() took its change away.
        const missing = await findForeignHead();
        const found = missing && (await graph.findChangeByCommitId(missing));
        if (found?.abandoned) {
          found.abandoned = false;
          await graph.updateChange(found);
        }
        const hidden = (await oplog.list()).at(-1)?.view?.hiddenChanges || [];

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `git import (${importedBookmarks.length} refs)`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
            ...(found && {
              hiddenChanges: hidden.filter((/** @type {string} */ id) => id !== found.changeId),
            }),
          },
        });

        return { imported: importedBookmarks, ...followed };
      },

      /**
       * Export JJ bookmarks to Git refs. As in jj, a branch that has other commits by now
       * stays where it is when its bookmark was not moved.
       *
       * @param {{ force?: string | string[] }} [args] - `force`: bookmarks whose branches go there anyway
       * @returns {Promise<Object>} Export result
       */
      async export({ force = [] } = {}) {
        const forced = [force].flat();
        if (!gitBackend) {
          throw new JJError('BACKEND_NOT_AVAILABLE', 'Git backend not configured', {
            suggestion: 'Provide git instance: createJJ({ fs, dir, git, http })',
          });
        }

        await graph.load();
        await bookmarks.load();

        // What merge(), restore() and write() left on disk is in no commit yet. After a
        // commit made with Git, or with its sparse checkout, nothing can be recorded.
        const isSparse = await gitBackend.checkSparseCheckout?.().then(
          () => false,
          () => true
        );
        if (isSparse || (await findForeignHead())) {
          console.warn(
            'git.export() did not record the working copy: ' +
              (isSparse
                ? 'git sparse-checkout left files out of it'
                : 'a commit was made with Git that it is not on') +
              '. The branches get what was recorded before'
          );
        } else {
          await recordWorkingCopy();
          if (repaired.size > 0) await finishGitSync();
        }

        const allBookmarks = (await bookmarks.list()).filter((bookmark) => !bookmark.remote);
        const exportedRefs = [];
        for (const { changeId } of allBookmarks) await ensureCommit(changeId);
        // Also what the checked-out branch has: that can be pushed with Git.
        const head = await gitBackend.readRef?.('HEAD');
        const onBranch = head && (await graph.findChangeByCommitId(head));
        const report = await reportMismatched([
          ...allBookmarks.map((b) => b.changeId),
          ...(onBranch ? [onBranch.changeId] : []),
        ]);

        const synced = await readSyncedBranches();
        const checkedOutAt = await gitBackend.currentBranch?.();
        const headBefore = await gitBackend.readRef?.('HEAD');
        const left = [];
        /** @type {string[]} */
        const unexpected = [];
        /** @type {string[]} */
        const behind = [];
        /** @type {string[]} */
        const checkedOut = [];
        // Git's index and the files on disk do not go along with the branch. When the working copy
        // is not on the commit, the next `git commit` would take back what is new there.
        const isAway = async (/** @type {string} */ commitId) => {
          if (!(await gitBackend.hasCheckout?.())) return false;
          const change = baseGraph.nodes.get(workingCopy.getCurrentChangeId());
          return Boolean(change) && !(await isOnTopOf(change, commitId));
        };
        for (const bookmark of allBookmarks) {
          const { name, changeId } = bookmark;
          const change = await graph.getChange(changeId);
          // Without a commit, for example with a backend that makes none: a ref with the
          // placeholder is an error for Git.
          if (!isCommitId(change?.commitId)) continue;

          const refName = `refs/heads/${name}`;
          const last = synced[name];
          // git.fetch() took the bookmark there, or undo() back from there, and not the user.
          const isPassed = Boolean(last) && [last.passedTo, last.passedFrom].includes(changeId);
          if ((last?.changeId === changeId || isPassed) && !forced.includes(name)) {
            // The branch that is checked out follows the working copy, the bookmark does not.
            const commitId = await gitBackend.readRef?.(refName);
            // When the user did not move the bookmark, the branch goes forward only, or from where
            // the remote had it. It can have commits that were made here too: the branch that is
            // checked out follows the working copy.
            const isOwn =
              !commitId ||
              commitId === change.commitId ||
              (last.changeId === changeId && last.commitId === commitId) ||
              (await hadCommit(changeId, commitId)) ||
              (last.passedTo === changeId && last.passed === commitId && last.isFree) ||
              (isPassed && (await isInHistory(change.commitId, commitId)));
            if (!isOwn) {
              left.push({ ref: refName, commitId, bookmarkCommitId: change.commitId });
              const follows =
                refName === checkedOutAt &&
                (await graph.findChangeByCommitId(commitId)) &&
                (await gitBackend.descendsFrom?.(commitId, change.commitId));
              const isPast = last.passedTo === changeId && last.passed === commitId;
              if (!follows) (isPast ? behind : unexpected).push(name);
              continue;
            }
            const isMoved = isPassed && commitId && commitId !== change.commitId;
            if (isMoved && refName === checkedOutAt && (await isAway(change.commitId))) {
              left.push({ ref: refName, commitId, bookmarkCommitId: change.commitId });
              checkedOut.push(name);
              continue;
            }
          }

          // Update Git ref
          await gitBackend.updateRef(refName, change.commitId);
          const isFound = last?.isFound && last.commitId === change.commitId;
          synced[name] = { changeId, commitId: change.commitId, ...(isFound && { isFound }) };
          await storage.write(GIT_REFS_PATH, synced);
          exportedRefs.push(refName);
        }
        // So that `followHead` does not take it for the work of Git.
        const exported = await gitBackend.readRef?.('HEAD');
        const mark = exported !== headBefore && (await readHeadMark());
        if (mark) {
          const indexAt = (mark.exported === headBefore && mark.indexAt) || headBefore;
          await storage.write(GIT_HEAD_PATH, { ...mark, exported, ...(indexAt && { indexAt }) });
        }
        const isSameTree = async () => {
          const [was, now] = [headBefore, exported].map((id) => gitBackend.readCommitFiles(id));
          return (await was).tree === (await now).tree;
        };
        if (
          headBefore &&
          exported !== headBefore &&
          (await isAway(exported)) &&
          !(await isSameTree())
        )
          console.warn(
            `git.export() moved ${checkedOutAt?.slice('refs/heads/'.length)}, the branch that is ` +
              'checked out, and the files on disk and the Git index are still those of another ' +
              'commit. Call new({ parents }) with the bookmark before you commit with Git'
          );
        if (checkedOut.length > 0) {
          const [name] = checkedOut;
          console.warn(
            `git.export() left ${name} alone, the branch that is checked out: git.fetch() moved its ` +
              'bookmark, and the working copy is not there. Call ' +
              `new({ parents: ['${name}'] }), or rebase() to put your changes on top, and then ` +
              'git.export()'
          );
        }
        if (unexpected.length > 0) {
          console.warn(
            'git.export() left branches alone that have other commits than their bookmark, ' +
              `which was not moved: ${unexpected.join(', ')}. To take the bookmark there, call ` +
              'git.import(). To take the branch to the bookmark, call git.export({ force: [name] })'
          );
        }

        if (behind.length > 0) {
          console.warn(
            'git.export() left branches alone that have commits which are not on the remote, ' +
              `after git.fetch() moved their bookmark: ${behind.join(', ')}. Put your changes on ` +
              'top with rebase(), or merge both with new({ parents }), and call bookmark.move()'
          );
        }

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `git export (${exportedRefs.length} refs)`,
          irreversible: 'the previous Git refs were not recorded',
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { exported: exportedRefs, ...(left.length > 0 && { left }), ...report };
      },

      /**
       * Git remote operations
       */
      remote: {
        /**
         * List Git remotes (matches `jj git remote list`)
         *
         * @returns {Promise<Array<any>>} List of remotes with names and URLs
         */
        async list() {
          if (!gitBackend) {
            throw new JJError('BACKEND_NOT_AVAILABLE', 'Git backend not configured', {
              suggestion: 'Provide git instance: createJJ({ fs, dir, git, http })',
            });
          }

          const git = (await import('isomorphic-git')).default;
          const remotes = await git.listRemotes({ fs, dir });
          return remotes.map((r) => ({ name: r.remote, url: r.url }));
        },

        /**
         * Add a Git remote (matches `jj git remote add`)
         *
         * @param {Record<string, any>} args - Remote arguments
         * @returns {Promise<Object>} Added remote info
         */
        async add(args) {
          if (!gitBackend) {
            throw new JJError('BACKEND_NOT_AVAILABLE', 'Git backend not configured', {
              suggestion: 'Provide git instance: createJJ({ fs, dir, git, http })',
            });
          }

          if (!args || !args.name || !args.url) {
            throw new JJError('INVALID_ARGUMENT', 'Missing name or url', {
              suggestion: 'Provide both name and url: { name: "origin", url: "https://..." }',
            });
          }

          const git = (await import('isomorphic-git')).default;
          await keepRemotes();
          await git.addRemote({
            fs,
            dir,
            remote: args.name,
            url: args.url,
          });

          // Record operation
          await oplog.recordOperation({
            timestamp: new Date().toISOString(),
            user: await getUserOplogInfo(),
            description: `git remote add ${args.name} ${args.url}`,
            parents: [],
            view: {
              bookmarks: {},
              remoteBookmarks: {},
              heads: [],
              workingCopy: workingCopy.getCurrentChangeId(),
            },
          });

          return { name: args.name, url: args.url };
        },

        /**
         * Remove a Git remote (matches `jj git remote remove`)
         *
         * @param {Record<string, any>} args - Remote arguments
         * @returns {Promise<Object>} Removal result
         */
        async remove(args) {
          if (!gitBackend) {
            throw new JJError('BACKEND_NOT_AVAILABLE', 'Git backend not configured', {
              suggestion: 'Provide git instance: createJJ({ fs, dir, git, http })',
            });
          }

          if (!args || !args.name) {
            throw new JJError('INVALID_ARGUMENT', 'Missing remote name', {
              suggestion: 'Provide remote name: { name: "origin" }',
            });
          }

          const git = (await import('isomorphic-git')).default;
          await keepRemotes();
          await git.deleteRemote({
            fs,
            dir,
            remote: args.name,
          });
          await moveRemoteBookmarks(args.name, null);

          // Record operation
          await oplog.recordOperation({
            timestamp: new Date().toISOString(),
            user: await getUserOplogInfo(),
            description: `git remote remove ${args.name}`,
            parents: [],
            view: {
              bookmarks: {},
              remoteBookmarks: {},
              heads: [],
              workingCopy: workingCopy.getCurrentChangeId(),
            },
          });

          return { removed: args.name };
        },

        /**
         * Rename a Git remote (matches `jj git remote rename`)
         *
         * @param {Record<string, any>} args - Remote arguments
         * @returns {Promise<Object>} Rename result
         */
        async rename(args) {
          if (!gitBackend) {
            throw new JJError('BACKEND_NOT_AVAILABLE', 'Git backend not configured', {
              suggestion: 'Provide git instance: createJJ({ fs, dir, git, http })',
            });
          }

          if (!args || !args.oldName || !args.newName) {
            throw new JJError('INVALID_ARGUMENT', 'Missing oldName or newName', {
              suggestion: 'Provide both names: { oldName: "origin", newName: "upstream" }',
            });
          }

          const git = (await import('isomorphic-git')).default;

          // Get current URL
          const remotes = await git.listRemotes({ fs, dir });
          const remote = remotes.find((r) => r.remote === args.oldName);
          if (!remote) {
            throw new JJError('NOT_FOUND', `Remote ${args.oldName} not found`);
          }

          await keepRemotes();
          if (args.newName !== args.oldName) {
            if (remotes.some((r) => r.remote === args.newName)) {
              throw new JJError('REMOTE_EXISTS', `Remote ${args.newName} already exists`, {
                suggestion: 'Choose another name, or remove that remote first',
              });
            }
            // First the new one, as it throws when the name cannot be one.
            await git.addRemote({ fs, dir, remote: args.newName, url: remote.url });
            await git.deleteRemote({ fs, dir, remote: args.oldName });
            await moveRemoteBookmarks(args.oldName, args.newName);
          }

          // Record operation
          await oplog.recordOperation({
            timestamp: new Date().toISOString(),
            user: await getUserOplogInfo(),
            description: `git remote rename ${args.oldName} ${args.newName}`,
            parents: [],
            view: {
              bookmarks: {},
              remoteBookmarks: {},
              heads: [],
              workingCopy: workingCopy.getCurrentChangeId(),
            },
          });

          return { oldName: args.oldName, newName: args.newName, url: remote.url };
        },

        /**
         * Set URL for a Git remote (matches `jj git remote set-url`)
         *
         * @param {Record<string, any>} args - Remote arguments
         * @returns {Promise<Object>} Updated remote info
         */
        async setUrl(args) {
          if (!gitBackend) {
            throw new JJError('BACKEND_NOT_AVAILABLE', 'Git backend not configured', {
              suggestion: 'Provide git instance: createJJ({ fs, dir, git, http })',
            });
          }

          if (!args || !args.name || !args.url) {
            throw new JJError('INVALID_ARGUMENT', 'Missing name or url', {
              suggestion: 'Provide both: { name: "origin", url: "https://..." }',
            });
          }

          const git = (await import('isomorphic-git')).default;

          // Check if remote exists
          const remotes = await git.listRemotes({ fs, dir });
          const remote = remotes.find((r) => r.remote === args.name);
          if (!remote) {
            throw new JJError('NOT_FOUND', `Remote ${args.name} not found`);
          }

          await keepRemotes();
          // Remove and re-add with new URL
          await git.deleteRemote({ fs, dir, remote: args.name });
          await git.addRemote({ fs, dir, remote: args.name, url: args.url });

          // Record operation
          await oplog.recordOperation({
            timestamp: new Date().toISOString(),
            user: await getUserOplogInfo(),
            description: `git remote set-url ${args.name} ${args.url}`,
            parents: [],
            view: {
              bookmarks: {},
              remoteBookmarks: {},
              heads: [],
              workingCopy: workingCopy.getCurrentChangeId(),
            },
          });

          return { name: args.name, url: args.url };
        },
      },

      /**
       * Get Git repository root directory (matches `jj git root`)
       *
       * @returns {Promise<Object>} Repository root information
       */
      async root() {
        // `dir` is a real host filesystem path (unlike the repo-relative
        // git/jj paths `path` — posix-path.js — is for), so it needs the
        // host's own separator here, not always '/': on Windows Node's real
        // `fs` still resolves a forward-slash-joined path fine, but this
        // method hands the string back to the caller as data, and jj's own
        // `git root` returns a platform-native path there.
        const isWin32 = typeof process !== 'undefined' && process.platform === 'win32';
        const gitDir = isWin32 ? `${dir.replace(/[\\/]+$/, '')}\\.git` : path.join(dir, '.git');

        try {
          await fs.promises.access(gitDir);
          return { root: dir, gitDir };
        } catch (error) {
          throw new JJError('NOT_GIT_REPO', `Not a Git repository: ${dir}`, {
            suggestion: 'Initialize with jj.git.init() first',
          });
        }
      },
    },

    // ========================================
    // v0.3 FEATURES: First-Class Conflicts
    // ========================================

    /**
     * Merge changes from another change, detecting conflicts
     *
     * @param {Record<string, any>} args - Merge arguments
     * @returns {Promise<Object>} Merge result with conflicts
     */
    async merge(args) {
      if (!args || !args.source) {
        throw new JJError('INVALID_ARGUMENT', 'Missing source change argument', {
          suggestion: 'Provide a source change ID to merge',
        });
      }

      await graph.load();
      const currentChangeId = workingCopy.getCurrentChangeId();
      const sourceId = await resolveOneChange(args.source);
      // The merge goes into the working copy. Say so, rather than ignore a
      // `dest` that names another change.
      if (args.dest && (await resolveOneChange(args.dest)) !== currentChangeId) {
        throw new JJError(
          'INVALID_ARGUMENT',
          `merge() merges into the working copy, and "${args.dest}" is another change`,
          {
            dest: args.dest,
            suggestion: 'Leave out dest, or make that change the working copy first with edit()',
          }
        );
      }

      // Snapshot conflicts state before merge (for undo)
      await conflicts.load();
      const conflictsSnapshot = {
        conflicts: Object.fromEntries(conflicts.conflicts),
        fileConflicts: Object.fromEntries(conflicts.fileConflicts),
      };

      const sourceChange = await graph.getChange(sourceId);

      if (!sourceChange) {
        throw new JJError('NOT_FOUND', `Source change ${args.source} not found`);
      }

      // Through the history in Git too, where only the newest commit of a branch is a change.
      const [mine, theirs] = await linesOf([currentChangeId, sourceId]);
      const bases = nearestIn(new Set(mine.keys()), theirs);
      const baseChangeId = bases[0];
      let isThere = bases.length > 0;
      for (const id of bases) {
        // Below a shallow clone, only its ID is known.
        isThere &&= baseGraph.nodes.has(id) || Boolean(await gitBackend?.readHistory?.(id));
      }

      if (!isThere) {
        throw new JJError('MERGE_ERROR', 'No common ancestor found for merge', {
          suggestion:
            'In a shallow Git clone, the common commit can be missing: fetch more of the history ' +
            'with the depth option of git.fetch()',
        });
      }

      // Get file contents for three-way merge
      const baseFiles = new Map();
      const leftFiles = new Map();
      const rightFiles = new Map();

      // Load base files from snapshot
      const isChange = bases.length === 1 && baseGraph.nodes.has(baseChangeId);
      const baseChange = isChange
        ? await graph.getChange(baseChangeId)
        : await mergeParents(bases, { id: currentChangeId });
      if (baseChange && baseChange.fileSnapshot) {
        for (const [filePath, content] of Object.entries(baseChange.fileSnapshot)) {
          baseFiles.set(filePath, content);
        }
      }

      // Load current (left) files from working copy. A file that nothing tracks
      // yet, but that the source has too, is one of them: the merge would replace it.
      const fileSnapshotBefore = await snapshotFilesystem({
        also: sourceChange.fileSnapshot,
        onUnreadable: (file, error) => {
          // File might be deleted - throw error for explicit handling
          throw new JJError(
            'MERGE_FILE_READ_FAILED',
            `Could not read file ${file} for merge: ${error.message}`,
            {
              file,
              originalError: error.message,
              suggestion: 'File may be deleted or inaccessible',
            }
          );
        },
      });
      const left = await contentWith(await graph.getChange(currentChangeId), fileSnapshotBefore);
      for (const [file, entry] of Object.entries(left.fileSnapshot)) leftFiles.set(file, entry);
      const tracked = new Set(await workingCopy.listFiles());

      // Load source (right) files from snapshot
      if (sourceChange && sourceChange.fileSnapshot) {
        for (const [filePath, content] of Object.entries(sourceChange.fileSnapshot)) {
          rightFiles.set(filePath, content);
        }
      }

      // The user has files of his own under these names. The merge can leave them alone when
      // it does not change the file in the change.
      const own = Object.keys(workingCopy.own).filter((name) => leftFiles.has(name));
      const isKept = (/** @type {string} */ name) =>
        baseFiles.get(name) === rightFiles.get(name) ||
        leftFiles.get(name) === rightFiles.get(name);
      const added = [...rightFiles.keys()].filter(
        (name) => isWorkingCopyPath(name) && !leftFiles.has(name)
      );
      await recordedInTheWay(
        [...added, ...own.filter((name) => !isKept(name))],
        fileSnapshotBefore
      );
      for (const name of own) {
        for (const side of [baseFiles, leftFiles, rightFiles]) side.delete(name);
      }

      // The merge writes its result to disk, where files outside the sparse patterns are
      // not looked at.
      assertInSparse(
        [...new Set([...baseFiles.keys(), ...rightFiles.keys()])].filter((file) => {
          const right = rightFiles.get(file);
          return right !== baseFiles.get(file) && right !== leftFiles.get(file);
        })
      );

      // Detect conflicts (v0.5: pass custom drivers and working copy dir). The
      // files are written after the operation is recorded.
      /** @type {Array<() => Promise<void>>} */
      const writes = [];
      const both = separateSides(baseFiles, leftFiles, rightFiles);
      const detectedConflicts = await conflicts.detectConflicts({
        baseFiles,
        leftFiles,
        rightFiles,
        drivers: args.drivers || {}, // v0.5: custom merge drivers
        workingCopyDir: /** @type {any} */ (args.dryRun ? null : dir), // v0.5: skip file writes in dry-run
        baseChange: baseChangeId, // v0.5: metadata for drivers
        leftChange: currentChangeId,
        rightChange: sourceId,
        writes,
      });

      for (const conflict of detectedConflicts) {
        if (!leftFiles.has(conflict.path) || tracked.has(conflict.path)) continue;
        conflict.message =
          'The source adds this file, and an untracked file with other content is in its place. ' +
          'It is the left side: choose with conflicts.resolve()';
      }

      // On disk nothing changes there.
      for (const name of both) {
        detectedConflicts.push(
          conflicts.createPathConflict(
            name,
            { files: baseChange?.fileSnapshot || {} },
            {
              id: currentChangeId,
              files: left.fileSnapshot,
              executables: left.executables,
            },
            {
              id: sourceId,
              files: sourceChange.fileSnapshot || {},
              executables: (await modesOf(sourceChange)).executables,
            }
          )
        );
      }

      // v0.5: Dry-run mode - return preview without applying changes
      if (args.dryRun) {
        return {
          merged: false,
          dryRun: true,
          conflicts: detectedConflicts,
          base: baseChangeId,
          left: currentChangeId,
          right: sourceId,
        };
      }

      // Store detected conflicts
      for (const conflict of detectedConflicts) {
        await conflicts.addConflict(conflict);
      }

      // Issue #48 (R2): the AFTER state — see conflicts.resolve()'s
      // matching `conflictsSnapshotAfter` and computeGraphReversal's doc
      // comment for why landing exactly on this op needs it.
      const conflictsSnapshotAfter = {
        conflicts: Object.fromEntries(conflicts.conflicts),
        fileConflicts: Object.fromEntries(conflicts.fileConflicts),
      };

      const settleOwn = await watchIgnored([...baseFiles.keys(), ...rightFiles.keys()]);

      // Record operation with conflicts snapshot
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: `merge ${args.source}`,
        parents: [],
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: [currentChangeId, sourceId],
          workingCopy: currentChangeId,
          fileSnapshot: fileSnapshotBefore,
        },
        conflictsSnapshot, // Store conflicts state before merge for undo
        conflictsSnapshotAfter,
      });

      // Track the files the merge adds, or undo() would leave them behind. The
      // next snapshot of the working copy still has to find them new.
      const trackedFiles = new Set(await workingCopy.listFiles());
      const untrackedFiles = [...rightFiles.keys()].filter(
        (name) => !trackedFiles.has(name) && isWorkingCopyPath(name) && isInSparse(name)
      );
      await workingCopy.expectFiles(untrackedFiles);
      for (const write of writes) await write();

      /** @type {Map<string, any>} */
      const track = new Map();
      for (const filePath of untrackedFiles) {
        const stats = await contents.lstat(path.join(dir, filePath));
        if (stats) track.set(filePath, { size: NOT_RECORDED, mode: stats.mode });
      }
      await workingCopy.untrackFiles(untrackedFiles.filter((name) => !track.has(name)));
      await workingCopy.trackFiles(track);
      await settleOwn();

      return {
        merged: true,
        conflicts: detectedConflicts,
        base: baseChangeId,
        left: currentChangeId,
        right: sourceId,
      };
    },

    /**
     * Conflicts API
     */
    conflicts: {
      /**
       * List active (unresolved) conflicts
       *
       * @param {Record<string, any>} opts - List options
       */
      async list(opts = {}) {
        await conflicts.load();
        // By default, only show unresolved conflicts
        await graph.load();
        return await withChanges(
          opts.includeResolved ? conflicts.listConflicts() : openConflicts()
        );
      },

      /**
       * Resolve a conflict (v0.5 enhanced)
       *
       * @param {Record<string, any>} args - Resolution arguments
       */
      async resolve(args) {
        await assertNoForeignHead();
        if (!args || !args.conflictId) {
          throw new JJError('INVALID_ARGUMENT', 'Missing conflictId');
        }

        // As a word, it is the side (issue #209).
        if (STRATEGIES.includes(args.resolution)) {
          if (args.strategy && args.strategy !== args.resolution) {
            throw new JJError(
              'INVALID_ARGUMENT',
              `The resolution is "${args.resolution}" and the strategy "${args.strategy}"`,
              { suggestion: 'Pass only one of them' }
            );
          }
          args = { conflictId: args.conflictId, strategy: args.resolution };
        }

        await conflicts.load();

        // Get the conflict
        const conflict = conflicts.getConflict(args.conflictId);
        if (!conflict) {
          throw new JJError('CONFLICT_NOT_FOUND', `Conflict ${args.conflictId} not found`);
        }

        // Snapshot BEFORE mutating so undo()/redo()/operations.restore()
        // can reverse this resolution — issue #43(4): conflicts.resolve()
        // previously recorded no operation at all, so resolving a conflict
        // could never be undone: no changeSnapshot of the working-copy
        // change's content, no conflictsSnapshot of the pre-resolve
        // conflict state, and no fileSnapshot of the on-disk content
        // before the resolved content was written.
        await graph.load();
        await workingCopy.load();
        assertInSparse([conflict.path]);
        /** @type {Record<string, any>} */
        const changeSnapshot = {};
        const isByStrategy =
          args.strategy &&
          (conflict.files ? args.resolution === undefined : !args.resolution && !args.driver);
        if (isByStrategy) await assertStrategy(conflict, args.strategy);
        if (conflict.files && args.strategy !== 'ours') await changeWith(conflict);
        const fileSnapshotBefore = await recordBeforeResolving([conflict]);
        // A copy, because resolveConflict() below changes the conflict object itself.
        conflictsBefore ??= snapshotConflicts();
        const conflictsSnapshotBefore = conflictsBefore;

        let resolvedContent;

        // v0.5: Support different resolution methods
        if (conflict.files) {
          await applyPathResolution(conflict, args, changeSnapshot);
        } else if (args.resolution) {
          // Manual resolution provided
          resolvedContent = args.resolution;
        } else if (args.driver) {
          // Use merge driver
          const driver = mergeDrivers.get(args.driver);
          if (!driver) {
            throw new JJError('DRIVER_NOT_FOUND', `Driver ${args.driver} not found`);
          }

          const driverResult = await mergeDrivers.executeDriver(
            driver,
            /** @type {any} */ ({
              path: conflict.path,
              base: await sideValue(conflict.sides.base),
              ours: await sideValue(conflict.sides.left),
              theirs: await sideValue(conflict.sides.right),
            }),
            mergeDrivers.isBinaryFile(conflict.path, await sideValue(conflict.sides.left))
          );

          if (driverResult.hasConflict) {
            throw new JJError('DRIVER_FAILED', `Driver could not resolve conflict`);
          }

          resolvedContent = driverResult.content;
        } else if (args.strategy) {
          // Use resolution strategy
          resolvedContent = await _resolveWithStrategy(conflict, args.strategy);
        } else {
          throw new JJError('INVALID_ARGUMENT', 'Must provide resolution, driver, or strategy');
        }

        const writeOut =
          !conflict.files &&
          (await applyResolution(conflict, resolvedContent, changeSnapshot, fileSnapshotBefore));

        // Mark conflict as resolved
        await conflicts.resolveConflict(args.conflictId, 'manual');
        await conflicts.save();

        // Issue #48 (R2): `computeGraphReversal` recovers "the state right
        // after landingOp" for conflicts by scanning for a LATER op's
        // "before" snapshot — that only exists if some later op also
        // touched conflicts. Conflict resolution is usually a one-off
        // event with nothing later re-touching the ConflictModel at all, so
        // landing operations.restore()/undo()/redo() exactly on THIS op
        // found no candidate and left whatever conflict state happened to
        // already be live completely untouched — restoring the resolved
        // FILE content correctly (that part goes through the ordinary
        // changeSnapshot path, which usually does have a later toucher)
        // while leaving the change's conflict marked unresolved. Recording
        // the AFTER state directly closes that gap without needing a later
        // op to exist at all.
        const conflictsSnapshotAfter = {
          conflicts: Object.fromEntries(conflicts.conflicts),
          fileConflicts: Object.fromEntries(conflicts.fileConflicts),
        };

        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `resolve conflict ${args.conflictId} (${conflict.path})`,
          parents: [],
          changeSnapshot,
          conflictsSnapshot: conflictsSnapshotBefore,
          conflictsSnapshotAfter,
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: await computeCurrentHeads(),
            workingCopy: workingCopy.getCurrentChangeId(),
            fileSnapshot: fileSnapshotBefore,
          },
        });

        // Only now, so that what they replace is in the log also when this stops halfway.
        if (writeOut) await writeOut();
        else await checkOutAgain(changeSnapshot);
        return { resolved: true };
      },

      /**
       * Resolve all conflicts (v0.5)
       *
       * @param {Record<string, any>} args - Resolution arguments
       */
      async resolveAll(args) {
        if (!args || !args.strategy) {
          throw new JJError('INVALID_ARGUMENT', 'Missing strategy');
        }

        await graph.load();
        await workingCopy.load();
        await conflicts.load();
        const allConflicts = openConflicts();

        // Filter conflicts if requested
        let toResolve = allConflicts;
        if (args.filter && args.filter.path) {
          const pattern = args.filter.path;
          toResolve = allConflicts.filter((c) => {
            // Simple pattern matching - exact match or glob
            if (pattern.includes('*')) {
              const regex = new RegExp('^' + pattern.replace(/\*/g, '.*') + '$');
              return regex.test(c.path);
            }
            return c.path === pattern;
          });
        }

        await workingCopy.load();
        assertInSparse(toResolve.map((conflict) => conflict.path));
        /** @type {Record<string, any>} */
        const changeSnapshot = {};
        const hasPaths = toResolve.some((conflict) => conflict.files);
        const fileSnapshotBefore = await recordBeforeResolving(toResolve);
        conflictsBefore ??= snapshotConflicts();
        const conflictsSnapshot = conflictsBefore;

        // Resolve each conflict
        let resolvedCount = 0;
        /** @type {Array<() => Promise<void>>} */
        const writes = [];
        for (const conflict of toResolve) {
          try {
            if (conflict.files) await applyPathResolution(conflict, args, changeSnapshot);
            else {
              const resolvedContent = await _resolveWithStrategy(conflict, args.strategy);
              writes.push(
                await applyResolution(conflict, resolvedContent, changeSnapshot, fileSnapshotBefore)
              );
            }

            // Mark as resolved
            await conflicts.resolveConflict(conflict.conflictId, args.strategy);
            resolvedCount++;
          } catch (error) {
            console.warn(`Failed to resolve ${conflict.path}: ${error.message}`);
          }
        }

        await conflicts.save();

        if (resolvedCount > 0) {
          await oplog.recordOperation({
            timestamp: new Date().toISOString(),
            user: await getUserOplogInfo(),
            description: `resolve ${resolvedCount} conflict(s) with ${args.strategy}`,
            parents: [],
            changeSnapshot,
            conflictsSnapshot,
            conflictsSnapshotAfter: snapshotConflicts(),
            view: {
              bookmarks: {},
              remoteBookmarks: {},
              heads: await computeCurrentHeads(),
              workingCopy: workingCopy.getCurrentChangeId(),
              fileSnapshot: fileSnapshotBefore,
            },
          });
          for (const writeOut of writes) await writeOut();
          if (hasPaths) await checkOutAgain(changeSnapshot);
        }

        return { resolved: resolvedCount, total: toResolve.length };
      },

      /**
       * Get conflict markers for a conflict (v0.5)
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<string>} Conflict markers in standard format
       */
      async markers(args) {
        if (!args || !args.conflictId) {
          throw new JJError('INVALID_ARGUMENT', 'Missing conflictId');
        }

        await conflicts.load();
        const conflict = conflicts.getConflict(args.conflictId);

        if (!conflict) {
          throw new JJError('CONFLICT_NOT_FOUND', `Conflict ${args.conflictId} not found`);
        }

        if (conflict.files) {
          throw new JJError('INVALID_CONFLICT_TYPE', `${conflict.path} has no conflict markers`, {
            suggestion: 'One side is a directory: the files of both sides are in conflict.files',
          });
        }
        return await markersOf(conflict);
      },

      /**
       * Mark conflict as resolved
       */
      async markResolved(/** @type {Record<string, any>} */ args) {
        if (!args || !args.conflictId) {
          throw new JJError('INVALID_ARGUMENT', 'Missing conflictId');
        }

        await conflicts.load();
        const conflictsSnapshot = snapshotConflicts();
        await conflicts.resolveConflict(args.conflictId, 'manual');
        await conflicts.save();

        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `mark conflict ${args.conflictId} as resolved`,
          parents: [],
          conflictsSnapshot,
          conflictsSnapshotAfter: snapshotConflicts(),
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: await computeCurrentHeads(),
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { resolved: true };
      },
    },

    /**
     * Interactive conflict resolution (stub - not supported)
     *
     * This is a stub method that throws an error explaining why interactive
     * conflict resolution is not available in JavaScript/browser environments.
     *
     * @throws {JJError} Always throws UNSUPPORTED_OPERATION
     */
    async resolve(/** @type {Record<string, any>} */ args = {}) {
      // Check for external merge tool usage
      if (args.tool) {
        throw new JJError('UNSUPPORTED_OPERATION', 'External merge tools not supported', {
          feature: 'resolve --tool',
          reason: 'External merge tools require system integration not available in library API',
          alternative: 'Use jj.conflicts.resolve() with programmatic resolution',
          suggestion: 'For conflict resolution, use the programmatic API or resolve files manually',
        });
      }

      throw new JJError(
        'UNSUPPORTED_OPERATION',
        'Interactive conflict resolution (jj resolve) is not supported in JavaScript environments',
        {
          suggestion: [
            'Use the programmatic conflict API instead:',
            '  - jj.conflicts.list() to see conflicts',
            '  - jj.conflicts.markers({ conflictId }) to get conflict markers',
            '  - jj.conflicts.resolve({ conflictId, strategy }) or { conflictId, resolution } to resolve',
            '  - jj.conflicts.resolveAll({ strategy, filter: { path } }) for bulk resolution',
            '',
            'Interactive conflict resolution requires a terminal and editor,',
            'which are not available in JavaScript/browser contexts.',
          ].join('\n'),
        }
      );
    },

    /**
     * File operations namespace - Matches JJ CLI file commands
     */
    file: {
      /**
       * Show file content (matches `jj file show`)
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<string|Uint8Array>} File contents
       */
      async show(args) {
        return await jj.read(args);
      },

      /**
       * List files (matches `jj file list`)
       *
       * @param {Record<string, any>} [args={}] - Arguments
       * @returns {Promise<Array<string>>} Array of file paths
       */
      async list(args = {}) {
        return await jj.listFiles(args);
      },

      /**
       * Search file contents (matches `jj file search`, jj v0.37).
       *
       * Searches the tracked files of a change (defaults to the working copy)
       * for lines matching a pattern. Following jj v0.41, the pattern is treated
       * as a regular expression by default; pass `{ kind: 'substring' }` for a
       * literal search. isomorphic-jj has always returned the matched line
       * (and its 1-based `lineNumber`) alongside the path, which is what jj
       * v0.44 made the CLI's new default (`jj file search` used to print only
       * file paths). Pass `{ nameOnly: true }` for the pre-v0.44 CLI
       * behavior — a deduplicated list of matching file paths, matching the
       * new `--name-only` flag.
       *
       * @param {Record<string, any>} args - Arguments. Pass `nameOnly: true`
       *   to return only unique matching file paths instead of per-line
       *   matches (jj v0.44 `--name-only`)
       * @returns {Promise<Array<{path: string, lineNumber: number, line: string}>|Array<string>>}
       */
      async search(args) {
        if (!args || !args.pattern) {
          throw new JJError('INVALID_ARGUMENT', 'Missing pattern argument', {
            suggestion: 'Provide a search pattern: { pattern: "TODO" }',
          });
        }

        // v1.6: when searching the working copy, snapshot the disk first so
        // out-of-band files are searchable.
        if (!args.changeId && !args.change) {
          await autoSnapshotWorkingCopy();
        }

        await graph.load();
        const changeId = args.changeId || args.change || workingCopy.getCurrentChangeId();
        const change = await graph.getChange(changeId);
        if (!change) {
          throw new JJError('CHANGE_NOT_FOUND', `Change ${changeId} not found`);
        }

        const kind = args.kind || 'regex';
        let matcher;
        if (kind === 'substring') {
          matcher = (/** @type {any} */ line) => line.includes(args.pattern);
        } else {
          let regex;
          try {
            regex = new RegExp(args.pattern);
          } catch (error) {
            throw new JJError('INVALID_PATTERN', `Invalid regex pattern: ${error.message}`, {
              pattern: args.pattern,
            });
          }
          matcher = (/** @type {any} */ line) => regex.test(line);
        }

        const snapshot = change.fileSnapshot || {};
        /** @type {any[]} */
        const results = [];
        for (const [filePath, content] of Object.entries(snapshot)) {
          if (args.path && filePath !== args.path) continue;
          if (isUnreadable(content) || !(await contents.isHeld(content))) continue;
          const text = await contents.text(content);
          if (text === null) continue; // skip binary
          const lines = text.split('\n');
          lines.forEach((line, index) => {
            if (matcher(line)) {
              results.push({ path: filePath, lineNumber: index + 1, line });
            }
          });
        }

        if (args.nameOnly) {
          return Array.from(new Set(results.map((r) => r.path)));
        }
        return results;
      },

      /**
       * Write file content (organized file operation)
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Object>} Write result with file info
       */
      async write(args) {
        return await jj.write(args);
      },

      /**
       * Move/rename file (organized file operation)
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Object>} Move result
       */
      async move(args) {
        return await jj.move(args);
      },

      /**
       * Remove file (organized file operation)
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Object>} Remove result with file info
       */
      async remove(args) {
        return await jj.remove(args);
      },

      /**
       * Show which revision modified each line (matches `jj file annotate` / git blame)
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Array<any>>} Array of line annotations with changeId, author, timestamp, and content
       */
      async annotate(args) {
        if (!args || !args.path) {
          throw new JJError('INVALID_ARGUMENT', 'Missing path argument', {
            suggestion: 'Provide a file path to annotate',
          });
        }

        await graph.load();

        // Get the starting change (default to working copy)
        const startChangeId = args.changeId || workingCopy.getCurrentChangeId();
        const startChange = await graph.getChange(startChangeId);
        if (!startChange) {
          throw new JJError('CHANGE_NOT_FOUND', `Change ${startChangeId} not found`);
        }

        // Read current file content
        const content = await jj.read({ path: args.path, changeId: startChangeId });
        const lines = typeof content === 'string' ? content.split('\n') : [];

        // For each line, find which change last modified it
        const annotations = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];

          // Traverse history to find the change that introduced this line
          let currentChangeId = startChangeId;
          let foundChange = startChange;

          while (currentChangeId) {
            const change = await graph.getChange(currentChangeId);
            if (!change) break;

            // Check if this change modified the file
            if (change.fileSnapshot && change.fileSnapshot[args.path] !== undefined) {
              foundChange = change;
              break;
            }

            // Move to parent (simplified - takes first parent)
            currentChangeId =
              change.parents && change.parents.length > 0 ? change.parents[0] : null;
          }

          annotations.push({
            lineNumber: i + 1,
            changeId: foundChange.changeId,
            author: foundChange.author,
            timestamp: foundChange.timestamp,
            content: line,
          });
        }

        return annotations;
      },

      /**
       * Change file permissions (matches `jj file chmod`)
       * Note: Only works in Node.js, not in browsers
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Object>} chmod result
       */
      async chmod(args) {
        if (!args || !args.path) {
          throw new JJError('INVALID_ARGUMENT', 'Missing path argument', {
            suggestion: 'Provide a file path to chmod',
          });
        }

        if (args.mode === undefined) {
          throw new JJError('INVALID_ARGUMENT', 'Missing mode argument', {
            suggestion: 'Provide a mode: { path: "file.sh", mode: 0o755 }',
          });
        }

        // Check if we're in a browser environment
        if (typeof process === 'undefined' || !fs.promises.chmod) {
          throw new JJError(
            'UNSUPPORTED_OPERATION',
            'chmod is not supported in browser environments',
            {
              suggestion: 'chmod only works in Node.js',
            }
          );
        }

        args = { ...args, path: withoutTrailingSlash(args.path) };
        const fullPath = path.join(dir, args.path);

        // Convert string mode to number if needed
        const mode = typeof args.mode === 'string' ? parseInt(args.mode, 8) : args.mode;

        await workingCopy.load();
        assertInSparse(await resolveInRepository(args.path, true));
        await fs.promises.chmod(fullPath, mode);

        // Get updated file stats
        const stats = await fs.promises.stat(fullPath);

        return {
          path: args.path,
          mode: stats.mode,
          modeOctal: (stats.mode & parseInt('777', 8)).toString(8),
        };
      },

      /**
       * Track files (stub - not supported)
       *
       * This is a stub method that throws an error explaining why explicit
       * file tracking is not needed in JavaScript environments.
       *
       * @param {Record<string, any>} _args - Arguments
       * @throws {JJError} Always throws UNSUPPORTED_OPERATION
       */
      async track(_args) {
        throw new JJError(
          'UNSUPPORTED_OPERATION',
          'Explicit file tracking (jj file track) is not needed in JavaScript environments',
          {
            suggestion: [
              'Files are automatically tracked when you write them:',
              '  - jj.file.write({ path, data }) - Automatically tracks the file',
              '  - jj.write({ path, data }) - Same as above (convenience method)',
              '',
              'The file tracking system in JJ CLI is designed for manual filesystem',
              'edits (using editors, command-line tools, etc.). In isomorphic-jj,',
              'all file modifications go through the API, so tracking is automatic.',
              '',
              'To add a file to the repository, simply write it:',
              '  await jj.write({ path: "myfile.txt", data: "content" });',
            ].join('\n'),
          }
        );
      },

      /**
       * Untrack files (stub - not supported)
       *
       * This is a stub method that throws an error explaining why explicit
       * file untracking is not needed in JavaScript environments.
       *
       * @param {Record<string, any>} _args - Arguments
       * @throws {JJError} Always throws UNSUPPORTED_OPERATION
       */
      async untrack(_args) {
        throw new JJError(
          'UNSUPPORTED_OPERATION',
          'Explicit file untracking (jj file untrack) is not needed in JavaScript environments',
          {
            suggestion: [
              'To remove a file from the repository, use:',
              '  - jj.file.remove({ path }) - Removes and untracks the file',
              '  - jj.remove({ path }) - Same as above (convenience method)',
              '',
              'The file tracking system in JJ CLI is designed for manual filesystem',
              'edits (using editors, command-line tools, etc.). In isomorphic-jj,',
              'all file modifications go through the API, so untracking is automatic',
              'when you remove a file.',
              '',
              'To remove a file:',
              '  await jj.remove({ path: "myfile.txt" });',
            ].join('\n'),
          }
        );
      },
    },

    /**
     * Workspace API - Multiple working copies
     */
    workspace: {
      /**
       * Add a new workspace
       *
       * @param {Record<string, any>} args - Workspace arguments
       */
      async add(args) {
        await workspaces.load();

        // If no changeId specified, default to current working copy change
        if (!args.changeId) {
          const currentChangeId = workingCopy.getCurrentChangeId();
          args = { ...args, changeId: currentChangeId };
        }

        const workspace = /** @type {any} */ (await workspaces.add(/** @type {any} */ (args)));

        // If a change was specified, check it out in the new workspace
        if (args.changeId) {
          await graph.load();
          const change = await graph.getChange(args.changeId);
          if (!change) {
            throw new JJError('CHANGE_NOT_FOUND', `Change ${args.changeId} not found`);
          }

          // Restore files from change snapshot to the new workspace
          if (change.fileSnapshot) {
            const { files } = checkPaths(change.fileSnapshot);
            for (const filePath of linksLast(Object.keys(files), files)) {
              const content = files[filePath];
              try {
                if (await contents.linkAbove(filePath, workspace.path)) continue;
                const fullPath = path.join(workspace.path, filePath);
                await contents.write(fullPath, content);
                const isLink = linkTarget(content) !== null;
                if (!isLink && workingCopy.wasExecutable(filePath) && fs.promises.chmod) {
                  await fs.promises.chmod(fullPath, 0o755);
                }
              } catch (error) {
                throw new JJError(
                  'WORKSPACE_FILE_RESTORE_FAILED',
                  `Failed to restore file ${filePath} to workspace: ${error.message}`,
                  { filePath, workspacePath: workspace.path, originalError: error.message }
                );
              }
            }
          }
        }

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `add workspace at ${workspace.path}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return workspace;
      },

      /**
       * Remove a workspace
       *
       * @param {Record<string, any>} args - Remove arguments
       */
      async remove(args) {
        if (!args || !args.id) {
          throw new JJError('INVALID_ARGUMENT', 'Missing workspace ID');
        }

        await workspaces.load();
        const workspace = workspaces.get(args.id);
        // add() itself writes files into the workspace, so "empty" cannot be
        // the test: removal is safe when nothing there differs from what add()
        // wrote.
        await workspaces.remove(
          args.id,
          args.force || ((/** @type {string} */ place) => isUntouched(workspace, place))
        );

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `remove workspace ${args.id}`,
          irreversible: 'the files of the workspace were deleted',
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { removed: true };
      },

      /**
       * Forget a workspace without removing files (matches `jj workspace forget`)
       *
       * @param {Record<string, any>} args - Forget arguments
       */
      async forget(args) {
        if (!args || !args.id) {
          throw new JJError('INVALID_ARGUMENT', 'Missing workspace ID');
        }

        await workspaces.load();
        await workspaces.forget(args.id);

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `forget workspace ${args.id}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { forgotten: true };
      },

      /**
       * List all workspaces
       */
      async list() {
        await workspaces.load();
        return /** @type {any[]} */ (workspaces.list());
      },

      /**
       * Get a specific workspace
       *
       * @param {string} id - Workspace ID
       */
      async get(id) {
        await workspaces.load();
        const workspace = /** @type {any} */ (workspaces.get(id));
        if (!workspace) {
          throw new JJError('WORKSPACE_NOT_FOUND', `Workspace ${id} not found`);
        }
        return workspace;
      },

      /**
       * Rename a workspace (matches `jj workspace rename`)
       *
       * @param {Record<string, any>} args - Rename arguments
       * @returns {Promise<Object>} Updated workspace
       */
      async rename(args) {
        if (!args || !args.workspace || !args.newName) {
          throw new JJError('INVALID_ARGUMENT', 'Missing workspace or newName');
        }

        await workspaces.load();
        const workspace = /** @type {any} */ (workspaces.get(args.workspace));
        if (!workspace) {
          throw new JJError('WORKSPACE_NOT_FOUND', `Workspace ${args.workspace} not found`);
        }

        workspace.name = args.newName;
        await workspaces.save();

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `rename workspace ${args.workspace} to ${args.newName}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return workspace;
      },

      /**
       * Get workspace root directory (matches `jj workspace root`)
       *
       * @param {Record<string, any>} [args={}] - Arguments
       * @returns {Promise<string>} Root directory path
       */
      async root(args = {}) {
        // If no workspace specified, return current repository root
        if (!args.workspace) {
          return dir;
        }

        await workspaces.load();

        // Try to get by ID first, then by name
        let workspace = /** @type {any} */ (workspaces.get(args.workspace));
        if (!workspace) {
          // Search by name
          const allWorkspaces = /** @type {any[]} */ (workspaces.list());
          workspace = allWorkspaces.find((ws) => ws.name === args.workspace);
        }

        if (!workspace) {
          throw new JJError('WORKSPACE_NOT_FOUND', `Workspace ${args.workspace} not found`);
        }

        return workspace.path;
      },

      /**
       * Update stale workspaces (matches `jj workspace update-stale`)
       *
       * @param {Record<string, any>} [args={}] - Arguments
       * @returns {Promise<Object>} Update result
       */
      async updateStale(args = {}) {
        await workspaces.load();
        await graph.load();

        const allWorkspaces = /** @type {any[]} */ (workspaces.list());
        const staleWorkspaces = [];

        for (const ws of allWorkspaces) {
          // Skip workspaces without a changeId - they're fresh/uninitialized, not stale
          if (!ws.changeId) {
            continue;
          }

          // Check if workspace's change still exists and is not abandoned
          const change = await graph.getChange(ws.changeId);
          if (!change || change.abandoned) {
            staleWorkspaces.push(ws);
          }
        }

        // If specific workspace requested, only update that one
        const toUpdate = args.workspace
          ? staleWorkspaces.filter((ws) => ws.id === args.workspace || ws.name === args.workspace)
          : staleWorkspaces;

        if (args.workspace && toUpdate.length === 0) {
          // Look up the workspace to get its name for a better error message
          let workspace = /** @type {any} */ (workspaces.get(args.workspace));
          if (!workspace) {
            const allWorkspaces = /** @type {any[]} */ (workspaces.list());
            workspace = allWorkspaces.find((ws) => ws.name === args.workspace);
          }
          const workspaceName = workspace ? workspace.name : args.workspace;
          throw new JJError('WORKSPACE_NOT_STALE', `Workspace ${workspaceName} is not stale`);
        }

        // Update each stale workspace to a valid change (use current working copy)
        const currentChangeId = workingCopy.getCurrentChangeId();
        for (const ws of toUpdate) {
          ws.changeId = currentChangeId;
        }

        if (toUpdate.length > 0) {
          await workspaces.save();

          // Record operation
          await oplog.recordOperation({
            timestamp: new Date().toISOString(),
            user: await getUserOplogInfo(),
            description: `update ${toUpdate.length} stale workspace(s)`,
            parents: [],
            view: {
              bookmarks: {},
              remoteBookmarks: {},
              heads: [],
              workingCopy: currentChangeId,
            },
          });
        }

        return {
          updated: toUpdate.length,
          workspaces: toUpdate.map((ws) => ({ id: ws.id, name: ws.name })),
        };
      },
    },

    /**
     * Background operations API
     */
    background: {
      /**
       * Start background operations
       */
      async start() {
        if (!jj.backgroundOps) {
          // It is outside of the turns, so it calls the methods as the user does.
          instance.backgroundOps = new BackgroundOps(instance, fs, dir);
        }
        await jj.backgroundOps.start();
        return { started: true };
      },

      /**
       * Stop background operations
       */
      async stop() {
        if (!jj.backgroundOps) {
          return { stopped: false };
        }
        await jj.backgroundOps.stop();
        return { stopped: true };
      },

      /**
       * Queue a background operation
       *
       * @param {Function} operation - Async operation
       * @param {Record<string, any>} [opts] - Options
       */
      async queue(operation, opts) {
        if (!jj.backgroundOps) {
          throw new JJError('BACKGROUND_OPS_NOT_STARTED', 'Background operations not started', {
            suggestion: 'Call jj.background.start() first',
          });
        }
        return await jj.backgroundOps.queue(operation, opts);
      },

      /**
       * List background operations
       *
       * @param {Record<string, any>} [opts] - Filter options
       */
      listOperations(opts) {
        if (!jj.backgroundOps) {
          return [];
        }
        return jj.backgroundOps.listOperations(opts);
      },

      /**
       * Enable auto-snapshot on file changes
       *
       * @param {Record<string, any>} [opts] - Options
       */
      async enableAutoSnapshot(opts) {
        if (!jj.backgroundOps) {
          await this.start();
        }
        return await jj.backgroundOps.enableAutoSnapshot(opts);
      },

      /**
       * Watch a path for changes
       *
       * @param {string} path - Path to watch
       * @param {Function} callback - Callback(event, filename)
       */
      async watch(path, callback) {
        if (!jj.backgroundOps) {
          await this.start();
        }
        return await jj.backgroundOps.watch(path, callback);
      },

      /**
       * Unwatch a path
       *
       * @param {string} watcherId - Watcher ID
       */
      async unwatch(watcherId) {
        if (!jj.backgroundOps) {
          return;
        }
        await jj.backgroundOps.unwatch(watcherId);
      },
    },

    /**
     * Bookmark operations (branch management)
     */
    bookmark: {
      /**
       * List all bookmarks
       *
       * @param {{ allRemotes?: boolean }} [args] - `allRemotes`: also what was fetched, such as
       *   `origin/main`
       * @returns {Promise<Array<any>>} Array of bookmarks with name and changeId
       */
      async list({ allRemotes = false } = {}) {
        if (allRemotes) await graph.load();
        await bookmarks.load();
        const all = await bookmarks.list();
        return allRemotes ? all : all.filter(({ commitId }) => !commitId);
      },

      /**
       * Set/create a bookmark (matches `jj bookmark set`)
       *
       * @param {Record<string, any>} args - Bookmark arguments
       * @returns {Promise<Object>} Bookmark info
       */
      async set(args) {
        // Normalize: accept common parameter aliases
        if (args) {
          if (args.target && !args.changeId) {
            args = { ...args, changeId: args.target };
          } else if (args.change && !args.changeId) {
            args = { ...args, changeId: args.change };
          } else if (args.revision && !args.changeId) {
            args = { ...args, changeId: args.revision };
          }
        }

        if (!args || !args.name || !args.changeId) {
          throw new JJError('INVALID_ARGUMENT', 'Missing name or changeId', {
            args,
            suggestion:
              'Provide both: { name: "main", changeId: "abc123..." } (or use target/change/revision instead of changeId)',
          });
        }

        await assertChange(args.changeId);
        await bookmarks.load();
        await bookmarks.set(args.name, args.changeId);
        await bookmarks.save();

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `bookmark set ${args.name}`,
          parents: [],
          view: {
            bookmarks: { [args.name]: args.changeId },
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { name: args.name, changeId: args.changeId };
      },

      /**
       * Create a new bookmark (matches `jj bookmark create`)
       *
       * Unlike `set()`, this will fail if the bookmark already exists.
       *
       * @param {Record<string, any>} args - Bookmark arguments
       * @returns {Promise<Object>} Bookmark info
       */
      async create(args) {
        // Normalize: accept common parameter aliases
        if (args) {
          if (args.target && !args.changeId) {
            args = { ...args, changeId: args.target };
          } else if (args.change && !args.changeId) {
            args = { ...args, changeId: args.change };
          } else if (args.revision && !args.changeId) {
            args = { ...args, changeId: args.revision };
          }
        }

        if (!args || !args.name) {
          throw new JJError('INVALID_ARGUMENT', 'Missing name argument', {
            suggestion:
              'Provide: { name: "main", changeId: "abc123..." } or { name: "main" } for working copy',
          });
        }

        // Default to working copy if no changeId provided
        let changeId = args.changeId;
        if (!changeId) {
          await workingCopy.load();
          changeId = workingCopy.getCurrentChangeId();
        }

        await bookmarks.load();

        // Check if bookmark already exists
        const existingBookmark = await bookmarks.get(args.name);
        if (existingBookmark) {
          throw new JJError('BOOKMARK_EXISTS', `Bookmark ${args.name} already exists`, {
            suggestion: 'Use bookmark.move() to move it',
          });
        }

        await assertChange(changeId);
        await bookmarks.set(args.name, changeId);
        await bookmarks.save();

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `bookmark create ${args.name}`,
          parents: [],
          view: {
            bookmarks: { [args.name]: changeId },
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { name: args.name, changeId };
      },

      /**
       * Move a bookmark to a different change (matches `jj bookmark move`)
       *
       * @param {Record<string, any>} args - Bookmark arguments
       * @returns {Promise<Object>} Move result
       */
      async move(args) {
        // Normalize: accept common parameter aliases
        if (args) {
          if (args.target && !args.to) {
            args = { ...args, to: args.target };
          } else if (args.changeId && !args.to) {
            args = { ...args, to: args.changeId };
          } else if (args.change && !args.to) {
            args = { ...args, to: args.change };
          } else if (args.revision && !args.to) {
            args = { ...args, to: args.revision };
          }
        }

        if (!args || !args.name || !args.to) {
          throw new JJError('INVALID_ARGUMENT', 'Missing name or to', {
            args,
            suggestion:
              'Provide both: { name: "main", to: "abc123..." } (or use target/changeId/change/revision instead of to)',
          });
        }

        await bookmarks.load();
        const bookmarkChangeId = await bookmarks.get(args.name);
        if (!bookmarkChangeId) {
          throw new JJError('NOT_FOUND', `Bookmark ${args.name} not found`);
        }

        await assertChange(args.to);
        await bookmarks.move(args.name, args.to);

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `bookmark move ${args.name}`,
          parents: [],
          view: {
            bookmarks: { [args.name]: args.to },
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { name: args.name, from: bookmarkChangeId, to: args.to };
      },

      /**
       * Advance a bookmark to a descendant change (matches `jj bookmark advance`,
       * jj v0.39). Unlike move(), advance() only moves the bookmark *forward*
       * along the graph — the target must be a descendant of the bookmark's
       * current position (defaults to the working copy).
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<Object>} { name, from, to }
       */
      async advance(args) {
        if (args) {
          const alias = args.to || args.target || args.changeId || args.change || args.revision;
          if (alias) args = { ...args, to: alias };
        }
        if (!args || !args.name) {
          throw new JJError('INVALID_ARGUMENT', 'Missing bookmark name', {
            suggestion: 'Provide the bookmark name: { name: "main", to: "abc123..." }',
          });
        }

        await bookmarks.load();
        await graph.load();

        const from = await bookmarks.get(args.name);
        if (!from) {
          throw new JJError('NOT_FOUND', `Bookmark ${args.name} not found`);
        }

        const to = args.to || workingCopy.getCurrentChangeId();

        // The target must be a descendant of (or equal to) the current position.
        const descendants = new Set(await revset.getDescendants(from));
        if (to !== from && !descendants.has(to)) {
          throw new JJError(
            'BOOKMARK_NOT_ADVANCEABLE',
            `Cannot advance bookmark ${args.name}: ${to.slice(0, 8)} is not a descendant of ${from.slice(0, 8)}`,
            { suggestion: 'Use bookmark.move() to move a bookmark backward or sideways' }
          );
        }

        await bookmarks.move(args.name, to);

        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `bookmark advance ${args.name}`,
          parents: [],
          view: {
            bookmarks: { [args.name]: to },
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { name: args.name, from, to };
      },

      /**
       * Delete a bookmark (matches `jj bookmark delete`)
       *
       * @param {Record<string, any>} args - Bookmark arguments
       * @returns {Promise<Object>} Deletion result
       */
      async delete(args) {
        if (!args || !args.name) {
          throw new JJError('INVALID_ARGUMENT', 'Missing name', {
            suggestion: 'Provide bookmark name: { name: "feature" }',
          });
        }

        await bookmarks.load();
        const bookmark = await bookmarks.get(args.name);
        if (!bookmark) {
          throw new JJError('NOT_FOUND', `Bookmark ${args.name} not found`);
        }

        await bookmarks.delete(args.name);
        await bookmarks.save();

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `bookmark delete ${args.name}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { deleted: args.name };
      },

      /**
       * Rename a bookmark (matches `jj bookmark rename`)
       *
       * @param {Record<string, any>} args - Bookmark arguments
       * @returns {Promise<Object>} Rename result
       */
      async rename(args) {
        if (!args || !args.oldName || !args.newName) {
          throw new JJError('INVALID_ARGUMENT', 'Missing oldName or newName', {
            suggestion: 'Provide both: { oldName: "feature", newName: "feature-v2" }',
          });
        }

        await bookmarks.load();
        const bookmarkChangeId = await bookmarks.get(args.oldName);
        if (!bookmarkChangeId) {
          throw new JJError('NOT_FOUND', `Bookmark ${args.oldName} not found`);
        }

        // Create new bookmark with same changeId, delete old
        await bookmarks.set(args.newName, bookmarkChangeId);
        await bookmarks.delete(args.oldName);
        await bookmarks.save();

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `bookmark rename ${args.oldName} to ${args.newName}`,
          parents: [],
          view: {
            bookmarks: { [args.newName]: bookmarkChangeId },
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { oldName: args.oldName, newName: args.newName, changeId: bookmarkChangeId };
      },

      /**
       * Track a remote bookmark (matches `jj bookmark track`)
       *
       * @param {Record<string, any>} args - Bookmark arguments
       * @returns {Promise<Object>} Track result
       */
      async track(args) {
        if (!args || !args.name) {
          throw new JJError('INVALID_ARGUMENT', 'Missing bookmark name', {
            suggestion: 'Provide bookmark name: { name: "main", remote: "origin" }',
          });
        }

        const remote = args.remote || 'origin';
        const remoteBookmarkName = `${remote}/${args.name}`;

        // Store tracking info in bookmarks metadata
        await bookmarks.load();
        /** @type {Record<string, any>} */
        const tracking = withoutPrototype(bookmarks.tracking);
        tracking[args.name] = { remote, remoteName: args.name };
        bookmarks.tracking = tracking;
        // As jj does. It is where the remote has it until somebody moves it. When Git has a branch
        // of that name with other commits, git.import() makes the bookmark, and there.
        await graph.load();
        const now = bookmarks.fetched.get(remote)?.get(args.name);
        const there = now && bookmarks.idOf(now);
        let isLeft = false;
        if (there && !bookmarks.local.has(args.name) && (await graph.getChange(there))) {
          const branches = await readSyncedBranches();
          if (await passBranch(branches, args.name, { now })) {
            if (await baseGraph.adopt(there)) await baseGraph.save();
            bookmarks.local.set(args.name, there);
            await storage.write(GIT_REFS_PATH, branches);
          } else {
            isLeft = true;
          }
        }
        await bookmarks.save();

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `bookmark track ${args.name} from ${remote}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: { [remoteBookmarkName]: true },
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return {
          name: args.name,
          remote,
          tracking: true,
          ...(isLeft && {
            suggestion:
              `There is no local bookmark yet, as the branch ${args.name} in Git has other ` +
              'commits. git.import() makes it there',
          }),
        };
      },

      /**
       * Untrack a remote bookmark (matches `jj bookmark untrack`)
       *
       * @param {Record<string, any>} args - Bookmark arguments
       * @returns {Promise<Object>} Untrack result
       */
      async untrack(args) {
        if (!args || !args.name) {
          throw new JJError('INVALID_ARGUMENT', 'Missing bookmark name', {
            suggestion: 'Provide bookmark name: { name: "main" }',
          });
        }

        // Remove tracking info
        await bookmarks.load();
        /** @type {Record<string, any>} */
        const tracking = bookmarks.tracking || {};
        const wasTracking = tracking[args.name];
        delete tracking[args.name];
        bookmarks.tracking = tracking;
        await bookmarks.save();

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `bookmark untrack ${args.name}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { name: args.name, tracking: false, wasTracking: !!wasTracking };
      },

      /**
       * Forget a remote bookmark (matches `jj bookmark forget`)
       *
       * @param {Record<string, any>} args - Bookmark arguments
       * @returns {Promise<Object>} Forget result
       */
      async forget(args) {
        if (!args || !args.name) {
          throw new JJError('INVALID_ARGUMENT', 'Missing bookmark name', {
            suggestion: 'Provide bookmark name: { name: "feature", remote: "origin" }',
          });
        }

        const remote = args.remote || 'origin';

        // Untrack and remove local reference
        await bookmarks.load();
        /** @type {Record<string, any>} */
        const tracking = bookmarks.tracking || {};
        delete tracking[args.name];
        bookmarks.tracking = tracking;
        await bookmarks.save();

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `bookmark forget ${args.name} from ${remote}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { name: args.name, remote, forgotten: true };
      },
    },

    /**
     * Branch operations (alias for bookmark.*)
     *
     * JJ CLI historically used "branch" terminology before standardizing on "bookmark".
     * This namespace provides full compatibility with both naming conventions.
     *
     * All branch.* methods are aliases that call the corresponding bookmark.* methods.
     */
    get branch() {
      // Return bookmark namespace as branch alias
      return this.bookmark;
    },

    /**
     * Tag operations (immutable references)
     */
    tag: {
      /**
       * Create a new tag
       *
       * Tags are immutable references that cannot be moved once created.
       * Unlike bookmarks, tags are permanent markers typically used for releases.
       *
       * @param {Record<string, any>} args - Tag arguments
       * @returns {Promise<{name: string, changeId: string}>} Created tag
       * @throws {JJError} If tag already exists or name is invalid
       */
      async create(args) {
        if (!args || args.name === undefined || args.name === null) {
          throw new JJError('INVALID_ARGUMENT', 'Missing name argument', {
            suggestion:
              'Provide: { name: "v1.0.0", changeId: "abc123..." } or { name: "v1.0.0" } for working copy',
          });
        }

        // Default to working copy if no change is given
        let changeId = args.changeId || args.change || args.revision || args.target;
        if (!changeId) {
          await workingCopy.load();
          changeId = workingCopy.getCurrentChangeId();
        }

        await assertChange(changeId);
        // TagStore.create() will validate the name format
        const result = await tags.create(args.name, changeId);

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `tag create ${args.name}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            // Tag delta for this operation (mirrors how `bookmarks` records
            // its delta above), so operations.revert() can diff it — see
            // issue #12.
            tags: { [args.name]: changeId },
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return result;
      },

      /**
       * Create or update (move) a tag (matches `jj tag set`, jj v0.35).
       *
       * Unlike create(), set() is an upsert: it will point an existing tag at a
       * new change instead of erroring.
       *
       * @param {Record<string, any>} args - Tag arguments
       * @returns {Promise<{name: string, changeId: string, updated: boolean}>}
       */
      async set(args) {
        if (!args || args.name === undefined || args.name === null) {
          throw new JJError('INVALID_ARGUMENT', 'Missing name argument', {
            suggestion: 'Provide: { name: "v1.0.0", changeId: "abc123..." }',
          });
        }

        let changeId = args.changeId || args.change || args.revision || args.target;
        if (!changeId || changeId === '@') {
          await workingCopy.load();
          changeId = workingCopy.getCurrentChangeId();
        }

        await assertChange(changeId);
        await tags.load();
        const existed = await tags.exists(args.name);
        if (existed) {
          await tags.delete(args.name);
        }
        const result = await tags.create(args.name, changeId);

        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `tag set ${args.name}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            tags: { [args.name]: changeId },
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { ...result, updated: existed };
      },

      /**
       * List all tags. Each entry also carries a `tracking: { remote, ref }`
       * field when the tag is tracking a remote (jj v0.44 `jj tag track`).
       *
       * @param {Record<string, any>} [args] - Optional filter arguments
       * @returns {Promise<Array<Record<string, any>>>} List of tags
       */
      async list(args) {
        const pattern = args?.pattern;
        return await tags.list(pattern);
      },

      /**
       * Delete a tag
       *
       * @param {Record<string, any>} args - Tag arguments
       * @returns {Promise<{deleted: string}>} Deletion result
       * @throws {JJError} If tag doesn't exist
       */
      async delete(args) {
        if (!args || !args.name) {
          throw new JJError('INVALID_ARGUMENT', 'Missing name', {
            suggestion: 'Provide tag name: { name: "v1.0.0" }',
          });
        }

        await tags.delete(args.name);

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `tag delete ${args.name}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            tags: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { deleted: args.name };
      },

      /**
       * Associate a local tag with a remote tag so it is updated on fetch
       * (matches `jj tag track`, new in jj v0.44).
       *
       * jj v0.44 made tags remote-trackable just like bookmarks: fetched
       * tags are tracked by default, and `jj tag track`/`untrack` let you
       * opt individual tags in or out by hand. isomorphic-jj doesn't (yet)
       * auto-import remote tags during `git.fetch()` — see CHANGELOG — so
       * this records tracking intent/state the same way `bookmark.track()`
       * does, without changing fetch's own behavior.
       *
       * @param {Record<string, any>} args - Tag arguments: `{ name, remote }`
       *   (`name` is the local tag name to track; `remote` defaults to `'origin'`)
       * @returns {Promise<{name: string, remote: string, tracking: boolean}>}
       */
      async track(args) {
        if (!args || !args.name) {
          throw new JJError('INVALID_ARGUMENT', 'Missing tag name', {
            suggestion: 'Provide tag name: { name: "v1.0.0", remote: "origin" }',
          });
        }

        const remote = args.remote || 'origin';
        const remoteTagName = `${remote}/${args.name}`;

        const tagMap = await tags.load();
        /** @type {Record<string, any>} */
        const tracking = tags.tracking || {};
        tracking[args.name] = { remote, remoteName: args.name };
        tags.tracking = tracking;
        await tags.save(tagMap);

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `tag track ${args.name} from ${remote}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: { [remoteTagName]: true },
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { name: args.name, remote, tracking: true };
      },

      /**
       * Stop tracking a remote tag (matches `jj tag untrack`, new in jj v0.44).
       *
       * @param {Record<string, any>} args - Tag arguments: `{ name }`, the
       *   local tag name to stop tracking
       * @returns {Promise<{name: string, tracking: boolean, wasTracking: boolean}>}
       */
      async untrack(args) {
        if (!args || !args.name) {
          throw new JJError('INVALID_ARGUMENT', 'Missing tag name', {
            suggestion: 'Provide tag name: { name: "v1.0.0" }',
          });
        }

        const tagMap = await tags.load();
        /** @type {Record<string, any>} */
        const tracking = tags.tracking || {};
        const wasTracking = tracking[args.name];
        delete tracking[args.name];
        tags.tracking = tracking;
        await tags.save(tagMap);

        // Record operation
        await oplog.recordOperation({
          timestamp: new Date().toISOString(),
          user: await getUserOplogInfo(),
          description: `tag untrack ${args.name}`,
          parents: [],
          view: {
            bookmarks: {},
            remoteBookmarks: {},
            heads: [],
            workingCopy: workingCopy.getCurrentChangeId(),
          },
        });

        return { name: args.name, tracking: false, wasTracking: !!wasTracking };
      },
    },

    /**
     * Remote operations (high-level, namespaced alternatives to git.fetch/push)
     */
    remote: {
      /**
       * Fetch from remote (alias to jj.git.fetch for convenience)
       *
       * @param {Record<string, any>} args - Fetch arguments
       * @returns {Promise<Object>} Fetch result
       */
      async fetch(args) {
        return await jj.git.fetch(args);
      },

      /**
       * Push to remote (alias to jj.git.push for convenience)
       *
       * @param {Record<string, any>} args - Push arguments
       * @returns {Promise<Object>} Push result
       */
      async push(args) {
        return await jj.git.push(args);
      },

      /**
       * Add a remote (alias to jj.git.remote.add for convenience)
       *
       * @param {Record<string, any>} args - Remote arguments
       * @returns {Promise<Object>} Added remote info
       */
      async add(args) {
        return await jj.git.remote.add(args);
      },
    },

    /**
     * Configuration management
     */
    config: {
      /**
       * Get a configuration value (matches `jj config get`)
       *
       * @param {Record<string, any>} args - Config arguments
       * @returns {Promise<any>} Config value
       */
      async get(args) {
        // Support both 'key' and 'name' parameters
        const key = args?.key || args?.name;

        if (!args || !key) {
          throw new JJError('INVALID_ARGUMENT', 'Missing config key/name', {
            suggestion: 'Provide config key: { key: "user.name" }',
          });
        }

        // Ensure config is loaded at least once
        if (!userConfig.config) {
          await userConfig.load();
        }

        // Use userConfig.get() to preserve programmatic config
        return userConfig.get(key);
      },

      /**
       * Set a configuration value (matches `jj config set`)
       *
       * @param {Record<string, any>} args - Config arguments
       * @returns {Promise<Object>} Set result
       */
      async set(args) {
        // Support both 'key' and 'name' parameters
        const key = args?.key || args?.name;

        if (!args || !key || args.value === undefined) {
          throw new JJError('INVALID_ARGUMENT', 'Missing key/name or value', {
            suggestion: 'Provide both: { key: "user.name", value: "John Doe" }',
          });
        }

        await userConfig.load();

        // Handle nested keys (e.g., 'user.name')
        const parts = key.split('.');
        let obj = userConfig.config;

        for (let i = 0; i < parts.length - 1; i++) {
          if (!obj[parts[i]] || typeof obj[parts[i]] !== 'object') {
            obj[parts[i]] = {};
          }
          obj = obj[parts[i]];
        }

        obj[parts[parts.length - 1]] = args.value;
        await userConfig.save();

        return { key, name: key, value: args.value };
      },

      /**
       * List all configuration values (matches `jj config list`)
       *
       * @returns {Promise<Object>} All configuration values
       */
      async list() {
        await userConfig.load();
        return userConfig.config;
      },

      /**
       * Reload configuration (including workspace-specific config)
       * v0.35.0: Loads workspace-config.json if present
       * v0.36.0: Accepts optional config object for programmatic configuration
       *
       * @param {Record<string, any>} [opts] - Optional config options
       * @returns {Promise<void>}
       *
       * @example
       * // Load from files only
       * await repo.config.load();
       *
       * @example
       * // Programmatic workspace config (no file I/O needed)
       * await repo.config.load({
       *   workspace: { user: { email: 'test@example.com' } }
       * });
       *
       * @example
       * // Override global config programmatically
       * await repo.config.load({
       *   override: { test: { value: 'override' } }
       * });
       */
      async load(opts) {
        await userConfig.load(opts);
      },
    },

    /**
     * Template helper functions (v0.36.0)
     *
     * Utilities for displaying and formatting JJ data
     */
    template: {
      /**
       * Get files modified in a change
       *
       * @param {string} changeId - Change ID
       * @returns {Promise<string[]>} Array of file paths
       */
      async files(changeId) {
        await graph.load();
        const change = await graph.getChange(await nameOne(changeId));
        if (!change || !change.fileSnapshot) {
          return [];
        }
        return Object.keys(change.fileSnapshot);
      },

      /**
       * Join array elements with a separator
       *
       * @param {string[]} array - Array of strings
       * @param {string} separator - Separator string
       * @returns {string} Joined string
       */
      join(array, separator) {
        if (!Array.isArray(array)) {
          return '';
        }
        return array.join(separator);
      },

      /**
       * Format path for display
       *
       * @param {string} path - File path
       * @returns {string} Formatted path
       */
      format_path(path) {
        if (!path) {
          return '';
        }
        // Simple formatting: just return the path as-is for now
        // In real JJ, this might apply colors, truncation, etc.
        return path;
      },
    },

    /**
     * Sparse checkout management
     *
     * Controls which paths are materialized in the working copy.
     * Useful for large repositories where you only need specific files.
     */
    sparse: {
      /**
       * List current sparse patterns
       *
       * @returns {Promise<string[]>} Array of sparse patterns
       */
      async list() {
        await workingCopy.load();
        return workingCopy.getSparsePatterns();
      },

      /**
       * Set sparse patterns (replaces all existing patterns)
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<{patterns: string[]}>} Result with current patterns
       */
      async set(args) {
        if (!args || !Array.isArray(args.patterns)) {
          throw new JJError('INVALID_ARGUMENT', 'Missing patterns array', {
            suggestion: 'Provide: { patterns: ["src/**", "README.md"] }',
          });
        }
        return await changeSparsePatterns(
          args.patterns,
          `sparse set ${args.patterns.length} pattern(s)`
        );
      },

      /**
       * Add patterns to sparse checkout
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<{patterns: string[]}>} Result with current patterns
       */
      async add(args) {
        if (!args || !Array.isArray(args.patterns)) {
          throw new JJError('INVALID_ARGUMENT', 'Missing patterns array', {
            suggestion: 'Provide: { patterns: ["tests/**"] }',
          });
        }

        await workingCopy.load();
        const currentPatterns = workingCopy.getSparsePatterns();

        // Add new patterns, avoiding duplicates
        const updatedPatterns = [...currentPatterns];
        for (const pattern of args.patterns) {
          if (!updatedPatterns.includes(pattern)) {
            updatedPatterns.push(pattern);
          }
        }

        return await changeSparsePatterns(
          updatedPatterns,
          `sparse add ${args.patterns.length} pattern(s)`
        );
      },

      /**
       * Remove patterns from sparse checkout
       *
       * @param {Record<string, any>} args - Arguments
       * @returns {Promise<{patterns: string[]}>} Result with current patterns
       */
      async remove(args) {
        if (!args || !Array.isArray(args.patterns)) {
          throw new JJError('INVALID_ARGUMENT', 'Missing patterns array', {
            suggestion: 'Provide: { patterns: ["tests/**"] }',
          });
        }

        await workingCopy.load();
        const currentPatterns = workingCopy.getSparsePatterns();

        // Remove specified patterns
        const updatedPatterns = currentPatterns.filter((p) => !args.patterns.includes(p));

        return await changeSparsePatterns(
          updatedPatterns,
          `sparse remove ${args.patterns.length} pattern(s)`
        );
      },

      /**
       * Reset to full checkout (remove all sparse patterns)
       *
       * @returns {Promise<{patterns: string[]}>} Result with empty patterns
       */
      async reset() {
        return await changeSparsePatterns([], 'sparse reset (full checkout)');
      },

      /**
       * Clear all patterns (empty working copy)
       * Alias for reset()
       *
       * @returns {Promise<{patterns: string[]}>} Result with empty patterns
       */
      async clear() {
        return await this.reset();
      },
    },

    /**
     * Binary search to find first bad change (bisect)
     *
     * @status PARTIAL - Basic structure implemented, full bisect logic pending
     */
    bisect: {
      /**
       * Start bisect session
       *
       * @param {Record<string, any>} args - Bisect arguments
       * @returns {Promise<Object>} Bisect state
       */
      async start(args) {
        if (!args || !args.good || !args.bad) {
          throw new JJError('INVALID_ARGUMENT', 'Both good and bad change IDs required', {
            suggestion: 'Provide: { good: "changeId1", bad: "changeId2" }',
          });
        }

        await graph.load();

        // Check if bisect is already active
        const existingState = /** @type {any} */ (await storage.read('bisect/state.json'));
        if (existingState && existingState.active) {
          throw new JJError('BISECT_ALREADY_ACTIVE', 'Bisect session already in progress', {
            suggestion: 'Use bisect.reset() to end current session first',
          });
        }

        // Verify changes exist
        const goodChange = await graph.getChange(args.good);
        const badChange = await graph.getChange(args.bad);

        if (!goodChange) {
          throw new JJError('CHANGE_NOT_FOUND', `Good change ${args.good} not found`);
        }
        if (!badChange) {
          throw new JJError('CHANGE_NOT_FOUND', `Bad change ${args.bad} not found`);
        }

        // Find all changes between good and bad
        const candidates = await this._findBisectCandidates(args.good, args.bad);

        // Pick the middle change
        // If no candidates between good and bad, test bad itself
        const current =
          candidates.length > 0 ? candidates[Math.floor(candidates.length / 2)] : args.bad;

        const bisectState = {
          active: true,
          good: [args.good],
          bad: [args.bad],
          candidates,
          current,
          remaining: candidates.length > 0 ? Math.ceil(Math.log2(candidates.length + 1)) : 0,
          found: false,
        };

        await storage.write('bisect/state.json', bisectState);

        return bisectState;
      },

      /**
       * Mark current change as good
       *
       * @returns {Promise<Object>} Updated bisect state
       */
      async good() {
        const bisectState = /** @type {any} */ (await storage.read('bisect/state.json'));

        if (!bisectState || !bisectState.active) {
          throw new JJError('BISECT_NOT_ACTIVE', 'No active bisect session');
        }

        // Add current to good set
        if (bisectState.current && !bisectState.good.includes(bisectState.current)) {
          bisectState.good.push(bisectState.current);
        }

        // Update candidates and pick next
        await this._updateBisectState(bisectState);

        await storage.write('bisect/state.json', bisectState);

        return bisectState;
      },

      /**
       * Mark current change as bad
       *
       * @returns {Promise<Object>} Updated bisect state
       */
      async bad() {
        const bisectState = /** @type {any} */ (await storage.read('bisect/state.json'));

        if (!bisectState || !bisectState.active) {
          throw new JJError('BISECT_NOT_ACTIVE', 'No active bisect session');
        }

        // Add current to bad set
        if (bisectState.current && !bisectState.bad.includes(bisectState.current)) {
          bisectState.bad.push(bisectState.current);
        }

        // Update candidates and pick next
        await this._updateBisectState(bisectState);

        await storage.write('bisect/state.json', bisectState);

        return bisectState;
      },

      /**
       * Skip current change
       *
       * @returns {Promise<Object>} Updated bisect state
       */
      async skip() {
        const bisectState = /** @type {any} */ (await storage.read('bisect/state.json'));

        if (!bisectState || !bisectState.active) {
          throw new JJError('BISECT_NOT_ACTIVE', 'No active bisect session');
        }

        // Remove current from candidates
        if (bisectState.current) {
          bisectState.candidates = bisectState.candidates.filter(
            (/** @type {any} */ c) => c !== bisectState.current
          );
        }

        // Pick next candidate
        await this._updateBisectState(bisectState);

        await storage.write('bisect/state.json', bisectState);

        return bisectState;
      },

      /**
       * Reset/end bisect session
       *
       * @returns {Promise<Object>} Final state
       */
      async reset() {
        await storage.write('bisect/state.json', { active: false });
        return { active: false };
      },

      /**
       * Get bisect status
       *
       * @returns {Promise<Object>} Bisect state
       */
      async status() {
        const bisectState = /** @type {any} */ (await storage.read('bisect/state.json'));
        return bisectState || { active: false };
      },

      /**
       * Find candidate changes between good and bad
       *
       * @private
       * @param {string} goodId - Good change ID
       * @param {string} badId - Bad change ID
       * @returns {Promise<string[]>} List of candidate change IDs
       */
      async _findBisectCandidates(goodId, badId) {
        await graph.load();

        // Find all ancestors of bad that are descendants of good
        const badAncestors = graph.getAncestors(badId);
        const _goodAncestors = graph.getAncestors(goodId);

        // Candidates are changes that are:
        // - Ancestors of bad (or bad itself)
        // - Descendants of good (or good itself)
        // - Not good or bad themselves
        const candidates = [];

        for (const changeId of badAncestors) {
          if (changeId === goodId) {
            continue; // Don't include good itself
          }
          if (changeId === badId) {
            continue; // Don't include bad itself
          }

          // Check if this change is a descendant of good
          const ancestors = graph.getAncestors(changeId);
          if (ancestors.includes(goodId)) {
            candidates.push(changeId);
          }
        }

        return candidates;
      },

      /**
       * Update bisect state after marking good/bad/skip
       *
       * @private
       * @param {any} bisectState - Current bisect state
       */
      async _updateBisectState(bisectState) {
        await graph.load();

        // Filter candidates: remove any that are now known to be good or bad
        const newCandidates = [];

        for (const candidateId of bisectState.candidates) {
          // Skip if already marked as good or bad
          if (bisectState.good.includes(candidateId) || bisectState.bad.includes(candidateId)) {
            continue;
          }

          // Check if candidate is an ancestor of any good change (then it's good)
          let isGood = false;
          for (const goodId of bisectState.good) {
            const goodAncestors = graph.getAncestors(goodId);
            if (goodAncestors.includes(candidateId)) {
              isGood = true;
              break;
            }
          }

          if (isGood) {
            continue;
          }

          // Check if any bad change is an ancestor of candidate (then candidate is bad)
          let isBad = false;
          for (const badId of bisectState.bad) {
            const candidateAncestors = graph.getAncestors(candidateId);
            if (candidateAncestors.includes(badId)) {
              isBad = true;
              break;
            }
          }

          if (isBad) {
            continue;
          }

          newCandidates.push(candidateId);
        }

        bisectState.candidates = newCandidates;
        bisectState.remaining =
          newCandidates.length > 0 ? Math.ceil(Math.log2(newCandidates.length + 1)) : 0;

        // Pick the middle candidate
        if (newCandidates.length > 0) {
          bisectState.current = newCandidates[Math.floor(newCandidates.length / 2)];
        } else {
          // No more candidates - we found the first bad change
          bisectState.found = true;
          bisectState.current = null;

          // The first bad change is the one in the bad set that has no bad ancestors
          for (const badId of bisectState.bad) {
            const badAncestors = graph.getAncestors(badId);
            const hasChildBad = bisectState.bad.some((/** @type {any} */ otherId) => {
              if (otherId === badId) return false;
              return badAncestors.includes(otherId);
            });

            if (!hasChildBad) {
              bisectState.firstBad = badId;
              break;
            }
          }
        }
      },
    },

    /**
     * Show file differences between revisions (matches `jj diff`)
     *
     * @param {Record<string, any>} [args={}] - Diff arguments
     * @returns {Promise<Object>} Diff result with changed files
     */
    async diff(args = {}) {
      // v1.6: snapshot the working copy first so diffs against @ reflect
      // out-of-band edits, on either side.
      await workingCopy.load();
      if (!args.to || [args.from, args.to].includes(workingCopy.getCurrentChangeId())) {
        await autoSnapshotWorkingCopy();
      }

      await graph.load();
      await workingCopy.load();

      const toChangeId = args.to || workingCopy.getCurrentChangeId();
      const toChange = await graph.getChange(toChangeId);
      if (!toChange) {
        throw new JJError('CHANGE_NOT_FOUND', `Target change ${toChangeId} not found`);
      }

      // Default 'from' to parent of 'to'
      let fromChangeId = args.from;
      if (!fromChangeId) {
        fromChangeId = toChange.parents && toChange.parents.length > 0 ? toChange.parents[0] : null;
      }

      // Diffing the working copy includes writes not yet recorded on the change.
      // Reading them here records nothing, so undo history is unaffected.
      const filesNow = async (/** @type {any} */ change) => {
        const recorded = change?.fileSnapshot || {};
        if (change?.changeId !== workingCopy.getCurrentChangeId()) return recorded;
        const disk = await contentWith(change, await snapshotFilesystem());
        return { ...recorded, ...disk.fileSnapshot };
      };
      const fromFiles = args.from
        ? await filesNow(await graph.getChange(fromChangeId))
        : (await mergeParents(madeFrom(toChange))).fileSnapshot;
      const toFiles = await filesNow(toChange);

      // Find all paths that changed
      const allPaths = new Set([...Object.keys(fromFiles), ...Object.keys(toFiles)]);
      const diffs = [];

      for (const filePath of allPaths) {
        // Filter by paths if specified
        if (args.paths && args.paths.length > 0) {
          if (!args.paths.includes(filePath)) {
            continue;
          }
        }

        const from = fromFiles[filePath] || '';
        const to = toFiles[filePath] || '';

        if (from !== to) {
          const [fromSide, toSide] = await Promise.all([from, to].map(diffSide));
          diffs.push({
            path: filePath,
            status: !from ? 'added' : !to ? 'deleted' : 'modified',
            fromContent: fromSide.text,
            toContent: toSide.text,
            ...((fromSide.binary || toSide.binary) && { binary: true }),
          });
        }
      }

      return {
        from: fromChangeId,
        to: toChangeId,
        files: diffs,
      };
    },

    /**
     * Move working copy to next child revision (matches `jj next`)
     *
     * @param {Record<string, any>} [args={}] - Next arguments
     * @returns {Promise<Object>} Updated working copy info
     */
    async next(args = {}) {
      await graph.load();
      await workingCopy.load();

      const offset = args.offset || 1;
      const currentChangeId = workingCopy.getCurrentChangeId();
      const currentChange = await graph.getChange(currentChangeId);

      if (!currentChange) {
        throw new JJError('CHANGE_NOT_FOUND', 'Current working copy change not found');
      }

      // Find children
      await graph.load();
      const allChanges = await graph.getAllChanges();
      const children = allChanges.filter(
        (/** @type {any} */ c) => c.parents && c.parents.includes(currentChangeId)
      );

      if (children.length === 0) {
        throw new JJError('NO_CHILDREN', 'No child revisions found');
      }

      // Take first child for simplicity (could be enhanced to handle multiple children)
      let targetChange = children[0];

      // Move forward 'offset' times
      for (let i = 1; i < offset; i++) {
        const nextChildren = allChanges.filter(
          (/** @type {any} */ c) => c.parents && c.parents.includes(targetChange.changeId)
        );
        if (nextChildren.length === 0) {
          throw new JJError('INSUFFICIENT_CHILDREN', `Cannot move forward ${offset} generations`);
        }
        targetChange = nextChildren[0];
      }

      // Update working copy
      await jj.edit({ changeId: targetChange.changeId });

      return {
        from: currentChangeId,
        to: targetChange.changeId,
        changeId: targetChange.changeId, // Add for convenience
        offset,
      };
    },

    /**
     * Move working copy to previous parent revision (matches `jj prev`)
     *
     * @param {Record<string, any>} [args={}] - Prev arguments
     * @returns {Promise<Object>} Updated working copy info
     */
    async prev(args = {}) {
      await graph.load();
      await workingCopy.load();

      const offset = args.offset || 1;
      const from = workingCopy.getCurrentChangeId();
      let currentChangeId = from;

      // Move backward 'offset' times
      for (let i = 0; i < offset; i++) {
        const currentChange = await graph.getChange(currentChangeId);
        if (!currentChange) {
          throw new JJError('CHANGE_NOT_FOUND', `Change ${currentChangeId} not found`);
        }

        if (!currentChange.parents || currentChange.parents.length === 0) {
          throw new JJError('NO_PARENTS', 'No parent revisions found');
        }

        // Take first parent for simplicity
        currentChangeId = currentChange.parents[0];
      }

      // Update working copy
      await jj.edit({ changeId: currentChangeId });

      return {
        from,
        to: currentChangeId,
        changeId: currentChangeId, // Add for convenience
        offset,
      };
    },

    /**
     * Create copies of changes (matches `jj duplicate`). A copy goes on top of the copy of its
     * parent when there is one, and otherwise where the original is.
     *
     * @param {{ changeId?: string, changes?: string[], destination?: string|string[] }} [args={}] -
     *   `destination`: the copies go on top of that, as if they were rebased there
     * @returns {Promise<Object>} Duplication result with new change IDs
     */
    async duplicate(args = {}) {
      await graph.load();
      await workingCopy.load();
      await userConfig.load();

      const filesBefore = await recordWorkingCopy();
      // Support both changeId (singular) and changes (plural)
      const given = args.changes ?? args.changeId ?? workingCopy.getCurrentChangeId();
      const changesToDup = [...new Set([given].flat())];
      const destination =
        args.destination === undefined ? null : [...new Set([args.destination].flat())];
      if (destination?.length === 0) {
        throw new JJError('INVALID_ARGUMENT', 'destination has no change', {
          suggestion: 'Leave it out, to put the copies where the originals are',
        });
      }
      // Before anything is made
      for (const id of [...changesToDup, ...(destination || [])]) {
        if (await graph.getChange(id)) continue;
        throw new JJError('CHANGE_NOT_FOUND', `Change ${id} not found`, { changeId: id });
      }

      /** @type {Map<string, string>} Of each original, its copy */
      const copies = new Map();
      /** The nearest changes below that are copied too, also when others are in between. */
      const copiedBelow = async (/** @type {string} */ id) => {
        /** @type {Set<string>} */
        const found = new Set();
        const seen = new Set([id]);
        for (const next of seen) {
          for (const parentId of (await graph.getChange(next))?.parents || []) {
            if (copies.has(parentId)) found.add(parentId);
            else seen.add(parentId);
          }
        }
        // Not one that is below another one
        return [...found].filter(
          (one) => ![...found].some((other) => other !== one && isBelow(one, other))
        );
      };
      const isBelow = (/** @type {string} */ one, /** @type {string} */ other) =>
        graph.getAncestors(other).includes(one);

      const detectedConflicts = [];
      for (const changeId of await jj._topologicalSort(changesToDup)) {
        const original = await graph.getChange(changeId);
        const newChangeId = generateChangeId();
        const newChange = {
          ...structuredClone(original),
          changeId: newChangeId,
          commitId: null, // New change doesn't have a commit yet
          description: original.description + ' (duplicate)',
          timestamp: new Date().toISOString(),
        };
        if (!original.fileSnapshot && isCommitId(original.commitId)) {
          // Its files are in its commit only, which the copy does not have.
          newChange.fileSnapshot = await filesOf(original);
          newChange.executables = await commitFiles.executables(original);
        }

        const parents = original.parents || [];
        const copyOf = (/** @type {string} */ id) => copies.get(id) || id;
        const inside = destination ? await copiedBelow(changeId) : [];
        const onto = destination
          ? inside.length > 0
            ? inside.map(copyOf)
            : destination
          : parents.map(copyOf);
        const isMoved = destination && onto.join() !== parents.join();
        if (isMoved) {
          // Three-way merge, as in moveChange().
          const own = await modesOf(original);
          const base = await mergeParents(madeFrom(original), { id: changeId });
          const target = await mergeParents(onto, { id: newChangeId, complete: true });
          const executables = replayExecutables(own, base, target);
          const merged = await mergeFiles(
            { id: parents[0], files: base.fileSnapshot },
            { id: newChangeId, files: own.fileSnapshot, executables: own.executables },
            { id: onto[0], files: target.fileSnapshot, executables: target.executables }
          );
          newChange.fileSnapshot = merged.files;
          newChange.executables = merged.conflicts.reduce(keptExecutables, executables);
          delete newChange.isMerged;
          if (onto.length > 1) newChange.isMerged = true;
          detectedConflicts.push(...(await storeConflicts(target.conflicts)), ...merged.conflicts);
        }
        newChange.parents = onto;
        await graph.addChange(newChange);
        copies.set(changeId, newChangeId);
      }
      const duplicatedChanges = changesToDup.map((original) => ({
        original,
        duplicate: /** @type {string} */ (copies.get(original)),
      }));

      // Record operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: `duplicate ${changesToDup.length} change(s)`,
        parents: [],
        view: {
          fileSnapshot: filesBefore,
          bookmarks: {},
          remoteBookmarks: {},
          heads: duplicatedChanges.map((d) => d.duplicate),
          workingCopy: workingCopy.getCurrentChangeId(),
        },
      });

      // Return both formats for compatibility
      return {
        duplicated: duplicatedChanges,
        changeIds: duplicatedChanges.map((d) => d.duplicate),
        ...(detectedConflicts.length > 0 && {
          conflicts: await withChanges(detectedConflicts),
        }),
      };
    },

    /**
     * Restore paths from another revision (matches `jj restore`)
     *
     * @param {Record<string, any>} args - Restore arguments
     * @returns {Promise<Object>} Restore result
     */
    async restore(args = {}) {
      await graph.load();
      await workingCopy.load();

      const toChangeId = args.to || workingCopy.getCurrentChangeId();
      const toChange = await graph.getChange(toChangeId);
      if (!toChange) {
        throw new JJError('CHANGE_NOT_FOUND', `Target change ${toChangeId} not found`);
      }
      const isOnDisk = toChangeId === workingCopy.getCurrentChangeId();
      if (!isOnDisk) await recordWorkingCopy(); // `from` can be what is on disk
      const tracked = isOnDisk ? await workingCopy.listFiles() : [];

      // Default 'from' to parent
      let fromChangeId = args.from;
      if (!fromChangeId) {
        fromChangeId = toChange.parents && toChange.parents.length > 0 ? toChange.parents[0] : null;
      }

      const fromChange = fromChangeId ? await graph.getChange(fromChangeId) : null;
      if (!fromChange) {
        throw new JJError('CHANGE_NOT_FOUND', `Source change ${fromChangeId} not found`);
      }
      const merged = args.from ? null : await mergeParents(madeFrom(toChange), { id: toChangeId });
      const fromFiles = (merged || (await contentOf(fromChange))).fileSnapshot;

      // Another change gets all of them, as nothing is written to disk then.
      if (args.paths && isOnDisk) assertInSparse(args.paths);
      const asked =
        args.paths || Object.keys(fromFiles).filter((name) => !isOnDisk || isInSparse(name));
      const restoredPaths = asked.filter(
        (/** @type {string} */ name) => entryOf(fromFiles, name) !== undefined
      );

      for (const filePath of restoredPaths) {
        if (!isWorkingCopyPath(withoutLeadingSlash(filePath))) {
          throw new JJError('INVALID_PATH', `Not a file of the working copy: ${filePath}`, {
            path: filePath,
          });
        }
        if (isOnDisk) await resolveInRepository(filePath);
        await contents.bytes(fromFiles[filePath]); // throws when it is not held
      }

      /*
       * The files that `removeExtra` takes away: those that `to` has and `from` lacks.
       * On disk only tracked ones, so none that is ignored or that no command has seen yet.
       */
      const only = args.paths && new Set(args.paths.map(withoutLeadingSlash));
      const nodeOf = (/** @type {string} */ id) => baseGraph.nodes.get(id);
      const isLegacy = [fromChange, ...(merged ? madeFrom(toChange) : []).map(nodeOf)].some(
        (change) => change?.legacySnapshot
      );
      const mayBeLeftOut = isLegacy ? await leftOutFinder(fromFiles) : () => false;
      /** @param {string[]} names @param {Record<string, string>} files */
      const extraOf = async (names, files) => {
        /** @type {string[]} */
        const extra = [];
        for (const name of args.removeExtra ? names.map(withoutLeadingSlash) : []) {
          if ((only && !only.has(name)) || entryOf(files, name) === undefined) continue;
          if (entryOf(fromFiles, name) !== undefined || entryOf(fromFiles, `/${name}`)) continue;
          if (mayBeLeftOut(name, (await contents.bytes(files[name])).length)) continue;
          extra.push(name);
        }
        return extra;
      };

      if (!isOnDisk) {
        const { fileSnapshot: files } = await contentOf(await graph.getChange(toChangeId));
        const extra = await extraOf(Object.keys(files), files);
        const removedPaths = args.removeExtra && { removedPaths: extra };
        if (restoredPaths.length === 0 && extra.length === 0) {
          return { from: fromChangeId, to: toChangeId, restoredPaths, ...removedPaths };
        }
        const { conflicts: found, ...result } = await jj._restoreInto(
          toChangeId,
          fromChangeId,
          restoredPaths,
          !args.from,
          extra
        );
        return { ...result, ...removedPaths, ...(found && { conflicts: found }) };
      }

      const fileSnapshot = await snapshotFilesystem({
        also: Object.fromEntries(
          restoredPaths.map((/** @type {string} */ name) => [withoutLeadingSlash(name), ''])
        ),
      });
      const names = restoredPaths.map(withoutLeadingSlash);
      const extra = await extraOf(tracked, fileSnapshot);
      const inTheWay = await recordedInTheWay(names, fileSnapshot);
      const settleOwn = await watchIgnored([...names, ...inTheWay, ...extra]);
      // Put back the markers of a merge, and it has the conflict again.
      const again = await storeConflicts(
        (merged?.conflicts || []).filter((conflict) =>
          names.some((/** @type {string} */ name) => isAt(name, conflict.path))
        )
      );
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description:
          `restore ${restoredPaths.length} path(s) from ${fromChangeId}` +
          (extra.length > 0 ? `, and remove ${extra.length}` : ''),
        parents: [],
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: [],
          workingCopy: workingCopy.getCurrentChangeId(),
          fileSnapshot,
        },
      });

      await warnReplaced(inTheWay);
      for (const name of inTheWay) {
        await fs.promises.unlink(path.join(dir, name));
        await workingCopy.untrackFile(name);
      }
      // First, as one of them can have the name of a restored file but for the case.
      for (const name of extra.filter((other) => !inTheWay.has(other))) {
        if (!(await contents.linkAbove(name))) {
          await fs.promises.rm(path.join(dir, name), { force: true });
        }
        await workingCopy.untrackFile(name);
      }
      await workingCopy.expectFiles(names);
      /** @type {Map<string, any>} */
      const written = new Map();
      try {
        for (const filePath of linksLast(restoredPaths, fromFiles)) {
          // Not through a link that has the name now, but in its place.
          const fullPath = path.join(dir, filePath);
          await contents.write(fullPath, fromFiles[filePath], workingCopy.modeOf(filePath));
          const { mtime, size, mode } = await contents.lstat(fullPath);
          written.set(withoutLeadingSlash(filePath), { mtime, size, mode });
        }
      } finally {
        await workingCopy.trackFiles(written);
      }
      await settleOwn();

      return {
        from: fromChangeId,
        to: toChangeId,
        restoredPaths,
        ...(args.removeExtra && { removedPaths: extra }),
        ...(again.length > 0 && { conflicts: await withChanges(again) }),
      };
    },

    /**
     * restore() for a change that is not checked out. The changes above it follow.
     *
     * @param {string} toChangeId
     * @param {string} fromChangeId
     * @param {string[]} restoredPaths
     * @param {boolean} isFromParents - All of them, and not only `fromChangeId`
     * @param {string[]} extra - Files to remove
     * @returns {Promise<Object>} As restore()
     */
    async _restoreInto(toChangeId, fromChangeId, restoredPaths, isFromParents, extra) {
      const fileSnapshotBefore = await recordWorkingCopy(); // either change can get files by it
      await conflicts.load();
      const conflictsSnapshot = snapshotConflicts();
      const change = /** @type {any} */ (await graph.getChange(toChangeId));
      /** @type {Record<string, any>} */
      const changeSnapshot = { [toChangeId]: structuredClone(change) };
      const merged = isFromParents
        ? await mergeParents(madeFrom(change), { id: toChangeId })
        : null;
      const from = merged || (await contentOf(await graph.getChange(fromChangeId)));
      const names = [...new Set(restoredPaths.map(withoutLeadingSlash))];
      const old = await contentOf(change);
      /** @type {Record<string, string>} */
      const files = {};
      for (const [name, entry] of Object.entries(old.fileSnapshot)) {
        if (extra.includes(withoutLeadingSlash(name))) continue;
        // Not a file where a directory has to be, or the other way round.
        if (!names.some((other) => isAt(name, other) || isAt(other, name))) files[name] = entry;
      }
      const executables = old.executables.filter((name) => entryOf(files, name) !== undefined);
      for (const name of names) {
        files[name] = /** @type {string} */ (entryOf(from.fileSnapshot, name));
        if (from.executables.includes(name)) executables.push(name);
      }
      change.fileSnapshot = files;
      change.executables = executables;
      await graph.updateChange(change);
      const found = await storeConflicts(
        (merged?.conflicts || []).filter((conflict) =>
          names.some((name) => isAt(name, conflict.path))
        )
      );
      found.push(...(await rebaseChangesAbove(changeSnapshot, [toChangeId])));
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description:
          `restore ${names.length} path(s) from ${fromChangeId} into ${toChangeId}` +
          (extra.length > 0 ? `, and remove ${extra.length}` : ''),
        parents: [],
        changeSnapshot,
        conflictsSnapshot,
        conflictsSnapshotAfter: snapshotConflicts(),
        view: {
          bookmarks: {},
          remoteBookmarks: {},
          heads: await computeCurrentHeads(),
          workingCopy: workingCopy.getCurrentChangeId(),
          fileSnapshot: fileSnapshotBefore,
        },
      });
      const current = workingCopy.getCurrentChangeId();
      if (current in changeSnapshot) {
        const now = /** @type {any} */ (await graph.getChange(current));
        await warnKept(
          await syncWorkingCopyFiles(now.fileSnapshot, now.legacySnapshot, {}, now.executables)
        );
      }
      return {
        from: fromChangeId,
        to: toChangeId,
        restoredPaths,
        ...(found.length > 0 && { conflicts: await withChanges(found) }),
      };
    },

    /**
     * Make multiple changes siblings (parallelize them)
     *
     * This operation takes multiple changes and gives them the same parent,
     * making them siblings in the change graph instead of ancestors/descendants.
     *
     * @param {Record<string, any>} args - Arguments
     * @returns {Promise<Object>} Operation result with parallelized changes
     *
     * @example
     * // Make three changes siblings
     * await jj.parallelize({
     *   changes: ['abc123', 'def456', 'ghi789']
     * });
     *
     * // Make changes siblings with specific parent
     * await jj.parallelize({
     *   changes: ['abc123', 'def456'],
     *   parent: 'main-change-id'
     * });
     */
    async parallelize(args) {
      if (!args || !args.changes || !Array.isArray(args.changes)) {
        throw new JJError('INVALID_ARGUMENT', 'Missing or invalid changes array', {
          suggestion: 'Provide an array of change IDs: { changes: [changeId1, changeId2, ...] }',
        });
      }

      if (args.changes.length < 2) {
        throw new JJError('INVALID_ARGUMENT', 'At least 2 changes are required to parallelize', {
          suggestion: 'Provide at least 2 change IDs in the changes array',
        });
      }

      await graph.load();
      await workingCopy.load();

      // Validate all changes exist
      const changes = [];
      for (const changeId of args.changes) {
        const change = await graph.getChange(changeId);
        if (!change) {
          throw new JJError('CHANGE_NOT_FOUND', `Change ${changeId} not found`);
        }
        changes.push(change);
      }

      // Determine the parent to use
      let parentId;
      if (args.parent) {
        // Use specified parent
        const parentChange = await graph.getChange(args.parent);
        if (!parentChange) {
          throw new JJError('CHANGE_NOT_FOUND', `Parent change ${args.parent} not found`);
        }
        parentId = args.parent;
      } else {
        // Find common ancestor of all changes
        if (args.changes.length === 2) {
          const commonAncestors = await revset.findCommonAncestor(args.changes[0], args.changes[1]);
          if (commonAncestors.length === 0) {
            throw new JJError('NO_COMMON_ANCESTOR', 'Changes have no common ancestor', {
              suggestion: 'Specify a parent explicitly using the parent parameter',
            });
          }
          parentId = commonAncestors[0];
        } else {
          // For more than 2 changes, find common ancestor iteratively
          let commonAncestor = args.changes[0];
          for (let i = 1; i < args.changes.length; i++) {
            const ancestors = await revset.findCommonAncestor(commonAncestor, args.changes[i]);
            if (ancestors.length === 0) {
              throw new JJError('NO_COMMON_ANCESTOR', 'Changes have no common ancestor', {
                suggestion: 'Specify a parent explicitly using the parent parameter',
              });
            }
            commonAncestor = ancestors[0];
          }
          parentId = commonAncestor;
        }
        // Of changes on top of each other, that is the lowest one. They go onto its parent.
        for (let i = 0; i < args.changes.length && args.changes.includes(parentId); i++) {
          parentId = (await graph.getChange(parentId)).parents?.[0];
        }
        if (!parentId) {
          throw new JJError('NO_COMMON_ANCESTOR', 'One of the changes has no parent', {
            suggestion: 'Leave out the first change of the repository',
          });
        }
      }

      const isBelow = [parentId, ...graph.getAncestors(parentId)];
      const above = args.changes.find((/** @type {string} */ id) => isBelow.includes(id));
      if (above) {
        throw new JJError(
          'INVALID_ARGUMENT',
          `The parent ${parentId} is change ${above} or on top of it, so it cannot be its parent`,
          { suggestion: 'Provide a parent that is below all of the changes' }
        );
      }

      /** @type {Record<string, any>} */
      const changeSnapshot = {};
      const filesBefore = await recordWorkingCopy(changeSnapshot);
      const chosen = new Set(args.changes);
      /**
       * What a change on `id` goes onto now: the changes that were in one line there. One
       * that is between them keeps its place, so it stands for those below it.
       * @type {(id: string, seen?: Set<string>) => string[]}
       */
      const goesOnto = (id, seen = new Set()) => {
        if (seen.has(id)) return [];
        seen.add(id);
        if (chosen.has(id)) {
          return [
            ...graph
              .getParents(id)
              .flatMap((/** @type {string} */ parent) => goesOnto(parent, seen)),
            id,
          ];
        }
        if (isOneSet) return []; // what is on it keeps it as a parent
        return graph.getAncestors(id).some((/** @type {string} */ ancestor) => chosen.has(ancestor))
          ? [id]
          : [];
      };

      // All of them and the changes above, parents first, with what they were made on.
      const all = new Set(chosen);
      for (const id of chosen) {
        for (const above of await jj._findDescendants(id, /** @type {any} */ (null)))
          all.add(above);
      }
      const order = await jj._topologicalSort([...all]);
      // Those that hang together go onto what is below all of them, as in jj. That is more
      // than one for a merge. Others, and those with a given parent, go onto that one.
      const [first] = chosen;
      const linked = new Set([first]);
      for (const id of linked) {
        for (const other of chosen) {
          const isLinked =
            graph.getParents(id).includes(other) || graph.getParents(other).includes(id);
          if (isLinked) linked.add(other);
        }
      }
      const isOneSet = !args.parent && linked.size === chosen.size;
      const belowParent = new Set([parentId, ...graph.getAncestors(parentId)]);
      /** @type {Map<string, string[]>} */
      const newParents = new Map();
      for (const id of order) {
        if (!chosen.has(id)) continue;
        const parents = [
          ...new Set(
            graph
              .getParents(id)
              .flatMap((/** @type {string} */ parent) => newParents.get(parent) || [parent])
          ),
        ];
        const others = parents.filter((/** @type {string} */ other) => {
          const isOnChosen = graph
            .getAncestors(other)
            .some((/** @type {string} */ ancestor) => chosen.has(ancestor));
          return !belowParent.has(other) && !isOnChosen;
        });
        newParents.set(id, isOneSet ? parents : [parentId, ...(parents.length > 1 ? others : [])]);
      }
      const plan = [];
      for (const id of order) {
        const { parents: was } = await graph.getChange(id);
        const isOnOne = was.some((/** @type {string} */ parent) => chosen.has(parent));
        const parents = chosen.has(id)
          ? /** @type {string[]} */ (newParents.get(id))
          : isOnOne
            ? [
                ...new Set(
                  was.flatMap((/** @type {string} */ parent) =>
                    chosen.has(parent) ? goesOnto(parent) : [parent]
                  )
                ),
              ]
            : was;
        const from = madeFrom(await graph.getChange(id));
        plan.push({ id, was, parents, from, base: await mergeParents(from) });
      }

      await conflicts.load();
      /** @type {any[]} */
      const detectedConflicts = [];
      const parallelizedChanges = new Map();
      for (const { id, was, parents, from, base } of plan) {
        const change = await graph.getChange(id);
        const isSame = was.join() === parents.join();
        if (chosen.has(id)) {
          parallelizedChanges.set(
            id,
            isSame
              ? { changeId: id, alreadyParallel: true }
              : { changeId: id, oldParents: [...was], newParent: parents[0] }
          );
        }
        // A merge that has the files of its first parent only stays one.
        const isPartial = from.length < was.length && !chosen.has(id);
        const now = await mergeParents(
          isPartial ? (chosen.has(was[0]) ? goesOnto(was[0]) : from) : parents
        );
        if (!chosen.has(id)) {
          // Changes that do not go together one by one did so in the line they were in.
          const names = now.conflicts.map((conflict) => conflict.path);
          for (const [name, entry] of Object.entries(now.fileSnapshot)) {
            if (isMarked(entry)) names.push(name);
          }
          for (const name of names) {
            const there = filesAt(base.fileSnapshot, name);
            now.fileSnapshot = withFilesAt(now.fileSnapshot, name, there);
            now.executables = executablesWith(now.executables, name, base.executables);
          }
        }
        if (isSame && isSameContent(base, now)) continue;
        const own = await contentOf(change);
        const merged = await mergeFiles(
          { id: was[0], files: base.fileSnapshot },
          { id, files: own.fileSnapshot, executables: own.executables },
          { id: parents[0], files: now.fileSnapshot, executables: now.executables }
        );
        changeSnapshot[id] ??= structuredClone(change);
        change.parents = parents;
        if (parents.length > 1 && !isPartial) change.isMerged = true;
        change.fileSnapshot = merged.files;
        change.executables = merged.conflicts.reduce(
          keptExecutables,
          replayExecutables(own, base, now)
        );
        await graph.updateChange(change);
        detectedConflicts.push(...merged.conflicts);
      }

      // Record operation
      await oplog.recordOperation({
        timestamp: new Date().toISOString(),
        user: await getUserOplogInfo(),
        description: `parallelize ${args.changes.length} change(s)`,
        parents: [],
        changeSnapshot,
        view: {
          fileSnapshot: filesBefore,
          bookmarks: {},
          remoteBookmarks: {},
          heads: await computeCurrentHeads(),
          workingCopy: workingCopy.getCurrentChangeId(),
        },
      });

      await checkOutAgain(changeSnapshot);

      return {
        parallelized: args.changes.map((/** @type {string} */ id) => parallelizedChanges.get(id)),
        parent: parentId,
        ...(detectedConflicts.length > 0 && { conflicts: await withChanges(detectedConflicts) }),
      };
    },
  });

  // ============================================================================
  // UNSUPPORTED FEATURE STUBS
  // These features cannot/should not be implemented in a library API
  // ============================================================================

  /**
   * diffedit - Touch up changes with diff editor (STUB)
   *
   * @status UNSUPPORTED - Requires interactive diff editor
   * @throws {JJError} Always throws UNSUPPORTED_OPERATION
   */
  jj.diffedit = async function (/** @type {any} */ _args) {
    throw new JJError('UNSUPPORTED_OPERATION', 'diffedit requires interactive diff editor', {
      feature: 'diffedit',
      reason: 'Interactive tools not supported in library API',
      alternative: 'Use jj.diff() to view changes, then jj.edit() to modify the change',
      suggestion:
        'For programmatic editing, use jj.write() to update files and jj.describe() to update the description',
    });
  };

  /**
   * fix - Update files with formatting fixes (STUB)
   *
   * @status UNSUPPORTED - Requires external formatters
   * @throws {JJError} Always throws UNSUPPORTED_OPERATION
   */
  jj.fix = async function (/** @type {any} */ _args) {
    throw new JJError('UNSUPPORTED_OPERATION', 'Automatic formatting requires external tools', {
      feature: 'fix',
      reason: 'External formatters (prettier, eslint, etc.) must be integrated separately',
      alternative: 'Run formatters separately, then use jj.write() to update files',
      suggestion: 'Consider using pre-commit hooks to run formatters automatically',
    });
  };

  // NOTE: jj.sign() / jj.unsign() are implemented as real (metadata-based)
  // methods in the main API object above (v1.5). The old UNSUPPORTED stubs were
  // removed — a pure-JS library can't verify keys, but it can record and expose
  // signature metadata for the signed() revset and Git-layer integration.

  /**
   * util - CLI utility commands (STUB namespace)
   *
   * @status UNSUPPORTED - CLI-specific utilities
   */
  jj.util = {
    /**
     * completion - Generate shell completions (STUB)
     * @throws {JJError} Always throws UNSUPPORTED_OPERATION
     */
    async completion() {
      throw new JJError('UNSUPPORTED_OPERATION', 'Shell completion generation is CLI-specific', {
        feature: 'util.completion',
        reason: 'Completions are for command-line shells, not library APIs',
        alternative: 'Not applicable - use JJ CLI for shell completions',
      });
    },

    /**
     * gc - Garbage collection (STUB)
     * @throws {JJError} Always throws UNSUPPORTED_OPERATION
     */
    async gc() {
      throw new JJError('UNSUPPORTED_OPERATION', 'Garbage collection is a CLI utility', {
        feature: 'util.gc',
        reason: 'Storage management handled automatically by isomorphic-jj',
        alternative: 'Repository cleanup happens automatically',
      });
    },

    /**
     * exec - Execute command with JJ environment (STUB)
     * @throws {JJError} Always throws UNSUPPORTED_OPERATION
     */
    async exec(/** @type {any} */ _args) {
      throw new JJError('UNSUPPORTED_OPERATION', 'Command execution is a CLI utility', {
        feature: 'util.exec',
        reason: 'Shell command execution not appropriate for library API',
        alternative: 'Use Node.js child_process module directly if needed',
      });
    },

    /**
     * configSchema - Print config schema (STUB)
     * @throws {JJError} Always throws UNSUPPORTED_OPERATION
     */
    async configSchema() {
      throw new JJError('UNSUPPORTED_OPERATION', 'Config schema output is a CLI utility', {
        feature: 'util.configSchema',
        reason: 'Schema introspection not needed for programmatic usage',
        alternative: 'See TypeScript types or API documentation for config structure',
      });
    },
  };

  /**
   * gerrit - Gerrit Code Review integration (STUB namespace)
   *
   * @status UNSUPPORTED - Platform-specific integration
   */
  jj.gerrit = {
    /**
     * upload - Upload changes to Gerrit (STUB)
     * @throws {JJError} Always throws UNSUPPORTED_OPERATION
     */
    async upload(/** @type {any} */ _args) {
      throw new JJError('UNSUPPORTED_OPERATION', 'Gerrit integration not supported', {
        feature: 'gerrit.upload',
        reason: 'Gerrit-specific features not implemented',
        alternative: 'Use jj.git.push() with appropriate Gerrit remote configuration',
        suggestion: 'Configure Gerrit remote and use standard Git push with refs/for/ syntax',
      });
    },
  };

  // What the caller gets, see the end.
  const instance = jj;

  // Add EventTarget capabilities to jj instance
  const eventTarget = new EventTarget();
  jj.addEventListener = eventTarget.addEventListener.bind(eventTarget);
  jj.removeEventListener = eventTarget.removeEventListener.bind(eventTarget);
  jj.dispatchEvent = eventTarget.dispatchEvent.bind(eventTarget);

  // Set jj instance on merge drivers for event emission
  mergeDrivers.jj = jj;

  // The methods that make a commit of the working copy, for themselves or for a change
  // above it. commit(), amend() and rebase() call one of them.
  for (const name of [
    'absorb',
    'abandon',
    'backout', // and revert(), which calls it
    'converge',
    'describe',
    'metaedit',
    'moveChange',
    'new',
    'parallelize',
    '_restoreInto',
    'sign',
    'simplifyParents',
    'snapshot',
    'split',
    'squash',
    'unabandon',
    'unsign',
    'edit', // makes a commit of the change that it leaves, but can go to one Git made
  ]) {
    const method = jj[name];
    jj[name] = async function (/** @type {any[]} */ ...args) {
      // The way out of that state.
      const { parents, from, insertAfter, newParent, to, destination } = args[0] || {};
      const onto = { new: [parents, from, insertAfter], moveChange: [newParent, to, destination] };
      if (name === 'edit') await gitBackend?.checkSparseCheckout?.();
      else await assertNoForeignHead(onto[/** @type {'new'|'moveChange'} */ (name)]?.flat());
      const outer = checkedHead;
      if (name !== 'edit') checkedHead = (await gitBackend?.readRef?.('HEAD')) || null;
      try {
        return await method.apply(this, args);
      } finally {
        checkedHead = outer;
      }
    };
  }

  // Methods that can give the changes above one other files, themselves or because they first
  // record what is on disk. The outermost one reports where such a change kept its version.
  for (const name of [
    ...['abandon', 'absorb', 'amend', 'backout', 'commit', 'converge', 'describe', 'edit'],
    ...['merge', 'metaedit', 'move', 'moveChange', 'new', 'parallelize', 'rebase', 'restore'],
    ...['revert', 'simplifyParents', 'snapshot', 'split', 'squash', 'status', 'unabandon'],
  ]) {
    const method = jj[name];
    jj[name] = async function (/** @type {any[]} */ ...args) {
      if (keptVersions) return await method.apply(this, args);
      keptVersions = new Map();
      try {
        const result = await method.apply(this, args);
        if (keptVersions.size === 0) return result;
        const found = [...keptVersions].map(([key, file]) => ({
          changeId: key.slice(0, -file.length - 1),
          path: file,
        }));
        return { ...result, keptVersions: found };
      } finally {
        keptVersions = undefined;
      }
    };
  }

  // Where a method takes a change. It can be given by any name that resolveOneChange() knows.
  const alias = ['changeId', 'change', 'revision'];
  /** @type {Record<string, string[]>} */
  const changeArguments = {
    abandon: alias,
    absorb: ['changeId', 'destination'],
    backout: [...alias, 'target'], // and revert(), which calls it
    'bisect.start': ['good', 'bad'],
    'bookmark.advance': [...alias, 'target', 'to'],
    'bookmark.create': [...alias, 'target'],
    'bookmark.move': [...alias, 'target', 'to'],
    'bookmark.set': [...alias, 'target'],
    converge: alias,
    describe: alias,
    diff: ['from', 'to'],
    duplicate: ['changeId', 'changes', 'destination'],
    edit: alias,
    'file.annotate': alias,
    'file.search': alias,
    listFiles: ['changeId'],
    metaedit: alias,
    moveChange: ['changeId', 'from', 'source', 'newParent', 'to', 'destination'],
    new: ['parents', 'from', 'insertAfter', 'insertBefore'],
    obslog: alias,
    parallelize: ['changes', 'parent'],
    read: ['changeId'],
    readStream: ['changeId'],
    restore: ['from', 'to'],
    sign: alias,
    simplifyParents: ['revision'],
    split: [...alias, 'target'],
    squash: ['source', 'from', 'dest', 'into', 'to'],
    'tag.create': [...alias, 'target'],
    'tag.set': [...alias, 'target'],
    unabandon: alias,
    unsign: alias,
    'workspace.add': ['changeId'],
  };
  // These read the disk, and not what is recorded, when they get no change.
  const readsDisk = ['diff.to', 'file.search.changeId', 'file.search.change'];
  readsDisk.push('listFiles.changeId', 'read.changeId', 'readStream.changeId');

  // Which of them it changes, or puts something in the place of.
  /** @type {Record<string, string[]>} */
  const rewritten = {
    abandon: alias,
    absorb: ['changeId', 'destination'],
    converge: alias,
    describe: alias,
    edit: alias,
    metaedit: alias,
    moveChange: ['changeId', 'from', 'source'],
    new: ['insertAfter', 'insertBefore'],
    parallelize: ['changes'],
    restore: ['to'],
    sign: alias,
    simplifyParents: ['revision'],
    split: [...alias, 'target'],
    squash: ['source', 'from', 'dest', 'into', 'to'],
    unsign: alias,
  };
  /** With `gitHistory`, throw for a commit that others in Git are built on. */
  const assertMutable = async (/** @type {any} */ changeId) => {
    if (!history || !(await history.isBuiltOn(changeId))) return;
    throw new JJError('IMMUTABLE', `Commits from Git are built on ${changeId}, so it stays`, {
      changeId,
      suggestion: 'Use new() to work on top of it, or duplicate() to have a copy to change',
    });
  };

  const nameOne = async (
    /** @type {any} */ given,
    /** @type {boolean} */ isReading,
    /** @type {boolean} */ isRewritten
  ) => {
    if (typeof given !== 'string' || given === '') return given;
    if (/^[0-9a-f]{32}$/.test(given) && baseGraph.nodes.has(given)) {
      if (isRewritten && !isReading) await assertMutable(given);
      return given;
    }
    if (!/^[0-9a-f]{32}$/.test(given)) await workingCopy.load();
    await graph.load();
    const id = await resolveOneChange(given).catch((error) => {
      // Not the name of anything: the method says so.
      if (error.code === 'INVALID_REVSET' && !error.context?.matches) return given;
      throw error;
    });
    if (isRewritten && !isReading) await assertMutable(id);
    // Where a remote has a branch: what the method does can refer to it from now on.
    const isNew = !isReading && /^[0-9a-f]{32}$/.test(id) && (await baseGraph.adopt(id));
    if (isNew) await baseGraph.save();
    return id;
  };
  for (const [name, keys] of Object.entries(changeArguments)) {
    const [key, space] = name.split('.').reverse();
    const holder = space ? jj[space] : jj;
    const method = holder[key];
    holder[key] = async function (/** @type {any} */ given, /** @type {any[]} */ ...rest) {
      if (name === 'converge' && typeof given === 'string') given = { changeId: given };
      if (Object(given) !== given) return method.call(this, given, ...rest);
      const args = { ...given };
      const isReading = reading.has(name) || args.dryRun === true;
      for (const at of keys) {
        if (args[at] === undefined) continue;
        const isRewritten = Boolean(rewritten[name]?.includes(at));
        if (args[at] === '@' && readsDisk.includes(`${name}.${at}`)) delete args[at];
        else if (!Array.isArray(args[at]))
          args[at] = await nameOne(args[at], isReading, isRewritten);
        else {
          args[at] = [...args[at]];
          for (const i of args[at].keys()) {
            args[at][i] = await nameOne(args[at][i], isReading, isRewritten);
          }
        }
      }
      return method.call(this, args, ...rest);
    };
  }

  // These rewrite or remove something, and take a default for what is not named. With a name
  // that they do not know, that would be another change than the caller means.
  // First the names for each change, then the others.
  /** @type {Record<string, string[][]>} */
  const knownNames = {
    abandon: [alias, ['restoreDescendants']],
    absorb: [
      ['changeId', 'destination'],
      ['dryRun', 'paths'],
    ],
    amend: [alias, ['message', 'author', 'metadata', 'preserveSnapshot']],
    'bookmark.advance': [[...alias, 'target', 'to'], ['name']],
    'bookmark.create': [[...alias, 'target'], ['name']],
    commit: [
      [],
      ['message', 'author', 'metadata', 'nextMessage', 'newMessage', 'preserveSnapshot'],
    ],
    describe: [alias, ['message', 'author', 'metadata', 'preserveSnapshot']],
    duplicate: [[], ['changeId', 'changes', 'destination']],
    metaedit: [alias, ['author', 'committer', 'description', 'message', 'resetChangeId']],
    new: [
      ['parents', 'from', 'insertAfter', 'insertBefore'],
      ['message', 'preserveSnapshot'],
    ],
    redo: [[], []],
    restore: [['from'], ['to'], ['paths', 'removeExtra']],
    sign: [alias, ['backend', 'key']],
    split: [
      [...alias, 'target'],
      ['description1', 'description2', 'paths', 'interactive'],
    ],
    squash: [
      ['source', 'from'],
      ['dest', 'into', 'to'],
      ['message', 'interactive'],
    ],
    'tag.create': [[...alias, 'target'], ['name']],
    'tag.set': [[...alias, 'target'], ['name']],
    undo: [[], []],
    unsign: [alias, []],
  };
  for (const [name, groups] of Object.entries(knownNames)) {
    const [key, space] = name.split('.').reverse();
    const holder = space ? jj[space] : jj;
    const method = holder[key];
    const known = groups.flat();
    holder[key] = async function (/** @type {any[]} */ ...args) {
      const given = Object(args[0]) === args[0] ? args[0] : {};
      const unknown = Object.keys(given).find((at) => !known.includes(at));
      // split() refuses them always: without its paths, it does something else.
      const isNamed =
        name !== 'split' && groups.slice(0, -1).every((names) => names.some((at) => given[at]));
      if (unknown !== undefined && !isNamed) {
        const takes = known.length > 0 ? `It takes ${known.join(', ')}` : 'It takes no options';
        throw new JJError('INVALID_ARGUMENT', `${name}() does not know "${unknown}". ${takes}`, {
          argument: unknown,
          suggestion:
            name === 'undo' || name === 'redo'
              ? `Each call goes one operation further: call ${name}() again`
              : takes,
        });
      }
      return method.apply(this, args);
    };
  }

  // The methods that work on a default change, or on everything, when they get no
  // arguments. Anything but an object looked like that to them, for example a change ID.
  /** @type {Record<string, string>} */
  const examples = {
    abandon: 'changeId',
    absorb: 'dryRun',
    amend: 'message',
    commit: 'message',
    'conflicts.list': 'includeResolved',
    describe: 'message',
    diff: 'from, to',
    duplicate: 'changeId',
    'file.list': 'changeId',
    'git.export': 'force',
    listFiles: 'changeId',
    log: 'revset',
    new: 'message',
    next: 'offset',
    obslog: 'changeId',
    'operations.list': 'limit',
    prev: 'offset',
    redo: '',
    restore: 'paths',
    sign: 'changeId',
    squash: 'source, dest',
    undo: '',
    unsign: 'changeId',
  };
  for (const [name, example] of Object.entries(examples)) {
    const [key, space] = name.split('.').reverse();
    const holder = space ? jj[space] : jj;
    const method = holder[key];
    holder[key] = async function (/** @type {any[]} */ ...args) {
      const [given] = args;
      // What `flag && { ... }` gives, and an empty name.
      if (given === false || given === '') return method.call(this);
      if (given !== undefined && (Object(given) !== given || Array.isArray(given))) {
        const what = example ? 'an object, or nothing' : 'nothing';
        throw new JJError('INVALID_ARGUMENT', `${name}() takes ${what}`, {
          suggestion: example
            ? `For example ${name}({ ${example} })`
            : `Each call goes one operation further: call ${name}() again`,
        });
      }
      return method.apply(this, args);
    };
  }

  // These go on without the lock when its file cannot be written.
  const reading = new Set([
    ...['cat', 'diff', 'listFiles', 'log', 'obslog', 'read', 'show', 'stats', 'status'],
    ...['bisect.status', 'bookmark.list', 'config.get', 'config.list', 'config.load'],
    ...['conflicts.list', 'conflicts.markers'],
    ...['file.annotate', 'file.list', 'file.search', 'file.show', 'git.root'],
    ...['operations.at', 'operations.diff', 'operations.list', 'operations.show'],
    ...['sparse.list', 'tag.list', 'template.files'],
    ...['workspace.get', 'workspace.list', 'workspace.root', 'git.remote.list'],
  ]);
  // Outside of all but the lock, as `@` is another change after it. undo(), redo() and
  // operations.restore() are not here: they are the way back from it.
  if (options.followHead) {
    const names = [
      ...['absorb', 'abandon', 'amend', 'backout', 'cat', 'commit', 'converge', 'describe'],
      ...['diff', 'duplicate', 'edit', 'listFiles', 'log', 'merge', 'metaedit', 'move'],
      ...['moveChange', 'moveFile', 'new', 'next', 'parallelize', 'prev', 'read', 'readStream'],
      ...['rebase', 'remove', 'restore', 'revert', 'show', 'sign', 'simplifyParents', 'snapshot'],
      ...['split', 'squash', 'status', 'unabandon', 'unsign', 'write', 'writeStream'],
      ...['git.export', 'bisect.start', 'sparse.set', 'sparse.add', 'sparse.remove'],
      ...['sparse.reset', 'sparse.clear', 'workspace.add'],
      ...['bookmark', 'conflicts', 'file', 'tag'].flatMap((space) =>
        Object.keys(jj[space])
          .filter((key) => typeof jj[space][key] === 'function')
          .map((key) => `${space}.${key}`)
      ),
    ];
    let running = 0;
    /** @type {Promise<void>|null} */
    let following = null;
    for (const name of names) {
      const [key, space] = name.split('.').reverse();
      const holder = space ? jj[space] : jj;
      const method = holder[key];
      if (typeof method !== 'function') continue;
      holder[key] = async function (/** @type {any[]} */ ...args) {
        // A stream has no turn and no lock of its own yet.
        if (name.endsWith('Stream')) {
          await alone(followHead, name === 'readStream');
          return await method.apply(this, args);
        }
        // Not in the middle of another method, which may call this one.
        if (running === 0) {
          following ??= lock.run(followHead, reading.has(name)).finally(() => {
            following = null;
          });
        }
        await following;
        running++;
        try {
          return await method.apply(this, args);
        } finally {
          running--;
        }
      };
    }
  }

  // One process at a time, and one method of this instance, also for the methods that only
  // read: they record what is on disk first. Not while something goes over the network, those
  // three lock what comes after it.
  //
  // The caller gets `instance`, whose methods wait for their turn. From here on `jj` is another
  // object for the methods in this file: what they call belongs to their own turn. Waiting for
  // another one there would never end.
  //
  // Every function gets this unless it is named here, so that a new one cannot be forgotten.
  // Whether one is `async` does not tell: a bundler can compile that away.
  const withoutTurn = [
    ...['git.clone', 'git.fetch', 'git.push', 'remote.fetch', 'remote.push'],
    // A stream has to be with the caller before it can have an error.
    ...['readStream', 'writeStream'],
    // These have nothing to do with the repository, and no promise.
    ...['addEventListener', 'dispatchEvent', 'removeEventListener'],
    ...['template.format_path', 'template.join'],
    // The parts of the library, which the methods use in their turn.
    ...['backend', 'backgroundOps', 'bookmarks', 'conflictModel', 'graph', 'mergeDrivers'],
    ...['oplog', 'revset', 'storage', 'tags', 'userConfig', 'workingCopy', 'workspaces'],
    'background', // calls the methods as the user does
    'branch', // the same as `bookmark`
  ];
  /**
   * @param {any} holder - Its methods get the lock and the turns
   * @param {string} [space]
   * @returns {any} The same for the methods in this file, without the turns
   */
  const withLock = (holder, space = '') => {
    const inner = Object.create(holder);
    for (const name of Object.keys(holder)) {
      if (withoutTurn.includes(space + name) || (space === '' && name.startsWith('_'))) continue;
      const method = holder[name];
      if (Object.getPrototypeOf(Object(method)) === Object.prototype) {
        inner[name] = withLock(method, `${space}${name}.`);
      } else if (typeof method === 'function') {
        const isReading = reading.has(space + name);
        inner[name] = async (/** @type {any[]} */ ...args) =>
          await lock.run(() => method.apply(inner, args), isReading);
        holder[name] = async (/** @type {any[]} */ ...args) =>
          await alone(() => method.apply(inner, args), isReading);
      }
    }
    return inner;
  };
  jj = withLock(instance);

  return instance;
}
