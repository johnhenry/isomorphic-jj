/**
 * conflicts.resolve() and resolveAll() write a file. Somebody can have put another one there
 * by hand, where the merge had deleted it (issue #206).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let warn;

const at = (name) => path.join(dir, name);
const read = (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8') : null);
const byHand = (name, data) => {
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  fs.writeFileSync(at(name), data);
};
const open = (options) => createJJ({ fs, dir, git, http: {}, ...options });
const warnings = () => warn.mock.calls.join('\n');
const resolved = async () =>
  (await jj.graph.getChange(jj.workingCopy.getCurrentChangeId())).fileSnapshot;

/** The checked-out change deleted the files, the merged one changed them. */
const mergeDeleted = async (names) => {
  for (const name of names) await jj.write({ path: name, data: 'base\n' });
  await jj.write({ path: 'other.txt', data: 'other\n' });
  await jj.commit({ message: 'base' });
  const [base] = (await jj.graph.getChange(jj.workingCopy.getCurrentChangeId())).parents;
  for (const name of names) await jj.write({ path: name, data: 'theirs\n' });
  const { changeId: source } = await jj.describe({ message: 'changes' });
  await jj.new({ parents: [base] });
  for (const name of names) await jj.remove({ path: name });
  await jj.describe({ message: 'deletes' });
  await jj.merge({ source });
  for (const name of names) fs.rmSync(at(name), { force: true });
  return jj.conflicts.list();
};

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-'));
  jj = await open();
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each([
  ['resolve()', ([{ conflictId }]) => jj.conflicts.resolve({ conflictId, strategy: 'theirs' })],
  ['resolveAll()', () => jj.conflicts.resolveAll({ strategy: 'theirs' })],
])('conflicts.%s', (name, run) => {
  it('records a file made by hand, and undo() brings it back', async () => {
    const found = await mergeDeleted(['d/f.txt']);
    byHand('d/f.txt', 'by hand\n');
    await run(found);
    expect(read('d/f.txt')).toBe('theirs\n');
    expect((await resolved())['d/f.txt']).toBe('theirs\n');
    expect(await jj.conflicts.list()).toEqual([]);

    await jj.undo();
    expect(read('d/f.txt')).toBe('by hand\n');
    expect(await jj.conflicts.list()).toHaveLength(1);
    await jj.redo();
    expect(read('d/f.txt')).toBe('theirs\n');
  });

  it('leaves an ignored file, and the conflict stays open', async () => {
    const found = await mergeDeleted(['d/f.txt']);
    byHand('.gitignore', 'd/f.txt\n');
    byHand('d/f.txt', 'secret\n');
    const result = await run(found).catch((error) => error);
    if (name === 'resolve()') {
      expect(result).toMatchObject({
        code: 'FILE_RESTORE_FAILED',
        context: { files: ['d/f.txt'] },
      });
    } else {
      expect(result).toEqual({ resolved: 0, total: 1 });
      expect(warnings()).toContain('d/f.txt');
    }
    expect(read('d/f.txt')).toBe('secret\n');
    expect(await jj.conflicts.list()).toHaveLength(1);
    expect(JSON.stringify(jj.graph.getAll())).not.toContain('secret');
  });

  it('leaves one that nothing tracks without automatic snapshots', async () => {
    const found = await mergeDeleted(['d/f.txt']);
    jj = await open({ autoSnapshot: false });
    byHand('d/f.txt', 'by hand\n');
    await run(found).catch(() => {});
    expect(read('d/f.txt')).toBe('by hand\n');
    expect(await jj.conflicts.list()).toHaveLength(1);
  });
});

it('resolveAll() resolves the others', async () => {
  await mergeDeleted(['a.txt', 'b.txt', 'c.txt']);
  byHand('.gitignore', 'b.txt\n');
  byHand('b.txt', 'secret\n');
  byHand('c.txt', 'by hand\n');
  expect(await jj.conflicts.resolveAll({ strategy: 'theirs' })).toEqual({ resolved: 2, total: 3 });
  expect(['a.txt', 'b.txt', 'c.txt'].map(read)).toEqual(['theirs\n', 'secret\n', 'theirs\n']);
  await jj.undo();
  expect(['a.txt', 'b.txt', 'c.txt'].map(read)).toEqual([null, 'secret\n', 'by hand\n']);
});

it('the operation is in the log before the file is replaced', async () => {
  const [{ conflictId }] = await mergeDeleted(['f.txt']);
  byHand('f.txt', 'by hand\n');
  const full = Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
  const rename = jest.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (path.resolve(to) === at('f.txt')) throw full; // Windows: with slashes
    fs.renameSync(from, to);
  });
  try {
    await expect(jj.conflicts.resolve({ conflictId, strategy: 'theirs' })).rejects.toThrow(full);
  } finally {
    rename.mockRestore();
  }
  await jj.undo();
  expect(read('f.txt')).toBe('by hand\n');
  expect(await jj.conflicts.list()).toHaveLength(1);
});
