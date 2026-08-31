import { clamp, hashString, lerp, mapRange } from './math.js';
import { DEFAULT_DIRECTIVE, TUNABLE_KNOBS } from './types.js';
import type {
  CrowdState,
  DjDirective,
  KnobVector,
  MusicParams,
  ScaleMode,
  TunableKnob,
} from './types.js';
import type { SectionPlan } from './director.js';

export interface MappingConfig {
  /** How strongly a rising or falling room is extrapolated, in energy per (unit/s). */
  trendLead: number;
  /** Maximum BPM change per bar. Beyond this it stops sounding like one set. */
  maxBpmDeltaPerBar: number;
  /** Maximum change per bar for a 0..1 knob. */
  maxKnobDeltaPerBar: number;
  /** Weight given to matching the crowd's own movement tempo. */
  cadencePull: number;
  /** Bars between harmonic moves. */
  keyChangeBars: number;
  /** Tempo authority handed to the learner's tempoBias knob, in BPM. */
  maxTempoBiasBpm: number;
}

export const DEFAULT_MAPPING_CONFIG: MappingConfig = {
  trendLead: 6,
  maxBpmDeltaPerBar: 0.9,
  maxKnobDeltaPerBar: 0.06,
  cadencePull: 0.35,
  keyChangeBars: 64,
  maxTempoBiasBpm: 6,
};

export interface MappingInput {
  crowd: CrowdState;
  plan: SectionPlan;
  directive: DjDirective;
  /** Learner offsets per knob, roughly -0.3..0.3. */
  offsets: Partial<KnobVector>;
  barIndex: number;
  sessionId: string;
  /** Previous parameters, used for slew limiting. Null on the first bar. */
  previous: MusicParams | null;
  config?: MappingConfig;
}

/** Circle-of-fifths walk, so harmonic moves are related rather than random. */
const FIFTHS = [0, 7, 2, 9, 4, 11, 5];

/**
 * The pipeline box from the design document: crowd state in, generator control
 * parameters out. Deliberately a pure function so a set can be replayed
 * bar-for-bar from a recorded biometric log.
 */
export function mapCrowdToMusic(input: MappingInput): MusicParams {
  const cfg = input.config ?? DEFAULT_MAPPING_CONFIG;
  const { crowd, plan, barIndex, previous } = input;
  const directive = { ...DEFAULT_DIRECTIVE, ...input.directive };

  const influence = clamp(directive.crowdInfluence ?? 0.8);
  const bpmRange = directive.bpmRange ?? DEFAULT_DIRECTIVE.bpmRange;

  const targetEnergy = resolveTargetEnergy(crowd, plan, directive, influence, cfg);
  const buildSweep = plan.section === 'build' ? plan.progress : 0;
  const isDrop = plan.section === 'drop';
  const isQuiet = plan.section === 'breakdown' || plan.section === 'cooldown';

  // Knob targets. Each line is a musical opinion, kept explicit so it can be
  // argued with, tuned, or overridden per venue.
  const raw: KnobVector = {
    energy: targetEnergy,
    density: clamp(0.22 + 0.55 * targetEnergy + 0.22 * plan.tension),
    brightness: clamp(0.28 + 0.42 * targetEnergy + 0.3 * buildSweep - 0.15 * crowd.exertion),
    // The bass leaves during a build and slams back on the drop. This is the
    // single most reliable physical cue a floor responds to.
    bassWeight: clamp(0.42 + 0.45 * targetEnergy - 0.55 * buildSweep + (isDrop ? 0.15 : 0)),
    percussion: clamp(0.28 + 0.5 * crowd.movement + 0.25 * plan.tension),
    atmosphere: clamp(0.62 - 0.45 * targetEnergy + (isQuiet ? 0.3 : 0)),
    tension: clamp(plan.tension),
    // Rhythmic liberties are earned: only push swing and syncopation once the
    // room is locked to the beat and moving together.
    swing: clamp(0.05 + 0.28 * crowd.entrainment * crowd.cohesion),
    syncopation: clamp(0.12 + 0.5 * crowd.entrainment * crowd.cohesion - 0.2 * buildSweep),
    // The mapping has no opinion on tempo beyond what energy implies; this knob
    // exists purely so the learner can discover a room's tempo preference.
    tempoBias: 0.5,
  };

  // A knob the DJ has pinned is theirs: the learner may shape how the set
  // sounds, but it does not get to argue with an explicit instruction.
  const djOwned = new Set<TunableKnob>();
  if (directive.targetEnergy != null) djOwned.add('energy');

  const knobs = {} as KnobVector;
  for (const knob of TUNABLE_KNOBS) {
    const offset = djOwned.has(knob) ? 0 : (input.offsets[knob] ?? 0);
    const target = clamp(raw[knob] + offset);
    const base = previous ? previous[knob] : target;
    knobs[knob] = slew(base, target, cfg.maxKnobDeltaPerBar);
  }

  const bpm = resolveBpm(crowd, knobs, bpmRange, previous, cfg);
  const mode = resolveMode(plan, directive);
  const root = FIFTHS[Math.floor(barIndex / cfg.keyChangeBars) % FIFTHS.length] as number;

  const params: MusicParams = {
    ...knobs,
    bpm,
    root,
    mode,
    section: plan.section,
    barsLeftInSection: plan.barsLeft,
    prompt: '',
    seed: hashString(`${input.sessionId}:${barIndex}`),
  };
  params.prompt = buildPrompt(params, crowd, directive);
  return params;
}

function resolveTargetEnergy(
  crowd: CrowdState,
  plan: SectionPlan,
  directive: DjDirective,
  influence: number,
  cfg: MappingConfig,
): number {
  if (directive.targetEnergy != null) {
    return clamp(directive.targetEnergy + plan.energyBias * (1 - influence * 0.5));
  }

  // An empty floor is an absence of data, not a request for silence. Hold a
  // warm-up groove rather than following a reading that means nothing.
  if (crowd.dancers === 0) return clamp(0.4 + plan.energyBias);

  // Lead the room rather than mirror it: extrapolate the trend a few seconds
  // forward, then ask for slightly more than the crowd is currently giving.
  const extrapolated = clamp(crowd.energy + crowd.trend.energy * cfg.trendLead);
  const crowdDriven = clamp(extrapolated + 0.06);
  return clamp(lerp(0.5, crowdDriven, influence) + plan.energyBias);
}

function resolveBpm(
  crowd: CrowdState,
  knobs: KnobVector,
  range: { min: number; max: number },
  previous: MusicParams | null,
  cfg: MappingConfig,
): number {
  const min = Math.min(range.min, range.max);
  const max = Math.max(range.min, range.max);
  let target = mapRange(knobs.energy, 0.15, 0.9, min, max);
  target += (knobs.tempoBias - 0.5) * 2 * cfg.maxTempoBiasBpm;

  // When the room is not locked in, move toward the tempo it is already
  // dancing at instead of insisting on ours.
  if (crowd.cadenceBpm != null && crowd.entrainment < 0.5 && crowd.dancers > 0) {
    const folded = foldTempo(crowd.cadenceBpm, min, max);
    if (folded != null) {
      const pull = cfg.cadencePull * (1 - crowd.entrainment);
      target = lerp(target, folded, pull);
    }
  }

  const clamped = clamp(target, min, max);
  if (!previous) return round(clamped, 1);
  return round(slew(previous.bpm, clamped, cfg.maxBpmDeltaPerBar), 1);
}

/** Brings a movement cadence into the playable tempo range by octaves. */
function foldTempo(cadenceBpm: number, min: number, max: number): number | null {
  let value = cadenceBpm;
  for (let i = 0; i < 4 && value < min; i += 1) value *= 2;
  for (let i = 0; i < 4 && value > max; i += 1) value /= 2;
  return value >= min && value <= max ? value : null;
}

function resolveMode(plan: SectionPlan, directive: DjDirective): ScaleMode {
  if (directive.mode) {
    // Breakdowns are where a set is allowed to breathe harmonically.
    if (plan.section === 'breakdown' && directive.mode === 'minor') return 'dorian';
    return directive.mode;
  }
  return 'minor';
}

function slew(previous: number, target: number, maxDelta: number): number {
  const delta = target - previous;
  if (Math.abs(delta) <= maxDelta) return target;
  return previous + Math.sign(delta) * maxDelta;
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export function noteName(midiOrPitchClass: number): string {
  return NOTE_NAMES[((midiOrPitchClass % 12) + 12) % 12] as string;
}

/**
 * Builds the text prompt for a generative audio model. Kept close to how
 * producers actually describe music, since that is what these models were
 * trained on.
 */
export function buildPrompt(
  params: MusicParams,
  crowd: CrowdState,
  directive: DjDirective,
): string {
  const style = directive.style ?? DEFAULT_DIRECTIVE.style;
  const parts: string[] = [style];

  parts.push(`${Math.round(params.bpm)} BPM`);
  parts.push(`${noteName(params.root)} ${params.mode}`);

  const energyWord =
    params.energy > 0.8
      ? 'peak-time, relentless'
      : params.energy > 0.6
        ? 'driving, confident'
        : params.energy > 0.4
          ? 'steady, hypnotic'
          : 'restrained, patient';
  parts.push(energyWord);

  const sectionWord: Record<MusicParams['section'], string> = {
    intro: 'sparse intro, few elements, space',
    groove: 'locked groove, rolling percussion',
    build: 'rising tension, filtered build, no bass, snare roll',
    drop: 'full drop, heavy sub bass, everything in',
    breakdown: 'breakdown, pads and reverb, beatless space',
    cooldown: 'come-down, warm and gentle, reduced percussion',
  };
  parts.push(sectionWord[params.section]);

  if (params.bassWeight > 0.7) parts.push('deep sub bass forward');
  if (params.brightness > 0.7) parts.push('bright open filter, airy highs');
  else if (params.brightness < 0.35) parts.push('dark, closed filter, muffled');
  if (params.atmosphere > 0.6) parts.push('wide atmospheric pads');
  if (params.percussion > 0.7) parts.push('busy percussion layers');
  if (params.syncopation > 0.55) parts.push('syncopated, off-grid accents');
  if (params.swing > 0.25) parts.push('swung groove');

  // A short human-readable note on the room. Useful for logs and for models
  // that respond to descriptive context.
  if (crowd.dancers > 0) {
    parts.push(
      `for a floor of ${crowd.dancers} ${crowd.cohesion > 0.6 ? 'moving as one' : 'in loose pockets'}`,
    );
  }

  return parts.join(', ');
}

export function knobVector(params: MusicParams): KnobVector {
  const out = {} as KnobVector;
  for (const knob of TUNABLE_KNOBS) out[knob] = params[knob];
  return out;
}

export function knobDelta(next: KnobVector, previous: KnobVector): Record<TunableKnob, number> {
  const out = {} as Record<TunableKnob, number>;
  for (const knob of TUNABLE_KNOBS) out[knob] = next[knob] - previous[knob];
  return out;
}
