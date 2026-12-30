import { defineConfig } from 'vite';
import { resolve } from 'node:path';

/** A static build of the demo page, for serving from a plain web server. */
export default defineConfig({
  root: resolve(__dirname, 'demo'),
  base: './',
  // The GeoTIFF decoder worker uses top-level await and dynamic import,
  // which Vite's default `iife` worker format cannot bundle.
  worker: { format: 'es' },
  build: {
    outDir: resolve(__dirname, 'dist-demo'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: true
  }
});
