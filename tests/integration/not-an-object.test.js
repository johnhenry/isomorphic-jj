/** A command must not take something else for "no options" and work on another change (#72). */

import { jest } from '@jest/globals';
import { createJJ } from '../../src/index.js';
import { MockFS } from '../fixtures/mock-fs.js';

let jj;
let a;
let operations;

beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jj = await createJJ({ fs: new MockFS(), dir: '/repo', backend: 'mock' });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'a', data: 'a' });
  await jj.describe({ message: 'a' });
  a = jj.workingCopy.getCurrentChangeId();
  await jj.new({ message: 'c' });
  operations = (await jj.operations.list()).length;
});
afterEach(() => jest.restoreAllMocks());

describe.each([
  'abandon',
  'absorb',
  'amend',
  'commit',
  'describe',
  'diff',
  'duplicate',
  'conflicts.list',
  'file.list',
  'git.export',
  'listFiles',
  'log',
  'new',
  'next',
  'obslog',
  'operations.list',
  'prev',
  'restore',
  'sign',
  'squash',
  'unsign',
])('%s()', (name) => {
  const call = (arg) => {
    const [method, space] = name.split('.').reverse();
    return (space ? jj[space] : jj)[method](arg);
  };

  test.each([
    ['a string', () => a],
    ['an array', () => [a]],
    ['a number', () => 1],
    ['null', () => null],
  ])('refuses %s, and says what it takes', async (_, arg) => {
    await expect(call(arg())).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining(`${name}() takes an object`),
    });
    expect(await jj.operations.list()).toHaveLength(operations);
  });
});

test.each([[false], ['']])('%j is the same as nothing', async (nothing) => {
  expect(await jj.log(nothing)).toHaveLength((await jj.log()).length);
  await jj.describe(nothing);
  await jj.abandon(nothing);
  expect((await jj.graph.getChange(a)).abandoned).toBeFalsy();
});

test('an object, or nothing, is what they take', async () => {
  await jj.describe({ message: 'c2' });
  expect(await jj.log()).toHaveLength((await jj.log({})).length);
  await jj.abandon({ changeId: a });
  expect((await jj.graph.getChange(a)).abandoned).toBe(true);
  await jj.abandon();
});
