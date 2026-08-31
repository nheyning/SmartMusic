import type { ClientMessage, ServerMessage } from '@smartmusic/core';
import { ServerClock } from './clock.js';

export type ConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'open'
  | 'reconnecting'
  | 'closed'
  /** The server refused us for a reason retrying will not fix. */
  | 'refused';

/** The slice of WebSocket this needs, so a test can supply a double. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
  /** Fraction of the delay that is randomised, 0..1. */
  jitter: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 500, maxMs: 15_000, jitter: 0.3 };

export interface ConnectionOptions {
  url: string;
  /**
   * Built fresh on every connect, not stored: a watch's consent may have
   * changed while it was offline, and the reconnect must carry the new answer.
   */
  hello: () => ClientMessage;
  onMessage?: (message: ServerMessage) => void;
  onStatus?: (status: ConnectionStatus, detail: string | null) => void;
  socketFactory?: (url: string) => SocketLike;
  backoff?: Partial<BackoffOptions>;
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * A protocol connection that keeps itself up.
 *
 * Reconnects with exponential backoff, re-introduces itself on every connect,
 * and drops outbound messages while the socket is down rather than queueing
 * them. That last choice matters: a queued biometric sample delivered thirty
 * seconds late is worse than no sample, because the room it describes is gone.
 */
export class SmartMusicConnection {
  readonly clock: ServerClock;

  private readonly options: ConnectionOptions;
  private readonly backoff: BackoffOptions;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private socket: SocketLike | null = null;
  private status: ConnectionStatus = 'idle';
  private attempts = 0;
  private wanted = false;
  private helloSentAt = 0;
  private retryHandle: unknown = null;
  private droppedSends = 0;

  constructor(options: ConnectionOptions) {
    this.options = options;
    this.backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as never));
    this.clock = new ServerClock(this.now);
  }

  get currentStatus(): ConnectionStatus {
    return this.status;
  }

  get isOpen(): boolean {
    return this.status === 'open';
  }

  get dropped(): number {
    return this.droppedSends;
  }

  /** Number of failed attempts since the last successful connection. */
  get retries(): number {
    return this.attempts;
  }

  connect(): void {
    this.wanted = true;
    if (this.socket) return;
    this.open();
  }

  /** Stops, and stays stopped until `connect` is called again. */
  close(reason = 'client closing'): void {
    this.wanted = false;
    this.cancelRetry();
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, reason);
    this.setStatus('closed', reason);
  }

  /** Returns false when the message could not be sent and was dropped. */
  send(message: ClientMessage): boolean {
    if (!this.socket || this.status !== 'open') {
      this.droppedSends += 1;
      return false;
    }
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch {
      this.droppedSends += 1;
      return false;
    }
  }

  private open(): void {
    this.setStatus(this.attempts === 0 ? 'connecting' : 'reconnecting', null);
    const factory = this.options.socketFactory ?? defaultSocketFactory;

    let socket: SocketLike;
    try {
      socket = factory(this.options.url);
    } catch (error) {
      this.scheduleRetry(String(error));
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.attempts = 0;
      this.setStatus('open', null);
      this.helloSentAt = this.now();
      try {
        socket.send(JSON.stringify(this.options.hello()));
      } catch {
        this.droppedSends += 1;
      }
    };

    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      if (typeof event.data !== 'string') return;
      let message: ServerMessage;
      try {
        message = JSON.parse(event.data) as ServerMessage;
      } catch {
        return;
      }
      if (message.type === 'server/welcome') {
        this.clock.sample(message.serverTime, this.helloSentAt);
      }
      if (message.type === 'server/error' && message.fatal) {
        // Protocol mismatch, refused consent, a full room: reconnecting in a
        // loop would only hammer a server that has already said no.
        this.wanted = false;
        this.setStatus('refused', message.message);
      }
      this.options.onMessage?.(message);
    };

    socket.onerror = () => {
      // A browser deliberately gives no detail here; the close event follows.
    };

    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (!this.wanted) {
        if (this.status !== 'refused') this.setStatus('closed', event.reason ?? null);
        return;
      }
      this.scheduleRetry(event.reason || `closed with ${event.code ?? 'no code'}`);
    };
  }

  private scheduleRetry(detail: string): void {
    this.socket = null;
    if (!this.wanted) return;
    this.attempts += 1;
    this.setStatus('reconnecting', detail);

    const raw = Math.min(this.backoff.maxMs, this.backoff.baseMs * 2 ** (this.attempts - 1));
    // Jitter so a venue's worth of watches coming back from one dead access
    // point do not all reconnect on the same millisecond.
    const spread = raw * this.backoff.jitter;
    const delay = Math.max(0, raw - spread / 2 + this.random() * spread);
    this.retryHandle = this.setTimer(() => {
      this.retryHandle = null;
      if (this.wanted) this.open();
    }, delay);
  }

  private cancelRetry(): void {
    if (this.retryHandle === null) return;
    this.clearTimer(this.retryHandle);
    this.retryHandle = null;
  }

  private setStatus(status: ConnectionStatus, detail: string | null): void {
    if (this.status === status && detail === null) return;
    this.status = status;
    this.options.onStatus?.(status, detail);
  }
}

function defaultSocketFactory(url: string): SocketLike {
  if (typeof WebSocket === 'undefined') {
    throw new Error('no WebSocket implementation available');
  }
  return new WebSocket(url) as unknown as SocketLike;
}
