import { describe, expect, it } from 'vitest';
import { SCALE_INTERVALS, barDurationMs, generateBar } from './score.js';
import { mapCrowdToMusic } from './mapping.js';
import { emptyCrowdState } from './crowd.js';
import type { Instrument, MusicParams, MusicSection, ScoreBar } from './types.js';

function params(overrides: Partial<MusicParams> = {}): MusicParams {
  const base = mapCrowdToMusic({
    crowd: { ...emptyCrowdState(0), dancers: 30, energy: 0.6, movement: 0.6 },
    plan: {
      section: 'groove',
      startedAtBar: 0,
      lengthBars: 32,
      barsElapsed: 0,
      barsLeft: 32,
      progress: 0,
      tension: 0.4,
      energyBias: 0,
      reason: 'test',
    },
    directive: {},
    offsets: {},
    barIndex: 0,
    sessionId: 'score-test',
    previous: null,
  });
  return { ...base, ...overrides };
}

function bar(overrides: Partial<MusicParams> = {}, barIndex = 0, sectionBar = 0): ScoreBar {
  return generateBar({
    params: params(overrides),
    barIndex,
    startsAt: 0,
    sectionBar,
    sessionSeed: 99,
  });
}

function beatsOf(score: ScoreBar, instrument: Instrument): number[] {
  return score.events.filter((event) => event.instrument === instrument).map((event) => event.beat);
}

describe('generateBar', () => {
  it('keeps every event inside the bar with a sane velocity', () => {
    const sections: MusicSection[] = ['intro', 'groove', 'build', 'drop', 'breakdown', 'cooldown'];
    for (const section of sections) {
      for (const energy of [0, 0.5, 1]) {
        const score = bar({
          section,
          energy,
          density: energy,
          brightness: energy,
          atmosphere: energy,
        });
        for (const event of score.events) {
          expect(event.beat, section).toBeGreaterThanOrEqual(0);
          expect(event.beat, section).toBeLessThan(score.beatsPerBar);
          expect(event.velocity, section).toBeGreaterThan(0);
          expect(event.velocity, section).toBeLessThanOrEqual(1);
          expect(event.duration, section).toBeGreaterThan(0);
          expect(Number.isFinite(event.midi)).toBe(true);
        }
      }
    }
  });

  it('lays down four-on-the-floor in a groove', () => {
    const kicks = beatsOf(bar({ section: 'groove', density: 0.4, syncopation: 0.1 }), 'kick');
    expect(kicks).toEqual(expect.arrayContaining([0, 1, 2, 3]));
  });

  it('pulls the kick out of a breakdown', () => {
    const kicks = beatsOf(bar({ section: 'breakdown' }, 4, 4), 'kick');
    expect(kicks.length).toBe(0);
  });

  it('sustains pads through a breakdown instead of stabbing chords', () => {
    const score = bar({ section: 'breakdown', atmosphere: 0.8 }, 4, 4);
    const pads = score.events.filter((event) => event.instrument === 'pad');
    expect(pads.length).toBeGreaterThan(0);
    for (const pad of pads) expect(pad.duration).toBe(score.beatsPerBar);
    expect(beatsOf(score, 'chord').length).toBe(0);
  });

  it('rolls the snare faster as a build progresses', () => {
    const early = bar({ section: 'build' }, 0, 0);
    const late = bar({ section: 'build' }, 15, 15);
    expect(beatsOf(late, 'snare').length).toBeGreaterThan(beatsOf(early, 'snare').length);

    const riser = late.events.find((event) => event.instrument === 'noise');
    expect(riser).toBeDefined();
    expect(riser?.duration).toBe(late.beatsPerBar);
  });

  it('removes the bass line through a build and restores it at the drop', () => {
    expect(beatsOf(bar({ section: 'build' }, 8, 8), 'bass').length).toBe(0);
    expect(
      beatsOf(bar({ section: 'drop', bassWeight: 0.9 }, 24, 0), 'bass').length,
    ).toBeGreaterThan(0);
  });

  it('crashes on the first bar of a drop only', () => {
    expect(
      bar({ section: 'drop' }, 32, 0).events.some((event) => event.instrument === 'noise'),
    ).toBe(true);
    expect(
      bar({ section: 'drop' }, 36, 4).events.some((event) => event.instrument === 'noise'),
    ).toBe(false);
  });

  it('adds hat subdivisions as density rises', () => {
    const sparse = beatsOf(bar({ density: 0.2 }), 'hat').length;
    const busy = beatsOf(bar({ density: 0.95 }), 'hat').length;
    expect(busy).toBeGreaterThan(sparse);
  });

  it('silences a layer entirely when its knob is at zero', () => {
    const score = bar({
      bassWeight: 0,
      atmosphere: 0,
      brightness: 0,
      energy: 0.2,
      density: 0.2,
      percussion: 0.2,
    });
    expect(beatsOf(score, 'bass').length).toBe(0);
    expect(beatsOf(score, 'pad').length).toBe(0);
    expect(beatsOf(score, 'chord').length).toBe(0);
    expect(beatsOf(score, 'lead').length).toBe(0);
    // The pulse survives: something has to keep the room together.
    expect(beatsOf(score, 'kick').length).toBeGreaterThan(0);
  });

  it('only uses pitches from the selected scale', () => {
    for (const mode of ['minor', 'major', 'dorian', 'phrygian', 'lydian'] as const) {
      const score = bar({
        mode,
        root: 2,
        brightness: 0.9,
        energy: 0.9,
        atmosphere: 0.8,
        bassWeight: 0.8,
      });
      const allowed = new Set(SCALE_INTERVALS[mode].map((interval) => (interval + 2) % 12));
      const pitched = score.events.filter((event) =>
        ['bass', 'chord', 'lead', 'pad'].includes(event.instrument),
      );
      expect(pitched.length).toBeGreaterThan(0);
      for (const event of pitched) {
        expect(allowed.has(((event.midi % 12) + 12) % 12), `${mode}:${event.midi}`).toBe(true);
      }
    }
  });

  it('is deterministic for the same bar and seed', () => {
    const a = generateBar({
      params: params(),
      barIndex: 12,
      startsAt: 0,
      sectionBar: 4,
      sessionSeed: 7,
    });
    const b = generateBar({
      params: params(),
      barIndex: 12,
      startsAt: 0,
      sectionBar: 4,
      sessionSeed: 7,
    });
    expect(a.events).toEqual(b.events);
  });

  it('holds a groove for a phrase before mutating it', () => {
    // Bars inside one 4-bar phrase share their pattern seed, so a floor can
    // recognise the loop before it changes.
    const drumsOf = (index: number) =>
      JSON.stringify(
        generateBar({
          params: params({ syncopation: 0.6, density: 0.8 }),
          barIndex: index,
          startsAt: 0,
          sectionBar: index,
          sessionSeed: 7,
        }).events.filter((event) => ['kick', 'hat', 'bass'].includes(event.instrument)),
      );

    expect(drumsOf(0)).toBe(drumsOf(1));
    expect(drumsOf(0)).not.toBe(drumsOf(4));
  });

  it('sorts events by position so a client can schedule them in one pass', () => {
    const score = bar({ energy: 0.9, density: 0.9, brightness: 0.9, atmosphere: 0.7 });
    const beats = score.events.map((event) => event.beat);
    expect([...beats].sort((a, b) => a - b)).toEqual(beats);
  });
});

describe('barDurationMs', () => {
  it('matches the tempo', () => {
    expect(barDurationMs(120)).toBe(2000);
    expect(barDurationMs(128)).toBeCloseTo(1875, 0);
    expect(barDurationMs(120, 3)).toBe(1500);
  });
});
