/**
 * The order of those that wait for the lock of a repository (issue #249).
 *
 * Who waits for five seconds puts a file with a number in `.jj/repo/waiting`,
 * one higher than the highest there, and leaves a free lock to those with a lower number.
 *
 * That is only a courtesy. The lock itself does not need it, and older versions do not know it.
 * So a free lock is never left for long, and who cannot write here does not wait for anybody:
 * a file can stay behind, of a process that is suspended or a browser tab that is closed.
 */

import { isKnownDead, parseOwner, whoAmI } from '../utils/process-owner.js';
import { isBusy } from '../utils/settled.js';

/**
 * Who waits for less has no place. Each turn by the order goes to another process, which has to
 * notice it and read the files again. With an order after a second, 16 processes with short
 * commands needed twice as long in total.
 */
const SOON = 5000;
/** How often who waits says so... */
const SIGN = 500;
/** ...and after how long without that the others go on without it. */
const SILENT = 2500;
/** How long one call leaves a free lock to others, in total. They look for it every STEP. */
const COURTESY = 1000;
/** After so many that went before the first one, it is no use: they do not know the order. */
const PUSHED = 3;
const PLACE = /^\d{8}-/;

export class WaitingLine {
  /**
   * @param {any} fs
   * @param {string} repoDir
   * @param {string} id - Of who waits, for the name of the file
   * @param {number} timeout - How long it waits at most
   * @param {Map<string, string>} ignored - Places that nobody uses any more, with their text.
   *   One that could not be deleted is still there at the next call
   */
  constructor(fs, repoDir, id, timeout, ignored) {
    this.fs = fs;
    this.dir = `${repoDir}/waiting`;
    this.id = id;
    /** @type {string|null} */
    this.mine = null;
    /** What was last seen of those before this one, and for how long. @type {Map<string, any>} */
    this.seen = new Map();
    /** When it said last that it waits. */
    this.said = 0;
    this.signs = 0;
    this.ignored = ignored;
    /** How much longer it leaves a free lock to others. */
    this.courtesy = Math.min(COURTESY, timeout / 2);
    /** Who had the lock at the last look. @type {string[]} */
    this.holders = [];
    this.pushed = 0;
    /** @type {string|undefined} */
    this.passed = undefined;
    /** Whether it is the first or second one, so that it should look more often. */
    this.isNext = false;
    /** See probe(). @type {boolean|undefined} */
    this.isWritable = undefined;
    /** Whether it cannot have a place. */
    this.isOut = false;
  }

  /**
   * @param {number} waited
   * @param {number} step - The time since the last call
   * @returns {Promise<boolean>} Whether nobody else is before this one
   */
  async isFirst(waited, step) {
    if (this.isOut) return true;
    /** @type {string[]} */
    let places;
    try {
      places = (await this.fs.promises.readdir(this.dir))
        .filter((/** @type {string} */ name) => PLACE.test(name))
        .sort();
    } catch {
      places = []; // Nobody had to wait yet. Without the directory there is no order
    }
    const { mine } = this;
    const before = await this.look(mine ? places.filter((name) => name < mine) : places, step);
    if (waited >= SOON) await this.sign(places, waited);
    this.isNext = Boolean(mine) && before <= 1;
    return before === 0;
  }

  /**
   * The lock is free, and somebody is before this one.
   *
   * @param {number} step - The time since the last call
   * @returns {Promise<boolean>} Whether to leave it to them
   */
  async isPolite(step) {
    this.isWritable ??= await this.probe();
    if (!this.isWritable) return false;
    this.courtesy -= step;
    if (this.courtesy > 0) return true;
    // Who still waits would have taken it, or given a sign.
    for (const [name, { text, silent }] of this.seen) {
      if (silent > SIGN / 2) await this.ignore(name, text);
    }
    return false;
  }

  /**
   * See whether others, such as older versions, take the lock without waiting for their turn.
   *
   * @param {string[]} holders - The files in the directory of the lock
   */
  watch(holders) {
    const [first] = this.seen.keys();
    const isNew = (/** @type {string} */ id) => !this.holders.includes(id) && !first.endsWith(id);
    // The line was read before the holders. So the first one only counts as passed when it is
    // still there at the next look.
    if (first && first === this.passed) this.pushed++;
    const isPassed = first && this.holders.length > 0 && holders.some(isNew);
    this.passed = isPassed ? first : undefined;
    if (this.pushed >= PUSHED) this.courtesy = 0;
    this.holders = holders;
  }

  /**
   * @param {string[]} places
   * @param {number} step
   * @returns {Promise<number>} How many of them still wait
   */
  async look(places, step) {
    const last = this.seen;
    this.seen = new Map();
    for (const name of this.ignored.keys()) if (!places.includes(name)) this.ignored.delete(name);
    for (const name of places) {
      const file = `${this.dir}/${name}`;
      const text = await this.fs.promises.readFile(file, 'utf8').then(String, () => null);
      if (text === null || this.ignored.get(name) === text) continue;
      const silent = last.get(name)?.text === text ? last.get(name).silent + step : 0;
      // One that was only slow makes its file again, and has its old place.
      const owner = parseOwner(text);
      const isGone = owner.released || silent > SILENT || isKnownDead(owner);
      if (isGone) await this.ignore(name, text);
      else this.seen.set(name, { text, silent });
    }
    return this.seen.size;
  }

  /** @param {string[]} places @param {number} waited */
  async sign(places, waited) {
    if (this.mine && waited - this.said < SIGN) return;
    if (!this.mine) {
      const last = Math.max(0, ...places.map((name) => parseInt(name, 10)));
      this.mine = `${String(last + 1).padStart(8, '0')}-${this.id}`;
    }
    this.said = waited;
    const text = JSON.stringify({ ...whoAmI(), sign: ++this.signs });
    try {
      await this.fs.promises.mkdir(this.dir).catch(() => {});
      await this.fs.promises.writeFile(`${this.dir}/${this.mine}`, text, 'utf8');
    } catch {
      // Then it waits without a place, and for nobody: it could not delete one either.
      this.isOut = true;
    }
  }

  /** @returns {Promise<boolean>} Whether files can be made here, and so deleted */
  async probe() {
    const file = `${this.dir}/probe-${this.id}`;
    return await this.fs.promises.writeFile(file, '', 'utf8').then(
      async () => {
        await this.fs.promises.unlink(file).catch(() => {});
        return true;
      },
      () => false
    );
  }

  /** @param {string} name @param {string} text */
  async ignore(name, text) {
    this.ignored.set(name, text);
    await this.fs.promises.unlink(`${this.dir}/${name}`).catch(() => {});
  }

  /** When it has the lock, or waits no longer. */
  async leave() {
    if (!this.mine) return;
    const file = `${this.dir}/${this.mine}`;
    this.mine = null;
    const { promises } = this.fs;
    for (let tries = 0; tries < 5; tries++) {
      try {
        await promises.unlink(file);
        return;
      } catch (error) {
        // On Windows, another program that looks at it can prevent that for a moment.
        if (!isBusy(error)) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const isThere = await promises.stat(file).then(
      () => true,
      () => false
    );
    if (!isThere) return;
    await promises.writeFile(file, JSON.stringify({ released: true }), 'utf8').catch(() => {});
  }
}
