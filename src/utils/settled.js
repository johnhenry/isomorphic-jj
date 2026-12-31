/**
 * On Windows, a file that another process replaces can be missing for a moment, or be denied
 * or busy. Whoever takes that for "there is none" starts with nothing, and writes that over
 * what is there (issue #224).
 */

const BUSY = ['EPERM', 'EACCES', 'EBUSY'];
const STEP = 25;
const TRIES = 20;

/** @param {any} error @returns {boolean} Whether it says nothing about what is in the file */
export const isBusy = (error) => BUSY.includes((error?.context?.originalError ?? error)?.code);

/**
 * Look at a file that gets replaced by a rename, or replace it. A moment in which that cannot
 * be done is waited for. The error of the last try is thrown: ENOENT when there is no such file.
 *
 * @template T
 * @param {any} fs
 * @param {string} file
 * @param {() => Promise<T>} look
 * @returns {Promise<T>}
 */
export async function settled(fs, file, look) {
  const parts = file.split('/');
  const name = parts.pop();
  // Its directory has the file, or what is going to replace it.
  const isListed = async () => {
    /** @type {string[]} */
    const names = await fs.promises.readdir(parts.join('/')).catch(() => []);
    return names.some((one) => one === name || one.startsWith(`${name}.tmp.`));
  };
  let missing = 0;
  for (let i = 1; ; i++) {
    try {
      return await look();
    } catch (error) {
      if (error.code === 'ENOENT') {
        missing = (await isListed()) ? 0 : missing + 1;
        if (missing === 2) throw error;
      } else if (!isBusy(error)) throw error;
      if (i === TRIES) throw error;
    }
    if (!missing) await new Promise((resolve) => setTimeout(resolve, STEP));
  }
}
