/** git.import() takes the message, the author and the dates of a commit (issue #124). */

import { execFileSync } from 'child_process';
import fs from 'fs';
import isomorphicGit from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'Ann',
  GIT_AUTHOR_EMAIL: 'ann@example.com',
  GIT_AUTHOR_DATE: '2020-02-03T04:05:06+05:30',
  GIT_COMMITTER_NAME: 'Bob',
  GIT_COMMITTER_EMAIL: 'bob@example.com',
  GIT_COMMITTER_DATE: '2021-02-03T04:05:06-0800',
};
const git = (...args) => execFileSync('git', args, { cwd: dir, env }).toString().trim();
const commitAs = (message) => {
  fs.writeFileSync(path.join(dir, 'f'), message);
  git('add', 'f');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
};
const open = async () => {
  jj = await createJJ({ fs, dir, git: isomorphicGit, http });
};
const find = async (commitId) =>
  (await jj.log({ revset: 'all()' })).find((change) => change.commitId === commitId);
const format = (ref) =>
  git('show', '-s', '--format=%an <%ae> %aI|%cn <%ce> %cI|%B', ref).split('|');
const people = [
  'Ann <ann@example.com> 2020-02-03T04:05:06+05:30',
  'Bob <bob@example.com> 2021-02-03T04:05:06-08:00',
];

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-metadata-'));
  git('init', '-q', '-b', 'main');
  await open();
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.describe({ message: 'ours' });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const message = 'Fix login\n\nThe second line says why.';

it('the change has them', async () => {
  const commitId = commitAs(message);
  await jj.git.import();
  expect(await find(commitId)).toMatchObject({
    description: message,
    author: { name: 'Ann', email: 'ann@example.com', timestamp: '2020-02-02T22:35:06.000Z' },
    committer: { name: 'Bob', email: 'bob@example.com', timestamp: '2021-02-03T12:05:06.000Z' },
  });
});

it('a commit that is made again after edit() keeps them', async () => {
  const commitId = commitAs(message);
  await jj.git.import();
  await jj.edit({ changeId: (await find(commitId)).changeId });
  await jj.write({ path: 'f', data: 'edited' });
  await jj.new();
  const made = git('rev-parse', 'HEAD~1');
  expect(made).not.toBe(commitId);
  expect(format(made)).toEqual([...people, message]);
  expect(git('show', `${made}:f`)).toBe('edited');
});

it.each([
  ['git.import()', () => jj.git.import()],
  ['edit() and new()', () => null],
])('a change that 2.2.0 imported gets them, with %s', async (_, step) => {
  const commitId = commitAs(message);
  await jj.git.import();
  const { changeId } = await find(commitId);
  const store = path.join(dir, '.jj/repo/store/graph.json');
  const graph = JSON.parse(fs.readFileSync(store, 'utf8'));
  JSON.stringify(graph, (key, value) => {
    if (value?.changeId === changeId) {
      const person = { name: 'T', email: 't@example.com', timestamp: new Date().toISOString() };
      Object.assign(value, {
        description: 'Imported from Git ref refs/heads/main',
        author: person,
        committer: person,
      });
    }
    return value;
  });
  fs.writeFileSync(store, JSON.stringify(graph));
  await open();
  expect((await find(commitId)).author.name).toBe('T');

  await step();
  await jj.edit({ changeId });
  await jj.write({ path: 'f', data: 'edited' });
  await jj.new();
  expect(format('HEAD~1')).toEqual([...people, message]);
});
