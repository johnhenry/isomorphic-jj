/**
 * Which conflicts between a file and a directory are open (issue #131), what git.export() and
 * git.push() say about them (#129), and what export() checks on the checked-out branch (#120).
 */

import { jest } from '@jest/globals';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let id;
let warn;

const at = () => jj.workingCopy.getCurrentChangeId();
const add = async (name, parents) => {
  if (parents) await jj.new({ parents });
  await jj.write({ path: name, data: `${name}\n` });
  await jj.describe({ message: name });
  return at();
};

// `one` has a file d. `two` has a directory d, and is rebased onto `one`.
beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-open-')));
  jj = await createJJ({ fs, dir, git, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  id = { root: await add('x') };
  id.one = await add('d', [id.root]);
  id.two = await add('d/f', [id.root]);
  await jj.rebase({ changeId: id.two, newParent: id.one });
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

const open = async () => {
  const listed = (await jj.conflicts.list()).map((c) => [c.type, c.path, c.changeId]);
  const { conflicts } = await jj.status();
  expect(conflicts.map((c) => [c.type, c.path, c.changeId])).toEqual(listed);
  return listed;
};
const putFile = (data) => {
  fs.rmSync(path.join(dir, 'd'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'd'), data);
};

it('is open after the rebase, and with other files in the directory', async () => {
  expect(await open()).toEqual([['path', 'd', id.two]]);
  await jj.write({ path: 'd/g', data: 'g\n' });
  await jj.describe({ message: 'more' });
  expect(await open()).toEqual([['path', 'd', id.two]]);
});

it('is closed when somebody put the other side there, and open again without that', async () => {
  putFile('d\n');
  await jj.describe({ message: 'by hand' });
  expect(await open()).toEqual([]);
  expect(await jj.conflicts.list({ includeResolved: true })).toHaveLength(1);
  await jj.undo();
  putFile('something else\n');
  await jj.describe({ message: 'by hand' });
  expect(await open()).toEqual([['path', 'd', id.two]]);
});

it('is not open in an abandoned change, and is again after undo()', async () => {
  await jj.new({ parents: [id.root] });
  await jj.abandon({ changeId: id.two });
  expect(await open()).toEqual([]);
  await jj.undo();
  expect(await open()).toEqual([['path', 'd', id.two]]);
});

it('goes with the files that squash() takes to another change', async () => {
  await jj.squash({ source: id.two, into: id.one });
  expect(await open()).toEqual([['path', 'd', id.one]]);
  await jj.undo();
  expect(await open()).toEqual([['path', 'd', id.two]]);
});

it('git.export() names the change and the path', async () => {
  await jj.bookmark.create({ name: 'work', changeId: id.two });
  await jj.git.export();
  const text = warn.mock.calls.map(([line]) => line).join('\n');
  expect(text).toContain(`Change ${id.two.slice(0, 8)} has an unresolved conflict between a file`);
  expect(text).toMatch(/only one side: d\. conflicts\.list\(\) has both/);
  warn.mockClear();
  putFile('d\n');
  await jj.git.export();
  expect(warn).not.toHaveBeenCalled();
});

it('git.export() does not name one that no branch has', async () => {
  await jj.new({ parents: [id.root] });
  await jj.bookmark.create({ name: 'work', changeId: id.one });
  await jj.git.export();
  expect(warn).not.toHaveBeenCalled();
});

it('git.export() checks the checked-out branch, without a bookmark (#120)', async () => {
  await jj.git.export();
  expect(warn.mock.calls.join()).toContain(`Change ${id.two.slice(0, 8)} has an unresolved`);
});
