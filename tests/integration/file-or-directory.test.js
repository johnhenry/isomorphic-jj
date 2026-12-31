/**
 * One change makes a file out of a directory, and another one works in the directory. No
 * command may give a change both: Git has no such commits, and neither has a disk
 * (issue #127).
 */

import { jest } from '@jest/globals';
import fs from 'fs';
import http from 'isomorphic-git/http/node';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const user = { userName: 'T', userEmail: 't@example.com' };

let dir;
let jj;
let warn;

const at = (name) => path.join(dir, name);
const open = (options) => createJJ({ fs, dir, git, http, ...options });
const checkedOut = () => jj.workingCopy.getCurrentChangeId();
const live = () => jj.graph.getAll().filter((change) => !change.abandoned);
/** Take away what is at a name, and put a file, a link or nothing there. */
const put = (name, data, isLink = false) => {
  for (let end = name.indexOf('/'); end > 0; end = name.indexOf('/', end + 1)) {
    const parent = at(name.slice(0, end));
    if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory() === false) {
      fs.unlinkSync(parent);
    }
  }
  fs.rmSync(at(name), { recursive: true, force: true });
  if (data === undefined) return;
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  if (isLink) fs.symlinkSync(data, at(name));
  else fs.writeFileSync(at(name), data);
};
const onDisk = (from = '') => {
  const found = {};
  for (const entry of fs.readdirSync(at(from), { withFileTypes: true })) {
    const name = from ? `${from}/${entry.name}` : entry.name;
    if (name.startsWith('.')) continue;
    if (entry.isDirectory()) Object.assign(found, onDisk(name));
    // A link to nothing is not recorded.
    else if (!fs.existsSync(at(name))) continue;
    else if (entry.isSymbolicLink()) found[name] = `-> ${fs.readlinkSync(at(name))}`;
    else found[name] = fs.readFileSync(at(name), 'utf8');
  }
  return found;
};
const filesOf = async (changeId) => {
  const { fileSnapshot } = await jj.graph.getChange(changeId);
  return Object.fromEntries(Object.entries(fileSnapshot).filter(([name]) => !name.startsWith('.')));
};
const hasBoth = (files) =>
  Object.keys(files).filter((a) => Object.keys(files).some((b) => b.startsWith(`${a}/`)));
const state = (ids) =>
  JSON.stringify(
    live()
      .filter((change) => !ids || ids.includes(change.changeId))
      .map((change) => [
        change.changeId,
        Object.entries(change.fileSnapshot).sort(),
        change.parents,
      ])
      .sort()
  );
/** Every change has one shape for each name, and a Git commit with exactly its files. */
const expectSound = async (label) => {
  for (const change of live()) {
    const names = Object.keys(change.fileSnapshot).sort();
    expect({ label, both: hasBoth(change.fileSnapshot) }).toEqual({ label, both: [] });
    const inGit = await git.listFiles({ fs, dir, ref: change.commitId });
    expect({ label, names: inGit.sort() }).toEqual({ label, names });
  }
};
/** A change on top of others, with these files at `d`. */
const make = async (parents, files) => {
  if (parents) await jj.new({ parents });
  put('d');
  for (const [name, data] of Object.entries(files)) put(name, data);
  await jj.describe({ message: Object.keys(files).join() });
  return checkedOut();
};

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-shape-')));
  jj = await open();
  await jj.git.init(user);
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

const shapes = [
  ['a directory that becomes a file', { 'd/f': '1\n' }, { 'd/f': '2\n' }, { d: 'file\n' }],
  ['a file that becomes a directory', { d: '1\n' }, { d: '2\n' }, { 'd/e/f': 'file\n' }],
];

describe.each(shapes)('%s', (_, first, edited, other) => {
  /** `first` in base, `edited` and `other` each on top of it. */
  let base, edit, turn;

  beforeEach(async () => {
    base = await make(null, first);
    edit = await make([base], edited);
    turn = await make([base], other);
  });

  const commands = {
    'rebase the edit': [() => jj.rebase({ changeId: edit, newParent: turn }), () => edit],
    'rebase the other shape': [() => jj.rebase({ changeId: turn, newParent: edit }), () => turn],
    'squash the other shape below the edit': [
      () => jj.squash({ source: turn, dest: base }),
      () => edit,
    ],
    'squash the edit into the other shape': [
      () => jj.squash({ source: edit, dest: turn }),
      () => turn,
    ],
    'squash the other shape into the edit': [
      () => jj.squash({ source: turn, dest: edit }),
      () => edit,
    ],
  };

  test.each(Object.keys(commands))('%s: a conflict, one side is kept', async (name) => {
    const [run, target] = commands[name];
    const kept = await filesOf(target());
    const before = state([base, edit, turn]);
    const disk = onDisk();
    const operations = (await jj.operations.list()).length;

    const { conflicts } = await run();

    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ type: 'path', path: 'd', changes: [target()] });
    expect(conflicts[0].message).toMatch(/a directory in change .* a file in|a file in .* a dir/);
    expect(conflicts[0].files.left).toEqual(kept);
    expect(await jj.conflicts.list()).toEqual(conflicts);
    expect(await filesOf(target())).toEqual(kept);
    expect(onDisk()).toEqual(await filesOf(checkedOut()));
    await expectSound(name);

    const after = state();
    const diskAfter = onDisk();
    for (let left = (await jj.operations.list()).length; left > operations; left--) await jj.undo();
    expect(state([base, edit, turn])).toBe(before);
    expect(onDisk()).toEqual(disk);
    expect(await jj.conflicts.list()).toEqual([]);
    await jj.redo();
    expect(state()).toBe(after);
    expect(onDisk()).toEqual(diskAfter);
    expect(await jj.conflicts.list()).toHaveLength(1);
    await expectSound(name);
  });

  test.each(Object.keys(commands))('%s: conflicts.resolve()', async (name) => {
    const [run, target] = commands[name];
    await run();
    const [{ conflictId, files }] = await jj.conflicts.list();
    await jj.edit({ changeId: target() });
    const kept = onDisk();

    await expect(jj.conflicts.markers({ conflictId })).rejects.toMatchObject({
      code: 'INVALID_CONFLICT_TYPE',
    });
    await expect(jj.conflicts.resolve({ conflictId, strategy: 'union' })).rejects.toMatchObject({
      code: 'INVALID_STRATEGY',
    });
    await jj.conflicts.resolve({ conflictId, strategy: 'theirs' });
    expect(await filesOf(target())).toEqual(files.right);
    expect(onDisk()).toEqual(files.right);
    expect(await jj.conflicts.list()).toEqual([]);
    await expectSound(name);

    await jj.undo();
    expect(onDisk()).toEqual(kept);
    await jj.conflicts.resolve({ conflictId, strategy: 'ours' });
    expect(onDisk()).toEqual(kept);
    expect(await jj.conflicts.list()).toEqual([]);
    await expectSound(name);
  });

  test.each(['describe', 'commit', 'snapshot', 'status', 'new'])(
    'edit the change below to the other shape, then %s()',
    async (method) => {
      await jj.edit({ changeId: base });
      put('d');
      for (const [name, data] of Object.entries(other)) put(name, data);

      await jj[method](['describe', 'commit'].includes(method) ? { message: 'x' } : undefined);

      expect(await filesOf(base)).toEqual(other);
      expect(await filesOf(edit)).toEqual(edited);
      expect(await jj.conflicts.list()).toMatchObject([
        { type: 'path', path: 'd', changes: [edit] },
      ]);
      expect(warn.mock.calls.join('\n')).toMatch(/keeps its own.*conflicts\.list\(\)/);
      await expectSound(method);
    }
  );

  test('merge() reports a conflict and leaves the files on disk', async () => {
    const preview = await jj.merge({ source: edit, dryRun: true });
    expect(preview.conflicts).toMatchObject([{ type: 'path', path: 'd' }]);
    const { conflicts } = await jj.merge({ source: edit });
    expect(conflicts).toMatchObject([{ type: 'path', path: 'd' }]);
    expect(onDisk()).toEqual(other);
    await jj.conflicts.resolve({ conflictId: conflicts[0].conflictId, strategy: 'theirs' });
    expect(onDisk()).toEqual(edited);
    await expectSound('merge');
  });

  test('merge() of the other shape alone is no conflict', async () => {
    await jj.new({ parents: [base] });
    const { conflicts } = await jj.merge({ source: turn });
    expect(conflicts).toEqual([]);
    expect(onDisk()).toEqual(other);
    await jj.describe({ message: 'merged' });
    await expectSound('merge');
  });

  test.each([
    ['edit', () => jj.edit({ changeId: base })],
    ['new', () => jj.new({ parents: [base] })],
    ['restore', () => jj.restore({ from: base })],
    ['abandon', () => jj.abandon()],
  ])('%s() when the other shape is on disk only', async (_name, run) => {
    await jj.new({ parents: [base] });
    put('d');
    for (const [name, data] of Object.entries(other)) put(name, data);
    await run();
    expect(onDisk()).toEqual(first);
    await jj.undo();
    expect(onDisk()).toEqual(other);
    await jj.describe({ message: 'x' });
    await expectSound('on disk');
  });
});

// The files of another Git repository are not recorded.
test.each([
  ['merge', (changeId) => jj.merge({ source: changeId })],
  ['restore', (changeId) => jj.restore({ from: changeId })],
])('%s() changes nothing when an unrecorded file is in the way', async (_name, run) => {
  const base = await make(null, { k: 'k\n' });
  const file = await make([base], { k: 'k2\n', d: 'file\n' });
  await jj.new({ parents: [base] });
  put('d/.git/config', 'mine\n');
  const before = state();
  await expect(run(file)).rejects.toMatchObject({
    code: 'FILE_RESTORE_FAILED',
    message: expect.stringMatching(/d\/\.git\/config is in its place.*Nothing was changed/),
  });
  expect(state()).toBe(before);
  expect(onDisk()).toEqual({ k: 'k\n', 'd/.git/config': 'mine\n' });
});

test.each([
  ['a file', 'f', 'f'],
  ['a directory', 'f', 'f/mine'],
  ['a file for a directory', 'f/x', 'f'],
])('undo() brings back %s that redo() replaced', async (_, name, mine) => {
  await jj.write({ path: 'a', data: 'a\n' });
  put(name, 'recorded\n');
  await jj.describe({ message: 'one' });
  await jj.undo();
  put('f');
  put(mine, 'mine\n');
  const disk = onDisk();
  expect(disk[mine]).toBe('mine\n');
  await jj.redo();
  const redone = onDisk();
  await jj.undo();
  expect(onDisk()).toEqual(disk);
  await jj.redo();
  expect(onDisk()).toEqual(redone);
});

test('files that nothing tracks come back with undo() after a file took their directory', async () => {
  const file = await make(null, { d: 'file\n' });
  await make([file], { 'd/f': '1\n' });
  put('d/mine', 'mine\n');
  await jj.edit({ changeId: file });
  expect(onDisk()).toEqual({ d: 'file\n' });
  await jj.undo();
  expect(onDisk()).toEqual({ 'd/f': '1\n', 'd/mine': 'mine\n' });
});

test('a directory outside the sparse patterns', async () => {
  const base = await make(null, { 'src/a': '1\n', 'd/f': '1\n' });
  const turn = await make([base], { d: 'file\n' });
  await jj.new({ parents: [base] });
  await jj.sparse.set({ patterns: ['src/**'] });
  await jj.write({ path: 'src/a', data: '2\n' });
  await jj.describe({ message: 'sparse' });
  const sparse = checkedOut();

  await jj.rebase({ changeId: sparse, newParent: turn });
  // The change has d/f from its parent, and did not touch it, so it takes what is there now.
  expect(warn).not.toHaveBeenCalled();
  const { commitId } = await jj.graph.getChange(sparse);
  const files = await git.listFiles({ fs, dir, ref: commitId });
  expect(files).toContain('d');
  expect(files).toContain('src/a');
  await jj.undo();
  const again = await jj.graph.getChange(sparse);
  expect(await git.listFiles({ fs, dir, ref: again.commitId })).toContain('d/f');
});

describe('a repository in which a change has both', () => {
  let change;
  const graphFile = () => at('.jj/repo/store/graph.json');

  // As squash() and rebase() of 1.15.0 could leave it.
  beforeEach(async () => {
    change = await make(null, { 'd/f': '1\n' });
    await jj.describe({ message: 'later' });
    await jj.new();
    const graph = JSON.parse(fs.readFileSync(graphFile(), 'utf8'));
    graph.changes[change].fileSnapshot.d = 'file\n';
    fs.writeFileSync(graphFile(), JSON.stringify(graph));
    jj = await open();
  });

  test('opens, and says what it kept', async () => {
    await jj.status();
    expect(await filesOf(change)).toEqual({ 'd/f': '1\n' });
    const [conflict, ...more] = await jj.conflicts.list();
    expect(more).toEqual([]);
    expect(conflict).toMatchObject({ path: 'd', files: { right: { d: 'file\n' } } });
    expect(warn.mock.calls.join()).toMatch(/both as a file and as a directory/);

    // The same after opening it again.
    jj = await open();
    await jj.status();
    expect(await jj.conflicts.list()).toHaveLength(1);
    await jj.conflicts.resolve({ conflictId: conflict.conflictId, strategy: 'theirs' });
    expect(await filesOf(change)).toEqual({ d: 'file\n' });
    await expectSound('resolve');
  });

  test('"ours" is the directory when the file is on disk', async () => {
    await jj.edit({ changeId: change });
    put('d', 'file\n');
    await jj.describe({ message: 'on disk' });
    expect(await filesOf(change)).toEqual({ d: 'file\n' });
    // That is one of the sides, so nothing is open.
    expect(await jj.conflicts.list()).toEqual([]);
    await jj.conflicts.resolveAll({ strategy: 'ours' });
    expect(onDisk()).toEqual({ d: 'file\n' });
    const [{ conflictId }] = await jj.conflicts.list({ includeResolved: true });
    await jj.conflicts.resolve({ conflictId, strategy: 'ours' });
    expect(await filesOf(change)).toEqual({ 'd/f': '1\n' });
    expect(onDisk()).toEqual({ 'd/f': '1\n' });
    await expectSound('resolve');
    await jj.undo();
    expect(onDisk()).toEqual({ d: 'file\n' });
  });

  test('"ours" keeps what was edited in the directory since', async () => {
    await jj.edit({ changeId: change });
    put('d/f', 'later\n');
    const [{ conflictId }] = await jj.conflicts.list();
    await jj.conflicts.resolve({ conflictId, strategy: 'ours' });
    expect(await filesOf(change)).toEqual({ 'd/f': 'later\n' });
  });

  test('"theirs" names what it leaves out', async () => {
    const [{ conflictId }] = await jj.conflicts.list();
    const file = at('.jj/repo/conflicts/conflicts.json');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    const [conflict] = Object.values(stored.conflicts);
    conflict.files.right = { 'd/ok': 'ok\n', 'd/.git/config': 'x\n' };
    fs.writeFileSync(file, JSON.stringify(stored));
    jj = await open();
    await jj.conflicts.resolve({ conflictId, strategy: 'theirs' });
    expect(warn.mock.calls.join()).toMatch('not files of the working copy: d/.git/config');
    expect(await filesOf(change)).toEqual({ 'd/ok': 'ok\n' });
  });

  test.each([
    ['undo', () => jj.undo()],
    [
      'operations.restore',
      async () => jj.operations.restore({ operation: (await jj.operations.list())[1].id }),
    ],
    ['describe', () => jj.describe({ message: 'x' })],
    ['edit', () => jj.edit({ changeId: change })],
  ])('%s() works, and later commands too', async (_name, run) => {
    await run();
    await expectSound('first');
    await jj.undo();
    await expectSound('undo');
    await jj.redo();
    jj = await open();
    await jj.edit({ changeId: change });
    put('d/g', 'new\n');
    await jj.commit({ message: 'after' });
    await expectSound('commit');
  });
});

describe('names that are a file, a link and a directory by turns', () => {
  const canLink = (() => {
    const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-link-'));
    try {
      fs.symlinkSync('file', path.join(probe, 'link'));
      return true;
    } catch {
      return false; // Windows, without the right to
    } finally {
      fs.rmSync(probe, { recursive: true, force: true });
    }
  })();
  const NAMES = ['d', 'd/f', 'd/f/g', 'd/h', 'e', 'e/x'];
  const refusals =
    /^(CANNOT_UNDO|NOTHING_TO_UNDO|NOTHING_TO_REDO|INVALID_ARGUMENTS?|INVALID_OPERATION|MERGE_ERROR|FILE_RESTORE_FAILED|MERGE_FILE_READ_FAILED|CHANGE_NOT_FOUND|INVALID_PATH|INVALID_CHANGE_ID)$/;
  const first = Number(process.env.SHAPE_SEED || 1);
  const seeds = Array.from({ length: Number(process.env.SHAPE_RUNS || 6) }, (_, i) => first + i);

  test.each(seeds)(
    'every command, seed %i',
    async (seed) => {
      let s = seed * 7919;
      const random = () => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = (list) => list[Math.floor(random() * list.length)];
      const any = () => pick(live()).changeId;
      let count = 0;
      const work = () => {
        for (let i = 0; i < 2; i++) {
          const name = pick(NAMES);
          const kind = random();
          if (kind < 0.15) put(name);
          else if (kind < 0.3 && canLink) {
            put(name, `${'../'.repeat(name.split('/').length - 1)}k`, true);
          } else put(name, `1\n2\n${count++}\n4\n5\n`);
        }
      };
      const commands = {
        rebase: () => jj.rebase({ changeId: any(), newParent: any() }),
        squash: () => jj.squash({ source: any(), dest: any() }),
        squashInto: () => jj.squash(),
        merge: () => jj.merge({ source: any() }),
        new: () => jj.new({ parents: [any()] }),
        newMerge: () => jj.new({ parents: [any(), any()] }),
        absorb: () => jj.absorb(),
        abandon: () => jj.abandon({ changeId: any() }),
        backout: () => jj.backout({ revision: any() }),
        restore: () => jj.restore({ from: any() }),
        edit: () => jj.edit({ changeId: any() }),
        describe: () => jj.describe({ message: `m${count++}` }),
        commit: () => jj.commit({ message: `m${count++}` }),
        resolve: () => jj.conflicts.resolveAll({ strategy: pick(['ours', 'theirs']) }),
      };

      put('k', 'k\n');
      const made = [];
      for (let i = 0; i < 4; i++) {
        if (i > 0) await jj.new({ parents: [pick(made)] });
        work();
        await jj.describe({ message: `c${i}` });
        made.push(checkedOut());
      }
      const done = [];
      for (let step = 0; step < 12; step++) {
        if (random() < 0.4) {
          await jj.edit({ changeId: any() });
          work();
        }
        const name = pick(Object.keys(commands));
        done.push(name);
        const label = `seed ${seed}: ${done.join()}`;
        try {
          await commands[name]();
        } catch (error) {
          if (!refusals.test(error.code)) throw new Error(`${label}: ${error.stack}`);
        }
        await expectSound(label);
        await jj.describe({ message: `after ${name}` });
        await expectSound(label);
        const [graph, disk] = [state(), onDisk()];
        expect({ label, disk }).toEqual({
          label,
          disk: Object.fromEntries(
            Object.entries(await filesOf(checkedOut())).map(([file, entry]) => [
              file,
              entry.startsWith('\0') ? disk[file] : entry,
            ])
          ),
        });
        await jj.undo();
        await expectSound(`${label}, undo`);
        await jj.redo();
        expect({ label, graph: state(), disk: onDisk() }).toEqual({ label, graph, disk });
        if (random() < 0.2) {
          jj = await open();
          await jj.status();
        }
      }
    },
    120000
  );
});
