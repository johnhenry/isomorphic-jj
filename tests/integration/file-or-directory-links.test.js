/**
 * As file-or-directory.test.js, with a link instead of the file. What it leads to is
 * outside of the repository, and nothing there may be written or recorded.
 */

import { jest } from '@jest/globals';
import fs from 'fs';
import http from 'isomorphic-git/http/node';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';
import { linkTarget } from '../../src/core/file-contents.js';

const user = { userName: 'T', userEmail: 't@example.com' };

let base;
let dir;
let jj;
let warn;
let canLink = true;

const at = (name) => path.join(dir, name);
const open = async () => {
  jj = await createJJ({ fs, dir, git, http });
  await jj.graph.load();
  await jj.workingCopy.load();
};
const checkedOut = () => jj.workingCopy.getCurrentChangeId();
const live = () => jj.graph.getAll().filter((change) => !change.abandoned);
const isLink = () => Boolean(fs.lstatSync(at('d'), { throwIfNoEntry: false })?.isSymbolicLink());
// Windows has `\\` in it on disk. What is recorded has `/`, as in Git.
const slashed = (target) => (path.sep === '/' ? target : target.replaceAll('\\', '/'));
const targetOf = () => slashed(fs.readlinkSync(at('d')));
const toLink = () => {
  fs.rmSync(at('d'), { recursive: true, force: true });
  fs.symlinkSync('../outside', at('d'), 'dir');
};
const toDirectory = (data) => {
  fs.rmSync(at('d'), { recursive: true, force: true });
  fs.mkdirSync(at('d'));
  fs.writeFileSync(at('d/f'), data);
};
/** The names at `d` in a change; 'link' for the link. */
const shapeOf = async (changeId) => {
  const { fileSnapshot } = await jj.graph.getChange(changeId);
  return Object.entries(fileSnapshot)
    .filter(([name]) => /^d(\/|$)/.test(name))
    .map(([name, entry]) => (linkTarget(entry) === null ? `${name}: ${entry}` : 'link'));
};
/** Every change has one shape, and a Git commit with exactly its files. */
const expectSound = async () => {
  for (const change of live()) {
    const names = Object.keys(change.fileSnapshot).sort();
    expect(names.filter((a) => names.some((b) => b.startsWith(`${a}/`)))).toEqual([]);
    expect((await git.listFiles({ fs, dir, ref: change.commitId })).sort()).toEqual(names);
  }
};

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-shape-links-')));
  dir = path.join(base, 'repo');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(base, 'outside'));
  fs.writeFileSync(path.join(base, 'outside/f'), 'outside');
  try {
    fs.symlinkSync('outside', path.join(base, 'probe'), 'dir');
  } catch {
    canLink = false; // Windows, without the right to
  }
  jj = await createJJ({ fs, dir, git, http });
  await jj.git.init(user);
});

afterEach(() => {
  warn.mockRestore();
  expect(fs.readdirSync(path.join(base, 'outside'))).toEqual(['f']);
  expect(fs.readFileSync(path.join(base, 'outside/f'), 'utf8')).toBe('outside');
  fs.rmSync(base, { recursive: true, force: true });
});

test.each([
  ['edit()', (link) => jj.edit({ changeId: link })],
  ['new()', (link) => jj.new({ parents: [link] })],
])('%s leaves a nested repository where the link would be', async (_, run) => {
  if (!canLink) return;
  const mine = checkedOut();
  await jj.describe({ message: 'mine' });
  await jj.new();
  toLink();
  await jj.describe({ message: 'link' });
  const link = checkedOut();
  await jj.edit({ changeId: mine });
  expect(isLink()).toBe(false);
  fs.mkdirSync(at('d/private'), { recursive: true });
  await git.init({ fs, dir: at('d/private') });
  fs.writeFileSync(at('d/private/.gitignore'), '.env\n');
  fs.writeFileSync(at('d/private/.env'), 'SECRET');
  await run(link);
  expect(fs.readFileSync(at('d/private/.env'), 'utf8')).toBe('SECRET');
  expect(await shapeOf(mine)).toEqual([]);
  expect(warn.mock.calls.join()).toMatch(/are in the place of .*, and stay: d\./);
  await jj.edit({ changeId: mine });
  await jj.git.export();
  expect(await shapeOf(mine)).toEqual([]);
  await expectSound();
});

describe.each(['link', 'directory'])('a change that makes a %s out of the other one', (kind) => {
  const first = kind === 'link' ? () => toDirectory('1\n') : toLink;
  const other = kind === 'link' ? toLink : () => toDirectory('new\n');
  let below, edit, turn;

  beforeEach(async () => {
    if (!canLink) return;
    first();
    await jj.describe({ message: 'below' });
    below = checkedOut();
    await jj.new();
    // An edit there: other content, or a link to another place.
    if (kind === 'link') toDirectory('2\n');
    else {
      fs.unlinkSync(at('d'));
      fs.symlinkSync('../probe', at('d'), 'dir');
    }
    await jj.describe({ message: 'edit' });
    edit = checkedOut();
    await jj.new({ parents: [below] });
    other();
    await jj.describe({ message: 'turn' });
    turn = checkedOut();
  });

  it.each([
    ['rebase the edit', () => jj.rebase({ changeId: edit, newParent: turn }), () => edit],
    ['rebase the other', () => jj.rebase({ changeId: turn, newParent: edit }), () => turn],
    ['squash below the edit', () => jj.squash({ source: turn, dest: below }), () => edit],
    ['squash into the edit', () => jj.squash({ source: turn, dest: edit }), () => edit],
    ['squash into the other', () => jj.squash({ source: edit, dest: turn }), () => turn],
  ])('%s', async (_, run, target) => {
    if (!canLink) return;
    const kept = await shapeOf(target());
    const { conflicts } = await run();
    expect(conflicts).toMatchObject([{ type: 'path', path: 'd', changes: [target()] }]);
    expect(conflicts[0].message).toMatch(/a link/);
    expect(await shapeOf(target())).toEqual(kept);
    await expectSound();

    await jj.edit({ changeId: target() });
    expect(isLink()).toBe(kept[0] === 'link');
    await jj.conflicts.resolve({ conflictId: conflicts[0].conflictId, strategy: 'theirs' });
    expect(isLink()).toBe(kept[0] !== 'link');
    await expectSound();
    for (let i = 0; i < 3; i++) {
      await jj.undo();
      await expectSound();
    }
    await jj.redo();
    await open();
    await jj.new();
    await expectSound();
  });

  it('edit the change below', async () => {
    if (!canLink) return;
    await jj.edit({ changeId: below });
    other();
    await jj.describe({ message: 'now the other' });
    expect(await jj.conflicts.list()).toMatchObject([{ path: 'd', changes: [edit] }]);
    await expectSound();
    await jj.undo();
    await expectSound();
  });
});

describe.each([['../outside'], ['nowhere'], ['other'], ['work.txt']])(
  'a directory that was just replaced with a link to %s',
  (target) => {
    let base1, source, mine;
    const replace = () => {
      fs.rmSync(at('d'), { recursive: true });
      fs.symlinkSync(target, at('d'), 'dir');
      warn.mockClear();
    };
    const expectUntouched = () => {
      expect(fs.readFileSync(at('other/f'), 'utf8')).toBe('other');
      expect(fs.readdirSync(at('other'))).toEqual(['f']);
      expect(fs.readFileSync(at('work.txt'), 'utf8')).toBe('work');
      expect(fs.existsSync(at('nowhere'))).toBe(false);
    };

    beforeEach(async () => {
      if (!canLink) return;
      toDirectory('1');
      fs.mkdirSync(at('other'));
      fs.writeFileSync(at('other/f'), 'other');
      fs.writeFileSync(at('work.txt'), 'work');
      await jj.describe({ message: 'base' });
      base1 = checkedOut();
      await jj.new({ message: 'source' });
      source = checkedOut();
      toDirectory('2');
      fs.writeFileSync(at('d/g'), 'more');
      await jj.describe({ message: 'source' });
      await jj.new({ parents: [base1], message: 'mine' });
      mine = checkedOut();
    });

    it.each([
      ['edit()', () => jj.edit({ changeId: source })],
      ['new()', () => jj.new({ parents: [source] })],
    ])('%s records the link and brings the files back', async (_, run) => {
      if (!canLink) return;
      replace();
      await run();
      const files = ['d/f: 2', 'd/g: more'];
      expect(await shapeOf(mine)).toEqual(['link']);
      expect(fs.readFileSync(at('d/g'), 'utf8')).toBe('more');
      await jj.status();
      expect(await shapeOf(checkedOut())).toEqual(files);
      await jj.commit({ message: 'go on' });
      expect(await shapeOf(source)).toEqual(files);
      await expectSound();
      expectUntouched();
      while (!isLink()) await jj.undo();
      expect(targetOf()).toBe(slashed(target));
      expect(checkedOut()).toBe(mine);
      expect(await shapeOf(source)).toEqual(files);
      expectUntouched();
    });

    it.each([
      ['autoSnapshot is false', { autoSnapshot: false }, ''],
      ['Git ignores the name of the link', {}, 'd\n'],
    ])('the same when %s', async (_, options, ignored) => {
      if (!canLink) return;
      fs.writeFileSync(at('.gitignore'), `.jj/\n${ignored}`);
      jj = await createJJ({ fs, dir, git, http, ...options });
      await jj.graph.load();
      await jj.workingCopy.load();
      replace();
      const { notRestored } = await jj.edit({ changeId: source });
      expect(notRestored).toBeUndefined();
      // An ignored link is not in the change, but undo() brings it back too.
      expect(await shapeOf(mine)).toEqual(ignored ? [] : ['link']);
      expect(fs.readFileSync(at('d/g'), 'utf8')).toBe('more');
      await jj.describe({ message: 'source again' });
      expect(await shapeOf(source)).toEqual(['d/f: 2', 'd/g: more']);
      expectUntouched();
      await jj.undo();
      await jj.undo();
      expect(targetOf()).toBe(slashed(target));
      await jj.redo();
      expect(fs.readFileSync(at('d/g'), 'utf8')).toBe('more');
      expectUntouched();
    });

    it('undo() brings the files back, and redo() the link', async () => {
      if (!canLink) return;
      replace();
      await jj.undo();
      expect(fs.readFileSync(at('d/g'), 'utf8')).toBe('more');
      await jj.redo();
      expect(targetOf()).toBe(slashed(target));
      expectUntouched();
    });
  }
);

test('a .gitignore that is a link names no ignored files', async () => {
  if (!canLink) return;
  fs.writeFileSync(path.join(base, 'patterns'), 'cfg\n');
  try {
    fs.mkdirSync(at('cfg'));
    fs.writeFileSync(at('cfg/key'), '1');
    await jj.describe({ message: 'directory' });
    const directory = checkedOut();
    await jj.new();
    fs.rmSync(at('cfg'), { recursive: true });
    fs.rmSync(at('.gitignore'), { force: true });
    fs.symlinkSync('../patterns', at('.gitignore'));
    await jj.describe({ message: 'none' });
    fs.writeFileSync(at('cfg'), 'a file, not ignored');
    const { notRestored } = await jj.edit({ changeId: directory });
    expect(notRestored).toBeUndefined();
    expect(fs.readFileSync(at('cfg/key'), 'utf8')).toBe('1');
    await jj.undo();
    expect(fs.readFileSync(at('cfg'), 'utf8')).toBe('a file, not ignored');
    const { commitId } = await jj.describe({ message: 'with it' });
    expect(await git.listFiles({ fs, dir, ref: commitId })).toContain('cfg');
  } finally {
    fs.rmSync(path.join(base, 'patterns'));
  }
});

test('git.init() does not read a .gitignore that is a link', async () => {
  if (!canLink) return;
  const other = path.join(base, 'second');
  fs.mkdirSync(other);
  fs.symlinkSync('../repo/.gitignore', path.join(other, '.gitignore'));
  const read = [];
  const promises = {
    ...fs.promises,
    readFile: (name, ...rest) => {
      read.push(String(name));
      return fs.promises.readFile(name, ...rest);
    },
  };
  const second = await createJJ({ fs: { ...fs, promises }, dir: other, git, http });
  await second.git.init(user);
  expect(read.filter((name) => name === path.join(other, '.gitignore'))).toEqual([]);
});

describe('a repository of 1.15.0, which followed the link', () => {
  const ids = [];

  beforeEach(async () => {
    if (!canLink) return;
    ids.length = 0;
    toDirectory('real');
    await jj.describe({ message: 'c1' });
    for (const message of ['c2', 'c3']) {
      ids.push(checkedOut());
      await jj.new({ message });
      toDirectory('outside');
      fs.writeFileSync(at('a.txt'), message);
      await jj.describe({ message });
    }
    toLink();
    const name = at('.jj/repo/store/graph.json');
    const graph = JSON.parse(fs.readFileSync(name, 'utf8'));
    graph.version = 1;
    delete graph.snapshotFormat;
    for (const change of Object.values(graph.changes)) {
      for (const key of ['executables', 'gitTree', 'gitParents']) delete change[key];
    }
    fs.writeFileSync(name, JSON.stringify(graph));
    await open();
  });

  it('edit() of a change before the link, then commit()', async () => {
    if (!canLink) return;
    const [c1, c2] = ids;
    const { notRestored } = await jj.edit({ changeId: c1 });
    // The link is recorded in the change that was left, so the file can come back.
    expect(notRestored).toBeUndefined();
    expect(isLink()).toBe(false);
    expect(fs.readFileSync(at('d/f'), 'utf8')).toBe('real');
    fs.writeFileSync(at('work.txt'), 'work');
    await jj.commit({ message: 'more' });
    expect(await shapeOf(c1)).toEqual(['d/f: real']);
    expect(await shapeOf(c2)).toEqual(['d/f: outside']);
    await expectSound();

    await jj.undo();
    await jj.redo();
    await jj.commit({ message: 'again' });
    await open();
    await jj.describe({ message: 'after opening it' });
    await expectSound();
  });

  it('operations.restore() and undo() after that', async () => {
    if (!canLink) return;
    await jj.edit({ changeId: ids[0] });
    fs.writeFileSync(at('work.txt'), 'work');
    await jj.commit({ message: 'more' });
    const operations = await jj.operations.list();
    await jj.operations.restore({ operation: operations[1].id });
    await jj.undo();
    await jj.new();
    await expectSound();
  });
});
