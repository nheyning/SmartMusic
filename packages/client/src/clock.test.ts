import { describe, expect, it } from 'vitest';
import { ServerClock } from './clock.js';

describe('ServerClock', () => {
  it('reads as no offset before it has any evidence', () => {
    const clock = new ServerClock(() => 1_000);
    expect(clock.synced).toBe(false);
    expect(clock.serverNow()).toBe(1_000);
  });

  it('attributes half the round trip to the way back', () => {
    let now = 1_000;
    const clock = new ServerClock(() => now);
    now = 1_200;
    clock.sample(50_000, 1_000);

    // Server said 50000 when we received it at 1200 after a 200 ms trip.
    expect(clock.offset).toBe(50_000 + 100 - 1_200);
    expect(clock.roundTripMs).toBe(200);
    expect(clock.serverNow()).toBe(50_100);
  });

  it('converts server timestamps into local time and back', () => {
    const now = 1_000;
    const clock = new ServerClock(() => now);
    clock.sample(50_000, 1_000);

    expect(clock.toLocal(clock.serverNow())).toBe(now);
    expect(clock.untilLocal(clock.serverNow() + 500)).toBe(500);
    expect(clock.untilLocal(clock.serverNow() - 500)).toBe(-500);
  });

  it('moves part of the way toward a later sample instead of jumping', () => {
    const now = 1_000;
    const clock = new ServerClock(() => now);
    clock.sample(1_000, 1_000);
    const first = clock.offset;

    // A single badly delayed reply should not drag the whole schedule with it.
    clock.sample(4_000, 1_000);
    expect(clock.offset).toBeGreaterThan(first);
    expect(clock.offset).toBeLessThan(3_000);
  });

  it('forgets everything on reset', () => {
    const clock = new ServerClock(() => 1_000);
    clock.sample(50_000, 1_000);
    clock.reset();

    expect(clock.synced).toBe(false);
    expect(clock.offset).toBe(0);
    expect(clock.roundTripMs).toBeNull();
  });
});
