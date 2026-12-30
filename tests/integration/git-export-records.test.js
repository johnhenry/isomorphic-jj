/** git.export() writes what merge(), resolve(), restore() and write() did (issue #134). */

import { jest } from '@jest/globals';
import fs from 'fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let source;
const current = () => jj.workingCopy.getCurrentChangeId();
const inGit = async () => {
  const found = {};
  for (const filepath of await git.listFiles({ fs, dir, ref: 'refs/heads/b' })) {
    const oid = await git.resolveRef({ fs, dir, ref: 'refs/heads/b' });
    const { blob } = await git.readBlob({ fs, dir, oid, filepath });
    if (filepath !== '.gitignore') found[filepath] = Buffer.from(blob).toString();
  }
  return found;
};

const start = async (options, own = 'q') => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
  jj = await createJJ({ fs, dir, git, http, ...options });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'a', data: '1\n2\n3\n' });
  await jj.describe({ message: 'O' });
  const base = current();
  await jj.new();
  await jj.write({ path: 'a', data: '1\nS\n3\n' });
  await jj.write({ path: 's', data: 's\n' });
  await jj.describe({ message: 'S' });
  source = current();
  await jj.new({ parents: [base] });
  await jj.write({ path: own, data: own === 'a' ? '1\nQ\n3\n' : 'q\n' });
  await jj.describe({ message: 'Q' });
  await jj.bookmark.set({ name: 'b', target: current() });
};

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each([[true], [false]])('autoSnapshot %s', (autoSnapshot) => {
  test('after merge()', async () => {
    await start({ autoSnapshot });
    await jj.merge({ source });
    await jj.git.export();
    expect(await inGit()).toEqual({ a: '1\nS\n3\n', q: 'q\n', s: 's\n' });
  });

  test('after merge() and conflicts.resolve()', async () => {
    await start({ autoSnapshot }, 'a');
    const { conflicts } = await jj.merge({ source });
    await jj.conflicts.resolve({ conflictId: conflicts[0].conflictId, strategy: 'theirs' });
    await jj.git.export();
    expect(await inGit()).toEqual({ a: '1\nS\n3\n', s: 's\n' });
  });

  test('after restore()', async () => {
    await start({ autoSnapshot });
    await jj.restore({ from: source, paths: ['a', 's'] });
    await jj.git.export();
    expect(await inGit()).toEqual({ a: '1\nS\n3\n', q: 'q\n', s: 's\n' });
  });

  test('after write(), and the changes above get it too', async () => {
    await start({ autoSnapshot });
    const below = current();
    await jj.new();
    await jj.bookmark.move({ name: 'b', to: current() });
    await jj.edit({ changeId: below });
    await jj.write({ path: 'late', data: 'late\n' });
    await jj.git.export();
    expect(await inGit()).toEqual({ a: '1\n2\n3\n', q: 'q\n', late: 'late\n' });
  });
});

test('an untracked file is recorded only with autoSnapshot', async () => {
  for (const autoSnapshot of [false, true]) {
    await start({ autoSnapshot });
    fs.writeFileSync(path.join(dir, 'mine'), 'mine\n');
    await jj.git.export();
    expect('mine' in (await inGit())).toBe(autoSnapshot);
    if (!autoSnapshot) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('nothing to record: no new commit and one operation', async () => {
  await start();
  const before = await jj.operations.list();
  const { commitId } = await jj.graph.getChange(current());
  await jj.git.export();
  expect((await jj.graph.getChange(current())).commitId).toBe(commitId);
  expect((await jj.operations.list()).length).toBe(before.length + 1);
});
