import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Room } from './room.js';

export interface ApiContext {
  room: Room;
  startedAt: number;
  now: () => number;
  version: string;
}

export type ApiHandler = (req: IncomingMessage, res: ServerResponse) => boolean;

/**
 * A small read-only HTTP surface. Anything that changes the show goes over the
 * WebSocket protocol instead, so there is exactly one ordered path into the
 * session and no way for an HTTP request to race a tick.
 */
export function createApiHandler(context: ApiContext): ApiHandler {
  return (req, res) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;

    switch (pathname) {
      case '/healthz':
        json(res, 200, { ok: true, uptimeMs: context.now() - context.startedAt });
        return true;
      case '/api/session':
        json(res, 200, {
          version: context.version,
          uptimeMs: context.now() - context.startedAt,
          stats: context.room.stats(),
          directive: context.room.directive,
        });
        return true;
      case '/api/state': {
        const state = context.room.stateMessage(context.now());
        if (!state) {
          json(res, 503, { error: 'the session has not ticked yet' });
          return true;
        }
        json(res, 200, state);
        return true;
      }
      default:
        return false;
    }
  };
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export function notFound(res: ServerResponse): void {
  json(res, 404, { error: 'not found' });
}
