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
      () => jj.template.files('@'),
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
    expect(await jj.listFiles()).toContain('big.txt');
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

/** An fs that takes some time for each call, and what it was called with. */
const slow = (ms) => {
  const calls = [];
  const promises = Object.create(fs.promises);
  for (const name of ['readFile', 'writeFile', 'rename', 'stat', 'readdir']) {
    promises[name] = async (...args) => {
      calls.push([name, String(args[0]).replaceAll('\\', '/')]);
      await new Promise((resolve) => setTimeout(resolve, ms));
      return await fs.promises[name](...args);
    };
  }
  return { calls, fs: { ...fs, promises } };
};

it('one that works for longer than lockTimeout does not make the others fail', async () => {
  const jj = await init(await open({ fs: slow(20).fs, lockTimeout: 400 }));
  const start = Date.now();
  await jj.new({ message: 'alone' });
  // Otherwise this test shows nothing.
  expect(Date.now() - start).toBeGreaterThan(500);
  await Promise.all(['a', 'b', 'c'].map((message) => jj.new({ message })));
  expect(await jj.log({ revset: 'all()' })).toHaveLength(5);
}, 60000);

it('those that wait for their turn share one lock', async () => {
  const { calls, fs: fsOf } = slow(0);
  const jj = await init(await open({ fs: fsOf }));
  calls.length = 0;
  const target = jj.workingCopy.getCurrentChangeId();
  await Promise.all([
    ...['a', 'b', 'c'].map((name) => jj.bookmark.create({ name, target })),
    ...[jj.log(), jj.status(), jj.new({ message: 'n' })],
  ]);
  const locks = calls.filter(
    ([name, file]) => name === 'writeFile' && file.includes('/repo/lock/')
  );
  expect(new Set(locks.map(([, file]) => file)).size).toBe(1);
});

/** What does not wait for its turn as a whole, and why. */
const WITHOUT_TURN = {
  ...{ 'git.clone': 'network', 'git.fetch': 'network', 'git.push': 'network' },
  ...{ 'remote.fetch': 'network', 'remote.push': 'network' },
  ...{ readStream: 'takes a turn at its start', writeStream: 'and at its end' },
  ...{ addEventListener: 'events only', removeEventListener: 'too', dispatchEvent: 'too' },
  ...{ 'template.join': 'works on its arguments', 'template.format_path': 'too' },
};
/** Objects that are not looked into. */
const PARTS = [
  // Not covered by semver, see types.d.ts
  ...['storage', 'graph', 'workingCopy', 'oplog', 'bookmarks', 'revset', 'tags', 'conflictModel'],
  ...['workspaces', 'userConfig', 'mergeDrivers', 'backgroundOps', 'backend'],
  'background', // calls the methods as the user does
  'branch', // the same as `bookmark`
];

it.each([
  ['with Git', { git }],
  ['without Git', {}],
  ['with followHead', { git, followHead: true }],
])(
  'every method waits for its turn, or is named here (%s)',
  async (_, options) => {
    let open_;
    let stop;
    let gate = Promise.resolve();
    const promises = Object.create(fs.promises);
    for (const name of Object.keys(fs.promises)) {
      if (typeof fs.promises[name] !== 'function') continue;
      promises[name] = async (...args) => {
        // It has the lock when it reads the graph.
        if (name === 'readFile' && /graph\.json$/.test(args[0])) stop?.();
        await gate;
        return await fs.promises[name](...args);
      };
    }
    const jj = await init(await open({ fs: { ...fs, promises }, ...options, lockTimeout: 300 }));

    const found = {};
    const look = (holder, space) => {
      for (const [name, value] of Object.entries(holder)) {
        // With `_`: helpers of the library, not for the user
        if (space === '' && (PARTS.includes(name) || name.startsWith('_'))) continue;
        if (typeof value === 'function') found[space + name] = value.bind(holder);
        else if (Object.getPrototypeOf(Object(value)).constructor.name === 'Object') {
          look(value, `${space}${name}.`);
        } else throw new Error(`What is ${space}${name}?`);
      }
    };
    look(jj, '');
    expect(Object.keys(found).length).toBeGreaterThan(100);
    expect(Object.keys(found)).toEqual(expect.arrayContaining(Object.keys(WITHOUT_TURN)));

    // One is at work, and cannot go on.
    const stopped = new Promise((resolve) => {
      stop = () => {
        stop = null;
        gate = new Promise((done) => (open_ = done));
        resolve();
      };
    });
    const working = jj.new({ message: 'slow' });
    await stopped;
    const others = Object.entries(found).filter(([name]) => !(name in WITHOUT_TURN));
    const answers = await Promise.all(
      others.map(async ([name, method]) => {
        const nothing = new Promise((resolve) => setTimeout(resolve, 5000, 'no answer'));
        const answer = (async () => method())().then(
          () => 'did not wait',
          (error) => (/of this instance/.test(error.message) ? 'waited' : error.message)
        );
        return [name, await Promise.race([answer, nothing])];
      })
    );
    open_();
    await working;
    expect(answers.filter(([, answer]) => answer !== 'waited')).toEqual([]);
    expect(await jj.log({ revset: 'all()' })).toHaveLength(2);
  },
  30000
);
