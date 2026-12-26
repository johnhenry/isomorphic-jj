/**
 * Line diff and three-way merge of texts.
 *
 * A text is split at each `\n`, so one that ends with a newline has an empty last
 * line. Joining the lines always gives the same text again.
 */

/**
 * Lines `start` to `end` (not included) of the old text became lines `newStart` to
 * `newEnd` of the new one.
 *
 * @typedef {{ start: number, end: number, newStart: number, newEnd: number }} Hunk
 */

/** Steps after which the rest of a very different text counts as one hunk. */
const MAX_STEPS = 2000;

/**
 * The pairs of equal lines of a shortest diff, by the algorithm of Myers.
 *
 * @param {string[]} a
 * @param {string[]} b
 * @returns {Array<[number, number]>} Empty when the texts are too different
 */
function matchLines(a, b) {
  const most = Math.min(a.length + b.length, MAX_STEPS);
  const furthest = new Int32Array(2 * most + 3);
  const at = most + 1; // of diagonal 0
  /** @type {Int32Array[]} */
  const trace = [];
  for (let step = 0; step <= most; step++) {
    trace.push(furthest.slice(at - step - 1, at + step + 2));
    for (let k = -step; k <= step; k += 2) {
      const down = k === -step || (k !== step && furthest[at + k - 1] < furthest[at + k + 1]);
      let x = down ? furthest[at + k + 1] : furthest[at + k - 1] + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      furthest[at + k] = x;
      if (x >= a.length && x - k >= b.length) return walkBack(trace, a.length, b.length);
    }
  }
  return [];
}

/**
 * @param {Int32Array[]} trace - Per step, how far each diagonal was before it
 * @param {number} x
 * @param {number} y
 * @returns {Array<[number, number]>}
 */
function walkBack(trace, x, y) {
  /** @type {Array<[number, number]>} */
  const pairs = [];
  for (let step = trace.length - 1; step > 0; step--) {
    const before = (/** @type {number} */ k) => trace[step][k + step + 1];
    const k = x - y;
    const down = k === -step || (k !== step && before(k - 1) < before(k + 1));
    const startX = down ? before(k + 1) : before(k - 1) + 1;
    while (x > startX) pairs.push([--x, --y]);
    if (down) y--;
    else x--;
  }
  while (x > 0) pairs.push([--x, --y]);
  return pairs.reverse();
}

/**
 * @param {string[]} a
 * @param {string[]} b
 * @returns {Hunk[]} In order. As many lines replaced by as many are one hunk per line
 */
export function diffLines(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  const longest = Math.min(a.length, b.length) - start;
  while (end < longest && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const last = [a.length - end, b.length - end];

  /** @type {Hunk[]} */
  const hunks = [];
  let [x, y] = [start, start];
  const add = (/** @type {number} */ toX, /** @type {number} */ toY) => {
    if (toX - x === toY - y) {
      for (; x < toX; x++, y++) {
        if (a[x] === b[y]) continue; // after MAX_STEPS
        hunks.push({ start: x, end: x + 1, newStart: y, newEnd: y + 1 });
      }
    } else {
      hunks.push({ start: x, end: toX, newStart: y, newEnd: toY });
    }
  };
  for (const [i, j] of matchLines(a.slice(start, last[0]), b.slice(start, last[1]))) {
    add(start + i, start + j);
    [x, y] = [start + i + 1, start + j + 1];
  }
  add(last[0], last[1]);
  return hunks;
}

/**
 * @param {string[]} a
 * @param {string[]} b
 * @returns {Map<number, number>} Index in `b` -> index in `a`, of the lines in both
 */
export function unchangedLines(a, b) {
  const pairs = new Map();
  let [x, y] = [0, 0];
  for (const hunk of [
    ...diffLines(a, b),
    { start: a.length, end: 0, newStart: b.length, newEnd: 0 },
  ]) {
    while (y < hunk.newStart) pairs.set(y++, x++);
    [x, y] = [hunk.end, hunk.newEnd];
  }
  return pairs;
}

/**
 * Do to `theirs` what was done to `base` to get `own`. Where both changed the same
 * lines, `own` is taken. What both inserted at the same place is kept, `theirs` first.
 *
 * @param {string} base
 * @param {string} own
 * @param {string} theirs
 * @returns {string}
 */
export function mergeLines(base, own, theirs) {
  const [baseLines, ownLines, theirLines] = [base, own, theirs].map((text) => text.split('\n'));
  const sides = [
    { hunks: diffLines(baseLines, theirLines), lines: theirLines },
    { hunks: diffLines(baseLines, ownLines), lines: ownLines },
  ];
  const [others, mine] = sides.map((side) => side.hunks);
  const isInsertion = (/** @type {Hunk} */ hunk) => hunk.start === hunk.end;
  /** @type {string[]} */
  const result = [];
  let done = 0; // lines of base

  while (others.length > 0 || mine.length > 0) {
    // The next hunk, an insertion before what follows it, and all that overlap it.
    const [other, one] = [others[0], mine[0]];
    const start = Math.min(other?.start ?? Infinity, one?.start ?? Infinity);
    const first = sides.find(({ hunks }) => hunks[0]?.start === start && isInsertion(hunks[0]));
    let end = first ? start : start + 1;
    /** @type {Hunk[][]} */
    const taken = [[], []];
    if (first) {
      taken[sides.indexOf(first)].push(/** @type {Hunk} */ (first.hunks.shift()));
    }
    for (let found = !first; found;) {
      found = false;
      sides.forEach(({ hunks }, i) => {
        while (hunks[0]?.start < end) {
          const hunk = /** @type {Hunk} */ (hunks.shift());
          taken[i].push(hunk);
          end = Math.max(end, hunk.end);
          found = true;
        }
      });
    }

    const side = taken[1].length > 0 ? 1 : 0;
    const part = [];
    let next = start;
    for (const hunk of taken[side]) {
      part.push(...baseLines.slice(next, hunk.start));
      part.push(...sides[side].lines.slice(hunk.newStart, hunk.newEnd));
      next = hunk.end;
    }
    result.push(...baseLines.slice(done, start));
    done = end;
    // Both inserted the same here: once is enough.
    const again = first && side === 0 && one?.start === start && isInsertion(one);
    if (again && part.join('\n') === ownLines.slice(one.newStart, one.newEnd).join('\n')) continue;
    result.push(...part, ...baseLines.slice(next, end));
  }
  return [...result, ...baseLines.slice(done)].join('\n');
}

/**
 * Leave out of what was done to `was` to get `now` the lines that only went back to `base`,
 * where `other` still has them as in `was`.
 *
 * @param {string} base
 * @param {string} was
 * @param {string} now
 * @param {string} other
 * @returns {string} `now`, with those lines as in `was`
 */
export function keepSharedLines(base, was, now, other) {
  const [baseLines, wasLines, nowLines, otherLines] = [base, was, now, other].map((text) =>
    text.split('\n')
  );
  /** @type {(lines: string[]) => Array<{ start: number, end: number, lines: string[], id: string }>} */
  const changesTo = (lines) =>
    diffLines(wasLines, lines).flatMap(({ start, end, newStart, newEnd }) => {
      const change = lines.slice(newStart, newEnd);
      // Lines that went are one change each, as replaced ones are.
      const parts =
        change.length > 0
          ? [{ start, end }]
          : Array.from({ length: end - start }, (_, i) => ({
              start: start + i,
              end: start + i + 1,
            }));
      return parts.map((part) => ({
        ...part,
        lines: change,
        id: JSON.stringify([part.start, part.end, change]),
      }));
    });
  const back = new Set(changesTo(baseLines).map(({ id }) => id));
  const others = diffLines(wasLines, otherLines);
  const isShared = (/** @type {{ start: number, end: number }} */ { start, end }) =>
    !others.some((hunk) => {
      if (start < end) return hunk.start < end && hunk.end > start;
      // Lines come back here. The other text can have them in a hunk that begins or ends here.
      const isLonger = hunk.newEnd - hunk.newStart !== hunk.end - hunk.start;
      return isLonger && hunk.start <= start && hunk.end >= start;
    });

  /** @type {string[]} */
  const result = [];
  let done = 0;
  for (const change of changesTo(nowLines)) {
    if (back.has(change.id) && isShared(change)) continue;
    result.push(...wasLines.slice(done, change.start), ...change.lines);
    done = change.end;
  }
  return [...result, ...wasLines.slice(done)].join('\n');
}
