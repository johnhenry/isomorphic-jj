/**
 * Random commands in a repository where some changes track files that others ignore, and
 * where the user has files of their own under the same names. Two rules:
 *
 * 1. An ignored file that the user put there, and that nothing tracks, never gets into a commit.
 * 2. What was on disk before a command is after it on disk, in `.jj` or in `.git`.
 *
 * `SEEDS=1000-1500 npx jest private-files-random` runs others, `TRACE=1` prints the commands.
 */

import { jest } from '@jest/globals';
import { execFileSync } from 'child_process';
import fs from 'fs';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const STEPS = 14;
const NAMES = ['k', 'ig/x', 'ig/y'];
const [FIRST, LAST] = (process.env.SEEDS || '1-40').split('-').map(Number);
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const LINES = '1\n2\n3\n4\n5\n';

/** Numbers from 0 to 1, the same ones for the same seed (mulberry32). */
const randomOf = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** All files below a directory. */
const walk = (directory) =>
  fs
    .readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? walk(path.join(directory, entry.name))
        : [path.join(directory, entry.name)]
    );

const play = async (seed, dir) => {
  const random = randomOf(seed);
  const int = (n) => Math.floor(random() * n);
  const pick = (list) => list[int(list.length)];
  const at = (name) => path.join(dir, name);
  const put = (name, data) => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), data);
  };
  const read = (name) => {
    try {
      return fs.readFileSync(at(name), 'utf8');
    } catch {
      return null;
    }
  };
  const run = (...args) => execFileSync('git', args, { cwd: dir, env, stdio: 'pipe' });
  const commit = (message) => {
    run('add', '-f', '.');
    run('commit', '-qm', message);
  };

  // main ignores the names; p and q track some of them; r has no rule for k.
  run('init', '-q', '-b', 'main');
  put('.gitignore', '.jj/\nk\nig/\n');
  put('w', 'w\n');
  commit('main');
  run('checkout', '-qb', 'p');
  for (const name of NAMES) put(name, `${LINES}p\n`);
  commit('p');
  run('checkout', '-qb', 'q', pick(['main', 'p']));
  put('k', `q\n${LINES}`);
  commit('q');
  run('checkout', '-qb', 'r', 'main');
  put('.gitignore', '.jj/\nig/\n');
  commit('r');
  run('checkout', '-q', pick(['main', 'p', 'q', 'r']));

  const autoSnapshot = random() < 0.75;
  /** How many writes still work, to stop a command halfway. */
  let left = Infinity;
  const writing = ['writeFile', 'rename', 'unlink', 'mkdir', 'chmod', 'rm', 'symlink'];
  const promises = new Proxy(fs.promises, {
    get: (target, key) =>
      writing.includes(key)
        ? async (...args) => {
            if (left-- <= 0) throw Object.assign(new Error('stopped'), { code: 'EIO' });
            return target[key](...args);
          }
        : target[key],
  });
  const open = async () => {
    left = Infinity;
    const jj = await createJJ({ fs: { ...fs, promises }, dir, git, autoSnapshot });
    await jj.graph.load();
    await jj.workingCopy.load();
    return jj;
  };
  let jj = await createJJ({ fs: { ...fs, promises }, dir, git, autoSnapshot });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.git.import();

  const current = () => jj.workingCopy.getCurrentChangeId();
  const all = () => jj.graph.getAll();
  const ids = () =>
    all()
      .filter((change) => !change.abandoned && !/^0*$/.test(change.commitId || ''))
      .map((change) => change.changeId);
  const id = () => pick(ids());
  const isTracked = (name) =>
    all().find((change) => change.changeId === current())?.fileSnapshot?.[name] !== undefined;
  const isIgnored = (name) =>
    (read('.gitignore') || '').split('\n').some((rule) => rule && `${name}/`.startsWith(rule));

  const seen = new Set();
  const committed = async () => {
    const objects = path.join(dir, '.git/objects');
    for (const file of walk(objects)) {
      const oid = path.relative(objects, file).replace(/[\\/]/g, '');
      if (oid.length !== 40 || seen.has(oid)) continue;
      seen.add(oid);
      const { type } = await git.readObject({ fs, dir, oid, format: 'parsed' });
      if (type !== 'commit') continue;
      for (const name of NAMES) {
        const found = await git.readBlob({ fs, dir, oid, filepath: name }).catch(() => null);
        const text = found && Buffer.from(found.blob).toString();
        if (text?.includes('PRIVATE')) return `${name} of the user is in commit ${oid}`;
      }
    }
    return null;
  };

  let count = 0;
  const commands = {
    abandon: () => jj.abandon({ changeId: id() }),
    'abandon @': () => jj.abandon(),
    absorb: () => jj.absorb(),
    backout: () => jj.backout({ revision: id() }),
    commit: () => jj.commit({ message: `m${count++}` }),
    describe: () => jj.describe({ message: `m${count++}` }),
    'describe other': () => jj.describe({ changeId: id(), message: `m${count++}` }),
    duplicate: () => jj.duplicate({ changes: [id()] }),
    'duplicate @': () => jj.duplicate({ changes: [current()] }),
    edit: () => jj.edit({ changeId: id() }),
    'edit again': () => jj.edit({ changeId: id() }),
    export: () => jj.git.export(),
    import: () => jj.git.import(),
    merge: () => jj.merge({ source: id() }),
    moveChange: () => jj.moveChange({ changeId: id(), newParent: id() }),
    moveFile: () => {
      const [from, to] = [pick(['w', ...NAMES]), pick([...NAMES, 'n', 'ig'])];
      // Then the user puts it in the change.
      const isPublic = NAMES.includes(to) && (isTracked(to) || !isIgnored(to));
      if (isPublic && read(from)?.includes('PRIVATE')) return undefined;
      return jj.moveFile({ from, to });
    },
    'move directory': () => jj.moveFile({ from: 'ig', to: pick(['open', 'ig/deep']) }),
    'move back': () => jj.moveFile({ from: 'open', to: 'ig' }),
    new: () => jj.new(),
    'new on': () => jj.new({ parents: [id()] }),
    'new merge': () => jj.new({ parents: [id(), id()] }),
    'new before': () => jj.new({ insertBefore: id() }),
    'new after': () => jj.new({ insertAfter: id() }),
    parallelize: () => jj.parallelize({ changes: [id(), id()], parent: id() }),
    rebase: () => jj.rebase({ changeId: id(), newParent: id() }),
    redo: () => jj.redo(),
    remove: () => jj.remove({ path: pick(NAMES) }),
    restore: () => jj.restore({ from: id() }),
    'restore path': () => jj.restore({ from: id(), paths: [pick(NAMES)] }),
    'restore to': () => jj.restore({ from: id(), to: id() }),
    'operations.restore': async () =>
      jj.operations.restore({ operation: pick(await jj.operations.list()).id }),
    'operations.revert': async () =>
      jj.operations.revert({ operation: pick((await jj.operations.list()).slice(-3)).id }),
    snapshot: () => jj.snapshot(),
    split: () => {
      const change = all().find(({ changeId }) => changeId === id()) || {};
      const paths = Object.keys(change.fileSnapshot || {}).filter(() => random() < 0.5);
      const { changeId } = change;
      return jj.split({ changeId, description1: '1', description2: '2', paths });
    },
    squash: () => jj.squash(),
    'squash other': () => jj.squash({ source: id(), dest: id() }),
    'squash into @': () => jj.squash({ source: id(), dest: current() }),
    status: () => jj.status(),
    undo: () => jj.undo(),
    'undo again': () => jj.undo(),
    write: () => jj.write({ path: pick(NAMES), data: `api ${count++};\n` }),
    writeStream: async () => {
      const stream = await jj.writeStream({ path: pick(NAMES) });
      await new Promise((resolve, reject) => {
        stream.on('error', reject);
        stream.on('finish', resolve);
        stream.end(`api ${count++};\n`);
      });
    },
  };
  const log = [];

  for (let step = 0; step < STEPS; step++) {
    const name = pick(NAMES);
    const kind = random();
    if (kind < 0.35) {
      const isFree = read(name) === null && read(path.dirname(name)) === null;
      if (isFree && !isTracked(name) && isIgnored(name)) {
        const text = `PRIVATE ${count++};\n`;
        put(name, pick([text, text + LINES, LINES + text]));
        log.push(`put ${name}`);
      }
    } else if (kind < 0.45) {
      const text = read(name);
      if (text !== null && !text.includes('PRIVATE') && isTracked(name)) {
        put(name, `${text}edit ${count++};\n`);
        log.push(`edit ${name}`);
      }
    } else if (kind < 0.55) {
      if (read(name) !== null) fs.unlinkSync(at(name));
      log.push(`delete ${name}`);
    }
    const before = [...NAMES, 'w', 'n', 'open/x', 'open/y'].map((file) => [file, read(file)]);
    const command = pick(Object.keys(commands));
    const isStopped = random() < 0.15;
    if (isStopped) left = int(50);
    let failure = null;
    try {
      await commands[command]();
    } catch (error) {
      failure = error;
    }
    log.push(`${command}${isStopped ? ' (stopped)' : ''}${failure ? ` ${failure.code}` : ''}`);
    if (process.env.TRACE) {
      // eslint-disable-next-line no-console
      console.log(
        log.slice(-2).join(', '),
        NAMES.map((file) => JSON.stringify(read(file)))
      );
    }
    const story = `seed ${seed}: ${log.join(', ')}`;
    if (failure && !failure.code) throw new Error(story, { cause: failure });
    if (isStopped) {
      // Of a dead process. This one lives, so it would be waited for.
      fs.rmSync(at('.jj/repo/lock'), { recursive: true, force: true });
      jj = await open();
    }

    const leak = await committed();
    if (leak) return `${leak}, ${story}`;
    /** @type {string|undefined} */
    let recorded;
    for (const [file, text] of before) {
      if (text === null || read(file) === text) continue;
      for (const mark of text.match(/(PRIVATE|edit|api) \d+;/g) || []) {
        recorded ??= walk(at('.jj'))
          .map((found) => fs.readFileSync(found, 'utf8'))
          .join('\n');
        const isThere = [...NAMES, 'w', 'n', 'open/x', 'open/y'].some((other) =>
          read(other)?.includes(mark)
        );
        if (!isThere && !recorded.includes(mark)) return `${mark} of ${file} is lost, ${story}`;
      }
    }
  }
  return null;
};

const seeds = Array.from({ length: LAST - FIRST + 1 }, (_, i) => FIRST + i);
let dir;
let warn;

beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'private-random-')));
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

test.each(seeds)(
  'private files stay private, and nothing is lost, seed %i',
  async (seed) => {
    expect(await play(seed, dir)).toBeNull();
  },
  120000
);
