/** Methods of one instance that are called at the same moment do not lose a change (#227). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-turns-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

/** @param {number} seed @returns {() => number} From 0 to 1 */
const randomFrom = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

/** An fs whose calls take a different time each, so that the methods get in between each other. */
const unsteady = (random) => {
  const promises = Object.create(fs.promises);
  for (const name of ['readFile', 'writeFile', 'rename', 'stat']) {
    promises[name] = async (...args) => {
      const wait = random();
      if (wait < 0.2) await new Promise((resolve) => setTimeout(resolve, wait * 25));
      return await fs.promises[name](...args);
    };
  }
  return { ...fs, promises };
};

const open = (options) => createJJ({ fs, dir, ...options });
const init = async (jj) => {
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  return jj;
};

it.each([1, 2, 3, 4, 5, 6])(
  'random methods at the same moment (seed %i)',
  async (seed) => {
    const random = randomFrom(seed);
    const withGit = seed % 2 === 0 && { git };
    const jj = await init(await open({ fs: unsteady(random), ...withGit }));
    const target = jj.workingCopy.getCurrentChangeId();
    const made = { changes: [], bookmarks: [], tags: [], files: [] };
    const kinds = [
      async (n) => {
        made.changes.push((await jj.new({ message: `change ${n}` })).changeId);
      },
      async (n) => {
        await jj.commit({ message: `commit ${n}` });
      },
      async (n) => {
        made.bookmarks.push(`b${n}`);
        await jj.bookmark.create({ name: `b${n}`, target });
      },
      async (n) => {
        made.tags.push(`t${n}`);
        await jj.tag.create({ name: `t${n}`, changeId: target });
      },
      async (n) => {
        made.files.push(`f${n}`);
        await jj.write({ path: `f${n}`, data: `${n}` });
      },
      () => jj.status(),
      () => jj.log({ revset: 'all()' }),
    ];
    const before = (await jj.log({ revset: 'all()' })).length;
    let commits = 0;
    for (let round = 0; round < 3; round++) {
      await Promise.all(
        Array.from({ length: 8 }, (_, i) => {
          const kind = Math.floor(random() * kinds.length);
          if (kind === 1) commits++;
          return kinds[kind](round * 8 + i);
        })
      );
    }

    const again = await open(withGit || {});
    const ids = (await again.log({ revset: 'all()' })).map((change) => change.changeId);
    expect(ids).toEqual(expect.arrayContaining(made.changes));
    expect(ids).toHaveLength(before + made.changes.length + commits);
    expect((await again.bookmark.list()).map(({ name }) => name).sort()).toEqual(
      made.bookmarks.sort()
    );
    expect((await again.tag.list()).map(({ name }) => name).sort()).toEqual(made.tags.sort());
    expect(await again.listFiles()).toEqual(expect.arrayContaining(made.files));
    const operations = await again.operations.list();
    const news = operations.filter(({ description }) => /^new change/.test(description));
    expect(news).toHaveLength(made.changes.length);
    // Each on top of the one before
    const inOrder = operations.at(0).parents.length === 0 ? operations : [...operations].reverse();
    for (let i = 1; i < inOrder.length; i++)
      expect(inOrder[i].parents).toEqual([inOrder[i - 1].id]);
  },
  60000
);

it('undo() of methods that ran at the same moment takes back one after the other', async () => {
  const jj = await init(await open({ fs: unsteady(randomFrom(7)) }));
  const target = jj.workingCopy.getCurrentChangeId();
  const names = ['a', 'b', 'c', 'd'];
  await Promise.all(names.map((name) => jj.bookmark.create({ name, target })));
  for (let left = names.length - 1; left >= 0; left--) {
    await jj.undo();
    const found = (await jj.bookmark.list()).map(({ name }) => name).sort();
    expect(found).toEqual(names.slice(0, left));
  }
});

it('a listener can call a method, and does not wait for its own turn', async () => {
  const jj = await init(await open({ lockTimeout: 2000 }));
  const calls = [];
  jj.addEventListener('change:created', () => {
    if (calls.length < 2) calls.push(jj.new({ message: `from the listener ${calls.length}` }));
  });
  await jj.new({ message: 'first' });
  await Promise.all(calls);
  while (calls.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
  await Promise.all(calls);
  expect(await jj.log({ revset: 'all()' })).toHaveLength(4);
});

it('a merge driver can call methods, also one that changes something', async () => {
  const jj = await init(await open({ lockTimeout: 3000 }));
  const base = jj.workingCopy.getCurrentChangeId();
  await jj.write({ path: 'a.txt', data: 'base' });
  await jj.write({ path: 'other.txt', data: 'other' });
  await jj.describe({ message: 'base' });
  const side = await jj.new({ message: 'side' });
  await jj.write({ path: 'a.txt', data: 'side' });
  await jj.edit({ changeId: base });
  await jj.new({ message: 'main' });
  await jj.write({ path: 'a.txt', data: 'main' });
  const seen = [];
  jj.mergeDrivers.register({
    '*.txt': async () => {
      seen.push(await jj.read({ path: 'other.txt' }));
      await jj.bookmark.set({ name: 'from-the-driver', target: base });
      return { content: 'merged', hasConflict: false };
    },
  });
  const merged = await jj.merge({ source: side.changeId });
  expect(merged.conflicts).toEqual([]);
  expect(new Set(seen)).toEqual(new Set(['other']));
  expect(await jj.read({ path: 'a.txt' })).toBe('merged');
  expect((await jj.bookmark.list()).map(({ name }) => name)).toContain('from-the-driver');
}, 30000);

it('a stream waits for the methods before it, and those after it wait for it', async () => {
  for (const followHead of [false, true]) {
    dir = fs.mkdtempSync(path.join(dir, 'sub-'));
    const jj = await init(await open({ followHead, git, lockTimeout: 3000 }));
    const [, stream] = await Promise.all([
      jj.new({ message: 'a' }),
      jj.writeStream({ path: 'big.txt' }),
      jj.new({ message: 'b' }),
    ]);
    await new Promise((resolve) => stream.end('text', resolve));
    const { added, modified } = await jj.status();
    expect([...added, ...modified]).toContain('big.txt'); // which of them depends on `b`
    expect(await jj.read({ path: 'big.txt' })).toBe('text');
    expect(await jj.log({ revset: 'all()' })).toHaveLength(3);
  }
}, 30000);

it('the names of the methods stay, and branch is bookmark', async () => {
  const jj = await init(await open());
  expect(jj.branch).toBe(jj.bookmark);
  const { log, bookmark } = jj;
  expect(await log()).toHaveLength(1);
  await jj.background.start();
  expect(jj.backgroundOps).toBeTruthy();
  await jj.background.stop();
  await bookmark.create({ name: 'x' });
  expect(await jj.branch.list()).toHaveLength(1);
});
