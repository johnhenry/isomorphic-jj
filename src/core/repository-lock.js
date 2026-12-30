/**
 * One lock for a repository, so that two processes, or two instances in one, do not change it
 * at the same moment (issue #146).
 *
 * Who wants the lock puts a file with a name of its own in `.jj/repo/lock`, and has the lock
 * when it is the only file there. Otherwise it takes its file away and tries again. That
 * needs nothing of the filesystem but that everybody sees the same files, so it works in a
 * browser too. While the lock is held, its file gets new content every second. One that no
 * longer does is of a process that was killed, and is removed.
 */

import { JJError } from '../utils/errors.js';
import { randomHex } from '../utils/id-generation.js';

const BEAT = 1000;
/** Without a beat for so long, the process is gone: one that this computer does not run... */
const DEAD = 3 * BEAT;
/** ...and any other. Long, because a process that does one big thing has no beat meanwhile. */
const SILENT = 30 * BEAT;
const STEP = 100;

/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @returns {{ pid?: number, host?: string }} Nothing in a browser */
const whoAmI = () => {
  const { process } = /** @type {any} */ (globalThis);
  const host = process?.getBuiltinModule?.('os')?.hostname();
  return host ? { pid: process.pid, host } : {};
};

/** @param {{ pid?: number, host?: string }} owner */
const isKnownDead = ({ pid, host }) => {
  if (!pid || host !== whoAmI().host) return false;
  try {
    /** @type {any} */ (globalThis).process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
};

export class RepositoryLock {
  /**
   * @param {any} fs
   * @param {string} dir - Repository directory
   * @param {number} [timeout] - How long to wait for another one, in milliseconds
   */
  constructor(fs, dir, timeout = 60000) {
    this.fs = fs;
    this.repoDir = `${dir}/.jj/repo`;
    this.dir = `${this.repoDir}/lock`;
    this.timeout = timeout;
    /** How many methods run. They share the lock. */
    this.users = 0;
    /** @type {Promise<string|null>|null} The file of the lock, null when there is none */
    this.held = null;
    /** @type {Promise<void>} */
    this.released = Promise.resolve();
    this.isBeating = false;
    /** @type {any} */
    this.timer = undefined;
    /** @type {Promise<void>} */
    this.beating = Promise.resolve();
  }

  /**
   * Run `method` while no other process or instance has the lock. Methods of this instance
   * that run at the same time, or in each other, share it.
   *
   * @template T
   * @param {() => Promise<T>} method
   * @returns {Promise<T>}
   */
  async run(method) {
    this.users++;
    try {
      this.held ??= this.released.then(() => this.take());
      await this.held;
      return await method();
    } finally {
      if (--this.users === 0) {
        const held = this.held;
        this.held = null;
        this.released = Promise.resolve(held).then(
          (file) => this.release(file),
          () => {}
        );
        await this.released;
      }
    }
  }

  /**
   * @param {string} [mine]
   * @returns {Promise<string[]>} The files of the others
   */
  async others(mine) {
    return (await this.fs.promises.readdir(this.dir)).filter(
      (/** @type {string} */ name) => name !== mine
    );
  }

  /**
   * @returns {Promise<string|null>} null when this repository cannot have a lock: there is none
   *   yet, or nothing can be written there
   */
  async take() {
    const { promises } = this.fs;
    const mine = randomHex(16);
    const file = `${this.dir}/${mine}`;
    /** What was last seen of each file, and for how long. @type {Map<string, any>} */
    let seen = new Map();
    let waited = 0;
    try {
      await promises.stat(`${this.repoDir}/store/graph.json`);
      await promises.mkdir(this.dir).catch((/** @type {any} */ error) => {
        if (error.code !== 'EEXIST') throw error;
      });
      for (;;) {
        let others = await this.others();
        if (others.length === 0) {
          await promises.writeFile(file, this.beat(0), 'utf8');
          others = await this.others(mine);
          if (others.length === 0) return this.keep(file);
          await promises.unlink(file);
        }
        const step = STEP * (0.5 + Math.random());
        /** @type {Map<string, any>} */
        const now = new Map();
        for (const name of others) {
          const text = await promises
            .readFile(`${this.dir}/${name}`, 'utf8')
            .then(String, () => null);
          if (text === null) continue;
          const before = seen.get(name);
          // Counted in steps, as the clock goes on while a computer sleeps.
          const silent = before?.text === text ? before.silent + step : 0;
          const owner = parse(text);
          if (silent > SILENT || (silent > DEAD && isKnownDead(owner))) {
            await promises.unlink(`${this.dir}/${name}`).catch(() => {});
          } else now.set(name, { text, silent, owner });
        }
        seen = now;
        if (waited > this.timeout) {
          const { pid } = [...seen.values()][0]?.owner ?? {};
          throw new JJError(
            'LOCKED',
            `Another ${pid ? `process (${pid})` : 'program'} is at work on this repository`,
            {
              path: this.dir,
              ...(pid && { pid }),
              suggestion:
                'Try again when it is done, or wait longer with createJJ({ lockTimeout })',
            }
          );
        }
        await sleep(step);
        waited += step;
      }
    } catch (error) {
      if (error.code === 'LOCKED') throw error;
      await promises.unlink(file).catch(() => {});
      return null;
    }
  }

  /** @param {number} n @returns {string} Content that is another one each time */
  beat(n) {
    return JSON.stringify({ ...whoAmI(), beat: n });
  }

  /** @param {string} file @returns {string} */
  keep(file) {
    let n = 0;
    const next = () => {
      this.timer = setTimeout(() => {
        this.beating = beat().catch(() => {});
      }, BEAT);
      this.timer.unref?.();
    };
    const beat = async () => {
      // Not again when somebody took it for dead, as another one can have the lock now.
      await this.fs.promises.stat(file);
      if (!this.isBeating) return;
      await this.fs.promises.writeFile(file, this.beat(++n), 'utf8');
      if (this.isBeating) next();
    };
    this.isBeating = true;
    next();
    return file;
  }

  /** @param {string|null} file */
  async release(file) {
    if (file === null) return;
    this.isBeating = false;
    clearTimeout(this.timer);
    await this.beating; // which would make the file again
    await this.fs.promises.unlink(file).catch(() => {});
  }
}

/** @param {string} text @returns {{ pid?: number, host?: string }} */
function parse(text) {
  try {
    return Object(JSON.parse(text));
  } catch {
    return {}; // being written
  }
}
