import { describe, expect, it } from 'vitest';
import { VirtualCrowd, VirtualDancer, randomTaste } from './virtual-crowd.js';
import { createRandom } from './math.js';
import { mapCrowdToMusic } from './mapping.js';
import { emptyCrowdState } from './crowd.js';
import { biometricSampleSchema } from './types.js';
import type { DancerTaste } from './virtual-crowd.js';
import type { MusicParams, MusicSection } from './types.js';

function musicAt(bpm: number, overrides: Partial<MusicParams> = {}): MusicParams {
  const base = mapCrowdToMusic({
    crowd: { ...emptyCrowdState(0), dancers: 20, energy: 0.7, movement: 0.7 },
    plan: {
      section: 'groove' as MusicSection,
      startedAtBar: 0,
      lengthBars: 32,
      barsElapsed: 0,
      barsLeft: 32,
      progress: 0,
      tension: 0.4,
      energyBias: 0,
      reason: 'test',
    },
    directive: { bpmRange: { min: bpm, max: bpm } },
    offsets: {},
    barIndex: 0,
    sessionId: 'crowd-test',
    previous: null,
  });
  return { ...base, bpm, ...overrides };
}

const taste = (overrides: Partial<DancerTaste> = {}): DancerTaste => ({
  ...randomTaste(createRandom(1)),
  ...overrides,
});

/** Runs one dancer against fixed music for `seconds`. */
function hold(
  dancer: VirtualDancer,
  params: MusicParams | null,
  seconds: number,
  crowdMovement = 0.5,
) {
  for (let i = 0; i < seconds * 4; i += 1) dancer.update(params, crowdMovement, 250);
}

describe('VirtualDancer', () => {
  it('moves more to music that matches its taste', () => {
    const preferences = taste({
      preferredBpm: 124,
      bpmTolerance: 4,
      stamina: 0.9,
      noveltyAppetite: 0,
    });

    const liked = new VirtualDancer({ deviceId: 'a', taste: preferences, seed: 1 });
    hold(liked, musicAt(124), 180);

    const disliked = new VirtualDancer({ deviceId: 'b', taste: preferences, seed: 1 });
    hold(disliked, musicAt(150), 180);

    expect(liked.currentEnjoyment).toBeGreaterThan(disliked.currentEnjoyment + 0.15);
    expect(liked.currentMovement).toBeGreaterThan(disliked.currentMovement);
  });

  it('gets bored when nothing changes', () => {
    const restless = new VirtualDancer({
      deviceId: 'a',
      taste: taste({ preferredBpm: 126, bpmTolerance: 10, noveltyAppetite: 0.95, stamina: 1 }),
      seed: 2,
    });
    const params = musicAt(126);
    hold(restless, params, 120);
    const early = restless.currentEnjoyment;
    hold(restless, params, 900);
    expect(restless.currentEnjoyment).toBeLessThan(early);
  });

  it('stops moving when the music stops', () => {
    const dancer = new VirtualDancer({ deviceId: 'a', taste: taste(), seed: 3 });
    hold(dancer, musicAt(126), 120);
    expect(dancer.currentMovement).toBeGreaterThan(0.1);
    hold(dancer, null, 120, 0);
    expect(dancer.currentMovement).toBeLessThan(0.1);
  });

  it('emits samples that pass the wire schema', () => {
    const dancer = new VirtualDancer({ deviceId: 'a', taste: taste(), seed: 4, zone: 'floor' });
    hold(dancer, musicAt(128), 60);
    for (const t of [0, 1000, 60_000]) {
      const parsed = biometricSampleSchema.safeParse(dancer.sample(t, 128));
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    }
  });

  it('reports a motion-only watch as having no pulse data', () => {
    const dancer = new VirtualDancer({
      deviceId: 'a',
      taste: taste(),
      seed: 5,
      hasHeartRate: false,
    });
    hold(dancer, musicAt(128), 60);
    const sample = dancer.sample(0, 128);
    expect(sample.heartRate).toBeNull();
    expect(sample.motion.intensity).toBeGreaterThan(0);
  });

  it('dances on the beat when it likes the music and drifts when it does not', () => {
    const preferences = taste({
      preferredBpm: 128,
      bpmTolerance: 4,
      stamina: 0.9,
      noveltyAppetite: 0,
    });

    const locked = new VirtualDancer({ deviceId: 'a', taste: preferences, seed: 6 });
    hold(locked, musicAt(128), 180);
    const lockedCadence = locked.sample(0, 128).motion.cadenceBpm ?? 0;
    expect([64, 128].some((target) => Math.abs(lockedCadence - target) < 6)).toBe(true);

    // A dancer who is not into it falls back to their own rhythm. The per-sample
    // cadence carries noise, so compare the average rather than one reading.
    const adrift = new VirtualDancer({ deviceId: 'b', taste: preferences, seed: 6 });
    hold(adrift, musicAt(155), 180, 0.1);
    const readings: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const cadence = adrift.sample(i * 1000, 155).motion.cadenceBpm;
      if (cadence != null) readings.push(cadence);
    }
    if (readings.length > 20) {
      const mean = readings.reduce((a, b) => a + b, 0) / readings.length;
      expect(Math.abs(mean - 155 / 2)).toBeGreaterThan(Math.abs(mean - 128 / 2));
    }
  });

  it('raises heart rate behind movement, not with it', () => {
    const dancer = new VirtualDancer({
      deviceId: 'a',
      taste: taste({
        restingHeartRate: 60,
        heartRateReserve: 90,
        preferredBpm: 126,
        bpmTolerance: 12,
      }),
      seed: 7,
    });
    hold(dancer, musicAt(126), 5);
    const early = dancer.sample(0, 126);
    hold(dancer, musicAt(126), 240);
    const late = dancer.sample(0, 126);
    expect(late.heartRate as number).toBeGreaterThan(early.heartRate as number);
    expect(late.skinTempC as number).toBeGreaterThan(early.skinTempC as number);
  });
});

describe('VirtualCrowd', () => {
  it('builds a room of distinct people', () => {
    const crowd = new VirtualCrowd({ size: 20, seed: 8 });
    expect(crowd.dancers.length).toBe(20);
    const ids = new Set(crowd.dancers.map((dancer) => dancer.deviceId));
    expect(ids.size).toBe(20);
    const tempos = new Set(crowd.dancers.map((dancer) => dancer.taste.preferredBpm));
    expect(tempos.size).toBeGreaterThan(10);
  });

  it('applies taste overrides to everyone, for targeted experiments', () => {
    const crowd = new VirtualCrowd({ size: 10, seed: 9, tasteOverrides: { preferredBpm: 121 } });
    for (const dancer of crowd.dancers) expect(dancer.taste.preferredBpm).toBe(121);
  });

  it('is reproducible for a given seed', () => {
    const a = new VirtualCrowd({ size: 8, seed: 10 });
    const b = new VirtualCrowd({ size: 8, seed: 10 });
    for (let i = 0; i < 40; i += 1) {
      a.update(musicAt(128), 250);
      b.update(musicAt(128), 250);
    }
    expect(a.samples(0, 128)).toEqual(b.samples(0, 128));
  });

  it('spreads the room across zones', () => {
    const crowd = new VirtualCrowd({ size: 40, seed: 11, zones: ['front', 'back'] });
    const zones = new Set(crowd.dancers.map((dancer) => dancer.zone));
    expect(zones).toEqual(new Set(['front', 'back']));
  });

  it('lifts mean enjoyment for music the room agrees on', () => {
    const overrides = { preferredBpm: 122, bpmTolerance: 4, stamina: 0.9, noveltyAppetite: 0.05 };
    const matched = new VirtualCrowd({ size: 25, seed: 12, tasteOverrides: overrides });
    const mismatched = new VirtualCrowd({ size: 25, seed: 12, tasteOverrides: overrides });

    for (let i = 0; i < 600; i += 1) {
      matched.update(musicAt(122), 250);
      mismatched.update(musicAt(148), 250);
    }
    expect(matched.meanEnjoyment).toBeGreaterThan(mismatched.meanEnjoyment + 0.2);
  });
});
