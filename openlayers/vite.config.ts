import { defineConfig } from 'vite';

const external = (id: string): boolean =>
  id === 'ol' ||
  id.startsWith('ol/') ||
  ['ol-mapbox-style', 'ol-pmtiles', 'pmtiles', 'flatgeobuf', 'flatgeobuf/ol', 'geotiff', 'hyparquet', 'hyparquet-compressors'].includes(id);

export default defineConfig(({ command }) => {
  if (command === 'serve') {
    // `npm run dev` / `npm run preview`: serve the demo page, importing the
    // library straight from `src/` (no separate build step needed to try it).
    return {
      root: 'demo',
      server: { port: 5183 },
    };
  }

  // `npm run build`: build the publishable library from `src/index.ts`.
  return {
    build: {
      lib: {
        entry: 'src/index.ts',
        name: 'cngMapOl',
        fileName: 'index',
        formats: ['es'],
      },
      rollupOptions: { external },
      outDir: 'dist',
    },
  };
});
