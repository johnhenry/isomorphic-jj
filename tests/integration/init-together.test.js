/** Two processes, or two instances, run init() at the same moment (#226). */

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { jest } from '@jest/globals';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const INDEX = pathToFileURL(path.resolve('src/index.js')).href;
const user = { userName: 'T', userEmail: 't@example.com' };
let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-both-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

const locks = () => fs.readdirSync(path.join(dir, '.jj/repo/lock'));

describe.each([
  ['with Git', { git }],
  ['without Git', {}],
])('%s', (_, options) => {
  const open = (given) => createJJ({ fs, dir, ...options, ...given });
  /** As the README has it. @returns {Promise<boolean>} Whether this one made the repository */
  const init = (jj) =>
    jj.init(user).then(
      () => true,
      (error) => {
        if (error.code !== 'ALREADY_INITIALIZED') throw error;
        return false;
      }
    );

  it('a slow init() does not write over a commit of another one', async () => {
    let isWaiting = false;
    let goOn;
    const slow = {
      ...fs,
      promises: Object.assign(Object.create(fs.promises), {
        rename: async (from, to) => {
          if (!isWaiting && to.endsWith('graph.json')) {
            isWaiting = true;
            await new Promise((resolve) => (goOn = resolve));
          }
          return await fs.promises.rename(from, to);
        },
      }),
    };
    const first = init(await open({ fs: slow }));
    while (!goOn) await new Promise((resolve) => setTimeout(resolve, 5));
    const second = (async () => {
      const jj = await open();
      const isMine = await init(jj);
      await jj.write({ path: 'f', data: 'text' });
      const { changeId } = await jj.commit({ message: 'of the second' });
      return { isMine, changeId };
    })();
    // Longer than the second one takes when it does not wait.
    await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 2000))]);
    goOn();
    expect(await first).toBe(true);
    const { isMine, changeId } = await second;
    expect(isMine).toBe(false);
    const jj = await open();
    const found = await jj.log({ revset: 'all()' });
    expect(found.map((change) => change.changeId)).toContain(changeId);
    expect(await jj.read({ path: 'f' })).toBe('text');
    expect(locks()).toEqual([]);
  }, 30000);

  it('several processes: one makes the repository, and nothing is lost', async () => {
    const code = `
      import fs from 'fs';
      import git from 'isomorphic-git';
      import { createJJ } from ${JSON.stringify(INDEX)};
      const [dir, name] = process.argv.slice(1);
      const jj = await createJJ({ fs, dir, ...(${Boolean(options.git)} && { git }) });
      const made = await jj.init(${JSON.stringify(user)}).then(() => 1, (error) => {
        if (error.code !== 'ALREADY_INITIALIZED') throw error;
        return 0;
      });
      await jj.new({ message: name });
      process.stdout.write(String(made));`;
    const names = ['a', 'b', 'c', 'd'];
    const results = await Promise.all(
      names.map(
        (name) =>
          new Promise((resolve) => {
            const child = spawn(process.execPath, ['--input-type=module', '-e', code, dir, name]);
            let output = '';
            for (const stream of [child.stdout, child.stderr]) {
              stream.on('data', (data) => (output += data));
            }
            child.on('close', () => resolve(output));
          })
      )
    );
    expect(results.sort()).toEqual(['0', '0', '0', '1']);
    const jj = await open();
    const found = (await jj.log({ revset: 'all()' })).map((change) => change.description);
    expect(found).toEqual(expect.arrayContaining(names));
    expect(found).toHaveLength(5);
    const operations = await jj.operations.list();
    expect(operations.filter(({ description }) => /^initialize/.test(description))).toHaveLength(1);
    expect(locks()).toEqual([]);
  }, 60000);
});

it('an init() that is refused changes nothing', async () => {
  const jj = await createJJ({ fs, dir });
  await jj.init(user);
  const before = fs.readdirSync(path.join(dir, '.jj'), { recursive: true }).sort();
  await expect(jj.init(user)).rejects.toMatchObject({ code: 'ALREADY_INITIALIZED' });
  expect(fs.readdirSync(path.join(dir, '.jj'), { recursive: true }).sort()).toEqual(before);
});

it('init() can run again after one that failed halfway', async () => {
  let isFull = true;
  const promises = Object.assign(Object.create(fs.promises), {
    rename: async (from, to) => {
      if (isFull && to.endsWith('oplog.jsonl')) {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      return await fs.promises.rename(from, to);
    },
  });
  const jj = await createJJ({ fs: { ...fs, promises }, dir });
  await expect(jj.init(user)).rejects.toMatchObject({ code: 'STORAGE_WRITE_FAILED' });
  expect(locks()).toEqual([]);
  isFull = false;
  await jj.init(user);
  expect(await jj.log()).toHaveLength(1);
});

/** An fs that does nothing any more after so many writes, as when the process is killed. */
const stopping = (writes) => {
  let left = writes;
  let count = 0;
  const promises = Object.create(fs.promises);
  for (const name of Object.keys(fs.promises)) {
    if (typeof fs.promises[name] !== 'function') continue;
    const isWriting = /^(writeFile|appendFile|rename|mkdir|unlink|rm|rmdir)$/.test(name);
    promises[name] = async (...args) => {
      if (left <= 0) throw Object.assign(new Error('EROFS: stopped'), { code: 'EROFS' });
      if (isWriting) {
        left--;
        count++;
      }
      return await fs.promises[name](...args);
    };
  }
  return { fs: { ...fs, promises }, isStopped: () => left <= 0, count: () => count };
};

it.each([
  ['with Git', { git }],
  ['without Git', {}],
])(
  'init() starts over wherever an earlier one was killed (%s)',
  async (_, options) => {
    // isomorphic-git says that it was stopped
    const said = jest.spyOn(console, 'log').mockImplementation(() => {});
    let started = 0;
    /** @returns {Promise<boolean>} Whether init() was stopped after so many writes */
    const stopAt = async (writes) => {
      const place = path.join(dir, `${writes}`);
      fs.mkdirSync(place);
      const stopper = stopping(writes);
      await createJJ({ fs: stopper.fs, dir: place, ...options })
        .then((jj) => jj.init(user))
        .catch(() => {});
      const isStopped = stopper.isStopped();
      // The process of this lock is this one, so it would count as alive for a while.
      fs.rmSync(path.join(place, '.jj/repo/lock'), { recursive: true, force: true });

      const jj = await createJJ({ fs, dir: place, ...options });
      await jj.init(user).then(
        () => started++,
        (error) => expect(error).toMatchObject({ code: 'ALREADY_INITIALIZED' })
      );
      const operations = await jj.operations.list();
      const names = operations.map(({ description }) => description);
      expect([writes, names]).toEqual([writes, [expect.stringMatching(/^initialize/)]]);
      expect(fs.existsSync(path.join(place, '.jj/repo/init.json'))).toBe(false);
      // With Git, the commit that the earlier one made can be there too.
      const before = await jj.log();
      expect(before.length).toBeLessThanOrEqual(options.git ? 2 : 1);
      await jj.new({ message: 'next' });
      await jj.undo();
      expect(await jj.log()).toHaveLength(before.length);
      return isStopped;
    };
    // The first writes are those of Git and the directories, so start before the graph.
    const whole = stopping(Infinity);
    fs.mkdirSync(path.join(dir, 'whole'));
    await (await createJJ({ fs: whole.fs, dir: path.join(dir, 'whole'), ...options })).init(user);
    const first = Math.max(0, whole.count() - 45);
    for (let from = first, isStopped = true; isStopped; from += 10) {
      const all = Array.from({ length: 10 }, (_, i) => stopAt(from + i));
      isStopped = (await Promise.all(all)).every(Boolean);
    }
    expect(started).toBeGreaterThan(10); // it did stop halfway
    said.mockRestore();
  },
  120000
);

it('init() keeps what config.set() wrote after one that was stopped', async () => {
  const promises = Object.assign(Object.create(fs.promises), {
    rename: async (from, to) => {
      if (to.endsWith('graph.json')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      return await fs.promises.rename(from, to);
    },
  });
  const stopped = await createJJ({ fs: { ...fs, promises }, dir });
  await expect(stopped.init(user)).rejects.toMatchObject({ code: 'STORAGE_WRITE_FAILED' });
  await (await createJJ({ fs, dir })).config.set({ name: 'ui.color', value: 'never' });
  await (await createJJ({ fs, dir })).config.set({ name: 'user.name', value: 'Other' });
  const jj = await createJJ({ fs, dir });
  await jj.init({ userEmail: 'new@example.com' });
  const read = async (name) => await jj.config.get({ name });
  expect([await read('ui.color'), await read('user.name'), await read('user.email')]).toEqual([
    'never',
    'Other',
    'new@example.com',
  ]);
});

it('init() never leaves half of .git/HEAD, .git/config or .gitignore', async () => {
  const own = 'node_modules\n*.log';
  const names = ['.git/HEAD', '.git/config', '.gitignore'];
  const writes = [];
  // Each of them gets half of its text, and the process is gone.
  for (const name of names) {
    const place = path.join(dir, path.basename(name));
    fs.mkdirSync(place);
    fs.writeFileSync(path.join(place, '.gitignore'), own);
    if (process.platform !== 'win32') fs.chmodSync(path.join(place, '.gitignore'), 0o600);
    let isGone = false;
    const promises = {};
    for (const [key, method] of Object.entries(fs.promises)) {
      if (typeof method !== 'function') continue;
      promises[key] = async (...args) => {
        if (isGone) throw Object.assign(new Error('EROFS: gone'), { code: 'EROFS' });
        const [file, data] = args;
        const isLast = key === 'rename' && data.replaceAll('\\', '/').endsWith(`/${name}`);
        if (key === 'writeFile' && file.replaceAll('\\', '/').endsWith(`/${name}`)) {
          if (!file.includes('.jj')) {
            isGone = true;
            writes.push(name);
            return await fs.promises.writeFile(file, String(data).slice(0, 9));
          }
        }
        if (isLast) {
          isGone = true;
          throw Object.assign(new Error('EROFS: gone'), { code: 'EROFS' });
        }
        return await method.apply(fs.promises, args);
      };
    }
    const open = (given) => createJJ({ fs: given, dir: place, git });
    const said = jest.spyOn(console, 'log').mockImplementation(() => {});
    await open({ ...fs, promises })
      .then((jj) => jj.init(user))
      .catch(() => {});
    said.mockRestore();
    expect(isGone).toBe(true);
    fs.rmSync(path.join(place, '.jj/repo/lock'), { recursive: true, force: true });
    await (await open(fs)).init(user);
    const text = (file) => fs.readFileSync(path.join(place, file), 'utf8');
    expect(text('.git/HEAD')).toBe('ref: refs/heads/main\n');
    expect(text('.git/config')).toMatch(/^\[core\]\n[^]*ignorecase = true\n$/);
    expect(text('.gitignore')).toBe(`${own}\n.jj/\n`);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(place, '.gitignore')).mode & 0o777).toBe(0o600);
    }
  }
  expect(writes).toEqual([]);
});
