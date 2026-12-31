/**
 * The library keeps its own files in `.jj` and trusts them. A repository made
 * elsewhere can bring a `.jj` with a history made up by someone else, or with
 * symbolic links, and writing through one would change a file outside. So a `.jj`
 * that Git tracks is refused, and every link in it.
 */

import { JJError } from './errors.js';
import { utf8Encode } from './bytes.js';
import { findMetadata } from './git-index.js';
import { lstat } from './lstat.js';
import { dirname, join, volumeOf } from './posix-path.js';
import { isBusy, settled } from './settled.js';
import { withSlashes } from './validation.js';

/** Work on a link itself: only the directories above it have to be real. */
const ON_THE_LINK = new Set(['lstat', 'readlink', 'unlink', 'rm', 'rmdir', 'symlink']);
const TWO_PATHS = new Set(['rename', 'link', 'copyFile', 'cp']);
const WRITING = new Set([
  ...['appendFile', 'chmod', 'copyFile', 'cp', 'link', 'mkdir', 'rename', 'rm', 'rmdir'],
  ...['symlink', 'truncate', 'unlink', 'utimes', 'writeFile'],
]);
/** Many files. Each is checked when it is used, by the guard and by its hash. */
const STORED_FILES = 'repo/store/files';

/** @param {string} fullPath */
const isLinked = (fullPath) =>
  new JJError('LINKED_METADATA', `${fullPath} is a symbolic link, which is not allowed in .jj`, {
    path: fullPath,
    suggestion:
      'It may come from the repository itself and lead anywhere. Look at it, then remove it',
  });

/**
 * @param {string} dir
 * @param {any} [error] - Why it is not known
 * @param {string} [code]
 */
const isTracked = (dir, error, code = 'TRACKED_METADATA') =>
  new JJError(
    code,
    error
      ? `Cannot tell whether Git tracks the .jj directory of ${dir}: ${error.message}`
      : `Git tracks the .jj directory of ${dir}`,
    {
      path: `${dir}/.jj`,
      ...(error && { unknown: true }),
      suggestion: error
        ? 'Check the repository with "git status" and "git fsck"'
        : 'It may come from whoever made the repository. Take it out of Git with ' +
          '"git rm -r --cached .jj" and commit that. Unless the files are your own, delete the ' +
          'directory too. With a split index, also run "git update-index --no-split-index"',
    }
  );

/** @param {string} dir */
const isFolded = (dir) =>
  new JJError(
    'TRACKED_METADATA',
    `Cannot tell whether Git tracks the .jj directory of ${dir}: the Git index is sparse and ` +
      'does not list the files there',
    {
      path: `${dir}/.jj`,
      suggestion:
        'Run "git sparse-checkout reapply --no-sparse-index", or check the directory out with ' +
        '"git sparse-checkout add"',
    }
  );

/**
 * @param {any} error
 * @returns {boolean} True for an error of this file, to be passed on as it is
 */
export const isMetadataError = (error) =>
  ['LINKED_METADATA', 'TRACKED_METADATA', 'GIT_INDEX_DAMAGED', 'NOT_MAIN_WORKSPACE'].includes(
    error?.code
  );

/**
 * In a second workspace, a file leads to the main repository: `.jj` in one of ours, and
 * `.jj/repo` in one that jj made. The store is not followed, so say what to open.
 *
 * @param {any} fs
 * @param {string} dir
 * @param {string} file
 * @returns {Promise<JJError>}
 */
const isWorkspace = async (fs, dir, file) => {
  const text = String(await fs.promises.readFile(file, 'utf8').catch(() => '')).trim();
  const isOurs = text.startsWith('jjdir: ');
  const main = isOurs && withSlashes(text.slice('jjdir: '.length)).replace(/\/\.jj\/?$/, '');
  return new JJError(
    'NOT_MAIN_WORKSPACE',
    main
      ? `${dir} is a second workspace of the repository in ${main}`
      : `${dir} is a second workspace of another repository`,
    {
      path: file,
      ...(main && { main }),
      suggestion: main
        ? `It cannot be opened directly. Open the main one: createJJ({ fs, dir: ${JSON.stringify(main)} })`
        : 'It was made by jj, whose repositories isomorphic-jj cannot open. Use a clone made with git',
    }
  );
};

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
    if (!isBusy(error)) throw error;
  }
  return settled(fs, fullPath, () => lstat(fs, fullPath)).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

/**
 * @param {any} fs
 * @param {string} dir - A directory with a `.git`
 * @returns {Promise<string|null>} The Git index of it, null when there is no `.git`
 */
async function findIndex(fs, dir) {
  const git = await look(fs, `${dir}/.git`);
  if (!git) return null;
  if (!git.isFile()) return `${dir}/.git/index`;
  // A worktree or a submodule.
  const text = String(await fs.promises.readFile(`${dir}/.git`, 'utf8'));
  const target = withSlashes(text.replace(/^gitdir: /, '').trim());
  // Not put into a shorter form: `a/..` is not the directory of `a` when `a` is a link.
  return `${/^\/|^[a-z]:\//i.test(target) ? target : `${dir}/${target}`}/index`;
}

/**
 * @param {any} fs
 * @param {string} dir - Repository directory
 * @returns {() => Promise<void>} Throws when a Git repository that `dir` is in tracks its
 *   `.jj`, or when that is not known. An index is only read again after a change
 */
function trackedCheck(fs, dir) {
  /** @type {Map<string, string>} */
  const known = new Map();
  /** The directory by its real name, which is what Git calls it. */
  let from = '';
  /**
   * The ones further up where a repository begins. Each of them can bring files here,
   * also when there is a repository in between.
   * @type {string[]}
   */
  let above = [];
  const findAbove = async () => {
    const found = [];
    for (let top = from; top !== dirname(top) && top !== '.';) {
      top = dirname(top);
      if (await findIndex(fs, top)) found.push(top);
    }
    return found;
  };
  return async () => {
    // Each time: a directory above can become a link while the repository is open.
    const real = await Promise.resolve(fs.promises.realpath?.(dir)).catch(() => undefined);
    const now = join(withSlashes(real || dir));
    if (now !== from || (!real && fs.promises.realpath)) {
      from = now;
      known.clear();
      // Not each time: no commit can put a repository around this one later.
      above = await findAbove();
    }
    for (const top of [from, ...above]) {
      const index = await findIndex(fs, top);
      if (!index) continue;
      const directory = from.slice(top.length).replace(/^\//, '');
      const stamp = await whileUnknown(() => checkIndex(fs, index, directory, dir, known.get(top)));
      if (stamp) known.set(top, stamp);
    }
  };
}

/**
 * Another program may be writing the index right now, so look again before giving up.
 *
 * @template T
 * @param {() => Promise<T>} check
 * @returns {Promise<T>}
 */
async function whileUnknown(check) {
  for (let wait = 10; ; wait *= 2) {
    try {
      return await check();
    } catch (error) {
      if (!error.context?.unknown || wait > 200) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

/**
 * @param {any} fs
 * @param {string} index
 * @param {string} directory - Relative to the top of the Git repository
 * @param {string} dir - The same, for the message
 * @param {string|undefined} known - What this returned before
 * @returns {Promise<string|undefined>} Stands for the state of the index that was read
 */
async function checkIndex(fs, index, directory, dir, known) {
  let stats;
  try {
    stats = await fs.promises.stat(index);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined; // Nothing tracked yet
    throw isTracked(dir, error);
  }
  const stamp = [index, stats.mtimeMs, stats.ctimeMs, stats.size, stats.ino].join(' ');
  if (stamp !== known) await assertNotIn(fs, index, directory, dir);
  return stamp;
}

/**
 * @param {any} fs
 * @param {string} index
 * @param {string} directory - Relative to the top of the Git repository
 * @param {string} dir - The same, for the message
 */
async function assertNotIn(fs, index, directory, dir) {
  const read = async (/** @type {string} */ file) => {
    let result;
    try {
      const data = await fs.promises.readFile(file);
      result = findMetadata(typeof data === 'string' ? utf8Encode(data) : data, directory);
    } catch (error) {
      throw isTracked(dir, error);
    }
    if (result) return result;
    const damaged = new Error(`${file} is damaged, or in a format that is not known`);
    throw isTracked(dir, damaged, 'GIT_INDEX_DAMAGED');
  };
  const { tracked, folded, shared } = await read(index);
  if (tracked || (shared && (await read(join(dirname(index), `sharedindex.${shared}`))).tracked)) {
    throw isTracked(dir);
  }
  if (folded) throw isFolded(dir);
}

/**
 * A filesystem that throws LINKED_METADATA instead of following a symbolic link in
 * the `.jj` of a repository, TRACKED_METADATA for a `.jj` that came with a commit, and
 * NOT_MAIN_WORKSPACE in the directory of a second workspace.
 * Everything the library reads and writes there goes through it, so that no caller has
 * to remember to check.
 *
 * @param {any} fs - Filesystem implementation
 * @param {string} dir - Repository directory
 * @param {() => Error|null} [refusal] - Why nothing may be written now, in the whole directory
 * @param {(path: any) => void} [onUse] - Called each time
 * @returns {any}
 */
export function guardMetadata(fs, dir, refusal, onUse) {
  if (typeof dir !== 'string') return fs;
  const root = join(withSlashes(dir), '.jj');
  const checkTracked = trackedCheck(fs, dir);

  // isomorphic-git makes one slash of the two before a share. That would be a directory at
  // the top of the current drive.
  const share = volumeOf(root).startsWith('//') ? volumeOf(root) : null;
  const onShare = (/** @type {any} */ given) =>
    share && typeof given === 'string' && `${withSlashes(given)}/`.startsWith(`${share.slice(1)}/`)
      ? `/${given}`
      : given;

  const check = async (/** @type {any} */ given, /** @type {boolean} */ onTheLink) => {
    if (typeof given !== 'string' || !given.includes('.jj')) return;
    const fullPath = join(withSlashes(given)).replace(/\/$/, '');
    if (fullPath !== root && !fullPath.startsWith(`${root}/`)) return;
    const names = fullPath.slice(root.length + 1).split('/');
    const paths = [root];
    if (names[0]) for (const name of names) paths.push(`${paths.at(-1)}/${name}`);
    if (onTheLink) paths.pop();
    // Not for each stored file: there are many, and their name is their hash.
    if (!fullPath.startsWith(`${root}/${STORED_FILES}/`)) await checkTracked();
    for (const path of paths) {
      const stats = await look(fs, path);
      if (!stats) return;
      if (stats.isSymbolicLink?.()) throw isLinked(path);
      const canBeFile = path === root || path === `${root}/repo`;
      if (canBeFile && path !== fullPath && stats.isFile?.()) {
        throw await isWorkspace(fs, dir, path);
      }
    }
  };

  const promises = new Proxy(/** @type {any} */ ({}), {
    has: (_, name) => name in fs.promises,
    set: (_, name, value) => Reflect.set(fs.promises, name, value),
    get(_, name) {
      const method = fs.promises[name];
      if (typeof method !== 'function') return method;
      return async (/** @type {any[]} */ ...args) => {
        onUse?.(args[0]);
        const refused = WRITING.has(String(name)) && refusal?.();
        if (refused) throw refused;
        const onTheLink = ON_THE_LINK.has(String(name));
        const paths = name === 'symlink' ? [1] : TWO_PATHS.has(String(name)) ? [0, 1] : [0];
        for (const i of paths) {
          args[i] = onShare(args[i]);
          await check(args[i], onTheLink);
        }
        return method.apply(fs.promises, args);
      };
    },
  });
  return Object.create(fs, {
    promises: { get: () => fs.promises && promises, enumerable: true, configurable: true },
  });
}

/**
 * Throw when the `.jj` of a repository is a symbolic link, has one in it, or is tracked
 * by Git. A file, as in a workspace, is fine.
 *
 * @param {any} fs - Filesystem implementation
 * @param {string} dir - Repository directory
 * @returns {Promise<void>}
 */
export async function assertOwnMetadata(fs, dir) {
  const check = async (/** @type {string} */ fullPath, /** @type {string} */ name) => {
    const stats = await look(fs, fullPath);
    if (stats?.isSymbolicLink?.()) throw isLinked(fullPath);
    if (!stats?.isDirectory() || name === STORED_FILES || !fs.promises.readdir) return;
    for (const entry of await fs.promises.readdir(fullPath)) {
      await check(`${fullPath}/${entry}`, name ? `${name}/${entry}` : entry);
    }
  };
  try {
    await trackedCheck(fs, dir)();
    await check(`${dir}/.jj`, '');
  } catch (error) {
    if (error instanceof JJError || !isBusy(error)) throw error;
    throw new JJError('STORAGE_READ_FAILED', `Failed to read .jj in ${dir}: ${error.message}`, {
      path: `${dir}/.jj`,
      originalError: error,
    });
  }
}
