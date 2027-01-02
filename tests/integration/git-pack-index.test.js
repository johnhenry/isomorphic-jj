/** The index of a pack can be large. Reading a commit reads it once, and not for each file. */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from '@jest/globals';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
let dir;
const run = (...args) => execFileSync('git', args, { cwd: dir, env });

/** How often the index of a pack is read by git.init() with this many files. */
const readsWith = async (files) => {
  for (let i = 0; i < files; i++) {
    fs.mkdirSync(path.join(dir, `d${i}`));
    fs.writeFileSync(path.join(dir, `d${i}`, 'a.txt'), `${i}\n`);
  }
  run('add', '.');
  run('commit', '-qm', 'files');
  run('repack', '-adq');
  run('prune-packed');

  let reads = 0;
  const promises = Object.create(fs.promises, {
    readFile: {
      value: (file, ...rest) => {
        if (String(file).endsWith('.idx')) reads++;
        return fs.promises.readFile(file, ...rest);
      },
    },
  });
  const jj = await createJJ({ fs: { ...fs, promises }, dir, git });
  await jj.git.init({ userName: 'Me', userEmail: 'me@example.com' });
  expect(await jj.read({ path: 'd0/a.txt', encoding: 'utf-8' })).toBe('0\n');
  fs.rmSync(path.join(dir, '.jj'), { recursive: true });
  return reads;
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-index-'));
  run('init', '-q', '-b', 'main');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

it('reads the index as often for twenty files as for one', async () => {
  const one = await readsWith(1);
  expect(one).toBeGreaterThan(0);
  fs.rmSync(dir, { recursive: true });
  fs.mkdirSync(dir);
  run('init', '-q', '-b', 'main');
  expect(await readsWith(20)).toBe(one);
});
