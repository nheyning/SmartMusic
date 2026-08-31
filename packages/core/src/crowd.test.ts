import { describe, expect, it } from 'vitest';
import { CrowdAggregator, DEFAULT_CROWD_CONFIG, emptyCrowdState } from './crowd.js';
import type { BiometricSample } from './types.js';

function makeSample(
  deviceId: string,
  intensity: number,
  extras: Partial<BiometricSample> = {},
): BiometricSample {
  return {
    deviceId,
    sentAt: 0,
    heartRate: 120,
    hrvMs: 40,
    skinTempC: 34,
    motion: {
      intensity,
      cadenceBpm: 64,
      cadenceConfidence: 0.9,
      jerk: 0.3,
      vertical: 0.5,
    },
    zone: null,
    battery: 1,
    ...extras,
  };
}

/** Runs the aggregator for `seconds`, one sample per device per second. */
function run(
  aggregator: CrowdAggregator,
  seconds: number,
  makeSamples: (second: number) => BiometricSample[],
  trackBpm: number | null = 128,
  startAt = 0,
) {
  let result = aggregator.tick(startAt);
  for (let second = 0; second < seconds; second += 1) {
    const now = startAt + second * 1000;
    for (const sample of makeSamples(second)) aggregator.ingest(sample, now, trackBpm);
    result = aggregator.tick(now);
  }
  return result;
}

describe('emptyCrowdState', () => {
  it('is a valid zeroed reading', () => {
    const state = emptyCrowdState(1000);
    expect(state.t).toBe(1000);
    expect(state.dancers).toBe(0);
    expect(state.energy).toBe(0);
    expect(state.zones).toEqual([]);
  });
});

describe('CrowdAggregator', () => {
  it('reports an empty room rather than throwing', () => {
    const aggregator = new CrowdAggregator();
    const { crowd } = aggregator.tick(0);
    expect(crowd.dancers).toBe(0);
    expect(crowd.meanHeartRate).toBeNull();
  });

  it('raises energy as the floor moves harder', () => {
    const calm = new CrowdAggregator();
    const wild = new CrowdAggregator();
    const ids = ['a', 'b', 'c', 'd', 'e'];

    const calmResult = run(calm, 60, () => ids.map((id) => makeSample(id, 0.15)));
    const wildResult = run(wild, 60, () => ids.map((id) => makeSample(id, 0.9)));

    expect(wildResult.crowd.energy).toBeGreaterThan(calmResult.crowd.energy + 0.2);
    expect(wildResult.crowd.dancers).toBe(5);
  });

  it('scores cohesion higher when everyone moves alike', () => {
    const together = new CrowdAggregator();
    const scattered = new CrowdAggregator();
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];

    const togetherResult = run(together, 60, () => ids.map((id) => makeSample(id, 0.6)));
    const scatteredResult = run(scattered, 60, () =>
      ids.map((id, index) => makeSample(id, index % 2 === 0 ? 0.95 : 0.16)),
    );

    expect(togetherResult.crowd.cohesion).toBeGreaterThan(0.85);
    expect(scatteredResult.crowd.cohesion).toBeLessThan(0.6);
  });

  it('counts people standing still as resting, not as absent', () => {
    const aggregator = new CrowdAggregator();
    const { crowd } = run(aggregator, 60, () => [
      makeSample('a', 0.8),
      makeSample('b', 0.8),
      makeSample('c', 0.01),
      makeSample('d', 0.01),
    ]);
    expect(crowd.dancers).toBe(4);
    expect(crowd.resting).toBe(2);
  });

  it('exposes a positive energy trend for a room warming up', () => {
    const aggregator = new CrowdAggregator();
    const ids = ['a', 'b', 'c', 'd'];
    const { crowd } = run(aggregator, 120, (second) =>
      ids.map((id) => makeSample(id, Math.min(0.9, 0.1 + second * 0.008))),
    );
    expect(crowd.trend.energy).toBeGreaterThan(0);
    expect(crowd.trend.movement).toBeGreaterThan(0);
  });

  it('drops devices that stop reporting', () => {
    const aggregator = new CrowdAggregator();
    const ids = ['a', 'b', 'c', 'd'];
    const last = run(aggregator, 30, () => ids.map((id) => makeSample(id, 0.7)));
    expect(last.crowd.dancers).toBe(4);

    const laterNow = last.crowd.t + DEFAULT_CROWD_CONFIG.dancer.dropoutMs * 3;
    const { crowd } = aggregator.tick(laterNow);
    expect(crowd.dancers).toBe(0);
  });

  it('forgets devices entirely after the retention window', () => {
    const aggregator = new CrowdAggregator();
    run(aggregator, 10, () => [makeSample('a', 0.5)]);
    expect(aggregator.deviceCount).toBe(1);
    aggregator.tick(DEFAULT_CROWD_CONFIG.forgetAfterMs + 20_000);
    expect(aggregator.deviceCount).toBe(0);
  });

  it('removes a device on request, for consent withdrawal', () => {
    const aggregator = new CrowdAggregator();
    run(aggregator, 10, () => [makeSample('a', 0.5), makeSample('b', 0.5)]);
    aggregator.remove('a');
    const { crowd } = aggregator.tick(10_000);
    expect(crowd.dancers).toBe(1);
    expect(aggregator.deviceCount).toBe(1);
  });

  it('only reports a zone once it holds enough people to be anonymous', () => {
    const aggregator = new CrowdAggregator();
    const { crowd } = run(aggregator, 30, () => [
      makeSample('a', 0.8, { zone: 'floor' }),
      makeSample('b', 0.8, { zone: 'floor' }),
      makeSample('c', 0.8, { zone: 'floor' }),
      makeSample('d', 0.2, { zone: 'booth' }),
    ]);

    const reported = crowd.zones.map((zone) => zone.zone);
    expect(reported).toContain('floor');
    expect(reported).not.toContain('booth');
  });

  it('reads entrainment from cadence agreement with the track', () => {
    const locked = new CrowdAggregator();
    const adrift = new CrowdAggregator();
    const ids = ['a', 'b', 'c', 'd'];

    const lockedResult = run(locked, 60, () =>
      ids.map((id) =>
        makeSample(id, 0.7, { motion: { intensity: 0.7, cadenceBpm: 64, cadenceConfidence: 0.9 } }),
      ),
    );
    const adriftResult = run(adrift, 60, () =>
      ids.map((id) =>
        makeSample(id, 0.7, {
          motion: { intensity: 0.7, cadenceBpm: 103, cadenceConfidence: 0.9 },
        }),
      ),
    );

    expect(lockedResult.crowd.entrainment).toBeGreaterThan(0.6);
    expect(adriftResult.crowd.entrainment).toBeLessThan(0.2);
    // Same movement, worse timing: the room reads as lower energy.
    expect(lockedResult.crowd.energy).toBeGreaterThan(adriftResult.crowd.energy);
  });
});
