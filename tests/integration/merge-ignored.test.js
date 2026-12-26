/** A file that one side tracks is kept, whatever the .gitignore of the other side says (issue #136). */

import { jest } from '@jest/globals';
import fs from 'fs';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let A;
let P;
let own;
let options;
const at = (name) => path.join(dir, name);
const current = () => jj.workingCopy.getCurrentChangeId();
const open = async () => {
  jj = await createJJ({ fs, dir, git, ...options });
  await jj.graph.load();
  await jj.workingCopy.load();
};
/** Text of a file in the Git commit of a change, null when it has none. */
const inCommit = async (filepath, changeId = own) => {
  const { commitId: oid } = await jj.graph.getChange(changeId);
  const found = await git.readBlob({ fs, dir, oid, filepath }).catch(() => null);
  return found && Buffer.from(found.blob).toString();
};

const start = async (given = {}) => {
  options = given;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-ignored-'));
  jj = await createJJ({ fs, dir, git, ...options });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'w', data: 'w' });
  await jj.describe({ message: 'A' });
  A = current();
  await jj.new();
  await jj.write({ path: 'k', data: 'of P' });
  await jj.write({ path: 'plain', data: 'plain' });
  await jj.describe({ message: 'P' });
  P = current();
  await jj.new({ parents: [A] });
  await jj.write({ path: '.gitignore', data: '.jj/\nk\nsecret\n' });
  await jj.describe({ message: 'own' });
  own = current();
  expect(await inCommit('k')).toBe(null);
};

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const ways = [
  ['merge()', () => jj.merge({ source: P })],
  ['restore() of files', () => jj.restore({ from: P, paths: ['plain', 'k'] })],
  ['restore() of one file', () => jj.restore({ from: P, paths: ['k'] })],
];

describe.each([[{}], [{ autoSnapshot: false }]])('%j', (given) => {
  test.each(ways)('%s keeps the file', async (_, run) => {
    await start(given);
    if (given.autoSnapshot !== false) fs.writeFileSync(at('secret'), 'mine');
    await run();
    await jj.describe({ message: 'merged' });
    expect(await inCommit('k')).toBe('of P');
    expect(await inCommit('secret')).toBe(null);

    while (fs.existsSync(at('k'))) await jj.undo();
    while (!fs.existsSync(at('k'))) await jj.redo();
    expect(fs.readFileSync(at('k'), 'utf8')).toBe('of P');
    await open();
    await jj.describe({ message: 'again' });
    expect(await inCommit('k')).toBe('of P');

    fs.writeFileSync(at('k'), 'edited');
    await jj.describe({ message: 'edited' });
    expect(await inCommit('k')).toBe('edited');
    await jj.remove({ path: 'k' });
    await jj.describe({ message: 'gone' });
    expect(await inCommit('k')).toBe(null);
  });
});

test('git.export() and new() right after merge() have the file', async () => {
  await start();
  await jj.bookmark.set({ name: 'b', target: own });
  await jj.merge({ source: P });
  await jj.git.export();
  expect(await inCommit('k')).toBe('of P');
  await jj.new();
  expect(await inCommit('k', current())).toBe('of P');
});

test('two merges without a command between them', async () => {
  await start();
  await jj.edit({ change: P });
  await jj.write({ path: 'k', data: '1\n2\n3\n4\n5\n' });
  await jj.describe({ message: 'P' });
  await jj.new();
  await jj.write({ path: 'k', data: '1\n2\n3\n4\nfive\n' });
  await jj.describe({ message: 'Q' });
  const Q = current();
  await jj.edit({ change: own });
  await jj.merge({ source: P });
  await jj.merge({ source: Q });
  await jj.describe({ message: 'merged' });
  expect(await inCommit('k')).toBe(fs.readFileSync(at('k'), 'utf8'));
});

test('squash() into the change that ignores it', async () => {
  await start();
  await jj.squash({ source: P, dest: own });
  expect(await inCommit('k')).toBe('of P');
  await jj.undo();
  expect(await inCommit('k')).toBe(null);
  await jj.redo();
  expect(await inCommit('k')).toBe('of P');
});

test('an ignored file with that name stays, and stays out', async () => {
  await start();
  fs.writeFileSync(at('k'), 'mine');
  await jj.describe({ message: 'own' });
  const { conflicts } = await jj.merge({ source: P });
  expect(conflicts).toMatchObject([{ path: 'k' }]);
  await jj.describe({ message: 'with a conflict' });
  expect(await inCommit('k')).toBe(null);
  await jj.conflicts.resolve({ conflictId: conflicts[0].conflictId, strategy: 'ours' });
  await jj.describe({ message: 'mine' });
  expect(await inCommit('k')).toBe(null);
  expect(fs.readFileSync(at('k'), 'utf8')).toBe('mine');
});

test('the file of the other side is in when it is chosen in a conflict', async () => {
  await start({ autoSnapshot: false });
  await jj.write({ path: 'k', data: 'mine' });
  const { conflicts } = await jj.merge({ source: P });
  await jj.conflicts.resolve({ conflictId: conflicts[0].conflictId, resolution: 'of P' });
  await jj.describe({ message: 'of P' });
  expect(await inCommit('k')).toBe('of P');
});

test('backout() of the change that deleted it', async () => {
  await start();
  await jj.edit({ change: P });
  await jj.new();
  await jj.write({ path: '.gitignore', data: '.jj/\nk\n' });
  await jj.describe({ message: 'ignore' });
  await jj.new();
  fs.rmSync(at('k'));
  await jj.describe({ message: 'delete' });
  const deleted = current();
  expect(await inCommit('k', deleted)).toBe(null);
  const { changeId } = await jj.backout({ revision: deleted });
  expect(await inCommit('k', changeId)).toBe('of P');
});

test('converge() with a copy that has it', async () => {
  await start();
  const { commitId, fileSnapshot } = await jj.graph.getChange(P);
  const copy = { ...(await jj.graph.getChange(own)), commitId, fileSnapshot };
  await jj.graph.addDivergentCopy(copy);
  expect(await jj.converge({ changeId: own })).toMatchObject({ resolved: true });
  expect(await inCommit('k')).toBe('of P');
  expect(await inCommit('.gitignore')).toContain('secret');
});

test('one put there after the merged file was deleted stays out', async () => {
  await start();
  await jj.merge({ source: P });
  fs.rmSync(at('k'));
  await jj.status();
  fs.writeFileSync(at('k'), 'mine');
  await jj.describe({ message: 'mine' });
  expect(await inCommit('k')).toBe(null);
});

test('duplicate() of a change that tracks it', async () => {
  await start();
  await jj.merge({ source: P });
  fs.writeFileSync(at('secret'), 'mine');
  await jj.describe({ message: 'merged' });
  const [copy] = (await jj.duplicate({ changes: [own] })).changeIds;
  expect(await inCommit('k', copy)).toBe('of P');
  expect(await inCommit('secret', copy)).toBe(null);
  await jj.undo();
  await jj.redo();
  expect(await inCommit('k', copy)).toBe('of P');
  await jj.describe({ revision: copy, message: 'copy' });
  expect(await inCommit('k', copy)).toBe('of P');
  expect(await inCommit('secret', copy)).toBe(null);
});
