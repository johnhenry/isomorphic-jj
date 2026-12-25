/**
 * git.init() in a directory that is a Git repository already (issue #92).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import git from 'isomorphic-git';
import { JJViewStore } from '../../src/core/jj-view-store.js';
import { createJJ } from '../../src/index.js';

const user = { userName: 'T', userEmail: 't@example.com' };
// Not os.devNull: Git on Windows cannot open that.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

let base;
let dir;
let jj;
const at = (name) => path.join(dir, name);
const put = (name, data) => fs.writeFileSync(at(name), data);
const run = (...args) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd: dir,
    env,
    stdio: 'pipe',
  })
    .toString()
    .trimEnd();
const commit = (message, files) => {
  for (const [name, data] of Object.entries(files)) put(name, data);
  run('add', '-f', ...Object.keys(files));
  run('commit', '-q', '-m', message);
  return run('rev-parse', 'HEAD');
};
const refs = () => run('for-each-ref', '--format=%(refname) %(objectname)');
/** What Git knows: refs, HEAD, the index and which commits a branch or HEAD reaches. */
const gitState = () => [
  refs(),
  fs.readFileSync(path.resolve(dir, run('rev-parse', '--git-path', 'HEAD')), 'utf8'),
  run('ls-files', '--stage'),
  run('log', '--all', '--format=%H'),
];
const open = (options = { git, http: {} }) => createJJ({ fs, dir, ...options });
const init = async () => {
  jj = await open();
  await jj.git.init(user);
};
const current = () => jj.graph.getChange(jj.workingCopy.getCurrentChangeId());
const parentOf = (ref) => run('log', '-1', '--format=%P', ref);

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'git-init-'));
  dir = path.join(base, 'repo');
  fs.mkdirSync(dir);
  run('init', '-q', '-b', 'main');
});

afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe('git.init() in a repository with commits', () => {
  let one;
  let two;

  beforeEach(() => {
    one = commit('one', { 'a.txt': '1\n', 'b.txt': 'b\n' });
    two = commit('two\n\nMore about it.', { 'a.txt': '2\n', 'c.bin': Buffer.from([255, 0]) });
  });

  it('moves nothing, and the next commit is on top of the old ones', async () => {
    const before = gitState();
    await init();
    expect(gitState()).toEqual(before);

    const change = await current();
    const head = await jj.graph.getChange(change.parents[0]);
    expect(head).toMatchObject({
      commitId: two,
      description: 'two\n\nMore about it.',
      author: { name: 'T', email: 't@example.com' },
    });
    expect(Object.keys(head.fileSnapshot).sort()).toEqual(['a.txt', 'b.txt', 'c.bin']);
    expect(change.fileSnapshot).toMatchObject(head.fileSnapshot);

    await jj.write({ path: 'd.txt', data: 'd' });
    await jj.describe({ message: 'three' });
    expect(parentOf('main')).toBe(two);
    await jj.new();
    await jj.describe({ message: 'four' });
    expect(run('log', '--format=%s', 'main')).toBe('four\nthree\ntwo\none');
    expect(run('show', 'main:b.txt')).toBe('b');
  });

  it('writes commit IDs that jj can read', async () => {
    await init();
    const [view] = fs.readdirSync(at('.jj/repo/op_store/views'));
    const { head_ids, wc_commit_ids } = await new JJViewStore(fs, dir).readView(view);
    const ids = [...head_ids, ...Object.values(wc_commit_ids)];
    expect(ids.map((bytes) => bytes.length)).toEqual([20, 20]);
  });

  it('init() does the same', async () => {
    const before = gitState();
    jj = await open();
    await jj.init(user);
    expect(gitState()).toEqual(before);
  });

  it('describing the commit that was checked out keeps the ones before it', async () => {
    await init();
    const [head] = (await current()).parents;
    await jj.edit({ changeId: head });
    expect(fs.readFileSync(at('a.txt'), 'utf8')).toBe('2\n');
    await jj.describe({ message: 'two again' });
    expect(run('log', '--format=%s', 'main')).toBe('two again\none');
    expect(parentOf('main')).toBe(one);
  });

  it('keeps files that are changed, staged, untracked or deleted', async () => {
    put('a.txt', 'changed\n');
    put('staged.txt', 'staged\n');
    run('add', 'staged.txt');
    put('staged.txt', 'staged, then changed\n');
    put('new.txt', 'new\n');
    fs.unlinkSync(at('b.txt'));
    const before = gitState();
    await init();
    expect(gitState()).toEqual(before);
    const onDisk = {
      'a.txt': 'changed\n',
      'staged.txt': 'staged, then changed\n',
      'new.txt': 'new\n',
    };
    const change = await current();
    expect(change.fileSnapshot).toMatchObject(onDisk);
    expect(change.fileSnapshot['b.txt']).toBeUndefined();

    // Going to the old commit and back brings all of it back.
    await jj.edit({ changeId: change.parents[0] });
    expect(fs.readFileSync(at('a.txt'), 'utf8')).toBe('2\n');
    expect(fs.readFileSync(at('b.txt'), 'utf8')).toBe('b\n');
    await jj.edit({ changeId: change.changeId });
    for (const [name, data] of Object.entries(onDisk)) {
      expect(fs.readFileSync(at(name), 'utf8')).toBe(data);
    }
    expect(fs.existsSync(at('b.txt'))).toBe(false);
  });

  it('works with a detached HEAD', async () => {
    run('checkout', '-q', '--detach', one);
    const before = gitState();
    await init();
    expect(gitState()).toEqual(before);
    await jj.write({ path: 'd.txt', data: 'd' });
    await jj.describe({ message: 'side' });
    expect(refs()).toBe(before[0]);
    expect(run('log', '--format=%s', 'HEAD')).toBe('side\none');
  });

  it('works on an unborn branch, and leaves the other branches alone', async () => {
    run('checkout', '-q', '--orphan', 'fresh');
    await init();
    await jj.describe({ message: 'first' });
    expect(run('rev-parse', 'main')).toBe(two);
    expect(run('log', '--format=%s', 'fresh')).toBe('first');
  });

  it.each([
    ['clean', { 'z.txt': 'z\n' }],
    ['with a conflict', { 'a.txt': 'other\n' }],
  ])('keeps a merge in progress, %s', async (_, files) => {
    run('checkout', '-q', '-b', 'other', one);
    const other = commit('other', files);
    run('checkout', '-q', 'main');
    try {
      run('merge', '--no-commit', '--no-ff', 'other');
    } catch {
      // The conflict.
    }
    const before = gitState();
    const text = fs.readFileSync(at('a.txt'), 'utf8');
    await init();
    expect(gitState()).toEqual(before);
    expect(run('rev-parse', 'MERGE_HEAD')).toBe(other);
    expect(fs.readFileSync(at('a.txt'), 'utf8')).toBe(text);
    expect((await current()).fileSnapshot['a.txt']).toBe(text);
    // It can be finished with Git.
    run('add', '-A');
    run('commit', '-q', '-m', 'merged');
    expect(parentOf('main')).toBe(`${two} ${other}`);
  });

  it('works with other worktrees, and refuses to run in one', async () => {
    const main = dir;
    const side = path.join(base, 'side');
    run('worktree', 'add', '-q', '-b', 'side', side);
    dir = side;
    const before = gitState();
    const files = fs.readdirSync(side);
    await expect(init()).rejects.toMatchObject({ code: 'GIT_WORKTREE_NOT_SUPPORTED' });
    expect(gitState()).toEqual(before);
    expect(fs.readdirSync(side)).toEqual(files);
    dir = main;
    await init();
    await jj.describe({ message: 'three' });
    expect(run('log', '--format=%s', 'main')).toBe('three\ntwo\none');
    expect(run('rev-parse', 'side')).toBe(two);
  });

  it('refuses a second time, and keeps the changes made since', async () => {
    await init();
    await jj.describe({ message: 'three' });
    const before = gitState();
    const graph = fs.readFileSync(at('.jj/repo/store/graph.json'), 'utf8');
    for (const again of [jj, await open()]) {
      await expect(again.git.init(user)).rejects.toMatchObject({ code: 'ALREADY_INITIALIZED' });
      await expect(again.init(user)).rejects.toMatchObject({ code: 'ALREADY_INITIALIZED' });
    }
    const plain = await open({});
    await expect(plain.init(user)).rejects.toMatchObject({ code: 'ALREADY_INITIALIZED' });
    expect(gitState()).toEqual(before);
    expect(fs.readFileSync(at('.jj/repo/store/graph.json'), 'utf8')).toBe(graph);
  });

  it('works after .jj was removed', async () => {
    await init();
    await jj.describe({ message: 'three' });
    fs.rmSync(at('.jj'), { recursive: true });
    await init();
    await jj.describe({ message: 'four' });
    expect(run('log', '--format=%s', 'main')).toBe('four\nthree\ntwo\none');
  });

  it('links and submodules of the commit are kept', async () => {
    if (process.platform !== 'win32') {
      fs.symlinkSync('a.txt', at('link'));
      commit('link', { 'e.txt': 'e' });
      run('add', 'link');
      run('commit', '-q', '-m', 'link');
    }
    run('update-index', '--add', '--cacheinfo', `160000,${one},module`);
    run('commit', '-q', '-m', 'module');
    await init();
    await jj.write({ path: 'd.txt', data: 'd' });
    await jj.describe({ message: 'on top' });
    expect(run('ls-tree', 'main', 'module')).toContain(`160000 commit ${one}`);
    if (process.platform !== 'win32') {
      expect(run('ls-tree', 'main', 'link')).toContain('120000');
    }
  });
});

describe('git.init() and what comes after it', () => {
  let two;

  beforeEach(() => {
    commit('one', { 'a.txt': '1\n' });
    two = commit('two', { 'a.txt': '2\n' });
  });

  it('looking at the commit that was checked out does not make it again', async () => {
    run('update-ref', 'refs/remotes/origin/main', two);
    await init();
    const { changeId, parents } = await current();
    await jj.write({ path: 'd.txt', data: 'd' });
    await jj.describe({ message: 'three' });
    await jj.edit({ changeId: parents[0] });
    await jj.edit({ changeId });
    expect(run('log', '--format=%s', 'main')).toBe('three\ntwo\none');
    expect(parentOf('main')).toBe(two);
  });

  it('git.import() of another branch leaves this one where it is', async () => {
    run('checkout', '-q', '-b', 'side', 'HEAD~1');
    commit('side', { 's.txt': 's' });
    run('checkout', '-q', 'main');
    const before = gitState();
    await init();
    await jj.git.import();
    expect(gitState()).toEqual(before);
  });

  const itWithLinks = process.platform === 'win32' ? it.skip : it;
  itWithLinks.each([['as committed'], ['with another target']])(
    'keeps links to a directory and to nothing, %s',
    async (how) => {
      fs.mkdirSync(at('dir'));
      fs.mkdirSync(at('dir2'));
      const link = (first, second) => {
        for (const [name, target] of Object.entries({ first, second })) {
          fs.rmSync(at(name), { force: true });
          fs.symlinkSync(target, at(name));
        }
      };
      const targets = () => ['first', 'second'].map((name) => fs.readlinkSync(at(name)));
      link('dir', 'nowhere');
      run('add', '-A');
      commit('links', { 'dir/c.txt': 'c', 'dir2/c.txt': 'c' });
      if (how === 'with another target') link('dir2', 'elsewhere');
      const expected = targets();

      await init();
      const { changeId, parents } = await current();
      await jj.edit({ changeId: parents[0] });
      expect(targets()).toEqual(['dir', 'nowhere']);
      await jj.edit({ changeId });
      expect(targets()).toEqual(expected);
      await jj.new({ message: 'next' });
      expect(targets()).toEqual(expected);
      await jj.describe({ message: 'next' });
      expect(run('show', 'main:first')).toBe(expected[0]);
      expect(run('show', 'main:second')).toBe(expected[1]);
      expect(run('ls-tree', '-r', '--name-only', 'main')).not.toContain('first/');
    }
  );
});

describe('git.init() that did not finish', () => {
  /** @returns {any} `fs`, whose writes fail from the given one on */
  const stoppedAt = (limit) => {
    let count = 0;
    const promises = new Proxy(fs.promises, {
      get: (target, name) => {
        if (!['writeFile', 'rename'].includes(name)) return target[name];
        return async (...args) => {
          if (count++ >= limit) throw new Error('stopped');
          return await target[name](...args);
        };
      },
    });
    return { fs: { ...fs, promises }, isStopped: () => count > limit };
  };

  it.each([
    ['with commits', true],
    ['without commits', false],
  ])(
    'can run again after a stop at any write, %s',
    async (_, hasCommits) => {
      let stops = 0;
      for (let limit = 0; ; limit++) {
        fs.rmSync(dir, { recursive: true });
        fs.mkdirSync(dir);
        if (hasCommits) {
          run('init', '-q', '-b', 'main');
          commit('one', { 'a.txt': '1\n' });
        }
        const stopped = stoppedAt(limit);
        jj = await createJJ({ fs: stopped.fs, dir, git, http: {} });
        const isDone = await jj.git.init(user).then(
          () => true,
          () => false
        );
        if (!stopped.isStopped()) break;
        stops++;

        jj = await open();
        await jj.git.init(user).catch((error) => {
          // Only the last steps were missing.
          if (error.code !== 'ALREADY_INITIALIZED') throw error;
        });
        jj = await open();
        await jj.write({ path: 'b.txt', data: 'b' });
        await jj.describe({ message: 'next' });
        const log = run('log', '--format=%s', 'main').split('\n');
        expect({ limit, isDone, first: log[0] }).toEqual({ limit, isDone, first: 'next' });
        if (hasCommits) expect(log).toEqual(['next', 'one']);
      }
      expect(stops).toBeGreaterThan(20);
    },
    120000
  );

  it('is not taken for one whose state.json is missing', async () => {
    commit('one', { 'a.txt': '1\n' });
    await init();
    await jj.describe({ message: 'two' });
    fs.rmSync(at('.jj/working_copy/default/state.json'));
    const graph = fs.readFileSync(at('.jj/repo/store/graph.json'), 'utf8');
    const again = (await open()).git.init(user);
    await expect(again).rejects.toMatchObject({
      code: 'ALREADY_INITIALIZED',
      message: expect.stringContaining('damaged'),
    });
    expect(fs.readFileSync(at('.jj/repo/store/graph.json'), 'utf8')).toBe(graph);
  });
});

it('git.init() refuses a repository made by jj', async () => {
  commit('one', { 'a.txt': '1\n' });
  fs.mkdirSync(at('.jj/repo/op_heads/heads'), { recursive: true });
  put(`.jj/repo/op_heads/heads/${'a'.repeat(128)}`, '');
  const before = gitState();
  await expect(init()).rejects.toMatchObject({
    code: 'ALREADY_INITIALIZED',
    message: expect.stringContaining('made by jj'),
  });
  expect(gitState()).toEqual(before);
  expect(fs.readdirSync(at('.jj/repo'))).toEqual(['op_heads']);
});

it.each([
  ['objectformat', 'sha256'],
  ['refstorage', 'reftable'],
])('git.init() refuses extensions.%s = %s', async (name, value) => {
  commit('one', { 'a.txt': '1\n' });
  fs.appendFileSync(at('.git/config'), `[extensions]\n\t${name} = ${value}\n`);
  await expect(init()).rejects.toMatchObject({ code: 'GIT_FORMAT_NOT_SUPPORTED' });
  expect(fs.existsSync(at('.jj'))).toBe(false);
});

it('says how to change an index with version 4', async () => {
  commit('one', { 'a.txt': '1\n' });
  await init();
  run('update-index', '--index-version', '4');
  await expect(jj.describe({ message: 'two' })).rejects.toMatchObject({
    code: 'GIT_INDEX_DAMAGED',
    suggestion: expect.stringContaining('--index-version 2'),
  });
  run('update-index', '--index-version', '2');
  await jj.describe({ message: 'two' });
  expect(run('log', '--format=%s', 'main')).toBe('two\none');
});

it('git.init() in a repository without commits begins with a root change', async () => {
  put('x.txt', 'x');
  run('add', 'x.txt');
  await init();
  expect(await current()).toMatchObject({ description: '(root)', parents: [] });
  await jj.describe({ message: 'first' });
  expect(run('log', '--format=%s', 'main')).toBe('first');
  expect(run('show', 'main:x.txt')).toBe('x');
});
