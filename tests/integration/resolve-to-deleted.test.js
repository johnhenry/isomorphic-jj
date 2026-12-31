/**
 * A side of a conflict that deleted the file: resolving to it deletes the file (issue #208).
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
const read = (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8') : null);
const byHand = (name, data) => {
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  fs.writeFileSync(at(name), data);
};
const current = () => jj.workingCopy.getCurrentChangeId();
const inChange = async (id = current()) => {
  const { fileSnapshot, commitId } = await jj.graph.getChange(id);
  const inCommit = await git.listFiles({ fs, dir, ref: commitId });
  expect(inCommit.sort()).toEqual(Object.keys(fileSnapshot).sort());
  return fileSnapshot;
};

/** Merges a change into another one: one of them changed the file, the other deleted it. */
const setUp = async (deleted) => {
  await jj.write({ path: 'd/f.txt', data: 'base\n' });
  await jj.write({ path: 'other.txt', data: 'other\n' });
  await jj.commit({ message: 'base' });
  const [base] = (await jj.graph.getChange(current())).parents;
  const make = async (isDeleted, message) => {
    if (isDeleted) await jj.remove({ path: 'd/f.txt' });
    else await jj.write({ path: 'd/f.txt', data: 'changed\n' });
    return (await jj.describe({ message })).changeId;
  };
  const source = await make(deleted === 'theirs', 'theirs');
  await jj.new({ parents: [base] });
  await make(deleted === 'ours', 'ours');
  const { conflicts } = await jj.merge({ source });
  return conflicts[0].conflictId;
};

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-deleted-'));
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each(['ours', 'theirs'])('%s deleted the file', (deleted) => {
  const other = deleted === 'ours' ? 'theirs' : 'ours';

  it.each([
    ['resolve()', (conflictId, strategy) => jj.conflicts.resolve({ conflictId, strategy })],
    [
      'resolve() with the word',
      (id, word) => jj.conflicts.resolve({ conflictId: id, resolution: word }),
    ],
    ['resolveAll()', (_, strategy) => jj.conflicts.resolveAll({ strategy })],
  ])('conflicts.%s', async (_, run) => {
    const id = await setUp(deleted);
    const before = read('d/f.txt');
    await run(id, deleted);
    expect(read('d/f.txt')).toBeNull();
    expect(Object.keys(await inChange())).not.toContain('d/f.txt');
    expect(read('other.txt')).toBe('other\n');
    expect(await jj.conflicts.list()).toEqual([]);
    expect((await jj.status()).modified).toEqual([]);

    await jj.undo();
    expect(read('d/f.txt')).toBe(before);
    expect(await jj.conflicts.list()).toHaveLength(1);
    await jj.redo();
    expect(read('d/f.txt')).toBeNull();
    await jj.undo();

    await run((await jj.conflicts.list())[0].conflictId, other);
    expect(read('d/f.txt')).toBe('changed\n');
    expect((await inChange())['d/f.txt']).toBe('changed\n');
  });

  it.each(['strategy', 'resolution'])('union as %s is refused', async (option) => {
    const conflictId = await setUp(deleted);
    const before = read('d/f.txt');
    const operations = (await jj.operations.list()).length;
    await expect(jj.conflicts.resolve({ conflictId, [option]: 'union' })).rejects.toMatchObject({
      code: 'INVALID_STRATEGY',
      message: expect.stringContaining('deleted'),
    });
    expect(read('d/f.txt')).toBe(before);
    expect(await jj.operations.list()).toHaveLength(operations);
    expect(await jj.conflicts.list()).toHaveLength(1);
  });
});

it('an empty file on a side is not a deleted one', async () => {
  await jj.write({ path: 'd/f.txt', data: 'base\n' });
  await jj.commit({ message: 'base' });
  const [base] = (await jj.graph.getChange(current())).parents;
  await jj.write({ path: 'd/f.txt', data: '' });
  const { changeId: source } = await jj.describe({ message: 'empty' });
  await jj.new({ parents: [base] });
  await jj.write({ path: 'd/f.txt', data: 'changed\n' });
  const { conflicts } = await jj.merge({ source });
  await jj.conflicts.resolve({ conflictId: conflicts[0].conflictId, strategy: 'theirs' });
  expect(read('d/f.txt')).toBe('');
});

it('a file made by hand goes, and undo() brings it back', async () => {
  const conflictId = await setUp('ours');
  byHand('d/f.txt', 'by hand\n');
  await jj.conflicts.resolve({ conflictId, strategy: 'ours' });
  expect(read('d/f.txt')).toBeNull();
  expect(warn.mock.calls.join()).toContain('d/f.txt');
  await jj.undo();
  expect(read('d/f.txt')).toBe('by hand\n');
});

it('an ignored file made by hand stays, and is not in the change', async () => {
  const conflictId = await setUp('ours');
  byHand('.gitignore', 'd/f.txt\n');
  byHand('d/f.txt', 'secret\n');
  await jj.conflicts.resolve({ conflictId, strategy: 'ours' });
  expect(read('d/f.txt')).toBe('secret\n');
  await jj.describe({ message: 'resolved' });
  expect(Object.keys(await inChange())).not.toContain('d/f.txt');
  expect(await jj.conflicts.list()).toEqual([]);
});

it('a change below that has the markers', async () => {
  await jj.write({ path: 'f', data: 'base\n' });
  const { changeId: base } = await jj.describe({ message: 'base' });
  await jj.new({ parents: [base] });
  await jj.remove({ path: 'f' });
  const { changeId: deletes } = await jj.describe({ message: 'deletes' });
  await jj.new({ parents: [base] });
  await jj.write({ path: 'f', data: 'changed\n' });
  const { changeId: changes } = await jj.describe({ message: 'changes' });
  await jj.new({ parents: [changes] });
  await jj.write({ path: 'above', data: 'above\n' });
  await jj.describe({ message: 'above' });
  const { conflicts } = await jj.rebase({ changeId: changes, newParent: deletes });
  const [conflict] = conflicts;
  const strategy = conflict.sides.left === undefined ? 'ours' : 'theirs';
  await jj.conflicts.resolve({ conflictId: conflict.conflictId, strategy });
  expect(Object.keys(await inChange(changes))).not.toContain('f');
  expect(Object.keys(await inChange())).not.toContain('f');
  expect(read('f')).toBeNull();
  expect(read('above')).toBe('above\n');
});
