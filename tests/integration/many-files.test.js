/** The state of the working copy is saved a fixed number of times (issues #87 and #138). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const STATE = 'working_copy/default/state.json';
let dir;
let saves;
let failAt;

/** A filesystem that counts the saves, and fails when it writes one of the files. */
const watched = () => ({
  ...fs,
  promises: {
    ...fs.promises,
    rename: async (from, to) => {
      const name = path.relative(dir, String(to)).split(path.sep).join('/');
      if (name === `.jj/${STATE}`) saves++;
      if (name === failAt) throw Object.assign(new Error('ENOSPC: full'), { code: 'ENOSPC' });
      return fs.promises.rename(from, to);
    },
  },
});
const open = () => createJJ({ fs: watched(), dir });
const onDisk = () =>
  fs
    .readdirSync(dir)
    .filter((name) => name.startsWith('f'))
    .sort();
const names = (count) => Array.from({ length: count }, (_, n) => `f${n}`).sort();

/** `one` has a file, `two` on it has `count` more, and `one` is checked out. */
const start = async (count) => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-many-'));
  const jj = await open();
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'a', data: 'a' });
  const one = await jj.describe({ message: 'one' });
  await jj.new({ message: 'two' });
  for (const name of names(count)) fs.writeFileSync(path.join(dir, name), name);
  await jj.add?.({ paths: names(count) });
  const two = await jj.describe({ message: 'two' });
  await jj.edit({ changeId: one.changeId });
  await jj.new({ message: 'side' });
  return { jj, one: one.changeId, two: two.changeId };
};
const countSaves = async (run) => {
  saves = 0;
  await run();
  return saves;
};

beforeEach(() => {
  failAt = null;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const count = async (files) => {
  const { jj, one, two } = await start(files);
  const result = {};
  const step = async (name, run, expected) => {
    result[name] = await countSaves(run);
    expect(onDisk()).toEqual(expected);
  };
  await step('edit', () => jj.edit({ changeId: two }), names(files));
  await step('back', () => jj.edit({ changeId: one }), []);
  await step('undo', () => jj.undo(), names(files));
  await step('redo', () => jj.redo(), []);
  await step('new', () => jj.new({ parents: [two] }), names(files));
  await step('new2', () => jj.new({ parents: [one] }), []);
  await step('restore', () => jj.restore({ from: two }), names(files));
  await step('undo2', () => jj.undo(), []);
  await step('merge', () => jj.merge({ source: two }), names(files));
  await step('undo3', () => jj.undo(), []);
  fs.rmSync(dir, { recursive: true, force: true });
  return result;
};

it('for 5 files as often as for 40', async () => {
  expect(await count(40)).toEqual(await count(5));
});

it.each([
  ['restore', ({ jj, two }) => jj.restore({ from: two })],
  ['merge', ({ jj, two }) => jj.merge({ source: two })],
  ['edit', ({ jj, two }) => jj.edit({ changeId: two })],
])('%s() that fails halfway: undo() takes the files away that it wrote', async (_, run) => {
  const started = await start(9);
  failAt = 'f5';
  await expect(run(started)).rejects.toThrow('ENOSPC');
  expect(onDisk()).toEqual(names(5));
  failAt = null;
  const jj = await open();
  await jj.undo();
  expect(onDisk()).toEqual([]);
  expect(fs.readFileSync(path.join(dir, 'a'), 'utf8')).toBe('a');
});
