/**
 * Issue #77 — no operation may lose a file that nothing else holds: not when a
 * write fails halfway, not for files that are not tracked yet, and not for
 * snapshots with unusual paths.
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';
import { validatePath } from '../../src/utils/validation.js';

const MB = 1024 * 1024;
const noise = (size) => crypto.randomBytes(size);

describe('issue #77 — files are safe when something goes wrong', () => {
  let base;
  let dir;
  let jj;
  /** Set by a test to make a file system call fail. */
  let fault;

  const at = (name) => path.join(dir, name);
  const put = async (name, data) => {
    await fs.promises.mkdir(path.dirname(at(name)), { recursive: true });
    await fs.promises.writeFile(at(name), data);
  };
  const read = (name) => fs.promises.readFile(at(name), 'utf8');
  const isThere = (name) =>
    fs.promises.lstat(at(name)).then(
      () => true,
      () => false
    );
  const disk = async (root = dir, prefix = '') => {
    const found = {};
    for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
      if (['.git', '.jj'].includes(entry.name)) continue;
      const full = path.join(root, entry.name);
      if (entry.isDirectory()) Object.assign(found, await disk(full, `${prefix}${entry.name}/`));
      else {
        const bytes = await fs.promises.readFile(full);
        found[prefix + entry.name] =
          bytes.length < 100
            ? bytes.toString()
            : crypto.createHash('sha256').update(bytes).digest('hex');
      }
    }
    return found;
  };
  const current = () => jj.workingCopy.getCurrentChangeId();

  const promises = {
    ...fs.promises,
    unlink: async (file) => {
      await fault?.('unlink', String(file));
      return fs.promises.unlink(file);
    },
    writeFile: async (file, ...rest) => {
      await fault?.('writeFile', String(file));
      return fs.promises.writeFile(file, ...rest);
    },
    rename: async (from, to) => {
      await fault?.('rename', String(to), String(from));
      return fs.promises.rename(from, to);
    },
    lstat: async (file) => {
      const stats = await fs.promises.lstat(file);
      return (await fault?.('lstat', String(file), stats)) || stats;
    },
  };
  const fullDisk = () => Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
  const reopen = async () => {
    jj = await createJJ({ fs: { ...fs, promises }, dir });
    await jj.graph.load();
    await jj.workingCopy.load();
  };
  const editJson = async (name, change) => {
    const data = JSON.parse(await read(name));
    change(data);
    await fs.promises.writeFile(at(name), JSON.stringify(data));
  };
  const editLog = async (change) => {
    const file = '.jj/repo/op_log/oplog.jsonl';
    const operations = (await read(file)).trim().split('\n').map(JSON.parse);
    change(operations);
    await fs.promises.writeFile(at(file), `${operations.map(JSON.stringify).join('\n')}\n`);
  };

  beforeEach(async () => {
    fault = undefined;
    base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jj-safety-'));
    dir = path.join(base, 'repo');
    await fs.promises.mkdir(dir);
    jj = await createJJ({ fs: { ...fs, promises }, dir });
    await jj.init({ userName: 'Test', userEmail: 't@example.com' });
  });

  afterEach(() => fs.promises.rm(base, { recursive: true, force: true }));

  // 1.14.1 and 1.15.0 throw STORAGE_VERSION_MISMATCH for any version but 1.
  describe('the version in graph.json', () => {
    const version = async () => JSON.parse(await read('.jj/repo/store/graph.json')).version;

    it('stays 1 while every snapshot is plain text', async () => {
      await jj.write({ path: 'a.txt', data: 'a' });
      await jj.commit({ message: 'first' });
      await jj.undo();
      await jj.redo();
      expect(await version()).toBe(1);
    });

    it.each([
      ['a large file', () => put('x', noise(MB + 1))],
      ['a binary file', () => put('x', Buffer.from([0xff, 0]))],
      ['text that looks like a reference', () => put('x', '\0isomorphic-jj:link:y')],
    ])('is 2 from the first record of %s on', async (name, create) => {
      await jj.write({ path: 'a.txt', data: 'a' });
      await create();
      fault = async (call, file) => {
        // Never a reference in the log while older versions would still read it.
        if (call === 'rename' && file.endsWith('oplog.jsonl')) seen.push(await version());
      };
      const seen = [];
      await jj.remove({ path: 'x' }); // only the operation has the content
      expect(seen).toEqual([2]);
      await reopen();
      await jj.undo();
      await jj.undo();
      await jj.commit({ message: 'text only' });
      expect(await version()).toBe(2);
    });
  });

  describe('a path with a leading slash', () => {
    it('undo() of a second write() returns', async () => {
      await jj.write({ path: '/a.txt', data: '1' });
      await jj.write({ path: '/a.txt', data: '2' });
      await jj.undo();
      expect(await disk()).toEqual({ 'a.txt': '1' });
      await jj.undo();
      expect(await disk()).toEqual({});
      await jj.redo();
      expect(await disk()).toEqual({ 'a.txt': '1' });
    });

    it('undo() and operations.restore() with a commit() in between', async () => {
      await jj.write({ path: '/dir/a.txt', data: '1' });
      const [first] = await jj.operations.list();
      await jj.commit({ message: 'first' });
      await jj.write({ path: '/dir/a.txt', data: '2' });
      await jj.undo();
      expect(await disk()).toEqual({ 'dir/a.txt': '1' });
      await jj.write({ path: '//dir/a.txt', data: '3' });
      await jj.operations.restore({ operation: first.id });
      expect(await disk()).toEqual({ 'dir/a.txt': '1' });
    });

    it('a recorded one is the file without the slash', async () => {
      await jj.write({ path: 'a.txt', data: '1' });
      await jj.write({ path: 'a.txt', data: '2' });
      await jj.write({ path: 'a.txt', data: '3' });
      await editLog((operations) => {
        operations.at(-1).view.fileSnapshot['/a.txt'] = '2';
        operations.at(-2).view.fileSnapshot = { '/a.txt': '1' };
      });
      await reopen();
      await jj.undo();
      expect(await disk()).toEqual({ 'a.txt': '2' });
      await jj.undo();
      expect(await disk()).toEqual({ 'a.txt': '1' });
    });
  });

  it('stops before changing a file when a copy cannot be stored', async () => {
    await jj.write({ path: 'a.txt', data: 'a' });
    const first = current();
    await jj.commit({ message: 'first' });
    await jj.write({ path: 'a.txt', data: 'b' });
    await put('big.dat', noise(MB + 1));
    await jj.snapshot();
    await put('big.dat', noise(MB + 1)); // this content is only on disk
    const before = await disk();
    fault = async (call, file) => {
      if (call === 'writeFile' && file.includes('/store/files/')) throw fullDisk();
    };
    for (const operation of [
      () => jj.write({ path: 'big.dat', data: 'small' }),
      () => jj.remove({ path: 'big.dat' }),
      () => jj.moveFile({ from: 'a.txt', to: 'big.dat' }),
      () => jj.describe({ message: 'x' }),
      () => jj.new({ message: 'x' }),
      () => jj.edit({ changeId: first }),
      () => jj.undo(),
      () => jj.status(),
    ]) {
      await expect(operation()).rejects.toMatchObject({ code: 'STORAGE_WRITE_FAILED' });
      expect(await disk()).toEqual(before);
    }
    fault = undefined;
    await jj.edit({ changeId: first });
    expect(await disk()).toEqual({ 'a.txt': 'a' });
    await jj.undo();
    expect(await disk()).toEqual(before);
  });

  it('names a file over 2 GiB, and what to do with it', async () => {
    await jj.write({ path: 'a.txt', data: 'a' });
    await put('huge.bin', 'x');
    fault = async (call, file, stats) =>
      call === 'lstat' && file.endsWith('huge.bin')
        ? Object.create(stats, { size: { value: 3 * 1024 ** 3 } })
        : undefined;
    await expect(jj.describe({ message: 'x' })).rejects.toThrow(
      /huge\.bin: it is larger than 2 GiB\. Move it out/
    );
    await jj.write({ path: 'a.txt', data: 'b' });
    await jj.undo();
    expect(await disk()).toEqual({ 'a.txt': 'a', 'huge.bin': 'x' });
  });

  describe('files that nothing tracks yet', () => {
    it('remove()', async () => {
      await put('u.txt', 'mine');
      await jj.remove({ path: 'u.txt' });
      expect(await disk()).toEqual({});
      await jj.undo();
      expect(await disk()).toEqual({ 'u.txt': 'mine' });
      await jj.redo();
      expect(await disk()).toEqual({});
    });

    it('write() to a link', async () => {
      await fs.promises.mkdir(at('dir'));
      await put('dir/target.txt', 'mine');
      try {
        await fs.promises.symlink('dir/target.txt', at('link'));
        await fs.promises.symlink('created.txt', at('dangling'));
      } catch {
        return; // Windows without the right to create links
      }
      await jj.write({ path: 'link', data: 'x' });
      expect(await read('dir/target.txt')).toBe('x');
      await jj.undo();
      expect(await read('dir/target.txt')).toBe('mine');
      await jj.write({ path: 'dangling', data: 'x' });
      expect(await read('created.txt')).toBe('x');
      await jj.undo();
      expect(await isThere('created.txt')).toBe(false);
      expect(await isThere('dangling')).toBe(true);
    });

    it('moveFile(), over another one', async () => {
      await put('u.txt', 'mine');
      await put('v.txt', 'theirs');
      await jj.moveFile({ from: 'u.txt', to: 'v.txt' });
      expect(await disk()).toEqual({ 'v.txt': 'mine' });
      await jj.undo();
      expect(await disk()).toEqual({ 'u.txt': 'mine', 'v.txt': 'theirs' });
      await jj.redo();
      expect(await disk()).toEqual({ 'v.txt': 'mine' });
    });

    it('new({ preserveSnapshot: true })', async () => {
      await jj.write({ path: 'a.txt', data: '1' });
      await jj.commit({ message: 'first' });
      await jj.write({ path: 'a.txt', data: '2' });
      await jj.write({ path: 'n.txt', data: 'new' });
      const change = current();
      await jj.new({ preserveSnapshot: true });
      expect((await jj.show({ change })).fileSnapshot).toEqual({ 'a.txt': '1' });
      expect(await disk()).toEqual({ 'a.txt': '1' });
      await jj.undo();
      expect(await disk()).toEqual({ 'a.txt': '2', 'n.txt': 'new' });
    });

    it('merge() records a conflict instead of replacing one', async () => {
      await jj.write({ path: 'a.txt', data: 'a' });
      const root = current();
      await jj.commit({ message: 'base' });
      await jj.write({ path: 'n.txt', data: 'theirs' });
      await jj.write({ path: 'same.txt', data: 'same' });
      await jj.describe({ message: 'side' });
      const side = current();
      await jj.new({ parents: [root] });
      await put('n.txt', 'mine');
      await put('same.txt', 'same');
      const before = await disk();
      const { conflicts } = await jj.merge({ source: side });
      expect(conflicts[0].message).toContain('untracked');
      expect(conflicts.map((conflict) => conflict.path)).toEqual(['n.txt']);
      expect(await read('n.txt')).toBe('mine');
      await jj.conflicts.resolve({ conflictId: conflicts[0].conflictId, resolution: 'theirs' });
      await jj.undo();
      expect(await disk()).toEqual(before);
      await jj.undo();
      expect(await disk()).toEqual(before);
    });

    it('restore() of several paths', async () => {
      await jj.write({ path: 'a.txt', data: 'a' });
      await jj.write({ path: 'b.txt', data: 'b' });
      const first = current();
      await jj.commit({ message: 'first' });
      await jj.remove({ path: 'a.txt' });
      await jj.remove({ path: 'b.txt' });
      await put('a.txt', 'my a');
      await put('b.txt', 'my b');
      await jj.restore({ from: first, paths: ['a.txt', 'b.txt'] });
      expect(await disk()).toEqual({ 'a.txt': 'a', 'b.txt': 'b' });
      await jj.undo();
      expect(await disk()).toEqual({ 'a.txt': 'my a', 'b.txt': 'my b' });
    });
  });

  describe('a checkout that stops halfway', () => {
    /** Two changes with five files each, and edits that no command has seen. */
    const prepare = async () => {
      const names = ['1.txt', '2.txt', '3.txt', '4.txt'];
      for (const name of names) await jj.write({ path: name, data: `old ${name}` });
      await jj.write({ path: 'old.txt', data: 'old' });
      const first = current();
      await jj.commit({ message: 'first' });
      for (const name of names) await jj.write({ path: name, data: `new ${name}` });
      await jj.remove({ path: 'old.txt' });
      await jj.write({ path: 'new.txt', data: 'new' });
      for (const name of names) await put(name, `unsaved ${name}`);
      return first;
    };
    /** Let `allowed` files be written, then fail as on a full disk. */
    const failAfter = (allowed) => {
      let count = 0;
      fault = async (call, file) => {
        const isCheckout = file.includes('checkout.tmp.') || !file.includes('/.jj/');
        if (call !== 'writeFile' || !isCheckout) return;
        if (++count > allowed) {
          await fs.promises.writeFile(file, ''); // what a full disk leaves behind
          throw fullDisk();
        }
      };
    };

    it.each([
      ['edit()', (first) => jj.edit({ changeId: first })],
      ['new()', (first) => jj.new({ parents: [first] })],
      ['undo()', () => jj.undo()],
      [
        'operations.restore()',
        async () => {
          const operations = await jj.operations.list();
          const target = operations.find(({ description }) =>
            description.startsWith('commit change')
          );
          return jj.operations.restore({ operation: target.id });
        },
      ],
    ])('%s: every file is whole, and all of them can be brought back', async (name, run) => {
      const first = await prepare();
      const before = await disk();
      const change = current();
      failAfter(name === 'undo()' ? 0 : 2);
      await expect(run(first)).rejects.toThrow('ENOSPC');
      for (const content of Object.values(await disk())) expect(content).not.toBe('');

      // A new process, once there is space again.
      fault = undefined;
      await reopen();
      await (name === 'undo()' ? jj.redo() : jj.undo());
      expect(await disk()).toEqual(before);
      expect(current()).toBe(change);
    });

    it('redo(), and leftovers are not in the working copy', async () => {
      const first = await prepare();
      await jj.edit({ changeId: first });
      const after = await disk();
      await jj.undo();
      const [undone] = await jj.operations.list();
      await put('1.txt', 'only on disk');
      const before = await disk();
      failAfter(2);
      await expect(jj.redo()).rejects.toThrow('ENOSPC');
      fault = undefined;
      await reopen();
      const interrupted = await disk();
      expect(interrupted).not.toEqual(after);
      await jj.operations.restore({ operation: undone.id });
      expect(await disk()).toEqual(before);
    });

    it('write(), remove(), moveFile(), merge() and restore() record first', async () => {
      const first = await prepare();
      const second = current();
      await jj.new({ parents: [first] });
      const operations = {
        write: () => jj.write({ path: '1.txt', data: 'x' }),
        remove: () => jj.remove({ path: '1.txt' }),
        move: () => jj.moveFile({ from: '1.txt', to: '2.txt' }),
        merge: () => jj.merge({ source: second }),
        restore: () => jj.restore({ from: second }),
      };
      for (const [name, run] of Object.entries(operations)) {
        await put('1.txt', `unsaved before ${name}`);
        const before = await disk();
        let recorded;
        // What a process that ends here would leave.
        const look = async (call, file) => {
          if (call === 'lstat' || recorded !== undefined || file.includes('/.jj/')) return;
          const isSame = JSON.stringify(await disk()) === JSON.stringify(before);
          const log = await read('.jj/repo/op_log/oplog.jsonl');
          recorded = isSame && log.includes(`before ${name}`);
        };
        fault = look;
        await run().catch(() => {});
        fault = undefined;
        expect([name, recorded]).toEqual([name, true]);
        await jj.undo();
        expect(await disk()).toEqual(before);
      }
    });

    it('a file that cannot be replaced is written in place', async () => {
      await jj.write({ path: 'a.txt', data: '1' });
      await jj.write({ path: 'a.txt', data: '2' });
      fault = async (call, file) => {
        if (call === 'rename' && file.endsWith('a.txt')) {
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }
      };
      await jj.undo();
      expect(await disk()).toEqual({ 'a.txt': '1' });
    });
  });

  describe('paths in a snapshot', () => {
    const graphFile = '.jj/repo/store/graph.json';
    let first;
    const addToFirst = async (files) => {
      await jj.write({ path: 'a.txt', data: '1' });
      first = current();
      await jj.commit({ message: 'first' });
      await editJson(graphFile, (graph) => Object.assign(graph.changes[first].fileSnapshot, files));
      await reopen();
    };

    it.each([
      '../outside.txt',
      'dir/../../outside.txt',
      '.git/hooks/post-checkout',
      '.GIT/config',
      '.git./config',
      'dir/.git/config',
      '.jj/repo/x',
      '/../outside.txt',
      '..\\outside.txt',
    ])('%s is not written', async (name) => {
      await addToFirst({ [name]: 'x', 'b.txt': 'b' });
      const { notRestored } = await jj.edit({ changeId: first });
      expect(notRestored).toEqual([name]);
      expect(await disk()).toEqual({ 'a.txt': '1', 'b.txt': 'b' });
      expect(await isThere(name)).toBe(false);
      expect(await fs.promises.readdir(base)).toEqual(['repo']);
      await jj.workspace.add({ path: path.join(base, 'other'), name: 'other', changeId: first });
      expect((await fs.promises.readdir(base)).sort()).toEqual(['other', 'repo']);
    });

    it('names that only look alike are written', async () => {
      const files = { '.gitignore': 'x', '.github/x.yml': 'x', 'a..b': 'x', '...': 'x' };
      await addToFirst(files);
      expect((await jj.edit({ changeId: first })).notRestored).toBeUndefined();
      expect(await disk()).toEqual({ 'a.txt': '1', ...files });
    });

    it('undo() refuses them, and a tracked one is not deleted', async () => {
      await put('../outside.txt', 'mine');
      await jj.write({ path: 'a.txt', data: '1' });
      await jj.write({ path: 'a.txt', data: '2' });
      await editJson('.jj/working_copy/default/state.json', (state) => {
        state.fileStates['../outside.txt'] = { size: 4 };
      });
      await reopen();
      await jj.undo();
      expect(await disk()).toEqual({ 'a.txt': '1' });
      expect(await read('../outside.txt')).toBe('mine');

      await jj.write({ path: 'a.txt', data: '3' });
      await editLog((operations) => {
        operations.at(-1).view.fileSnapshot['../outside.txt'] = 'x';
      });
      await reopen();
      await expect(jj.undo()).rejects.toMatchObject({
        code: 'CANNOT_UNDO',
        details: { files: ['../outside.txt'] },
      });
      expect(await disk()).toEqual({ 'a.txt': '3' });
    });

    it('nothing is written through a link from the same snapshot', async () => {
      const outside = path.join(base, 'outside');
      await fs.promises.mkdir(outside);
      try {
        await fs.promises.symlink(outside, path.join(base, 'probe'));
      } catch {
        return; // Windows without the right to create links
      }
      await addToFirst({ link: `\0isomorphic-jj:link:${outside}`, 'link/x.txt': 'x' });
      await jj.edit({ changeId: first });
      // A change cannot have both (issue #127): the directory is kept.
      expect((await fs.promises.lstat(at('link'))).isDirectory()).toBe(true);
      expect(await read('link/x.txt')).toBe('x');
      expect(await fs.promises.readdir(outside)).toEqual([]);
    });

    it('merge() skips them', async () => {
      await jj.write({ path: 'a.txt', data: '1' });
      const root = current();
      await jj.commit({ message: 'base' });
      await jj.write({ path: 'b.txt', data: 'b' });
      const side = current();
      await jj.new({ parents: [root] });
      await editJson(graphFile, (graph) => {
        graph.changes[side].fileSnapshot['../outside.txt'] = 'x';
      });
      await reopen();
      await jj.merge({ source: side });
      expect(await disk()).toEqual({ 'a.txt': '1', 'b.txt': 'b' });
      expect(await fs.promises.readdir(base)).toEqual(['repo']);
    });

    it('a stored reference has to be a hash', async () => {
      await put('../secret', 'secret');
      const entry = '\0isomorphic-jj:stored:../../../../../../secret:6';
      await addToFirst({ 's.txt': entry });
      await expect(jj.read({ path: 's.txt', changeId: first })).rejects.toMatchObject({
        code: 'CONTENT_NOT_AVAILABLE',
      });
      expect((await jj.edit({ changeId: first })).notRestored).toEqual(['s.txt']);
      expect(await disk()).toEqual({ 'a.txt': '1' });
    });
  });

  describe('a file that 1.15.0 left out, with small content now', () => {
    let first;
    beforeEach(async () => {
      await jj.write({ path: 'big.dat', data: noise(MB + 1) });
      await jj.write({ path: 'a.txt', data: 'a' });
      first = current();
      await jj.commit({ message: 'first' });
      await jj.write({ path: 'big.dat', data: 'small' });
      // No format field, and no entry for a file over 1 MB.
      const old = (snapshot) => {
        if (snapshot?.['big.dat']?.startsWith('\0')) delete snapshot['big.dat'];
      };
      await editJson('.jj/repo/store/graph.json', (graph) => {
        delete graph.snapshotFormat;
        graph.version = 1;
        for (const change of Object.values(graph.changes)) old(change.fileSnapshot);
      });
      await editLog((operations) => {
        for (const operation of operations) {
          delete operation.snapshotFormat;
          delete operation.stateBefore;
          old(operation.view.fileSnapshot);
          for (const change of Object.values(operation.changeSnapshot || {})) {
            old(change.fileSnapshot);
          }
        }
      });
      await reopen();
    });

    it('undo() refuses to delete it', async () => {
      await expect(jj.undo()).rejects.toMatchObject({
        code: 'CANNOT_UNDO',
        details: { files: ['big.dat'] },
      });
      expect(await disk()).toEqual({ 'a.txt': 'a', 'big.dat': 'small' });
    });

    it('edit() leaves it and reports it', async () => {
      expect((await jj.edit({ changeId: first })).notRestored).toEqual(['big.dat']);
      expect(await disk()).toEqual({ 'a.txt': 'a', 'big.dat': 'small' });
    });

    it('edit() does so when the old change has no other file', async () => {
      await editJson('.jj/repo/store/graph.json', (graph) => {
        graph.changes[first].fileSnapshot = {};
      });
      await reopen();
      expect((await jj.edit({ changeId: first })).notRestored).toEqual(['big.dat']);
    });

    it('a small file that was new then is still deleted', async () => {
      await fs.promises.rm(at('big.dat'));
      await editLog((operations) => {
        const last = operations.at(-1);
        operations.push({
          ...structuredClone(last),
          id: 'f'.repeat(last.id.length),
          parents: [last.id],
          description: 'write c.txt',
        });
      });
      await put('c.txt', 'c');
      await reopen();
      await jj.workingCopy.trackFile('c.txt', { size: 1 });
      await jj.undo();
      expect(await disk()).toEqual({ 'a.txt': 'a' });
    });
  });

  describe('file names', () => {
    const onWindows = process.platform === 'win32';
    const names = ['a:b.txt', 'c:', 'x:1/f', 'git~2', '.gitx/f', '...'];

    (onWindows ? it.skip : it).each(names)('%s is an ordinary one', async (name) => {
      await jj.write({ path: name, data: 'one' });
      await jj.commit({ message: 'first' });
      const { fileSnapshot } = await jj.graph.getChange((await jj.status()).workingCopy.parents[0]);
      expect(fileSnapshot).toEqual({ [name]: 'one' });

      await jj.write({ path: name, data: 'two' });
      await jj.undo();
      expect(await read(name)).toBe('one');
      await jj.redo();
      expect(await read(name)).toBe('two');
      await jj.remove({ path: name });
      expect(await isThere(name)).toBe(false);
      await jj.undo();
      expect(await disk()).toEqual({ [name]: 'two' });
    });

    it('one with a colon is refused on Windows', () => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
      try {
        for (const name of ['C:/x', 'C:x', 'a:b', 'd/a:b']) {
          expect(() => validatePath(name)).toThrow(
            expect.objectContaining({ code: 'INVALID_PATH' })
          );
        }
        expect(validatePath('a/b.txt')).toBe('a/b.txt');
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
    });

    it.each(['git~1', 'GIT~1/config', '.git./x', '.git/x', '.jj /x', '.Git\u200c/x'])(
      '%j is refused before anything changes',
      async (name) => {
        const refused = { code: 'INVALID_PATH' };
        await jj.write({ path: 'a.txt', data: 'a' });
        const operations = (await jj.oplog.list()).length;
        await expect(jj.write({ path: name, data: 'x' })).rejects.toMatchObject(refused);
        await expect(jj.writeStream({ path: name })).rejects.toMatchObject(refused);
        await expect(jj.moveFile({ from: 'a.txt', to: name })).rejects.toMatchObject(refused);
        await expect(jj.moveFile({ from: name, to: 'b.txt' })).rejects.toMatchObject(refused);
        await expect(jj.remove({ path: name })).rejects.toMatchObject(refused);
        expect(await disk()).toEqual({ 'a.txt': 'a' });
        expect((await jj.oplog.list()).length).toBe(operations);
      }
    );

    it('a file that cannot be recorded is reported, once, and in status()', async () => {
      const warnings = [];
      const { warn } = console;
      console.warn = (text) => warnings.push(text);
      try {
        await put('git~1', 'x');
        await put('a.txt', 'a');
        await jj.describe({ message: 'first' });
        expect(warnings).toEqual([expect.stringContaining('git~1')]);
        expect(await jj.status()).toMatchObject({ notRecorded: ['git~1'] });
        await jj.undo();
        expect(await read('git~1')).toBe('x');
        await fs.promises.rm(at('git~1'));
        expect(await jj.status()).toMatchObject({ notRecorded: [] });
        expect(warnings).toHaveLength(1);
      } finally {
        console.warn = warn;
      }
    });
  });
});
