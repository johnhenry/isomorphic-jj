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
    expect(warn.mock.calls.join()).toMatch(/Not in the Git commit of change .*: .*k/);
    await jj.git.export();
    await jj.describe({ message: 'later' });
    await jj.git.export();
    expect((await inBranch('k')) || '').not.toMatch('private');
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
