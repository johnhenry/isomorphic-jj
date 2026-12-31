/** A merge in a shallow clone says why there are so many conflicts (issue #157). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const author = { name: 'T', email: 't@example.com', timestamp: 1, timezoneOffset: 0 };
const LINES = ['1', '2', '3', '4', '5'];
let dir;
let jj;

/** Two branches that change the first and the last line of f. */
const start = async ({ common = 'here' } = {}) => {
  await git.init({ fs, dir, defaultBranch: 'main' });
  const commit = async (lines, parent) => {
    const oid = await git.writeBlob({ fs, dir, blob: Buffer.from(`${lines.join('\n')}\n`) });
    const entry = { mode: '100644', path: 'f', oid, type: 'blob' };
    const tree = await git.writeTree({ fs, dir, tree: [entry] });
    const message = 'x\n';
    return git.writeCommit({
      fs,
      dir,
      commit: { tree, parent, author, committer: author, message },
    });
  };
  const base = await commit(LINES, []);
  // What a shallow clone does not have. With a depth of 2, each branch has its own last commit.
  const deep = async (n) => [await commit(LINES, [String(n).repeat(40)])];
  const parents = {
    here: [[base], [base]],
    missing: [['a'.repeat(40)], ['a'.repeat(40)]],
    'two missing': [await deep(1), await deep(2)],
    none: [[], []],
  }[common];
  const main = await commit(['one', ...LINES.slice(1)], parents[0]);
  const side = await commit([...LINES.slice(0, 4), 'five'], parents[1]);
  const cut = { missing: [main, side], 'two missing': [parents[0][0], parents[1][0]] }[common];
  if (cut) fs.writeFileSync(path.join(dir, '.git/shallow'), `${cut.sort().join('\n')}\n`);
  await git.writeRef({ fs, dir, ref: 'refs/heads/main', value: main, force: true });
  await git.writeRef({ fs, dir, ref: 'refs/heads/side', value: side });
  await git.checkout({ fs, dir, ref: 'main' });
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.git.import();
  return jj.new({ parents: ['main', 'side'] });
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-shallow-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it.each(['missing', 'two missing'])('names the reason and the way out, %s', async (common) => {
  const { conflicts } = await start({ common });
  expect(conflicts).toHaveLength(1);
  expect(conflicts[0].message).toMatch(/shallow .* "git fetch --unshallow"/);
  expect((await jj.conflicts.list())[0].message).toBe(conflicts[0].message);
});

it('says nothing about it for branches with no common commit', async () => {
  const { conflicts } = await start({ common: 'none' });
  expect(conflicts[0].message).toBe('File added with different content in both sides');
});

it('has no conflict with the common commit', async () => {
  expect((await start()).conflicts ?? []).toEqual([]);
  expect(fs.readFileSync(path.join(dir, 'f'), 'utf8')).toBe('one\n2\n3\n4\nfive\n');
});
