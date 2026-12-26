/**
 * parallelize() must not put a change on itself or on a change above it, and a
 * repository that has such a change already must not stop a command from ending (#94).
 */

import { jest } from '@jest/globals';
import { createJJ } from '../../src/index.js';
import { MockFS } from '../fixtures/mock-fs.js';

let jj;
let base;
let a;
let b;
let c;
const parentsOf = async (id) => (await jj.graph.getChange(id)).parents;
const add = async (message, data) => {
  if (base) await jj.new();
  await jj.write({ path: 'f', data });
  await jj.describe({ message });
  return jj.workingCopy.getCurrentChangeId();
};

beforeEach(async () => {
  base = undefined;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jj = await createJJ({ fs: new MockFS(), dir: '/repo', backend: 'mock' });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  base = await add('base', '1\n2\n3\n');
  a = await add('a', '1a\n2\n3\n');
  b = await add('b', '1a\n2b\n3\n');
  c = await add('c', '1a\n2b\n3c\n');
});

afterEach(() => jest.restoreAllMocks());

test.each([
  ['one of the changes', () => ({ changes: [a, b], parent: a })],
  ['the highest of them', () => ({ changes: [a, b], parent: b })],
  ['a change above them', () => ({ changes: [a, b], parent: c })],
])('refuses %s as the parent, and changes nothing', async (_, args) => {
  const operations = (await jj.operations.list()).length;
  await expect(jj.parallelize(args())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect([await parentsOf(a), await parentsOf(b), await parentsOf(c)]).toEqual([[base], [a], [b]]);
  expect(await jj.operations.list()).toHaveLength(operations);
});

test.each([
  ['two', () => [a, b]],
  ['two, the other way round', () => [b, a]],
  ['three', () => [c, a, b]],
])('without a parent, changes on top of each other go onto the one below: %s', async (_, pick) => {
  expect((await jj.parallelize({ changes: pick() })).parent).toBe(base);
  for (const id of pick()) expect(await parentsOf(id)).toEqual([base]);
});

test('refuses when there is nothing below them', async () => {
  const [root] = await parentsOf(base);
  await expect(jj.parallelize({ changes: [root || base, a] })).rejects.toMatchObject({
    code: 'NO_COMMON_ANCESTOR',
  });
});

test.each([
  ['its own parent', () => [[a, a]]],
  ['below itself', () => [[a, b]]],
])('commands end when a change is %s already', async (_, links) => {
  for (const [id, parent] of links()) {
    await jj.graph.updateChange({ ...(await jj.graph.getChange(id)), parents: [parent] });
  }
  await jj.write({ path: 'f', data: 'x\n2b\n3x\n' });
  await jj.absorb();
  for (const run of [
    () => jj.log(),
    () => jj.squash({ source: b, dest: a }),
    () => jj.parallelize({ changes: [a, b] }),
    () => jj.rebase({ changeId: c, newParent: base }),
    () => jj.merge({ source: a }),
  ]) {
    await run().catch((error) => expect(error.code).toBeDefined());
  }
});
