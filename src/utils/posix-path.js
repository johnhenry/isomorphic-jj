/**
 * Minimal POSIX-only path utilities (join / dirname / resolve).
 *
 * Why not Node's `path` module: this library is isomorphic — it also needs
 * to run in browser bundles (see issue #28), where bare `import path from
 * 'path'` fails unless a bundler-specific polyfill is configured. Git/jj
 * repository paths are always POSIX-style (forward slashes), regardless of
 * host OS, so depending on Node's `path` module was also subtly wrong on
 * Windows: `path.join()` there uses `path.win32` semantics and would
 * produce backslash-joined paths for repository-relative paths, which is
 * not what git/jj object storage or working-copy paths want.
 *
 * These implement the same normalization rules as Node's `path.posix` for
 * the operations this codebase actually uses. On Windows, a drive (`C:/`) and a
 * share (`//server/share/`) are roots as `/` is: nothing goes above one, and `C:`
 * without the slash would be the current directory of that drive.
 */

import { isWindows } from './validation.js';

/**
 * @param {string} path
 * @returns {string} `C:` or `//server/share` on Windows, when an absolute path begins
 *   with it. Empty for all others
 */
export function volumeOf(path) {
  if (!isWindows()) return '';
  return /^(?:[a-z]:|\/\/[^/]+\/[^/]+)(?=\/|$)/i.exec(path)?.[0] ?? '';
}

/**
 * @param {string} path
 * @param {string} volume - volumeOf(path)
 * @returns {string} The rest, with one `/` before it. `C://a/b` is `C:/a/b`: with two, the
 *   rest would be taken for a share
 */
const belowVolume = (path, volume) => path.slice(volume.length).replace(/^\/*/, '/');

/**
 * @param {string} path
 * @returns {string} On Windows without the `\\?\` that can be before a drive or a share.
 *   It stays before anything else: `\\?\Volume{...}\x` has no shorter name. `C:` alone is the
 *   current directory of the drive to Windows, and the top of it as soon as a name follows, so
 *   it is made `C:/`
 */
export function withoutPrefix(path) {
  if (!isWindows() || typeof path !== 'string') return path;
  return path
    .replace(/^[\\/](?:\?\?|[\\/][?.])[\\/]UNC[\\/]/i, '//')
    .replace(/^[\\/](?:\?\?|[\\/][?.])[\\/](?=[a-z]:(?:[\\/]|$))/i, '')
    .replace(/^[a-z]:$/i, '$&/');
}

/**
 * @param {string} path
 * @returns {string} `path` with any run of `/` collapsed to a single `/`,
 *   and `.`/`..` segments resolved. Preserves a leading `/` (absolute) and
 *   a trailing `/` when present in the input.
 */
function normalize(path) {
  if (path === '') return '.';
  const volume = volumeOf(path);
  if (volume) return volume + normalize(belowVolume(path, volume));

  const isAbsolute = path.charCodeAt(0) === 47; // '/'
  const trailingSlash = path.charCodeAt(path.length - 1) === 47;

  const segments = path.split('/');
  /** @type {string[]} */
  const out = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (out.length && out[out.length - 1] !== '..') {
        out.pop();
      } else if (!isAbsolute) {
        out.push('..');
      }
      continue;
    }
    out.push(segment);
  }

  let result = out.join('/');
  if (!result && !isAbsolute) result = '.';
  if (isAbsolute) result = '/' + result;
  if (trailingSlash && result.charCodeAt(result.length - 1) !== 47) result += '/';
  return result;
}

/**
 * @param {...string} parts
 * @returns {string} All `parts` joined with `/` and normalized.
 */
export function join(...parts) {
  if (parts.length === 0) return '.';
  const given = parts.filter((p) => p !== '');
  let joined = given.join('/');
  // `/` and `/a/b` are not the share `//a/b`.
  if (!given[0]?.startsWith('//')) joined = joined.replace(/^\/+/, '/');
  return joined === '' ? '.' : normalize(joined);
}

/**
 * @param {string} path
 * @returns {string} The directory portion of `path` (Node `path.dirname` semantics).
 */
export function dirname(path) {
  if (path.length === 0) return '.';
  const volume = volumeOf(path);
  if (volume) return volume + dirname(belowVolume(path, volume));
  const isAbsolute = path.charCodeAt(0) === 47;
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 1; i--) {
    if (path.charCodeAt(i) === 47) {
      if (!matchedSlash) {
        end = i;
        break;
      }
    } else {
      matchedSlash = false;
    }
  }

  if (end === -1) return isAbsolute ? '/' : '.';
  if (isAbsolute && end === 0) return '/';
  return path.slice(0, end);
}

/**
 * Resolves a sequence of path segments into an absolute path.
 *
 * Unlike Node's `path.resolve`, this never consults the real process cwd —
 * segments are resolved right-to-left, and if no absolute segment is found
 * the result is left relative to a virtual `/` root (this library always
 * deals in absolute repository-relative paths, so callers are expected to
 * supply an absolute base).
 *
 * @param {...string} parts
 * @returns {string}
 */
export function resolve(...parts) {
  let resolved = '';
  let isAbsolute = false;

  for (let i = parts.length - 1; i >= -1 && !isAbsolute; i--) {
    const path = i >= 0 ? parts[i] : '/';
    if (path.length === 0) continue;
    resolved = (path.endsWith('/') ? path : `${path}/`) + resolved;
    isAbsolute = path.charCodeAt(0) === 47 || volumeOf(path) !== '';
  }

  resolved = normalize(resolved);
  // normalize() preserves a trailing slash; path.resolve() never returns one
  // (except for the root itself, also of a drive or a share).
  if (resolved.length > volumeOf(resolved).length + 1 && resolved.endsWith('/')) {
    resolved = resolved.slice(0, -1);
  }
  return isAbsolute ? resolved : '/' + resolved;
}
