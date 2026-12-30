/** Two processes, or two instances, do not work on a repository at the same moment (#146). */

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { createJJ } from '../../src/index.js';

const INDEX = pathToFileURL(path.resolve('src/index.js')).href;
let dir;
let jj;
const locks = () => fs.readdirSync(path.join(dir, '.jj/repo/lock'));
const open = (options) => createJJ({ fs, dir, ...options });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Another process that runs `code` with `jj`. */
const other = (code) => {
  const script = `
    import fs from 'fs';
    import { createJJ } from ${JSON.stringify(INDEX)};
    const jj = await createJJ({ fs, dir: process.argv[1] });
    ${code}`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir]);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (output += data));
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, output })));
  return { child, done };
};
/** Put a lock there as another program would. */
const put = (owner) => {
  fs.mkdirSync(path.join(dir, '.jj/repo/lock'), { recursive: true });
  const file = path.join(dir, '.jj/repo/lock/theirs');
  fs.writeFileSync(file, JSON.stringify(owner));
  return file;
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-lock-'));
  jj = await open();
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it('two processes make changes at the same time, and none is lost', async () => {
  const code = (name) => `
    for (let i = 0; i < 12; i++) {
      await jj.new({ message: '${name}' + i });
      await jj.bookmark.create({ name: '${name}' + i });
    }`;
  const results = await Promise.all(['a', 'b', 'c'].map((name) => other(code(name)).done));
  expect(results).toEqual(Array(3).fill({ code: 0, output: '' }));
  const wanted = ['a', 'b', 'c'].flatMap((name) => Array.from({ length: 12 }, (_, i) => name + i));
  jj = await open();
  const all = (await jj.log({ revset: 'all()' })).map((change) => change.description);
  expect(all).toEqual(expect.arrayContaining(wanted));
  const operations = (await jj.operations.list()).map((operation) => operation.description);
  expect(operations.filter((text) => /new change/.test(text))).toHaveLength(36);
  expect((await jj.bookmark.list()).map(({ name }) => name).sort()).toEqual(wanted.sort());
  expect(locks()).toEqual([]);
}, 120000);

it('two instances wait for each other, and one can call a method in another', async () => {
  const second = await open();
  await Promise.all(
    [1, 2, 3].flatMap((n) => [jj, second].map((one) => one.new({ message: `${n}` })))
  );
  expect(await jj.log({ revset: 'all()' })).toHaveLength(7);
  await jj.commit({ message: 'calls describe() and new()' });
  expect(locks()).toEqual([]);
});

it('throws LOCKED when the other one takes too long, and changes nothing', async () => {
  const file = put({ pid: process.pid, host: os.hostname() });
  const beat = setInterval(() => fs.writeFileSync(file, `{"pid":7,"beat":${Date.now()}}`), 100);
  const waiting = await open({ lockTimeout: 500 });
  await expect(waiting.new({ message: 'x' })).rejects.toMatchObject({
    code: 'LOCKED',
    context: expect.objectContaining({ pid: 7 }),
  });
  clearInterval(beat);
  expect(locks()).toEqual(['theirs']);
  fs.unlinkSync(file);
  expect(await waiting.log({ revset: 'all()' })).toHaveLength(1);
});

it('waits until the other one is done', async () => {
  const file = put({ pid: process.pid, host: os.hostname() });
  const made = jj.new({ message: 'x' });
  await sleep(4500); // that process runs, so it is not taken for dead
  expect(locks()).toEqual(['theirs']);
  fs.unlinkSync(file);
  await made;
  expect(await jj.log({ revset: 'all()' })).toHaveLength(2);
}, 20000);

it('goes on soon after a process that was killed', async () => {
  const { child, done } = other(`
    const { rename } = fs.promises;
    fs.promises.rename = async (...args) => {
      console.log('writes');
      await new Promise((resolve) => setTimeout(resolve, 60000));
      return rename(...args);
    };
    await jj.new({ message: 'never' });`);
  await new Promise((resolve) => child.stdout.once('data', resolve));
  expect(locks()).toHaveLength(1);
  child.kill('SIGKILL');
  await done;
  expect(locks()).toHaveLength(1);
  const start = Date.now();
  await jj.new({ message: 'next' });
  expect(Date.now() - start).toBeLessThan(15000);
  expect(locks()).toEqual([]);
}, 30000);

it('is given back when a method fails, and is none where nothing can be written', async () => {
  await expect(jj.edit({ changeId: 'f'.repeat(32) })).rejects.toThrow();
  expect(locks()).toEqual([]);
  const refuse = async () => {
    throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
  };
  const readOnly = { ...fs, promises: { ...fs.promises, writeFile: refuse, mkdir: refuse } };
  expect(await (await open({ fs: readOnly })).log()).toHaveLength(1);
});

it('holds the lock during a long method, with a new content each second', async () => {
  const seen = new Set();
  const slow = {
    ...fs,
    promises: {
      ...fs.promises,
      rename: async (...args) => {
        if (seen.size === 0) {
          for (let i = 0; i < 30; i++) {
            for (const name of locks()) {
              seen.add(fs.readFileSync(path.join(dir, '.jj/repo/lock', name), 'utf8'));
            }
            await sleep(100);
          }
        }
        return fs.promises.rename(...args);
      },
    },
  };
  await (await open({ fs: slow })).new({ message: 'slow' });
  seen.delete('');
  expect(seen.size).toBeGreaterThan(1);
  await sleep(1200);
  expect(locks()).toEqual([]); // no beat after the end
}, 20000);
