/** duplicate() keeps the order of the changes, and takes a destination (issue #190). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let ids;
const get = (id) => jj.graph.getChange(id);
/** Its name, and those of what it is on. `A'` is a copy of `A`. */
const nameOf = async (id) =>
  (await get(id)).description.replaceAll(' (duplicate)', "'").replace('(no description)', '-');
const describeCopies = async (result) => {
  const lines = [];
  for (const id of result.changeIds) {
    const parents = await Promise.all((await get(id)).parents.map(nameOf));
    lines.push(`${await nameOf(id)} <- ${parents.join()}`);
  }
  return lines;
};
const add = async (name, files) => {
  for (const [file, data] of Object.entries(files)) await jj.write({ path: file, data });
  await jj.describe({ message: name });
  ids[name] = jj.workingCopy.getCurrentChangeId();
};

// R - A - B - C, and S on R
beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-duplicate-')));
  ids = {};
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await add('R', { r: 'r', t: '1\n2\n3\n4\n5\n' });
  await jj.new();
  await add('A', { a: 'a', t: 'A\n2\n3\n4\n5\n' });
  await jj.new();
  await add('B', { b: 'b' });
  await jj.new();
  await add('C', { c: 'c' });
  await jj.new({ parents: [ids.R] });
  await add('S', { s: 's', t: '1\n2\n3\n4\nS\n' });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

// The same as jj 0.48.0, which has the copies in the order of the graph.
it.each([
  [['A', 'B'], undefined, ["A' <- R", "B' <- A'"]],
  [['B', 'A'], undefined, ["B' <- A'", "A' <- R"]],
  [['A', 'C'], undefined, ["A' <- R", "C' <- B"]],
  [['A', 'A'], undefined, ["A' <- R"]],
  [['B'], ['R'], ["B' <- R"]],
  [['A', 'B'], ['S'], ["A' <- S", "B' <- A'"]],
  [['A', 'C'], ['S'], ["A' <- S", "C' <- A'"]],
  [['C', 'S'], ['A'], ["C' <- A", "S' <- A"]],
  [['B'], ['C'], ["B' <- C"]],
  [['B'], ['A', 'S'], ["B' <- A,S"]],
])('%j onto %j', async (names, onto, expected) => {
  const destination = onto?.map((name) => ids[name]);
  const before = jj.workingCopy.getCurrentChangeId();
  const result = await jj.duplicate({ changes: names.map((name) => ids[name]), destination });
  expect(await describeCopies(result)).toEqual(expected);
  expect(result.conflicts).toBeUndefined();
  expect(jj.workingCopy.getCurrentChangeId()).toBe(before);
  for (const name of Object.keys(ids)) expect(await nameOf(ids[name])).toBe(name);
  // Git has the same parents and files.
  await jj.bookmark.set({ name: 'copy', changeId: result.changeIds[0] });
  await jj.git.export();
  for (const id of result.changeIds) {
    const { commitId, parents, fileSnapshot } = await get(id);
    if (!commitId) continue;
    const { commit } = await git.readCommit({ fs, dir, oid: commitId });
    const below = await Promise.all(parents.map(async (parent) => (await get(parent)).commitId));
    expect(commit.parent).toEqual(below);
    const files = await git.listFiles({ fs, dir, ref: commitId });
    expect(files).toEqual(Object.keys(fileSnapshot).sort());
  }
});

it('the copy has what the original did, on the files of the destination', async () => {
  const { changeIds } = await jj.duplicate({
    changes: [ids.A, ids.B],
    destination: ids.S,
  });
  const [a, b] = await Promise.all(changeIds.map(get));
  const t = 'A\n2\n3\n4\nS\n';
  const rest = (files) =>
    Object.fromEntries(Object.entries(files).filter(([name]) => name !== '.gitignore'));
  expect(rest(a.fileSnapshot)).toEqual({ a: 'a', r: 'r', s: 's', t });
  expect(rest(b.fileSnapshot)).toEqual({ a: 'a', b: 'b', r: 'r', s: 's', t });
  expect(rest((await get(ids.A)).fileSnapshot)).toEqual({
    a: 'a',
    r: 'r',
    t: 'A\n2\n3\n4\n5\n',
  });
});

it('says when they do not go together, and undo() takes all of it back', async () => {
  await add('S', { t: 'other\n2\n3\n4\nS\n' });
  const { changeIds, conflicts } = await jj.duplicate({ changes: [ids.A], destination: ids.S });
  expect(conflicts).toMatchObject([{ path: 't' }]);
  expect((await get(changeIds[0])).fileSnapshot.t).toContain('<<<<<<<');
  expect(await jj.conflicts.list()).toHaveLength(1);
  await jj.undo();
  expect(await jj.conflicts.list()).toEqual([]);
  expect((await jj.log({ revset: 'all()' })).map((c) => c.changeId)).not.toContain(changeIds[0]);
});

it('takes names, and refuses what it does not know before it makes anything', async () => {
  await jj.bookmark.set({ name: 's', changeId: ids.S });
  const result = await jj.duplicate({ changes: [ids.B], destination: 's' });
  expect(await describeCopies(result)).toEqual(["B' <- S"]);
  const count = (await jj.graph.getAll()).length;
  const bad = [
    [{ changes: [ids.A], onto: 's' }, 'INVALID_ARGUMENT'],
    [{ changes: [ids.A], destination: [] }, 'INVALID_ARGUMENT'],
    [{ changes: [ids.A, 'f'.repeat(32)] }, 'CHANGE_NOT_FOUND'],
    [{ changes: [ids.A], destination: 'f'.repeat(32) }, 'CHANGE_NOT_FOUND'],
  ];
  for (const [args, code] of bad) {
    await expect(jj.duplicate(args)).rejects.toMatchObject({ code });
  }
  expect((await jj.graph.getAll()).length).toBe(count);
});
