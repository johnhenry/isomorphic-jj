/**
 * What a repository made by someone else can bring: a `.jj` of its own, with links
 * in it, and links that only the filesystem can follow. Nothing outside changes.
 */

import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import nodeHttp from 'http';
import http from 'isomorphic-git/http/node';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';
import { FileContents, linkTarget } from '../../src/core/file-contents.js';
import { findMetadata } from '../../src/utils/git-index.js';
import { isWorkingCopyPath } from '../../src/utils/validation.js';

const user = { userName: 'T', userEmail: 't@example.com' };
const onWindows = process.platform === 'win32';

let base;
let dir;
let before;
const at = (name) => path.join(dir, name);
const link = (target, name) => fs.promises.symlink(target, at(name));

/** Everything in `base` but the repository: name -> content, mode for a directory. */
const outside = () => {
  const found = {};
  const walk = (above) => {
    for (const name of fs.readdirSync(path.join(base, above))) {
      const full = `${above}${name}`;
      if (['repo', 'server', 'new'].includes(full)) continue;
      const stats = fs.lstatSync(path.join(base, full));
      found[full] = stats.mode;
      if (stats.isDirectory()) walk(`${full}/`);
      else found[full] += fs.readFileSync(path.join(base, full), 'utf8');
    }
  };
  walk('');
  return found;
};

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-metadata-')));
  dir = path.join(base, 'repo');
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(base, 'out/sub'), { recursive: true });
  fs.writeFileSync(path.join(base, 'out/f'), 'outside');
  before = outside();
});

afterEach(() => {
  expect(outside()).toEqual(before);
  fs.rmSync(base, { recursive: true, force: true });
});

/** The places in .jj that are written, and a link there that leads out. */
const PLACES = [
  '',
  '.gitignore',
  'config.json',
  'repo',
  'repo/store',
  'repo/store/type',
  'repo/store/git_target',
  'repo/store/extra',
  'repo/store/graph.json',
  'repo/store/bookmarks.json',
  'store',
  'store/tags.json',
  'repo/store/files',
  'repo/op_store',
  'repo/op_store/operations',
  'repo/op_heads/heads',
  'repo/op_log',
  'repo/op_log/oplog.jsonl',
  'repo/conflicts',
  'working_copy',
  'working_copy/type',
  'working_copy/checkout',
  'working_copy/default',
  'working_copy/default/state.json',
];

/** Put a link that leads out of the repository in its .jj. */
const linkInMetadata = (place, target = 'out/sub') => {
  const full = at(place ? `.jj/${place}` : '.jj');
  fs.rmSync(full, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.symlinkSync(path.join(base, target), full);
};

describe('a link in .jj', () => {
  const refused = { code: 'LINKED_METADATA' };

  it.each(PLACES)('.jj/%s: the repository is not opened', async (place) => {
    for (const target of ['out/sub', 'out/f', 'out/new']) {
      linkInMetadata(place, target);
      await expect(createJJ({ fs, dir })).rejects.toMatchObject(refused);
      await expect(createJJ({ fs, dir, git, http })).rejects.toMatchObject(refused);
    }
  });

  it.each(PLACES)('.jj/%s: init() and git.init() write nothing', async (place) => {
    const plain = await createJJ({ fs, dir });
    const withGit = await createJJ({ fs, dir, git, http });
    linkInMetadata(place);
    const files = fs.readdirSync(dir, { recursive: true });
    await expect(plain.init(user)).rejects.toMatchObject(refused);
    await expect(withGit.init(user)).rejects.toMatchObject(refused);
    await expect(withGit.git.init(user)).rejects.toMatchObject(refused);
    expect(fs.readdirSync(dir, { recursive: true })).toEqual(files);
  });

  it.each([
    '',
    'repo',
    'repo/store',
    'repo/store/graph.json',
    'store/tags.json',
    'repo/store/files',
    'repo/op_log/oplog.jsonl',
    'working_copy/default',
  ])('.jj/%s, made while the repository is open: nothing is written', async (place) => {
    const jj = await createJJ({ fs, dir });
    await jj.init(user);
    await jj.write({ path: 'a.txt', data: 'a' });
    fs.rmSync(at(place ? `.jj/${place}` : '.jj'), { recursive: true, force: true });
    linkInMetadata(place);
    const attempts = [
      () => jj.write({ path: 'big', data: 'z'.repeat(1.1 * 1024 * 1024) }),
      () => jj.describe({ message: 'm' }),
      () => jj.tag.create({ name: 't' }),
      () => jj.commit({ message: 'c' }),
    ];
    const results = await Promise.allSettled(attempts.map((attempt) => attempt()));
    expect(results.some(({ status }) => status === 'rejected')).toBe(true);
  });

  it('does not get in the way of a workspace, where .jj is a file', async () => {
    const jj = await createJJ({ fs, dir });
    await jj.init(user);
    await jj.write({ path: 'a.txt', data: 'a' });
    const workspace = await jj.workspace.add({ path: path.join(base, 'new') });
    expect(fs.lstatSync(path.join(workspace.path, '.jj')).isFile()).toBe(true);
    await createJJ({ fs, dir: workspace.path });
    await (await createJJ({ fs, dir })).status();
  });

  it.each([false, true])('workspace.remove() deletes only its own, force: %s', async (force) => {
    const jj = await createJJ({ fs, dir });
    await jj.init(user);
    await jj.write({ path: 'a.txt', data: 'a' });
    const { id, path: own } = await jj.workspace.add({ path: path.join(base, 'new') });
    const list = at('.jj/repo/store/workspaces.json');
    const text = fs.readFileSync(list, 'utf8');
    const other = path.join(base, 'server');
    fs.mkdirSync(path.join(other, '.jj'), { recursive: true });
    for (const place of [path.join(base, 'out'), other, dir, base]) {
      const data = JSON.parse(text);
      data.workspaces[id].path = place;
      fs.writeFileSync(list, JSON.stringify(data));
      const removed = (await createJJ({ fs, dir })).workspace.remove({ id, force });
      await expect(removed).rejects.toMatchObject({
        code: expect.stringMatching(/^(NOT_A_WORKSPACE|WORKSPACE_NOT_EMPTY)$/),
      });
      expect(fs.existsSync(place)).toBe(true);
    }
    fs.writeFileSync(list, text);
    // Also when the repository was opened under another name.
    const again = await createJJ({ fs, dir: `${dir}/../repo` });
    await again.status();
    await again.workspace.remove({ id, force });
    expect(fs.existsSync(own)).toBe(false);
  });

  describe('workspace.remove() checks the directory that it deletes', () => {
    /** A list of workspaces that names `place`, and a directory that looks like one. */
    const removeAt = async (place, { opened = dir, pointer = `${dir}/.jj` } = {}) => {
      for (const old of [at('.jj'), path.join(base, 'new')])
        fs.rmSync(old, { recursive: true, force: true });
      const jj = await createJJ({ fs, dir });
      await jj.init(user);
      const { id, path: own } = await jj.workspace.add({ path: path.join(base, 'new') });
      const list = at('.jj/repo/store/workspaces.json');
      const data = JSON.parse(fs.readFileSync(list, 'utf8'));
      data.workspaces[id].path = place;
      fs.writeFileSync(list, JSON.stringify(data));
      fs.mkdirSync(at('x/sub'), { recursive: true });
      fs.writeFileSync(at('x/sub/.jj'), `jjdir: ${pointer}\n`);
      const again = await createJJ({ fs, dir: opened });
      await expect(again.workspace.remove({ id, force: true })).rejects.toMatchObject({
        code: 'NOT_A_WORKSPACE',
      });
      expect(fs.existsSync(at('x/sub/.jj'))).toBe(true);
      expect(fs.existsSync(own)).toBe(true);
    };

    it('through a link and back', async () => {
      fs.mkdirSync(at('x'));
      await link('../../out/sub', 'x/lnk');
      await removeAt(`${dir}/x/lnk/../sub`);
    });

    it('through a link in the repository', async () => {
      fs.mkdirSync(at('x'));
      await link('x', 'lnk');
      await removeAt(`${dir}/lnk/sub`);
      await removeAt(`${dir}/lnk/sub/`);
      await link('x/sub', 'last');
      await removeAt(`${dir}/last/.`);
    });

    it('with a pointer that only fits the current directory', async () => {
      const cwd = process.cwd();
      process.chdir(dir);
      try {
        for (const opened of [dir, '.']) await removeAt(at('x/sub'), { opened, pointer: '.jj' });
      } finally {
        process.chdir(cwd);
      }
    });

    it.each([
      ['a relative directory', () => path.relative('.', dir)],
      ['another name', () => at('../alias')],
    ])('and knows its own with %s', async (_, name) => {
      fs.symlinkSync(dir, path.join(base, 'server'));
      const opened = name().replace('alias', 'server');
      for (const [first, second] of [
        [opened, dir],
        [dir, opened],
        [opened, opened],
      ]) {
        for (const force of [false, true]) {
          fs.rmSync(at('.jj'), { recursive: true, force: true });
          const jj = await createJJ({ fs, dir: first });
          await jj.init(user);
          await jj.write({ path: 'a.txt', data: 'a' });
          await jj.describe({ message: 'm' });
          await jj.workspace.add({ path: path.join(path.relative('.', base), 'new') });
          expect(fs.readFileSync(path.join(base, 'new/a.txt'), 'utf8')).toBe('a');
          const pointer = fs.readFileSync(path.join(base, 'new/.jj'), 'utf8').slice(7).trim();
          expect(fs.realpathSync(pointer)).toBe(at('.jj'));
          const again = await createJJ({ fs, dir: second });
          await again.status();
          const { id } = (await again.workspace.list()).find((one) => one.id !== 'default');
          await again.workspace.remove({ id, force });
          expect(fs.existsSync(path.join(base, 'new'))).toBe(false);
        }
      }
      fs.unlinkSync(path.join(base, 'server'));
    });

    it('a new one with a link and `..` in its path is made in one place', async () => {
      fs.mkdirSync(at('x'));
      fs.mkdirSync(path.join(base, 'server/deep'), { recursive: true });
      await link('../../server/deep', 'x/lnk');
      const jj = await createJJ({ fs, dir });
      await jj.init(user);
      await jj.write({ path: 'a.txt', data: 'a' });
      await jj.describe({ message: 'm' });
      const { id } = await jj.workspace.add({ path: `${dir}/x/lnk/../w` });
      // On Windows `a/..` is always the directory of `a`.
      const [place, other] = [path.join(base, 'server/w'), at('x/w')];
      expect(fs.existsSync(onWindows ? place : other)).toBe(false);
      expect(fs.readdirSync(onWindows ? other : place)).toContain('a.txt');
      await jj.workspace.remove({ id });
      expect(fs.readdirSync(path.join(base, 'server'))).toEqual(['deep']);
      expect(fs.readdirSync(at('x'))).toEqual(['lnk']);
    });
  });

  it('at the place of a new workspace is refused', async () => {
    const jj = await createJJ({ fs, dir });
    await jj.init(user);
    for (const name of ['.jj', '.git']) {
      fs.mkdirSync(at(`w${name}`));
      await link(path.join(base, 'out/f'), `w${name}/${name}`);
      await expect(jj.workspace.add({ path: at(`w${name}`) })).rejects.toMatchObject(refused);
    }
  });

  it('is found under any spelling of the directory', async () => {
    linkInMetadata('config.json');
    for (const spelling of [`${dir}/`, `${base}//repo`, `${dir}/./`, path.relative('.', dir)]) {
      await expect(createJJ({ fs, dir: spelling })).rejects.toMatchObject(refused);
    }
  });
});

describe('a .jj that Git tracks', () => {
  const refused = { code: 'TRACKED_METADATA' };
  // Not os.devNull: Git on Windows cannot open that.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const run = (...args) => {
    const identity = ['-c', 'user.name=T', '-c', 'user.email=t@example.com'];
    return execFileSync('git', [...identity, ...args], { cwd: dir, env, stdio: 'pipe' });
  };
  const put = (name, data) => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), data);
  };
  const track = (...names) => {
    run('add', '-f', ...names);
    run('commit', '-q', '-m', 'c');
  };

  beforeEach(() => {
    run('init', '-q', '-b', 'main');
    put('a.txt', 'a');
  });

  it.each(['2', '3', '4'])('is refused, with an index of version %s', async (version) => {
    run('config', 'index.version', version);
    for (const name of ['-', '.a', '.jar/x', '.j', 'long/name/that/shares/a.txt', 'long/name/b']) {
      put(name, 'x');
    }
    put('new.txt', 'n');
    run('add', '-f', '-A');
    if (version === '3') run('add', '--intent-to-add', 'new.txt');
    run('commit', '-q', '-m', 'c');
    await createJJ({ fs, dir, git, http });
    put('.jj/repo/store/graph.json', '{}');
    track('.jj');
    for (const options of [{}, { git, http }]) {
      await expect(createJJ({ fs, dir, ...options })).rejects.toMatchObject(refused);
    }
    run('rm', '-q', '-r', '--cached', '.jj');
    await createJJ({ fs, dir });
  });

  it.each([
    ['SHA-256', ['--object-format=sha256'], []],
    ['a split index', [], ['update-index', '--split-index']],
    ['SHA-256 and a split index', ['--object-format=sha256'], ['update-index', '--split-index']],
  ])('is refused with %s', async (_, init, after) => {
    fs.rmSync(at('.git'), { recursive: true });
    run('init', '-q', '-b', 'main', ...init);
    for (let i = 0; i < 40; i++) put(`${'-'.repeat(i)}x`, 'x');
    run('add', '-A');
    await createJJ({ fs, dir });
    put('.jj/repo/store/graph.json', '{}');
    put('sub/.jj/repo/store/graph.json', '{}');
    put('sub/a', '');
    put('other/a', '');
    track('.jj', 'sub', 'other');
    if (after.length > 0) run(...after);
    // Now the names are only in the shared index, and one more in the other.
    put('later.txt', 'x');
    run('add', 'later.txt');
    for (const name of ['', 'sub']) {
      await expect(createJJ({ fs, dir: at(name) })).rejects.toMatchObject(refused);
    }
    await createJJ({ fs, dir: at('other') });
  });

  it('is refused when the index cannot be read to its end', async () => {
    run('add', '-A');
    const index = fs.readFileSync(at('.git/index'));
    const unknown = Buffer.from('abcd\0\0\0\0', 'latin1');
    for (const bytes of [
      index.subarray(0, index.length - 3),
      Buffer.concat([index, Buffer.from('x')]),
      Buffer.concat([index.subarray(0, -20), unknown, index.subarray(-20)]),
      Buffer.from(''),
    ]) {
      fs.writeFileSync(at('.git/index'), bytes);
      await expect(createJJ({ fs, dir })).rejects.toMatchObject({
        code: 'GIT_INDEX_DAMAGED',
        message: expect.stringContaining('Cannot tell'),
      });
    }
    fs.writeFileSync(at('.git/index'), index);
    run('update-index', '--split-index');
    const shared = fs.readdirSync(at('.git')).find((name) => name.startsWith('sharedindex.'));
    fs.unlinkSync(at(`.git/${shared}`));
    await expect(createJJ({ fs, dir })).rejects.toMatchObject(refused);
  });

  it('is refused in a directory below that is already open', async () => {
    put('sub/a.txt', 'a');
    track('sub');
    const jj = await createJJ({ fs, dir: at('sub') });
    await jj.init(user);
    track('sub/.jj/repo/store/graph.json');
    await expect(jj.describe({ message: 'one' })).rejects.toMatchObject(refused);
  });

  it('is refused when a directory above becomes a link after opening', async () => {
    put('sub/own/a.txt', 'a');
    const jj = await createJJ({ fs, dir: at('sub/own') });
    await jj.init(user);
    // The same files, but where Git tracks them.
    put('elsewhere/a', 'a');
    fs.cpSync(at('sub/own'), at('elsewhere/own'), { recursive: true });
    track('elsewhere');
    await jj.describe({ message: 'one' });
    fs.renameSync(at('sub'), at('before'));
    fs.symlinkSync('elsewhere', at('sub'));
    await expect(jj.describe({ message: 'two' })).rejects.toMatchObject(refused);
    fs.unlinkSync(at('sub'));
    fs.renameSync(at('before'), at('sub'));
    await jj.describe({ message: 'three' });
  });

  it('is not said to be there when a sparse index leaves the directory out', async () => {
    for (const name of ['sub/deep/a', 'in/a']) put(name, 'a');
    track('a.txt', 'sub', 'in');
    run('sparse-checkout', 'init', '--cone', '--sparse-index');
    run('sparse-checkout', 'set', 'in');
    expect(findMetadata(fs.readFileSync(at('.git/index')), 'sub/deep')).toMatchObject({
      tracked: false,
      folded: true,
    });
    fs.mkdirSync(at('sub/deep'), { recursive: true });
    await expect(createJJ({ fs, dir: at('sub/deep') })).rejects.toMatchObject({
      ...refused,
      message: expect.stringMatching(/^Cannot tell .* index is sparse/),
    });
    await createJJ({ fs, dir: at('in') });
    run('sparse-checkout', 'reapply', '--no-sparse-index');
    await createJJ({ fs, dir: at('sub/deep') });
  });

  it('is refused by init() and git.init()', async () => {
    const jj = await createJJ({ fs, dir, git, http });
    put('.jj/repo/store/graph.json', '{}');
    track('.jj');
    await expect(jj.init(user)).rejects.toMatchObject(refused);
    await expect(jj.git.init(user)).rejects.toMatchObject(refused);
    expect(fs.readdirSync(at('.jj/repo/store'))).toEqual(['graph.json']);
  });

  it('is refused in a repository that is already open', async () => {
    const jj = await createJJ({ fs, dir, git, http });
    await jj.git.init(user);
    await jj.describe({ message: 'one' });
    const graph = fs.readFileSync(at('.jj/repo/store/graph.json'), 'utf8');
    track('.jj/repo/store/graph.json');
    await expect(jj.describe({ message: 'two' })).rejects.toMatchObject(refused);
    await expect(jj.new()).rejects.toMatchObject(refused);
    expect(fs.readFileSync(at('.jj/repo/store/graph.json'), 'utf8')).toBe(graph);
  });

  it('is refused in a directory of a larger Git repository, and in a worktree', async () => {
    put('sub/.jj/config.json', '{}');
    put('other/b.txt', 'b');
    track('sub', 'other');
    await expect(createJJ({ fs, dir: at('sub') })).rejects.toMatchObject(refused);
    await createJJ({ fs, dir: at('other') });
    await createJJ({ fs, dir });
    put('.jj/config.json', '{}');
    track('.jj');
    run('worktree', 'add', '-q', at('tree'), '-b', 'side');
    expect(fs.lstatSync(at('tree/.git')).isFile()).toBe(true);
    await expect(createJJ({ fs, dir: at('tree') })).rejects.toMatchObject(refused);
  });

  it('is refused in a repository of its own, inside the one that tracks it', async () => {
    put('own/deep/a', 'a');
    run('init', '-q', at('own'));
    run('init', '-q', at('own/deep'));
    const jj = await createJJ({ fs, dir: at('own/deep'), git, http });
    await jj.git.init(user);
    // What a pull of the outermost one brings.
    const oid = run('hash-object', '-w', 'a.txt').toString().trim();
    run('update-index', '--add', '--cacheinfo', `100644,${oid},own/deep/.jj/config.json`);
    await expect(jj.describe({ message: 'm' })).rejects.toMatchObject(refused);
    await expect(createJJ({ fs, dir: at('own/deep') })).rejects.toMatchObject(refused);
    await createJJ({ fs, dir: at('own') });
  });

  it('is not said to be there while another program writes the index', async () => {
    run('add', '-A');
    const index = fs.readFileSync(at('.git/index'));
    fs.writeFileSync(at('.git/index'), index.subarray(0, 30));
    setTimeout(() => fs.writeFileSync(at('.git/index'), index), 60);
    await createJJ({ fs, dir });
  });

  it('is found under another spelling, and similar names are not', () => {
    const index = (...names) => {
      for (const name of names) {
        const oid = '78981922613b2afb6025042ff6bd878ac1994e85';
        run('update-index', '--add', '--cacheinfo', `100644,${oid},${name}`);
      }
      const data = fs.readFileSync(at('.git/index'));
      fs.unlinkSync(at('.git/index'));
      return data;
    };
    for (const name of ['.jj', '.JJ/x', '.j\u200cj/x', '\ufeff.jj/x']) {
      expect(findMetadata(index('.a', 'z', name))).toMatchObject({ tracked: true });
    }
    const tracked = (names, directory) => findMetadata(index(...names), directory).tracked;
    expect(tracked(['.jjx', 'x.jj/y', '.jj-/a', 'sub/.jj/x', 'jj/.j', '.j/j'])).toBe(false);
    expect(tracked(['sub/.jj/x'], 'sub')).toBe(true);
    expect(tracked(['sub/.jj/x', '.jj'], 'su')).toBe(false);
    expect(tracked(['SUB/a', 'sub/.jj/x'], 'SUB')).toBe(true);
    expect(tracked(['e\u0301/b/.jj/x'], '\u00e9/B')).toBe(true);
    expect(tracked(['a/b/.jj/x', 'b/.jj'], 'a')).toBe(false);
    for (const data of [Buffer.alloc(0), Buffer.from('DIRC'), Buffer.alloc(200)]) {
      expect(findMetadata(data)).toBe(null);
    }
  });
});

describe('git.clone()', () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const bare = () => path.join(base, 'server/r.git');
  const run = (args, input) =>
    execFileSync('git', args, { cwd: bare(), env, input, stdio: 'pipe' }).toString().trim();
  const blob = (text) => run(['hash-object', '-w', '--stdin'], text);
  /** @param {Array<[string, string, string]>} entries - mode, name, object ID */
  const tree = (entries) =>
    run(
      ['hash-object', '-t', 'tree', '--literally', '-w', '--stdin'],
      Buffer.concat(
        entries.flatMap(([mode, name, oid]) => [
          Buffer.from(`${mode} ${name}\0`),
          Buffer.from(oid, 'hex'),
        ])
      )
    );
  const commit = (oid, branch = 'main') => {
    const identity = ['-c', 'user.name=T', '-c', 'user.email=t@example.com'];
    const id = run([...identity, 'commit-tree', oid, '-m', 'c']);
    run(['update-ref', `refs/heads/${branch}`, id]);
  };

  let server;
  let jj;
  let url;

  beforeEach(async () => {
    fs.mkdirSync(bare(), { recursive: true });
    run(['init', '-q', '--bare', '-b', 'main', '.']);
    server = nodeHttp.createServer((request, response) => {
      const [pathInfo, query = ''] = request.url.split('?');
      const cgi = spawn('git', ['http-backend'], {
        env: {
          ...env,
          GIT_PROJECT_ROOT: path.dirname(bare()),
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
    jj = await createJJ({ fs, dir, git, http });
    await jj.git.init(user);
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const clone = (options) => jj.git.clone({ url, dir: 'copy', ...options });
  const refused = (...files) => ({ code: 'CLONE_FAILED', context: { files } });

  it.each([
    ['a link', '.jj', '120000', () => blob('../../out/sub')],
    ['a file', '.jj', '100644', () => blob('x')],
    ['another spelling', '.JJ', '120000', () => blob('../../out/sub')],
    ['one that macOS takes for it', '.j\u200cj', '120000', () => blob('../../out/sub')],
    ['one that Windows takes for it', '.jj. ', '120000', () => blob('../../out/sub')],
  ])('refuses a .jj that is %s, and leaves nothing', async (_, name, mode, oid) => {
    commit(tree([[mode, name, oid()]]));
    await expect(clone()).rejects.toMatchObject(refused(name));
    expect(fs.existsSync(at('copy'))).toBe(false);
  });

  it.each(PLACES.slice(1))('refuses a link at .jj/%s', async (place) => {
    const names = `.jj/${place}`.split('/');
    let entry = ['120000', names.at(-1), blob(`${'../'.repeat(names.length)}../out/sub`)];
    for (const name of names.slice(0, -1).reverse()) entry = ['40000', name, tree([entry])];
    commit(tree([entry]));
    await expect(clone()).rejects.toMatchObject(refused('.jj'));
    expect(fs.existsSync(at('copy'))).toBe(false);
  });

  it('refuses one deeper down, as jj does', async () => {
    commit(tree([['40000', 'sub', tree([['100644', '.jj', blob('x')]])]]));
    await expect(clone()).rejects.toMatchObject(refused('sub/.jj'));
  });

  it('says what is left when the refused clone cannot be removed', async () => {
    commit(tree([['100644', '.jj', blob('x')]]));
    const promises = { ...fs.promises };
    promises.rmdir = async (name) => {
      if (name.endsWith('copy')) throw new Error('it is in use');
      return fs.promises.rmdir(name);
    };
    jj = await createJJ({ fs: { ...fs, promises }, dir, git, http });
    const left = `${dir}/copy`;
    await expect(clone()).rejects.toMatchObject({
      message: expect.stringContaining(`${left} could not be removed: it is in use`),
      context: { files: ['.jj'], left },
    });
    expect(fs.readdirSync(at('copy'))).toEqual([]);
  });

  it('keeps what was in the directory', async () => {
    commit(tree([['100644', '.jj', blob('x')]]));
    fs.mkdirSync(at('copy'));
    fs.writeFileSync(at('copy/mine'), 'mine');
    await expect(clone()).rejects.toMatchObject(refused('.jj'));
    expect(fs.readdirSync(at('copy'))).toEqual(['mine']);
  });

  it('says what is left when the checkout stops halfway in a directory that was there', async () => {
    commit(
      tree([
        ['100644', 'a', blob('a')],
        ['100644', 'b', blob('b')],
      ])
    );
    const promises = { ...fs.promises };
    promises.writeFile = async (name, ...rest) => {
      if (/copy.b$/.test(name)) throw new Error('the disk is full');
      return fs.promises.writeFile(name, ...rest);
    };
    jj = await createJJ({ fs: { ...fs, promises }, dir, git, http });
    fs.mkdirSync(at('copy'));
    fs.writeFileSync(at('copy/mine'), 'mine');
    const left = `${dir}/copy`;
    await expect(clone()).rejects.toMatchObject({
      message: expect.stringContaining('already checked out'),
      context: { left },
    });
    expect(fs.existsSync(at('copy/.git'))).toBe(false);
    expect(fs.existsSync(at('copy/mine'))).toBe(true);

    // Nothing is written over a file that was there, so nothing is left.
    fs.rmSync(at('copy'), { recursive: true });
    fs.mkdirSync(at('copy'));
    fs.writeFileSync(at('copy/a'), 'mine');
    const error = await clone().catch((failure) => failure);
    expect(error.code).toBe('CLONE_FAILED');
    expect(error.context.left).toBe(undefined);
    expect(fs.readdirSync(at('copy'))).toEqual(['a']);
  });

  it('refuses a directory that has a linked .jj', async () => {
    commit(tree([['100644', 'a', blob('a')]]));
    fs.mkdirSync(at('copy'));
    await link(path.join(base, 'out/sub'), 'copy/.jj');
    await expect(clone()).rejects.toMatchObject({ code: 'LINKED_METADATA' });
    expect(fs.readdirSync(at('copy'))).toEqual(['.jj']);
  });

  it('still clones: files, modes, links, a branch, an empty repository', async () => {
    await clone({ dir: 'empty' });
    commit(
      tree([
        ['100755', 'run', blob('run')],
        ['40000', 'sub', tree([['100644', 'a', blob('a')]])],
      ])
    );
    commit(tree([['100644', 'other', blob('other')]]), 'side');
    await clone();
    expect(fs.readFileSync(at('copy/sub/a'), 'utf8')).toBe('a');
    if (!onWindows) expect(fs.statSync(at('copy/run')).mode & 0o100).toBe(0o100);
    expect(await git.currentBranch({ fs, dir: at('copy') })).toBe('main');
    const status = await git.statusMatrix({ fs, dir: at('copy') });
    expect(status.filter(([name]) => name !== '.gitignore')).toEqual([
      ['run', 1, 1, 1],
      ['sub/a', 1, 1, 1],
    ]);
    await clone({ dir: 'side', ref: 'side' });
    expect(await git.currentBranch({ fs, dir: at('side') })).toBe('side');
    expect(fs.existsSync(at('side/other'))).toBe(true);
  });

  it('a branch with a .jj does not get into the working copy', async () => {
    commit(tree([['100644', 'b', blob('b')]]));
    commit(
      tree([
        ['120000', '.jj', blob('../out/sub')],
        ['100644', 'a', blob('a')],
      ]),
      'bad'
    );
    await jj.git.remote.add({ name: 'origin', url });
    await jj.git.fetch({ remote: 'origin' });
    const [ref] = execFileSync(
      'git',
      ['for-each-ref', '--format=%(objectname)', 'refs/remotes/origin/bad'],
      {
        cwd: dir,
        env,
      }
    )
      .toString()
      .split('\n');
    execFileSync('git', ['update-ref', 'refs/heads/bad', ref], { cwd: dir, env });
    await jj.git.import();
    const { changeId } = (await jj.bookmark.list()).find(({ name }) => name === 'bad');
    const attempts = [
      () => jj.merge({ source: changeId }),
      () => jj.new({ parents: [changeId] }),
      () => jj.edit({ changeId }),
      () => jj.restore({ from: changeId }),
      () => jj.undo(),
    ];
    for (const attempt of attempts) {
      await attempt().catch(() => {});
      expect(fs.lstatSync(at('.jj')).isDirectory()).toBe(true);
    }
  });
});

describe('a link that leads out', () => {
  let jj;

  beforeEach(async () => {
    jj = await createJJ({ fs, dir });
    await jj.init(user);
  });

  const ABSOLUTE = [
    ['the same, absolute', ['../out/sub', () => `${dir}/d/../f`]],
    ['the same, absolute and not there', ['../out/sub', () => `${dir}/d/../new`]],
  ];
  const CASES = [
    ['through a linked directory and back', ['../out/sub', 'd/../f']],
    ['the same, to a file that is not there', ['../out/sub', 'd/../new']],
    // Windows has no such links: `..` goes before one is made.
    ...(onWindows ? [] : ABSOLUTE),
    ['by a chain', ['../out', 'd/f']],
  ];
  const WRITERS = [
    ['write()', () => jj.write({ path: 'l', data: 'x' })],
    ['writeStream()', () => jj.writeStream({ path: 'l' })],
    ['file.chmod()', () => jj.file.chmod({ path: 'l', mode: 0o700 })],
  ];

  describe.each(WRITERS)('%s', (_, write) => {
    it.each(CASES)('%s', async (_name, [directory, target]) => {
      await link(directory, 'd');
      await link(typeof target === 'function' ? target() : target, 'l');
      await expect(write()).rejects.toMatchObject({ code: 'INVALID_PATH' });
    });

    // Not a character of a name on Windows.
    (onWindows ? it.skip : it)('a name with a backslash', async () => {
      await link('../out/f', 'a\\b');
      await link('a\\b', 'l');
      await expect(write()).rejects.toMatchObject({ code: 'INVALID_PATH' });
    });

    it('without realpath()', async () => {
      const promises = { ...fs.promises };
      delete promises.realpath;
      jj = await createJJ({ fs: { ...fs, promises }, dir });
      await link('../out/sub', 'd');
      const targets = ['d/../f', 'd/../new', './/../out/f'];
      if (!onWindows) targets.push(`${dir}/d/../f`);
      for (const target of targets) {
        await link(target, 'l');
        await expect(write()).rejects.toMatchObject({ code: 'INVALID_PATH' });
        fs.unlinkSync(at('l'));
      }
    });
  });

  it('one that stays inside is followed, also through a linked directory', async () => {
    fs.mkdirSync(at('real/sub'), { recursive: true });
    const [target, name] = onWindows ? ['d/f', 'real/sub/f'] : ['d/../f', 'real/f'];
    fs.writeFileSync(at(name), 'f');
    await link('real/sub', 'd');
    await link(target, 'l');
    await jj.write({ path: 'l', data: 'new' });
    expect(fs.readFileSync(at(name), 'utf8')).toBe('new');
    await jj.undo();
    expect(fs.readFileSync(at(name), 'utf8')).toBe('f');
  });

  it('the error names the file itself when that is inside', async () => {
    fs.mkdirSync(at('packages/b'), { recursive: true });
    await link('packages/b', 'cur');
    await expect(jj.write({ path: 'cur/i.js', data: 'x' })).rejects.toMatchObject({
      message: 'cur/i.js is behind a symbolic link',
      suggestion: 'Use the path of the file itself: packages/b/i.js',
    });
    await link('../out', 'd');
    await expect(jj.write({ path: 'd/f', data: 'x' })).rejects.toMatchObject({
      message: 'd/f is behind a symbolic link',
      suggestion: 'Use the path of the file itself, or replace the link',
    });
  });

  it.each(['d/', 'd//', 'd/.', 'd/./'])('with a slash at the end: %s', async (name) => {
    await link('../out', 'd');
    const mode = fs.statSync(path.join(base, 'out')).mode;
    await expect(jj.write({ path: name, data: 'x' })).rejects.toMatchObject({});
    await expect(jj.writeStream({ path: name })).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(jj.file.chmod({ path: name, mode: 0o700 })).rejects.toMatchObject({
      code: 'INVALID_PATH',
    });
    expect(fs.statSync(path.join(base, 'out')).mode).toBe(mode);
    await jj.moveFile({ from: name, to: `moved${name.slice(1)}` });
    expect(fs.readlinkSync(at('moved')).replaceAll('\\', '/')).toBe('../out');
    await jj.remove({ path: `moved${name.slice(1)}` });
    expect(fs.readdirSync(dir)).toEqual(['.jj']);
  });

  it('a slash at the end is not part of a name', () => {
    for (const name of ['d/', 'd//', 'd/.', '/']) expect(isWorkingCopyPath(name)).toBe(false);
    expect(isWorkingCopyPath('d/.x')).toBe(true);
  });

  // The next block has what a real one does.
  (onWindows ? it.skip : it)('on Windows a backslash separates directories', async () => {
    await link('../out', 'd');
    const contents = new FileContents(fs, dir);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      expect(await contents.linkAbove('d\\f')).toBe('d');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    expect(await contents.linkAbove('d\\f')).toBe(null);
  });
});

// The same place has many names there, and a junction needs no special right.
(onWindows ? describe : describe.skip)('on Windows', () => {
  const share = (place) => `\\\\localhost\\${place[0]}$${place.slice(2)}`;
  const slashed = (place) => place.replaceAll('\\', '/');
  const refused = { code: 'INVALID_PATH' };
  const out = (name = '') => path.join(base, 'out', name);
  const recorded = async (jj, name) => {
    const { fileSnapshot } = await jj.graph.getChange(jj.workingCopy.getCurrentChangeId());
    return linkTarget(fileSnapshot[name]);
  };
  const start = async (options) => {
    const jj = await createJJ({ fs, dir, ...options });
    await jj.init(user);
    return jj;
  };
  const rootOf = async (jj) => (await jj.revset.evaluate('root()'))[0];
  const DIRECTORIES = [
    ['a relative link', () => fs.symlinkSync('..\\out', at('d'), 'dir'), () => '../out'],
    ['a relative link with /', () => fs.symlinkSync('../out', at('d'), 'dir'), () => '../out'],
    ['a link with a drive', () => fs.symlinkSync(out(), at('d'), 'dir'), () => slashed(out())],
    ['a junction', () => fs.symlinkSync(out(), at('d'), 'junction'), () => slashed(out())],
    [
      'a link with \\\\?\\',
      () => fs.symlinkSync(`\\\\?\\${out()}`, at('d'), 'dir'),
      () => slashed(out()),
    ],
    [
      'a link to a share',
      () => fs.symlinkSync(share(out()), at('d'), 'dir'),
      () => slashed(share(out())),
    ],
  ];

  describe.each(DIRECTORIES)('%s to a directory outside', (_, make, target) => {
    it.each([
      ['with realpath()', undefined],
      ['without realpath()', 'realpath'],
      ['without lstat()', 'lstat'],
    ])('is recorded, comes back, and is no way out: %s', async (_name, missing) => {
      const promises = { ...fs.promises };
      delete promises[missing];
      const inside = fs.readdirSync(out()).sort();
      const jj = await start({ fs: { ...fs, promises } });
      const first = jj.workingCopy.getCurrentChangeId();
      await jj.new({ message: 'link' });
      const second = jj.workingCopy.getCurrentChangeId();
      make();
      await jj.write({ path: 'a', data: 'a' });
      await jj.describe({ message: 'link' });
      expect(await recorded(jj, 'd')).toBe(target());
      const names = Object.keys((await jj.graph.getChange(second)).fileSnapshot);
      expect(names.filter((name) => /^d[\\/]/.test(name))).toEqual([]);

      for (const name of ['d/f', 'd\\f', 'd/new', 'd\\sub\\new', 'D/f']) {
        await expect(jj.write({ path: name, data: 'x' })).rejects.toMatchObject(refused);
        await expect(jj.writeStream({ path: name })).rejects.toMatchObject(refused);
        await expect(jj.moveFile({ from: 'a', to: name })).rejects.toMatchObject(refused);
        await expect(jj.remove({ path: name })).rejects.toMatchObject(refused);
      }
      // Another name there: Node does not leave out the dot.
      await jj.write({ path: 'd./f', data: 'x' });
      await jj.remove({ path: 'd./f' });
      expect(fs.readdirSync(out()).sort()).toEqual(inside);
      await jj.edit({ changeId: first });
      expect(fs.existsSync(at('d'))).toBe(false);
      await jj.edit({ changeId: second });
      expect(fs.readFileSync(at('d/f'), 'utf8')).toBe('outside');
      await jj.describe({ message: 'again' });
      expect(await recorded(jj, 'd')).toBe(target());
      await jj.undo();
      await jj.undo();
      expect(fs.existsSync(at('d'))).toBe(false);
      await jj.redo();
      expect(fs.readFileSync(at('d/f'), 'utf8')).toBe('outside');
      await jj.remove({ path: 'd' });
      expect(fs.existsSync(at('d'))).toBe(false);
    });
  });

  it.each([
    ['relative', () => '..\\out\\f'],
    ['relative with /', () => '../out/f'],
    ['relative, not there', () => '..\\out\\new'],
    ['relative, by a directory that is there', () => 'x\\..\\..\\out\\new'],
    // Back from where the link is, not from where it leads to.
    ['relative, through a linked directory', () => 'd\\..\\..\\out\\f'],
    ['relative, through a linked directory, not there', () => 'd\\..\\..\\out\\new'],
    ['with a drive', () => out('f')],
    ['with a drive, not there', () => out('new')],
    ['with a drive and /', () => slashed(out('f'))],
    ['from the top of the drive', () => out('f').slice(2)],
    ['with \\\\?\\', () => `\\\\?\\${out('f')}`],
    ['with \\\\?\\, not there', () => `\\\\?\\${out('new')}`],
    ['to a share', () => share(out('f'))],
    ['to a share, not there', () => share(out('new'))],
    ['with \\\\?\\UNC', () => `\\\\?\\UNC\\${share(out('f')).slice(2)}`],
  ])('a link to a file outside is not followed: %s', async (_, target) => {
    for (const missing of [undefined, 'realpath']) {
      const promises = { ...fs.promises };
      delete promises[missing];
      const jj = await start({ fs: { ...fs, promises } });
      fs.mkdirSync(at('x/y'), { recursive: true });
      fs.rmSync(at('d'), { force: true });
      fs.symlinkSync('x\\y', at('d'), 'dir');
      fs.symlinkSync(target(), at('l'), 'file');
      await expect(jj.write({ path: 'l', data: 'x' })).rejects.toMatchObject(refused);
      await expect(jj.writeStream({ path: 'l' })).rejects.toMatchObject(refused);
      await expect(jj.file.chmod({ path: 'l', mode: 0o600 })).rejects.toMatchObject(refused);
      fs.unlinkSync(at('l'));
      fs.rmSync(at('.jj'), { recursive: true });
    }
  });

  it.each([
    ['relative', () => 'x\\f'],
    ['with a drive', () => at('x\\f')],
    ['with \\\\?\\', () => `\\\\?\\${at('x\\f')}`],
  ])('a link to a file inside is followed: %s', async (_, target) => {
    const jj = await start();
    await jj.write({ path: 'x/f', data: 'one' });
    fs.symlinkSync(target(), at('l'), 'file');
    await jj.write({ path: 'l', data: 'two' });
    expect(fs.readFileSync(at('x/f'), 'utf8')).toBe('two');
    await jj.undo();
    expect(fs.readFileSync(at('x/f'), 'utf8')).toBe('one');
  });

  it.each(['repo', 'repo/store', 'repo/store/files', 'working_copy/default', ''])(
    'a junction at .jj/%s is refused',
    async (place) => {
      const jj = await start();
      const inside = fs.readdirSync(out('sub'));
      const full = at(path.join('.jj', place));
      fs.rmSync(full, { recursive: true, force: true });
      fs.symlinkSync(out('sub'), full, 'junction');
      const linked = { code: 'LINKED_METADATA' };
      await expect(createJJ({ fs, dir })).rejects.toMatchObject(linked);
      await jj.write({ path: 'big', data: 'z'.repeat(1.1 * 1024 * 1024) }).catch(() => {});
      await expect(jj.describe({ message: 'm' })).rejects.toMatchObject({
        message: expect.stringContaining('is a symbolic link, which is not allowed in .jj'),
      });
      expect(fs.readdirSync(out('sub'))).toEqual(inside);
    }
  );

  describe.each([
    ['a share', share],
    ['a share, with /', (place) => slashed(share(place))],
    ['a drive, with /', slashed],
    ['\\\\?\\', (place) => `\\\\?\\${place}`],
  ])('a repository that is opened by %s', (_, named) => {
    it('works, and has the same checks', async () => {
      const jj = await start({ dir: named(dir), git, http });
      await jj.write({ path: 'x/f', data: 'one' });
      await jj.describe({ message: 'one' });
      expect(fs.readFileSync(at('x/f'), 'utf8')).toBe('one');
      fs.symlinkSync(out(), at('d'), 'junction');
      await expect(jj.write({ path: 'd/f', data: 'x' })).rejects.toMatchObject(refused);
      await jj.describe({ message: 'two' });
      expect(await recorded(jj, 'd')).toBe(slashed(out()));

      const { id, path: own } = await jj.workspace.add({ path: named(path.join(base, 'new')) });
      expect(fs.existsSync(path.join(base, 'new/x/f'))).toBe(true);
      await jj.workspace.remove({ id });
      expect(fs.existsSync(own)).toBe(false);

      fs.rmSync(at('.jj/repo/store'), { recursive: true });
      fs.symlinkSync(out('sub'), at('.jj/repo/store'), 'junction');
      await expect(jj.describe({ message: 'three' })).rejects.toMatchObject({
        code: 'LINKED_METADATA',
      });
      await expect(createJJ({ fs, dir: named(dir) })).rejects.toMatchObject({
        code: 'LINKED_METADATA',
      });
    });

    it('is refused when Git tracks its .jj, also from further up', async () => {
      const run = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
      fs.mkdirSync(at('sub/.jj'), { recursive: true });
      fs.mkdirSync(at('.jj'));
      for (const name of ['.jj/x', 'sub/.jj/x']) fs.writeFileSync(at(name), 'x');
      run('init', '-q');
      run('add', '-f', '.');
      for (const place of [dir, at('sub')]) {
        await expect(createJJ({ fs, dir: named(place) })).rejects.toMatchObject({
          code: 'TRACKED_METADATA',
        });
      }
    });
  });

  describe.each(['/', '\\'])('the top of a drive, as X:%s', (slash) => {
    /** Runs `work` with a drive that is `place`. */
    const withDrive = async (place, work) => {
      const drive = [...'PQRSTUVW'].map((c) => `${c}:`).find((d) => !fs.existsSync(`${d}/`));
      execFileSync('subst', [drive, place]);
      try {
        await work(`${drive}${slash}`);
      } finally {
        execFileSync('subst', [drive, '/D']);
      }
    };

    it('works as a repository, and has the same checks', () =>
      withDrive(dir, async (top) => {
        const jj = await start({ dir: top });
        await jj.write({ path: 'a/b.txt', data: 'one' });
        await jj.describe({ message: 'one' });
        expect(fs.readFileSync(at('a/b.txt'), 'utf8')).toBe('one');
        const linked = { code: 'LINKED_METADATA' };
        for (const [name, work] of [
          ['store/graph.json', () => jj.describe({ message: 'two' })],
          ['store/workspaces.json', () => jj.workspace.add({ path: path.join(base, 'new') })],
        ]) {
          const full = at(`.jj/repo/${name}`);
          const own = fs.existsSync(full) ? fs.readFileSync(full) : null;
          fs.rmSync(full, { force: true });
          fs.symlinkSync(out('f'), full, 'file');
          await expect(work()).rejects.toMatchObject(linked);
          await expect(createJJ({ fs, dir: top })).rejects.toMatchObject(linked);
          fs.rmSync(full);
          if (own) fs.writeFileSync(full, own);
        }
      }));

    it('works as a workspace', async () => {
      const jj = await start();
      await jj.write({ path: 'a/b.txt', data: 'one' });
      await jj.describe({ message: 'one' });
      fs.mkdirSync(path.join(base, 'new'));
      await withDrive(path.join(base, 'new'), async (top) => {
        await jj.workspace.add({ path: top });
        expect(fs.readFileSync(path.join(base, 'new/a/b.txt'), 'utf8')).toBe('one');
      });
    });

    it('is not deleted as a workspace, also with force', async () => {
      const jj = await start();
      await jj.write({ path: 'a.txt', data: 'one' });
      fs.mkdirSync(path.join(base, 'new'));
      await withDrive(path.join(base, 'new'), async (top) => {
        const { id } = await jj.workspace.add({ path: top });
        fs.writeFileSync(path.join(base, 'new/own.txt'), 'x');
        await expect(jj.workspace.remove({ id, force: true })).rejects.toMatchObject({
          code: 'NOT_A_WORKSPACE',
        });
        expect(fs.readdirSync(path.join(base, 'new'))).toContain('own.txt');
        await jj.workspace.forget({ id });
      });
    });

    it('is what the drive alone means', async () => {
      await withDrive(dir, async (top) => {
        const jj = await start({ dir: top.slice(0, 2) });
        await jj.write({ path: 'a.txt', data: 'one' });
        expect(fs.readFileSync(at('a.txt'), 'utf8')).toBe('one');
        expect(fs.existsSync(at('.jj'))).toBe(true);
      });
    });
  });

  it.each(['new()', 'workspace.add()', 'restore()'])(
    'a link is one to a directory when %s makes both',
    async (how) => {
      const jj = await start();
      await jj.new({ message: 'links' });
      const id = jj.workingCopy.getCurrentChangeId();
      fs.mkdirSync(at('z/sub'), { recursive: true });
      fs.writeFileSync(at('z/sub/f'), 'inside');
      fs.symlinkSync('b', at('a'), 'dir'); // to a link that comes later by name
      fs.symlinkSync('z\\sub', at('b'), 'dir');
      await jj.describe({ message: 'links' });
      let place = dir;
      if (how === 'workspace.add()') {
        place = path.join(base, 'new');
        await jj.workspace.add({ path: place, changeId: id });
      } else {
        await jj.new({ parents: [await rootOf(jj)] });
        fs.rmSync(at('z'), { recursive: true, force: true }); // empty directories stay
        expect(fs.readdirSync(dir)).toEqual(['.jj']);
        if (how === 'new()') await jj.new({ parents: [id] });
        else await jj.restore({ from: id, paths: ['a', 'b', 'z/sub/f'] });
      }
      for (const name of ['a', 'b']) {
        expect(fs.lstatSync(path.join(place, name)).isSymbolicLink()).toBe(true);
        expect(fs.readdirSync(path.join(place, name))).toEqual(['f']);
        expect(fs.readFileSync(path.join(place, name, 'f'), 'utf8')).toBe('inside');
      }
    }
  );
});
