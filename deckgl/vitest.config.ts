import { defineConfig } from 'vitest/config';

/**
 * Separate from vite.config.ts on purpose: that config switches its `root` to
 * `demo/` in serve mode, and Vitest runs in serve mode, which would leave it
 * looking for tests inside the demo folder.
 */
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node'
  }
});
