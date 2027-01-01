/** abandon() deletes the bookmarks of the change, and squash() moves them, as in jj (#243). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

describe.each([
  ['without Git', {}],
  ['with Git', { git, http: {} }],
])('%s', (_, options) => {
  let dir;
  let jj;
  let a;
  let b;
  const marks = async () =>
    Object.fromEntries((await jj.bookmark.list()).map(({ name, changeId }) => [name, changeId]));
  const visible = async () => (await jj.log({ revset: 'all()' })).map((one) => one.changeId);

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-marks-'));
    jj = await createJJ({ fs, dir, ...options });
    const user = { userName: 'T', userEmail: 't@example.com' };
    await (options.git ? jj.git.init(user) : jj.init(user));
    await jj.write({ path: 'root', data: 'r' });
    await jj.describe({ message: 'root' });
    await jj.new();
    await jj.write({ path: 'a', data: 'a' });
    a = (await jj.describe({ message: 'a' })).changeId;
    b = (await jj.new({ message: 'b' })).changeId;
    await jj.write({ path: 'b', data: 'b' });
    for (const [name, changeId] of Object.entries({ m: a, n: a, top: b })) {
      await jj.bookmark.create({ name, changeId });
    }
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('abandon() deletes them, and one undo() brings them back', async () => {
    const before = await marks();
    expect((await jj.abandon({ changeId: a })).deletedBookmarks).toEqual(['m', 'n']);
    expect(await marks()).toEqual({ top: b });
    expect(await visible()).not.toContain(a);
    await jj.undo();
    expect(await marks()).toEqual(before);
    expect(await visible()).toContain(a);
    await jj.redo();
    expect(await marks()).toEqual({ top: b });
  });

  it('abandon() of the checked-out change', async () => {
    expect((await jj.abandon()).deletedBookmarks).toEqual(['top']);
    expect(await marks()).toEqual({ m: a, n: a });
    await jj.undo();
    expect((await marks()).top).toBe(b);
  });

  it('abandon({ retainBookmarks }) moves them to the parent', async () => {
    const result = await jj.abandon({ changeId: b, retainBookmarks: true });
    expect(result.movedBookmarks).toEqual(['top']);
    expect(result).not.toHaveProperty('deletedBookmarks');
    expect(await marks()).toEqual({ m: a, n: a, top: a });
    await jj.undo();
    expect((await marks()).top).toBe(b);
  });

  it('squash() moves them to the target', async () => {
    expect((await jj.squash({ source: b, into: a })).movedBookmarks).toEqual(['top']);
    expect(await marks()).toEqual({ m: a, n: a, top: a });
    expect(await visible()).not.toContain(b);
    await jj.undo();
    expect((await marks()).top).toBe(b);
    await jj.bookmark.delete({ name: 'top' });
    expect(await jj.squash({ source: b, into: a })).not.toHaveProperty('movedBookmarks');
  });
});
