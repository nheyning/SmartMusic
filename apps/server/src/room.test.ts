import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, defaultSessionConfig, type Consent } from '@smartmusic/core';
import { Room, redact, type RoomLimits } from './room.js';
import { EngineRegistry } from './engines.js';
import { FakeTransport, consoleHello, sampleFrame, watchHello } from './testkit.js';

function makeRoom(limits: Partial<RoomLimits> = {}) {
  const session = defaultSessionConfig('test');
  return new Room({
    session,
    limits: { helloTimeoutMs: 10_000, stateEveryTicks: 1, ...limits },
    pseudonymSalt: 'salt',
    registry: new EngineRegistry(),
  });
}

let socketSeq = 0;

function joinWatch(room: Room, id: string, at = 0, hello = watchHello(id)): FakeTransport {
  socketSeq += 1;
  const transport = new FakeTransport(`t-${id}-${socketSeq}`);
  room.attach(transport, at);
  room.message(transport.id, hello, at);
  return transport;
}

/** Enough watches to clear the learner's minimum crowd size. */
function joinCrowd(room: Room, count: number): FakeTransport[] {
  return Array.from({ length: count }, (_, i) => joinWatch(room, `w${i}`));
}

function feed(room: Room, watches: FakeTransport[], t: number): void {
  for (const [index, watch] of watches.entries()) {
    room.message(
      watch.id,
      sampleFrame({
        deviceId: `w${index}`,
        sentAt: t,
        motion: { intensity: 0.6, cadenceBpm: 124, cadenceConfidence: 0.8 },
      }),
      t,
    );
  }
}

function joinConsole(room: Room, at = 0): FakeTransport {
  const transport = new FakeTransport('t-console');
  room.attach(transport, at);
  room.message(transport.id, consoleHello(), at);
  return transport;
}

describe('Room: joining', () => {
  it('welcomes a consenting watch and tells it how often to sample', () => {
    const room = makeRoom({ sampleIntervalMs: 750 });
    const watch = joinWatch(room, 'w1');

    const welcome = watch.last('server/welcome');
    expect(welcome).toBeDefined();
    expect(welcome?.protocol).toBe(PROTOCOL_VERSION);
    expect(welcome?.sessionId).toBe('test');
    expect(welcome?.sampleIntervalMs).toBe(750);
    expect(watch.closed).toBeNull();
    expect(room.stats().watches).toBe(1);
  });

  it('refuses a watch that has not consented to motion', () => {
    const room = makeRoom();
    const watch = joinWatch(
      room,
      'w1',
      0,
      watchHello('w1', { consent: { biometrics: true, motion: false, location: false } }),
    );

    expect(watch.last('server/error')?.fatal).toBe(true);
    expect(watch.closed).not.toBeNull();
    expect(room.stats().watches).toBe(0);
  });

  it('refuses a mismatched protocol version', () => {
    const room = makeRoom();
    const watch = joinWatch(room, 'w1', 0, watchHello('w1', { protocol: 99 }));

    expect(watch.last('server/error')?.message).toContain('protocol');
    expect(watch.closed).not.toBeNull();
  });

  it('rejects samples from a client that never introduced itself', () => {
    const room = makeRoom();
    const transport = new FakeTransport('t-anon');
    room.attach(transport, 0);
    room.message(transport.id, sampleFrame({ deviceId: 'ghost' }), 0);

    expect(transport.last('server/error')?.message).toContain('watch/hello');
    expect(transport.closed).not.toBeNull();
  });

  it('closes clients that connect and then say nothing', () => {
    const room = makeRoom({ helloTimeoutMs: 5_000 });
    const transport = new FakeTransport('t-silent');
    room.attach(transport, 0);

    room.tick(4_000);
    expect(transport.closed).toBeNull();
    room.tick(6_000);
    expect(transport.closed?.code).toBe(1008);
  });

  it('lets a reconnecting watch replace its old socket instead of voting twice', () => {
    const room = makeRoom();
    const first = joinWatch(room, 'w1', 0);
    const second = joinWatch(room, 'w1', 1_000);

    expect(first.closed?.code).toBe(1012);
    expect(second.closed).toBeNull();
    expect(room.stats().watches).toBe(1);
  });

  it('turns away watches once the room is full', () => {
    const room = makeRoom({ maxWatches: 2 });
    joinWatch(room, 'w1');
    joinWatch(room, 'w2');
    const third = joinWatch(room, 'w3');

    expect(third.last('server/error')?.message).toBe('room is full');
    expect(room.stats().watches).toBe(2);
  });
});

describe('Room: ingest', () => {
  it('feeds accepted samples into the crowd reading', () => {
    const room = makeRoom();
    const watch = joinWatch(room, 'w1');

    for (let t = 0; t < 20_000; t += 1_000) {
      room.message(watch.id, sampleFrame({ deviceId: 'w1', sentAt: t }), t);
      room.tick(t);
    }

    const crowd = room.snapshot().crowd;
    expect(crowd.dancers).toBe(1);
    expect(crowd.movement).toBeGreaterThan(0.3);
    expect(room.stats().samplesAccepted).toBe(20);
  });

  it('drops samples that arrive faster than the agreed rate', () => {
    const room = makeRoom({ minSampleIntervalMs: 200 });
    const watch = joinWatch(room, 'w1');

    room.message(watch.id, sampleFrame({ deviceId: 'w1' }), 1_000);
    room.message(watch.id, sampleFrame({ deviceId: 'w1' }), 1_050);
    room.message(watch.id, sampleFrame({ deviceId: 'w1' }), 1_100);
    room.message(watch.id, sampleFrame({ deviceId: 'w1' }), 1_300);

    expect(room.stats().samplesAccepted).toBe(2);
    expect(room.stats().samplesDropped).toBe(2);
  });

  it('refuses a sample claiming to be from another device', () => {
    const room = makeRoom();
    const watch = joinWatch(room, 'w1');
    room.message(watch.id, sampleFrame({ deviceId: 'someone-else' }), 1_000);

    expect(watch.last('server/error')?.message).toContain('does not match');
    expect(watch.last('server/error')?.fatal).toBe(false);
    expect(room.stats().samplesAccepted).toBe(0);
  });

  it('survives a malformed frame without dropping an established watch', () => {
    const room = makeRoom();
    const watch = joinWatch(room, 'w1');
    room.message(watch.id, '{not json', 1_000);

    expect(watch.last('server/error')?.fatal).toBe(false);
    expect(watch.closed).toBeNull();
    expect(room.stats().watches).toBe(1);
  });

  it('rejects oversized frames', () => {
    const room = makeRoom({ maxMessageBytes: 64 });
    const watch = joinWatch(room, 'w1');

    expect(watch.closed).not.toBeNull();
    expect(watch.last('server/error')?.message).toContain('exceeds');
  });

  it('forgets a device the moment consent is withdrawn', () => {
    const room = makeRoom();
    const watch = joinWatch(room, 'w1');
    for (let t = 0; t < 10_000; t += 1_000) {
      room.message(watch.id, sampleFrame({ deviceId: 'w1' }), t);
    }
    room.tick(10_000);
    expect(room.snapshot().crowd.dancers).toBe(1);

    room.message(watch.id, JSON.stringify({ type: 'watch/forget-me' }), 10_100);
    room.detach(watch.id);
    room.tick(10_200);

    expect(watch.closed?.reason).toBe('forgotten');
    expect(room.snapshot().crowd.dancers).toBe(0);
  });
});

describe('Room: broadcast', () => {
  it('sends bars and state to consoles, haptics to watches', () => {
    const room = makeRoom();
    const watch = joinWatch(room, 'w1');
    const booth = joinConsole(room);

    for (let t = 0; t < 30_000; t += 250) {
      if (t % 1_000 === 0) room.message(watch.id, sampleFrame({ deviceId: 'w1' }), t);
      room.tick(t);
    }

    expect(booth.of('server/bar').length).toBeGreaterThan(10);
    expect(booth.of('server/state').length).toBeGreaterThan(10);
    expect(watch.of('server/haptic').length).toBeGreaterThan(0);
    expect(watch.of('server/bar')).toHaveLength(0);
    expect(booth.of('server/haptic')).toHaveLength(0);
  });

  it('gives a console that joins mid-set the room as it stands', () => {
    const room = makeRoom();
    const watch = joinWatch(room, 'w1');
    for (let t = 0; t < 10_000; t += 250) {
      if (t % 1_000 === 0) room.message(watch.id, sampleFrame({ deviceId: 'w1' }), t);
      room.tick(t);
    }

    const late = joinConsole(room, 10_000);
    expect(late.last('server/welcome')).toBeDefined();
    expect(late.last('server/state')?.crowd.dancers).toBe(1);
  });

  it('shows dancers pseudonymously and never the raw device id', () => {
    const room = makeRoom();
    const watch = joinWatch(room, 'device-abcdef');
    const booth = joinConsole(room);
    room.message(watch.id, sampleFrame({ deviceId: 'device-abcdef' }), 0);
    room.tick(0);

    const state = booth.last('server/state');
    expect(state?.dancers).toHaveLength(1);
    const dot = state?.dancers[0];
    expect(dot?.id).not.toContain('device-abcdef');
    expect(JSON.stringify(state)).not.toContain('device-abcdef');
    expect(dot).not.toHaveProperty('heartRate');
  });

  it('skips state frames for a console that cannot keep up', () => {
    const room = makeRoom({ slowClientBufferBytes: 1_000 });
    const booth = joinConsole(room);
    room.tick(0);
    const before = booth.of('server/state').length;

    booth.bufferedBytes = 2_000;
    room.tick(250);
    expect(booth.of('server/state').length).toBe(before);

    booth.bufferedBytes = 0;
    room.tick(500);
    expect(booth.of('server/state').length).toBe(before + 1);
  });
});

describe('Room: console control', () => {
  it('applies DJ direction to the music', () => {
    const room = makeRoom();
    const booth = joinConsole(room);
    room.tick(0);

    room.message(
      booth.id,
      JSON.stringify({
        type: 'console/directive',
        directive: { targetEnergy: 0.95, bpmRange: { min: 140, max: 145 }, style: 'hard techno' },
      }),
      0,
    );

    let peakEnergy = 0;
    let peakBpm = 0;
    for (let t = 250; t < 90_000; t += 250) {
      const result = room.tick(t);
      peakEnergy = Math.max(peakEnergy, result.params.energy);
      peakBpm = Math.max(peakBpm, result.params.bpm);
    }

    // The director still shapes sections around the DJ's target, so the check
    // is that the target is reached, not that it is held every bar.
    expect(peakEnergy).toBeGreaterThan(0.9);
    expect(peakBpm).toBeGreaterThan(143);
    expect(room.snapshot().params?.prompt).toContain('hard techno');
    expect(room.directive.targetEnergy).toBe(0.95);
  });

  it('refuses direction from a watch', () => {
    const room = makeRoom();
    const watch = joinWatch(room, 'w1');
    room.message(
      watch.id,
      JSON.stringify({ type: 'console/directive', directive: { targetEnergy: 1 } }),
      0,
    );

    expect(watch.last('server/error')?.message).toContain('only a console');
    expect(room.directive.targetEnergy).toBeNull();
  });

  it('reports an unknown generative engine instead of silently ignoring it', () => {
    const room = makeRoom();
    const booth = joinConsole(room);
    room.message(
      booth.id,
      JSON.stringify({
        type: 'console/command',
        command: { name: 'set-generative-engine', engineId: 'nope' },
      }),
      0,
    );

    expect(booth.last('server/error')?.message).toContain('unknown or unavailable');
    expect(booth.last('server/error')?.fatal).toBe(false);
  });

  it('resets the learner on request', () => {
    const room = makeRoom();
    const watches = joinCrowd(room, 5);
    const booth = joinConsole(room);
    for (let t = 0; t < 120_000; t += 250) {
      if (t % 1_000 === 0) feed(room, watches, t);
      room.tick(t);
    }
    expect(room.snapshot().learner.observations).toBeGreaterThan(0);

    room.message(
      booth.id,
      JSON.stringify({ type: 'console/command', command: { name: 'reset-learner' } }),
      120_000,
    );
    room.tick(120_250);

    expect(room.snapshot().learner.observations).toBe(0);
  });

  it('lists the parametric engine alongside any generative ones', () => {
    const registry = new EngineRegistry();
    const room = new Room({
      session: defaultSessionConfig('test'),
      limits: { stateEveryTicks: 1 },
      registry,
    });
    const booth = joinConsole(room);
    room.tick(0);

    const engines = booth.last('server/state')?.engines ?? [];
    expect(engines.some((engine) => engine.kind === 'parametric')).toBe(true);
    expect(booth.last('server/state')?.activeGenerativeEngineId).toBeNull();
  });
});

describe('redact', () => {
  const base = {
    deviceId: 'w1',
    sentAt: 0,
    heartRate: 150,
    hrvMs: 30,
    skinTempC: 34,
    motion: { intensity: 0.7 },
    zone: 'floor-front',
  };

  it('keeps everything that was consented to', () => {
    const consent: Consent = { biometrics: true, motion: true, location: true };
    const out = redact(base, consent, null);
    expect(out.heartRate).toBe(150);
    expect(out.zone).toBe('floor-front');
  });

  it('drops heart rate, HRV and temperature without biometric consent', () => {
    const consent: Consent = { biometrics: false, motion: true, location: true };
    const out = redact(base, consent, null);
    expect(out.heartRate).toBeNull();
    expect(out.hrvMs).toBeNull();
    expect(out.skinTempC).toBeNull();
    expect(out.motion.intensity).toBe(0.7);
  });

  it('drops the zone without location consent, even if the watch keeps sending it', () => {
    const consent: Consent = { biometrics: true, motion: true, location: false };
    expect(redact(base, consent, 'bar').zone).toBeNull();
  });
});
