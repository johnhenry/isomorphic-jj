/**
 * conflicts.resolve({ resolution: 'ours' }) picks the side, and does not write the word
 * (issue #209).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let warn;

const at = (name) => path.join(dir, name);
const read = (name) => fs.readFileSync(at(name));
const byHand = (name, data) => {
  fs.rmSync(at(name), { force: true });
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  fs.writeFileSync(at(name), data);
};
const current = () => jj.workingCopy.getCurrentChangeId();

/** @returns the ID of the conflict: each side writes its files, or deletes `f` for null */
const setUp = async (ours, theirs, name = 'f') => {
  await jj.write({ path: 'f', data: 'base\n' });
  await jj.commit({ message: 'base' });
  const [base] = (await jj.graph.getChange(current())).parents;
  const make = async (data, file = 'f') => {
    if (file !== 'f' || data === null) await jj.remove({ path: 'f' });
    if (data !== null) await jj.write({ path: file, data });
    return (await jj.describe({ message: 'x' })).changeId;
  };
  const source = await make(theirs, name);
  await jj.new({ parents: [base] });
  await make(ours);
  return (await jj.merge({ source })).conflicts[0].conflictId;
};

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-word-'));
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('throws for two different sides, and changes nothing', async () => {
  const conflictId = await setUp('mine\n', 'other\n');
  const before = read('f');
  await expect(
    jj.conflicts.resolve({ conflictId, resolution: 'ours', strategy: 'theirs' })
  ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(read('f')).toEqual(before);
  expect(await jj.conflicts.list()).toHaveLength(1);
  await jj.conflicts.resolve({ conflictId, resolution: 'ours', strategy: 'ours' });
  expect(read('f').toString()).toBe('mine\n');
});

describe.each([
  ['ours', 'mine\n'],
  ['theirs', 'other\n'],
  ['union', 'mine\nother\n'],
])('%s', (word, content) => {
  it.each([
    ['resolution', (conflictId) => jj.conflicts.resolve({ conflictId, resolution: word })],
    ['strategy', (conflictId) => jj.conflicts.resolve({ conflictId, strategy: word })],
    ['resolveAll()', () => jj.conflicts.resolveAll({ strategy: word })],
  ])('%s gives the content of the side, and undo() the conflict', async (_, run) => {
    const id = await setUp('mine\n', 'other\n');
    const before = read('f');
    await run(id);
    expect(read('f').toString()).toBe(content);
    expect((await jj.graph.getChange(current())).fileSnapshot.f).toBe(content);
    expect(await jj.conflicts.list()).toEqual([]);
    await jj.undo();
    expect(read('f')).toEqual(before);
    expect(await jj.conflicts.list()).toMatchObject([{ conflictId: id, resolved: false }]);
  });
});

it.each([
  ['bytes', new TextEncoder().encode('ours'), 'ours'],
  ['a line break', 'ours\n', 'ours\n'],
  ['more text', 'ours and theirs', 'ours and theirs'],
])('with %s it is content', async (_, resolution, content) => {
  const conflictId = await setUp('mine\n', 'other\n');
  await jj.conflicts.resolve({ conflictId, resolution });
  expect(read('f').toString()).toBe(content);
  expect((await jj.graph.getChange(current())).fileSnapshot.f).toBe(content);
});

it('write() and markResolved() keep the word too', async () => {
  const conflictId = await setUp('mine\n', 'other\n');
  await jj.write({ path: 'f', data: 'ours' });
  await jj.conflicts.markResolved({ conflictId });
  await jj.describe({ message: 'resolved' });
  expect(read('f').toString()).toBe('ours');
  expect((await jj.graph.getChange(current())).fileSnapshot.f).toBe('ours');
  expect(await jj.conflicts.list()).toEqual([]);
});

it.each([
  ['binary files', new Uint8Array([0, 255, 1]), new Uint8Array([0, 254, 2]), 'f', 'not text'],
  ['a file and a directory', 'mine\n', 'other\n', 'f/g', 'directory'],
])('union refuses %s before anything changes', async (_, ours, theirs, name, message) => {
  const conflictId = await setUp(ours, theirs, name);
  byHand('new.txt', 'not recorded\n');
  const before = read('f');
  const operations = (await jj.operations.list()).length;
  await expect(jj.conflicts.resolve({ conflictId, resolution: 'union' })).rejects.toMatchObject({
    code: 'INVALID_STRATEGY',
    message: expect.stringContaining(message),
  });
  expect(read('f')).toEqual(before);
  expect(await jj.operations.list()).toHaveLength(operations);
  expect(await jj.conflicts.list()).toHaveLength(1);
});

it('theirs takes the directory of a conflict of type path', async () => {
  const conflictId = await setUp('mine\n', 'other\n', 'f/g');
  await jj.conflicts.resolve({ conflictId, resolution: 'theirs' });
  expect(read('f/g').toString()).toBe('other\n');
});

it('a file made by hand comes back, and an ignored one stays', async () => {
  const conflictId = await setUp(null, 'other\n');
  byHand('f', 'by hand\n');
  await jj.conflicts.resolve({ conflictId, resolution: 'theirs' });
  expect(read('f').toString()).toBe('other\n');
  await jj.undo();
  expect(read('f').toString()).toBe('by hand\n');

  byHand('.gitignore', 'f\n');
  await expect(jj.conflicts.resolve({ conflictId, resolution: 'theirs' })).rejects.toMatchObject({
    code: 'FILE_RESTORE_FAILED',
  });
  expect(read('f').toString()).toBe('by hand\n');
  await jj.conflicts.resolve({ conflictId, resolution: 'ours' });
  expect(read('f').toString()).toBe('by hand\n');
  expect(await jj.conflicts.list()).toEqual([]);
});
