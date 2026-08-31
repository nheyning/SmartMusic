import { describe, expect, it } from 'vitest';
import { DEFAULT_DANCER_CONFIG, DancerTracker } from './dancer.js';
import type { BiometricSample } from './types.js';

function sample(overrides: Partial<BiometricSample> & { deviceId?: string } = {}): BiometricSample {
  return {
    deviceId: overrides.deviceId ?? 'watch-1',
    sentAt: 0,
    heartRate: null,
    hrvMs: null,
    skinTempC: null,
    motion: { intensity: 0, cadenceBpm: null, cadenceConfidence: 0, jerk: 0, vertical: 0 },
    zone: null,
    battery: 1,
    ...overrides,
  };
}

/** Feeds a tracker a steady stream for `seconds`, one sample per second. */
function feed(
  tracker: DancerTracker,
  seconds: number,
  make: (second: number) => Partial<BiometricSample>,
  trackBpm: number | null = 128,
  startAt = 0,
): number {
  let now = startAt;
  for (let second = 0; second < seconds; second += 1) {
    now = startAt + second * 1000;
    tracker.ingest(sample(make(second)), now, trackBpm);
  }
  return now;
}

describe('DancerTracker', () => {
  const dancing = {
    intensity: 0.7,
    cadenceBpm: 64,
    cadenceConfidence: 0.9,
    jerk: 0.35,
    vertical: 0.5,
  };

  it("normalises arousal against each wearer's own baseline", () => {
    // Two people at the same relative effort but very different resting rates
    // must read as comparably aroused, otherwise body type dominates the mix.
    const calmResting = 52;
    const highResting = 88;

    const a = new DancerTracker('a');
    const b = new DancerTracker('b');

    let now = feed(a, 400, () => ({ heartRate: calmResting }));
    now = feed(a, 400, () => ({ heartRate: calmResting + 30, motion: dancing }), 128, now + 1000);

    let now2 = feed(b, 400, () => ({ heartRate: highResting }));
    now2 = feed(b, 400, () => ({ heartRate: highResting + 30, motion: dancing }), 128, now2 + 1000);

    const arousalA = a.snapshot(now).arousal;
    const arousalB = b.snapshot(now2).arousal;

    expect(arousalA).toBeGreaterThan(0.4);
    expect(arousalB).toBeGreaterThan(0.4);
    expect(Math.abs(arousalA - arousalB)).toBeLessThan(0.12);
  });

  it('learns a resting baseline only while the wearer is still', () => {
    const tracker = new DancerTracker('a');
    const now = feed(tracker, 600, () => ({ heartRate: 150, motion: dancing }));
    const state = tracker.snapshot(now);
    // A watch that joins mid-dance must not record 150 bpm as resting, or this
    // wearer would read as calm for the rest of the night.
    expect(state.baselineHeartRate).toBeLessThan(110);
    expect(state.arousal).toBeGreaterThan(0.7);
  });

  it('settles the baseline onto the true resting rate once the wearer stops', () => {
    const tracker = new DancerTracker('a');
    let now = feed(tracker, 300, () => ({ heartRate: 150, motion: dancing }));
    now = feed(tracker, 900, () => ({ heartRate: 96 }), 128, now + 1000);
    const state = tracker.snapshot(now);
    expect(state.baselineHeartRate).toBeGreaterThan(90);
    expect(state.baselineHeartRate).toBeLessThan(100);
    expect(state.arousal).toBeLessThan(0.2);
  });

  it('scores entrainment high for half-time movement and low for an unrelated tempo', () => {
    const locked = new DancerTracker('locked');
    const lostNow = feed(
      locked,
      60,
      () => ({
        motion: {
          intensity: 0.7,
          cadenceBpm: 64,
          cadenceConfidence: 0.9,
          jerk: 0.3,
          vertical: 0.4,
        },
      }),
      128,
    );
    expect(locked.snapshot(lostNow).entrainment).toBeGreaterThan(0.6);

    const adrift = new DancerTracker('adrift');
    const adriftNow = feed(
      adrift,
      60,
      () => ({
        motion: {
          intensity: 0.7,
          cadenceBpm: 101,
          cadenceConfidence: 0.9,
          jerk: 0.3,
          vertical: 0.4,
        },
      }),
      128,
    );
    expect(adrift.snapshot(adriftNow).entrainment).toBeLessThan(0.2);
  });

  it('reports no entrainment for someone standing still', () => {
    const tracker = new DancerTracker('still');
    const now = feed(tracker, 60, () => ({
      motion: { intensity: 0.02, cadenceBpm: 64, cadenceConfidence: 0.9, jerk: 0, vertical: 0 },
    }));
    expect(tracker.snapshot(now).entrainment).toBeLessThan(0.1);
  });

  it('still produces arousal for a motion-only watch', () => {
    const tracker = new DancerTracker('motion-only');
    const now = feed(tracker, 120, () => ({
      heartRate: null,
      motion: { intensity: 0.9, cadenceBpm: 128, cadenceConfidence: 0.8, jerk: 0.5, vertical: 0.6 },
    }));
    expect(tracker.snapshot(now).arousal).toBeGreaterThan(0.5);
  });

  it('marks a device stale and decays its weight after the dropout window', () => {
    const tracker = new DancerTracker('gone');
    const now = feed(tracker, 10, () => ({ motion: { ...sample().motion, intensity: 0.6 } }));
    expect(tracker.snapshot(now).stale).toBe(false);

    const later = now + DEFAULT_DANCER_CONFIG.dropoutMs + 1;
    expect(tracker.snapshot(later).stale).toBe(true);
    expect(tracker.snapshot(later).weight).toBeLessThan(1);
    expect(tracker.snapshot(now + DEFAULT_DANCER_CONFIG.dropoutMs * 3).weight).toBe(0);
  });

  it('accumulates exertion while dancing and recovers while resting', () => {
    const tracker = new DancerTracker('tired');
    let now = feed(tracker, 900, () => ({
      heartRate: 160,
      motion: {
        intensity: 0.95,
        cadenceBpm: 128,
        cadenceConfidence: 0.9,
        jerk: 0.5,
        vertical: 0.6,
      },
    }));
    const peak = tracker.snapshot(now).exertion;
    expect(peak).toBeGreaterThan(0.5);

    now = feed(tracker, 900, () => ({ heartRate: 70, motion: sample().motion }), 128, now + 1000);
    expect(tracker.snapshot(now).exertion).toBeLessThan(peak);
  });

  it('de-weights a watch that is nearly out of battery', () => {
    const tracker = new DancerTracker('flat');
    const now = feed(tracker, 10, () => ({
      battery: 0.05,
      motion: { ...sample().motion, intensity: 0.5 },
    }));
    expect(tracker.snapshot(now).weight).toBeLessThan(1);
  });
});
