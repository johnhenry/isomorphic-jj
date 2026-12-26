/** A change with several parents has the files of all of them (issues #117 and #130). */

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
let R;
const at = (name) => path.join(dir, name);
const read = (name) => fs.readFileSync(at(name), 'utf8');
const current = () => jj.workingCopy.getCurrentChangeId();
const filesOf = async (id = current()) => {
  const { '.gitignore': _, ...files } = (await jj.graph.getChange(id)).fileSnapshot;
  return files;
};
const onDisk = () => fs.readdirSync(dir).filter((name) => !name.startsWith('.'));
const inCommit = async (id = current()) => {
  const { commitId } = await jj.graph.getChange(id);
  return (await git.listFiles({ fs, dir, ref: commitId })).filter((name) => name !== '.gitignore');
};
const list = () => jj.conflicts.list();
/** A change on `parents` that writes `files`; null removes one. */
const change = async (message, files, parents) => {
  if (parents) await jj.new({ parents });
  for (const [name, data] of Object.entries(files)) {
    if (data === null) await jj.remove({ path: name });
    else await jj.write({ path: name, data });
  }
  await jj.describe({ message });
  return current();
};
const start = async (withGit = true) => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-'));
  jj = await createJJ({ fs, dir, ...(withGit && { git, http }) });
  const init = { userName: 'T', userEmail: 't@example.com' };
  await (withGit ? jj.git.init(init) : jj.init(init));
  R = await change('R', { r: 'r\n', c: '1\n2\n3\n4\n5\n' });
};

beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await start();
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

test.each([[true], [false]])('the files of both, with Git: %s', async (withGit) => {
  fs.rmSync(dir, { recursive: true, force: true });
  await start(withGit);
  const a = await change('A', { a: 'a\n', c: 'A\n2\n3\n4\n5\n' }, [R]);
  const b = await change('B', { b: 'b\n', r: null, c: '1\n2\n3\n4\nB\n' }, [R]);
  const made = await jj.new({ parents: [a, b] });
  expect(await filesOf()).toEqual({ a: 'a\n', b: 'b\n', c: 'A\n2\n3\n4\nB\n' });
  expect(onDisk().sort()).toEqual(['a', 'b', 'c']);
  expect(read('c')).toBe('A\n2\n3\n4\nB\n');
  expect(await list()).toEqual([]);
  expect(made.conflicts).toBeUndefined();
  if (withGit) expect(await inCommit()).toEqual(['a', 'b', 'c']);
  expect(await jj.diff()).toMatchObject({ files: [] });
});

test('three parents', async () => {
  const a = await change('A', { a: 'a\n' }, [R]);
  const b = await change('B', { b: 'b\n' }, [a]);
  const c = await change('C', { x: 'x\n' }, [R]);
  await jj.new({ parents: [a, c, b] });
  expect(Object.keys(await filesOf()).sort()).toEqual(['a', 'b', 'c', 'r', 'x']);
});

test('parents that are on top of each other', async () => {
  const a = await change('A', { a: 'a\n' }, [R]);
  const b = await change('B', { a: 'b\n', r: null }, [a]);
  await jj.new({ parents: [a, b] });
  expect(await filesOf()).toEqual(await filesOf(b));
  await jj.new({ parents: [b, a] });
  expect(await filesOf()).toEqual(await filesOf(b));
  expect(await list()).toEqual([]);
});

test('parents that were merged in both directions before', async () => {
  const a = await change('A', { c: 'A\n2\n3\n4\n5\n' }, [R]);
  const b = await change('B', { c: '1\n2\n3\n4\nB\n' }, [R]);
  const ab = await change('AB', { x: 'x\n' }, [a, b]);
  const ba = await change('BA', { c: 'A2\n2\n3\n4\nB\n' }, [b, a]);
  await jj.new({ parents: [ab, ba] });
  expect((await filesOf()).c).toBe('A2\n2\n3\n4\nB\n');
  expect(await list()).toEqual([]);
});

test('a conflict, and undo() and redo() of it', async () => {
  const a = await change('A', { c: 'A\n' }, [R]);
  const b = await change('B', { c: 'B\n' }, [R]);
  const { conflicts } = await jj.new({ parents: [a, b] });
  expect(conflicts.map(({ path: name }) => name)).toEqual(['c']);
  expect(await list()).toHaveLength(1);
  expect(read('c')).toMatch(/^<<<<<<< ours\nA\n[^]*B\n>>>>>>> theirs$/);
  expect((await jj.status()).conflicts).toHaveLength(1);
  await jj.undo();
  expect(await list()).toEqual([]);
  expect(read('c')).toBe('B\n');
  await jj.redo();
  const [conflict] = await list();
  await jj.conflicts.resolve({ conflictId: conflict.conflictId, resolution: 'both\n' });
  await jj.describe({ message: 'M' });
  expect((await filesOf()).c).toBe('both\n');
});

test('restore() that puts back the markers has the conflict again, abandon() has not', async () => {
  const a = await change('A', { c: 'A\n' }, [R]);
  const b = await change('B', { c: 'B\n' }, [R]);
  const [{ conflictId }] = (await jj.new({ parents: [a, b] })).conflicts;
  await jj.restore({ paths: ['c'] });
  expect(await list()).toHaveLength(1); // it has not been resolved
  await jj.conflicts.resolve({ conflictId, resolution: 'both\n' });
  await jj.describe({ message: 'M' });

  const { conflicts } = await jj.restore({ paths: ['c'] });
  expect(read('c')).toContain('<<<<<<<');
  expect(conflicts).toMatchObject([{ path: 'c' }]);
  expect(await list()).toHaveLength(1);
  await jj.undo();
  expect(read('c')).toBe('both\n');
  expect(await list()).toEqual([]);
  await jj.redo();
  expect(await list()).toHaveLength(1);

  await jj.abandon(); // a new merge of the same two is the working copy then
  expect(await list()).toMatchObject([{ path: 'c', changes: [current()] }]);
  await jj.undo();
  expect(await list()).toHaveLength(1);
});

test('a file in one and a directory in the other', async () => {
  const a = await change('A', { d: 'file\n' }, [R]);
  const b = await change('B', { 'd/f': 'dir\n', b: 'b\n' }, [R]);
  const { conflicts } = await jj.new({ parents: [a, b] });
  expect(conflicts).toMatchObject([{ type: 'path', path: 'd' }]);
  expect(Object.keys(await filesOf()).sort()).toEqual(['b', 'c', 'd', 'r']);
  expect(read('d')).toBe('file\n');
  await jj.conflicts.resolve({ conflictId: conflicts[0].conflictId, strategy: 'theirs' });
  expect(read('d/f')).toBe('dir\n');
});

test('a listener that stops new() leaves no conflict', async () => {
  const a = await change('A', { c: 'A\n' }, [R]);
  const b = await change('B', { c: 'B\n' }, [R]);
  const stop = (event) => event.preventDefault();
  jj.addEventListener('change:creating', stop);
  await expect(jj.new({ parents: [a, b] })).rejects.toMatchObject({ code: 'EVENT_CANCELLED' });
  jj.removeEventListener('change:creating', stop);
  expect(await list()).toEqual([]);
  expect(current()).toBe(b);
});

test('a file that nothing tracks, in the place of one of the second parent', async () => {
  const a = await change('A', { a: 'a\n' }, [R]);
  const b = await change('B', { b: 'b\n' }, [R]);
  await jj.edit({ changeId: a });
  fs.writeFileSync(at('b'), 'mine\n');
  await jj.new({ parents: [a, b] });
  await jj.undo();
  expect(read('b')).toBe('mine\n');
});

test('changes above get what changes in the second parent', async () => {
  const a = await change('A', { a: 'a\n' }, [R]);
  const b = await change('B', { b: 'b\n' }, [R]);
  const m = await change('M', { m: 'm\n' }, [a, b]);
  await jj.edit({ changeId: b });
  await change('B', { b: 'b2\n', late: 'late\n' });
  expect(await filesOf(m)).toMatchObject({ a: 'a\n', b: 'b2\n', late: 'late\n', m: 'm\n' });
});

describe('what a change did, when it has two parents,', () => {
  let a;
  let b;
  let m;
  beforeEach(async () => {
    a = await change('A', { a: 'a\n' }, [R]);
    b = await change('B', { b: 'b\n' }, [R]);
    m = await change('M', { m: 'm\n' }, [a, b]);
  });

  test('is what diff() shows', async () => {
    expect((await jj.diff()).files.map((file) => file.path)).toEqual(['m']);
  });

  test('is what squash() folds into a parent', async () => {
    await jj.squash({ source: m, dest: a });
    expect(await filesOf(a)).toMatchObject({ a: 'a\n', m: 'm\n' });
    expect(await filesOf(a)).not.toHaveProperty('b');
  });

  test('is what squash() folds, and the changes above keep it with all conflicts', async () => {
    await jj.edit({ changeId: b });
    await change('B', { a: 'other\n' });
    const above = await change('T', { t: 't\n' }, [m]);
    expect(await list()).toMatchObject([
      { path: 'a', changes: expect.arrayContaining([m, above]) },
    ]);
    await jj.squash({ source: m, dest: a });
    expect(Object.keys(await filesOf(above)).sort()).toEqual(['a', 'b', 'c', 'm', 'r', 't']);
    expect(await list()).toMatchObject([{ path: 'a', changes: [above] }]);
  });

  test('is what rebase() takes along', async () => {
    await jj.rebase({ changeId: m, newParent: R });
    expect(Object.keys(await filesOf(m)).sort()).toEqual(['c', 'm', 'r']);
  });

  test('is what restore() takes back', async () => {
    await jj.write({ path: 'b', data: 'other\n' });
    await jj.restore({ paths: ['b'] });
    expect(read('b')).toBe('b\n');
  });

  test('is what absorb() looks at', async () => {
    await jj.write({ path: 'b', data: 'better\n' });
    await jj.absorb();
    expect((await filesOf(b)).b).toBe('better\n');
    expect(await filesOf(a)).not.toHaveProperty('b');
    expect(await filesOf(m)).toMatchObject({ a: 'a\n', b: 'better\n', m: 'm\n' });
  });

  test('stays when absorb() changes something below both', async () => {
    await jj.new();
    await jj.write({ path: 'b', data: 'better\n' });
    await jj.absorb();
    expect((await filesOf(b)).b).toBe('better\n');
    expect(await filesOf(m)).toMatchObject({ a: 'a\n', b: 'better\n', m: 'm\n' });
  });

  test('is all that is lost with abandon()', async () => {
    await jj.abandon();
    expect(Object.keys(await filesOf()).sort()).toEqual(['a', 'b', 'c', 'r']);
    expect((await jj.graph.getChange(current())).parents).toEqual([a, b]);
  });
});

test('a merge that an earlier version made did not take out what it lacks', async () => {
  const a = await change('A', { a: 'a\n' }, [R]);
  const b = await change('B', { b: 'b\n' }, [R]);
  // It has the files of the first parent only.
  const old = async () => {
    const m = await change('M', { m: 'm\n' }, [a]);
    const graph = path.join(dir, '.jj/repo/store/graph.json');
    const data = JSON.parse(fs.readFileSync(graph, 'utf8'));
    data.changes[m].parents = [a, b];
    fs.writeFileSync(graph, JSON.stringify(data));
    jj = await createJJ({ fs, dir, git, http });
    return m;
  };
  let m = await old();
  await jj.write({ path: 'a', data: 'a2\n' });
  await jj.absorb();
  expect(await filesOf(a)).toMatchObject({ a: 'a2\n' });
  expect(await filesOf(b)).toMatchObject({ b: 'b\n' });
  expect((await jj.diff()).files.map((file) => file.path)).toEqual(['m']);

  await jj.rebase({ changeId: m, newParent: b });
  expect(await filesOf(m)).toMatchObject({ b: 'b\n', m: 'm\n' });
  m = await old();
  const above = await change('T', { t: 't\n' }, [m]);
  await jj.squash({ source: m, dest: b });
  expect(await filesOf(b)).toMatchObject({ b: 'b\n', m: 'm\n' });
  expect(Object.keys(await filesOf(above)).sort()).toEqual(['a', 'b', 'c', 'm', 'r', 't']);
});

test('what a merge took out itself is out, also after undo(), amend() and git.import()', async () => {
  const a = await change('A', { a: 'a\n' }, [R]);
  const b = await change('B', { b: 'b\n' }, [R]);
  const m = await change('M', { b: null }, [a, b]);
  await jj.amend({ message: 'M2' });
  await jj.undo();
  await jj.redo();
  await jj.bookmark.set({ name: 'x', target: m });
  await jj.git.export();
  await jj.git.import();
  jj = await createJJ({ fs, dir, git, http });
  const shown = async (to) => (await jj.diff({ to })).files.map((file) => [file.path, file.status]);
  expect(await shown(m)).toEqual([['b', 'deleted']]);
  const [copy] = (await jj.duplicate({ changes: [m] })).changeIds;
  expect(await shown(copy)).toEqual([['b', 'deleted']]);
});

describe('three branches that Git made, of which one brings back what an earlier commit took', () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const run = (...args) => execFileSync('git', args, { cwd: dir, env }).toString().trim();
  const commit = (message, files) => {
    for (const [name, data] of Object.entries(files)) {
      if (data === null) fs.rmSync(at(name));
      else fs.writeFileSync(at(name), data);
    }
    run('add', '-A');
    run('commit', '-qm', message);
  };

  test.each([
    ['a file', null],
    ['a line', 'other\n'],
  ])('%s', async (_, meanwhile) => {
    fs.rmSync(dir, { recursive: true, force: true });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-'));
    run('init', '-q', '-b', 'a');
    run('config', 'user.name', 'G');
    run('config', 'user.email', 'g@example.com');
    run('config', 'core.autocrlf', 'false');
    commit('base', { d: 'd\n' });
    run('checkout', '-qb', 'b');
    commit('takes it', { d: meanwhile });
    run('branch', 'c');
    commit('b', { b: 'b\n' });
    run('checkout', '-q', 'c');
    commit('brings it back', { d: 'd\n' });
    run('checkout', '-q', 'a');
    commit('a', { a: 'a\n' });
    jj = await createJJ({ fs, dir, git, http });
    await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
    await jj.git.import();
    const bookmarks = await jj.bookmark.list();
    for (const names of ['abc', 'bca', 'cab']) {
      const parents = [...names].map((n) => bookmarks.find(({ name }) => name === n).changeId);
      expect((await jj.new({ parents })).conflicts).toBeUndefined();
      expect(await filesOf()).toEqual({ a: 'a\n', b: 'b\n', d: 'd\n' });
    }
  });
});

test('long history below two branches from Git is not read', async () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  fs.rmSync(dir, { recursive: true, force: true });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-'));
  let input = '';
  const commit = (ref, mark, from, name) => {
    input += `commit ${ref}\nmark :${mark}\ncommitter G <g@example.com> ${1.7e9 + mark} +0000\n`;
    input += `data 1\nx\n${from ? `from :${from}\n` : ''}M 100644 inline ${name}\ndata 1\nx\n`;
  };
  for (let i = 1; i <= 200; i++) commit('refs/heads/main', i, i - 1, `f${i % 3}`);
  for (let i = 201; i <= 230; i++) commit('refs/heads/main', i, i - 1, 'long');
  commit('refs/heads/b', 231, 200, 'b');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, env });
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, env, input });
  execFileSync('git', ['reset', '-q', '--hard'], { cwd: dir, env });
  jj = await createJJ({ fs, dir, git, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.git.import();
  const bookmarks = await jj.bookmark.list();
  const parents = ['main', 'b'].map((n) => bookmarks.find(({ name }) => name === n).changeId);
  const read = jest.spyOn(jj.backend, 'readHistory');
  await jj.new({ parents });
  expect(Object.keys(await filesOf()).sort()).toEqual(['b', 'f0', 'f1', 'f2', 'long']);
  expect(read.mock.calls.length).toBeGreaterThan(0);
  expect(read.mock.calls.length).toBeLessThan(40);
});

describe('what is in the commits only', () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const run = (...args) => execFileSync('git', args, { cwd: dir, env }).toString().trim();
  const link = async (name, oid) =>
    run('update-index', '--add', '--cacheinfo', `160000,${oid},${name}`);
  const one = '1'.repeat(40);
  const two = '2'.repeat(40);

  test('files outside the sparse patterns', async () => {
    await change('R', { 'src/r': 'r\n', 'docs/r': 'r\n' });
    const a = await change('A', { 'src/a': 'a\n', 'docs/a': 'a\n' }, [R]);
    const b = await change('B', { 'src/b': 'b\n', 'docs/b': 'b\n', 'docs/r': 'B\n' }, [R]);
    await jj.sparse.set({ patterns: ['src/**'] });
    await change('B', { 'src/b': 'b2\n' });
    for (const parents of [
      [a, b],
      [b, a],
    ]) {
      await jj.new({ parents });
      await change('M', { 'src/m': 'm\n' });
      const names = ['docs/a', 'docs/b', 'docs/r', 'src/a', 'src/b', 'src/m', 'src/r'];
      expect((await inCommit()).filter((name) => name.includes('/'))).toEqual(names);
      expect(run('show', `${(await jj.graph.getChange(current())).commitId}:docs/r`)).toBe('B');
    }
  });

  test('submodules', async () => {
    fs.rmSync(dir, { recursive: true, force: true });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-'));
    run('init', '-q', '-b', 'main');
    run('config', 'user.name', 'G');
    run('config', 'user.email', 'g@example.com');
    fs.writeFileSync(at('f'), 'f\n');
    run('add', 'f');
    for (const name of ['same', 'moved', 'gone']) await link(name, one);
    run('commit', '-qm', 'base');
    run('checkout', '-qb', 'b');
    await link('moved', two);
    await link('added', two);
    run('update-index', '--force-remove', 'gone');
    run('commit', '-qm', 'b');
    run('checkout', '-q', 'main');
    run('commit', '-q', '--allow-empty', '-m', 'a');
    jj = await createJJ({ fs, dir, git, http });
    await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
    await jj.git.import();
    const bookmarks = await jj.bookmark.list();
    const [a, b] = ['main', 'b'].map((n) => bookmarks.find(({ name }) => name === n).changeId);
    for (const parents of [
      [a, b],
      [b, a],
    ]) {
      const { changeId } = await jj.new({ parents });
      const { commitId } = await jj.graph.getChange(changeId);
      const links = run('ls-tree', commitId)
        .split('\n')
        .filter((line) => line.startsWith('160000'))
        .map((line) => line.split(/\s+/).slice(2).join(' '));
      expect(links).toEqual([`${two} added`, `${two} moved`, `${one} same`]);
    }
  });
});
