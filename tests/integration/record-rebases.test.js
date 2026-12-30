/**
 * Every command that records an edit in a change with changes above it carries the
 * edit up to them, as snapshot() does (issue #93).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let a;
let b;
let c;
const change = (id) => jj.graph.getChange(id);
const files = async (id) => (await change(id)).fileSnapshot;

const build = async () => {
  await jj.write({ path: 'f', data: '1\n2\n3\n' });
  await jj.write({ path: 'gone', data: 'x' });
  a = (await jj.describe({ message: 'a' })).changeId;
  await jj.new();
  await jj.write({ path: 'g', data: 'g' });
  b = (await jj.describe({ message: 'b' })).changeId;
  await jj.new();
  await jj.write({ path: 'f', data: '1\n2\nthree\n' });
  c = (await jj.describe({ message: 'c' })).changeId;
  await jj.edit({ changeId: a });
};
const editA = async () => {
  await jj.write({ path: 'f', data: 'one\n2\n3\n' });
  await jj.remove({ path: 'gone' });
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebases-'));
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await build();
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('an edit in an older change', () => {
  it.each([
    ['describe()', () => jj.describe({ message: 'a' })],
    ['commit()', () => jj.commit({ message: 'a' })],
    ['new()', () => jj.new()],
    ['snapshot()', () => jj.snapshot()],
  ])('%s carries it to the changes above', async (_, record) => {
    const { '.gitignore': ignore } = await files(a);
    const before = { b: await files(b), c: await files(c) };
    await editA();
    await record();
    expect(await files(a)).toEqual({ '.gitignore': ignore, f: 'one\n2\n3\n' });
    const inB = { '.gitignore': ignore, f: 'one\n2\n3\n', g: 'g' };
    expect(await files(b)).toEqual(inB);
    expect(await files(c)).toEqual({ ...inB, f: 'one\n2\nthree\n' });

    // Their Git commits hold the same files, on top of each other.
    for (const [id, parent] of [
      [b, a],
      [c, b],
    ]) {
      const { commitId } = await change(id);
      const { commit } = await git.readCommit({ fs, dir, oid: commitId });
      expect(commit.parent).toEqual([(await change(parent)).commitId]);
      const { blob } = await git.readBlob({ fs, dir, oid: commitId, filepath: 'f' });
      expect(Buffer.from(blob).toString()).toBe((await files(id)).f);
      expect(await git.listFiles({ fs, dir, ref: commitId })).not.toContain('gone');
    }

    // One undo() takes it back everywhere.
    const after = { b: await files(b), c: await files(c) };
    if (_ === 'commit()') await jj.undo();
    await jj.undo();
    expect({ b: await files(b), c: await files(c) }).toEqual(before);
    await jj.redo();
    if (_ === 'commit()') await jj.redo();
    expect({ b: await files(b), c: await files(c) }).toEqual(after);
  });

  it('a new message alone leaves the files of the changes above alone', async () => {
    const before = [await files(b), await files(c)];
    await jj.describe({ message: 'another' });
    await jj.describe({ changeId: b, message: 'another' });
    expect([await files(b), await files(c)]).toEqual(before);
  });
});

// What each commit does, as people see it who get the branch.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const diffs = async (ids) => {
  const result = {};
  for (const [name, id] of Object.entries(ids)) {
    const { commitId } = await change(id);
    const args = ['log', '-p', '-1', '-m', '--first-parent', '--format=', '-U0', commitId];
    const out = execFileSync('git', args, { cwd: dir, env }).toString();
    result[name] = out.split('\n').filter((line) => /^([-+](?![-+]))/.test(line));
  }
  return result;
};
const records = [
  ['describe()', () => jj.describe({ message: 'a' })],
  ['commit()', () => jj.commit({ message: 'a' })],
  ['new()', () => jj.new()],
  ['snapshot()', () => jj.snapshot()],
  ['status()', () => jj.status()],
  ['edit()', () => jj.edit({ changeId: c })],
];

describe('git log -p of the changes above', () => {
  const file = (first, last) => `${first}\n2\n3\n4\n${last}\n`;
  let base;
  let left;
  let right;
  let merge;
  let top;

  beforeEach(async () => {
    await jj.new({ parents: [c] });
    await jj.write({ path: 'shared', data: file(1, 5) });
    base = (await jj.describe({ message: 'base' })).changeId;
    await jj.new();
    await jj.write({ path: 'left', data: 'left\n' });
    left = (await jj.describe({ message: 'left' })).changeId;
    await jj.new({ parents: [base] });
    await jj.write({ path: 'right', data: 'right\n' });
    right = (await jj.describe({ message: 'right' })).changeId;
    merge = (await jj.new({ parents: [left, right] })).changeId;
    await jj.write({ path: 'left', data: 'left\n' });
    await jj.write({ path: 'right', data: 'right\n' });
    await jj.write({ path: 'own', data: 'own\n' });
    await jj.describe({ message: 'merge' });
    await jj.new();
    await jj.write({ path: 'shared', data: file(1, 'top') });
    top = (await jj.describe({ message: 'top' })).changeId;
  });

  // status() records what others wrote. What write() wrote waits for the next command.
  const put = (name, filePath, data) =>
    name === 'status()'
      ? fs.writeFileSync(path.join(dir, filePath), data)
      : jj.write({ path: filePath, data });
  const undoAll = async (before) => {
    const all = () => diffs({ base, left, right, merge, top });
    const after = await all();
    const steps = (await jj.operations.list()).length - before.count;
    for (let i = 0; i < steps; i++) await jj.undo();
    expect(await all()).toEqual(before.all);
    for (let i = 0; i < steps; i++) await jj.redo();
    expect(await all()).toEqual(after);
  };
  const start = async () => ({
    all: await diffs({ base, left, right, merge, top }),
    count: (await jj.operations.list()).length,
  });

  it.each(records)('%s: only their own edits, with a merge above', async (name, record) => {
    await jj.edit({ changeId: base });
    const before = await start();
    await put(name, 'shared', file('new', 5));
    await record();
    expect((await diffs({ base })).base).toEqual(['+new', '+2', '+3', '+4', '+5']);
    expect(await diffs({ left, right, merge, top })).toEqual({
      left: ['+left'],
      right: ['+right'],
      merge: ['+own', '+right'],
      top: ['-5', '+top'],
    });
    await undoAll(before);
  });

  it.each(records)('%s: an edit in the second parent of a merge', async (name, record) => {
    await jj.edit({ changeId: right });
    const before = await start();
    await put(name, 'right', 'edited\n');
    await put(name, 'more', 'more\n');
    await record();
    expect(await files(merge)).toMatchObject({ right: 'edited\n', more: 'more\n' });
    expect(await diffs({ left, merge, top })).toEqual({
      left: ['+left'],
      merge: ['+more', '+own', '+edited'],
      top: ['-5', '+top'],
    });
    await undoAll(before);
  });

  it.each(records)('%s: the change above has edited the same lines', async (name, record) => {
    await jj.edit({ changeId: base });
    const before = await start();
    await put(name, 'shared', file(1, 'five'));
    await record();
    // Its own edit stays, now made to the new line.
    expect(await diffs({ left, right, merge, top })).toEqual({
      left: ['+left'],
      right: ['+right'],
      merge: ['+own', '+right'],
      top: ['-five', '+top'],
    });
    await undoAll(before);
  });

  it.each([
    ['edit()', () => jj.edit({ changeId: top })],
    ['new()', () => jj.new({ parents: [top] })],
  ])('%s to a change above puts the edit on disk', async (_, go) => {
    await jj.edit({ changeId: base });
    await jj.write({ path: 'shared', data: file('new', 5) });
    await jj.write({ path: 'more', data: 'more\n' });
    await go();
    const onDisk = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
    expect([onDisk('shared'), onDisk('more')]).toEqual([file('new', 'top'), 'more\n']);
    await jj.describe({ message: 'next' });
    expect(await diffs({ now: jj.workingCopy.getCurrentChangeId(), merge })).toEqual({
      now: _ === 'edit()' ? ['-5', '+top'] : [],
      merge: ['+own', '+right'],
    });
  });

  it('abandon() does not carry what was not recorded', async () => {
    await jj.edit({ changeId: left });
    await jj.write({ path: 'more', data: 'more\n' });
    await jj.abandon();
    expect(await files(merge)).not.toHaveProperty('more');
    expect((await change(merge)).parents).toEqual([base, right]);
  });

  it('a change above that has its files only in its Git commit keeps them', async () => {
    const graphPath = path.join(dir, '.jj', 'repo', 'store', 'graph.json');
    await jj.edit({ changeId: base });
    const stored = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
    const nodes = stored.changes || stored.nodes || stored;
    for (const id of [left, merge]) delete nodes[id].fileSnapshot;
    fs.writeFileSync(graphPath, JSON.stringify(stored));
    jj = await createJJ({ fs, dir, git, http: {} });
    await jj.write({ path: 'shared', data: file('new', 5) });
    await jj.write({ path: 'more', data: 'more\n' });
    await jj.describe({ message: 'base' });
    expect(await diffs({ left, right, merge, top })).toEqual({
      left: ['+left'],
      right: ['+right'],
      merge: ['+own', '+right'],
      top: ['-5', '+top'],
    });
  });
});
