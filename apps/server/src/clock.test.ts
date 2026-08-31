import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TickLoop } from './clock.js';

describe('TickLoop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ticks at the requested interval', () => {
    const ticks: number[] = [];
    const loop = new TickLoop({
      intervalMs: 250,
      onTick: (now) => ticks.push(now),
      now: () => Date.now(),
    });
    loop.start();

    vi.advanceTimersByTime(1_000);
    loop.stop();

    expect(ticks).toHaveLength(4);
    expect(ticks[1]! - ticks[0]!).toBe(250);
  });

  it('stops ticking once stopped', () => {
    let count = 0;
    const loop = new TickLoop({ intervalMs: 100, onTick: () => (count += 1) });
    loop.start();
    vi.advanceTimersByTime(300);
    const atStop = count;
    loop.stop();
    vi.advanceTimersByTime(1_000);

    expect(count).toBe(atStop);
    expect(loop.isRunning).toBe(false);
  });

  it('keeps running when a tick throws', () => {
    let count = 0;
    const loop = new TickLoop({
      intervalMs: 100,
      onTick: () => {
        count += 1;
        if (count === 2) throw new Error('bad tick');
      },
    });
    loop.start();
    vi.advanceTimersByTime(500);
    loop.stop();

    expect(count).toBeGreaterThanOrEqual(4);
  });

  it('does not fire a burst of catch-up ticks after a long stall', () => {
    let clock = 0;
    let count = 0;
    const loop = new TickLoop({ intervalMs: 100, onTick: () => (count += 1), now: () => clock });
    loop.start();

    // The event loop was blocked for a minute: real timers fire once, late.
    clock = 60_000;
    vi.advanceTimersByTime(100);
    expect(count).toBe(1);

    clock = 60_100;
    vi.advanceTimersByTime(100);
    expect(count).toBe(2);
  });

  it('ignores a second start', () => {
    let count = 0;
    const loop = new TickLoop({ intervalMs: 100, onTick: () => (count += 1) });
    loop.start();
    loop.start();
    vi.advanceTimersByTime(300);
    loop.stop();

    expect(count).toBe(3);
  });
});
