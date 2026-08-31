import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_STEM_DIRECTOR_CONFIG,
  MockGenerativeEngine,
  ParametricScoreEngine,
  StemDirector,
  type GenerativeEngine,
  type Stem,
  type StemRequest,
} from './engine.js';
import { mapCrowdToMusic } from './mapping.js';
import { emptyCrowdState } from './crowd.js';
import type { MusicParams, MusicSection } from './types.js';

function params(
  section: MusicSection = 'groove',
  overrides: Partial<MusicParams> = {},
): MusicParams {
  const base = mapCrowdToMusic({
    crowd: { ...emptyCrowdState(0), dancers: 20, energy: 0.6, movement: 0.6 },
    plan: {
      section,
      startedAtBar: 0,
      lengthBars: 16,
      barsElapsed: 0,
      barsLeft: 16,
      progress: 0,
      tension: 0.5,
      energyBias: 0,
      reason: 'test',
    },
    directive: {},
    offsets: {},
    barIndex: 0,
    sessionId: 'engine-test',
    previous: null,
  });
  return { ...base, section, ...overrides };
}

describe('ParametricScoreEngine', () => {
  it('reports itself as zero-latency and always available', () => {
    const engine = new ParametricScoreEngine();
    expect(engine.info.kind).toBe('parametric');
    expect(engine.info.latencyHintMs).toBe(0);
    expect(engine.info.available).toBe(true);
    expect(engine.info.requiresCredentials).toBe(false);
  });

  it('produces a playable bar', () => {
    const bar = new ParametricScoreEngine().bar({
      params: params(),
      barIndex: 3,
      startsAt: 1000,
      sectionBar: 3,
      sessionSeed: 5,
    });
    expect(bar.index).toBe(3);
    expect(bar.startsAt).toBe(1000);
    expect(bar.events.length).toBeGreaterThan(0);
  });
});

describe('MockGenerativeEngine', () => {
  it('returns metadata with realistic latency and no audio', async () => {
    const engine = new MockGenerativeEngine({ latencyMs: 10 });
    const stem = await engine.render({
      prompt: 'melodic techno, 128 BPM',
      durationSec: 8,
      bpm: 128,
      seed: 1,
      section: 'groove',
      barIndex: 0,
    });
    expect(stem.audioUrl).toBeNull();
    expect(stem.prompt).toContain('melodic techno');
    expect(stem.readyAt).toBeGreaterThanOrEqual(stem.requestedAt);
  });
});

describe('StemDirector', () => {
  it('does nothing without an engine', () => {
    const director = new StemDirector(null);
    expect(director.maybeRequest(params(), 0)).toBeNull();
    expect(director.stems()).toEqual([]);
  });

  it('requests on the first bar, then only when due', () => {
    const engine = new MockGenerativeEngine({ latencyMs: 1 });
    const director = new StemDirector(engine, { ...DEFAULT_STEM_DIRECTOR_CONFIG, refreshBars: 16 });

    expect(director.maybeRequest(params(), 0)).not.toBeNull();
    expect(director.maybeRequest(params(), 1)).toBeNull();
    expect(director.maybeRequest(params(), 15)).toBeNull();
    expect(director.maybeRequest(params(), 16)).not.toBeNull();
  });

  it('requests immediately when the section changes', () => {
    const engine = new MockGenerativeEngine({ latencyMs: 1 });
    const director = new StemDirector(engine, {
      ...DEFAULT_STEM_DIRECTOR_CONFIG,
      refreshBars: 1000,
    });

    director.maybeRequest(params('groove'), 0);
    expect(director.maybeRequest(params('groove'), 1)).toBeNull();
    expect(director.maybeRequest(params('drop'), 2)).not.toBeNull();
  });

  it('will not exceed the in-flight limit', async () => {
    const engine = new MockGenerativeEngine({ latencyMs: 50 });
    const director = new StemDirector(engine, {
      ...DEFAULT_STEM_DIRECTOR_CONFIG,
      refreshBars: 1,
      maxInFlight: 2,
    });

    director.maybeRequest(params('groove'), 0);
    director.maybeRequest(params('groove'), 1);
    expect(director.pendingCount).toBe(2);
    expect(director.maybeRequest(params('groove'), 2)).toBeNull();

    await vi.waitFor(() => expect(director.pendingCount).toBe(0), { timeout: 1000 });
  });

  it('never lets a failing engine break the live loop', async () => {
    const broken: GenerativeEngine = {
      info: {
        id: 'broken',
        label: 'Broken engine',
        kind: 'generative',
        latencyHintMs: 1,
        requiresCredentials: false,
        available: true,
      },
      render: (_request: StemRequest): Promise<Stem> => Promise.reject(new Error('model offline')),
    };

    const director = new StemDirector(broken, { ...DEFAULT_STEM_DIRECTOR_CONFIG, refreshBars: 1 });
    const received: Stem[] = [];
    director.subscribe((stem) => received.push(stem));

    expect(() => director.maybeRequest(params(), 0)).not.toThrow();
    await vi.waitFor(() => expect(received.length).toBe(1), { timeout: 1000 });
    expect(received[0]?.error).toBe('model offline');
    expect(received[0]?.audioUrl).toBeNull();
  });

  it('keeps only the most recent stems', async () => {
    const engine = new MockGenerativeEngine({ latencyMs: 1 });
    const director = new StemDirector(engine, {
      ...DEFAULT_STEM_DIRECTOR_CONFIG,
      refreshBars: 1,
      historySize: 3,
      maxInFlight: 8,
    });

    for (let bar = 0; bar < 10; bar += 1) director.maybeRequest(params(), bar);
    await vi.waitFor(() => expect(director.pendingCount).toBe(0), { timeout: 2000 });
    expect(director.stems().length).toBeLessThanOrEqual(3);
  });

  it('skips an engine that is configured but unavailable', () => {
    const unavailable: GenerativeEngine = {
      info: {
        id: 'no-key',
        label: 'Needs an API key',
        kind: 'generative',
        latencyHintMs: 1,
        requiresCredentials: true,
        available: false,
      },
      render: () => Promise.reject(new Error('should not be called')),
    };
    expect(new StemDirector(unavailable).maybeRequest(params(), 0)).toBeNull();
  });
});
