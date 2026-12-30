/**
 * redo() after other operations (issue #122), and undo() of operations.restore() with an
 * ignored file in the way (issue #133).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const user = { userName: 'T', userEmail: 't@example.com' };
const nothing = { code: 'NOTHING_TO_REDO' };
let dir;
let jj;
const at = (name) => path.join(dir, name);
const read = (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8') : null);
const count = async () => (await jj.operations.list()).length;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-redo-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('redo()', () => {
  beforeEach(async () => {
    jj = await createJJ({ fs, dir });
    await jj.init(user);
    await jj.write({ path: 'f', data: '1' });
    await jj.describe({ message: 'one' });
    await jj.new({ message: 'two' });
  });

  it('refuses after newer work, and changes nothing', async () => {
    await jj.undo();
    await jj.write({ path: 'f', data: '2' });
    await jj.describe({ message: 'other' });
    await jj.write({ path: 'new', data: '3' });
    await jj.new({ message: 'three' });
    const before = [await count(), await jj.log()];
    await expect(jj.redo()).rejects.toMatchObject(nothing);
    expect([await count(), await jj.log()]).toEqual(before);
    expect([read('f'), read('new')]).toEqual(['2', '3']);
  });

  it('takes back only an undo() after the newer work', async () => {
    await jj.undo();
    await jj.write({ path: 'f', data: '2' });
    await jj.undo();
    expect(read('f')).toBe('1');
    await jj.redo();
    expect(read('f')).toBe('2');
    await expect(jj.redo()).rejects.toMatchObject(nothing);
    expect(read('f')).toBe('2');
  });

  it('works several times in a row, also with an edit on disk in between', async () => {
    await jj.undo();
    await jj.undo();
    fs.writeFileSync(at('note'), 'mine');
    await jj.redo();
    await jj.redo();
    expect((await jj.log()).some((change) => change.description === 'two')).toBe(true);
    await expect(jj.redo()).rejects.toMatchObject(nothing);
  });
});

/** @returns The operation in which `e` has a file and an ignored one. Both are gone after it. */
const withDirectory = async () => {
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init(user);
  await jj.write({ path: '.gitignore', data: '.jj/\n.env\n' });
  await jj.write({ path: 'e/x', data: 'x' });
  await jj.write({ path: 'e/.env', data: 'secret' });
  await jj.describe({ message: 'directory' });
  const recorded = (await jj.operations.list())[0].id;
  await jj.remove({ path: 'e/x' });
  await jj.remove({ path: 'e/.env' });
  return recorded;
};

it.each([
  ['ignored', 'e/.env'],
  ['new', 'e/note'],
])('undo() of operations.restore() keeps a file of the user that is %s', async (_, name) => {
  const recorded = await withDirectory();
  fs.mkdirSync(at('e'), { recursive: true });
  fs.writeFileSync(at(name), 'mine');
  await jj.operations.restore({ operation: recorded });
  await jj.undo();
  expect([read(name), read('e/x')]).toEqual(['mine', null]);
  await jj.redo();
  await jj.undo();
  expect([read(name), read('e/x')]).toEqual(['mine', null]);
});

it('undo() of operations.restore() makes room for a file that it replaced', async () => {
  const recorded = await withDirectory();
  fs.rmSync(at('e'), { recursive: true, force: true });
  await jj.write({ path: 'e', data: 'a file' });

  await jj.operations.restore({ operation: recorded });
  const isBack = read('e/.env');
  const { restoredState } = await jj.undo();
  expect(restoredState.notRestored).toBeUndefined();
  expect(read('e')).toBe('a file');
  await jj.redo();
  expect([read('e/x'), read('e/.env')]).toEqual(['x', isBack]);
  await jj.undo();
  expect(read('e')).toBe('a file');
});
