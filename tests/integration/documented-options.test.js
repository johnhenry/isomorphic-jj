/** Options that API.md named and the methods did not take (issue #217). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let ids;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'documented-'));
  jj = await createJJ({ fs, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  ids = [(await jj.describe({ message: 'one' })).changeId];
  for (const message of ['two', 'three']) ids.push((await jj.new({ message })).changeId);
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it('show() without options shows the working copy, and takes changeId', async () => {
  expect((await jj.show()).changeId).toBe(ids[2]);
  expect((await jj.show({})).changeId).toBe(ids[2]);
  expect((await jj.show({ changeId: ids[0] })).changeId).toBe(ids[0]);
  expect((await jj.show({ changeId: '@-' })).changeId).toBe(ids[1]);
  expect((await jj.show({ change: ids[0], changeId: ids[0] })).changeId).toBe(ids[0]);
  const wrong = [
    ...[{ changeId: undefined }, { id: ids[0] }, { revision: ids[0] }, null, ids[0], [ids[0]]],
    { change: ids[0], changeId: ids[1] },
  ];
  for (const args of wrong) {
    await expect(jj.show(args)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  }
});

it('log() and operations.list() skip the newest ones with offset', async () => {
  const changes = await jj.log();
  expect(await jj.log({ offset: 1 })).toEqual(changes.slice(1));
  expect(await jj.log({ offset: 1, limit: 1 })).toEqual(changes.slice(1, 2));
  expect(await jj.log({ offset: 99 })).toEqual([]);
  const operations = await jj.operations.list();
  expect(await jj.operations.list({ offset: 0 })).toEqual(operations);
  expect(await jj.operations.list({ offset: 1 })).toEqual(operations.slice(1));
  expect(await jj.operations.list({ offset: 1, limit: 1 })).toEqual(operations.slice(1, 2));
  expect(await jj.operations.list({ offset: 99 })).toEqual([]);
});
