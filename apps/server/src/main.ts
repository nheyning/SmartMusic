import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { MockGenerativeEngine } from '@smartmusic/core';
import { loadConfig } from './config.js';
import { EngineRegistry } from './engines.js';
import { createLogger } from './log.js';
import { ReplicateGenerativeEngine } from './replicate.js';
import { SmartMusicServer } from './server.js';
import type { StaticMount } from './static.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const appsDir = resolve(here, '../..');

function clientMounts(): StaticMount[] {
  const candidates: StaticMount[] = [
    { urlPrefix: '/watch', dir: resolve(appsDir, 'watch/dist'), spa: true },
    { urlPrefix: '/', dir: resolve(appsDir, 'console/dist'), spa: true },
  ];
  return candidates.filter((mount) => existsSync(mount.dir));
}

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger(config.logLevel, { app: 'smartmusic-server' });

  const registry = new EngineRegistry();
  registry.register(new MockGenerativeEngine({ latencyMs: 4_000 }));
  const replicate = new ReplicateGenerativeEngine({
    token: config.replicate.token,
    model: config.replicate.model,
    version: config.replicate.version,
    pollIntervalMs: config.replicate.pollIntervalMs,
    timeoutMs: config.replicate.timeoutMs,
  });
  registry.register(replicate);

  if (config.generativeEngineId && !registry.select(config.generativeEngineId)) {
    log.warn('requested generative engine is unavailable, running parametric only', {
      engine: config.generativeEngineId,
      available: registry
        .list()
        .filter((e) => e.available)
        .map((e) => e.id),
    });
  }
  if (!config.replicate.token) {
    log.info('REPLICATE_API_TOKEN is not set: generative stems limited to the mock engine');
  }

  const mounts = clientMounts();
  if (mounts.length === 0) {
    log.info('no client bundles found; run `pnpm build` to serve the console and watch apps');
  }

  const server = new SmartMusicServer({ config, logger: log, registry, mounts });
  await server.listen();

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('shutting down', { signal });
    void server.close().then(() => process.exit(0));
    // Do not let a stuck socket hold the venue's laptop hostage.
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
