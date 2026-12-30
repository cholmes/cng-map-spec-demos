import { defineConfig } from 'vite';
import { resolve } from 'node:path';

/**
 * Two builds from one config:
 *   `vite`        — serves the demo in `demo/`
 *   `vite build`  — builds the library to `dist/`
 */
export default defineConfig(({ command }) => ({
  root: command === 'serve' ? resolve(__dirname, 'demo') : __dirname,
  publicDir: false,
  build: {
    lib: {
      entry: resolve(__dirname, 'src/index.ts'),
      name: 'CngMapDeckGL',
      formats: ['es'],
      fileName: () => 'cng-map-deckgl.js'
    },
    rollupOptions: {
      external: [
        /^@deck\.gl\//,
        /^@loaders\.gl\//,
        /^@luma\.gl\//,
        /^@math\.gl\//,
        'maplibre-gl',
        'pmtiles',
        'hyparquet',
        'hyparquet-compressors',
        /^flatgeobuf/
      ]
    },
    sourcemap: true,
    target: 'es2022'
  },
  server: {
    port: 5173,
    open: false
  },
  optimizeDeps: {
    // loaders.gl imports CommonJS `pbf` as a default export, so the dep
    // optimiser has to see both sides of that import or the interop shim is
    // never applied. Excluding @loaders.gl/tiles here breaks MVT decoding.
    include: ['pbf', '@loaders.gl/tiles/mvt/bundled', '@loaders.gl/raster/geotiff/bundled']
  }
}));
