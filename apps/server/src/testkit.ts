import {
  PROTOCOL_VERSION,
  decodeClientMessage,
  type BiometricSample,
  type ServerMessage,
} from '@smartmusic/core';
import type { Transport } from './room.js';

/** In-memory transport that records everything the room says. */
export class FakeTransport implements Transport {
  readonly sent: ServerMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  bufferedBytes = 0;

  constructor(readonly id: string) {}

  send(data: string): void {
    if (this.closed) throw new Error(`transport ${this.id} is closed`);
    this.sent.push(JSON.parse(data) as ServerMessage);
  }

  close(code: number, reason: string): void {
    this.closed ??= { code, reason };
  }

  of<T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }>[] {
    return this.sent.filter((message) => message.type === type) as Extract<
      ServerMessage,
      { type: T }
    >[];
  }

  last<T extends ServerMessage['type']>(type: T): Extract<ServerMessage, { type: T }> | undefined {
    const all = this.of(type);
    return all[all.length - 1];
  }

  clear(): void {
    this.sent.length = 0;
  }
}

export function watchHello(deviceId: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'watch/hello',
    protocol: PROTOCOL_VERSION,
    deviceId,
    consent: { biometrics: true, motion: true, location: true },
    capabilities: { heartRate: true, motion: true, skinTemp: true, haptics: true },
    ...overrides,
  });
}

export function consoleHello(label = 'booth'): string {
  return JSON.stringify({ type: 'console/hello', protocol: PROTOCOL_VERSION, label });
}

export function sampleFrame(sample: Partial<BiometricSample> & { deviceId: string }): string {
  const frame = {
    type: 'watch/sample',
    sample: {
      sentAt: 0,
      heartRate: 120,
      hrvMs: 40,
      skinTempC: 33,
      motion: { intensity: 0.6, cadenceBpm: 124, cadenceConfidence: 0.8 },
      ...sample,
    },
  };
  // Fail loudly in tests if a fixture drifts out of the protocol.
  const decoded = decodeClientMessage(JSON.stringify(frame));
  if (!decoded.ok) throw new Error(`invalid sample fixture: ${decoded.error}`);
  return JSON.stringify(frame);
}
