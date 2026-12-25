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
