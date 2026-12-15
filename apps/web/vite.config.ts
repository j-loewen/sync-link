import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // An admin tool, loaded once: one ~500 kB bundle (Mantine + icons) is fine.
  build: { chunkSizeWarningLimit: 1000 },
  server: {
    port: 5173,
    // The admin API; the sync port (3001) is for devices only.
    proxy: { '/api': 'http://localhost:3000' },
  },
});
