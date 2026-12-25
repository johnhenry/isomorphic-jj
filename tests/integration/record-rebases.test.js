/**
 * Every command that records an edit in a change with changes above it carries the
 * edit up to them, as snapshot() does (issue #93).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let a;
let b;
let c;
const change = (id) => jj.graph.getChange(id);
const files = async (id) => (await change(id)).fileSnapshot;

const build = async () => {
  await jj.write({ path: 'f', data: '1\n2\n3\n' });
  await jj.write({ path: 'gone', data: 'x' });
  a = (await jj.describe({ message: 'a' })).changeId;
  await jj.new();
  await jj.write({ path: 'g', data: 'g' });
  b = (await jj.describe({ message: 'b' })).changeId;
  await jj.new();
  await jj.write({ path: 'f', data: '1\n2\nthree\n' });
  c = (await jj.describe({ message: 'c' })).changeId;
  await jj.edit({ changeId: a });
};
const editA = async () => {
  await jj.write({ path: 'f', data: 'one\n2\n3\n' });
  await jj.remove({ path: 'gone' });
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebases-'));
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await build();
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('an edit in an older change', () => {
  it.each([
    ['describe()', () => jj.describe({ message: 'a' })],
    ['commit()', () => jj.commit({ message: 'a' })],
    ['new()', () => jj.new()],
    ['snapshot()', () => jj.snapshot()],
  ])('%s carries it to the changes above', async (_, record) => {
    const { '.gitignore': ignore } = await files(a);
    const before = { b: await files(b), c: await files(c) };
    await editA();
    await record();
    expect(await files(a)).toEqual({ '.gitignore': ignore, f: 'one\n2\n3\n' });
    const inB = { '.gitignore': ignore, f: 'one\n2\n3\n', g: 'g' };
    expect(await files(b)).toEqual(inB);
    expect(await files(c)).toEqual({ ...inB, f: 'one\n2\nthree\n' });

    // Their Git commits hold the same files, on top of each other.
    for (const [id, parent] of [
      [b, a],
      [c, b],
    ]) {
      const { commitId } = await change(id);
      const { commit } = await git.readCommit({ fs, dir, oid: commitId });
      expect(commit.parent).toEqual([(await change(parent)).commitId]);
      const { blob } = await git.readBlob({ fs, dir, oid: commitId, filepath: 'f' });
      expect(Buffer.from(blob).toString()).toBe((await files(id)).f);
      expect(await git.listFiles({ fs, dir, ref: commitId })).not.toContain('gone');
    }

    // One undo() takes it back everywhere.
    const after = { b: await files(b), c: await files(c) };
    if (_ === 'commit()') await jj.undo();
    await jj.undo();
    expect({ b: await files(b), c: await files(c) }).toEqual(before);
    await jj.redo();
    if (_ === 'commit()') await jj.redo();
    expect({ b: await files(b), c: await files(c) }).toEqual(after);
  });

  it('a new message alone leaves the files of the changes above alone', async () => {
    const before = [await files(b), await files(c)];
    await jj.describe({ message: 'another' });
    await jj.describe({ changeId: b, message: 'another' });
    expect([await files(b), await files(c)]).toEqual(before);
  });
});
