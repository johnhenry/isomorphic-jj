/** operations.at().log() answers as log() did then (issue #231). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let dir;
let jj;

const start = async () => {
  const made = await createJJ({ fs, dir, git, http: {} });
  await made.git.init({ userName: 'T', userEmail: 't@example.com' });
  return made;
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-past-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const REVSETS = [
  ...['all()', '@', '@-', 'main', 'v1', 'heads(all())', 'empty()', 'mine()', 'bookmarks()'],
  ...['description("two")', 'file("b.txt")', 'main..@', 'none()', 'tags()', 'root()::@'],
];
const ask = async (from) => {
  const answers = {};
  for (const revset of REVSETS) {
    answers[revset] = await from.log({ revset }).catch((error) => error.code);
  }
  return structuredClone({
    ...answers,
    plain: await from.log(),
    page: await from.log({ offset: 1, limit: 2 }),
    count: await from.log({ count: true }),
  });
};
const lastOperation = async (from) => (await from.operations.list())[0].id;

it('gives what log() gave after each operation', async () => {
  jj = await start();
  const seen = [];
  const after = async (method) => {
    await method();
    seen.push([await lastOperation(jj), await ask(jj)]);
  };
  await jj.write({ path: 'a.txt', data: 'one\n' });
  await after(() => jj.describe({ message: 'one' }));
  const one = jj.workingCopy.getCurrentChangeId();
  await after(() => jj.bookmark.create({ name: 'main', changeId: one }));
  await after(() => jj.new({ message: 'two' }));
  const two = jj.workingCopy.getCurrentChangeId();
  await jj.write({ path: 'b.txt', data: 'b\n' });
  await after(() => jj.describe({ message: 'two, with b' }));
  await after(() => jj.bookmark.move({ name: 'main', to: two }));
  await after(() => jj.tag.create({ name: 'v1', changeId: one }));
  await after(() => jj.new({ message: 'three' }));
  await jj.write({ path: 'c.txt', data: 'c\n' });
  await after(() => jj.describe({ message: 'three' }));
  await after(() => jj.squash());
  await after(() => jj.undo());
  await after(() => jj.edit({ changeId: one }));
  await after(() => jj.new({ message: 'beside' }));
  await after(() => jj.abandon({ changeId: two }));
  await after(() => jj.tag.delete({ name: 'v1' }));
  await after(() => jj.operations.restore({ operation: seen[3][0] }));
  await after(() => jj.new({ message: 'last' }));
  expect(new Set(seen.map(([id]) => id)).size).toBe(seen.length);

  const now = await ask(jj);
  for (const [operation, answers] of seen) {
    expect(await ask(await jj.operations.at({ operation }))).toEqual(answers);
  }
  expect(await ask(jj)).toEqual(now); // looking back changes nothing
  expect(await lastOperation(jj)).toBe(seen.at(-1)[0]);
}, 120000);

it('has the commits that came with git.init(), and keeps its answer when work goes on', async () => {
  const author = { name: 'T', email: 't@example.com' };
  await git.init({ fs, dir, defaultBranch: 'main' });
  for (const message of ['first', 'second']) {
    fs.writeFileSync(path.join(dir, 'f'), message);
    await git.add({ fs, dir, filepath: 'f' });
    await git.commit({ fs, dir, message, author });
  }
  jj = await start();
  const before = structuredClone(await jj.log());
  expect(before.length).toBeGreaterThan(1);
  const past = await jj.operations.at({ operation: await lastOperation(jj) });
  await jj.new({ message: 'later' });
  expect(await past.log()).toEqual(before);
});

it('does not show what an abandoned operation made before it was there', async () => {
  jj = await start();
  const made = {};
  for (const name of ['one', 'two', 'three', 'four']) {
    await jj.new({ message: name });
    made[name] = await lastOperation(jj);
  }
  await jj.operations.abandon({ operation: made.three });
  const at = async (operation) => {
    const past = await jj.operations.at({ operation });
    return (await past.log()).map((change) => change.description).filter((text) => text in made);
  };
  expect(await at(made.one)).toEqual(['one']);
  expect(await at(made.two)).toEqual(['two', 'one']);
  expect(await at(made.four)).toEqual(['four', 'three', 'two', 'one']);
}, 30000);

it('gives records of its own, and refuses a wrong revset', async () => {
  jj = await start();
  await jj.describe({ message: 'one' });
  const past = await jj.operations.at({ operation: await lastOperation(jj) });
  await jj.describe({ message: 'two' });
  const [change] = await past.log({ revset: '@' });
  expect(change.description).toBe('one');
  change.description = 'x';
  expect((await past.log({ revset: '@' }))[0].description).toBe('one');
  await expect(past.log({ revset: '((' })).rejects.toMatchObject({ code: 'INVALID_REVSET' });
});
