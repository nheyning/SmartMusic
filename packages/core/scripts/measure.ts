/**
 * Measurement harness for the tuning decisions in `@smartmusic/core`.
 *
 * Run with `pnpm --filter @smartmusic/core measure`.
 *
 * Two experiments, both against the simulated crowd in `virtual-crowd.ts`:
 *
 *  1. `signals` - correlate each biometric reading against the simulated
 *     crowd's true enjoyment. This is where the learner's reward weights come
 *     from; see `DEFAULT_LEARNER_CONFIG.scoreWeights`.
 *  2. `learner` - run matched sessions with learning on and off against rooms
 *     with a hidden taste, and report both the learner's own objective and the
 *     ground-truth enjoyment it cannot see.
 *
 * The gap between those last two numbers is the honest limitation of the whole
 * idea: the learner optimises activation, which is correlated with enjoyment but
 * is not the same thing.
 */
import { SmartMusicSession, defaultSessionConfig } from '../src/session.js';
import { VirtualCrowd } from '../src/virtual-crowd.js';
import { createRandom } from '../src/math.js';
import { TUNABLE_KNOBS } from '../src/types.js';
import type { CrowdState } from '../src/types.js';
import type { DancerTaste } from '../src/virtual-crowd.js';

const TICK_MS = 250;
const SAMPLE_MS = 1000;

interface SessionRun {
  enjoyment: number[];
  score: number[];
  bpm: number[];
  offsets: Record<string, number>;
  crowd: () => CrowdState | null;
}

function runSession(options: {
  seed: number;
  minutes: number;
  learningEnabled: boolean;
  size?: number;
  tasteOverrides?: Partial<DancerTaste>;
  reaim?: (t: number, random: () => number) => void;
  session?: SmartMusicSession;
}): SessionRun {
  const session = options.session ?? new SmartMusicSession(defaultSessionConfig('measure'));
  session.setDirective({ learningEnabled: options.learningEnabled });
  const crowd = new VirtualCrowd({
    size: options.size ?? 40,
    seed: options.seed,
    ...(options.tasteOverrides ? { tasteOverrides: options.tasteOverrides } : {}),
  });
  const random = createRandom(options.seed * 977);

  const enjoyment: number[] = [];
  const score: number[] = [];
  const bpm: number[] = [];
  let lastCrowd: CrowdState | null = null;
  let lastSampleAt = -Infinity;

  for (let t = 0; t <= options.minutes * 60_000; t += TICK_MS) {
    options.reaim?.(t, random);
    const params = session.currentParams;
    crowd.update(params, TICK_MS);

    if (t - lastSampleAt >= SAMPLE_MS) {
      lastSampleAt = t;
      for (const sample of crowd.samples(t, params?.bpm ?? null)) session.ingest(sample, t);
    }

    const result = session.tick(t);
    lastCrowd = result.crowd;
    enjoyment.push(crowd.meanEnjoyment);
    score.push(result.score);
    bpm.push(result.params.bpm);
  }

  return {
    enjoyment,
    score,
    bpm,
    offsets: session.learner.currentOffsets,
    crowd: () => lastCrowd,
  };
}

const tail = (values: number[], fraction = 3) => {
  const slice = values.slice(-Math.max(1, Math.floor(values.length / fraction)));
  return slice.reduce((a, b) => a + b, 0) / slice.length;
};

function correlation(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  const meanX = xs.slice(0, n).reduce((a, b) => a + b, 0) / n;
  const meanY = ys.slice(0, n).reduce((a, b) => a + b, 0) / n;
  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = (xs[i] as number) - meanX;
    const dy = (ys[i] as number) - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }
  return varX > 0 && varY > 0 ? cov / Math.sqrt(varX * varY) : 0;
}

/* ------------------------------------------------------------------ signals */

function measureSignals() {
  const readers: Record<string, (crowd: CrowdState) => number> = {
    energy: (crowd) => crowd.energy,
    movement: (crowd) => crowd.movement,
    arousal: (crowd) => crowd.arousal,
    entrainment: (crowd) => crowd.entrainment,
    cohesion: (crowd) => crowd.cohesion,
    participation: (crowd) => (crowd.dancers > 0 ? 1 - crowd.resting / crowd.dancers : 0),
  };

  const collected: Record<string, number[]> = Object.fromEntries(
    Object.keys(readers).map((name) => [name, []]),
  );
  const enjoyment: number[] = [];

  for (let seed = 1; seed <= 8; seed += 1) {
    const session = new SmartMusicSession(defaultSessionConfig(`signals-${seed}`));
    const crowd = new VirtualCrowd({ size: 35, seed });
    session.setDirective({ learningEnabled: false });
    const random = createRandom(seed * 977);
    let lastSampleAt = -Infinity;

    for (let t = 0; t <= 40 * 60_000; t += TICK_MS) {
      // Sweep the parameter space so the correlation is not measured over one
      // narrow slice of the possible music.
      if (t % 120_000 === 0) {
        const min = 112 + random() * 12;
        session.setDirective({
          bpmRange: { min, max: min + 4 + random() * 16 },
          targetEnergy: random(),
          crowdInfluence: random(),
        });
      }

      const params = session.currentParams;
      crowd.update(params, TICK_MS);
      if (t - lastSampleAt >= SAMPLE_MS) {
        lastSampleAt = t;
        for (const sample of crowd.samples(t, params?.bpm ?? null)) session.ingest(sample, t);
      }
      const result = session.tick(t);

      if (t > 90_000) {
        for (const [name, read] of Object.entries(readers)) {
          (collected[name] as number[]).push(read(result.crowd));
        }
        enjoyment.push(crowd.meanEnjoyment);
      }
    }
  }

  console.log(`\nsignals vs. true enjoyment  (n = ${enjoyment.length})`);
  const ranked = Object.entries(collected)
    .map(([name, values]) => ({ name, r: correlation(values, enjoyment) }))
    .sort((a, b) => b.r - a.r);
  for (const { name, r } of ranked) {
    console.log(`  ${name.padEnd(14)} r = ${r >= 0 ? ' ' : ''}${r.toFixed(3)}`);
  }
}

/* ------------------------------------------------------------------ learner */

const SCENARIOS: { name: string; taste: Partial<DancerTaste> }[] = [
  {
    name: 'narrow tempo preference (120 BPM, +/- 3.5)',
    taste: { preferredBpm: 120, bpmTolerance: 3.5, stamina: 0.9, noveltyAppetite: 0.15 },
  },
  {
    name: 'wants heavy bass, dark and dense',
    taste: {
      preferredBass: 0.95,
      preferredBrightness: 0.1,
      preferredDensity: 0.9,
      noveltyAppetite: 0.1,
      stamina: 0.9,
      bpmTolerance: 16,
    },
  },
];

/** Crowd seeds: different rooms. */
const CROWD_SEEDS = [21, 22, 23, 24];
/**
 * Session ids: different exploration sequences for the same room. The learner's
 * own randomness moves the result about as much as the room does, so a single
 * paired run proves nothing and has to be averaged over.
 */
const SESSION_IDS = ['set-a', 'set-b', 'set-c', 'set-d'];

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

function stdErr(values: number[]): number {
  if (values.length < 2) return 0;
  const mu = mean(values);
  const variance = values.reduce((acc, value) => acc + (value - mu) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance / values.length);
}

function measureLearner() {
  for (const scenario of SCENARIOS) {
    console.log(`\nlearning on/off: ${scenario.name}`);
    const enjoymentDeltas: number[] = [];
    const scoreDeltas: number[] = [];
    const bpmDeltas: number[] = [];
    const actedOn = new Map<string, number>();
    let enjoymentWins = 0;
    let scoreWins = 0;

    for (const sessionId of SESSION_IDS) {
      for (const seed of CROWD_SEEDS) {
        const make = (learningEnabled: boolean) =>
          runSession({
            seed,
            minutes: 40,
            learningEnabled,
            tasteOverrides: scenario.taste,
            session: new SmartMusicSession(defaultSessionConfig(sessionId)),
          });

        const on = make(true);
        const off = make(false);

        enjoymentDeltas.push(tail(on.enjoyment) - tail(off.enjoyment));
        scoreDeltas.push(tail(on.score) - tail(off.score));
        bpmDeltas.push(tail(on.bpm) - tail(off.bpm));
        if (tail(on.enjoyment) > tail(off.enjoyment)) enjoymentWins += 1;
        if (tail(on.score) > tail(off.score)) scoreWins += 1;

        for (const knob of TUNABLE_KNOBS) {
          if (Math.abs(on.offsets[knob] ?? 0) > 0.1) {
            actedOn.set(knob, (actedOn.get(knob) ?? 0) + 1);
          }
        }
      }
    }

    const n = enjoymentDeltas.length;
    const report = (label: string, deltas: number[], wins: number) =>
      console.log(
        `  ${label.padEnd(16)} ${mean(deltas) >= 0 ? '+' : ''}${mean(deltas).toFixed(4)}` +
          ` +/- ${stdErr(deltas).toFixed(4)} (se)   improved in ${wins}/${n} sets`,
      );

    report('objective', scoreDeltas, scoreWins);
    report('true enjoyment', enjoymentDeltas, enjoymentWins);
    console.log(
      `  ${'bpm'.padEnd(16)} ${mean(bpmDeltas) >= 0 ? '+' : ''}${mean(bpmDeltas).toFixed(2)} BPM`,
    );

    const ranked = [...actedOn.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
    console.log(
      `  knobs it acted on most: ${
        ranked.map(([knob, count]) => `${knob} (${count}/${n})`).join(', ') || 'none'
      }`,
    );
  }

  console.log(
    '\nRead this honestly: the learner reliably improves the biometric objective\n' +
      "it can measure, and does not reliably improve the simulated crowd's true\n" +
      'enjoyment, which it cannot. That gap is the open question of the project,\n' +
      'not a bug in the optimiser. See docs/ARCHITECTURE.md.',
  );
}

const which = process.argv[2] ?? 'all';
if (which === 'all' || which === 'signals') measureSignals();
if (which === 'all' || which === 'learner') measureLearner();
