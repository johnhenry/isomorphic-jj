/** git.import() finds every branch, wherever Git keeps it (issue #192). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const author = { name: 'T', email: 't@example.com' };
let dir;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-branches-'));
  await git.init({ fs, dir, defaultBranch: 'main' });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it.each([
  ['Node', fs],
  [
    'a filesystem that lists one directory at a time',
    { ...fs, promises: { ...fs.promises, readdir: (place) => fs.promises.readdir(place) } },
  ],
])('packed branches, and those with a / in the name, with %s', async (_, given) => {
  const commit = (message) => git.commit({ fs, dir, message, author });
  const packed = await commit('packed');
  const old = await commit('old');
  const loose = await commit('loose');
  await git.branch({ fs, dir, ref: 'feature/one', object: loose });
  await git.branch({ fs, dir, ref: 'moved', object: loose });
  // As `git pack-refs` leaves it. `moved` got a new commit since.
  const lines = ['# pack-refs with: peeled fully-peeled sorted ', `${old} refs/heads/moved`];
  lines.push(`${packed} refs/heads/team/packed`, `${packed} refs/tags/v1`);
  fs.writeFileSync(path.join(dir, '.git/packed-refs'), `${lines.join('\n')}\n`);

  const jj = await createJJ({ fs: given, dir, git, http: {} });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.git.import();
  const found = {};
  for (const { name, changeId } of await jj.bookmark.list()) {
    found[name] = (await jj.graph.getChange(changeId)).commitId;
  }
  expect(found).toEqual({
    'feature/one': loose,
    main: loose,
    moved: loose,
    'team/packed': packed,
  });
});
