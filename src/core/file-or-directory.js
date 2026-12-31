/**
 * One change cannot have a name both as a file and as a directory. That could happen when
 * the files of two changes are put together and one of them made a file, or a link, out of
 * the directory that the other one works in.
 */

/**
 * @param {string} filePath
 * @param {string} name
 * @returns {boolean} Whether it is `name`, or a file in the directory of that name
 */
export const isAt = (filePath, name) => filePath === name || filePath.startsWith(`${name}/`);

/**
 * @param {Iterable<string>} filePaths
 * @returns {string[]} The names that are a file and a directory, the outermost ones only
 */
export function findBoth(filePaths) {
  const files = new Set(filePaths);
  const found = new Set();
  for (const filePath of files) {
    for (let end = filePath.indexOf('/'); end > 0; end = filePath.indexOf('/', end + 1)) {
      const name = filePath.slice(0, end);
      if (!files.has(name)) continue;
      found.add(name);
      break;
    }
  }
  return [...found];
}

/**
 * @param {Record<string, string>} files
 * @param {string} name
 * @returns {Record<string, string>} What is at the name: the file, or those in the directory
 */
export const filesAt = (files, name) =>
  Object.fromEntries(Object.entries(files).filter(([filePath]) => isAt(filePath, name)));

/**
 * @param {Record<string, string>} files
 * @param {string} name
 * @param {Record<string, string>} there
 * @returns {Record<string, string>} The files, with only `there` at the name
 */
export const withFilesAt = (files, name, there) => ({
  ...Object.fromEntries(Object.entries(files).filter(([filePath]) => !isAt(filePath, name))),
  ...there,
});

/**
 * @param {Iterable<string>} filePaths - Files that can be on disk together
 * @param {(name: string) => string} [fold] - Gives names that are one on disk the same text
 * @returns {{ take: (filePath: string) => boolean }} Adds a file, unless one of them has the
 *   name of a directory that it is in, or is in a directory with its name
 */
export function placeFinder(filePaths, fold = (name) => name) {
  const files = new Set();
  const directories = new Set();
  const above = (/** @type {string} */ filePath) => {
    const parts = filePath.split('/');
    return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
  };
  const add = (/** @type {string} */ filePath) => {
    files.add(filePath);
    for (const name of above(filePath)) directories.add(name);
  };
  for (const filePath of filePaths) add(fold(filePath));
  return {
    take: (name) => {
      const filePath = fold(name);
      if (directories.has(filePath) || above(filePath).some((name) => files.has(name))) {
        return false;
      }
      add(filePath);
      return true;
    },
  };
}
