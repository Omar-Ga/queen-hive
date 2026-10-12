import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  plugins: [react()],
  root: import.meta.dirname,
  build: {
    outDir: resolve(import.meta.dirname, '../dist'),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
  },
});
