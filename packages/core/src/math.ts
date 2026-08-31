/** Small numeric helpers shared by the biometric and music layers. */

export function clamp(value: number, min = 0, max = 1): number {
  if (Number.isNaN(value)) return min;
  return value < min ? min : value > max ? max : value;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Maps `value` from [inMin, inMax] onto [outMin, outMax], clamped to the output range. */
export function mapRange(
  value: number,
  inMin: number,
  inMax: number,
  outMin: number,
  outMax: number,
): number {
  if (inMax === inMin) return outMin;
  const t = (value - inMin) / (inMax - inMin);
  return clamp(outMin + (outMax - outMin) * t, Math.min(outMin, outMax), Math.max(outMin, outMax));
}

/**
 * Exponentially weighted moving average with a time constant expressed in
 * milliseconds, so it behaves correctly with the irregular sample intervals a
 * watch radio produces.
 */
export function ewma(
  previous: number | null,
  sample: number,
  dtMs: number,
  timeConstantMs: number,
): number {
  if (previous === null || !Number.isFinite(previous)) return sample;
  if (timeConstantMs <= 0) return sample;
  const alpha = 1 - Math.exp(-Math.max(0, dtMs) / timeConstantMs);
  return previous + alpha * (sample - previous);
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

export function stdDev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mu = mean(values);
  let acc = 0;
  for (const value of values) acc += (value - mu) ** 2;
  return Math.sqrt(acc / (values.length - 1));
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  if (sorted.length % 2 === 1) return sorted[mid] as number;
  return ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** Euclidean norm of a vector. */
export function norm(values: readonly number[]): number {
  let acc = 0;
  for (const value of values) acc += value * value;
  return Math.sqrt(acc);
}

/**
 * Distance between two tempos in a musical sense: a dancer moving at 64 steps
 * per minute against a 128 BPM track is perfectly in time, just on half notes.
 * Returns the smallest relative error across common metric ratios.
 */
export function tempoDistance(cadenceBpm: number, trackBpm: number): number {
  if (cadenceBpm <= 0 || trackBpm <= 0) return 1;
  const ratios = [0.25, 1 / 3, 0.5, 2 / 3, 1, 1.5, 2, 3, 4];
  let best = Number.POSITIVE_INFINITY;
  for (const ratio of ratios) {
    const target = trackBpm * ratio;
    best = Math.min(best, Math.abs(cadenceBpm - target) / target);
  }
  return clamp(best, 0, 1);
}

/** Deterministic 32-bit string hash, used for stable seeds and device colours. */
export function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Mulberry32: tiny seeded PRNG so simulations and scores are reproducible. */
export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
