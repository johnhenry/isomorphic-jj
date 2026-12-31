/**
 * new({ insertAfter, insertBefore }): no loops, and the files of what comes above
 * (issues #109 and #169). The parents are those that jj 0.48.0 gives.
 */

import { createJJ } from '../../src/index.js';
import { MockFS } from '../fixtures/mock-fs.js';

let jj;

beforeEach(async () => {
  jj = await createJJ({ fs: new MockFS(), dir: '/repo' });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
});

const at = () => jj.workingCopy.getCurrentChangeId();
const change = (id) => jj.graph.getChange(id);
const names = async (id) =>
  Object.keys((await change(id)).fileSnapshot)
    .filter((name) => name !== '.gitignore')
    .sort();

/** A new change with one file of its own, which has the name of the change. */
const add = async (name, parents) => {
  const { changeId } = await jj.new({ message: name, ...(parents && { parents }) });
  await jj.write({ path: name, data: `${name}\n` });
  await jj.describe({ message: name });
  return changeId;
};

const state = async () => ({
  changes: (await jj.log()).map(({ changeId, parents }) => [changeId, parents]),
  at: at(),
  operations: (await jj.operations.list()).length,
});

it('refuses a loop, and changes nothing', async () => {
  const a = await add('a');
  const b = await add('b');
  const c = await add('c');
  const before = await state();
  for (const [insertAfter, insertBefore] of [
    [c, a],
    [c, b],
    [b, b],
  ]) {
    await expect(jj.new({ insertAfter, insertBefore })).rejects.toMatchObject({
      code: 'INVALID_OPERATION',
    });
  }
  expect(await state()).toEqual(before);
});

it('throws CHANGE_NOT_FOUND for an unknown insertBefore next to insertAfter', async () => {
  const a = await add('a');
  const before = await state();
  await expect(jj.new({ insertAfter: a, insertBefore: 'f'.repeat(32) })).rejects.toMatchObject({
    code: 'CHANGE_NOT_FOUND',
  });
  expect(await state()).toEqual(before);
});

it('between a change and its child', async () => {
  const a = await add('a');
  const b = await add('b');
  const { changeId } = await jj.new({ insertAfter: a, insertBefore: b });
  expect((await change(changeId)).parents).toEqual([a]);
  expect((await change(b)).parents).toEqual([changeId]);
  expect(await names(changeId)).toEqual(['a']);
  expect(await names(b)).toEqual(['a', 'b']);
});

it('keeps the parent of the target that it does not replace, and brings the files up', async () => {
  const root = at();
  const p = await add('p');
  const x = await add('x');
  const above = await add('above');
  const y = await add('y', [root]);
  const { changeId } = await jj.new({ insertAfter: y, insertBefore: x });
  expect((await change(changeId)).parents).toEqual([y]);
  expect((await change(x)).parents).toEqual([p, changeId]);
  expect(await names(x)).toEqual(['p', 'x', 'y']);
  expect(await names(above)).toEqual(['above', 'p', 'x', 'y']);

  await jj.undo();
  expect((await change(x)).parents).toEqual([p]);
  expect(await names(x)).toEqual(['p', 'x']);
  expect(await names(above)).toEqual(['above', 'p', 'x']);
});

it('replaces one parent of a merge', async () => {
  const root = at();
  const one = await add('one', [root]);
  const two = await add('two', [root]);
  const merge = await add('merge', [one, two]);
  const { changeId } = await jj.new({ insertAfter: one, insertBefore: merge });
  expect((await change(merge)).parents).toEqual([changeId, two]);
  expect(await names(merge)).toEqual(['merge', 'one', 'two']);
});

it('reports a conflict that the new parent brings', async () => {
  const root = at();
  await add('p');
  const x = await add('x');
  await jj.write({ path: 'f', data: 'from x\n' });
  await jj.describe({ message: 'x' });
  const y = await add('y', [root]);
  await jj.write({ path: 'f', data: 'from y\n' });
  await jj.describe({ message: 'y' });
  const { conflicts } = await jj.new({ insertAfter: y, insertBefore: x });
  expect(conflicts.map(({ path, changes }) => [path, changes])).toEqual([['f', [x]]]);
  expect((await change(x)).fileSnapshot.f).toContain('<<<<<<<');
});
