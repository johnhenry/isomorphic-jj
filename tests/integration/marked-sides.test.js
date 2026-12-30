/** Merging a file that already has the markers of an unresolved conflict (issue #123). */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

let dir;
let jj;
let base;
const make = async (parent, data) => {
  await jj.new({ parents: [parent] });
  await jj.write({ path: 'f', data });
  return (await jj.describe({ message: data })).changeId;
};
const file = async (id) => (await jj.graph.getChange(id)).fileSnapshot.f;
const marked = (ours, theirs) => `<<<<<<< ours\n${ours}=======\n${theirs}>>>>>>> theirs`;
const open = async () => (await jj.conflicts.list()).filter((conflict) => !conflict.resolved);

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jj-marked-'));
  jj = await createJJ({ fs, dir });
  await jj.init({ userName: 'T', userEmail: 't@example.com' });
  await jj.write({ path: 'f', data: 'base\n' });
  base = (await jj.describe({ message: 'base' })).changeId;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it('rebase() of a change in conflict takes the new parent instead of the old one', async () => {
  const a = await make(base, 'a\n');
  const b = await make(base, 'b\n');
  const c = await make(base, 'c\n');
  await jj.new({ parents: [base] });
  await jj.rebase({ changeId: b, newParent: a });
  const first = await file(b);
  expect(first.match(/<<<<<<</g)).toHaveLength(1);
  const [{ sides }] = await open();

  await jj.rebase({ changeId: b, newParent: c });
  const second = await file(b);
  expect(second).toBe(first.replace('a\n', 'c\n'));
  expect(await open()).toHaveLength(1);
  expect(Object.values((await open())[0].sides).sort()).toEqual(['b\n', 'base\n', 'c\n']);

  await jj.undo();
  expect(await file(b)).toBe(first);
  expect((await open()).map((conflict) => conflict.sides)).toEqual([sides]);
  await jj.redo();
  expect(await file(b)).toBe(second);

  // Back on the first parent there is no conflict.
  await jj.rebase({ changeId: b, newParent: base });
  expect(await file(b)).toBe('b\n');
  expect(await open()).toEqual([]);
});

it('also when the repository is opened again in between', async () => {
  const a = await make(base, 'a\n');
  const b = await make(base, 'b\n');
  await jj.rebase({ changeId: b, newParent: a });
  jj = await createJJ({ fs, dir });
  await jj.rebase({ changeId: b, newParent: base });
  expect(await file(b)).toBe('b\n');
});

it('squash() that ran before, up to the operation, gives the same again', async () => {
  const into = await make(base, 'into\n');
  const from = await make(base, 'from\n');
  await jj.new({ parents: [base] });
  // As after a kill: the change has the result, and the source is still there.
  await jj.squash({ source: from, dest: into });
  const once = await file(into);
  const change = await jj.graph.getChange(from);
  change.abandoned = false;
  await jj.graph.updateChange(change);
  await jj.squash({ source: from, dest: into });
  expect(await file(into)).toBe(once);
  expect(await open()).toHaveLength(1);
});

it('squash() of a resolution into the change with the conflict resolves it', async () => {
  const a = await make(base, 'a\n');
  const b = await make(base, 'b\n');
  await jj.rebase({ changeId: b, newParent: a });
  const fix = await make(b, 'resolved\n');
  await jj.new({ parents: [base] });
  await jj.squash({ source: fix, dest: b });
  expect(await file(b)).toBe('resolved\n');
  expect(await open()).toEqual([]);
});

it('edits to other lines go into the sides', async () => {
  const lines = (first, last) => `${first}\n2\n3\n4\n5\n${last}\n`;
  const root = await make(base, lines('1', '6'));
  const a = await make(root, lines('a', '6'));
  const b = await make(root, lines('b', '6'));
  const c = await make(a, lines('a', 'c'));
  await jj.new({ parents: [root] });
  await jj.rebase({ changeId: b, newParent: a });
  await jj.rebase({ changeId: b, newParent: c });
  const [conflict] = await open();
  expect(await open()).toHaveLength(1);
  expect([conflict.sides.left, conflict.sides.right]).toEqual(
    expect.arrayContaining([lines('b', '6'), lines('a', 'c')])
  );
  expect((await file(b)).match(/<<<<<<</g)).toHaveLength(1);
});

it('a third version of the same line keeps all content', async () => {
  const a = await make(base, 'a\n');
  const b = await make(base, 'b\n');
  const c = await make(base, 'c\n');
  await jj.new({ parents: [a, b, c] });
  const text = await file(jj.workingCopy.getCurrentChangeId());
  for (const version of ['a\n', 'b\n', 'c\n']) expect(text).toContain(version);
  expect(text).not.toBe(marked('a\n', 'b\n'));
});
