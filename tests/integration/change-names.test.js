/** A change can be given by any name for one, in every method that takes a change (issue #142). */

import { createJJ } from '../../src/index.js';
import { MockFS } from '../fixtures/mock-fs.js';

let jj;
let ids;

beforeEach(async () => {
  jj = await createJJ({ fs: new MockFS(), dir: '/repo' });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  ids = {};
  for (const name of ['one', 'two', 'three']) {
    if (name !== 'one') await jj.new({ message: name });
    await jj.write({ path: `${name}.txt`, data: `${name}\n` });
    ids[name] = (await jj.describe({ message: name })).changeId;
  }
  await jj.bookmark.set({ name: 'a-b', changeId: ids.two });
  await jj.tag.create({ name: 'v1', changeId: ids.two });
});

const state = async () => ({
  changes: (await jj.log()).map(({ changeId, description, parents }) => [
    changeId,
    description,
    parents,
  ]),
  at: jj.workingCopy.getCurrentChangeId(),
  bookmarks: await jj.bookmark.list(),
  tags: await jj.tag.list(),
  operations: (await jj.operations.list()).length,
});

const CALLS = [
  ['abandon', (changeId) => jj.abandon({ changeId })],
  ['backout', (changeId) => jj.backout({ changeId })],
  ['bookmark.create', (changeId) => jj.bookmark.create({ name: 'x', changeId })],
  ['bookmark.move', (to) => jj.bookmark.move({ name: 'a-b', to })],
  ['bookmark.set', (changeId) => jj.bookmark.set({ name: 'x', changeId })],
  ['describe', (changeId) => jj.describe({ changeId, message: 'x' })],
  ['duplicate', (id) => jj.duplicate({ changes: [id] })],
  ['edit', (changeId) => jj.edit({ changeId })],
  ['metaedit', (changeId) => jj.metaedit({ changeId, message: 'x' })],
  ['moveChange', (changeId) => jj.moveChange({ changeId, newParent: ids.one })],
  ['new', (id) => jj.new({ parents: [id] })],
  ['rebase', (newParent) => jj.rebase({ changeId: ids.three, newParent })],
  ['restore', (from) => jj.restore({ from })],
  ['revert', (changeId) => jj.revert({ changeId })],
  ['sign', (changeId) => jj.sign({ changeId })],
  ['simplifyParents', (revision) => jj.simplifyParents({ revision })],
  [
    'split',
    (changeId) => jj.split({ changeId, description1: 'x', description2: 'y' }).then(() => null),
  ],
  ['squash', (dest) => jj.squash({ source: ids.three, dest })],
  ['tag.create', (changeId) => jj.tag.create({ name: 'x', changeId })],
  ['tag.set', (changeId) => jj.tag.set({ name: 'x', changeId })],
  ['unabandon', (changeId) => jj.unabandon({ changeId })],
  // These only read.
  ['diff', (to) => jj.diff({ to })],
  ['file.annotate', (changeId) => jj.file.annotate({ path: 'two.txt', changeId })],
  ['file.search', (changeId) => jj.file.search({ pattern: 'two', changeId })],
  ['listFiles', (changeId) => jj.listFiles({ changeId })],
  ['read', (changeId) => jj.read({ path: 'two.txt', changeId })],
  ['show', (change) => jj.show({ change })],
];

describe.each(CALLS)('%s()', (name, call) => {
  it('takes a name for the change', async () => {
    // Never for the working copy, so that it is not what a name that is ignored would mean.
    const names = ['@-', 'a-b', 'v1', ids.two.slice(0, 12), `parents(${ids.three})`];
    for (const given of names) {
      const before = await state();
      const result = await call(given);
      const named = result?.changeId ?? result?.to ?? result?.duplicated?.[0].original;
      const isNew = ['backout', 'new', 'revert', 'rebase', 'squash'].includes(name);
      if (typeof named === 'string' && !isNew && name !== 'restore') expect(named).toBe(ids.two);
      if (name === 'new') expect(result.parents).toEqual([ids.two]);
      if (name.startsWith('tag.')) await jj.tag.delete({ name: 'x' });
      else if (['bookmark.set', 'bookmark.create'].includes(name)) {
        await jj.bookmark.delete({ name: 'x' });
      } else if ((await state()).operations > before.operations) {
        await jj.undo();
      }
    }
  });

  it.each(['no-such-name', 'none()', 'all()', 'f'.repeat(32)])(
    'throws for %s, and changes nothing',
    async (given) => {
      const before = await state();
      await expect(call(given)).rejects.toMatchObject({
        code: expect.stringMatching(
          /^(INVALID_CHANGE_ID|INVALID_REVSET|AMBIGUOUS_ID|CHANGE_NOT_FOUND)$/
        ),
      });
      expect(await state()).toEqual(before);
    }
  );
});

it('a tag wins over a bookmark with the same name, as in jj', async () => {
  await jj.bookmark.set({ name: 'same', changeId: ids.one });
  expect((await jj.show({ change: 'same' })).changeId).toBe(ids.one);
  await jj.tag.create({ name: 'same', changeId: ids.two });
  expect((await jj.show({ change: 'same' })).changeId).toBe(ids.two);
  expect((await jj.new({ parents: ['same'] })).parents).toEqual([ids.two]);
});

describe('in a revset', () => {
  const found = async (expression) =>
    (await jj.log({ revset: expression })).map(({ description }) => description).sort();

  it.each([
    ['a-b', ['two']],
    ['a-b-', ['one']],
    ['a-b+', ['three']],
    ['v1 | @', ['three', 'two']],
    ['first..v1', ['two']],
    ['..v1 & descendants(first)', ['one', 'two']],
    ['connected(first | @)', ['one', 'three', 'two']],
    ['a-b ~ v1', []],
  ])('%s', async (expression, expected) => {
    await jj.bookmark.set({ name: 'first', changeId: ids.one });
    const withSeed = expression.replace('descendants(first)', '(first | descendants(first))');
    expect(await found(withSeed)).toEqual(expected);
  });

  it('the beginning of an ID, when it is the only one', async () => {
    expect(await found(`${ids.two.slice(0, 12)}-`)).toEqual(['one']);
    const twice = `${ids.two.slice(0, 31)}${ids.two.endsWith('0') ? '1' : '0'}`;
    await jj.graph.addChange({ ...(await jj.graph.getChange(ids.two)), changeId: twice });
    const short = ids.two.slice(0, 31);
    for (const expression of [short, `${short}-`, `${short}..v1`, `v1..${short}`, `..${short}`]) {
      await expect(found(expression)).rejects.toMatchObject({ code: 'AMBIGUOUS_ID' });
    }
  });

  it('no other name', async () => {
    await expect(found('a-c')).rejects.toMatchObject({ code: 'INVALID_REVSET' });
  });
});

describe('both sides', () => {
  const files = async (id) => (await jj.graph.getChange(id)).fileSnapshot;

  it('restore({ to }) changes that change, and those above it', async () => {
    await jj.write({ path: 'late.txt', data: 'late' });
    const before = [await files(ids.one), await files(ids.two)];
    const result = await jj.restore({ from: '@', to: ids.one, paths: ['late.txt', 'three.txt'] });
    expect(result).toMatchObject({ to: ids.one, restoredPaths: ['late.txt', 'three.txt'] });
    for (const id of [ids.one, ids.two]) {
      expect(await files(id)).toMatchObject({ 'late.txt': 'late', 'three.txt': 'three\n' });
    }
    await jj.undo();
    expect([await files(ids.one), await files(ids.two)]).toEqual(before);
  });

  it('restore({ to }) with no file to restore does nothing', async () => {
    const before = await state();
    const result = await jj.restore({ from: ids.two, to: ids.one, paths: ['none'] });
    expect(result).toMatchObject({ to: ids.one, restoredPaths: [] });
    expect(await state()).toEqual(before);
  });

  it('restore({ to }) brings the change above to the disk', async () => {
    await jj.edit({ changeId: ids.one });
    await jj.write({ path: 'one.txt', data: 'new\n' });
    await jj.describe({ message: 'one' });
    await jj.edit({ changeId: ids.three });
    await jj.restore({ from: 'root()', to: ids.one }); // has no files, so nothing changes
    expect(await jj.read({ path: 'one.txt' })).toBe('new\n');
    await jj.new({ parents: ['root()'], message: 'other' });
    await jj.write({ path: 'one.txt', data: 'other\n' });
    const { changeId: other } = await jj.describe({ message: 'other' });
    await jj.edit({ changeId: ids.three });
    await jj.restore({ from: other, to: ids.one });
    expect(await jj.read({ path: 'one.txt' })).toBe('other\n');
    expect(await jj.read({ path: 'three.txt' })).toBe('three\n');
  });

  it('diff({ from }) reads the disk for the working copy', async () => {
    await jj.workingCopy.fs.promises.writeFile('/repo/late.txt', 'late');
    const { files: changed } = await jj.diff({ from: '@', to: '@-' });
    expect(changed).toContainEqual(
      expect.objectContaining({ path: 'late.txt', status: 'deleted' })
    );
  });

  it('diff({ from }) and diff({ to }) have what write() wrote', async () => {
    await jj.write({ path: 'late.txt', data: 'late' });
    const late = (status) => expect.objectContaining({ path: 'late.txt', status });
    expect((await jj.diff({ from: '@', to: '@-' })).files).toContainEqual(late('deleted'));
    expect((await jj.diff({ from: '@-', to: '@' })).files).toContainEqual(late('added'));
  });

  it('squash() of a change into itself does nothing', async () => {
    const before = await state();
    const same = { source: ids.two, dest: 'a-b' };
    expect(await jj.squash(same)).toMatchObject({ changeId: ids.two, description: 'two' });
    expect(await jj.squash({ into: '@' })).toMatchObject({ changeId: ids.three, conflicts: [] });
    expect(await state()).toEqual(before);
  });
});

it.each(['changeId', 'change', 'revision', 'target'])('tag.create() reads %s', async (key) => {
  expect(await jj.tag.create({ name: 'x', [key]: 'a-b' })).toMatchObject({ changeId: ids.two });
  expect(await jj.tag.list({ pattern: 'x' })).toMatchObject([{ changeId: ids.two }]);
});

it('the parent of parallelize() can be a name', async () => {
  const root = (await jj.revset.evaluate('root()'))[0];
  const result = await jj.parallelize({ changes: ['@-', '@'], parent: 'root()' });
  expect(result.parent).toBe(root);
});

it('@ reads what is on disk, as without a change', async () => {
  await jj.write({ path: 'late.txt', data: 'late' });
  expect(await jj.read({ path: 'late.txt', changeId: '@' })).toBe('late');
  expect(await jj.listFiles({ changeId: '@' })).toContain('late.txt');
  expect((await jj.diff({ to: '@' })).files.map((file) => file.path)).toContain('late.txt');
});
