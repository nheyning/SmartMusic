import { clamp, createRandom, hashString } from './math.js';
import type { Instrument, MusicParams, NoteEvent, ScaleMode, ScoreBar } from './types.js';

export const SCALE_INTERVALS: Record<ScaleMode, readonly number[]> = {
  minor: [0, 2, 3, 5, 7, 8, 10],
  major: [0, 2, 4, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
};

const DRUM_MIDI: Record<string, number> = {
  kick: 36,
  snare: 38,
  clap: 39,
  hat: 42,
  ride: 51,
  noise: 0,
};

const STEPS_PER_BAR = 16;
const BEATS_PER_BAR = 4;

export interface GenerateBarOptions {
  params: MusicParams;
  /** Absolute bar index since the session started. */
  barIndex: number;
  /** Wall-clock time the bar should start, epoch ms. */
  startsAt: number;
  /** Bars elapsed inside the current section, used for fills and crashes. */
  sectionBar: number;
  /** Stable per-session seed so a set is reproducible. */
  sessionSeed: number;
}

/**
 * Turns music parameters into actual note events for one bar.
 *
 * This is the low-latency generator: it answers within a bar, which is what
 * makes the biometric feedback loop feel like an instrument rather than a
 * request queue. A prompt-driven audio model can be layered on top of it (see
 * `engine.ts`), but something has to be playing while that renders.
 */
export function generateBar(options: GenerateBarOptions): ScoreBar {
  const { params, barIndex, startsAt, sectionBar, sessionSeed } = options;
  const events: NoteEvent[] = [];

  // The pattern seed changes once per 4-bar phrase, not per bar: a groove needs
  // to repeat long enough to be recognised before it mutates.
  const phrase = Math.floor(barIndex / 4);
  const rng = createRandom(hashString(`${sessionSeed}:${phrase}:${params.section}`));
  const barRng = createRandom(params.seed);
  const scale = SCALE_INTERVALS[params.mode];
  const isLastBarOfPhrase = barIndex % 4 === 3;

  const push = (
    instrument: Instrument,
    step: number,
    durationSteps: number,
    midi: number,
    velocity: number,
  ) => {
    if (velocity <= 0.02) return;
    events.push({
      instrument,
      beat: (step / STEPS_PER_BAR) * BEATS_PER_BAR,
      duration: (durationSteps / STEPS_PER_BAR) * BEATS_PER_BAR,
      midi,
      velocity: clamp(velocity),
    });
  };

  const {
    section,
    energy,
    density,
    brightness,
    bassWeight,
    percussion,
    atmosphere,
    tension,
    syncopation,
  } = params;

  const beatless = section === 'breakdown';
  const buildProgress = section === 'build' ? clamp(sectionBar / 16) : 0;

  /* ---------------------------------------------------------------- drums */

  if (!beatless) {
    const kickVelocity = 0.75 + 0.25 * bassWeight - 0.25 * buildProgress;
    for (const step of [0, 4, 8, 12]) {
      push('kick', step, 1, DRUM_MIDI.kick as number, kickVelocity);
    }
    if (density > 0.55) push('kick', 14, 1, DRUM_MIDI.kick as number, kickVelocity * 0.55);
    if (syncopation > 0.45 && rng() > 0.4) {
      push('kick', rng() > 0.5 ? 7 : 10, 1, DRUM_MIDI.kick as number, kickVelocity * 0.45);
    }
  } else if (sectionBar % 8 === 0) {
    push('kick', 0, 1, DRUM_MIDI.kick as number, 0.5);
  }

  if (energy > 0.28 && !beatless) {
    const clapVelocity = 0.45 + 0.35 * energy;
    push('clap', 4, 1, DRUM_MIDI.clap as number, clapVelocity);
    push('clap', 12, 1, DRUM_MIDI.clap as number, clapVelocity);
  }

  // Hats carry the sense of speed. Offbeat eighths always; sixteenths once the
  // arrangement is dense enough to support them.
  if (!beatless || atmosphere > 0.5) {
    const hatVelocity = 0.3 + 0.35 * percussion + 0.15 * brightness;
    for (let step = 2; step < STEPS_PER_BAR; step += 4) {
      push('hat', step, 1, DRUM_MIDI.hat as number, hatVelocity);
    }
    if (density > 0.45) {
      for (let step = 0; step < STEPS_PER_BAR; step += 2) {
        if (step % 4 === 2) continue;
        push('hat', step, 1, DRUM_MIDI.hat as number, hatVelocity * 0.45);
      }
    }
    if (density > 0.72) {
      for (let step = 1; step < STEPS_PER_BAR; step += 2) {
        if (rng() < 0.35) continue;
        push('hat', step, 1, DRUM_MIDI.hat as number, hatVelocity * 0.3);
      }
    }
  }

  if (energy > 0.7 && percussion > 0.55) {
    for (let step = 0; step < STEPS_PER_BAR; step += 2) {
      push('ride', step, 1, DRUM_MIDI.ride as number, 0.16 + 0.14 * brightness);
    }
  }

  /* --------------------------------------------------------------- fills */

  if (section === 'build') {
    // Snare roll that doubles in rate as the build progresses: the oldest and
    // most effective way to tell a floor that something is coming.
    const rate = buildProgress > 0.75 ? 1 : buildProgress > 0.45 ? 2 : 4;
    for (let step = 0; step < STEPS_PER_BAR; step += rate) {
      const ramp = 0.25 + 0.6 * clamp(buildProgress + step / STEPS_PER_BAR / 3);
      push('snare', step, 1, DRUM_MIDI.snare as number, ramp);
    }
    push('noise', 0, STEPS_PER_BAR, DRUM_MIDI.noise as number, 0.25 + 0.6 * buildProgress);
  } else if (isLastBarOfPhrase && energy > 0.5 && !beatless) {
    for (const step of [13, 14, 15]) {
      push('snare', step, 1, DRUM_MIDI.snare as number, 0.3 + 0.3 * tension);
    }
  }

  if (section === 'drop' && sectionBar === 0) {
    push('noise', 0, 8, DRUM_MIDI.noise as number, 0.8);
  }

  /* ---------------------------------------------------------------- bass */

  if (bassWeight > 0.12 && section !== 'build') {
    const bassRoot = 36 + params.root;
    const bassVelocity = 0.45 + 0.5 * bassWeight;
    // Offbeat sixteenth bass, the spine of most club music.
    const pattern = syncopation > 0.4 ? [3, 7, 11, 14] : [2, 6, 10, 14];
    push('bass', 0, 2, bassRoot, bassVelocity);
    for (const step of pattern) {
      if (rng() < 0.15) continue;
      const degree = rng() < 0.75 ? 0 : (Math.floor(rng() * 3) + 1) * 2;
      const interval = scale[degree % scale.length] ?? 0;
      push('bass', step, 2, bassRoot + interval, bassVelocity * (0.7 + 0.3 * rng()));
    }
  }

  /* ------------------------------------------------------- chords + lead */

  const chordVelocity = 0.18 + 0.3 * atmosphere + 0.15 * tension;
  if (atmosphere > 0.18) {
    const padRoot = 48 + params.root;
    const triad = [0, 2, 4].map((degree) => padRoot + (scale[degree] ?? 0));
    const long = section === 'breakdown' || section === 'cooldown' || section === 'intro';
    if (long) {
      for (const midi of triad) push('pad', 0, STEPS_PER_BAR, midi, chordVelocity * 1.3);
    } else {
      const stabs = syncopation > 0.4 ? [3, 11] : [6, 14];
      for (const step of stabs) {
        for (const midi of triad) push('chord', step, 2, midi, chordVelocity);
      }
    }
  }

  if (brightness > 0.45 && (energy > 0.5 || section === 'build')) {
    const leadRoot = 72 + params.root;
    const arpLength = density > 0.6 ? 8 : 4;
    const stepSize = STEPS_PER_BAR / arpLength;
    for (let i = 0; i < arpLength; i += 1) {
      const degree = Math.floor(barRng() * scale.length);
      const octave = barRng() < 0.2 ? 12 : 0;
      const velocity = (0.16 + 0.28 * brightness) * (i % 2 === 0 ? 1 : 0.7);
      push(
        'lead',
        Math.round(i * stepSize),
        Math.max(1, Math.round(stepSize * 0.8)),
        leadRoot + (scale[degree] ?? 0) + octave,
        velocity,
      );
    }
  }

  events.sort((a, b) => a.beat - b.beat);

  return {
    index: barIndex,
    bpm: params.bpm,
    beatsPerBar: BEATS_PER_BAR,
    section: params.section,
    startsAt,
    events,
  };
}

/** Duration of one bar in milliseconds at the given tempo. */
export function barDurationMs(bpm: number, beatsPerBar = BEATS_PER_BAR): number {
  return (60_000 / bpm) * beatsPerBar;
}
