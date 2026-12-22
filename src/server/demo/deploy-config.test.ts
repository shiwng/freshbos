/** The demo deploy is another Worker with another bucket; a normal deploy is as it always was. */
import { afterEach, expect, it, vi } from "vite-plus/test";
import { demoBuildProblem } from "../../../scripts/deploy-demo.mjs";

vi.mock("../../server", () => ({}));

type Built = { worker: { name: string; env: Record<string, any> } };

async function config(demo: boolean): Promise<Built["worker"]> {
  vi.resetModules();
  vi.stubEnv("FRESHBOS_DEMO", demo ? "1" : "");
  const { default: define } = await import("../../../cloudflare.config");
  const build = define as unknown as (ctx: { mode: string }) => Built | Promise<Built>;
  return (await build({ mode: "production" })).worker;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

it("a normal deploy names the freshbos Worker, its bucket and bindings, and nothing of the demo", async () => {
  const { name, env } = await config(false);
  expect(name).toBe("freshbos");
  expect(JSON.stringify(env.FILES)).toContain("freshbos-receipts");
  expect(Object.keys(env)).toEqual(expect.arrayContaining(["EMAIL", "AI"]));
  expect(Object.keys(env).filter((k) => /DEMO|TURNSTILE/.test(k))).toEqual([]);
});

it("the demo deploy can't touch it", async () => {
  const { name, env } = await config(true);
  expect(name).toBe("freshbos-demo");
  expect(JSON.stringify(env.FILES)).toContain("freshbos-demo-files");
  expect(env.DEMO_MODE).toBeDefined();
  expect(env.EMAIL ?? env.AI).toBeUndefined();
});

it("the deploy script refuses to upload any other build", () => {
  const demo = {
    name: "freshbos-demo",
    env: {
      FILES: { name: "freshbos-demo-files" },
      DEMO_MODE: { value: "1" },
      ENVIRONMENT: { value: "production" },
    },
  };
  expect(demoBuildProblem(demo)).toBeNull();
  expect(demoBuildProblem({ ...demo, name: "freshbos" })).toMatch(/named "freshbos"/);
  const env = demo.env;
  for (const wrong of [
    { FILES: { name: "freshbos-receipts" } },
    { DEMO_MODE: undefined },
    { ENVIRONMENT: { value: "development" } },
    { EMAIL: {} },
  ])
    expect(demoBuildProblem({ ...demo, env: { ...env, ...wrong } })).not.toBeNull();
});
