import { defineConfig } from 'vitest/config';

// Skip `docker compose up` when the stack is already running.
const globalSetup: string[] = [];
try {
  await fetch('http://127.0.0.1:2291/api/server/ping');
} catch {
  globalSetup.push('src/fedimmich/setup.ts');
}

export default defineConfig({
  test: {
    name: 'e2e:fedimmich',
    include: ['src/specs/fedimmich/**/*.e2e-spec.ts'],
    globalSetup,
    testTimeout: 15_000,
    pool: 'threads',
    maxWorkers: 1,
    isolate: false,
  },
  resolve: {
    tsconfigPaths: true,
  },
});
