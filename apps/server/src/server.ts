import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { Room, type RoomLimits, type Transport } from './room.js';
import { TickLoop } from './clock.js';
import { createApiHandler, notFound } from './http.js';
import { createStaticHandler, type StaticMount } from './static.js';
import { silentLogger, type Logger } from './log.js';
import type { EngineRegistry } from './engines.js';
import type { ServerConfig } from './config.js';

export const WS_PATH = '/ws';
const VERSION = '0.1.0';
/** Silent socket for longer than this is a socket that is gone. */
const HEARTBEAT_MS = 15_000;

export interface SmartMusicServerOptions {
  config: ServerConfig;
  logger?: Logger;
  registry?: EngineRegistry;
  mounts?: StaticMount[];
  now?: () => number;
  /** Leave the tick loop stopped so a test can drive `room.tick` by hand. */
  autoStart?: boolean;
}

let connectionCounter = 0;

class WebSocketTransport implements Transport {
  readonly id: string;

  constructor(private readonly socket: WebSocket) {
    connectionCounter += 1;
    this.id = `c${connectionCounter}`;
  }

  send(data: string): void {
    if (this.socket.readyState !== this.socket.OPEN) return;
    this.socket.send(data);
  }

  close(code: number, reason: string): void {
    try {
      this.socket.close(code, reason);
    } catch {
      this.socket.terminate();
    }
  }

  get bufferedBytes(): number {
    return this.socket.bufferedAmount;
  }
}

/**
 * Wires the room to the outside world: WebSocket for the realtime protocol,
 * HTTP for health, introspection and the client bundles.
 */
export class SmartMusicServer {
  readonly room: Room;
  readonly config: ServerConfig;

  private readonly log: Logger;
  private readonly now: () => number;
  private readonly http: Server;
  private readonly wss: WebSocketServer;
  private readonly loop: TickLoop;
  private readonly alive = new WeakSet<WebSocket>();
  private heartbeat: NodeJS.Timeout | null = null;
  private readonly startedAt: number;
  private closed = false;

  constructor(options: SmartMusicServerOptions) {
    this.config = options.config;
    this.log = options.logger ?? silentLogger;
    this.now = options.now ?? (() => Date.now());
    this.startedAt = this.now();

    const limits: Partial<RoomLimits> = {
      maxWatches: this.config.maxWatches,
      maxConsoles: this.config.maxConsoles,
      maxMessageBytes: this.config.maxMessageBytes,
      minSampleIntervalMs: this.config.minSampleIntervalMs,
      slowClientBufferBytes: this.config.slowClientBufferBytes,
      stateEveryTicks: this.config.stateEveryTicks,
      sampleIntervalMs: this.config.sampleIntervalMs,
    };

    this.room = new Room({
      session: this.config.session,
      limits,
      logger: this.log.child({ room: this.config.session.sessionId }),
      ...(options.registry ? { registry: options.registry } : {}),
      pseudonymSalt: this.config.pseudonymSalt,
    });

    const api = createApiHandler({
      room: this.room,
      startedAt: this.startedAt,
      now: this.now,
      version: VERSION,
    });
    const mounts = options.mounts ?? this.config.staticDirs.map(defaultMount);
    const statics = createStaticHandler(mounts);

    this.http = createServer((req, res) => {
      if (api(req, res)) return;
      void statics(req, res)
        .then((served) => {
          if (!served) notFound(res);
        })
        .catch((error: unknown) => {
          this.log.warn('static handler failed', { error: String(error) });
          if (!res.headersSent) notFound(res);
        });
    });

    this.wss = new WebSocketServer({
      server: this.http,
      path: WS_PATH,
      maxPayload: this.config.maxMessageBytes,
    });
    this.wss.on('connection', (socket) => this.onConnection(socket));

    this.loop = new TickLoop({
      intervalMs: this.config.session.tickMs,
      onTick: (nowMs) => this.room.tick(nowMs),
      now: this.now,
      logger: this.log,
    });
    if (options.autoStart !== false) this.loop.start();
  }

  private onConnection(socket: WebSocket): void {
    const transport = new WebSocketTransport(socket);
    this.room.attach(transport, this.now());
    this.alive.add(socket);

    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        socket.close(1003, 'text frames only');
        return;
      }
      const raw = data.toString();
      this.room.message(transport.id, raw, this.now(), Buffer.byteLength(raw));
    });
    socket.on('pong', () => this.alive.add(socket));
    socket.on('close', () => this.room.detach(transport.id));
    socket.on('error', (error) => {
      this.log.debug('socket error', { client: transport.id, error: String(error) });
      this.room.detach(transport.id);
    });
  }

  /**
   * Drops sockets that have stopped answering. Watches roam between access
   * points and often vanish without a close frame; without this the room would
   * slowly fill with ghosts that still count towards the crowd size.
   */
  private sweep(): void {
    for (const socket of this.wss.clients) {
      if (!this.alive.has(socket)) {
        socket.terminate();
        continue;
      }
      this.alive.delete(socket);
      try {
        socket.ping();
      } catch {
        socket.terminate();
      }
    }
  }

  async listen(): Promise<{ host: string; port: number }> {
    await new Promise<void>((done, fail) => {
      this.http.once('error', fail);
      this.http.listen(this.config.port, this.config.host, () => {
        this.http.removeListener('error', fail);
        done();
      });
    });
    this.heartbeat = setInterval(() => this.sweep(), HEARTBEAT_MS);
    this.heartbeat.unref?.();

    const address = this.http.address() as AddressInfo;
    this.log.info('listening', {
      url: `http://${this.config.host}:${address.port}`,
      ws: `ws://${this.config.host}:${address.port}${WS_PATH}`,
      session: this.config.session.sessionId,
      tickMs: this.config.session.tickMs,
    });
    return { host: address.address, port: address.port };
  }

  get port(): number {
    const address = this.http.address();
    return address && typeof address === 'object' ? address.port : this.config.port;
  }

  startLoop(): void {
    this.loop.start();
  }

  stopLoop(): void {
    this.loop.stop();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.loop.stop();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.room.closeAll();
    for (const socket of this.wss.clients) socket.terminate();
    await new Promise<void>((done) => this.wss.close(() => done()));
    await new Promise<void>((done) => this.http.close(() => done()));
    this.log.info('closed');
  }
}

function defaultMount(dir: string): StaticMount {
  return { urlPrefix: '/', dir, spa: true };
}
