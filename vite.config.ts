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
  // @developmentseed/deck.gl-geotiff decodes tiles in a worker that uses
  // top-level await and dynamic import; Vite's default `iife` worker format
  // cannot bundle either.
  worker: { format: 'es' },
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
        /^@developmentseed\//,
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
    include: [
      'pbf',
      '@loaders.gl/tiles/mvt/bundled',
      '@loaders.gl/raster/geotiff/bundled',
      // `@math.gl/geometry` default-imports the CommonJS `cdt2d`; reached
      // through the excluded deck.gl-geotiff it is served unbundled, and the
      // interop shim never runs ("does not provide an export named default").
      'cdt2d'
    ],
    // The GeoTIFF decoder worker is created with `new Worker(new URL(...,
    // import.meta.url))`. Pre-bundling rewrites that URL to a path inside
    // .vite/deps, where the worker's own relative imports no longer resolve,
    // and every tile fails with "Decoder worker failed to load".
    exclude: ['@developmentseed/geotiff']
  }
}));
