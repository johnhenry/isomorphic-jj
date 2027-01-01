/** A change that keeps its version of a file has a conflict, as in jj (issue #156). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let id;
let warn;
const PNG = (n) => new Uint8Array([0x89, 0x50, 0xff, 0x00, n]);
const onDisk = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
const files = async (name) => (await jj.graph.getChange(id[name])).fileSnapshot;
const make = async (message, added, removed = []) => {
  for (const [name, data] of Object.entries(added)) await jj.write({ path: name, data });
  for (const name of removed) await jj.remove({ path: name });
  id[message] = (await jj.describe({ message })).changeId;
};
const editA = async (name, data) => {
  await jj.edit({ changeId: id.a });
  await jj.write({ path: name, data });
  await jj.describe({ message: 'a' });
};

// Each is on the one before. "c" has nothing of its own in these files.
beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-kept-conflict-'));
  jj = await createJJ({ fs, dir });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  id = {};
  await make('root', { gone: 'x\n', logo: PNG(0), text: '1\n2\n3\n4\n5\n', same: 's\n' });
  await jj.new();
  await make('a', { other: 'o\n' });
  await jj.new();
  await make('b', { logo: PNG(1), text: '1\n2\n3\n4\nfive\n', same: 'b\n' }, ['gone']);
  await jj.new();
  await make('c', { c: 'c\n' });
});
afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

it.each([
  ['gone', 'y\n', 'delete-modify'],
  ['logo', PNG(2), 'content'],
  ['same', 'a\n', 'content'],
])('%s: is in the list, and the change keeps its version', async (name, data, type) => {
  const before = (await files('b'))[name];
  await editA(name, data);
  const [conflict, ...more] = await jj.conflicts.list();
  expect(more).toEqual([]);
  expect(conflict).toMatchObject({ type, path: name, changeId: id.b, changes: [id.b] });
  expect(conflict.files.right[name]).toEqual((await files('a'))[name]);
  expect((await files('b'))[name]).toEqual(before);
  await jj.undo();
  await jj.undo();
  expect(await jj.conflicts.list()).toEqual([]);
});

it('ours: nothing changes, and it is off the list. theirs: the changes above follow', async () => {
  await editA('gone', 'y\n');
  const [{ conflictId }] = await jj.conflicts.list();
  await jj.conflicts.resolve({ conflictId, strategy: 'ours' });
  expect(await jj.conflicts.list()).toEqual([]);
  expect(await files('b')).not.toHaveProperty('gone');
  await jj.undo();
  expect(await jj.conflicts.list()).toHaveLength(1);
  await jj.edit({ changeId: id.c });
  await jj.conflicts.resolve({ conflictId, strategy: 'theirs' });
  expect(await jj.conflicts.list()).toEqual([]);
  expect([(await files('b')).gone, (await files('c')).gone]).toEqual(['y\n', 'y\n']);
  expect(onDisk('gone')).toBe('y\n');
});

it('union, a text, and the markers', async () => {
  await editA('same', 'a\n');
  const [{ conflictId }] = await jj.conflicts.list();
  expect(await jj.conflicts.markers({ conflictId })).toMatch(/^<<<<<<< [^]*b\n[^]*a\n>>>>>>> /);
  await jj.conflicts.resolve({ conflictId, strategy: 'union' });
  expect((await files('b')).same).toBe('b\na\n');
  await jj.undo();
  await jj.conflicts.resolve({ conflictId, resolution: 'both\n' });
  expect((await files('c')).same).toBe('both\n');
  expect(await jj.conflicts.list()).toEqual([]);
});

it('other content in that change is a decision', async () => {
  await editA('same', 'a\n');
  await jj.edit({ changeId: id.b });
  await jj.write({ path: 'same', data: 'merged\n' });
  await jj.describe({ message: 'b' });
  expect(await jj.conflicts.list()).toEqual([]);
});

it('there is one for several edits, and none when the version below is back', async () => {
  await editA('same', 'a\n');
  const [first] = await jj.conflicts.list();
  await editA('same', 'a2\n');
  const [second, ...more] = await jj.conflicts.list();
  expect(more).toEqual([]);
  expect(second).toMatchObject({ conflictId: first.conflictId, sides: { base: 's\n' } });
  expect(second.files.right.same).toBe('a2\n');
  await editA('same', 's\n');
  expect(await jj.conflicts.list()).toEqual([]);
  await editA('same', 'a\n');
  expect(await jj.conflicts.list()).toHaveLength(1);
  await editA('same', 'b\n'); // as in "b"
  expect(await jj.conflicts.list()).toEqual([]);
});

it('stays when another line is edited below, which the change gets', async () => {
  await editA('text', '1\n2\n3\n4\nFIVE\n');
  expect(await jj.conflicts.list()).toHaveLength(1);
  await editA('text', 'one\n2\n3\n4\nFIVE\n');
  expect((await files('b')).text).toBe('one\n2\n3\n4\nfive\n');
  const [conflict, ...more] = await jj.conflicts.list();
  expect(more).toEqual([]);
  expect(conflict.files.left.text).toBe('one\n2\n3\n4\nfive\n');
});

it('squash(), abandon() and rebase() give one too', async () => {
  await jj.new({ parents: [id.root] });
  await make('side', { same: 'side\n' });
  const paths = (list) => list.map((one) => [one.changeId, one.path]);
  expect(paths((await jj.squash({ source: id.side, into: id.a })).conflicts)).toEqual([
    [id.b, 'same'],
  ]);
  await jj.undo();
  expect(await jj.conflicts.list()).toEqual([]);
  await jj.rebase({ changeId: id.a, newParent: id.side });
  expect(paths(await jj.conflicts.list())).toEqual([[id.b, 'same']]);
  await jj.undo();
  expect(paths((await jj.abandon({ changeId: id.b })).conflicts ?? [])).toEqual([]);
});
