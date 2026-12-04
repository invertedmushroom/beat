/** Deterministic seeded PRNG (mulberry32) with serializable 32-bit state for checkpoints. */
export interface SeededRng {
  /** Uniform float in [0, 1). */
  next(): number;
  /** Current uint32 internal state for checkpoint/snapshot persistence. */
  state(): number;
  /** Restore uint32 internal state from a checkpoint or snapshot. */
  setState(nextState: number): void;
  /** Uniform float in [min, max). */
  range(min: number, max: number): number;
  /** Uniform integer in [min, maxInclusive]. */
  int(min: number, maxInclusive: number): number;
}

export function normalizeSeed(seed: number): number {
  if (!Number.isFinite(seed)) return 1;
  return (Math.trunc(seed) >>> 0) || 1;
}

export function createSeededRng(seed: number): SeededRng {
  let state = normalizeSeed(seed);

  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };

  return {
    next,
    state: () => state >>> 0,
    setState: (nextState: number) => {
      state = Number.isFinite(nextState) ? (Math.trunc(nextState) >>> 0) : 1;
    },
    range: (min: number, max: number) => min + (max - min) * next(),
    int: (min: number, maxInclusive: number) => {
      const lo = Math.ceil(min);
      const hi = Math.floor(maxInclusive);
      if (hi <= lo) return lo;
      return lo + Math.floor(next() * (hi - lo + 1));
    },
  };
}
