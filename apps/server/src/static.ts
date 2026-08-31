import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, relative, resolve, sep } from 'node:path';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.map': 'application/json; charset=utf-8',
};

export interface StaticMount {
  /** URL prefix, e.g. "/" or "/watch". */
  urlPrefix: string;
  dir: string;
  /** Serve index.html for unknown paths, for client-side routed apps. */
  spa: boolean;
}

export type StaticHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

/**
 * Minimal static file serving so one process can hand out the console and the
 * watch PWA on the same origin as the WebSocket. Fewer moving parts at the
 * venue is worth more than a feature-complete file server.
 */
export function createStaticHandler(mounts: StaticMount[]): StaticHandler {
  const resolved = mounts.map((mount) => ({
    ...mount,
    dir: resolve(mount.dir),
    urlPrefix: mount.urlPrefix.endsWith('/') ? mount.urlPrefix.slice(0, -1) : mount.urlPrefix,
  }));
  // Longest prefix first, so "/watch" wins over "/" for /watch/index.html.
  resolved.sort((a, b) => b.urlPrefix.length - a.urlPrefix.length);

  return async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const pathname = decodePath(req.url ?? '/');
    if (pathname === null) return false;

    for (const mount of resolved) {
      if (mount.urlPrefix !== '' && !isUnder(pathname, mount.urlPrefix)) continue;
      const rest =
        mount.urlPrefix === '' ? pathname : pathname.slice(mount.urlPrefix.length) || '/';
      const file = await locate(mount.dir, rest, mount.spa);
      if (!file) continue;
      await sendFile(req, res, file);
      return true;
    }
    return false;
  };
}

function decodePath(url: string): string | null {
  const withoutQuery = url.split('?')[0] ?? '/';
  try {
    const decoded = decodeURIComponent(withoutQuery);
    return decoded.includes('\0') ? null : decoded;
  } catch {
    return null;
  }
}

function isUnder(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

async function locate(dir: string, rest: string, spa: boolean): Promise<string | null> {
  const candidate = safeJoin(dir, rest);
  if (candidate) {
    const found = await statFile(candidate);
    if (found === 'file') return candidate;
    if (found === 'dir') {
      const index = safeJoin(candidate, 'index.html');
      if (index && (await statFile(index)) === 'file') return index;
    }
  }
  if (!spa) return null;
  const fallback = join(dir, 'index.html');
  return (await statFile(fallback)) === 'file' ? fallback : null;
}

/** Joins and refuses anything that escapes the mount directory. */
function safeJoin(dir: string, rest: string): string | null {
  const target = resolve(join(dir, normalize(rest)));
  const rel = relative(dir, target);
  if (rel === '') return target;
  if (rel.startsWith('..') || rel.startsWith(`${sep}`)) return null;
  return target;
}

async function statFile(path: string): Promise<'file' | 'dir' | null> {
  try {
    const info = await stat(path);
    return info.isDirectory() ? 'dir' : info.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

async function sendFile(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const info = await stat(path);
  const type = CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';
  const immutable = /-[a-f0-9]{8,}\.[a-z0-9]+$/i.test(path);

  res.writeHead(200, {
    'content-type': type,
    'content-length': info.size,
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  await new Promise<void>((done) => {
    const stream = createReadStream(path);
    stream.on('error', () => {
      res.destroy();
      done();
    });
    stream.on('close', () => done());
    stream.pipe(res);
  });
}
