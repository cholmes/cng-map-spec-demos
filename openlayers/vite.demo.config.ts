import { defineConfig } from 'vite';
import { resolve } from 'node:path';

/**
 * A static build of the demo page, for serving from a plain web server.
 * Relative base so it works from any subpath (e.g. GitHub Pages).
 */
export default defineConfig({
  root: resolve(__dirname, 'demo'),
  base: './',
  build: {
    outDir: resolve(__dirname, 'dist-demo'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: true,
  },
});
