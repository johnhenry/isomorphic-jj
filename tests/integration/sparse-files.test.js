/**
 * What the sparse patterns do to the files of a change and to those on disk (issue #78).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { jest } from '@jest/globals';
import { createJJ } from '../../src/index.js';

const SRC = { patterns: ['src/**'] };
const outside = { code: 'FILE_NOT_IN_SPARSE' };

let dir;
let jj;
let one;
let two;
const at = (name) => path.join(dir, name);
const onDisk = () =>
  Object.fromEntries(
    ['README', 'src/a']
      .filter((name) => fs.existsSync(at(name)))
      .map((name) => [name, fs.readFileSync(at(name), 'utf8')])
  );
const recorded = async (changeId = jj.workingCopy.getCurrentChangeId()) =>
  (await jj.graph.getChange(changeId)).fileSnapshot;
const describeAs = async (message, files) => {
  for (const [name, data] of Object.entries(files)) await jj.write({ path: name, data });
  return (await jj.describe({ message })).changeId;
};
const open = async () => {
  jj = await createJJ({ fs, dir });
  return jj;
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparse-'));
  await (await open()).init({ userName: 'T', userEmail: 't@example.com' });
  one = await describeAs('one', { README: 'r1', 'src/a': 'a1' });
  await jj.new();
  two = await describeAs('two', { README: 'r2', 'src/a': 'a2' });
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a change keeps its files outside the patterns', () => {
  it('whatever is recorded, and puts nothing outside on disk', async () => {
    await jj.sparse.set(SRC);
    const r2 = (rest) => ({ README: 'r2', ...rest });
    expect(await jj.status()).toMatchObject({ added: [], modified: [], removed: [] });
    expect(await recorded()).toEqual(r2({ 'src/a': 'a2' }));

    await jj.new({ message: 'three' });
    await jj.write({ path: 'src/a', data: 'a3' });
    await jj.snapshot();
    expect(await recorded()).toEqual(r2({ 'src/a': 'a3' }));
    await jj.describe({ message: 'three' });
    expect(await recorded()).toEqual(r2({ 'src/a': 'a3' }));
    expect((await jj.show({ change: two })).fileSnapshot).toEqual(r2({ 'src/a': 'a2' }));

    await jj.edit({ changeId: one });
    expect(onDisk()).toEqual({ 'src/a': 'a1' });
    expect(await recorded()).toEqual({ README: 'r1', 'src/a': 'a1' });
    await jj.status();
    expect(await recorded(one)).toEqual({ README: 'r1', 'src/a': 'a1' });
    await jj.undo();
    expect(onDisk()).toEqual({ 'src/a': 'a3' });
  });

  it('absorb() does not take them for deleted', async () => {
    await jj.new();
    await jj.sparse.set(SRC);
    await jj.write({ path: 'src/a', data: 'absorbed' });
    await jj.absorb();
    expect(await recorded(two)).toEqual({ README: 'r2', 'src/a': 'absorbed' });
    expect(await recorded(one)).toEqual({ README: 'r1', 'src/a': 'a1' });
  });

  it('a file that another program changes or deletes there is not looked at', async () => {
    await jj.sparse.set(SRC);
    fs.writeFileSync(at('README'), 'mine');
    fs.writeFileSync(at('NEW'), 'new');
    await jj.status();
    await jj.new();
    await jj.edit({ changeId: one });
    await jj.edit({ changeId: two });
    expect(await recorded()).toEqual({ README: 'r2', 'src/a': 'a2' });
    expect(onDisk().README).toBe('mine');
    fs.unlinkSync(at('README'));
    await jj.status();
    expect(await recorded()).toEqual({ README: 'r2', 'src/a': 'a2' });
  });

  it('is so in the Git commits, also for a file that was deleted before', async () => {
    const other = path.join(dir, 'with-git');
    fs.mkdirSync(other);
    dir = other;
    jj = await createJJ({ fs, dir, git, http: {} });
    await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
    const files = async (id) => {
      const { commitId } = await jj.graph.getChange(id);
      return await git.listFiles({ fs, dir, ref: commitId });
    };
    await describeAs('one', { README: 'r1', OLD: 'old', 'src/a': 'a1' });
    await jj.new();
    await jj.remove({ path: 'OLD' });
    await jj.describe({ message: 'two' });
    await jj.sparse.set(SRC);
    const id = await describeAs('two', { 'src/a': 'a2' });
    expect(await files(id)).toEqual(['.gitignore', 'README', 'src/a']);
    await jj.new();
    const next = await describeAs('three', { 'src/b': 'b' });
    expect(await files(next)).toEqual(['.gitignore', 'README', 'src/a', 'src/b']);
  });
});

it('new() and edit() put no file outside the patterns on disk (issue #154)', async () => {
  await jj.sparse.set(SRC);
  await jj.new({ parents: [one] });
  expect(onDisk()).toEqual({ 'src/a': 'a1' });
  await jj.edit({ changeId: two });
  await jj.edit({ changeId: one });
  expect(onDisk()).toEqual({ 'src/a': 'a1' });
  expect(await recorded(one)).toEqual({ README: 'r1', 'src/a': 'a1' });
  await jj.sparse.reset();
  expect(onDisk()).toEqual({ README: 'r1', 'src/a': 'a1' });
});

it('an edited file outside is not replaced by a file with the name of its directory', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await jj.new({ parents: [one] });
  const file = await describeAs('file', { x: 'file' });
  await jj.new({ parents: [one] });
  await describeAs('directory', { 'x/y': 'y' });
  await jj.sparse.set({ patterns: ['x', 'src/**'] });
  fs.mkdirSync(at('x'));
  fs.writeFileSync(at('x/y'), 'only here');
  await jj.edit({ changeId: file });
  expect(fs.readFileSync(at('x/y'), 'utf8')).toBe('only here');
});

it('takes in what 2.2.0 recorded in the commit only', async () => {
  const other = path.join(dir, 'with-git');
  fs.mkdirSync(other);
  dir = other;
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  one = await describeAs('one', { README: 'r1', 'src/a': 'a1' });
  await jj.sparse.set(SRC);
  const { commitId } = await jj.graph.getChange(one);
  const { oid } = await git.readBlob({ fs, dir, oid: commitId, filepath: 'README' });
  const store = path.join(dir, '.jj/repo/store/graph.json');
  const graph = JSON.parse(fs.readFileSync(store, 'utf8'));
  const change = graph.changes[one];
  delete change.fileSnapshot.README;
  change.outsideSparse = { README: { oid, mode: '100644' } };
  fs.writeFileSync(store, JSON.stringify(graph));
  fs.writeFileSync(at('README'), 'an old one');

  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jj = await createJJ({ fs, dir, git, http: {} });
  expect((await jj.sparse.reset()).notRestored).toEqual(['README']);
  expect((await recorded(one)).README).toBe('r1');
  fs.unlinkSync(at('README'));
  await jj.undo();
  await jj.sparse.reset();
  expect((await recorded(one)).README).toBe('r1');
  expect(onDisk().README).toBe('r1');
});

describe('files that get inside the patterns again', () => {
  // The case in the issue: README ended as "r1" in change two.
  it.each([
    ['reset()', () => jj.sparse.reset()],
    ['clear()', () => jj.sparse.clear()],
    ['add()', () => jj.sparse.add({ patterns: ['README'] })],
    ['set()', () => jj.sparse.set({ patterns: ['README', 'src/**'] })],
    ['remove() of the last one', () => jj.sparse.remove(SRC)],
    ['undo()', () => jj.undo()],
  ])('%s keeps the content of the change', async (name, widen) => {
    if (name !== 'undo()') {
      await jj.edit({ changeId: one });
      await jj.edit({ changeId: two });
    }
    await jj.sparse.set(SRC);
    if (name !== 'undo()') {
      await jj.edit({ changeId: one });
      await jj.status();
      expect(onDisk()).toEqual({ 'src/a': 'a1' });
    }
    const change = jj.workingCopy.getCurrentChangeId();
    const files = await recorded();
    await open();
    await widen();
    expect(onDisk()).toEqual(files);
    await jj.status();
    expect(await recorded(change)).toEqual(files);
    expect(await recorded(two)).toEqual({ README: 'r2', 'src/a': 'a2' });
  });

  it('is written again, and not when the change has none', async () => {
    await jj.new();
    await jj.remove({ path: 'README' });
    const three = await describeAs('three', {});
    await jj.edit({ changeId: two });
    await jj.sparse.set(SRC);
    await jj.sparse.reset();
    expect(onDisk()).toEqual({ README: 'r2', 'src/a': 'a2' });

    await jj.sparse.set(SRC);
    await jj.edit({ changeId: three });
    expect(onDisk()).toEqual({ 'src/a': 'a2' });
    await jj.sparse.reset();
    expect(onDisk()).toEqual({ 'src/a': 'a2' });
    await jj.status();
    expect(await recorded(three)).toEqual({ 'src/a': 'a2' });
  });

  it('is left alone and reported when it was changed on disk meanwhile', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await jj.sparse.set(SRC);
    fs.writeFileSync(at('README'), 'mine');
    expect(await jj.sparse.reset()).toEqual({ patterns: [], notRestored: ['README'] });
    expect(warn.mock.calls.join()).toContain('README');
    expect(onDisk().README).toBe('mine');
    // It is the user's own, and the change keeps its version until somebody asks for this one.
    expect((await jj.status()).notRecorded).toEqual(['README']);
    await jj.snapshot();
    expect(await recorded()).toEqual({ README: 'r2', 'src/a': 'a2' });
    await jj.write({ path: 'README', data: 'mine', track: true });
    expect((await jj.status()).notRecorded).toEqual([]);
    await jj.snapshot();
    expect(await recorded()).toEqual({ README: 'mine', 'src/a': 'a2' });
    expect(await recorded(one)).toEqual({ README: 'r1', 'src/a': 'a1' });
  });

  it('works with undo(), redo() and operations.restore()', async () => {
    await jj.sparse.set(SRC);
    const [{ id: narrow }] = (await jj.operations.list()).filter((op) =>
      op.description.startsWith('sparse set')
    );
    await jj.edit({ changeId: one });
    await jj.sparse.reset();
    expect(onDisk()).toEqual({ README: 'r1', 'src/a': 'a1' });
    await jj.undo();
    expect(await jj.sparse.list()).toEqual(SRC.patterns);
    await jj.status();
    expect(await recorded(one)).toEqual({ README: 'r1', 'src/a': 'a1' });
    await jj.operations.restore({ operation: narrow });
    expect(await jj.sparse.list()).toEqual(SRC.patterns);
    await jj.sparse.reset();
    expect(onDisk()).toEqual({ README: 'r2', 'src/a': 'a2' });
    await jj.status();
    expect(await recorded(one)).toEqual({ README: 'r1', 'src/a': 'a1' });
    expect(await recorded(two)).toEqual({ README: 'r2', 'src/a': 'a2' });
  });

  it('content that no command has recorded yet is recorded before set()', async () => {
    await jj.write({ path: 'README', data: 'not recorded' });
    fs.writeFileSync(at('NEW'), 'new');
    await jj.sparse.set(SRC);
    expect(await recorded()).toEqual({ README: 'not recorded', NEW: 'new', 'src/a': 'a2' });
  });
});

describe('commands that would change a file outside', () => {
  it.each([
    ['write()', () => jj.write({ path: 'README', data: 'x' })],
    ['chmod()', () => jj.file.chmod({ path: 'README', mode: 0o755 })],
    ['remove()', () => jj.remove({ path: 'README' })],
    ['moveFile() from', () => jj.moveFile({ from: 'README', to: 'src/b' })],
    ['moveFile() to', () => jj.moveFile({ from: 'src/a', to: 'b' })],
    ['restore()', () => jj.restore({ from: one, paths: ['README'] })],
    ['merge()', () => jj.merge({ source: one })],
  ])('%s throws and changes nothing', async (name, run) => {
    if (name === 'merge()') {
      await jj.new({ parents: [one] });
      one = await describeAs('side', { README: 'side' });
      await jj.edit({ changeId: two });
    }
    await jj.sparse.set(SRC);
    const before = [onDisk(), await recorded()];
    await expect(run()).rejects.toMatchObject(outside);
    expect([onDisk(), await recorded()]).toEqual(before);
  });

  it('merge() and restore() of files inside work', async () => {
    await jj.new({ parents: [one] });
    const side = await describeAs('side', { 'src/b': 'b' });
    await jj.edit({ changeId: two });
    await jj.sparse.set(SRC);
    await jj.merge({ source: side });
    await jj.status();
    expect(await recorded()).toEqual({ README: 'r2', 'src/a': 'a2', 'src/b': 'b' });
    await jj.restore({ from: one });
    await jj.snapshot();
    expect(await recorded()).toEqual({ README: 'r2', 'src/a': 'a1', 'src/b': 'b' });
  });
});

it.each([undefined, ['README']])(
  'restore({ to }) also changes files outside, paths %j',
  async (paths) => {
    await jj.new();
    await jj.sparse.set(SRC);
    const before = onDisk();
    await jj.restore({ from: one, to: two, paths });
    expect((await recorded(two)).README).toBe('r1');
    expect(onDisk().README).toBe(before.README);
  }
);

describe('files outside stay on disk as they are', () => {
  const PATTERNS = { patterns: ['d/**'] };
  const HAND = {
    'a.txt': 'edited by hand',
    '.gitignore': 'own/',
    NEW: 'nothing has it',
    'e/f': 'e',
  };
  const others = () =>
    Object.fromEntries(
      Object.keys(HAND).map((name) => [
        name,
        fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8') : null,
      ])
    );
  let base;
  let side;
  let top;

  /** A base, a side change on it that adds d/y and e/g, and the working copy next to it. */
  const setUp = async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await jj.new({ parents: [one] });
    base = await describeAs('base', { 'a.txt': 'a', '.gitignore': '', 'd/x': 'x', 'e/f': 'e' });
    await jj.new();
    side = await describeAs('side', { 'd/y': 'y' });
    await jj.new({ parents: [base] });
    top = await describeAs('top', { 'd/z': 'z', 'd/x': 'x2' });
    await jj.sparse.set(PATTERNS);
    for (const [name, data] of Object.entries(HAND)) {
      fs.mkdirSync(path.dirname(at(name)), { recursive: true });
      fs.writeFileSync(at(name), data);
    }
  };

  const commands = {
    'merge()': () => jj.merge({ source: side }),
    'rebase()': () => jj.rebase({ changeId: top, newParent: side }),
    'squash()': () => jj.squash(),
    'squash() of another one': () => jj.squash({ source: side, dest: base }),
    'split()': () =>
      jj.split({ changeId: top, description1: '1', description2: '2', paths: ['d/z'] }),
    'restore()': () => jj.restore({ from: side }),
    'operations.restore()': async () => {
      const operations = await jj.operations.list();
      await jj.new({ parents: [side] });
      await jj.operations.restore({ operation: operations[0].id });
    },
    'undo() and redo()': async () => {
      await jj.new({ parents: [side] });
      await jj.undo();
      expect(others()).toEqual(HAND);
      await jj.redo();
    },
  };
  const next = {
    'new()': () => jj.new(),
    'new() somewhere else': () => jj.new({ parents: [one] }),
    'edit()': () => jj.edit({ changeId: base }),
    'undo()': () => jj.undo(),
    'undo() and redo()': async () => {
      await jj.undo();
      expect(others()).toEqual(HAND);
      await jj.redo();
    },
  };

  describe.each(Object.keys(commands))('after %s', (command) => {
    it.each(Object.keys(next))('and %s', async (then) => {
      await setUp();
      const files = await recorded(top);
      await commands[command]();
      expect(others()).toEqual(HAND);
      expect((await jj.workingCopy.listFiles()).filter((name) => !name.startsWith('d/'))).toEqual(
        []
      );
      await next[then]();
      expect(others()).toEqual(HAND);
      await jj.status();
      // Nor does the content on disk get into a change.
      expect((await recorded())['a.txt']).not.toBe(HAND['a.txt']);
      expect((await recorded(base))['a.txt']).toBe('a');
      if (command === 'merge()') expect((await recorded(top))['a.txt']).toBe(files['a.txt']);
    });
  });

  const isSet = ({ description }) => description.startsWith('sparse set');
  const back = {
    'undo()': () => jj.undo(),
    'new(), undo() and undo()': async () => {
      await jj.new();
      await jj.undo();
      await jj.undo();
    },
    'merge(), undo() and undo()': async () => {
      await jj.merge({ source: side });
      await jj.undo();
      await jj.undo();
    },
    'operations.restore()': async () => {
      const operations = await jj.operations.list();
      await jj.operations.restore({ operation: operations[operations.findIndex(isSet) + 1].id });
    },
    'new() and operations.restore()': async () => {
      await jj.new({ parents: [side] });
      const operations = await jj.operations.list();
      await jj.operations.restore({ operation: operations[operations.findIndex(isSet) + 1].id });
    },
    'reset()': () => jj.sparse.reset(),
  };

  it.each(Object.keys(back))('also when the patterns are gone after %s', async (name) => {
    await setUp();
    // Without the file that has the content of the change.
    const asLeft = { ...HAND, 'e/f': null };
    await back[name]();
    expect(await jj.sparse.list()).toEqual([]);
    expect(others()).toEqual(HAND);
    if (name === 'undo()') {
      await jj.redo();
      expect(await jj.sparse.list()).toEqual(PATTERNS.patterns);
      expect(others()).toEqual(asLeft);
      await jj.undo();
      expect(others()).toEqual(HAND);
    } else if (name.endsWith('operations.restore()')) {
      await jj.undo();
      expect(others()).toEqual(asLeft);
      await jj.redo();
      expect(others()).toEqual(HAND);
    }
    // The edits stay the user's own, and the change keeps its version.
    expect((await jj.status()).notRecorded).toEqual(expect.arrayContaining(['a.txt']));
    expect((await recorded(top))['a.txt']).toBe('a');
    await jj.new({ parents: [one] });
    expect(others()['a.txt']).toBe(HAND['a.txt']);
    await jj.edit({ changeId: top });
    expect(others()).toEqual(HAND);
  });

  it('also when a file has to take the place of their directory', async () => {
    await setUp();
    await jj.sparse.reset();
    await jj.new({ parents: [one] });
    const file = await describeAs('file', { x: 'file' });
    await jj.new({ parents: [one] });
    await describeAs('directory', { 'x/y': 'y' });
    await jj.sparse.set({ patterns: ['x', 'd/**'] });
    fs.mkdirSync(at('x'));
    fs.writeFileSync(at('x/y'), 'only here');
    await expect(jj.merge({ source: file })).rejects.toBeDefined();
    expect(fs.readFileSync(at('x/y'), 'utf8')).toBe('only here');
  });
});
