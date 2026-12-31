/** A file that a change took away and ignores: one that is put there again stays out of its commit. */

import { jest } from '@jest/globals';
import fs from 'fs';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let A;
let B;
let warn;
const at = (name) => path.join(dir, name);
const current = () => jj.workingCopy.getCurrentChangeId();
/** Text of a file in the commit of a branch, null when it has none. */
const inBranch = async (filepath, ref = 'b') => {
  const oid = await git.resolveRef({ fs, dir, ref: `refs/heads/${ref}` });
  const found = await git.readBlob({ fs, dir, oid, filepath }).catch(() => null);
  return found && Buffer.from(found.blob).toString();
};
/** The same for the commit of B, whether it was exported or not. */
const inCommit = async (filepath) => {
  const { commitId: oid } = await jj.graph.getChange(B);
  const found = await git.readBlob({ fs, dir, oid, filepath }).catch(() => null);
  return found && Buffer.from(found.blob).toString();
};
const change = async (message, files, options) => {
  if (options) await jj.new(options);
  for (const [name, data] of Object.entries(files)) {
    if (data === null) fs.rmSync(at(name));
    else fs.writeFileSync(at(name), data);
  }
  await jj.describe({ message });
  return current();
};

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ignored-again-'));
  jj = await createJJ({ fs, dir, git });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  A = await change('A', { cfg: 'public', w: 'w' });
  B = await change('B', { cfg: null, '.gitignore': '.jj/\ncfg\nk\n' }, {});
  await jj.bookmark.set({ name: 'b', target: B });
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

test.each([
  ['nothing', () => {}],
  ['describe()', () => jj.describe({ message: 'B again' })],
  ['status()', () => jj.status()],
  ['snapshot()', () => jj.snapshot()],
  ['commit()', () => jj.commit({ message: 'B again' })],
  [
    'edit() of the change below, and undo()',
    async () => {
      await jj.edit({ changeId: A });
      await jj.undo();
    },
  ],
  [
    'opening it again',
    async () => {
      jj = await createJJ({ fs, dir, git });
      await jj.status();
    },
  ],
])('git.export() after %s', async (_, run) => {
  fs.writeFileSync(at('cfg'), 'private');
  await run();
  await jj.git.export();
  await jj.describe({ message: 'later' });
  await jj.git.export();
  expect(await inBranch('cfg')).toBe(null);
  expect(await inBranch('w')).toBe('w');
  expect(fs.readFileSync(at('cfg'), 'utf8')).toBe('private');
});

test('it goes in once nothing ignores it', async () => {
  fs.writeFileSync(at('cfg'), 'back');
  fs.writeFileSync(at('.gitignore'), '.jj/\n');
  await jj.git.export();
  expect(await inBranch('cfg')).toBe('back');
});

test('an ignored file that the change has itself is recorded', async () => {
  const C = await change('C', { late: '1' }, {});
  await jj.bookmark.set({ name: 'c', target: C });
  fs.writeFileSync(at('.gitignore'), '.jj/\nlate\n');
  fs.writeFileSync(at('late'), '2');
  await jj.git.export();
  expect(await inBranch('late', 'c')).toBe('2');
});

describe('a new parent that tracks an ignored file', () => {
  let P;
  beforeEach(async () => {
    P = await change('P', { k: 'of P', cfg: 'of P' }, { parents: [A] });
  });

  test('rebase() keeps the file', async () => {
    await jj.edit({ changeId: B });
    await jj.rebase({ changeId: B, newParent: P });
    await jj.git.export();
    expect(await inBranch('k')).toBe('of P');
    await jj.describe({ message: 'later' });
    fs.writeFileSync(at('k'), 'edited');
    await jj.git.export();
    expect(await inBranch('k')).toBe('edited');
  });

  test('an ignored file of the own with its name stays out, with a warning', async () => {
    await jj.edit({ changeId: B });
    fs.writeFileSync(at('k'), 'private');
    await jj.status();
    await jj.rebase({ changeId: B, newParent: P });
    expect(warn.mock.calls.join()).toMatch(/nothing tracks .* stay: .*k/);
    await jj.git.export();
    await jj.describe({ message: 'later' });
    await jj.git.export();
    expect(await inBranch('k')).toBe('of P');
    expect(fs.readFileSync(at('k'), 'utf8')).toBe('private');
    expect((await inBranch('cfg')) || '').not.toMatch('private');
  });
});

test('git.export() says when it does not record the working copy', async () => {
  await git.add({ fs, dir, filepath: 'w' });
  await git.commit({ fs, dir, message: 'made with Git', author: { name: 'T', email: 't@e' } });
  fs.writeFileSync(at('new'), 'new');
  warn.mockClear();
  await jj.git.export().catch(() => {});
  expect(warn.mock.calls.join()).toMatch(
    /git\.export\(\) did not record the working copy: a commit/
  );
});

describe('with an ignored file in its place', () => {
  const PRIVATE = 'PRIVATE';
  /** The changes whose commit has it. */
  const having = async () => {
    const found = [];
    for (const { changeId, commitId: oid, abandoned } of jj.graph.getAll()) {
      if (abandoned || !/^[0-9a-f]{40}$/.test(oid || '')) continue;
      const file = await git.readBlob({ fs, dir, oid, filepath: 'cfg' }).catch(() => null);
      if (file && Buffer.from(file.blob).toString().includes(PRIVATE)) found.push(changeId);
    }
    return found;
  };

  test('new() with a second parent that has the file leaves it out', async () => {
    fs.writeFileSync(at('cfg'), PRIVATE);
    await jj.status();
    await jj.new({ parents: [B, A] });
    await jj.describe({ message: 'M' });
    expect(await having()).toEqual([]);
  });

  test('absorb() leaves it out, with a warning', async () => {
    fs.writeFileSync(at('cfg'), PRIVATE);
    fs.writeFileSync(at('w'), 'edited');
    await jj.status();
    await jj.absorb();
    expect(await having()).toEqual([]);
    expect((await jj.graph.getChange(A)).fileSnapshot).toMatchObject({
      cfg: 'public',
      w: 'edited',
    });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Not absorbed.*cfg/));
  });
});

test('restore() of the file brings it back into the commit, also after an edit', async () => {
  await jj.restore({ paths: ['cfg'] });
  fs.writeFileSync(at('cfg'), 'edited');
  await jj.git.export();
  expect(await inBranch('cfg')).toBe('edited');
});

test('write() of the file leaves it out, unless told to track it', async () => {
  await jj.write({ path: 'cfg', data: 'mine' });
  await jj.write({ path: 'cfg', data: 'mine too' });
  await jj.git.export();
  expect(await inCommit('cfg')).toBe(null);
  await jj.write({ path: 'cfg', data: 'ours', track: true });
  await jj.describe({ message: 'next' });
  expect(await inCommit('cfg')).toBe('ours');
  await jj.write({ path: 'cfg', data: 'edited' });
  await jj.describe({ message: 'next' });
  expect(await inCommit('cfg')).toBe('edited');
  const goBack = async () => {
    while (fs.readFileSync(at('cfg'), 'utf8') !== 'mine too') await jj.undo();
  };
  await goBack();
  await jj.redo();
  await jj.describe({ message: 'next' });
  expect(await inCommit('cfg')).toBe('ours');
  await goBack();
  await jj.describe({ message: 'next' });
  expect(await inCommit('cfg')).toBe(null);
});

test.each([
  ['remove()', () => jj.remove({ path: 'k' })],
  ['move()', () => jj.move({ from: 'k', to: 'k2' })],
])('%s: one that is put there right after it stays out', async (_, run) => {
  await jj.new({ parents: [A] });
  const P = await change('P', { k: 'of P' });
  await jj.edit({ changeId: B });
  await jj.merge({ source: P });
  await run();
  fs.writeFileSync(at('k'), 'mine');
  await jj.describe({ message: 'later' });
  expect(await inCommit('k')).toBe(null);
  warn.mockClear();
  await jj.undo();
  await jj.undo();
  expect(fs.readFileSync(at('k'), 'utf8')).toBe('mine');
  expect(warn.mock.calls.join()).toMatch(/nothing tracks .* stay: k\./);
  await jj.describe({ message: 'again' });
  expect(await inCommit('k')).toBe('of P');
});

test.each([
  ['merge()', (source) => jj.merge({ source })],
  ['restore()', (from) => jj.restore({ from, paths: ['d/k'] })],
])('%s that fails lets in nothing that is put there later', async (_, run) => {
  await jj.new({ parents: [A] });
  fs.mkdirSync(at('d'));
  const P = await change('P', { 'd/k': 'of P' });
  await jj.edit({ changeId: B });
  // A full disk, for this file only.
  const promises = new Proxy(fs.promises, {
    get:
      (target, key) =>
      async (...args) => {
        const isIt = ['writeFile', 'rename', 'open'].includes(key);
        if (isIt && args.some((arg) => typeof arg === 'string' && /d[\\/]k$/.test(arg))) {
          throw Object.assign(new Error('ENOSPC: no space'), { code: 'ENOSPC' });
        }
        return target[key](...args);
      },
  });
  jj = await createJJ({ fs: { ...fs, promises }, dir, git });
  await jj.graph.load();
  await jj.workingCopy.load();
  await expect(run(P)).rejects.toThrow();
  jj = await createJJ({ fs, dir, git });
  await jj.graph.load();
  await jj.workingCopy.load();
  await jj.status();
  fs.mkdirSync(at('d'), { recursive: true });
  fs.writeFileSync(at('d/k'), 'mine');
  await jj.describe({ message: 'later' });
  expect(await inCommit('d/k')).toBe(null);
});
