import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // Harper loads its own dictionary file and worker; pre-bundling breaks that in dev.
  optimizeDeps: {
    exclude: ['harper.js'],
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: undefined,
      },
    },
  },
  // Ensure service worker is copied to dist
  publicDir: 'public',
})
