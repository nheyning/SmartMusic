import { afterEach, describe, expect, it } from 'vitest';
import { EngineRegistry, SmartMusicServer, WS_PATH, loadConfig } from '@smartmusic/server';
import { CrowdRunner, waitForCrowd, type CrowdRunnerOptions } from './runner.js';

const servers: SmartMusicServer[] = [];
const runners: CrowdRunner[] = [];

afterEach(async () => {
  for (const runner of runners) runner.stop();
  runners.length = 0;
  await Promise.all(servers.map((server) => server.close()));
  servers.length = 0;
});

interface Show {
  server: SmartMusicServer;
  runner: CrowdRunner;
  /** Runs the show for `steps` ticks of simulated time. */
  play(steps: number): Promise<void>;
  readonly now: number;
}

/**
 * A whole show in one process: a real server on a real port, real WebSockets,
 * and a simulated crowd, all sharing one clock that the test advances by hand.
 */
async function stage(
  size: number,
  runnerOverrides: Partial<CrowdRunnerOptions> = {},
  stepMs = 250,
): Promise<Show> {
  const config = loadConfig({} as NodeJS.ProcessEnv);
  config.port = 0;
  config.host = '127.0.0.1';
  config.stateEveryTicks = 1;
  config.minSampleIntervalMs = 0;
  config.staticDirs = [];

  const clock = { value: 1_700_000_000_000 };
  const now = () => clock.value;

  const server = new SmartMusicServer({
    config,
    registry: new EngineRegistry(),
    mounts: [],
    autoStart: false,
    now,
  });
  servers.push(server);
  const { port } = await server.listen();

  const runner = new CrowdRunner({
    url: `ws://127.0.0.1:${port}${WS_PATH}`,
    size,
    seed: 20_240,
    sampleIntervalMs: 1_000,
    now,
    ...runnerOverrides,
  });
  runners.push(runner);
  runner.start();

  const ready = await waitForCrowd(runner, 10_000);
  if (!ready) throw new Error(`only ${runner.stats().connected}/${size} dancers connected`);

  return {
    server,
    runner,
    get now() {
      return clock.value;
    },
    async play(steps) {
      for (let step = 0; step < steps; step += 1) {
        runner.step(clock.value, stepMs);
        // Two turns: one for the samples to reach the server, one for the state
        // it broadcasts to reach the simulated console.
        await new Promise((resolve) => setImmediate(resolve));
        server.room.tick(clock.value);
        await new Promise((resolve) => setImmediate(resolve));
        clock.value += stepMs;
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    },
  };
}

describe('the loop, end to end', () => {
  it('closes: bodies move the music, and the music comes back to the wrist', async () => {
    const { server, runner, play } = await stage(12);
    await play(600);

    const stats = runner.stats();
    const observation = runner.latest;

    // Outbound leg: watches -> server -> crowd reading.
    expect(stats.connected).toBe(12);
    expect(stats.errors).toEqual([]);
    expect(stats.samplesSent).toBeGreaterThan(1_500);
    expect(server.room.snapshot().crowd.dancers).toBe(12);
    expect(server.room.snapshot().crowd.movement).toBeGreaterThan(0.25);

    // Return leg: server -> music parameters -> dancers, and -> haptics.
    expect(observation).not.toBeNull();
    expect(observation!.params.bpm).toBeGreaterThan(100);
    expect(observation!.crowd.entrainment).toBeGreaterThan(0.2);
    expect(stats.hapticsReceived).toBeGreaterThan(0);

    // The dancers are actually dancing, not just reporting.
    expect(runner.trueEnjoyment).toBeGreaterThan(0.3);
  }, 30_000);

  it('runs a show with an arc rather than one endless groove', async () => {
    const sections = new Set<string>();
    const { play } = await stage(20, {
      onObservation: (observation) => sections.add(observation.plan.section),
    });
    await play(1_400);

    expect(sections.has('groove')).toBe(true);
    expect(sections.size).toBeGreaterThan(2);
  }, 60_000);

  it('lets the DJ take over the room from the console', async () => {
    const { runner, play } = await stage(10);
    await play(40);

    runner.direct({ style: 'brutalist industrial', bpmRange: { min: 148, max: 152 } });
    await play(400);

    const observation = runner.latest;
    expect(observation!.params.prompt).toContain('brutalist industrial');
    expect(observation!.params.bpm).toBeGreaterThan(146);
  }, 30_000);

  it('honours a motion-only crowd: no pulse reaches the server', async () => {
    const { server, runner, play } = await stage(8, {
      consent: { biometrics: false, motion: true, location: false },
    });
    await play(200);

    const crowd = server.room.snapshot().crowd;
    expect(crowd.dancers).toBe(8);
    expect(crowd.meanHeartRate).toBeNull();
    expect(crowd.meanSkinTempC).toBeNull();
    // Movement is still there, so the room is still readable.
    expect(crowd.movement).toBeGreaterThan(0.2);
    // Everyone lands in one anonymous bucket: the dancers keep sending a zone,
    // and the server keeps throwing it away.
    expect(crowd.zones.map((zone) => zone.zone)).toEqual(['unzoned']);
    for (const dot of runner.latest!.dancers) expect(dot.zone).toBeNull();
  }, 30_000);

  it('gives the learner enough of a set to form a belief about the room', async () => {
    const { runner, play } = await stage(24);
    await play(1_600);

    const learner = runner.latest!.learner;
    expect(learner.observations).toBeGreaterThan(5);
    const confident = learner.insights.filter((insight) => insight.confidence > 0.3);
    expect(confident.length).toBeGreaterThan(0);
  }, 60_000);

  it('keeps the floor together: a room dancing to one track reads as cohesive', async () => {
    const { server, play } = await stage(16);
    await play(800);

    const crowd = server.room.snapshot().crowd;
    expect(crowd.cohesion).toBeGreaterThan(0.4);
    expect(crowd.zones.length).toBeGreaterThan(0);
    for (const zone of crowd.zones) expect(zone.dancers).toBeGreaterThanOrEqual(3);
  }, 30_000);
});
