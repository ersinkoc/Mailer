import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.{test,spec}.ts', 'tests/**/*.{test,spec}.ts'],
    testTimeout: 10_000,
    // jest ran the suite with maxWorkers: 1; the fake SMTP servers use ephemeral ports,
    // but keep files sequential so timing-sensitive socket tests behave the same.
    fileParallelism: false,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts', 'src/**/*.interface.ts', 'src/**/index.ts'],
      reporter: ['text', 'lcov', 'html'],
      // Same thresholds as the jest config.
      thresholds: {
        branches: 90,
        functions: 97,
        lines: 97,
        statements: 97,
      },
    },
  },
});
