/** backout() takes back what one change did, and nothing that came after it (issue #94). */

import { jest } from '@jest/globals';
import fs from 'fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
const current = () => jj.workingCopy.getCurrentChangeId();
const filesOf = async (id) => {
  const { '.gitignore': _, ...files } = (await jj.graph.getChange(id)).fileSnapshot;
  return files;
};
const inCommit = async (id) => {
  const names = await git.listFiles({ fs, dir, ref: (await jj.graph.getChange(id)).commitId });
  return names.filter((name) => name !== '.gitignore');
};
const add = async (message, files) => {
  await jj.new();
  for (const [name, data] of Object.entries(files)) await jj.write({ path: name, data });
  await jj.describe({ message });
  return current();
};
const open = async () => {
  jj = await createJJ({ fs, dir, git, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
};

beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backout-'));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('in a line of changes', () => {
  let b;
  beforeEach(async () => {
    await open();
    await add('a', { f: '1\n2\n3\n4\n5\n', gone: 'gone\n' });
    await jj.new();
    await jj.remove({ path: 'gone' });
    await jj.write({ path: 'b', data: 'b\n' });
    await jj.write({ path: 'f', data: '1b\n2\n3\n4\n5\n' });
    await jj.describe({ message: 'b' });
    b = current();
  });

  test.each(['backout', 'revert'])('%s() keeps the work of later changes', async (name) => {
    const d = await add('d', { d: 'd\n', f: '1b\n2\n3\n4\n5d\n' });
    const result = await jj[name]({ revision: b });
    expect(await filesOf(result.changeId)).toEqual({
      d: 'd\n',
      f: '1\n2\n3\n4\n5d\n',
      gone: 'gone\n',
    });
    expect(await inCommit(result.changeId)).toEqual(['d', 'f', 'gone']);
    expect(result.fileSnapshot).toEqual((await jj.graph.getChange(result.changeId)).fileSnapshot);
    expect(result.conflicts).toBeUndefined();
    expect((await jj.graph.getChange(result.changeId)).parents).toEqual([d]);
    expect(await filesOf(d)).toMatchObject({ b: 'b\n', d: 'd\n' });
  });

  test('what is not recorded yet is part of the change below it', async () => {
    await add('d', { d: 'd\n' });
    await jj.write({ path: 'late', data: 'late\n' });
    fs.writeFileSync(path.join(dir, 'by-editor'), 'x\n');
    const { changeId } = await jj.backout({ revision: b });
    expect(await filesOf(changeId)).toMatchObject({ late: 'late\n', 'by-editor': 'x\n' });
    expect(await filesOf(current())).toMatchObject({ late: 'late\n', 'by-editor': 'x\n' });
    expect(fs.existsSync(path.join(dir, 'b'))).toBe(true); // it is not checked out
  });

  test('a conflict when a later change edited the same line, and undo() of it', async () => {
    await add('d', { f: '1d\n2\n3\n4\n5\n' });
    const { changeId, conflicts } = await jj.backout({ revision: b });
    expect(conflicts.map((conflict) => conflict.path)).toEqual(['f']);
    expect((await filesOf(changeId)).f).toMatch(/^<<<<<<< ours\n1d\n/);
    expect(await jj.conflicts.list()).toHaveLength(1);
    await jj.undo();
    expect(await jj.conflicts.list()).toEqual([]);
    await jj.redo();
    expect(await jj.conflicts.list()).toHaveLength(1);
  });

  test('of a merge, what the merge did itself', async () => {
    await jj.new({ parents: [b] });
    await jj.write({ path: 'x', data: 'x\n' });
    await jj.describe({ message: 'x' });
    const x = current();
    await jj.new({ parents: [b] });
    await jj.write({ path: 'y', data: 'y\n' });
    await jj.describe({ message: 'y' });
    await jj.new({ parents: [current(), x] });
    await jj.write({ path: 'm', data: 'm\n' });
    await jj.describe({ message: 'm' });
    const { changeId } = await jj.backout({ revision: current() });
    expect(Object.keys(await filesOf(changeId)).sort()).toEqual(['b', 'f', 'x', 'y']);
  });
});

test('of an imported commit', async () => {
  const author = { name: 'G', email: 'g@example.com' };
  await git.init({ fs, dir, defaultBranch: 'main' });
  for (const filepath of ['c0', 'c1']) {
    fs.writeFileSync(path.join(dir, filepath), `${filepath}\n`);
    await git.add({ fs, dir, filepath });
    await git.commit({ fs, dir, message: filepath, author });
  }
  await open();
  const head = await git.resolveRef({ fs, dir, ref: 'HEAD' });
  const imported = (await jj.log({ revset: 'all()' })).find((c) => c.commitId === head).changeId;
  await add('n', { n: 'n\n' });
  const { changeId } = await jj.backout({ revision: imported });
  expect(await inCommit(changeId)).toEqual(['c0', 'n']);
});
