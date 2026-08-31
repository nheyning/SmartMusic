import { describe, expect, it } from 'vitest';
import { SmartMusicSession, defaultSessionConfig } from './session.js';
import { VirtualCrowd } from './virtual-crowd.js';
import { MockGenerativeEngine, StemDirector } from './engine.js';
import { barDurationMs } from './score.js';
import { TUNABLE_KNOBS } from './types.js';
import type { DjDirective, MusicParams } from './types.js';

interface RunOptions {
  minutes: number;
  crowdSize?: number;
  directive?: DjDirective;
  seed?: number;
  session?: SmartMusicSession;
  crowd?: VirtualCrowd;
  /** Reports every sample to the session, i.e. a perfect radio. */
  sampleEveryMs?: number;
}

/**
 * Drives a full closed loop: virtual crowd -> samples -> session -> music
 * parameters -> virtual crowd. This is the whole diagram in one function.
 */
function runSession(options: RunOptions) {
  const config = defaultSessionConfig('test-set');
  const session = options.session ?? new SmartMusicSession(config);
  const crowd =
    options.crowd ?? new VirtualCrowd({ size: options.crowdSize ?? 25, seed: options.seed ?? 7 });
  if (options.directive) session.setDirective(options.directive);

  const tickMs = config.tickMs;
  const sampleEveryMs = options.sampleEveryMs ?? 1000;
  const totalMs = options.minutes * 60_000;

  const bars: number[] = [];
  const paramsLog: MusicParams[] = [];
  const enjoymentLog: number[] = [];
  const scoreLog: number[] = [];
  let lastSampleAt = -Infinity;

  for (let t = 0; t <= totalMs; t += tickMs) {
    const params = session.currentParams;
    crowd.update(params, tickMs);

    if (t - lastSampleAt >= sampleEveryMs) {
      lastSampleAt = t;
      for (const sample of crowd.samples(t, params?.bpm ?? null)) session.ingest(sample, t);
    }

    const result = session.tick(t);
    bars.push(...result.bars.map((bar) => bar.index));
    paramsLog.push(result.params);
    enjoymentLog.push(crowd.meanEnjoyment);
    scoreLog.push(result.score);
  }

  return { session, crowd, bars, paramsLog, enjoymentLog, scoreLog };
}

const meanOf = (values: number[]) =>
  values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;

describe('SmartMusicSession', () => {
  it('plays to an empty room without breaking', () => {
    const session = new SmartMusicSession(defaultSessionConfig('empty'));
    let bars = 0;
    for (let t = 0; t <= 120_000; t += 250) bars += session.tick(t).bars.length;

    expect(bars).toBeGreaterThan(30);
    const params = session.currentParams;
    expect(params).not.toBeNull();
    expect(params?.bpm).toBeGreaterThan(60);
  });

  it('generates a continuous bar sequence with no gaps or repeats', () => {
    const { bars } = runSession({ minutes: 4 });
    expect(bars.length).toBeGreaterThan(50);
    expect(bars).toEqual(bars.map((_, index) => index));
  });

  it('schedules bars end to end in wall-clock time', () => {
    const session = new SmartMusicSession(defaultSessionConfig('timing'));
    const scheduled: { startsAt: number; bpm: number; beatsPerBar: number }[] = [];
    for (let t = 0; t <= 60_000; t += 250) {
      for (const bar of session.tick(t).bars) scheduled.push(bar);
    }

    for (let i = 1; i < scheduled.length; i += 1) {
      const previous = scheduled[i - 1]!;
      const expected = previous.startsAt + barDurationMs(previous.bpm, previous.beatsPerBar);
      expect(scheduled[i]!.startsAt).toBeCloseTo(expected, 6);
    }
  });

  it('recovers from a stall instead of generating a thousand bars at once', () => {
    const session = new SmartMusicSession(defaultSessionConfig('stall'));
    for (let t = 0; t <= 10_000; t += 250) session.tick(t);
    const beforeStall = session.currentBarIndex;

    // Simulate the process being suspended for ten minutes.
    const afterStall = session.tick(10_000 + 600_000);
    expect(afterStall.bars.length).toBeLessThanOrEqual(8);
    expect(session.currentBarIndex - beforeStall).toBeLessThanOrEqual(8);

    // And it keeps producing bars afterwards.
    let more = 0;
    for (let t = 610_000; t <= 640_000; t += 250) more += session.tick(t).bars.length;
    expect(more).toBeGreaterThan(5);
  });

  it('takes a crowd through an arc rather than sitting on one section', () => {
    const { paramsLog } = runSession({ minutes: 25, crowdSize: 40 });
    const sections = new Set(paramsLog.map((params) => params.section));
    expect(sections.size).toBeGreaterThanOrEqual(3);
    expect(sections.has('groove')).toBe(true);
  });

  it('pushes the tempo up for an energetic room and keeps it down for a flat one', () => {
    // Learning off: this is a claim about the deterministic mapping, and the
    // learner is entitled to disagree with it.
    const lively = runSession({
      minutes: 12,
      directive: { learningEnabled: false },
      crowd: new VirtualCrowd({
        size: 30,
        seed: 3,
        tasteOverrides: { preferredBpm: 132, bpmTolerance: 14, stamina: 0.95 },
      }),
    });
    const sleepy = runSession({
      minutes: 12,
      directive: { learningEnabled: false },
      crowd: new VirtualCrowd({
        size: 30,
        seed: 3,
        tasteOverrides: { preferredBpm: 119, bpmTolerance: 4, stamina: 0.2, noveltyAppetite: 0.9 },
      }),
    });

    const livelyBpm = meanOf(lively.paramsLog.slice(-200).map((p) => p.bpm));
    const sleepyBpm = meanOf(sleepy.paramsLog.slice(-200).map((p) => p.bpm));
    expect(livelyBpm).toBeGreaterThan(sleepyBpm);
  });

  it('reads a real crowd through the sensor pipeline', () => {
    const { session } = runSession({ minutes: 6, crowdSize: 20 });
    const { crowd } = session.snapshot();
    expect(crowd.dancers).toBeGreaterThan(10);
    expect(crowd.meanHeartRate).toBeGreaterThan(60);
    expect(crowd.energy).toBeGreaterThan(0.1);
    expect(crowd.cadenceBpm).not.toBeNull();
  });

  it('honours DJ direction over the crowd', () => {
    const { paramsLog } = runSession({
      minutes: 8,
      crowdSize: 30,
      directive: {
        bpmRange: { min: 100, max: 104 },
        targetEnergy: 0.25,
        forceSection: 'groove',
        style: 'dub techno',
        crowdInfluence: 1,
      },
    });

    const tail = paramsLog.slice(-100);
    for (const params of tail) {
      expect(params.bpm).toBeGreaterThanOrEqual(100);
      expect(params.bpm).toBeLessThanOrEqual(104);
      expect(params.section).toBe('groove');
      expect(params.energy).toBeLessThan(0.45);
      expect(params.prompt).toContain('dub techno');
    }
  });

  it('sends haptic cues back to the watches', () => {
    const session = new SmartMusicSession(defaultSessionConfig('haptics'));
    const cues = [];
    for (let t = 0; t <= 120_000; t += 250) {
      const cue = session.tick(t).haptic;
      if (cue) cues.push(cue);
    }

    expect(cues.length).toBeGreaterThan(2);
    for (const cue of cues) {
      expect(cue.intervalMs).toBeGreaterThan(50);
      expect(cue.intensity).toBeGreaterThan(0);
      expect(cue.intensity).toBeLessThanOrEqual(1);
      expect(cue.durationMs).toBeGreaterThan(0);
    }
  });

  it('forgets a device the moment consent is withdrawn', () => {
    const session = new SmartMusicSession(defaultSessionConfig('consent'));
    const crowd = new VirtualCrowd({ size: 6, seed: 11 });
    for (let t = 0; t <= 20_000; t += 250) {
      crowd.update(session.currentParams, 250);
      for (const sample of crowd.samples(t, session.currentParams?.bpm ?? null)) {
        session.ingest(sample, t);
      }
      session.tick(t);
    }
    expect(session.snapshot().crowd.dancers).toBe(6);

    session.removeDevice('sim-001');
    expect(session.tick(20_250).crowd.dancers).toBe(5);
  });

  it('requests generative stems without blocking the live loop', async () => {
    const config = defaultSessionConfig('stems');
    const engine = new MockGenerativeEngine({ latencyMs: 5 });
    const stems = new StemDirector(engine, {
      refreshBars: 4,
      requestOnSectionChange: true,
      maxInFlight: 2,
      historySize: 8,
      durationSec: 8,
    });
    const session = new SmartMusicSession(config, stems);

    for (let t = 0; t <= 40_000; t += 250) session.tick(t);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const rendered = stems.stems();
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered[0]?.prompt.length).toBeGreaterThan(10);
  });

  it('closes the loop: the learner improves the objective it can measure', () => {
    // A room with a narrow, low tempo preference. Nothing tells the system what
    // that tempo is, and the learner never sees the taste struct: it has to work
    // from movement and pulse, exactly as it would on a floor.
    const tasteOverrides = {
      preferredBpm: 120,
      bpmTolerance: 3.5,
      stamina: 0.9,
      noveltyAppetite: 0.15,
    };

    const tailOf = (log: number[]) => meanOf(log.slice(-Math.floor(log.length / 3)));
    const scoreDeltas: number[] = [];
    const enjoymentDeltas: number[] = [];
    let movedKnobs = 0;

    for (const seed of [21, 22, 23, 24]) {
      const learning = runSession({
        minutes: 40,
        crowd: new VirtualCrowd({ size: 40, seed, tasteOverrides }),
        directive: { learningEnabled: true },
      });
      const fixed = runSession({
        minutes: 40,
        crowd: new VirtualCrowd({ size: 40, seed, tasteOverrides }),
        directive: { learningEnabled: false },
      });

      scoreDeltas.push(tailOf(learning.scoreLog) - tailOf(fixed.scoreLog));
      enjoymentDeltas.push(tailOf(learning.enjoymentLog) - tailOf(fixed.enjoymentLog));

      const offsets = learning.session.learner.currentOffsets;
      if (TUNABLE_KNOBS.some((knob) => Math.abs(offsets[knob]) > 0.05)) movedKnobs += 1;
      expect(learning.session.learner.state().observations).toBeGreaterThan(10);
    }

    // Averaged across rooms: an online optimiser in a noisy, non-stationary
    // room does not win every single night, and its own randomness moves the
    // result about as much as the room does.
    expect(meanOf(scoreDeltas)).toBeGreaterThan(0.01);
    expect(movedKnobs).toBeGreaterThan(1);

    // The claim stops there. Improving the measured objective is not the same as
    // improving how much the room is actually enjoying itself: across 32
    // simulated sets that difference comes out at +0.001 +/- 0.014, which is
    // nothing. This asserts only that learning does not make it materially
    // worse. See `pnpm --filter @smartmusic/core measure` and
    // docs/ARCHITECTURE.md for the measurement and what it means.
    expect(meanOf(enjoymentDeltas)).toBeGreaterThan(-0.03);
  });
});
