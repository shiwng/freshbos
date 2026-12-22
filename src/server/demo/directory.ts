/**
 * The directory's side of the public demo: which demos are running, and the limits on starting one.
 * Each function is one synchronous step inside the directory Durable Object, so two visitors can't
 * take the same last slot. The `demos` table is made on first use: an install that never ran in demo
 * mode doesn't have it.
 */
import type { IdentityProfile, SqlLike } from "../services/auth-store";
import { durableRateLimit, durableRateLimitReached, getMeta } from "../services/auth-store";

const DAY_MS = 24 * 60 * 60 * 1000;

export type StartDemoInput = {
  businessName: string;
  firstName: string;
  lastName: string;
  /** The visitor's address as a rate-limit key (src/server/client-ip.ts). Only a hash is kept. */
  ipKey: string;
  userAgent: string | null;
  ttlMs: number;
  maxActive: number;
  maxPerIpPerDay: number;
};

export type StartDemoResult =
  | {
      ok: true;
      businessId: string;
      businessName: string;
      doName: string;
      userId: string;
      email: string;
      expiresAt: number;
      /** The signed session cookie. */
      signed: string;
    }
  | { ok: false; reason: "busy" }
  | { ok: false; reason: "ip_limit"; retryAfterMs: number };

type SqliteLike = SqlLike & {
  exec(sql: string): unknown;
  transaction<T>(fn: () => T): () => T;
};

function hasTable(sqlite: SqlLike): boolean {
  return Boolean(
    sqlite
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'demos'")
      .get(),
  );
}

export function activeDemos(sqlite: SqlLike, now = Date.now()): number {
  if (!hasTable(sqlite)) return 0;
  const row = sqlite.prepare("SELECT COUNT(*) AS n FROM demos WHERE expires_at > ?").get(now);
  return Number((row as { n: number }).n);
}

export function startDemo(
  sqlite: SqliteLike,
  input: StartDemoInput,
  directory: {
    createBusiness(name: string): { businessId: string; doName: string };
    startSession(
      businessId: string,
      userId: string,
      profile: IdentityProfile,
      userAgent: string | null,
    ): { signed: string };
  },
): StartDemoResult {
  return sqlite.transaction((): StartDemoResult => {
    sqlite.exec(`CREATE TABLE IF NOT EXISTS demos (
      business_id TEXT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
    const ipLimit = `demo-start:${input.ipKey}`;
    // The address first: whoever used up theirs hears that, and a full demo costs nobody a try.
    const reached = durableRateLimitReached(sqlite, ipLimit, input.maxPerIpPerDay);
    if (!reached.allowed)
      return { ok: false, reason: "ip_limit", retryAfterMs: reached.retryAfterMs };
    if (activeDemos(sqlite) >= input.maxActive) return { ok: false, reason: "busy" };
    const counted = durableRateLimit(sqlite, ipLimit, input.maxPerIpPerDay, DAY_MS);
    if (!counted.allowed)
      return { ok: false, reason: "ip_limit", retryAfterMs: counted.retryAfterMs };

    const { businessId, doName } = directory.createBusiness(input.businessName);
    const userId = `user-${crypto.randomUUID()}`;
    const email = `demo-${businessId.replace(/^biz_/, "")}@example.com`;
    const { signed } = directory.startSession(
      businessId,
      userId,
      { name: `${input.firstName} ${input.lastName}`, email, roleLabel: "Owner" },
      input.userAgent,
    );
    const now = Date.now();
    const expiresAt = now + input.ttlMs;
    sqlite
      .prepare(
        "INSERT INTO demos (business_id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      )
      .run(businessId, userId, now, expiresAt);
    return {
      ok: true,
      businessId,
      businessName: input.businessName,
      doName,
      userId,
      email,
      expiresAt,
      signed,
    };
  })();
}

export function demoOf(sqlite: SqlLike, businessId: string): { expiresAt: number } | null {
  if (!hasTable(sqlite)) return null;
  const row = sqlite
    .prepare("SELECT expires_at FROM demos WHERE business_id = ?")
    .get(businessId) as { expires_at: number } | undefined;
  return row ? { expiresAt: Number(row.expires_at) } : null;
}

export function demoOfUser(
  sqlite: SqlLike,
  userId: string,
): { businessId: string; doName: string; expiresAt: number } | null {
  if (!hasTable(sqlite)) return null;
  const row = sqlite
    .prepare(
      `SELECT d.business_id, d.expires_at, b.do_name FROM demos d
       JOIN businesses b ON b.id = d.business_id
       WHERE d.user_id = ? AND d.expires_at > ?`,
    )
    .get(userId, Date.now()) as
    | { business_id: string; expires_at: number; do_name: string }
    | undefined;
  return row
    ? { businessId: row.business_id, doName: row.do_name, expiresAt: Number(row.expires_at) }
    : null;
}

export function overdueDemos(sqlite: SqlLike): string[] {
  if (!hasTable(sqlite)) return [];
  const rows = sqlite
    .prepare("SELECT business_id FROM demos WHERE expires_at < ?")
    .all(Date.now() - DAY_MS) as Array<{ business_id: string }>;
  return rows.map((r) => r.business_id);
}

/** Removes a demo's people (`removeMember`) and its business. False when it isn't a demo. */
export function endDemo(
  sqlite: SqliteLike,
  businessId: string,
  removeMember: (userId: string) => void,
): boolean {
  if (!demoOf(sqlite, businessId)) return false;
  sqlite.transaction(() => {
    const members = sqlite
      .prepare("SELECT user_id FROM business_memberships WHERE business_id = ?")
      .all(businessId) as Array<{ user_id: string }>;
    for (const { user_id } of members) removeMember(user_id);
    sqlite.prepare("DELETE FROM demos WHERE business_id = ?").run(businessId);
    sqlite.prepare("DELETE FROM businesses WHERE id = ?").run(businessId);
    if (getMeta(sqlite, `members-checked:${businessId}`) !== null)
      sqlite.prepare("DELETE FROM app_meta WHERE key = ?").run(`members-checked:${businessId}`);
  })();
  return true;
}
