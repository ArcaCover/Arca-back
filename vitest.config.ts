import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Resolve workspace source without requiring a build first.
    conditions: ['development', 'import', 'node', 'default'],
  },
  test: {
    include: ['packages/*/tests/**/*.test.ts', 'apps/*/tests/**/*.test.ts', 'infra/*/lib/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
    // The database suites apply every migration before their first test, which a loaded machine takes longer than the default 10 s to do.
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['packages/scoring/src/**', 'apps/api/src/**'],
      reporter: ['text', 'html'],
    },
  },
});
