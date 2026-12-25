/**
 * Regression tests for the 2026-12 audit fixes.
 */

import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import git from 'isomorphic-git';
import { createJJ } from '../../src/api/repository.js';
import { run } from '../../bin/isojj.js';
import { detectCapabilities } from '../../src/browser/helpers.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

let tmp;
let dir;

beforeEach(async () => {
  tmp = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jj-audit-')));
  dir = path.join(tmp, 'repo');
  await fs.promises.mkdir(dir);
});

afterEach(async () => {
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

async function freshRepo(options = {}) {
  const jj = await createJJ({ fs, dir, ...options });
  await jj.init();
  return jj;
}

describe('isojj run through a bin symlink', () => {
  test('still executes', async () => {
    // A directory junction reproduces a symlinked install on Windows too,
    // where file symlinks need extra privileges.
    const link = path.join(tmp, 'linked');
    await fs.promises.symlink(path.join(repoRoot, 'bin'), link, 'junction');
    const out = execFileSync(process.execPath, [path.join(link, 'isojj.js'), 'version'], {
      encoding: 'utf8',
    });
    expect(out).toMatch(/^isojj \d+\.\d+\.\d+/);
  });
});

describe('abandon() target', () => {
  test.each(['revision', 'change'])('honours { %s }', async (key) => {
    const jj = await freshRepo();
    await jj.describe({ message: 'one' });
    const one = jj.workingCopy.getCurrentChangeId();
    await jj.new({ message: 'two' });
    const two = jj.workingCopy.getCurrentChangeId();

    await jj.abandon({ [key]: one });

    expect((await jj.graph.getChange(one)).abandoned).toBe(true);
    expect((await jj.graph.getChange(two)).abandoned).toBeFalsy();
    expect(jj.workingCopy.getCurrentChangeId()).toBe(two);
  });

  test("accepts '@'", async () => {
    const jj = await freshRepo();
    await jj.describe({ message: 'one' });
    const one = jj.workingCopy.getCurrentChangeId();
    await jj.abandon({ revision: '@' });
    expect((await jj.graph.getChange(one)).abandoned).toBe(true);
  });
});

describe('CLI flags listed in help', () => {
  const noGit = async () => ({ git: undefined, http: undefined });

  async function cli(...argv) {
    const out = [];
    const err = [];
    const code = await run(['node', 'isojj', ...argv, '--dir', dir], {
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
      loadGitBackend: noGit,
    });
    return { code, out: out.join('\n'), err: err.join('\n') };
  }

  async function twoChanges() {
    await cli('init');
    await cli('describe', '-m', 'one');
    const jj = await createJJ({ fs, dir });
    await jj.workingCopy.load();
    const one = jj.workingCopy.getCurrentChangeId();
    await cli('new', '-m', 'two');
    // A fresh instance: the first one has cached the earlier state.
    const after = await createJJ({ fs, dir });
    await after.workingCopy.load();
    return { one, two: after.workingCopy.getCurrentChangeId() };
  }

  test('bookmark.set --to', async () => {
    const { one } = await twoChanges();
    const res = await cli('bookmark.set', '--name', 'main', '--to', one, '--json');
    expect(res.err).toBe('');
    expect(JSON.parse(res.out)).toEqual({ name: 'main', changeId: one });
  });

  test('edit --revision', async () => {
    const { one } = await twoChanges();
    const res = await cli('edit', '--revision', one);
    expect(res.err).toBe('');
    const jj = await createJJ({ fs, dir });
    await jj.workingCopy.load();
    expect(jj.workingCopy.getCurrentChangeId()).toBe(one);
  });

  test('diff --revision', async () => {
    const { one } = await twoChanges();
    const res = await cli('diff', '--revision', one, '--json');
    expect(JSON.parse(res.out).to).toBe(one);
  });

  test('tag.set --changeId @ stores the change id', async () => {
    const { two } = await twoChanges();
    const res = await cli('tag.set', '--name', 'v1.0', '--changeId', '@', '--json');
    expect(res.err).toBe('');
    expect(JSON.parse(res.out).changeId).toBe(two);
  });

  test("tag.set() accepts '@' from the API", async () => {
    const jj = await freshRepo();
    const res = await jj.tag.set({ name: 'v2', changeId: '@' });
    expect(res.changeId).toBe(jj.workingCopy.getCurrentChangeId());
  });
});

describe('workspace.remove()', () => {
  async function setup() {
    const jj = await freshRepo();
    await jj.write({ path: 'a.txt', data: 'a' });
    await jj.write({ path: 'sub/b.txt', data: 'b' });
    await jj.describe({ message: 'files' });
    const wsPath = path.join(tmp, 'ws');
    const ws = await jj.workspace.add({ path: wsPath, name: 'w' });
    return { jj, ws, wsPath };
  }

  test('removes an untouched workspace without force', async () => {
    const { jj, ws, wsPath } = await setup();
    await jj.workspace.remove({ id: ws.id });
    expect(fs.existsSync(wsPath)).toBe(false);
  });

  test.each([
    ['a new file', 'new.txt'],
    ['an edited file', 'sub/b.txt'],
  ])('still refuses when there is %s', async (_label, file) => {
    const { jj, ws, wsPath } = await setup();
    await fs.promises.writeFile(path.join(wsPath, file), 'mine');
    await expect(jj.workspace.remove({ id: ws.id })).rejects.toMatchObject({
      code: 'WORKSPACE_NOT_EMPTY',
    });
    expect(fs.existsSync(path.join(wsPath, file))).toBe(true);
  });
});

describe('write() is visible to status() and diff()', () => {
  async function setup() {
    const jj = await freshRepo();
    await jj.write({ path: 'f', data: 'one' });
    await jj.describe({ message: 'one' });
    await jj.new({ message: 'two' });
    return jj;
  }

  test('modified file', async () => {
    const jj = await setup();
    await jj.write({ path: 'f', data: 'CHANGED' });
    const status = await jj.status();
    expect(status.modified).toEqual(['f']);
    expect(status.added).toEqual([]);
    const diff = await jj.diff();
    expect(diff.files).toMatchObject([{ path: 'f', status: 'modified', toContent: 'CHANGED' }]);
  });

  test('new file', async () => {
    const jj = await setup();
    await jj.write({ path: 'g', data: 'new' });
    const status = await jj.status();
    expect(status.added).toEqual(['g']);
    expect(status.modified).toEqual([]);
    const diff = await jj.diff();
    expect(diff.files).toMatchObject([{ path: 'g', status: 'added' }]);
  });

  test('status() and diff() do not add to the operation log', async () => {
    const jj = await setup();
    await jj.write({ path: 'f', data: 'CHANGED' });
    const before = await jj.operations.list();
    await jj.status();
    await jj.diff();
    expect(await jj.operations.list()).toHaveLength(before.length);
  });

  test('diff() alone', async () => {
    const jj = await setup();
    await jj.write({ path: 'g', data: 'new' });
    expect((await jj.diff()).files.map((f) => f.path)).toEqual(['g']);
  });
});

describe('createJJ options', () => {
  const stopHttp = () => {
    const urls = [];
    return {
      urls,
      http: {
        async request({ url }) {
          urls.push(url);
          throw new Error('stop');
        },
      },
    };
  };

  test('corsProxy is used by clone and fetch', async () => {
    const { urls, http } = stopHttp();
    const jj = await freshRepo({ git, http, corsProxy: 'https://cors.example' });
    await expect(jj.git.clone({ url: 'https://host.example/x/y.git' })).rejects.toThrow('stop');
    await jj.git.remote.add({ name: 'origin', url: 'https://host.example/x/y.git' });
    await expect(jj.git.fetch({ remote: 'origin' })).rejects.toThrow('stop');
    expect(urls).toHaveLength(2);
    for (const url of urls) expect(url.startsWith('https://cors.example/host.example/')).toBe(true);
  });

  test('author is the default author', async () => {
    const author = { name: 'Alice', email: 'alice@example.com' };
    const jj = await freshRepo({ author });
    const change = await jj.new({ message: 'x' });
    expect(change.author).toMatchObject(author);
  });

  test('author applies to an existing repo with no configured user', async () => {
    await freshRepo();
    const author = { name: 'Alice', email: 'alice@example.com' };
    const jj = await createJJ({ fs, dir, author });
    expect((await jj.new({ message: 'x' })).author).toMatchObject(author);
  });

  test('a configured user wins over author', async () => {
    const jj = await createJJ({ fs, dir, author: { name: 'A', email: 'a@example.com' } });
    await jj.init({ userName: 'Bob', userEmail: 'bob@example.com' });
    expect((await jj.new({ message: 'x' })).author.name).toBe('Bob');
  });

  test('clone() network failures carry a code', async () => {
    const http = {
      async request() {
        const error = new Error('refused');
        error.code = 'ECONNREFUSED';
        throw error;
      },
    };
    const jj = await freshRepo({ git, http });
    await expect(jj.git.clone({ url: 'https://host.example/y.git' })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
  });
});

describe('revset functions take sub-expressions', () => {
  async function chain() {
    const jj = await freshRepo();
    const root = jj.workingCopy.getCurrentChangeId();
    const a = (await jj.new({ message: 'a' })).changeId;
    const b = (await jj.new({ message: 'b' })).changeId;
    return { jj, root, a, b };
  }

  test.each([
    ['descendants(@-)', ['b']],
    ['descendants(root())', ['a', 'b']],
    ['descendants(root(), 1)', ['a']],
    ['range(@-..@)', ['b']],
    ['common_ancestor(@, @-)', ['a']],
    ['diverge_point(@-, @)', ['a']],
  ])('%s', async (expr, expected) => {
    const { jj, ...ids } = await chain();
    const result = await jj.revset.evaluate(expr);
    expect(result.sort()).toEqual(expected.map((k) => ids[k]).sort());
  });

  test('connected() accepts sub-expressions', async () => {
    const { jj } = await chain();
    expect(await jj.revset.evaluate('connected(root(), @)')).toEqual([true]);
  });
});

describe('time revsets read the timestamps the library writes', () => {
  // Changes made through the API carry ISO strings, not milliseconds.
  const day = (offset) =>
    new Date(Date.now() + offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  test.each([
    ['last(1d)'],
    ['last(2h)'],
    [`since(${day(-1)})`],
    [`between(${day(-1)}, ${day(2)})`],
  ])('%s finds changes made just now', async (expr) => {
    const jj = await freshRepo();
    await jj.new({ message: 'a' });
    expect(await jj.revset.evaluate(expr)).toHaveLength(2);
  });

  test('since() and between() leave out changes outside the range', async () => {
    const jj = await freshRepo();
    expect(await jj.revset.evaluate(`since(${day(2)})`)).toEqual([]);
    expect(await jj.revset.evaluate(`between(${day(-3)}, ${day(-1)})`)).toEqual([]);
  });

  test('last(N) returns the newest changes', async () => {
    const jj = await freshRepo();
    let newest;
    for (const message of ['a', 'b']) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      newest = (await jj.new({ message })).changeId;
    }
    expect(await jj.revset.evaluate('last(1)')).toEqual([newest]);
  });
});

describe('detectCapabilities() in a Web Worker', () => {
  test('is not reported as node', () => {
    class WorkerGlobalScope {}
    const scope = new WorkerGlobalScope();
    Object.assign(globalThis, { WorkerGlobalScope, self: scope, indexedDB: {} });
    try {
      expect(detectCapabilities()).toMatchObject({ environment: 'browser', indexedDB: true });
    } finally {
      delete globalThis.WorkerGlobalScope;
      delete globalThis.self;
      delete globalThis.indexedDB;
    }
  });
});
