export interface Order {
  /** The first `own` contenders are the PR and its base. */
  own: number;
  total: number;
  noRepeats: boolean;
}

/**
 * The PR and the base always run next to each other, because that comparison has the
 * least room for noise. Every second turn is reversed, so neither of them gains from
 * running later while the JIT is still improving. The competitors move around them.
 */
export function turnOrder(order: Order, round: number, slice: number): number[] {
  if (order.noRepeats) {
    return rotatingOrder(order, round, slice);
  }
  const turn = round + (slice >> 1);
  const own = Array.from({ length: order.own }, (_, i) => i);
  const count = order.total - own.length;
  const others = Array.from({ length: count }, (_, i) => own.length + ((turn + i) % count));
  const before = turn % (others.length + 1);
  const turns = [...others.slice(0, before), ...own, ...others.slice(before)];
  return slice % 2 ? turns.reverse() : turns;
}

/**
 * The PR and its base stay next to each other and swap places in every slice. The blocks
 * rotate by one per slice, so the contender that ended a slice does not start the next.
 */
function rotatingOrder(order: Order, round: number, slice: number): number[] {
  const own = Array.from({ length: order.own }, (_, i) => i);
  if ((round + slice) % 2) {
    own.reverse();
  }
  const others = Array.from({ length: order.total - own.length }, (_, i) => [own.length + i]);
  if (round % 2) {
    others.reverse();
  }
  const blocks = [own, ...others];
  const start = (round + slice) % blocks.length;
  return [...blocks.slice(start), ...blocks.slice(0, start)].flat();
}
