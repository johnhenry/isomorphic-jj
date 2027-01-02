/** Two processes, or two instances, do not work on a repository at the same moment (#146). */

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { jest } from '@jest/globals';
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

it.each(['ENOENT', 'EPERM', 'EACCES'])(
  'waits too while graph.json cannot be seen, as on Windows when it is replaced (%s)',
  async (code) => {
    const file = put({ pid: process.pid, host: os.hostname() });
    const promises = Object.create(fs.promises);
    let isOpen = false;
    promises.stat = async (place, ...rest) => {
      if (!isOpen || !place.endsWith('graph.json')) return fs.promises.stat(place, ...rest);
      throw Object.assign(new Error(code), { code });
    };
    const waiting = await open({ fs: { ...fs, promises }, lockTimeout: 1000 });
    isOpen = true;
    await expect(waiting.new({ message: 'x' })).rejects.toMatchObject({ code: 'LOCKED' });
    fs.unlinkSync(file);
    expect(await jj.log({ revset: 'all()' })).toHaveLength(1);
  }
);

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

it('is given back when a method fails, and one can read where nothing can be written', async () => {
  await expect(jj.edit({ changeId: 'f'.repeat(32) })).rejects.toThrow();
  expect(locks()).toEqual([]);
  const refuse = async () => {
    throw Object.assign(new Error('EROFS'), { code: 'EROFS' });
  };
  const readOnly = { ...fs, promises: { ...fs.promises, writeFile: refuse, mkdir: refuse } };
  expect(await (await open({ fs: readOnly })).log()).toHaveLength(1);
});

it.each(['ENOSPC', 'EDQUOT'])('on a full disk (%s), one can read', async (code) => {
  let isFull = true;
  const refuse =
    (name) =>
    async (...args) => {
      if (isFull) throw Object.assign(new Error(code), { code });
      return fs.promises[name](...args);
    };
  const promises = { ...fs.promises, writeFile: refuse('writeFile'), mkdir: refuse('mkdir') };
  jj = await open({ fs: { ...fs, promises } });
  const start = Date.now();
  expect(await jj.log()).toHaveLength(1);
  await jj.status();
  expect(await jj.bookmark.list()).toEqual([]);
  expect(await jj.operations.list()).not.toHaveLength(0);
  await expect(jj.bookmark.create({ name: 'b' })).rejects.toMatchObject({
    code: 'STORAGE_WRITE_FAILED',
    message: expect.stringContaining(code),
  });
  // Not together with one that reads either.
  const [, made] = await Promise.allSettled([jj.log(), jj.new({ message: 'x' })]);
  expect(made).toMatchObject({ status: 'rejected', reason: { code: 'STORAGE_WRITE_FAILED' } });
  expect(Date.now() - start).toBeLessThan(4000); // not after waiting for the disk
  isFull = false;
  await jj.bookmark.create({ name: 'b' });
  expect(await jj.log({ revset: 'all()' })).toHaveLength(1);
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

it.each([
  ['changes something', () => jj.describe({ message: 'busy' })],
  ['only reads', () => jj.log()],
])(
  'one that %s all the time lets another one in',
  async (_, method) => {
    const second = await open({ lockTimeout: 8000 });
    let isDone = false;
    let calls = 0;
    const busy = Array.from({ length: 3 }, async (_, i) => {
      await sleep(i * 5);
      for (const end = Date.now() + 15000; !isDone && Date.now() < end; calls++) await method();
    });
    await sleep(200);
    const { changeId } = await second.new({ message: 'second' }).finally(() => (isDone = true));
    await Promise.all(busy);
    expect(calls).toBeGreaterThan(20);
    expect((await jj.log()).map((change) => change.changeId)).toContain(changeId);
    expect(locks()).toEqual([]);
  },
  40000
);

it('those that wait throw LOCKED when the other one does not give the lock back', async () => {
  let file;
  const promises = Object.create(fs.promises);
  promises.unlink = async (name) => {
    await fs.promises.unlink(name);
    if (!file && /repo[\\/]lock/.test(name)) file = put({ pid: process.pid, host: os.hostname() });
  };
  // Those that wait for their turn give up after that time too, when nothing goes on. On a slow
  // disk, a single write can take more than a second.
  jj = await open({ fs: { ...fs, promises }, lockTimeout: 8000 });
  let count = 0;
  jj.addEventListener('change:updating', () => {
    // The first one takes longer than an instance keeps the lock.
    const end = Date.now() + 3300;
    if (count++ === 0) while (Date.now() < end);
  });
  const first = jj.describe({ message: 'first' });
  const others = ['a', 'b'].map((message) => jj.new({ message }));
  await first;
  for (const one of await Promise.allSettled([...others, jj.log()])) {
    expect(one.reason).toMatchObject({ code: 'LOCKED', context: { pid: process.pid } });
  }
  fs.unlinkSync(file);
  await jj.new({ message: 'later' });
  expect((await jj.log()).map((change) => change.description).sort()).toEqual(['first', 'later']);
}, 90000);

describe('when several wait', () => {
  const waiting = () => path.join(dir, '.jj/repo/waiting');
  /** Another program has the lock until `done()`. */
  const hold = () => {
    let n = 0;
    const file = put({ beat: n });
    const timer = setInterval(() => fs.writeFileSync(file, JSON.stringify({ beat: ++n })), 500);
    return () => {
      clearInterval(timer);
      fs.unlinkSync(file);
    };
  };
  const place = (name, owner) => {
    fs.mkdirSync(waiting(), { recursive: true });
    fs.writeFileSync(path.join(waiting(), name), JSON.stringify(owner));
  };

  it('who came first gets the lock first (#249)', async () => {
    const done = hold();
    const order = [];
    const all = [];
    for (const name of ['1', '2', '3', '4', '5']) {
      const one = await open();
      one.addEventListener('change:updating', () => order.push(name));
      all.push(one.describe({ message: name }));
      await sleep(1300);
    }
    await sleep(4300); // The last of them has its place after five seconds
    // Not long enough here for a place of its own.
    const late = await open();
    late.addEventListener('change:updating', () => order.push('late'));
    all.push(late.describe({ message: 'late' }));
    await sleep(300);
    done();
    await Promise.all(all);
    expect(order).toEqual(['1', '2', '3', '4', '5', 'late']);
    expect([locks(), fs.readdirSync(waiting())]).toEqual([[], []]);
  }, 60000);

  it('a busy instance lets the one go first that waits', async () => {
    const one = await open();
    const order = [];
    one.addEventListener('change:updating', () => order.push('waits'));
    jj.addEventListener('change:updating', () => order.push('busy'));
    const done = hold();
    const waits = one.describe({ message: 'waits' });
    await sleep(5500);
    const busy = Array.from({ length: 5 }, (_, n) => jj.describe({ message: `${n}` }));
    done();
    await Promise.all([waits, ...busy]);
    expect(order).toEqual(['waits', ...Array(5).fill('busy')]);
  }, 60000);

  it('does not wait for a place whose process is gone', async () => {
    const { child, done } = other('');
    await done;
    place('00000001-gone', { pid: child.pid, host: os.hostname(), sign: 1 });
    place('00000002-unknown', { sign: 1 }); // another computer, or a browser
    const start = Date.now();
    await jj.describe({ message: 'x' });
    expect(Date.now() - start).toBeLessThan(15000);
    expect(fs.readdirSync(waiting())).toEqual([]);
  }, 60000);

  it('who waits behind somebody for a short time has no place', async () => {
    const beats = setInterval(() => place('00000001-first', { sign: Date.now() }), 200);
    const done = hold();
    const made = jj.describe({ message: 'x' });
    await sleep(2000);
    const places = fs.readdirSync(waiting());
    done();
    clearInterval(beats);
    await made;
    expect(places).toEqual(['00000001-first']);
  }, 60000);

  // Each turn by the order costs time. Files are too slow elsewhere to compare that.
  (process.platform === 'linux' ? it : it.skip)(
    'many processes with short commands are about as fast as one',
    async () => {
      const work = (n) => `for (let i = 0; i < ${n}; i++) { await jj.new(); await jj.status(); }`;
      const run = async (processes, n) => {
        const start = Date.now();
        const all = Array.from({ length: processes }, () => other(work(n)).done);
        for (const one of await Promise.all(all)) expect(one).toEqual({ code: 0, output: '' });
        return Date.now() - start;
      };
      const ratios = [];
      // Once more when something else kept the computer busy
      while (ratios.length < 3 && !(ratios.at(-1) < 3.5)) {
        const alone = await run(1, 120);
        ratios.push((await run(8, 15)) / alone);
      }
      expect(Math.min(...ratios)).toBeLessThan(3.5);
    },
    180000
  );

  // Of a process that is suspended, or of a browser tab that is closed.
  it('never leaves a free lock for long to a place that gives no sign', async () => {
    for (const lockTimeout of [0, 300, 1000, undefined]) {
      place('00000001-quiet', { pid: process.pid, host: os.hostname(), sign: 1 });
      const start = Date.now();
      await (await createJJ({ fs, dir, lockTimeout })).describe({ message: 'x' });
      expect(Date.now() - start).toBeLessThan(5000);
      // The next one does not wait for it again. With less time, it cannot be told apart.
      if (!(lockTimeout < 1000)) expect(fs.readdirSync(waiting())).toEqual([]);
    }
  }, 60000);

  it('does not leave the lock to others when older versions take it all the time', async () => {
    put({ beat: 0 });
    const timer = setInterval(() => {
      // Another one that never was in the line has the lock each time.
      for (const name of locks()) fs.rmSync(path.join(dir, '.jj/repo/lock', name));
      fs.writeFileSync(path.join(dir, '.jj/repo/lock', `old${Date.now()}`), '{}');
    }, 400);
    const beats = setInterval(() => place('00000001-first', { sign: Date.now() }), 200);
    const made = jj.describe({ message: 'x' });
    await sleep(2500);
    clearInterval(timer);
    for (const name of locks()) fs.rmSync(path.join(dir, '.jj/repo/lock', name));
    const start = Date.now();
    await made;
    clearInterval(beats);
    expect(Date.now() - start).toBeLessThan(900); // Less than it would leave it to the first
  }, 60000);

  it('waits only once for a place that cannot be deleted', async () => {
    place('00000001-quiet', { sign: 1 });
    let tries = 0;
    const promises = Object.assign(Object.create(fs.promises), {
      unlink: async (file) => {
        if (!file.endsWith('-quiet')) return await fs.promises.unlink(file);
        tries++;
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      },
    });
    const one = await createJJ({ fs: { ...fs, promises }, dir });
    for (let n = 0; n < 3; n++) await one.describe({ message: `${n}` });
    expect(tries).toBe(1);
    expect(fs.readdirSync(waiting())).toEqual(['00000001-quiet']);
  }, 60000);

  it.each([
    ['waiting', /\/waiting\//],
    ['lock and waiting', /\/(waiting|lock)\//],
  ])(
    'does not wait for a place when %s cannot be written',
    async (_, denied) => {
      place('00000001-quiet', { sign: 1 });
      const promises = Object.assign(Object.create(fs.promises));
      for (const name of ['writeFile', 'unlink']) {
        promises[name] = async (file, ...rest) => {
          if (denied.test(String(file).replaceAll('\\', '/'))) {
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          }
          return await fs.promises[name](file, ...rest);
        };
      }
      const one = await createJJ({ fs: { ...fs, promises }, dir });
      // How often a free lock was left to the place
      const looks = jest.spyOn(fs.promises, 'readFile');
      await one.log();
      await one.status();
      const count = looks.mock.calls.filter(([file]) => String(file).includes('-quiet')).length;
      looks.mockRestore();
      expect(count).toBeLessThanOrEqual(4);
      const change = one.describe({ message: 'x' });
      if (!denied.test('/lock/')) await change;
      else await expect(change).rejects.toMatchObject({ code: 'STORAGE_WRITE_FAILED' });
    },
    60000
  );

  /** An fs where each look at the lock takes longer, as on a busy computer or a slow disk. */
  const slow = () => {
    const promises = Object.create(fs.promises);
    promises.readdir = async (...args) => {
      await sleep(80);
      return await fs.promises.readdir(...args);
    };
    return { ...fs, promises };
  };
  const untilItHasAPlace = async () => {
    while (!fs.existsSync(waiting()) || fs.readdirSync(waiting()).length === 0) await sleep(50);
  };

  it('throws LOCKED in time when looking takes long, also when it is the next one', async () => {
    const one = await createJJ({ fs: slow(), dir, lockTimeout: 6500 });
    const done = hold();
    const start = Date.now();
    const error = await one.describe({ message: 'x' }).catch((e) => e);
    const waited = Date.now() - start;
    done();
    expect(error).toMatchObject({ code: 'LOCKED' });
    expect(waited).toBeGreaterThan(5500);
    expect(waited).toBeLessThan(12000);
  }, 120000);

  it('goes on soon after a process was killed, also when looking takes long', async () => {
    const one = await createJJ({ fs: slow(), dir });
    const { child, done } = other(`
      fs.promises.rename = () => {
        console.log('writes');
        return new Promise((resolve) => setTimeout(resolve, 60000));
      };
      await jj.new({ message: 'never' });`);
    await new Promise((resolve) => child.stdout.once('data', resolve));
    const made = one.describe({ message: 'x' });
    await untilItHasAPlace();
    child.kill('SIGKILL');
    await done;
    const start = Date.now();
    await made;
    expect(Date.now() - start).toBeLessThan(10000);
    expect(locks()).toEqual([]);
  }, 120000);

  it('waits without an order when no place can be made', async () => {
    fs.writeFileSync(waiting(), 'a file');
    const done = hold();
    const made = jj.describe({ message: 'x' });
    await sleep(5500);
    done();
    await made;
    expect(locks()).toEqual([]);
  }, 60000);
});

describe('when the filesystem fails', () => {
  /** An fs where `fails` gives the error code for a call on a file of the lock, or nothing. */
  const failing = (fails) => {
    const promises = Object.create(fs.promises);
    for (const name of ['mkdir', 'writeFile', 'readdir', 'stat', 'readFile', 'unlink']) {
      promises[name] = async (...args) => {
        const isLock = /[\\/]repo[\\/]lock/.test(String(args[0]));
        const code = isLock && fails(name, String(args[0]));
        if (code) throw Object.assign(new Error(`${code}: ${name}`), { code });
        return fs.promises[name](...args);
      };
    }
    return { ...fs, promises };
  };

  it.each(['EMFILE', 'EIO', 'EBUSY'])('%s: waits, and throws LOCKED at last', async (code) => {
    let left = 3;
    jj = await open({ fs: failing((name) => name === 'writeFile' && left-- > 0 && code) });
    await jj.describe({ message: 'after some time' });
    expect(left).toBeLessThan(0);
    expect(locks()).toEqual([]);

    const before = fs.readFileSync(path.join(dir, '.jj/repo/store/graph.json'), 'utf8');
    for (const method of ['mkdir', 'writeFile', 'readdir']) {
      let isOpen = false;
      const files = failing((name) => isOpen && name === method && code);
      jj = await open({ fs: files, lockTimeout: 300 });
      isOpen = true;
      await expect(jj.describe({ message: 'no' })).rejects.toMatchObject({ code: 'LOCKED' });
    }
    expect(fs.readFileSync(path.join(dir, '.jj/repo/store/graph.json'), 'utf8')).toBe(before);
    expect(locks()).toEqual([]);
  });

  /** Path and content of every file of the repository. */
  const everything = () =>
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
      .map((file) => [file, fs.readFileSync(file, 'latin1')]);

  /** Without the lock, who reads goes on, and nobody writes. */
  const expectOnlyReading = async (one) => {
    fs.writeFileSync(path.join(dir, 'known.txt'), 'edited');
    fs.writeFileSync(path.join(dir, 'new.txt'), 'new');
    const before = everything();
    const status = await one.status();
    expect([...status.added, ...status.modified].sort()).toEqual(['known.txt', 'new.txt']);
    expect(await one.log()).not.toHaveLength(0);
    expect(await one.read({ path: 'new.txt' })).toBe('new');
    expect(await one.listFiles()).toContain('known.txt');
    await one.diff();
    await one.show({ change: '@' });
    await one.file.list();
    await one.operations.list();
    expect(await one.bookmark.list()).toEqual([]);
    const context = { path: expect.stringMatching(/\.jj\/repo\/lock$/) };
    const error = { code: 'STORAGE_WRITE_FAILED', context: expect.objectContaining(context) };
    for (const change of [
      () => one.new({ message: 'x' }),
      () => one.describe({ message: 'x' }),
      () => one.write({ path: 'a.txt', data: 'a' }),
      () => one.bookmark.create({ name: 'b' }),
      () => one.tag.create({ name: 't' }),
      () => one.config.set({ name: 'user.name', value: 'x' }),
      () => one.snapshot(),
      () => one.undo(),
    ]) {
      await expect(change()).rejects.toMatchObject(error);
    }
    // Not together with one that reads either.
    const [read, made] = await Promise.allSettled([one.status(), one.new({ message: 'x' })]);
    expect([read.status, made.status]).toEqual(['fulfilled', 'rejected']);
    expect(everything()).toEqual(before);
  };

  it.each(['EROFS', 'EACCES', 'EPERM'])(
    '%s for the lock only: one can read, and nobody writes',
    async (code) => {
      await jj.write({ path: 'known.txt', data: 'known' });
      await jj.describe({ message: 'known' });
      for (const method of ['writeFile', 'mkdir']) {
        const files = failing((name) => name === method && code);
        await expectOnlyReading(await open({ fs: files, lockTimeout: 300 }));
      }
      // And later, when it can be written again
      await jj.new({ message: 'later' });
      expect((await jj.log({ revset: 'all()' })).map((one) => one.description)).toContain('later');
    }
  );

  const isPlainUser = process.platform !== 'win32' && process.getuid() !== 0;
  (isPlainUser ? it : it.skip)('a directory of the lock that another user has', async () => {
    await jj.write({ path: 'known.txt', data: 'known' });
    await jj.describe({ message: 'known' });
    const place = path.join(dir, '.jj/repo/lock');
    fs.chmodSync(place, 0o555);
    try {
      await expectOnlyReading(await open({ lockTimeout: 300 }));
      const many = [1, 2, 3].map(async (n) =>
        (await open({ lockTimeout: 300 })).new({ message: `${n}` })
      );
      for (const { status } of await Promise.allSettled(many)) expect(status).toBe('rejected');
    } finally {
      fs.chmodSync(place, 0o755);
    }
    await jj.new({ message: 'later' });
  });

  // Deleting the file of the lock was tried for five seconds, though it was never made.
  (isPlainUser ? it.each([0o000, 0o600]) : it.skip.each([0]))(
    'who reads does not wait for a directory of the lock (%#: 000, 600)',
    async (rights) => {
      const place = path.join(dir, '.jj/repo/lock');
      fs.mkdirSync(place, { recursive: true });
      jj = await open(); // which reads the directory
      fs.chmodSync(place, rights);
      try {
        const start = Date.now();
        await jj.status();
        expect(Date.now() - start).toBeLessThan(4000);
      } finally {
        fs.chmodSync(place, 0o755);
      }
    },
    120000
  );

  it('deletes what a failed write left, also when the next ones are denied', async () => {
    let writes = 0;
    const files = failing((name, file) => {
      if (name !== 'writeFile') return false;
      if (writes++ > 0) return 'EACCES';
      fs.writeFileSync(file, '');
      return 'EIO';
    });
    jj = await open({ fs: files, lockTimeout: 300 });
    await expect(jj.describe({ message: 'x' })).rejects.toThrow('cannot be written');
    expect(writes).toBeGreaterThan(1);
    expect(locks()).toEqual([]);
  });

  it('a lock that is denied for half a second again and again: no change is lost', async () => {
    // As a program does that looks for viruses.
    const isDenied = () => Date.now() % 1500 < 600 && 'EPERM';
    const made = await Promise.all(
      ['a', 'b', 'c'].map(async (name) => {
        const one = await open({ fs: failing((method) => method === 'writeFile' && isDenied()) });
        const ids = [];
        for (let i = 0; i < 5; i++) {
          await one.log();
          ids.push((await one.new({ message: name + i })).changeId);
        }
        return ids;
      })
    );
    const all = (await (await open()).log({ revset: 'all()' })).map((change) => change.changeId);
    expect(all).toEqual(expect.arrayContaining(made.flat()));
    expect(all).toHaveLength(16);
  }, 60000);

  it('who changes something waits for a denied lock, also after one that was refused', async () => {
    let until = Infinity;
    jj = await open({
      fs: failing((name) => name === 'writeFile' && Date.now() < until && 'EPERM'),
    });
    const start = Date.now();
    await expect(jj.new({ message: 'no' })).rejects.toMatchObject({ code: 'STORAGE_WRITE_FAILED' });
    expect(Date.now() - start).toBeGreaterThan(3000);
    until = Date.now() + 700;
    // One that reads at the same time does not wait, and does not make the other one fail.
    const reading = jj.log();
    const made = await jj.new({ message: 'yes' });
    expect(await reading).toHaveLength(1);
    expect(Date.now()).toBeGreaterThan(until);
    expect((await jj.log({ revset: 'all()' })).map((one) => one.changeId)).toContain(made.changeId);
  }, 30000);

  it.each(['EACCES', 'EPERM'])('%s for a moment only: takes the lock', async (code) => {
    let count = 0;
    const seen = [];
    jj = await open({ fs: failing((name) => name === 'writeFile' && count++ === 0 && code) });
    jj.addEventListener('change:updating', () => seen.push(...locks()));
    await jj.describe({ message: 'x' });
    expect(seen).toHaveLength(1);
  });

  it('a file that cannot be deleted for a moment, or at all, holds up nobody', async () => {
    for (const times of [3, Infinity]) {
      let left = times;
      jj = await open({ fs: failing((name) => name === 'unlink' && left-- > 0 && 'EBUSY') });
      await jj.describe({ message: 'x' });
      expect(locks()).toHaveLength(times === 3 ? 0 : 1);
      const start = Date.now();
      jj = await open();
      await jj.describe({ message: 'y' });
      expect(Date.now() - start).toBeLessThan(5000);
      expect(locks()).toEqual([]);
    }
  });

  it('a file that cannot be deleted or looked at for a moment does not stay', async () => {
    let denied = 0;
    const files = failing((name) => {
      const isNext = name === (denied % 2 === 0 ? 'unlink' : 'stat');
      return isNext && denied < 6 && denied++ >= 0 && 'EPERM';
    });
    jj = await open({ fs: files });
    await jj.describe({ message: 'x' });
    expect(denied).toBe(6);
    expect(locks()).toEqual([]);
  });

  it('goes on with the beats after one that failed', async () => {
    let failed = 0;
    let isHeld = false;
    const files = failing((name) => {
      if (!isHeld || !['stat', 'writeFile'].includes(name) || failed >= 2) return null;
      failed++;
      return 'EMFILE';
    });
    jj = await open({ fs: files });
    const file = () => path.join(dir, '.jj/repo/lock', locks()[0]);
    let texts;
    const { recordOperation } = jj.oplog;
    jj.oplog.recordOperation = async function (...args) {
      isHeld = true;
      const before = fs.readFileSync(file(), 'utf8');
      await sleep(4500);
      texts = [before, fs.readFileSync(file(), 'utf8')];
      return recordOperation.apply(this, args);
    };
    await jj.describe({ message: 'long' });
    expect(failed).toBe(2);
    expect(texts[1]).not.toBe(texts[0]);
    expect(locks()).toEqual([]);
  });

  it('says so when another program took the lock over', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { recordOperation } = jj.oplog;
      jj.oplog.recordOperation = async function (...args) {
        fs.unlinkSync(path.join(dir, '.jj/repo/lock', locks()[0]));
        await sleep(2500);
        return recordOperation.apply(this, args);
      };
      await jj.describe({ message: 'long' });
      expect(warn.mock.calls.filter(([text]) => /took over the lock/.test(text))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
});
