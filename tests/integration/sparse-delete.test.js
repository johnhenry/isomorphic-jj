/**
 * Files outside the sparse patterns are deleted from disk, as jj does, and nothing is lost
 * (issue #78).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { jest } from '@jest/globals';
import { createJJ } from '../../src/index.js';

const D = { patterns: ['d/**'] };

let dir;
let jj;
let one;
let two;
let warn;
const at = (name) => path.join(dir, name);
const put = (name, data) => {
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  fs.writeFileSync(at(name), data);
};
/** Everything there, with a slash for an empty directory. */
const disk = () => {
  const found = {};
  const walk = (place) => {
    const names = fs.readdirSync(at(place));
    if (names.length === 0 && place) found[`${place}/`] = null;
    for (const name of names) {
      const file = place ? `${place}/${name}` : name;
      if (['.git', '.jj'].includes(file)) continue;
      if (fs.lstatSync(at(file)).isDirectory()) walk(file);
      else found[file] = fs.readFileSync(at(file), 'utf8');
    }
  };
  walk('');
  return found;
};
const recorded = async (changeId = jj.workingCopy.getCurrentChangeId()) =>
  (await jj.graph.getChange(changeId)).fileSnapshot;
const open = async (options) => {
  jj = await createJJ({ fs, dir, git, ...options });
};
const setOperation = async () => {
  const operations = await jj.operations.list();
  return operations.findIndex(({ description }) => description.startsWith('sparse set'));
};

const ONE = { 'a.txt': 'a1', 'd/in': 'i1', 'x/y/z': 'z1' };
const TWO = { 'a.txt': 'a2', 'd/in': 'i2', new: 'n2', 'x/y/z': 'z1' };

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sparse-delete-')));
  await open();
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  fs.rmSync(at('.gitignore'), { force: true });
  for (const [name, data] of Object.entries(ONE)) put(name, data);
  one = (await jj.describe({ message: 'one' })).changeId;
  await jj.new();
  for (const [name, data] of Object.entries(TWO)) put(name, data);
  two = (await jj.describe({ message: 'two' })).changeId;
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('set() deletes them with their directories, and the changes keep them', async () => {
  expect(await jj.sparse.set(D)).toEqual(D);
  expect(disk()).toEqual({ 'd/in': 'i2' });
  expect(await recorded()).toEqual(TWO);
  await jj.new();
  await jj.edit({ changeId: one });
  expect(disk()).toEqual({ 'd/in': 'i1' });
  put('d/in', 'edited');
  await jj.describe({ message: 'one again' });
  expect(await recorded(one)).toEqual({ ...ONE, 'd/in': 'edited' });
  const { commitId } = await jj.graph.getChange(one);
  expect(await git.listFiles({ fs, dir, ref: commitId })).toEqual(Object.keys(ONE));
});

const back = {
  'undo()': () => jj.undo(),
  'reset()': () => jj.sparse.reset(),
  'add()': () => jj.sparse.add({ patterns: ['**'] }),
  'operations.restore()': async () => {
    const operations = await jj.operations.list();
    await jj.operations.restore({ operation: operations[(await setOperation()) + 1].id });
  },
};
describe.each(Object.keys(back))('%s', (name) => {
  it('brings them back, and undo() and redo() of it work', async () => {
    fs.chmodSync(at('a.txt'), 0o600);
    const { mode } = fs.statSync(at('a.txt'));
    await jj.sparse.set(D);
    await back[name]();
    expect(disk()).toEqual(TWO);
    expect(fs.statSync(at('a.txt')).mode).toBe(mode);
    expect((await jj.status()).notRecorded || []).toEqual([]);
    expect(await recorded()).toEqual(TWO);
    if (name === 'undo()') await jj.redo();
    else await jj.undo();
    expect(disk()).toEqual({ 'd/in': 'i2' });
    if (name === 'undo()') await jj.undo();
    else await jj.redo();
    expect(disk()).toEqual(TWO);
    expect(await recorded()).toEqual(TWO);
  });

  it('brings them back with an edit and a new file that set() recorded', async () => {
    put('a.txt', 'edited');
    put('e/untracked', 'u');
    await jj.sparse.set(D);
    expect(disk()).toEqual({ 'd/in': 'i2' });
    const all = { ...TWO, 'a.txt': 'edited', 'e/untracked': 'u' };
    expect(await recorded()).toEqual(all);
    await back[name]();
    expect(disk()).toEqual(all);
    expect(await recorded()).toEqual(all);
  });

  it('leaves what somebody put there meanwhile', async () => {
    await jj.sparse.set(D);
    put('a.txt', 'by hand');
    await back[name]();
    expect(disk()).toEqual({ ...TWO, 'a.txt': 'by hand' });
    expect((await recorded())['a.txt']).toBe('a2');
    if (name === 'undo()') await jj.redo();
    else await jj.undo();
    expect(disk()['a.txt']).toBe('by hand');
  });
});

it('undo() of reset() leaves an edit that no change has', async () => {
  await jj.sparse.set(D);
  await jj.sparse.reset();
  put('a.txt', 'only here');
  const { restoredState } = await jj.undo();
  expect(await jj.sparse.list()).toEqual(D.patterns);
  expect(disk()).toEqual({ 'a.txt': 'only here', 'd/in': 'i2' });
  expect(restoredState.notRestored).toEqual(['a.txt']);
});

it.each(['merge', 'new', 'edit', 'undo'])('%s does not touch a file put there', async (command) => {
  const side = (await jj.new({ parents: [one] })).changeId;
  await jj.write({ path: 'd/side', data: 's' });
  await jj.new({ parents: [two] });
  await jj.sparse.set(D);
  await jj.new();
  put('a.txt', 'only here');
  if (command === 'merge') await jj.merge({ source: side });
  if (command === 'new') await jj.new({ parents: [one] });
  if (command === 'edit') await jj.edit({ changeId: one });
  if (command === 'undo') await jj.undo();
  expect(disk()['a.txt']).toBe('only here');
  await jj.undo();
  await jj.sparse.reset();
  expect(disk()['a.txt']).toBe('only here');
});

it('leaves ignored files and .gitignore files, whose rules go on', async () => {
  put('.gitignore', '.env\n');
  put('.env', 'PRIVATE');
  put('x/.env', 'PRIVATE');
  put('d/.env', 'PRIVATE');
  await jj.sparse.set(D);
  const there = { '.env': 'PRIVATE', 'x/.env': 'PRIVATE', 'd/.env': 'PRIVATE', 'd/in': 'i2' };
  expect(disk()).toEqual({ ...there, '.gitignore': '.env\n' });
  // Also when it is gone, and in another change than the one that had it on disk.
  fs.rmSync(at('.gitignore'));
  await jj.describe({ message: 'two again' });
  await jj.new();
  await jj.describe({ message: 'three' });
  expect(Object.keys(await recorded())).not.toContain('d/.env');
  await jj.sparse.reset();
  expect(Object.keys(await recorded())).not.toContain('d/.env');
  expect(disk()).toEqual({ ...TWO, ...there, '.gitignore': '.env\n' });
});

it('with autoSnapshot: false, leaves files that nothing tracks', async () => {
  await open({ autoSnapshot: false });
  put('untracked', 'u');
  put('a.txt', 'edited');
  await jj.sparse.set(D);
  expect(disk()).toEqual({ 'd/in': 'i2', untracked: 'u' });
  expect(await recorded()).toEqual({ ...TWO, 'a.txt': 'edited' });
});

it('leaves what another program writes while set() runs', async () => {
  const { unlink } = fs.promises;
  const { recordOperation } = jj.oplog;
  jj.oplog.recordOperation = async function (operation) {
    const result = await recordOperation.call(this, operation);
    if (operation.description.startsWith('sparse set')) put('a.txt', 'just now');
    return result;
  };
  const result = await jj.sparse.set(D);
  expect(fs.promises.unlink).toBe(unlink);
  expect(result.notRestored).toEqual(['a.txt']);
  expect(disk()).toEqual({ 'a.txt': 'just now', 'd/in': 'i2' });
  expect((await recorded())['a.txt']).toBe('a2');
});

it('a link is deleted, and not what it leads to', async () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'sparse-target-'));
  try {
    fs.writeFileSync(path.join(target, 'theirs'), 't');
    try {
      fs.symlinkSync(target, at('link'), 'junction');
    } catch (error) {
      if (error.code === 'EPERM') return; // Windows without the right to make links
      throw error;
    }
    await jj.status();
    await jj.sparse.set(D);
    expect(fs.readdirSync(target)).toEqual(['theirs']);
    expect(fs.existsSync(at('link'))).toBe(false);
    await jj.undo();
    expect(fs.readdirSync(at('link'))).toEqual(['theirs']);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

describe('when the process ends halfway', () => {
  // Files are slow on Windows and macOS, and each step starts over.
  const STEP = { win32: 5, darwin: 3 }[process.platform] || 1;
  class Stop extends Error {}
  /** An fs that stops at the nth write, delete or rename, as when the process is killed. */
  const stopping = (limit) => {
    let count = 0;
    const promises = Object.create(fs.promises);
    for (const name of ['writeFile', 'rename', 'unlink', 'mkdir', 'rmdir', 'appendFile']) {
      promises[name] = async (...args) => {
        if (++count > limit) throw new Stop(`stopped at ${name}`);
        return fs.promises[name](...args);
      };
    }
    return { ...fs, promises };
  };
  const commands = {
    set: () => jj.sparse.set(D),
    reset: () => jj.sparse.reset(),
    'undo of set': () => jj.undo(),
    'undo of reset': () => jj.undo(),
  };

  it.each(Object.keys(commands))(
    '%s loses nothing at any point',
    async (name) => {
      if (name !== 'set') await jj.sparse.set(D);
      if (name === 'undo of reset') await jj.sparse.reset();
      const saved = `${dir}-saved`;
      fs.cpSync(dir, saved, { recursive: true });
      try {
        let isDone = false;
        let limit = 0;
        for (; !isDone; limit += STEP) {
          fs.rmSync(dir, { recursive: true, force: true });
          fs.cpSync(saved, dir, { recursive: true });
          jj = await createJJ({ fs: stopping(limit), dir, git });
          isDone = await commands[name]().then(
            () => limit > 0,
            () => false
          );
          fs.rmSync(at('.jj/repo/lock'), { recursive: true, force: true });
          await open();
          await jj.status();
          await jj.describe({ message: 'after' });
          // No file has become a deletion or an edit in the change.
          expect({ limit, files: await recorded() }).toEqual({ limit, files: TWO });
          await jj.sparse.reset();
          expect({ limit, files: disk() }).toEqual({ limit, files: TWO });
          await jj.sparse.set(D);
          expect({ limit, files: disk() }).toEqual({ limit, files: { 'd/in': 'i2' } });
        }
        expect(limit).toBeGreaterThan(10); // it did stop halfway
      } finally {
        fs.rmSync(saved, { recursive: true, force: true });
      }
    },
    240000
  );

  (process.platform === 'win32' ? it.skip : it)(
    'a file is executable as soon as it is there',
    async () => {
      fs.chmodSync(at('a.txt'), 0o755);
      await jj.describe({ message: 'two' });
      await jj.sparse.set(D);
      const saved = `${dir}-saved`;
      fs.cpSync(dir, saved, { recursive: true });
      try {
        let isDone = false;
        let limit = 0;
        for (; !isDone; limit += STEP) {
          fs.rmSync(dir, { recursive: true, force: true });
          fs.cpSync(saved, dir, { recursive: true });
          jj = await createJJ({ fs: stopping(limit), dir, git });
          isDone = await jj.sparse.reset().then(
            () => limit > 0,
            () => false
          );
          const mode = fs.existsSync(at('a.txt')) && fs.statSync(at('a.txt')).mode & 0o111;
          expect({ limit, mode }).toEqual({ limit, mode: mode === false ? false : 0o111 });
          fs.rmSync(at('.jj/repo/lock'), { recursive: true, force: true });
          await open();
          await jj.describe({ message: 'after' });
          const { executables } = await jj.graph.getChange(two);
          expect({ limit, executables }).toEqual({ limit, executables: ['a.txt'] });
        }
        expect(limit).toBeGreaterThan(10);
      } finally {
        fs.rmSync(saved, { recursive: true, force: true });
      }
    },
    240000
  );
});
