/** Every method can be the first call on an instance (issue #245). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let dir;
let ids;

const open = (options) => createJJ({ fs, dir, git, ...options });

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'first-call-'));
  const jj = await open();
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'a', data: 'a' });
  await jj.describe({ message: 'a' });
  const { changeId: a } = (await jj.status()).workingCopy;
  await jj.git.remote.add({ name: 'origin', url: 'http://127.0.0.1:1/r' });
  await jj.bookmark.create({ name: 'm', changeId: a });
  await jj.tag.set({ name: 't', changeId: a });
  const { changeId: b } = await jj.new({ message: 'b' });
  ids = { a, b, operation: (await jj.operations.list({ limit: 2 }))[1].id };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const calls = {
  'operations.abandon': (jj) => jj.operations.abandon({ operation: ids.operation }),
  'git.remote.add': (jj) => jj.git.remote.add({ name: 'two', url: 'http://127.0.0.1:1/x' }),
  'git.remote.remove': (jj) => jj.git.remote.remove({ name: 'origin' }),
  'git.remote.rename': (jj) => jj.git.remote.rename({ oldName: 'origin', newName: 'o' }),
  'git.remote.setUrl': (jj) =>
    jj.git.remote.setUrl({ name: 'origin', url: 'http://127.0.0.1:1/y' }),
  merge: (jj) => jj.merge({ source: ids.b }),
  'file.annotate': (jj) => jj.file.annotate({ path: 'a' }),
  'file.search': (jj) => jj.file.search({ pattern: 'a' }),
  'workspace.updateStale': (jj) => jj.workspace.updateStale(),
  'bookmark.move': (jj) => jj.bookmark.move({ name: 'm', to: ids.b }),
  'bookmark.delete': (jj) => jj.bookmark.delete({ name: 'm' }),
  'bookmark.rename': (jj) => jj.bookmark.rename({ oldName: 'm', newName: 'n' }),
  'bookmark.track': (jj) => jj.bookmark.track({ name: 'm', remote: 'origin' }),
  'bookmark.untrack': (jj) => jj.bookmark.untrack({ name: 'm', remote: 'origin' }),
  'bookmark.forget': (jj) => jj.bookmark.forget({ name: 'm' }),
  'tag.set': (jj) => jj.tag.set({ name: 't2', changeId: ids.a }),
  'tag.delete': (jj) => jj.tag.delete({ name: 't' }),
  'tag.track': (jj) => jj.tag.track({ name: 't', remote: 'origin' }),
  'tag.untrack': (jj) => jj.tag.untrack({ name: 't', remote: 'origin' }),
};

/** @returns {Promise<string>} What it threw as an instance that has read everything */
const errorOf = (promise) =>
  promise.then(
    () => 'none',
    (error) => error.code ?? error.message
  );

it.each(Object.entries(calls))('%s', async (_, call) => {
  const copy = `${dir}-copy`;
  fs.cpSync(dir, copy, { recursive: true });
  const countOf = (one) =>
    fs.readFileSync(path.join(one, '.jj/repo/op_log/oplog.jsonl'), 'utf8').split('\n').length;
  /** What it throws, and how many operations it records. */
  const tryIt = async (jj, one) => {
    const before = countOf(one);
    return [await errorOf(call(jj)), countOf(one) - before];
  };
  try {
    const warm = await open({ dir: copy, autoSnapshot: false });
    await warm.status();
    const expected = await tryIt(warm, copy);
    expect(await tryIt(await open({ autoSnapshot: false }), dir)).toEqual(expected);
  } finally {
    fs.rmSync(copy, { recursive: true, force: true, maxRetries: 5 });
  }
});

it('undo() takes back the first call', async () => {
  await (await open()).bookmark.delete({ name: 'm' });
  expect(await (await open()).bookmark.list()).toEqual([]);
  await (await open()).undo();
  expect((await (await open()).bookmark.list()).map(({ name }) => name)).toEqual(['m']);
});

it('records the working copy that another instance moved', async () => {
  const jj = await open();
  await jj.status();
  const { changeId } = await (await open()).new({ message: 'c' });
  await jj.tag.set({ name: 't2', changeId: ids.a });
  const [last] = await jj.operations.list({ limit: 1 });
  expect(last.view.workingCopy).toBe(changeId);
});
