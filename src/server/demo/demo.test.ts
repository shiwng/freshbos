/** The public demo over HTTP: starting, the limits, isolation, and what's off (docs/demo.md). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { loadRuntimeConfig } from "../runtime/env";
import type { WorkerEnv } from "../runtime/env";
import { DEMO_DEFAULTS, TURNSTILE_TEST_SECRET_KEY } from "./config";
import type { DemoConfig } from "./config";
import { DEMO_MAX_FILE_BYTES, DEMO_MAX_TOTAL_BYTES, reserveDemoUpload } from "./uploads";
import { verifyTurnstile } from "./turnstile";

const DEMO: DemoConfig = {
  ttlMs: 4 * 3_600_000,
  maxActive: 3,
  maxPerIpPerDay: 2,
  turnstile: { siteKey: "site-key", secretKey: "secret-key" },
};

let open: Array<{ close(): void }> = [];
const siteverify = vi.fn(async (_url: string, init: RequestInit) => {
  const token = (init.body as URLSearchParams).get("response");
  return Response.json({ success: token === "solved" });
});

beforeEach(() => {
  vi.stubGlobal("fetch", siteverify);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  siteverify.mockClear();
  for (const app of open) app.close();
  open = [];
});

function demoApp(overrides: Partial<DemoConfig> = {}) {
  const app = createTestApp({ demo: { ...DEMO, ...overrides } });
  open.push(app);
  return app;
}

type App = ReturnType<typeof createTestApp>;

async function start(app: App, ip = "203.0.113.1", token = "solved") {
  app.setCookie("");
  const res = await app.request("POST", "/api/demo/start", { token }, { "CF-Connecting-IP": ip });
  return { ...res, cookie: app.getCookie(), id: res.json.businessId as string };
}

describe("starting a demo", () => {
  it("makes a filled business and signs the visitor in to it", async () => {
    const app = demoApp();
    const demo = await start(app);
    expect(demo.status).toBe(201);
    const session = await app.request("GET", "/api/auth/session");
    expect(session.json).toMatchObject({
      authenticated: true,
      demo: { expiresAt: expect.any(Number) },
    });
    expect(session.json.user.email).toMatch(/^demo-[0-9a-f]+@example\.com$/);
    const invoices = await app.request("GET", "/api/resources/invoices");
    expect(invoices.json.data.length).toBeGreaterThan(10);
    const businesses = await app.request("GET", "/api/businesses");
    expect(businesses.json.canCreate).toBe(false);
    expect(businesses.json.data).toHaveLength(1);
  });

  it("asks Cloudflare about the token, and refuses a bad one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = demoApp();
    expect((await start(app, "203.0.113.1", "forged")).status).toBe(403);
    expect((await start(app, "203.0.113.1", "")).status).toBe(403);
    expect(app.directory.service.demoHasRoom(1)).toBe(true);
    const body = siteverify.mock.calls[0]![1].body as URLSearchParams;
    expect(Object.fromEntries(body)).toEqual({
      secret: "secret-key",
      response: "forged",
      remoteip: "203.0.113.1",
    });
  });

  it("is refused without Turnstile keys", async () => {
    const app = demoApp({ turnstile: null });
    expect((await start(app)).status).toBe(503);
    expect(siteverify).not.toHaveBeenCalled();
    expect((await app.request("GET", "/api/demo/status")).json).toMatchObject({
      available: false,
      siteKey: null,
    });
  });

  it("is refused when Turnstile can't be reached", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const down = async () => {
      throw new Error("offline");
    };
    expect(await verifyTurnstile({ secretKey: "s", token: "t", clientIp: "unknown" }, down)).toBe(
      "unavailable",
    );
  });
});

describe("the limits", () => {
  it("lets one address start so many a day, whether or not they still run", async () => {
    const app = demoApp();
    expect((await start(app)).status).toBe(201);
    expect((await app.request("POST", "/api/demo/end", {})).status).toBe(200);
    expect((await start(app)).status).toBe(201);
    const third = await start(app);
    expect(third).toMatchObject({ status: 429, json: { demo: "ip_limit" } });
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await start(app, "203.0.113.2")).status).toBe(201);
  });

  it("is busy when full, until a demo expires", async () => {
    const app = demoApp({ maxActive: 2 });
    await start(app, "203.0.113.1");
    await start(app, "203.0.113.2");
    expect(await start(app, "203.0.113.3")).toMatchObject({ status: 503, json: { demo: "busy" } });
    expect((await app.request("GET", "/api/demo/status")).json.busy).toBe(true);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + DEMO.ttlMs + 1000 });
    expect((await start(app, "203.0.113.3")).status).toBe(201);
  });
});

describe("visitors", () => {
  it("can't reach each other's demo", async () => {
    const app = demoApp();
    const a = await start(app, "203.0.113.1");
    const b = await start(app, "203.0.113.2");
    expect(a.id).not.toBe(b.id);
    app.setCookie(a.cookie);
    const other = { "X-Freshbos-Business": b.id };
    for (const path of ["/api/resources/invoices", "/api/dashboard", "/api/demo/outbox"])
      expect((await app.request("GET", path, undefined, other)).status, path).toBe(403);
    const write = await app.request("POST", "/api/resources/clients", { organization: "X" }, other);
    expect(write.status).toBe(403);
    // Ending "their" demo only ever ends your own.
    app.setCookie(a.cookie);
    await app.request("POST", "/api/demo/end", {}, other);
    app.setCookie(b.cookie);
    expect((await app.request("GET", "/api/resources/invoices")).status).toBe(200);
  });

  it("whose demo ended hear so", async () => {
    const app = demoApp();
    const { id, cookie } = await start(app);
    app.directory.service.endDemo(id);
    app.setCookie(cookie);
    expect((await app.request("GET", "/api/demo/status")).json.ended).toBe(true);
    const res = await app.request("GET", "/api/resources/invoices", undefined, {
      "X-Freshbos-Business": id,
    });
    expect(res).toMatchObject({ status: 410, json: { demo: "ended" } });
  });
});

describe("in a demo", () => {
  it("email goes to the outbox", async () => {
    const app = demoApp();
    await start(app);
    const { json } = await app.request("GET", "/api/resources/invoices");
    const sent = await app.request("POST", "/api/emails/send", {
      entityType: "invoice",
      entitySourceId: json.data[0].sourceId,
      toEmail: "marcus@example.com",
      subject: "Kept in the demo",
      message: "Hello",
    });
    expect(sent.status).toBeLessThan(300);
    const outbox = await app.request("GET", "/api/demo/outbox");
    expect(outbox.json.data[0]).toMatchObject({
      subject: "Kept in the demo",
      to: expect.stringContaining("marcus@example.com"),
    });
    // Only Turnstile was called.
    expect(siteverify.mock.calls.every(([url]) => url.includes("/turnstile/"))).toBe(true);
  });

  it.each([
    ["POST", "/api/integrations/webhooks", { url: "https://example.com/x", events: [] }],
    [
      "POST",
      "/api/businesses",
      { name: "Second", country: "US", currency: "USD", timezone: "UTC" },
    ],
    ["POST", "/api/team-members", { email: "sam@example.com" }],
    ["POST", "/api/auth/change-password", { currentPassword: "a", newPassword: "b" }],
    ["PUT", "/api/auth/profile", { email: "sam@example.com" }],
    ["POST", "/api/auth/login", { email: "sam@example.com", password: "a" }],
  ])("%s %s is refused", async (method, path, body) => {
    const app = demoApp();
    await start(app);
    expect(await app.request(method, path, body)).toMatchObject({
      status: 403,
      json: { demo: "off" },
    });
  });

  it("uploads stop at 2 MB a file and 20 MB in all", () => {
    const { sqlite } = demoApp();
    expect(() => reserveDemoUpload(sqlite, "big", DEMO_MAX_FILE_BYTES + 1)).toThrow(/2 MB/);
    for (let i = 0; i < DEMO_MAX_TOTAL_BYTES / DEMO_MAX_FILE_BYTES; i++)
      reserveDemoUpload(sqlite, `f${i}`, DEMO_MAX_FILE_BYTES);
    expect(() => reserveDemoUpload(sqlite, "more", 1)).toThrow(/20 MB/);
    // Replacing a file counts it once.
    expect(() => reserveDemoUpload(sqlite, "f0", 1)).not.toThrow();
  });
});

describe("a normal install (DEMO_MODE unset)", () => {
  it("has no demo routes, session field, tables or limits", async () => {
    const app = createTestApp();
    open.push(app);
    const unknown = (await app.request("GET", "/api/no-such-path")).status;
    for (const [method, path] of [
      ["POST", "/api/demo/start"],
      ["POST", "/api/demo/end"],
      ["GET", "/api/demo/status"],
    ] as const) {
      const res = await app.request(method, path, method === "POST" ? {} : undefined);
      expect(res.status, path).toBe(unknown);
    }
    const first = await app.request("GET", "/api/auth/session");
    expect(first.json.needsSetup).toBe(true);
    expect(first.json).not.toHaveProperty("demo");
    await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    expect((await app.request("GET", "/api/auth/session")).json).not.toHaveProperty("demo");
    expect((await app.request("GET", "/api/demo/outbox")).status).toBe(404);
    expect((await app.request("GET", "/api/businesses")).json.canCreate).toBe(true);
    for (const { sqlite } of [app, app.directory])
      expect(
        sqlite.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'demo%'").all(),
      ).toEqual([]);
  });

  it("reads its variables as before", () => {
    const load = (vars: Record<string, string>) => loadRuntimeConfig(vars as unknown as WorkerEnv);
    const vars = { SETUP_TOKEN: "a-setup-token-123", STRIPE_SECRET_KEY: "sk_live_abc" };
    for (const off of [{}, { DEMO_MODE: "0" }, { DEMO_MODE: "" }] as Record<string, string>[]) {
      const { runtimeEnv } = load({ ...vars, ...off });
      expect(runtimeEnv.demo ?? null).toBeNull();
      expect(runtimeEnv).toMatchObject({
        setupToken: vars.SETUP_TOKEN,
        stripeSecretKey: vars.STRIPE_SECRET_KEY,
      });
    }
    // The demo ignores those keys, and Turnstile's test keys unless it runs locally.
    const demo = load({
      ...vars,
      DEMO_MODE: "1",
      TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
      TURNSTILE_SECRET_KEY: TURNSTILE_TEST_SECRET_KEY,
    });
    expect(demo.runtimeEnv).toMatchObject({ setupToken: null, stripeSecretKey: null });
    expect(demo.runtimeEnv.demo).toMatchObject({
      turnstile: null,
      maxActive: DEMO_DEFAULTS.maxActive,
      maxPerIpPerDay: DEMO_DEFAULTS.maxPerIpPerDay,
      ttlMs: DEMO_DEFAULTS.ttlHours * 3_600_000,
    });
    expect(
      load({ DEMO_MODE: "1", ENVIRONMENT: "development" }).runtimeEnv.demo?.turnstile?.secretKey,
    ).toBe(TURNSTILE_TEST_SECRET_KEY);
  });
});
