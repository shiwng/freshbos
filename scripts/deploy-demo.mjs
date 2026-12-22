#!/usr/bin/env node
/**
 * Deploys the public demo (docs/demo.md): builds with FRESHBOS_DEMO=1, checks that what was built is
 * the `freshbos-demo` Worker with its own bucket, then uploads exactly that build. A build that came
 * out as anything else (a real install's Worker) is never uploaded.
 *
 *   pnpm run deploy:demo --secrets-file ../demo-secrets.json
 *   pnpm run deploy:demo --dry-run
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** What is wrong with a built Worker's config for the demo, or null. */
export function demoBuildProblem(config) {
  const env = config?.env ?? {};
  if (config?.name !== "freshbos-demo") return `the Worker is named "${config?.name}"`;
  if (env.FILES?.name !== "freshbos-demo-files") return `its bucket is "${env.FILES?.name}"`;
  if (env.DEMO_MODE?.value !== "1") return "DEMO_MODE isn't on";
  if (env.ENVIRONMENT?.value !== "production") return "it is a development build";
  if (env.EMAIL || env.AI) return "it has an email or AI binding";
  return null;
}

function cf(args, env) {
  const run = spawnSync("pnpm", ["exec", "cf", ...args], {
    stdio: "inherit",
    env,
    shell: process.platform === "win32",
  });
  if (run.status !== 0) process.exit(run.status ?? 1);
}

if (process.argv[1] === import.meta.filename) {
  const env = { ...process.env, FRESHBOS_DEMO: "1" };
  cf(["build"], env);
  const built = new URL(
    "../.cloudflare/output/v1/workers/default/worker.config.json",
    import.meta.url,
  );
  const problem = demoBuildProblem(JSON.parse(readFileSync(built, "utf-8")));
  if (problem) {
    console.error(`✗ Not deployed: this isn't the demo build (${problem}).`);
    process.exit(1);
  }
  console.log('✓ Built the "freshbos-demo" Worker with the "freshbos-demo-files" bucket');
  cf(
    [
      "deploy",
      "--prebuilt",
      "--durable-objects-code-update-mode",
      "immediate",
      ...process.argv.slice(2),
    ],
    env,
  );
}
