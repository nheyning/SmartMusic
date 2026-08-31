import { SmartMusicConnection, type SocketLike } from '@smartmusic/client';
import {
  PROTOCOL_VERSION,
  VirtualCrowd,
  type ClientMessage,
  type Consent,
  type CrowdState,
  type DancerDot,
  type DjDirective,
  type LearnerState,
  type MusicParams,
  type SectionPlan,
  type ServerMessage,
  type VirtualDancer,
} from '@smartmusic/core';

export interface CrowdRunnerOptions {
  url: string;
  size: number;
  seed?: number;
  /** Overrides the interval the server asks for. */
  sampleIntervalMs?: number | null;
  consent?: Consent;
  motionOnlyShare?: number;
  zones?: readonly string[];
  socketFactory?: (url: string) => SocketLike;
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  onObservation?: (observation: Observation) => void;
}

export interface Observation {
  t: number;
  crowd: CrowdState;
  params: MusicParams;
  plan: SectionPlan;
  learner: LearnerState;
  /** The anonymised per-dancer view a console gets. */
  dancers: DancerDot[];
  /** Ground truth the server cannot see. */
  trueEnjoyment: number;
}

export interface RunnerStats {
  size: number;
  connected: number;
  samplesSent: number;
  samplesDropped: number;
  hapticsReceived: number;
  statesReceived: number;
  errors: string[];
}

interface DancerLink {
  dancer: VirtualDancer;
  connection: SmartMusicConnection;
  lastSentAt: number;
  haptics: number;
}

/**
 * A roomful of simulated dancers, each on its own connection, talking the same
 * protocol a real watch does.
 *
 * This is how the loop is demonstrated without a hundred smartwatches: the
 * dancers only ever see the music, never the server's internals, and the server
 * only ever sees biometric samples. Their true enjoyment is tracked here purely
 * so a run can be judged, and is never sent.
 *
 * The simulated dancers learn nothing about the music from the watch protocol,
 * which carries no music - a watch is not told what is playing. So the runner
 * also holds one console connection, exactly as a DJ's laptop would, and that
 * is where the music parameters come from.
 */
export class CrowdRunner {
  readonly crowd: VirtualCrowd;

  private readonly options: CrowdRunnerOptions;
  private readonly links: DancerLink[] = [];
  private readonly monitor: SmartMusicConnection;
  private readonly now: () => number;

  private observation: Observation | null = null;
  private serverSampleIntervalMs = 1_000;
  private samplesSent = 0;
  private statesReceived = 0;
  private errors: string[] = [];
  private started = false;

  constructor(options: CrowdRunnerOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.crowd = new VirtualCrowd({
      size: options.size,
      seed: options.seed ?? 1234,
      ...(options.motionOnlyShare != null ? { motionOnlyShare: options.motionOnlyShare } : {}),
      ...(options.zones ? { zones: options.zones } : {}),
    });

    this.monitor = this.makeConnection(
      () => ({ type: 'console/hello', protocol: PROTOCOL_VERSION, label: 'crowd simulator' }),
      (message) => this.onMonitorMessage(message),
    );

    const consent: Consent = options.consent ?? {
      biometrics: true,
      motion: true,
      location: true,
    };

    for (const dancer of this.crowd.dancers) {
      const link: DancerLink = {
        dancer,
        lastSentAt: -Infinity,
        haptics: 0,
        connection: this.makeConnection(
          () => ({
            type: 'watch/hello',
            protocol: PROTOCOL_VERSION,
            deviceId: dancer.deviceId,
            zone: dancer.zone,
            consent,
            capabilities: { heartRate: true, motion: true, skinTemp: true, haptics: true },
          }),
          (message) => {
            if (message.type === 'server/welcome') {
              this.serverSampleIntervalMs = message.sampleIntervalMs;
            }
            if (message.type === 'server/haptic') link.haptics += 1;
            if (message.type === 'server/error') this.errors.push(message.message);
          },
        ),
      };
      this.links.push(link);
    }
  }

  private makeConnection(
    hello: () => ClientMessage,
    onMessage: (message: ServerMessage) => void,
  ): SmartMusicConnection {
    return new SmartMusicConnection({
      url: this.options.url,
      hello,
      onMessage,
      ...(this.options.socketFactory ? { socketFactory: this.options.socketFactory } : {}),
      ...(this.options.now ? { now: this.options.now } : {}),
      ...(this.options.random ? { random: this.options.random } : {}),
      ...(this.options.setTimer ? { setTimer: this.options.setTimer } : {}),
      ...(this.options.clearTimer ? { clearTimer: this.options.clearTimer } : {}),
    });
  }

  private onMonitorMessage(message: ServerMessage): void {
    if (message.type === 'server/error') this.errors.push(message.message);
    if (message.type !== 'server/state') return;
    this.statesReceived += 1;
    this.observation = {
      t: message.t,
      crowd: message.crowd,
      params: message.params,
      plan: message.plan,
      learner: message.learner,
      dancers: message.dancers,
      trueEnjoyment: this.crowd.meanEnjoyment,
    };
    this.options.onObservation?.(this.observation);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.monitor.connect();
    for (const link of this.links) link.connection.connect();
  }

  stop(): void {
    this.started = false;
    this.monitor.close('simulation over');
    for (const link of this.links) link.connection.close('simulation over');
  }

  /** Sends direction as if a DJ had, so a scripted demo can drive the show. */
  direct(directive: DjDirective): boolean {
    return this.monitor.send({ type: 'console/directive', directive });
  }

  /**
   * Advances every dancer and sends whatever samples are due.
   *
   * Time is a parameter so a five-minute set can be simulated in milliseconds in
   * a test, and so the CLI can run faster than real time.
   */
  step(nowMs: number, dtMs: number): void {
    const params = this.observation?.params ?? null;
    this.crowd.update(params, dtMs);

    const interval = this.options.sampleIntervalMs ?? this.serverSampleIntervalMs;
    const trackBpm = params?.bpm ?? null;

    for (const link of this.links) {
      if (nowMs - link.lastSentAt < interval) continue;
      if (!link.connection.isOpen) continue;
      link.lastSentAt = nowMs;
      const sample = link.dancer.sample(nowMs, trackBpm);
      if (link.connection.send({ type: 'watch/sample', sample })) this.samplesSent += 1;
    }
  }

  get latest(): Observation | null {
    return this.observation;
  }

  get trueEnjoyment(): number {
    return this.crowd.meanEnjoyment;
  }

  get allConnected(): boolean {
    return this.monitor.isOpen && this.links.every((link) => link.connection.isOpen);
  }

  stats(): RunnerStats {
    let connected = 0;
    let haptics = 0;
    let dropped = this.monitor.dropped;
    for (const link of this.links) {
      if (link.connection.isOpen) connected += 1;
      haptics += link.haptics;
      dropped += link.connection.dropped;
    }
    return {
      size: this.links.length,
      connected,
      samplesSent: this.samplesSent,
      samplesDropped: dropped,
      hapticsReceived: haptics,
      statesReceived: this.statesReceived,
      errors: [...new Set(this.errors)],
    };
  }
}

/** Waits until every simulated watch is connected, or gives up. */
export async function waitForCrowd(
  runner: CrowdRunner,
  timeoutMs = 10_000,
  pollMs = 10,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (runner.allConnected) return true;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return runner.allConnected;
}
