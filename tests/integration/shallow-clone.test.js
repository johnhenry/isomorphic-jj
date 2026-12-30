/** A new commit in a shallow clone does not name a parent that is not there. */

import { jest } from '@jest/globals';
import { execFileSync } from 'child_process';
import fs from 'fs';
import isomorphicGit from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { createJJ } from '../../src/index.js';

let root;
let dir;
let jj;
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'G',
  GIT_AUTHOR_EMAIL: 'g@example.com',
  GIT_COMMITTER_NAME: 'G',
  GIT_COMMITTER_EMAIL: 'g@example.com',
};
const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, env, stdio: 'pipe' }).toString().trim();
const subjects = () => git(dir, 'log', '--format=%s').split('\n');

beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shallow-')));
  const full = path.join(root, 'full');
  dir = path.join(root, 'clone');
  fs.mkdirSync(full);
  git(full, 'init', '-q', '-b', 'main');
  for (const name of ['one', 'two', 'three']) {
    fs.writeFileSync(path.join(full, name), `${name}\n`);
    git(full, 'add', '-A');
    git(full, 'commit', '-qm', name);
  }
  git(root, 'clone', '-q', '--depth', '1', pathToFileURL(full).href, 'clone');
  jj = await createJJ({ fs, dir, git: isomorphicGit, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.git.import();
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const oldest = async () => {
  const id = git(dir, 'rev-parse', 'origin/main');
  return (await jj.log()).find((change) => change.commitId === id).changeId;
};

test('work on top keeps the commit of the clone', async () => {
  const id = git(dir, 'rev-parse', 'HEAD');
  await jj.write({ path: 'new', data: 'new\n' });
  await jj.describe({ message: 'new' });
  expect(subjects()).toEqual(['new', 'three']);
  expect(git(dir, 'rev-parse', 'HEAD~1')).toBe(id);
});

test('the oldest commit reworded, with undo() and redo()', async () => {
  const id = await oldest();
  await jj.write({ path: 'new', data: 'new\n' });
  await jj.describe({ message: 'new' });
  await jj.describe({ changeId: id, message: 'again' });
  expect(subjects()).toEqual(['new', 'again']);
  expect(git(dir, 'ls-tree', '--name-only', 'HEAD~1').split('\n')).toEqual(
    expect.arrayContaining(['one', 'three', 'two'])
  );
  const head = git(dir, 'rev-parse', 'HEAD');
  await jj.undo();
  expect(subjects()).toEqual(['new', 'three']);
  await jj.redo();
  expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
  git(dir, 'fsck', '--connectivity-only');
});

test('the oldest commit edited', async () => {
  await jj.edit({ changeId: await oldest() });
  await jj.write({ path: 'three', data: 'edited\n' });
  await jj.describe({ message: 'edited' });
  expect(subjects()).toEqual(['edited']);
});
