/** Who made a file of the lock, or waits for it. */

/** @returns {{ pid?: number, host?: string }} Nothing in a browser */
export const whoAmI = () => {
  const { process } = /** @type {any} */ (globalThis);
  const host = process?.getBuiltinModule?.('os')?.hostname();
  return host ? { pid: process.pid, host } : {};
};

/** @param {{ pid?: number, host?: string }} owner */
export const isKnownDead = ({ pid, host }) => {
  if (!pid || host !== whoAmI().host) return false;
  try {
    /** @type {any} */ (globalThis).process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
};

/** @param {string} text @returns {{ pid?: number, host?: string, released?: boolean }} */
export function parseOwner(text) {
  try {
    return Object(JSON.parse(text));
  } catch {
    return {}; // being written
  }
}
