/**
 * Issue #71 — undo() of a bookmark or tag operation reported success and
 * reverted nothing, and so did undo() of a number of other operations.
 *
 * Every operation here either is reverted by undo() (and re-applied by redo())
 * or makes undo() throw. None may report success and change nothing.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const URL_A = 'https://git.example/a.git';
const URL_B = 'https://git.example/b.git';

describe('issue #71 — undo() reverts every operation or throws', () => {
  let base;
  let dir;
  let jj;
  let ids;

  const current = async () => (await jj.status()).workingCopy.changeId;

  beforeEach(async () => {
    base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jj-undo-'));
    dir = path.join(base, 'repo');
    await fs.promises.mkdir(dir);
    jj = await createJJ({ fs, dir, git });
    await jj.git.init({ userName: 'Test', userEmail: 't@example.com' });

    //  one -- two -- three (@)
    //     \-- side
    ids = {};
    await jj.write({ path: 'a.txt', data: 'a\n' });
    await jj.write({ path: 'd/b.txt', data: 'b\n' });
    await jj.describe({ message: 'one' });
    ids.one = await current();
    await jj.new({ message: 'two' });
    await jj.write({ path: 'a.txt', data: 'a2\n' });
    await jj.write({ path: 'c.txt', data: 'c\n' });
    await jj.describe({ message: 'two' });
    ids.two = await current();
    await jj.new({ message: 'side', parents: [ids.one] });
    await jj.write({ path: 'a.txt', data: 'side\n' });
    await jj.describe({ message: 'side' });
    ids.side = await current();
    await jj.edit({ changeId: ids.two });
    await jj.new({ message: 'three' });
    await jj.write({ path: 'e.txt', data: 'e\n' });
    await jj.describe({ message: 'three' });
    ids.three = await current();

    await jj.bookmark.set({ name: 'bm', changeId: ids.two });
    await jj.bookmark.track({ name: 'bm' });
    await jj.tag.create({ name: 't', changeId: ids.one });
    await jj.tag.track({ name: 't' });
  });

  afterEach(() => fs.promises.rm(base, { recursive: true, force: true }));

  const files = async (at = dir, prefix = '') => {
    const found = {};
    for (const entry of await fs.promises.readdir(at, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.jj') continue;
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) Object.assign(found, await files(full, `${prefix}${entry.name}/`));
      else found[prefix + entry.name] = await fs.promises.readFile(full, 'utf8');
    }
    return found;
  };

  /** Everything a caller can see through the public API. */
  const state = async () => ({
    files: await files(),
    log: Object.fromEntries(
      (await jj.log()).map((c) => [`${c.changeId} ${c.commitId}`, structuredClone(c)])
    ),
    workingCopy: await current(),
    bookmarks: Object.fromEntries(
      (await jj.bookmark.list()).map((b) => [b.name, structuredClone(b)])
    ),
    bookmarkTracking: structuredClone(jj.bookmarks.tracking),
    tags: Object.fromEntries((await jj.tag.list()).map((t) => [t.name, structuredClone(t)])),
    conflicts: (await jj.conflicts.list()).map((c) => c.path),
    workspaces: structuredClone(await jj.workspace.list()),
    sparse: [...(await jj.sparse.list())],
    remotes: await jj.git.remote.list(),
  });

  const merge = () => jj.merge({ source: ids.side });
  const addRemote = () => jj.git.remote.add({ name: 'origin', url: URL_A });
  const addWorkspace = () => jj.workspace.add({ path: path.join(base, 'ws'), name: 'ws' });
  const conflictId = async () => (await jj.conflicts.list())[0].conflictId;

  // [name, the operation, what has to happen first]
  const operations = [
    ['write', () => jj.write({ path: 'n.txt', data: 'n\n' })],
    ['moveFile', () => jj.moveFile({ from: 'c.txt', to: 'x/c.txt' })],
    ['remove', () => jj.remove({ path: 'c.txt' })],
    ['restore (all paths)', () => jj.restore({ from: ids.one })],
    ['restore (one path)', () => jj.restore({ from: ids.one, paths: ['a.txt'] })],
    ['describe @', () => jj.describe({ message: 'changed' })],
    ['describe another', () => jj.describe({ changeId: ids.one, message: 'changed' })],
    ['new', () => jj.new({ message: 'four' })],
    ['commit', () => jj.commit({ message: 'changed', nextMessage: 'four' })],
    ['edit', () => jj.edit({ changeId: ids.one })],
    ['amend', () => jj.amend({ message: 'amended' })],
    [
      'metaedit',
      () => jj.metaedit({ changeId: ids.one, author: { name: 'Other', email: 'o@example.com' } }),
    ],
    ['squash @', () => jj.squash()],
    ['squash into', () => jj.squash({ source: ids.two, into: ids.one })],
    ['moveChange', () => jj.moveChange({ changeId: ids.side, newParent: ids.two })],
    ['abandon', () => jj.abandon({ changeId: ids.two })],
    [
      'unabandon',
      () => jj.unabandon({ changeId: ids.side }),
      () => jj.abandon({ changeId: ids.side }),
    ],
    [
      'split',
      () =>
        jj.split({
          changeId: ids.three,
          description1: 'first',
          description2: 'second',
          paths: ['e.txt'],
        }),
    ],
    ['backout', () => jj.backout({ revision: ids.two })],
    ['duplicate', () => jj.duplicate({ changes: [ids.two] })],
    ['parallelize', () => jj.parallelize({ changes: [ids.two, ids.three] })],
    ['sign', () => jj.sign({ revision: ids.one })],
    ['unsign', () => jj.unsign({ revision: ids.one }), () => jj.sign({ revision: ids.one })],
    [
      'absorb',
      () => jj.absorb(),
      async () => {
        await jj.write({ path: 'c.txt', data: 'cc\n' });
        await jj.describe({ message: 'three' });
      },
    ],
    [
      'simplifyParents',
      async () => jj.simplifyParents({ revision: await current() }),
      () => jj.new({ message: 'm', parents: [ids.one, ids.three] }),
    ],
    ['merge', merge],
    [
      'conflicts.resolve',
      async () => jj.conflicts.resolve({ conflictId: await conflictId(), strategy: 'theirs' }),
      merge,
    ],
    ['conflicts.resolveAll', () => jj.conflicts.resolveAll({ strategy: 'theirs' }), merge],
    [
      'conflicts.markResolved',
      async () => jj.conflicts.markResolved({ conflictId: await conflictId() }),
      merge,
    ],
    ['bookmark.set', () => jj.bookmark.set({ name: 'n', changeId: ids.one })],
    ['bookmark.create', () => jj.bookmark.create({ name: 'n' })],
    ['bookmark.move', () => jj.bookmark.move({ name: 'bm', to: ids.one })],
    ['bookmark.advance', () => jj.bookmark.advance({ name: 'bm' })],
    ['bookmark.delete', () => jj.bookmark.delete({ name: 'bm' })],
    ['bookmark.rename', () => jj.bookmark.rename({ oldName: 'bm', newName: 'n' })],
    [
      'bookmark.track',
      () => jj.bookmark.track({ name: 'bm' }),
      () => jj.bookmark.untrack({ name: 'bm' }),
    ],
    ['bookmark.untrack', () => jj.bookmark.untrack({ name: 'bm' })],
    ['bookmark.forget', () => jj.bookmark.forget({ name: 'bm' })],
    ['tag.create', () => jj.tag.create({ name: 'n' })],
    ['tag.set', () => jj.tag.set({ name: 't', changeId: ids.two })],
    ['tag.delete', () => jj.tag.delete({ name: 't' })],
    ['tag.track', () => jj.tag.track({ name: 't' }), () => jj.tag.untrack({ name: 't' })],
    ['tag.untrack', () => jj.tag.untrack({ name: 't' })],
    [
      'git.import',
      () => jj.git.import(),
      async () => {
        const [{ oid }] = await git.log({ fs, dir });
        await git.writeRef({ fs, dir, ref: 'refs/heads/from-git', value: oid });
      },
    ],
    ['git.remote.add', addRemote],
    ['git.remote.remove', () => jj.git.remote.remove({ name: 'origin' }), addRemote],
    [
      'git.remote.rename',
      () => jj.git.remote.rename({ oldName: 'origin', newName: 'upstream' }),
      addRemote,
    ],
    ['git.remote.setUrl', () => jj.git.remote.setUrl({ name: 'origin', url: URL_B }), addRemote],
    ['workspace.add', addWorkspace],
    [
      'workspace.rename',
      async () => {
        const ws = (await jj.workspace.list()).find((w) => w.name === 'ws');
        await jj.workspace.rename({ workspace: ws.id, newName: 'renamed' });
      },
      addWorkspace,
    ],
    [
      'workspace.forget',
      async () => {
        const ws = (await jj.workspace.list()).find((w) => w.name === 'ws');
        await jj.workspace.forget({ id: ws.id });
      },
      addWorkspace,
    ],
    [
      'workspace.updateStale',
      () => jj.workspace.updateStale(),
      async () => {
        await jj.workspace.add({ path: path.join(base, 'ws'), name: 'ws', changeId: ids.side });
        await jj.abandon({ changeId: ids.side });
      },
    ],
    ['sparse.set', () => jj.sparse.set({ patterns: ['**'] })],
    [
      'sparse.add',
      () => jj.sparse.add({ patterns: ['*.txt'] }),
      () => jj.sparse.set({ patterns: ['**'] }),
    ],
    [
      'sparse.remove',
      () => jj.sparse.remove({ patterns: ['*.txt'] }),
      () => jj.sparse.set({ patterns: ['**', '*.txt'] }),
    ],
    ['sparse.reset', () => jj.sparse.reset(), () => jj.sparse.set({ patterns: ['**'] })],
    [
      'operations.restore',
      async () => {
        const op = (await jj.operations.list()).find((o) => o.description.startsWith('describe'));
        await jj.operations.restore({ operation: op.id });
      },
    ],
    [
      'operations.revert',
      async () => {
        const [op] = await jj.operations.list();
        await jj.operations.revert({ operation: op.id });
      },
      async () => {
        await jj.bookmark.move({ name: 'bm', to: ids.three });
        await jj.bookmark.move({ name: 'bm', to: ids.one });
      },
    ],
  ];

  it.each(operations.map(([name, run, setup]) => ({ name, run, setup })))(
    '$name: undo reverts it, redo re-applies it',
    async ({ run, setup }) => {
      if (setup) await setup();
      const before = await state();
      await run();
      // One call is one operation: undo() must not need to know about others.
      const after = await state();
      expect(after).not.toEqual(before);

      await jj.undo();
      expect(await state()).toEqual(before);
      await jj.redo();
      expect(await state()).toEqual(after);
      await jj.undo();
      expect(await state()).toEqual(before);
    }
  );

  it('several undos in a row step back through bookmark, tag and history operations', async () => {
    const steps = [
      () => jj.bookmark.move({ name: 'bm', to: ids.one }),
      () => jj.tag.set({ name: 't', changeId: ids.two }),
      () => jj.describe({ message: 'changed' }),
      () => jj.bookmark.rename({ oldName: 'bm', newName: 'main' }),
      () => jj.bookmark.set({ name: 'extra', changeId: ids.side }),
      () => jj.tag.delete({ name: 't' }),
      () => jj.new({ message: 'four' }),
      () => jj.bookmark.delete({ name: 'main' }),
      () => jj.tag.create({ name: 't' }),
    ];
    const states = [await state()];
    for (const step of steps) {
      await step();
      states.push(await state());
    }

    for (let i = steps.length - 1; i >= 0; i--) {
      await jj.undo();
      expect(await state()).toEqual(states[i]);
    }
    for (let i = 1; i <= steps.length; i++) {
      await jj.redo();
      expect(await state()).toEqual(states[i]);
    }
    await jj.undo();
    expect(await state()).toEqual(states[steps.length - 1]);
  });

  it('operations.restore() brings back every bookmark and tag, not only the last one set', async () => {
    await jj.bookmark.set({ name: 'other', changeId: ids.one });
    const before = await state();
    const [target] = await jj.operations.list();
    await jj.bookmark.delete({ name: 'bm' });
    await jj.bookmark.move({ name: 'other', to: ids.two });
    await jj.tag.delete({ name: 't' });

    await jj.operations.restore({ operation: target.id });
    expect(await state()).toEqual(before);
  });

  it('works from another instance opened on the same repository', async () => {
    const before = await state();
    await jj.bookmark.move({ name: 'bm', to: ids.one });
    await jj.tag.delete({ name: 't' });

    jj = await createJJ({ fs, dir, git });
    await jj.undo();
    await jj.undo();
    expect(await state()).toEqual(before);
  });

  describe('operations that cannot be undone', () => {
    const irreversible = [
      ['git.export', () => jj.git.export()],
      [
        'git.fetch',
        async () => {
          jj.backend.fetch = async () => ({});
          await jj.git.fetch({ remote: 'origin' });
        },
      ],
      [
        'git.push',
        async () => {
          jj.backend.push = async () => ({});
          await jj.git.push({ remote: 'origin' });
        },
      ],
      [
        'workspace.remove',
        async () => {
          const ws = await addWorkspace();
          await jj.workspace.remove({ id: ws.id });
        },
      ],
      [
        'operations.abandon',
        async () => {
          const [, op] = await jj.operations.list();
          await jj.operations.abandon({ operation: op.id });
        },
      ],
    ];

    it.each(irreversible.map(([name, run]) => ({ name, run })))(
      '$name: undo throws and changes nothing',
      async ({ run }) => {
        await run();
        const after = await state();
        const count = (await jj.operations.list()).length;
        await expect(jj.undo()).rejects.toMatchObject({ code: 'CANNOT_UNDO' });
        expect(await state()).toEqual(after);
        expect((await jj.operations.list()).length).toBe(count);
      }
    );

    it('operations.restore() still goes back past one', async () => {
      const before = await state();
      const [target] = await jj.operations.list();
      await jj.bookmark.delete({ name: 'bm' });
      await jj.git.export();
      await jj.operations.restore({ operation: target.id });
      expect(await state()).toEqual(before);
    });

    it('an operation recorded by a version that did not save the old state', async () => {
      await jj.bookmark.move({ name: 'bm', to: ids.one });
      const log = path.join(dir, '.jj/repo/op_log/oplog.jsonl');
      const lines = (await fs.promises.readFile(log, 'utf8')).trim().split('\n');
      const last = JSON.parse(lines.pop());
      delete last.stateBefore;
      await fs.promises.writeFile(log, [...lines, JSON.stringify(last)].join('\n') + '\n');

      jj = await createJJ({ fs, dir, git });
      await expect(jj.undo()).rejects.toMatchObject({ code: 'CANNOT_UNDO' });
      expect((await jj.bookmark.list())[0].changeId).toBe(ids.one);
    });

    it('the operation that created the repository', async () => {
      const fresh = path.join(base, 'fresh');
      await fs.promises.mkdir(fresh);
      jj = await createJJ({ fs, dir: fresh, git });
      await jj.git.init({ userName: 'Test', userEmail: 't@example.com' });
      await expect(jj.undo()).rejects.toMatchObject({ code: 'CANNOT_UNDO' });
    });
  });
});
