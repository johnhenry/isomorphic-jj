/** Ignored files belong to the working copy: a change has only the files that it tracks. */

import { jest } from '@jest/globals';
import { execFileSync } from 'child_process';
import fs from 'fs';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const PRIVATE = 'private\n';
const variables = [
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'XDG_CONFIG_HOME',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
];
const saved = Object.fromEntries(variables.map((name) => [name, process.env[name]]));
const setEnv = (values) => {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
};

let base;
let dir;
let jj;
let warn;
const at = (name) => path.join(dir, name);
const put = (name, data) => {
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  fs.writeFileSync(at(name), data);
};
const read = (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8') : null);
const remove = (name) => fs.rmSync(at(name), { recursive: true, force: true });
const open = (options) => createJJ({ fs, dir, git, ...options });
const start = async (options) => {
  jj = await open(options);
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
};
const current = () => jj.workingCopy.getCurrentChangeId();
const change = async (message, files, parents) => {
  if (parents) await jj.new({ parents });
  for (const [name, data] of Object.entries(files)) data === null ? remove(name) : put(name, data);
  await jj.describe({ message });
  return current();
};
/** Text of a file in the commit of a change, null when it has none. */
const inCommit = async (filepath, changeId = current()) => {
  const { commitId: oid } = await jj.graph.getChange(changeId);
  const found = await git.readBlob({ fs, dir, oid, filepath }).catch(() => null);
  return found && Buffer.from(found.blob).toString();
};
const recorded = async (name, changeId = current()) =>
  (await jj.graph.getChange(changeId)).fileSnapshot[name];
const warnings = () => warn.mock.calls.map(([text]) => text).join('\n');
/** Whether the text is in any object of Git. */
const inGit = async (text) => {
  for (const first of fs.readdirSync(at('.git/objects'))) {
    if (first.length !== 2) continue;
    for (const rest of fs.readdirSync(at(`.git/objects/${first}`))) {
      const { object } = await git.readObject({ fs, dir, oid: first + rest, format: 'content' });
      if (Buffer.from(object).includes(text)) return true;
    }
  }
  return false;
};

beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ignored-files-')));
  dir = path.join(base, 'repo');
  fs.mkdirSync(dir);
  const home = path.join(base, 'home');
  fs.mkdirSync(home);
  setEnv({
    GIT_CONFIG_GLOBAL: undefined,
    GIT_CONFIG_SYSTEM: '/dev/null',
    XDG_CONFIG_HOME: undefined,
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: undefined,
    HOMEPATH: undefined,
  });
});

afterEach(() => {
  setEnv(saved);
  warn.mockRestore();
  fs.rmSync(base, { recursive: true, force: true });
});

describe('what ignores a file', () => {
  const home = (name, data) => {
    const file = path.join(base, 'home', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file.replaceAll('\\', '/');
  };

  test.each([
    ['.gitignore', () => put('.gitignore', '.jj/\ncfg\n')],
    ['.gitignore in a directory', () => put('d/.gitignore', 'cfg\n'), 'd/cfg'],
    [
      '.git/info/exclude',
      () => {
        fs.mkdirSync(at('.git/info'), { recursive: true });
        fs.appendFileSync(at('.git/info/exclude'), '\ncfg\n');
      },
    ],
    ['~/.config/git/ignore', () => home('.config/git/ignore', 'cfg\n')],
    [
      '$XDG_CONFIG_HOME/git/ignore',
      () => {
        home('xdg/git/ignore', 'cfg\n');
        setEnv({ XDG_CONFIG_HOME: path.join(base, 'home/xdg') });
      },
    ],
    [
      '~/.config/git/ignore, with USERPROFILE only',
      () => {
        home('.config/git/ignore', 'cfg\n');
        // Git looks at it only on Windows.
        if (process.platform !== 'win32') return;
        setEnv({ HOME: undefined, HOMEDRIVE: base.slice(0, 2), HOMEPATH: '\\not-there' });
      },
    ],
    [
      '~/.config/git/ignore, with HOMEDRIVE and HOMEPATH',
      () => {
        home('.config/git/ignore', 'cfg\n');
        if (process.platform !== 'win32') return;
        const place = path.join(base, 'home');
        setEnv({ HOME: undefined, USERPROFILE: base });
        setEnv({ HOMEDRIVE: place.slice(0, 2), HOMEPATH: place.slice(2) });
      },
    ],
    [
      'core.excludesFile of the user, with \\ on Windows',
      () => {
        const file = path.join(base, 'home', 'excludes');
        home('excludes', 'cfg\n');
        home('.gitconfig', `[core]\n\texcludesFile = ${file.replaceAll('\\', '\\\\')}\n`);
      },
    ],
    [
      'core.excludesFile of the user',
      () => {
        home('excludes', 'cfg\n');
        home('.gitconfig', '[core]\n\texcludesFile = ~/excludes\n');
      },
    ],
    [
      'core.excludesFile in an included file',
      () => {
        home('excludes', 'cfg\n');
        home('.gitconfig', '[include]\n\tpath = more\n');
        home('more', '[core]\n\texcludesfile = ~/excludes\n');
      },
    ],
    [
      'core.excludesFile of the system',
      () => {
        const file = home('excludes', 'cfg\n');
        const system = home('system', `[core]\n\texcludesFile = "${file}"\n`);
        setEnv({ GIT_CONFIG_SYSTEM: system });
      },
    ],
    [
      'core.excludesFile of the repository, relative',
      async () => {
        put('rules', 'cfg\n');
        await git.setConfig({ fs, dir, path: 'core.excludesFile', value: 'rules' });
      },
    ],
  ])('%s', async (_, ignore, name = 'cfg') => {
    await start();
    await ignore();
    await change('one', { [name]: PRIVATE, other: 'other\n' });
    expect(await inCommit('other')).toBe('other\n');
    expect(await inCommit(name)).toBeNull();
    expect(await recorded(name)).toBeUndefined();
    await jj.bookmark.set({ name: 'b', target: current() });
    await jj.git.export();
    expect(await inGit(PRIVATE)).toBe(false);
    expect(read(name)).toBe(PRIVATE);
    // The same as Git itself.
    expect(
      execFileSync('git', ['check-ignore', name], { cwd: dir, env: { ...process.env } })
        .toString()
        .trim()
    ).toBe(name);
  });

  test('also when .git is a file that names the directory', async () => {
    home('.config/git/ignore', 'cfg\n');
    execFileSync('git', ['init', '-q', '--separate-git-dir', path.join(base, 'git')], { cwd: dir });
    fs.mkdirSync(path.join(base, 'git/info'), { recursive: true });
    fs.writeFileSync(path.join(base, 'git/info/exclude'), 'own\n');
    jj = await open();
    await jj.init();
    await change('one', { cfg: PRIVATE, own: PRIVATE, other: 'other\n' });
    expect(await recorded('other')).toBe('other\n');
    expect(await recorded('cfg')).toBeUndefined();
    expect(await recorded('own')).toBeUndefined();
  });

  test('also info/exclude of the main repository, in a linked worktree', async () => {
    const main = path.join(base, 'main');
    const run = (...args) => execFileSync('git', args, { cwd: main, stdio: 'pipe' });
    fs.mkdirSync(main);
    run('init', '-q');
    fs.writeFileSync(path.join(main, 'a'), 'a\n');
    run('add', '.');
    run('-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one');
    run('worktree', 'add', '-q', path.join(base, 'linked'));
    fs.mkdirSync(path.join(main, '.git/info'), { recursive: true });
    fs.writeFileSync(path.join(main, '.git/info/exclude'), 'own\n');
    dir = path.join(base, 'linked');
    jj = await createJJ({ fs, dir });
    await jj.init();
    await change('one', { own: PRIVATE, other: 'other\n' });
    expect(await recorded('other')).toBe('other\n');
    expect(await recorded('own')).toBeUndefined();
  });

  test('core.excludesFile replaces the default file', async () => {
    home('.config/git/ignore', 'cfg\n');
    home('.gitconfig', '[core]\n\texcludesFile = ~/none\n');
    await start();
    await change('one', { cfg: 'public\n' });
    expect(await inCommit('cfg')).toBe('public\n');
  });

  test('a file of rules that cannot be read gives one warning, and nothing fails', async () => {
    const file = home('.config/git/ignore', 'cfg\n');
    const promises = new Proxy(fs.promises, {
      get: (target, key) =>
        key === 'readFile'
          ? async (name, ...rest) => {
              if (String(name).replaceAll('\\', '/') === file) {
                throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
              }
              return target.readFile(name, ...rest);
            }
          : target[key],
    });
    await start({ fs: { ...fs, promises } });
    await change('one', { other: 'other\n' });
    await jj.status();
    expect(await inCommit('other')).toBe('other\n');
    expect(warnings().match(/Cannot read .*git\/ignore \(EACCES\)/g)).toHaveLength(1);
  });
});

describe('a rule that goes away', () => {
  let R;
  beforeEach(async () => {
    await start();
    R = await change('R', { '.gitignore': '.jj/\n', w: 'w' });
    await change('S', { '.gitignore': '.jj/\ncfg\n' }, [R]);
    put('cfg', PRIVATE);
  });

  test('by the user: the file is recorded like any new one', async () => {
    put('.gitignore', '.jj/\n');
    await jj.describe({ message: 'S' });
    expect(await inCommit('cfg')).toBe(PRIVATE);
    expect(warnings()).toMatch('Not ignored any more, and now in the change');
  });

  test.each([
    ['new()', () => jj.new({ parents: [R] })],
    ['edit()', () => jj.edit({ changeId: R })],
    ['restore()', () => jj.restore({ from: R })],
    ['undo()', () => jj.undo()],
  ])('by %s: the file stays out, with a warning', async (name, run) => {
    if (name === 'undo()') {
      // Back to before the rule.
      await jj.edit({ changeId: R });
      await jj.write({ path: '.gitignore', data: '.jj/\ncfg\n' });
      warn.mockClear();
    }
    await run();
    expect(read('.gitignore')).toBe('.jj/\n');
    // undo() goes back to a state where edit() had said it.
    if (name !== 'undo()') {
      expect(warnings()).toMatch('No .gitignore names these files any more: cfg.');
    }
    await jj.describe({ message: 'later' });
    await (await open()).describe({ message: 'again' });
    jj = await open();
    await jj.graph.load();
    await jj.workingCopy.load();
    expect(await inCommit('cfg')).toBeNull();
    expect(await inGit(PRIVATE)).toBe(false);
    expect(read('cfg')).toBe(PRIVATE);
    await jj.write({ path: 'cfg', data: 'public\n', track: true });
    await jj.describe({ message: 'tracked' });
    expect(await inCommit('cfg')).toBe('public\n');
  });
});

describe.each([true, false])('a change that tracks the name, autoSnapshot %s', (autoSnapshot) => {
  let P;
  let Q;
  beforeEach(async () => {
    await start();
    const R = await change('R', { '.gitignore': '.jj/\nk\nig/\n', w: 'w' });
    await jj.new({ parents: [R] });
    for (const path of ['k', 'ig/x', 'ig/y']) {
      await jj.write({ path, data: 'public\n', track: true });
    }
    await jj.describe({ message: 'P' });
    P = current();
    await jj.new({ parents: [R] });
    await jj.describe({ message: 'Q' });
    Q = current();
    expect(read('k')).toBeNull();
    put('k', PRIVATE);
    jj = await open({ autoSnapshot });
    await jj.graph.load();
    await jj.workingCopy.load();
  });

  test.each([
    ['edit()', () => jj.edit({ changeId: P })],
    ['new()', () => jj.new({ parents: [P] })],
    ['rebase()', () => jj.rebase({ changeId: Q, newParent: P })],
    ['squash()', () => jj.squash({ source: P, dest: Q })],
  ])('%s leaves the file of the user, and the change keeps its own', async (_, run) => {
    await run();
    expect(read('k')).toBe(PRIVATE);
    expect(warnings()).toMatch('in the place of files of the change, and stay: k.');
    expect((await jj.status()).notRecorded).toEqual(['k']);
    await jj.describe({ message: 'later' });
    expect(await inCommit('k')).toBe('public\n');
    expect(await inGit(PRIVATE)).toBe(false);
    // What the user did with it is not a change of the other file.
    remove('k');
    await jj.restore({ from: P, paths: ['k'] });
    expect(read('k')).toBe('public\n');
    expect((await jj.status()).notRecorded).toEqual([]);
  });

  test.each([
    ['merge()', () => jj.merge({ source: P })],
    ['restore()', () => jj.restore({ from: P, paths: ['k'] })],
  ])('%s stops before anything changes', async (_, run) => {
    await expect(run()).rejects.toMatchObject({ code: 'FILE_RESTORE_FAILED' });
    expect(read('k')).toBe(PRIVATE);
    await jj.describe({ message: 'later' });
    expect(await inGit(PRIVATE)).toBe(false);
  });

  test('undo() of remove() and of moveFile() leaves the file of the user', async () => {
    remove('k');
    await jj.edit({ changeId: P });
    for (const run of [
      () => jj.remove({ path: 'k' }),
      () => jj.moveFile({ from: 'k', to: 'k2' }),
    ]) {
      await run();
      put('k', PRIVATE);
      warn.mockClear();
      await jj.undo();
      expect(read('k')).toBe(PRIVATE);
      expect(warnings()).toMatch('in the place of files of the change, and stay: k.');
      await jj.describe({ message: 'later' });
      expect(await inCommit('k')).toBe('public\n');
      remove('k');
      await jj.restore({ from: P, paths: ['k'] });
    }
    expect(await inGit(PRIVATE)).toBe(false);
  });

  test('redo() of merge() leaves the file of the user', async () => {
    remove('k');
    await jj.merge({ source: P });
    await jj.undo();
    expect(read('k')).toBeNull();
    put('k', PRIVATE);
    await jj.redo();
    expect(read('k')).toBe(PRIVATE);
    await jj.describe({ message: 'later' });
    expect(await inCommit('k')).toBe('public\n');
    expect(await inGit(PRIVATE)).toBe(false);
  });

  test('operations.restore() leaves the file of the user, with a warning', async () => {
    remove('k');
    await jj.edit({ changeId: P });
    const { id: operation } = (await jj.operations.list())[0];
    const list = await jj.operations.list();
    const last = list.find((entry) => entry.id !== operation && entry.view.workingCopy === P);
    await jj.edit({ changeId: Q });
    put('k', PRIVATE);
    warn.mockClear();
    const result = await jj.operations.restore({ operation: (last || list.at(-1)).id });
    expect(read('k')).toBe(PRIVATE);
    if (result.notRestored) expect(warnings()).toMatch('and stay: k.');
    await jj.describe({ message: 'later' });
    expect(await inGit(PRIVATE)).toBe(false);
  });
});

describe('write(), writeStream() and moveFile()', () => {
  beforeEach(async () => {
    await start();
    await change('one', { '.gitignore': '.jj/\n*.log\nig/\n', w: 'w', 'd/a': 'a', 'd/b': 'b' });
  });
  const stream = async (args, data) => {
    const target = await jj.writeStream(args);
    await new Promise((resolve, reject) => {
      target.on('error', reject);
      target.on('finish', resolve);
      target.end(data);
    });
  };

  test.each([
    ['write()', (args) => jj.write({ ...args, data: 'text' })],
    ['writeStream()', (args) => stream(args, 'text')],
  ])('%s of an ignored name is tracked only on request', async (_, write) => {
    await write({ path: 'a.log' });
    await jj.describe({ message: 'one' });
    expect(read('a.log')).toBe('text');
    expect(await inCommit('a.log')).toBeNull();
    await write({ path: 'a.log', track: true });
    await jj.describe({ message: 'one' });
    expect(await inCommit('a.log')).toBe('text');
    // From now on it is a file like any other.
    put('a.log', 'edited');
    await jj.describe({ message: 'one' });
    expect(await inCommit('a.log')).toBe('edited');
  });

  test('moveFile() to an ignored name takes the file out, with a warning', async () => {
    await jj.moveFile({ from: 'w', to: 'w.log' });
    expect(warnings()).toMatch('Not in the change any more, as .gitignore names them: w.log');
    await jj.describe({ message: 'one' });
    expect(read('w.log')).toBe('w');
    expect(await inCommit('w.log')).toBeNull();
    expect(await inCommit('w')).toBeNull();
    await jj.undo();
    await jj.undo();
    expect(read('w')).toBe('w');
    await jj.moveFile({ from: 'w', to: 'w.log', track: true });
    await jj.describe({ message: 'one' });
    expect(await inCommit('w.log')).toBe('w');
  });

  test.each([
    ['moveFile()', (args) => jj.moveFile(args)],
    ['move()', (args) => jj.move(args)],
    ['file.move()', (args) => jj.file.move(args)],
  ])('%s of an ignored file onto a tracked one warns first', async (_, move) => {
    put('ig/k', PRIVATE);
    await jj.status();
    const { length } = jj.oplog.operations;
    let before;
    warn.mockImplementation(() => {
      before = [read('ig/k'), read('w'), jj.oplog.operations.length];
    });
    await move({ from: 'ig/k', to: 'w' });
    expect(warnings()).toMatch('Ignored files moved to a name that the change tracks: ig/k to w.');
    expect(before).toEqual([PRIVATE, 'w', length]);
    expect(await inGit(PRIVATE)).toBe(false);
    await jj.undo();
    expect([read('ig/k'), read('w')]).toEqual([PRIVATE, 'w']);
    await jj.describe({ message: 'one' });
    expect(await inGit(PRIVATE)).toBe(false);

    await move({ from: 'ig/k', to: 'w' });
    await jj.describe({ message: 'one' });
    expect(await inCommit('w')).toBe(PRIVATE);
  });

  test('moveFile() onto a tracked file does not warn for other files', async () => {
    await jj.moveFile({ from: 'd/a', to: 'w' });
    put('ig/k', PRIVATE);
    await jj.moveFile({ from: 'ig/k', to: 'w', track: true });
    put('ig/l', PRIVATE);
    await jj.moveFile({ from: 'ig/l', to: 'ig/m' });
    expect(warnings()).toBe('');
  });

  test('a directory moves to and from an ignored name', async () => {
    await jj.moveFile({ from: 'd', to: 'ig' });
    expect(warnings()).toMatch('ig/a, ig/b');
    await jj.describe({ message: 'one' });
    expect([await inCommit('ig/a'), await inCommit('d/a')]).toEqual([null, null]);
    await jj.moveFile({ from: 'ig', to: 'e' });
    await jj.describe({ message: 'one' });
    expect([await inCommit('e/a'), await inCommit('e/b')]).toEqual(['a', 'b']);
  });

  test('a file put where a tracked ignored directory was moved away stays out', async () => {
    await jj.moveFile({ from: 'd', to: 'ig', track: true });
    await jj.describe({ message: 'one' });
    expect(await inCommit('ig/a')).toBe('a');
    await jj.new();
    await jj.moveFile({ from: 'ig', to: 'z' });
    put('ig/a', PRIVATE);
    await jj.describe({ message: 'two' });
    expect(await inCommit('z/a')).toBe('a');
    expect(await inCommit('ig/a')).toBeNull();
    expect(await inGit(PRIVATE)).toBe(false);
  });
});

test('operations.revert() of new() brings the files of the change back', async () => {
  await start();
  const R = await change('R', { '.gitignore': '.jj/\nk\n', w: 'w' });
  await change('S', { w: 'S', s: 's' }, [R]);
  const S = current();
  await jj.new({ parents: [R] });
  put('k', PRIVATE);
  const { id } = (await jj.operations.list()).find((entry) => entry.view.workingCopy === current());
  const list = await jj.operations.list();
  const made = list.filter((entry) => entry.view.workingCopy === current());
  await jj.operations.revert({ operation: (made.length === 1 ? { id } : made.at(-1)).id });
  if (current() !== S) await jj.operations.revert({ operation: made[0].id });
  expect(current()).toBe(S);
  expect([read('w'), read('s'), read('k')]).toEqual(['S', 's', PRIVATE]);
  await jj.describe({ message: 'S' });
  expect([await inCommit('w'), await inCommit('s'), await inCommit('k')]).toEqual(['S', 's', null]);
  expect(await inCommit('s', R)).toBeNull();
});

test('a conflict in a tracked file that is ignored is in the commit too', async () => {
  await start();
  const R = await change('R', { '.gitignore': '.jj/\n', w: 'w', k: 'one\n' });
  const P = await change('P', { '.gitignore': '.jj/\nk\n', k: 'two\n' }, [R]);
  const Q = await change('Q', { '.gitignore': '.jj/\nk\n', k: null }, [R]);
  const S = await change('S', { '.gitignore': '.jj/\nk\n', k: 'three\n' }, [R]);
  for (const [changeId, newParent] of [
    [S, P],
    [P, Q],
  ]) {
    await jj.moveChange({ changeId, newParent });
    for (const id of [changeId, newParent]) {
      expect((await inCommit('k', id)) ?? undefined).toBe(await recorded('k', id));
    }
  }
});

test('a commit from elsewhere that tracks the name of an ignored file', async () => {
  await start();
  const R = await change('R', { '.gitignore': '.jj/\nk\n', w: 'w' });
  await jj.bookmark.set({ name: 'main', target: R });
  await jj.git.export();
  const other = path.join(base, 'other');
  const run = (...args) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
      stdio: 'pipe',
    });
  run('clone', '-q', '-b', 'main', dir, other);
  fs.writeFileSync(path.join(other, 'k'), 'public\n');
  run('-C', other, 'add', '-f', 'k');
  run('-C', other, 'commit', '-qm', 'k');
  await jj.new({ parents: [R] });
  put('k', PRIVATE);
  run('-C', dir, 'fetch', '-q', other, 'main:theirs');
  await jj.git.import();
  const theirs = (await jj.log({ revset: 'all()' })).find(({ description }) =>
    /^k\s*$/.test(description || '')
  );
  const oid = await git.resolveRef({ fs, dir, ref: 'refs/heads/theirs' });
  const found = theirs || jj.graph.getAll().find(({ commitId }) => commitId === oid);
  await jj.new({ parents: [found.changeId] });
  expect(read('k')).toBe(PRIVATE);
  await jj.describe({ message: 'mine' });
  await jj.bookmark.set({ name: 'mine', target: current() });
  await jj.git.export();
  expect(await inCommit('k')).toBe('public\n');
  expect(await inGit(PRIVATE)).toBe(false);
});

test('without the git option, ignored files stay out too', async () => {
  await start();
  await change('R', { '.gitignore': '.jj/\nk\n', w: 'w' });
  const plain = await createJJ({ fs, dir });
  await plain.status();
  put('k', PRIVATE);
  await plain.describe({ message: 'without Git' });
  const made = plain.workingCopy.getCurrentChangeId();
  await plain.new();
  jj = await open();
  await jj.describe({ changeId: made, message: 'with Git' });
  expect(await recorded('k', made)).toBeUndefined();
  await jj.git.export();
  expect(await inGit(PRIVATE)).toBe(false);
});

// Windows has no such names.
(process.platform === 'win32' ? test.skip : test).each([
  ['...', '...\n', null],
  ['...', '*\n!.gitignore\n', null],
  ['.../x', '/.../\n', null],
  ['d/...', '\n', '...\n'],
  ['d/.../x', 'd/*/x\n', null],
])('%s with the rules %j', async (name, rules, inner) => {
  await start();
  put('.gitignore', `.jj/\n${rules}`);
  if (inner) put('d/.gitignore', inner);
  await change('one', { [name]: 'dots\n' });
  expect(await recorded(name)).toBeUndefined();
  expect(await inCommit('.gitignore')).not.toBeNull();
  // It throws when Git does not ignore the file.
  execFileSync('git', ['check-ignore', '-q', name], { cwd: dir });
});

test('two instances on one repository', async () => {
  await start();
  const R = await change('R', { '.gitignore': '.jj/\nk\n', w: 'w' });
  await jj.new({ parents: [R] });
  await jj.write({ path: 'k', data: 'public\n', track: true });
  await jj.describe({ message: 'P' });
  const second = await open();
  await second.status();
  await jj.remove({ path: 'k' });
  put('k', PRIVATE);
  await second.describe({ message: 'from the second' });
  await jj.describe({ message: 'from the first' });
  await second.git.export();
  expect(await inGit(PRIVATE)).toBe(false);
  expect(read('k')).toBe(PRIVATE);
});

describe('a repository of 1.15.0', () => {
  let R;
  let S;
  let O;
  let before;
  const LEFT_OUT = '.jj/repo/store/left-out.json';

  const age = (had) => {
    // That one recorded the ignored files with the change, and had no format field.
    const graphFile = at('.jj/repo/store/graph.json');
    const graph = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
    delete graph.snapshotFormat;
    const add = (record) => {
      delete record.legacySnapshot;
      if (record.fileSnapshot && had[record.changeId]) record.fileSnapshot.k = had[record.changeId];
    };
    Object.values(graph.changes).forEach(add);
    fs.writeFileSync(graphFile, JSON.stringify(graph));
    const logFile = at('.jj/repo/op_log/oplog.jsonl');
    const aged = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const op = JSON.parse(line);
        delete op.snapshotFormat;
        delete op.stateBefore;
        if (op.view.fileSnapshot && had[op.view.workingCopy]) {
          op.view.fileSnapshot.k = had[op.view.workingCopy];
        }
        Object.values(op.changeSnapshot || {}).forEach(add);
        return JSON.stringify(op);
      });
    fs.writeFileSync(logFile, `${aged.join('\n')}\n`);
    return graph.version;
  };

  beforeEach(async () => {
    await start();
    R = await change('R', { '.gitignore': '.jj/\nk\n', w: 'w' });
    S = await change('S', { w: 'S' }, [R]);
    O = await change('O', { o: 'o' }, [R]);
    put('k', 'private O\n');
    before = { version: age({ [R]: 'private R\n', [S]: 'private S\n', [O]: 'private O\n' }) };
    jj = await open();
    await jj.graph.load();
    await jj.workingCopy.load();
    warn.mockClear();
  });

  test('its changes have only what their commits have', async () => {
    await jj.describe({ message: 'O' });
    for (const id of [R, S, O]) expect(await recorded('k', id)).toBeUndefined();
    expect(read('k')).toBe('private O\n');
    // An older version refuses any other number.
    const graph = JSON.parse(fs.readFileSync(at('.jj/repo/store/graph.json'), 'utf8'));
    expect(graph.version).toBe(before.version);
    await jj.squash({ source: S, dest: O });
    await jj.duplicate({ changes: [R] });
    await jj.bookmark.set({ name: 'b', target: O });
    await jj.git.export();
    expect(await inGit('private')).toBe(false);
  });

  test('the content from then comes back with the change, once', async () => {
    remove('k');
    await jj.edit({ changeId: S });
    expect(read('k')).toBe('private S\n');
    await jj.describe({ message: 'S' });
    expect(await inCommit('k')).toBeNull();
    // Now R has no place for its own.
    await jj.edit({ changeId: R });
    expect(read('k')).toBe('private S\n');
    expect(Object.keys(JSON.parse(fs.readFileSync(at(LEFT_OUT), 'utf8')).changes)).toEqual([R]);
    await jj.edit({ changeId: O });
    remove('k');
    await jj.edit({ changeId: R });
    expect(read('k')).toBe('private R\n');
    expect(JSON.parse(fs.readFileSync(at(LEFT_OUT), 'utf8')).changes).toEqual({});
    expect(await inGit('private')).toBe(false);
  });

  test('what was kept stays when that version was used again', async () => {
    await jj.status();
    age({ [S]: 'private too\n' });
    jj = await open();
    await jj.status();
    const { changes } = JSON.parse(fs.readFileSync(at(LEFT_OUT), 'utf8'));
    expect(changes).toEqual({ [R]: { k: 'private R\n' }, [S]: { k: 'private too\n' } });
  });

  test('log() and show() work when nothing can be written (issue #147)', async () => {
    const files = () =>
      fs
        .readdirSync(at('.jj'), { recursive: true })
        .filter((name) => fs.statSync(at(`.jj/${name}`)).isFile())
        .map((name) => [name, fs.readFileSync(at(`.jj/${name}`), 'latin1')]);
    const was = files();
    const refuse = async (name) => {
      throw Object.assign(new Error(`EROFS: read-only file system, '${name}'`), { code: 'EROFS' });
    };
    const writers = ['writeFile', 'mkdir', 'rename', 'unlink', 'appendFile', 'rm', 'rmdir'];
    const readOnly = {
      ...fs,
      promises: { ...fs.promises, ...Object.fromEntries(writers.map((name) => [name, refuse])) },
    };
    const reader = await createJJ({ fs: readOnly, dir, git, http: {} });
    expect((await reader.log()).length).toBeGreaterThan(2);
    expect((await reader.show({ change: S })).fileSnapshot.k).toBeUndefined();
    expect(await reader.bookmark.list()).toBeDefined();
    await expect(reader.describe({ message: 'x' })).rejects.toMatchObject({
      code: 'STORAGE_WRITE_FAILED',
    });
    expect(files()).toEqual(was);
    // And later, where it can.
    await jj.describe({ message: 'O' });
    expect(await recorded('k', S)).toBeUndefined();
    expect(Object.keys(JSON.parse(fs.readFileSync(at(LEFT_OUT), 'utf8')).changes)).toEqual([R, S]);
  });

  test('it is changed later when it is opened without Git first', async () => {
    const plain = await createJJ({ fs, dir });
    await plain.describe({ message: 'without Git' });
    jj = await open();
    await jj.describe({ changeId: S, message: 'with Git' });
    expect(await recorded('k', S)).toBeUndefined();
    expect(await inGit('private')).toBe(false);
  });

  test('undo() past the upgrade leaves the ignored file, and never commits it', async () => {
    await jj.new({ parents: [S] });
    for (let i = 0; i < 6; i++) {
      await jj.undo().catch((error) => expect(error.code).toMatch(/UNDO|NOTHING/));
      expect(read('k')).toBe('private O\n');
      await jj.git.export().catch(() => {});
    }
    await jj.describe({ message: 'later' });
    expect(await inGit('private')).toBe(false);
  });

  test('operations.restore() to before the upgrade writes the file when there is none', async () => {
    remove('k');
    const list = await jj.operations.list();
    const target = list.find(({ view }) => view.workingCopy === S && view.fileSnapshot?.k);
    await jj.operations.restore({ operation: target.id });
    expect(current()).toBe(S);
    expect(read('k')).toMatch(/^private/);
    await jj.describe({ message: 'later' });
    expect(await inGit('private')).toBe(false);
  });
});

test('without Git, a file of 1.15.0 stays that was tracked before a rule named it (issue #148)', async () => {
  dir = path.join(base, 'plain');
  fs.mkdirSync(dir);
  const plain = await createJJ({ fs, dir });
  await plain.init({ userName: 'T', userEmail: 't@example.com' });
  const ids = [];
  const add = async (files, parents) => {
    if (ids.length > 0) await plain.new({ parents });
    for (const [name, data] of Object.entries(files)) await plain.write({ path: name, data });
    ids.push((await plain.describe({ message: 'x' })).changeId);
  };
  await add({ k: 'tracked\n' }, []);
  await add({ '.gitignore': '.jj/\nk\nsecret\n' }, [ids[0]]);
  await add({ w: 'w' }, [ids[1]]);
  const graphFile = at('.jj/repo/store/graph.json');
  const graph = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
  delete graph.snapshotFormat;
  // The children come first in the file, and 1.15.0 recorded ignored files too.
  graph.changes = Object.fromEntries(Object.entries(graph.changes).reverse());
  for (const id of ids.slice(1)) graph.changes[id].fileSnapshot.secret = 'private\n';
  fs.writeFileSync(graphFile, JSON.stringify(graph));

  const later = await createJJ({ fs, dir });
  await later.log();
  for (const id of ids) {
    const { fileSnapshot } = await later.graph.getChange(id);
    expect(fileSnapshot.k).toBe('tracked\n');
    expect(fileSnapshot.secret).toBeUndefined();
  }
});
