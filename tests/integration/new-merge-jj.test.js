/** new() with several parents gives what the jj program gives, for made-up histories (issue #117). */

import { jest } from '@jest/globals';
import { execFileSync } from 'child_process';
import fs from 'fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let root;
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  JJ_CONFIG: '/dev/null',
};
const settings = ['ui.color="never"', 'user.name="T"', 'user.email="t@example.com"'];
const run = (cwd, ...args) =>
  execFileSync('jj', [...settings.flatMap((value) => ['--config', value]), ...args], {
    cwd,
    env,
    stdio: 'pipe',
  }).toString();

let hasJJ = process.platform !== 'win32';
try {
  if (hasJJ) execFileSync('jj', ['--version'], { stdio: 'ignore' });
} catch {
  hasJJ = false;
}

/** Numbers that are the same in every run. */
const numbers = (seed) => {
  let state = seed * 7919 + 13;
  const next = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 5; i++) next();
  return (below) => Math.floor(next() * below);
};
const filesIn = (dir, prefix = '') => {
  const files = {};
  for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const name = prefix + entry.name;
    if (entry.isDirectory()) Object.assign(files, filesIn(dir, `${name}/`));
    else files[name] = fs.readFileSync(path.join(dir, name), 'utf8');
  }
  return files;
};

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'as-jj-'));
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

(hasJJ ? test : test.skip).each([1, 2, 3, 4, 5, 6])('history %i', async (seed) => {
  const pick = numbers(seed);
  const [ours, theirs] = ['ours', 'theirs'].map((name) => path.join(root, name));
  fs.mkdirSync(ours);
  const jj = await createJJ({ fs, dir: ours, git, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  run(root, 'git', 'init', '--no-colocate', 'theirs');

  const made = []; // the changes without a conflict, by the ID that each of the two gave them
  for (let step = 0; step < 9; step++) {
    let conflicts = [];
    if (step > 0) {
      const parents = [...new Set([0, 1, 2].slice(pick(3)).map(() => made[pick(made.length)]))];
      conflicts = (await jj.new({ parents: parents.map(([id]) => id) })).conflicts || [];
      run(theirs, 'new', ...parents.map(([, id]) => id));
    }
    const inJJ =
      run(theirs, 'log', '-r', '@', '--no-graph', '-T', 'conflict') === 'true'
        ? run(theirs, 'resolve', '--list').trim().split('\n')
        : [];
    expect(conflicts.map(({ path: name }) => name).sort()).toEqual(
      inJJ.map((line) => line.split(/\s+/)[0]).sort()
    );
    const [here, there] = [filesIn(ours), filesIn(theirs)];
    for (const { path: name } of conflicts) {
      for (const files of [here, there]) {
        for (const file of Object.keys(files)) {
          if (file === name || file.startsWith(`${name}/`)) delete files[file];
        }
      }
    }
    expect(here).toEqual(there);
    if (conflicts.length > 0) continue;

    for (let edit = 0; edit <= pick(3); edit++) {
      const name = ['a', 'b', 'c', 'd/x', 'e'][pick(5)];
      const [here, there] = [path.join(ours, name), path.join(theirs, name)];
      const lines = fs.existsSync(here) ? fs.readFileSync(here, 'utf8').split('\n') : null;
      if (lines && pick(7) === 0) {
        fs.rmSync(here);
        fs.rmSync(there);
        continue;
      }
      if (lines) lines[pick(4) * 2] = `edit ${step}`;
      const data = (lines || [...'012345678', pick(2) ? name + step : '', '']).join('\n');
      for (const file of [here, there]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, data);
      }
    }
    await jj.describe({ message: `step ${step}` });
    run(theirs, 'describe', '-m', `step ${step}`);
    const id = run(theirs, 'log', '-r', '@', '--no-graph', '-T', 'change_id').trim();
    made.push([jj.workingCopy.getCurrentChangeId(), id]);
  }
});
