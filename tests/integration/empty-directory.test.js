/** A file can go where the last file was taken out of a directory. */

import fs from 'fs';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-'));
  jj = await createJJ({ fs, dir, git, http });
  await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'a', data: 'a\n' });
  await jj.write({ path: 'y/z/in', data: 'in\n' });
  await jj.describe({ message: 'A' });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const writes = {
  'write()': () => jj.write({ path: 'y', data: 'new\n' }),
  'writeStream()': async () => {
    const stream = await jj.writeStream({ path: 'y' });
    await new Promise((resolve, reject) => {
      stream.on('error', reject).on('finish', resolve);
      stream.end('new\n');
    });
  },
  'moveFile()': async () => {
    await jj.write({ path: 'a', data: 'new\n' });
    await jj.moveFile({ from: 'a', to: 'y' });
  },
};

test.each(Object.keys(writes))('%s onto an empty directory', async (name) => {
  await jj.remove({ path: 'y/z/in' });
  await writes[name]();
  await jj.describe({ message: 'B' });
  expect(read('y')).toBe('new\n');
  const { fileSnapshot } = await jj.graph.getChange(jj.workingCopy.getCurrentChangeId());
  expect(fileSnapshot.y).toBe('new\n');
});

test.each(['write()', 'writeStream()'])('%s leaves a directory with files alone', async (name) => {
  await expect(writes[name]()).rejects.toMatchObject({ code: 'EISDIR' });
  expect(read('y/z/in')).toBe('in\n');
});
