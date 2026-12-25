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
