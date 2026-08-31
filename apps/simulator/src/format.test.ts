import { describe, expect, it } from 'vitest';
import {
  emptyCrowdState,
  type LearnerState,
  type MusicParams,
  type SectionPlan,
} from '@smartmusic/core';
import { bar, clockTime, formatObservation, formatSummary } from './format.js';
import type { Observation } from './runner.js';

const params: MusicParams = {
  energy: 0.6,
  density: 0.5,
  brightness: 0.5,
  bassWeight: 0.6,
  percussion: 0.5,
  atmosphere: 0.4,
  tension: 0.5,
  swing: 0.1,
  syncopation: 0.2,
  tempoBias: 0.5,
  bpm: 126.4,
  root: 9,
  mode: 'minor',
  section: 'groove',
  barsLeftInSection: 12,
  prompt: 'melodic techno',
  seed: 1,
};

const plan: SectionPlan = {
  section: 'groove',
  startedAtBar: 0,
  lengthBars: 32,
  barsElapsed: 20,
  barsLeft: 12,
  progress: 0.6,
  tension: 0.4,
  energyBias: 0,
  reason: 'floor is filling',
};

const learner: LearnerState = {
  lastReward: 0.2,
  averageReward: 0.08,
  exploration: 0.1,
  observations: 12,
  discarded: 2,
  insights: [{ knob: 'bassWeight', effect: 0.42, confidence: 0.7 }],
};

function observation(): Observation {
  const crowd = emptyCrowdState(1_000);
  return {
    t: 1_000,
    crowd: { ...crowd, dancers: 40, resting: 6, energy: 0.62, entrainment: 0.71, cohesion: 0.58 },
    params,
    plan,
    learner,
    dancers: [],
    trueEnjoyment: 0.66,
  };
}

describe('bar', () => {
  it('fills in proportion and always has the requested width', () => {
    expect(bar(0, 10)).toBe('..........');
    expect(bar(1, 10)).toBe('##########');
    expect(bar(0.5, 10)).toBe('#####.....');
    expect(bar(0.5, 10)).toHaveLength(10);
  });

  it('clamps values outside 0..1 instead of producing a ragged line', () => {
    expect(bar(-3, 4)).toBe('....');
    expect(bar(9, 4)).toBe('####');
  });
});

describe('clockTime', () => {
  it('formats elapsed milliseconds as mm:ss', () => {
    expect(clockTime(0)).toBe('00:00');
    expect(clockTime(61_500)).toBe('01:01');
    expect(clockTime(3_600_000)).toBe('60:00');
    expect(clockTime(-5)).toBe('00:00');
  });
});

describe('formatObservation', () => {
  it('puts the room, the music and the belief on one line', () => {
    const line = formatObservation(observation(), 150_000, 40);

    expect(line).toContain('02:30');
    expect(line).toContain('groove');
    expect(line).toContain('126.4 bpm');
    expect(line).toContain('34/ 40');
    expect(line).toContain('enjoy 0.66');
    expect(line).toContain('bassWeight +0.42 (70%)');
    expect(line).not.toContain('\n');
  });

  it('says so plainly when the learner has no opinion yet', () => {
    const blank = observation();
    blank.learner = { ...learner, insights: [], observations: 0 };
    expect(formatObservation(blank, 0, 40)).toContain('nothing yet');
  });
});

describe('formatSummary', () => {
  it('reports the run and what was learned', () => {
    const text = formatSummary({
      durationMs: 300_000,
      size: 40,
      samplesSent: 12_000,
      samplesDropped: 3,
      hapticsReceived: 480,
      statesReceived: 600,
      meanEnjoyment: 0.61,
      finalEnjoyment: 0.67,
      observations: 18,
      discarded: 4,
      errors: ['sample deviceId does not match this connection'],
      insights: [
        { knob: 'bassWeight', effect: 0.42, confidence: 0.7 },
        { knob: 'brightness', effect: -0.3, confidence: 0.4 },
      ],
    });

    expect(text).toContain('05:00 with 40 simulated dancers');
    expect(text).toContain('3 dropped while offline');
    expect(text).toContain('18 credited, 4 discarded');
    expect(text).toContain('bassWeight  more  effect +0.42  confidence 70%');
    expect(text).toContain('brightness  less  effect -0.30  confidence 40%');
    expect(text).toContain('Server complained about');
  });

  it('stays quiet about drops and errors when there were none', () => {
    const text = formatSummary({
      durationMs: 1_000,
      size: 1,
      samplesSent: 1,
      samplesDropped: 0,
      hapticsReceived: 0,
      statesReceived: 1,
      meanEnjoyment: 0.5,
      finalEnjoyment: 0.5,
      observations: 0,
      discarded: 0,
      errors: [],
      insights: [],
    });

    expect(text).not.toContain('dropped while offline');
    expect(text).not.toContain('Server complained');
    expect(text).not.toContain('What the learner believes');
  });
});
