/** A file can go where the last file was taken out of a directory. */

import { jest } from '@jest/globals';
import { execFileSync } from 'child_process';
import fs from 'fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-'));
  jj = await createJJ({ fs, dir, git, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'a', data: 'a\n' });
  await jj.write({ path: 'y/z/in', data: 'in\n' });
  await jj.describe({ message: 'A' });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Everything below the directory, but for `.jj` of the repository itself. */
const tree = (at = '') =>
  fs.readdirSync(path.join(dir, at), { withFileTypes: true }).flatMap(({ name }) => {
    const file = at + name;
    if (file === '.jj') return [];
    if (fs.lstatSync(path.join(dir, file)).isDirectory()) return [`${file}/`, ...tree(`${file}/`)];
    return [`${file} ${fs.readFileSync(path.join(dir, file), 'base64')}`];
  });
const mkdir = (name) => fs.mkdirSync(path.join(dir, name), { recursive: true });

const writes = {
  'write()': (to = 'y') => jj.write({ path: to, data: 'new\n' }),
  'writeStream()': async (to = 'y') => {
    const stream = await jj.writeStream({ path: to });
    await new Promise((resolve, reject) => {
      stream.on('error', reject).on('finish', resolve);
      stream.end('new\n');
    });
  },
  'moveFile()': (to = 'y') => jj.moveFile({ from: 'a', to }),
};

test.each(Object.keys(writes))('%s onto an empty directory', async (name) => {
  await jj.remove({ path: 'y/z/in' });
  await jj.write({ path: 'a', data: 'new\n' });
  await writes[name]();
  await jj.describe({ message: 'B' });
  expect(read('y')).toBe('new\n');
  const { fileSnapshot } = await jj.graph.getChange(jj.workingCopy.getCurrentChangeId());
  expect(fileSnapshot.y).toBe('new\n');
});

// Maintenance would go on in the background and write files.
const runGit = (...args) =>
  execFileSync('git', ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args], {
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'T',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'T',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
/** Git leaves only empty directories in `refs` then, and needs them. */
const packed = (name) => {
  const at = path.join(dir, name);
  if (name) {
    mkdir(name);
    runGit('init', '-q', at);
  }
  runGit('-C', at, 'commit', '-q', '--allow-empty', '-m', 'x');
  runGit('-C', at, 'pack-refs', '--all');
};
const inTheWay = {
  'a directory with a file and empty ones': ['y', () => mkdir('y/empty/deep')],
  'the repository': ['.', () => packed('')],
  'the repository, with a slash': ['./', () => packed('')],
  'the repository, twice': ['./.', () => packed('')],
  'a nested repository': ['sub', () => packed('sub')],
  'a directory with a nested repository': ['up', () => packed('up/sub')],
  'a directory with nothing but an empty .git': ['sub', () => mkdir('sub/.git/refs')],
  'the same with other case': ['sub', () => mkdir('sub/in/.GIT/refs')],
  'a directory with an empty .jj': ['sub', () => mkdir('sub/.jj/repo')],
  'the same with other case for .jj': ['sub', () => mkdir('sub/.JJ/repo')],
};

describe.each(Object.keys(inTheWay))('in the place of %s', (kind) => {
  const [to, make] = inTheWay[kind];

  test.each(Object.keys(writes))('%s changes nothing', async (name) => {
    make();
    const before = tree();
    await expect(writes[name](to)).rejects.toThrow();
    expect(tree()).toEqual(before);
    if (fs.existsSync(path.join(dir, to, '.git/HEAD'))) runGit('-C', path.join(dir, to), 'log');
  });

  if (to === 'sub' || to === 'up') {
    test('edit() of a change with a file there changes nothing in it', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      const low = jj.workingCopy.getCurrentChangeId();
      await jj.new();
      await jj.write({ path: to, data: 'file\n' });
      await jj.describe({ message: 'B' });
      const above = jj.workingCopy.getCurrentChangeId();
      await jj.edit({ changeId: low });
      make();
      const before = tree(`${to}/`);
      expect((await jj.edit({ changeId: above })).notRestored).toEqual([to]);
      expect(tree(`${to}/`)).toEqual(before);
      jest.restoreAllMocks();
    });
  }
});
