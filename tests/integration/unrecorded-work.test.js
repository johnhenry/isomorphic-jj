/**
 * Work that no change has yet, and an operation that replaces files on disk. Nothing
 * may be lost, whether it came from write() or from another program.
 */

import fs from 'fs';
import http from 'isomorphic-git/http/node';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const user = { userName: 'T', userEmail: 't@example.com' };

let dir;
let jj;
/** Changes by name: root, side (on root), below (on root), top (on below, checked out). */
let id;

const files = () => {
  const names = fs.readdirSync(dir).filter((name) => !name.startsWith('.'));
  return Object.fromEntries(
    names.map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')])
  );
};
const filesOf = async (changeId) => {
  const { fileSnapshot } = await jj.graph.getChange(changeId);
  const named = Object.entries(fileSnapshot).filter(([name]) => !name.startsWith('.'));
  return Object.fromEntries(named);
};
const current = () => jj.workingCopy.getCurrentChangeId();

const start = async (options) => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-unrecorded-')));
  jj = await createJJ({ fs, dir, ...options });
  await (options.git ? jj.git.init(user) : jj.init(user));
  id = { root: current() };
  await jj.write({ path: 'a', data: '1\n2\n3\n' });
  await jj.describe({ message: 'root' });
  await jj.new();
  id.side = current();
  await jj.write({ path: 'side', data: 's\n' });
  await jj.describe({ message: 'side' });
  await jj.new({ parents: [id.root] });
  id.below = current();
  await jj.write({ path: 'below', data: 'b\n' });
  await jj.describe({ message: 'below' });
  await jj.new();
  id.top = current();
};

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const OPERATIONS = {
  'squash()': () => jj.squash(),
  'squash() into another': () => jj.squash({ source: id.top, dest: id.root }),
  'squash() of the parent': () => jj.squash({ source: id.below, dest: id.root }),
  'rebase()': () => jj.rebase({ changeId: id.top, newParent: id.side }),
  'moveChange()': () => jj.moveChange({ changeId: id.top, newParent: id.root }),
  'absorb()': () => jj.absorb(),
  'split()': () => jj.split({ changeId: id.top }),
  'abandon() of the parent': () => jj.abandon({ changeId: id.below }),
  'new()': () => jj.new(),
};

describe.each([
  ['with Git', { git, http }],
  ['without Git', {}],
  ['without automatic snapshots', { autoSnapshot: false }],
])('work that is not recorded, %s', (_, options) => {
  beforeEach(() => start(options));

  const puts = {
    'write()': (name, data) => jj.write({ path: name, data }),
    'another program': (name, data) => fs.writeFileSync(path.join(dir, name), data),
  };
  const cases = Object.keys(puts).flatMap((how) =>
    Object.keys(OPERATIONS).map((operation) => [operation, how])
  );

  it.each(cases)('is still there after %s, made by %s', async (operation, how) => {
    await puts[how]('new', 'NEW');
    await puts[how]('a', 'EDITED\n2\n3\n');
    await OPERATIONS[operation]();
    expect(files()).toMatchObject({ new: 'NEW', a: 'EDITED\n2\n3\n' });
  });

  it('is in the change that squash() makes', async () => {
    await jj.write({ path: 'new', data: 'NEW' });
    await jj.remove({ path: 'below' });
    await jj.squash();
    expect(await filesOf(id.below)).toEqual({ a: '1\n2\n3\n', new: 'NEW' });
    await jj.undo();
    expect(files()).toEqual({ a: '1\n2\n3\n', new: 'NEW' });
    expect(await filesOf(id.below)).toEqual({ a: '1\n2\n3\n', below: 'b\n' });
    expect(await filesOf(id.top)).toEqual({ a: '1\n2\n3\n', new: 'NEW' });
  });

  it('conflicts with what rebase() brings, instead of giving way to it', async () => {
    await jj.write({ path: 'side', data: 'mine\n' });
    const { conflicts } = await jj.rebase({ changeId: id.top, newParent: id.side });
    expect(conflicts.map((conflict) => conflict.path)).toEqual(['side']);
    expect(files().side).toContain('mine\n');
  });

  it('squash() into the change that is checked out puts the files on disk', async () => {
    await jj.write({ path: 'new', data: 'NEW' });
    await jj.squash({ source: id.side, dest: id.top });
    const all = { a: '1\n2\n3\n', below: 'b\n', new: 'NEW', side: 's\n' };
    expect(files()).toEqual(all);
    await jj.describe({ message: 'top' });
    expect(await filesOf(id.top)).toEqual(all);
    expect(files()).toEqual(all);
  });

  it('adds no operation when everything is recorded', async () => {
    await jj.write({ path: 'new', data: 'NEW' });
    await jj.describe({ message: 'top' });
    const before = (await jj.operations.list()).length;
    await jj.squash();
    expect((await jj.operations.list()).length).toBe(before + 1);
  });
});
