/**
 * Issue #82 — commits when `git gc` has deleted objects that no ref led to, and next to
 * submodules that are checked out.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let base;
let dir;
let jj;
// Not os.devNull: Git on Windows cannot open that.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const run = (cwd, ...args) => {
  const settings = ['user.name=T', 'user.email=t@example.com', 'protocol.file.allow=always'];
  const all = [...settings.flatMap((setting) => ['-c', setting]), ...args];
  return execFileSync('git', all, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
};
const at = (name) => path.join(dir, name);
const put = (name, data) => fs.writeFileSync(at(name), data);
const open = async () => {
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.status();
};
const current = () => jj.workingCopy.getCurrentChangeId();
const describeWith = async (message, name) => {
  put(name, message);
  await jj.describe({ message });
  return current();
};
const lsTree = (ref) =>
  run(dir, 'ls-tree', '-r', ref)
    .split('\n')
    .map((line) => `${line.slice(0, 6)} ${line.split('\t')[1]}`);

beforeEach(async () => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-gone-')));
  dir = path.join(base, 'repo');
  fs.mkdirSync(dir);
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
});

afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe.each([
  ['the same process', false],
  ['a new process', true],
])('after git gc, in %s', (_, isNew) => {
  let first;
  let side;

  beforeEach(async () => {
    first = await describeWith('base', 'a');
    await jj.new();
    side = await describeWith('side', 'side');
    await jj.new({ parents: [first] });
    await describeWith('mainline', 'm');
    run(dir, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all');
    run(dir, 'gc', '-q', '--prune=now');
    if (isNew) await open();
  });

  afterEach(async () => {
    expect(run(dir, 'fsck', '--no-dangling', '--no-reflogs')).toBe('');
    // The branch is at the commit of the working copy, on that of its parent.
    const { commitId, parents } = await jj.graph.getChange(current());
    const { commitId: parent } = await jj.graph.getChange(parents[0]);
    expect(run(dir, 'log', '-1', '--format=%H %P')).toBe(`${commitId} ${parent}`);
  });

  it('undo() leads to a commit that exists', async () => {
    await jj.undo();
    await jj.undo();
  });

  it('edit() and describe() write every file again', async () => {
    await jj.edit({ changeId: side });
    await jj.describe({ message: 'side, reworded' });
    expect(lsTree('HEAD')).toEqual(['100644 .gitignore', '100644 a', '100644 side']);
  });

  it('new() on a change whose commit is gone', async () => {
    await jj.new({ parents: [side] });
    await describeWith('on side', 'b');
    expect(run(dir, 'log', '--format=%s')).toBe('on side\nside\nbase');
  });

  it('git.export() of a bookmark on it', async () => {
    await jj.bookmark.set({ name: 'topic', changeId: side });
    await jj.git.export();
    expect(run(dir, 'log', '--format=%s', 'topic')).toBe('side\nbase');
  });
});

describe('a submodule', () => {
  let other;
  let imported;
  const link = '160000 sub';

  beforeEach(async () => {
    other = path.join(base, 'other');
    fs.mkdirSync(other);
    run(other, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(other, 'inner'), '1');
    run(other, 'add', '-A');
    run(other, 'commit', '-q', '-m', 'inner');
    await describeWith('base', 'a');
    run(dir, 'checkout', '-q', '-b', 'with-sub');
    run(dir, 'submodule', 'add', '-q', other, 'sub');
    run(dir, 'commit', '-q', '-m', 'add sub');
    await jj.git.import();
    imported = (await jj.graph.findChangeByCommitId(run(dir, 'rev-parse', 'HEAD'))).changeId;
  });

  it('that is checked out stays one, and its files are not recorded', async () => {
    await jj.new({ parents: [imported] });
    const next = await describeWith('next', 'b');
    fs.writeFileSync(at('sub/inner'), 'changed');
    fs.writeFileSync(at('sub/new'), 'new');
    await jj.write({ path: 'sub/written', data: 'w' });
    await jj.describe({ message: 'next' });
    expect(lsTree('HEAD')).toContain(link);
    expect(lsTree('HEAD').join()).not.toContain('sub/');
    expect(Object.keys((await jj.graph.getChange(next)).fileSnapshot).join()).not.toContain('sub');

    // Nothing in it changes, also when a change without it is checked out.
    const before = (await jj.graph.getChange(imported)).parents[0] || next;
    await jj.edit({ changeId: imported });
    await jj.edit({ changeId: before });
    await jj.status();
    expect(fs.readdirSync(at('sub')).sort()).toEqual(['.git', 'inner', 'new', 'written']);
    expect(fs.readFileSync(at('sub/inner'), 'utf8')).toBe('changed');
  });

  it('that files took the place of is replaced', async () => {
    await jj.new({ parents: [imported] });
    fs.rmSync(at('sub'), { recursive: true });
    fs.mkdirSync(at('sub'));
    await describeWith('files', 'sub/file');
    expect(lsTree('HEAD')).toContain('100644 sub/file');
    expect(lsTree('HEAD')).not.toContain(link);
  });

  it('nothing is recorded of a repository in a directory that Git does not track', async () => {
    fs.mkdirSync(at('nested'));
    run(at('nested'), 'init', '-q');
    put('nested/file', 'x');
    await jj.new({ parents: [imported] });
    await describeWith('next', 'b');
    expect(lsTree('HEAD').join()).not.toContain('nested');
  });
});
