import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Sensor layer: what a smartwatch reports                                    */
/* -------------------------------------------------------------------------- */

/**
 * Motion features are computed on the watch rather than shipped raw: a 50 Hz
 * three-axis accelerometer stream per wrist would saturate the radio and the
 * server long before a room fills up.
 */
export const motionFeaturesSchema = z.object({
  /** Gravity-removed acceleration RMS, normalised to 0..1 (1 ~= hard dancing). */
  intensity: z.number().min(0).max(1),
  /** Dominant movement periodicity in movements per minute, if detectable. */
  cadenceBpm: z.number().min(20).max(400).nullish(),
  /** Confidence of the cadence estimate, 0..1. */
  cadenceConfidence: z.number().min(0).max(1).nullish(),
  /** Normalised jerk: how abrupt the movement is (stabs vs. sway). */
  jerk: z.number().min(0).max(1).nullish(),
  /** Vertical component share, 0..1: jumping vs. lateral movement. */
  vertical: z.number().min(0).max(1).nullish(),
});
export type MotionFeatures = z.infer<typeof motionFeaturesSchema>;

export const biometricSampleSchema = z.object({
  deviceId: z.string().min(1).max(64),
  /** Device clock, epoch ms. The server re-stamps with its own clock on ingest. */
  sentAt: z.number().int().nonnegative(),
  heartRate: z.number().min(25).max(240).nullish(),
  /** Heart rate variability (RMSSD, ms). Falls with arousal and with strain. */
  hrvMs: z.number().min(1).max(400).nullish(),
  /** Skin temperature in celsius. */
  skinTempC: z.number().min(20).max(45).nullish(),
  motion: motionFeaturesSchema,
  /** Free-form zone label, e.g. "floor-front", "bar", "smoking-area". */
  zone: z.string().min(1).max(48).nullish(),
  /** Watch battery, 0..1. Low battery watches are de-weighted, not dropped. */
  battery: z.number().min(0).max(1).nullish(),
});
export type BiometricSample = z.infer<typeof biometricSampleSchema>;

/** Consent flags. No sample is aggregated without an explicit opt-in. */
export const consentSchema = z.object({
  biometrics: z.boolean(),
  motion: z.boolean(),
  location: z.boolean().default(false),
});
export type Consent = z.infer<typeof consentSchema>;

/* -------------------------------------------------------------------------- */
/* Dancer + crowd state: the processed view of the room                       */
/* -------------------------------------------------------------------------- */

/**
 * Per-person state after personal-baseline normalisation. A resting heart rate
 * of 48 and one of 92 must map onto the same "calm" reading, otherwise the
 * loudest signal in the room is body type rather than the music.
 */
export interface DancerState {
  deviceId: string;
  zone: string | null;
  /** Server clock of the most recent sample, epoch ms. */
  updatedAt: number;
  /** Elevation of heart rate over the personal baseline, 0..1. */
  arousal: number;
  /** Smoothed movement intensity, 0..1. */
  movement: number;
  /** How abrupt the movement is, 0..1. */
  attack: number;
  /** Agreement between this dancer's cadence and the current track tempo, 0..1. */
  entrainment: number;
  /** Accumulated exertion, 0..1. Rises while dancing, decays while resting. */
  exertion: number;
  /** Estimated resting heart rate, bpm. */
  baselineHeartRate: number;
  heartRate: number | null;
  skinTempC: number | null;
  cadenceBpm: number | null;
  /** Aggregation weight, 0..1: drops for stale, low-confidence or idle devices. */
  weight: number;
  /** True when the device has gone quiet for longer than the drop-out window. */
  stale: boolean;
}

export interface ZoneState {
  zone: string;
  dancers: number;
  energy: number;
  movement: number;
  arousal: number;
}

/** The aggregate readout of the room at one tick. */
export interface CrowdState {
  /** Server clock, epoch ms. */
  t: number;
  /** Devices that reported inside the drop-out window. */
  dancers: number;
  /** Devices connected but not moving. */
  resting: number;
  /** Composite 0..1: the single number a DJ would read off the room. */
  energy: number;
  movement: number;
  arousal: number;
  /** 1 - normalised spread of movement: is the room moving as one body? */
  cohesion: number;
  /** Mean agreement between crowd cadence and track tempo, 0..1. */
  entrainment: number;
  /** Mean accumulated exertion, 0..1. High exertion caps how long a peak can hold. */
  exertion: number;
  meanHeartRate: number | null;
  meanSkinTempC: number | null;
  /** Dominant movement tempo of the crowd, movements per minute. */
  cadenceBpm: number | null;
  /** Per-second derivatives, the part a DJ actually reacts to. */
  trend: {
    energy: number;
    movement: number;
    arousal: number;
  };
  zones: ZoneState[];
}

/* -------------------------------------------------------------------------- */
/* Music parameters: the generator's control surface                          */
/* -------------------------------------------------------------------------- */

export const MUSIC_SECTIONS = [
  'intro',
  'groove',
  'build',
  'drop',
  'breakdown',
  'cooldown',
] as const;
export type MusicSection = (typeof MUSIC_SECTIONS)[number];

export const SCALE_MODES = ['minor', 'major', 'dorian', 'phrygian', 'lydian'] as const;
export type ScaleMode = (typeof SCALE_MODES)[number];

/**
 * Continuous knobs the mapping layer and the learner are allowed to move.
 * Everything here is 0..1 so a single gradient step can be applied uniformly.
 *
 * `tempoBias` is the exception in meaning rather than range: 0.5 is neutral and
 * it nudges the tempo within the DJ's range. Tempo is the strongest lever a
 * room has, so the learner needs to be able to reach it directly instead of
 * only through the energy mapping.
 */
export const TUNABLE_KNOBS = [
  'energy',
  'density',
  'brightness',
  'bassWeight',
  'percussion',
  'atmosphere',
  'tension',
  'swing',
  'syncopation',
  'tempoBias',
] as const;
export type TunableKnob = (typeof TUNABLE_KNOBS)[number];

export type KnobVector = Record<TunableKnob, number>;

export interface MusicParams extends KnobVector {
  bpm: number;
  root: number;
  mode: ScaleMode;
  section: MusicSection;
  /** Bars remaining in the current section, for clients that pre-render. */
  barsLeftInSection: number;
  /** Natural-language prompt for a generative audio model. */
  prompt: string;
  /** Stable seed so a given moment can be re-rendered identically. */
  seed: number;
}

/* -------------------------------------------------------------------------- */
/* DJ direction: the human stays in the loop                                  */
/* -------------------------------------------------------------------------- */

export const djDirectiveSchema = z.object({
  /** Genre/aesthetic words injected verbatim into the generator prompt. */
  style: z.string().max(200).optional(),
  bpmRange: z
    .object({ min: z.number().min(60).max(200), max: z.number().min(60).max(200) })
    .optional(),
  /** Overrides the crowd-derived target energy when set. */
  targetEnergy: z.number().min(0).max(1).nullish(),
  /** Forces a section; null hands control back to the director. */
  forceSection: z.enum(MUSIC_SECTIONS).nullish(),
  mode: z.enum(SCALE_MODES).optional(),
  /** 0 = ignore the crowd entirely, 1 = follow it completely. */
  crowdInfluence: z.number().min(0).max(1).optional(),
  /** Lets the director run builds and drops on its own. */
  allowDrops: z.boolean().optional(),
  /** Enables the online learner's exploration nudges. */
  learningEnabled: z.boolean().optional(),
});
export type DjDirective = z.infer<typeof djDirectiveSchema>;

export const DEFAULT_DIRECTIVE: Required<
  Pick<
    DjDirective,
    'style' | 'bpmRange' | 'crowdInfluence' | 'allowDrops' | 'learningEnabled' | 'mode'
  >
> &
  DjDirective = {
  style: 'melodic techno, analogue warmth, hypnotic',
  bpmRange: { min: 118, max: 134 },
  targetEnergy: null,
  forceSection: null,
  mode: 'minor',
  crowdInfluence: 0.8,
  allowDrops: true,
  learningEnabled: true,
};

/* -------------------------------------------------------------------------- */
/* Learner introspection                                                      */
/* -------------------------------------------------------------------------- */

/** What the learner currently believes about the room, exposed for the console. */
export interface LearnerInsight {
  knob: TunableKnob;
  /** Estimated crowd reward per unit of knob movement. */
  effect: number;
  /** 0..1 confidence from how much evidence that knob has accumulated. */
  confidence: number;
}

export interface LearnerState {
  /** Reward of the most recently credited action. */
  lastReward: number;
  /** Slow average of reward: is the set going well overall? */
  averageReward: number;
  /** Current exploration magnitude, 0..1. */
  exploration: number;
  /** Number of credited action/response pairs. */
  observations: number;
  /** Probes thrown away because a section change made them unattributable. */
  discarded: number;
  insights: LearnerInsight[];
}

/* -------------------------------------------------------------------------- */
/* Score: the note-level output of the parametric generator                   */
/* -------------------------------------------------------------------------- */

export type Instrument =
  'kick' | 'snare' | 'clap' | 'hat' | 'ride' | 'bass' | 'chord' | 'lead' | 'pad' | 'noise';

export interface NoteEvent {
  instrument: Instrument;
  /** Offset from the start of the bar, in beats. */
  beat: number;
  /** Length in beats. */
  duration: number;
  /** MIDI note number; percussion uses a nominal pitch. */
  midi: number;
  /** 0..1. */
  velocity: number;
}

export interface ScoreBar {
  /** Absolute bar index since the session started. */
  index: number;
  bpm: number;
  beatsPerBar: number;
  section: MusicSection;
  /** Wall-clock time this bar should start playing, epoch ms. */
  startsAt: number;
  events: NoteEvent[];
}
