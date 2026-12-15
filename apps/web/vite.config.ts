import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // The admin API; the sync port (3001) is for devices only.
    proxy: { '/api': 'http://localhost:3000' },
  },
});
