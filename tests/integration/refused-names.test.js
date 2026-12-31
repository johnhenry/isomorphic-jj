/** Names that Git allows and isomorphic-git does not write in a tree (issue #153). */

import { jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';
import { isTreePath } from '../../src/utils/validation.js';

it('isTreePath() says the same as isomorphic-git', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-names-'));
  await git.init({ fs, dir });
  const oid = await git.writeBlob({ fs, dir, blob: new Uint8Array() });
  const names = [
    'a',
    '.a',
    'a.',
    'a..b',
    '...',
    '....',
    '. .',
    ' ',
    'a b ',
    '. x',
    ':',
    ':x',
    'a:b',
  ];
  names.push('...:x', 'git~1', 'git~2', 'GIT~9', '.git~3', 'git~10', 'git~2.', 'a\\b', '\u200c.');
  names.push('\u200d', '.gitignore', 'git', 'é', '\u200c');
  for (const name of names) {
    const written = await git
      .writeTree({ fs, dir, tree: [{ mode: '100644', path: name, oid, type: 'blob' }] })
      .then(
        () => true,
        () => false
      );
    expect([name, isTreePath(name)]).toEqual([name, written]);
  }
  expect(isTreePath('a/.../b')).toBe(false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// Windows has no files with these names.
const onPosix = process.platform === 'win32' ? describe.skip : describe;
onPosix('a file with such a name', () => {
  let dir;
  let jj;
  let warn;
  const NAMES = ['...', 'a\\b', 'd/...', 'git~2'];
  const put = () => {
    fs.mkdirSync(path.join(dir, 'd'), { recursive: true });
    for (const name of NAMES) fs.writeFileSync(path.join(dir, name), name);
  };
  const start = async (options) => {
    jj = await createJJ({ fs, dir, ...options });
    await jj.init({ userName: 'T', userEmail: 't@example.com' });
  };
  const recorded = async () =>
    Object.keys((await jj.graph.getChange(jj.workingCopy.getCurrentChangeId())).fileSnapshot);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-dots-'));
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('stays on disk and out of the change, and commits work', async () => {
    await start({ git, http: {} });
    put();
    fs.writeFileSync(path.join(dir, 'f'), 'f');
    const { commitId } = await jj.describe({ message: 'one' });
    expect(await git.listFiles({ fs, dir, ref: commitId })).toEqual(['.gitignore', 'f']);
    expect((await recorded()).sort()).toEqual(['.gitignore', 'f']);
    expect((await jj.status()).notRecorded.sort()).toEqual([...NAMES].sort());
    expect(warn.mock.calls.filter(([text]) => text.startsWith('Not recorded'))).toHaveLength(1);
    await jj.new();
    await jj.undo();
    for (const name of NAMES) expect(fs.readFileSync(path.join(dir, name), 'utf8')).toBe(name);
  });

  it('that a change has already, by write(), is left out of the commit only', async () => {
    await start({ git, http: {} });
    await jj.write({ path: '...', data: 'dots' });
    const { commitId } = await jj.describe({ message: 'one' });
    expect(await git.listFiles({ fs, dir, ref: commitId })).toEqual(['.gitignore']);
    expect(await recorded()).toContain('...');
    expect(warn.mock.calls.join()).toMatch(/Left out of the Git commit, .*: \.\.\./);
  });

  it('is recorded without Git', async () => {
    await start();
    put();
    await jj.describe({ message: 'one' });
    expect((await recorded()).sort()).toEqual([...NAMES].sort());
  });
});
