/**
 * `git sparse-checkout` leaves files out of the directory. They are not deleted files.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const user = { userName: 'T', userEmail: 't@example.com' };
// Not os.devNull: Git on Windows cannot open that.
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const refused = { code: 'GIT_SPARSE_CHECKOUT' };

let dir;
let jj;
const at = (name) => path.join(dir, name);
const run = (...args) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd: dir,
    env,
    stdio: 'pipe',
  })
    .toString()
    .trimEnd();
const open = async () => {
  jj = await createJJ({ fs, dir, git, http: {} });
};
const files = () => run('ls-tree', '-r', '--name-only', 'HEAD').split('\n');
const graph = () => fs.readFileSync(at('.jj/repo/store/graph.json'), 'utf8');
const operations = () => fs.readFileSync(at('.jj/repo/op_log/oplog.jsonl'), 'utf8');

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-sparse-')));
  run('init', '-q', '-b', 'main');
  for (const name of ['a', 'b']) {
    fs.mkdirSync(at(name));
    fs.writeFileSync(at(`${name}/f`), name);
  }
  run('add', '.');
  run('commit', '-q', '-m', 'one');
  await open();
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it('git.init() refuses, and works after "git sparse-checkout disable"', async () => {
  run('sparse-checkout', 'set', 'a');
  await expect(jj.git.init(user)).rejects.toMatchObject(refused);
  expect(fs.existsSync(at('.jj/repo/store/graph.json'))).toBe(false);
  run('sparse-checkout', 'disable');
  await jj.git.init(user);
  await jj.describe({ message: 'two' });
  expect(files()).toEqual(expect.arrayContaining(['a/f', 'b/f']));
});

it.each([
  ['git sparse-checkout', () => run('sparse-checkout', 'set', 'a')],
  [
    'the setting and patterns by hand',
    () => {
      run('config', 'core.sparseCheckout', 'true');
      fs.mkdirSync(at('.git/info'), { recursive: true });
      fs.writeFileSync(at('.git/info/sparse-checkout'), '/a/\n');
      run('read-tree', '-mu', 'HEAD');
    },
  ],
])('nothing is recorded after %s', async (_, sparse) => {
  await jj.git.init(user);
  await jj.describe({ message: 'two' });
  await jj.new({ message: 'three' });
  const { changeId, parents } = await jj.graph.getChange(jj.workingCopy.getCurrentChangeId());
  sparse();
  expect(fs.existsSync(at('b/f'))).toBe(false);
  await open();
  const before = [graph(), operations(), run('rev-parse', 'HEAD')];
  await jj.status();
  await jj.diff();
  for (const attempt of [
    () => jj.describe({ message: 'x' }),
    () => jj.commit({ message: 'x' }),
    () => jj.new(),
    () => jj.edit({ changeId: parents[0] }),
    () => jj.squash(),
    () => jj.abandon({ changeId }),
    () => jj.undo(),
  ]) {
    await expect(attempt()).rejects.toMatchObject(refused);
  }
  expect([graph(), operations(), run('rev-parse', 'HEAD')]).toEqual(before);

  run('sparse-checkout', 'disable');
  fs.writeFileSync(at('a/f'), 'edited');
  await jj.describe({ message: 'x' });
  expect(files()).toEqual(expect.arrayContaining(['a/f', 'b/f']));
  expect(run('show', 'HEAD:a/f')).toBe('edited');
});

describe('files that Git was told to skip, whatever the configuration says (issue #126)', () => {
  const remove = (name) => fs.rmSync(at(name));

  it.each([
    [
      'the setting on the line of its section',
      () => {
        run('sparse-checkout', 'set', 'a');
        fs.rmSync(at('.git/config.worktree'), { force: true });
        fs.appendFileSync(at('.git/config'), '[core] sparsecheckout = true\n');
      },
    ],
    [
      'the setting in another file',
      () => {
        run('sparse-checkout', 'set', 'a');
        fs.rmSync(at('.git/config.worktree'), { force: true });
        fs.writeFileSync(at('.git/more'), '[core]\n\tsparseCheckout = true\n');
        fs.appendFileSync(at('.git/config'), '[include]\n\tpath = more\n');
      },
    ],
    [
      'the setting put to false without a checkout',
      () => {
        run('sparse-checkout', 'set', 'a');
        run('config', '--worktree', 'core.sparseCheckout', 'false');
        run('config', 'core.sparseCheckout', 'false');
      },
    ],
    [
      'git update-index --skip-worktree',
      () => {
        run('update-index', '--skip-worktree', 'b/f');
        remove('b/f');
      },
    ],
  ])('%s', async (_, skip) => {
    await jj.git.init(user);
    await jj.describe({ message: 'two' });
    skip();
    expect(fs.existsSync(at('b/f'))).toBe(false);
    await open();
    const before = [graph(), operations(), run('rev-parse', 'HEAD')];
    for (const attempt of [() => jj.describe({ message: 'x' }), () => jj.new(), () => jj.undo()]) {
      await expect(attempt()).rejects.toMatchObject({ ...refused, context: { files: ['b/f'] } });
    }
    expect([graph(), operations(), run('rev-parse', 'HEAD')]).toEqual(before);
  });

  it('a file that is there, and one that is to be deleted', async () => {
    fs.writeFileSync(at('ü-with-a-longer-name.txt'), 'c');
    run('add', '.');
    run('commit', '-q', '-m', 'more');
    await jj.git.init(user);
    run('update-index', '--skip-worktree', 'b/f', 'ü-with-a-longer-name.txt');
    fs.writeFileSync(at('b/f'), 'edited');
    await jj.describe({ message: 'two' });
    expect(run('show', 'HEAD:b/f')).toBe('edited');

    run('update-index', '--skip-worktree', 'a/f', 'b/f', 'ü-with-a-longer-name.txt');
    remove('ü-with-a-longer-name.txt');
    await expect(jj.describe({ message: 'x' })).rejects.toMatchObject({
      context: { files: ['ü-with-a-longer-name.txt'] },
    });
    run('update-index', '--no-skip-worktree', 'ü-with-a-longer-name.txt');
    await jj.describe({ message: 'x' });
    expect(files()).toEqual(expect.arrayContaining(['a/f', 'b/f']));
    expect(files().join()).not.toContain('longer-name');
  });
});
