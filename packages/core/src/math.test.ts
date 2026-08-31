import { describe, expect, it } from 'vitest';
import { clamp, createRandom, ewma, hashString, mapRange, median, tempoDistance } from './math.js';

describe('clamp', () => {
  it('bounds values and neutralises NaN', () => {
    expect(clamp(1.5)).toBe(1);
    expect(clamp(-2)).toBe(0);
    expect(clamp(0.4)).toBeCloseTo(0.4);
    expect(clamp(Number.NaN)).toBe(0);
    expect(clamp(Number.NaN, -1, 1)).toBe(-1);
  });
});

describe('mapRange', () => {
  it('maps and clamps to the output range', () => {
    expect(mapRange(5, 0, 10, 0, 100)).toBe(50);
    expect(mapRange(-5, 0, 10, 0, 100)).toBe(0);
    expect(mapRange(15, 0, 10, 0, 100)).toBe(100);
  });

  it('survives a degenerate input range', () => {
    expect(mapRange(5, 3, 3, 7, 9)).toBe(7);
  });
});

describe('ewma', () => {
  it('adopts the first sample outright', () => {
    expect(ewma(null, 12, 1000, 5000)).toBe(12);
  });

  it('reaches ~63% of a step after one time constant', () => {
    const result = ewma(0, 1, 5000, 5000);
    expect(result).toBeCloseTo(1 - Math.exp(-1), 5);
  });

  it('is time-aware: a longer gap moves further', () => {
    const short = ewma(0, 1, 500, 5000);
    const long = ewma(0, 1, 4000, 5000);
    expect(long).toBeGreaterThan(short);
  });

  it('treats a zero-length time constant as a passthrough', () => {
    expect(ewma(0, 0.7, 100, 0)).toBe(0.7);
  });
});

describe('tempoDistance', () => {
  it('treats half-time movement as perfectly in time', () => {
    expect(tempoDistance(64, 128)).toBeCloseTo(0, 6);
    expect(tempoDistance(128, 128)).toBeCloseTo(0, 6);
  });

  it('reports a large distance for an unrelated tempo', () => {
    expect(tempoDistance(101, 128)).toBeGreaterThan(0.1);
  });

  it('handles nonsense input without throwing', () => {
    expect(tempoDistance(0, 128)).toBe(1);
    expect(tempoDistance(120, 0)).toBe(1);
  });
});

describe('median', () => {
  it('handles odd and even lengths', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBe(0);
  });
});

describe('createRandom', () => {
  it('is deterministic for a given seed', () => {
    const a = createRandom(42);
    const b = createRandom(42);
    const seriesA = [a(), a(), a()];
    const seriesB = [b(), b(), b()];
    expect(seriesA).toEqual(seriesB);
    for (const value of seriesA) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});

describe('hashString', () => {
  it('is stable and differs between inputs', () => {
    expect(hashString('set:1')).toBe(hashString('set:1'));
    expect(hashString('set:1')).not.toBe(hashString('set:2'));
  });
});
