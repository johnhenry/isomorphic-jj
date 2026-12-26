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

/** As new() of 1.15.0 and earlier made a merge: it has the files of its first parent. */
const madeBefore = async (name) => {
  const { isMerged: _, ...merge } = await jj.graph.getChange(id[name]);
  await jj.graph.updateChange({ ...merge, isMerged: false });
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

describe('a merge that does not have the work of its second parent', () => {
  test('gets it when the first parent does the same', async () => {
    await change('N', { f: text(1, 5), gone: 'gone\n', q: null, same: null }, ['S', 'Q']);
    await madeBefore('N');
    expect(await filesOf('N')).toEqual({ f: text(1, 5), gone: 'gone\n', s: 's\n' });
    await jj.edit({ changeId: id.S });
    await change('S', { f: text('both', 'Q'), q: 'q\n', gone: null });
    await jj.edit({ changeId: id.N });
    const all = { f: text('both', 'Q'), q: 'q\n', s: 's\n' };
    expect(await filesOf('N')).toEqual(all);
    expect(onDisk()).toEqual(all);
  });

  test('gets a file that replaces a directory', async () => {
    await change('B', { c: '2\n' }, ['R']);
    await change('A', { 'c/in': 'in\n' }, ['R']);
    await change('N', { 'c/in': 'in\n' }, ['A', 'B']);
    await madeBefore('N');
    await jj.edit({ changeId: id.A });
    fs.rmSync(path.join(dir, 'c'), { recursive: true });
    await change('A', { c: '2\n' });
    await jj.edit({ changeId: id.N });
    expect(await filesOf('N')).toEqual({ f: text(1, 5), gone: 'gone\n', c: '2\n' });
    expect(onDisk()).toEqual({ f: text(1, 5), gone: 'gone\n', c: '2\n' });
  });
});

test.each([
  ['a directory', 'k', 'k/in'],
  ['a file', 'k/in', 'k'],
])('both parents have %s in the place of the other kind', async (_, old, name) => {
  const put = async (file, data, parents) => {
    if (parents) await jj.new({ parents: parents.map((parent) => id[parent]) });
    const other = file === old ? name : old;
    if (fs.existsSync(path.join(dir, other))) await jj.remove({ path: other });
    fs.rmSync(path.join(dir, 'k'), { recursive: true, force: true });
    await jj.write({ path: file, data });
  };
  await put(old, 'old\n', ['R']);
  await change('K', {});
  for (const parent of ['A', 'B']) {
    await put(name, 'new\n', ['K']);
    await change(parent, {});
  }
  await change('N', {}, ['A', 'B']);
  const all = { f: text(1, 5), gone: 'gone\n', [name]: 'new\n' };
  expect(await filesOf('N')).toEqual(all);
  await jj.edit({ changeId: id.A });
  await put(old, 'old\n');
  await change('A', {});
  await jj.edit({ changeId: id.N });
  expect(await filesOf('N')).toEqual(all);
  expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe('new\n');
});

test('the merge has one of two lines of its second parent', async () => {
  await change('A', { f: text('both', 5) }, ['R']);
  await change('N', { f: text('both', 5) }, ['A', 'Q']);
  await madeBefore('N');
  await jj.edit({ changeId: id.A });
  await jj.squash({ source: id.A, dest: id.S });
  await jj.edit({ changeId: id.N });
  expect((await filesOf('N')).f).toBe(text('both', 5));
  expect(onDisk().f).toBe(text('both', 5));
});

const words = (text) => text && `${text.split(' ').join('\n')}\n`;
test.each([
  // what both are on, P, Q, the merge, P edited, the merge after that
  [
    'a line that neither did',
    '1 2 3 4 5',
    '1 2 3 4 5',
    '1 2 3 4 q',
    '1 2 3 4 q',
    '1 3 4 5',
    '1 3 4 q',
  ],
  ['something new in its place', '1 2 3', 'FIX 2 3', 'FIX 2 3', 'FIX 2 3', 'P2 2 3', 'conflict'],
  [
    'the same line elsewhere',
    '1 2 3 4 5 6 7',
    '1 x 2 3 4 5 6 7',
    '1 2 3 4 5 6 x 7',
    '1 x 2 3 4 5 6 x 7',
    '1 2 3 4 5 6 7',
    '1 2 3 4 5 6 x 7',
  ],
  [
    'a line that both deleted',
    '1 2 3 4 5',
    '1 2 4 5',
    '1 2 4 5',
    '1 2 4 5',
    '1 2 3 4 5',
    '1 2 4 5',
  ],
  [
    'the line next to it',
    '1 2 3 4',
    'FIX p2 3 4',
    'FIX 2 3 4',
    'FIX p2 3 4',
    '1 2 3 4',
    'FIX 2 3 4',
  ],
  ['one line of a block', '1 2 3', '1 a b 2 3', '1 a b 2 3', '1 a b 2 3', '1 a 2 3', 'conflict'],
  ['a file that both added', null, 'a p b', 'a b q', 'a p b q', null, 'a b q'],
  ['a file that both deleted', '1 2', null, null, null, '1 2', null],
  [
    'a line, and changes the next one',
    '1 2 3',
    'FIX 2 3',
    'FIX 2 3',
    'FIX 2 3',
    '1 N N2 3',
    'FIX N N2 3',
  ],
])('one parent takes back %s', async (_, base, p, q, merge, edited, expected) => {
  const content = (text) => ({ w: words(text) });
  await change('B', base ? content(base) : {});
  await change('X', p !== base ? content(p) : {}, ['B']);
  await change('Y', q !== base ? content(q) : {}, ['B']);
  await jj.new({ parents: [id.X, id.Y] });
  await change('N', merge !== p ? content(merge) : {});
  await jj.edit({ changeId: id.X });
  await change('X', content(edited));
  await jj.edit({ changeId: id.N });
  const { w } = await filesOf('N');
  expect(onDisk().w).toBe(w);
  if (expected !== 'conflict') return expect(w).toBe(words(expected) ?? undefined);
  expect(w).toBe(`<<<<<<< ours\n${words(edited)}=======\n${words(q)}>>>>>>> theirs`);
  expect((await jj.conflicts.list()).map((conflict) => conflict.path)).toEqual(['w']);
});

test('a shared line taken back first, and the lines next to it changed after that', async () => {
  await change('B', { w: words('1 2 3 4 5 6') });
  await change('X', { w: words('FIX 2 3 4 5 6') }, ['B']);
  await change('Y', { w: words('FIX 2 3 4 5 q') }, ['B']);
  await change('N', {}, ['X', 'Y']);
  await change('Old', { w: words('FIX 2 3 4 5 6') }, ['X', 'Y']);
  await madeBefore('Old'); // without the last line of the second parent
  await jj.edit({ changeId: id.X });
  await change('X', { w: words('1 2 3 4 5 6') });
  await change('X', { w: words('1 N N2 3 4 5 6') });
  expect((await filesOf('N')).w).toBe(words('FIX N N2 3 4 5 q'));
  await jj.edit({ changeId: id.Old });
  expect((await filesOf('Old')).w).toBe(words('FIX N N2 3 4 5 6'));
  expect(onDisk().w).toBe(words('FIX N N2 3 4 5 6'));
});

test.each([
  ['the lowest one first', ['R', 'K2', 'K']],
  ['the highest one first', ['K2', 'R', 'K']],
])('what the merge took out stays out when it goes into a lower parent, %s', async (_, parents) => {
  await change('K', { k: 'k\n' }, ['R']);
  await change('K2', { out: 'out\n' }, ['K']);
  await change('N', { out: null }, parents);
  await jj.squash({ source: id.K2, dest: id.K });
  expect(await filesOf('K')).toHaveProperty('out');
  expect(await filesOf('N')).toEqual({ f: text(1, 5), gone: 'gone\n', k: 'k\n' });
});

test('a mode that both parents set', async () => {
  const isExecutable = async (name) =>
    ((await jj.graph.getChange(id[name])).executables || []).includes('x');
  const chmod = (mode) => fs.chmodSync(path.join(dir, 'x'), mode);
  if (process.platform === 'win32') return;
  await change('B', { x: 'x\n' });
  for (const name of ['X', 'Y']) {
    await jj.new({ parents: [id.B] });
    chmod(0o755);
    await change(name, {});
    expect(await isExecutable(name)).toBe(true);
  }
  await change('N', {}, ['X', 'Y']);
  await jj.edit({ changeId: id.X });
  chmod(0o644);
  await change('X', { p2: 'p2\n' });
  expect(await isExecutable('X')).toBe(false);
  await jj.edit({ changeId: id.N });
  expect(await isExecutable('N')).toBe(true);
  expect(onDisk().p2).toBe('p2\n');
});

test('a directory in the place of a file that both parents had', async () => {
  await jj.edit({ changeId: id.P });
  await change('P', { same: null, 'same/in': 'in\n' });
  await jj.edit({ changeId: id.M });
  const { same: _, ...rest } = both;
  expect(await filesOf('M')).toEqual({ ...rest, p: 'p\n', 'same/in': 'in\n' });
  expect(fs.readFileSync(path.join(dir, 'same/in'), 'utf8')).toBe('in\n');
});

test.each([
  ['another line', 'both\n2\nM\n4\nQ\n'],
  ['the line of the other parent', 'both\n2\n3\n4\nM\n'],
])('the merge changed %s of the file', async (_, data) => {
  await jj.edit({ changeId: id.M });
  await change('M', { f: data });
  await jj.edit({ changeId: id.P });
  await change('P', { f: text(1, 5) });
  await jj.edit({ changeId: id.M });
  expect((await filesOf('M')).f).toBe(data);
  expect(onDisk().f).toBe(data);
});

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
      same: 'same\n',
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

test('abandon() of one parent, undo() and redo()', async () => {
  const before = await filesOf('M');
  await jj.abandon({ changeId: id.P });
  expect(await filesOf('M')).toEqual(both);
  expect(onDisk()).toEqual(both);
  await jj.undo();
  expect(await filesOf('M')).toEqual(before);
  expect(onDisk()).toEqual(before);
  await jj.redo();
  expect(await filesOf('M')).toEqual(both);
});

test('a conflict goes when the parents agree again, and comes when they do not any more', async () => {
  await change('C', { f: text('C', 5) }, ['R']);
  await jj.new({ parents: [id.Q, id.C] });
  id.N = jj.workingCopy.getCurrentChangeId();
  expect(await jj.conflicts.list()).toMatchObject([{ path: 'f', changes: [id.N] }]);
  for (const [first, left, right] of [
    [1, 'both', 'Q'],
    ['C', 'both', 'C'],
  ]) {
    await jj.edit({ changeId: id.C });
    await change('C', { f: text(first, 5) });
    const { f } = await filesOf('N');
    if (first === 1) {
      expect(f).toBe(text(left, right));
      expect(await jj.conflicts.list()).toEqual([]);
    } else {
      expect(f).toMatch(/^<<<<<<< ours\nboth\n/);
      expect(await jj.conflicts.list()).toMatchObject([{ path: 'f', changes: [id.N] }]);
    }
  }
  await jj.undo();
  expect(await jj.conflicts.list()).toEqual([]);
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
