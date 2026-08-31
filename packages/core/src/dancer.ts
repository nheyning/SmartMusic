import { clamp, ewma, mapRange, tempoDistance } from './math.js';
import type { BiometricSample, DancerState } from './types.js';

export interface DancerTrackerConfig {
  /** Time constant for the smoothed movement signal. Short: this is the fast lane. */
  movementTauMs: number;
  /** Time constant for the smoothed attack/jerk signal. */
  attackTauMs: number;
  /** Time constant for arousal smoothing. Heart rate lags movement by design. */
  arousalTauMs: number;
  /** Time constant for entrainment smoothing. */
  entrainmentTauMs: number;
  /** How fast the resting-heart-rate estimate follows a new low. */
  baselineFallTauMs: number;
  /**
   * How fast the baseline is allowed to rise, and only while the wearer is
   * still. While they are moving it is frozen: the elevation is the signal, so
   * letting it leak into the baseline would erase what we are measuring.
   */
  baselineRestRiseTauMs: number;
  /** Population prior for resting heart rate, used before evidence exists. */
  priorRestingHeartRate: number;
  /** Plausible bounds for an ambulatory adult's resting heart rate, bpm. */
  baselineBounds: { min: number; max: number };
  /** Exertion build-up and recovery time constants. */
  exertionRiseTauMs: number;
  exertionRecoverTauMs: number;
  /** Heart rate elevation, in bpm, that counts as full arousal. */
  heartRateReserveBpm: number;
  /** Movement below this counts as standing still. */
  movementFloor: number;
  /** No sample within this window and the device stops counting. */
  dropoutMs: number;
  /** Relative tempo error at which entrainment reaches zero. */
  entrainmentTolerance: number;
}

export const DEFAULT_DANCER_CONFIG: DancerTrackerConfig = {
  movementTauMs: 3_500,
  attackTauMs: 6_000,
  arousalTauMs: 12_000,
  entrainmentTauMs: 8_000,
  baselineFallTauMs: 120_000,
  baselineRestRiseTauMs: 180_000,
  priorRestingHeartRate: 68,
  baselineBounds: { min: 40, max: 110 },
  exertionRiseTauMs: 240_000,
  exertionRecoverTauMs: 420_000,
  heartRateReserveBpm: 45,
  movementFloor: 0.12,
  dropoutMs: 12_000,
  entrainmentTolerance: 0.18,
};

/**
 * Tracks one watch and turns its raw-ish samples into a personally normalised
 * dancer state. All smoothing is time-aware, so packet loss and variable radio
 * intervals do not distort the signal.
 */
export class DancerTracker {
  readonly deviceId: string;

  private zone: string | null = null;
  private updatedAt = 0;
  private lastSampleAt: number | null = null;
  private battery: number | null = null;

  private heartRate: number | null = null;
  private baselineHeartRate: number | null = null;
  private skinTempC: number | null = null;
  private cadenceBpm: number | null = null;
  private cadenceConfidence = 0;

  private movement = 0;
  private attack = 0;
  private arousal = 0;
  private entrainment = 0;
  private exertion = 0;

  private readonly config: DancerTrackerConfig;

  constructor(deviceId: string, config: DancerTrackerConfig = DEFAULT_DANCER_CONFIG) {
    this.deviceId = deviceId;
    this.config = config;
  }

  /**
   * @param sample   validated sample from the watch
   * @param nowMs    server clock, epoch ms (device clocks are not trusted)
   * @param trackBpm tempo currently playing, used for the entrainment estimate
   */
  ingest(sample: BiometricSample, nowMs: number, trackBpm: number | null): void {
    const dtMs = this.lastSampleAt === null ? 0 : Math.max(0, nowMs - this.lastSampleAt);
    this.lastSampleAt = nowMs;
    this.updatedAt = nowMs;
    const cfg = this.config;

    if (sample.zone != null) this.zone = sample.zone;
    if (sample.battery != null) this.battery = sample.battery;
    if (sample.skinTempC != null) {
      this.skinTempC = ewma(this.skinTempC, sample.skinTempC, dtMs, 30_000);
    }

    this.movement = ewma(this.movement, sample.motion.intensity, dtMs, cfg.movementTauMs);
    if (sample.motion.jerk != null) {
      this.attack = ewma(this.attack, sample.motion.jerk, dtMs, cfg.attackTauMs);
    }

    this.updateHeartRate(sample.heartRate ?? null, dtMs, cfg);
    this.updateEntrainment(sample, nowMs, trackBpm, dtMs, cfg);
    this.updateExertion(dtMs, cfg);
  }

  private updateHeartRate(rawHeartRate: number | null, dtMs: number, cfg: DancerTrackerConfig) {
    if (rawHeartRate == null) {
      // Motion-only device: infer arousal from movement so it still contributes.
      this.arousal = ewma(this.arousal, this.movement * 0.8, dtMs, cfg.arousalTauMs);
      return;
    }

    this.heartRate = ewma(this.heartRate, rawHeartRate, dtMs, 6_000);
    const hr = this.heartRate;

    if (this.baselineHeartRate === null) {
      // A watch can join at any point, including mid-dance. Start from a
      // population prior and assume most of any elevation above it is activity,
      // so a first reading of 150 is not recorded as someone's resting rate.
      const prior = cfg.priorRestingHeartRate;
      const initial = Math.min(hr, prior + 0.35 * Math.max(0, hr - prior));
      this.baselineHeartRate = clamp(initial, cfg.baselineBounds.min, cfg.baselineBounds.max);
    } else if (hr < this.baselineHeartRate) {
      this.baselineHeartRate = ewma(this.baselineHeartRate, hr, dtMs, cfg.baselineFallTauMs);
    } else if (this.movement < cfg.movementFloor) {
      this.baselineHeartRate = ewma(this.baselineHeartRate, hr, dtMs, cfg.baselineRestRiseTauMs);
    }
    this.baselineHeartRate = clamp(
      this.baselineHeartRate,
      cfg.baselineBounds.min,
      cfg.baselineBounds.max,
    );

    const elevation = hr - this.baselineHeartRate;
    const target = mapRange(elevation, 0, cfg.heartRateReserveBpm, 0, 1);
    this.arousal = ewma(this.arousal, target, dtMs, cfg.arousalTauMs);
  }

  private updateEntrainment(
    sample: BiometricSample,
    _nowMs: number,
    trackBpm: number | null,
    dtMs: number,
    cfg: DancerTrackerConfig,
  ) {
    const confidence = sample.motion.cadenceConfidence ?? 0;
    this.cadenceConfidence = confidence;
    if (sample.motion.cadenceBpm != null && confidence > 0.2) {
      this.cadenceBpm = sample.motion.cadenceBpm;
    } else if (this.movement < cfg.movementFloor) {
      this.cadenceBpm = null;
    }

    if (trackBpm == null || this.cadenceBpm == null || this.movement < cfg.movementFloor) {
      // Not enough evidence either way: let the estimate fade rather than lie.
      this.entrainment = ewma(this.entrainment, 0, dtMs, cfg.entrainmentTauMs * 2);
      return;
    }

    const distance = tempoDistance(this.cadenceBpm, trackBpm);
    const agreement = clamp(1 - distance / cfg.entrainmentTolerance);
    const target = agreement * clamp(confidence * 1.4);
    this.entrainment = ewma(this.entrainment, target, dtMs, cfg.entrainmentTauMs);
  }

  private updateExertion(dtMs: number, cfg: DancerTrackerConfig) {
    // Exertion is physical work, so movement leads. Arousal only contributes
    // above a threshold, otherwise a merely elevated pulse would read as
    // exhaustion and the set could never leave a cooldown.
    const load = clamp(this.movement * 0.75 + 0.35 * Math.max(0, this.arousal - 0.35));
    const tau = load > this.exertion ? cfg.exertionRiseTauMs : cfg.exertionRecoverTauMs;
    this.exertion = ewma(this.exertion, load, dtMs, tau);
  }

  /** Advances the decay-only signals when a device has gone quiet. */
  decay(nowMs: number): void {
    if (this.lastSampleAt === null) return;
    const dtMs = Math.max(0, nowMs - this.lastSampleAt);
    if (dtMs < this.config.dropoutMs) return;
    this.movement = ewma(this.movement, 0, dtMs, this.config.movementTauMs * 3);
    this.entrainment = ewma(this.entrainment, 0, dtMs, this.config.entrainmentTauMs * 3);
  }

  snapshot(nowMs: number): DancerState {
    const cfg = this.config;
    const age = nowMs - this.updatedAt;
    const stale = age > cfg.dropoutMs;
    // Freshness fades linearly across one dropout window past the deadline
    // instead of cutting out, which would make the crowd curve twitch.
    const freshness = clamp(1 - Math.max(0, age - cfg.dropoutMs) / cfg.dropoutMs);
    const batteryPenalty = this.battery != null && this.battery < 0.1 ? 0.6 : 1;

    return {
      deviceId: this.deviceId,
      zone: this.zone,
      updatedAt: this.updatedAt,
      arousal: clamp(this.arousal),
      movement: clamp(this.movement),
      attack: clamp(this.attack),
      entrainment: clamp(this.entrainment),
      exertion: clamp(this.exertion),
      baselineHeartRate: this.baselineHeartRate ?? 0,
      heartRate: this.heartRate,
      skinTempC: this.skinTempC,
      cadenceBpm: this.cadenceBpm,
      weight: clamp(freshness * batteryPenalty),
      stale,
    };
  }
}
