import { clamp, createRandom, ewma, lerp } from './math.js';
import type { BiometricSample, MusicParams, MusicSection } from './types.js';

/**
 * The hidden preferences of one simulated dancer. The learner never sees this
 * struct - discovering its shape from movement and pulse alone is exactly the
 * problem the README calls the "human algorithm".
 */
export interface DancerTaste {
  preferredBpm: number;
  /** Tolerance around the preferred tempo, in BPM. */
  bpmTolerance: number;
  preferredBass: number;
  preferredDensity: number;
  preferredBrightness: number;
  /** How much the dancer copies the people around them, 0..1. */
  conformity: number;
  /** How quickly repetition becomes boring, 0..1. */
  noveltyAppetite: number;
  /** Fitness: how long they can hold a peak, 0..1. */
  stamina: number;
  restingHeartRate: number;
  /** Heart rate range above resting the dancer can reach, bpm. */
  heartRateReserve: number;
  /** Reaction to drops and builds, 0..1. */
  drama: number;
}

export interface VirtualDancerOptions {
  deviceId: string;
  zone?: string | null;
  taste: DancerTaste;
  seed: number;
  /** Set false to simulate a motion-only watch with no optical HR. */
  hasHeartRate?: boolean;
}

const SECTION_BONUS: Record<MusicSection, number> = {
  intro: -0.1,
  groove: 0.05,
  build: 0.15,
  drop: 0.3,
  breakdown: -0.15,
  cooldown: -0.25,
};

export function randomTaste(random: () => number): DancerTaste {
  return {
    preferredBpm: 118 + random() * 18,
    bpmTolerance: 5 + random() * 9,
    preferredBass: 0.45 + random() * 0.5,
    preferredDensity: 0.35 + random() * 0.5,
    preferredBrightness: 0.3 + random() * 0.5,
    conformity: 0.15 + random() * 0.5,
    noveltyAppetite: random() * 0.7,
    stamina: 0.3 + random() * 0.65,
    restingHeartRate: 54 + random() * 24,
    heartRateReserve: 65 + random() * 45,
    drama: 0.2 + random() * 0.8,
  };
}

/**
 * A simulated person on the floor. Reacts to music parameters with realistic
 * lag, gets tired, gets bored, and reports the same shape of data a real watch
 * would. Good enough to develop and test the whole loop against, not a claim
 * about human physiology.
 */
export class VirtualDancer {
  readonly deviceId: string;
  readonly zone: string | null;
  readonly taste: DancerTaste;

  private readonly random: () => number;
  private readonly hasHeartRate: boolean;

  private movement = 0;
  private heartRate: number;
  private fatigue = 0;
  private boredom = 0;
  private skinTemp = 33.2;
  private enjoyment = 0.5;
  private paramMemory: { bpm: number; density: number; brightness: number } | null = null;
  private onFloor = true;
  private jerk = 0;

  constructor(options: VirtualDancerOptions) {
    this.deviceId = options.deviceId;
    this.zone = options.zone ?? null;
    this.taste = options.taste;
    this.random = createRandom(options.seed);
    this.hasHeartRate = options.hasHeartRate ?? true;
    this.heartRate = options.taste.restingHeartRate;
  }

  /** How much this dancer is currently enjoying the music, 0..1. */
  get currentEnjoyment(): number {
    return this.enjoyment;
  }

  get currentMovement(): number {
    return this.movement;
  }

  /**
   * Advances the dancer.
   *
   * @param params      music currently playing, or null for silence
   * @param crowdMovement mean movement of the room, for the conformity term
   * @param dtMs        elapsed time
   */
  update(params: MusicParams | null, crowdMovement: number, dtMs: number): void {
    const taste = this.taste;

    if (!params) {
      this.movement = ewma(this.movement, 0, dtMs, 6_000);
      this.updateBody(dtMs);
      return;
    }

    const bpmError = Math.abs(params.bpm - taste.preferredBpm) / taste.bpmTolerance;
    const tempoFit = Math.exp(-0.5 * bpmError * bpmError);

    const contentFit =
      0.28 * (1 - Math.abs(params.bassWeight - taste.preferredBass)) +
      0.2 * (1 - Math.abs(params.density - taste.preferredDensity)) +
      0.17 * (1 - Math.abs(params.brightness - taste.preferredBrightness)) +
      0.35 * (0.5 + SECTION_BONUS[params.section] * taste.drama);

    // Tempo gates everything else rather than averaging with it. At the wrong
    // tempo the best sound design in the world does not get a body moving.
    const fit = (0.35 + 0.65 * tempoFit) * contentFit;

    this.updateBoredom(params, dtMs);

    const target = clamp(
      fit * (1 - 0.45 * this.boredom) * (1 - 0.5 * this.fatigue * (1 - taste.stamina)),
    );
    // Feelings move faster than legs, but not instantly.
    this.enjoyment = ewma(this.enjoyment, target, dtMs, 5_000);

    const drive = clamp(0.3 + 0.8 * params.energy);
    const own = clamp(0.1 + 0.95 * this.enjoyment) * drive;
    const social = lerp(own, crowdMovement, taste.conformity * 0.6);

    // People leave the floor when they are bored, and drift back when it picks up.
    if (this.onFloor && this.enjoyment < 0.22 && this.random() < 0.02) this.onFloor = false;
    if (!this.onFloor && this.enjoyment > 0.45 && this.random() < 0.05) this.onFloor = true;

    const movementTarget = this.onFloor ? social : 0.03 * this.random();
    this.movement = ewma(this.movement, clamp(movementTarget), dtMs, 3_000);

    const jerkTarget =
      params.section === 'drop'
        ? 0.55 + 0.4 * taste.drama
        : clamp(0.15 + 0.5 * params.syncopation + 0.3 * this.movement);
    this.jerk = ewma(this.jerk, clamp(jerkTarget), dtMs, 4_000);

    this.updateBody(dtMs);
  }

  private updateBoredom(params: MusicParams, dtMs: number) {
    const memory = this.paramMemory;
    if (!memory) {
      this.paramMemory = {
        bpm: params.bpm,
        density: params.density,
        brightness: params.brightness,
      };
      return;
    }
    const change =
      Math.abs(params.bpm - memory.bpm) / 10 +
      Math.abs(params.density - memory.density) +
      Math.abs(params.brightness - memory.brightness);
    // Sameness accrues boredom in proportion to appetite for novelty; change
    // discharges it. A section change is the strongest reset.
    const stimulation = clamp(change * 2);
    const target = clamp(this.taste.noveltyAppetite - stimulation);
    this.boredom = ewma(this.boredom, target, dtMs, target > this.boredom ? 90_000 : 20_000);
    this.paramMemory = {
      bpm: ewma(memory.bpm, params.bpm, dtMs, 60_000),
      density: ewma(memory.density, params.density, dtMs, 60_000),
      brightness: ewma(memory.brightness, params.brightness, dtMs, 60_000),
    };
  }

  private updateBody(dtMs: number) {
    const taste = this.taste;
    const load = clamp(this.movement * 0.85 + this.enjoyment * 0.15);
    const fatigueTau = load > this.fatigue ? 300_000 * (0.4 + taste.stamina) : 420_000;
    this.fatigue = ewma(this.fatigue, load, dtMs, fatigueTau);

    const targetHr =
      taste.restingHeartRate +
      taste.heartRateReserve * clamp(0.78 * this.movement + 0.22 * this.enjoyment) +
      6 * this.fatigue;
    // Heart rate lags movement by roughly half a minute, which is why the
    // server treats movement as the fast channel and pulse as confirmation.
    this.heartRate = ewma(this.heartRate, targetHr, dtMs, 22_000);
    this.skinTemp = ewma(
      this.skinTemp,
      33.1 + 2.4 * this.fatigue + 0.6 * this.movement,
      dtMs,
      90_000,
    );
  }

  /** Produces the sample the watch would transmit. */
  sample(nowMs: number, trackBpm: number | null): BiometricSample {
    const noise = () => (this.random() - 0.5) * 2;
    const locked = this.enjoyment > 0.42 && this.movement > 0.15 && trackBpm != null;
    // A dancer who is into it moves on the beat, usually on half notes; one who
    // is not falls back to their own idle rhythm.
    const cadenceBpm = locked
      ? (trackBpm as number) / (this.movement > 0.55 ? 1 : 2) + noise() * 1.5
      : this.taste.preferredBpm / 2 + noise() * 12;

    return {
      deviceId: this.deviceId,
      sentAt: nowMs,
      heartRate: this.hasHeartRate ? Math.round(this.heartRate + noise() * 2) : null,
      hrvMs: this.hasHeartRate
        ? Math.round(clamp(1 - this.movement, 0.05, 1) * 70 + 15 + noise() * 4)
        : null,
      skinTempC: Math.round((this.skinTemp + noise() * 0.15) * 10) / 10,
      motion: {
        intensity: clamp(this.movement + noise() * 0.05),
        cadenceBpm: this.movement > 0.08 ? clamp(cadenceBpm, 20, 400) : null,
        cadenceConfidence: clamp(this.movement * 1.6 - 0.05),
        jerk: clamp(this.jerk + noise() * 0.05),
        vertical: clamp(0.3 + 0.5 * this.movement + noise() * 0.1),
      },
      zone: this.zone,
      battery: 0.6,
    };
  }
}

export interface VirtualCrowdOptions {
  size: number;
  seed?: number;
  zones?: readonly string[];
  /** Fraction of watches that report motion only. */
  motionOnlyShare?: number;
  /** Overrides applied to every dancer's taste, for targeted experiments. */
  tasteOverrides?: Partial<DancerTaste>;
}

/** A roomful of {@link VirtualDancer}s, with the conformity term wired up. */
export class VirtualCrowd {
  readonly dancers: VirtualDancer[] = [];
  private meanMovement = 0;

  constructor(options: VirtualCrowdOptions) {
    const random = createRandom(options.seed ?? 1234);
    const zones = options.zones ?? ['floor-front', 'floor-back', 'bar'];
    const motionOnlyShare = options.motionOnlyShare ?? 0.15;

    for (let i = 0; i < options.size; i += 1) {
      const taste = { ...randomTaste(random), ...options.tasteOverrides };
      this.dancers.push(
        new VirtualDancer({
          deviceId: `sim-${String(i + 1).padStart(3, '0')}`,
          zone: zones[Math.floor(random() * zones.length)] ?? null,
          taste,
          seed: Math.floor(random() * 0xffffffff),
          hasHeartRate: random() >= motionOnlyShare,
        }),
      );
    }
  }

  update(params: MusicParams | null, dtMs: number): void {
    for (const dancer of this.dancers) dancer.update(params, this.meanMovement, dtMs);
    let total = 0;
    for (const dancer of this.dancers) total += dancer.currentMovement;
    this.meanMovement = this.dancers.length > 0 ? total / this.dancers.length : 0;
  }

  samples(nowMs: number, trackBpm: number | null): BiometricSample[] {
    return this.dancers.map((dancer) => dancer.sample(nowMs, trackBpm));
  }

  /** Mean true enjoyment. Ground truth for evaluating the learner. */
  get meanEnjoyment(): number {
    if (this.dancers.length === 0) return 0;
    let total = 0;
    for (const dancer of this.dancers) total += dancer.currentEnjoyment;
    return total / this.dancers.length;
  }
}
