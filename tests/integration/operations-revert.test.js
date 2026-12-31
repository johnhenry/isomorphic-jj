/** operations.revert() takes back one operation, or says that it cannot (issue #79). */

import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let a;
let b;
const at = (name) => path.join(dir, name);
const get = (id) => jj.graph.getChange(id);
const last = async () => (await jj.operations.list())[0].id;
const revert = async (operation) => jj.operations.revert({ operation });
const files = async (id) => (await get(id)).fileSnapshot;
const refused = { code: 'CANNOT_REVERT' };
const make = async (message, more, parents) => {
  if (parents) await jj.new({ parents });
  for (const [name, data] of Object.entries(more)) await jj.write({ path: name, data });
  return (await jj.describe({ message })).changeId;
};
const bookmarks = async () =>
  Object.fromEntries((await jj.bookmark.list()).map(({ name, changeId }) => [name, changeId]));
/** Everything that a refused revert() must leave alone. */
const state = async () => {
  const graph = JSON.parse(fs.readFileSync(at('.jj/repo/store/graph.json'), 'utf8'));
  return {
    changes: graph.changes,
    bookmarks: await bookmarks(),
    tags: await jj.tag.list(),
    current: jj.workingCopy.getCurrentChangeId(),
    disk: ['f', 'g', 'h'].map((name) =>
      fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8') : null
    ),
  };
};
const expectSoundCommits = async () => {
  for (const change of jj.graph.getAll()) {
    if (change.abandoned) continue;
    const { commit } = await git.readCommit({ fs, dir, oid: change.commitId });
    expect(commit.message.trim()).toBe(change.description);
    const parents = await Promise.all(change.parents.map(async (id) => (await get(id)).commitId));
    expect(commit.parent).toEqual(parents);
    const names = await git.listFiles({ fs, dir, ref: change.commitId });
    expect(names.filter((name) => name !== '.gitignore').sort()).toEqual(
      Object.keys(change.fileSnapshot)
        .filter((name) => name !== '.gitignore')
        .sort()
    );
  }
};

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-op-revert-')));
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  a = await make('a', { f: 'f\n' });
  b = await make('b', { g: 'g\n' }, [a]);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('describe(), with other operations after it', async () => {
  await jj.describe({ changeId: a, message: 'wrong' });
  const operation = await last();
  await jj.bookmark.create({ name: 'x', changeId: a });
  await jj.write({ path: 'h', data: 'h\n' });
  await jj.describe({ message: 'b2' });
  await revert(operation);
  expect((await get(a)).description).toBe('a');
  expect((await get(b)).description).toBe('b2');
  expect(await files(b)).toMatchObject({ g: 'g\n', h: 'h\n' });
  expect(await bookmarks()).toEqual({ x: a });
  await expectSoundCommits();
  await jj.undo();
  expect((await get(a)).description).toBe('wrong');
  await jj.redo();
  expect((await get(a)).description).toBe('a');
});

it('describe() that also recorded an edit keeps the edit', async () => {
  fs.writeFileSync(at('g'), 'edited\n');
  await jj.describe({ message: 'wrong' });
  await revert(await last());
  expect((await get(b)).description).toBe('b');
  expect((await files(b)).g).toBe('edited\n');
  expect(fs.readFileSync(at('g'), 'utf8')).toBe('edited\n');
});

it('metaedit() of the author, after a later describe()', async () => {
  await jj.metaedit({ revision: a, author: { name: 'Wrong' } });
  const operation = await last();
  await jj.describe({ changeId: a, message: 'a2' });
  await revert(operation);
  expect(await get(a)).toMatchObject({ description: 'a2', author: { name: 'T' } });
});

it('only the bookmark of the operation', async () => {
  await jj.bookmark.create({ name: 'x', changeId: a });
  await jj.bookmark.create({ name: 'y', changeId: a });
  await jj.bookmark.move({ name: 'x', to: b });
  const operation = await last();
  await jj.bookmark.create({ name: 'z', changeId: b });
  const result = await revert(operation);
  expect(result.inverseChanges.bookmarks).toEqual({ x: { action: 'moved', from: b, to: a } });
  expect(await bookmarks()).toEqual({ x: a, y: a, z: b });
});

it('a deleted bookmark and a deleted tag', async () => {
  await jj.bookmark.create({ name: 'x', changeId: a });
  await jj.tag.create({ name: 't', changeId: a });
  await jj.bookmark.delete({ name: 'x' });
  const one = await last();
  await jj.tag.delete({ name: 't' });
  const two = await last();
  await revert(one);
  await revert(two);
  expect(await bookmarks()).toEqual({ x: a });
  expect(await jj.tag.list()).toEqual([expect.objectContaining({ name: 't', changeId: a })]);
});

it('squash() of another change, and what is on top of it since follows', async () => {
  const c = await make('c', { h: 'h\n' }, [a]);
  const before = { a: await files(a), c: await files(c) };
  await jj.edit({ changeId: b });
  await jj.squash({ source: c, into: a });
  const operation = await last();
  expect(await files(a)).toHaveProperty('h');
  const d = await make('d', { d: 'd\n' }, [a]);
  expect(await files(d)).toHaveProperty('h');
  await revert(operation);
  expect(await files(a)).toEqual(before.a);
  expect(await files(c)).toEqual(before.c);
  expect((await get(c)).abandoned).toBeFalsy();
  expect(await files(d)).not.toHaveProperty('h');
  expect(fs.existsSync(at('h'))).toBe(false);
  await expectSoundCommits();
  await jj.undo();
  expect(await files(d)).toHaveProperty('h');
  expect(fs.existsSync(at('h'))).toBe(true);
});

it('abandon(), after another change was made', async () => {
  const c = await make('c', { h: 'h\n' }, [a]);
  await jj.abandon({ changeId: b });
  const operation = await last();
  await jj.describe({ changeId: c, message: 'c2' });
  await revert(operation);
  expect((await get(b)).abandoned).toBeFalsy();
  expect((await get(c)).description).toBe('c2');
  await expectSoundCommits();
});

it('rebase()', async () => {
  const c = await make('c', { h: 'h\n' }, [a]);
  await jj.rebase({ changeId: c, newParent: b });
  await revert(await last());
  expect((await get(c)).parents).toEqual([a]);
  expect(await files(c)).not.toHaveProperty('g');
  expect(fs.existsSync(at('g'))).toBe(false);
  await expectSoundCommits();
});

it('new(): goes back, and abandons the change when nobody used it', async () => {
  await jj.new({ parents: [a] });
  const c = jj.workingCopy.getCurrentChangeId();
  await revert(await last());
  expect(jj.workingCopy.getCurrentChangeId()).toBe(b);
  expect((await get(c)).abandoned).toBe(true);
  expect(fs.readFileSync(at('g'), 'utf8')).toBe('g\n');
});

it('new(): keeps the change when it has something, also from disk', async () => {
  await jj.new({ parents: [a] });
  const operation = await last();
  const c = jj.workingCopy.getCurrentChangeId();
  fs.writeFileSync(at('h'), 'work\n');
  await revert(operation);
  expect(jj.workingCopy.getCurrentChangeId()).toBe(b);
  expect((await get(c)).abandoned).toBeFalsy();
  expect(await files(c)).toHaveProperty('h', 'work\n');
  expect(fs.existsSync(at('h'))).toBe(false);
});

describe('is refused, and changes nothing', () => {
  it.each([
    [
      'a description that was changed again',
      () => jj.describe({ changeId: a, message: 'two' }),
      () => jj.describe({ changeId: a, message: 'three' }),
    ],
    [
      'a bookmark that was moved again',
      () => jj.bookmark.create({ name: 'x', changeId: a }),
      () => jj.bookmark.move({ name: 'x', to: b }),
    ],
    [
      'a squash into a change that was edited since',
      async () => {
        const c = await make('c', { h: 'h\n' }, [a]);
        await jj.edit({ changeId: b });
        await jj.squash({ source: c, into: a });
      },
      async () => {
        await jj.edit({ changeId: a });
        await jj.write({ path: 'f', data: 'later\n' });
        await jj.describe({ message: 'a' });
      },
    ],
    [
      'edit(), after another change was checked out',
      () => jj.edit({ changeId: a }),
      () => jj.new(),
    ],
    ['write()', () => jj.write({ path: 'g', data: 'x\n' }), () => jj.status()],
    ['undo()', () => jj.undo(), () => {}],
    ['sparse.set()', () => jj.sparse.set({ patterns: ['f'] }), () => jj.sparse.reset()],
  ])('%s', async (_, run, then) => {
    await run();
    const operation = await last();
    await then();
    const before = await state();
    await expect(revert(operation)).rejects.toMatchObject(refused);
    expect(await state()).toEqual(before);
  });
});
