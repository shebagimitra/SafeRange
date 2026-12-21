import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 30000, // guardrails tests spin up ESLint programmatically; cold start can exceed 5s
    exclude: ['static/**', 'node_modules/**'],
  },
});
