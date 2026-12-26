import { keepSharedLines } from '../../src/utils/line-diff.js';

const keep = (...texts) =>
  keepSharedLines(...texts.map((text) => text.split(' ').join('\n'))).replaceAll('\n', ' ');

describe('keepSharedLines()', () => {
  test.each([
    // base, was, now, other, expected
    ['a replaced line', '1 2 3', 'A 2 3', '1 2 3', 'A 2 3', 'A 2 3'],
    ['next to one that only the other changed', '1 2 3', 'A 2 3', '1 2 3', 'A B 3', 'A 2 3'],
    ['next to one that goes', '1 2 3', 'A B 3', '1 2 3', 'A 2 3', 'A 2 3'],
    ['next to a new change', '1 2 3', 'A 2 3', '1 N 3', 'A 2 3', 'A N 3'],
    ['changed to something new', '1 2 3', 'A 2 3', 'N 2 3', 'A 2 3', 'N 2 3'],
    ['which the other has not', '1 2 3', 'A 2 3', '1 2 3', '1 2 3', '1 2 3'],
    ['added lines', '1 2', '1 A B 2', '1 2', '1 A B C 2', '1 A B 2'],
    ['one of the added lines', '1 2', '1 A B 2', '1 2', '1 B 2', '1 B 2'],
    ['a deleted line', '1 2 3', '1 3', '1 2 3', '1 3', '1 3'],
    ['a deleted line that the other has', '1 2 3', '1 3', '1 2 3', '1 2 3', '1 2 3'],
    ['lines from below both', '1 2 3', '1 2 3', '1 3', '1 2 Q', '1 3'],
    ['equal lines elsewhere', '1 2 3', '1 x 2 3', '1 2 3', '1 2 x 3', '1 2 3'],
    ['one line of a block', '1 2', '1 a b 2', '1 a 2', '1 a b 2', '1 a b 2'],
    ['a deleted line, and another change next to it', '1 2 3', '1 3', '1 2 3', '1 N', '1 3'],
  ])('%s', (_, base, was, now, other, expected) => {
    expect(keep(base, was, now, other)).toBe(expected);
  });
});
