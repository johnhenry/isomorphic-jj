/** git.export() does not move a branch back from commits that a bookmark never had (issue #104). */

import { jest } from '@jest/globals';
import { execFileSync } from 'child_process';
import fs from 'fs';
import isomorphicGit from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let warnings;
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'G',
  GIT_AUTHOR_EMAIL: 'g@example.com',
  GIT_COMMITTER_NAME: 'G',
  GIT_COMMITTER_EMAIL: 'g@example.com',
};
const git = (...args) => execFileSync('git', args, { cwd: dir, env }).toString().trim();
const commit = (name) => {
  fs.writeFileSync(path.join(dir, name), `${name}\n`);
  git('add', '-A');
  git('commit', '-qm', name);
};
const on = (branch) => git('log', '--format=%s', branch).split('\n');
const current = () => jj.workingCopy.getCurrentChangeId();
const target = async (name) => (await jj.bookmark.list()).find((b) => b.name === name).changeId;
const change = async (name) => {
  await jj.write({ path: name, data: `${name}\n` });
  await jj.describe({ message: name });
  return current();
};
const open = () => createJJ({ fs, dir, git: isomorphicGit, http });

beforeEach(async () => {
  warnings = [];
  jest.spyOn(console, 'warn').mockImplementation((text) => warnings.push(text));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-'));
  git('init', '-q', '-b', 'main');
  commit('one');
  jj = await open();
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('after git.import() the branch keeps what was made on it', async () => {
  await jj.git.import();
  await change('new');
  const head = git('rev-parse', 'main');
  const result = await jj.git.export();
  expect(on('main')).toEqual(['new', 'one']);
  expect(result.exported).toEqual([]);
  expect(result.left).toEqual([
    { ref: 'refs/heads/main', commitId: head, bookmarkCommitId: git('rev-parse', 'main~1') },
  ]);
  expect(warnings).toEqual([]); // the branch follows the working copy, as always

  jj = await open(); // what was imported is known to the next instance too
  await jj.git.export();
  expect(on('main')).toEqual(['new', 'one']);
});

test('after git.export() too', async () => {
  await jj.git.import();
  await change('new');
  await jj.bookmark.move({ name: 'main', to: current() });
  expect((await jj.git.export()).exported).toEqual(['refs/heads/main']);
  await jj.new();
  await change('newer');
  await jj.git.export();
  expect(on('main')).toEqual(['newer', 'new', 'one']);
});

test('git.import() brings the bookmark along', async () => {
  await jj.git.import();
  const id = await change('new');
  await jj.git.export();
  await jj.git.import();
  expect(await target('main')).toBe(id);
  const result = await jj.git.export();
  expect(result.exported).toEqual(['refs/heads/main']);
  expect(result.left).toBeUndefined();
});

test('a bookmark that was moved back on purpose is exported', async () => {
  await jj.git.import();
  const one = await target('main');
  await change('new');
  await jj.bookmark.move({ name: 'main', to: current() });
  await jj.git.export();
  await jj.bookmark.move({ name: 'main', to: one, allowBackwards: true });
  await jj.git.export();
  expect(on('main')).toEqual(['one']);
});

test('a new bookmark, and one whose change got another commit', async () => {
  const id = await change('new');
  await jj.bookmark.set({ name: 'b', target: id });
  await jj.git.export();
  expect(on('b')).toEqual(['new', 'one']);
  await jj.new();
  await jj.describe({ changeId: id, message: 'reworded' });
  await jj.git.export();
  expect(on('b')).toEqual(['reworded', 'one']);
});

test('a commit that Git put on another branch stays on it', async () => {
  const id = await change('new');
  await jj.bookmark.set({ name: 'b', target: id });
  await jj.git.export();
  git('checkout', '-q', 'b');
  commit('by-git');
  git('checkout', '-q', 'main');
  expect((await jj.git.export()).left).toMatchObject([{ ref: 'refs/heads/b' }]);
  expect(on('b')).toEqual(['by-git', 'new', 'one']);
  expect(warnings.join()).toMatch(/\bb\..*git\.import.*force/s);

  for (const force of ['my-b-too', '', ['my-b-too']]) {
    expect((await jj.git.export({ force })).left).toMatchObject([{ ref: 'refs/heads/b' }]);
  }
  const { exported, left } = await jj.git.export({ force: 'b' });
  expect(exported).toContain('refs/heads/b');
  expect(left).toBeUndefined();
  expect(on('b')).toEqual(['new', 'one']);
});

test('an earlier commit of the change itself is not one of somebody else', async () => {
  await jj.git.import();
  const id = await change('n1');
  await jj.bookmark.move({ name: 'main', to: id });
  await jj.git.export();
  await jj.write({ path: 'more', data: 'more\n' });
  await jj.describe({ message: 'n2' }); // takes the branch along
  git('switch', '-q', '-c', 'other');
  await jj.write({ path: 'more', data: 'still more\n' });
  await jj.describe({ message: 'n3' });
  expect((await jj.git.export()).left).toBeUndefined();
  expect(on('main')).toEqual(['n3', 'one']);
  await jj.git.import();
  expect(await target('main')).toBe(id);
});

test('also when the program stopped before it noted where the branch is', async () => {
  const id = await change('n1');
  await jj.bookmark.set({ name: 'b', target: id });
  await jj.git.export();
  const note = path.join(dir, '.jj/repo/git_refs.json');
  const before = fs.readFileSync(note);
  await jj.describe({ message: 'n2' });
  await jj.git.export();
  fs.writeFileSync(note, before);
  jj = await open();
  await jj.describe({ message: 'n3' });
  expect((await jj.git.export()).left).toBeUndefined();
  expect(on('b')).toEqual(['n3', 'one']);
});

test('after operations.restore() the branch goes back with the bookmark', async () => {
  const id = await change('new');
  await jj.bookmark.set({ name: 'b', target: id });
  await jj.git.export();
  const operation = (await jj.operations.list()).find((op) => /^git export/.test(op.description));
  await jj.new();
  await jj.describe({ changeId: id, message: 'reworded' });
  await jj.git.export();
  await jj.operations.restore({ operation: operation.id });
  await jj.git.export();
  expect(on('b')).toEqual(['new', 'one']);
});

test('a branch that was deleted with Git is made again', async () => {
  await jj.bookmark.set({ name: 'b', target: await change('new') });
  await jj.git.export();
  git('branch', '-D', 'b');
  await jj.git.export();
  expect(on('b')).toEqual(['new', 'one']);
});
