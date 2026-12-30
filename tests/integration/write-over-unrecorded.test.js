/**
 * A command that replaces or removes a file that nothing recorded. Its content is then
 * nowhere else, so the command has to record it, and undo() has to bring it back.
 */

import fs from 'fs';
import http from 'isomorphic-git/http/node';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;

const at = (name) => path.join(dir, name);
const read = (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8') : null);
const names = async () => {
  await jj.describe({ message: 'later' });
  const change = await jj.graph.getChange(jj.workingCopy.getCurrentChangeId());
  const { files } = await jj.backend.readCommitFiles(change.commitId);
  return [...files.keys()].sort();
};

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const OPERATIONS = {
  'write()': (name) => jj.write({ path: name, data: 'new' }),
  'writeStream()': async (name) => {
    const stream = await jj.writeStream({ path: name });
    await new Promise((resolve, reject) => {
      stream.on('error', reject);
      stream.on('close', resolve);
      stream.end('new');
    });
    // It is tracked in a listener, which nothing waits for. An ignored file is not.
    while (name === 'other.txt' && !(await jj.workingCopy.listFiles()).includes(name)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  },
  'moveFile() over it': (name) => jj.moveFile({ from: 'a', to: name }),
  'moveFile()': (name) => jj.moveFile({ from: name, to: 'b' }),
  'remove()': (name) => jj.remove({ path: name }),
};

describe.each([
  ['an ignored file', 'ignored.txt', {}],
  ['an ignored file, without automatic snapshots', 'ignored.txt', { autoSnapshot: false }],
  ['an untracked file, without automatic snapshots', 'other.txt', { autoSnapshot: false }],
  ['a file in an ignored directory', 'dir/file.txt', {}],
])('%s', (_, name, options) => {
  beforeEach(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-over-')));
    jj = await createJJ({ fs, dir, git, http, ...options });
    await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
    await jj.write({ path: '.gitignore', data: 'ignored.txt\ndir/\n' });
    await jj.write({ path: 'a', data: 'a' });
    await jj.describe({ message: 'first' });
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), 'mine');
  });

  it.each(Object.keys(OPERATIONS))('comes back with undo() after %s', async (operation) => {
    await OPERATIONS[operation](name);
    const after = [name, 'a', 'b'].map(read);
    expect(after[0]).not.toBe('mine');
    await jj.undo();
    await jj.redo();
    expect([name, 'a', 'b'].map(read)).toEqual(after);
    await jj.undo();
    expect([name, 'a', 'b'].map(read)).toEqual(['mine', 'a', null]);
    expect(await names()).toEqual(['.gitignore', 'a']);
    expect(read(name)).toBe('mine');
  });

  it('comes back with operations.restore() after write()', async () => {
    const [before] = (await jj.operations.list()).slice(0, 1);
    await jj.write({ path: name, data: 'new' });
    await jj.operations.restore({ operation: before.id });
    expect(read(name)).toBe('mine');
    expect(await names()).toEqual(['.gitignore', 'a']);
  });
});
