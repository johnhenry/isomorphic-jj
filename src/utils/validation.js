/**
 * Validation utilities for isomorphic-jj
 *
 * Provides validation functions for change IDs, paths, bookmark names, etc.
 */

import { JJError } from './errors.js';

/**
 * Validate a change ID
 *
 * @param {string} changeId - Change ID to validate
 * @throws {JJError} If change ID is invalid
 */
export function validateChangeId(changeId) {
  if (typeof changeId !== 'string') {
    throw new JJError('INVALID_CHANGE_ID', 'Change ID must be a string', {
      changeId,
      suggestion: 'Provide a valid 32-character hex string',
    });
  }

  if (!/^[0-9a-f]{32}$/.test(changeId)) {
    throw new JJError(
      'INVALID_CHANGE_ID',
      `Change ID must be 32 hexadecimal characters, got "${changeId}"`,
      {
        changeId,
        suggestion: 'Use a valid change ID from log() output or use a revset expression',
      }
    );
  }
}

/** @returns {boolean} */
export const isWindows = () => globalThis.process?.platform === 'win32';

/**
 * @param {string} filePath
 * @returns {string} With `/` for each `\\` on Windows. Elsewhere that is a character of a name
 */
export const withSlashes = (filePath) => (isWindows() ? filePath.replace(/\\/g, '/') : filePath);

/**
 * With a slash at the end the system takes a symbolic link for the directory it leads to.
 *
 * @param {string} filePath
 * @returns {string}
 */
export const withoutTrailingSlash = (filePath) => {
  let end = filePath.length;
  while (filePath[end - 1] === '/' || filePath.slice(0, end).endsWith('/.')) end--;
  return filePath.slice(0, end);
};

/** Characters that macOS ignores in file names. */
const IGNORED_IN_NAMES = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * @param {string} name - One part of a path
 * @returns {string} The name that macOS and Windows may take it for
 */
const plainName = (name) => {
  const plain = name
    .replace(IGNORED_IN_NAMES, '')
    .split(':')[0]
    .replace(/[. ]+$/, '')
    .toLowerCase();
  if (plain === 'git~1') return '.git';
  return plain === 'jj~1' && isWindows() ? '.jj' : plain;
};

/**
 * @param {string} name - One part of a path
 * @returns {string} The same for all names that macOS or Windows may take for one another
 */
export const foldedName = (name) =>
  name
    .replace(IGNORED_IN_NAMES, '')
    .replace(/[. ]+$/, '')
    .normalize('NFD')
    .toLowerCase()
    .toUpperCase()
    .normalize('NFD');

/**
 * @param {string} name - One part of a path
 * @returns {boolean} True for `.jj`, under any spelling that macOS or Windows take for it
 */
export const isMetadataName = (name) => plainName(name) === '.jj';

/**
 * A `:` is an ordinary character in a name, except on Windows, where `C:x` is a
 * place on a drive and `a:b` a hidden stream of the file `a`.
 *
 * @param {string} filePath - Path relative to the repository
 * @param {boolean} [onWindows]
 * @returns {boolean} True for a file inside it that is not in .git or .jj, under
 *   any spelling that macOS or Windows take for those
 */
export function isWorkingCopyPath(filePath, onWindows = globalThis.process?.platform === 'win32') {
  if (filePath === '' || filePath.startsWith('/') || filePath.includes('\0')) return false;
  if (filePath !== withoutTrailingSlash(filePath)) return false;
  return filePath.split(/[/\\]/).every((part) => {
    if (part === '..' || (onWindows && part.includes(':'))) return false;
    return !['.git', '.jj'].includes(plainName(part));
  });
}

/**
 * isomorphic-git writes no tree with a name that Windows or macOS could take for `.`, `..` or
 * `.git`, or for a path, although Git does, such as `...` and `a\\b`.
 *
 * @param {string} filePath - Path relative to the repository
 * @returns {boolean} True for a file that a Git commit can have
 */
export const isTreePath = (filePath) =>
  filePath.split('/').every((part) => {
    const plain = plainName(part);
    if (part.includes('\\') || /^\.git$|^\.?git~[1-9]$/.test(plain)) return false;
    return plain !== '' || part.replace(IGNORED_IN_NAMES, '').split(':')[0] === '';
  });

/**
 * Normalize a file path by stripping leading slashes
 *
 * @param {string} path - File path to normalize
 * @returns {string} Normalized path (without leading slash)
 */
export function normalizePath(path) {
  if (typeof path !== 'string') {
    return path;
  }

  // Strip leading slashes for compatibility with REST APIs and absolute paths
  return path.replace(/^\/+/, '');
}

/**
 * Validate a file path
 *
 * @param {string} path - File path to validate
 * @returns {string} Normalized path
 * @throws {JJError} If path is invalid or contains path traversal
 */
export function validatePath(path) {
  if (typeof path !== 'string') {
    throw new JJError('INVALID_PATH', 'Path must be a string', {
      path,
    });
  }

  // Auto-normalize: strip leading slashes (common with REST APIs)
  const normalizedPath = withoutTrailingSlash(normalizePath(path));

  if (normalizedPath.split(/[/\\]/).includes('..')) {
    throw new JJError('INVALID_PATH', 'Path traversal (..) not allowed', {
      path: normalizedPath,
      suggestion: 'Use relative paths without .. components',
    });
  }

  if (normalizedPath !== '' && normalizedPath.split(/[/\\]/).every((part) => /^\.?$/.test(part))) {
    throw new JJError('INVALID_PATH', `Not a file, but the repository itself: ${path}`, {
      path: normalizedPath,
      suggestion: 'Give the name of a file in the repository',
    });
  }

  if (!isWorkingCopyPath(normalizedPath)) {
    throw new JJError('INVALID_PATH', `Not a name for a file of the repository: ${path}`, {
      path: normalizedPath,
      suggestion:
        'Use another name. It is in .git or .jj, or Windows or macOS would take it for one ' +
        'of those, or it has a colon, which Windows does not allow',
    });
  }

  if (normalizedPath.length > 4096) {
    throw new JJError('INVALID_PATH', 'Path exceeds maximum length', {
      path: normalizedPath,
      maxLength: 4096,
      suggestion: 'Use shorter file paths',
    });
  }

  return normalizedPath;
}

/**
 * Validate a bookmark name (follows Git ref name rules)
 *
 * @param {string} name - Bookmark name to validate
 * @throws {JJError} If bookmark name is invalid
 */
export function validateBookmarkName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new JJError('INVALID_BOOKMARK_NAME', 'Bookmark name must be a non-empty string', {
      name,
    });
  }

  // Git ref name validation rules
  const invalidChars = /[\s*~^:?[\]\\]/;
  if (invalidChars.test(name)) {
    throw new JJError(
      'INVALID_BOOKMARK_NAME',
      'Bookmark name contains invalid characters (spaces, *, ~, ^, :, ?, [, ], \\)',
      {
        name,
        suggestion: 'Use alphanumeric characters, hyphens, and forward slashes',
      }
    );
  }

  if (name.includes('..')) {
    throw new JJError('INVALID_BOOKMARK_NAME', 'Bookmark name cannot contain ".."', {
      name,
    });
  }

  if (name.startsWith('.') || name.endsWith('.')) {
    throw new JJError('INVALID_BOOKMARK_NAME', 'Bookmark name cannot start or end with "."', {
      name,
    });
  }

  if (name.endsWith('.lock')) {
    throw new JJError('INVALID_BOOKMARK_NAME', 'Bookmark name cannot end with ".lock"', {
      name,
    });
  }

  if (name.includes('//')) {
    throw new JJError('INVALID_BOOKMARK_NAME', 'Bookmark name cannot contain "//"', {
      name,
    });
  }
}
