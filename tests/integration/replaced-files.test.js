/** A file that cannot be seen while another process replaces it is not an empty one (#224). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-replaced-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** An fs where two of three looks at a file below .jj fail, when its name matches. */
const flickering = (name, code) => {
  const promises = Object.create(fs.promises);
  const counts = new Map();
  const seen = { failed: 0 };
  for (const method of ['stat', 'lstat', 'readFile']) {
    promises[method] = async (file, ...rest) => {
      const text = String(file).replaceAll('\\', '/');
      if (text.includes('/.jj/') && text.endsWith(`/${name}`) && fs.existsSync(text)) {
        const count = counts.get(method + text) ?? 0;
        counts.set(method + text, count + 1);
        if (count % 3 < 2) {
          seen.failed++;
          throw Object.assign(new Error(`${code}: ${name}`), { code });
        }
      }
      return fs.promises[method](file, ...rest);
    };
  }
  return { fs: { ...fs, promises }, seen };
};

const files = [
  ...['graph.json', 'oplog.jsonl', 'bookmarks.json', 'state.json', 'conflicts.json'],
  ...['workspaces.json', 'config.json'],
];
it.each(files.flatMap((name) => ['ENOENT', 'EPERM', 'EBUSY'].map((code) => [name, code])))(
  'nothing is lost when %s cannot be seen for a moment (%s)',
  async (name, code) => {
    const first = await createJJ({ fs, dir });
    await first.init({ userName: 'Somebody', userEmail: 's@example.com' });
    await first.write({ path: 'a.txt', data: 'a' });
    await first.commit({ message: 'one' });
    await first.bookmark.create({ name: 'mark' });
    // A conflict that stays open
    const base = (await first.status()).workingCopy.changeId;
    const sides = [];
    for (const data of ['left', 'right']) {
      const side = await first.new({ message: data, parents: [base] });
      await first.write({ path: 'a.txt', data });
      sides.push(side.changeId);
    }
    await first.new({ message: 'both', parents: sides });
    const look = async (jj) => ({
      changes: (await jj.log({ revset: 'all()' })).map((change) => change.changeId).sort(),
      operations: (await jj.operations.list()).map((operation) => operation.id),
      bookmarks: (await jj.bookmark.list()).map((bookmark) => bookmark.name),
      conflicts: (await jj.conflicts.list()).map((conflict) => conflict.path),
      user: await jj.config.get({ name: 'user.name' }),
    });
    const before = await look(await createJJ({ fs, dir }));
    expect(before.bookmarks).toEqual(['mark']);

    const view = flickering(name, code);
    const second = await createJJ({ fs: view.fs, dir });
    expect(await look(second)).toEqual(before);
    await second.bookmark.create({ name: 'other' });
    await second.undo();
    await second.describe({ message: 'changed' });
    expect(view.seen.failed).toBeGreaterThan(0);
    await expect((await createJJ({ fs: view.fs, dir })).init()).rejects.toMatchObject({
      code: 'ALREADY_INITIALIZED',
    });

    const after = await look(await createJJ({ fs, dir }));
    expect(after.changes).toEqual(before.changes);
    expect(after.operations).toEqual(expect.arrayContaining(before.operations));
    expect(after.operations.length).toBe(before.operations.length + 3);
    expect({ ...after, changes: 0, operations: 0 }).toEqual({
      ...before,
      changes: 0,
      operations: 0,
    });
  }
);

it('a file that another program reads right now is replaced a moment later', async () => {
  // What Windows says to rename() while somebody has the target open.
  const promises = Object.create(fs.promises);
  const failed = new Map();
  promises.rename = async (from, to) => {
    const count = failed.get(to) ?? 0;
    if (String(to).includes('.jj') && count < 3) {
      failed.set(to, count + 1);
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    }
    return fs.promises.rename(from, to);
  };
  const jj = await createJJ({ fs: { ...fs, promises }, dir });
  await jj.init({ userName: 'Somebody', userEmail: 's@example.com' });
  await jj.new({ message: 'made' });
  expect(failed.size).toBeGreaterThan(3);
  const seen = await (await createJJ({ fs, dir })).log({ revset: 'all()' });
  expect(seen.map((change) => change.description)).toContain('made');
  const names = fs.readdirSync(path.join(dir, '.jj/repo/store'));
  expect(names.filter((name) => name.includes('.tmp.'))).toEqual([]);
});

it('a file that stays denied is an error, and is not replaced', async () => {
  const first = await createJJ({ fs, dir });
  await first.init({ userName: 'Somebody', userEmail: 's@example.com' });
  const file = path.join(dir, '.jj/config.json');
  const before = fs.readFileSync(file, 'utf8');
  const promises = Object.create(fs.promises);
  promises.readFile = async (place, ...rest) => {
    if (!String(place).endsWith('.jj/config.json')) return fs.promises.readFile(place, ...rest);
    throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
  };
  const run = async () => (await createJJ({ fs: { ...fs, promises }, dir })).new({ message: 'x' });
  await expect(run()).rejects.toMatchObject({ code: 'STORAGE_READ_FAILED' });
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
});

it('a file that stays denied is not taken for an unchanged one', async () => {
  await (await createJJ({ fs, dir })).init({ userName: 'S', userEmail: 's@example.com' });
  let denied = '';
  const promises = Object.create(fs.promises);
  for (const method of ['stat', 'lstat', 'readFile']) {
    promises[method] = async (file, ...rest) => {
      if (!denied || !String(file).endsWith(denied)) return fs.promises[method](file, ...rest);
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    };
  }
  const jj = await createJJ({ fs: { ...fs, promises }, dir });
  expect(await jj.log({ revset: 'all()' })).toHaveLength(1);
  await (await createJJ({ fs, dir })).new({ message: 'by another process' });
  denied = 'graph.json';
  const error = { name: 'JJError', code: 'STORAGE_READ_FAILED' };
  await expect(jj.log({ revset: 'all()' })).rejects.toMatchObject(error);
  await expect(createJJ({ fs: { ...fs, promises }, dir })).rejects.toMatchObject(error);
  denied = '';
  expect(await jj.log({ revset: 'all()' })).toHaveLength(2);
});
