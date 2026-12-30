import { defineConfig } from 'vite';

export default defineConfig({
  // Relative base so the built page works from any subpath (e.g. GitHub Pages).
  base: './',
  server: { port: 5174, strictPort: true },
  preview: { port: 5174, strictPort: true },
  build: { target: 'es2022' },
});
