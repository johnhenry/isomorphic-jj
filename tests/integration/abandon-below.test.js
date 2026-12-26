/** abandon() takes what the change did out of the changes above it, as jj does (issue #116). */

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
let id;
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const at = (name) => path.join(dir, name);
const current = () => jj.workingCopy.getCurrentChangeId();
const filesOf = async (name) => {
  const { '.gitignore': _, ...files } = (await jj.graph.getChange(id[name])).fileSnapshot;
  return files;
};
const inGit = async (name) => {
  const { commitId } = await jj.graph.getChange(id[name]);
  return execFileSync('git', ['log', '-1', '--name-status', '--format=%s', commitId], {
    cwd: dir,
    env,
  })
    .toString()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
};
const onDisk = () =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .filter((name) => !name.startsWith('.'))
      .map((name) => [name, fs.readFileSync(at(name), 'utf8')])
  );
const change = async (name, files, parents) => {
  if (parents) await jj.new({ parents: parents.map((parent) => id[parent]) });
  for (const [file, data] of Object.entries(files)) {
    if (data === null) await jj.remove({ path: file });
    else await jj.write({ path: file, data });
  }
  await jj.describe({ message: name });
  id[name] = current();
};
const all = async () => {
  const found = { disk: onDisk(), at: current(), conflicts: await jj.conflicts.list() };
  for (const name of Object.keys(id)) {
    const { fileSnapshot, parents, abandoned } = await jj.graph.getChange(id[name]);
    found[name] = { fileSnapshot, parents, abandoned: Boolean(abandoned) };
  }
  return found;
};
/** Runs it, and checks that undo() and redo() give what was there. */
const run = async (operation) => {
  const before = await all();
  const result = await operation();
  const after = await all();
  await jj.undo();
  expect(await all()).toEqual(before);
  await jj.redo();
  expect(await all()).toEqual(after);
  return result;
};

beforeEach(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'below-'));
  jj = await createJJ({ fs, dir, git, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  id = {};
  await change('root', { r: 'r\n', text: '1\n2\n3\n4\n5\n', old: 'old\n' });
  await change('mid', { m: 'm\n', text: 'mid\n2\n3\n4\n5\n', old: null }, ['root']);
  await change('top', { t: 't\n', text: 'mid\n2\n3\n4\ntop\n' }, ['mid']);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const without = { r: 'r\n', text: '1\n2\n3\n4\ntop\n', old: 'old\n', t: 't\n' };

test('the checked-out change above loses it, also on disk', async () => {
  const result = await run(() => jj.abandon({ changeId: id.mid }));
  expect(result).toMatchObject({ changeId: id.mid, abandoned: true });
  expect(await filesOf('top')).toEqual(without);
  expect(onDisk()).toEqual(without);
  expect(await inGit('top')).toBe('top A t M text');
});

test('with restoreDescendants they keep their files', async () => {
  const before = await filesOf('top');
  await run(() => jj.abandon({ changeId: id.mid, restoreDescendants: true }));
  expect(await filesOf('top')).toEqual(before);
  expect(onDisk()).toEqual(before);
  expect((await jj.graph.getChange(id.top)).parents).toEqual([id.root]);
  expect(await inGit('top')).toBe('top A m D old A t M text');
});

test('what was not recorded yet stays', async () => {
  fs.writeFileSync(at('new'), 'new\n');
  fs.writeFileSync(at('r'), 'edited\n');
  await jj.abandon({ changeId: id.mid });
  expect(onDisk()).toEqual({ ...without, new: 'new\n', r: 'edited\n' });
  await jj.describe({ message: 'top' });
  expect(await filesOf('top')).toEqual({ ...without, new: 'new\n', r: 'edited\n' });
});

test('an edit of a file that the abandoned change added is not lost', async () => {
  fs.writeFileSync(at('m'), 'edited\n');
  await jj.abandon({ changeId: id.mid });
  expect(onDisk().m).toBe('edited\n');
});

test('the abandoned change is checked out', async () => {
  await jj.edit({ changeId: id.mid });
  await run(() => jj.abandon());
  expect(await filesOf('top')).toEqual(without);
  expect(onDisk()).toEqual(await filesOf('root'));
  expect((await jj.graph.getChange(current())).parents).toEqual([id.root]);
});

test('something else is checked out', async () => {
  await change('side', { s: 's\n' }, ['root']);
  const before = onDisk();
  await run(() => jj.abandon({ changeId: id.mid }));
  expect(await filesOf('top')).toEqual(without);
  expect(onDisk()).toEqual(before);
});

test('one of two parents, and a merge', async () => {
  await change('side', { s: 's\n' }, ['root']);
  await change('merge', { x: 'x\n' }, ['top', 'side']);
  await run(() => jj.abandon({ changeId: id.side }));
  expect(await filesOf('merge')).toEqual({ ...(await filesOf('top')), x: 'x\n' });

  await change('side', { s: 's\n' }, ['root']);
  await change('merge', {}, ['top', 'side']);
  await change('above', { y: 'y\n' }, ['merge']);
  await run(() => jj.abandon({ changeId: id.merge }));
  expect(await filesOf('above')).toEqual({ ...(await filesOf('top')), s: 's\n', y: 'y\n' });
  expect(await inGit('above')).toBe('above');
});

test('the oldest change', async () => {
  await run(() => jj.abandon({ changeId: id.root }));
  expect(await filesOf('mid')).toEqual({ m: 'm\n', text: 'mid\n2\n3\n4\n5\n' });
  expect(onDisk()).toEqual(await filesOf('top'));
  expect(onDisk()).not.toHaveProperty('r');
});
