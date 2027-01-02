/** A name that a method does not know must not make it act on the working copy (issue #80, PR #75). */

import { createJJ } from '../../src/index.js';
import { MockFS } from '../fixtures/mock-fs.js';

let jj;
let one;

beforeEach(async () => {
  jj = await createJJ({ fs: new MockFS(), dir: '/repo' });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'f', data: 'one' });
  one = (await jj.describe({ message: 'one' })).changeId;
  await jj.new({ message: 'two' });
  await jj.write({ path: 'f', data: 'two' });
  await jj.describe({ message: 'two' });
  await jj.bookmark.set({ name: 'main', changeId: one });
  await jj.tag.create({ name: 'v1', changeId: one });
});

const state = async () => ({
  changes: (await jj.log()).map(({ changeId, commitId, description, parents }) => [
    changeId,
    commitId,
    description,
    parents,
  ]),
  at: jj.workingCopy.getCurrentChangeId(),
  file: await jj.read({ path: 'f' }),
  bookmarks: await jj.bookmark.list(),
  tags: await jj.tag.list(),
  operations: (await jj.operations.list()).length,
});

it.each([
  ['abandon', { id: 'one' }],
  ['abandon', { changeID: 'one', restoreDescendants: true }],
  ['absorb', { from: 'one' }],
  ['amend', { id: 'one', message: 'x' }],
  ['bookmark.advance', { name: 'main', id: 'one' }],
  ['bookmark.create', { name: 'x', id: 'one' }],
  ['bookmark.delete', { bookmark: 'main' }],
  ['commit', { changeId: 'one', message: 'x' }],
  ['commit', { message: 'x', paths: undefined }],
  ['describe', { id: 'one', message: 'x' }],
  ['edit', { id: 'one' }],
  ['metaedit', { id: 'one', message: 'x' }],
  ['new', { id: 'one' }],
  ['new', { parent: 'one' }],
  ['new', { before: 'one', message: 'x' }],
  ['redo', { steps: 2 }],
  ['restore', { id: 'one' }],
  ['restore', { from: 'one', into: 'one' }],
  ['sign', { id: 'one' }],
  ['squash', { id: 'one' }],
  ['squash', { source: '@', target: 'one' }],
  ['tag.create', { name: 'x', id: 'one' }],
  ['tag.delete', { tag: 'v1' }],
  ['tag.set', { name: 'v1', id: 'one' }],
  ['undo', { count: 2 }],
  ['undo', { steps: 2 }],
  ['undo', 2],
  ['unsign', { id: 'one' }],
])('%s(%j) throws and changes nothing', async (name, given) => {
  const args =
    Object(given) === given
      ? Object.fromEntries(Object.entries(given).map(([k, v]) => [k, v === 'one' ? one : v]))
      : given;
  const before = await state();
  const [key, space] = name.split('.').reverse();
  const holder = space ? jj[space] : jj;
  await expect(holder[key](args)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(await state()).toEqual(before);
});

it('names the word, and what the method takes', async () => {
  await expect(jj.abandon({ id: one })).rejects.toThrow(
    'abandon() does not know "id". It takes changeId, change, revision, restoreDescendants, retainBookmarks'
  );
  await expect(jj.amend({ msg: 'x' })).rejects.toThrow('amend() does not know "msg"');
  await expect(jj.undo({ steps: 2 })).rejects.toThrow('undo() does not know "steps"');
});

it('other names do no harm when every change is named', async () => {
  await jj.abandon({ changeId: one, note: 'x' });
  expect((await jj.graph.getChange(one)).abandoned).toBe(true);
});

it.each([
  ['from', 'into'],
  ['from', 'to'],
  ['source', 'dest'],
])('squash({ %s, %s }) takes from the change named', async (from, into) => {
  const middle = jj.workingCopy.getCurrentChangeId();
  await jj.new({ message: 'three' });
  await jj.squash({ [from]: middle, [into]: one, message: 'both' });
  expect((await jj.graph.getChange(middle)).abandoned).toBe(true);
  expect(await jj.graph.getChange(one)).toMatchObject({
    description: 'both',
    fileSnapshot: { f: 'two' },
  });
});

it('squash() of a change into itself still sets the message', async () => {
  const result = await jj.squash({ into: '@', message: 'new' });
  expect(result).toMatchObject({ description: 'new', conflicts: [], fileSnapshot: { f: 'two' } });
  expect((await jj.log()).map(({ description }) => description)).toContain('new');
  await jj.undo();
  expect((await jj.log()).map(({ description }) => description)).toContain('two');
});

it('describe({ change }) and amend({ change }) take the change named', async () => {
  await jj.describe({ change: one, message: 'new' });
  expect((await jj.graph.getChange(one)).description).toBe('new');
  await jj.amend({ change: one, message: 'newer' });
  expect((await jj.log()).map(({ description }) => description)).toEqual(
    expect.arrayContaining(['newer', 'two'])
  );
});

it('undo() and redo() take nothing, or an empty object', async () => {
  await jj.undo({});
  await jj.redo({});
  expect(await jj.tag.list()).toHaveLength(1);
});
