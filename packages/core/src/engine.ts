import { generateBar, type GenerateBarOptions } from './score.js';
import { hashString } from './math.js';
import type { MusicParams, MusicSection, ScoreBar } from './types.js';

/* -------------------------------------------------------------------------- */
/* Engine abstractions                                                        */
/* -------------------------------------------------------------------------- */

export interface EngineInfo {
  id: string;
  label: string;
  /**
   * `parametric` engines answer within a bar and drive synthesis on the client.
   * `generative` engines run a prompt-to-audio model and answer in seconds to
   * minutes, so their output is layered in as stems rather than played live.
   */
  kind: 'parametric' | 'generative';
  /** Rough round-trip time, used to decide how far ahead to request. */
  latencyHintMs: number;
  /** True when the engine needs an API key that may not be configured. */
  requiresCredentials: boolean;
  available: boolean;
}

/** Low-latency engine: parameters in, note events out, no network. */
export interface ParametricEngine {
  readonly info: EngineInfo;
  bar(options: GenerateBarOptions): ScoreBar;
}

export interface StemRequest {
  prompt: string;
  durationSec: number;
  bpm: number;
  seed: number;
  section: MusicSection;
  /** Bar the stem was requested at, for scheduling. */
  barIndex: number;
}

export interface Stem {
  id: string;
  engineId: string;
  prompt: string;
  /** Absolute or data URL of the rendered audio, or null for mock renders. */
  audioUrl: string | null;
  durationSec: number;
  bpm: number;
  section: MusicSection;
  requestedAt: number;
  readyAt: number;
  /** Set when the render failed; audioUrl is then null. */
  error?: string;
}

/** Prompt-to-audio engine, e.g. MusicGen or Stable Audio behind an API. */
export interface GenerativeEngine {
  readonly info: EngineInfo;
  render(request: StemRequest, signal?: AbortSignal): Promise<Stem>;
}

/* -------------------------------------------------------------------------- */
/* Built-in parametric engine                                                 */
/* -------------------------------------------------------------------------- */

export class ParametricScoreEngine implements ParametricEngine {
  readonly info: EngineInfo = {
    id: 'parametric-v1',
    label: 'Built-in parametric generator',
    kind: 'parametric',
    latencyHintMs: 0,
    requiresCredentials: false,
    available: true,
  };

  bar(options: GenerateBarOptions): ScoreBar {
    return generateBar(options);
  }
}

/* -------------------------------------------------------------------------- */
/* Mock generative engine                                                     */
/* -------------------------------------------------------------------------- */

export interface MockGenerativeOptions {
  latencyMs?: number;
  failureRate?: number;
  now?: () => number;
}

/**
 * Stands in for a hosted audio model so the whole loop can be developed and
 * tested without credentials. It returns no audio, only the metadata a real
 * render would carry, including realistic latency.
 */
export class MockGenerativeEngine implements GenerativeEngine {
  readonly info: EngineInfo = {
    id: 'mock-generative',
    label: 'Mock generative engine (no audio)',
    kind: 'generative',
    latencyHintMs: 8_000,
    requiresCredentials: false,
    available: true,
  };

  private readonly latencyMs: number;
  private readonly failureRate: number;
  private readonly now: () => number;

  constructor(options: MockGenerativeOptions = {}) {
    this.latencyMs = options.latencyMs ?? 1_500;
    this.failureRate = options.failureRate ?? 0;
    this.now = options.now ?? (() => Date.now());
    this.info.latencyHintMs = this.latencyMs;
  }

  async render(request: StemRequest): Promise<Stem> {
    const requestedAt = this.now();
    await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    const failed = this.failureRate > 0 && Math.random() < this.failureRate;
    return {
      id: `mock-${hashString(request.prompt)}-${request.barIndex}`,
      engineId: this.info.id,
      prompt: request.prompt,
      audioUrl: null,
      durationSec: request.durationSec,
      bpm: request.bpm,
      section: request.section,
      requestedAt,
      readyAt: this.now(),
      ...(failed ? { error: 'mock failure' } : {}),
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Stem scheduling                                                            */
/* -------------------------------------------------------------------------- */

export interface StemDirectorConfig {
  /** Request a fresh stem at least this often. */
  refreshBars: number;
  /** Always request when the section changes. */
  requestOnSectionChange: boolean;
  /** Maximum concurrent renders. */
  maxInFlight: number;
  /** How many finished stems to keep. */
  historySize: number;
  /** Requested stem length. */
  durationSec: number;
}

export const DEFAULT_STEM_DIRECTOR_CONFIG: StemDirectorConfig = {
  refreshBars: 32,
  requestOnSectionChange: true,
  maxInFlight: 2,
  historySize: 8,
  durationSec: 12,
};

/**
 * Decides when to ask a slow generative model for new material.
 *
 * The live loop never waits on it: stems arrive whenever they arrive and are
 * layered under the parametric score, which is the only honest way to combine a
 * multi-second model with a room that reacts in one bar.
 */
export class StemDirector {
  private readonly engine: GenerativeEngine | null;
  private readonly config: StemDirectorConfig;
  private readonly inFlight = new Map<string, StemRequest>();
  private ready: Stem[] = [];
  private lastRequestBar = -Infinity;
  private lastSection: MusicSection | null = null;
  private onStem: ((stem: Stem) => void) | null = null;

  constructor(
    engine: GenerativeEngine | null,
    config: StemDirectorConfig = DEFAULT_STEM_DIRECTOR_CONFIG,
  ) {
    this.engine = engine;
    this.config = config;
  }

  subscribe(listener: (stem: Stem) => void): void {
    this.onStem = listener;
  }

  get pendingCount(): number {
    return this.inFlight.size;
  }

  stems(): Stem[] {
    return [...this.ready];
  }

  /** Call once per bar. Returns the request that was issued, if any. */
  maybeRequest(params: MusicParams, barIndex: number): StemRequest | null {
    const engine = this.engine;
    if (!engine || !engine.info.available) return null;

    const sectionChanged = this.lastSection !== null && this.lastSection !== params.section;
    this.lastSection = params.section;
    const due = barIndex - this.lastRequestBar >= this.config.refreshBars;
    const shouldRequest =
      this.lastRequestBar === -Infinity ||
      due ||
      (this.config.requestOnSectionChange && sectionChanged);

    if (!shouldRequest) return null;
    if (this.inFlight.size >= this.config.maxInFlight) return null;

    const request: StemRequest = {
      prompt: params.prompt,
      durationSec: this.config.durationSec,
      bpm: params.bpm,
      seed: params.seed,
      section: params.section,
      barIndex,
    };
    const key = `${hashString(request.prompt)}:${barIndex}`;
    this.lastRequestBar = barIndex;
    this.inFlight.set(key, request);

    void engine
      .render(request)
      .then((stem) => {
        this.ready.push(stem);
        if (this.ready.length > this.config.historySize) this.ready.shift();
        this.onStem?.(stem);
      })
      .catch((error: unknown) => {
        const stem: Stem = {
          id: `error-${key}`,
          engineId: engine.info.id,
          prompt: request.prompt,
          audioUrl: null,
          durationSec: request.durationSec,
          bpm: request.bpm,
          section: request.section,
          requestedAt: Date.now(),
          readyAt: Date.now(),
          error: error instanceof Error ? error.message : String(error),
        };
        this.ready.push(stem);
        if (this.ready.length > this.config.historySize) this.ready.shift();
        this.onStem?.(stem);
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    return request;
  }
}
