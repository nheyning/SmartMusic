import {
  PROTOCOL_VERSION,
  SmartMusicSession,
  StemDirector,
  decodeClientMessage,
  encode,
  hashString,
  type BiometricSample,
  type ClientMessage,
  type Consent,
  type DancerDot,
  type DancerState,
  type DjDirective,
  type EngineInfo,
  type ServerBar,
  type ServerError,
  type ServerMessage,
  type ServerState,
  type ServerWelcome,
  type SessionConfig,
  type Stem,
  type TickResult,
} from '@smartmusic/core';
import { EngineRegistry, SwitchableGenerativeEngine } from './engines.js';
import { silentLogger, type Logger } from './log.js';

/**
 * The room's view of a connection. Deliberately not a WebSocket: the room is
 * the part worth testing, and it should be drivable from a test double, a
 * replayed log, or a future transport that is not WebSocket at all.
 */
export interface Transport {
  readonly id: string;
  send(data: string): void;
  close(code: number, reason: string): void;
  /** Bytes queued on the socket, used to detect a client that cannot keep up. */
  readonly bufferedBytes: number;
}

export interface RoomLimits {
  maxWatches: number;
  maxConsoles: number;
  maxMessageBytes: number;
  minSampleIntervalMs: number;
  slowClientBufferBytes: number;
  helloTimeoutMs: number;
  stateEveryTicks: number;
  sampleIntervalMs: number;
}

export const DEFAULT_ROOM_LIMITS: RoomLimits = {
  maxWatches: 512,
  maxConsoles: 16,
  maxMessageBytes: 8 * 1024,
  minSampleIntervalMs: 200,
  slowClientBufferBytes: 512 * 1024,
  helloTimeoutMs: 10_000,
  stateEveryTicks: 2,
  sampleIntervalMs: 1_000,
};

interface WatchClient {
  kind: 'watch';
  transport: Transport;
  deviceId: string;
  pseudonym: string;
  label: string | null;
  zone: string | null;
  consent: Consent;
  connectedAt: number;
  lastSampleAt: number;
  accepted: number;
  dropped: number;
}

interface ConsoleClient {
  kind: 'console';
  transport: Transport;
  label: string | null;
  connectedAt: number;
}

interface PendingClient {
  kind: 'pending';
  transport: Transport;
  connectedAt: number;
}

type Client = WatchClient | ConsoleClient | PendingClient;

export interface RoomOptions {
  session: SessionConfig;
  limits?: Partial<RoomLimits>;
  logger?: Logger;
  registry?: EngineRegistry;
  /** Salt for the pseudonyms shown to consoles. */
  pseudonymSalt?: string;
}

export interface RoomStats {
  sessionId: string;
  watches: number;
  consoles: number;
  pending: number;
  ticks: number;
  bars: number;
  samplesAccepted: number;
  samplesDropped: number;
  activeGenerativeEngineId: string | null;
  pendingStems: number;
}

/**
 * One room, one show. Owns the session from `@smartmusic/core` and everything
 * around it that is about being a server: who is connected, what they are
 * allowed to send, what they consented to, and who hears which messages.
 *
 * Time is passed in rather than read, so a whole set can be run in a test in
 * milliseconds and produce exactly the same output every time.
 */
export class Room {
  readonly registry: EngineRegistry;

  private readonly sessionConfig: SessionConfig;
  private readonly limits: RoomLimits;
  private readonly log: Logger;
  private readonly salt: string;
  private readonly generative: SwitchableGenerativeEngine;

  private session: SmartMusicSession;
  private readonly clients = new Map<string, Client>();
  private readonly devices = new Map<string, string>();

  private ticks = 0;
  private barsSent = 0;
  private samplesAccepted = 0;
  private samplesDropped = 0;
  private lastTick: TickResult | null = null;
  private lastStems: Stem[] = [];

  constructor(options: RoomOptions) {
    this.sessionConfig = options.session;
    this.limits = { ...DEFAULT_ROOM_LIMITS, ...options.limits };
    this.log = options.logger ?? silentLogger;
    this.salt = options.pseudonymSalt ?? `${options.session.sessionId}:${Date.now()}`;
    this.registry = options.registry ?? new EngineRegistry();
    this.generative = new SwitchableGenerativeEngine(this.registry);
    this.session = this.createSession();
  }

  private createSession(): SmartMusicSession {
    const stems = new StemDirector(this.generative);
    stems.subscribe((stem) => this.onStem(stem));
    return new SmartMusicSession(this.sessionConfig, stems);
  }

  get sessionId(): string {
    return this.sessionConfig.sessionId;
  }

  /* ---------------------------------------------------------------------- */
  /* Connection lifecycle                                                   */
  /* ---------------------------------------------------------------------- */

  attach(transport: Transport, nowMs: number): void {
    this.clients.set(transport.id, { kind: 'pending', transport, connectedAt: nowMs });
    this.log.debug('client attached', { client: transport.id });
  }

  detach(transportId: string): void {
    const client = this.clients.get(transportId);
    if (!client) return;
    this.clients.delete(transportId);
    if (client.kind === 'watch' && this.devices.get(client.deviceId) === transportId) {
      this.devices.delete(client.deviceId);
      // The tracker is kept: a watch that drops for ten seconds in a dead spot
      // should come back to its learned baseline, not to a cold start.
      this.log.info('watch left', {
        device: client.pseudonym,
        accepted: client.accepted,
        dropped: client.dropped,
      });
    }
    if (client.kind === 'console') this.log.info('console left', { client: transportId });
  }

  /** Handles one inbound frame. `bytes` is the wire size, for the size limit. */
  message(transportId: string, raw: string, nowMs: number, bytes = raw.length): void {
    const client = this.clients.get(transportId);
    if (!client) return;

    if (bytes > this.limits.maxMessageBytes) {
      this.reject(client, `message exceeds ${this.limits.maxMessageBytes} bytes`, true);
      return;
    }

    const decoded = decodeClientMessage(raw);
    if (!decoded.ok) {
      // A malformed frame from an established client is a bug on their side,
      // not a reason to throw the room's data away.
      this.reject(client, decoded.error, client.kind === 'pending');
      return;
    }

    this.route(client, decoded.message, nowMs);
  }

  private route(client: Client, message: ClientMessage, nowMs: number): void {
    switch (message.type) {
      case 'watch/hello':
        this.onWatchHello(client, message, nowMs);
        return;
      case 'console/hello':
        this.onConsoleHello(client, message, nowMs);
        return;
      case 'watch/sample':
        if (client.kind !== 'watch') {
          this.reject(client, 'send watch/hello before watch/sample', true);
          return;
        }
        this.onSample(client, message.sample, nowMs);
        return;
      case 'watch/bye':
        client.transport.close(1000, 'bye');
        return;
      case 'watch/forget-me':
        if (client.kind === 'watch') {
          this.session.removeDevice(client.deviceId);
          this.log.info('device forgotten', { device: client.pseudonym });
        }
        client.transport.close(1000, 'forgotten');
        return;
      case 'console/directive':
        if (client.kind !== 'console') {
          this.reject(client, 'only a console may set direction', true);
          return;
        }
        this.session.setDirective(message.directive);
        this.log.info('directive', { ...message.directive });
        return;
      case 'console/command':
        if (client.kind !== 'console') {
          this.reject(client, 'only a console may send commands', true);
          return;
        }
        this.onCommand(client, message.command, nowMs);
        return;
    }
  }

  private onWatchHello(
    client: Client,
    hello: Extract<ClientMessage, { type: 'watch/hello' }>,
    nowMs: number,
  ): void {
    if (client.kind !== 'pending') {
      this.reject(client, 'already introduced', false);
      return;
    }
    if (hello.protocol !== PROTOCOL_VERSION) {
      this.reject(client, `protocol ${PROTOCOL_VERSION} required, got ${hello.protocol}`, true);
      return;
    }
    // Movement is both the least sensitive signal and the one the crowd read is
    // built on. Without it a watch would be counted as present but permanently
    // still, dragging the room's energy down with a number it never measured.
    if (!hello.consent.motion) {
      this.reject(client, 'motion consent is required to take part', true);
      return;
    }
    if (this.countKind('watch') >= this.limits.maxWatches && !this.devices.has(hello.deviceId)) {
      this.reject(client, 'room is full', true);
      return;
    }

    // A reconnecting watch replaces its old socket rather than doubling its vote.
    const existing = this.devices.get(hello.deviceId);
    if (existing && existing !== client.transport.id) {
      const stale = this.clients.get(existing);
      stale?.transport.close(1012, 'replaced by a newer connection');
      this.clients.delete(existing);
    }

    const watch: WatchClient = {
      kind: 'watch',
      transport: client.transport,
      deviceId: hello.deviceId,
      pseudonym: this.pseudonym(hello.deviceId),
      label: hello.label ?? null,
      zone: hello.consent.location ? (hello.zone ?? null) : null,
      consent: hello.consent,
      connectedAt: nowMs,
      lastSampleAt: -Infinity,
      accepted: 0,
      dropped: 0,
    };
    this.clients.set(client.transport.id, watch);
    this.devices.set(hello.deviceId, client.transport.id);
    this.send(watch.transport, this.welcome(nowMs));
    this.log.info('watch joined', { device: watch.pseudonym, zone: watch.zone });
  }

  private onConsoleHello(
    client: Client,
    hello: Extract<ClientMessage, { type: 'console/hello' }>,
    nowMs: number,
  ): void {
    if (client.kind !== 'pending') {
      this.reject(client, 'already introduced', false);
      return;
    }
    if (hello.protocol !== PROTOCOL_VERSION) {
      this.reject(client, `protocol ${PROTOCOL_VERSION} required, got ${hello.protocol}`, true);
      return;
    }
    if (this.countKind('console') >= this.limits.maxConsoles) {
      this.reject(client, 'too many consoles', true);
      return;
    }

    const console_: ConsoleClient = {
      kind: 'console',
      transport: client.transport,
      label: hello.label ?? null,
      connectedAt: nowMs,
    };
    this.clients.set(client.transport.id, console_);
    this.send(console_.transport, this.welcome(nowMs));
    // A console that joins mid-set needs the room now, not at the next tick.
    const state = this.stateMessage(nowMs);
    if (state) this.send(console_.transport, state);
    for (const stem of this.lastStems) this.send(console_.transport, { type: 'server/stem', stem });
    this.log.info('console joined', { label: console_.label });
  }

  private onCommand(
    client: ConsoleClient,
    command: Extract<ClientMessage, { type: 'console/command' }>['command'],
    nowMs: number,
  ): void {
    switch (command.name) {
      case 'reset-learner':
        this.session.resetLearner();
        this.log.info('learner reset');
        return;
      case 'reset-session':
        this.session = this.createSession();
        this.lastTick = null;
        this.lastStems = [];
        this.barsSent = 0;
        this.log.warn('session reset: crowd baselines and learned weights are gone');
        return;
      case 'set-generative-engine': {
        if (!this.registry.select(command.engineId)) {
          this.send(client.transport, {
            type: 'server/error',
            message: `engine ${command.engineId} is unknown or unavailable`,
            fatal: false,
          });
          return;
        }
        this.log.info('generative engine selected', { engine: command.engineId });
        const state = this.stateMessage(nowMs);
        if (state) this.broadcast('console', state);
        return;
      }
    }
  }

  private onSample(client: WatchClient, sample: BiometricSample, nowMs: number): void {
    if (sample.deviceId !== client.deviceId) {
      client.dropped += 1;
      this.samplesDropped += 1;
      this.send(client.transport, {
        type: 'server/error',
        message: 'sample deviceId does not match this connection',
        fatal: false,
      });
      return;
    }
    if (nowMs - client.lastSampleAt < this.limits.minSampleIntervalMs) {
      // Silently dropped: a watch on a flaky radio often bursts on reconnect,
      // and telling it off would only add traffic.
      client.dropped += 1;
      this.samplesDropped += 1;
      return;
    }

    client.lastSampleAt = nowMs;
    client.accepted += 1;
    this.samplesAccepted += 1;
    this.session.ingest(redact(sample, client.consent, client.zone), nowMs);
  }

  /* ---------------------------------------------------------------------- */
  /* The loop                                                               */
  /* ---------------------------------------------------------------------- */

  /** Advances the show one tick and pushes everything that follows from it. */
  tick(nowMs: number): TickResult {
    this.expirePending(nowMs);

    const result = this.session.tick(nowMs);
    this.lastTick = result;
    this.ticks += 1;

    for (const bar of result.bars) {
      const message: ServerBar = { type: 'server/bar', bar, params: result.params };
      this.broadcast('console', message);
      this.barsSent += 1;
    }

    // The return leg of the loop: what the room did comes back as something
    // felt on the wrist.
    if (result.haptic) this.broadcast('watch', result.haptic, true);

    if (this.ticks % this.limits.stateEveryTicks === 0) {
      const state = this.stateMessage(nowMs);
      if (state) this.broadcast('console', state, true);
    }

    return result;
  }

  private expirePending(nowMs: number): void {
    for (const [id, client] of this.clients) {
      if (client.kind !== 'pending') continue;
      if (nowMs - client.connectedAt < this.limits.helloTimeoutMs) continue;
      this.clients.delete(id);
      client.transport.close(1008, 'no hello');
    }
  }

  private onStem(stem: Stem): void {
    this.lastStems = [...this.lastStems.slice(-3), stem];
    this.broadcast('console', { type: 'server/stem', stem });
    if (stem.error) this.log.warn('stem failed', { engine: stem.engineId, error: stem.error });
    else this.log.info('stem ready', { engine: stem.engineId, seconds: stem.durationSec });
  }

  /* ---------------------------------------------------------------------- */
  /* Outbound                                                               */
  /* ---------------------------------------------------------------------- */

  private welcome(nowMs: number): ServerWelcome {
    return {
      type: 'server/welcome',
      protocol: PROTOCOL_VERSION,
      sessionId: this.sessionId,
      tickMs: this.sessionConfig.tickMs,
      sampleIntervalMs: this.limits.sampleIntervalMs,
      serverTime: nowMs,
    };
  }

  stateMessage(nowMs: number): ServerState | null {
    const last = this.lastTick;
    if (!last) return null;
    return {
      type: 'server/state',
      t: nowMs,
      crowd: last.crowd,
      params: last.params,
      plan: last.plan,
      learner: last.learner,
      dancers: last.dancers.map((dancer) => this.dot(dancer)),
      engines: this.engineList(),
      activeGenerativeEngineId: this.registry.selectedId,
      pendingStems: this.session.stems.pendingCount,
      connectedWatches: this.countKind('watch'),
      connectedConsoles: this.countKind('console'),
    };
  }

  private engineList(): EngineInfo[] {
    return [{ ...this.session.parametric.info }, ...this.registry.list()];
  }

  /**
   * What a DJ is allowed to see about one person: the shape of their dancing,
   * under a name that means nothing outside this room and this process.
   */
  private dot(dancer: DancerState): DancerDot {
    return {
      id: this.pseudonym(dancer.deviceId),
      zone: dancer.zone,
      movement: round3(dancer.movement),
      arousal: round3(dancer.arousal),
      entrainment: round3(dancer.entrainment),
      stale: dancer.stale,
    };
  }

  private pseudonym(deviceId: string): string {
    return hashString(`${this.salt}:${deviceId}`).toString(36).padStart(6, '0').slice(-6);
  }

  private send(transport: Transport, message: ServerMessage): void {
    try {
      transport.send(encode(message));
    } catch (error) {
      this.log.warn('send failed', { client: transport.id, error: String(error) });
    }
  }

  private broadcast(kind: 'watch' | 'console', message: ServerMessage, dropIfSlow = false): void {
    const payload = encode(message);
    for (const client of this.clients.values()) {
      if (client.kind !== kind) continue;
      // Realtime state is worthless late. Dropping a frame for a congested
      // client keeps everyone else's latency honest.
      if (dropIfSlow && client.transport.bufferedBytes > this.limits.slowClientBufferBytes) {
        continue;
      }
      try {
        client.transport.send(payload);
      } catch (error) {
        this.log.warn('broadcast failed', { client: client.transport.id, error: String(error) });
      }
    }
  }

  private reject(client: Client, message: string, fatal: boolean): void {
    const error: ServerError = { type: 'server/error', message, fatal };
    this.send(client.transport, error);
    if (fatal) {
      this.clients.delete(client.transport.id);
      client.transport.close(1008, message.slice(0, 100));
    }
  }

  private countKind(kind: Client['kind']): number {
    let count = 0;
    for (const client of this.clients.values()) if (client.kind === kind) count += 1;
    return count;
  }

  /* ---------------------------------------------------------------------- */
  /* Introspection                                                          */
  /* ---------------------------------------------------------------------- */

  stats(): RoomStats {
    return {
      sessionId: this.sessionId,
      watches: this.countKind('watch'),
      consoles: this.countKind('console'),
      pending: this.countKind('pending'),
      ticks: this.ticks,
      bars: this.barsSent,
      samplesAccepted: this.samplesAccepted,
      samplesDropped: this.samplesDropped,
      activeGenerativeEngineId: this.registry.selectedId,
      pendingStems: this.session.stems.pendingCount,
    };
  }

  snapshot(): ReturnType<SmartMusicSession['snapshot']> {
    return this.session.snapshot();
  }

  get directive(): DjDirective {
    return this.session.currentDirective;
  }

  closeAll(reason = 'server shutting down'): void {
    for (const client of this.clients.values()) client.transport.close(1001, reason);
    this.clients.clear();
    this.devices.clear();
  }
}

/**
 * Strips everything the wearer did not agree to share, at the edge of the
 * system. Consent is enforced here rather than trusted from the watch, because
 * a promise kept only by the client is not a promise.
 */
export function redact(
  sample: BiometricSample,
  consent: Consent,
  zone: string | null,
): BiometricSample {
  const out: BiometricSample = { ...sample };
  if (!consent.biometrics) {
    out.heartRate = null;
    out.hrvMs = null;
    out.skinTempC = null;
  }
  out.zone = consent.location ? (sample.zone ?? zone) : null;
  return out;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}
