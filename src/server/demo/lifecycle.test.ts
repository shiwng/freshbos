/** A demo's Durable Object: it fills itself, and deletes everything when its time is up. */
import DatabaseFile from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { fakeDurableObjectStorage } from "../../db/test-durable-object-storage";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
  env: {},
  exports: {},
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => null }));

const { FreshbosDatabaseDO } = await import("../runtime/database-do");
const { createTestDirectory } = await import("../directory/test-directory");

let directory: ReturnType<typeof createTestDirectory>;
class TestDatabaseDO extends FreshbosDatabaseDO {
  protected override directory() {
    return directory.client;
  }
}

const HOUR = 3_600_000;

/** One object's storage, kept between starts. */
function objectStorage() {
  const file = new DatabaseFile(":memory:");
  const kv = new Map<string, unknown>();
  const state = { alarm: null as number | null };
  const tables = () =>
    (
      file
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as Array<{ name: string }>
    ).map((t) => t.name);
  const storage = Object.assign(Object.create(fakeDurableObjectStorage(file)), {
    get: async (key: string) => kv.get(key),
    put: async (key: string, value: unknown) => void kv.set(key, value),
    getAlarm: async () => state.alarm,
    setAlarm: async (at: number) => void (state.alarm = at),
    deleteAlarm: async () => void (state.alarm = null),
    deleteAll: vi.fn(async () => {
      kv.clear();
      file.pragma("foreign_keys = OFF");
      for (const name of tables()) file.exec(`DROP TABLE IF EXISTS "${name}"`);
    }),
    getCurrentBookmark: async () => "bookmark",
  });
  return { storage, kv, state, tables };
}

function bucket(keys: string[]) {
  const objects = new Set(keys);
  return {
    objects,
    list: vi.fn(async ({ prefix }: { prefix: string }) => {
      const found = [...objects].filter((k) => k.startsWith(prefix));
      // Pages of two, as R2 pages a long list.
      return { objects: found.slice(0, 2).map((key) => ({ key })), truncated: found.length > 2 };
    }),
    delete: vi.fn(async (gone: string[]) => {
      for (const k of gone) objects.delete(k);
    }),
    get: async () => null,
  };
}

async function wake(
  doName: string,
  store: ReturnType<typeof objectStorage>,
  files = bucket([]),
  vars: Record<string, string> = { DEMO_MODE: "1" },
) {
  let ready: Promise<unknown> = Promise.resolve();
  const object = new TestDatabaseDO(
    {
      storage: store.storage,
      id: { toString: () => doName, name: doName },
      waitUntil: () => {},
      blockConcurrencyWhile: (fn: () => Promise<unknown>) => (ready = fn()),
      abort: () => {},
    } as never,
    { ENVIRONMENT: "production", FILES: files, ...vars } as never,
  );
  await ready;
  return object;
}

function startedDemo() {
  const started = directory.service.startDemo({
    businessName: "Copper Heron Studio",
    firstName: "Alex",
    lastName: "Rivera",
    ipKey: "203.0.113.1",
    userAgent: null,
    ttlMs: 4 * HOUR,
    maxActive: 10,
    maxPerIpPerDay: 10,
  });
  if (!started.ok) throw new Error(started.reason);
  return started;
}

const seedOf = (d: ReturnType<typeof startedDemo>) => ({
  doName: d.doName,
  businessName: d.businessName,
  owner: { userId: d.userId, firstName: "Alex", lastName: "Rivera", email: d.email },
  expiresAt: d.expiresAt,
});

const metaFor = (d: ReturnType<typeof startedDemo>) => ({
  method: "GET",
  url: "https://demo.example.com/api/resources/invoices",
  cookie: `freshbos_session=${encodeURIComponent(d.signed)}`,
  authorization: null,
  userAgent: null,
  forwardedProto: null,
  clientIp: "203.0.113.1",
  businessId: d.businessId,
  doName: d.doName,
});

beforeEach(() => {
  directory = createTestDirectory();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a demo's Durable Object", () => {
  it("sets the alarm that ends it before anything is stored, and fills itself", async () => {
    const demo = startedDemo();
    const store = objectStorage();
    const object = await wake(demo.doName, store);
    expect(store.state.alarm).toBe(demo.expiresAt);
    await object.startDemo(seedOf(demo));
    const res = await object.call("system.health", undefined, metaFor(demo));
    expect(res.ok).toBe(true);
    expect(store.state.alarm).toBeLessThanOrEqual(demo.expiresAt);
  });

  it("wipes its database, files and directory entries when the alarm fires", async () => {
    const demo = startedDemo();
    const other = startedDemo();
    const store = objectStorage();
    const own = ["a", "b", "c", "d", "e"].map((k) => `b/${demo.businessId}/${k}`);
    const files = bucket([...own, `b/${other.businessId}/a`, "receipts/primary"]);
    const object = await wake(demo.doName, store, files);
    await object.startDemo(seedOf(demo));

    vi.useFakeTimers({ toFake: ["Date"], now: demo.expiresAt + 1 });
    expect(await object.call("system.health", undefined, metaFor(demo))).toMatchObject({
      status: 410,
      details: { demo: "ended" },
    });
    await object.alarm();

    expect(store.storage.deleteAll).toHaveBeenCalledTimes(1);
    expect(store.tables()).toEqual([]);
    expect(store.kv.size).toBe(0);
    expect(store.state.alarm).toBeNull();
    expect([...files.objects]).toEqual([`b/${other.businessId}/a`, "receipts/primary"]);
    expect(directory.service.demoOf(demo.businessId)).toBeNull();
    expect(directory.service.demoOf(other.businessId)).not.toBeNull();
    for (const table of ["businesses", "business_memberships"])
      expect(
        directory.sqlite
          .prepare(
            `SELECT COUNT(*) AS n FROM ${table} WHERE ${table === "businesses" ? "id" : "business_id"} = ?`,
          )
          .get(demo.businessId),
        table,
      ).toEqual({ n: 0 });
    expect(directory.service.findUserByEmail(demo.email)).toBeNull();

    // Woken again, it stays empty instead of becoming a new business.
    const again = await wake(demo.doName, store, files);
    expect(await again.call("system.health", undefined, metaFor(demo))).toMatchObject({
      status: 410,
    });
    expect(store.tables()).toEqual([]);
    expect(store.kv.size).toBe(0);
  });

  it("before its time, the alarm wipes nothing and stays set", async () => {
    const demo = startedDemo();
    const store = objectStorage();
    const object = await wake(demo.doName, store);
    await object.startDemo(seedOf(demo));
    await object.alarm();
    expect(store.storage.deleteAll).not.toHaveBeenCalled();
    expect(store.state.alarm).not.toBeNull();
    expect(store.state.alarm!).toBeLessThanOrEqual(demo.expiresAt);
  });

  it("tries again when a wipe fails half way", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const demo = startedDemo();
    const store = objectStorage();
    const files = bucket([`b/${demo.businessId}/a`]);
    const object = await wake(demo.doName, store, files);
    files.list.mockRejectedValueOnce(new Error("R2 is down"));
    await object.endDemo();
    expect(store.storage.deleteAll).not.toHaveBeenCalled();
    expect(store.state.alarm).not.toBeNull();
    await object.alarm();
    expect(files.objects.size).toBe(0);
    expect(store.storage.deleteAll).toHaveBeenCalledTimes(1);
  });

  it("answers no password, two-factor or OAuth request", async () => {
    const demo = startedDemo();
    const object = await wake(demo.doName, objectStorage());
    const res = await object.auth({
      method: "POST",
      url: "https://demo.example.com/api/auth/sign-in/email",
      headers: [],
      body: null,
    });
    expect(res.status).toBe(403);
  });
});

describe("the wipe never touches a real business", () => {
  it("on a normal install, whatever is called", async () => {
    const { businessId, doName } = directory.service.createBusiness("Acme Inc.");
    const store = objectStorage();
    const object = await wake(doName, store, bucket([`b/${businessId}/a`]), {});
    await object.endDemo();
    await object.alarm();
    await expect(object.startDemo({ doName } as never)).rejects.toThrow(/isn't the demo/);
    expect(store.storage.deleteAll).not.toHaveBeenCalled();
    expect(store.tables().length).toBeGreaterThan(10);
    expect(directory.service.endDemo(businessId)).toBe(false);
  });

  it("nor the demo Worker's own first business", async () => {
    const store = objectStorage();
    const object = await wake("primary", store);
    await object.endDemo();
    await object.alarm();
    expect(store.storage.deleteAll).not.toHaveBeenCalled();
  });
});
