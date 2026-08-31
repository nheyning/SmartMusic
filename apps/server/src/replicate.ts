import type { EngineInfo, GenerativeEngine, Stem, StemRequest } from '@smartmusic/core';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ReplicateEngineOptions {
  token: string | null;
  /** Model reference "owner/name". Used when no version is pinned. */
  model?: string;
  /** Pinned version hash. Prefer this in production so a set is reproducible. */
  version?: string | null;
  pollIntervalMs?: number;
  timeoutMs?: number;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Prediction {
  id?: string;
  status?: string;
  output?: unknown;
  error?: unknown;
  urls?: { get?: string; cancel?: string };
}

const TERMINAL = new Set(['succeeded', 'failed', 'canceled']);

/**
 * Prompt-to-audio via Replicate (MusicGen by default).
 *
 * This is the "AI music generation" box of the design running for real. It is
 * deliberately kept off the realtime path: a render takes seconds to minutes,
 * so its output arrives as a stem to be layered under the parametric score
 * rather than as the thing the floor is currently dancing to.
 */
export class ReplicateGenerativeEngine implements GenerativeEngine {
  readonly info: EngineInfo;

  private readonly token: string | null;
  private readonly model: string;
  private readonly version: string | null;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ReplicateEngineOptions) {
    this.token = options.token?.trim() || null;
    this.model = options.model ?? 'meta/musicgen';
    this.version = options.version?.trim() || null;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_500;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.baseUrl = (options.baseUrl ?? 'https://api.replicate.com/v1').replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

    this.info = {
      id: 'replicate',
      label: `Replicate ${this.model}`,
      kind: 'generative',
      latencyHintMs: 25_000,
      requiresCredentials: true,
      available: this.token !== null,
    };
  }

  async render(request: StemRequest, signal?: AbortSignal): Promise<Stem> {
    if (!this.token) throw new Error('REPLICATE_API_TOKEN is not set');
    const requestedAt = this.now();
    const deadline = requestedAt + this.timeoutMs;

    let prediction = await this.create(request, signal);
    let pollUrl =
      prediction.urls?.get ??
      (prediction.id ? `${this.baseUrl}/predictions/${prediction.id}` : null);

    while (!TERMINAL.has(prediction.status ?? '')) {
      if (this.now() > deadline) {
        void this.cancel(prediction, signal);
        throw new Error(`replicate render timed out after ${this.timeoutMs} ms`);
      }
      if (!pollUrl) throw new Error('replicate response had no poll URL');
      await this.sleep(this.pollIntervalMs);
      signal?.throwIfAborted();
      prediction = await this.get(pollUrl, signal);
      pollUrl = prediction.urls?.get ?? pollUrl;
    }

    if (prediction.status !== 'succeeded') {
      throw new Error(`replicate render ${prediction.status}: ${describe(prediction.error)}`);
    }

    const audioUrl = firstAudioUrl(prediction.output);
    if (!audioUrl) throw new Error('replicate render returned no audio');

    return {
      id: `replicate-${prediction.id ?? request.barIndex}`,
      engineId: this.info.id,
      prompt: request.prompt,
      audioUrl,
      durationSec: request.durationSec,
      bpm: request.bpm,
      section: request.section,
      requestedAt,
      readyAt: this.now(),
    };
  }

  private async create(request: StemRequest, signal?: AbortSignal): Promise<Prediction> {
    const input = {
      prompt: request.prompt,
      duration: Math.max(1, Math.round(request.durationSec)),
      output_format: 'mp3',
      // Replicate rejects seeds outside int32, and the core seed is unsigned.
      seed: request.seed % 2_147_483_647,
      normalization_strategy: 'loudness',
    };

    const url = this.version
      ? `${this.baseUrl}/predictions`
      : `${this.baseUrl}/models/${this.model}/predictions`;
    const body = this.version ? { version: this.version, input } : { input };

    return this.call(url, { method: 'POST', body: JSON.stringify(body) }, signal);
  }

  private async get(url: string, signal?: AbortSignal): Promise<Prediction> {
    return this.call(url, { method: 'GET' }, signal);
  }

  private async cancel(prediction: Prediction, signal?: AbortSignal): Promise<void> {
    const url = prediction.urls?.cancel;
    if (!url) return;
    try {
      await this.call(url, { method: 'POST' }, signal);
    } catch {
      // A leaked prediction costs money but must not break the set.
    }
  }

  private async call(url: string, init: RequestInit, signal?: AbortSignal): Promise<Prediction> {
    const response = await this.fetchImpl(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token ?? ''}`,
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
      ...(signal ? { signal } : {}),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`replicate ${response.status}: ${detail.slice(0, 300)}`);
    }
    return (await response.json()) as Prediction;
  }
}

function describe(error: unknown): string {
  if (error == null) return 'no detail';
  if (typeof error === 'string') return error;
  return JSON.stringify(error).slice(0, 300);
}

/** MusicGen answers with a single URL; other models answer with a list. */
export function firstAudioUrl(output: unknown): string | null {
  if (typeof output === 'string') return output.startsWith('http') ? output : null;
  if (Array.isArray(output)) {
    for (const entry of output) {
      const found = firstAudioUrl(entry);
      if (found) return found;
    }
    return null;
  }
  if (output && typeof output === 'object') {
    for (const key of ['audio', 'audio_out', 'url']) {
      const found = firstAudioUrl((output as Record<string, unknown>)[key]);
      if (found) return found;
    }
  }
  return null;
}
