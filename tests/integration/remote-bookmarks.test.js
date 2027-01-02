/**
 * Issue #259: what git.fetch() gets can be named as `origin/main` or `main@origin`, and merged
 * without a detour. A local Git server takes the place of the remote. What jj does is compared
 * with the real program where that is installed.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import nodeHttp from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import { createJJ } from '../../src/index.js';
import { BookmarkStore } from '../../src/core/bookmark-store.js';

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  // Git packs in the background after some commands. isomorphic-git cannot read a pack that
  // gets its name at that moment.
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'maintenance.auto',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'gc.auto',
  GIT_CONFIG_VALUE_1: '0',
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const run = (cwd, ...args) => execFileSync('git', args, { cwd, env }).toString().trim();

let base;
let server;
let url;
let jj;
const bare = () => path.join(base, 'r.git');
const source = () => path.join(base, 'source');
const copy = () => path.join(base, 'copy');
const open = (dir = copy()) => createJJ({ fs, dir, git, http });
const refs = (pattern = 'refs/remotes', dir = copy()) =>
  Object.fromEntries(
    run(dir, 'for-each-ref', '--format=%(refname) %(objectname)', pattern)
      .split('\n')
      .filter((line) => line && !line.includes('/HEAD '))
      .map((line) => line.split(' '))
  );

/** Somebody else pushes: a commit on a branch, or wherever `from` is. */
const push = (branch, file, text, from = branch) => {
  run(source(), 'checkout', '-q', '-B', branch, from);
  fs.writeFileSync(path.join(source(), file), text);
  run(source(), 'add', '.');
  run(source(), 'commit', '-qm', `${branch}: ${file}`);
  run(source(), 'push', '-qf', bare(), `HEAD:refs/heads/${branch}`);
  return run(source(), 'rev-parse', 'HEAD');
};
/** Not from the server: this process waits for Git, so it cannot answer. */
const fetchWithGit = (branch = '*') =>
  run(copy(), 'fetch', '-q', bare(), `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
const named = async (revset) => (await jj.log({ revset })).map(({ commitId }) => commitId);
const local = async () =>
  Object.fromEntries(
    (await jj.bookmark.list())
      .filter(({ remote }) => !remote)
      .map(({ name, changeId }) => [name, changeId])
  );
const remote = async () =>
  Object.fromEntries(
    (await jj.bookmark.list({ allRemotes: true }))
      .filter((b) => b.remote)
      .map((b) => [b.name, b.commitId])
  );
const commitOf = async (changeId) => (await jj.show({ change: changeId })).commitId;
const read = (file) => fs.readFileSync(path.join(copy(), file), 'utf8');

let warn;
beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-bookmarks-'));
  fs.mkdirSync(source());
  run(base, 'init', '-q', '--bare', '-b', 'main', 'r.git');
  run(bare(), 'config', 'http.receivepack', 'true');
  run(source(), 'init', '-q', '-b', 'main');
  for (const n of [1, 2, 3]) {
    fs.writeFileSync(path.join(source(), 'a.txt'), `a${n}\n`);
    run(source(), 'add', '.');
    run(source(), 'commit', '-qm', `c${n}`);
  }
  run(source(), 'push', '-q', bare(), 'main');
  server = nodeHttp.createServer((request, response) => {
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
  run(base, 'clone', '-q', bare(), 'copy');
  run(copy(), 'remote', 'set-url', 'origin', url);
  jj = await open();
  await jj.git.init({ userName: 'Me', userEmail: 'me@example.com' });
});

afterEach(async () => {
  warn.mockRestore();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(base, { recursive: true, force: true });
});

describe('the names of remote bookmarks', () => {
  it('are there after git.init() and after git.clone()', async () => {
    const tip = run(source(), 'rev-parse', 'main');
    expect(await remote()).toEqual({ 'origin/main': tip });
    expect(await local()).toEqual({});
    for (const name of ['origin/main', 'main@origin', '"main"@origin', `main@'origin'`]) {
      expect(await named(name)).toEqual([tip]);
    }
    const { directory } = await jj.git.clone({ url, dir: 'inner' });
    const inner = await open(directory);
    expect((await inner.log({ revset: 'main@origin' }))[0].commitId).toBe(tip);
  });

  it('come after tags and local bookmarks of the same text', async () => {
    await jj.write({ path: 'x.txt', data: 'x' });
    await jj.describe({ message: 'mine' });
    const me = (await jj.status()).workingCopy.changeId;
    const tip = run(source(), 'rev-parse', 'main');
    await jj.bookmark.set({ name: 'origin/main', changeId: me });
    expect((await jj.log({ revset: 'origin/main' }))[0].changeId).toBe(me);
    expect(await named('main@origin')).toEqual([tip]);
    // And a local one with the name of the remote.
    await jj.bookmark.set({ name: 'origin', changeId: me });
    expect((await jj.log({ revset: 'origin' }))[0].changeId).toBe(me);
    await jj.tag.create({
      name: 'origin/main',
      changeId: (await jj.log({ limit: 9 })).at(-1).changeId,
    });
    expect((await jj.log({ revset: 'origin/main' }))[0].changeId).not.toBe(me);
  });

  it('can have slashes, in the branch and in the remote', async () => {
    const one = push('fix/a/b', 'b.txt', 'b', 'main');
    await jj.git.fetch({ remote: 'origin' });
    for (const name of ['origin/fix/a/b', 'fix/a/b@origin'])
      expect(await named(name)).toEqual([one]);

    await jj.git.remote.add({ name: 'team/one', url });
    await jj.git.remote.add({ name: 'team', url });
    await jj.git.fetch({ remote: 'team/one' });
    await jj.git.fetch({ remote: 'team' });
    for (const name of ['team/one/fix/a/b', 'fix/a/b@team/one', 'team/fix/a/b', 'fix/a/b@team']) {
      expect(await named(name)).toEqual([one]);
    }
    // The branches of `team/one` are no branches of `team`, and it does not prune them.
    expect(Object.keys(await remote()).sort()).toEqual([
      ...['origin/fix/a/b', 'origin/main', 'team/fix/a/b', 'team/main'],
      ...['team/one/fix/a/b', 'team/one/main'],
    ]);
    expect(refs()['refs/remotes/team/one/main']).toBe(run(source(), 'rev-parse', 'main'));
  });

  it('say so when a remote and a branch with slashes read the same', async () => {
    const files = {
      'repo/store/bookmarks.json': { version: 1, local: {}, remote: {}, tracked: {} },
      'repo/store/remote-bookmarks.json': {
        remotes: {
          a: { 'b/c': { changeId: '1'.repeat(32), commitId: '1'.repeat(40) } },
          'a/b': { c: { changeId: '2'.repeat(32), commitId: '2'.repeat(40) } },
        },
      },
    };
    const store = new BookmarkStore({ read: async (name) => files[name] });
    await store.load();
    expect(store.findRemote('a/b/c')).toHaveLength(2);
    expect(store.findRemote('c', 'a/b')).toEqual(['2'.repeat(32)]);

    const file = path.join(copy(), '.jj/repo/store/remote-bookmarks.json');
    fs.writeFileSync(file, JSON.stringify(files['repo/store/remote-bookmarks.json']));
    jj = await open();
    await expect(jj.log({ revset: 'a/b/c' })).rejects.toMatchObject({
      code: 'AMBIGUOUS_ID',
      context: { suggestion: expect.stringContaining('main@origin') },
    });
  });

  it('leave `@` and operators as they were', async () => {
    const at = await named('@');
    expect(await named('@ & all()')).toEqual(at);
    await expect(jj.log({ revset: 'main @origin' })).rejects.toMatchObject({
      code: 'INVALID_REVSET',
    });
    await expect(jj.log({ revset: 'nothing@origin' })).rejects.toMatchObject({
      code: 'INVALID_REVSET',
      message: expect.stringContaining('nothing@origin'),
    });
    expect(await named('main@origin | @')).toHaveLength(2);
  });
});

describe('git.fetch()', () => {
  it('gets all branches, and log() answers as before', async () => {
    const before = await named('all()');
    const main = push('main', 'b.txt', 'b');
    const fix = push('fix', 'c.txt', 'c', 'main');
    const result = await jj.git.fetch();
    expect(result).toEqual({
      fetchedRefs: [
        { name: 'refs/remotes/origin/fix', oid: fix },
        { name: 'refs/remotes/origin/main', oid: main },
      ],
      updatedRefs: ['refs/remotes/origin/fix', 'refs/remotes/origin/main'],
    });
    expect(await remote()).toEqual({ 'origin/main': main, 'origin/fix': fix });
    expect(await named('all()')).toEqual(before);
    expect(await named('fix@origin')).toEqual([fix]);
    expect((await named('remote_branches("origin/*")')).sort()).toEqual([main, fix].sort());
    expect(await named('all()')).toEqual(before);
    expect((await jj.show({ change: 'fix@origin' })).description).toBe('fix: c.txt');
    expect(await jj.read({ path: 'c.txt', changeId: 'origin/fix', encoding: 'utf-8' })).toBe('c');
  });

  it('has the change ID that jj gives the commit', async () => {
    const commitId = 'f1bc0e32f537a87585c87b4168748b8f11132397';
    const { changeIdOfCommit } = await import('../../src/utils/id-generation.js');
    expect(changeIdOfCommit(commitId)).toBe('e9c4c888f1d12e1682de13a1ae15ecaf');
  });

  it('works with `refs` as before, and prunes nothing then', async () => {
    push('gone', 'c.txt', 'c', 'main');
    await jj.git.fetch({ remote: 'origin' });
    run(bare(), 'branch', '-D', 'gone');
    const main = push('main', 'b.txt', 'b');
    const result = await jj.git.fetch({ remote: 'origin', refs: ['main'] });
    expect(result.fetchedRefs).toEqual([{ name: 'refs/remotes/origin/main', oid: main }]);
    expect(Object.keys(await remote()).sort()).toEqual(['origin/gone', 'origin/main']);
    expect((await jj.git.fetch({ remote: 'origin' })).prunedRefs).toEqual([
      'refs/remotes/origin/gone',
    ]);
    expect(Object.keys(await remote())).toEqual(['origin/main']);
  });

  it('takes everything away when the remote has no branches any more', async () => {
    run(bare(), 'update-ref', '-d', 'refs/heads/main');
    const { prunedRefs } = await jj.git.fetch({ remote: 'origin' });
    expect(prunedRefs).toEqual(['refs/remotes/origin/main']);
    expect([await remote(), refs()]).toEqual([{}, {}]);
  });

  it('says so when the default branch of the remote does not exist', async () => {
    run(bare(), 'branch', '-m', 'main', 'other');
    run(bare(), 'symbolic-ref', 'HEAD', 'refs/heads/nothing');
    const before = refs();
    await expect(jj.git.fetch({ remote: 'origin' })).rejects.toMatchObject({
      code: 'FETCH_FAILED',
      message: expect.stringContaining('default branch'),
    });
    expect(refs()).toEqual(before);
  });

  it('moves no local bookmark that does not track it', async () => {
    const tip = (await jj.log({ revset: 'main@origin' }))[0].changeId;
    await jj.bookmark.set({ name: 'main', changeId: tip });
    push('main', 'b.txt', 'b');
    expect((await jj.git.fetch({ remote: 'origin' })).moved).toBeUndefined();
    expect(await local()).toEqual({ main: tip });
  });
});

it('remote_branches() reads what the branches have in common once', async () => {
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(source(), `${i}.txt`), `${i}`);
  push('main', 'b.txt', 'b');
  const branches = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];
  for (const name of branches) push(name, `of-${name}.txt`, name, 'main');
  fetchWithGit();
  run(copy(), 'repack', '-adq');
  await jj.git.import();

  let reads = 0;
  const promises = Object.create(fs.promises, {
    readFile: {
      value: (file, ...rest) => {
        if (String(file).endsWith('.idx')) reads++;
        return fs.promises.readFile(file, ...rest);
      },
    },
  });
  const counted = await createJJ({ fs: { ...fs, promises }, dir: copy(), git });
  await counted.log({ revset: 'b1@origin' });
  const one = reads;
  const all = await counted.log({ revset: 'remote_branches("origin/b*")' });
  expect(all.map(({ description }) => description.slice(0, 2)).sort()).toEqual(branches);
  for (const { fileSnapshot } of all) expect(Object.keys(fileSnapshot)).toHaveLength(23);
  expect(reads - one).toBeLessThanOrEqual(one);
});

describe('a bookmark that tracks one', () => {
  beforeEach(async () => {
    await jj.bookmark.track({ name: 'main', remote: 'origin' });
  });

  it('is made by bookmark.track(), and goes on with the remote', async () => {
    const tip = run(source(), 'rev-parse', 'main');
    expect(await commitOf((await local()).main)).toBe(tip);
    const next = push('main', 'b.txt', 'b');
    expect((await jj.git.fetch({ remote: 'origin' })).moved).toEqual(['main']);
    expect(await commitOf((await local()).main)).toBe(next);
    // Also to a commit that replaces the last one.
    run(source(), 'checkout', '-q', 'main~2');
    const forced = push('main', 'c.txt', 'c', 'HEAD');
    expect((await jj.git.fetch({ remote: 'origin' })).moved).toEqual(['main']);
    expect(await commitOf((await local()).main)).toBe(forced);
    // The branch in Git is where it was. git.import() does not take the bookmark back there.
    await jj.git.import();
    expect(await commitOf((await local()).main)).toBe(forced);
    await jj.new({ parents: ['main'] });
    await jj.git.export();
    expect(run(copy(), 'rev-parse', 'main^')).toBe(forced);
    expect(Object.keys(refs('refs/heads'))).toEqual(['refs/heads/main']);
  });

  it('stays when it was moved on both sides, and when it is ahead', async () => {
    await jj.write({ path: 'mine.txt', data: 'mine' });
    await jj.describe({ message: 'mine' });
    await jj.bookmark.move({ name: 'main', to: '@' });
    const mine = (await local()).main;
    expect(await jj.git.fetch({ remote: 'origin' })).not.toHaveProperty('diverged');
    push('main', 'b.txt', 'b');
    const result = await jj.git.fetch({ remote: 'origin' });
    expect(result.diverged).toEqual(['main']);
    expect(result).not.toHaveProperty('moved');
    expect((await local()).main).toBe(mine);

    await jj.new({ parents: ['main', 'main@origin'], message: 'both' });
    await jj.bookmark.move({ name: 'main', to: '@' });
    await jj.git.export();
    const pushed = await jj.git.push({ remote: 'origin', refs: ['main'] });
    expect(pushed.rejectedRefs).toEqual([]);
    expect(run(bare(), 'rev-list', '--count', 'main')).toBe('6');
    expect((await remote())['origin/main']).toBe(run(bare(), 'rev-parse', 'main'));
    expect(await named('main@origin')).toEqual(await named('main'));
  });

  it('goes when the remote deleted the branch, unless the user moved it', async () => {
    push('one', 'b.txt', 'b', 'main');
    push('two', 'c.txt', 'c', 'main');
    await jj.git.fetch({ remote: 'origin' });
    for (const name of ['one', 'two']) await jj.bookmark.track({ name, remote: 'origin' });
    await jj.git.export();
    const { one } = await local();
    await jj.bookmark.move({ name: 'two', to: '@' });
    for (const name of ['one', 'two']) run(bare(), 'branch', '-D', name);
    const result = await jj.git.fetch({ remote: 'origin' });
    expect(result.deleted).toEqual(['one']);
    expect(result.diverged).toEqual(['two']);
    expect(Object.keys(await local())).toEqual(['main', 'two']);
    // Its branch in Git is still there, and git.import() does not bring it back.
    expect(refs('refs/heads')).toHaveProperty(['refs/heads/one']);
    await jj.git.import();
    expect(await local()).not.toHaveProperty('one');
    // The commit is still there.
    expect((await jj.show({ change: one })).description).toBe('one: b.txt');
  });

  it('was moved when the user changed its commit, and the remote still has the old one', async () => {
    const tip = run(source(), 'rev-parse', 'main');
    await jj.edit({ changeId: 'main' });
    await jj.write({ path: 'a.txt', data: 'better' });
    await jj.describe({ message: 'better' });
    const { main } = await local();
    expect(await commitOf(main)).not.toBe(tip);
    expect(await named('main@origin')).toEqual([tip]);
    expect((await jj.show({ change: 'main@origin' })).description).toBe('c3');
    push('main', 'b.txt', 'b');
    expect((await jj.git.fetch({ remote: 'origin' })).diverged).toEqual(['main']);
    expect((await local()).main).toBe(main);
    // Both are on top of the commit before it.
    const { conflicts } = await jj.merge({ source: 'main@origin' });
    expect(conflicts.map(({ path: file }) => file)).toEqual(['a.txt']);
    expect(read('b.txt')).toBe('b');
  });

  it('stays deleted when the user deleted it', async () => {
    await jj.bookmark.delete({ name: 'main' });
    push('main', 'b.txt', 'b');
    expect(await jj.git.fetch({ remote: 'origin' })).not.toHaveProperty('created');
    expect(await local()).toEqual({});
  });

  it('goes on with git.import() after a fetch with Git', async () => {
    const next = push('main', 'b.txt', 'b');
    fetchWithGit();
    const { moved } = await jj.git.import();
    expect(moved).toEqual(['main']);
    expect(await commitOf((await local()).main)).toBe(next);
    expect((await remote())['origin/main']).toBe(next);
  });
});

describe('the branch that is checked out', () => {
  // No file is executable on disk there.
  const onWindows = process.platform === 'win32';
  // Without the .gitignore that git.init() made.
  const status = () => run(copy(), 'status', '--porcelain', '--', '.', ':!.gitignore');
  const inNextCommit = () => {
    fs.writeFileSync(path.join(copy(), 'z.txt'), 'z');
    run(copy(), 'add', 'z.txt');
    run(copy(), 'commit', '-qm', 'with Git');
    return run(copy(), 'ls-tree', '-r', 'HEAD')
      .split('\n')
      .map((line) => line.replace(/ blob \w+\t/, ' '));
  };
  const change = (base = 'main') => {
    run(source(), 'checkout', '-q', '--detach', base);
    const at = (name) => path.join(source(), name);
    fs.writeFileSync(at('g'), 'g');
    fs.writeFileSync(at('run.sh'), '#!/bin/sh');
    fs.writeFileSync(at('a.txt'), 'theirs\n');
    run(source(), 'add', '.');
    if (!onWindows) run(source(), 'update-index', '--chmod=+x', 'run.sh');
    run(source(), 'rm', '-q', 'gone.txt');
    run(source(), 'commit', '-qm', 'theirs');
    run(source(), 'push', '-q', '-f', bare(), 'HEAD:main');
    return run(source(), 'rev-parse', 'HEAD');
  };
  const all = ['100644 a.txt', '100644 g', `${onWindows ? 100644 : 100755} run.sh`, '100644 z.txt'];
  const main = () => run(copy(), 'rev-parse', 'main');
  let was;
  beforeEach(async () => {
    push('main', 'gone.txt', 'gone');
    fs.rmSync(copy(), { recursive: true });
    run(base, 'clone', '-q', bare(), 'copy');
    run(copy(), 'remote', 'set-url', 'origin', url);
    jj = await open();
    await jj.git.init({ userName: 'Me', userEmail: 'me@example.com' });
    await jj.git.import();
    await jj.bookmark.track({ name: 'main', remote: 'origin' });
    was = main();
    warn.mockClear();
  });

  it('waits for new() after a fetch', async () => {
    const theirs = change();
    expect((await jj.git.fetch({ remote: 'origin' })).moved).toEqual(['main']);
    expect((await jj.git.export()).left).toMatchObject([
      { ref: 'refs/heads/main', commitId: was, bookmarkCommitId: theirs },
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("new({ parents: ['main'] })"));
    expect([main(), status()]).toEqual([was, '']);

    warn.mockClear();
    await jj.new({ parents: ['main'] });
    await jj.git.export();
    expect(warn).not.toHaveBeenCalled();
    expect([run(copy(), 'rev-parse', 'main^'), status()]).toEqual([theirs, '']);
    await jj.write({ path: 'mine.txt', data: 'mine' });
    await jj.describe({ message: 'mine' });
    expect(run(copy(), 'show', '--name-only', '--format=')).toBe('mine.txt');
    expect(status()).toBe('');
    const files = inNextCommit();
    expect(files).toEqual(expect.arrayContaining(all));
    expect(files).not.toContain('100644 gone.txt');
  });

  it('waits for rebase() with work that changed the same file', async () => {
    await jj.write({ path: 'a.txt', data: 'mine\n' });
    await jj.describe({ message: 'mine' });
    change();
    await jj.git.fetch({ remote: 'origin' });
    expect((await jj.git.export()).left).toHaveLength(1);
    expect(status()).toBe('');
    await jj.rebase({ source: '@', destination: 'main' });
    await jj.git.export();
    expect(status()).toBe('');
    expect(run(copy(), 'show', 'main:a.txt')).toMatch(/mine[^]*theirs|theirs[^]*mine/);
    expect(inNextCommit()).toEqual(expect.arrayContaining(all));
  });

  it.each(['move', 'force'])('goes where the user says with %s, with a warning', async (how) => {
    const theirs = change();
    if (how === 'move') {
      await jj.bookmark.untrack({ name: 'main' });
      await jj.git.fetch({ remote: 'origin' });
      await jj.bookmark.move({ name: 'main', to: 'origin/main' });
      await jj.git.export();
    } else {
      await jj.git.fetch({ remote: 'origin' });
      await jj.git.export({ force: 'main' });
    }
    expect(main()).toBe(theirs);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Call new({ parents })'));
    expect(status()).toContain('D  g');
    // The way that GIT_HEAD_MOVED names.
    await jj.write({ path: 'mine.txt', data: 'mine' });
    await expect(jj.describe({ message: 'mine' })).rejects.toMatchObject({
      code: 'GIT_HEAD_MOVED',
    });
    await jj.git.import();
    await jj.new({ parents: ['main'] });
    expect(status()).not.toMatch(/ (g|run.sh|a.txt|gone.txt)$/m);
    expect(run(copy(), 'diff', '--cached', '--name-only')).toBe('');
    const files = inNextCommit();
    expect(files).toEqual(expect.arrayContaining(all));
    expect(files).not.toContain('100644 gone.txt');
  });

  it.each(['core.bare', 'no index'])('goes along without files: %s', async (kind) => {
    const theirs = change();
    if (kind === 'core.bare') run(copy(), 'config', 'core.bare', 'true');
    else fs.unlinkSync(path.join(copy(), '.git/index'));
    await jj.git.fetch({ remote: 'origin' });
    expect(await jj.git.export()).not.toHaveProperty('left');
    expect(main()).toBe(theirs);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('a commit made with Git on a branch whose bookmark tracks a remote', () => {
  /** With Git, in the clone. */
  const commit = (branch, file = 'mine.txt') => {
    const back = run(copy(), 'symbolic-ref', '--short', 'HEAD');
    if (branch !== back) run(copy(), 'switch', '-q', branch);
    fs.writeFileSync(path.join(copy(), file), 'mine');
    run(copy(), 'add', file);
    run(copy(), 'commit', '-qm', 'with Git');
    const made = run(copy(), 'rev-parse', 'HEAD');
    if (branch !== back) run(copy(), 'switch', '-q', back);
    return made;
  };
  const isOnBranch = (branch, commitId) =>
    spawnSync('git', ['merge-base', '--is-ancestor', commitId, branch], { cwd: copy(), env })
      .status === 0;
  const tracked = async (...names) => {
    for (const name of names) await jj.bookmark.track({ name, remote: 'origin' });
  };
  beforeEach(async () => {
    push('other', 'o.txt', 'o', 'main');
    await jj.git.fetch({ remote: 'origin' });
    run(copy(), 'branch', '-q', 'other', 'origin/other');
  });

  it.each([
    ['main', true],
    ['main', false],
    ['other', true],
    ['other', false],
  ])('stays on %s, git.import() before: %s', async (name, isImported) => {
    if (isImported) await jj.git.import();
    await tracked('main', 'other');
    const mine = commit(name);
    const theirs = push(name, 'b.txt', 'b');
    const result = await jj.git.fetch({ remote: 'origin' });
    expect(result.diverged).toEqual([name]);
    expect(result).not.toHaveProperty('moved');
    await jj.git.export();
    expect(isOnBranch(name, mine)).toBe(true);
    await jj.git.import();
    expect(await commitOf((await local())[name])).toBe(mine);
    expect(await named('all()')).toContain(mine);
    expect(await named(`${name}@origin`)).toEqual([theirs]);
    await jj.git.export();
    expect(isOnBranch(name, mine)).toBe(true);
    // And it can be merged.
    await jj.new({ parents: [name, `${name}@origin`] });
    expect([read('mine.txt'), read('b.txt')]).toEqual(['mine', 'b']);
  });

  it.each(['main', 'other'])('stays on %s when it comes after the fetch', async (name) => {
    await jj.git.import();
    await tracked('main', 'other');
    push(name, 'b.txt', 'b');
    expect((await jj.git.fetch({ remote: 'origin' })).moved).toEqual([name]);
    const mine = commit(name);
    const { left } = await jj.git.export();
    expect(left).toMatchObject([{ ref: `refs/heads/${name}`, commitId: mine }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('git.import()'));
    expect(isOnBranch(name, mine)).toBe(true);
    await jj.git.import();
    expect(await commitOf((await local())[name])).toBe(mine);
  });

  it('stays when undo() took the bookmark back', async () => {
    await tracked('other');
    push('other', 'b.txt', 'b');
    await jj.git.fetch({ remote: 'origin' });
    const mine = commit('other');
    await jj.undo();
    await jj.git.export();
    expect(isOnBranch('other', mine)).toBe(true);
  });

  it('stays when the remote deleted the branch', async () => {
    await jj.git.import();
    await tracked('main', 'other');
    const mine = commit('other');
    run(bare(), 'branch', '-D', 'other');
    const result = await jj.git.fetch({ remote: 'origin' });
    expect(result.diverged).toEqual(['other']);
    expect(result).not.toHaveProperty('deleted');
    expect((await jj.git.import()).imported).toContain('other');
    expect(await commitOf((await local()).other)).toBe(mine);

    // And when it comes after that.
    push('third', 't.txt', 't', 'main');
    await jj.git.fetch({ remote: 'origin' });
    await tracked('third');
    await jj.git.export();
    run(bare(), 'branch', '-D', 'third');
    expect((await jj.git.fetch({ remote: 'origin' })).deleted).toEqual(['third']);
    const late = commit('third', 'late.txt');
    await jj.git.import();
    expect(await commitOf((await local()).third)).toBe(late);
  });

  it.each(['nothing', 'new()', 'rebase()'])('made here stays on main, then %s', async (then) => {
    await jj.git.import();
    await tracked('main');
    await jj.new({ message: 'mywork' });
    await jj.write({ path: 'mine.txt', data: 'mine' });
    await jj.describe({ message: 'mywork' });
    const theirs = push('main', 'g.txt', 'g');
    expect((await jj.git.fetch({ remote: 'origin' })).moved).toEqual(['main']);
    if (then === 'new()') await jj.new({ parents: ['@', 'origin/main'], message: 'both' });
    if (then === 'rebase()') await jj.rebase({ source: '@', destination: 'origin/main' });
    const mine = run(copy(), 'rev-parse', 'HEAD');
    warn.mockClear();
    const { left } = await jj.git.export();
    expect(run(copy(), 'rev-parse', 'main')).toBe(mine);
    expect(left).toMatchObject([{ ref: 'refs/heads/main', commitId: mine }]);
    // Once it has both, nothing is wrong.
    if (then === 'nothing') {
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('rebase()'));
    } else expect(warn).not.toHaveBeenCalled();
    expect(run(copy(), 'status', '--porcelain')).not.toContain('g.txt');
    await jj.describe({ message: 'goes on' });

    if (then === 'nothing') await jj.rebase({ source: '@', destination: 'origin/main' });
    await jj.bookmark.move({ name: 'main', to: '@' });
    await jj.git.export();
    for (const file of ['g.txt', 'mine.txt'])
      expect(run(copy(), 'show', `main:${file}`)).toBeTruthy();
    expect(isOnBranch('main', theirs)).toBe(true);
  });

  it('made here stays on a branch that is not checked out', async () => {
    await jj.git.import();
    await tracked('other');
    await jj.new({ parents: ['other'], message: 'mywork' });
    await jj.write({ path: 'mine.txt', data: 'mine' });
    const { changeId } = await jj.describe({ message: 'mywork' });
    const mine = await commitOf(changeId);
    run(copy(), 'update-ref', 'refs/heads/other', mine);
    push('other', 'g.txt', 'g');
    expect((await jj.git.fetch({ remote: 'origin' })).moved).toEqual(['other']);
    expect((await jj.git.export()).left).toContainEqual(
      expect.objectContaining({ ref: 'refs/heads/other', commitId: mine })
    );
    expect(isOnBranch('other', mine)).toBe(true);
  });

  it('is not needed to follow a remote that was forced twice', async () => {
    await jj.git.import();
    await tracked('other');
    for (const file of ['x.txt', 'y.txt']) {
      run(source(), 'checkout', '-q', '--detach', 'main');
      const forced = push('other', file, 'x', 'HEAD');
      await jj.git.fetch({ remote: 'origin' });
      if (file === 'x.txt') continue;
      expect(await jj.git.export()).not.toHaveProperty('left');
      expect(run(copy(), 'rev-parse', 'other')).toBe(forced);
    }
  });

  it('stays after undo() of git.import()', async () => {
    await jj.git.import();
    const before = (await local()).other;
    const mine = commit('other');
    await jj.git.import();
    await jj.undo();
    expect((await local()).other).toBe(before);
    expect((await jj.git.export()).left).toMatchObject([{ commitId: mine }]);
    expect(isOnBranch('other', mine)).toBe(true);
    // The user can still say so.
    await jj.git.export({ force: 'other' });
    expect(isOnBranch('other', mine)).toBe(false);
  });

  it('stays when bookmark.track() comes after it', async () => {
    const mine = commit('other');
    const result = await jj.bookmark.track({ name: 'other', remote: 'origin' });
    expect(result.suggestion).toContain('git.import()');
    expect(await local()).toEqual({});
    await jj.git.export();
    expect(isOnBranch('other', mine)).toBe(true);
    await jj.git.import();
    expect(await commitOf((await local()).other)).toBe(mine);
  });

  it('does not hinder branches that are only behind, or at work that was done here', async () => {
    await tracked('main');
    await jj.write({ path: 'here.txt', data: 'here' });
    await jj.describe({ message: 'here' });
    const next = push('main', 'b.txt', 'b');
    expect((await jj.git.fetch({ remote: 'origin' })).moved).toEqual(['main']);
    expect(await commitOf((await local()).main)).toBe(next);
    push('other', 'b.txt', 'b');
    const newest = push('other', 'b.txt', 'b2');
    fetchWithGit();
    await jj.git.import();
    await jj.bookmark.delete({ name: 'other' });
    await tracked('other');
    expect(await commitOf((await local()).other)).toBe(newest);
    await jj.git.import();
    expect(await commitOf((await local()).other)).toBe(newest);
    await jj.git.export();
    expect(refs('refs/heads')['refs/heads/other']).toBe(newest);
  });
});

describe('what comes after a fetch', () => {
  const both = async () => {
    await jj.write({ path: 'mine.txt', data: 'mine' });
    await jj.describe({ message: 'mine' });
    return push('main', 'b.txt', 'b');
  };

  it.each(['origin/main', 'main@origin'])('merges %s', async (name) => {
    await both();
    await jj.git.fetch({ remote: 'origin' });
    const before = await named('all()');
    expect(await jj.merge({ source: name, dryRun: true })).toMatchObject({ conflicts: [] });
    expect(await named('all()')).toEqual(before);
    const result = await jj.merge({ source: name });
    expect(result.conflicts).toEqual([]);
    expect(await commitOf(result.base)).toBe(run(source(), 'rev-parse', 'main~'));
    expect([read('mine.txt'), read('b.txt'), read('a.txt')]).toEqual(['mine', 'b', 'a3\n']);
  });

  it('merges with new(), like git pull', async () => {
    const theirs = await both();
    await jj.git.fetch({ remote: 'origin' });
    await jj.new({ parents: ['@', 'origin/main'], message: 'merge' });
    expect([read('mine.txt'), read('b.txt')]).toEqual(['mine', 'b']);
    await jj.write({ path: 'more.txt', data: 'more' });
    await jj.describe({ message: 'merge' });
    expect(run(copy(), 'rev-list', '--count', 'HEAD')).toBe('6');
    expect(run(copy(), 'rev-parse', 'HEAD^2')).toBe(theirs);
  });

  it('finds the base in the history of both, and a real conflict', async () => {
    push('main', 'a.txt', 'theirs\n');
    push('main', 'b.txt', 'b');
    await jj.write({ path: 'a.txt', data: 'mine\n' });
    await jj.git.fetch({ remote: 'origin' });
    const { conflicts } = await jj.merge({ source: 'origin/main' });
    expect(conflicts.map((conflict) => conflict.path)).toEqual(['a.txt']);
    expect(read('b.txt')).toBe('b');
  });

  it('rebases onto it', async () => {
    const theirs = await both();
    await jj.git.fetch({ remote: 'origin' });
    await jj.rebase({ source: '@', destination: 'origin/main' });
    expect(run(copy(), 'rev-parse', 'HEAD~')).toBe(theirs);
    expect([read('mine.txt'), read('b.txt')]).toEqual(['mine', 'b']);
  });

  it('takes a bookmark, a tag and the working copy there', async () => {
    const theirs = push('main', 'b.txt', 'b');
    await jj.git.fetch({ remote: 'origin' });
    await jj.bookmark.create({ name: 'here', changeId: 'main@origin' });
    await jj.bookmark.set({ name: 'main', changeId: '@' });
    await jj.bookmark.move({ name: 'main', to: 'origin/main' });
    await jj.tag.create({ name: 'v1', changeId: 'origin/main' });
    await jj.new({ parents: ['origin/main'] });
    expect(read('b.txt')).toBe('b');
    jj = await open();
    for (const name of ['here', 'main', 'v1', '@-']) expect(await named(name)).toEqual([theirs]);
    expect(await named('all()')).toContain(theirs);
  });

  it('knows a commit that was pushed from here as the same change', async () => {
    await jj.write({ path: 'mine.txt', data: 'mine' });
    await jj.describe({ message: 'mine' });
    const me = (await jj.status()).workingCopy.changeId;
    await jj.bookmark.set({ name: 'mine', changeId: me });
    await jj.git.export();
    await jj.git.push({ remote: 'origin', refs: ['mine'] });
    expect((await jj.log({ revset: 'mine@origin' }))[0].changeId).toBe(me);
    const pushed = await commitOf(me);
    await jj.describe({ message: 'mine, better' });
    // The remote still has the commit before.
    const [there] = await jj.log({ revset: 'mine@origin' });
    expect(there).toMatchObject({ commitId: pushed, description: 'mine' });
    expect(there.changeId).not.toBe(me);
  });

  it('exports no remote bookmarks, and split() leaves them alone', async () => {
    push('fix', 'c.txt', 'c', 'main');
    await jj.git.fetch({ remote: 'origin' });
    const { exported } = await jj.git.export();
    expect(exported).toEqual([]);
    expect(Object.keys(refs('refs/heads'))).toEqual(['refs/heads/main']);

    await jj.write({ path: '1.txt', data: '1' });
    await jj.write({ path: '2.txt', data: '2' });
    await jj.describe({ message: 'two files' });
    await jj.bookmark.set({ name: 'mine', changeId: '@' });
    await jj.git.export();
    await jj.git.push({ remote: 'origin', refs: ['mine'] });
    const before = (await remote())['origin/mine'];
    await jj.split({ changeId: '@', description1: 'one', description2: 'two', paths: ['1.txt'] });
    expect((await remote())['origin/mine']).toBe(before);
  });

  it('says when a shallow clone has no common commit', async () => {
    push('main', 'b.txt', 'b');
    const shallow = path.join(base, 'shallow');
    run(
      base,
      'clone',
      '-q',
      '--depth=1',
      '--no-single-branch',
      pathToFileURL(bare()).href,
      'shallow'
    );
    run(shallow, 'remote', 'set-url', 'origin', url);
    jj = await open(shallow);
    await jj.git.init({ userName: 'Me', userEmail: 'me@example.com' });
    await jj.write({ path: 'mine.txt', data: 'mine' });
    run(source(), 'checkout', '-q', 'main~1');
    push('other', 'c.txt', 'c', 'HEAD');
    await jj.git.fetch({ remote: 'origin', depth: 1 });
    await expect(jj.merge({ source: 'other@origin' })).rejects.toMatchObject({
      code: 'MERGE_ERROR',
      context: { suggestion: expect.stringContaining('depth') },
    });
    await jj.git.fetch({ remote: 'origin', depth: 10 });
    expect((await jj.merge({ source: 'other@origin' })).conflicts).toEqual([]);
  });
});

describe('undo() of a fetch', () => {
  it('takes back bookmarks and refs, and redo() brings them again', async () => {
    await jj.bookmark.track({ name: 'main', remote: 'origin' });
    push('gone', 'c.txt', 'c', 'main');
    await jj.git.fetch({ remote: 'origin' });
    run(copy(), 'pack-refs', '--all');
    const before = [await remote(), await local(), refs()];
    run(bare(), 'branch', '-D', 'gone');
    push('main', 'b.txt', 'b');
    push('fresh/one', 'd.txt', 'd', 'main');
    const result = await jj.git.fetch({ remote: 'origin' });
    const after = [await remote(), await local(), refs()];
    expect(result.prunedRefs).toHaveLength(1);
    expect(after).not.toEqual(before);

    for (let round = 0; round < 2; round++) {
      const undone = await jj.undo();
      expect(undone.restoredState).not.toHaveProperty('leftRefs');
      expect([await remote(), await local(), refs()]).toEqual(before);
      await jj.redo();
      expect([await remote(), await local(), refs()]).toEqual(after);
    }
    await jj.undo();
    expect((await jj.git.fetch({ remote: 'origin' })).moved).toEqual(['main']);
    expect([await remote(), await local(), refs()]).toEqual(after);
  });

  it('leaves refs that Git moved since, and says which', async () => {
    push('fix', 'c.txt', 'c', 'main');
    await jj.git.fetch({ remote: 'origin' });
    const main = run(source(), 'rev-parse', 'main');
    push('main', 'b.txt', 'b');
    push('fix', 'd.txt', 'd');
    const old = (await remote())['origin/fix'];
    await jj.git.fetch({ remote: 'origin' });
    const newest = push('main', 'b.txt', 'b2');
    fetchWithGit('main');

    const { restoredState } = await jj.undo();
    expect(restoredState.leftRefs).toEqual([{ ref: 'refs/remotes/origin/main', commitId: newest }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('refs/remotes/origin/main'));
    expect(refs()).toEqual({ 'refs/remotes/origin/main': newest, 'refs/remotes/origin/fix': old });
    expect((await remote())['origin/main']).toBe(main);
    // The next one sees it.
    await jj.git.import();
    expect((await remote())['origin/main']).toBe(newest);
  });

  it('goes back over several with operations.restore(), and operations.at() shows the past', async () => {
    const start = (await jj.operations.list()).at(-1).id;
    const before = await remote();
    push('main', 'b.txt', 'b');
    await jj.git.fetch({ remote: 'origin' });
    push('main', 'b.txt', 'b2');
    await jj.git.fetch({ remote: 'origin' });
    const then = await jj.operations.at({ operation: start });
    expect((await then.log({ revset: 'main@origin' }))[0].commitId).toBe(before['origin/main']);
    await jj.operations.restore({ operation: start });
    expect(await remote()).toEqual(before);
    expect(refs()).toEqual({ 'refs/remotes/origin/main': before['origin/main'] });
  });

  it('is not possible for a push', async () => {
    await jj.write({ path: 'mine.txt', data: 'mine' });
    await jj.bookmark.set({ name: 'mine', changeId: '@' });
    await jj.git.export();
    await jj.git.push({ remote: 'origin', refs: ['mine'] });
    await expect(jj.undo()).rejects.toMatchObject({ code: 'CANNOT_UNDO' });
  });
});

describe('a branch and a folder of the same name', () => {
  const state = async () => [await remote(), refs()];
  beforeEach(async () => {
    push('a', 'a1.txt', '1', 'main');
    await jj.git.fetch({ remote: 'origin' });
  });
  const swap = (from, to) => {
    run(bare(), 'branch', '-D', from);
    run(source(), 'switch', '-q', 'main');
    run(source(), 'branch', '-D', from);
    return push(to, 'a2.txt', '2', 'main');
  };

  it.each([false, true])('take turns, with packed refs: %s', async (isPacked) => {
    const pack = () => isPacked && run(copy(), 'pack-refs', '--all');
    const states = [await state()];
    for (const [from, to] of [
      ['a', 'a/b/c'],
      ['a/b/c', 'a'],
      ['a', 'a/b'],
    ]) {
      pack();
      const tip = swap(from, to);
      const { prunedRefs } = await jj.git.fetch({ remote: 'origin' });
      expect(prunedRefs).toEqual([`refs/remotes/origin/${from}`]);
      states.push(await state());
      expect(states.at(-1)[0]).toEqual({
        [`origin/${to}`]: tip,
        'origin/main': expect.any(String),
      });
      expect(run(copy(), 'fsck', '--no-dangling')).toBe('');
    }
    pack();
    for (const i of [2, 1, 0]) {
      expect((await jj.undo()).restoredState).not.toHaveProperty('leftRefs');
      expect(await state()).toEqual(states[i]);
    }
    for (const i of [1, 2, 3]) {
      await jj.redo();
      expect(await state()).toEqual(states[i]);
    }
  });

  it('do so with `refs` too, and with an empty folder that somebody left', async () => {
    swap('a', 'a/b');
    await jj.git.fetch({ remote: 'origin', refs: ['a/b'] });
    expect(Object.keys(refs())).toEqual(['refs/remotes/origin/a/b', 'refs/remotes/origin/main']);
    fs.mkdirSync(path.join(copy(), '.git/refs/remotes/origin/x/y'), { recursive: true });
    const tip = push('x', 'x.txt', 'x', 'main');
    await jj.git.fetch({ remote: 'origin' });
    expect((await remote())['origin/x']).toBe(tip);
  });

  it('do not stop undo() when Git made one since', async () => {
    const before = (await remote())['origin/main'];
    push('main', 'b.txt', 'b');
    run(bare(), 'branch', '-D', 'a');
    await jj.git.fetch({ remote: 'origin' });
    run(copy(), 'update-ref', 'refs/remotes/origin/a/b', 'HEAD');
    const { restoredState } = await jj.undo();
    expect(restoredState.leftRefs).toEqual([{ ref: 'refs/remotes/origin/a', commitId: null }]);
    expect(Object.keys(refs())).toEqual(['refs/remotes/origin/a/b', 'refs/remotes/origin/main']);
    expect(refs()['refs/remotes/origin/main']).toBe(before);
    await jj.undo(); // the one before it
  });
});

describe('what git.fetch() prunes', () => {
  it('is no ref that came from something else than a branch', async () => {
    const tip = run(bare(), 'rev-parse', 'main');
    run(bare(), 'update-ref', 'refs/pull/7/head', 'main');
    run(copy(), 'fetch', '-q', bare(), 'refs/pull/7/head:refs/remotes/origin/pr/7');
    run(copy(), 'update-ref', 'refs/remotes/origin/own', 'HEAD');
    for (const branch of ['by-clone', 'by-git', 'by-us']) run(source(), 'branch', branch, 'main');
    run(source(), 'push', '-q', bare(), 'by-git');
    fetchWithGit();
    run(source(), 'push', '-q', bare(), 'by-us');
    await jj.git.fetch({ remote: 'origin' });
    run(bare(), 'branch', '-D', 'by-git', 'by-us');
    await jj.git.fetch({ remote: 'origin' });
    const kept = { 'origin/main': tip, 'origin/own': tip, 'origin/pr/7': tip };
    expect(await remote()).toEqual(kept);

    // Also after a rename, which leaves the logs of Git behind.
    await jj.git.remote.rename({ oldName: 'origin', newName: 'up' });
    await jj.git.fetch({ remote: 'up' });
    expect(Object.keys(await remote())).toEqual(['up/main', 'up/own', 'up/pr/7']);
  });

  it('is a branch that Git fetched and isomorphic-jj never saw on the remote', async () => {
    push('by-git', 'c.txt', 'c', 'main');
    fetchWithGit();
    await jj.git.import();
    run(bare(), 'branch', '-D', 'by-git');
    const { prunedRefs } = await jj.git.fetch({ remote: 'origin' });
    expect(prunedRefs).toEqual(['refs/remotes/origin/by-git']);
  });

  it('is nothing that the refspec of the remote leaves out', async () => {
    push('fix', 'c.txt', 'c', 'main');
    await jj.git.fetch({ remote: 'origin' });
    run(copy(), 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
    const main = push('main', 'b.txt', 'b');
    expect(await jj.git.fetch({ remote: 'origin' })).not.toHaveProperty('prunedRefs');
    expect(Object.keys(refs())).toEqual(['refs/remotes/origin/fix', 'refs/remotes/origin/main']);
    expect((await remote())['origin/main']).toBe(main);
  });
});

describe('bookmark.list()', () => {
  it('has those of remotes only with `allRemotes`, as in jj', async () => {
    await jj.bookmark.track({ name: 'main', remote: 'origin' });
    expect((await jj.bookmark.list()).map(({ name }) => name)).toEqual(['main']);
    expect((await jj.bookmark.list({ allRemotes: true })).map(({ name }) => name)).toEqual([
      'main',
      'origin/main',
    ]);
    for (const { name } of await jj.bookmark.list()) await jj.bookmark.delete({ name });
    expect(await jj.bookmark.list()).toEqual([]);
  });
});

describe('a fetch that was killed', () => {
  it('is caught up with by the next one, wherever it stopped', async () => {
    await jj.bookmark.track({ name: 'main', remote: 'origin' });
    push('gone', 'c.txt', 'c', 'main');
    await jj.git.fetch({ remote: 'origin' });
    await jj.bookmark.track({ name: 'gone', remote: 'origin' });
    const next = push('main', 'b.txt', 'b');
    run(bare(), 'branch', '-D', 'gone');
    const start = path.join(base, 'start');
    fs.cpSync(copy(), start, { recursive: true });

    let isDone = false;
    for (let steps = 0; !isDone; steps++) {
      const dir = path.join(base, `killed-${steps}`);
      fs.cpSync(start, dir, { recursive: true });
      let left = steps;
      const promises = Object.create(fs.promises);
      for (const command of ['writeFile', 'rename', 'unlink']) {
        promises[command] = async (...args) => {
          const isMetadata = /store.(remote-)?bookmarks|git_refs|refs.remotes/.test(
            args.slice(0, 2).join(' ')
          );
          if (isMetadata && left-- <= 0) throw Object.assign(new Error('killed'), { code: 'EIO' });
          return fs.promises[command](...args);
        };
      }
      const killed = await createJJ({ fs: { ...fs, promises }, dir, git, http });
      isDone = await killed.git.fetch({ remote: 'origin' }).then(
        () => true,
        () => false
      );
      const after = await open(dir);
      await after.git.fetch({ remote: 'origin' });
      const list = await after.bookmark.list({ allRemotes: true });
      expect(list.map(({ name }) => name)).toEqual(['main', 'origin/main']);
      expect((await after.show({ change: 'main' })).commitId).toBe(next);
      expect(list[1].commitId).toBe(next);
      fs.rmSync(dir, { recursive: true });
      expect(steps).toBeLessThan(40);
    }
  });
});

describe('git.remote', () => {
  it('takes the bookmarks along, and undo() brings them back', async () => {
    await jj.bookmark.track({ name: 'main', remote: 'origin' });
    const before = [await remote(), refs(), await jj.bookmark.list({ allRemotes: true })];
    const tip = before[0]['origin/main'];
    await jj.git.remote.rename({ oldName: 'origin', newName: 'upstream' });
    expect(await remote()).toEqual({ 'upstream/main': tip });
    expect(refs()).toEqual({ 'refs/remotes/upstream/main': tip });
    const next = push('main', 'b.txt', 'b');
    expect((await jj.git.fetch({ remote: 'upstream' })).moved).toEqual(['main']);
    expect(await remote()).toEqual({ 'upstream/main': next });
    await jj.undo();
    await jj.undo();
    expect([await remote(), refs(), await jj.bookmark.list({ allRemotes: true })]).toEqual(before);

    await jj.git.remote.remove({ name: 'origin' });
    expect([await remote(), refs()]).toEqual([{}, {}]);
    expect(run(copy(), 'fsck', '--no-dangling')).toBe('');
    expect(Object.keys(await local())).toEqual(['main']);
    await jj.undo();
    expect([await remote(), refs(), await jj.bookmark.list({ allRemotes: true })]).toEqual(before);
  });

  it('takes HEAD along, and undo() brings it back', async () => {
    const head = (name) =>
      spawnSync('git', ['symbolic-ref', '-q', `refs/remotes/${name}/HEAD`], { cwd: copy(), env })
        .stdout.toString()
        .trim();
    const before = head('origin');
    expect(before).toBe('refs/remotes/origin/main');
    await jj.git.remote.rename({ oldName: 'origin', newName: 'team/up' });
    expect([head('origin'), head('team/up')]).toEqual(['', 'refs/remotes/team/up/main']);
    expect(run(copy(), 'fsck', '--no-dangling')).toBe('');
    await jj.undo();
    expect([head('origin'), head('team/up')]).toEqual([before, '']);
    expect(run(copy(), 'fsck', '--no-dangling')).toBe('');
    await jj.redo();
    expect([head('origin'), head('team/up')]).toEqual(['', 'refs/remotes/team/up/main']);
    await jj.git.remote.remove({ name: 'team/up' });
    expect(head('team/up')).toBe('');
    expect(run(copy(), 'fsck', '--no-dangling')).toBe('');
  });

  it('keeps the old one when the new name cannot be one', async () => {
    await jj.git.remote.add({ name: 'taken', url });
    const before = [await jj.git.remote.list(), await remote(), refs()];
    for (const newName of ['a..b', 'with space', 'taken']) {
      await expect(jj.git.remote.rename({ oldName: 'origin', newName })).rejects.toThrow();
      expect([await jj.git.remote.list(), await remote(), refs()]).toEqual(before);
    }
  });

  it('can have any name that Git allows', async () => {
    const own = Object.getOwnPropertyNames(Object.prototype);
    const main = (await remote())['origin/main'];
    for (const name of ['__proto__', 'constructor']) {
      await jj.git.remote.add({ name, url });
      await jj.git.fetch({ remote: name });
      expect(await named(`main@${name}`)).toEqual([main]);
      await jj.git.fetch({ remote: name });
      jj = await open();
      expect(await named(`main@${name}`)).toEqual([main]);
      await jj.undo();
      await jj.undo();
      expect(await remote()).toEqual({ 'origin/main': main });
      await jj.redo();
      expect(await named(`${name}/main`)).toEqual([main]);
      const past = await jj.operations.at({ operation: (await jj.operations.list()).at(-1).id });
      await expect(past.log({ revset: `main@${name}` })).rejects.toThrow('main@');
      await jj.git.remote.remove({ name });
    }
    for (const name of ['__proto__', 'constructor']) {
      push(name, 'p.txt', name, 'main');
      await jj.git.fetch({ remote: 'origin' });
      await jj.bookmark.track({ name, remote: 'origin' });
      const next = push(name, 'p.txt', 'next');
      expect((await jj.git.fetch({ remote: 'origin' })).moved).toEqual([name]);
      expect(await named(name)).toEqual([next]);
      await jj.git.export();
      expect(refs('refs/heads')[`refs/heads/${name}`]).toBe(next);
    }
    expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(own);
  });
});

const hasJj = spawnSync('jj', ['--version']).status === 0;
(hasJj ? describe : describe.skip)('compared with jj', () => {
  const theirs = () => path.join(base, 'theirs');
  const real = (...args) =>
    execFileSync('jj', ['--no-pager', '--color=never', ...args], {
      cwd: args[1] === 'clone' ? base : theirs(),
      env: { ...env, JJ_CONFIG: os.devNull, JJ_USER: 'Me', JJ_EMAIL: 'me@example.com' },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).toString();
  const template =
    'name ++ "@" ++ coalesce(remote, "") ++ " " ++ normal_target.commit_id() ++ "\\n"';
  const inJj = () =>
    real('bookmark', 'list', '--all-remotes', '-T', template)
      .split('\n')
      .filter((line) => line && !line.includes('@git '))
      .sort();
  const here = async () => {
    const all = [];
    for (const { name, remote: from, changeId, commitId } of await jj.bookmark.list({
      allRemotes: true,
    })) {
      const bare = from ? name.slice(from.length + 1) : name;
      all.push(`${bare}@${from ?? ''} ${commitId ?? (await commitOf(changeId))}`);
    }
    return all.sort();
  };

  it('has the same bookmarks after each step', async () => {
    real('git', 'clone', bare(), 'theirs');
    await jj.bookmark.track({ name: 'main', remote: 'origin' });
    expect(await here()).toEqual(inJj());
    const fetch = async () => {
      real('git', 'fetch');
      const result = await jj.git.fetch({ remote: 'origin' });
      expect(await here()).toEqual(inJj());
      return result;
    };
    push('main', 'b.txt', 'b');
    push('fix/a', 'c.txt', 'c', 'main');
    await fetch();
    real('bookmark', 'track', 'fix/a', '--remote=origin');
    await jj.bookmark.track({ name: 'fix/a', remote: 'origin' });
    expect(await here()).toEqual(inJj());
    run(source(), 'checkout', '-q', 'main~2');
    push('main', 'd.txt', 'd', 'HEAD'); // forced
    await fetch();
    real('undo');
    await jj.undo();
    expect(await here()).toEqual(inJj());
    await fetch();
    run(bare(), 'branch', '-D', 'fix/a');
    await fetch();
    const id = real('log', '--no-graph', '-r', 'main@origin', '-T', 'change_id');
    const digits = 'zyxwvutsrqponmlk';
    const hex = [...id].map((digit) => digits.indexOf(digit).toString(16)).join('');
    expect((await jj.log({ revset: 'main@origin' }))[0].changeId).toBe(hex);
  });
});
