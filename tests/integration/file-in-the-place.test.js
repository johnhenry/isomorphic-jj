/**
 * write(), moveFile() and remove() where a file is in the place of a directory, or the other way
 * round (issue #128); moved files that become part of the change (#149); and undo() of a write()
 * to an ignored file (#150).
 */

import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let warn;

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-place-')));
  jj = await createJJ({ fs, dir });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'file', data: 'file\n' });
  await jj.write({ path: 'other', data: 'other\n' });
  await jj.write({ path: 'dir/a', data: 'a\n' });
  await jj.write({ path: 'dir/sub/b', data: 'b\n' });
  await jj.describe({ message: 'x' });
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (name, data) => fs.writeFileSync(path.join(dir, name), data);
const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
const onDisk = () =>
  fs
    .readdirSync(dir, { recursive: true })
    .map((name) => name.replaceAll('\\', '/'))
    .filter((name) => !/^\.(jj|gitignore)(\/|$)/.test(name))
    .sort();
const warnings = () => warn.mock.calls.map(([text]) => text).join('\n');

it.each([
  ['write', { path: 'file/x', data: 'x' }, 'Cannot write file/x: file is a file'],
  ['write', { path: 'file/x/y', data: 'x' }, 'Cannot write file/x/y: file is a file'],
  ['write', { path: 'dir', data: 'x' }, 'Cannot write dir: dir is a directory'],
  ['writeStream', { path: 'file/x' }, 'Cannot write file/x: file is a file'],
  ['writeStream', { path: 'dir' }, 'Cannot write dir: dir is a directory'],
  ['remove', { path: 'dir' }, 'Cannot remove dir: it is a directory'],
  ['moveFile', { from: 'other', to: 'file/x' }, 'file is a file'],
  ['moveFile', { from: 'file', to: 'file/x' }, 'file is a file'],
  ['moveFile', { from: 'other', to: 'dir' }, 'dir is a directory'],
  ['moveFile', { from: 'dir', to: 'file' }, 'file is a file'],
  ['moveFile', { from: 'dir', to: 'dir/sub/c' }, 'Cannot move dir into itself'],
  ['moveFile', { from: 'dir/sub', to: 'dir' }, 'dir is a directory'],
])('%s(%j) throws INVALID_PATH, and changes nothing', async (method, args, message) => {
  const files = onDisk();
  const before = (await jj.operations.list()).length;
  await expect(jj[method](args)).rejects.toMatchObject({
    code: 'INVALID_PATH',
    message: expect.stringContaining(message),
  });
  expect(onDisk()).toEqual(files);
  expect((await jj.operations.list()).length).toBe(before);
});

it('writes and moves to the place of a directory without files', async () => {
  fs.mkdirSync(path.join(dir, 'empty/er'), { recursive: true });
  await jj.write({ path: 'empty', data: 'x' });
  expect(read('empty')).toBe('x');
  fs.mkdirSync(path.join(dir, 'more/er'), { recursive: true });
  await jj.moveFile({ from: 'dir', to: 'more' });
  expect(read('more/sub/b')).toBe('b\n');
});

it('undo() of a moved directory takes the files back', async () => {
  const files = onDisk();
  await jj.moveFile({ from: 'dir', to: 'new/place' });
  expect(onDisk()).toEqual([
    'file',
    'new',
    'new/place',
    'new/place/a',
    'new/place/sub',
    'new/place/sub/b',
    'other',
  ]);
  await jj.undo();
  const isFile = (name) => fs.statSync(path.join(dir, name)).isFile();
  expect(onDisk().filter(isFile)).toEqual(files.filter(isFile));
});

it('gives a directory other letters', async () => {
  await jj.moveFile({ from: 'dir', to: 'DIR' });
  expect(onDisk()).toContain('DIR/sub/b');
});

describe('ignored files', () => {
  beforeEach(async () => {
    await jj.write({ path: '.gitignore', data: '/k\n/dir/k\n*.log\n' });
    await jj.describe({ message: 'x' });
    warn.mockClear();
  });

  it('says that a moved one gets into the change', async () => {
    put('k', 'secret');
    await jj.moveFile({ from: 'k', to: 'n' });
    expect(warnings()).toMatch(/Ignored files moved .*: k to n\. .*undo\(\)/);
  });

  it('says so for one in a moved directory', async () => {
    put('dir/k', 'secret');
    put('dir/x.log', 'log');
    await jj.moveFile({ from: 'dir', to: 'new' });
    expect(warnings()).toMatch(/Ignored files moved .*: dir\/k to new\/k\. /);
    expect(warnings()).not.toContain('x.log');
  });

  it('says nothing when the new name is ignored too, or with track: true', async () => {
    put('x.log', 'log');
    await jj.moveFile({ from: 'x.log', to: 'y.log' });
    put('k', 'secret');
    await jj.moveFile({ from: 'k', to: 'n', track: true });
    expect(warnings()).toBe('');
  });

  it('undo() of write() names the file that goes, and redo() brings the edit back', async () => {
    await jj.write({ path: 'k', data: 'new' });
    put('k', 'edited');
    await jj.undo();
    expect(onDisk()).not.toContain('k');
    expect(warnings()).toBe('Removed files that nothing tracks: k. redo() brings them back');
    await jj.redo();
    expect(read('k')).toBe('edited');
  });
});
