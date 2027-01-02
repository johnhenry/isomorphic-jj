/**
 * One lock for a repository, so that two processes, or two instances in one, do not change it
 * at the same moment (issue #146).
 *
 * Who wants the lock puts a file with a name of its own in `.jj/repo/lock`, and has the lock
 * when it is the only file there. Otherwise it takes its file away and tries again. That
 * needs nothing of the filesystem but that everybody sees the same files, so it works in a
 * browser too. While the lock is held, its file gets new content every second. One that no
 * longer does is of a process that was killed, and is removed. Who gets it next: see WaitingLine.
 */

import { JJError } from '../utils/errors.js';
import { randomHex } from '../utils/id-generation.js';
import { isMetadataError } from '../utils/metadata-fs.js';
import { isKnownDead, parseOwner, whoAmI } from '../utils/process-owner.js';
import { isBusy } from '../utils/settled.js';
import { WaitingLine } from './waiting-line.js';

const BEAT = 1000;
/** Without a beat for so long, the process is gone: one that this computer does not run... */
const DEAD = 3 * BEAT;
/** ...and any other. Long, because a process that does one big thing has no beat meanwhile. */
const SILENT = 30 * BEAT;
const STEP = 100;
/** For the first two of the line. The others leave the lock to them, and lose the time that
 *  these do not look. */
const STEP_OF_NEXT = 10;
/** After so long, methods that wait here let another process at the repository first. */
const LONG = 3 * BEAT;
/** How long to try again when the filesystem fails, for example with too many open files. */
const PATIENCE = 5 * BEAT;
/** The disk is full. */
const FULL = ['ENOSPC', 'EDQUOT'];
/** The lock cannot be written. The graph may well be, for example when root made the lock. */
const DENIED = ['EROFS', 'EACCES', 'EPERM'];

/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    /** How many of them change something. */
    this.changing = 0;
    /** @type {Promise<string|JJError|null>|null} The file of the lock. An error when it cannot
     *  be written, null when there is no repository yet */
    this.held = null;
    /** While methods read without the lock: why nothing may be written. @type {Error|null} */
    this.refusal = null;
    /** @type {Promise<void>} */
    this.released = Promise.resolve();
    this.isBeating = false;
    /** When it got the lock. */
    this.since = 0;
    /** @type {any} */
    this.timer = undefined;
    /** @type {Promise<void>} */
    this.beating = Promise.resolve();
    /** While init() makes the repository. */
    this.isNew = false;
    /** Whether the file that take() makes can be there. */
    this.isMade = false;
    /** See WaitingLine. @type {Map<string, string>} */
    this.ignored = new Map();
    /** Who only reads does not wait again for a lock that was denied. */
    this.isDenied = false;
  }

  /**
   * Run `method` while no other process or instance has the lock. Methods of this instance
   * that run at the same time, or in each other, share it.
   *
   * @template T
   * @param {() => Promise<T>} method
   * @param {boolean} [isReading] - Go on when the lock cannot be written. Nothing else is
   *   written then either, see `refusal`
   * @returns {Promise<T>}
   */
  async run(method, isReading = false) {
    const start = Date.now();
    for (;;) {
      const held = await this.share(isReading);
      try {
        if (!(held instanceof JJError)) return await method();
        const { code, isShort } = held.context;
        if (isReading) {
          // What the filesystem says when all of `.jj` is like that: who reads goes on.
          this.refusal ??= code ? Object.assign(new Error(held.message), { code }) : held;
          return await method();
        }
        // Somebody who reads did not try for long. Try again when that one is done.
        if (!isShort || Date.now() - start > this.patience()) throw held;
      } finally {
        await this.leave(isReading);
      }
      await sleep(STEP / 2);
    }
  }

  /** @returns {number} How long to try again when the filesystem fails */
  patience() {
    return Math.min(PATIENCE, this.timeout);
  }

  /**
   * @param {boolean} isReading
   * @returns {Promise<string|JJError|null>} See take(). leave() has to follow
   */
  async share(isReading) {
    this.users++;
    if (!isReading) this.changing++;
    try {
      this.held ??= this.released.then(() => this.take());
      return await this.held;
    } catch (error) {
      await this.leave(isReading);
      throw error;
    }
  }

  /**
   * For init(), in run(): take the lock although there is no repository yet. From then on the
   * others see the directory of the lock, and wait. `.jj/repo` has to be there.
   *
   * @returns {Promise<void>}
   */
  async begin() {
    if ((await this.held) !== null) return;
    this.isNew = true;
    try {
      this.held = this.take();
      const held = await this.held;
      if (held instanceof JJError) throw held;
    } finally {
      this.isNew = false;
    }
  }

  /** @returns {boolean} Whether it is time to let others at the repository */
  isLong() {
    return this.isBeating && Date.now() - this.since > LONG;
  }

  /**
   * Give the lock back for a moment, and take it again. Only while no method is at work. Those
   * that share the lock wait in run() until it is there again, or get the error.
   *
   * @returns {Promise<void>}
   */
  async letOthersIn() {
    const { held } = this;
    this.held = (async () => {
      await this.release(await held);
      // Longer than the others wait between two looks.
      await sleep(2 * STEP);
      return await this.take();
    })();
    await this.held.catch(() => {});
  }

  /** @param {boolean} isReading */
  async leave(isReading) {
    if (!isReading) this.changing--;
    if (--this.users === 0) {
      const held = this.held;
      this.held = null;
      this.refusal = null;
      this.released = Promise.resolve(held).then(
        (file) => this.release(file),
        () => {}
      );
      await this.released;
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
   * @returns {Promise<string|JJError|null>} null when there is no repository yet. An error when
   *   the lock cannot be written
   */
  async take() {
    const id = randomHex(16);
    const file = `${this.dir}/${id}`;
    const line = new WaitingLine(this.fs, this.repoDir, id, this.timeout, this.ignored);
    /** What was last seen of each file, and for how long. @type {Map<string, any>} */
    const seen = new Map();
    let waited = 0;
    let failed = 0;
    let denied = 0;
    /** The time since the last look. */
    let step = STEP;
    let last = performance.now();
    this.isMade = false;
    try {
      for (;;) {
        try {
          if (!this.isNew && !(await this.hasRepository())) return null;
          const isFirst = await line.isFirst(waited, step);
          let stoodBack = false;
          const isPolite = async () => (stoodBack = !isFirst && (await line.isPolite(step)));
          if (await this.tryToTake(file, seen, step, isPolite)) {
            this.isDenied = false;
            return this.keep(file);
          }
          line.watch([...seen.keys()]);
          failed = 0;
          if (!stoodBack) denied = 0; // Otherwise it did not try to write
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
        } catch (error) {
          if (error.code === 'LOCKED') throw error;
          // The repository is somewhere else, and guardMetadata() lets nobody read or write here.
          if (error.code === 'NOT_MAIN_WORKSPACE') return null;
          if (isMetadataError(error)) return error;
          if (FULL.includes(error.code)) {
            return new JJError('STORAGE_WRITE_FAILED', `The disk is full: ${error.message}`, {
              path: this.dir,
              code: error.code,
              originalError: error.message,
              suggestion: 'Nothing was changed. Make room, and try again',
            });
          }
          // Windows says so for a moment too, while another program looks at a file. Who changes
          // something waits for that.
          if (DENIED.includes(error.code)) {
            denied += step;
            const isShort = this.changing === 0;
            const isOver = isShort ? this.isDenied || denied > 2 * STEP : denied > this.patience();
            if (error.code === 'EROFS' || isOver) {
              this.isDenied = true;
              return new JJError(
                'STORAGE_WRITE_FAILED',
                `The lock in ${this.dir} cannot be written: ${error.message}`,
                {
                  path: this.dir,
                  code: error.code,
                  isShort: isShort && error.code !== 'EROFS',
                  originalError: error.message,
                  suggestion:
                    `Nothing was changed. Look at the owner and the rights of ${this.dir}: ` +
                    'they are of another user when a command ran with sudo, for example',
                }
              );
            }
          } else if ((failed += step) > this.patience()) {
            throw new JJError(
              'LOCKED',
              `The lock of this repository cannot be taken: ${error.message}`,
              {
                path: this.dir,
                originalError: error.message,
                suggestion: 'Nothing was changed. Try again when the cause is gone',
              }
            );
          }
        }
        const pause = (line.isNext ? STEP_OF_NEXT : STEP) * (0.5 + Math.random());
        await sleep(pause);
        const now = performance.now();
        // Looking takes time too, on a slow disk much more than the pause. With a limit, as the
        // clock can go on while a computer sleeps, and the others gave no sign meanwhile either.
        step = Math.min(Math.max(now - last, pause), 3 * STEP);
        last = now;
        waited += step;
      }
    } finally {
      await line.leave();
      if (!this.isBeating && this.isMade) await this.drop(file);
    }
  }

  /**
   * Take the file of this instance away. On Windows, another program that looks at it can
   * prevent that for a moment. The others would wait for it as long as this process lives.
   *
   * @param {string} file
   * @returns {Promise<void>}
   */
  async drop(file) {
    const { promises } = this.fs;
    for (let waited = 0; waited < PATIENCE; waited += STEP / 2) {
      let isMomentary = false;
      try {
        await promises.unlink(file);
        return;
      } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EROFS'].includes(error.code)) return;
        // Nobody can work here until somebody has repaired that.
        if (isMetadataError(error)) return;
        isMomentary = isBusy(error);
        // Only these say that it is gone. It can be there when looking at it is denied too.
        const isGone = await promises.stat(file).then(
          () => false,
          (/** @type {any} */ one) => ['ENOENT', 'ENOTDIR'].includes(one.code)
        );
        if (isGone) return;
      }
      if (waited >= PATIENCE / 10) {
        const text = JSON.stringify({ released: true });
        const isWritten = promises.writeFile(file, text, 'utf8').then(
          () => true,
          () => false
        );
        if ((await isWritten) || !isMomentary) return;
      }
      await sleep(STEP / 2);
    }
  }

  /** @returns {Promise<boolean>} Whether there is one, so that it can have a lock */
  async hasRepository() {
    // On Windows, graph.json can be gone or denied for a moment while another process replaces
    // it (issue #224). That one has the lock, so the directory of it is there, and it stays.
    for (const place of ['store/graph.json', 'lock']) {
      try {
        await this.fs.promises.stat(`${this.repoDir}/${place}`);
        return true;
      } catch (error) {
        // Whether something can be written there turns out with the file of the lock.
        if (DENIED.includes(error.code)) return true;
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
      }
    }
    return false;
  }

  /**
   * @param {string} file - Of this instance
   * @param {Map<string, any>} seen - Gets what the others wrote
   * @param {number} step - The time since the last call
   * @param {() => Promise<boolean>} isPolite - Whether it leaves a free lock to others
   * @returns {Promise<boolean>} Whether this instance has the lock now
   */
  async tryToTake(file, seen, step, isPolite) {
    const { promises } = this.fs;
    const mine = file.split('/').at(-1);
    await promises.mkdir(this.dir).catch((/** @type {any} */ error) => {
      if (error.code !== 'EEXIST') throw error;
    });
    let others = await this.others(mine);
    if (others.length === 0 && !(await isPolite())) {
      const { isMade } = this;
      this.isMade = true;
      try {
        await promises.writeFile(file, this.beat(0), 'utf8');
      } catch (error) {
        // It was not made. After another error, such as a full disk, it can be there, but empty.
        if (DENIED.includes(error.code)) this.isMade = isMade;
        throw error;
      }
      others = await this.others(mine);
      if (others.length === 0) return true;
      await this.drop(file);
    }
    const before = new Map(seen);
    seen.clear();
    for (const name of others) {
      const text = await promises.readFile(`${this.dir}/${name}`, 'utf8').then(String, () => null);
      const last = before.get(name);
      if (text === null) {
        // Gone, or it cannot be read now: that says nothing about its owner.
        if (last) seen.set(name, last);
        continue;
      }
      // Counted in steps, as the clock goes on while a computer sleeps.
      const silent = last?.text === text ? last.silent + step : 0;
      const owner = parseOwner(text);
      if (owner.released || silent > SILENT || (silent > DEAD && isKnownDead(owner))) {
        await promises.unlink(`${this.dir}/${name}`).catch(() => {});
      } else seen.set(name, { text, silent, owner });
    }
    return false;
  }

  /** @param {number} n @returns {string} Content that is another one each time */
  beat(n) {
    return JSON.stringify({ ...whoAmI(), beat: n });
  }

  /** @param {string} file @returns {string} */
  keep(file) {
    const { promises } = this.fs;
    let n = 0;
    const next = () => {
      this.timer = setTimeout(() => {
        this.beating = beat();
      }, BEAT);
      this.timer.unref?.();
    };
    const beat = async () => {
      try {
        // Not again when somebody took it for dead, as another one can have the lock now.
        await promises.stat(file);
        if (!this.isBeating) return;
        await promises.writeFile(file, this.beat(++n), 'utf8');
      } catch (error) {
        if (!this.isBeating) return;
        if (error.code === 'ENOENT') {
          console.warn(
            'Another program took over the lock of this repository, as this one gave no sign ' +
              'for 30 seconds. Both may have changed it at the same moment. ' +
              'operations.list() shows what was done'
          );
          return;
        }
        // Too many open files, for example: the next one can work.
      }
      if (this.isBeating) next();
    };
    this.isBeating = true;
    this.since = Date.now();
    next();
    return file;
  }

  /** @param {string|JJError|null} file */
  async release(file) {
    if (typeof file !== 'string') return;
    this.isBeating = false;
    clearTimeout(this.timer);
    await this.beating; // which would make the file again
    await this.drop(file);
  }
}
