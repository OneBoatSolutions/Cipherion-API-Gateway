import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    setupFiles: ['./test/setup-e2e.ts'],
    // Every file runs in parallel against the shared dev databases, Redis and
    // the KMS, so a test that takes about 2.5 s alone can pass Vitest's
    // defaults (5 s a test, 10 s a hook) when the machine is busy. A hook that
    // times out also leaves its setup running while the cleanup starts, which
    // then fails on rows written after it. A real hang still fails, later.
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
