/** A directory made by git.clone() is a repository of the library too (issue #144). */

import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import nodeHttp from 'http';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import { IsomorphicGitBackend } from '../../src/backend/isomorphic-git-backend.js';
import { createJJ } from '../../src/index.js';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const author = ['-c', 'user.name=T', '-c', 'user.email=t@example.com'];
const run = (cwd, ...args) =>
  execFileSync('git', [...author, ...args], { cwd, env, stdio: 'pipe' })
    .toString()
    .trimEnd();

let base;
let dir;
let copy;
let server;
let url;
/** How long the server waits before it answers, in milliseconds. */
let delay = 0;

const open = (options) => createJJ({ fs, dir, git, http, ...options });
const openCopy = () => open({ dir: copy });
const subjects = (...args) => run(copy, 'log', '--format=%s', ...args).split('\n');
const source = () => path.join(base, 'source');
const publish = (...branches) => {
  run(source(), 'push', '-q', path.join(base, 'r.git'), ...branches);
};

beforeEach(async () => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clone-ready-')));
  dir = path.join(base, 'work');
  copy = path.join(dir, 'copy');
  fs.mkdirSync(dir);
  fs.mkdirSync(source());
  run(base, 'init', '-q', '--bare', '-b', 'main', 'r.git');
  run(source(), 'init', '-q', '-b', 'main');
  for (const n of [1, 2, 3]) {
    fs.writeFileSync(path.join(source(), 'a.txt'), `a${n}\n`);
    run(source(), 'add', '.');
    run(source(), 'commit', '-qm', `c${n}`);
  }
  delay = 0;
  server = nodeHttp.createServer(async (request, response) => {
    await new Promise((resolve) => setTimeout(resolve, delay));
    const [pathInfo, query = ''] = request.url.split('?');
    const cgi = spawn('git', ['http-backend'], {
      env: {
        ...env,
        GIT_PROJECT_ROOT: base,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: pathInfo,
        QUERY_STRING: query,
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers['content-type'] || '',
      },
    });
    request.pipe(cgi.stdin);
    const output = [];
    cgi.stdout.on('data', (chunk) => output.push(chunk));
    cgi.on('close', () => {
      const all = Buffer.concat(output);
      const split = all.indexOf('\r\n\r\n');
      for (const line of all.subarray(0, split).toString().split('\r\n')) {
        const [name, value] = line.split(/: (.*)/s);
        if (name === 'Status') response.statusCode = parseInt(value, 10);
        else if (name) response.setHeader(name, value);
      }
      response.end(all.subarray(split + 4));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/r.git`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(base, { recursive: true, force: true });
});

/** Work in the clone: a new commit goes on top of what was cloned. */
const work = async (...cloned) => {
  const jj = await openCopy();
  expect((await jj.log()).map(({ description }) => description)).toEqual(
    expect.arrayContaining(cloned.slice(0, 1))
  );
  await jj.write({ path: 'b.txt', data: 'b' });
  await jj.describe({ message: 'mine' });
  expect(subjects()).toEqual(['mine', ...cloned]);
  expect(run(copy, 'show', 'HEAD:a.txt')).toBe('a3');
  expect(run(copy, 'show', 'HEAD:b.txt')).toBe('b');
  expect(run(copy, 'status', '--short')).toBe('');
  await jj.undo();
  expect((await (await openCopy()).status()).workingCopy).toBeDefined();
};

it.each([
  ['the whole history', {}, ['c3', 'c2', 'c1']],
  ['depth: 1', { depth: 1 }, ['c3']],
])('can be used at once: %s', async (_, options, cloned) => {
  publish('main');
  const jj = await open();
  await jj.git.init({ userName: 'Mine', userEmail: 'mine@example.com' });
  await jj.git.clone({ url, dir: 'copy', ...options });
  const head = run(copy, 'rev-parse', 'HEAD');
  expect(head).toBe(run(source(), 'rev-parse', 'HEAD'));
  await work(...cloned);
  await (await openCopy()).describe({ message: 'again' });
  expect(run(copy, 'log', '-1', '--format=%an %ae')).toBe('Mine mine@example.com');
  // One, or jj takes it for two operations at the same time.
  expect(fs.readdirSync(path.join(copy, '.jj/repo/op_heads/heads'))).toHaveLength(1);
  expect((await jj.operations.list())[0].description).toBe(`git clone from ${url}`);
});

it('waits for a server that is silent for longer than Node does', async () => {
  publish('main');
  const jj = await open({ author: { name: 'Mine', email: 'mine@example.com' } });
  delay = 6000;
  await jj.git.clone({ url, dir: 'copy' });
  expect(subjects()).toEqual(['c3', 'c2', 'c1']);
  const cloned = await openCopy();
  await cloned.status();
  await cloned.git.fetch({ remote: 'origin' });

  // A limit of the caller comes first.
  const request = (args) => http.request({ ...args, fetchOptions: { timeout: 1000 } });
  const other = await open({ http: { request } });
  await expect(other.git.clone({ url, dir: 'other' })).rejects.toThrow('timed out');
}, 60000);

it('works from a directory that is not a repository', async () => {
  publish('main');
  const jj = await open({ author: { name: 'Mine', email: 'mine@example.com' } });
  await expect(jj.git.clone({ url, dir: 'copy' })).resolves.toMatchObject({ url });
  expect(fs.readdirSync(dir)).toEqual(['copy']);
  await work('c3', 'c2', 'c1');
});

it('works in a new process, for a repository that is there', async () => {
  publish('main');
  await (await open()).git.init({ userName: 'T', userEmail: 't@example.com' });
  await (await open()).git.clone({ url, dir: 'copy' });
  await work('c3', 'c2', 'c1');
});

it('of another branch', async () => {
  run(source(), 'switch', '-q', '-c', 'side', 'HEAD~1');
  fs.writeFileSync(path.join(source(), 'a.txt'), 'a3\n');
  run(source(), 'commit', '-qam', 'side');
  publish('main', 'side');
  await (await open()).git.clone({ url, dir: 'copy', ref: 'side' });
  await work('side', 'c2', 'c1');
  expect(run(copy, 'branch', '--show-current')).toBe('side');
});

it('of an empty repository', async () => {
  await (await open()).git.clone({ url, dir: 'copy' });
  const jj = await openCopy();
  await jj.write({ path: 'a', data: 'a' });
  await jj.describe({ message: 'first' });
  expect(subjects()[0]).toBe('first');
});

it('is not begun in a directory that has a .jj', async () => {
  publish('main');
  fs.mkdirSync(path.join(copy, '.jj'), { recursive: true });
  fs.writeFileSync(path.join(copy, '.jj/own'), 'own');
  await expect((await open()).git.clone({ url, dir: 'copy' })).rejects.toMatchObject({
    code: 'ALREADY_INITIALIZED',
  });
  expect(fs.readdirSync(copy, { recursive: true }).sort()).toEqual([
    '.jj',
    path.join('.jj', 'own'),
  ]);
});

/** An fs that cannot write the files whose name has `part`. */
const failing = (part) => {
  const refuse =
    (name) =>
    (file, ...rest) =>
      String(file).replaceAll('\\', '/').includes(part)
        ? Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
        : fs.promises[name](file, ...rest);
  const promises = { ...fs.promises, writeFile: refuse('writeFile') };
  promises.appendFile = refuse('appendFile');
  return { ...fs, promises };
};

it.each([
  'repo/op_store/views',
  'repo/store/graph.json',
  'repo/op_log',
  'working_copy/default/state.json',
])(
  'names the clone that stays when %s cannot be written, and init() completes it',
  async (part) => {
    publish('main');
    const jj = await open({ fs: failing(`copy/.jj/${part}`) });
    await expect(jj.git.clone({ url, dir: 'copy' })).rejects.toMatchObject({
      context: { left: expect.stringMatching(/copy$/) },
    });
    await (await openCopy()).git.init({ userName: 'T', userEmail: 't@example.com' });
    await work('c3', 'c2', 'c1');
  }
);

it('names the clone when only the operation cannot be recorded', async () => {
  publish('main');
  await (await open()).git.init({ userName: 'T', userEmail: 't@example.com' });
  const jj = await open({ fs: failing('work/.jj/repo/op_log') });
  await expect(jj.git.clone({ url, dir: 'copy' })).rejects.toMatchObject({
    context: { left: expect.stringMatching(/copy$/) },
  });
  await work('c3', 'c2', 'c1');
});

describe('a clone made by an earlier version', () => {
  const stateFile = () => path.join(copy, '.jj/working_copy/default/state.json');

  beforeEach(async () => {
    publish('main');
    run(dir, 'clone', '-q', path.join(base, 'r.git'), 'copy');
    await new IsomorphicGitBackend({ fs, dir: copy })._createJJRepoStructure();
    expect(fs.existsSync(stateFile())).toBe(false);
  });

  it('is completed by init()', async () => {
    const jj = await openCopy();
    await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
    await work('c3', 'c2', 'c1');
    expect(fs.readdirSync(path.join(copy, '.jj/repo/op_heads/heads'))).toHaveLength(1);
    await expect(jj.git.init()).rejects.toMatchObject({ code: 'ALREADY_INITIALIZED' });
  });

  it.each([
    ['has a workspace', () => fs.mkdirSync(path.join(copy, '.jj/repo/workspace_store'))],
    ['has an index', () => fs.mkdirSync(path.join(copy, '.jj/repo/index/op_links'))],
    [
      'has an operation',
      () => fs.writeFileSync(path.join(copy, '.jj/repo/op_store/operations/ab'), ''),
    ],
  ])('is not changed when jj worked in it: %s', async (_, change) => {
    change();
    const jj = await openCopy();
    await expect(jj.git.init()).rejects.toMatchObject({ code: 'ALREADY_INITIALIZED' });
    expect(fs.existsSync(stateFile())).toBe(false);
  });
});

it('warns only once about the option `hooks`, which never runs', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const jj = await open({ hooks: {} });
  await jj.git.clone({ url, dir: 'copy' });
  const said = warn.mock.calls.filter(([text]) => String(text).includes('`hooks`'));
  warn.mockRestore();
  expect(said).toHaveLength(1);
});
