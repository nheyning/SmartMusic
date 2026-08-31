import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  PROTOCOL_VERSION,
  type BiometricSample,
  type ServerMessage,
  type ServerState,
} from '@smartmusic/core';
import { loadConfig } from './config.js';
import { SmartMusicServer, WS_PATH } from './server.js';
import { EngineRegistry } from './engines.js';

const servers: SmartMusicServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets) socket.close();
  sockets.length = 0;
  await Promise.all(servers.map((server) => server.close()));
  servers.length = 0;
});

interface Harness {
  server: SmartMusicServer;
  url: string;
  http: string;
  /**
   * Advances the show. Ingest and ticks share one clock, so a whole set can run
   * in a fraction of a second over sockets that are entirely real.
   */
  run(steps: number, onStep?: (step: number) => void): Promise<void>;
  readonly now: number;
}

interface StartOptions {
  tickMs?: number;
  /** Run on the wall clock, for the one test that checks the loop drives itself. */
  realClock?: boolean;
}

async function start({ tickMs = 250, realClock = false }: StartOptions = {}): Promise<Harness> {
  const config = loadConfig({} as NodeJS.ProcessEnv);
  config.port = 0;
  config.host = '127.0.0.1';
  config.session.tickMs = tickMs;
  config.stateEveryTicks = 1;
  config.minSampleIntervalMs = 0;
  config.staticDirs = [];

  const clock = { value: 1_700_000_000_000 };
  const server = new SmartMusicServer({
    config,
    registry: new EngineRegistry(),
    mounts: [],
    autoStart: false,
    now: realClock ? () => Date.now() : () => clock.value,
  });
  servers.push(server);
  const { port } = await server.listen();

  return {
    server,
    url: `ws://127.0.0.1:${port}${WS_PATH}`,
    http: `http://127.0.0.1:${port}`,
    get now() {
      return clock.value;
    },
    async run(steps, onStep) {
      for (let step = 0; step < steps; step += 1) {
        onStep?.(step);
        // Let anything the clients just sent reach the room before the tick
        // that is meant to see it.
        await new Promise((resolve) => setImmediate(resolve));
        server.room.tick(clock.value);
        clock.value += tickMs;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
  };
}

/** A connected client that records every server message it receives. */
class TestClient {
  readonly received: ServerMessage[] = [];
  private readonly waiters: { match: (m: ServerMessage) => boolean; resolve: () => void }[] = [];

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString()) as ServerMessage;
      this.received.push(message);
      for (const waiter of [...this.waiters]) {
        if (!waiter.match(message)) continue;
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    });
  }

  static async connect(url: string): Promise<TestClient> {
    const socket = new WebSocket(url);
    sockets.push(socket);
    await new Promise<void>((done, fail) => {
      socket.once('open', () => done());
      socket.once('error', fail);
    });
    return new TestClient(socket);
  }

  send(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }

  of<T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }>[] {
    return this.received.filter((m) => m.type === type) as Extract<ServerMessage, { type: T }>[];
  }

  async waitFor<T extends ServerMessage['type']>(
    type: T,
    predicate: (message: Extract<ServerMessage, { type: T }>) => boolean = () => true,
    timeoutMs = 4_000,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const match = (message: ServerMessage): boolean =>
      message.type === type && predicate(message as Extract<ServerMessage, { type: T }>);

    const existing = this.received.find(match);
    if (existing) return existing as Extract<ServerMessage, { type: T }>;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${type}`)), timeoutMs);
      this.waiters.push({
        match,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      });
    });
    return this.received.find(match) as Extract<ServerMessage, { type: T }>;
  }

  async closed(): Promise<{ code: number; reason: string }> {
    if (this.socket.readyState === WebSocket.CLOSED) return { code: 0, reason: '' };
    return new Promise((done) => {
      this.socket.once('close', (code, reason) => done({ code, reason: reason.toString() }));
    });
  }
}

function sample(deviceId: string, intensity = 0.7): { type: string; sample: BiometricSample } {
  return {
    type: 'watch/sample',
    sample: {
      deviceId,
      sentAt: Date.now(),
      heartRate: 140,
      hrvMs: 32,
      skinTempC: 34,
      motion: { intensity, cadenceBpm: 124, cadenceConfidence: 0.9 },
    },
  };
}

describe('SmartMusicServer over a real socket', () => {
  it('serves health and session info over HTTP', async () => {
    const { http } = await start();

    const health = await fetch(`${http}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true });

    const session = await fetch(`${http}/api/session`);
    expect(await session.json()).toMatchObject({ stats: { sessionId: 'live' } });
  });

  it('reports 503 for state before the first tick, then the room after it', async () => {
    const { server, http, now } = await start();

    expect((await fetch(`${http}/api/state`)).status).toBe(503);
    server.room.tick(now);
    const response = await fetch(`${http}/api/state`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ type: 'server/state' });
  });

  it('runs the whole loop: watch samples in, bars and haptics out', async () => {
    const { server, url, run } = await start();

    const booth = await TestClient.connect(url);
    booth.send({ type: 'console/hello', protocol: PROTOCOL_VERSION, label: 'booth' });
    await booth.waitFor('server/welcome');

    const watches: TestClient[] = [];
    for (let i = 0; i < 4; i += 1) {
      const watch = await TestClient.connect(url);
      watch.send({
        type: 'watch/hello',
        protocol: PROTOCOL_VERSION,
        deviceId: `w${i}`,
        consent: { biometrics: true, motion: true, location: false },
        capabilities: { heartRate: true, motion: true, skinTemp: false, haptics: true },
      });
      await watch.waitFor('server/welcome');
      watches.push(watch);
    }

    await run(200, () => {
      for (const [index, watch] of watches.entries()) watch.send(sample(`w${index}`));
    });

    const states = booth.of('server/state');
    const state = states[states.length - 1]!;
    expect(state.connectedWatches).toBe(4);
    expect(state.connectedConsoles).toBe(1);
    expect(state.crowd.dancers).toBe(4);
    expect(state.crowd.movement).toBeGreaterThan(0.3);
    expect(state.dancers).toHaveLength(4);

    expect(booth.of('server/bar').length).toBeGreaterThan(5);
    const bar = booth.of('server/bar')[0]!.bar;
    expect(bar.events.length).toBeGreaterThan(0);
    expect(bar.bpm).toBeGreaterThan(100);

    await watches[0]!.waitFor('server/haptic');
    expect(watches[0]!.of('server/bar')).toHaveLength(0);
    expect(server.room.stats().samplesAccepted).toBeGreaterThan(400);
  });

  it('closes a socket that sends a fatal protocol violation', async () => {
    const { url } = await start();
    const client = await TestClient.connect(url);
    client.send({
      type: 'watch/hello',
      protocol: 999,
      deviceId: 'w1',
      consent: { biometrics: true, motion: true },
    });

    const error = await client.waitFor('server/error');
    expect(error.fatal).toBe(true);
    const closed = await client.closed();
    expect(closed.code).toBe(1008);
  });

  it('rejects a frame larger than the limit at the socket level', async () => {
    const { url } = await start();
    const client = await TestClient.connect(url);
    client.send({ type: 'console/hello', protocol: PROTOCOL_VERSION, label: 'x'.repeat(200_000) });

    const closed = await client.closed();
    expect(closed.code).toBe(1009);
  });

  it('lets a console steer the music and see the change come back', async () => {
    const { url, run } = await start();
    const booth = await TestClient.connect(url);
    booth.send({ type: 'console/hello', protocol: PROTOCOL_VERSION });
    await booth.waitFor('server/welcome');

    booth.send({
      type: 'console/directive',
      directive: {
        style: 'acid, 303 squelch',
        bpmRange: { min: 145, max: 150 },
        targetEnergy: 0.9,
      },
    });
    await run(400);

    const states = booth.of('server/state');
    expect(states.length).toBeGreaterThan(100);
    const peakBpm = Math.max(...states.map((state: ServerState) => state.params.bpm));
    expect(peakBpm).toBeGreaterThan(144);
    expect(states[states.length - 1]!.params.prompt).toContain('acid, 303 squelch');
  });

  it('forgets a device that withdraws consent', async () => {
    const { server, url, run } = await start();
    const watch = await TestClient.connect(url);
    watch.send({
      type: 'watch/hello',
      protocol: PROTOCOL_VERSION,
      deviceId: 'w1',
      consent: { biometrics: true, motion: true, location: false },
    });
    await watch.waitFor('server/welcome');

    await run(20, () => watch.send(sample('w1')));
    expect(server.room.snapshot().crowd.dancers).toBe(1);

    watch.send({ type: 'watch/forget-me' });
    await watch.closed();
    await run(1);

    expect(server.room.snapshot().crowd.dancers).toBe(0);
  });

  it('drops a watch from the crowd count when its socket goes away', async () => {
    const { server, url } = await start();
    const watch = await TestClient.connect(url);
    watch.send({
      type: 'watch/hello',
      protocol: PROTOCOL_VERSION,
      deviceId: 'w1',
      consent: { biometrics: true, motion: true, location: false },
    });
    await watch.waitFor('server/welcome');
    expect(server.room.stats().watches).toBe(1);

    watch.socket.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.room.stats().watches).toBe(0);
  });

  it('ticks on its own once the loop is started', async () => {
    const { server } = await start({ tickMs: 50, realClock: true });
    server.startLoop();
    await new Promise((resolve) => setTimeout(resolve, 400));
    server.stopLoop();
    const ticks = server.room.stats().ticks;

    expect(ticks).toBeGreaterThan(3);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(server.room.stats().ticks).toBe(ticks);
  });
});
