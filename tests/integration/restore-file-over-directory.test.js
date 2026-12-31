/**
 * operations.restore() to a state with a file where there is a directory now, or the other
 * way round. A file by hand in the one could not be written next to the other, and the
 * restore stopped with ENOTDIR after it had changed files (issue #207).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';
import { placeFinder } from '../../src/core/file-or-directory.js';

let dir;
let jj;
let warn;

const at = (name) => path.join(dir, name);
const byHand = (name, data) => {
  fs.rmSync(at('d'), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  fs.writeFileSync(at(name), data);
};
const onDisk = () =>
  Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((entry) => [entry, path.relative(dir, path.join(entry.parentPath, entry.name))])
      .map(([entry, name]) => [entry, name.split(path.sep).join('/')])
      .filter(([entry, name]) => entry.isFile() && !/^\.(jj|git|gitignore)(\/|$)/.test(name))
      .map(([, name]) => [name, fs.readFileSync(at(name), 'utf8')])
  );

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-place-'));
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

it.each([
  ['a file', 'd', 'd/f.txt'],
  ['a file, two directories up', 'd', 'd/e/f.txt'],
  ['a directory', 'd/f.txt', 'd'],
])('goes back to %s', async (_, then, now) => {
  await jj.write({ path: 'a.txt', data: 'a\n' });
  await jj.write({ path: then, data: 'then\n' });
  const [target] = await jj.operations.list(); // the newest first
  await jj.write({ path: 'a.txt', data: 'changed\n' });
  byHand(now, 'by hand\n');
  await jj.write({ path: now, data: 'now\n' });
  const before = onDisk();

  const { notRestored } = await jj.operations.restore({ operation: target.id });
  expect(notRestored).toBeUndefined();
  expect(onDisk()).toEqual({ 'a.txt': 'a\n', [then]: 'then\n' });
  await jj.undo();
  expect(onDisk()).toEqual(before);
  await jj.undo(); // of the write() over the file by hand
  expect(onDisk()).toEqual({ 'a.txt': 'changed\n', [now]: 'by hand\n' });
});

const isOneName = () => fs.existsSync(at('.JJ')); // macOS and Windows

it('a file in a directory with the other case', async () => {
  await jj.write({ path: 'a.txt', data: 'a\n' });
  await jj.write({ path: 'D/f', data: 'then\n' });
  const [target] = await jj.operations.list();
  await jj.write({ path: 'a.txt', data: 'changed\n' });
  if (isOneName()) fs.rmSync(at('D'), { recursive: true });
  else await jj.remove({ path: 'D/f' });
  fs.mkdirSync(at('d/f'), { recursive: true });
  fs.writeFileSync(at('d/f/g'), 'by hand\n');
  await jj.write({ path: 'd/e', data: 'now\n' });
  const before = onDisk();

  await jj.operations.restore({ operation: target.id });
  expect(onDisk()['a.txt']).toBe('a\n');
  const restored = Object.entries(onDisk()).map(([name, data]) => [name.toLowerCase(), data]);
  expect(Object.fromEntries(restored)['d/f']).toBe('then\n');
  await jj.undo();
  const lower = (files) =>
    Object.fromEntries(Object.entries(files).map(([name, data]) => [name.toLowerCase(), data]));
  expect(lower(onDisk())).toEqual(lower(before));
});

it.each([
  ['D/f', 'd/f/g', 'd/e'],
  ['D/f', 'd/f/g', 'd/f/g'],
  ['D/f/g', 'd/f', 'd/e'],
  ['D/f/g', 'd/f', 'd/f'],
  ['D', 'd/f', 'd/f'],
  ['D', 'd/f', 'd/e'],
])('%s, then %s by hand, then %s: nothing is lost', async (then, byHand, now) => {
  if (!isOneName()) return;
  await jj.write({ path: then, data: 'then\n' });
  const [target] = await jj.operations.list();
  await jj.write({ path: 'a.txt', data: 'a\n' });
  fs.rmSync(at(then.split('/')[0]), { recursive: true });
  fs.mkdirSync(path.dirname(at(byHand)), { recursive: true });
  fs.writeFileSync(at(byHand), 'by hand\n');
  await jj.write({ path: now, data: 'now\n' });
  const lower = () =>
    Object.fromEntries(Object.entries(onDisk()).map(([name, data]) => [name.toLowerCase(), data]));
  const before = lower();

  const { notRestored = [] } = await jj.operations.restore({ operation: target.id });
  expect(notRestored).toEqual([]);
  expect(lower()[then.toLowerCase()]).toBe('then\n');
  await jj.undo();
  expect(lower()).toEqual(before);
});

it('placeFinder() takes what fits with the others', () => {
  const { take } = placeFinder(['a', 'b/c']);
  expect(['a/x', 'a/x/y', 'b', 'b/d', 'ab', 'b/d/e', 'n/o', 'n'].filter(take)).toEqual([
    'b/d',
    'ab',
    'n/o',
  ]);
});

it('placeFinder() can take names that differ in case for one', () => {
  const names = ['d/f/g', 'd/f', 'd/x', 'A/b'];
  expect(names.filter(placeFinder(['D/f', 'a']).take)).toEqual(['d/f/g', 'd/x', 'A/b']);
  const { take } = placeFinder(['D/f', 'a'], (name) => name.toLowerCase());
  expect(names.filter(take)).toEqual(['d/f', 'd/x']);
});
