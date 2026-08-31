import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    // Tests run against sources rather than build output, so a stale dist can
    // never make a failing change look green.
    alias: {
      '@smartmusic/core': src('./packages/core/src/index.ts'),
      '@smartmusic/client': src('./packages/client/src/index.ts'),
      '@smartmusic/server': src('./apps/server/src/index.ts'),
    },
  },
  test: {
    include: ['packages/**/*.test.ts', 'apps/**/*.test.ts'],
    environment: 'node',
  },
});
