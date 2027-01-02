/**
 * createJJ({ gitHistory: true }): log() and revsets have the commits of the Git history.
 */
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createJJ } from '../../src/index.js';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const hasJj = spawnSync('jj', ['--version']).status === 0;
let dir;
let jj;
const run = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
let clock;
/** A commit made with Git. */
const commit = (name, text = name) => {
  fs.writeFileSync(path.join(dir, `${name}.txt`), text);
  run('add', '-A');
  const date = `${(clock += 60)} +0000`;
  execFileSync(
    'git',
    ['-c', 'user.name=Ann', '-c', 'user.email=ann@example.com', 'commit', '-qm', name],
    { cwd: dir, env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }
  );
  return run('rev-parse', 'HEAD');
};
const open = (options = {}) => createJJ({ fs, dir, git, gitHistory: true, ...options });
const texts = async (revset) =>
  (await jj.log(revset ? { revset } : {})).map(({ description }) => description);

beforeEach(async () => {
  clock = 1700000000;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-history-'));
  run('init', '-q', '-b', 'main');
  // No packing in the background while the library reads.
  run('config', 'maintenance.auto', 'false');
  run('config', 'gc.auto', '0');
  for (const name of ['one', 'two', 'three']) commit(name);
  jj = await open();
  await jj.git.init({ userName: 'Ann', userEmail: 'ann@example.com' });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('log()', () => {
  it('has all commits, with their parents, authors and dates', async () => {
    const all = await jj.log();
    expect(all.map(({ description }) => description).slice(1)).toEqual(['three', 'two', 'one']);
    const [, three, two, one] = all;
    expect(three.parents).toEqual([two.changeId]);
    expect(two.parents).toEqual([one.changeId]);
    expect(one.parents).toEqual([]);
    expect(two).toMatchObject({ commitId: run('rev-parse', 'HEAD~1') });
    expect(two.author).toMatchObject({ name: 'Ann', email: 'ann@example.com' });
  });

  it('has the imported changes only without the option', async () => {
    jj = await open({ gitHistory: false });
    expect((await texts()).slice(1)).toEqual(['three']);
  });

  it('answers the same in the next process, and without the files it keeps', async () => {
    const before = await jj.log();
    jj = await open();
    expect(await jj.log()).toEqual(before);
    fs.rmSync(path.join(dir, '.jj/repo/history'), { recursive: true });
    jj = await open();
    expect(await jj.log()).toEqual(before);
  });
});

it('has revsets over the whole history', async () => {
  expect(await texts('@---')).toEqual(['one']);
  expect(await texts('children(description("two"))')).toEqual(['three']);
  expect(await texts('roots(all())')).toEqual(['one']);
  expect(await texts('description("one")::description("three")')).toEqual(['three', 'two', 'one']);
});

it('has what was committed with Git after git.import(), and a branch after a merge', async () => {
  run('switch', '-qc', 'side', 'HEAD~1');
  commit('side');
  run('switch', '-q', 'main');
  commit('four');
  await jj.git.import();
  expect((await texts()).sort()).toEqual(expect.arrayContaining(['four', 'one', 'side', 'two']));
  expect(await texts('heads(children(description("two")) & description("side"))')).toEqual(['side']);
});

it('reads files and shows older commits', async () => {
  const [{ changeId }] = await jj.log({ revset: 'description("two")' });
  expect((await jj.show({ change: changeId })).description).toBe('two');
  const [{ changeId: one }] = await jj.log({ revset: 'description("one")' });
  expect((await jj.show({ change: changeId })).parents).toEqual([one]);
  expect(await jj.file.show({ changeId, path: 'two.txt' })).toBe('two');
  await expect(jj.file.show({ changeId, path: 'three.txt' })).rejects.toThrow();
});

it('makes changes on top of an older commit', async () => {
  const [{ changeId }] = await jj.log({ revset: 'description("one")' });
  const made = await jj.new({ parents: [changeId], message: 'on one' });
  expect(made.parents).toEqual([changeId]);
  expect(fs.existsSync(path.join(dir, 'two.txt'))).toBe(false);
  expect(await texts('parents(description("on one"))')).toEqual(['one']);
  await jj.undo();
  expect(fs.existsSync(path.join(dir, 'two.txt'))).toBe(true);
});

it('changes the newest commit of a branch, as without the option', async () => {
  const [{ changeId }] = await jj.log({ revset: 'description("three")' });
  await jj.describe({ change: changeId, message: 'new three' });
  expect((await texts()).slice(1)).toEqual(['new three', 'two', 'one']);
});

it('changes an older commit when nothing is built on it any more', async () => {
  const [{ changeId }] = await jj.log({ revset: 'description("two")' });
  const [{ changeId: three }] = await jj.log({ revset: 'description("three")' });
  await jj.abandon({ changeId: three });
  await jj.describe({ change: changeId, message: 'new two' });
  expect(await texts('::@')).toEqual(expect.arrayContaining(['new two', 'one']));
  expect(await texts()).not.toContain('two');
});

describe('an older commit', () => {
  for (const [name, work] of Object.entries({
    'describe()': (change) => jj.describe({ change, message: 'x' }),
    'edit()': (change) => jj.edit({ change }),
    'abandon()': (change) => jj.abandon({ change }),
    'moveChange()': (changeId) => jj.moveChange({ changeId, newParent: '@' }),
    'squash()': (into) => jj.squash({ source: '@', into }),
    'new({ insertAfter })': (insertAfter) => jj.new({ insertAfter, message: 'x' }),
  })) {
    it(`is not changed by ${name}`, async () => {
      const before = await jj.log();
      const [{ changeId }] = await jj.log({ revset: 'description("two")' });
      const error = await work(changeId).then(
        (value) => ({ value }),
        (error) => error
      );
      expect(error).toMatchObject({ code: 'IMMUTABLE', context: { changeId } });
      expect(await jj.log()).toEqual(before);
    });
  }
});

it('has the history of that time with operations.at()', async () => {
  const before = await texts();
  const [{ id }] = (await jj.operations.list()).slice(-1);
  commit('four');
  await jj.git.import();
  expect(await texts()).toContain('four');
  const then = await jj.operations.at({ operation: id });
  expect((await then.log()).map(({ description }) => description)).toEqual(before);
});

it('ends where a shallow clone does', async () => {
  const from = dir;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-history-'));
  try {
    run('clone', '-q', '--depth', '2', `file://${from}`, '.');
    jj = await open();
    await jj.git.init({ userName: 'Ann', userEmail: 'ann@example.com' });
    const all = await jj.log();
    expect(all.slice(1).map(({ description }) => description)).toEqual(['three', 'two']);
    expect(all.at(-1).parents).toEqual([]);
    run('fetch', '-q', '--unshallow');
    expect((await texts()).slice(1)).toEqual(['three', 'two', 'one']);
  } finally {
    fs.rmSync(from, { recursive: true, force: true });
  }
});

it('works in turns with a program that does not use the option', async () => {
  const older = await open({ gitHistory: false });
  const [{ changeId }] = await jj.log({ revset: 'description("one")' });
  await jj.new({ parents: [changeId], message: 'on one' });
  const other = (await older.log()).map(({ description }) => description);
  expect(other).toEqual(expect.arrayContaining(['on one', 'three', 'one']));
  expect(other).not.toContain('two');
  await older.describe({ message: 'changed' });
  expect(await texts('description("changed")')).toEqual(['changed']);
  expect(await texts()).toEqual(expect.arrayContaining(['changed', 'one', 'three', 'two']));
});

(hasJj ? it : it.skip)('has the commits and change IDs that the real jj has', async () => {
  run('switch', '-qc', 'side', 'HEAD~1');
  commit('side');
  run('switch', '-q', 'main');
  const user = ['-c', 'user.name=Ann', '-c', 'user.email=ann@example.com'];
  run(...user, 'merge', '-q', '--no-ff', '-m', 'merged', 'side');
  commit('four');
  await jj.git.import();
  const theirs = fs.mkdtempSync(path.join(os.tmpdir(), 'git-history-jj-'));
  try {
    const real = (...args) =>
      execFileSync('jj', ['--no-pager', '--color=never', ...args], {
        cwd: theirs,
        env: { ...env, JJ_CONFIG: os.devNull, JJ_USER: 'Ann', JJ_EMAIL: 'ann@example.com' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }).toString();
    real('git', 'clone', dir, '.');
    real('bookmark', 'track', 'side', '--remote=origin');
    const digits = 'zyxwvutsrqponmlk';
    const inHex = (id) => [...id].map((digit) => digits.indexOf(digit).toString(16)).join('');
    const template =
      'change_id ++ " " ++ commit_id ++ " " ++ parents.map(|c| c.commit_id()).join(",") ++ "\\n"';
    for (const revset of [
      '::main',
      'merges() & ::main',
      'description(exact:"two\n")::main',
      'main---',
      '::side',
    ]) {
      const expected = real('log', '--no-graph', '-r', `(${revset}) ~ root()`, '-T', template)
        .split('\n')
        .filter(Boolean)
        .map((line) => line.replace(/0{40}/, '').split(' '))
        .map(([id, ...rest]) => [inHex(id), ...rest].join(' '));
      const ours = await jj.log({ revset: revset.replace('exact:"two\n"', '"two"') });
      const commitOf = async (id) => (await jj.log({ revset: id }))[0].commitId;
      const actual = await Promise.all(
        ours.map(async ({ changeId, commitId, parents }) =>
          [changeId, commitId, (await Promise.all(parents.map(commitOf))).join()].join(' ')
        )
      );
      expect([revset, ...actual.sort()]).toEqual([revset, ...expected.sort()]);
    }
  } finally {
    fs.rmSync(theirs, { recursive: true, force: true });
  }
});

it('reads packs while Git makes another one', async () => {
  run('repack', '-adq');
  const packs = path.join(dir, '.git/objects/pack');
  const idx = fs.readdirSync(packs).find((name) => name.endsWith('.idx'));
  // As `git repack` has it until it is done. The pack gets its name first.
  fs.copyFileSync(path.join(packs, idx), path.join(packs, `.tmp-1-${idx}`));
  jj = await open();
  expect((await texts()).slice(1)).toEqual(['three', 'two', 'one']);
  commit('four');
  await jj.git.import();
  expect((await texts('description("four")')).length).toBe(1);
  const [{ changeId }] = await jj.log({ revset: 'description("one")' });
  expect(await jj.file.show({ changeId, path: 'one.txt' })).toBe('one');
});
