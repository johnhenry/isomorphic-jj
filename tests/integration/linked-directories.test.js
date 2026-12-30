/**
 * A symbolic link is recorded as a link, also when it leads to a directory. The
 * files behind it are not part of the repository: they are not recorded, and no
 * operation writes, moves or deletes them.
 */

import fs from 'fs';
import http from 'isomorphic-git/http/node';
import git from 'isomorphic-git';
import os from 'os';
import path from 'path';
import { createJJ } from '../../src/index.js';
import { linkTarget } from '../../src/core/file-contents.js';

describe('symbolic links to directories', () => {
  let base;
  let dir;
  let outside;
  let jj;

  const at = (name) => path.join(dir, name);
  const put = async (name, data) => {
    await fs.promises.mkdir(path.dirname(at(name)), { recursive: true });
    await fs.promises.writeFile(at(name), data);
  };
  const link = (target, name, type = 'dir') => fs.promises.symlink(target, at(name), type);
  // Windows has `\\` in it on disk. What is recorded has `/`, as in Git.
  const slashed = (target) => (path.sep === '/' ? target : target.replaceAll('\\', '/'));
  const read = (name) => fs.promises.readFile(at(name), 'utf8');
  const targetOf = (name) => fs.promises.readlink(at(name)).then(slashed, () => null);
  const current = () => jj.workingCopy.getCurrentChangeId();
  /** The files of the working-copy change, links as { link: target }. */
  const recorded = async (id = current()) => {
    const { fileSnapshot } = await jj.graph.getChange(id);
    return Object.fromEntries(
      Object.entries(fileSnapshot).map(([name, entry]) => {
        const target = linkTarget(entry);
        return [name, target === null ? entry : { link: target }];
      })
    );
  };
  const open = async (options = {}) => {
    jj = await createJJ({ fs, dir, ...options });
    return jj;
  };
  const outsideFiles = async () => {
    const found = {};
    for (const name of await fs.promises.readdir(outside)) {
      found[name] = await fs.promises.readFile(path.join(outside, name), 'utf8');
    }
    return found;
  };

  beforeEach(async () => {
    base = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'jj-links-'));
    dir = path.join(base, 'repo');
    outside = path.join(base, 'outside');
    await fs.promises.mkdir(dir);
    await fs.promises.mkdir(outside);
    await fs.promises.writeFile(path.join(outside, 'o.txt'), 'not in the repository');
    await open();
    await jj.init({ userName: 'T', userEmail: 't@example.com' });
  });

  afterEach(async () => {
    expect(await outsideFiles()).toEqual({ 'o.txt': 'not in the repository' });
    await fs.promises.rm(base, { recursive: true, force: true });
  });

  describe('are recorded as links', () => {
    it.each([
      ['a directory outside, relative', () => '../outside'],
      ['a directory outside, absolute', () => outside],
      ['a directory inside', () => 'real'],
      ['its own parent', () => '.'],
      ['itself', () => 'linked'],
      ['nothing', () => 'nowhere/at/all'],
    ])('%s', async (_, target) => {
      await put('real/r.txt', 'r');
      await link(target(), 'linked');
      await jj.snapshot();
      expect(await recorded()).toEqual({ 'real/r.txt': 'r', linked: { link: slashed(target()) } });
      const { files } = await jj.status().then((s) => ({ files: JSON.stringify(s) }));
      expect(files).not.toContain('o.txt');
      expect(files).not.toContain('linked/');
    });

    it('chains, loops and links below directories', async () => {
      await link('b', 'a');
      await link('c', 'b');
      await link('../outside', 'c');
      await link('y', 'x');
      await link('x', 'y');
      await put('deep/er/f.txt', 'f');
      await link('../..', 'deep/er/up');
      await jj.snapshot();
      expect(await recorded()).toEqual({
        a: { link: 'b' },
        b: { link: 'c' },
        c: { link: '../outside' },
        x: { link: 'y' },
        y: { link: 'x' },
        'deep/er/f.txt': 'f',
        'deep/er/up': { link: '../..' },
      });
    });

    it('does not report anything as changed the second time', async () => {
      await link('../outside', 'linked');
      await jj.snapshot();
      const operations = (await jj.oplog.list()).length;
      await fs.promises.utimes(outside, new Date(1), new Date(1));
      await jj.status();
      expect((await jj.oplog.list()).length).toBe(operations);
      expect(await jj.workingCopy.getModifiedFiles()).toEqual([]);
    });

    it('sees a link that leads elsewhere now', async () => {
      await link('../outside', 'linked');
      await jj.snapshot();
      await fs.promises.unlink(at('linked'));
      await link('real', 'linked');
      await jj.snapshot();
      expect(await recorded()).toEqual({ linked: { link: 'real' } });
    });

    it('leaves out a nested .git, linked or not', async () => {
      await put('sub/f.txt', 'f'); // tracked before there is a repository around it
      await link('../outside', 'sub/deeper');
      await jj.snapshot();
      await put('sub/.git/config', 'x');
      await fs.promises.mkdir(at('other'));
      await link('../../outside', 'other/.git');
      await jj.snapshot();
      expect(await recorded()).toEqual({ 'sub/f.txt': 'f', 'sub/deeper': { link: '../outside' } });
    });
  });

  describe('in Git', () => {
    const tree = async (gitdir, ref) => {
      const found = {};
      await git.walk({
        fs,
        dir: gitdir,
        trees: [git.TREE({ ref })],
        map: async (name, [entry]) => {
          if ((await entry.type()) !== 'blob') return;
          const mode = (await entry.mode()).toString(8);
          found[name] = [mode, Buffer.from(await entry.content()).toString()];
        },
      });
      return found;
    };

    beforeEach(async () => {
      await fs.promises.rm(at('.jj'), { recursive: true });
      await open({ git, http });
      await jj.git.init({ userName: 'T', userEmail: 't@example.com' });
    });

    it('commits the link', async () => {
      await link('../outside', 'linked');
      await link('nowhere', 'dangling');
      await link('.', 'self');
      await put('f.txt', 'f');
      await jj.describe({ message: 'links' });
      expect(await tree(dir, 'HEAD')).toMatchObject({
        linked: ['120000', '../outside'],
        dangling: ['120000', 'nowhere'],
        self: ['120000', '.'],
        'f.txt': ['100644', 'f'],
      });
      expect(Object.keys(await tree(dir, 'HEAD')).filter((n) => n.includes('/'))).toEqual([]);
    });

    it('does not write to .gitignore when it is a link', async () => {
      const other = path.join(base, 'other');
      await fs.promises.mkdir(other);
      await fs.promises.symlink('../outside/o.txt', path.join(other, '.gitignore'));
      const second = await createJJ({ fs, dir: other, git, http });
      await second.git.init({ userName: 'T', userEmail: 't@example.com' });
      expect(slashed(await fs.promises.readlink(path.join(other, '.gitignore')))).toBe(
        '../outside/o.txt'
      );
    });

    it('commits a link that replaces a directory, and the directory again', async () => {
      await put('d/one.txt', '1');
      await put('d/sub/two.txt', '2');
      await jj.describe({ message: 'directory' });
      await fs.promises.rm(at('d'), { recursive: true });
      await link('../outside', 'd');
      await jj.describe({ message: 'link' });
      const names = async () => Object.keys(await tree(dir, 'HEAD')).filter((n) => /^d/.test(n));
      expect(await names()).toEqual(['d']);

      await fs.promises.unlink(at('d'));
      await put('d/one.txt', '1');
      await jj.describe({ message: 'directory again' });
      expect(await names()).toEqual(['d/one.txt']);
    });
  });

  describe('a link in the place of a tracked directory', () => {
    let first;
    let second;

    beforeEach(async () => {
      await put('d/o.txt', 'tracked');
      await put('d/sub/s.txt', 's');
      await jj.describe({ message: 'directory' });
      first = current();
      await jj.new({ message: 'link' });
      second = current();
      await fs.promises.rm(at('d'), { recursive: true });
      await link('../outside', 'd');
      await jj.snapshot();
    });

    it('is recorded instead of the files', async () => {
      expect(await recorded(second)).toEqual({ d: { link: '../outside' } });
      expect(await recorded(first)).toEqual({ 'd/o.txt': 'tracked', 'd/sub/s.txt': 's' });
    });

    it('comes and goes with edit()', async () => {
      await jj.edit({ changeId: first });
      expect(await targetOf('d')).toBe(null);
      expect(await read('d/o.txt')).toBe('tracked');
      expect(await read('d/sub/s.txt')).toBe('s');
      await jj.edit({ changeId: second });
      expect(await targetOf('d')).toBe('../outside');
      expect(await recorded(second)).toEqual({ d: { link: '../outside' } });
      await jj.edit({ changeId: first });
      expect(await read('d/o.txt')).toBe('tracked');
      expect(await recorded(first)).toEqual({ 'd/o.txt': 'tracked', 'd/sub/s.txt': 's' });
    });

    it('comes and goes with undo() and redo()', async () => {
      await jj.edit({ changeId: first });
      await jj.undo();
      expect(await targetOf('d')).toBe('../outside');
      await jj.redo();
      expect(await targetOf('d')).toBe(null);
      expect(await read('d/o.txt')).toBe('tracked');
    });

    it('is not used by restore()', async () => {
      await expect(jj.restore({ from: first, paths: ['d/o.txt'] })).rejects.toMatchObject({
        code: 'INVALID_PATH',
      });
      expect(await targetOf('d')).toBe('../outside');
    });

    it('does not take files with it that are not recorded', async () => {
      await jj.edit({ changeId: first });
      await fs.promises.writeFile(at('d/new.bin'), 'untracked');
      await jj.edit({ changeId: second });
      expect(await targetOf('d')).toBe('../outside');
      // In the change that was left.
      expect(await recorded(first)).toMatchObject({ 'd/new.bin': 'untracked' });
      await jj.undo();
      expect(await read('d/new.bin')).toBe('untracked');
    });

    it('stays away when a file there cannot be recorded', async () => {
      await jj.edit({ changeId: first });
      await put('d/own/.git/config', 'of another repository');
      const { notRestored } = await jj.edit({ changeId: second });
      expect(notRestored).toContain('d');
      expect(await read('d/own/.git/config')).toBe('of another repository');
    });
  });

  describe('are not a way out of the repository', () => {
    const refused = { code: 'INVALID_PATH' };

    beforeEach(async () => {
      await link('../outside', 'linked');
      await link(path.join(outside, 'o.txt'), 'file-link', 'file');
      await link('../outside/new.txt', 'dangling', 'file');
      await put('f.txt', 'f');
      await jj.snapshot();
    });

    it.each(['linked/o.txt', 'linked/new.txt', 'linked/a/b.txt', 'file-link', 'dangling'])(
      'write() and writeStream() to %s',
      async (name) => {
        await expect(jj.write({ path: name, data: 'x' })).rejects.toMatchObject(refused);
        await expect(jj.writeStream({ path: name })).rejects.toMatchObject(refused);
      }
    );

    it('move() and remove()', async () => {
      await expect(jj.move({ from: 'f.txt', to: 'linked/f.txt' })).rejects.toMatchObject(refused);
      await expect(jj.move({ from: 'linked/o.txt', to: 'o.txt' })).rejects.toMatchObject(refused);
      await expect(jj.remove({ path: 'linked/o.txt' })).rejects.toMatchObject(refused);
      expect(await read('f.txt')).toBe('f');
    });

    it('file.chmod()', async () => {
      const mode = async () => (await fs.promises.stat(path.join(outside, 'o.txt'))).mode;
      const before = await mode();
      for (const name of ['linked/o.txt', 'file-link']) {
        await expect(jj.file.chmod({ path: name, mode: 0o777 })).rejects.toMatchObject(refused);
      }
      expect(await mode()).toBe(before);
    });

    it('move() and remove() work on the link itself', async () => {
      await jj.move({ from: 'linked', to: 'moved' });
      expect(await targetOf('moved')).toBe('../outside');
      await jj.remove({ path: 'moved' });
      expect(await targetOf('moved')).toBe(null);
      await jj.undo();
      expect(await targetOf('moved')).toBe('../outside');
    });

    it('write() still follows a link to a file inside', async () => {
      await link('f.txt', 'inside', 'file');
      await jj.write({ path: 'inside', data: 'new' });
      expect(await read('f.txt')).toBe('new');
      expect(await targetOf('inside')).toBe('f.txt');
      await jj.snapshot();
      expect(await recorded()).toMatchObject({ inside: { link: 'f.txt' }, 'f.txt': 'new' });
    });

    it('restore() puts back a file in the place of a link', async () => {
      const from = current();
      await jj.new({ message: 'next' });
      await fs.promises.unlink(at('f.txt'));
      await link('../outside/o.txt', 'f.txt', 'file');
      await jj.restore({ from, paths: ['f.txt'] });
      expect(await targetOf('f.txt')).toBe(null);
      expect(await read('f.txt')).toBe('f');
    });
  });

  describe('recorded by an earlier version as the files behind them', () => {
    let first;

    beforeEach(async () => {
      await link('../outside', 'linked');
      await put('f.txt', 'f');
      await jj.snapshot();
      first = current();
      // What 1.15.0 has in its files for this.
      const graph = JSON.parse(await read('.jj/repo/store/graph.json'));
      const old = { 'f.txt': 'f', 'linked/o.txt': 'not in the repository' };
      graph.changes[first].fileSnapshot = old;
      graph.version = 1;
      await fs.promises.writeFile(at('.jj/repo/store/graph.json'), JSON.stringify(graph));
      const name = '.jj/working_copy/default/state.json';
      const state = JSON.parse(await read(name));
      const stats = await fs.promises.stat(path.join(outside, 'o.txt'));
      delete state.fileStates.linked;
      state.fileStates['linked/o.txt'] = { ...state.fileStates['f.txt'], size: stats.size };
      state.fileStates['linked/o.txt'].mtime = stats.mtime;
      await fs.promises.writeFile(at(name), JSON.stringify(state));
      await open();
      await jj.graph.load();
      await jj.workingCopy.load();
    });

    it('are recorded as the link by the next snapshot', async () => {
      await jj.status();
      expect(await recorded()).toEqual({ 'f.txt': 'f', linked: { link: '../outside' } });
      expect(await jj.workingCopy.listFiles()).toEqual(expect.arrayContaining(['f.txt', 'linked']));
      expect(await jj.workingCopy.listFiles()).toHaveLength(2);
    });

    it('stay as they are on disk with edit() and undo()', async () => {
      await jj.new({ message: 'next' });
      await jj.write({ path: 'g.txt', data: 'g' });
      await jj.edit({ changeId: first });
      expect(await targetOf('linked')).toBe('../outside');
      await jj.undo();
      expect(await targetOf('linked')).toBe('../outside');
      expect(await read('g.txt')).toBe('g');
    });
  });

  describe('on a filesystem without lstat()', () => {
    const without = (...names) => {
      const promises = { ...fs.promises };
      for (const name of names) delete promises[name];
      return { ...fs, promises };
    };

    it('finds links with readlink()', async () => {
      await open({ fs: without('lstat') });
      await link('../outside', 'linked');
      await link('.', 'self');
      await put('f.txt', 'f');
      await jj.snapshot();
      expect(await recorded()).toEqual({
        'f.txt': 'f',
        linked: { link: '../outside' },
        self: { link: '.' },
      });
      await expect(jj.write({ path: 'linked/x', data: 'x' })).rejects.toMatchObject({
        code: 'INVALID_PATH',
      });
    });

    it('works without links when there is no readlink() either', async () => {
      await open({ fs: without('lstat', 'readlink', 'symlink') });
      await put('d/f.txt', 'f');
      await jj.snapshot();
      expect(await recorded()).toEqual({ 'd/f.txt': 'f' });
    });
  });

  it('a merge driver writes no file behind a link', async () => {
    await put('f.txt', 'base\n');
    await link('../outside', 'linked');
    await jj.describe({ message: 'base' });
    const root = current();
    await jj.new({ message: 'one', parents: [root] });
    await jj.write({ path: 'f.txt', data: 'one\n' });
    await jj.snapshot();
    const one = current();
    await jj.edit({ changeId: root });
    await jj.new({ message: 'two', parents: [root] });
    await jj.write({ path: 'f.txt', data: 'two\n' });
    await jj.snapshot();
    let ran = 0;
    const driver = async () => {
      ran++;
      return {
        content: 'merged\n',
        hasConflict: false,
        additionalFiles: { 'linked/extra.txt': 'x', 'extra.txt': 'x', '../outside/up.txt': 'x' },
      };
    };
    await jj.merge({ source: one, drivers: { 'f.txt': driver } });
    expect(ran).toBe(1);
    expect(await read('f.txt')).toBe('merged\n');
    expect(await read('extra.txt')).toBe('x');
  });
});
