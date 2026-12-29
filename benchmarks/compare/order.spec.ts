import { describe, expect, it } from '@jest/globals';
import { turnOrder, type Order } from './order.ts';

const rounds = (order: Order) =>
  Array.from({ length: 8 }, (_, round) =>
    Array.from({ length: 30 }, (_, slice) => turnOrder(order, round, slice)),
  );

const repeats = (order: Order) => {
  const counts = Array.from({ length: order.total }, () => 0);
  for (const round of rounds(order)) {
    const sequence = round.flat();
    sequence.slice(1).forEach((contender, i) => {
      if (contender === sequence[i]) {
        counts[contender]!++;
      }
    });
  }
  return counts;
};

describe('benchmark turn order', () => {
  const fetchOrder = { own: 2, total: 4, noRepeats: true };

  it.each([
    fetchOrder,
    { own: 1, total: 3, noRepeats: true },
    { own: 2, total: 3, noRepeats: false },
    { own: 2, total: 2, noRepeats: false },
  ])('runs every contender once per slice: %o', order => {
    for (const turns of rounds(order).flat()) {
      expect([...turns].sort()).toEqual(Array.from({ length: order.total }, (_, i) => i));
    }
  });

  it('never repeats a contender in a row for fetch', () => {
    expect(repeats(fetchOrder)).toEqual([0, 0, 0, 0]);
    expect(repeats({ own: 1, total: 3, noRepeats: true })).toEqual([0, 0, 0]);
  });

  it('keeps the PR next to its base and lets each go first equally often', () => {
    const slices = rounds(fetchOrder).flat();
    const offsets = slices.map(turns => turns.indexOf(1) - turns.indexOf(0));
    expect(offsets.every(offset => Math.abs(offset) === 1)).toBe(true);
    expect(offsets.filter(offset => offset === 1)).toHaveLength(slices.length / 2);
  });

  it('gives the PR and its base the same positions', () => {
    const slices = rounds(fetchOrder).flat();
    const positions = (contender: number) =>
      [0, 1, 2, 3].map(i => slices.filter(turns => turns[i] === contender).length);
    expect(positions(0)).toEqual(positions(1));
  });
});
