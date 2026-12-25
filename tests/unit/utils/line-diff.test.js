import { diffLines, mergeLines, unchangedLines } from '../../../src/utils/line-diff.js';

/** The same numbers in every run. */
const randomFrom = (seed) => {
  let state = seed;
  return (below) => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return (state >> 8) % below;
  };
};

describe('mergeLines()', () => {
  it.each([
    ['changes in different places', 'a\nb\nc\n', 'A\nb\nc\n', 'a\nb\nC\n', 'A\nb\nC\n'],
    ['changes in lines side by side', 'a\nb\n', 'A\nb\n', 'a\nB\n', 'A\nB\n'],
    ['an insertion above a change', 'a\nb\n', 'a\nB\n', 'n\na\nb\n', 'n\na\nB\n'],
    ['a deletion above a change', 'x\na\nb\n', 'x\na\nB\n', 'a\nb\n', 'a\nB\n'],
    ['the same line changed by both', 'a\nb\n', 'a\nown\n', 'a\ntheirs\n', 'a\nown\n'],
    ['one of two lines that theirs changed', 'a\nb\n', 'own\nb\n', 'A\nB\n', 'own\nB\n'],
    ['a deleted and a changed line', 'a\nb\nc\n', 'a\nc\n', 'a\nB\nc\n', 'a\nc\n'],
    ['lines added at the end by both', 'a\n', 'a\nown\n', 'a\ntheirs\n', 'a\ntheirs\nown\n'],
    ['the same line added by both', 'a\n', 'a\nn\n', 'a\nn\n', 'a\nn\n'],
    ['deletions at the end', 'a\nb\nc\n', 'a\nb\nc\nown\n', 'a\n', 'a\nown\n'],
    ['a final newline taken away', 'a\nb\n', 'a\nb', 'A\nb\n', 'A\nb'],
    ['an empty text', '', 'own\n', 'theirs\n', 'theirs\nown\n'],
  ])('%s', (_, base, own, theirs, expected) => {
    expect(mergeLines(base, own, theirs)).toBe(expected);
  });
});

describe('random texts', () => {
  const random = randomFrom(7);
  const text = () => Array.from({ length: random(12) }, () => 'abcdef'[random(6)]).join('\n');
  const changed = (from) => {
    const lines = from.split('\n');
    for (let i = random(4); i > 0; i--) {
      lines.splice(random(lines.length + 1), random(2), ...(random(3) ? [`n${random(9)}`] : []));
    }
    return lines.join('\n');
  };
  /** Length of the longest common subsequence, the slow and simple way. */
  const mostInCommon = (a, b) => {
    const row = new Array(b.length + 1).fill(0);
    for (const line of a) {
      let diagonal = 0;
      for (let j = 1; j <= b.length; j++) {
        const above = row[j];
        row[j] = line === b[j - 1] ? diagonal + 1 : Math.max(above, row[j - 1]);
        diagonal = above;
      }
    }
    return row[b.length];
  };

  it('a diff is right, and the shortest one', () => {
    for (let i = 0; i < 3000; i++) {
      const a = text().split('\n');
      const b = (random(3) ? changed(a.join('\n')) : text()).split('\n');
      const result = [];
      let next = 0;
      for (const { start, end, newStart, newEnd } of diffLines(a, b)) {
        result.push(...a.slice(next, start), ...b.slice(newStart, newEnd));
        next = end;
      }
      expect([...result, ...a.slice(next)]).toEqual(b);
      expect(unchangedLines(a, b).size).toBe(mostInCommon(a, b));
    }
  });

  it('a merge with an unchanged side is the other side', () => {
    for (let i = 0; i < 3000; i++) {
      const base = text();
      const other = random(3) ? changed(base) : text();
      expect(mergeLines(base, other, base)).toBe(other);
      expect(mergeLines(base, base, other)).toBe(other);
      expect(mergeLines(base, other, other)).toBe(other);
    }
  });

  it('a long text with many changes is compared too', () => {
    const a = Array.from({ length: 50000 }, (_, i) => `a${i}`);
    const b = a.map((line, i) => (i % 9 ? line : `b${i}`));
    expect(diffLines(a, b)).toHaveLength(Math.ceil(a.length / 9));
    expect(mergeLines(a.join('\n'), a.join('\n'), b.join('\n'))).toBe(b.join('\n'));
  });
});
