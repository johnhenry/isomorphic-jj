/** git.clone() leaves a repository that is already there alone. */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import { createJJ } from '../../src/index.js';

let base;
let jj;
const url = 'http://127.0.0.1:9/none.git';

beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-'));
  jj = await createJJ({ fs, dir: base, git, http });
});

afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

it('refuses a directory with a repository, and its commits stay', async () => {
  const dir = path.join(base, 'project');
  fs.mkdirSync(dir);
  await git.init({ fs, dir, defaultBranch: 'main' });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  await git.add({ fs, dir, filepath: 'a.txt' });
  const author = { name: 'T', email: 't@example.com' };
  const oid = await git.commit({ fs, dir, message: 'mine', author });

  await expect(jj.git.clone({ url, dir: 'project' })).rejects.toMatchObject({
    code: 'CLONE_FAILED',
    message: expect.stringContaining('already has a Git repository'),
  });
  expect((await git.log({ fs, dir }))[0].oid).toBe(oid);
  expect(fs.readdirSync(dir).sort()).toEqual(['.git', 'a.txt']);
});

it('refuses one whose .git is a file, as in a worktree', async () => {
  fs.mkdirSync(path.join(base, 'tree'));
  fs.writeFileSync(path.join(base, 'tree/.git'), 'gitdir: ../elsewhere\n');
  await expect(jj.git.clone({ url, dir: 'tree' })).rejects.toMatchObject({
    code: 'CLONE_FAILED',
  });
  expect(fs.readFileSync(path.join(base, 'tree/.git'), 'utf8')).toBe('gitdir: ../elsewhere\n');
});

it('leaves no directory behind when the clone fails', async () => {
  await expect(jj.git.clone({ url, dir: 'new' })).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  expect(fs.existsSync(path.join(base, 'new'))).toBe(false);
});

it('leaves a repository alone that another program makes meanwhile (issue #110)', async () => {
  const dir = path.join(base, 'project');
  const meanwhile = {
    request: async () => {
      await git.init({ fs, dir, defaultBranch: 'theirs' });
      fs.writeFileSync(path.join(dir, 'note'), 'theirs');
      throw Object.assign(new Error('the connection is gone'), { code: 'ECONNRESET' });
    },
  };
  jj = await createJJ({ fs, dir: base, git, http: meanwhile });
  await expect(jj.git.clone({ url, dir: 'project' })).rejects.toMatchObject({
    code: 'NETWORK_ERROR',
  });
  expect(await git.currentBranch({ fs, dir })).toBe('theirs');
  expect(fs.readdirSync(dir).sort()).toEqual(['.git', 'note']);
});

it('keeps the other files of a directory without one when the clone fails', async () => {
  fs.mkdirSync(path.join(base, 'files'));
  fs.writeFileSync(path.join(base, 'files/note'), 'mine');
  await expect(jj.git.clone({ url, dir: 'files' })).rejects.toMatchObject({
    code: 'NETWORK_ERROR',
  });
  expect(fs.readdirSync(path.join(base, 'files'))).toEqual(['note']);
});
