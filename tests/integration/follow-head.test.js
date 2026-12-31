/** createJJ({ followHead: true }): go on from what Git did, as jj does (issue #155). */

import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const user = { userName: 'T', userEmail: 't@example.com' };
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_EDITOR: 'true',
};

let dir;
let jj;
let warn;
const run = (...args) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd: dir,
    env,
    stdio: 'pipe',
  })
    .toString()
    .trimEnd();
const put = (name, data) => fs.writeFileSync(path.join(dir, name), data);
const read = (name) =>
  fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : null;
const commit = (name) => {
  put(name, name);
  run('add', '-A');
  run('commit', '-q', '-m', `git ${name}`);
};
const head = () => run('rev-parse', 'HEAD');
const reaches = (oid) => run('log', '--format=%H', 'HEAD').split('\n').includes(oid);
const open = async (options = { followHead: true }) => {
  jj = await createJJ({ fs, dir, git, http: {}, ...options });
};
const change = async (id = jj.workingCopy.getCurrentChangeId()) => await jj.graph.getChange(id);
const parent = async () => await change((await change()).parents[0]);
const descriptions = async () =>
  (await jj.operations.list()).map((operation) => operation.description);
const follows = async () => (await descriptions()).filter((text) => /^follow/.test(text)).length;
const disk = () =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .filter((name) => !['.git', '.jj'].includes(name))
      .map((name) => [name, read(name)])
  );

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-follow-')));
  run('init', '-q', '-b', 'main');
  commit('one');
  run('branch', 'side');
  put('.gitignore', '.jj/\n');
  commit('two');
  await open();
  await jj.git.init(user);
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

const MOVES = {
  'a commit': () => commit('three'),
  'a commit without files': () => run('commit', '-q', '--allow-empty', '-m', 'empty'),
  'commit --amend': () => run('commit', '-q', '--amend', '-m', 'amended'),
  'a merge': () => {
    run('checkout', '-q', '-f', 'side');
    commit('s');
    run('checkout', '-q', 'main');
    run('merge', '-q', '--no-edit', 'side');
  },
  'a rebase': () => {
    run('checkout', '-q', '-f', 'side');
    commit('s');
    run('checkout', '-q', 'main');
    run('rebase', '-q', 'side');
  },
  'a switch to a branch with commits of its own': () => {
    run('checkout', '-q', '-f', 'side');
    commit('s');
  },
  'a commit on a detached HEAD': () => {
    run('checkout', '-q', '--detach');
    commit('three');
  },
  'a switch to an older commit': () => run('checkout', '-q', '-f', 'side'),
  'reset --hard': () => run('reset', '-q', '--hard', 'HEAD~1'),
};

describe.each(Object.keys(MOVES))('after %s', (name) => {
  it.each(['first after git.init()', 'after describe()'])(
    'goes on from there, %s',
    async (when) => {
      if (when === 'after describe()') {
        await jj.write({ path: 'mine', data: 'm' });
        await jj.describe({ message: 'mine' });
      }
      const old = await change();
      MOVES[name]();
      const made = head();
      put('later', 'l');
      const before = disk();

      // Reading is enough, makes no commit, and changes nothing on disk.
      await jj.status();
      expect(disk()).toEqual(before);
      expect((await parent()).commitId).toBe(made);
      expect(head()).toBe(made);
      expect(await follows()).toBe(1);
      expect(jj.workingCopy.getCurrentChangeId()).not.toBe(old.changeId);
      expect((await change()).fileSnapshot).toEqual(before);
      if (when === 'after describe()') {
        const { abandoned, commitId, fileSnapshot } = await change(old.changeId);
        expect({ abandoned, commitId, fileSnapshot }).toEqual({
          abandoned: old.abandoned,
          commitId: old.commitId,
          fileSnapshot: old.fileSnapshot,
        });
      }

      await jj.describe({ message: 'next' });
      expect(run('log', '-1', '--format=%P %s')).toBe(`${made} next`);
      expect(run('show', 'HEAD:later')).toBe('l');
      await jj.new();
      await open();
      await jj.status();
      expect(reaches(made)).toBe(true);
      expect(await follows()).toBe(1);
    }
  );

  it('can be undone, and nothing is lost', async () => {
    const old = jj.workingCopy.getCurrentChangeId();
    MOVES[name]();
    const made = head();
    put('later', 'l');
    const before = disk();
    await jj.log();
    await jj.undo();
    expect(jj.workingCopy.getCurrentChangeId()).toBe(old);
    expect((await change(old)).abandoned).toBeFalsy();
    expect(disk()).toEqual(before);
    expect(head()).toBe(made);
    await jj.redo();
    expect(disk()).toEqual(before);
    expect((await parent()).commitId).toBe(made);
    await jj.describe({ message: 'next' });
    expect(run('log', '-1', '--format=%P')).toBe(made);
  });
});

it('is off by default', async () => {
  await open({});
  commit('three');
  await jj.status();
  expect(await follows()).toBe(0);
  await expect(jj.describe({ message: 'x' })).rejects.toMatchObject({ code: 'GIT_HEAD_MOVED' });
});

it('"@" is the new change, also in the first command', async () => {
  await jj.describe({ message: 'mine' });
  const old = jj.workingCopy.getCurrentChangeId();
  commit('three');
  await jj.describe({ changeId: '@', message: 'new one' });
  expect((await change(old)).description).toBe('mine');
  expect((await change()).description).toBe('new one');
});

it('leaves one unused change less each time', async () => {
  for (const name of ['a', 'b', 'c']) {
    commit(name);
    await jj.status();
  }
  const visible = (await jj.log({ revset: 'all()' })).filter((c) => !c.abandoned);
  const undescribed = visible.filter((c) => c.description === '(no description)');
  expect(undescribed.map((c) => c.changeId)).toEqual([jj.workingCopy.getCurrentChangeId()]);
  expect(run('log', '--format=%s')).toBe('git c\ngit b\ngit a\ngit two\ngit one');
});

it('an edit that is not committed stays an edit', async () => {
  put('three', 'three');
  put('one', 'edited');
  run('add', 'three');
  run('commit', '-q', '-m', 'three');
  const status = await jj.status();
  expect((await parent()).fileSnapshot.one).toBe('one');
  expect(status.workingCopy.fileSnapshot).toMatchObject({ one: 'edited', three: 'three' });
  expect(run('status', '--porcelain')).toBe(' M one');
});

it('does not take an ignored file of the user into the change', async () => {
  // A commit of somebody else has the name, and --soft leaves the file on disk.
  run('checkout', '-q', '-b', 'other');
  put('.env', 'public');
  put('.gitignore', '.jj/\n.env\n');
  run('add', '-f', '.env', '.gitignore');
  run('commit', '-q', '-m', 'env');
  const other = head();
  run('checkout', '-q', 'main');
  await jj.status();
  put('.env', 'PRIVATE');
  put('.gitignore', '.jj/\n.env\n');
  run('reset', '-q', '--soft', other);
  await jj.status();
  await jj.describe({ message: 'next' });
  expect(read('.env')).toBe('PRIVATE');
  expect(run('show', 'HEAD:.env')).toBe('public');
  expect((await jj.status()).notRecorded).toEqual(['.env']);
  await jj.new();
  await jj.undo();
  expect(read('.env')).toBe('PRIVATE');
});

it('does not take its own work for that of Git', async () => {
  await jj.write({ path: 'a', data: 'a' });
  await jj.describe({ message: 'a' });
  const a = jj.workingCopy.getCurrentChangeId();
  await jj.new({ message: 'b' });
  await jj.edit({ changeId: a });
  await jj.new({ message: 'c' });
  await jj.squash();
  await jj.undo();
  await jj.redo();
  await jj.undo();
  await jj.undo();
  await jj.status();
  await jj.bookmark.set({ name: 'main', changeId: a });
  await jj.git.export({ force: 'main' });
  await jj.status();
  await jj.operations.restore({ operation: (await jj.operations.list()).at(-2).id });
  await jj.status();
  await open();
  await jj.status();
  expect(await follows()).toBe(0);
});

it('two commands at the same moment follow once', async () => {
  commit('three');
  await Promise.all([jj.status(), jj.log(), jj.describe({ message: 'x' })]);
  expect(await follows()).toBe(1);
  expect(run('log', '-1', '--format=%s')).toBe('x');
});

it('with autoSnapshot: false, files that nothing tracks stay out', async () => {
  await open({ followHead: true, autoSnapshot: false });
  commit('three');
  put('new', 'n');
  await jj.status();
  await jj.describe({ message: 'x' });
  expect(run('ls-tree', '--name-only', 'HEAD').split('\n')).not.toContain('new');
  expect(read('new')).toBe('n');
});

it('when the process ends halfway, the next command does the rest', async () => {
  // Files are slow on Windows and macOS, and each step starts over.
  const STEP = { win32: 5, darwin: 3 }[process.platform] || 1;
  /** An fs that stops at the nth write, as when the process is killed. */
  const stopping = (limit) => {
    let count = 0;
    const promises = Object.create(fs.promises);
    for (const name of ['writeFile', 'rename', 'unlink', 'mkdir', 'appendFile']) {
      promises[name] = async (...args) => {
        if (++count > limit) throw new Error(`stopped at ${name}`);
        return fs.promises[name](...args);
      };
    }
    return { ...fs, promises };
  };
  // Git has a file that is private here.
  run('checkout', '-q', '-b', 'other');
  put('.env', 'public');
  put('.gitignore', '.jj/\n.env\n');
  run('add', '-f', '.env', '.gitignore');
  run('commit', '-q', '-m', 'env');
  const other = head();
  run('checkout', '-q', 'main');
  await jj.status();
  put('.gitignore', '.jj/\n.env\n');
  put('.env', 'PRIVATE');
  put('mine', 'm');
  await jj.describe({ message: 'mine' });
  const old = await change();
  run('reset', '-q', '--soft', other);
  put('later', 'l');
  const before = disk();

  const saved = `${dir}-saved`;
  fs.cpSync(dir, saved, { recursive: true });
  try {
    let isDone = false;
    let limit = 0;
    for (; !isDone; limit += STEP) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.cpSync(saved, dir, { recursive: true });
      const stopped = await createJJ({ fs: stopping(limit), dir, git, followHead: true });
      isDone = await stopped.status().then(
        () => true,
        () => false
      );
      fs.rmSync(path.join(dir, '.jj/repo/lock'), { recursive: true, force: true });
      await open();
      await jj.status();
      await jj.describe({ message: 'next' });
      const after = {
        disk: disk(),
        parents: run('log', '-1', '--format=%P'),
        private: run('show', 'HEAD:.env'),
        later: run('show', 'HEAD:later'),
        old: (await change(old.changeId)).fileSnapshot,
      };
      expect({ limit, ...after }).toEqual({
        limit,
        disk: before,
        parents: other,
        private: 'public',
        later: 'l',
        old: old.fileSnapshot,
      });
    }
    expect(limit).toBeGreaterThan(10); // it did stop halfway
  } finally {
    fs.rmSync(saved, { recursive: true, force: true });
  }
}, 240000);

it('keeps the files outside the sparse patterns', async () => {
  fs.mkdirSync(path.join(dir, 'in'));
  put('in/a', 'a');
  await jj.describe({ message: 'files' });
  await jj.sparse.set({ patterns: ['in/**'] });
  const before = run('ls-tree', '-r', '--name-only', 'HEAD').split('\n');
  expect(before).toEqual(expect.arrayContaining(['.gitignore', 'in/a', 'one', 'two']));
  put('in/a', 'by git');
  run('add', 'in/a');
  run('commit', '-q', '-m', 'git');
  const oid = head();

  await jj.log();
  expect((await parent()).commitId).toBe(oid);
  expect(Object.keys((await change()).fileSnapshot).sort()).toEqual([...before].sort());
  await jj.new();
  await jj.describe({ message: 'next' });
  expect(run('ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual(before);
  await jj.sparse.reset();
  expect(read('one')).toBe('one');
  expect(read('.gitignore')).toBe('.jj/\n');
  expect(read('in/a')).toBe('by git');
});

it('two instances at the same moment follow once', async () => {
  const first = jj;
  await open();
  commit('three');
  await Promise.all([first.log(), jj.log(), first.status(), jj.status()]);
  await open();
  await jj.log();
  expect(await follows()).toBe(1);
  expect((await parent()).commitId).toBe(head());
  expect(fs.readdirSync(path.join(dir, '.jj/repo/lock'))).toEqual([]);
});
