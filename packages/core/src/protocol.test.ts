import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, decodeClientMessage, encode } from './protocol.js';

const validSample = {
  type: 'watch/sample',
  sample: {
    deviceId: 'watch-1',
    sentAt: 1_700_000_000_000,
    heartRate: 132,
    hrvMs: 38,
    skinTempC: 34.2,
    motion: { intensity: 0.62, cadenceBpm: 128, cadenceConfidence: 0.8, jerk: 0.3, vertical: 0.5 },
    zone: 'floor-front',
    battery: 0.7,
  },
};

describe('decodeClientMessage', () => {
  it('accepts a well-formed sample', () => {
    const result = decodeClientMessage(JSON.stringify(validSample));
    expect(result.ok).toBe(true);
    if (result.ok && result.message.type === 'watch/sample') {
      expect(result.message.sample.deviceId).toBe('watch-1');
      expect(result.message.sample.motion.intensity).toBeCloseTo(0.62);
    }
  });

  it('accepts a minimal motion-only sample', () => {
    const result = decodeClientMessage(
      JSON.stringify({
        type: 'watch/sample',
        sample: { deviceId: 'w', sentAt: 0, motion: { intensity: 0 } },
      }),
    );
    expect(result.ok).toBe(true);
  });

  it('accepts a watch hello and fills in capability defaults', () => {
    const result = decodeClientMessage(
      JSON.stringify({
        type: 'watch/hello',
        protocol: PROTOCOL_VERSION,
        deviceId: 'watch-9',
        consent: { biometrics: true, motion: true },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok && result.message.type === 'watch/hello') {
      expect(result.message.consent.location).toBe(false);
      expect(result.message.capabilities.haptics).toBe(false);
    }
  });

  it('rejects malformed JSON', () => {
    const result = decodeClientMessage('{not json');
    expect(result.ok).toBe(false);
  });

  it('rejects an unknown message type', () => {
    const result = decodeClientMessage(JSON.stringify({ type: 'watch/nonsense' }));
    expect(result.ok).toBe(false);
  });

  it('rejects physiologically impossible readings', () => {
    const cases = [
      { heartRate: 900 },
      { heartRate: 2 },
      { skinTempC: 300 },
      { motion: { intensity: 42 } },
      { motion: { intensity: -1 } },
      { motion: { intensity: 0.5, cadenceBpm: 5000 } },
    ];
    for (const patch of cases) {
      const message = {
        ...validSample,
        sample: { ...validSample.sample, ...patch },
      };
      const result = decodeClientMessage(JSON.stringify(message));
      expect(result.ok, JSON.stringify(patch)).toBe(false);
    }
  });

  it('rejects an absurdly long device id', () => {
    const message = {
      ...validSample,
      sample: { ...validSample.sample, deviceId: 'x'.repeat(500) },
    };
    expect(decodeClientMessage(JSON.stringify(message)).ok).toBe(false);
  });

  it('validates DJ directives from the console', () => {
    const good = decodeClientMessage(
      JSON.stringify({
        type: 'console/directive',
        directive: { style: 'acid', targetEnergy: 0.7, forceSection: 'drop' },
      }),
    );
    expect(good.ok).toBe(true);

    const bad = decodeClientMessage(
      JSON.stringify({ type: 'console/directive', directive: { forceSection: 'chorus' } }),
    );
    expect(bad.ok).toBe(false);

    const outOfRange = decodeClientMessage(
      JSON.stringify({ type: 'console/directive', directive: { targetEnergy: 4 } }),
    );
    expect(outOfRange.ok).toBe(false);
  });

  it('validates console commands', () => {
    expect(
      decodeClientMessage(
        JSON.stringify({ type: 'console/command', command: { name: 'reset-learner' } }),
      ).ok,
    ).toBe(true);
    expect(
      decodeClientMessage(
        JSON.stringify({ type: 'console/command', command: { name: 'drop-the-bass' } }),
      ).ok,
    ).toBe(false);
  });

  it('reports why a message was rejected', () => {
    const result = decodeClientMessage(JSON.stringify({ type: 'watch/sample', sample: {} }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.length).toBeGreaterThan(0);
  });

  it('round-trips through encode', () => {
    const encoded = encode({ type: 'watch/bye' });
    const decoded = decodeClientMessage(encoded);
    expect(decoded.ok).toBe(true);
  });
});
