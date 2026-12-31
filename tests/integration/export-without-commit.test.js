/** git.export() writes real commits only, also after a command that stopped halfway. */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import git from 'isomorphic-git';
import { jest } from '@jest/globals';
import { createJJ } from '../../src/index.js';

const ZEROS = '0'.repeat(40);
let dir;
let jj;
let ids;
const run = (...args) =>
  execFileSync('git', args, { cwd: dir, stdio: 'pipe', encoding: 'utf8' }).trimEnd();
const open = async (files = fs) => {
  jj = await createJJ({ fs: files, dir, git });
};
const all = async () => (await jj.graph.getAll()).filter((change) => !change.abandoned);
/** Git has every bookmark, with the parents and files of the change, and finds no error. */
const checkGit = async () => {
  run('fsck', '--strict');
  run('log', '--all', '--format=%H');
  run('gc', '-q');
  for (const { name, changeId } of await jj.bookmark.list()) {
    const change = await jj.graph.getChange(changeId);
    const [oid, ...parents] = run('rev-list', '-1', '--parents', `refs/heads/${name}`).split(' ');
    expect({ name, oid }).toEqual({ name, oid: change.commitId });
    const below = await Promise.all(change.parents.map((id) => jj.graph.getChange(id)));
    expect({ name, parents }).toEqual({ name, parents: below.map((parent) => parent.commitId) });
    const files = run('ls-tree', '-r', '--name-only', oid).split('\n').filter(Boolean);
    expect({ name, files }).toEqual({ name, files: Object.keys(change.fileSnapshot).sort() });
  }
};

beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-export-')));
  await open();
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  ids = {};
  for (const name of ['a', 'b', 'c']) {
    if (name !== 'a') await jj.new();
    await jj.write({ path: name, data: name });
    await jj.write({ path: `${name}2`, data: name });
    await jj.describe({ message: name });
    ids[name] = jj.workingCopy.getCurrentChangeId();
    await jj.bookmark.set({ name, changeId: ids[name] });
  }
  await jj.git.export();
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const commands = {
  'split()': () =>
    jj.split({ changeId: ids.c, description1: 'c', description2: 'rest', paths: ['c'] }),
  'new({ insertBefore })': () => jj.new({ insertBefore: ids.b, message: 'between' }),
  'new({ insertAfter })': () => jj.new({ insertAfter: ids.b, message: 'between' }),
};

describe.each(Object.keys(commands))('when %s stops halfway', (name) => {
  it('at any write, export() gives Git a repository without errors', async () => {
    const saved = `${dir}-saved`;
    fs.cpSync(dir, saved, { recursive: true });
    let withoutCommit = 0;
    try {
      let isDone = false;
      for (let limit = 1; !isDone; limit++) {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.cpSync(saved, dir, { recursive: true });
        let count = 0;
        const promises = Object.create(fs.promises);
        for (const method of ['writeFile', 'rename', 'unlink']) {
          promises[method] = async (...args) => {
            if (++count > limit) throw new Error(`stopped at ${method}`);
            return fs.promises[method](...args);
          };
        }
        await open({ ...fs, promises });
        await commands[name]().catch(() => {});
        isDone = count <= limit;
        fs.rmSync(path.join(dir, '.jj/repo/lock'), { recursive: true, force: true });

        await open();
        await jj.log(); // reads the changes
        const lacks = (await all()).filter(({ commitId }) => !commitId || commitId === ZEROS);
        withoutCommit += lacks.length;
        for (const [index, { changeId }] of lacks.entries()) {
          await jj.bookmark.set({ name: `lacks-${index}`, changeId });
        }
        if (lacks.length === 0 && !isDone) continue;
        await jj.git.export();
        await checkGit();
      }
    } finally {
      fs.rmSync(saved, { recursive: true, force: true });
    }
    // Otherwise this test shows nothing.
    if (name !== 'new({ insertAfter })') expect(withoutCommit).toBeGreaterThan(0);
  }, 240000);
});

it('puts a branch right that has the placeholder', async () => {
  fs.writeFileSync(path.join(dir, '.git/refs/heads/b'), `${ZEROS}\n`);
  const file = path.join(dir, '.jj/repo/git_refs.json');
  const refs = JSON.parse(fs.readFileSync(file, 'utf8'));
  refs.b.commitId = ZEROS;
  fs.writeFileSync(file, JSON.stringify(refs));
  await open();
  await jj.git.export();
  await checkGit();
});

it('a new working copy with a bookmark gets a commit', async () => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  run('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'x'), 'x');
  run('add', 'x');
  run('-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'one');
  const one = run('rev-parse', 'HEAD');
  await open();
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.bookmark.set({ name: 'here', changeId: jj.workingCopy.getCurrentChangeId() });
  await jj.git.export();
  expect(run('rev-parse', 'here^')).toBe(one);
  await checkGit();
});
