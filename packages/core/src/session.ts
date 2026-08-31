import {
  CrowdAggregator,
  DEFAULT_CROWD_CONFIG,
  emptyCrowdState,
  type CrowdConfig,
} from './crowd.js';
import {
  DEFAULT_DIRECTOR_CONFIG,
  ShowDirector,
  type DirectorConfig,
  type SectionPlan,
} from './director.js';
import {
  CrowdResponseModel,
  DEFAULT_LEARNER_CONFIG,
  crowdScore,
  type LearnerConfig,
} from './learner.js';
import { DEFAULT_MAPPING_CONFIG, mapCrowdToMusic, type MappingConfig } from './mapping.js';
import { ParametricScoreEngine, StemDirector, type ParametricEngine } from './engine.js';
import { barDurationMs } from './score.js';
import { hashString } from './math.js';
import { DEFAULT_DIRECTIVE } from './types.js';
import type {
  BiometricSample,
  CrowdState,
  DancerState,
  DjDirective,
  KnobVector,
  LearnerState,
  MusicParams,
  ScoreBar,
} from './types.js';
import type { ServerHaptic } from './protocol.js';

export interface SessionConfig {
  sessionId: string;
  /** Aggregation interval, ms. 250 ms is well inside human reaction time. */
  tickMs: number;
  /** How far ahead bars are generated so clients can schedule audio. */
  lookaheadBars: number;
  crowd: CrowdConfig;
  director: DirectorConfig;
  mapping: MappingConfig;
  learner: LearnerConfig;
  /** Bars between haptic cues pushed back to the watches. */
  hapticEveryBars: number;
}

export function defaultSessionConfig(sessionId = 'session'): SessionConfig {
  return {
    sessionId,
    tickMs: 250,
    lookaheadBars: 1,
    crowd: DEFAULT_CROWD_CONFIG,
    director: DEFAULT_DIRECTOR_CONFIG,
    mapping: DEFAULT_MAPPING_CONFIG,
    learner: DEFAULT_LEARNER_CONFIG,
    hapticEveryBars: 8,
  };
}

export interface TickResult {
  t: number;
  crowd: CrowdState;
  dancers: DancerState[];
  params: MusicParams;
  plan: SectionPlan;
  learner: LearnerState;
  /** Bars generated during this tick, in order. Usually empty or one. */
  bars: ScoreBar[];
  /** Haptic cue to push to the watches, when one is due. */
  haptic: ServerHaptic | null;
  /** Crowd score the learner is maximising, 0..1. */
  score: number;
}

/**
 * One room, one set. Owns the whole loop from the design diagram:
 * sensor data -> crowd state -> parameter mapping -> generator -> audio, plus
 * the return leg of haptics and the learner that closes it.
 *
 * Time is injected rather than read from the clock so a session can be
 * simulated, replayed from a log, or tested deterministically.
 */
export class SmartMusicSession {
  readonly config: SessionConfig;
  readonly aggregator: CrowdAggregator;
  readonly director: ShowDirector;
  readonly learner: CrowdResponseModel;
  readonly parametric: ParametricEngine;
  readonly stems: StemDirector;

  private directive: DjDirective = { ...DEFAULT_DIRECTIVE };
  private params: MusicParams | null = null;
  private plan: SectionPlan | null = null;
  private offsets: Partial<KnobVector> = {};
  private lastCrowd: CrowdState;
  private barIndex = -1;
  private nextBarAt: number | null = null;
  private lastHapticBar = -Infinity;
  private readonly sessionSeed: number;

  constructor(config: SessionConfig = defaultSessionConfig(), stems?: StemDirector) {
    this.config = config;
    this.aggregator = new CrowdAggregator(config.crowd);
    this.director = new ShowDirector(config.director);
    this.learner = new CrowdResponseModel(config.learner, hashString(config.sessionId));
    this.parametric = new ParametricScoreEngine();
    this.stems = stems ?? new StemDirector(null);
    this.sessionSeed = hashString(config.sessionId);
    this.lastCrowd = emptyCrowdState(0);
  }

  setDirective(directive: DjDirective): void {
    this.directive = { ...this.directive, ...directive };
  }

  get currentDirective(): DjDirective {
    return { ...this.directive };
  }

  get currentParams(): MusicParams | null {
    return this.params ? { ...this.params } : null;
  }

  get currentBarIndex(): number {
    return this.barIndex;
  }

  ingest(sample: BiometricSample, nowMs: number): void {
    this.aggregator.ingest(sample, nowMs, this.params?.bpm ?? null);
  }

  removeDevice(deviceId: string): void {
    this.aggregator.remove(deviceId);
  }

  resetLearner(): void {
    this.learner.reset();
  }

  /** Advances the session. Call every `tickMs`. */
  tick(nowMs: number): TickResult {
    const { crowd, dancers } = this.aggregator.tick(nowMs);
    this.lastCrowd = crowd;
    this.learner.observe(crowd, nowMs);

    let nextBarAt: number = this.nextBarAt ?? nowMs;

    const bars: ScoreBar[] = [];
    let haptic: ServerHaptic | null = null;
    const horizon = nowMs + this.lookaheadMs();

    // Generate every bar whose start time falls inside the lookahead horizon.
    // Guarded so a long pause (a laptop lid closing) cannot generate a thousand
    // bars at once.
    let guard = 0;
    while (nextBarAt <= horizon && guard < 8) {
      guard += 1;
      const bar = this.generateBar(nextBarAt, crowd, nowMs);
      bars.push(bar);
      nextBarAt += barDurationMs(bar.bpm, bar.beatsPerBar);
      const cue = this.maybeHaptic(bar);
      if (cue) haptic = cue;
    }
    // A long stall must not leave the bar clock permanently behind the wall clock.
    this.nextBarAt = nextBarAt < nowMs ? nowMs : nextBarAt;

    if (!this.params || !this.plan) {
      // First tick before any bar exists: fall back to a neutral readout.
      const plan = this.director.advance(0, crowd, this.directive);
      this.plan = plan;
      this.params = mapCrowdToMusic({
        crowd,
        plan,
        directive: this.directive,
        offsets: {},
        barIndex: 0,
        sessionId: this.config.sessionId,
        previous: null,
        config: this.config.mapping,
      });
    }

    return {
      t: nowMs,
      crowd,
      dancers,
      params: { ...this.params },
      plan: { ...this.plan },
      learner: this.learner.state(),
      bars,
      haptic,
      score: crowdScore(crowd, this.config.learner),
    };
  }

  private lookaheadMs(): number {
    const bpm = this.params?.bpm ?? 124;
    return barDurationMs(bpm) * this.config.lookaheadBars;
  }

  private generateBar(barStart: number, crowd: CrowdState, nowMs: number): ScoreBar {
    this.barIndex += 1;
    const barIndex = this.barIndex;

    const plan = this.director.advance(barIndex, crowd, this.directive);
    const learningEnabled = this.directive.learningEnabled ?? true;
    this.offsets = this.learner.step(crowd, nowMs, learningEnabled, plan.section);

    const params = mapCrowdToMusic({
      crowd,
      plan,
      directive: this.directive,
      offsets: this.offsets,
      barIndex,
      sessionId: this.config.sessionId,
      previous: this.params,
      config: this.config.mapping,
    });

    this.plan = plan;
    this.params = params;
    this.stems.maybeRequest(params, barIndex);

    return this.parametric.bar({
      params,
      barIndex,
      startsAt: barStart,
      sectionBar: plan.barsElapsed,
      sessionSeed: this.sessionSeed,
    });
  }

  private maybeHaptic(bar: ScoreBar): ServerHaptic | null {
    if (bar.index - this.lastHapticBar < this.config.hapticEveryBars) return null;
    this.lastHapticBar = bar.index;
    const beatMs = 60_000 / bar.bpm;
    const params = this.params;
    const section = bar.section;

    const pattern: ServerHaptic['pattern'] =
      section === 'build'
        ? 'build'
        : section === 'drop'
          ? 'drop'
          : section === 'cooldown' || section === 'breakdown'
            ? 'cooldown'
            : 'downbeat';

    return {
      type: 'server/haptic',
      pattern,
      intervalMs: pattern === 'downbeat' ? beatMs * bar.beatsPerBar : beatMs,
      intensity: params ? Math.max(0.2, Math.min(1, params.energy * 0.7 + 0.3)) : 0.5,
      startsAt: bar.startsAt,
      durationMs: barDurationMs(bar.bpm, bar.beatsPerBar) * this.config.hapticEveryBars,
    };
  }

  /** Read-only snapshot, e.g. for a console that has just connected. */
  snapshot(): {
    crowd: CrowdState;
    params: MusicParams | null;
    plan: SectionPlan | null;
    learner: LearnerState;
  } {
    return {
      crowd: this.lastCrowd,
      params: this.currentParams,
      plan: this.plan ? { ...this.plan } : null,
      learner: this.learner.state(),
    };
  }
}
