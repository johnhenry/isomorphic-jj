/** After parallelize(), each change has its own work only, and those above keep theirs (#94). */

import { jest } from '@jest/globals';
import fs from 'fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
const ids = {};
const current = () => jj.workingCopy.getCurrentChangeId();
const names = async (name) =>
  Object.keys((await jj.graph.getChange(ids[name])).fileSnapshot)
    .filter((file) => file !== '.gitignore')
    .sort()
    .join(' ');
const read = async (name, file) => (await jj.graph.getChange(ids[name])).fileSnapshot[file];
const nameOf = (id) => Object.keys(ids).find((name) => ids[name] === id);
const parents = async (name) => (await jj.graph.getChange(ids[name])).parents.map(nameOf).join(' ');
const commit = async (name) => (await jj.graph.getChange(ids[name])).commitId;
const add = async (name, files = { [name]: `${name}\n` }, on) => {
  if (name !== 'R') await jj.new(on && { parents: on.map((one) => ids[one]) });
  for (const [file, data] of Object.entries(files)) await jj.write({ path: file, data });
  await jj.describe({ message: name });
  ids[name] = current();
};
const pick = (...list) => ({ changes: list.map((name) => ids[name]) });
const onDisk = () =>
  fs
    .readdirSync(dir)
    .filter((name) => !name.startsWith('.'))
    .sort()
    .join(' ');

beforeEach(async () => {
  for (const name of Object.keys(ids)) delete ids[name];
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-'));
  jj = await createJJ({ fs, dir, git, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await add('R', { r: '1\n2\n3\n4\n5\n' });
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

test.each([
  ['in order', ['a', 'b', 'c']],
  ['the other way round', ['c', 'b', 'a']],
])('a line, %s', async (_, order) => {
  for (const name of ['a', 'b', 'c', 'top', 'more']) await add(name);
  await jj.parallelize(pick(...order));
  for (const name of ['a', 'b', 'c']) {
    expect([name, await parents(name), await names(name)]).toEqual([name, 'R', `${name} r`]);
    const files = await git.listFiles({ fs, dir, ref: await commit(name) });
    expect(files.filter((file) => file !== '.gitignore')).toEqual([name, 'r']);
  }
  expect(await parents('top')).toBe('a b c');
  expect(await names('top')).toBe('a b c r top');
  expect(await parents('more')).toBe('top');
  expect(await names('more')).toBe('a b c more r top');
  expect(onDisk()).toBe('a b c more r top');
});

test('the checked-out change is one of them, with work that is not recorded', async () => {
  await add('a');
  await add('b');
  await jj.write({ path: 'late', data: 'late\n' });
  await jj.parallelize(pick('a', 'b'));
  expect(await names('b')).toBe('b late r');
  expect(onDisk()).toBe('b late r');
  await jj.undo();
  // As before: on disk, and for the next command to record.
  expect([await names('b'), await parents('b')]).toEqual(['a b r', 'a']);
  expect(onDisk()).toBe('a b late r');
  await jj.redo();
  expect([await names('b'), await parents('b')]).toEqual(['b late r', 'R']);
  expect(onDisk()).toBe('b late r');
});

test('edits to different lines of one file', async () => {
  await add('a', { r: '1a\n2\n3\n4\n5\n' });
  await add('b', { r: '1a\n2\n3\n4\n5b\n' });
  await add('top');
  await jj.parallelize(pick('a', 'b'));
  expect(await read('b', 'r')).toBe('1\n2\n3\n4\n5b\n');
  expect(await read('top', 'r')).toBe('1a\n2\n3\n4\n5b\n');
  expect(await jj.conflicts.list()).toEqual([]);
});

test('edits to the same line are a conflict, and the change above keeps its content', async () => {
  await add('a', { r: '1a\n' });
  await add('b', { r: '1b\n' });
  await add('top');
  const { conflicts } = await jj.parallelize(pick('a', 'b'));
  expect(conflicts.map((conflict) => conflict.path)).toEqual(['r']);
  expect(await read('b', 'r')).toMatch(/^<<<<<<< ours/);
  expect(await read('top', 'r')).toBe('1b\n');
  await jj.undo();
  expect(await jj.conflicts.list()).toEqual([]);
  expect(await read('b', 'r')).toBe('1b\n');
});

test('another change on the lowest one stays there', async () => {
  await add('a');
  await add('b');
  await add('side', undefined, ['a']);
  await jj.parallelize(pick('a', 'b'));
  expect([await parents('side'), await names('side')]).toEqual(['a', 'a r side']);
});

test('changes with another one between them', async () => {
  for (const name of ['a', 'b', 'c', 'top']) await add(name);
  await jj.parallelize(pick('a', 'c'));
  expect([await parents('b'), await names('b')]).toEqual(['a', 'a b r']);
  expect([await parents('c'), await names('c')]).toEqual(['R', 'c r']);
  expect([await parents('top'), await names('top')]).toEqual(['b c', 'a b c r top']);
});

test('changes that have the parent already stay as they are', async () => {
  await add('a');
  await add('b', undefined, ['R']);
  await add('top', undefined, ['a', 'b']);
  const before = [await commit('a'), await commit('b'), await commit('top')];
  await jj.parallelize(pick('a', 'b'));
  expect([await commit('a'), await commit('b'), await commit('top')]).toEqual(before);
});

test('a merge among them, also as the checked-out change', async () => {
  await add('q', undefined, ['R']);
  await add('a', undefined, ['R']);
  await add('merge', undefined, ['a', 'q']);
  await add('top');
  await jj.parallelize(pick('a', 'merge'));
  expect([await parents('merge'), await names('merge')]).toEqual(['R q', 'merge q r']);
  expect([await parents('top'), await names('top')]).toEqual(['a merge', 'a merge q r top']);
  expect(onDisk()).toBe('a merge q r top');
  await jj.undo();
  await jj.edit({ changeId: ids.merge });
  await jj.parallelize({ ...pick('a', 'merge'), parent: ids.R });
  expect([await parents('merge'), onDisk()]).toEqual(['R q', 'merge q r']);
  expect(await names('top')).toBe('a merge q r top');
});

test('all parents of a merge and the merge', async () => {
  await add('a', undefined, ['R']);
  await add('b', undefined, ['R']);
  await add('merge', undefined, ['a', 'b']);
  await add('top');
  await jj.parallelize(pick('a', 'b', 'merge'));
  expect([await parents('merge'), await names('merge')]).toEqual(['R', 'merge r']);
  expect([await parents('top'), await names('top')]).toEqual(['a b merge', 'a b merge r top']);
});

test('a directory in one, and a file with that name in the next', async () => {
  await add('a', { 'y/in': 'in\n' });
  await jj.new();
  await jj.remove({ path: 'y/in' });
  fs.rmSync(path.join(dir, 'y'), { recursive: true, force: true });
  await jj.write({ path: 'y', data: 'y\n' });
  await jj.describe({ message: 'b' });
  ids.b = current();
  await add('top');
  await jj.parallelize(pick('a', 'b'));
  expect([await names('a'), await names('b')]).toEqual(['r y/in', 'r y']);
  expect([await names('top'), onDisk()]).toEqual(['r top y', 'r top y']);
});

test.each([
  ['edited in one, and a directory with that name in the next', { c: '2\n' }, 'c/in'],
  ['deleted in one, and other content in the next', {}, 'c'],
])('a file that is %s', async (_, edit, name) => {
  await add('low', { c: '1\n' });
  await add('a', { ...edit, a: 'a\n' }, ['low']);
  if (!edit.c) {
    await jj.remove({ path: 'c' });
    await jj.describe({ message: 'a' });
  }
  await jj.new();
  if (edit.c) await jj.remove({ path: 'c' });
  await jj.write({ path: name, data: Buffer.from([0, 1, 2]) });
  await jj.describe({ message: 'b' });
  ids.b = current();
  await add('top');
  await jj.parallelize(pick('a', 'b'));
  expect(await names('top')).toBe(`a ${name} r top`);
  expect(fs.readFileSync(path.join(dir, name))).toEqual(Buffer.from([0, 1, 2]));
});
