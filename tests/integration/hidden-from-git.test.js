/** `git add .` never tracks a .jj that the library made (issue #145). */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const user = { userName: 'T', userEmail: 't@example.com' };

let dir;
const run = (...args) =>
  execFileSync('git', args, { cwd: dir, env, stdio: 'pipe' }).toString().trimEnd();
const ignoreFile = () => path.join(dir, '.jj/.gitignore');

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-')));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it.each([
  ['without Git', {}],
  ['with Git', { git }],
])('%s, also when the first change is abandoned', async (_, options) => {
  const jj = await createJJ({ fs, dir, ...options });
  await jj.init(user);
  run('init', '-q');
  await jj.describe({ message: 'first' });
  await jj.abandon({ changeId: (await jj.status()).workingCopy.changeId });
  fs.writeFileSync(path.join(dir, 'x'), 'x');
  run('add', '.');
  expect(run('ls-files')).toBe('x');
  await (await createJJ({ fs, dir, ...options })).status();
});

it('one from an earlier version gets the file, and opens again when Git lets go of it', async () => {
  await (await createJJ({ fs, dir })).init(user);
  fs.unlinkSync(ignoreFile());
  run('init', '-q');
  run('add', '.');
  await expect(createJJ({ fs, dir })).rejects.toMatchObject({ code: 'TRACKED_METADATA' });

  run('rm', '-rq', '--cached', '.jj');
  const jj = await createJJ({ fs, dir });
  await jj.describe({ message: 'again' });
  run('add', '.');
  expect(run('ls-files')).toBe('');
  expect((await (await createJJ({ fs, dir })).status()).workingCopy.description).toBe('again');
});

it('leaves a file that is there as it is', async () => {
  const jj = await createJJ({ fs, dir });
  await jj.init(user);
  fs.writeFileSync(ignoreFile(), '*\n');
  await (await createJJ({ fs, dir })).describe({ message: 'm' });
  expect(fs.readFileSync(ignoreFile(), 'utf8')).toBe('*\n');
});
