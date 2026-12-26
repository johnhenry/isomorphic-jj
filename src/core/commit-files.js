/**
 * CommitFiles - The files a change's Git commit has to hold
 *
 * The tree of a commit is made from `change.fileSnapshot` and the contents it
 * refers to (see FileContents), never from the working directory or the Git
 * index: those belong to whatever is checked out now, and to the user
 * (issue #82).
 *
 * A commit differs from the snapshot in these cases only:
 *   - a file that `.gitignore` names is left out, unless the change's previous
 *     commit has it, as in Git, or it is the one that a parent got since then, or it was
 *     brought in from a change that has it (see bringIn());
 *   - files outside the sparse patterns, which a snapshot leaves out, are taken
 *     from the previous commit;
 *   - submodules, which a snapshot does not know, are taken from it too.
 */

import { JJError } from '../utils/errors.js';
import {
  entryOf,
  isUnreadable,
  linkEntry,
  linkTarget,
  MAX_INLINE_TOTAL,
  withoutLeadingSlash,
} from './file-contents.js';
import { findBoth, isAt } from './file-or-directory.js';
import { utf8Decode } from '../utils/bytes.js';
import { isWorkingCopyPath } from '../utils/validation.js';

/** @typedef {{ oid: string, mode: string }} GitFile */
/**
 * @typedef {{ tree: string, parents: string[], files: Map<string, GitFile>, message?: string,
 *   author?: any, committer?: any }} GitCommit
 */

const EXECUTABLE = '100755';
const SUBMODULE = '160000';
/** Versions up to 1.15.0 left out of a snapshot what was over these sizes, in bytes. */
const LEGACY_FILE_SIZE = 1024 * 1024;
const LEGACY_TOTAL_SIZE = 10 * 1024 * 1024;

/**
 * @param {any} commitId
 * @returns {boolean} False for the placeholder of a change without a commit
 */
export function isCommitId(commitId) {
  return /^[0-9a-f]{40}$/.test(commitId) && !/^0+$/.test(commitId);
}

/**
 * What `core.autocrlf` makes of a file. Git applies it to text only.
 *
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
function withoutCarriageReturns(bytes) {
  if (!bytes.includes(13) || bytes.includes(0)) return bytes;
  if (bytes.some((byte, i) => byte === 13 && bytes[i + 1] !== 10)) return bytes;
  return bytes.filter((byte) => byte !== 13);
}

export class CommitFiles {
  /**
   * @param {object} parts
   * @param {any} parts.backend - Git backend
   * @param {import('./file-contents.js').FileContents} parts.contents
   * @param {import('./change-graph.js').ChangeGraph} parts.graph
   * @param {import('./working-copy.js').WorkingCopy} parts.workingCopy
   */
  constructor({ backend, contents, graph, workingCopy }) {
    this.backend = backend;
    this.contents = contents;
    this.graph = graph;
    this.workingCopy = workingCopy;
    /** Commits read last, by ID. @type {Map<string, GitCommit>} */
    this.commits = new Map();
    /** Blobs written last, by path. @type {Map<string, { entry: string, oid: string }>} */
    this.blobs = new Map();
  }

  /**
   * @param {any} change
   * @returns {Promise<GitCommit|null>} Its commit, null when there is none
   */
  async commitOf(change) {
    if (!isCommitId(change?.commitId)) return null;
    const known = this.commits.get(change.commitId);
    if (known && (await this.isThere(change.commitId))) return known;
    let commit;
    try {
      commit = await this.backend.readCommitFiles(change.commitId);
    } catch (error) {
      // An ID that never named a commit, or one that was garbage collected.
      if (error.code === 'NotFoundError') return null;
      throw error;
    }
    if (this.commits.size >= 16) this.commits.delete([...this.commits.keys()][0]);
    this.commits.set(change.commitId, commit);
    return commit;
  }

  /**
   * @param {any} change
   * @param {string} tree
   * @param {string[]} parents
   * @returns {Promise<boolean>} Whether the commit it has already is the right one. The
   *   time at which it was committed does not matter
   */
  async isCommitOf(change, tree, parents) {
    const commit = await this.commitOf(change);
    if (!commit?.author || commit.tree !== tree) return false;
    const seconds = Math.floor(new Date(change.author.timestamp).getTime() / 1000);
    const isPerson = (/** @type {any} */ a, /** @type {any} */ b) =>
      a.name === b.name && a.email === b.email;
    return (
      commit.parents.join() === parents.join() &&
      commit.message?.trimEnd() === change.description.trimEnd() &&
      commit.author.timestamp === seconds &&
      isPerson(commit.author, change.author) &&
      isPerson(commit.committer, change.committer)
    );
  }

  /**
   * `git gc` deletes objects that no ref leads to, also while this process runs.
   *
   * @param {string} oid
   * @param {boolean} [looseOnly]
   * @returns {Promise<boolean>}
   */
  async isThere(oid, looseOnly) {
    return this.backend.hasObject ? await this.backend.hasObject(oid, looseOnly) : !looseOnly;
  }

  /**
   * @param {any} change
   * @returns {Promise<string[]>} Paths of its submodules
   */
  async submodules(change) {
    if (!this.backend?.readCommitFiles || !change) return [];
    const commit = (await this.commitOf(change)) || (await this.parentCommits(change))[0];
    return [...(commit?.files || [])]
      .filter(([, file]) => file.mode === SUBMODULE)
      .map(([name]) => name);
  }

  /**
   * @param {any} change
   * @returns {Promise<GitCommit[]>}
   */
  async parentCommits(change) {
    const parents = (change.parents || []).map((/** @type {string} */ id) =>
      this.graph.nodes.get(id)
    );
    return this.commitsWithIds(parents.map((/** @type {any} */ parent) => parent?.commitId));
  }

  /**
   * @param {Array<string|undefined>} commitIds
   * @returns {Promise<GitCommit[]>} Those that are there
   */
  async commitsWithIds(commitIds) {
    const commits = [];
    for (const commitId of commitIds) {
      const commit = await this.commitOf({ commitId });
      if (commit) commits.push(commit);
    }
    return commits;
  }

  /**
   * The executable files of a change. Changes recorded by versions that did not
   * save them have it in their commit only.
   *
   * @param {any} change
   * @returns {Promise<string[]>}
   */
  async executables(change) {
    if (change.executables) return change.executables;
    const commit = this.backend?.readCommitFiles ? await this.commitOf(change) : null;
    return commit
      ? [...commit.files].filter(([, file]) => file.mode === EXECUTABLE).map(([name]) => name)
      : Object.keys(change.fileSnapshot || {}).filter((name) =>
          this.workingCopy.wasExecutable(name)
        );
  }

  /**
   * The content of a change that was not recorded here: its snapshot as read
   * from its Git commit.
   *
   * @param {string} commitId
   * @returns {Promise<{ fileSnapshot: Record<string, string>, executables: string[], gitTree: string, gitParents: string[], importedParents: string[], importedCommit: string }>}
   */
  async read(commitId) {
    const { tree, parents, files } = await this.backend.readCommitFiles(commitId);
    /** @type {Record<string, string>} */
    const fileSnapshot = {};
    const executables = [];
    let inlineSize = 0;
    for (const [filePath, { oid, mode }] of files) {
      if (mode === SUBMODULE) continue;
      const { data } = await this.backend.getObject(oid);
      if (mode === '120000') {
        fileSnapshot[filePath] = linkEntry(utf8Decode(data));
        continue;
      }
      fileSnapshot[filePath] = await this.contents.encode(data, {
        inline: inlineSize < MAX_INLINE_TOTAL,
      });
      inlineSize += data.length;
      if (mode === EXECUTABLE) executables.push(filePath);
    }
    return {
      fileSnapshot,
      executables,
      gitTree: tree,
      gitParents: parents,
      importedParents: parents,
      importedCommit: commitId,
    };
  }

  /**
   * Note which files a change gets from another one that is not its parent. They are
   * tracked there, so they belong in the commit of the change, whatever its `.gitignore`
   * says. Once a commit has them, the note is not needed any more.
   *
   * @param {any} change - Gets `broughtIn`: null by name, or the file that it has to be,
   *   where another one may be in the place
   * @param {any} source
   * @param {string[]} names - The files it gets, if the source tracks them
   * @param {Record<string, string>} inPlace - What may be there instead
   * @returns {Promise<boolean>} Whether there are any
   */
  async bringIn(change, source, names, inPlace) {
    if (!change || !this.backend?.readCommitFiles) return false;
    const own = (await this.commitOf(change))?.files;
    const tracked = (await this.commitOf(source))?.files;
    /** @type {Record<string, GitFile|null>} */
    const found = {};
    for (const name of names) {
      const file = tracked?.get(name);
      if (!file || file.mode === SUBMODULE || own?.has(name)) continue;
      if (change.broughtIn?.[name] === null) continue;
      const isAlone = entryOf(inPlace, name) === undefined;
      found[name] = isAlone ? null : { oid: file.oid, mode: file.mode };
    }
    if (Object.keys(found).length === 0) return false;
    change.broughtIn = { ...change.broughtIn, ...found };
    return true;
  }

  /**
   * @param {string} entry
   * @param {GitFile[]} files
   * @returns {Promise<boolean>} Whether one of the files has the content of the entry
   */
  async isOneOf(entry, files) {
    if (isUnreadable(entry)) return false;
    const bytes = await this.contents.bytes(entry).catch(() => null);
    for (const { oid, mode } of files) {
      if (!bytes || mode === SUBMODULE) continue;
      const { data } = await this.backend.getObject(oid);
      for (const own of [bytes, withoutCarriageReturns(bytes)]) {
        if (data.length === own.length && own.every((byte, i) => byte === data[i])) return true;
      }
    }
    return false;
  }

  /**
   * Older versions recorded names that Git does not check out, such as `git~1`,
   * and names with a leading slash.
   *
   * @param {Record<string, string>|undefined} fileSnapshot
   * @returns {{ snapshot: Record<string, string>|undefined, refused: string[] }}
   */
  checkNames(fileSnapshot) {
    if (!fileSnapshot) return { snapshot: undefined, refused: [] };
    /** @type {Array<[string, string]>} */
    const entries = Object.entries(fileSnapshot).map(([name, entry]) => [
      withoutLeadingSlash(name),
      entry,
    ]);
    const isRight = (/** @type {[string, string]} */ [name]) => isWorkingCopyPath(name, false);
    return {
      snapshot: Object.fromEntries(entries.filter(isRight)),
      refused: entries.filter((entry) => !isRight(entry)).map(([name]) => name),
    };
  }

  /**
   * Work out the files of a change's commit. Writes blobs, and nothing else.
   *
   * `uncertain` lists files whose content is not known for sure: versions up to
   * 1.15.0 left files out of a snapshot, and damaged some that are not UTF-8,
   * without saying which.
   *
   * @param {any} change - `outsideSparse` is updated
   * @returns {Promise<{ files: Map<string, GitFile>, uncertain: string[] }>} Throws
   *   CONTENT_NOT_AVAILABLE, with `files`, when the content of a file is not held
   */
  async plan(change) {
    const own = await this.commitOf(change);
    const parents = await this.parentCommits(change);
    const base = own || parents[0];
    const { snapshot, refused } = this.checkNames(change.fileSnapshot);
    if (refused.length > 0) {
      console.warn(`Left out of the Git commit, as Git refuses such names: ${refused.join(', ')}`);
    }
    if (!snapshot) {
      if (!own && isCommitId(change.commitId)) {
        throw new JJError('CONTENT_NOT_AVAILABLE', `Commit ${change.commitId} is not here`);
      }
      return { files: base?.files || new Map(), uncertain: [] };
    }

    /** @type {Map<string, GitFile>} */
    const files = new Map();
    this.keepOutsideSparse(change, base);
    /** @type {string[]} */
    const unavailable = [];
    for (const [filePath, file] of Object.entries(change.outsideSparse || {})) {
      files.set(filePath, file);
      const isKnown = file.mode === SUBMODULE || base?.files.get(filePath)?.oid === file.oid;
      if (!isKnown && !(await this.isThere(file.oid))) unavailable.push(filePath);
    }
    const names = Object.keys(snapshot);
    for (const [filePath, file] of base?.files || []) {
      if (file.mode !== SUBMODULE || entryOf(snapshot, filePath) !== undefined) continue;
      const isInTheWay = names.some(
        (name) => name.startsWith(`${filePath}/`) || filePath.startsWith(`${name}/`)
      );
      if (!isInTheWay) files.set(filePath, file);
    }

    const brought = new Set();
    for (const [name, file] of Object.entries(change.broughtIn || {})) {
      const entry = entryOf(snapshot, name);
      if (!file || (entry !== undefined && (await this.isOneOf(entry, [file])))) brought.add(name);
    }
    // A file that the change took away is not tracked in it, also when a parent has it. One
    // that a parent got since then, as after rebase() or merge(), is, when it is the parent's.
    // An ignored file of the user's own with that name stays out.
    const before = own ? await this.commitsWithIds(own.parents) : [];
    const untracked = [];
    const differing = [];
    for (const name of names) {
      if (own?.files.has(name) || brought.has(name)) continue;
      const theirs = parents.flatMap((commit) => commit.files.get(name) || []);
      if (theirs.length > 0 && !own) continue;
      const isNew = theirs.length > 0 && !before.some((commit) => commit.files.has(name));
      if (isNew && (await this.isOneOf(snapshot[name], theirs))) continue;
      untracked.push(name);
      if (isNew) differing.push(name);
    }
    const ignored = await this.backend.ignoredFiles(
      untracked,
      async (/** @type {string} */ name) => {
        const entry = entryOf(snapshot, name);
        // Git reads no `.gitignore` that is a link.
        if (entry !== undefined) {
          return linkTarget(entry) === null ? this.contents.text(entry).catch(() => null) : null;
        }
        const outside = files.get(name);
        return outside && outside.mode !== '120000'
          ? utf8Decode((await this.backend.getObject(outside.oid)).data)
          : null;
      }
    );

    const leftOut = differing.filter((name) => ignored.has(name));
    if (leftOut.length > 0) {
      console.warn(
        `Not in the Git commit of change ${change.changeId.slice(0, 8)}, as it is ignored and not the file that a parent has: ${leftOut.join(', ')}`
      );
    }

    const autocrlf = await this.backend.convertsLineEndings?.();
    const executables = change.executables && new Set(change.executables);
    /** @type {string[]} */
    const uncertain = [];
    for (const [filePath, entry] of Object.entries(snapshot)) {
      if (ignored.has(filePath)) continue;
      const last = own?.files.get(filePath) || parents[0]?.files.get(filePath);
      const executable = executables
        ? executables.has(filePath)
        : last
          ? last.mode === EXECUTABLE
          : this.workingCopy.wasExecutable(filePath);
      const mode = linkTarget(entry) !== null ? '120000' : executable ? EXECUTABLE : '100644';

      if (change.legacySnapshot && entry.includes('\ufffd')) {
        // What those versions made of a byte that is not UTF-8.
        const text = last && utf8Decode((await this.backend.getObject(last.oid)).data);
        const same = text && text.replace(/^\ufeff/, '') === entry.replace(/^\ufeff/, '');
        if (!same) uncertain.push(filePath);
        // Another version of the file is better than a damaged one.
        if (last && text?.includes('\ufffd')) {
          files.set(filePath, { oid: last.oid, mode });
          continue;
        }
      }

      const known = this.blobs.get(filePath);
      if (known?.entry === entry && !autocrlf && (await this.isThere(known.oid, true))) {
        files.set(filePath, { oid: known.oid, mode });
        continue;
      }
      let bytes;
      try {
        if (isUnreadable(entry)) throw new JJError('CONTENT_NOT_AVAILABLE', 'unreadable');
        bytes = await this.contents.bytes(entry);
      } catch (error) {
        if (error.code !== 'CONTENT_NOT_AVAILABLE') throw error;
        unavailable.push(filePath);
        continue;
      }
      if (autocrlf && linkTarget(entry) === null) {
        // Like Git, leave a file alone that was committed with CRLF.
        const data = last && (await this.backend.getObject(last.oid)).data;
        if (!data || withoutCarriageReturns(data) === data) bytes = withoutCarriageReturns(bytes);
      }
      const oid = await this.backend.putObject('blob', bytes);
      this.blobs.set(filePath, { entry, oid });
      files.set(filePath, { oid, mode });
    }
    if (unavailable.length > 0) {
      throw new JJError(
        'CONTENT_NOT_AVAILABLE',
        `The content of ${unavailable.join(', ')} is not available`,
        { files: unavailable }
      );
    }

    if (change.legacySnapshot) {
      // Kept as the commit has them: deleted ones are among them, perhaps.
      const total = Object.values(snapshot).reduce((sum, entry) => sum + entry.length, 0);
      for (const [filePath, file] of base?.files || []) {
        if (files.has(filePath) || entryOf(snapshot, filePath) !== undefined) continue;
        const size = (await this.backend.getObject(file.oid)).data.length;
        if (size <= LEGACY_FILE_SIZE && total + size <= LEGACY_TOTAL_SIZE) continue;
        files.set(filePath, file);
        uncertain.push(filePath);
      }
    }
    return { files, uncertain };
  }

  /**
   * A snapshot taken with sparse patterns set does not list the files outside
   * them (issue #78). They are part of the change all the same: note them in
   * `change.outsideSparse`, as its commit had them.
   *
   * @param {any} change
   * @param {GitCommit|undefined} base - The change's previous commit, or its parent's
   */
  keepOutsideSparse(change, base) {
    const { state } = this.workingCopy;
    const isCheckedOut = state?.changeId === change.changeId;
    const checkedOut = this.graph.nodes.get(state?.changeId);
    const candidates = new Set(Object.keys(change.outsideSparse || {}));
    if (state?.sparsePatterns?.length > 0) {
      for (const filePath of base?.files.keys() || []) {
        if (this.workingCopy.matchesSparsePatterns(filePath)) continue;
        // For another change, only what the working copy left out as well.
        if (isCheckedOut || entryOf(checkedOut?.outsideSparse, filePath)) candidates.add(filePath);
      }
    }

    // The change made a file out of a directory, or the other way round.
    const names = Object.keys(change.fileSnapshot || {});
    const all = [...names, ...candidates];
    const both = candidates.size > 0 ? findBoth(all) : [];
    const inTheWay = new Set(
      [...candidates].filter((filePath) => both.some((name) => isAt(filePath, name)))
    );
    if (inTheWay.size > 0) {
      console.warn(
        `Not in change ${change.changeId.slice(0, 8)} any more, as it has another file or ` +
          `directory in the place: ${[...inTheWay].join(', ')}`
      );
    }

    /** @type {Record<string, GitFile>} */
    const kept = {};
    for (const filePath of candidates) {
      if (entryOf(change.fileSnapshot, filePath) !== undefined) continue;
      if (inTheWay.has(filePath)) continue;
      kept[filePath] = base?.files.get(filePath) || change.outsideSparse[filePath];
    }
    if (Object.keys(kept).length > 0) change.outsideSparse = kept;
    else delete change.outsideSparse;
  }

  /**
   * The files that a change's commit holds differently from the change, or that
   * nobody can tell about. Empty for every commit made from its snapshot.
   *
   * @param {any} change
   * @returns {Promise<string[]>}
   */
  async mismatches(change) {
    if (change.gitTree || !change.fileSnapshot) return [];
    const commit = await this.commitOf(change);
    if (!commit) return [];
    let plan;
    try {
      plan = await this.plan(structuredClone(change));
    } catch (error) {
      if (error.code !== 'CONTENT_NOT_AVAILABLE') throw error;
      return error.context?.files || [];
    }
    const { files } = plan;
    const differing = [...new Set([...commit.files.keys(), ...files.keys()])].filter((name) => {
      const [a, b] = [commit.files.get(name), files.get(name)];
      return a?.oid !== b?.oid || a?.mode !== b?.mode;
    });
    return [...new Set([...differing, ...plan.uncertain])].sort();
  }
}
