/** What both parents of a merge did stays in it when one of them does not do it any more. */

import { jest } from '@jest/globals';
import { execFileSync } from 'child_process';
import fs from 'fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let id;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const text = (first, last) => `${first}\n2\n3\n4\n${last}\n`;
const filesOf = async (name) => {
  const { '.gitignore': _, ...files } = (await jj.graph.getChange(id[name])).fileSnapshot;
  return files;
};
const onDisk = () =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .filter((name) => !name.startsWith('.'))
      .map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')])
  );
const change = async (name, files, parents) => {
  if (parents) await jj.new({ parents: parents.map((parent) => id[parent]) });
  for (const [file, data] of Object.entries(files)) {
    if (data === null) await jj.remove({ path: file });
    else await jj.write({ path: file, data });
  }
  await jj.describe({ message: name });
  id[name] = jj.workingCopy.getCurrentChangeId();
};

const both = { f: text('both', 'Q'), same: 'same\n', q: 'q\n', m: 'm\n' };

beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same-'));
  jj = await createJJ({ fs, dir, git, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  id = {};
  await change('R', { f: text(1, 5), gone: 'gone\n' });
  await change('S', { s: 's\n' }, ['R']);
  await change('P', { f: text('both', 5), same: 'same\n', gone: null, p: 'p\n' }, ['R']);
  await change('Q', { f: text('both', 'Q'), same: 'same\n', gone: null, q: 'q\n' }, ['R']);
  await change('M', { f: text('both', 'Q'), q: 'q\n', m: 'm\n' }, ['P', 'Q']);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const edits = {
  'edit() and describe()': async (files) => {
    await jj.edit({ changeId: id.P });
    await change('P', files);
    await jj.edit({ changeId: id.M });
  },
  'edit() to it and away': async (files) => {
    await jj.edit({ changeId: id.P });
    for (const [file, data] of Object.entries(files)) {
      if (data === null) await jj.remove({ path: file });
      else await jj.write({ path: file, data });
    }
    await jj.edit({ changeId: id.M });
  },
};

describe('two branches that Git made', () => {
  const run = (...args) => execFileSync('git', args, { cwd: dir, env }).toString().trim();
  const commit = (message, files) => {
    for (const [name, data] of Object.entries(files)) {
      if (data === null) fs.rmSync(path.join(dir, name));
      else fs.writeFileSync(path.join(dir, name), data);
    }
    run('add', '-A');
    run('commit', '-qm', message);
  };
  const start = async (unrelated) => {
    fs.rmSync(dir, { recursive: true, force: true });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'same-'));
    run('init', '-q', '-b', 'p');
    run('config', 'user.name', 'G');
    run('config', 'user.email', 'g@example.com');
    run('config', 'core.autocrlf', 'false');
    commit('R', { f: text(1, 5), gone: 'gone\n', low: 'low\n' });
    if (unrelated) run('checkout', '-q', '--orphan', 'q');
    else run('branch', 'q');
    if (!unrelated) {
      commit('p1', { p: 'p\n' });
      commit('p2', { f: text('both', 5), same: 'same\n', gone: null });
    }
    if (!unrelated) run('checkout', '-q', 'q');
    commit('q', { f: text('both', 'Q'), same: 'same\n', gone: null, q: 'q\n' });
    run('checkout', '-q', 'p');
    jj = await createJJ({ fs, dir, git, http });
    await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
    await jj.git.import();
    const bookmarks = await jj.bookmark.list();
    for (const name of ['p', 'q']) id[name] = bookmarks.find((b) => b.name === name).changeId;
    await change('M', { f: text('both', 'Q'), low: 'low\n', q: 'q\n', m: 'm\n' }, ['p', 'q']);
  };

  test('edit() of one that takes its work back, and takes out what both are on', async () => {
    await start(false);
    await jj.edit({ changeId: id.p });
    await change('p', { f: text(1, 5), same: null, gone: 'gone\n', low: null });
    await jj.edit({ changeId: id.M });
    expect(await filesOf('M')).toEqual({ ...both, p: 'p\n' });
    expect(onDisk()).toEqual({ ...both, p: 'p\n' });
  });

  test('without a common commit nothing goes that the other one has', async () => {
    await start(true);
    await jj.edit({ changeId: id.p });
    await change('p', { low: null, gone: null, p: 'p\n' });
    await jj.edit({ changeId: id.M });
    expect(await filesOf('M')).toEqual({
      f: text('both', 'Q'),
      low: 'low\n',
      q: 'q\n',
      m: 'm\n',
      p: 'p\n',
    });
  });
});

describe.each(Object.keys(edits))('%s', (name) => {
  test('of a change that takes its work back', async () => {
    await edits[name]({ f: text(1, 5), same: null, gone: 'gone\n' });
    expect(await filesOf('M')).toEqual({ ...both, p: 'p\n' });
    expect(onDisk()).toEqual({ ...both, p: 'p\n' });
  });

  test('of a change that does something else now', async () => {
    await edits[name]({ f: text('P', 5), p: 'p2\n', same: 'P\n', more: 'more\n' });
    expect(await filesOf('M')).toMatchObject({ p: 'p2\n', more: 'more\n', q: 'q\n' });
    expect((await filesOf('M')).f).toMatch(/P/);
    expect((await filesOf('M')).same).toMatch(/P/);
  });
});

test('squash() of one parent, undo() and redo()', async () => {
  const before = await filesOf('M');
  await jj.squash({ source: id.P, dest: id.S });
  expect(await filesOf('M')).toEqual(both);
  expect(onDisk()).toEqual(both);
  const { commitId } = await jj.graph.getChange(id.M);
  const names = execFileSync('git', ['ls-tree', '--name-only', commitId], { cwd: dir, env });
  expect(names.toString().trim().split('\n')).toEqual(['.gitignore', 'f', 'm', 'q', 'same']);
  await jj.undo();
  expect(await filesOf('M')).toEqual(before);
  expect(onDisk()).toEqual(before);
  await jj.redo();
  expect(await filesOf('M')).toEqual(both);
});

test('an edit below both reaches the merge once', async () => {
  await jj.edit({ changeId: id.R });
  await change('R', { f: `new\n${text(1, 5)}`, low: 'low\n' });
  expect(await filesOf('M')).toEqual({ ...both, f: `new\n${both.f}`, low: 'low\n', p: 'p\n' });
});

test('what the merge has taken out stays out', async () => {
  await change('M2', { same: null, p: null }, ['M']);
  await jj.edit({ changeId: id.M });
  await change('M', { same: null, p: null });
  await jj.edit({ changeId: id.P });
  await change('P', { more: 'more\n' });
  const { same: _, ...left } = both;
  expect(await filesOf('M')).toEqual({ ...left, more: 'more\n' });
});
