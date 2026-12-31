/** Ranges, quoted names and negation in revsets (issue #165). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
const names = new Map();

// root - a - main - b (@)
//         \- side
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-ranges-'));
  jj = await createJJ({ fs, dir });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  const make = async (name, parent) => {
    if (parent) await jj.new({ parents: [[...names].find(([, value]) => value === parent)[0]] });
    await jj.write({ path: name, data: name });
    names.set((await jj.describe({ message: name })).changeId, name);
  };
  await make('root');
  await make('a', 'root');
  await make('side', 'a');
  await make('main', 'a');
  await make('b', 'main');
  for (const [target, name] of names) {
    if (name !== 'b') await jj.bookmark.create({ name, target });
  }
  const side = [...names].find(([, name]) => name === 'side')[0];
  await jj.bookmark.create({ name: 'my&(name)', target: side });
  await jj.bookmark.create({ name: '1.2', target: side });
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const found = async (revset) =>
  (await jj.revset.evaluate(revset)).map((id) => names.get(id)).sort();

// What jj 0.48.0 gives for the same graph, without its root commit.
it.each([
  ['main..@', ['b']],
  ['@..main', []],
  ['side..@', ['b', 'main']],
  ['a..(main | side)', ['main', 'side']],
  ['main-..main', ['main']],
  ['..main-', ['a', 'root']],
  ['..@--', ['a', 'root']],
  ['main..', ['b', 'side']],
  ['main-..', ['b', 'main', 'side']],
  ['..', ['a', 'b', 'main', 'root', 'side']],
  ['main::', ['b', 'main']],
  ['main+::', ['b']],
  ['::main', ['a', 'main', 'root']],
  ['a::@', ['a', 'b', 'main']],
  ['side::@', []],
  ['root::main-', ['a', 'root']],
  ['::', ['a', 'b', 'main', 'root', 'side']],
  [':: & ~::main', ['b', 'side']],
  ['main :: @', ['b', 'main']],
  ['"main"', ['main']],
  ["'main'-", ['a']],
  ['"my&(name)"', ['side']],
  ['"my&(name)"-::@', ['a', 'b', 'main']],
  ['main..@ | side', ['b', 'side']],
  ['~main::', ['a', 'root', 'side']],
  ['~~main', ['main']],
  ['heads(a::)', ['b', 'side']],
  ['ancestors("my&(name)")', ['a', 'root', 'side']],
  ['1.2', ['side']],
  ['1.2-..1.2', ['side']],
])('%s', async (revset, expected) => {
  expect(await found(revset)).toEqual(expected);
});

it.each(['main..@..', 'a::main::b', '"main', 'no-such-name..@', '@::no-such-name', '&main', '~'])(
  '%s is refused',
  async (revset) => {
    await expect(jj.revset.evaluate(revset)).rejects.toMatchObject({ code: 'INVALID_REVSET' });
  }
);

it('a range as the change of a method', async () => {
  const log = await jj.log({ revset: 'main..@' });
  expect(log.map((change) => change.description)).toEqual(['b']);
});
