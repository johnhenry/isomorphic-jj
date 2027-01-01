/**
 * The order of those that wait for the lock of a repository (issue #249).
 *
 * Who waits for a second puts a file with a number in `.jj/repo/waiting`, one higher than the
 * highest there. Nobody tries to take the lock while somebody with a lower number waits. This
 * is only about the order: the lock itself does not need it, and older versions, which do not
 * know it, still wait for the lock.
 */

import { isKnownDead, parseOwner, whoAmI } from '../utils/process-owner.js';

/** Who waits for less has no place. Commands that follow each other fast do not need one. */
const SOON = 1000;
/** How often who waits says so... */
const SIGN = 500;
/** ...and after how long without that the others go on without it. */
const SILENT = 2500;
const PLACE = /^\d{8}-/;

export class WaitingLine {
  /**
   * @param {any} fs
   * @param {string} repoDir
   * @param {string} id - Of who waits, for the name of the file
   */
  constructor(fs, repoDir, id) {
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
  }

  /**
   * @param {number} waited
   * @param {number} step - The time since the last call
   * @returns {Promise<boolean>} Whether nobody else is before this one
   */
  async isFirst(waited, step) {
    /** @type {string[]} */
    let places;
    try {
      places = (await this.fs.promises.readdir(this.dir)).filter((/** @type {string} */ name) =>
        PLACE.test(name)
      );
    } catch {
      places = []; // Nobody had to wait yet. Without the directory there is no order
    }
    const { mine } = this;
    const before = await this.look(mine ? places.filter((name) => name < mine) : places, step);
    if (waited >= SOON) await this.sign(places, waited);
    return before === 0;
  }

  /**
   * @param {string[]} places
   * @param {number} step
   * @returns {Promise<number>} How many of them still wait
   */
  async look(places, step) {
    const last = this.seen;
    this.seen = new Map();
    for (const name of places) {
      const file = `${this.dir}/${name}`;
      const text = await this.fs.promises.readFile(file, 'utf8').then(String, () => null);
      if (text === null) continue;
      const silent = last.get(name)?.text === text ? last.get(name).silent + step : 0;
      // One that was only slow makes its file again, and has its old place.
      if (silent > SILENT || isKnownDead(parseOwner(text))) await this.remove(name);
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
      // Then it waits without a place.
    }
  }

  /** When it has the lock, or waits no longer. */
  async leave() {
    if (this.mine) await this.remove(this.mine);
    this.mine = null;
  }

  /** @param {string} name */
  async remove(name) {
    await this.fs.promises.unlink(`${this.dir}/${name}`).catch(() => {});
  }
}
