/** commit() is one operation (issue #80). */

import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

describe.each([
  ['with Git', { git, http }],
  ['without Git', {}],
])('commit(), %s', (_, options) => {
  let dir;
  let jj;

  beforeEach(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-commit-')));
    jj = await createJJ({ fs, dir, ...options });
    await (options.git ? jj.git : jj).init({ userName: 'T', userEmail: 't@example.com' });
    await jj.write({ path: 'f', data: '1\n' });
    await jj.describe({ message: 'before' });
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const at = () => jj.workingCopy.getCurrentChangeId();
  const change = async (id) => jj.graph.getChange(id);
  const count = async () => (await jj.operations.list()).length;
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');

  it('goes back with one undo(), and forth with one redo()', async () => {
    const id = at();
    await jj.write({ path: 'f', data: '2\n' });
    const before = await count();
    const next = await jj.commit({ message: 'done', nextMessage: 'next' });
    expect(await count()).toBe(before + 1);
    expect((await jj.operations.list())[0].description).toBe(`commit change ${id.slice(0, 8)}`);
    expect([at(), next.parents]).toEqual([next.changeId, [id]]);
    expect(await change(id)).toMatchObject({ description: 'done', fileSnapshot: { f: '2\n' } });
    if (options.git) {
      const { commit } = await git.readCommit({ fs, dir, oid: (await change(id)).commitId });
      expect(commit.message).toBe('done\n');
      const head = await git.resolveRef({ fs, dir, ref: 'HEAD' });
      expect(head).toBe((await change(next.changeId)).commitId);
      const parents = (await git.readCommit({ fs, dir, oid: head })).commit.parent;
      expect(parents).toEqual([(await change(id)).commitId]);
    }

    await jj.undo();
    expect([at(), (await change(id)).description, read('f')]).toEqual([id, 'before', '2\n']);
    await jj.redo();
    expect([at(), (await change(id)).description]).toEqual([next.changeId, 'done']);
  });

  it('carries the edit to the changes above', async () => {
    const id = at();
    await jj.new({ message: 'above' });
    const above = at();
    await jj.edit({ changeId: id });
    await jj.write({ path: 'f', data: '2\n' });
    await jj.commit({ message: 'done' });
    expect((await change(above)).fileSnapshot.f).toBe('2\n');
    await jj.undo();
    expect((await change(above)).fileSnapshot.f).toBe('1\n');
  });

  it('records the description when a listener refuses the new change', async () => {
    const id = at();
    const refuse = (event) => event.preventDefault();
    jj.addEventListener('change:creating', refuse);
    const before = await count();
    await expect(jj.commit({ message: 'done' })).rejects.toThrow();
    jj.removeEventListener('change:creating', refuse);
    expect([at(), (await change(id)).description]).toEqual([id, 'done']);
    expect(await count()).toBe(before + 1);
    await jj.undo();
    expect((await change(id)).description).toBe('before');
  });
});
