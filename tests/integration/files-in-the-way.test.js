/**
 * A change has a file where the disk has a directory, or the other way round. What is
 * there is recorded completely and then replaced, or nothing there is touched, and the
 * user is told (issue #127).
 */

import { jest } from '@jest/globals';
import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'isomorphic-git/http/node';
import git from 'isomorphic-git';
import net from 'net';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const isPosix = process.platform !== 'win32';
const canHide = isPosix && process.getuid() !== 0;

let dir;
let jj;
let warn;
let servers;

const at = (name) => path.join(dir, name);
const open = (options) => createJJ({ fs, dir, git, http, ...options });
const checkedOut = () => jj.workingCopy.getCurrentChangeId();
/** An empty directory is not in the way. */
const makeRoom = (name) => {
  fs.mkdirSync(path.dirname(at(name)), { recursive: true });
  if (fs.lstatSync(at(name), { throwIfNoEntry: false })?.isDirectory()) fs.rmdirSync(at(name));
};
const put = (name, data, mode) => {
  makeRoom(name);
  fs.writeFileSync(at(name), data);
  if (mode !== undefined) fs.chmodSync(at(name), mode);
};
const listen = (name) =>
  new Promise((resolve) => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    servers.push(net.createServer().listen(at(name), resolve));
  });
const pipe = (name) => {
  makeRoom(name);
  execFileSync('mkfifo', [at(name)]);
};
/** Everything below a directory, also what cannot be read. */
const look = (from = '', found = {}) => {
  for (const entry of fs.readdirSync(at(from), { withFileTypes: true })) {
    const name = from ? `${from}/${entry.name}` : entry.name;
    if (['.jj', '.git'].includes(name)) continue;
    const mode = fs.lstatSync(at(name)).mode & 0o777;
    if (entry.isDirectory()) look(name, found);
    else if (!entry.isFile()) found[name] = entry.isFIFO() ? 'pipe' : 'socket';
    else {
      if (isPosix) fs.chmodSync(at(name), 0o600);
      found[name] = fs.readFileSync(at(name), 'utf8');
      if (isPosix) fs.chmodSync(at(name), mode);
    }
  }
  return found;
};
const namesInGit = async (changeId) =>
  await git.listFiles({ fs, dir, ref: (await jj.graph.getChange(changeId)).commitId });
const warnings = () => warn.mock.calls.join('\n');

beforeEach(async () => {
  servers = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'way-'));
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  jj = await open();
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
});

afterEach(async () => {
  warn.mockRestore();
  await Promise.all(servers.map((server) => new Promise((done) => server.close(done))));
  const reopen = (name) => {
    for (const entry of fs.readdirSync(name, { withFileTypes: true })) {
      const child = path.join(name, entry.name);
      if (!entry.isDirectory()) continue;
      fs.chmodSync(child, 0o700);
      reopen(child);
    }
  };
  if (isPosix) reopen(dir);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** `target` has a file, and the change made after it does not. @returns both change IDs */
const start = async (name) => {
  await jj.write({ path: 'k', data: 'k\n' });
  await jj.describe({ message: 'base' });
  const base = checkedOut();
  await jj.new();
  await jj.write({ path: name, data: 'of target\n' });
  await jj.write({ path: 'other', data: 'other\n' });
  await jj.describe({ message: 'target' });
  const target = checkedOut();
  await jj.new({ parents: [base] });
  await jj.write({ path: 'mine', data: 'mine\n' });
  await jj.describe({ message: 'mine' });
  return { target, mine: checkedOut() };
};

const kinds = [
  ['an ignored file', 'd', () => put('d/.env', 'SECRET\n', 0o600), true],
  ['a file of a nested repository', 'd', () => put('d/r/.git/HEAD', 'ref\n'), true],
  ['a file of a nested jj repository', 'd', () => put('d/r/.jj/graph', '{}\n'), true],
  ['an installed package', 'd', () => put('d/node_modules/p/i.js', 'p\n'), true],
  ['a file that cannot be read', 'd', () => put('d/secret', 'x\n', 0), canHide],
  [
    'a directory that cannot be read',
    'd',
    () => {
      put('d/sub/x', 'x\n');
      fs.chmodSync(at('d/sub'), 0o300);
    },
    canHide,
  ],
  ['a pipe', 'd', () => pipe('d/p'), isPosix],
  ['a socket', 'd', () => listen('d/s'), isPosix],
  ['a pipe for the file', 'd', () => pipe('d'), isPosix],
  ['a pipe for the directory', 'd/f', () => pipe('d'), isPosix],
  ['an unreadable file for the directory', 'd/f', () => put('d', 'x\n', 0), canHide],
  ['an unreadable file for the file', 'd', () => put('d', 'x\n', 0), canHide],
  ['an ignored file for the directory', '.env/f', () => put('.env', 'SECRET\n'), true],
  ['an ignored file for the file', '.env', () => put('.env', 'SECRET\n'), true],
].filter(([, , , canRun]) => canRun);

describe.each(kinds)('%s', (kind, name, make) => {
  const place = name.split('/')[0];
  const see = () => {
    if (fs.lstatSync(at(place)).isDirectory()) {
      if (fs.existsSync(at('d/sub'))) fs.chmodSync(at('d/sub'), 0o700);
      const found = look(place);
      if (fs.existsSync(at('d/sub'))) fs.chmodSync(at('d/sub'), 0o300);
      return found;
    }
    return Object.fromEntries(Object.entries(look()).filter(([file]) => file === place));
  };

  test.each([
    ['edit()', true, (target) => jj.edit({ changeId: target })],
    ['new()', true, (target) => jj.new({ parents: [target] })],
    ['edit()', false, (target) => jj.edit({ changeId: target })],
    ['new()', false, (target) => jj.new({ parents: [target] })],
  ])('stays with everything next to it through %s, autoSnapshot %s', async (_, auto, run) => {
    const { target, mine } = await start(name);
    if (name === 'd') put('.gitignore', '.env\n');
    else fs.appendFileSync(at('.gitignore'), '.env\n');
    if (!auto) jj = await open({ autoSnapshot: false });
    await jj.status();
    if (name === 'd' && !kind.includes(' for the ')) put('d/beside', 'beside\n');
    await make();
    const before = see();
    warn.mockClear();
    await run(target);
    expect(see()).toEqual(before);
    expect(fs.readFileSync(at('other'), 'utf8')).toBe('other\n');
    expect(warnings()).toMatch(
      new RegExp(
        `(Left as they are, their content is not in the change|and stay): ${name.replace('.', '\\.')}\\. `
      )
    );
    for (const file of await namesInGit(mine)) expect(file.startsWith(place)).toBe(false);
    const files = Object.keys((await jj.graph.getChange(mine)).fileSnapshot);
    expect(files.filter((file) => file.startsWith(`${place}/`) || file === place)).toEqual([]);
    await jj.undo();
    expect(see()).toEqual(before);
    expect(checkedOut()).toBe(mine);
    await jj.redo();
    expect(see()).toEqual(before);
  });

  test('makes restore() and merge() stop before anything changes', async () => {
    const { target } = await start(name);
    fs.appendFileSync(at('.gitignore'), '.env\n');
    await jj.status();
    await make();
    const before = see();
    for (const run of [
      () => jj.restore({ from: target, paths: [name] }),
      () => jj.merge({ source: target }),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: 'FILE_RESTORE_FAILED' });
      expect(see()).toEqual(before);
      expect(fs.existsSync(at('other'))).toBe(false);
    }
  });
});

test('other files nothing tracks are recorded, replaced and named', async () => {
  const { target, mine } = await start('d');
  put('d/a', 'a\n', 0o600);
  put('d/b', 'b\n');
  const before = look();
  await jj.edit({ changeId: target });
  expect(fs.readFileSync(at('d'), 'utf8')).toBe('of target\n');
  expect(warnings()).toMatch('Replaced files that nothing tracked: d/a, d/b. undo() brings');
  expect((await jj.graph.getChange(mine)).fileSnapshot).toMatchObject({ 'd/a': 'a\n' });
  await jj.undo();
  expect(look()).toEqual(before);
  if (isPosix) {
    expect(fs.statSync(at('d/a')).mode & 0o777).toBe(0o600);
    expect(fs.statSync(at('d/b')).mode & 0o777).toBe(0o644);
  }
});

test.each([
  ['restore()', (target) => jj.restore({ from: target, paths: ['d'] })],
  ['merge()', (target) => jj.merge({ source: target })],
  ['edit()', (target) => jj.edit({ changeId: target })],
])('an empty directory makes room in %s', async (_, run) => {
  const { target } = await start('d');
  fs.mkdirSync(at('d/empty'), { recursive: true });
  await run(target);
  expect(fs.readFileSync(at('d'), 'utf8')).toBe('of target\n');
  expect(warnings()).toBe('');
});

test('new() keeps a file that nothing tracks, without automatic snapshots', async () => {
  jj = await open({ autoSnapshot: false });
  const { target, mine } = await start('config');
  put('config', 'my own\n');
  const { changeId } = await jj.new({ parents: [target] });
  expect(fs.readFileSync(at('config'), 'utf8')).toBe('my own\n');
  expect(warnings()).toContain('nothing tracks');
  expect(warnings()).toContain('config');
  expect((await jj.graph.getChange(changeId)).fileSnapshot.config).toBe('of target\n');
  expect(await namesInGit(mine)).not.toContain('config');
  for (const step of ['undo', 'redo', 'undo']) {
    await jj[step]();
    expect(fs.readFileSync(at('config'), 'utf8')).toBe('my own\n');
  }
});

test('undo() brings back what the second of two redo() replaced', async () => {
  for (const message of ['one', 'two']) {
    await jj.write({ path: 'a', data: `${message}\n` });
    await jj.describe({ message });
  }
  for (const step of ['undo', 'undo', 'redo']) await jj[step]();
  put('a', 'work\n');
  put('new', 'new\n');
  const before = look();
  await jj.redo();
  await jj.undo();
  expect(look()).toEqual(before);
});

test.each([true, false])('undo() twice and redo() twice keep it, autoSnapshot %s', async (auto) => {
  jj = await open({ autoSnapshot: auto });
  await jj.write({ path: 'd', data: 'd\n' });
  await jj.describe({ message: 'one' });
  await jj.new();
  await jj.remove({ path: 'd' });
  await jj.describe({ message: 'two' });
  put('d/note', 'note\n');
  for (const step of ['undo', 'undo', 'redo', 'redo']) await jj[step]();
  expect(look()).toMatchObject({ 'd/note': 'note\n' });
});

test.each([
  ['cfg', 'cfg'],
  ['conf', 'conf/key'],
])('an ignored file in the place of %s stays, and stays out: %s', async (name, own) => {
  await jj.write({ path: name, data: 'old\n' });
  await jj.describe({ message: 'tracks it' });
  const target = checkedOut();
  await jj.new();
  await jj.remove({ path: name });
  await jj.write({ path: '.gitignore', data: `${own}\n` });
  await jj.describe({ message: 'ignores it' });
  put(own, 'private\n');
  for (const run of [
    () => jj.edit({ changeId: target }),
    () => jj.new({ parents: [target] }),
    () => jj.abandon(),
  ]) {
    warn.mockClear();
    await run();
    expect(look()[own]).toBe('private\n');
    expect(warnings()).toMatch(`and stay: ${name}. The change keeps its version of them.`);
    await jj.describe({ message: 'later' });
    const { fileSnapshot } = await jj.graph.getChange(checkedOut());
    expect([fileSnapshot[name], fileSnapshot[own]]).toEqual([
      'old\n',
      name === own ? 'old\n' : undefined,
    ]);
    await jj.undo();
    await jj.undo();
  }
  // The way to get the other version that the warning names.
  await jj.edit({ changeId: target });
  fs.renameSync(at(own), `${dir}-kept`);
  if (own !== name) fs.rmdirSync(at(name));
  await jj.restore({ from: target, paths: [name] });
  expect(look()[name]).toBe('old\n');
  await jj.status();
  fs.rmSync(`${dir}-kept`);
  expect((await jj.graph.getChange(target)).fileSnapshot[name]).toBe('old\n');
});

/*
 * Random commands with files in the way. Whatever a command takes from the disk is in a
 * change, or undo() brings it back (after an undo(), redo()). Run more of them with WAY_SEED and WAY_RUNS.
 */
describe('nothing is lost', () => {
  const NAMES = ['d', 'd/f', 'd/f/g', 'e', 'e/x'];
  const refusals =
    /^(FILE_RESTORE_FAILED|SNAPSHOT_FILE_FAILED|INVALID_OPERATION|CANNOT_UNDO|NOTHING_TO_REDO|NOTHING_TO_UNDO|INVALID_ARGUMENTS?|MERGE_ERROR|MERGE_CONFLICT|MERGE_FILE_READ_FAILED|GIT_SYNC_FAILED|CONTENT_NOT_AVAILABLE|NO_COMMON_ANCESTOR|FILE_NOT_FOUND|CHANGE_NOT_FOUND)$/;
  const first = Number(process.env.WAY_SEED || 1);
  const seeds = Array.from({ length: Number(process.env.WAY_RUNS || 8) }, (_, i) => first + i);

  test.each(seeds)(
    'seed %i',
    async (seed) => {
      let s = seed * 104729;
      const random = () => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = (list) => list[Math.floor(random() * list.length)];
      const live = () => jj.graph.getAll().filter((change) => !change.abandoned);
      const any = () => pick(live()).changeId;
      const auto = random() < 0.7;
      let count = 0;
      const text = () => `content ${seed}.${count++}\n`;
      const clear = (name) => {
        for (let end = name.indexOf('/'); end > 0; end = name.indexOf('/', end + 1)) {
          const parent = at(name.slice(0, end));
          if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory() === false) {
            fs.unlinkSync(parent);
          }
        }
        fs.rmSync(at(name), { recursive: true, force: true });
      };
      const obstacles = {
        untracked: () => put('d/note', text()),
        private: () => isPosix && put('e/key', text(), 0o600),
        ignored: () => put(pick(['d/.env', 'e/.env']), text()),
        hidden: () => canHide && put('d/hidden', text(), 0),
        nested: () => {
          put('e/repo/.git/HEAD', text());
          put('e/repo/src', text());
        },
        pipe: () => isPosix && pipe('d/pipe'),
        socket: () => isPosix && listen('e/sock'),
      };
      const obstruct = async () => {
        const kind = pick(Object.keys(obstacles));
        const place = ['untracked', 'hidden', 'pipe'].includes(kind) ? 'd' : 'e';
        for (const name of [place, 'd', 'e']) {
          if (!fs.lstatSync(at(name), { throwIfNoEntry: false })?.isDirectory()) clear(name);
        }
        if (fs.existsSync(at('d/pipe'))) fs.unlinkSync(at('d/pipe'));
        if (fs.existsSync(at('e/sock'))) return kind;
        if (kind === 'hidden') fs.rmSync(at('d/hidden'), { force: true });
        await obstacles[kind]();
        return kind;
      };
      const work = async () => {
        const name = pick(NAMES);
        clear(name);
        if (random() < 0.8) await jj.write({ path: name, data: text() });
      };
      const commands = {
        edit: () => jj.edit({ changeId: any() }),
        new: () => jj.new({ parents: [any()] }),
        rebase: () => jj.rebase({ changeId: any(), newParent: any() }),
        squash: () => jj.squash({ source: any(), dest: any() }),
        merge: () => jj.merge({ source: any() }),
        abandon: () => jj.abandon({ changeId: any() }),
        restore: () => jj.restore({ from: any() }),
        describe: () => jj.describe({ message: `m${count++}` }),
        status: () => jj.status(),
        undo: () => jj.undo(),
        redo: () => jj.redo(),
        restoreOperation: async () =>
          jj.operations.restore({ operation: pick((await jj.operations.list()).slice(0, 6)).id }),
        parallelize: () => jj.parallelize({ changes: [any(), any()], parent: any() }),
        stack: () => jj.parallelize({ changes: [any(), any()] }),
        absorb: () => jj.absorb(),
        resolve: () => jj.conflicts.resolveAll({ strategy: pick(['ours', 'theirs']) }),
      };

      fs.appendFileSync(at('.gitignore'), '\n.env\n');
      for (let i = 0; i < 4; i++) {
        if (i > 0) await jj.new({ parents: [any()] });
        await work();
        await jj.describe({ message: `c${i}` });
      }
      jj = await open({ autoSnapshot: auto });
      await jj.status();

      const isAfterUndo = async () => {
        let redone = 0;
        for (const { description } of await jj.operations.list()) {
          if (description === 'redo operation') redone++;
          else if (description !== 'undo operation') return false;
          else if (redone-- === 0) return true;
        }
        return false;
      };

      let alwaysIgnored = true;
      const done = [auto ? 'auto' : 'no autoSnapshot'];
      for (let step = 0; step < 14; step++) {
        if (random() < 0.3) await work().catch(() => done.push('(no work)'));
        if (random() < 0.7) done.push(await obstruct());
        const before = look();
        alwaysIgnored &&= Boolean(before['.gitignore']?.includes('.env'));
        let name = pick(Object.keys(commands));
        // With other operations in between, redo() goes back over them (issue #122).
        if (name === 'redo' && !(await isAfterUndo())) name = 'undo';
        done.push(name);
        const lastBefore = (await jj.operations.list())[0].id;
        const label = `seed ${seed}: ${done.join()}`;
        try {
          await commands[name]();
        } catch (error) {
          if (!refusals.test(error.code)) throw new Error(`${label}: ${error.stack}`);
          done.push(error.code);
        }
        const recorded = async () => {
          await jj.conflicts.list();
          return JSON.stringify([
            jj.graph.getAll().map((change) => change.fileSnapshot),
            await jj.conflicts.list({ includeResolved: true }),
          ]);
        };
        const lost = async () => {
          const now = Object.values(look());
          const inChanges = await recorded();
          return Object.entries(before).filter(
            ([, data]) =>
              !now.includes(data) && !inChanges.includes(JSON.stringify(data).slice(1, -1))
          );
        };
        const onItself = live().filter(({ changeId, parents }) =>
          parents.some((id) => id === changeId || jj.graph.getAncestors(id).includes(changeId))
        );
        expect({ label, onItself }).toEqual({ label, onItself: [] });
        const gone = await lost();
        const mustStay = gone.filter(
          ([file, data]) => /^(pipe|socket)$/.test(data) || /hidden|repo\//.test(file)
        );
        expect({ label, mustStay }).toEqual({ label, mustStay: [] });
        if (gone.length > 0) {
          const back = () => (name === 'undo' ? jj.redo() : jj.undo());
          const { restoredState } = await back();
          const missing = (await lost()).map(([file]) => file);
          if (missing.length > 0) {
            // An ignored file that the command wrote is in the way now, and stays. That is
            // reported, and operations.restore() brings all back once there is room.
            expect({ label, told: restoredState.notRestored }).toEqual({
              label,
              told: expect.arrayContaining(missing),
            });
            for (const file of missing) {
              const top = file.split('/')[0];
              if (fs.existsSync(at(top))) fs.renameSync(at(top), at(`aside-${step}-${top}`));
            }
            await jj.operations.restore({ operation: lastBefore });
          }
          expect({ label, lost: await lost() }).toEqual({ label, lost: [] });
          if (missing.length === 0) await (name === 'undo' ? jj.undo() : jj.redo());
        }
        for (const change of live()) {
          const inGit = await git.listFiles({ fs, dir, ref: change.commitId });
          const names = [...inGit, ...Object.keys(change.fileSnapshot)];
          const wrong = names.filter((file) => /e\/repo|pipe|sock/.test(file));
          wrong.push(...inGit.filter((file) => /hidden/.test(file)));
          // Without the .gitignore on disk, nothing is ignored, and what is tracked then stays so.
          if (alwaysIgnored) wrong.push(...inGit.filter((file) => /\.env$/.test(file)));
          expect({ label, wrong }).toEqual({ label, wrong: [] });
        }
      }
    },
    120000
  );
});
