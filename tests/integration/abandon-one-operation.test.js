/**
 * abandon() of the checked-out change is one operation (issue #80).
 */

import fs from 'fs';
import http from 'isomorphic-git/http/node';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const user = { userName: 'T', userEmail: 't@example.com' };

let dir;
let jj;

const current = () => jj.workingCopy.getCurrentChangeId();
const onDisk = () => fs.readdirSync(dir).filter((name) => !name.startsWith('.'));
const shown = async () =>
  (await jj.log({ revset: 'all()' })).map(({ changeId }) => changeId).sort();
const count = async () => (await jj.operations.list()).length;

describe.each([
  ['with Git', { git, http }],
  ['without Git', {}],
])('abandon() of the checked-out change, %s', (_, options) => {
  let below;
  let abandoned;
  let above;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-abandon-'));
    jj = await createJJ({ fs, dir, ...options });
    await (options.git ? jj.git.init(user) : jj.init(user));
    await jj.write({ path: 'below', data: 'b' });
    await jj.describe({ message: 'below' });
    below = current();
    await jj.new();
    await jj.write({ path: 'gone', data: 'g' });
    await jj.describe({ message: 'gone' });
    abandoned = current();
    await jj.new();
    await jj.describe({ message: 'above' });
    above = current();
    await jj.edit({ changeId: abandoned });
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('one undo() brings it back, with what was not recorded, and redo() abandons it', async () => {
    fs.writeFileSync(path.join(dir, 'later'), 'l');
    await jj.status();
    const before = [await shown(), await count()];
    const { newWorkingCopyChangeId } = await jj.abandon();
    expect(await count()).toBe(before[1] + 1);
    expect(current()).toBe(newWorkingCopyChangeId);
    expect(onDisk()).toEqual(['below']);
    expect((await jj.graph.getChange(above)).parents).toEqual([below]);
    expect((await jj.graph.getChange(abandoned)).fileSnapshot).toHaveProperty('later', 'l');
    const descriptions = (await jj.operations.list()).map(({ description }) => description);
    expect(descriptions).toContain(`abandon change ${abandoned.slice(0, 8)}`);
    const after = await shown();

    await jj.undo();
    expect(current()).toBe(abandoned);
    expect((await jj.graph.getChange(abandoned)).abandoned).toBeFalsy();
    expect((await jj.graph.getChange(above)).parents).toEqual([abandoned]);
    expect(await shown()).toEqual(before[0]);
    expect(onDisk()).toEqual(['below', 'gone', 'later']);

    await jj.redo();
    expect(current()).toBe(newWorkingCopyChangeId);
    expect((await jj.graph.getChange(abandoned)).abandoned).toBe(true);
    expect((await jj.graph.getChange(above)).parents).toEqual([below]);
    expect(await shown()).toEqual(after);
    expect(onDisk()).toEqual(['below']);
  });

  it('changes nothing when a listener stops the new change', async () => {
    const before = [await shown(), await count()];
    jj.addEventListener('change:creating', (event) => event.preventDefault());
    await expect(jj.abandon()).rejects.toThrow();
    expect(current()).toBe(abandoned);
    expect((await jj.graph.getChange(abandoned)).abandoned).toBeFalsy();
    expect([await shown(), await count()]).toEqual(before);
  });

  it('is still one operation for another change', async () => {
    await jj.edit({ changeId: above });
    const before = await count();
    await jj.abandon({ changeId: abandoned });
    expect(await count()).toBe(before + 1);
    expect(current()).toBe(above);
    await jj.undo();
    expect((await jj.graph.getChange(abandoned)).abandoned).toBeFalsy();
  });
});
