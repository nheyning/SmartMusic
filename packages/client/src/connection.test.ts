import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from '@smartmusic/core';
import { SmartMusicConnection, type ConnectionStatus, type SocketLike } from './connection.js';

class FakeSocket implements SocketLike {
  static all: FakeSocket[] = [];

  sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }

  static get latest(): FakeSocket {
    const socket = FakeSocket.all[FakeSocket.all.length - 1];
    if (!socket) throw new Error('no socket was created');
    return socket;
  }

  static reset(): void {
    FakeSocket.all = [];
  }

  send(data: string): void {
    if (this.closedWith) throw new Error('socket closed');
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
  }

  /* Test-side triggers. */
  open(): void {
    this.onopen?.({});
  }

  deliver(message: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  drop(code = 1006, reason = 'gone'): void {
    this.onclose?.({ code, reason });
  }

  frames(): ClientMessage[] {
    return this.sent.map((raw) => JSON.parse(raw) as ClientMessage);
  }
}

interface Timer {
  fn: () => void;
  ms: number;
}

function harness(overrides: Partial<Parameters<typeof makeConnection>[0]> = {}) {
  FakeSocket.reset();
  const timers: Timer[] = [];
  const statuses: { status: ConnectionStatus; detail: string | null }[] = [];
  const messages: ServerMessage[] = [];
  let clock = 1_000;

  const connection = makeConnection({
    url: 'ws://test/ws',
    hello: () => ({ type: 'console/hello', protocol: PROTOCOL_VERSION, label: 'test' }),
    onMessage: (message) => messages.push(message),
    onStatus: (status, detail) => statuses.push({ status, detail }),
    socketFactory: (url) => new FakeSocket(url),
    now: () => clock,
    random: () => 0.5,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length - 1;
    },
    clearTimer: (handle) => {
      const index = handle as number;
      if (timers[index]) timers[index] = { fn: () => {}, ms: 0 };
    },
    ...overrides,
  });

  return {
    connection,
    timers,
    statuses,
    messages,
    advance: (ms: number) => {
      clock += ms;
    },
    setClock: (value: number) => {
      clock = value;
    },
    runTimers: () => {
      const pending = timers.splice(0, timers.length);
      for (const timer of pending) timer.fn();
    },
    lastStatus: () => statuses[statuses.length - 1],
  };
}

function makeConnection(options: ConstructorParameters<typeof SmartMusicConnection>[0]) {
  return new SmartMusicConnection(options);
}

const welcome: ServerMessage = {
  type: 'server/welcome',
  protocol: PROTOCOL_VERSION,
  sessionId: 'live',
  tickMs: 250,
  sampleIntervalMs: 1_000,
  serverTime: 5_000,
};

describe('SmartMusicConnection', () => {
  it('introduces itself as soon as the socket opens', () => {
    const h = harness();
    h.connection.connect();
    FakeSocket.latest.open();

    expect(FakeSocket.latest.frames()[0]).toMatchObject({ type: 'console/hello' });
    expect(h.connection.isOpen).toBe(true);
  });

  it('reports status transitions', () => {
    const h = harness();
    h.connection.connect();
    expect(h.lastStatus()?.status).toBe('connecting');
    FakeSocket.latest.open();
    expect(h.lastStatus()?.status).toBe('open');
    h.connection.close();
    expect(h.lastStatus()?.status).toBe('closed');
  });

  it('hands decoded messages to the listener', () => {
    const h = harness();
    h.connection.connect();
    FakeSocket.latest.open();
    FakeSocket.latest.deliver(welcome);

    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]?.type).toBe('server/welcome');
  });

  it('ignores a frame that is not valid JSON instead of dying', () => {
    const h = harness();
    h.connection.connect();
    FakeSocket.latest.open();
    FakeSocket.latest.onmessage?.({ data: '{oh no' });

    expect(h.messages).toHaveLength(0);
    expect(h.connection.isOpen).toBe(true);
  });

  it('estimates the server clock from the welcome round trip', () => {
    const h = harness();
    h.connection.connect();
    FakeSocket.latest.open();
    h.advance(100);
    FakeSocket.latest.deliver(welcome);

    // Sent at 1000, received at 1100, server said 5000: half the 100 ms trip is
    // attributed to the way back.
    expect(h.connection.clock.roundTripMs).toBe(100);
    expect(h.connection.clock.offset).toBe(5_000 + 50 - 1_100);
    expect(h.connection.clock.synced).toBe(true);
  });

  it('drops outbound messages while the socket is down rather than queueing stale data', () => {
    const h = harness();
    h.connection.connect();

    const sample: ClientMessage = {
      type: 'watch/sample',
      sample: { deviceId: 'w1', sentAt: 0, motion: { intensity: 0.5 } },
    };
    expect(h.connection.send(sample)).toBe(false);
    expect(h.connection.dropped).toBe(1);

    FakeSocket.latest.open();
    expect(h.connection.send(sample)).toBe(true);
    expect(h.connection.dropped).toBe(1);
  });

  it('reconnects with growing backoff after an unexpected drop', () => {
    const h = harness({ backoff: { baseMs: 500, maxMs: 8_000, jitter: 0 } });
    h.connection.connect();
    FakeSocket.latest.open();

    FakeSocket.latest.drop();
    expect(h.lastStatus()?.status).toBe('reconnecting');
    expect(h.timers[0]?.ms).toBe(500);

    h.runTimers();
    FakeSocket.latest.drop();
    expect(h.timers[0]?.ms).toBe(1_000);

    h.runTimers();
    FakeSocket.latest.drop();
    expect(h.timers[0]?.ms).toBe(2_000);
  });

  it('caps the backoff so a watch keeps trying all night', () => {
    const h = harness({ backoff: { baseMs: 1_000, maxMs: 4_000, jitter: 0 } });
    h.connection.connect();
    FakeSocket.latest.open();

    for (let i = 0; i < 8; i += 1) {
      FakeSocket.latest.drop();
      const delay = h.timers[0]?.ms ?? 0;
      expect(delay).toBeLessThanOrEqual(4_000);
      h.runTimers();
    }
  });

  it('spreads reconnects so a room full of watches does not come back in lockstep', () => {
    const delays = new Set<number>();
    for (const random of [0, 0.25, 0.5, 0.75, 1]) {
      const h = harness({
        backoff: { baseMs: 1_000, maxMs: 8_000, jitter: 0.5 },
        random: () => random,
      });
      h.connection.connect();
      FakeSocket.latest.open();
      FakeSocket.latest.drop();
      delays.add(h.timers[0]?.ms ?? -1);
    }
    expect(delays.size).toBe(5);
    for (const delay of delays) {
      expect(delay).toBeGreaterThanOrEqual(750);
      expect(delay).toBeLessThanOrEqual(1_250);
    }
  });

  it('re-introduces itself on every reconnect, with fresh consent', () => {
    let consent = false;
    const h = harness({
      hello: () =>
        ({
          type: 'watch/hello',
          protocol: PROTOCOL_VERSION,
          deviceId: 'w1',
          consent: { biometrics: consent, motion: true, location: false },
        }) as ClientMessage,
    });
    h.connection.connect();
    FakeSocket.latest.open();
    FakeSocket.latest.drop();

    consent = true;
    h.runTimers();
    FakeSocket.latest.open();

    const hello = FakeSocket.latest.frames()[0] as Extract<ClientMessage, { type: 'watch/hello' }>;
    expect(hello.consent.biometrics).toBe(true);
  });

  it('stops retrying when the server says no for good', () => {
    const h = harness();
    h.connection.connect();
    FakeSocket.latest.open();
    FakeSocket.latest.deliver({
      type: 'server/error',
      message: 'protocol 1 required, got 99',
      fatal: true,
    });
    FakeSocket.latest.drop(1008, 'protocol');

    expect(h.lastStatus()?.status).toBe('refused');
    expect(h.timers).toHaveLength(0);
  });

  it('keeps going after a non-fatal error', () => {
    const h = harness();
    h.connection.connect();
    FakeSocket.latest.open();
    FakeSocket.latest.deliver({ type: 'server/error', message: 'bad sample', fatal: false });

    expect(h.connection.isOpen).toBe(true);
    expect(h.lastStatus()?.status).toBe('open');
  });

  it('does not reconnect after a deliberate close', () => {
    const h = harness();
    h.connection.connect();
    FakeSocket.latest.open();
    h.connection.close();
    FakeSocket.latest.drop();

    expect(h.timers).toHaveLength(0);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('ignores events from a socket it has already replaced', () => {
    const h = harness({ backoff: { baseMs: 0, maxMs: 0, jitter: 0 } });
    h.connection.connect();
    const first = FakeSocket.latest;
    first.open();
    first.drop();
    h.runTimers();
    const second = FakeSocket.latest;
    second.open();
    expect(second).not.toBe(first);

    // The abandoned socket now reports a late close; it must not trigger
    // another reconnect on top of the live one.
    first.drop();
    expect(h.connection.isOpen).toBe(true);
    expect(h.timers).toHaveLength(0);
  });

  it('survives a socket factory that throws', () => {
    const h = harness({
      socketFactory: () => {
        throw new Error('no network');
      },
    });
    h.connection.connect();

    expect(h.lastStatus()?.status).toBe('reconnecting');
    expect(h.timers).toHaveLength(1);
  });
});
