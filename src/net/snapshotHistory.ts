export const MAX_EXTRAPOLATION_SECONDS = 0.15;
export const MAX_SNAPSHOT_HISTORY = 12;
export type Timed<T> = {
  tick: number;
  value: T;
};

export function interpolateTimed<T>(
  history: Array<Timed<T>>,
  renderTick: number,
  tickRate: number,
  build: (older: T, newer: T, t: number, extrapolateSeconds?: number, spanSeconds?: number) => T,
): { value: T; extrapolating: boolean; extrapolatedSeconds: number } {
  const oldest = history[0];
  const newest = history[history.length - 1];
  if (!oldest || !newest || history.length === 1 || renderTick <= oldest.tick) {
    return { value: oldest?.value ?? newest.value, extrapolating: false, extrapolatedSeconds: 0 };
  }

  if (renderTick >= newest.tick) {
    const previous = history[history.length - 2] ?? newest;
    const extrapolatedSeconds = Math.min(MAX_EXTRAPOLATION_SECONDS, Math.max(0, (renderTick - newest.tick) / tickRate));
    return {
      value: build(previous.value, newest.value, 1, extrapolatedSeconds),
      extrapolating: extrapolatedSeconds > 0,
      extrapolatedSeconds,
    };
  }

  let older = oldest;
  let newer = newest;
  for (let index = 1; index < history.length; index += 1) {
    const candidate = history[index];
    if (candidate && candidate.tick >= renderTick) {
      older = history[index - 1] ?? oldest;
      newer = candidate;
      break;
    }
  }
  const span = Math.max(1, newer.tick - older.tick);
  return { value: build(older.value, newer.value, (renderTick - older.tick) / span, undefined, span / tickRate), extrapolating: false, extrapolatedSeconds: 0 };
}

export function ingestHistory<T>(history: Map<string, Array<Timed<T>>>, tick: number, values: T[], id: (value: T) => string): void {
  const live = new Set<string>();
  for (const value of values) {
    const key = id(value);
    live.add(key);
    const samples = history.get(key) ?? [];
    samples.push({ tick, value: { ...value } });
    trimHistory(samples);
    history.set(key, samples);
  }
  for (const key of history.keys()) if (!live.has(key)) history.delete(key);
}

export function trimHistory<T>(history: Array<Timed<T>>): void {
  while (history.length > MAX_SNAPSHOT_HISTORY) {
    history.shift();
  }
}

