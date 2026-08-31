import { describe, expect, it } from 'vitest';
import {
  MockGenerativeEngine,
  type EngineInfo,
  type GenerativeEngine,
  type Stem,
  type StemRequest,
} from '@smartmusic/core';
import { EngineRegistry, SwitchableGenerativeEngine } from './engines.js';

class StubEngine implements GenerativeEngine {
  readonly info: EngineInfo;
  calls = 0;

  constructor(id: string, available: boolean) {
    this.info = {
      id,
      label: id,
      kind: 'generative',
      latencyHintMs: 100,
      requiresCredentials: !available,
      available,
    };
  }

  async render(request: StemRequest): Promise<Stem> {
    this.calls += 1;
    return {
      id: `${this.info.id}-${request.barIndex}`,
      engineId: this.info.id,
      prompt: request.prompt,
      audioUrl: `https://cdn/${this.info.id}.mp3`,
      durationSec: request.durationSec,
      bpm: request.bpm,
      section: request.section,
      requestedAt: 0,
      readyAt: 1,
    };
  }
}

const request: StemRequest = {
  prompt: 'test',
  durationSec: 8,
  bpm: 124,
  seed: 1,
  section: 'groove',
  barIndex: 0,
};

describe('EngineRegistry', () => {
  it('lists registered engines including ones that cannot run', () => {
    const registry = new EngineRegistry();
    registry.register(new StubEngine('ok', true));
    registry.register(new StubEngine('needs-key', false));

    expect(registry.list().map((engine) => engine.id)).toEqual(['ok', 'needs-key']);
    expect(registry.list().find((engine) => engine.id === 'needs-key')?.available).toBe(false);
  });

  it('refuses to select an unknown or unavailable engine', () => {
    const registry = new EngineRegistry();
    registry.register(new StubEngine('needs-key', false));

    expect(registry.select('missing')).toBe(false);
    expect(registry.select('needs-key')).toBe(false);
    expect(registry.selectedId).toBeNull();
  });

  it('selects an available engine and can go back to none', () => {
    const registry = new EngineRegistry();
    registry.register(new MockGenerativeEngine({ latencyMs: 1 }));

    expect(registry.select('mock-generative')).toBe(true);
    expect(registry.selectedId).toBe('mock-generative');
    expect(registry.select(null)).toBe(true);
    expect(registry.active).toBeNull();
  });
});

describe('SwitchableGenerativeEngine', () => {
  it('reports itself unavailable while nothing is selected', () => {
    const registry = new EngineRegistry();
    const switchable = new SwitchableGenerativeEngine(registry);

    expect(switchable.info.available).toBe(false);
    expect(switchable.info.id).toBe('none');
  });

  it('follows the registry so a model can be swapped without restarting the set', async () => {
    const registry = new EngineRegistry();
    const first = new StubEngine('first', true);
    const second = new StubEngine('second', true);
    registry.register(first);
    registry.register(second);
    const switchable = new SwitchableGenerativeEngine(registry);

    registry.select('first');
    expect(switchable.info.id).toBe('first');
    expect((await switchable.render(request)).engineId).toBe('first');

    registry.select('second');
    expect((await switchable.render(request)).engineId).toBe('second');
    expect(first.calls).toBe(1);
    expect(second.calls).toBe(1);
  });

  it('throws rather than silently dropping a request with no engine selected', async () => {
    const switchable = new SwitchableGenerativeEngine(new EngineRegistry());
    await expect(switchable.render(request)).rejects.toThrow(/no generative engine/);
  });
});
