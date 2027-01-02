/**
 * Issue #77 — undo() deleted files over 1 MB and rewrote binary files as text.
 *
 * Real files on a real filesystem; every check compares exact bytes.
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import git from 'isomorphic-git';
import { createJJ } from '../../src/index.js';

const MB = 1024 * 1024;
const noise = (size) => crypto.randomBytes(size);
const text = (size) => Buffer.from('0123456789abcde\n'.repeat(Math.ceil(size / 16)).slice(0, size));

/** Every kind of content that has to survive: name -> bytes. */
const contents = () => ({
  'text.txt': Buffer.from('plain\n'),
  'empty.txt': Buffer.alloc(0),
  'crlf.txt': Buffer.from('a\r\nb\r\n'),
  'bom.txt': Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a]),
  'nul.txt': Buffer.from('a\0b'),
  'replacement.txt': Buffer.from('legitimate \ufffd character\n'),
  'invalid.txt': Buffer.from([0x61, 0xff, 0xfe, 0xc3, 0x0a]),
  'dir/binary.dat': noise(5000),
  constructor: noise(20), // also the name of a property every object has
  'text-below.txt': text(MB - 1),
  'text-at.txt': text(MB),
  'text-over.txt': text(MB + 1),
  'binary-over.dat': noise(MB + 1),
  'dir/big.dat': noise(2 * MB),
});

describe('issue #77 — file contents survive every operation', () => {
  let base;
  let dir;
  let jj;

  const at = (name) => path.join(dir, name);
  const put = async (name, bytes) => {
    await fs.promises.mkdir(path.dirname(at(name)), { recursive: true });
    await fs.promises.writeFile(at(name), bytes);
  };
  const current = async () => (await jj.status()).workingCopy.changeId;

  /** path -> size and hash, so that a failure prints something readable. */
  const digest = (bytes) =>
    `${bytes.length} ${crypto.createHash('sha256').update(bytes).digest('hex')}`;
  const digests = (files) =>
    Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, digest(bytes)]));
  const disk = async (root = dir, prefix = '') => {
    const found = {};
    for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
      if (['.git', '.jj'].includes(entry.name)) continue;
      const full = path.join(root, entry.name);
      if (entry.isDirectory()) Object.assign(found, await disk(full, `${prefix}${entry.name}/`));
      else if (entry.isSymbolicLink())
        found[prefix + entry.name] = `-> ${await fs.promises.readlink(full)}`;
      else found[prefix + entry.name] = digest(await fs.promises.readFile(full));
    }
    return found;
  };

  beforeEach(async () => {
    base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jj-contents-'));
    dir = path.join(base, 'repo');
    await fs.promises.mkdir(dir);
    jj = await createJJ({ fs, dir, git });
    await jj.git.init({ userName: 'Test', userEmail: 't@example.com' });
    await fs.promises.rm(at('.gitignore'), { force: true });
  });

  afterEach(() => fs.promises.rm(base, { recursive: true, force: true }));

  describe('with one file of every kind', () => {
    let files;
    let first;

    beforeEach(async () => {
      files = contents();
      for (const [name, bytes] of Object.entries(files)) await put(name, bytes);
      await jj.describe({ message: 'first' });
      first = await current();
    });

    it('undo() of an unrelated write leaves every file alone', async () => {
      await jj.write({ path: 'other.txt', data: 'x' });
      await jj.undo();
      expect(await disk()).toEqual(digests(files));
    });

    it('undo(), redo() and operations.restore() bring back changed files', async () => {
      const [head] = await jj.operations.list();
      // Of each way to hold a file, one: every step below runs once per file.
      const names = ['text-at.txt', 'text-over.txt', 'dir/big.dat', 'invalid.txt', 'empty.txt'];
      const changed = Object.fromEntries(
        names.map((name) => [name, Buffer.concat([files[name], noise(3)])])
      );
      const before = await disk();
      for (const [name, bytes] of Object.entries(changed)) {
        await jj.write({ path: name, data: bytes });
      }
      const after = await disk();
      expect(after).toEqual(digests({ ...files, ...changed }));

      for (const _ of names) await jj.undo();
      expect(await disk()).toEqual(before);
      for (const _ of names) await jj.redo();
      expect(await disk()).toEqual(after);
      await jj.operations.restore({ operation: head.id });
      expect(await disk()).toEqual(before);
      await jj.undo();
      expect(await disk()).toEqual(after);
    });

    it('undo() and redo() of remove() and moveFile()', async () => {
      const before = await disk();
      for (const name of Object.keys(files)) await jj.remove({ path: name });
      expect(await disk()).toEqual({});
      for (const _ of Object.keys(files)) await jj.undo();
      expect(await disk()).toEqual(before);

      await jj.moveFile({ from: 'dir/big.dat', to: 'moved.dat' });
      await jj.moveFile({ from: 'invalid.txt', to: 'moved.txt' });
      const moved = await disk();
      await jj.undo();
      await jj.undo();
      expect(await disk()).toEqual(before);
      await jj.redo();
      await jj.redo();
      expect(await disk()).toEqual(moved);
    }, 120000);

    it('new() and edit() between changes', async () => {
      const before = await disk();
      await jj.new({ message: 'second' });
      expect(await disk()).toEqual(before);
      const second = await current();
      for (const name of Object.keys(files)) await fs.promises.rm(at(name));
      await put('only.dat', noise(3 * MB));
      const after = await disk();

      await jj.snapshot();
      await jj.edit({ changeId: first });
      expect(await disk()).toEqual(before);
      await jj.edit({ changeId: second });
      expect(await disk()).toEqual(after);
      await jj.new({ message: 'third', parents: [first] });
      expect(await disk()).toEqual(before);
      await jj.undo();
      expect(await disk()).toEqual(after);
    });

    it('describe(), amend, commit(), snapshot(), status() and a new instance', async () => {
      const before = await disk();
      await jj.describe({ message: 'again' });
      await jj.commit({ message: 'committed' });
      await jj.snapshot();
      jj = await createJJ({ fs, dir, git });
      const status = await jj.status();
      expect([status.added, status.modified, status.removed]).toEqual([[], [], []]);
      expect(await disk()).toEqual(before);
      await jj.edit({ changeId: first });
      expect(await disk()).toEqual(before);
    });

    it('squash() and abandon()', async () => {
      await jj.new({ message: 'second' });
      const second = await current();
      await put('invalid.txt', noise(100));
      await put('dir/big.dat', noise(2 * MB));
      const after = await disk();
      await jj.describe({ message: 'second' });
      await jj.squash({ source: second, dest: first });
      expect(await disk()).toEqual(after);
      await jj.edit({ changeId: first });
      expect(await disk()).toEqual(after);
      await jj.new({ message: 'third' });
      await jj.abandon({ changeId: await current() });
      expect(await disk()).toEqual(after);
    });

    it('rebase() keeps what each side changed', async () => {
      await jj.new({ message: 'left' });
      const left = await current();
      const mine = noise(2 * MB);
      await put('dir/big.dat', mine);
      await jj.describe({ message: 'left' });
      await jj.new({ message: 'right', parents: [first] });
      const right = await current();
      const theirs = noise(200);
      await put('invalid.txt', theirs);
      await jj.describe({ message: 'right' });

      await jj.rebase({ changeId: right, newParent: left });
      const expected = digests({ ...files, 'dir/big.dat': mine, 'invalid.txt': theirs });
      expect(await disk()).toEqual(expected);
      expect(await jj.conflicts.list()).toEqual([]);
    });

    it('rebase() with a binary conflict keeps the file and records the conflict', async () => {
      await jj.new({ message: 'left' });
      const left = await current();
      await put('invalid.txt', noise(50));
      await jj.describe({ message: 'left' });
      await jj.new({ message: 'right', parents: [first] });
      const right = await current();
      const mine = noise(60);
      await put('invalid.txt', mine);
      await jj.describe({ message: 'right' });

      await jj.rebase({ changeId: right, newParent: left });
      expect((await jj.conflicts.list()).map((c) => c.path)).toEqual(['invalid.txt']);
      expect(await fs.promises.readFile(at('invalid.txt'))).toEqual(mine);
    });

    it('merge() takes the other side byte for byte, and undo() reverts it', async () => {
      await jj.new({ message: 'side' });
      const side = await current();
      const big = noise(3 * MB);
      const small = noise(300);
      await put('dir/big.dat', big);
      await put('invalid.txt', small);
      await put('added.dat', small);
      await jj.describe({ message: 'side' });
      await jj.new({ message: 'main', parents: [first] });
      const before = await disk();
      expect(before).toEqual(digests(files));

      await jj.merge({ source: side });
      expect(await jj.conflicts.list()).toEqual([]);
      expect(await disk()).toEqual(
        digests({ ...files, 'dir/big.dat': big, 'invalid.txt': small, 'added.dat': small })
      );
      await jj.undo();
      expect(await disk()).toEqual(before);
    });

    it('conflicts resolve to the exact bytes of a side', async () => {
      const theirs = { 'dir/big.dat': noise(3 * MB), 'invalid.txt': noise(300) };
      const ours = { 'dir/big.dat': noise(2 * MB), 'invalid.txt': noise(200) };
      await jj.new({ message: 'side' });
      const side = await current();
      for (const [name, bytes] of Object.entries(theirs)) await put(name, bytes);
      await jj.describe({ message: 'side' });
      await jj.new({ message: 'main', parents: [first] });
      for (const [name, bytes] of Object.entries(ours)) await put(name, bytes);
      await jj.describe({ message: 'main' });
      const before = await disk();

      await jj.merge({ source: side });
      const conflicts = await jj.conflicts.list();
      expect(conflicts.map((c) => c.path).sort()).toEqual(['dir/big.dat', 'invalid.txt']);
      expect(await disk()).toEqual(before);
      for (const { conflictId } of conflicts) {
        expect(await jj.conflicts.markers({ conflictId })).toContain('<<<<<<< ours');
        await expect(jj.conflicts.resolve({ conflictId, strategy: 'union' })).rejects.toThrow(
          /not text/
        );
      }
      await jj.conflicts.resolve({ conflictId: conflicts[0].conflictId, strategy: 'theirs' });
      await jj.conflicts.resolveAll({ strategy: 'theirs' });
      expect(await disk()).toEqual(digests({ ...files, ...theirs }));
      await jj.undo();
      await jj.undo();
      expect(await disk()).toEqual(before);
    });

    it('a merge driver gets the content, and its bytes are written', async () => {
      await jj.new({ message: 'side' });
      const side = await current();
      const theirs = noise(300);
      await put('invalid.txt', theirs);
      await jj.describe({ message: 'side' });
      await jj.new({ message: 'main', parents: [first] });
      const seen = [];
      await jj.merge({
        source: side,
        drivers: {
          'invalid.txt': {
            accepts: { text: true, binary: true },
            driver: async ({ content }) => {
              seen.push(content.ours, content.theirs);
              return { content: content.theirs, hasConflict: false };
            },
          },
        },
      });
      expect(seen.map((bytes) => Buffer.from(bytes))).toEqual([files['invalid.txt'], theirs]);
      expect(await fs.promises.readFile(at('invalid.txt'))).toEqual(theirs);
    });

    it('restore() of paths, backout() and duplicate()', async () => {
      await jj.new({ message: 'second' });
      const second = await current();
      for (const name of Object.keys(files)) await put(name, noise(10));
      await jj.describe({ message: 'second' });
      await jj.restore({ from: first, paths: ['dir/big.dat', 'invalid.txt', 'empty.txt'] });
      const now = await disk();
      for (const name of ['dir/big.dat', 'invalid.txt', 'empty.txt']) {
        expect(now[name]).toBe(digest(files[name]));
      }
      const { changeId } = await jj.revert({ revision: second });
      await jj.edit({ changeId });
      expect(await disk()).toEqual(digests(files));
      const { duplicated } = await jj.duplicate({ changeId: first });
      await jj.edit({ changeId: duplicated[0].duplicate });
      expect(await disk()).toEqual(digests(files));
    });

    it('absorb() folds files into the change that wrote them', async () => {
      await jj.new({ message: 'second' });
      const changed = {
        'dir/big.dat': noise(2 * MB),
        'invalid.txt': noise(40),
        'text-over.txt': text(MB + 200),
        'text.txt': Buffer.from('other\n'),
      };
      for (const [name, bytes] of Object.entries(changed)) await put(name, bytes);
      await jj.absorb();
      const expected = digests({ ...files, ...changed });
      expect(await disk()).toEqual(expected);
      await jj.edit({ changeId: first });
      expect(await disk()).toEqual(expected);
    });

    it('an edited ancestor passes its files on to its descendants', async () => {
      await jj.new({ message: 'second' });
      const second = await current();
      const mine = noise(70);
      await put('dir/binary.dat', mine);
      await fs.promises.rm(at('nul.txt'));
      await jj.describe({ message: 'second' });
      await jj.edit({ changeId: first });
      const theirs = noise(2 * MB);
      await put('dir/big.dat', theirs);
      await put('dir/binary.dat', noise(90));
      await jj.describe({ message: 'first' });
      await jj.edit({ changeId: second });
      const expected = { ...files, 'dir/binary.dat': mine, 'dir/big.dat': theirs };
      delete expected['nul.txt'];
      expect(await disk()).toEqual(digests(expected));
    });

    it('workspace.add() checks out the exact bytes, and an untouched one can go', async () => {
      const where = path.join(base, 'ws');
      const workspace = await jj.workspace.add({ path: where, name: 'ws' });
      expect(await disk(where)).toEqual(digests(files));
      await jj.workspace.remove({ id: workspace.id });
      expect(fs.existsSync(where)).toBe(false);
    });

    it('read(), file.show(), file.search() and diff() see the content', async () => {
      for (const [name, bytes] of Object.entries(files)) {
        const args = { path: name, changeId: first };
        expect(digest(await jj.read({ ...args, encoding: 'binary' }))).toBe(digest(bytes));
        expect(digest(Buffer.from(await jj.file.show(args)))).toBe(
          digest(Buffer.from(bytes.toString('utf8')))
        );
      }
      expect(await jj.file.search({ pattern: '^0123456789abcde$', nameOnly: true })).toContain(
        'text-over.txt'
      );
      await jj.new({ message: 'second' });
      await put('text-over.txt', Buffer.concat([files['text-over.txt'], Buffer.from('end\n')]));
      await put('invalid.txt', noise(9));
      const { files: diffs } = await jj.diff();
      expect(diffs.map((d) => [d.path, d.status, Boolean(d.binary)]).sort()).toEqual([
        ['invalid.txt', 'modified', true],
        ['text-over.txt', 'modified', false],
      ]);
      expect(diffs.find((d) => d.path === 'text-over.txt').toContent.endsWith('end\n')).toBe(true);
    });

    it('Git commits, exports and pushes hold the exact bytes', async () => {
      await jj.bookmark.set({ name: 'main', changeId: first });
      await jj.git.export();
      const oid = await git.resolveRef({ fs, dir, ref: 'refs/heads/main' });
      const found = {};
      for (const name of await git.listFiles({ fs, dir, ref: oid })) {
        const { blob } = await git.readBlob({ fs, dir, oid, filepath: name });
        found[name] = digest(blob);
      }
      delete found['.gitignore']; // written by git.init(), deleted above
      expect(found).toEqual(digests(files));
    });

    it('does not put the content of large or binary files into the logs', async () => {
      await jj.write({ path: 'other.txt', data: 'x' });
      const log = await fs.promises.readFile(at('.jj/repo/op_log/oplog.jsonl'), 'utf8');
      const graph = await fs.promises.readFile(at('.jj/repo/store/graph.json'), 'utf8');
      const operations = log.trim().split('\n').length;
      expect(log.length).toBeLessThan(operations * 4 * 2.2 * MB);
      expect(graph.length).toBeLessThan(4 * 2.2 * MB);
    });
  });

  it('a 20 MB file, text and binary', async () => {
    const files = { 'text.log': text(20 * MB), 'dir/binary.dat': noise(20 * MB) };
    for (const [name, bytes] of Object.entries(files)) await put(name, bytes);
    await jj.describe({ message: 'first' });
    const first = await current();
    await jj.write({ path: 'other.txt', data: 'x' });
    await jj.undo();
    expect(await disk()).toEqual(digests(files));
    await jj.remove({ path: 'text.log' });
    await jj.remove({ path: 'dir/binary.dat' });
    await jj.undo();
    await jj.undo();
    expect(await disk()).toEqual(digests(files));
    await jj.new({ message: 'second' });
    for (const name of Object.keys(files)) await fs.promises.rm(at(name));
    await jj.edit({ changeId: first });
    expect(await disk()).toEqual(digests(files));
  });

  it('keeps every file when the tracked text is over 10 MB in total', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 14 }, (_, i) => [`f${i}.txt`, Buffer.from(String(i % 10).repeat(MB))])
    );
    for (const [name, bytes] of Object.entries(files)) await put(name, bytes);
    await jj.describe({ message: 'first' });
    const first = await current();
    await jj.write({ path: 'other.txt', data: 'x' });
    await jj.undo();
    expect(await disk()).toEqual(digests(files));
    await jj.new({ message: 'second' });
    expect((await jj.diff()).files).toEqual([]);
    await jj.write({ path: 'a-first.txt', data: 'y'.repeat(MB) });
    expect((await jj.diff()).files.map((d) => d.path)).toEqual(['a-first.txt']);
    await jj.edit({ changeId: first });
    expect(await disk()).toEqual(digests(files));
  });

  it('a file whose content looks like a stored reference is still just a file', async () => {
    await put('big.dat', noise(MB + 5));
    await jj.describe({ message: 'first' });
    const { workingCopy } = await jj.status();
    const tricky = Buffer.from(workingCopy.fileSnapshot['big.dat']);
    await put('tricky.txt', tricky);
    await jj.describe({ message: 'first' });
    await jj.remove({ path: 'tricky.txt' });
    await jj.undo();
    expect(await fs.promises.readFile(at('tricky.txt'))).toEqual(tricky);
  });

  const posix = process.platform === 'win32' ? it.skip : it;

  posix('brings back the executable bit and symbolic links', async () => {
    await put('run.sh', '#!/bin/sh\n');
    await fs.promises.chmod(at('run.sh'), 0o755);
    await put('target.txt', 'target\n');
    await fs.promises.symlink('target.txt', at('link'));
    await jj.describe({ message: 'first' });
    const first = await current();
    const before = await disk();
    const executable = async () => ((await fs.promises.stat(at('run.sh'))).mode & 0o111) !== 0;

    await jj.remove({ path: 'link' });
    await jj.remove({ path: 'run.sh' });
    await jj.undo();
    await jj.undo();
    expect(await disk()).toEqual(before);
    expect(await executable()).toBe(true);

    await jj.new({ message: 'second' });
    const second = await current();
    await fs.promises.rm(at('run.sh'));
    await fs.promises.rm(at('link'));
    await put('link', 'a file now\n');
    await jj.edit({ changeId: first });
    expect(await disk()).toEqual(before);
    expect(await executable()).toBe(true);
    await jj.edit({ changeId: second });
    expect(await fs.promises.readFile(at('link'), 'utf8')).toBe('a file now\n');
    expect(await fs.promises.readFile(at('target.txt'), 'utf8')).toBe('target\n');
  });

  posix('never deletes or changes files behind a linked directory', async () => {
    await jj.write({ path: 'a.txt', data: 'a' });
    const first = await current();
    const outside = path.join(base, 'outside');
    await fs.promises.mkdir(outside);
    await fs.promises.writeFile(path.join(outside, 'precious.txt'), 'precious');
    await jj.new({ message: 'second' });
    await fs.promises.symlink(outside, at('linked'));
    await jj.describe({ message: 'second' });
    await jj.edit({ changeId: first });
    expect(await fs.promises.readFile(path.join(outside, 'precious.txt'), 'utf8')).toBe('precious');
  });

  it('a file renamed to the same name in other case', async () => {
    await put('Name.txt', 'one');
    await put('Other.txt', 'one');
    await jj.describe({ message: 'first' });
    const first = await current();
    const before = await disk();
    await jj.new({ message: 'second' });
    const second = await current();
    await fs.promises.rename(at('Name.txt'), at('name.txt'));
    await fs.promises.rename(at('Other.txt'), at('other.txt'));
    await put('other.txt', 'two');
    await jj.snapshot();
    const after = await disk();
    await jj.edit({ changeId: first });
    expect(await disk()).toEqual(before);
    await jj.edit({ changeId: second });
    expect(await disk()).toEqual(after);
  });

  const unprivileged = process.platform === 'win32' || process.getuid?.() === 0 ? it.skip : it;

  unprivileged('leaves a file alone that it could not read, and says so', async () => {
    await jj.write({ path: 'a.txt', data: 'a' });
    await jj.write({ path: 'locked.txt', data: 'locked' });
    await fs.promises.chmod(at('locked.txt'), 0);
    await jj.write({ path: 'a.txt', data: 'b' });
    await jj.undo();
    expect(await fs.promises.readFile(at('a.txt'), 'utf8')).toBe('a');
    await expect(jj.undo()).rejects.toMatchObject({ code: 'CANNOT_UNDO' });
    await fs.promises.chmod(at('locked.txt'), 0o644);
    expect(await fs.promises.readFile(at('locked.txt'), 'utf8')).toBe('locked');
  });

  it('undo() throws and changes nothing when a stored file is gone or damaged', async () => {
    await jj.write({ path: 'big.dat', data: noise(2 * MB) });
    await jj.write({ path: 'big.dat', data: noise(2 * MB) });
    await jj.write({ path: 'a.txt', data: 'a' });
    const store = at('.jj/repo/store/files');
    for (const name of await fs.promises.readdir(store, { recursive: true })) {
      const full = path.join(store, name);
      if ((await fs.promises.stat(full)).isFile()) await fs.promises.writeFile(full, 'damaged');
    }
    const before = await disk();
    await jj.undo(); // big.dat is the same before and after
    delete before['a.txt'];
    expect(await disk()).toEqual(before);
    const count = (await jj.operations.list()).length;
    await expect(jj.undo()).rejects.toMatchObject({
      code: 'CANNOT_UNDO',
      details: { files: ['big.dat'] },
    });
    expect(await disk()).toEqual(before);
    expect((await jj.operations.list()).length).toBe(count);
  });

  it('records an untracked file before writing over it', async () => {
    await jj.write({ path: 'x.txt', data: 'first' });
    const first = await current();
    await jj.remove({ path: 'x.txt' });
    const mine = noise(100);
    await put('x.txt', mine); // not through jj, and no command since
    await jj.undo();
    expect(await fs.promises.readFile(at('x.txt'), 'utf8')).toBe('first');
    await jj.redo();
    expect(await fs.promises.readFile(at('x.txt'))).toEqual(mine);

    await jj.remove({ path: 'x.txt' });
    await jj.new({ message: 'second', parents: [first] });
    await put('y.txt', mine);
    await jj.write({ path: 'y.txt', data: 'over it' });
    await jj.undo();
    expect(await fs.promises.readFile(at('y.txt'))).toEqual(mine);
  });

  describe('with a repository written by 1.15.0 or earlier', () => {
    // What those versions wrote: no format field anywhere, no entry for a file
    // over 1 MB, and binary files decoded as UTF-8.
    const age = async () => {
      const old = (snapshot) => {
        for (const [name, entry] of Object.entries(snapshot || {})) {
          if (name.startsWith('big')) delete snapshot[name];
          else if (entry.startsWith('\0')) snapshot[name] = binary.toString('utf8');
        }
      };
      const change = (record) => {
        old(record.fileSnapshot);
        delete record.legacySnapshot;
      };
      const graphFile = at('.jj/repo/store/graph.json');
      const graph = JSON.parse(await fs.promises.readFile(graphFile, 'utf8'));
      delete graph.snapshotFormat;
      graph.version = 1;
      Object.values(graph.changes).forEach(change);
      await fs.promises.writeFile(graphFile, JSON.stringify(graph));
      const logFile = at('.jj/repo/op_log/oplog.jsonl');
      const lines = (await fs.promises.readFile(logFile, 'utf8')).trim().split('\n');
      const aged = lines.map((line) => {
        const op = JSON.parse(line);
        delete op.snapshotFormat;
        delete op.stateBefore;
        old(op.view.fileSnapshot);
        Object.values(op.changeSnapshot || {}).forEach(change);
        return JSON.stringify(op);
      });
      await fs.promises.writeFile(logFile, `${aged.join('\n')}\n`);
      await fs.promises.rm(at('.jj/repo/store/files'), { recursive: true, force: true });
      jj = await createJJ({ fs, dir, git });
    };
    const binary = Buffer.from([0x61, 0xff, 0xfe, 0x00, 0xc3]);
    const big = noise(MB + 1);
    let first;

    beforeEach(async () => {
      await put('big.dat', big);
      await put('small.dat', binary);
      await put('a.txt', 'a');
      await jj.describe({ message: 'first' });
      first = await current();
    });

    it('undo() refuses instead of deleting a file the log does not hold', async () => {
      await jj.write({ path: 'a.txt', data: 'b' });
      await age();
      const before = await disk();
      await expect(jj.undo()).rejects.toMatchObject({
        code: 'CANNOT_UNDO',
        details: { files: ['big.dat'] },
      });
      const [, target] = await jj.operations.list();
      await expect(jj.operations.restore({ operation: target.id })).rejects.toMatchObject({
        code: 'CANNOT_UNDO',
      });
      expect(await disk()).toEqual(before);

      // Out of the way, the undo can go ahead.
      await fs.promises.rename(at('big.dat'), path.join(base, 'big.dat'));
      await jj.undo();
      expect(await fs.promises.readFile(at('a.txt'), 'utf8')).toBe('a');
      expect(await fs.promises.readFile(at('small.dat'))).toEqual(binary);
    });

    it('undo() refuses instead of writing a damaged copy of a binary file', async () => {
      await fs.promises.rm(at('big.dat'));
      await jj.describe({ message: 'first' });
      await jj.write({ path: 'small.dat', data: noise(20) });
      await age();
      const before = await disk();
      await expect(jj.undo()).rejects.toMatchObject({
        code: 'CANNOT_UNDO',
        details: { files: ['small.dat'] },
      });
      expect(await disk()).toEqual(before);
    });

    it('edit() leaves files the old change does not hold, and reports them', async () => {
      await jj.new({ message: 'second' });
      await jj.write({ path: 'a.txt', data: 'b' });
      await jj.describe({ message: 'second' });
      await age();
      const result = await jj.edit({ changeId: first });
      expect(result.notRestored).toEqual(['big.dat']);
      expect(await disk()).toEqual(
        digests({ 'a.txt': Buffer.from('a'), 'big.dat': big, 'small.dat': binary })
      );
    });
  });
});
