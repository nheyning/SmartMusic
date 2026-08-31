import { describe, expect, it } from 'vitest';
import type { StemRequest } from '@smartmusic/core';
import { ReplicateGenerativeEngine, firstAudioUrl } from './replicate.js';

const request: StemRequest = {
  prompt: 'melodic techno, 126 BPM, A minor, driving',
  durationSec: 12,
  bpm: 126,
  seed: 4_000_000_000,
  section: 'groove',
  barIndex: 32,
};

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(responses: unknown[], status = 200) {
  const calls: Call[] = [];
  let index = 0;
  const impl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const body = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { impl, calls };
}

function engine(fetchImpl: ReturnType<typeof fakeFetch>['impl'], overrides = {}) {
  let clock = 1_000;
  return new ReplicateGenerativeEngine({
    token: 'test-token',
    fetchImpl,
    pollIntervalMs: 10,
    sleep: async () => {
      clock += 10;
    },
    now: () => clock,
    ...overrides,
  });
}

describe('ReplicateGenerativeEngine', () => {
  it('creates a prediction, polls it, and returns the rendered stem', async () => {
    const { impl, calls } = fakeFetch([
      { id: 'p1', status: 'starting', urls: { get: 'https://api/predictions/p1' } },
      { id: 'p1', status: 'processing', urls: { get: 'https://api/predictions/p1' } },
      { id: 'p1', status: 'succeeded', output: 'https://cdn.replicate/out.mp3' },
    ]);

    const stem = await engine(impl).render(request);

    expect(stem.audioUrl).toBe('https://cdn.replicate/out.mp3');
    expect(stem.engineId).toBe('replicate');
    expect(stem.section).toBe('groove');
    expect(stem.error).toBeUndefined();
    expect(stem.readyAt).toBeGreaterThanOrEqual(stem.requestedAt);
    expect(calls).toHaveLength(3);
    expect(calls[1]?.init?.method).toBe('GET');
  });

  it('posts to the model endpoint when no version is pinned', async () => {
    const { impl, calls } = fakeFetch([
      { id: 'p1', status: 'succeeded', output: ['https://cdn/a.mp3'] },
    ]);
    await engine(impl, { model: 'meta/musicgen' }).render(request);

    expect(calls[0]?.url).toBe('https://api.replicate.com/v1/models/meta/musicgen/predictions');
    const body = JSON.parse(String(calls[0]?.init?.body)) as { input: Record<string, unknown> };
    expect(body).not.toHaveProperty('version');
    expect(body.input.prompt).toBe(request.prompt);
    expect(body.input.duration).toBe(12);
    // Replicate rejects seeds that do not fit in a signed 32-bit int.
    expect(body.input.seed as number).toBeLessThan(2_147_483_647);
  });

  it('posts to the versioned endpoint when a version is pinned', async () => {
    const { impl, calls } = fakeFetch([
      { id: 'p1', status: 'succeeded', output: 'https://cdn/a.mp3' },
    ]);
    await engine(impl, { version: 'abc123' }).render(request);

    expect(calls[0]?.url).toBe('https://api.replicate.com/v1/predictions');
    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({ version: 'abc123' });
  });

  it('sends the bearer token', async () => {
    const { impl, calls } = fakeFetch([
      { id: 'p1', status: 'succeeded', output: 'https://cdn/a.mp3' },
    ]);
    await engine(impl).render(request);

    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer test-token');
  });

  it('reports itself unavailable without a token, and refuses to pretend', async () => {
    const unavailable = new ReplicateGenerativeEngine({ token: null });
    expect(unavailable.info.available).toBe(false);
    expect(unavailable.info.requiresCredentials).toBe(true);
    await expect(unavailable.render(request)).rejects.toThrow(/REPLICATE_API_TOKEN/);
  });

  it('surfaces a failed render', async () => {
    const { impl } = fakeFetch([
      { id: 'p1', status: 'starting', urls: { get: 'https://api/p1' } },
      { id: 'p1', status: 'failed', error: 'CUDA out of memory' },
    ]);
    await expect(engine(impl).render(request)).rejects.toThrow(/failed: CUDA out of memory/);
  });

  it('surfaces an HTTP error with its status', async () => {
    const { impl } = fakeFetch([{ detail: 'invalid token' }], 401);
    await expect(engine(impl).render(request)).rejects.toThrow(/replicate 401/);
  });

  it('rejects a success with no audio rather than emitting an empty stem', async () => {
    const { impl } = fakeFetch([{ id: 'p1', status: 'succeeded', output: null }]);
    await expect(engine(impl).render(request)).rejects.toThrow(/no audio/);
  });

  it('gives up on a prediction that never finishes', async () => {
    const { impl } = fakeFetch([
      {
        id: 'p1',
        status: 'processing',
        urls: { get: 'https://api/p1', cancel: 'https://api/p1/cancel' },
      },
    ]);
    await expect(engine(impl, { timeoutMs: 100 }).render(request)).rejects.toThrow(/timed out/);
  });
});

describe('firstAudioUrl', () => {
  it('accepts a bare URL, a list, and an object', () => {
    expect(firstAudioUrl('https://cdn/a.mp3')).toBe('https://cdn/a.mp3');
    expect(firstAudioUrl([null, 'https://cdn/b.wav'])).toBe('https://cdn/b.wav');
    expect(firstAudioUrl({ audio: 'https://cdn/c.mp3' })).toBe('https://cdn/c.mp3');
  });

  it('rejects anything that is not a URL', () => {
    expect(firstAudioUrl(null)).toBeNull();
    expect(firstAudioUrl('not a url')).toBeNull();
    expect(firstAudioUrl({ status: 'ok' })).toBeNull();
  });
});
