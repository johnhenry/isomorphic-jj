/** The commits below an imported one stay in the history of the branch (issue #125). */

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
let imported;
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
const write = (name) => fs.writeFileSync(path.join(dir, name), `${name}\n`);
const commit = (name) => {
  write(name);
  git('add', '-A');
  git('commit', '-qm', name);
};
const history = (ref = 'HEAD') => git('log', '--topo-order', '--format=%s', ref).split('\n');
const filesIn = (ref = 'HEAD') =>
  git('ls-tree', '-r', '--name-only', ref)
    .split('\n')
    .filter((name) => name !== '.gitignore');
const current = () => jj.workingCopy.getCurrentChangeId();
const commitOf = async (id) => (await jj.graph.getChange(id)).commitId;
const log = async () =>
  (await jj.log({ revset: 'all()' }))
    .filter((change) => !change.abandoned)
    .map(({ description }) => description)
    .sort();
const open = async () => {
  jj = await createJJ({ fs, dir, git: isomorphicGit, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  const head = git('rev-parse', 'HEAD');
  imported = (await jj.log({ revset: 'all()' })).find((c) => c.commitId === head).changeId;
};
/** Change `name`, with a file of that name, on top of the working copy. */
const change = async (name) => {
  await jj.write({ path: name, data: `${name}\n` });
  await jj.describe({ message: name });
  return current();
};

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imported-'));
  git('init', '-q', '-b', 'main');
  for (const name of ['c0', 'c1', 'c2']) commit(name);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('abandon() puts the changes above on the Git parents', async () => {
  await open();
  const second = git('rev-parse', 'HEAD~1');
  await change('n');
  expect(history()).toEqual(['n', 'c2', 'c1', 'c0']);
  await jj.abandon({ changeId: imported });
  expect(history()).toEqual(['n', 'c1', 'c0']);
  expect(git('rev-parse', 'HEAD~1')).toBe(second); // the commit that Git made, not a copy
  expect(await log()).toEqual(['c1', 'n']);
  const [parent] = (await jj.graph.getChange(current())).parents;
  await jj.abandon({ changeId: parent });
  expect(history()).toEqual(['n', 'c0']);
});

test('undo() and redo() of that', async () => {
  await open();
  await change('n');
  const before = [git('rev-parse', 'HEAD'), await log()];
  await jj.abandon({ changeId: imported });
  const after = await log();
  await jj.undo();
  expect([git('rev-parse', 'HEAD'), await log()]).toEqual(before);
  await jj.redo();
  expect(await log()).toEqual(after);
  expect(history()).toEqual(['n', 'c1', 'c0']);
});

test('abandon() of an imported change that is checked out', async () => {
  await open();
  await jj.edit({ changeId: imported });
  await jj.abandon();
  expect(fs.readdirSync(dir).filter((name) => !name.startsWith('.'))).toEqual(['c0', 'c1']);
  await change('n');
  expect(history()).toEqual(['n', 'c1', 'c0']);
  expect(filesIn()).toEqual(['c0', 'c1', 'n']);
});

test('abandon() of an imported merge', async () => {
  git('checkout', '-qb', 'side', 'HEAD~1');
  commit('s');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-edit', 'side');
  await open();
  const parents = git('rev-parse', 'HEAD^1', 'HEAD^2');
  await change('n');
  await jj.abandon({ changeId: imported });
  expect(git('rev-parse', 'HEAD^1', 'HEAD^2')).toBe(parents);
  expect(history()).toHaveLength(5);
});

test('abandon() after git.import() of another branch', async () => {
  git('checkout', '-qb', 'side', 'HEAD~2');
  commit('s1');
  commit('s2');
  git('checkout', '-q', 'main');
  await open();
  await jj.git.import();
  const tip = await jj.bookmark.list().then((all) => all.find(({ name }) => name === 'side'));
  await jj.new({ parents: [tip.changeId] });
  await change('n');
  await jj.abandon({ changeId: tip.changeId });
  expect(history()).toEqual(['n', 's1', 'c0']);
});

test('squash() of an imported change into one above it', async () => {
  await open();
  await change('n');
  await jj.new();
  const top = await change('t');
  await jj.squash({ source: imported, dest: top });
  expect(history()).toEqual(['t', 'n', 'c1', 'c0']);
  expect(filesIn()).toEqual(['c0', 'c1', 'c2', 'n', 't']);
});

test('new({ insertBefore }) of an imported change', async () => {
  await open();
  await change('n');
  await jj.new({ insertBefore: imported, message: 'between' });
  expect(fs.readdirSync(dir).filter((name) => !name.startsWith('.'))).toEqual(['c0', 'c1']);
  expect(history(await commitOf(imported))).toEqual(['c2', 'between', 'c1', 'c0']);
  expect(filesIn(await commitOf(current()))).toEqual(['c0', 'c1']);
});

test('the first commit of a repository has no parents to go on', async () => {
  git('checkout', '-q', '--orphan', 'alone');
  git('commit', '-qm', 'alone');
  await open();
  await change('n');
  await jj.abandon({ changeId: imported });
  expect(history()).toEqual(['n']);
});
