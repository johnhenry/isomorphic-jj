/**
 * A command that stops halfway: the Git commit of each change gets the files of the change
 * with the next command, or with git.export() (issue #214).
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { jest } from '@jest/globals';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

// Files are slow on Windows and macOS, and each step starts over.
const STEP = { win32: 7, darwin: 5 }[process.platform] || 1;
const saved = () => `${dir}-saved`;
let dir;
let jj;
let warn;
let ids;

const put = (name, data) => fs.writeFileSync(path.join(dir, name), data);
/** An fs that stops at the nth write, delete or rename, as when the process is killed. */
const stopping = (limit) => {
  let count = 0;
  const promises = Object.create(fs.promises);
  for (const name of ['writeFile', 'rename', 'unlink', 'mkdir', 'rmdir', 'appendFile']) {
    promises[name] = async (...args) => {
      if (++count > limit) throw new Error(`stopped at ${name}`);
      return fs.promises[name](...args);
    };
  }
  return { ...fs, promises };
};
const open = async (from = fs) => {
  jj = await createJJ({ fs: from, dir, git, http: {} });
};
const differing = async () => {
  const found = [];
  const changes = await jj.log({ revset: 'all()' });
  for (const [i, { changeId }] of changes.entries()) {
    await jj.bookmark.set({ name: `b${i}`, changeId });
  }
  await jj.git.export();
  for (const [i, { changeId }] of changes.entries()) {
    const { fileSnapshot, commitIsOld } = await jj.graph.getChange(changeId);
    const inCommit = {};
    const oid = await git.resolveRef({ fs, dir, ref: `b${i}` });
    for (const name of await git.listFiles({ fs, dir, ref: `b${i}` })) {
      const { blob: bytes } = await git.readBlob({ fs, dir, oid, filepath: name });
      inCommit[name] = Buffer.from(bytes).toString();
    }
    if (commitIsOld || !sameFiles(inCommit, fileSnapshot)) {
      found.push({ changeId, inCommit, fileSnapshot });
    }
  }
  return found;
};
const sameFiles = (a, b) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

beforeEach(async () => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'commit-stop-')));
  await open();
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  ids = {};
  for (const name of ['a', 'b', 'c']) {
    put('f', `${name}\n`);
    put(name, name);
    ids[name] = (await jj.describe({ message: name })).changeId;
    if (name !== 'c') await jj.new();
  }
  fs.cpSync(dir, saved(), { recursive: true });
});

afterEach(() => {
  warn.mockRestore();
  for (const place of [dir, saved()]) fs.rmSync(place, { recursive: true, force: true });
});

const commands = {
  squash: () => jj.squash(),
  describe: () => {
    put('f', 'new\n');
    return jj.describe({ message: 'new' });
  },
  abandon: () => jj.abandon({ changeId: ids.b }),
};

it.each(Object.keys(commands))(
  '%s',
  async (name) => {
    const wrong = [];
    let isDone = false;
    let limit = 0;
    for (; !isDone; limit += STEP) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.cpSync(saved(), dir, { recursive: true });
      await open(stopping(limit));
      isDone = await commands[name]().then(
        () => limit > 0,
        () => false
      );
      fs.rmSync(path.join(dir, '.jj/repo/lock'), { recursive: true, force: true });
      await open();
      if ((await differing()).length > 0) wrong.push(limit);
    }
    expect(wrong).toEqual([]);
    expect(limit).toBeGreaterThan(20); // it did stop halfway
  },
  240000
);
