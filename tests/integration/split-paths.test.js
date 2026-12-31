/**
 * split({ paths }) and absorb({ paths, destination }), issues #160 and #151. What goes where is
 * as in jj 0.48.0: `jj split <paths>` leaves the paths in the change, and the rest, the bookmarks
 * and the changes above go onto a new change on top.
 */

import { jest } from '@jest/globals';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let warn;

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-split-')));
  jj = await createJJ({ fs, dir, git, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'base', data: 'base\n' });
  await jj.write({ path: 'gone', data: 'gone\n' });
  await jj.describe({ message: 'base' });
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

const at = () => jj.workingCopy.getCurrentChangeId();
const change = async (id) => {
  await jj.graph.load();
  return jj.graph.getChange(id);
};
const filesOf = async (id) => {
  const { '.gitignore': _, ...files } = (await change(id)).fileSnapshot;
  return files;
};
const names = async (id) => Object.keys(await filesOf(id)).sort();
const onDisk = () =>
  fs
    .readdirSync(dir, { recursive: true })
    .map((name) => name.replaceAll('\\', '/'))
    .filter((name) => !/^\.(git|jj|gitignore)(\/|$)/.test(name))
    .sort();
const committed = async (id) =>
  (await git.listFiles({ fs, dir, ref: (await change(id)).commitId }))
    .filter((name) => name !== '.gitignore')
    .sort();

const start = async () => {
  await jj.new({ message: 'both' });
  await jj.write({ path: 'src/a', data: 'a\n' });
  await jj.write({ path: 'src/b', data: 'b\n' });
  await jj.write({ path: 'docs', data: 'docs\n' });
  await jj.write({ path: 'base', data: 'edited\n' });
  await jj.remove({ path: 'gone' });
  return at();
};

it('leaves the paths in the change, and the rest in the new one', async () => {
  const id = await start();
  const before = onDisk();
  const { original, new: second } = await jj.split({
    changeId: '@',
    paths: ['src'],
    description1: 'one',
    description2: 'two',
  });
  expect([original.changeId, original.description, second.description]).toEqual([id, 'one', 'two']);
  expect(await filesOf(id)).toEqual({
    base: 'base\n',
    gone: 'gone\n',
    'src/a': 'a\n',
    'src/b': 'b\n',
  });
  expect(await names(second.changeId)).toEqual(['base', 'docs', 'src/a', 'src/b']);
  expect(second.parents).toEqual([id]);
  expect(at()).toBe(second.changeId);
  expect(onDisk()).toEqual(before);
  expect(await committed(id)).toEqual(['base', 'gone', 'src/a', 'src/b']);
  expect(await committed(second.changeId)).toEqual(['base', 'docs', 'src/a', 'src/b']);

  await jj.undo();
  expect(at()).toBe(id);
  expect(await names(id)).toEqual(['base', 'docs', 'src/a', 'src/b']);
  expect(onDisk()).toEqual(before);
});

it.each([
  [['./src/a'], ['base', 'gone', 'src/a']],
  [['src/'], ['base', 'gone', 'src/a', 'src/b']],
  [['gone'], ['base']],
  [['sr'], ['base', 'gone']],
  [['.'], ['base', 'docs', 'src/a', 'src/b']],
  [[], ['base', 'gone']],
])('takes %j', async (paths, expected) => {
  const id = await start();
  const { new: second } = await jj.split({ changeId: id, paths });
  expect(await names(id)).toEqual(expected);
  expect(await names(second.changeId)).toEqual(['base', 'docs', 'src/a', 'src/b']);
  const isEmpty = expected.length === 2;
  expect(warn.mock.calls.filter(([text]) => /is empty/.test(text))).toHaveLength(isEmpty ? 1 : 0);
});

it('takes the changes above, the bookmarks and the workspaces to the second part', async () => {
  const id = await start();
  await jj.bookmark.create({ name: 'work' });
  await jj.new({ message: 'above' });
  await jj.write({ path: 'above', data: 'x\n' });
  await jj.describe({ message: 'above' });
  const above = at();
  const {
    new: { changeId: second },
  } = await jj.split({ changeId: id, paths: ['docs'] });
  expect((await change(above)).parents).toEqual([second]);
  expect(await names(above)).toEqual(['above', 'base', 'docs', 'src/a', 'src/b']);
  expect(at()).toBe(above);
  expect(await jj.bookmark.list()).toMatchObject([{ name: 'work', changeId: second }]);

  await jj.undo();
  expect((await change(above)).parents).toEqual([id]);
  expect(await jj.bookmark.list()).toMatchObject([{ name: 'work', changeId: id }]);
});

it('takes a file together with the directory that it replaces', async () => {
  await jj.write({ path: 'd/f', data: '1\n' });
  await jj.describe({ message: 'base' });
  await jj.new({ message: 'x' });
  await jj.remove({ path: 'd/f' });
  fs.rmSync(path.join(dir, 'd'), { recursive: true, force: true });
  await jj.write({ path: 'd', data: 'file\n' });
  await jj.write({ path: 'other', data: 'o\n' });
  const id = at();
  await jj.split({ changeId: id, paths: ['d'] });
  expect(await filesOf(id)).toEqual({ base: 'base\n', d: 'file\n', gone: 'gone\n' });
});

it('records what is on disk first, also after merge() (#151)', async () => {
  await jj.new({ message: 'other' });
  await jj.write({ path: 'other', data: 'o\n' });
  await jj.describe({ message: 'other' });
  const other = at();
  const [base] = (await change(other)).parents;
  await jj.new({ message: 'mine', parents: [base] });
  await jj.write({ path: 'mine', data: 'm\n' });
  await jj.merge({ source: other });
  const {
    new: { changeId: second },
  } = await jj.split({ changeId: at(), paths: ['mine'] });
  expect(await names(second)).toEqual(['base', 'gone', 'mine', 'other']);
  fs.writeFileSync(path.join(dir, 'late'), 'late\n');
  const { changeIds } = await jj.duplicate();
  expect(await names(changeIds[0])).toEqual(['base', 'gone', 'late', 'mine', 'other']);
});

it.each([
  [{ paths1: ['a'] }, 'split() does not know "paths1"'],
  [{ paths: 'src' }, 'split() takes the paths as a list of strings'],
  [{ paths: [1] }, 'split() takes the paths as a list of strings'],
])('refuses %j, and changes nothing', async (args, message) => {
  const changeId = await start();
  await jj.describe({ message: 'both' });
  const before = (await jj.operations.list()).length;
  await expect(jj.split({ changeId, ...args })).rejects.toMatchObject({
    code: 'INVALID_ARGUMENT',
    message: expect.stringContaining(message),
  });
  expect((await jj.operations.list()).length).toBe(before);
});

const twoBelow = async () => {
  const one = at();
  await jj.new({ message: 'two' });
  await jj.write({ path: 'src/a', data: 'a\n' });
  await jj.describe({ message: 'two' });
  const two = at();
  await jj.new({ message: 'fixes' });
  await jj.write({ path: 'base', data: 'fixed\n' });
  await jj.write({ path: 'src/a', data: 'fixed\n' });
  return [one, two];
};

it('absorb({ paths }) leaves the other files alone', async () => {
  const [one, two] = await twoBelow();
  expect(await jj.absorb({ paths: ['src'], dryRun: true })).toMatchObject({
    affectedChanges: [two],
  });
  expect(await jj.absorb({ paths: ['src'] })).toMatchObject({ affectedChanges: [two] });
  expect(await filesOf(one)).toMatchObject({ base: 'base\n' });
  expect(await filesOf(two)).toMatchObject({ base: 'base\n', 'src/a': 'fixed\n' });
  expect(await filesOf(at())).toMatchObject({ base: 'fixed\n', 'src/a': 'fixed\n' });
});

it.each(['changeId', 'destination'])('absorb({ %s }) changes only that change', async (key) => {
  const [one, two] = await twoBelow();
  expect(await jj.absorb({ [key]: one })).toMatchObject({ affectedChanges: [one] });
  expect(await filesOf(one)).toMatchObject({ base: 'fixed\n' });
  expect(await filesOf(two)).toMatchObject({ base: 'fixed\n', 'src/a': 'a\n' });
  expect(await filesOf(at())).toMatchObject({ base: 'fixed\n', 'src/a': 'fixed\n' });
  await expect(jj.absorb({ [key]: 'f'.repeat(32) })).rejects.toMatchObject({
    code: 'CHANGE_NOT_FOUND',
  });
});
