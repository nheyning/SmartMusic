import { silentLogger, type Logger } from './log.js';

export interface TickLoopOptions {
  intervalMs: number;
  onTick: (nowMs: number) => void;
  now?: () => number;
  logger?: Logger;
}

/**
 * Drives the room's tick.
 *
 * Uses a self-correcting timeout rather than setInterval: a show that runs for
 * hours would otherwise accumulate drift, and the bar clock inside the session
 * is scheduled against wall time.
 */
export class TickLoop {
  private timer: NodeJS.Timeout | null = null;
  private nextAt = 0;
  private running = false;

  private readonly intervalMs: number;
  private readonly onTick: (nowMs: number) => void;
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(options: TickLoopOptions) {
    this.intervalMs = Math.max(10, options.intervalMs);
    this.onTick = options.onTick;
    this.now = options.now ?? (() => Date.now());
    this.log = options.logger ?? silentLogger;
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.nextAt = this.now() + this.intervalMs;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (!this.running) return;
    const delay = Math.max(0, this.nextAt - this.now());
    this.timer = setTimeout(() => this.fire(), delay);
    this.timer.unref?.();
  }

  private fire(): void {
    if (!this.running) return;
    const now = this.now();
    try {
      this.onTick(now);
    } catch (error) {
      // A thrown tick must not stop the music.
      this.log.error('tick failed', {
        error: error instanceof Error ? error.stack : String(error),
      });
    }
    this.nextAt += this.intervalMs;
    // After a long stall (a suspended laptop, a blocked event loop) catching up
    // tick by tick would be a burst of useless work against stale data.
    if (this.nextAt < now) this.nextAt = now + this.intervalMs;
    this.schedule();
  }
}
