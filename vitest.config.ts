import { defineConfig } from "vitest/config";

/**
 * Suites that boot PGlite (PostgreSQL compiled to WebAssembly). Each instance
 * takes a few hundred megabytes and several seconds of CPU to start, so with
 * one worker per core they starve each other, and the jsdom suites beside
 * them, until tests time out (seen at 8 and 16 CPUs with 5 GB of memory).
 * They run after the other in-process tests, two files at a time, with a
 * timeout sized for a slow PGlite start rather than for unit tests.
 */
const DB_SUITES = [
  "apps/api/src/handover.test.ts",
  "apps/api/src/host.test.ts",
  "apps/api/src/idle.test.ts",
  "apps/api/src/log/log.test.ts",
  "apps/api/src/log/retention.test.ts",
  "apps/api/src/replay.test.ts",
];

/**
 * Suites that spawn the built server as real processes against PostgreSQL and
 * assert on wall-clock bounds (exit within seconds, takeover within one poll).
 * Run in parallel with everything else, they compete for the CPU and miss
 * those bounds on a loaded machine, so they run on their own, one file at a
 * time, after the in-process tests.
 */
const PROCESS_SUITES = [
  "apps/api/src/shutdown.test.ts",
  "apps/api/src/deploy.test.ts",
  "apps/api/src/startup.test.ts",
  "apps/api/src/rollover.test.ts",
  "apps/api/src/persistence.test.ts",
];

export default defineConfig({
  // Web components use the automatic JSX runtime, like the Vite build.
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    // Some suites do real work, such as replaying whole sessions. Under
    // coverage instrumentation on a shared CI runner they take several
    // seconds, close to the 5 s default.
    testTimeout: 20_000,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.{ts,tsx}"],
          exclude: ["**/node_modules/**", ...DB_SUITES, ...PROCESS_SUITES],
        },
      },
      {
        extends: true,
        test: {
          name: "db",
          include: DB_SUITES,
          maxWorkers: 2,
          testTimeout: 60_000,
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: "process",
          include: PROCESS_SUITES,
          fileParallelism: false,
          sequence: { groupOrder: 2 },
        },
      },
    ],
    coverage: {
      provider: "v8",
      // TypeScript modules; React components are covered end to end by Playwright.
      include: ["packages/*/src/**/*.ts", "apps/*/src/**/*.ts"],
      exclude: ["**/*.test.ts", "**/index.ts", "apps/api/src/test/**"],
      reporter: ["text-summary", "json-summary", "html", "lcov"],
    },
  },
});
