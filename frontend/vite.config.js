import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:5000',
      '/documents': 'http://localhost:5000',
      // '/api': 'https://dcexisting.tinfotech.com',
      // '/documents': 'https://dcexisting.tinfotech.com',
    },
  },
});