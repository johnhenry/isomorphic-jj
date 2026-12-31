/** empty() has the changes that do nothing (issue #215), and prev() says where it was (#216). */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let warn;

const run = (...args) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd: dir,
    encoding: 'utf8',
  }).trim();
const put = (name, data) => fs.writeFileSync(path.join(dir, name), data);
const init = () => jj.git.init({ userName: 'T', userEmail: 't@example.com' });
const add = async (message, name, options = {}) => {
  const { changeId } = await jj.new({ message, ...options });
  if (name) put(name, `${message}\n`);
  await jj.describe({ message });
  return changeId;
};
const messages = async (revset) =>
  (await jj.log({ revset })).map(({ description }) => description.trim()).sort();

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'empty-')));
  jj = await createJJ({ fs, dir, git, http: {} });
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('empty() has the changes with the files of their parents', async () => {
  await init();
  put('f', 'f\n');
  const base = (await jj.describe({ message: 'base' })).changeId;
  await add('nothing');
  const left = await add('left', 'l', { parents: [base] });
  const right = await add('right', 'r', { parents: [base] });
  await add('merge', null, { parents: [left, right] });
  await add('merge with a file', 'm', { parents: [left, right] });
  await add('back', 'l', { parents: [left] });

  expect(await messages('empty()')).toEqual(['merge', 'nothing']);
  expect(await messages('all() ~ empty()')).toEqual([
    'back',
    'base',
    'left',
    'merge with a file',
    'right',
  ]);
  expect((await jj.stats()).changes.empty).toBe(2);
  put('l', 'left\n'); // as in its parent
  await jj.describe({ message: 'back' });
  expect(await messages('empty()')).toEqual(['back', 'merge', 'nothing']);
});

(process.platform === 'win32' ? it.skip : it)('a changed mode is a change', async () => {
  await init();
  put('f', 'f\n');
  await jj.describe({ message: 'base' });
  await add('mode');
  expect(await messages('empty()')).toEqual(['mode']);
  fs.chmodSync(path.join(dir, 'f'), 0o755);
  await jj.describe({ message: 'mode' });
  expect(await messages('empty()')).toEqual([]);
});

it('works for commits from Git, also with a submodule', async () => {
  run('init', '-q', '-b', 'main');
  put('f', 'f\n');
  run('add', 'f');
  run('commit', '-q', '-m', 'base');
  run('branch', 'one'); // import() makes a change for each branch
  run('commit', '-q', '--allow-empty', '-m', 'empty');
  run('branch', 'two');
  run('update-index', '--add', '--cacheinfo', `160000,${run('rev-parse', 'HEAD')},sub`);
  run('commit', '-q', '-m', 'submodule');
  run('branch', 'three');
  run('commit', '-q', '--allow-empty', '-m', 'empty too');
  await init();
  await jj.git.import();
  expect(await messages('all()')).toEqual(expect.arrayContaining(['base', 'submodule']));
  const found = await messages('empty()');
  expect(found).toEqual(expect.arrayContaining(['empty', 'empty too']));
  expect(found).not.toContain('base');
  expect(found).not.toContain('submodule');
});

it('prev() returns the change that was checked out as `from`', async () => {
  await init();
  const { changeId: one } = await jj.describe({ message: 'one' });
  const two = await add('two', 'two');
  const three = await add('three', 'three');
  expect(await jj.prev()).toMatchObject({ from: three, to: two });
  expect(await jj.prev()).toMatchObject({ from: two, to: one });
  expect(await jj.next()).toMatchObject({ from: one, to: two });
});
