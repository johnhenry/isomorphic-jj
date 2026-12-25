/**
 * Issue #72 — `abandon('<change id>')` abandoned the working copy instead of the
 * change named. A method must act on the change it was given or throw; it must
 * not fall back to the working copy because it did not understand its argument.
 */

import { createJJ } from '../../src/index.js';
import { MockFS } from '../fixtures/mock-fs.js';

describe('issue #72 — a change argument is used or rejected, never ignored', () => {
  let fs;
  let jj;
  let a;
  let b;
  let c;

  beforeEach(async () => {
    fs = new MockFS();
    jj = await createJJ({ fs, dir: '/test/repo', backend: 'mock' });
    await jj.init({ userName: 'Test', userEmail: 't@e.com' });
    await jj.write({ path: 'a.txt', data: 'a' });
    a = (await jj.new({ message: 'a' })).changeId;
    await jj.write({ path: 'a.txt', data: 'a2' });
    b = (await jj.new({ message: 'b' })).changeId;
    await jj.write({ path: 'a.txt', data: 'b' });
    c = (await jj.new({ message: 'c' })).changeId;
    await jj.write({ path: 'c.txt', data: 'c' });
  });

  afterEach(() => fs.reset());

  const change = (id) => jj.graph.getChange(id);

  /** Everything a method given a bad argument has to leave alone. */
  const state = async () => ({
    changes: structuredClone(jj.graph.getAll()),
    workingCopy: jj.workingCopy.getCurrentChangeId(),
    bookmarks: await jj.bookmark.list(),
    tags: await jj.tag.list(),
    operations: (await jj.operations.list()).length,
    files: await jj.file.list(),
  });

  describe('a string names the change', () => {
    test('abandon', async () => {
      await jj.abandon(a);
      expect((await change(a)).abandoned).toBe(true);
      expect((await change(c)).abandoned).toBeFalsy();
      expect(jj.workingCopy.getCurrentChangeId()).toBe(c);
    });

    test("abandon('@') is the working copy", async () => {
      await jj.abandon('@');
      expect((await change(c)).abandoned).toBe(true);
    });

    test('unabandon', async () => {
      await jj.abandon({ changeId: a });
      await jj.unabandon(a);
      expect((await change(a)).abandoned).toBeFalsy();
    });

    test('edit', async () => {
      await jj.edit(b);
      expect(jj.workingCopy.getCurrentChangeId()).toBe(b);
    });

    test('show', async () => {
      expect((await jj.show(a)).changeId).toBe(a);
      expect((await jj.show('@')).changeId).toBe(c);
    });

    test('sign and unsign', async () => {
      expect((await jj.sign(a)).changeId).toBe(a);
      expect((await change(c)).signed).toBeFalsy();
      expect((await jj.unsign(a)).changeId).toBe(a);
      expect((await change(a)).signed).toBe(false);
    });

    test('duplicate', async () => {
      expect((await jj.duplicate(a)).duplicated[0].original).toBe(a);
    });

    test('backout and revert', async () => {
      await jj.backout(b);
      await jj.revert(b);
      const reverts = jj.graph.getAll().filter((x) => x.description.includes(b.slice(0, 8)));
      expect(reverts.length).toBe(2);
    });

    test('simplifyParents', async () => {
      expect(await jj.simplifyParents(b)).toEqual({ changeId: b, simplified: false });
    });
  });

  describe('an alias other methods take', () => {
    test('describe({ change })', async () => {
      await jj.describe({ change: a, message: 'new' });
      expect((await change(a)).description).toBe('new');
      expect((await change(c)).description).toBe('c');
    });

    test('squash({ from, to })', async () => {
      await jj.squash({ from: b, to: a });
      expect((await change(b)).abandoned).toBe(true);
      expect((await change(c)).abandoned).toBeFalsy();
    });

    test('duplicate({ change }) and duplicate({ revision })', async () => {
      expect((await jj.duplicate({ change: a })).duplicated[0].original).toBe(a);
      expect((await jj.duplicate({ revision: b })).duplicated[0].original).toBe(b);
    });

    test.each(['change', 'revision', 'target'])('tag.create({ %s }) and tag.set()', async (key) => {
      expect((await jj.tag.create({ name: 't', [key]: a })).changeId).toBe(a);
      expect((await jj.tag.set({ name: 't', [key]: b })).changeId).toBe(b);
    });
  });

  // [call, what it is given]
  const rejected = {
    'a string where it is not clear what it means': [
      ['describe', () => jj.describe(a)],
      ['amend', () => jj.amend('message')],
      ['commit', () => jj.commit('message')],
      ['metaedit', () => jj.metaedit(a)],
      ['new', () => jj.new(a)],
      ['squash', () => jj.squash(a)],
      ['rebase', () => jj.rebase(a)],
      ['moveChange', () => jj.moveChange(a)],
      ['split', () => jj.split(a)],
      ['restore', () => jj.restore(a)],
      ['absorb', () => jj.absorb(a)],
      ['diff', () => jj.diff(a)],
      ['next', () => jj.next(2)],
      ['prev', () => jj.prev(2)],
      ['parallelize', () => jj.parallelize([a, b])],
      ['bookmark.set', () => jj.bookmark.set('n')],
      ['bookmark.create', () => jj.bookmark.create('n')],
      ['bookmark.move', () => jj.bookmark.move('n')],
      ['bookmark.advance', () => jj.bookmark.advance('n')],
      ['tag.create', () => jj.tag.create('n')],
      ['tag.set', () => jj.tag.set('n')],
    ],
    'something that is neither a string nor an options object': [
      ['abandon(null)', () => jj.abandon(null)],
      ['abandon([id])', () => jj.abandon([a])],
      ['edit(1)', () => jj.edit(1)],
      ["abandon('')", () => jj.abandon('')],
    ],
    'an unknown key instead of the change': [
      ['abandon id', () => jj.abandon({ id: a })],
      ['abandon change_id', () => jj.abandon({ change_id: a })],
      ['describe', () => jj.describe({ id: a, message: 'x' })],
      ['amend', () => jj.amend({ id: a, message: 'x' })],
      ['commit', () => jj.commit({ changeId: a, message: 'x' })],
      ['metaedit', () => jj.metaedit({ id: a, description: 'x' })],
      ['squash', () => jj.squash({ changeId: a })],
      ['squash, dest given', () => jj.squash({ revision: a, into: b })],
      ['new', () => jj.new({ parent: a })],
      ['sign', () => jj.sign({ id: a })],
      ['unsign', () => jj.unsign({ id: a })],
      ['duplicate', () => jj.duplicate({ id: a })],
      ['restore', () => jj.restore({ changeId: a })],
      ['absorb', () => jj.absorb({ into: a })],
      ['diff', () => jj.diff({ change: a })],
      ['bookmark.create', () => jj.bookmark.create({ name: 'n', id: a })],
      ['bookmark.advance', () => jj.bookmark.advance({ name: 'n', id: a })],
      ['tag.create', () => jj.tag.create({ name: 'n', id: a })],
      ['tag.set', () => jj.tag.set({ name: 'n', id: a })],
      ['workspace.add', () => jj.workspace.add({ path: '/test/ws', change: a })],
    ],
    'a change key without a value': [
      ['abandon', () => jj.abandon({ changeId: undefined })],
      ['abandon null', () => jj.abandon({ revision: null })],
      ['describe', () => jj.describe({ changeId: undefined, message: 'x' })],
      ['metaedit', () => jj.metaedit({ revision: undefined, description: 'x' })],
      ['squash source', () => jj.squash({ source: undefined })],
      ['squash into', () => jj.squash({ into: undefined })],
      ['restore', () => jj.restore({ from: undefined })],
      ['sign', () => jj.sign({ changeId: undefined })],
    ],
  };

  describe.each(Object.entries(rejected).map(([what, calls]) => ({ what, calls })))(
    'throws a TypeError and changes nothing for $what',
    ({ calls }) => {
      test.each(calls.map(([name, call]) => ({ name, call })))('$name', async ({ call }) => {
        await jj.bookmark.set({ name: 'n', changeId: a });
        const before = await state();
        const error = await call().then(
          () => null,
          (e) => e
        );
        expect(error).toBeInstanceOf(TypeError);
        expect(error.code).toBe('INVALID_ARGUMENT');
        expect(await state()).toEqual(before);
      });
    }
  );

  test('the message names the method, the key and the ones it takes', async () => {
    await expect(jj.abandon({ id: a })).rejects.toThrow(
      'abandon() does not take "id". It takes changeId, revision, change'
    );
    await expect(jj.describe(a)).rejects.toThrow(
      'describe() takes an options object, got a string'
    );
  });

  test('restore() into another change throws: it writes to the working copy', async () => {
    const before = await state();
    await expect(jj.restore({ from: a, to: b })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(await state()).toEqual(before);
    await jj.restore({ from: b, to: c });
  });

  test('without arguments they still act on the working copy', async () => {
    await jj.describe();
    await jj.sign();
    expect((await change(c)).signed).toBe(true);
    await jj.duplicate();
    await jj.abandon();
    expect((await change(c)).abandoned).toBe(true);
  });
});
