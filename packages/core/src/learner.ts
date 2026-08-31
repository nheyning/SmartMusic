import { clamp, createRandom, lerp, norm } from './math.js';
import { TUNABLE_KNOBS } from './types.js';
import type {
  CrowdState,
  KnobVector,
  LearnerInsight,
  LearnerState,
  MusicSection,
  TunableKnob,
} from './types.js';

export interface LearnerConfig {
  /**
   * Weights of the scalar crowd score the learner maximises.
   *
   * These are set from measurement, not taste: against the simulated crowd,
   * entrainment tracks true enjoyment best (r = 0.75), ahead of the composite
   * energy reading (0.71) and movement (0.69), with arousal a distant and
   * lagging fourth (0.57). Cohesion is left at zero because it is mildly
   * *negatively* correlated (-0.16) - a room standing still all together scores
   * as perfectly cohesive, so it describes the floor rather than measuring
   * whether the floor is enjoying itself.
   *
   * Weighting raw energy heavily measurably hurts: an energy-led reward came out
   * 0.017 +/- 0.008 worse on true enjoyment across 36 simulated sets, because
   * heart rate and movement can be driven up by working a room harder whether or
   * not it is having a good time. "Are they dancing in time, and are they still
   * on the floor" turned out to be the better question.
   *
   * Reproduce with `pnpm --filter @smartmusic/core measure`; see
   * `docs/ARCHITECTURE.md` for the full result and its limits.
   */
  scoreWeights: {
    energy: number;
    entrainment: number;
    cohesion: number;
    participation: number;
  };
  /**
   * A floor does not answer instantly. An action is credited with the crowd
   * response observed this long afterwards.
   */
  responseDelayMs: number;
  /** Width of the averaging window used when crediting a response. */
  responseWindowMs: number;
  /**
   * How long one probe is held before the next change.
   *
   * This is the single most important number in the learner. Changing the music
   * faster than the room can answer smears the credit for every change across
   * all of them, and the model learns nothing. Held at least as long as the
   * delay plus the measurement window, one change maps to one response - which
   * is also how a DJ tests an idea: try it for a phrase and watch.
   */
  probeMs: number;
  /** Score change that maps to a reward of roughly 0.75 after squashing. */
  rewardScale: number;
  /** Normalised-LMS learning rate. */
  learningRate: number;
  /**
   * Per-update shrinkage of every weight toward zero (leaky LMS).
   *
   * Without it, a knob the room is completely indifferent to still accumulates a
   * random-walk estimate and eventually gets acted on with full confidence. With
   * it, only an effect that keeps showing up in the same direction survives, and
   * "we found nothing" stays the default answer.
   */
  ridge: number;
  /** Exploration magnitude at the start of a set. */
  explorationStart: number;
  /** Exploration magnitude the model settles toward. */
  explorationFloor: number;
  /**
   * How many knobs are perturbed per probe.
   *
   * One probe yields one scalar reward, so moving everything at once makes the
   * result nearly impossible to attribute. Probing a few knobs at a time trades
   * breadth for an answer that means something.
   */
  probeKnobs: number;
  /**
   * Hard bound on how far the learner may pull any knob from the mapping. This
   * is also its authority at full confidence: a knob it is certain about and
   * that matters most settles here, and everything else proportionally short.
   */
  maxOffset: number;
  /**
   * How fast the offsets track their target, per action. Doubles as the pull
   * back toward zero, since the target is zero when the model believes nothing.
   */
  trackingRate: number;
  /** Dancers required before anything is treated as evidence. */
  minDancers: number;
  /** Evidence mass at which a knob's confidence reaches ~0.63. */
  confidenceScale: number;
  /**
   * How hard sustained negative reward pulls the offsets back toward the
   * deterministic mapping.
   *
   * An online optimiser in a non-stationary room can commit to a wrong
   * direction and then sit in a region so dead that it cannot see its way out.
   * This is the reflex a DJ has: if it is not working, go back to what did.
   * One-sided on purpose - a converged set has a reward near zero because there
   * is nothing left to gain, which is not a reason to retreat.
   */
  retreatGain: number;
}

export const DEFAULT_LEARNER_CONFIG: LearnerConfig = {
  scoreWeights: { energy: 0, entrainment: 0.7, cohesion: 0, participation: 0.3 },
  responseDelayMs: 9_000,
  responseWindowMs: 6_000,
  probeMs: 16_000,
  rewardScale: 0.035,
  learningRate: 0.35,
  ridge: 0.02,
  explorationStart: 0.12,
  explorationFloor: 0.05,
  probeKnobs: 2,
  maxOffset: 0.28,
  trackingRate: 0.08,
  minDancers: 3,
  confidenceScale: 0.6,
  retreatGain: 4,
};

/** Scalar readout of "is this working", 0..1. */
export function crowdScore(crowd: CrowdState, config = DEFAULT_LEARNER_CONFIG): number {
  const w = config.scoreWeights;
  const participation = crowd.dancers > 0 ? 1 - crowd.resting / crowd.dancers : 0;
  const total = w.energy + w.entrainment + w.cohesion + w.participation;
  return clamp(
    (crowd.energy * w.energy +
      crowd.entrainment * w.entrainment +
      crowd.cohesion * w.cohesion +
      participation * w.participation) /
      total,
  );
}

interface PendingAction {
  /** Knob movement that this action consisted of. */
  delta: KnobVector;
  actionAt: number;
  scoreBefore: number;
  /** Score slope before the action, per ms, used to predict the no-op outcome. */
  slopeBefore: number;
  creditAt: number;
  /** Section playing when the probe started; the probe is void if it changes. */
  section: MusicSection;
}

interface ScoreSample {
  t: number;
  score: number;
}

function zeroVector(): KnobVector {
  const out = {} as KnobVector;
  for (const knob of TUNABLE_KNOBS) out[knob] = 0;
  return out;
}

/**
 * The part of the system the README calls the "human algorithm": an online
 * model of how this particular room answers changes in the music.
 *
 * It is a normalised least-mean-squares estimate of d(crowd score)/d(knob),
 * with credit assignment delayed to match how long a floor takes to react, and
 * exploration that widens when the set is going badly. Deliberately small and
 * inspectable - the console shows exactly what it currently believes, because a
 * DJ will not hand over a room to a black box.
 */
export class CrowdResponseModel {
  private readonly config: LearnerConfig;
  private readonly random: () => number;

  private weights: KnobVector = zeroVector();
  private evidence: KnobVector = zeroVector();
  private offsets: KnobVector = zeroVector();

  private history: ScoreSample[] = [];
  private pending: PendingAction[] = [];

  private lastReward = 0;
  private averageReward = 0;
  private observations = 0;
  private discarded = 0;
  private nextActionAt: number | null = null;

  constructor(config: LearnerConfig = DEFAULT_LEARNER_CONFIG, seed = 0x5eed) {
    this.config = config;
    this.random = createRandom(seed);
  }

  /** Records the current crowd reading. Call every tick, not just every bar. */
  observe(crowd: CrowdState, nowMs: number): void {
    this.history.push({ t: nowMs, score: crowdScore(crowd, this.config) });
    const horizon = this.config.responseDelayMs + this.config.responseWindowMs * 3;
    const cutoff = nowMs - horizon - 1000;
    if (this.history.length > 4 && (this.history[0] as ScoreSample).t < cutoff) {
      this.history = this.history.filter((sample) => sample.t >= cutoff);
    }
  }

  /**
   * Credits matured actions and returns the knob offsets to apply.
   *
   * Safe to call every bar: the offsets only change when the current probe has
   * been held long enough to be attributable.
   *
   * @param section the section currently playing, so that probes interrupted by
   *                a build or a drop can be discarded rather than credited with
   *                an effect they had nothing to do with
   */
  step(
    crowd: CrowdState,
    nowMs: number,
    enabled: boolean,
    section: MusicSection = 'groove',
  ): KnobVector {
    const cfg = this.config;
    this.creditMatured(nowMs, section);

    if (!enabled || crowd.dancers < cfg.minDancers) {
      // Without a crowd there is nothing to learn from, so unwind gently and
      // let the deterministic mapping speak.
      this.offsets = scaleVector(this.offsets, 1 - cfg.trackingRate * 2);
      this.nextActionAt = null;
      return { ...this.offsets };
    }

    if (this.nextActionAt !== null && nowMs < this.nextActionAt) {
      return { ...this.offsets };
    }

    const proposed = this.proposeOffsets();
    const delta = subtractVector(proposed, this.offsets);
    // The score just before the change, measured over the tail of the probe
    // that is ending.
    const scoreBefore = this.scoreAround(nowMs - cfg.responseWindowMs / 2);
    this.offsets = proposed;
    this.nextActionAt = nowMs + this.probeDurationMs();

    if (norm(Object.values(delta)) > 1e-4) {
      this.pending.push({
        delta,
        actionAt: nowMs,
        scoreBefore,
        slopeBefore: this.recentSlope(nowMs),
        // Measure the window that sits entirely after the room has had time to
        // answer, and entirely inside the probe that is being judged.
        creditAt: nowMs + cfg.responseDelayMs + cfg.responseWindowMs / 2,
        section,
      });
    }

    return { ...this.offsets };
  }

  private probeDurationMs(): number {
    const cfg = this.config;
    return Math.max(cfg.probeMs, cfg.responseDelayMs + cfg.responseWindowMs);
  }

  private proposeOffsets(): KnobVector {
    const cfg = this.config;
    const exploration = this.explorationMagnitude();

    let strongest = 0;
    for (const knob of TUNABLE_KNOBS) strongest = Math.max(strongest, Math.abs(this.weights[knob]));

    const probed = this.chooseProbeKnobs();
    const trust = this.trust();

    const next = {} as KnobVector;
    for (const knob of TUNABLE_KNOBS) {
      // Act in proportion to belief and to the evidence behind it. Following
      // only the sign of the gradient would slam every knob to its bound,
      // including ones the model has barely tested.
      const belief = strongest > 1e-6 ? this.weights[knob] / strongest : 0;
      const target = cfg.maxOffset * belief * this.confidenceOf(knob) * trust;
      const tracked = lerp(this.offsets[knob], target, cfg.trackingRate);
      const noise = probed.has(knob) ? (this.random() * 2 - 1) * exploration : 0;
      next[knob] = clamp(tracked + noise, -cfg.maxOffset, cfg.maxOffset);
    }
    return next;
  }

  /** Picks which knobs this probe perturbs, favouring the least-tested ones. */
  private chooseProbeKnobs(): Set<TunableKnob> {
    const count = Math.max(1, Math.min(this.config.probeKnobs, TUNABLE_KNOBS.length));
    const candidates = [...TUNABLE_KNOBS];
    const chosen = new Set<TunableKnob>();

    // Weighted draw without replacement: a knob with less evidence behind it is
    // more likely to be probed, so attention spreads across the whole surface.
    while (chosen.size < count && candidates.length > 0) {
      const weights = candidates.map((knob) => 1 / (1 + this.evidence[knob]));
      const total = weights.reduce((a, b) => a + b, 0);
      let target = this.random() * total;
      let index = candidates.length - 1;
      for (let i = 0; i < candidates.length; i += 1) {
        target -= weights[i] as number;
        if (target <= 0) {
          index = i;
          break;
        }
      }
      chosen.add(candidates[index] as TunableKnob);
      candidates.splice(index, 1);
    }
    return chosen;
  }

  private confidenceOf(knob: TunableKnob): number {
    return clamp(1 - Math.exp(-this.evidence[knob] / this.config.confidenceScale));
  }

  /** 1 while the room is responding, falling toward 0 when it is not. */
  private trust(): number {
    return clamp(1 + this.config.retreatGain * Math.min(0, this.averageReward));
  }

  private explorationMagnitude(): number {
    const cfg = this.config;
    // Anneal with evidence, but re-open when the room is not responding: a set
    // that is dying is exactly when a DJ starts taking risks.
    const annealed =
      cfg.explorationFloor +
      (cfg.explorationStart - cfg.explorationFloor) * Math.exp(-this.observations / 40);
    const desperation = clamp(-this.averageReward * 1.5) * cfg.explorationStart;
    return clamp(annealed + desperation, 0, cfg.explorationStart * 2);
  }

  private creditMatured(nowMs: number, section: MusicSection): void {
    if (this.pending.length === 0) return;
    const ready = this.pending.filter((action) => nowMs >= action.creditAt);
    if (ready.length === 0) return;
    this.pending = this.pending.filter((action) => nowMs < action.creditAt);

    for (const action of ready) {
      // A build or a drop moves the room far harder than any knob nudge. If one
      // landed during the probe, the result says nothing about the change.
      if (action.section !== section) {
        this.discarded += 1;
        continue;
      }
      const scoreAfter = this.scoreAround(action.creditAt);
      // Credit the change against what the room was going to do anyway. A floor
      // that is filling up makes every idea look brilliant; one that is
      // emptying makes every idea look terrible.
      const expected = clamp(
        action.scoreBefore + action.slopeBefore * (action.creditAt - action.actionAt),
      );
      const reward = Math.tanh((scoreAfter - expected) / this.config.rewardScale);
      this.applyUpdate(action.delta, reward);
    }
  }

  /** Least-squares slope of the crowd score over the last probe, per ms. */
  private recentSlope(nowMs: number): number {
    const from = nowMs - this.probeDurationMs();
    const samples = this.history.filter((sample) => sample.t >= from && sample.t <= nowMs);
    if (samples.length < 4) return 0;

    let sumT = 0;
    let sumS = 0;
    for (const sample of samples) {
      sumT += sample.t - from;
      sumS += sample.score;
    }
    const meanT = sumT / samples.length;
    const meanS = sumS / samples.length;

    let covariance = 0;
    let variance = 0;
    for (const sample of samples) {
      const dt = sample.t - from - meanT;
      covariance += dt * (sample.score - meanS);
      variance += dt * dt;
    }
    return variance > 1e-9 ? covariance / variance : 0;
  }

  private applyUpdate(delta: KnobVector, reward: number): void {
    const cfg = this.config;
    const values = Object.values(delta);
    const energy = values.reduce((acc, value) => acc + value * value, 0);
    if (energy < 1e-8) return;

    let predicted = 0;
    for (const knob of TUNABLE_KNOBS) predicted += this.weights[knob] * delta[knob];
    const error = reward - predicted;

    for (const knob of TUNABLE_KNOBS) {
      const step = (cfg.learningRate * error * delta[knob]) / (energy + 1e-6);
      const leaked = this.weights[knob] * (1 - cfg.ridge);
      this.weights[knob] = clamp(leaked + step, -8, 8);
      this.evidence[knob] += Math.abs(delta[knob]);
    }

    this.lastReward = reward;
    this.observations += 1;
    const alpha = this.observations < 10 ? 0.25 : 0.08;
    this.averageReward += alpha * (reward - this.averageReward);
  }

  /** Mean score in the response window ending at `t`. */
  private scoreAround(t: number): number {
    const half = this.config.responseWindowMs / 2;
    const samples = this.history.filter((sample) => sample.t >= t - half && sample.t <= t + half);
    if (samples.length > 0) {
      return samples.reduce((acc, sample) => acc + sample.score, 0) / samples.length;
    }
    // No sample inside the window: fall back to the nearest reading.
    let nearest: ScoreSample | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const sample of this.history) {
      const distance = Math.abs(sample.t - t);
      if (distance < bestDistance) {
        bestDistance = distance;
        nearest = sample;
      }
    }
    return nearest?.score ?? 0;
  }

  get currentOffsets(): KnobVector {
    return { ...this.offsets };
  }

  insights(): LearnerInsight[] {
    const out: LearnerInsight[] = [];
    for (const knob of TUNABLE_KNOBS) {
      out.push({
        knob,
        effect: this.weights[knob],
        confidence: this.confidenceOf(knob),
      });
    }
    return out.sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect));
  }

  state(): LearnerState {
    return {
      lastReward: this.lastReward,
      averageReward: this.averageReward,
      exploration: this.explorationMagnitude(),
      observations: this.observations,
      discarded: this.discarded,
      insights: this.insights(),
    };
  }

  reset(): void {
    this.weights = zeroVector();
    this.evidence = zeroVector();
    this.offsets = zeroVector();
    this.history = [];
    this.pending = [];
    this.lastReward = 0;
    this.averageReward = 0;
    this.observations = 0;
    this.discarded = 0;
    this.nextActionAt = null;
  }
}

function scaleVector(vector: KnobVector, factor: number): KnobVector {
  const out = {} as KnobVector;
  for (const knob of TUNABLE_KNOBS) out[knob] = vector[knob] * factor;
  return out;
}

function subtractVector(a: KnobVector, b: KnobVector): KnobVector {
  const out = {} as KnobVector;
  for (const knob of TUNABLE_KNOBS) out[knob] = a[knob] - b[knob];
  return out;
}
