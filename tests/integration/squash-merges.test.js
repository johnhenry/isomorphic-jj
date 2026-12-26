/**
 * squash() merges when both changes edited a file, and operations that replace files
 * keep what is only on disk (issues #105 and #114).
 */

import { jest } from '@jest/globals';
import fs from 'fs';
import http from 'isomorphic-git/http/node';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const user = { userName: 'T', userEmail: 't@example.com' };

let dir;
let jj;

const put = (name, data) => fs.writeFileSync(path.join(dir, name), data);
const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
const onDisk = () =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .filter((name) => name !== '.git' && name !== '.jj')
      .map((name) => [name, read(name)])
  );
const current = () => jj.workingCopy.getCurrentChangeId();
const filesOf = async (changeId) => (await jj.graph.getChange(changeId)).fileSnapshot;
const make = async (files, parents) => {
  if (parents) await jj.new({ parents });
  for (const [file, data] of Object.entries(files)) await jj.write({ path: file, data });
  await jj.describe({ message: Object.keys(files).join() });
  return current();
};
const start = async (settings) => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-merges-')));
  jj = await createJJ({ fs, dir, git, http, ...settings });
  await jj.git.init(user);
};

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('squash() when both changes edited the file', () => {
  let root;
  beforeEach(async () => {
    await start();
    root = await make({ a: '1\n2\n3\n4\n5\n' });
  });

  it('puts edits to different lines together', async () => {
    const source = await make({ a: 'source\n2\n3\n4\n5\n' }, [root]);
    const dest = await make({ a: '1\n2\n3\n4\ndest\n' }, [root]);
    put('a', '1\n2\nnew\n4\ndest\n'); // not recorded yet
    const { conflicts } = await jj.squash({ source, dest });
    expect(conflicts).toEqual([]);
    expect(read('a')).toBe('source\n2\nnew\n4\ndest\n');
    expect(await filesOf(dest)).toHaveProperty('a', read('a'));
    await jj.undo();
    expect(read('a')).toBe('1\n2\nnew\n4\ndest\n');
  });

  it('records a conflict for the same line, which undo() takes away', async () => {
    const source = await make({ a: 'source\n2\n3\n4\n5\n' }, [root]);
    const dest = await make({ a: 'dest\n2\n3\n4\n5\n' }, [root]);
    const { conflicts } = await jj.squash({ source, dest });
    expect(conflicts.map((conflict) => conflict.path)).toEqual(['a']);
    expect(read('a')).toMatch(/<<<<<<<[^]*dest[^]*source[^]*>>>>>>>/);
    expect(await jj.conflicts.list()).toHaveLength(1);
    await jj.undo();
    expect(read('a')).toBe('dest\n2\n3\n4\n5\n');
    expect(await jj.conflicts.list()).toEqual([]);
  });

  it('keeps the binary file of the destination, with a conflict', async () => {
    const base = await make({ b: Buffer.from([0, 255, 1]) }, [root]);
    const source = await make({ b: Buffer.from([0, 255, 2]) }, [base]);
    const dest = await make({ b: Buffer.from([0, 255, 3]) }, [base]);
    const { conflicts } = await jj.squash({ source, dest });
    expect(conflicts).toHaveLength(1);
    expect([...fs.readFileSync(path.join(dir, 'b'))]).toEqual([0, 255, 3]);
    expect(await filesOf(dest)).toHaveProperty('b');
  });

  it('leaves newer work alone when the source is below the destination', async () => {
    const source = await make({ a: 'source\n2\n3\n4\n5\n' }, [root]);
    const dest = await make({ a: 'newer\n2\n3\n4\n5\n' }, [source]);
    put('a', 'newest\n2\n3\n4\n5\n');
    const { conflicts } = await jj.squash({ source, dest });
    expect(conflicts).toEqual([]);
    expect(read('a')).toBe('newest\n2\n3\n4\n5\n');
    expect(await filesOf(dest)).toHaveProperty('a', read('a'));
    expect((await jj.graph.getChange(dest)).parents).toEqual([root]);
  });

  it('reaches a merge through its second parent', async () => {
    const first = await make({ first: 'f' }, [root]);
    const second = await make({ second: 's' }, [root]);
    const source = await make({ a: 'source\n2\n3\n4\n5\n' }, [root]);
    const merge = await make({ first: 'f', second: 's' }, [first, second]);
    await jj.squash({ source, dest: second });
    expect(await filesOf(merge)).toMatchObject({
      a: 'source\n2\n3\n4\n5\n',
      first: 'f',
      second: 's',
    });
    expect(read('a')).toBe('source\n2\n3\n4\n5\n');
  });
});

describe('files that no change has', () => {
  let side;
  let parent;
  beforeEach(async () => {
    await start({ autoSnapshot: false });
    const root = await make({ a: 'a\n' });
    side = await make({ side: 's\n', '.env': 'of side\n', new: 'of side\n' }, [root]);
    parent = await make({ b: 'b\n' }, [root]);
    await jj.new();
    put('a', 'edited\n');
    put('.gitignore', '.env\n');
    put('.env', 'SECRET\n');
    put('new', 'new\n');
  });

  it.each([
    ['squash()', () => jj.squash()],
    ['squash() of the parent', () => jj.squash({ source: parent, dest: current() })],
    ['absorb()', () => jj.absorb()],
    ['new()', () => jj.new()],
  ])('stay through %s and undo()', async (_, run) => {
    const before = onDisk();
    await run();
    expect(onDisk()).toEqual(before);
    await jj.undo();
    expect(onDisk()).toEqual(before);
  });

  it.each([
    ['new()', () => jj.new({ parents: [side] })],
    ['edit()', () => jj.edit({ changeId: side })],
  ])('stay when %s has other files with their names', async (_, run) => {
    const left = current();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await run();
    expect(warn.mock.calls.join()).toMatch(/Left as they are.*\.env, new/);
    warn.mockRestore();
    expect([read('.env'), read('new'), read('side')]).toEqual(['SECRET\n', 'new\n', 's\n']);
    expect(await filesOf(left)).not.toHaveProperty(['.env']);
    expect(await filesOf(left)).not.toHaveProperty(['new']);
    await jj.edit({ changeId: left });
    expect([read('.env'), read('new')]).toEqual(['SECRET\n', 'new\n']);
  });
});

it.each(['squash', 'rebase'])('%s() changes nothing when a file is unreadable', async (name) => {
  await start();
  const root = await make({ a: 'a\n' });
  const side = await make({ side: 's' }, [root]);
  await make({ b: 'b\n' }, [root]);
  await jj.new();
  put('a', 'edited\n');
  const before = [onDisk(), (await jj.operations.list()).length];
  const { readFile } = fs.promises;
  jest.spyOn(fs.promises, 'readFile').mockImplementation(async (file, ...rest) => {
    if (path.normalize(String(file)) === path.join(dir, 'b')) {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    }
    return readFile.call(fs.promises, file, ...rest);
  });
  const run = name === 'squash' ? jj.squash() : jj.rebase({ changeId: current(), newParent: side });
  await expect(run).rejects.toMatchObject({ code: 'SNAPSHOT_FILE_FAILED' });
  jest.restoreAllMocks();
  expect([onDisk(), (await jj.operations.list()).length]).toEqual(before);
});
