/**
 * The database Durable Object's start-up, with its storage faked on better-sqlite3: a restore
 * point before pending migrations, recovery mode when a migration throws, and the hold a restore
 * from /recovery leaves so this version doesn't migrate the restored data again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase, WORKER_SCHEMA_DDL } from "../../db/client";
import { MIGRATIONS, migrateDatabase } from "../../db/migrations";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";
import { enterRecovery, MIGRATION_HOLD_KEY } from "../backups/recovery";
import { listRestorePoints, recordRestorePoint } from "../backups/restore-points";
import type { AppServices } from "../app-context";

/** The objects a test reaches through the namespace, by name. */
const objects = vi.hoisted(() => new Map<string, unknown>());
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  env: {},
  exports: {
    FreshbosDatabaseDO: {
      idFromName: (name: string) => name,
      get: (name: string) => objects.get(name),
    },
  },
}));
vi.mock("cloudflare:sockets", () => ({ connect: () => null }));

const { FreshbosDatabaseDO } = await import("./database-do");
const { createTestDirectory } = await import("../directory/test-directory");

/** The database object with an in-process directory (no Workers RPC in tests). */
class TestDatabaseDO extends FreshbosDatabaseDO {
  protected override directory() {
    return createTestDirectory().client;
  }
}

type Database = ReturnType<typeof createDatabase>;

/** `ctx.storage` on better-sqlite3: the SQL API, transactionSync, alarms and PITR. */
function fakeStorage(database: Database, kv = new Map<string, unknown>()) {
  const sqlite = database.sqlite;
  let n = 0;
  return {
    kv,
    get: async (key: string) => kv.get(key),
    put: async (key: string, value: unknown) => {
      kv.set(key, value);
    },
    sql: {
      get databaseSize() {
        return 0;
      },
      exec(query: string, ...bindings: unknown[]) {
        const stmt = sqlite.prepare(query);
        const rows = stmt.reader
          ? (stmt.all(...bindings) as Array<Record<string, unknown>>)
          : (stmt.run(...bindings), []);
        return {
          toArray: () => rows,
          one: () => rows[0],
          raw: () => rows.map((r) => Object.values(r))[Symbol.iterator](),
          next: () => ({ done: true, value: undefined }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          columnNames: stmt.reader ? stmt.columns().map((c) => c.name) : [],
          rowsRead: rows.length,
          rowsWritten: 0,
        };
      },
    },
    transactionSync: <T>(fn: () => T): T => sqlite.transaction(fn)(),
    getAlarm: async (): Promise<number | null> => null,
    setAlarm: async (_at: number) => {},
    getCurrentBookmark: vi.fn(async () => `bookmark-${++n}`),
    onNextSessionRestoreBookmark: vi.fn(async () => `undo-${++n}`),
  };
}

function fakeBucket() {
  const objects = new Map<string, string>();
  return {
    objects,
    get: async (key: string) =>
      objects.has(key) ? { json: async () => JSON.parse(objects.get(key)!) } : null,
    put: async (key: string, value: string) => {
      objects.set(key, value);
    },
    delete: async (key: string) => {
      objects.delete(key);
    },
  };
}

/** Starts the object and waits for start-up (blockConcurrencyWhile). */
async function start(
  database: Database,
  env: Record<string, unknown> = {},
  storageOverrides: Partial<ReturnType<typeof fakeStorage>> = {},
  idName?: string,
) {
  const storage = { ...fakeStorage(database), ...storageOverrides };
  let ready: Promise<unknown> = Promise.resolve();
  const ctx = {
    storage,
    id: { toString: () => "primary", name: idName },
    waitUntil: () => {},
    blockConcurrencyWhile: (fn: () => Promise<unknown>) => (ready = fn()),
    abort: vi.fn(),
  };
  const object = new TestDatabaseDO(
    ctx as never,
    {
      ENVIRONMENT: "production",
      SETUP_TOKEN: "a-setup-token-123",
      ...env,
    } as never,
  );
  await ready;
  return { object, storage, ctx };
}

/** A database one version behind (an update brings the newest migration), or `behind` versions. */
function oldDatabase(behind = 1): Database {
  const database = createDatabase(":memory:");
  database.sqlite.exec(WORKER_SCHEMA_DDL);
  migrateDatabase(database.sqlite);
  for (const m of MIGRATIONS.slice(MIGRATIONS.length - behind))
    database.sqlite.prepare("DELETE FROM schema_migrations WHERE id = ?").run(m.id);
  return database;
}

const meta = {
  method: "GET",
  url: "https://books.example.com/api/health",
  cookie: null,
  authorization: null,
  userAgent: null,
  forwardedProto: null,
  clientIp: "203.0.113.9",
};

const last = MIGRATIONS.length - 1;
const savedMigrations = [{ ...MIGRATIONS[last - 1]! }, { ...MIGRATIONS[last]! }];
afterEach(() => {
  Object.assign(MIGRATIONS[last - 1]!, savedMigrations[0]);
  Object.assign(MIGRATIONS[last]!, savedMigrations[1]);
  vi.restoreAllMocks();
});

describe("FreshbosDatabaseDO start-up", () => {
  it("saves a restore point, then migrates", async () => {
    const database = oldDatabase();
    const { object, storage } = await start(database);
    expect(storage.getCurrentBookmark).toHaveBeenCalledTimes(1);
    const points = listRestorePoints(database.sqlite);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ bookmark: "bookmark-1", kind: "update" });
    const health = await object.call("system.health", undefined, meta);
    expect(health.ok).toBe(true);
  });

  it("saves no restore point when nothing is pending", async () => {
    const database = createDatabase(":memory:");
    database.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(database.sqlite);
    const { storage } = await start(database);
    expect(storage.getCurrentBookmark).not.toHaveBeenCalled();
  });

  it("enters recovery mode when a migration throws, and the token is required", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const database = oldDatabase();
    MIGRATIONS[MIGRATIONS.length - 1]!.up = () => {
      throw new Error("no such column: widgets.colour");
    };
    const { object, storage, ctx } = await start(database, { FILES: fakeBucket() });

    const health = await object.call("system.health", undefined, meta);
    expect(health).toMatchObject({ ok: false, status: 503, details: { recovery: true } });
    const auth = await object.auth({
      method: "GET",
      url: "https://books.example.com/api/auth/get-session",
      headers: [],
      body: null,
    });
    expect(auth.status).toBe(503);

    expect((await object.recoveryRequest(null, meta)).body).toMatchObject({ recovery: true });
    const denied = await object.recoveryRequest({ action: "status", code: "nope" }, meta);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).not.toContain("widgets");
    const status = await object.recoveryRequest(
      { action: "status", code: "a-setup-token-123" },
      meta,
    );
    expect(status.status).toBe(200);
    expect(status.body.error).toContain("no such column: widgets.colour");
    expect(status.body.restorePoint).toMatchObject({ id: 1 });

    const restored = await object.recoveryRequest(
      { action: "restore", code: "a-setup-token-123" },
      meta,
    );
    expect(restored.status).toBe(200);
    expect(restored.restart).toBe(true);
    expect(storage.onNextSessionRestoreBookmark).toHaveBeenCalledWith("bookmark-1");
    expect(restored.carry?.doName).toBe("primary");
    // Another business's restore never restarts this object, nor writes its carry here.
    await object.restart("business:biz_0000000002");
    expect(ctx.abort).not.toHaveBeenCalled();
    await object.afterRestore({ ...restored.carry!, doName: "business:biz_0000000002" });
    expect(listRestorePoints(database.sqlite).some((p) => p.kind === "undo")).toBe(false);
    await object.restart(restored.carry!.doName);
    expect(ctx.abort).toHaveBeenCalled();
    await object.afterRestore(restored.carry!);
    expect(listRestorePoints(database.sqlite).some((p) => p.kind === "undo")).toBe(true);
  });

  it("doesn't migrate again while a restore holds this version back", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const database = oldDatabase();
    const bucket = fakeBucket();
    bucket.objects.set(
      MIGRATION_HOLD_KEY,
      JSON.stringify({ appVersion: APP_VERSION, commit: APP_COMMIT, schemaVersion: 16, at: "" }),
    );
    const { object, storage } = await start(database, { FILES: bucket });
    expect(storage.getCurrentBookmark).not.toHaveBeenCalled();
    expect((await object.call("system.health", undefined, meta)).status).toBe(503);
    const latest = Math.max(...MIGRATIONS.map((m) => m.id));
    const applied = database.sqlite
      .prepare("SELECT id FROM schema_migrations WHERE id = ?")
      .all(latest);
    expect(applied).toEqual([]);

    // "Try the update again" drops the hold.
    const retry = await object.recoveryRequest(
      { action: "retry", code: "a-setup-token-123" },
      meta,
    );
    expect(retry.restart).toBe(true);
    expect(bucket.objects.has(MIGRATION_HOLD_KEY)).toBe(false);

    // Another version (the rollback, or a fixed release) ignores a hold.
    bucket.objects.set(
      MIGRATION_HOLD_KEY,
      JSON.stringify({ appVersion: "0.0.1-other", commit: "abc", schemaVersion: 16, at: "" }),
    );
    const other = await start(database, { FILES: bucket });
    expect((await other.object.call("system.health", undefined, meta)).ok).toBe(true);
  });
});

// Reported on #290 by @tommyent: one hold for the whole bucket held back, and released, every business.
describe("the migration hold is per business", () => {
  const hold = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      appVersion: APP_VERSION,
      commit: APP_COMMIT,
      schemaVersion: 16,
      at: "",
      ...extra,
    });
  const otherKey = `b/biz2/${MIGRATION_HOLD_KEY}`;

  it("keeps a business's hold under its own prefix, and restoring it holds back no other", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bucket = fakeBucket();
    const database = oldDatabase();
    MIGRATIONS[last]!.up = () => {
      throw new Error("no such column: widgets.colour");
    };
    // Business #2's update fails; it is restored from /recovery.
    const second = await start(database, { FILES: bucket }, {}, "business:biz2");
    const restored = await second.object.recoveryRequest(
      { action: "restore", code: "a-setup-token-123" },
      meta,
    );
    expect(restored.status).toBe(200);
    expect([...bucket.objects.keys()]).toEqual([otherKey]);
    expect(JSON.parse(bucket.objects.get(otherKey)!)).toMatchObject({ businessId: "biz2" });
    Object.assign(MIGRATIONS[last]!, savedMigrations[1]);

    // Business #1, and a third business, start with the same update pending: they migrate.
    const primary = await start(oldDatabase(), { FILES: bucket }, {}, "primary");
    expect((await primary.object.call("system.health", undefined, meta)).ok).toBe(true);
    const third = await start(oldDatabase(), { FILES: bucket }, {}, "business:biz3");
    expect((await third.object.call("system.health", undefined, meta)).ok).toBe(true);

    // Business #2 itself stays held back.
    const again = await start(oldDatabase(), { FILES: bucket }, {}, "business:biz2");
    expect((await again.object.call("system.health", undefined, meta)).status).toBe(503);
    expect(
      (await again.object.recoveryRequest({ action: "status", code: "a-setup-token-123" }, meta))
        .body,
    ).toMatchObject({ held: true });
  });

  it("'Try the update again' releases only that business's hold", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bucket = fakeBucket();
    bucket.objects.set(MIGRATION_HOLD_KEY, hold({ businessId: "primary" }));
    bucket.objects.set(otherKey, hold({ businessId: "biz2" }));
    const second = await start(oldDatabase(), { FILES: bucket }, {}, "business:biz2");
    expect((await second.object.call("system.health", undefined, meta)).status).toBe(503);
    const retry = await second.object.recoveryRequest(
      { action: "retry", code: "a-setup-token-123" },
      meta,
    );
    expect(retry.restart).toBe(true);
    expect(bucket.objects.has(otherKey)).toBe(false);
    expect(bucket.objects.has(MIGRATION_HOLD_KEY)).toBe(true);
    const primary = await start(oldDatabase(), { FILES: bucket }, {}, "primary");
    expect((await primary.object.call("system.health", undefined, meta)).status).toBe(503);
  });

  it("treats an old hold with no business as business #1's", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bucket = fakeBucket();
    bucket.objects.set(MIGRATION_HOLD_KEY, hold());
    const primary = await start(oldDatabase(), { FILES: bucket }, {}, "primary");
    expect((await primary.object.call("system.health", undefined, meta)).status).toBe(503);
    const second = await start(oldDatabase(), { FILES: bucket }, {}, "business:biz2");
    expect((await second.object.call("system.health", undefined, meta)).ok).toBe(true);
    // A hold in business #1's place that names another business isn't business #1's.
    bucket.objects.set(MIGRATION_HOLD_KEY, hold({ businessId: "biz2" }));
    const later = await start(oldDatabase(), { FILES: bucket }, {}, "primary");
    expect((await later.object.call("system.health", undefined, meta)).ok).toBe(true);
  });
});

// Regression tests for #116 (bugs 2 and 3), reported with failing tests by @tommyent.
describe("recovery offers only this update's restore point", () => {
  const code = "a-setup-token-123";
  const failLatest = () => {
    MIGRATIONS[last]!.up = () => {
      throw new Error("no such column: widgets.colour");
    };
  };

  it("doesn't offer the restore point of an earlier update", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const latest = MIGRATIONS[last]!.id;
    const database = oldDatabase();
    recordRestorePoint(database.sqlite, {
      bookmark: "three-weeks-ago",
      kind: "update",
      schemaFrom: latest - 2,
      schemaTo: latest - 1,
      appVersion: "0.1.0",
      note: "The previous update",
      createdAt: new Date(Date.now() - 21 * 86_400_000).toISOString(),
    });
    failLatest();
    // This update saved no point: the bookmark call failed.
    const { object, storage } = await start(
      database,
      {},
      {
        getCurrentBookmark: vi.fn(async () => {
          throw new Error("bookmark unavailable");
        }),
      },
    );
    const status = await object.recoveryRequest({ action: "status", code }, meta);
    expect(status.body.restorePoint).toBeNull();
    const restore = await object.recoveryRequest({ action: "restore", code }, meta);
    expect(restore.status).toBe(404);
    expect(restore.body.error).toContain("This update saved no restore point");
    expect(storage.onNextSessionRestoreBookmark).not.toHaveBeenCalled();
  });

  it("restores the point from before the update after restarts in recovery", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const database = oldDatabase(2);
    // The update brings two migrations: the first works, the second throws.
    MIGRATIONS[last - 1]!.up = () => {};
    failLatest();
    let n = 0;
    const getCurrentBookmark = vi.fn(async () => `bookmark-${++n}`);
    await start(database, {}, { getCurrentBookmark }); // the deploy
    await start(database, {}, { getCurrentBookmark }); // restarts while in recovery
    const { object, storage } = await start(database, {}, { getCurrentBookmark });
    // One point, saved before the first start: none of the half-updated database.
    expect(getCurrentBookmark).toHaveBeenCalledTimes(1);
    expect(listRestorePoints(database.sqlite)).toHaveLength(1);
    const restore = await object.recoveryRequest({ action: "restore", code }, meta);
    expect(restore.status).toBe(200);
    expect(storage.onNextSessionRestoreBookmark).toHaveBeenCalledWith("bookmark-1");
  });

  it("saves a new point for a fresh attempt after a restore", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const database = oldDatabase();
    const latest = MIGRATIONS[last]!.id;
    const old = new Date(Date.now() - 7 * 86_400_000).toISOString();
    // The first attempt at this update, then a restore (its undo point) ended it.
    recordRestorePoint(database.sqlite, {
      bookmark: "first-attempt",
      kind: "update",
      schemaFrom: latest - 1,
      schemaTo: latest,
      appVersion: "0.1.0",
      note: null,
      createdAt: old,
    });
    recordRestorePoint(database.sqlite, {
      bookmark: "undo-first-attempt",
      kind: "undo",
      schemaFrom: latest,
      schemaTo: latest,
      appVersion: "0.1.0",
      note: null,
      createdAt: new Date(Date.parse(old) + 60_000).toISOString(),
    });
    failLatest();
    const { object, storage } = await start(database);
    await object.recoveryRequest({ action: "restore", code }, meta);
    expect(storage.onNextSessionRestoreBookmark).toHaveBeenCalledWith("bookmark-1");
  });
});

describe("a completed update", () => {
  it("marks its restore point completed, so a later start-up error offers none", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const database = oldDatabase();
    const { object } = await start(database);
    expect((await object.call("system.health", undefined, meta)).ok).toBe(true);
    const [point] = listRestorePoints(database.sqlite);
    expect(point).toMatchObject({ kind: "update", bookmark: "bookmark-1" });
    expect(point!.completedAt).toEqual(expect.any(String));

    // Days later, start-up throws with every migration applied: not the update's doing.
    const state = enterRecovery(database.sqlite, new Error("Cannot read properties of undefined"), {
      appVersion: APP_VERSION,
      setupToken: "a-setup-token-123",
    });
    expect(state).toMatchObject({ updateFailed: false, restorePoint: null });
    const later = await start(database);
    // Nothing pending: no new point, and the completed one stays completed.
    expect(later.storage.getCurrentBookmark).not.toHaveBeenCalled();
    expect(listRestorePoints(database.sqlite)).toEqual([point]);
  });

  it("isn't marked completed when a migration throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const database = oldDatabase();
    MIGRATIONS[last]!.up = () => {
      throw new Error("no such column: widgets.colour");
    };
    const { object } = await start(database);
    const [point] = listRestorePoints(database.sqlite);
    expect(point!.completedAt).toBeNull();
    const status = await object.recoveryRequest(
      { action: "status", code: "a-setup-token-123" },
      meta,
    );
    expect(status.body).toMatchObject({ updateFailed: true, restorePoint: { id: point!.id } });
  });
});

// #1178: a FreshBooks import used up the day's writes, and the site blamed an update.
describe("start-up at Cloudflare's free daily limit", () => {
  const code = "a-setup-token-123";
  /** The database's storage, refusing statements that match `refuse` while `limit.reached`. */
  function limited(database: Database, refuse: RegExp, error: string) {
    const limit = { reached: true };
    const { sql } = fakeStorage(database);
    const exec = (query: string, ...bindings: unknown[]) => {
      if (limit.reached && refuse.test(query.trim())) throw new Error(error);
      return sql.exec(query, ...bindings);
    };
    return { limit, overrides: { sql: { databaseSize: 0, exec } } };
  }
  const writes = /^(insert|update|delete|create|alter|replace)/i;
  const written = "Exceeded allowed rows written in Durable Objects free tier.";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-21T21:51:00Z") });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ["writes", writes, written],
    ["reads", /^select/i, "Exceeded allowed rows read in Durable Objects free tier."],
  ])("%s refused: says so, needs no code, and starts again by itself", async (_, refuse, error) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const database = oldDatabase(0);
    const { limit, overrides } = limited(database, refuse, error);
    const { object } = await start(database, { SETUP_TOKEN: undefined }, overrides);

    const health = await object.call("system.health", undefined, meta);
    expect(health).toMatchObject({ status: 503, details: { recovery: true, dailyLimit: true } });
    const said = health.ok ? "" : health.error;
    expect(said).toContain("00:00 UTC");
    expect(said).not.toMatch(/update/i);
    expect((await object.recoveryRequest(null, meta)).body).toMatchObject({
      recovery: true,
      dailyLimit: true,
      codeKind: null,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("one-time code");

    // A minute later the limit still applies; after the reset, the next visit starts it.
    vi.setSystemTime(new Date("2026-12-21T21:52:30Z"));
    expect((await object.call("system.health", undefined, meta)).status).toBe(503);
    vi.setSystemTime(new Date("2026-12-22T00:01:00Z"));
    limit.reached = false;
    expect((await object.call("system.health", undefined, meta)).ok).toBe(true);
    expect((await object.recoveryRequest(null, meta)).body.recovery).toBe(false);
  });

  it("tries at most once a minute", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const database = oldDatabase(0);
    const { limit, overrides } = limited(database, writes, written);
    const { object } = await start(database, {}, overrides);
    limit.reached = false;
    vi.setSystemTime(new Date("2026-12-21T21:51:30Z"));
    expect((await object.call("system.health", undefined, meta)).status).toBe(503);
    vi.setSystemTime(new Date("2026-12-21T21:52:00Z"));
    expect((await object.call("system.health", undefined, meta)).ok).toBe(true);
  });

  it("doesn't make the first visit after the reset wait", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.setSystemTime(new Date("2026-12-21T23:59:40Z"));
    const database = oldDatabase(0);
    const { limit, overrides } = limited(database, writes, written);
    const { object } = await start(database, {}, overrides);
    limit.reached = false;
    vi.setSystemTime(new Date("2026-12-22T00:00:05Z"));
    expect((await object.call("system.health", undefined, meta)).ok).toBe(true);
  });

  it("finishes an update the limit interrupted, and offers no restore meanwhile", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const database = oldDatabase();
    const { limit, overrides } = limited(database, writes, written);
    const { object, storage } = await start(database, {}, overrides);
    const restore = await object.recoveryRequest({ action: "restore", code }, meta);
    expect(restore).toMatchObject({ status: 503, body: { dailyLimit: true } });
    expect(storage.onNextSessionRestoreBookmark).not.toHaveBeenCalled();

    limit.reached = false;
    vi.setSystemTime(new Date("2026-12-22T00:01:00Z"));
    expect((await object.call("system.health", undefined, meta)).ok).toBe(true);
    expect(listRestorePoints(database.sqlite)).toMatchObject([
      { kind: "update", completedAt: expect.any(String) },
    ]);
  });
});

describe("alarm scheduling", () => {
  it.each([
    { name: "keeps a nearer alarm set during delivery", during: 5000, next: 60000, expected: 5000 },
    { name: "rearms a consumed alarm", during: null, next: 60000, expected: 60000 },
    { name: "stays idle with no pending work", during: null, next: null, expected: null },
  ])("$name", async ({ during, next, expected }) => {
    const alerts = await import("../notifications/document-alerts");
    const webhooks = await import("../webhooks/webhooks");
    const database = createDatabase(":memory:");
    database.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(database.sqlite);
    let alarm: number | null = null;
    const { object, storage } = await start(
      database,
      {},
      {
        getAlarm: async () => alarm,
        setAlarm: async (at) => {
          alarm = at;
        },
      },
    );
    const now = Date.now();
    alarm = null; // The current alarm has fired.
    vi.spyOn(alerts, "runDocumentAlertsStep").mockReturnValue(next && now + next);
    vi.spyOn(webhooks, "deliverWebhooks").mockImplementation(async () => {
      if (during !== null) await storage.setAlarm(now + during);
      return null;
    });
    await object.alarm();
    expect(alarm).toBe(expected && now + expected);
  });

  it("runs the daily security check, and rearms for the next one", async () => {
    const security = await import("../notifications/security-alerts");
    const database = createDatabase(":memory:");
    database.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(database.sqlite);
    let alarm: number | null = null;
    const { object } = await start(
      database,
      { UPDATE_CHECK: "on" },
      {
        getAlarm: async () => alarm,
        setAlarm: async (at) => {
          alarm = at;
        },
      },
    );
    const next = Date.now() + 90_000;
    alarm = null;
    const step = vi.spyOn(security, "runSecurityAlertsStep").mockResolvedValue(next);
    await object.alarm();
    expect(step).toHaveBeenCalledWith(expect.objectContaining({ vars: expect.anything() }));
    expect(alarm).toBe(next);
  });
});

describe("which business an object is", () => {
  it("keeps the name the Worker first routed by, and refuses requests meant for another", async () => {
    const database = createDatabase(":memory:");
    database.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(database.sqlite);
    const { object, storage } = await start(database);
    expect((await object.call("system.health", undefined, { ...meta, doName: "primary" })).ok).toBe(
      true,
    );
    expect(storage.kv.get("freshbos:doName")).toBe("primary");
    const wrong = await object.call("system.health", undefined, {
      ...meta,
      doName: "business:biz_abcdef0123",
    });
    expect(wrong).toMatchObject({ ok: false, status: 503 });
    // A later start (an alarm, after a deploy) knows its name without ctx.id.name.
    const again = await start(database, {}, { kv: storage.kv, get: storage.get, put: storage.put });
    expect(
      (
        await again.object.call("system.health", undefined, {
          ...meta,
          doName: "business:biz_abcdef0123",
        })
      ).status,
    ).toBe(503);
  });

  it("refuses a name that disagrees with ctx.id.name", async () => {
    const database = createDatabase(":memory:");
    database.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(database.sqlite);
    const { object, storage } = await start(database, {}, {}, "business:biz_abcdef0123");
    const res = await object.call("system.health", undefined, { ...meta, doName: "primary" });
    expect(res).toMatchObject({ ok: false, status: 503 });
    expect(storage.kv.has("freshbos:doName")).toBe(false);
  });
});

describe("push notifications in another business", () => {
  it("are stopped by that business's object: one browser's, or all of the person's", async () => {
    const database = createDatabase(":memory:");
    database.sqlite.exec(WORKER_SCHEMA_DDL);
    migrateDatabase(database.sqlite);
    const name = "business:biz_abcdef0123";
    objects.set(name, (await start(database, {}, {}, name)).object);
    const { object } = await start(oldDatabase());
    const { stopPushIn } = (object as unknown as { services: AppServices }).services;

    const add = database.sqlite.prepare(
      "INSERT INTO push_subscriptions (id, user_source_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, 'k', 'a', '2027-01-01')",
    );
    add.run("1", "jane", "https://push.example.com/laptop");
    add.run("2", "jane", "https://push.example.com/phone");
    add.run("3", "sam", "https://push.example.com/sam");
    const left = () =>
      (
        database.sqlite.prepare("SELECT id FROM push_subscriptions ORDER BY id").all() as Array<{
          id: string;
        }>
      ).map((r) => r.id);

    await stopPushIn!(name, "jane", "https://push.example.com/laptop");
    expect(left()).toEqual(["2", "3"]);
    await stopPushIn!(name, "jane", null);
    expect(left()).toEqual(["3"]);
  });
});
