/** What the methods return is what src/types.d.ts says. */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { jest } from '@jest/globals';
import { createJJ } from '../../src/index.js';
import { typedResults } from '../fixtures/typed-results.js';

let base;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-'));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  // Only the network, so that the backend makes the results.
  jest.spyOn(git, 'fetch').mockResolvedValue({});
  jest.spyOn(git, 'push').mockResolvedValue({});
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

/** Not called here, and why. */
const NOT_CALLED = [
  ...['diffedit', 'fix', 'resolve', 'gerrit.upload', 'file.track', 'file.untrack'], // only throw
  ...['util.completion', 'util.configSchema', 'util.exec', 'util.gc'], // too
  ...['readStream', 'writeStream', 'background.watch', 'background.enableAutoSnapshot'],
  ...['background.unwatch', 'git.clone'], // needs a server
];

it('a result that does not fit is noticed', async () => {
  const jj = await createJJ({ fs, dir: base, git, http: {} });
  const typed = typedResults();
  const wrong = { listFiles: async () => [1], status: async () => ({ new: true }) };
  const wrapped = typed.wrap(Object.assign(Object.create(jj), wrong));
  await wrapped.listFiles();
  await wrapped.status();
  expect([...typed.differences]).toEqual(
    expect.arrayContaining([
      'listFiles()[]: Number, but typed string',
      'status().new: not in the types',
      'status().workingCopy: only in the types',
    ])
  );
}, 60000);

it('every method returns what the types say', async () => {
  const typed = typedResults();
  const user = { userName: 'T', userEmail: 't@example.com' };
  const open = async (name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    const jj = await createJJ({ fs, dir, git, http: {} });
    return { dir, jj: typed.wrap(jj), graph: jj.graph };
  };

  // Files, changes and queries
  const opened = await open('one');
  const { dir } = opened;
  let { jj } = opened;
  await jj.git.init(user);
  const root = (await jj.status()).workingCopy.changeId;
  await jj.write({ path: 'a.txt', data: 'one\ntwo\nthree\n' });
  await jj.file.write({ path: 'image.bin', data: new Uint8Array([0, 1, 255]) });
  await jj.describe({ message: 'first' });
  await jj.new({ message: 'second' });
  await jj.write({ path: 'a.txt', data: 'one\ntwo!\nthree\n' });
  await jj.absorb({ dryRun: true });
  await jj.absorb();
  await jj.absorb();
  await jj.write({ path: 'b.txt', data: 'b' });
  await jj.moveFile({ from: 'b.txt', to: 'c.txt' });
  await jj.move({ from: 'c.txt', to: 'd.txt' });
  await jj.file.move({ from: 'd.txt', to: 'e.txt' });
  fs.writeFileSync(path.join(dir, 'new.txt'), 'new');
  await jj.status();
  await jj.snapshot();
  await jj.file.chmod({ path: 'e.txt', mode: 0o755 });
  await jj.read({ path: 'a.txt' });
  await jj.cat({ path: 'image.bin', encoding: 'binary' });
  await jj.file.show({ path: 'a.txt' });
  await jj.listFiles();
  await jj.file.list();
  await jj.file.search({ pattern: 'two' });
  await jj.file.search({ pattern: 'two', nameOnly: true });
  await jj.file.annotate({ path: 'a.txt' });
  await jj.diff({ from: root, to: '@' });
  await jj.amend({ message: 'amended' });
  await jj.metaedit({ changeId: '@', author: { name: 'B' } });
  await jj.commit({ message: 'committed', nextMessage: 'next' });
  await jj.remove({ path: 'new.txt' });
  await jj.write({ path: 'gone.txt', data: '' });
  await jj.file.remove({ path: 'gone.txt' });
  await jj.sign();
  await jj.log();
  await jj.log({ count: true });
  await jj.show();
  await jj.show({ change: root }); // has one above
  await jj.obslog();
  await jj.unsign();
  await jj.stats();
  await jj.prev();
  await jj.next();
  const committed = (await jj.log({ limit: 2 }))[1].changeId;
  await jj.restore({ from: root, paths: ['a.txt'] });
  await jj.duplicate({ changeId: committed });
  await jj.revert({ changeId: committed });
  await jj.backout({ changeId: committed });
  await jj.template.files('@');
  await jj.template.join(['a', 'b'], ', ');
  await jj.template.format_path('a.txt');

  // Bookmarks, tags, remotes and Git
  await jj.bookmark.set({ name: 'b', changeId: root });
  await jj.bookmark.advance({ name: 'b', to: committed });
  await jj.bookmark.move({ name: 'b', to: root });
  await jj.bookmark.rename({ oldName: 'b', newName: 'c' });
  await jj.git.remote.add({ name: 'origin', url: 'https://example.com/a.git' });
  await jj.bookmark.track({ name: 'c', remote: 'origin' });
  await jj.bookmark.list();
  await jj.git.export();
  await jj.git.export({ bookmark: 'c' });
  await jj.git.import();
  const value = await git.resolveRef({ fs, dir, ref: 'c' });
  await git.writeRef({ fs, dir, ref: 'refs/remotes/origin/main', value });
  expect((await jj.git.fetch({ remote: 'origin', refs: ['main'] })).fetchedRefs).toHaveLength(1);
  expect((await jj.git.push({ remote: 'origin', refs: ['c'] })).pushedRefs).toHaveLength(1);
  git.push.mockRejectedValueOnce(new Error('refused'));
  await jj.remote.fetch({ remote: 'origin' });
  expect((await jj.remote.push({ remote: 'origin', refs: ['c'] })).rejectedRefs).toHaveLength(1);
  await jj.bookmark.untrack({ name: 'c' });
  await jj.bookmark.forget({ name: 'c' });
  await jj.bookmark.create({ name: 'd', changeId: root });
  await jj.bookmark.delete({ name: 'd' });
  await jj.git.remote.list();
  await jj.git.remote.setUrl({ name: 'origin', url: 'https://example.com/b.git' });
  await jj.git.remote.rename({ oldName: 'origin', newName: 'up' });
  await jj.git.remote.remove({ name: 'up' });
  await jj.remote.add({ name: 'other', url: 'https://example.com/c.git' });
  await jj.git.root();
  await jj.tag.create({ name: 'v1', changeId: root });
  await jj.tag.set({ name: 'v1', changeId: committed });
  await jj.tag.track({ name: 'v1', remote: 'other' });
  await jj.tag.list();
  await jj.tag.untrack({ name: 'v1' });
  await jj.tag.delete({ name: 'v1' });

  // Settings, sparse patterns, workspaces and the background
  await jj.config.set({ name: 'user.name', value: 'N' });
  await jj.config.get({ name: 'user.name' });
  await jj.config.list();
  await jj.config.load();
  await jj.sparse.set({ patterns: ['a.txt', 'e.txt'] });
  await jj.sparse.add({ patterns: ['image.bin'] });
  await jj.sparse.list();
  await jj.sparse.remove({ patterns: ['e.txt'] });
  await jj.sparse.clear();
  await jj.sparse.reset();
  await jj.workspace.add({ path: path.join(base, 'w'), name: 'w' });
  const idOf = async (wanted) => (await jj.workspace.list()).find(({ name }) => name === wanted).id;
  const id = await idOf('w');
  await jj.workspace.get(id);
  await jj.workspace.root();
  await jj.workspace.updateStale();
  await jj.workspace.rename({ workspace: id, newName: 'x' });
  await jj.workspace.remove({ id, force: true });
  await jj.workspace.add({ path: path.join(base, 'v'), name: 'v' });
  await jj.workspace.forget({ id: await idOf('v') });
  await jj.background.start();
  await (
    await jj.background.queue(async () => 1)
  ).promise;
  await jj.background.listOperations();
  await jj.background.stop();

  // Operations
  ({ jj } = await open('two'));
  await jj.init(user);
  const start = (await jj.status()).workingCopy.changeId;
  const at = async () => (await jj.operations.list())[0].id;
  await jj.write({ path: 'f', data: 'f' });
  await jj.describe({ message: 'f' });
  const first = await at();
  await jj.bookmark.create({ name: 'b', changeId: start });
  const middle = await at();
  await jj.new({ message: 'n' });
  await jj.undo();
  await jj.redo();
  await jj.operations.show({ operation: await at() });
  await jj.operations.diff({ from: first, to: await at() });
  const past = await jj.operations.at({ operation: first });
  expect((await past.log())[0].changeId).toBe(start);
  expect((await past.status()).workingCopy).toBe(start);
  await jj.operations.revert({ operation: middle });
  await jj.operations.restore({ operation: first });
  await jj.bookmark.create({ name: 'late', changeId: start });
  await jj.new();
  await jj.operations.abandon({ operation: (await jj.operations.list())[1].id });

  // History
  ({ jj } = await open('three'));
  await jj.git.init(user);
  const bottom = (await jj.status()).workingCopy.changeId;
  await jj.write({ path: 'f', data: 'base\n' });
  const made = [];
  for (const name of ['a', 'b', 'c', 'd']) {
    made.push((await jj.new({ message: name })).changeId);
    await jj.write({ path: name, data: name });
  }
  await jj.split({ changeId: made[3], paths: ['d'] });
  await jj.squash();
  await jj.edit({ changeId: made[1] });
  await jj.write({ path: 'c', data: 'other' }); // `c` keeps its version
  await jj.describe({ message: 'b' });
  await jj.status();
  await jj.moveChange({ changeId: made[2], newParent: made[0] });
  await jj.rebase({ changeId: made[2], newParent: made[1] });
  await jj.simplifyParents({ revision: made[2] });
  await jj.abandon({ changeId: made[2] });
  await jj.unabandon({ changeId: made[2] });
  await jj.bisect.start({ good: bottom, bad: made[2] });
  await jj.bisect.status();
  await jj.bisect.skip();
  await jj.bisect.good();
  await jj.bisect.reset();
  await jj.bisect.start({ good: bottom, bad: made[2] });
  await jj.bisect.bad();
  await jj.bisect.reset();
  await jj.parallelize({ changes: [made[0], made[1]] });

  // Two copies of one change
  const copies = await open('copies');
  const { graph } = copies;
  ({ jj } = copies);
  await jj.init(user);
  const twice = (await jj.describe({ message: 'twice' })).changeId;
  await graph.addDivergentCopy({
    ...(await graph.getChange(twice)),
    commitId: 'c0ffee00'.repeat(5),
    description: 'other',
  });
  await jj.converge({ changeId: twice });

  // Conflicts
  ({ jj } = await open('four'));
  await jj.init(user);
  const ground = (await jj.status()).workingCopy.changeId;
  for (const name of ['f', 'g', 'h', 'i']) await jj.write({ path: name, data: 'base\n' });
  await jj.new({ message: 'side' });
  const side = (await jj.status()).workingCopy.changeId;
  for (const name of ['f', 'g', 'h']) await jj.write({ path: name, data: 'side\n' });
  await jj.remove({ path: 'i' });
  await jj.edit({ changeId: ground });
  await jj.new({ message: 'main' });
  for (const name of ['f', 'g', 'h', 'i']) await jj.write({ path: name, data: 'main\n' });
  await jj.write({ path: 'clean', data: 'x' });
  await jj.merge({ source: side, dryRun: true });
  await jj.merge({ source: side });
  await jj.status();
  await jj.show();
  const [left, right] = await jj.conflicts.list();
  await jj.conflicts.markers({ conflictId: left.conflictId });
  await jj.conflicts.resolve({ conflictId: left.conflictId, strategy: 'ours' });
  await jj.conflicts.markResolved({ conflictId: right.conflictId });
  await jj.conflicts.resolveAll({ strategy: 'theirs' });
  await jj.conflicts.list({ includeResolved: true });

  // First, as without methods there are no differences either.
  expect(typed.methods.size).toBeGreaterThan(100);
  expect(typed.called.size).toBe(typed.methods.size - NOT_CALLED.length);
  expect([...typed.differences].sort()).toEqual([]);
  expect([...typed.methods].filter((name) => !typed.called.has(name)).sort()).toEqual(
    [...NOT_CALLED].sort()
  );
}, 60000);
