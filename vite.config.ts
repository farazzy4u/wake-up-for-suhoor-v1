import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

// https://vitejs.dev/config/
export default defineConfig(() => ({
  plugins: [react()],
  // GitHub Pages serves under /wake-up-for-suhoor-v1/, Vercel serves
  // at the domain root. Vercel sets VERCEL=1 in its build environment.
  base: process.env.VERCEL ? '/' : '/wake-up-for-suhoor-v1/',
  optimizeDeps: {
    exclude: ['lucide-react'],
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: true,
    copyPublicDir: true
  },
  server: {
    port: 5173,
    strictPort: true,
    open: true
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@assets': path.resolve(__dirname, './src/assets')
    },
  }
}));
