/**
 * init() with something in the way (issues #111, #112, #113), and the directory of a second
 * workspace (#152).
 */

import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const user = { userName: 'T', userEmail: 't@example.com' };
let base;
let dir;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-init-')));
  dir = path.join(base, 'repo');
  fs.mkdirSync(dir);
});

afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

/** Every file in a directory, with its content. */
const all = (place) =>
  Object.fromEntries(
    fs
      .readdirSync(place, { recursive: true })
      .filter((name) => fs.lstatSync(path.join(place, name)).isFile())
      .map((name) => [name, fs.readFileSync(path.join(place, name), 'latin1')])
  );

describe.each([
  ['with Git', { git, http }],
  ['without Git', {}],
])('%s', (_, options) => {
  const open = (at = dir) => createJJ({ fs, dir: at, ...options });
  const init = (jj) => (options.git ? jj.git : jj).init(user);

  it('init() leaves the operation log alone when graph.json is missing', async () => {
    const jj = await open();
    await init(jj);
    await jj.write({ path: 'f', data: '1' });
    await jj.describe({ message: 'one' });
    fs.rmSync(path.join(dir, '.jj/repo/store/graph.json'));
    const before = all(dir);

    const again = await open();
    await expect(again.status()).rejects.toMatchObject({
      code: 'STORAGE_CORRUPT',
      suggestion: expect.stringContaining('backup'),
    });
    await expect(init(again)).rejects.toMatchObject({
      code: 'ALREADY_INITIALIZED',
      suggestion: expect.stringContaining('graph.json is missing'),
    });
    expect(all(dir)).toEqual(before);
  });

  it('init() goes on where one stopped before the first operation', async () => {
    fs.mkdirSync(path.join(dir, '.jj/repo/op_log'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.jj/repo/op_log/oplog.jsonl'), '');
    const jj = await open();
    await expect(jj.status()).rejects.toMatchObject({
      code: 'STORAGE_CORRUPT',
      suggestion: expect.stringContaining('init()'),
    });
    await init(jj);
    expect(await jj.log()).toHaveLength(1);
  });

  it('a second workspace says which repository to open', async () => {
    const jj = await open();
    await init(jj);
    const other = path.join(base, 'other');
    await jj.workspace.add({ path: other, name: 'other' });
    const before = [all(dir), all(other)];
    const second = await open(other);
    for (const call of [() => second.status(), () => second.log(), () => second.new()]) {
      const error = await call().catch((thrown) => thrown);
      expect(error.code).toBe('NOT_MAIN_WORKSPACE');
      expect(path.resolve(error.context.main)).toBe(dir);
      expect(error.suggestion).toContain('createJJ(');
    }
    await expect(init(second)).rejects.toMatchObject({
      code: 'ALREADY_INITIALIZED',
      message: expect.stringContaining('second workspace'),
    });
    expect([all(dir), all(other)]).toEqual(before);
  });

  it('a second workspace of jj', async () => {
    fs.mkdirSync(path.join(dir, '.jj/working_copy'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.jj/repo'), '../../main/.jj/repo');
    const before = all(dir);
    const jj = await open();
    await expect(jj.status()).rejects.toMatchObject({
      code: 'NOT_MAIN_WORKSPACE',
      suggestion: expect.stringContaining('made by jj'),
    });
    await expect(init(jj)).rejects.toMatchObject({
      code: 'ALREADY_INITIALIZED',
      message: expect.stringContaining('made by jj'),
    });
    expect(all(dir)).toEqual(before);
  });
});

it('git.init() names a commit at HEAD that is missing, and makes nothing', async () => {
  await git.init({ fs, dir, defaultBranch: 'main' });
  const missing = '83bdb98'.padEnd(40, '0');
  fs.mkdirSync(path.join(dir, '.git/refs/heads'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git/refs/heads/main'), `${missing}\n`);
  const jj = await createJJ({ fs, dir, git, http });
  await expect(jj.git.init(user)).rejects.toMatchObject({
    code: 'GIT_OBJECT_MISSING',
    message: expect.stringContaining(missing),
    suggestion: expect.stringContaining('git fsck'),
  });
  expect(fs.existsSync(path.join(dir, '.jj'))).toBe(false);
});
