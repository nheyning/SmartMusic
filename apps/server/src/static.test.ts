import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStaticHandler } from './static.js';
import { notFound } from './http.js';

let server: Server;
let base: string;
let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'smartmusic-static-'));
  await mkdir(join(root, 'console/assets'), { recursive: true });
  await mkdir(join(root, 'watch'), { recursive: true });
  await writeFile(join(root, 'console/index.html'), '<!doctype html>console');
  await writeFile(join(root, 'console/assets/app-deadbeef12.js'), 'export const a = 1;');
  await writeFile(join(root, 'watch/index.html'), '<!doctype html>watch');
  await writeFile(join(root, 'secret.txt'), 'not for the web');

  const handler = createStaticHandler([
    { urlPrefix: '/watch', dir: join(root, 'watch'), spa: true },
    { urlPrefix: '/', dir: join(root, 'console'), spa: true },
  ]);

  server = createServer((req, res) => {
    void handler(req, res).then((served) => {
      if (!served) notFound(res);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

describe('static handler', () => {
  it('serves the console index at the root', async () => {
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(await response.text()).toContain('console');
  });

  it('routes a longer prefix to its own mount', async () => {
    expect(await (await fetch(`${base}/watch`)).text()).toContain('watch');
    expect(await (await fetch(`${base}/watch/`)).text()).toContain('watch');
  });

  it('serves assets with the right type and caches fingerprinted files hard', async () => {
    const response = await fetch(`${base}/assets/app-deadbeef12.js`);
    expect(response.headers.get('content-type')).toContain('javascript');
    expect(response.headers.get('cache-control')).toContain('immutable');
  });

  it('never caches index.html, so a redeploy is picked up', async () => {
    const response = await fetch(`${base}/index.html`);
    expect(response.headers.get('cache-control')).toBe('no-cache');
  });

  it('falls back to index.html for client-side routes', async () => {
    const response = await fetch(`${base}/booth/settings`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('console');
  });

  it('refuses to escape the mount directory', async () => {
    for (const attempt of [
      '/../secret.txt',
      '/..%2fsecret.txt',
      '/assets/../../secret.txt',
      '/%2e%2e/secret.txt',
    ]) {
      const response = await fetch(`${base}${attempt}`);
      const body = await response.text();
      expect(body).not.toContain('not for the web');
    }
  });

  it('answers HEAD without a body', async () => {
    const response = await fetch(`${base}/index.html`, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  });

  it('leaves non-GET requests to someone else', async () => {
    const response = await fetch(`${base}/index.html`, { method: 'POST' });
    expect(response.status).toBe(404);
  });
});
