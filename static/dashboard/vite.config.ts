import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// base './' keeps asset URLs relative so Forge Custom UI can serve the build from any path.
export default defineConfig({
  base: './',
  plugins: [react()],
  server: { fs: { allow: ['../..'] } },
  build: { outDir: 'dist', sourcemap: false },
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.tsx'],
    env: { VITE_MOCK_MODE: 'true' },
    setupFiles: ['tests/setup.ts'],
  },
});
