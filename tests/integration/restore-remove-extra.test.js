/** restore({ removeExtra }) also removes what the source lacks (issue #165). */

import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';
import { run } from '../../bin/isojj.js';

let dir;
let jj;
let id;
const at = (name) => path.join(dir, name);
const files = async (changeId) => {
  const { fileSnapshot } = await jj.graph.getChange(
    changeId ?? jj.workingCopy.getCurrentChangeId()
  );
  return Object.keys(fileSnapshot).sort();
};
const onDisk = () =>
  fs
    .readdirSync(dir, { recursive: true })
    .map((name) => name.split(path.sep).join('/'))
    .filter((name) => !/^\.(git|jj)(\/|$)/.test(name) && !fs.statSync(at(name)).isDirectory())
    .sort();
const read = (name) => fs.readFileSync(at(name), 'utf8');

// `a` has f and .gitignore. `b` above it changes f and adds d/g and h.
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-extra-'));
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'f', data: 'a' });
  await jj.write({ path: '.gitignore', data: '*.log\n.jj/\n' });
  id = { a: (await jj.describe({ message: 'a' })).changeId };
  await jj.new();
  await jj.write({ path: 'f', data: 'b' });
  await jj.write({ path: 'd/g', data: 'g' });
  await jj.write({ path: 'h', data: 'h' });
  id.b = (await jj.describe({ message: 'b' })).changeId;
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('without it, files that the source lacks stay', async () => {
  const result = await jj.restore({ from: id.a });
  expect(result).not.toHaveProperty('removedPaths');
  expect(onDisk()).toEqual(['.gitignore', 'd/g', 'f', 'h']);
  expect(read('f')).toBe('a');
});

it('removes them, and undo() and redo() work, with edits that nothing recorded', async () => {
  fs.writeFileSync(at('h'), 'edited');
  const { removedPaths } = await jj.restore({ from: id.a, removeExtra: true });
  expect(removedPaths.sort()).toEqual(['d/g', 'h']);
  expect(onDisk()).toEqual(['.gitignore', 'f']);
  await jj.undo();
  expect(onDisk()).toEqual(['.gitignore', 'd/g', 'f', 'h']);
  expect([read('f'), read('h')]).toEqual(['b', 'edited']);
  await jj.redo();
  expect(onDisk()).toEqual(['.gitignore', 'f']);
  await jj.describe({ message: 'b' });
  expect(await files()).toEqual(['.gitignore', 'f']);
  expect(await files(id.a)).toEqual(['.gitignore', 'f']);
});

it('does not touch ignored files, nor a new one that nothing tracks', async () => {
  fs.writeFileSync(at('x.log'), 'mine');
  fs.writeFileSync(at('d/x.log'), 'mine');
  fs.writeFileSync(at('d/new'), 'mine');
  await jj.restore({ from: id.a, removeExtra: true });
  expect(onDisk()).toEqual(['.gitignore', 'd/new', 'd/x.log', 'f', 'x.log']);
  await jj.undo();
  expect(onDisk()).toEqual(['.gitignore', 'd/g', 'd/new', 'd/x.log', 'f', 'h', 'x.log']);
});

it('keeps an ignored file out when the .gitignore that names it is removed', async () => {
  await jj.new({ parents: [id.a] });
  await jj.remove({ path: '.gitignore' });
  const { changeId: bare } = await jj.describe({ message: 'bare' });
  await jj.edit({ changeId: id.b });
  fs.writeFileSync(at('x.log'), 'mine');
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await jj.restore({ from: bare, removeExtra: true });
  expect(onDisk()).toEqual(['f', 'x.log']);
  await jj.describe({ message: 'b' });
  expect(await files()).toEqual(['f']);
});

it('removes only those in `paths`', async () => {
  const result = await jj.restore({ from: id.a, paths: ['h', 'f', 'none'], removeExtra: true });
  expect(result).toMatchObject({ restoredPaths: ['f'], removedPaths: ['h'] });
  expect(onDisk()).toEqual(['.gitignore', 'd/g', 'f']);
});

it('from the parents, without `from`', async () => {
  await jj.restore({ removeExtra: true });
  expect(onDisk()).toEqual(['.gitignore', 'f']);
});

it('puts a file where the removed one had a directory', async () => {
  await jj.new({ parents: [id.a] });
  await jj.write({ path: 'd', data: 'a file' });
  const { changeId: c } = await jj.describe({ message: 'c' });
  await jj.edit({ changeId: id.b });
  await jj.restore({ from: c, removeExtra: true });
  expect(onDisk()).toEqual(['.gitignore', 'd', 'f']);
  await jj.undo();
  expect(onDisk()).toEqual(['.gitignore', 'd/g', 'f', 'h']);
});

it('keeps a file whose name differs only in its case', async () => {
  await jj.new({ parents: [id.a] });
  await jj.write({ path: 'H', data: 'big' });
  const { changeId: c } = await jj.describe({ message: 'c' });
  await jj.edit({ changeId: id.b });
  await jj.restore({ from: c, removeExtra: true });
  expect(onDisk()).toEqual(['.gitignore', 'H', 'f']);
  expect(read('H')).toBe('big');
});

it.each([true, false])(
  'in a change that is not checked out, with one above it: %s',
  async (above) => {
    await jj.new(above ? {} : { parents: [id.a] });
    if (above) await jj.write({ path: 'top', data: 'top' });
    await jj.describe({ message: 'top' });
    const before = onDisk();
    const result = await jj.restore({ from: id.a, to: id.b, removeExtra: true });
    expect(result.removedPaths.sort()).toEqual(['d/g', 'h']);
    expect(await files(id.b)).toEqual(['.gitignore', 'f']);
    expect(onDisk()).toEqual(above ? ['.gitignore', 'f', 'top'] : before);
    await jj.undo();
    expect(await files(id.b)).toEqual(['.gitignore', 'd/g', 'f', 'h']);
    expect(onDisk()).toEqual(before);
  }
);

it('the command line has it, and --paths', async () => {
  const io = { fs, cwd: dir, stdout: () => {}, stderr: jest.fn() };
  const call = (...args) => run(['node', 'isojj', 'restore', '--from', id.a, ...args], io);
  expect(await call('--paths', 'h', '--removeExtra')).toBe(0);
  expect(onDisk()).toEqual(['.gitignore', 'd/g', 'f']);
  expect(read('f')).toBe('b');
  expect(await call('--removeExtra')).toBe(0);
  expect(onDisk()).toEqual(['.gitignore', 'f']);
  expect(io.stderr).not.toHaveBeenCalled();
});
