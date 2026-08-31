import { z } from 'zod';
import { biometricSampleSchema, consentSchema, djDirectiveSchema } from './types.js';
import type { CrowdState, LearnerState, MusicParams, ScoreBar } from './types.js';
import type { SectionPlan } from './director.js';
import type { EngineInfo, Stem } from './engine.js';

export const PROTOCOL_VERSION = 1;

/* -------------------------------------------------------------------------- */
/* Watch -> server                                                            */
/* -------------------------------------------------------------------------- */

export const watchHelloSchema = z.object({
  type: z.literal('watch/hello'),
  protocol: z.number().int(),
  deviceId: z.string().min(1).max(64),
  /** Optional display label. Never required, never used for aggregation. */
  label: z.string().max(32).nullish(),
  zone: z.string().max(48).nullish(),
  consent: consentSchema,
  capabilities: z
    .object({
      heartRate: z.boolean().default(false),
      motion: z.boolean().default(false),
      skinTemp: z.boolean().default(false),
      haptics: z.boolean().default(false),
    })
    .default({ heartRate: false, motion: false, skinTemp: false, haptics: false }),
});

export const watchSampleSchema = z.object({
  type: z.literal('watch/sample'),
  sample: biometricSampleSchema,
});

export const watchByeSchema = z.object({
  type: z.literal('watch/bye'),
});

/** Withdraw consent: the server must forget the device immediately. */
export const watchForgetMeSchema = z.object({
  type: z.literal('watch/forget-me'),
});

/* -------------------------------------------------------------------------- */
/* Console -> server                                                          */
/* -------------------------------------------------------------------------- */

export const consoleHelloSchema = z.object({
  type: z.literal('console/hello'),
  protocol: z.number().int(),
  label: z.string().max(48).nullish(),
});

export const consoleDirectiveSchema = z.object({
  type: z.literal('console/directive'),
  directive: djDirectiveSchema,
});

export const consoleCommandSchema = z.object({
  type: z.literal('console/command'),
  command: z.discriminatedUnion('name', [
    z.object({ name: z.literal('reset-learner') }),
    z.object({ name: z.literal('reset-session') }),
    z.object({ name: z.literal('set-generative-engine'), engineId: z.string().nullable() }),
  ]),
});

export const clientMessageSchema = z.discriminatedUnion('type', [
  watchHelloSchema,
  watchSampleSchema,
  watchByeSchema,
  watchForgetMeSchema,
  consoleHelloSchema,
  consoleDirectiveSchema,
  consoleCommandSchema,
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type WatchHello = z.infer<typeof watchHelloSchema>;
export type ConsoleDirective = z.infer<typeof consoleDirectiveSchema>;
export type ConsoleCommand = z.infer<typeof consoleCommandSchema>;

/* -------------------------------------------------------------------------- */
/* Server -> clients                                                          */
/* -------------------------------------------------------------------------- */

export interface ServerWelcome {
  type: 'server/welcome';
  protocol: number;
  sessionId: string;
  /** How often the server aggregates, ms. */
  tickMs: number;
  /** How often a watch should send a sample, ms. */
  sampleIntervalMs: number;
  serverTime: number;
}

/**
 * Anonymised per-dancer view for the console. Pseudonymous id, normalised
 * signals only: a DJ needs to see the shape of the room, not anyone's pulse.
 */
export interface DancerDot {
  id: string;
  zone: string | null;
  movement: number;
  arousal: number;
  entrainment: number;
  stale: boolean;
}

export interface ServerState {
  type: 'server/state';
  t: number;
  crowd: CrowdState;
  params: MusicParams;
  plan: SectionPlan;
  learner: LearnerState;
  dancers: DancerDot[];
  engines: EngineInfo[];
  activeGenerativeEngineId: string | null;
  pendingStems: number;
  connectedWatches: number;
  connectedConsoles: number;
}

export interface ServerBar {
  type: 'server/bar';
  bar: ScoreBar;
  /** Parameters that produced the bar, for display alongside it. */
  params: MusicParams;
}

export interface ServerStem {
  type: 'server/stem';
  stem: Stem;
}

/**
 * Haptic cue sent back to the watch. This is the return leg of the loop the
 * README describes: the room feeds the music, and the music is felt on the
 * wrist, which helps a floor lock to a tempo it cannot hear well at the edges.
 */
export interface ServerHaptic {
  type: 'server/haptic';
  pattern: 'beat' | 'downbeat' | 'build' | 'drop' | 'cooldown';
  /** Interval between pulses, ms. */
  intervalMs: number;
  intensity: number;
  /** Server time this cue should start, epoch ms, for phase alignment. */
  startsAt: number;
  /** How long the cue stays valid, ms. */
  durationMs: number;
}

export interface ServerError {
  type: 'server/error';
  message: string;
  fatal: boolean;
}

export type ServerMessage =
  ServerWelcome | ServerState | ServerBar | ServerStem | ServerHaptic | ServerError;

export function encode(message: ServerMessage | ClientMessage): string {
  return JSON.stringify(message);
}

export function decodeClientMessage(
  raw: string,
): { ok: true; message: ClientMessage } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'malformed JSON' };
  }
  const result = clientMessageSchema.safeParse(parsed);
  if (!result.success) {
    return { ok: false, error: result.error.issues.map((issue) => issue.message).join('; ') };
  }
  return { ok: true, message: result.data };
}
