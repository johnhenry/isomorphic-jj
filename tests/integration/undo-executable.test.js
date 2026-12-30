/** undo() and the others bring back which files are executable (issue #167). */

import fs from 'fs';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

// Files have no executable bit on Windows.
const onPosix = process.platform === 'win32' ? test.skip : test;

let dir;
let jj;
let ids;
const at = (name) => path.join(dir, name);
const isExecutable = (name = 'f') => (fs.statSync(at(name)).mode & 0o100) !== 0;
const put = (name, data, mode) => {
  fs.writeFileSync(at(name), data);
  fs.chmodSync(at(name), mode);
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undo-executable-'));
  jj = await createJJ({ fs, dir, git });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  ids = {};
  put('f', 'one', 0o644);
  put('g', 'one', 0o755);
  ids.one = (await jj.describe({ message: 'one' })).changeId;
  await jj.new({ message: 'two' });
  put('f', 'two', 0o755);
  put('g', 'two', 0o644);
  ids.two = (await jj.describe({ message: 'two' })).changeId;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const executables = async (id) => (await jj.graph.getChange(id)).executables;

onPosix('undo() and redo() of edit()', async () => {
  await jj.edit({ changeId: ids.one });
  expect([isExecutable('f'), isExecutable('g')]).toEqual([false, true]);
  await jj.undo();
  expect([isExecutable('f'), isExecutable('g')]).toEqual([true, false]);
  await jj.describe({ message: 'two' });
  expect(await executables(ids.two)).toEqual(['f']);
  await jj.undo();
  await jj.edit({ changeId: ids.one });
  await jj.undo();
  await jj.redo();
  expect([isExecutable('f'), isExecutable('g')]).toEqual([false, true]);
  await jj.describe({ message: 'one' });
  expect(await executables(ids.one)).toEqual(['g']);
});

onPosix('operations.restore()', async () => {
  const [{ id: operation }] = await jj.operations.list();
  await jj.edit({ changeId: ids.one });
  await jj.operations.restore({ operation });
  expect([isExecutable('f'), isExecutable('g')]).toEqual([true, false]);
});

onPosix('undo() of restore({ to }) below the working copy', async () => {
  await jj.new({ message: 'three' });
  await jj.restore({ from: ids.one, to: ids.two });
  expect([isExecutable('f'), isExecutable('g')]).toEqual([false, true]);
  await jj.undo();
  expect([isExecutable('f'), isExecutable('g')]).toEqual([true, false]);
});

onPosix('an operation that did not record it still brings the text back', async () => {
  await jj.edit({ changeId: ids.one });
  const operations = await jj.oplog.list();
  delete operations.at(-1).executables;
  await jj.undo();
  expect(fs.readFileSync(at('f'), 'utf8')).toBe('two');
});
