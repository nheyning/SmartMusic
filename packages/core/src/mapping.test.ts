import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAPPING_CONFIG,
  buildPrompt,
  knobDelta,
  knobVector,
  mapCrowdToMusic,
  noteName,
} from './mapping.js';
import { emptyCrowdState } from './crowd.js';
import { TUNABLE_KNOBS } from './types.js';
import type { SectionPlan } from './director.js';
import type { CrowdState, DjDirective, MusicParams, MusicSection } from './types.js';

function crowd(overrides: Partial<CrowdState> = {}): CrowdState {
  return { ...emptyCrowdState(0), dancers: 30, ...overrides };
}

function plan(section: MusicSection, overrides: Partial<SectionPlan> = {}): SectionPlan {
  return {
    section,
    startedAtBar: 0,
    lengthBars: 16,
    barsElapsed: 0,
    barsLeft: 16,
    progress: 0,
    tension: 0.4,
    energyBias: 0,
    reason: 'test',
    ...overrides,
  };
}

function map(
  overrides: {
    crowd?: CrowdState;
    plan?: SectionPlan;
    directive?: DjDirective;
    previous?: MusicParams | null;
    barIndex?: number;
    offsets?: Partial<Record<(typeof TUNABLE_KNOBS)[number], number>>;
  } = {},
): MusicParams {
  return mapCrowdToMusic({
    crowd: overrides.crowd ?? crowd(),
    plan: overrides.plan ?? plan('groove'),
    directive: overrides.directive ?? {},
    offsets: overrides.offsets ?? {},
    barIndex: overrides.barIndex ?? 0,
    sessionId: 'test-session',
    previous: overrides.previous ?? null,
  });
}

describe('mapCrowdToMusic', () => {
  it('keeps every knob inside 0..1 for extreme inputs', () => {
    const extremes: CrowdState[] = [
      crowd({ energy: 1, movement: 1, arousal: 1, cohesion: 1, entrainment: 1, exertion: 1 }),
      crowd({ energy: 0, movement: 0, arousal: 0, cohesion: 0, entrainment: 0, exertion: 0 }),
      crowd({ dancers: 0 }),
    ];

    for (const state of extremes) {
      for (const section of [
        'intro',
        'groove',
        'build',
        'drop',
        'breakdown',
        'cooldown',
      ] as const) {
        const params = map({ crowd: state, plan: plan(section, { progress: 1, tension: 1 }) });
        for (const knob of TUNABLE_KNOBS) {
          expect(params[knob], `${section}/${knob}`).toBeGreaterThanOrEqual(0);
          expect(params[knob], `${section}/${knob}`).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it('asks for more energy from a room that is already lifting', () => {
    const flat = map({ crowd: crowd({ energy: 0.5 }) });
    const rising = map({
      crowd: crowd({ energy: 0.5, trend: { energy: 0.02, movement: 0.01, arousal: 0.01 } }),
    });
    expect(rising.energy).toBeGreaterThan(flat.energy);
  });

  it('holds a neutral groove when nobody is on the floor', () => {
    const params = map({ crowd: crowd({ dancers: 0 }) });
    expect(params.energy).toBeGreaterThan(0.2);
    expect(params.energy).toBeLessThan(0.6);
  });

  it('strips the bass through a build and slams it back on the drop', () => {
    const hot = crowd({ energy: 0.8, movement: 0.8 });
    const buildStart = map({ crowd: hot, plan: plan('build', { progress: 0 }) });
    const buildEnd = mapCrowdToMusic({
      crowd: hot,
      plan: plan('build', { progress: 1, tension: 1 }),
      directive: {},
      offsets: {},
      barIndex: 16,
      sessionId: 'test-session',
      // Slew limiting means the build has to be walked to its end.
      previous: { ...buildStart, bassWeight: 0.2 },
    });
    expect(buildEnd.bassWeight).toBeLessThan(buildStart.bassWeight);

    const drop = map({ crowd: hot, plan: plan('drop', { tension: 1 }) });
    expect(drop.bassWeight).toBeGreaterThan(buildEnd.bassWeight);
  });

  it('respects the DJ tempo range', () => {
    const bpmRange = { min: 100, max: 108 };
    for (const energy of [0, 0.25, 0.5, 0.75, 1]) {
      const params = map({ crowd: crowd({ energy, movement: energy }), directive: { bpmRange } });
      expect(params.bpm).toBeGreaterThanOrEqual(bpmRange.min);
      expect(params.bpm).toBeLessThanOrEqual(bpmRange.max);
    }
  });

  it('limits how fast the tempo may move between bars', () => {
    const previous = map({ crowd: crowd({ energy: 0.1 }) });
    const next = map({ crowd: crowd({ energy: 1, movement: 1 }), previous });
    expect(Math.abs(next.bpm - previous.bpm)).toBeLessThanOrEqual(
      DEFAULT_MAPPING_CONFIG.maxBpmDeltaPerBar + 1e-6,
    );
  });

  it('limits how fast a knob may move between bars', () => {
    const previous = map({ crowd: crowd({ energy: 0.05, movement: 0.05 }) });
    const next = map({
      crowd: crowd({ energy: 1, movement: 1, entrainment: 1, cohesion: 1 }),
      previous,
    });
    const deltas = knobDelta(knobVector(next), knobVector(previous));
    for (const knob of TUNABLE_KNOBS) {
      expect(Math.abs(deltas[knob]), knob).toBeLessThanOrEqual(
        DEFAULT_MAPPING_CONFIG.maxKnobDeltaPerBar + 1e-6,
      );
    }
  });

  it('moves toward the tempo the crowd is actually dancing at when they are not locked in', () => {
    const state = crowd({ energy: 0.5, movement: 0.6, entrainment: 0.05, cadenceBpm: 65 });
    const withCadence = map({ crowd: state });
    const withoutCadence = map({ crowd: { ...state, cadenceBpm: null } });
    // 65 movements per minute folds to 130 BPM, above what this energy asks for.
    expect(withCadence.bpm).toBeGreaterThan(withoutCadence.bpm);
  });

  it('ignores crowd cadence once the room is locked in', () => {
    const base = crowd({ energy: 0.5, movement: 0.6, cadenceBpm: 65 });
    const locked = map({ crowd: { ...base, entrainment: 0.95 } });
    const noCadence = map({ crowd: { ...base, entrainment: 0.95, cadenceBpm: null } });
    expect(locked.bpm).toBeCloseTo(noCadence.bpm, 5);
  });

  it('earns rhythmic liberties: swing and syncopation follow entrainment and cohesion', () => {
    const stiff = map({ crowd: crowd({ entrainment: 0, cohesion: 0 }) });
    const locked = map({ crowd: crowd({ entrainment: 1, cohesion: 1 }) });
    expect(locked.swing).toBeGreaterThan(stiff.swing);
    expect(locked.syncopation).toBeGreaterThan(stiff.syncopation);
  });

  it('lets the DJ pin the energy regardless of the room', () => {
    const params = map({
      crowd: crowd({ energy: 0.95, movement: 0.95 }),
      directive: { targetEnergy: 0.2, crowdInfluence: 1 },
    });
    expect(params.energy).toBeLessThan(0.35);
  });

  it('follows the crowd less when crowd influence is turned down', () => {
    const hot = crowd({ energy: 0.95, movement: 0.95 });
    const following = map({ crowd: hot, directive: { crowdInfluence: 1 } });
    const ignoring = map({ crowd: hot, directive: { crowdInfluence: 0 } });
    expect(following.energy).toBeGreaterThan(ignoring.energy);
  });

  it('applies learner offsets and still clamps', () => {
    const base = map({ crowd: crowd({ energy: 0.5 }) });
    const nudged = map({ crowd: crowd({ energy: 0.5 }), offsets: { bassWeight: 0.25 } });
    expect(nudged.bassWeight).toBeGreaterThan(base.bassWeight);

    const absurd = map({ crowd: crowd({ energy: 0.5 }), offsets: { bassWeight: 99 } });
    expect(absurd.bassWeight).toBeLessThanOrEqual(1);
  });

  it('lets the tempo knob nudge the tempo without escaping the DJ range', () => {
    const bpmRange = { min: 120, max: 128 };
    // Mid-range energy, so there is headroom in both directions.
    const room = crowd({ energy: 0.55, movement: 0.55 });
    const neutral = map({ crowd: room, directive: { bpmRange } });
    const faster = map({ crowd: room, directive: { bpmRange }, offsets: { tempoBias: 0.25 } });
    const slower = map({ crowd: room, directive: { bpmRange }, offsets: { tempoBias: -0.25 } });

    expect(faster.bpm).toBeGreaterThan(neutral.bpm);
    expect(slower.bpm).toBeLessThan(neutral.bpm);
    for (const params of [faster, slower]) {
      expect(params.bpm).toBeGreaterThanOrEqual(bpmRange.min);
      expect(params.bpm).toBeLessThanOrEqual(bpmRange.max);
    }
  });

  it('is a pure function of its inputs, so a set can be replayed', () => {
    const args = { crowd: crowd({ energy: 0.42, movement: 0.5 }), barIndex: 37 };
    expect(map(args)).toEqual(map(args));
  });

  it('walks the key by fifths rather than at random', () => {
    const roots = new Set<number>();
    for (const barIndex of [0, 64, 128, 192]) roots.add(map({ barIndex }).root);
    expect(roots.size).toBeGreaterThan(1);
    for (const root of roots) expect([0, 7, 2, 9, 4, 11, 5]).toContain(root);
  });

  it('opens a breakdown up harmonically', () => {
    const params = map({ plan: plan('breakdown'), directive: { mode: 'minor' } });
    expect(params.mode).toBe('dorian');
  });
});

describe('buildPrompt', () => {
  it('carries tempo, key, section and the DJ style words', () => {
    const params = map({
      crowd: crowd({ energy: 0.9, movement: 0.9 }),
      plan: plan('drop', { tension: 1 }),
    });
    const prompt = buildPrompt(params, crowd({ dancers: 120, cohesion: 0.8 }), {
      style: 'raw warehouse techno',
    });

    expect(prompt).toContain('raw warehouse techno');
    expect(prompt).toContain(`${Math.round(params.bpm)} BPM`);
    expect(prompt).toContain('full drop');
    expect(prompt).toContain('120');
    expect(prompt).toContain('moving as one');
  });

  it('describes a quiet section differently from a peak', () => {
    const quiet = map({ plan: plan('breakdown') });
    const peak = map({
      crowd: crowd({ energy: 1, movement: 1 }),
      plan: plan('drop', { tension: 1 }),
    });
    expect(quiet.prompt).not.toBe(peak.prompt);
    expect(quiet.prompt).toContain('breakdown');
  });
});

describe('noteName', () => {
  it('names pitch classes', () => {
    expect(noteName(0)).toBe('C');
    expect(noteName(7)).toBe('G');
    expect(noteName(12)).toBe('C');
    expect(noteName(-1)).toBe('B');
  });
});
