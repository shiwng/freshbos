import { defineConfig, devices } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The public demo (docs/demo.md) end to end: the demo build, served by `vp preview` on an empty
 * throwaway database, with Turnstile's always-pass test keys. Needs the network, for Turnstile. Run
 * with `pnpm run e2e:demo`; not at the same time as `pnpm run e2e`, which builds to the same folder.
 */
const port = Number(process.env.E2E_DEMO_PORT ?? 4396);
const baseURL = `http://localhost:${port}`;

export default defineConfig({
  testDir: ".",
  testMatch: /.*\.e2e\.ts/,
  outputDir: "../../test-results/e2e-demo",
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: `pnpm run build && pnpm exec vp preview --port ${port} --strictPort`,
    cwd: "../..",
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: "ignore",
    stderr: "pipe",
    env: {
      FRESHBOS_DEMO: "1",
      FRESHBOS_E2E_DEMO: "1",
      FRESHBOS_PERSIST_DIR: mkdtempSync(join(tmpdir(), "freshbos-e2e-demo-")),
      FRESHBOS_INSPECTOR_PORT: "off",
      DEMO_MAX_PER_IP_PER_DAY: "50",
    },
  },
});
