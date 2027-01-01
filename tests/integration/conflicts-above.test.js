/**
 * squash() and rebase() that end in a conflict, with changes above (issue #114).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const text = (...lines) => `${lines.join('\n')}\n`;
const base = text(1, 2, 3, 4, 5);
const inA = text(1, 2, 'A', 4, 5);
const inS = text(1, 2, 'S', 4, 5);
const markers = `<<<<<<< ours\n${inA}=======\n${inS}>>>>>>> theirs`;

let dir;
let jj;
let warn;
let ids;

const change = (name) => jj.graph.getChange(ids[name]);
const recorded = async (names, file = 'f') => {
  const result = {};
  for (const name of names) {
    const { fileSnapshot, commitId } = await change(name);
    result[name] = fileSnapshot[file];
    const { blob } = await git.readBlob({ fs, dir, oid: commitId, filepath: file });
    expect(Buffer.from(blob).toString()).toBe(result[name]);
  }
  return result;
};
const onDisk = (file = 'f') => fs.readFileSync(path.join(dir, file), 'utf8');

/** Each one: name, name of the parent, files that it writes. */
const build = async (steps) => {
  ids = {};
  for (const [name, parent, written] of steps) {
    if (parent) await jj.new({ parents: [ids[parent]] });
    for (const [file, data] of Object.entries(written)) await jj.write({ path: file, data });
    ids[name] = (await jj.describe({ message: name })).changeId;
  }
};

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conflicts-above-'));
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each([
  ['rebase()', () => jj.rebase({ changeId: ids.a, newParent: ids.s })],
  ['squash()', () => jj.squash({ source: ids.s, dest: ids.a })],
])('%s with a conflict', (_, run) => {
  const inB = text(1, 2, 'A', 4, 'B');
  const inC = text(1, 2, 'C', 4, 'B');

  it('leaves the versions of the changes above that edit the file', async () => {
    await build([
      ['o', null, { f: base }],
      ['s', 'o', { f: inS }],
      ['a', 'o', { f: inA }],
      ['b', 'a', { f: inB }],
      ['c', 'b', { f: inC }],
    ]);
    const { conflicts } = await run();
    const both = [
      { path: 'f', changes: [ids.a] },
      { path: 'f', changes: [ids.b], files: { right: { f: markers } } },
    ];
    expect(conflicts).toMatchObject(both);
    expect(await recorded(['a', 'b', 'c'])).toEqual({ a: markers, b: inB, c: inC });

    const [{ conflictId }] = await jj.conflicts.list();
    await jj.conflicts.resolve({ conflictId, resolution: 'both\n' });
    // Not the markers, which 'theirs' would put into the change.
    expect(await jj.conflicts.list()).toMatchObject([
      { changeId: ids.b, files: { right: { f: 'both\n' } }, sides: { right: 'both\n' } },
    ]);
    expect(await recorded(['a', 'b', 'c'])).toEqual({ a: 'both\n', b: inB, c: inC });
    expect(onDisk()).toBe(inC);
    await jj.undo();
    expect(await recorded(['a', 'b', 'c'])).toEqual({ a: markers, b: inB, c: inC });
    expect(await jj.conflicts.list()).toMatchObject(both);
  });

  it.each([
    ['resolve()', (conflictId) => jj.conflicts.resolve({ conflictId, resolution: inS })],
    ['resolveAll()', () => jj.conflicts.resolveAll({ strategy: 'theirs' })],
  ])('names the changes above that inherit it, and %s reaches them', async (__, resolve) => {
    await build([
      ['o', null, { f: base }],
      ['s', 'o', { f: inS }],
      ['a', 'o', { f: inA }],
      ['b', 'a', { g: 'b' }],
      ['c', 'b', { h: 'c' }],
    ]);
    const names = ['a', 'b', 'c'];
    const all = (value) => ({ a: value, b: value, c: value });
    const { conflicts } = await run();
    expect(conflicts[0].changes.sort()).toEqual(names.map((name) => ids[name]).sort());
    expect(await recorded(names)).toEqual(all(markers));
    const [conflict] = await jj.conflicts.list();
    expect(conflict.changes).toHaveLength(3);
    expect((await jj.status()).conflicts[0].changes).toHaveLength(3);

    await jj.bookmark.set({ name: 'top', target: ids.c });
    await jj.git.export();
    for (const name of names) {
      const warning = `Change ${ids[name].slice(0, 8)} has an unresolved conflict`;
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${warning}.*: f$`)));
    }

    await resolve(conflict.conflictId);
    expect(await recorded(names)).toEqual(all(inS));
    expect(onDisk()).toBe(inS);
    warn.mockClear();
    await jj.git.export();
    expect(warn).not.toHaveBeenCalled();

    const steps = (await jj.operations.list()).findIndex(({ description }) =>
      description.startsWith('resolve')
    );
    await jj.operations.restore({ operation: (await jj.operations.list())[steps].parents[0] });
    expect(await recorded(names)).toEqual(all(markers));
    expect(await jj.conflicts.list()).toHaveLength(1);
  });

  it('describe() after an edit by hand leaves no markers above', async () => {
    await build([
      ['o', null, { f: base }],
      ['s', 'o', { f: inS }],
      ['a', 'o', { f: inA }],
      ['b', 'a', { f: inB }],
    ]);
    await run();
    await jj.edit({ changeId: ids.a });
    fs.writeFileSync(path.join(dir, 'f'), 'by hand\n');
    await jj.status();
    expect(await recorded(['a', 'b'])).toEqual({ a: 'by hand\n', b: inB });
  });

  it('does not put two new files with one name together', async () => {
    await build([
      ['o', null, { other: 'o' }],
      ['s', 'o', { f: '# S\ntext S\n' }],
      ['a', 'o', { other: 'a' }],
      ['b', 'a', { f: '# B\ntext B\n' }],
    ]);
    const { conflicts } = await run();
    expect(conflicts).toMatchObject([{ type: 'add-add', path: 'f', changeId: ids.b }]);
    expect(await recorded(['a', 'b'])).toEqual({ a: '# S\ntext S\n', b: '# B\ntext B\n' });
  });
});

it('rebase() records what is on disk in its own operation', async () => {
  await build([
    ['o', null, { f: base }],
    ['s', 'o', { s: 's' }],
    ['a', 'o', { a: 'a' }],
  ]);
  const before = (await jj.operations.list()).length;
  fs.writeFileSync(path.join(dir, 'f'), inA);
  fs.writeFileSync(path.join(dir, 'new'), 'new');
  await jj.rebase({ changeId: ids.a, newParent: ids.s });
  expect(await jj.operations.list()).toHaveLength(before + 1);
  expect((await change('a')).fileSnapshot).toMatchObject({ f: inA, new: 'new', s: 's' });

  await jj.undo();
  expect((await change('a')).parents).toEqual([ids.o]);
  expect([onDisk(), onDisk('new'), fs.existsSync(path.join(dir, 's'))]).toEqual([
    inA,
    'new',
    false,
  ]);
  await jj.describe({ message: 'a' });
  expect((await change('a')).fileSnapshot).toMatchObject({ f: inA, new: 'new', a: 'a' });
});
