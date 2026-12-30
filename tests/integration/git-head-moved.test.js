/**
 * Git and isomorphic-jj in one repository: a commit that Git made is not taken off its
 * branch (issue #103).
 */

import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const user = { userName: 'T', userEmail: 't@example.com' };
// Not os.devNull: Git on Windows cannot open that.
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_EDITOR: 'true',
};

let dir;
let jj;
const run = (...args) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd: dir,
    env,
    stdio: 'pipe',
  })
    .toString()
    .trimEnd();
const commit = (name) => {
  fs.writeFileSync(path.join(dir, name), name);
  run('add', '-A');
  run('commit', '-q', '-m', `git ${name}`);
};
const head = () => run('rev-parse', 'HEAD');
const current = () => jj.workingCopy.getCurrentChangeId();
const reaches = (oid) => run('log', '--format=%H', 'HEAD').split('\n').includes(oid);
/** Everything in .jj, by name. */
const metadata = () => {
  const root = path.join(dir, '.jj');
  const names = fs.readdirSync(root, { recursive: true }).map(String);
  return Object.fromEntries(
    names
      .filter((name) => fs.statSync(path.join(root, name)).isFile())
      .map((name) => [name, fs.readFileSync(path.join(root, name), 'utf8')])
  );
};
const open = async () => {
  jj = await createJJ({ fs, dir, git, http: {} });
};
const describeMine = async () => {
  await jj.write({ path: 'mine', data: 'm' });
  await jj.describe({ message: 'mine' });
};
const newest = (operations) =>
  [...operations].sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1))[0];
const refused = { code: 'GIT_HEAD_MOVED' };

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-head-')));
  run('init', '-q', '-b', 'main');
  commit('one');
  run('branch', 'side');
  commit('two');
  await open();
  await jj.git.init(user);
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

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
};
const cases = Object.keys(MOVES).flatMap((name) => [
  [name, 'first after git.init()'],
  [name, 'after describe()'],
]);

describe.each(cases)('%s with Git, %s', (name, when) => {
  let made;
  beforeEach(async () => {
    if (when === 'after describe()') await describeMine();
    MOVES[name]();
    made = head();
    await open();
  });

  it('is not taken off the branch, and nothing is written', async () => {
    await jj.write({ path: 'later', data: 'l' });
    const { changeId } = await jj.graph.getChange(jj.workingCopy.getCurrentChangeId());
    const before = metadata();
    const attempts = {
      describe: () => jj.describe({ message: 'x' }),
      commit: () => jj.commit({ message: 'x' }),
      amend: () => jj.amend({ message: 'x' }),
      new: () => jj.new(),
      squash: () => jj.squash(),
      snapshot: () => jj.snapshot(),
      split: () => jj.split({ changeId }),
      abandon: () => jj.abandon({ changeId }),
      backout: () => jj.backout({ revision: changeId }),
      revert: () => jj.revert({ revision: changeId }),
      metaedit: () => jj.metaedit({ changeId, message: 'x' }),
    };
    for (const attempt of Object.values(attempts)) {
      await expect(attempt()).rejects.toMatchObject({ ...refused, context: { commitId: made } });
    }
    expect(metadata()).toEqual(before);
    expect(head()).toBe(made);
    expect(fs.readFileSync(path.join(dir, 'later'), 'utf8')).toBe('l');
  });

  it('is found by status() and diff(), which record nothing', async () => {
    fs.writeFileSync(path.join(dir, 'later'), 'l');
    await jj.status();
    await jj.diff();
    expect(head()).toBe(made);
  });

  it('goes on after the two steps that the error names', async () => {
    await jj.write({ path: 'later', data: 'l' });
    await jj.git.import();
    const change = (await jj.log({ revset: 'all()' })).find(({ commitId }) => commitId === made);
    await jj.new({ parents: [change.changeId] });
    expect(run('log', '-1', '--format=%P')).toBe(made);
    expect(run('status', '--porcelain', '--', ':!.gitignore')).toBe('');
    await jj.write({ path: 'next', data: 'n' });
    await jj.describe({ message: 'next' });
    await jj.commit({ message: 'next' });
    expect(reaches(made)).toBe(true);
    expect(run('show', 'HEAD:next')).toBe('n');
  });

  it('is protected after git.import() alone, and again after undo()', async () => {
    await jj.git.import(); // the first call after createJJ()
    const mine = jj.workingCopy.getCurrentChangeId();
    await expect(jj.describe({ message: 'x' })).rejects.toMatchObject({
      ...refused,
      context: { commitId: made },
      message: expect.stringMatching(/git\.import\(\).*new\(\{ parents: \[changeId\] \}\)/),
    });
    expect(head()).toBe(made);
    const change = (await jj.log({ revset: 'all()' })).find(({ commitId }) => commitId === made);
    await jj.new({ parents: [change.changeId] });
    await jj.undo();
    await jj.bookmark.set({ name: 'b', changeId: mine });
    await open();
    await expect(jj.describe({ message: 'x' })).rejects.toMatchObject(refused);
    expect(reaches(made)).toBe(true);
    await jj.new({ parents: [change.changeId] });
    await jj.describe({ message: 'on top' });
    expect(run('log', '-1', '--format=%P')).toBe(made);
  });

  it('can be the new parent of the working copy, or be edited', async () => {
    await jj.git.import();
    const mine = jj.workingCopy.getCurrentChangeId();
    const { changeId } = (await jj.log({ revset: 'all()' })).find((c) => c.commitId === made);
    await jj.rebase({ changeId: mine, newParent: changeId });
    expect(run('log', '-1', '--format=%P')).toBe(made);
    await jj.edit({ changeId });
    await jj.describe({ message: 'other words' });
    await jj.edit({ changeId: mine });
    await jj.describe({ message: 'mine again' });
    expect(run('log', '-2', '--format=%s')).toBe('mine again\nother words');
  });

  it.each([false, true])(
    'is protected after rebase() onto it and undo(), edited on disk: %s',
    async (isEdited) => {
      if (isEdited) fs.writeFileSync(path.join(dir, 'mine'), 'edited');
      await jj.git.import();
      const { changeId } = (await jj.log({ revset: 'all()' })).find((c) => c.commitId === made);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      await jj.rebase({ changeId: current(), newParent: changeId });
      const warnings = warn.mock.calls.flat();
      warn.mockRestore();
      expect(warnings).toEqual([]);
      expect(run('log', '-1', '--format=%P')).toBe(made);
      await jj.undo();
      expect(reaches(made)).toBe(true);
      await expect(jj.describe({ message: 'x' })).rejects.toMatchObject(refused);
      expect(reaches(made)).toBe(true);
    }
  );

  it.each([
    ['edit()', (changeId) => jj.edit({ changeId })],
    ['new()', (changeId) => jj.new({ parents: [changeId] })],
    ['rebase()', (newParent) => jj.rebase({ changeId: current(), newParent })],
  ])('is left behind, with a warning, when %s goes somewhere else', async (_, move) => {
    await jj.git.import();
    const mine = current();
    const { changeId } = (await jj.log({ revset: 'all()' })).find((c) => c.commitId === made);
    await jj.new({ parents: [changeId] });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await move(mine);
    expect(warn.mock.calls.flat().join()).toContain(`git branch <name> ${made.slice(0, 7)}`);
    warn.mockRestore();
    await jj.describe({ message: 'back here' });
    expect(run('log', '-1', '--format=%s')).toBe('back here');
  });

  it('stays protected when its change was edited', async () => {
    await jj.git.import();
    const { changeId } = (await jj.log({ revset: 'all()' })).find((c) => c.commitId === made);
    await jj.new({ parents: [changeId] });
    await jj.describe({ changeId, message: 'reworded' });
    const reworded = (await jj.graph.getChange(changeId)).commitId;
    expect(reaches(reworded)).toBe(true);
    const mark = JSON.parse(metadata()[path.join('repo', 'git_head.json')]);
    expect(mark.gitCommit).toBe(reworded);
    await jj.undo();
    expect(JSON.parse(metadata()[path.join('repo', 'git_head.json')]).gitCommit).toBe(made);
    await jj.undo();
    await expect(jj.describe({ message: 'x' })).rejects.toMatchObject(refused);
  });

  it('comes back into log() with git.import() after operations.restore()', async () => {
    const operations = await jj.operations.list();
    await jj.git.import();
    const all = () => jj.log({ revset: 'all()' });
    const { changeId } = (await all()).find((c) => c.commitId === made);
    await jj.new({ parents: [changeId] });
    await jj.operations.restore({ operation: newest(operations).id });
    await expect(jj.describe({ message: 'x' })).rejects.toMatchObject(refused);
    await jj.git.import();
    expect((await all()).map((c) => c.commitId)).toContain(made);
  });
});

describe('Git did not make a commit', () => {
  const allowed = {
    nothing: () => {},
    'checkout -b': () => run('checkout', '-q', '-b', 'feature'),
    'a switch to an older branch': () => run('checkout', '-q', '-f', 'side'),
    'a switch and back': () => {
      run('checkout', '-q', '-f', 'side');
      run('checkout', '-q', '-f', 'main');
    },
    'reset --soft': () => run('reset', '-q', '--soft', 'HEAD~1'),
    'reset --hard to a commit that a change had before': async () => {
      const earlier = head();
      await jj.describe({ message: 'again' });
      run('reset', '-q', '--hard', earlier);
    },
    'a detached HEAD': () => run('checkout', '-q', '--detach'),
    'an older detached HEAD': () => run('checkout', '-q', '-f', '--detach', 'HEAD~1'),
    'a new branch without commits': () => run('checkout', '-q', '--orphan', 'empty'),
    gc: () => run('gc', '-q', '--prune=now'),
    'undo and redo': async () => {
      await jj.new();
      await jj.write({ path: 'k', data: 'k' });
      await jj.describe({ message: 'k' });
      await jj.undo();
      await jj.undo();
      await jj.redo();
      await jj.undo();
      await jj.undo();
    },
    'operations.restore()': async () => {
      await jj.commit({ message: 'k' });
      const operations = await jj.operations.list();
      const at = operations.find(({ description }) => description.startsWith('describe'));
      await jj.operations.restore({ operation: at.id });
    },
    'an operation of another process': async () => {
      const other = await createJJ({ fs, dir, git, http: {} });
      await other.describe({ message: 'other' });
      await open();
    },
  };

  it('new() somewhere else after git reset to a commit that git.import() found', async () => {
    await describeMine();
    const mine = current();
    commit('three');
    const three = head();
    await jj.git.import();
    const { changeId } = (await jj.log({ revset: 'all()' })).find((c) => c.commitId === three);
    await jj.edit({ changeId });
    await jj.describe({ message: 'reworded' });
    run('reset', '-q', '--hard', three);
    await jj.new({ parents: [mine] });
    await jj.describe({ message: 'later' });
    expect(run('log', '-1', '--format=%s')).toBe('later');
  });

  it.each(Object.keys(allowed))('%s: describe() goes on', async (name) => {
    await describeMine();
    await allowed[name]();
    await jj.write({ path: 'later', data: 'l' });
    await jj.describe({ message: 'later' });
    expect(run('log', '-1', '--format=%s')).toBe('later');
    expect(run('show', 'HEAD:later')).toBe('l');
  });

  it('a repository of 1.15.0, which did not note HEAD, goes on after undo()', async () => {
    await describeMine();
    await jj.describe({ message: 'again' });
    await jj.undo();
    fs.unlinkSync(path.join(dir, '.jj/repo/git_head.json'));
    fs.unlinkSync(path.join(dir, '.jj/repo/op_log/oplog.jsonl'));
    await open();
    await jj.describe({ message: 'later' });
    expect(run('log', '-1', '--format=%s')).toBe('later');
    commit('three');
    await expect(jj.describe({ message: 'x' })).rejects.toMatchObject(refused);
  });
});
