/** `keptVersions` names the changes above that kept their version of a file (issue #156). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let id;
const PNG = (n) => new Uint8Array([0x89, 0x50, 0xff, 0x00, n]);
const make = async (message, files, removed = []) => {
  for (const [name, data] of Object.entries(files)) await jj.write({ path: name, data });
  for (const name of removed) await jj.remove({ path: name });
  id[message] = (await jj.describe({ message })).changeId;
};

// Each is on the one before.
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-kept-'));
  jj = await createJJ({ fs, dir });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  id = {};
  await make('root', { gone: 'x\n', logo: PNG(0), text: '1\n2\n3\n4\n5\n', same: 's\n' });
  await jj.new();
  await make('a', { other: 'o\n' });
  await jj.new();
  await make('b', { logo: PNG(1), text: '1\n2\n3\n4\nfive\n', same: 'b\n' }, ['gone']);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const editA = async (name, data) => {
  await jj.edit({ changeId: id.a });
  fs.writeFileSync(path.join(dir, name), data);
};
const inB = (...names) => names.map((name) => ({ changeId: id.b, path: name }));

it.each([
  ['a file that it deleted', 'gone', 'y\n'],
  ['a file that is not text', 'logo', PNG(2)],
  ['the same line', 'same', 'a\n'],
])('%s', async (_, name, data) => {
  const before = (await jj.graph.getChange(id.b)).fileSnapshot[name];
  await editA(name, data);
  expect((await jj.describe({ message: 'a' })).keptVersions).toEqual(inB(name));
  expect((await jj.graph.getChange(id.b)).fileSnapshot[name]).toEqual(before);
  expect(await jj.conflicts.list()).toMatchObject([{ path: name, changeId: id.b }]);
  // Once, when it happened.
  expect(await jj.describe({ message: 'a' })).not.toHaveProperty('keptVersions');
  expect(await jj.graph.getChange(id.a)).not.toHaveProperty('keptVersions');
});

it.each([
  ['other lines', 'text', 'one\n2\n3\n4\n5\n'],
  ['the same edit', 'same', 'b\n'],
  ['a file that only the lower change has', 'other', 'p\n'],
  ['a new file', 'new', 'n\n'],
])('is not there for %s', async (_, name, data) => {
  await editA(name, data);
  expect(await jj.describe({ message: 'a' })).not.toHaveProperty('keptVersions');
});

it.each([
  ['status()', () => jj.status()],
  ['snapshot()', () => jj.snapshot()],
  ['new()', () => jj.new()],
  ['edit()', () => jj.edit({ changeId: id.root })],
  ['commit()', () => jj.commit({ message: 'a' })],
])('%s has it, when it is the one that records the edit', async (_, run) => {
  await editA('gone', 'y\n');
  expect((await run()).keptVersions).toEqual(inB('gone'));
});

it('squash(), rebase() and abandon()', async () => {
  await jj.new({ parents: [id.root] });
  await make('side', { gone: 'side\n', logo: PNG(3) });
  const squashed = await jj.squash({ source: id.side, into: id.a });
  expect(squashed.keptVersions).toEqual(expect.arrayContaining(inB('gone', 'logo')));
  expect(squashed.keptVersions).toHaveLength(2);

  await jj.new({ parents: [id.root] });
  await make('side2', { same: 'side\n' });
  expect((await jj.rebase({ changeId: id.a, newParent: id.side2 })).keptVersions).toEqual(
    inB('same')
  );
  expect((await jj.abandon({ changeId: id.side2 })).keptVersions).toEqual(inB('same'));
});
