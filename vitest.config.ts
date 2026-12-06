import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 90000,
    hookTimeout: 60000,
    fileParallelism: false,
    include: ['tests/**/*.test.ts'],
  },
});
