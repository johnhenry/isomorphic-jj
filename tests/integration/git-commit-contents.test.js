/**
 * Issue #82 — a Git commit holds exactly the content of its change.
 *
 * Real files, real Git objects. Trees are read with isomorphic-git, and what was
 * pushed is read with the `git` CLI.
 */

import { execFileSync, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import git from 'isomorphic-git';
import httpClient from 'isomorphic-git/http/node';
import { createJJ } from '../../src/index.js';

const MB = 1024 * 1024;
const NO_COMMIT = '0'.repeat(40);
const windows = process.platform === 'win32';
const itWithModes = windows ? it.skip : it;

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
const describeFile = (mode, bytes) => `${mode} ${bytes.length} ${sha(bytes)}`;

let base;
let dir;
let jj;
const at = (name) => path.join(dir, name);
const put = async (name, bytes) => {
  await fs.promises.mkdir(path.dirname(at(name)), { recursive: true });
  await fs.promises.writeFile(at(name), bytes);
};
const change = (id) => jj.graph.getChange(id);
const current = () => jj.workingCopy.getCurrentChangeId();
const open = () => createJJ({ fs, dir, git, http: httpClient });

/** path -> mode, size and hash of every file in a commit. */
const treeOf = async (ref) => {
  const found = {};
  await git.walk({
    fs,
    dir,
    trees: [git.TREE({ ref })],
    map: async (name, [entry]) => {
      if ((await entry.type()) !== 'blob') return;
      const mode = (await entry.mode()).toString(8);
      found[name] = describeFile(mode, Buffer.from(await entry.content()));
    },
  });
  return found;
};

/** The same for what the change itself records, read without the library. */
const contentOf = async ({ fileSnapshot = {}, executables = [] }) => {
  const found = {};
  for (const [name, entry] of Object.entries(fileSnapshot)) {
    const [kind, value] = entry.startsWith('\0isomorphic-jj:')
      ? entry.slice(15).split(/:(.*)/s)
      : ['text', entry];
    const bytes =
      kind === 'stored'
        ? await fs.promises.readFile(
            at(`.jj/repo/store/files/${value.slice(0, 2)}/${value.slice(2, 64)}`)
          )
        : Buffer.from(value);
    const mode = kind === 'link' ? '120000' : executables.includes(name) ? '100755' : '100644';
    found[name] = describeFile(mode, bytes);
  }
  return found;
};

/** What is on disk. */
const diskOf = async (root = dir, prefix = '') => {
  const found = {};
  for (const name of await fs.promises.readdir(root)) {
    if (['.git', '.jj'].includes(name)) continue;
    const full = path.join(root, name);
    const stats = await fs.promises.lstat(full);
    if (stats.isDirectory()) Object.assign(found, await diskOf(full, `${prefix}${name}/`));
    else if (stats.isSymbolicLink()) {
      const target = Buffer.from(await fs.promises.readlink(full));
      found[prefix + name] = describeFile('120000', target);
    } else {
      const mode = stats.mode & 0o111 ? '100755' : '100644';
      found[prefix + name] = describeFile(mode, await fs.promises.readFile(full));
    }
  }
  return found;
};

/** Every commit has the content of its change, and the commits of its parents. */
const checkCommits = async () => {
  const commits = {};
  // What an undone operation created stays in the graph, hidden.
  for (const id of await jj.revset.evaluate('all()')) {
    const record = await change(id);
    const { commit } = await git.readCommit({ fs, dir, oid: record.commitId });
    const name = `${record.changeId.slice(0, 6)} ${record.description}`;
    expect({ [name]: await treeOf(record.commitId) }).toEqual({ [name]: await contentOf(record) });
    const parents = await Promise.all(
      record.parents.map(async (id) => (await change(id)).commitId)
    );
    expect({ [name]: commit.parent }).toEqual({ [name]: parents });
    commits[record.changeId] = record.commitId;
  }
  return commits;
};
const names = async (id) => Object.keys(await treeOf((await change(id)).commitId)).sort();
const head = () => git.resolveRef({ fs, dir, ref: 'HEAD' });
/** Differences that `git status` would show. */
const status = async () =>
  (await git.statusMatrix({ fs, dir })).filter(
    ([, inHead, onDisk, inIndex]) => inHead !== 1 || onDisk !== 1 || inIndex !== 1
  );

beforeEach(async () => {
  base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jj-commits-'));
  dir = path.join(base, 'repo');
  await fs.promises.mkdir(dir);
  jj = await open();
  await jj.git.init({ userName: 'Test', userEmail: 't@example.com' });
  await fs.promises.rm(at('.gitignore'), { force: true });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await fs.promises.rm(base, { recursive: true, force: true });
});

describe('issue #82 — a commit has the content of its change', () => {
  it('leaves out files that were deleted, moved or renamed', async () => {
    for (const name of ['gone.txt', 'removed.txt', 'old.txt', 'dir/a.txt', 'keep.txt']) {
      await put(name, name);
    }
    await jj.describe({ message: 'one' });
    const one = current();
    await jj.new();
    await fs.promises.rm(at('gone.txt'));
    await jj.remove({ path: 'removed.txt' });
    await jj.move({ from: 'old.txt', to: 'new.txt' });
    await fs.promises.rename(at('dir'), at('other'));
    await jj.describe({ message: 'two' });

    expect(await names(current())).toEqual(['keep.txt', 'new.txt', 'other/a.txt']);
    expect(await names(one)).toHaveLength(5);
    await checkCommits();
    expect(await head()).toBe((await change(current())).commitId);
    expect(await status()).toEqual([]);
  });

  it('puts a directory where a file was, and a file where a directory was', async () => {
    await put('a', 'file');
    await put('b/c.txt', 'in a directory');
    await jj.describe({ message: 'one' });
    await jj.new();
    await fs.promises.rm(at('a'));
    await fs.promises.rm(at('b'), { recursive: true });
    await put('a/x.txt', 'in a directory');
    await put('b', 'file');
    await jj.describe({ message: 'two' });
    expect(await names(current())).toEqual(['a/x.txt', 'b']);
    await checkCommits();
  });

  it('writes the exact bytes of every kind of file', async () => {
    await put('text.txt', 'plain\n');
    await put('empty.txt', '');
    await put('crlf.txt', 'a\r\nb\r\n');
    await put('bom.txt', '\ufeffa');
    await put('invalid.txt', Buffer.from([0x61, 0xff, 0xfe]));
    await put('nul.txt', '\0isomorphic-jj:unreadable');
    await put('big.txt', 'x'.repeat(MB + 1));
    await put('dir/deep/big.dat', crypto.randomBytes(MB + 1));
    await put('constructor', '__proto__');
    await jj.describe({ message: 'all kinds' });
    expect(await treeOf((await change(current())).commitId)).toEqual(await diskOf());
    await checkCommits();
  });

  itWithModes('keeps the executable bit and links of each change apart', async () => {
    await put('tool.sh', '#!/bin/sh\n');
    await fs.promises.symlink('tool.sh', at('link'));
    await jj.describe({ message: 'not executable' });
    const one = current();
    await jj.new();
    await fs.promises.chmod(at('tool.sh'), 0o755);
    await fs.promises.rm(at('link'));
    await fs.promises.symlink('elsewhere/tool.sh', at('link'));
    await put('elsewhere/tool.sh', '#!/bin/sh\n');
    await jj.describe({ message: 'executable' });
    const two = current();

    await jj.describe({ changeId: one, message: 'reworded' });
    const mode = async (id) => (await treeOf((await change(id)).commitId))['tool.sh'].slice(0, 6);
    expect([await mode(one), await mode(two)]).toEqual(['100644', '100755']);

    // Checking a change out does not change it.
    await jj.edit({ changeId: one });
    await jj.edit({ changeId: two });
    await jj.edit({ changeId: one });
    expect([await mode(one), await mode(two)]).toEqual(['100644', '100755']);
    await checkCommits();

    await jj.edit({ changeId: two });
    await jj.squash({ source: two, dest: one });
    expect(await mode(one)).toBe('100755');
    await checkCommits();
  });

  it('refuses to commit a file it cannot read, and names it', async () => {
    await put('ok.txt', 'ok');
    await jj.describe({ message: 'one' });
    const before = await change(current());
    await jj.new();
    const record = { ...before, fileSnapshot: { 'lost.txt': '\0isomorphic-jj:unreadable' } };
    await expect(jj.graph.updateChange(record)).rejects.toMatchObject({
      code: 'GIT_SYNC_FAILED',
      message: expect.stringContaining('lost.txt'),
      context: { files: ['lost.txt'] },
    });
    // Exporting says so again: the commit is not that of the change. (For the change that is
    // checked out it records what is on disk.)
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await jj.bookmark.set({ name: 'main', target: before.changeId });
    const { mismatched } = await jj.git.export();
    expect(mismatched).toMatchObject([{ changeId: before.changeId, files: ['lost.txt'] }]);
    expect(warn.mock.calls.join()).toContain('lost.txt');
  });
});

describe('issue #82 — changes that are not checked out', () => {
  let ids;

  /** Three changes, each with a file of its own and a line in a shared one. */
  beforeEach(async () => {
    ids = [];
    for (const name of ['one', 'two', 'three']) {
      if (ids.length > 0) await jj.new();
      await put(`${name}.txt`, name);
      await put('all.txt', `${ids.length} ${name}\n`);
      await jj.describe({ message: name });
      ids.push(current());
    }
    await jj.new({ message: 'working copy' });
    await put('all.txt', 'working copy only\n');
    await put('secret.txt', 'working copy only\n');
  });

  it('describe() commits the change and its descendants as they are', async () => {
    const before = await checkCommits();
    await jj.describe({ changeId: ids[0], message: 'renamed' });
    expect(await names(ids[0])).toEqual(['all.txt', 'one.txt']);
    const after = await checkCommits();
    for (const id of ids) expect(after[id]).not.toBe(before[id]);
    expect(await head()).toBe(after[current()]);
  });

  it.each([
    { name: 'squash()', run: () => jj.squash({ source: ids[1], dest: ids[0] }) },
    { name: 'rebase()', run: () => jj.rebase({ changeId: ids[2], newParent: ids[0] }) },
    { name: 'abandon()', run: () => jj.abandon({ changeId: ids[1] }) },
    { name: 'metaedit()', run: () => jj.metaedit({ changeId: ids[1], author: { name: 'X' } }) },
    { name: 'split()', run: () => jj.split({ changeId: ids[1] }) },
    { name: 'duplicate()', run: () => jj.duplicate({ changeId: ids[1] }) },
    { name: 'sign()', run: () => jj.sign({ changeId: ids[1] }) },
    {
      name: 'parallelize()',
      run: () => jj.parallelize({ changes: [ids[1], ids[2]], parent: ids[0] }),
    },
    { name: 'new({ insertBefore })', run: () => jj.new({ insertBefore: ids[1] }) },
    { name: 'edit()', run: () => jj.edit({ changeId: ids[0] }) },
    { name: 'backout()', run: () => jj.backout({ revision: ids[2] }) },
  ])('$name, and undo() and redo() of it', async ({ run }) => {
    await jj.snapshot();
    const before = await checkCommits();
    await run();
    const after = await checkCommits();
    for (const id of ids) {
      const isEmpty = (await change(id)).abandoned;
      if (!isEmpty) expect((await names(id)).includes('secret.txt')).toBe(false);
    }
    await jj.undo();
    expect(await checkCommits()).toMatchObject(before);
    await jj.redo();
    expect(await checkCommits()).toMatchObject(after);
  });

  it('follows an edited ancestor', async () => {
    await jj.snapshot();
    await jj.edit({ changeId: ids[0] });
    await fs.promises.rm(at('one.txt'));
    await put('added.bin', crypto.randomBytes(100));
    await jj.snapshot();
    await checkCommits();
    expect(await names(ids[2])).toEqual(['added.bin', 'all.txt', 'three.txt', 'two.txt']);
  });

  it('merges and conflicts', async () => {
    await jj.new({ parents: [ids[0]], message: 'side' });
    await put('all.txt', 'side\n');
    await put('side.bin', crypto.randomBytes(100));
    await jj.describe({ message: 'side' });
    const side = current();
    await checkCommits();
    await jj.edit({ changeId: ids[2] });
    const { conflicts } = await jj.merge({ source: side });
    expect(conflicts.map((conflict) => conflict.path)).toEqual(['all.txt']);
    await jj.describe({ message: 'merged' });
    expect(await names(ids[2])).toContain('side.bin');
    expect(await treeOf((await change(ids[2])).commitId)).toEqual(await diskOf());
    await checkCommits();
    await jj.conflicts.resolve({ conflictId: conflicts[0].conflictId, resolution: 'resolved\n' });
    await checkCommits();
    // A change with two parents.
    await jj.new({ parents: [ids[2], side], message: 'two parents' });
    await checkCommits();
    await jj.describe({ changeId: ids[0], message: 'the ancestor of both' });
    await checkCommits();
  });
});

describe('issue #82 — .gitignore, sparse patterns, the index', () => {
  it('leaves out ignored files by the rules of the change, and keeps tracked ones', async () => {
    await put('tracked.log', 'committed before the rule');
    await put('a.txt', 'a');
    await jj.describe({ message: 'one' });
    const one = current();
    await jj.new();
    await put('.gitignore', '*.log\nbuild/\n!keep.log\n');
    await put('sub/.gitignore', 'local.txt\n');
    await fs.promises.appendFile(at('.git/info/exclude'), '\nexcluded.txt\n');
    for (const name of ['new.log', 'keep.log', 'build/out.js', 'sub/local.txt', 'excluded.txt']) {
      await put(name, 'x');
    }
    await jj.describe({ message: 'two' });
    const two = current();
    const expected = ['.gitignore', 'a.txt', 'keep.log', 'sub/.gitignore', 'tracked.log'];
    expect(await names(two)).toEqual(expected);

    // Not by those on disk now, and not because another change was described.
    await jj.new();
    await fs.promises.rm(at('.gitignore'));
    await jj.describe({ changeId: one, message: 'reworded' });
    expect(await names(two)).toEqual(expected);
    await jj.describe({ changeId: two, message: 'reworded' });
    expect(await names(two)).toEqual(expected);
  });

  it('keeps files outside the sparse patterns in every commit', async () => {
    await put('README.md', 'read me');
    await put('src/a.js', 'a');
    await jj.describe({ message: 'one' });
    const one = current();
    const all = await names(one);
    await jj.new({ message: 'two' });
    await jj.sparse.set({ patterns: ['src/**'] });
    await put('src/a.js', 'b');
    await jj.status();
    await jj.describe({ message: 'two' });
    const two = current();
    expect(await names(two)).toEqual(all);
    await jj.new({ message: 'three' });
    await put('src/b.js', 'b');
    await jj.describe({ message: 'three' });
    expect(await names(current())).toEqual([...all, 'src/b.js']);

    await jj.describe({ changeId: one, message: 'reworded' });
    await jj.sparse.reset();
    await jj.describe({ changeId: two, message: 'reworded' });
    for (const id of [one, two]) expect(await names(id)).toEqual(all);
    await fs.promises.rm(at('README.md'));
    await jj.describe({ message: 'three, without README.md' });
    expect(await names(current())).toEqual(['src/a.js', 'src/b.js']);
  });

  it('commits nothing that is only staged, and leaves it staged', async () => {
    await put('a.txt', 'a');
    await put('.gitignore', '*.env\n');
    await jj.describe({ message: 'one' });
    await put('staged-only.txt', 'staged, then deleted');
    await put('forced.env', 'ignored, and added by force');
    await git.add({ fs, dir, filepath: ['staged-only.txt', 'forced.env'], force: true });
    await fs.promises.rm(at('staged-only.txt'));
    await jj.new();
    await put('a.txt', 'b');
    await jj.describe({ message: 'two' });

    expect(await names(current())).toEqual(['.gitignore', 'a.txt']);
    expect(await git.listFiles({ fs, dir })).toEqual([
      '.gitignore',
      'a.txt',
      'forced.env',
      'staged-only.txt',
    ]);
    // Everything that the change has shows as committed.
    expect((await status()).map(([name]) => name)).toEqual(['forced.env', 'staged-only.txt']);
  });

  it('a copy of a change without recorded files has the files of its commit', async () => {
    await put('a.txt', 'a');
    await jj.describe({ message: 'one' });
    const one = current();
    await jj.new();
    await put('b.txt', 'b');
    await jj.describe({ message: 'two' });
    // As in a repository of an older version.
    delete (await change(one)).fileSnapshot;
    delete (await change(one)).executables;
    (await change(one)).parents = [current()];
    (await change(current())).parents = [];
    const { changeIds } = await jj.duplicate({ changeId: one });
    expect(Object.keys(await treeOf((await change(changeIds[0])).commitId))).toEqual(['a.txt']);
  });

  it('describe() of the working copy by its ID records a deleted file, and fails clean', async () => {
    await put('a.txt', 'a');
    await put('b.txt', 'b');
    await jj.describe({ message: 'one' });
    await fs.promises.rm(at('b.txt'));
    await jj.describe({ changeId: current(), message: 'without b' });
    expect(await names(current())).toEqual(['a.txt']);

    const manual = await createJJ({ fs, dir, git, http: httpClient, autoSnapshot: false });
    await fs.promises.rm(at('a.txt'));
    await expect(manual.describe({ message: 'fails' })).rejects.toMatchObject({
      code: 'SNAPSHOT_FILE_FAILED',
    });
    const id = manual.workingCopy.getCurrentChangeId();
    expect((await manual.graph.getChange(id)).description).toBe('without b');
  });

  it('makes a missing index again', async () => {
    await put('a.txt', 'a');
    await put('dir/b.txt', 'b');
    await jj.describe({ message: 'one' });
    await jj.new();
    await fs.promises.rm(at('.git/index'));
    await put('c.txt', 'c');
    await jj.describe({ message: 'two' });
    expect(await git.listFiles({ fs, dir })).toEqual(['a.txt', 'c.txt', 'dir/b.txt']);
    expect(await status()).toEqual([]);
  });

  it('stops while the index is damaged, and goes on when it is deleted', async () => {
    await put('a.txt', 'a');
    await jj.describe({ message: 'one' });
    const head = await git.resolveRef({ fs, dir, ref: 'HEAD' });
    const index = await fs.promises.readFile(at('.git/index'));
    for (const bytes of ['not an index', index.subarray(0, 40), index.subarray(0, -1)]) {
      await fs.promises.writeFile(at('.git/index'), bytes);
      await put('a.txt', 'b');
      const damaged = { code: 'GIT_INDEX_DAMAGED' };
      await expect(jj.describe({ message: 'two' })).rejects.toMatchObject(damaged);
      await expect(jj.undo()).rejects.toMatchObject(damaged);
      expect(await git.resolveRef({ fs, dir, ref: 'HEAD' })).toBe(head);
    }
    await fs.promises.rm(at('.git/index'));
    await jj.describe({ message: 'two' });
    await checkCommits();
    expect(await status()).toEqual([]);
  });

  it('honors core.autocrlf, as Git does', async () => {
    await git.setConfig({ fs, dir, path: 'core.autocrlf', value: 'true' });
    await put('crlf.txt', 'a\r\nb\r\n');
    await put('binary.dat', 'a\r\n\0');
    await jj.describe({ message: 'one' });
    const tree = await treeOf((await change(current())).commitId);
    expect(tree['crlf.txt']).toBe(describeFile('100644', Buffer.from('a\nb\n')));
    expect(tree['binary.dat']).toBe(describeFile('100644', Buffer.from('a\r\n\0')));
  });
});

describe('issue #82 — commits from Git and from older versions', () => {
  const person = { name: 'Git', email: 'git@example.com' };

  it('git.import() keeps the commit, its history and its files', async () => {
    await put('lib/a.js', 'a');
    await put('data.bin', crypto.randomBytes(100));
    await git.add({ fs, dir, filepath: ['lib/a.js', 'data.bin'] });
    await git.commit({ fs, dir, message: 'first', author: person, ref: 'refs/heads/topic' });
    await put('lib/a.js', 'b');
    await git.add({ fs, dir, filepath: 'lib/a.js' });
    const tip = await git.commit({
      fs,
      dir,
      message: 'second',
      author: person,
      ref: 'refs/heads/topic',
    });
    const { files } = await treeOf(tip).then((tree) => ({ files: tree }));
    await jj.git.import();
    const topic = await jj.bookmarks.get('topic');
    expect((await change(topic)).commitId).toBe(tip);
    expect(await contentOf(await change(topic))).toEqual(files);
    await jj.git.export();
    expect(await git.resolveRef({ fs, dir, ref: 'refs/heads/topic' })).toBe(tip);

    await jj.new({ parents: [topic], message: 'on top' });
    await put('new.txt', 'n');
    await jj.describe({ message: 'on top' });
    expect(await names(current())).toEqual(['data.bin', 'lib/a.js', 'new.txt']);

    // Rewording it keeps its Git history.
    await jj.describe({ changeId: topic, message: 'reworded' });
    const log = await git.log({ fs, dir, ref: (await change(current())).commitId });
    expect(log.map((entry) => entry.commit.message.trim())).toEqual([
      'on top',
      'reworded',
      'first',
    ]);
  });

  /** Make the repository look as 1.15.0 leaves it: commit made from the index. */
  const makeOld = async (id, { omit = [], damage = [], add = {} }) => {
    const file = at('.jj/repo/store/graph.json');
    const graph = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    delete graph.snapshotFormat;
    const oids = [];
    for (const [name, bytes] of Object.entries(add)) {
      oids.push([name, await git.writeBlob({ fs, dir, blob: Buffer.from(bytes) })]);
    }
    for (const record of Object.values(graph.changes)) {
      for (const key of ['executables', 'gitTree', 'gitParents', 'legacySnapshot']) {
        delete record[key];
      }
      if (record.changeId !== id) continue;
      for (const name of omit) delete record.fileSnapshot[name];
      for (const name of damage) {
        const { blob } = await git.readBlob({ fs, dir, oid: record.commitId, filepath: name });
        record.fileSnapshot[name] = Buffer.from(blob).toString('utf8');
      }
      const { commit } = await git.readCommit({ fs, dir, oid: record.commitId });
      const { tree } = await git.readTree({ fs, dir, oid: commit.tree });
      for (const [name, oid] of oids) tree.push({ path: name, oid, mode: '100644', type: 'blob' });
      const oid = await git.writeTree({ fs, dir, tree });
      record.commitId = await git.writeCommit({ fs, dir, commit: { ...commit, tree: oid } });
    }
    await fs.promises.writeFile(file, JSON.stringify(graph));
    jj = await open();
    await jj.graph.load();
    await jj.workingCopy.load();
  };

  it.each(['stops before it makes the commit', 'runs without Git'])(
    'makes the commit, or names the files, when a describe() %s',
    async (how) => {
      await put('a.txt', 'a');
      await jj.describe({ message: 'one' });
      const one = current();
      await jj.bookmark.set({ name: 'feature', target: one });
      await put('new.txt', 'n');
      if (how === 'runs without Git') {
        await (await createJJ({ fs, dir })).describe({ message: 'two' });
      } else {
        // As after a kill: nothing more happens once it writes to .git.
        const stopped = new Promise((resolve) => {
          const promises = { ...fs.promises };
          for (const name of ['writeFile', 'mkdir', 'rename']) {
            promises[name] = (place, ...rest) => {
              if (!/[\\/]\.git[\\/]/.test(place)) return fs.promises[name](place, ...rest);
              resolve();
              return new Promise(() => {});
            };
          }
          createJJ({ fs: { ...fs, promises }, dir, git, http: httpClient }).then((other) =>
            other.describe({ message: 'two' })
          );
        });
        await stopped;
        const lost = jest.spyOn(console, 'warn').mockImplementation(() => {});
        fs.rmSync(path.join(dir, '.jj/repo/lock'), { recursive: true }); // of a dead process
        // Here that one is alive, and says so within a second. Not in the next test.
        while (!lost.mock.calls.some(([text]) => text.includes('took over the lock'))) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        lost.mockRestore();
      }
      jj = await open();
      await jj.status();
      expect(Object.keys((await change(one)).fileSnapshot)).toContain('new.txt');
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      if (how === 'runs without Git') {
        expect((await jj.git.export()).mismatched).toMatchObject([
          { changeId: one, files: ['new.txt'] },
        ]);
        await jj.describe({ message: 'two' });
      } else {
        // The export makes the commit itself (issue #214).
        expect(await jj.git.export()).not.toHaveProperty('mismatched');
      }
      expect(await names(one)).toEqual(['a.txt', 'new.txt']);
      expect(await jj.git.export()).not.toHaveProperty('mismatched');
      warn.mockRestore();
    }
  );

  it('names files that an old commit has and its change does not', async () => {
    await put('a.txt', 'a');
    await jj.describe({ message: 'one' });
    const one = current();
    await jj.new({ message: 'two' });
    await jj.bookmark.set({ name: 'feature', target: current() });
    await makeOld(one, { add: { 'deleted.txt': 'still here' } });

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await jj.git.export()).mismatched).toMatchObject([
      { changeId: one, files: ['deleted.txt'] },
    ]);
    expect(warn.mock.calls.join()).toContain('deleted.txt');
    await jj.describe({ changeId: one, message: 'one' });
    expect(await names(one)).toEqual(['a.txt']);
    warn.mockClear();
    expect(await jj.git.export()).not.toHaveProperty('mismatched');
    expect(warn).not.toHaveBeenCalled();
    await checkCommits();
  });

  it('names them also when only the checked-out branch has the commit (#120)', async () => {
    await put('a.txt', 'a');
    await jj.describe({ message: 'one' });
    const one = current();
    await jj.new({ message: 'two' });
    await makeOld(one, { add: { 'deleted.txt': 'still here' } });

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await jj.git.export()).mismatched).toMatchObject([
      { changeId: one, files: ['deleted.txt'] },
    ]);
    warn.mockRestore();
  });

  it('keeps files outside the sparse patterns that an old change left out', async () => {
    await put('README.md', 'read me');
    await put('src/a.js', 'a');
    await jj.describe({ message: 'one' });
    const one = current();
    const all = await names(one);
    await jj.sparse.set({ patterns: ['src/**'] });
    await makeOld(one, { omit: ['README.md'] });
    await put('src/a.js', 'b');
    await jj.describe({ message: 'one' });
    expect(await names(one)).toEqual(all);
    await jj.new({ message: 'two' });
    await put('src/a.js', 'c');
    await jj.describe({ message: 'two' });
    expect(await names(current())).toEqual(all);
  });

  it('leaves out names that Git refuses, and says so', async () => {
    await put('a.txt', 'a');
    await jj.describe({ message: 'one' });
    const one = current();
    await jj.new({ message: 'two' });
    const file = at('.jj/repo/store/graph.json');
    const graph = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    Object.assign(graph.changes[one].fileSnapshot, {
      '.git/hooks/x': 'x',
      'git~1': 'x',
      '../up': 'x',
      '/b:c.txt': 'b',
    });
    await fs.promises.writeFile(file, JSON.stringify(graph));
    jj = await open();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await jj.describe({ changeId: one, message: 'reworded' });
    expect(await names(one)).toEqual(['a.txt', 'b:c.txt']);
    expect(warn.mock.calls.join()).toContain('.git/hooks/x, git~1, ../up');
  });

  it('takes from the old commit what the old change lacks, and says so', async () => {
    const binary = Buffer.concat([Buffer.from([0xff, 0xfe]), crypto.randomBytes(200)]);
    await put('a.txt', 'a');
    await put('image.png', binary);
    await put('big.dat', Buffer.alloc(MB + 1, 'x'));
    await jj.describe({ message: 'one' });
    const one = current();
    const all = await treeOf((await change(one)).commitId);
    await jj.new({ message: 'two' });
    await makeOld(one, {
      omit: ['big.dat'],
      damage: ['image.png'],
      add: { 'deleted.txt': 'still here' },
    });

    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await jj.describe({ changeId: one, message: 'reworded' });
    // image.png is certainly right, deleted.txt certainly wrong. big.dat may have
    // been deleted, or only left out for its size.
    expect(await treeOf((await change(one)).commitId)).toEqual(all);
    expect(warn.mock.calls.flat().filter((text) => text.includes('may not have'))).toEqual([
      expect.stringContaining('content of big.dat:'),
    ]);
    await jj.bookmark.set({ name: 'feature', target: one });
    expect((await jj.git.export()).mismatched).toMatchObject([{ files: ['big.dat'] }]);

    // Once the change is checked out and recorded again, it is certain.
    await jj.edit({ changeId: one });
    await jj.describe({ message: 'recorded again' });
    expect(await jj.git.export()).not.toHaveProperty('mismatched');
    await checkCommits();
  });
});

/** Small deterministic generator, so that a failing seed can be run again. */
const random = (seed) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

describe('issue #82 — random operations', () => {
  const [from, count, steps] = (process.env.JJ_SEEDS || '1,4,18').split(',').map(Number);

  it.each(Array.from({ length: count }, (_, i) => ({ seed: from + i })))(
    'every commit keeps the content of its change, seed $seed',
    async ({ seed }) => {
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      const next = random(seed);
      const pick = (list) => list[Math.floor(next() * list.length)];
      const files = ['a.txt', 'b.txt', 'dir/c.txt', 'dir/d.bin', 'e.sh', 'f'];
      const data = () =>
        pick([
          () => '',
          () => Array.from({ length: 4 }, () => pick(['x', 'y', 'z'])).join('\n'),
          () => Buffer.from([255, 0, Math.floor(next() * 256)]),
          () => 'long line\n'.repeat(200),
        ])();
      const live = () =>
        jj.graph
          .getAll()
          .filter((record) => !record.abandoned)
          .map((record) => record.changeId);
      const clear = async (name) => {
        await fs.promises.rm(at(name), { force: true, recursive: true });
      };
      const actions = {
        write: async () => put(pick(files), data()),
        writeByApi: async () => jj.write({ path: pick(files), data: data() }),
        delete: async () => clear(pick(files)),
        link: async () => {
          if (windows) return;
          await clear('f');
          await fs.promises.symlink(pick(['a.txt', 'b.txt']), at('f'));
        },
        chmod: async () => fs.promises.chmod(at('e.sh'), pick([0o644, 0o755])),
        move: async () => jj.move({ from: pick(files), to: pick(files) }),
        snapshot: async () => jj.snapshot(),
        describe: async () => {
          await jj.describe({ message: `m${Math.floor(next() * 1000)}` });
          expect(await treeOf((await change(current())).commitId)).toEqual(await diskOf());
        },
        describeOther: async () =>
          jj.describe({ changeId: pick(live()), message: `r${Math.floor(next() * 1000)}` }),
        new: async () => jj.new(),
        branch: async () => jj.new({ parents: [pick(live())] }),
        edit: async () => jj.edit({ changeId: pick(live()) }),
        squash: async () => jj.squash(),
        squashOther: async () => jj.squash({ source: pick(live()), dest: pick(live()) }),
        rebase: async () => {
          const id = pick(live());
          const onto = live().filter(
            (other) => other !== id && !jj.graph.getAncestors(other).includes(id)
          );
          if (onto.length > 0) await jj.rebase({ changeId: id, newParent: pick(onto) });
        },
        abandon: async () => {
          const others = live().filter((id) => id !== current());
          if (others.length > 1) await jj.abandon({ changeId: pick(others) });
        },
        absorb: async () => jj.absorb(),
        merge: async () => jj.merge({ source: pick(live()) }),
        split: async () => jj.split({ changeId: pick(live()) }),
        undo: async () => jj.undo(),
        redo: async () => jj.redo(),
      };
      const trail = [];
      for (let step = 0; step < steps; step++) {
        const name = pick(Object.keys(actions));
        try {
          await actions[name]();
          trail.push(name);
        } catch (error) {
          // Not every operation is possible in every state.
          if (error.name !== 'JJError' && !['ENOENT', 'ELOOP'].includes(error.code)) {
            throw new Error(`${trail.join(' ')} ${name}: ${error.message}`, { cause: error });
          }
          if (error.code === 'GIT_SYNC_FAILED') throw error;
          trail.push(`(${name})`);
        }
        try {
          await checkCommits();
          // The branch is at the present commit of a change.
          const commits = jj.graph.getAll().map((record) => record.commitId);
          if (commits.some((id) => id !== NO_COMMIT)) expect(commits).toContain(await head());
        } catch (error) {
          error.message = `${trail.join(' ')}\n${error.message}`;
          throw error;
        }
      }
    }
  );
});

/** Bare repositories in `root`, served over HTTP by Git itself. */
const serve = async (root) => {
  const server = http.createServer((request, response) => {
    const [pathInfo, query = ''] = request.url.split('?');
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const cgi = spawn('git', ['http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: pathInfo,
          QUERY_STRING: query,
          REQUEST_METHOD: request.method,
          CONTENT_TYPE: request.headers['content-type'] || '',
          CONTENT_LENGTH: String(body.length),
        },
      });
      const output = [];
      cgi.stdout.on('data', (chunk) => output.push(chunk));
      cgi.on('close', () => {
        const all = Buffer.concat(output);
        const split = all.indexOf('\r\n\r\n');
        for (const line of all.subarray(0, split).toString().split('\r\n')) {
          const [name, value] = line.split(/: (.*)/s);
          if (name === 'Status') response.statusCode = parseInt(value, 10);
          else if (name) response.setHeader(name, value);
        }
        response.end(all.subarray(split + 4));
      });
      cgi.stdin.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
};

describe('issue #82 — what git.push() sends', () => {
  it('is the content of the changes, seen from the remote', async () => {
    const bare = path.join(base, 'remote.git');
    const sh = (...args) => execFileSync('git', args, { cwd: bare, stdio: 'pipe' });
    await fs.promises.mkdir(bare);
    sh('init', '--bare', '.');
    sh('config', 'http.receivepack', 'true');
    const server = await serve(base);
    try {
      await put('gone.txt', 'deleted later');
      await put('a.txt', 'one\n');
      await put('bin/data', crypto.randomBytes(3000));
      if (!windows) {
        await put('run.sh', '#!/bin/sh\n');
        await fs.promises.chmod(at('run.sh'), 0o755);
        await fs.promises.symlink('a.txt', at('link'));
      }
      await jj.describe({ message: 'one' });
      const one = current();
      await jj.new();
      await jj.remove({ path: 'gone.txt' });
      await put('a.txt', 'two\n');
      await jj.describe({ message: 'two' });
      const two = current();
      await jj.new({ message: 'not pushed' });
      await put('a.txt', 'working copy only\n');
      await jj.describe({ changeId: one, message: 'reworded' });
      await jj.bookmark.set({ name: 'feature', target: two });
      const { port } = server.address();
      await jj.git.remote.add({ name: 'origin', url: `http://127.0.0.1:${port}/remote.git` });
      await jj.git.export();
      const result = await jj.git.push({ remote: 'origin', refs: ['feature'] });
      expect(result.rejectedRefs).toEqual([]);
      expect(result).not.toHaveProperty('mismatched');

      sh('fsck', '--strict');
      const log = sh('log', '--format=%H %s', 'feature').toString().trim().split('\n');
      expect(log.slice(0, 2).map((line) => line.slice(41))).toEqual(['two', 'reworded']);
      for (const [i, id] of [two, one].entries()) {
        const pushed = {};
        const lines = sh('ls-tree', '-r', '-z', log[i].slice(0, 40)).toString().split('\0');
        for (const line of lines.filter(Boolean)) {
          const [, mode, oid, name] = line.match(/^(\d+) blob (\w+)\t(.*)$/s);
          pushed[name] = describeFile(mode, sh('cat-file', 'blob', oid));
        }
        expect(pushed).toEqual(await contentOf(await change(id)));
      }
      expect(await names(two)).not.toContain('gone.txt');
      expect((await change(two)).commitId).not.toBe(NO_COMMIT);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
