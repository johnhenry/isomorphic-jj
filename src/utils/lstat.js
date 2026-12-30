import { withoutPrefix } from './posix-path.js';
import { isWindows, withSlashes } from './validation.js';

/**
 * stat() of a path itself, also when it is a symbolic link. Windows reports a
 * junction as one.
 *
 * On a filesystem that has readlink() but no lstat(), a link is found by reading
 * it. One that has neither cannot tell a link from what it leads to.
 *
 * @param {any} fs - Filesystem implementation
 * @param {string} fullPath
 * @returns {Promise<any>} Throws what the filesystem throws when there is nothing
 */
export async function lstat({ promises }, fullPath) {
  if (promises.lstat) return promises.lstat(fullPath);
  const target = promises.readlink && (await promises.readlink(fullPath).catch(() => undefined));
  if (typeof target !== 'string') return promises.stat(fullPath);
  return {
    size: target.length,
    mode: 0o120000,
    mtime: new Date(0),
    mtimeMs: 0,
    isFile: () => false,
    isDirectory: () => false,
    isSymbolicLink: () => true,
  };
}

/**
 * What a symbolic link says, as Git records it. On Windows that is with `/`, without the
 * `\\?\` that can be before a drive or a share, and without the slash that ends a junction.
 *
 * @param {any} fs - Filesystem implementation
 * @param {string} fullPath
 * @returns {Promise<string>} Throws what the filesystem throws when it is not a link
 */
export async function readLink({ promises }, fullPath) {
  const target = await promises.readlink(fullPath);
  if (!isWindows()) return target;
  return withSlashes(withoutPrefix(target)).replace(/^([a-z]:\/.*[^/])\/+$/i, '$1');
}
