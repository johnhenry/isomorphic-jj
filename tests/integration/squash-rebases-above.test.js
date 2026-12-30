/**
 * squash() and rebase() give a change other files. The changes above it get them too
 * (issue #114).
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'isomorphic-git/http/node';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';

const user = { userName: 'T', userEmail: 't@example.com' };

let dir;
let jj;
/** root, side (on root), below (on root), middle (on below), top (on middle, checked out) */
let id;

const onDisk = () =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .filter((name) => !name.startsWith('.'))
      .map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')])
  );
const filesOf = async (changeId) => {
  const { fileSnapshot } = await jj.graph.getChange(changeId);
  return Object.fromEntries(Object.entries(fileSnapshot).filter(([name]) => !name.startsWith('.')));
};
const allFiles = async () => {
  const found = {};
  for (const [name, changeId] of Object.entries(id)) found[name] = await filesOf(changeId);
  return found;
};
const make = async (name, files, parents) => {
  if (parents) await jj.new({ parents });
  id[name] = jj.workingCopy.getCurrentChangeId();
  for (const [file, data] of Object.entries(files)) await jj.write({ path: file, data });
  await jj.describe({ message: name });
};

describe.each([
  ['with Git', { git, http }],
  ['without Git', {}],
])('%s', (_, options) => {
  const inGit = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString();
  /** What Git shows for a change, compared with its parent. */
  const shown = async (name) => {
    const { commitId } = await jj.graph.getChange(id[name]);
    return inGit('show', '--format=', '--name-status', commitId).trim().replace(/\t/g, ' ');
  };

  beforeEach(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jj-above-')));
    jj = await createJJ({ fs, dir, ...options });
    await (options.git ? jj.git.init(user) : jj.init(user));
    id = {};
    await make('root', { a: '1\n2\n3\n4\n5\n' });
    await make('side', { side: 's', a: 'side\n2\n3\n4\n5\n' }, [id.root]);
    await make('below', { below: 'b' }, [id.root]);
    await make('middle', { a: '1\n2\n3\n4\nmiddle\n' }, [id.below]);
    await make('top', { top: 't' }, [id.middle]);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const both = 'side\n2\n3\n4\nmiddle\n';

  it.each([
    ['squash()', () => jj.squash({ source: id.side, dest: id.below })],
    ['rebase()', () => jj.rebase({ changeId: id.below, newParent: id.side })],
  ])('%s, then undo() and redo()', async (__, run) => {
    const before = [await allFiles(), onDisk()];
    await run();
    const expected = { side: 's', below: 'b', a: both };
    expect(await filesOf(id.below)).toEqual({ ...expected, a: 'side\n2\n3\n4\n5\n' });
    expect(await filesOf(id.middle)).toEqual(expected);
    expect(await filesOf(id.top)).toEqual({ ...expected, top: 't' });
    expect(onDisk()).toEqual({ ...expected, top: 't' });
    if (options.git) {
      expect(await shown('middle')).toBe('M a');
      expect(await shown('top')).toBe('A top');
      expect(inGit('show', 'HEAD:a')).toBe(both);
    }
    const after = [await allFiles(), onDisk()];
    await jj.undo();
    expect([await allFiles(), onDisk()]).toEqual(before);
    await jj.redo();
    expect([await allFiles(), onDisk()]).toEqual(after);
  });

  it('squash() of a change into its parent also reaches the changes beside it', async () => {
    const middle = await filesOf(id.middle);
    await jj.squash({ source: id.below, dest: id.root });
    expect(await filesOf(id.side)).toEqual({ side: 's', below: 'b', a: 'side\n2\n3\n4\n5\n' });
    expect(await filesOf(id.middle)).toEqual(middle);
    expect(onDisk()).toEqual(await filesOf(id.top));
  });

  it('a file that the squashed or rebased change deleted', async () => {
    await jj.new({ parents: [id.root] });
    id.gone = jj.workingCopy.getCurrentChangeId();
    await jj.remove({ path: 'a' });
    await jj.write({ path: 'x', data: 'x' });
    await jj.describe({ message: 'gone' });
    await jj.squash({ source: id.gone, dest: id.root });
    expect(await filesOf(id.below)).toEqual({ below: 'b', x: 'x' });
    // It has edits of its own in that file.
    expect(await filesOf(id.middle)).toHaveProperty('a', '1\n2\n3\n4\nmiddle\n');
  });
});
