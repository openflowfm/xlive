import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The page (ui/) builds to dist/: GitHub Pages serves it, and Tauri bundles it.
// Relative base so it works at openflowfm.github.io/xlive/ and inside the app alike.
export default defineConfig({
  root: 'ui',
  base: './',
  plugins: [react()],
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2022' },
  worker: { format: 'es' },
  server: { host: '127.0.0.1', port: 8791 },
});
