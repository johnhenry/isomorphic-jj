/**
 * Tests for the internal POSIX-only path helpers (src/utils/posix-path.js).
 *
 * These replace Node's `path` module in src/ (see issue #28: a bare
 * `import path from 'path'` fails in an ESM browser bundle, and even under
 * Node, `path.join()` uses OS-native separators — backslashes on Windows —
 * which is wrong for git/jj repository paths, which are always POSIX-style
 * regardless of host OS). Node's own `path.posix` is used here as an oracle
 * to confirm these match its semantics for the operations this codebase
 * actually relies on.
 */
import nodePath from 'node:path';
import { readLink } from '../../../src/utils/lstat.js';
import { join, dirname, resolve } from '../../../src/utils/posix-path.js';

describe('posix-path', () => {
  describe('join', () => {
    const cases = [
      ['/repo', 'file.txt'],
      ['/repo', 'a/b/c.txt'],
      ['/repo/', '/file.txt'],
      ['/repo', './a', '../b'],
      ['/repo', ''],
      ['/', 'a'],
      ['a', 'b', 'c'],
      ['/repo', 'a//b'],
      ['/repo', '.jj'],
      ['/repo', '.git'],
      ['/repo', '..', '..', 'x'],
      [],
      ['', 'a'],
    ];

    it.each(cases)('matches path.posix.join(...%j)', (...args) => {
      expect(join(...args)).toBe(nodePath.posix.join(...args));
    });
  });

  describe('dirname', () => {
    const cases = ['/repo/a/b.txt', '/repo/a/', '/repo', '/', 'a.txt', 'a/b', './a/b', '/a', ''];

    it.each(cases)('matches path.posix.dirname(%j)', (p) => {
      expect(dirname(p)).toBe(nodePath.posix.dirname(p));
    });
  });

  describe('resolve', () => {
    const cases = [
      ['/repo', '.git'],
      ['/repo', '.jj'],
      ['/repo/', 'sub', '.git'],
      ['/repo', '../x'],
      ['/repo', '/abs/path'],
      ['/a/b', '../../c'],
    ];

    it.each(cases)('matches path.posix.resolve(...%j)', (...args) => {
      expect(resolve(...args)).toBe(nodePath.posix.resolve(...args));
    });
  });

  describe('real-world usage shapes', () => {
    it('joins a repo dir and a relative file path', () => {
      expect(join('/repo', 'src/index.js')).toBe('/repo/src/index.js');
    });

    it('finds the parent directory of a nested file', () => {
      expect(dirname('/repo/a/b/c.txt')).toBe('/repo/a/b');
    });

    it('resolves .git relative to an absolute repo dir', () => {
      expect(resolve('/repo', '.git')).toBe('/repo/.git');
    });
  });

  describe('on Windows', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    beforeEach(() => Object.defineProperty(process, 'platform', { ...platform, value: 'win32' }));
    afterEach(() => Object.defineProperty(process, 'platform', platform));

    it.each([
      [['C:/repo', '.jj'], 'C:/repo/.jj'],
      [['C:/repo', '../../..', 'x'], 'C:/x'],
      [['C:', 'x'], 'C:/x'],
      [['C:/'], 'C:/'],
      [['C:/', '/a/b'], 'C:/a/b'],
      [['C://.jj/repo/x'], 'C:/.jj/repo/x'],
      [['//server/share//.jj/repo/x'], '//server/share/.jj/repo/x'],
      [['C:\\a\\repo', '.jj'], 'C:\\a\\repo/.jj'],
      [['//server/share/repo/', './.jj'], '//server/share/repo/.jj'],
      [['//server/share', '..', 'x'], '//server/share/x'],
      [['//?/C:/repo', 'x'], '//?/C:/repo/x'],
      [['/', 'a/b'], '/a/b'],
      [['/', '/a/b'], '/a/b'],
      [['a', 'b/../c'], 'a/c'],
    ])('join(...%j)', (parts, expected) => {
      expect(join(...parts)).toBe(expected);
    });

    it.each([
      ['C:/a/b', 'C:/a'],
      ['C:/a', 'C:/'],
      ['C:/', 'C:/'],
      ['C://a', 'C:/'],
      ['C://a/b/c', 'C:/a/b'],
      ['//server/share//a', '//server/share/'],
      ['//server/share/a', '//server/share/'],
      ['//server/share/', '//server/share/'],
      ['/a', '/'],
      ['a/b', 'a'],
      ['a', '.'],
    ])('dirname(%j)', (place, expected) => {
      expect(dirname(place)).toBe(expected);
    });

    it('resolve() begins at a drive or a share', () => {
      expect(resolve('C:/a/../repo', '.jj')).toBe('C:/repo/.jj');
      expect(resolve('//server/share/repo', '.jj')).toBe('//server/share/repo/.jj');
      expect(resolve('repo', '.jj')).toBe('/repo/.jj');
      expect(resolve('C:/')).toBe('C:/');
      expect(resolve('C:/a', '..')).toBe('C:/');
      expect(resolve('C:/a/')).toBe('C:/a');
      expect(resolve('//server/share/a', '..')).toBe('//server/share/');
    });

    it.each([
      ['..\\out', '../out'],
      ['C:\\out\\', 'C:/out'],
      ['C:\\', 'C:/'],
      ['\\\\?\\C:\\out', 'C:/out'],
      ['\\??\\C:\\out\\', 'C:/out'],
      ['\\\\server\\share\\x', '//server/share/x'],
      ['\\\\?\\UNC\\server\\share\\x', '//server/share/x'],
      ['\\\\?\\Volume{1-2}\\x', '//?/Volume{1-2}/x'],
      ['\\out', '/out'],
    ])('readLink() of %j', async (target, expected) => {
      const fs = { promises: { readlink: async () => target } };
      expect(await readLink(fs, 'l')).toBe(expected);
    });
  });

  it('readLink() elsewhere: a backslash is a character of a name', async () => {
    const fs = { promises: { readlink: async () => 'C:\\a/' } };
    if (process.platform !== 'win32') expect(await readLink(fs, 'l')).toBe('C:\\a/');
  });
});
