/**
 * The history of a Git repository, for log() and revsets.
 *
 * git.init() and git.import() make a change of the newest commit of a branch only. The ones below
 * it, and where remotes have their branches, are read from Git. What was read is kept in files of
 * their own, as the graph is written again by every operation. They can be deleted at any time.
 */

import { changeIdOfCommit } from '../utils/id-generation.js';

/** What a commit says, without its files. `id` is the change ID that it has by itself. */
/** @typedef {{ id: string, parents: string[], tree: string, description: string, author: any, committer: any, timestamp: string }} PastCommit */

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** A file with fewer commits is written again for the next ones. */
const FULL = 1000;
const pathOf = (/** @type {number} */ index) => `repo/history/${index}.json`;

export class GitHistory {
  /**
   * @param {object} parts
   * @param {import('./change-graph.js').ChangeGraph} parts.graph
   * @param {any} parts.storage
   * @param {(commitId: string, cache: object) => Promise<PastCommit|null>} parts.read - null for
   *   a commit that a shallow clone does not have
   * @param {() => Promise<Iterable<string>>} parts.tips - Commits to begin with
   * @param {(bookmark: { changeId: string, commitId: string }) => string} parts.idOf - The change
   *   of a commit now
   */
  constructor({ graph, storage, read, tips, idOf }) {
    this.graph = graph;
    this.storage = storage;
    this.read = read;
    this.tips = tips;
    this.idOf = idOf;
    /** All that was read. @type {Map<string, PastCommit>} */
    this.commits = new Map();
    /** Where the history of a shallow clone ends. @type {Set<string>} */
    this.missing = new Set();
    /** How many commits each file has, once they were read. @type {number[]|null} */
    this.files = null;
    /** Those that the tips lead to, with the ones above them. @type {Map<string, string[]>} */
    this.reachable = new Map();
    this.key = '';
    /** Commits that are no change of the graph, by change ID. @type {Map<string, string>} */
    this.byId = new Map();
    /** @type {Map<string, string[]>|null} */
    this.nodesAbove = null;
  }

  async load() {
    if (!this.files) await this.readFiles();
    const tips = [...new Set(await this.tips())].sort();
    const key = tips.join();
    let isDone = key === this.key;
    // A fetch can have brought more of a shallow clone.
    for (const commitId of this.missing) {
      if (!(await this.read(commitId, {}))) continue;
      this.missing.delete(commitId);
      isDone = false;
    }
    if (!isDone) {
      await this.walk(tips);
      this.key = key;
    }
    this.byId = new Map();
    for (const commitId of this.reachable.keys()) {
      const id = this.changeIdOf(commitId);
      if (this.graph.nodes.get(id)?.commitId !== commitId) this.byId.set(id, commitId);
    }
    this.nodesAbove = null;
  }

  async readFiles() {
    /** @type {number[]} */
    const files = [];
    this.files = files;
    for (let index = 0; ; index++) {
      const data = await this.storage.read(pathOf(index)).catch(() => null);
      if (data?.version !== 1) return;
      const commits = Object.entries(data.commits);
      for (const [commitId, commit] of commits) this.commits.set(commitId, commit);
      files.push(commits.length);
    }
  }

  /** @param {string[]} tips */
  async walk(tips) {
    const cache = {};
    /** @type {Map<string, string[]>} */
    const reachable = new Map();
    /** @type {Array<[string, PastCommit]>} */
    const found = [];
    const waiting = [...tips];
    for (let at = 0; at < waiting.length; at++) {
      const commitId = waiting[at];
      if (reachable.has(commitId) || this.missing.has(commitId)) continue;
      let commit = this.commits.get(commitId);
      if (!commit) {
        const read = await this.read(commitId, cache);
        if (!read) {
          this.missing.add(commitId);
          continue;
        }
        commit = { ...read, id: changeIdOfCommit(commitId) };
        this.commits.set(commitId, commit);
        found.push([commitId, commit]);
      }
      reachable.set(commitId, []);
      waiting.push(...commit.parents);
    }
    for (const commitId of reachable.keys()) {
      for (const parent of this.commits.get(commitId)?.parents || []) {
        reachable.get(parent)?.push(commitId);
      }
    }
    this.reachable = reachable;
    if (found.length > 0) await this.writeFiles(found);
  }

  /** @param {Array<[string, PastCommit]>} found */
  async writeFiles(found) {
    /** @type {number[]} */
    const files = this.files || [];
    const isFull = files.length === 0 || files[files.length - 1] >= FULL;
    const index = isFull ? files.length : files.length - 1;
    try {
      const before = isFull ? null : await this.storage.read(pathOf(index));
      const commits = { ...before?.commits, ...Object.fromEntries(found) };
      await this.storage.write(pathOf(index), { version: 1, commits });
      files[index] = Object.keys(commits).length;
    } catch {
      // Then the next process reads them from Git again.
    }
  }

  /**
   * @param {string} commitId
   * @returns {string} The change that it is in the graph, or the ID that it has here
   */
  changeIdOf(commitId) {
    const changeId = this.commits.get(commitId)?.id ?? changeIdOfCommit(commitId);
    return this.idOf({ changeId, commitId });
  }

  /**
   * @param {any} change - Of the graph
   * @returns {any} The same one, with the parents that a commit from Git has
   */
  withParents(change) {
    if (!change || change.parents?.length > 0 || !change.importedParents?.length) return change;
    const there = change.importedParents.filter((/** @type {string} */ commitId) =>
      this.reachable.has(commitId)
    );
    if (there.length === 0) return change;
    const parents = there.map((/** @type {string} */ commitId) => this.changeIdOf(commitId));
    return { ...change, parents };
  }

  /**
   * @param {string} commitId
   * @returns {any} A change without `fileSnapshot`
   */
  changeOf(commitId) {
    const commit = /** @type {any} */ ({ ...this.commits.get(commitId) });
    delete commit.id;
    const parents = commit.parents.filter((/** @type {string} */ parent) =>
      this.reachable.has(parent)
    );
    return {
      ...commit,
      changeId: this.changeIdOf(commitId),
      commitId,
      parents: parents.map((/** @type {string} */ parent) => this.changeIdOf(parent)),
    };
  }

  /**
   * The graph with the history below it, as RevsetEngine reads it.
   *
   * @param {any} graph - Loads, and has the changes that are in neither
   */
  below(graph) {
    const { nodes } = this.graph;
    const getChange = async (/** @type {string} */ id, /** @type {object} */ cache = {}) => {
      const commitId = this.byId.get(id);
      if (commitId) return this.changeOf(commitId);
      return this.withParents(await graph.getChange(id, cache));
    };
    return {
      load: async () => {
        await graph.load();
        await this.load();
      },
      getChange,
      getAll: () => [
        ...[...this.graph.nodes.values()].map((change) => this.withParents(change)),
        ...[...this.byId.values()].map((commitId) => this.changeOf(commitId)),
      ],
      getParents: (/** @type {string} */ id) => {
        const commitId = this.byId.get(id);
        const change = commitId
          ? this.changeOf(commitId)
          : this.withParents(this.graph.nodes.get(id));
        return change?.parents || [];
      },
      getChildren: (/** @type {string} */ id) => {
        if (!this.nodesAbove) {
          this.nodesAbove = new Map();
          for (const change of this.graph.nodes.values()) {
            for (const parent of this.withParents(change).parents || []) {
              const above = this.nodesAbove.get(parent);
              if (above) above.push(change.changeId);
              else this.nodesAbove.set(parent, [change.changeId]);
            }
          }
        }
        const commitId = this.byId.get(id) ?? this.graph.nodes.get(id)?.commitId;
        const above = (commitId && this.reachable.get(commitId)) || [];
        const ids = above.map((/** @type {string} */ other) => this.changeIdOf(other));
        return [...new Set([...(this.nodesAbove.get(id) || []), ...ids])];
      },
      /** Whether it is one without `fileSnapshot`. */
      isPast: (/** @type {string} */ id) => this.byId.has(id),
      nodes,
    };
  }

  /**
   * @param {string} changeId
   * @returns {Promise<boolean>} Whether it is a commit from Git with others built on it. Those stay
   *   as they are, so this one cannot change
   */
  async isBuiltOn(changeId) {
    await this.load();
    const own = this.graph.nodes.get(changeId);
    // One that was made here can change, as without this history.
    if (own && own.importedCommit !== own.commitId) return false;
    const commitId = own?.commitId ?? this.byId.get(changeId);
    if (!commitId) return false;
    // What was made here follows when its parent changes.
    const follows = (/** @type {any} */ change) => change.parents?.length > 0;
    for (const above of this.reachable.get(commitId) || []) {
      const change = this.graph.nodes.get(this.changeIdOf(above));
      if (change?.commitId !== above || !follows(change)) return true;
    }
    return [...this.graph.nodes.values()].some(
      (change) =>
        !change.abandoned && !follows(change) && change.importedParents?.includes(commitId)
    );
  }

  /**
   * @param {any} change - From below()
   * @returns {Promise<boolean|null>} Whether it has the files of its parent. null for a merge
   */
  async isEmpty({ commitId }) {
    const { tree, parents } = /** @type {PastCommit} */ (this.commits.get(commitId));
    if (parents.length > 1) return null;
    const parent = parents[0];
    if (!parent) return tree === EMPTY_TREE;
    const below = this.commits.get(parent) || (await this.read(parent, {}));
    return below ? below.tree === tree : false;
  }
}
