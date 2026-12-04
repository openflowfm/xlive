import { defineConfig, mergeConfig } from 'vite';
import base from './vite.config';
// Production build with React's profiling renderer, so Profiler/actualDuration work.
export default mergeConfig(base, defineConfig({
  resolve: { alias: [{ find: /^react-dom\/client$/, replacement: 'react-dom/profiling' }] },
  build: { outDir: '../dist-perf', minify: false, sourcemap: true },
}));
