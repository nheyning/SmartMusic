/**
 * Estimate of the server's clock, so a bar stamped in server time can be
 * scheduled locally.
 *
 * One round trip per connection, corrected for half the measured latency. That
 * is a crude estimate by NTP standards and it assumes the trip is symmetric,
 * which on a venue's wifi it is not. It is enough because nothing here depends
 * on absolute agreement: audio is scheduled against the local audio clock with
 * a lookahead, and haptics only need to land on the right beat, not the right
 * millisecond. The offset is smoothed across reconnects so a single bad sample
 * cannot jerk the schedule.
 */
export class ServerClock {
  private offsetMs = 0;
  private samples = 0;
  private lastRoundTripMs: number | null = null;

  constructor(private readonly now: () => number = () => Date.now()) {}

  /**
   * Folds in one measurement.
   *
   * @param serverTime the server's clock as reported in its welcome
   * @param sentAt local time the request that triggered it went out
   */
  sample(serverTime: number, sentAt: number): void {
    const receivedAt = this.now();
    const roundTrip = Math.max(0, receivedAt - sentAt);
    this.lastRoundTripMs = roundTrip;
    const estimate = serverTime + roundTrip / 2 - receivedAt;

    // First sample is taken as-is; later ones move the estimate a third of the
    // way, which settles quickly without chasing jitter.
    this.offsetMs = this.samples === 0 ? estimate : this.offsetMs + (estimate - this.offsetMs) / 3;
    this.samples += 1;
  }

  /** Current best guess at the server's clock. */
  serverNow(): number {
    return this.now() + this.offsetMs;
  }

  /** Converts a server timestamp into local time. */
  toLocal(serverTime: number): number {
    return serverTime - this.offsetMs;
  }

  /** Milliseconds from now until a server timestamp; negative if it has passed. */
  untilLocal(serverTime: number): number {
    return this.toLocal(serverTime) - this.now();
  }

  get offset(): number {
    return this.offsetMs;
  }

  get roundTripMs(): number | null {
    return this.lastRoundTripMs;
  }

  get synced(): boolean {
    return this.samples > 0;
  }

  reset(): void {
    this.offsetMs = 0;
    this.samples = 0;
    this.lastRoundTripMs = null;
  }
}
