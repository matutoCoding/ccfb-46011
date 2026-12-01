import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  server: {
    port: 5180,
    host: '127.0.0.1',
    strictPort: false,
  },
  preview: {
    port: 5180,
    host: '127.0.0.1',
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 2500,
  },
});
