import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('./', import.meta.url)),
  publicDir: false,
  plugins: [react(), tailwindcss()],
  build: {
    manifest: true,
    rolldownOptions: { input: fileURLToPath(new URL('./src/entry.ts', import.meta.url)) },
  },
});
