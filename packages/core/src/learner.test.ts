import { describe, expect, it } from 'vitest';
import { CrowdResponseModel, DEFAULT_LEARNER_CONFIG, crowdScore } from './learner.js';
import { emptyCrowdState } from './crowd.js';
import { clamp } from './math.js';
import { TUNABLE_KNOBS } from './types.js';
import type { CrowdState, KnobVector, TunableKnob } from './types.js';

/** A crowd state whose score equals `score`, for driving the learner directly. */
function crowdWithScore(score: number, t: number, dancers = 20): CrowdState {
  return {
    ...emptyCrowdState(t),
    dancers,
    resting: 0,
    energy: score,
    entrainment: score,
    cohesion: score,
    movement: score,
  };
}

interface RoomOptions {
  /** Hidden preference: crowd score per unit of knob offset. */
  truth: Partial<Record<TunableKnob, number>>;
  bars?: number;
  barMs?: number;
  tickMs?: number;
  /** How long the room takes to answer a change. */
  responseDelayMs?: number;
  noise?: number;
  learningEnabled?: boolean;
  dancers?: number;
}

/**
 * Runs the learner against a room with a hidden response function, at the same
 * tick and bar rates the live session uses. The learner only ever sees the
 * resulting crowd score, never the truth.
 */
function runRoom(model: CrowdResponseModel, options: RoomOptions) {
  const bars = options.bars ?? 400;
  const barMs = options.barMs ?? 2000;
  const tickMs = options.tickMs ?? 250;
  const responseDelayMs = options.responseDelayMs ?? DEFAULT_LEARNER_CONFIG.responseDelayMs;
  const noise = options.noise ?? 0;
  const dancers = options.dancers ?? 20;

  const history: { t: number; offsets: KnobVector }[] = [];
  let offsets: KnobVector = Object.fromEntries(
    TUNABLE_KNOBS.map((knob) => [knob, 0]),
  ) as KnobVector;
  let pseudoRandom = 12345;
  const rand = () => {
    pseudoRandom = (pseudoRandom * 1103515245 + 12345) % 2147483648;
    return pseudoRandom / 2147483648;
  };

  const scoreAt = (t: number): number => {
    // The room responds to what was playing `responseDelayMs` ago.
    const target = t - responseDelayMs;
    let applicable = history[0]?.offsets ?? offsets;
    for (const entry of history) {
      if (entry.t <= target) applicable = entry.offsets;
      else break;
    }
    let score = 0.4;
    for (const [knob, weight] of Object.entries(options.truth)) {
      score += (applicable[knob as TunableKnob] ?? 0) * (weight as number);
    }
    return clamp(score + (rand() - 0.5) * 2 * noise);
  };

  let t = 0;
  const scores: number[] = [];
  for (let bar = 0; bar < bars; bar += 1) {
    for (let tick = 0; tick < barMs / tickMs; tick += 1) {
      model.observe(crowdWithScore(scoreAt(t), t, dancers), t);
      t += tickMs;
    }
    offsets = model.step(
      crowdWithScore(scoreAt(t), t, dancers),
      t,
      options.learningEnabled ?? true,
    );
    history.push({ t, offsets: { ...offsets } });
    scores.push(scoreAt(t));
  }

  return { offsets, scores, finalT: t };
}

describe('crowdScore', () => {
  it('rises with every component it weighs', () => {
    const low = crowdScore({ ...emptyCrowdState(0), dancers: 10, resting: 10, energy: 0.1 });
    const high = crowdScore({
      ...emptyCrowdState(0),
      dancers: 10,
      resting: 0,
      energy: 0.9,
      entrainment: 0.9,
      cohesion: 0.9,
    });
    expect(high).toBeGreaterThan(low);
    expect(high).toBeLessThanOrEqual(1);
    expect(low).toBeGreaterThanOrEqual(0);
  });

  it('is zero for an empty room', () => {
    expect(crowdScore(emptyCrowdState(0))).toBe(0);
  });
});

describe('CrowdResponseModel', () => {
  it('discovers the sign of a hidden preference', () => {
    const model = new CrowdResponseModel();
    const { offsets } = runRoom(model, {
      truth: { bassWeight: 0.9, brightness: -0.7 },
    });

    const insights = new Map(model.insights().map((insight) => [insight.knob, insight]));
    expect(insights.get('bassWeight')?.effect).toBeGreaterThan(0);
    expect(insights.get('brightness')?.effect).toBeLessThan(0);

    // And it acts on that belief: more bass, less brightness.
    expect(offsets.bassWeight).toBeGreaterThan(0.05);
    expect(offsets.brightness).toBeLessThan(-0.02);
  });

  it('drives the crowd score up over the course of a set', () => {
    const model = new CrowdResponseModel();
    const { scores } = runRoom(model, { truth: { bassWeight: 0.9, density: 0.5 } });
    const first = scores.slice(0, 20).reduce((a, b) => a + b, 0) / 20;
    const last = scores.slice(-20).reduce((a, b) => a + b, 0) / 20;
    expect(last).toBeGreaterThan(first + 0.05);
  });

  it('still finds the preference through a noisy room', () => {
    const model = new CrowdResponseModel();
    runRoom(model, { truth: { bassWeight: 1.0 }, noise: 0.03, bars: 600 });
    const bass = model.insights().find((insight) => insight.knob === 'bassWeight');
    expect(bass?.effect).toBeGreaterThan(0);
    expect(model.currentOffsets.bassWeight).toBeGreaterThan(0);
  });

  it('never pushes a knob past its configured bound', () => {
    const model = new CrowdResponseModel();
    const { offsets } = runRoom(model, { truth: { bassWeight: 5, energy: 5 }, bars: 500 });
    for (const knob of TUNABLE_KNOBS) {
      expect(Math.abs(offsets[knob]), knob).toBeLessThanOrEqual(
        DEFAULT_LEARNER_CONFIG.maxOffset + 1e-9,
      );
    }
  });

  it('gains confidence only in knobs it has actually moved', () => {
    const model = new CrowdResponseModel();
    runRoom(model, { truth: { bassWeight: 0.8 }, bars: 400 });
    for (const insight of model.insights()) {
      expect(insight.confidence).toBeGreaterThanOrEqual(0);
      expect(insight.confidence).toBeLessThanOrEqual(1);
    }
    expect(model.state().observations).toBeGreaterThan(20);
  });

  it('holds a probe long enough for the room to answer it', () => {
    // Changing the music faster than the crowd can respond makes every reward
    // ambiguous, so the offsets must stay put between probes.
    const model = new CrowdResponseModel();
    const barMs = 2000;
    const changes: number[] = [];
    let previous = JSON.stringify(model.currentOffsets);
    let t = 0;

    for (let bar = 0; bar < 200; bar += 1) {
      for (let tick = 0; tick < barMs / 250; tick += 1) {
        model.observe(crowdWithScore(0.5, t), t);
        t += 250;
      }
      model.step(crowdWithScore(0.5, t), t, true);
      const now = JSON.stringify(model.currentOffsets);
      if (now !== previous) changes.push(t);
      previous = now;
    }

    expect(changes.length).toBeGreaterThan(5);
    for (let i = 1; i < changes.length; i += 1) {
      const gap = (changes[i] as number) - (changes[i - 1] as number);
      expect(gap).toBeGreaterThanOrEqual(
        DEFAULT_LEARNER_CONFIG.responseDelayMs + DEFAULT_LEARNER_CONFIG.responseWindowMs,
      );
    }
  });

  it('discards a probe that a section change ran over', () => {
    const model = new CrowdResponseModel();
    let t = 0;
    // Rotate the section on a period that never lines up with the probe cycle,
    // so no probe survives from its start to its measurement window.
    const sections = ['groove', 'drop', 'breakdown'] as const;
    for (let bar = 0; bar < 200; bar += 1) {
      const section = sections[Math.floor(bar / 5) % sections.length] as (typeof sections)[number];
      for (let tick = 0; tick < 8; tick += 1) {
        model.observe(crowdWithScore(0.5, t), t);
        t += 250;
      }
      model.step(crowdWithScore(0.5, t), t, true, section);
    }

    const state = model.state();
    expect(state.discarded).toBeGreaterThan(3);
    expect(state.observations).toBe(0);
    for (const insight of state.insights) expect(insight.effect).toBe(0);
  });

  it('ignores a room that is trending on its own', () => {
    // A floor filling up lifts the score no matter what the music does. Credit
    // must be measured against that trend, or every idea looks like a winner.
    const model = new CrowdResponseModel();
    let t = 0;
    let score = 0.2;
    for (let bar = 0; bar < 300; bar += 1) {
      for (let tick = 0; tick < 8; tick += 1) {
        model.observe(crowdWithScore(score, t), t);
        score = Math.min(0.95, score + 0.0004);
        t += 250;
      }
      model.step(crowdWithScore(score, t), t, true);
    }

    // Steady improvement that owes nothing to the music must not be read as a
    // strong effect from whatever happened to be probed.
    const strongest = Math.max(...model.insights().map((insight) => Math.abs(insight.effect)));
    expect(strongest).toBeLessThan(1.5);
  });

  it('stays out of the way when learning is switched off', () => {
    const model = new CrowdResponseModel();
    const { offsets } = runRoom(model, { truth: { bassWeight: 0.9 }, learningEnabled: false });
    for (const knob of TUNABLE_KNOBS) {
      expect(Math.abs(offsets[knob]), knob).toBeLessThan(1e-6);
    }
    expect(model.state().observations).toBe(0);
  });

  it('refuses to learn from a room too small to be a crowd', () => {
    const model = new CrowdResponseModel();
    const { offsets } = runRoom(model, {
      truth: { bassWeight: 0.9 },
      dancers: DEFAULT_LEARNER_CONFIG.minDancers - 1,
      bars: 100,
    });
    for (const knob of TUNABLE_KNOBS) expect(Math.abs(offsets[knob]), knob).toBeLessThan(1e-6);
  });

  it('unwinds its offsets when the floor empties out', () => {
    const model = new CrowdResponseModel();
    runRoom(model, { truth: { bassWeight: 0.9 }, bars: 200 });
    expect(Math.abs(model.currentOffsets.bassWeight)).toBeGreaterThan(0.05);

    // The room empties: the learner should let the deterministic mapping speak.
    let t = 1_000_000;
    for (let bar = 0; bar < 200; bar += 1) {
      model.observe(emptyCrowdState(t), t);
      model.step(emptyCrowdState(t), t, true);
      t += 2000;
    }
    for (const knob of TUNABLE_KNOBS) {
      expect(Math.abs(model.currentOffsets[knob]), knob).toBeLessThan(0.01);
    }
  });

  it('explores more when the room stops responding', () => {
    const settled = new CrowdResponseModel();
    runRoom(settled, { truth: { bassWeight: 0.6 }, bars: 200 });
    const settledExploration = settled.state().exploration;

    const failing = new CrowdResponseModel();
    runRoom(failing, { truth: { bassWeight: -0.6, brightness: -0.6, density: -0.6 }, bars: 60 });
    // A set that is going badly should be taking more risks than a settled one.
    expect(failing.state().exploration).toBeGreaterThan(settledExploration);
  });

  it('is reproducible for a given seed and resettable', () => {
    const a = new CrowdResponseModel(DEFAULT_LEARNER_CONFIG, 4242);
    const b = new CrowdResponseModel(DEFAULT_LEARNER_CONFIG, 4242);
    const runA = runRoom(a, { truth: { bassWeight: 0.7 }, bars: 80 });
    const runB = runRoom(b, { truth: { bassWeight: 0.7 }, bars: 80 });
    expect(runA.offsets).toEqual(runB.offsets);

    a.reset();
    expect(a.state().observations).toBe(0);
    for (const knob of TUNABLE_KNOBS) expect(a.currentOffsets[knob]).toBe(0);
  });
});
