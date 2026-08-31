import { defaultSessionConfig, type SessionConfig } from '@smartmusic/core';

export interface ReplicateConfig {
  token: string | null;
  /** Replicate model reference, e.g. "meta/musicgen". */
  model: string;
  /** Pinned version hash. Optional: the model's default version is used without it. */
  version: string | null;
  pollIntervalMs: number;
  timeoutMs: number;
}

export interface ServerConfig {
  host: string;
  port: number;
  session: SessionConfig;
  /** Server -> console state broadcast every N ticks. */
  stateEveryTicks: number;
  /** Sample cadence the server asks watches for, ms. */
  sampleIntervalMs: number;
  /**
   * Samples arriving faster than this are dropped. A watch that misbehaves, or
   * a client trying to flood the room, must not be able to steer the crowd
   * reading by sheer volume.
   */
  minSampleIntervalMs: number;
  maxWatches: number;
  maxConsoles: number;
  maxMessageBytes: number;
  /**
   * A client whose socket has this many bytes queued is too slow for realtime
   * state; its state frames are skipped rather than buffered without bound.
   */
  slowClientBufferBytes: number;
  /** Directories served over HTTP, first match wins. */
  staticDirs: string[];
  /** Generative engine selected at boot, or null for parametric only. */
  generativeEngineId: string | null;
  replicate: ReplicateConfig;
  /** Salt for the pseudonyms shown to consoles. Rotated per process by default. */
  pseudonymSalt: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error' | 'silent';
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function envString(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw == null || raw.trim() === '' ? fallback : raw.trim();
}

function envOptional(name: string): string | null {
  const raw = process.env[name];
  return raw == null || raw.trim() === '' ? null : raw.trim();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const sessionId = envString('SMARTMUSIC_SESSION_ID', 'live');
  const session = defaultSessionConfig(sessionId);
  session.tickMs = envInt('SMARTMUSIC_TICK_MS', session.tickMs, 50, 2_000);

  const logLevel = envString('SMARTMUSIC_LOG_LEVEL', 'info');

  return {
    host: envString('HOST', '0.0.0.0'),
    port: envInt('PORT', 8787, 1, 65_535),
    session,
    stateEveryTicks: envInt('SMARTMUSIC_STATE_EVERY_TICKS', 2, 1, 40),
    sampleIntervalMs: envInt('SMARTMUSIC_SAMPLE_INTERVAL_MS', 1_000, 100, 10_000),
    minSampleIntervalMs: envInt('SMARTMUSIC_MIN_SAMPLE_INTERVAL_MS', 200, 0, 10_000),
    maxWatches: envInt('SMARTMUSIC_MAX_WATCHES', 512, 1, 20_000),
    maxConsoles: envInt('SMARTMUSIC_MAX_CONSOLES', 16, 1, 256),
    maxMessageBytes: envInt('SMARTMUSIC_MAX_MESSAGE_BYTES', 8 * 1024, 512, 1024 * 1024),
    slowClientBufferBytes: envInt(
      'SMARTMUSIC_SLOW_CLIENT_BYTES',
      512 * 1024,
      4 * 1024,
      64 * 1024 * 1024,
    ),
    staticDirs: [],
    generativeEngineId: envOptional('SMARTMUSIC_GENERATIVE_ENGINE'),
    replicate: {
      token: env.REPLICATE_API_TOKEN?.trim() || null,
      model: envString('SMARTMUSIC_REPLICATE_MODEL', 'meta/musicgen'),
      version: envOptional('SMARTMUSIC_REPLICATE_VERSION'),
      pollIntervalMs: envInt('SMARTMUSIC_REPLICATE_POLL_MS', 1_500, 250, 30_000),
      timeoutMs: envInt('SMARTMUSIC_REPLICATE_TIMEOUT_MS', 120_000, 5_000, 900_000),
    },
    pseudonymSalt: envString('SMARTMUSIC_PSEUDONYM_SALT', `${sessionId}:${Date.now()}`),
    logLevel: (['debug', 'info', 'warn', 'error', 'silent'] as const).includes(logLevel as 'debug')
      ? (logLevel as ServerConfig['logLevel'])
      : 'info',
  };
}
