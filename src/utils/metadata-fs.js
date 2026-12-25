/**
 * The library keeps its own files in `.jj`. A repository made elsewhere can bring
 * symbolic links there, and writing through one would change a file outside. The
 * library makes no links in `.jj`, so it refuses all of them.
 */

import { JJError } from './errors.js';
import { lstat } from './lstat.js';
import { join } from './posix-path.js';
import { withSlashes } from './validation.js';

/** Work on a link itself: only the directories above it have to be real. */
const ON_THE_LINK = new Set(['lstat', 'readlink', 'unlink', 'rm', 'rmdir', 'symlink']);
const TWO_PATHS = new Set(['rename', 'link', 'copyFile', 'cp']);
/** Many files. Each is checked when it is used, by the guard and by its hash. */
const NOT_LISTED = 'repo/store/files';

/** @param {string} fullPath */
const isLinked = (fullPath) =>
  new JJError('LINKED_METADATA', `${fullPath} is a symbolic link, which is not allowed in .jj`, {
    path: fullPath,
    suggestion:
      'It may come from the repository itself and lead anywhere. Look at it, then remove it',
  });

/**
 * @param {any} fs
 * @param {string} fullPath
 * @returns {Promise<any>} null when there is nothing
 */
async function look(fs, fullPath) {
  try {
    return await lstat(fs, fullPath);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

/**
 * A filesystem that throws LINKED_METADATA instead of following a symbolic link in
 * the `.jj` of a repository. Everything the library reads and writes there goes
 * through it, so that no caller has to remember to check.
 *
 * @param {any} fs - Filesystem implementation
 * @param {string} dir - Repository directory
 * @returns {any}
 */
export function guardMetadata(fs, dir) {
  if (typeof dir !== 'string') return fs;
  const root = join(withSlashes(dir), '.jj');

  const check = async (/** @type {any} */ given, /** @type {boolean} */ onTheLink) => {
    if (typeof given !== 'string' || !given.includes('.jj')) return;
    const fullPath = join(withSlashes(given)).replace(/\/$/, '');
    if (fullPath !== root && !fullPath.startsWith(`${root}/`)) return;
    const names = fullPath.slice(root.length + 1).split('/');
    const paths = [root];
    if (names[0]) for (const name of names) paths.push(`${paths.at(-1)}/${name}`);
    if (onTheLink) paths.pop();
    for (const path of paths) {
      const stats = await look(fs, path);
      if (!stats) return;
      if (stats.isSymbolicLink?.()) throw isLinked(path);
    }
  };

  const promises = new Proxy(/** @type {any} */ ({}), {
    has: (_, name) => name in fs.promises,
    set: (_, name, value) => Reflect.set(fs.promises, name, value),
    get(_, name) {
      const method = fs.promises[name];
      if (typeof method !== 'function') return method;
      return async (/** @type {any[]} */ ...args) => {
        const onTheLink = ON_THE_LINK.has(String(name));
        await check(args[name === 'symlink' ? 1 : 0], onTheLink);
        if (TWO_PATHS.has(String(name))) await check(args[1], onTheLink);
        return method.apply(fs.promises, args);
      };
    },
  });
  return Object.create(fs, {
    promises: { get: () => fs.promises && promises, enumerable: true, configurable: true },
  });
}

/**
 * Throw when the `.jj` of a repository is a symbolic link or has one in it. A
 * file, as in a workspace, is fine.
 *
 * @param {any} fs - Filesystem implementation
 * @param {string} dir - Repository directory
 * @returns {Promise<void>}
 */
export async function assertNoLinkedMetadata(fs, dir) {
  const check = async (/** @type {string} */ fullPath, /** @type {string} */ name) => {
    const stats = await look(fs, fullPath);
    if (stats?.isSymbolicLink?.()) throw isLinked(fullPath);
    if (!stats?.isDirectory() || name === NOT_LISTED || !fs.promises.readdir) return;
    for (const entry of await fs.promises.readdir(fullPath)) {
      await check(`${fullPath}/${entry}`, name ? `${name}/${entry}` : entry);
    }
  };
  await check(`${dir}/.jj`, '');
}
