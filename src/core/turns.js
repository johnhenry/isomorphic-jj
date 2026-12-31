/**
 * The methods of one instance take turns (issue #227). They share the graph and the other
 * state in memory, so one that changes something runs alone. Methods that only read may run
 * together.
 *
 * Only calls from outside take a turn. What a method calls itself belongs to its turn, see
 * the end of repository.js. A method can also wait for code of the user, such as a merge driver,
 * and that code may call methods. They run inside of that turn, see aside().
 */

import { JJError } from '../utils/errors.js';

/** How long one look at the others waits, in milliseconds. */
const STEP = 1000;

/**
 * @typedef {{ isReading: boolean, start: () => void }} Turn
 * @typedef {{ waiting: Turn[], reading: number, isAlone: boolean, isOver: boolean }} Level
 */

export class Turns {
  /** @param {number} [timeout] - How long to wait when nothing goes on, in milliseconds */
  constructor(timeout = 60000) {
    this.timeout = timeout;
    /** Goes up with everything that happens, see goesOn(). */
    this.progress = 0;
    /**
     * Before a turn starts: null, or what has to be done first, while no method is at work.
     * @type {() => (() => Promise<void>)|null}
     */
    this.isDue = () => null;
    this.isPausing = false;
    /** New calls go to the last one. @type {Level[]} */
    this.levels = [];
    this.open();
  }

  /** @returns {Level} */
  open() {
    const level = { waiting: [], reading: 0, isAlone: false, isOver: false };
    this.levels.push(level);
    return level;
  }

  /**
   * Run `method` when it is its turn, in the order of the calls.
   *
   * @template T
   * @param {() => Promise<T>} method
   * @param {boolean} [isReading] - It may run together with others that read
   * @param {Level} [level]
   * @returns {Promise<T>}
   */
  async run(method, isReading = false, level = /** @type {Level} */ (this.levels.at(-1))) {
    await this.wait(level, isReading);
    try {
      return await method();
    } finally {
      if (isReading) level.reading--;
      else level.isAlone = false;
      this.next(level);
    }
  }

  /**
   * Wait for code of the user, in the turn of a method. What that code calls does not wait
   * for the turn, which would never end then.
   *
   * @template T
   * @param {() => Promise<T>} callback
   * @returns {Promise<T>}
   */
  async aside(callback) {
    const level = this.open();
    try {
      return await callback();
    } finally {
      // The method goes on when nothing runs beside it any more.
      do await this.run(async () => {}, false, level).catch(() => {});
      while (level.waiting.length > 0 || level.isAlone || level.reading > 0);
      level.isOver = true;
      while (this.levels.at(-1)?.isOver) this.levels.pop();
    }
  }

  /**
   * @param {Level} level
   * @param {boolean} isReading
   * @returns {Promise<void>}
   */
  wait(level, isReading) {
    return new Promise((resolve, reject) => {
      /** @type {any} */
      let timer;
      const turn = {
        isReading,
        start: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      let left = this.timeout;
      let { progress } = this;
      const step = Math.min(STEP, this.timeout / 10);
      const look = () => {
        // The others are not in the way as long as they get something done. When a method waits
        // for one that waits here, nothing happens any more.
        if (this.isPausing || this.progress !== progress) {
          ({ progress } = this);
          left = this.timeout;
        }
        // Like the lock of the repository, this counts its own steps and not the clock, which
        // goes on when the machine sleeps, or is too busy for the method that is at work.
        if (left > 0) {
          left -= step;
          timer = setTimeout(look, step);
          return;
        }
        level.waiting.splice(level.waiting.indexOf(turn), 1);
        this.next(level);
        reject(
          new JJError('LOCKED', 'Another method of this instance does not go on', {
            suggestion:
              'Try again when it is done, or wait longer with createJJ({ lockTimeout }). ' +
              'A method cannot end when it waits for code that calls another one',
          })
        );
      };
      level.waiting.push(turn);
      this.next(level);
      if (level.waiting.includes(turn)) look();
    });
  }

  /** A method got something done, so those that wait for it wait on. */
  goesOn() {
    this.progress++;
  }

  /**
   * @param {Level} level
   * @param {() => Promise<void>} method - Runs alone, before the next turn
   */
  async pause(level, method) {
    level.isAlone = true;
    this.isPausing = true;
    try {
      await method();
    } finally {
      this.isPausing = false;
      level.isAlone = false;
      this.next(level);
    }
  }

  /** @param {Level} level - Whose next turns start, if they can */
  next(level) {
    while (level.waiting.length > 0 && !level.isAlone) {
      const pause = level === this.levels[0] && this.isDue();
      if (pause) {
        // No more that read, so that those at work come to an end.
        if (level.reading === 0) this.pause(level, pause);
        return;
      }
      const [{ isReading, start }] = level.waiting;
      if (!isReading && level.reading > 0) return;
      level.waiting.shift();
      this.goesOn();
      if (isReading) level.reading++;
      else level.isAlone = true;
      start();
    }
  }
}
