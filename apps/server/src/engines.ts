import type { EngineInfo, GenerativeEngine, Stem, StemRequest } from '@smartmusic/core';

const UNAVAILABLE: EngineInfo = {
  id: 'none',
  label: 'No generative engine',
  kind: 'generative',
  latencyHintMs: 0,
  requiresCredentials: false,
  available: false,
};

/**
 * The set of prompt-to-audio engines this server can reach, plus which one is
 * currently selected.
 *
 * Engines are registered even when unavailable (a missing API token, say) so a
 * DJ can see that an option exists and why it is greyed out, rather than
 * wondering whether the server was built without it.
 */
export class EngineRegistry {
  private readonly engines = new Map<string, GenerativeEngine>();
  private activeId: string | null = null;

  register(engine: GenerativeEngine): void {
    this.engines.set(engine.info.id, engine);
  }

  get ids(): string[] {
    return [...this.engines.keys()];
  }

  list(): EngineInfo[] {
    return [...this.engines.values()].map((engine) => ({ ...engine.info }));
  }

  get selectedId(): string | null {
    return this.activeId;
  }

  get active(): GenerativeEngine | null {
    if (this.activeId === null) return null;
    return this.engines.get(this.activeId) ?? null;
  }

  /** Returns false when the id is unknown or the engine cannot run. */
  select(id: string | null): boolean {
    if (id === null) {
      this.activeId = null;
      return true;
    }
    const engine = this.engines.get(id);
    if (!engine || !engine.info.available) return false;
    this.activeId = id;
    return true;
  }
}

/**
 * A stable engine handle for the session's StemDirector, which binds its engine
 * once at construction. Selection changes are then a registry edit rather than
 * a session rebuild, so switching models mid-set does not restart the show.
 */
export class SwitchableGenerativeEngine implements GenerativeEngine {
  constructor(private readonly registry: EngineRegistry) {}

  get info(): EngineInfo {
    const active = this.registry.active;
    return active ? active.info : UNAVAILABLE;
  }

  async render(request: StemRequest, signal?: AbortSignal): Promise<Stem> {
    const active = this.registry.active;
    if (!active) throw new Error('no generative engine selected');
    return active.render(request, signal);
  }
}
