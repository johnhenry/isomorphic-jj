/**
 * Issue #86: edit() of the change that is already checked out removed files that no
 * command had recorded yet. It records them, as `jj edit @` does.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

describe('issue #86 — edit() of the current change', () => {
  let dir;
  let jj;
  const at = (name) => path.join(dir, name);
  const current = () => jj.workingCopy.getCurrentChangeId();
  const recorded = async (id = current()) => (await jj.graph.getChange(id)).fileSnapshot;
  const operations = async () => (await jj.oplog.list()).length;

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jj-edit-'));
    jj = await createJJ({ fs, dir });
    await jj.init({ userName: 'T', userEmail: 't@example.com' });
    await jj.write({ path: 'old.txt', data: 'old' });
    await jj.describe({ message: 'one' });
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('keeps and records what write() wrote', async () => {
    await jj.write({ path: 'a.txt', data: '1' });
    await jj.write({ path: 'old.txt', data: 'new' });
    const result = await jj.edit({ changeId: current() });
    expect(result).toMatchObject({ changeId: current(), description: 'one', fileCount: 2 });
    expect(await fs.promises.readFile(at('a.txt'), 'utf8')).toBe('1');
    expect(await fs.promises.readFile(at('old.txt'), 'utf8')).toBe('new');
    expect(await recorded()).toEqual({ 'a.txt': '1', 'old.txt': 'new' });
  });

  it('records files written, changed and deleted by another program', async () => {
    await fs.promises.writeFile(at('b.txt'), 'b');
    await fs.promises.unlink(at('old.txt'));
    await jj.edit({ change: current() });
    expect(await recorded()).toEqual({ 'b.txt': 'b' });
    expect(fs.existsSync(at('b.txt'))).toBe(true);
    expect(fs.existsSync(at('old.txt'))).toBe(false);
  });

  it('records no operation when there is nothing to record', async () => {
    const before = await operations();
    await jj.edit({ changeId: current() });
    expect(await operations()).toBe(before);
  });

  it('passes the content on to descendants, and undo() takes both back', async () => {
    const one = current();
    await jj.new({ message: 'two' });
    const two = current();
    await jj.edit({ changeId: one });
    await jj.write({ path: 'a.txt', data: '1' });
    await jj.edit({ changeId: one });
    expect(await recorded(two)).toEqual({ 'a.txt': '1', 'old.txt': 'old' });
    await jj.undo();
    expect(await recorded(one)).toEqual({ 'old.txt': 'old' });
    expect(await recorded(two)).toEqual({ 'old.txt': 'old' });
    expect(await fs.promises.readFile(at('a.txt'), 'utf8')).toBe('1');
  });
});
