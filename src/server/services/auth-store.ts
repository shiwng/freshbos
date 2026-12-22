/**
 * Auth persistence: password credentials, server-side sessions, single-use tokens (password reset,
 * team invites), public share tokens, per-user notification read state and processed Stripe events.
 *
 * Tables are created with `CREATE TABLE IF NOT EXISTS` at startup (see `ensureAuthTables`), so this
 * works the same on Node (better-sqlite3) and on the Worker (Durable Object SQLite adapter).
 * Credentials never live in `users.raw_json`, so generic queries can never leak them.
 */
import { JSON_LIST_SQL, jsonListParam } from "../../db/sql-lists";
import {
  hashPassword,
  isKnownDefaultPassword,
  needsRehash,
  randomToken,
  sha256Hex,
  verifyLegacySha256Password,
  verifyPasswordHash,
} from "../security/passwords";
import { randomBytes } from "node:crypto";
import { ensureClientPortalTables, purgeExpiredClientPortalRows } from "./client-portal-store";
import { perDatabase } from "../runtime/per-database";
import { publicTokenPrefix } from "../business-context";

export interface SqlStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqlLike {
  prepare(sql: string): SqlStatementLike;
  exec(sql: string): unknown;
}

export const SESSION_COOKIE_NAME = "freshbos_session";
export const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SESSION_REFRESH_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
export const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;
export const INVITE_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const AUTH_DDL = [
  `CREATE TABLE IF NOT EXISTS auth_credentials (
    user_source_id TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    id_hash TEXT PRIMARY KEY,
    user_source_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT,
    user_agent TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions(user_source_id)`,
  `CREATE TABLE IF NOT EXISTS auth_tokens (
    token_hash TEXT PRIMARY KEY,
    user_source_id TEXT NOT NULL,
    purpose TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS auth_tokens_user_idx ON auth_tokens(user_source_id)`,
  `CREATE TABLE IF NOT EXISTS public_tokens (
    token TEXT PRIMARY KEY,
    entity_type TEXT NOT NULL,
    entity_source_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS public_tokens_entity_unique ON public_tokens(entity_type, entity_source_id)`,
  `CREATE TABLE IF NOT EXISTS notification_reads (
    user_source_id TEXT NOT NULL,
    event_id INTEGER NOT NULL,
    read_at TEXT NOT NULL,
    PRIMARY KEY (user_source_id, event_id)
  )`,
  // Each member's own notification switches and bell-opened mark (src/server/notifications/preferences.ts).
  `CREATE TABLE IF NOT EXISTS notification_preferences (
    user_source_id TEXT PRIMARY KEY,
    prefs_json TEXT NOT NULL DEFAULT '{}',
    seen_at TEXT,
    updated_at TEXT NOT NULL
  )`,
  // One-time alerts the alarm records (not viewed after a week, now overdue), claimed by key.
  `CREATE TABLE IF NOT EXISTS notification_alerts (
    alert_key TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS stripe_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    processed_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS auth_api_tokens (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    user_source_id TEXT NOT NULL,
    name TEXT NOT NULL,
    read_only INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    expires_at TEXT,
    revoked_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS auth_api_tokens_user_idx ON auth_api_tokens(user_source_id)`,
  `CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT
  )`,
  // Sign-in and reset attempt counters (durableRateLimit). Keys are hashed: no emails or IPs.
  `CREATE TABLE IF NOT EXISTS auth_rate_limits (
    key_hash TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    reset_at INTEGER NOT NULL
  )`,
];

export function ensureAuthTables(sqlite: SqlLike): void {
  for (const ddl of AUTH_DDL) sqlite.exec(ddl);
  ensureClientPortalTables(sqlite);
  migrateLegacyCredentials(sqlite);
  migrateCredentialsToBetterAuth(sqlite);
}

function nowIso() {
  return new Date().toISOString();
}

function parseJson(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function getMeta(sqlite: SqlLike, key: string): string | null {
  const row = sqlite.prepare("SELECT value FROM app_meta WHERE key = ?").get(key) as
    | { value?: string }
    | undefined;
  return row?.value ?? null;
}

export function setMeta(sqlite: SqlLike, key: string, value: string): void {
  sqlite
    .prepare(
      "INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, value);
}

const SECRET_USER_KEYS = [
  "passwordHash",
  "passwordSalt",
  "magicToken",
  "magicTokenExpiresAt",
  "password",
];
/**
 * SHA-256 fingerprints of the user ids and permission keys of the two demo team members that old
 * versions seeded on every install. Stored as hashes so no personal names live in the source.
 */
const SEEDED_FAKE_USER_ID_HASHES = new Set([
  "bdc91589f3b9acb633fef7a0bc0dca4f90fef6f966d68f456f66d563853aeea2",
  "f5e500ba20926567a71e46d5eb4221b3a95e8463076cfa9e3a51b37350483227",
]);
const SEEDED_FAKE_PERMISSION_KEY_HASHES = new Set([
  "0deaff978e10371ca7a0bc672f210de745a13f1aa83ccaaeaec390ec8f30fa7c",
  "ea695c933b435131c65de054c61f669cfcf494a32e7250d70d7a874874ead44a",
]);

/**
 * One-time (idempotent) migration:
 * - moves legacy SHA-256 hashes out of users.raw_json into auth_credentials (marked legacy, upgraded
 *   to scrypt on next successful login),
 * - drops any credential that still equals a known default password (e.g. the old `password123`),
 * - strips password/magic-link fields from users.raw_json,
 * - removes the two demo team members the old seeding code created on every install.
 */
export function migrateLegacyCredentials(sqlite: SqlLike): void {
  const rows = sqlite.prepare("SELECT source_id, raw_json FROM users").all() as Array<{
    source_id: string;
    raw_json: unknown;
  }>;
  for (const row of rows) {
    const raw = parseJson(row.raw_json);
    if (!SECRET_USER_KEYS.some((k) => k in raw)) continue;
    const salt = raw.passwordSalt;
    const hash = raw.passwordHash;
    let migrated = false;
    if (typeof salt === "string" && typeof hash === "string") {
      const usesDefault = ["password123"].some((pw) => verifyLegacySha256Password(pw, salt, hash));
      const existing = sqlite
        .prepare("SELECT 1 AS x FROM auth_credentials WHERE user_source_id = ?")
        .get(row.source_id);
      if (!usesDefault && !existing) {
        sqlite
          .prepare(
            "INSERT INTO auth_credentials (user_source_id, password_hash, updated_at) VALUES (?, ?, ?)",
          )
          .run(row.source_id, `legacy-sha256$${salt}$${hash}`, nowIso());
        migrated = true;
      } else if (existing) {
        migrated = true;
      }
    }
    for (const key of SECRET_USER_KEYS) delete raw[key];
    raw.hasPassword = migrated;
    sqlite
      .prepare("UPDATE users SET raw_json = ? WHERE source_id = ?")
      .run(JSON.stringify(raw), row.source_id);
  }

  if (!getMeta(sqlite, "seeded_demo_members_removed")) {
    const userIds = (
      sqlite.prepare("SELECT source_id FROM users WHERE source_id LIKE 'user-%'").all() as Array<{
        source_id: string;
      }>
    )
      .map((r) => r.source_id)
      .filter((id) => SEEDED_FAKE_USER_ID_HASHES.has(sha256Hex(id)));
    for (const id of userIds) {
      sqlite.prepare("DELETE FROM memberships WHERE user_source_id = ?").run(id);
      sqlite.prepare("DELETE FROM users WHERE source_id = ?").run(id);
      sqlite.prepare("DELETE FROM auth_credentials WHERE user_source_id = ?").run(id);
    }
    const permissionKeys = (
      sqlite.prepare("SELECT key FROM permissions WHERE key LIKE 'member:team-%'").all() as Array<{
        key: string;
      }>
    )
      .map((r) => r.key)
      .filter((key) => SEEDED_FAKE_PERMISSION_KEY_HASHES.has(sha256Hex(key)));
    for (const key of permissionKeys)
      sqlite.prepare("DELETE FROM permissions WHERE key = ?").run(key);
    setMeta(sqlite, "seeded_demo_members_removed", nowIso());
  }
}

// ---------------------------------------------------------------------------
// Better Auth identity (src/server/auth/better-auth.ts)
// ---------------------------------------------------------------------------
//
// Staff identity, passwords and sessions live in Better Auth's tables (migration 17): `auth_user`
// (id = users.source_id), `auth_account` (provider `credential`, our scrypt hash) and
// `auth_session`. Better Auth signs people in (/api/auth/login calls it, and it runs two-factor);
// the synchronous helpers below let ops create and check the same rows without a round trip.

const CREDENTIAL_PROVIDER = "credential";

/** A Better Auth-style id: 32 characters from [A-Za-z0-9]. */
function betterAuthId(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = randomBytes(32);
  let out = "";
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return out;
}

/**
 * Creates or updates the Better Auth user for a team member from `users` (name, email) and returns
 * the email Better Auth knows them by. A member without an email, or whose email another member
 * already uses, gets a placeholder address that nobody can type by accident.
 */
export function ensureAuthUser(sqlite: SqlLike, userSourceId: string): string | null {
  const row = sqlite
    .prepare("SELECT first_name, last_name, email FROM users WHERE source_id = ?")
    .get(userSourceId) as
    | { first_name: string | null; last_name: string | null; email: string | null }
    | undefined;
  if (!row) return null;
  return upsertAuthUser(sqlite, userSourceId, {
    name: [row.first_name, row.last_name].filter(Boolean).join(" ").trim(),
    email: row.email ?? "",
  });
}

/** A member's name and sign-in email, as their business knows them (users table). */
export type IdentityProfile = {
  name: string;
  email: string;
  /** Their role's name in the business (for the business switcher, #753). */
  roleLabel?: string | null;
};

/**
 * Creates or updates the Better Auth user `userSourceId` with `profile` and returns the email Better
 * Auth knows them by (see ensureAuthUser). Works on any database with the identity tables: a
 * business's, or the directory's (src/server/directory/service.ts).
 */
export function upsertAuthUser(
  sqlite: SqlLike,
  userSourceId: string,
  profile: IdentityProfile,
): string {
  const name = profile.name.trim() || "Team member";
  const wanted = (profile.email ?? "").trim().toLowerCase();
  const taken =
    !wanted ||
    Boolean(
      sqlite
        .prepare("SELECT 1 AS x FROM auth_user WHERE email = ? AND id != ?")
        .get(wanted, userSourceId),
    );
  const email = taken ? `${userSourceId.toLowerCase()}@users.invalid` : wanted;
  const now = Date.now();
  const existing = sqlite
    .prepare("SELECT email, name FROM auth_user WHERE id = ?")
    .get(userSourceId) as { email: string; name: string } | undefined;
  if (!existing) {
    sqlite
      .prepare(
        "INSERT INTO auth_user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
      )
      .run(userSourceId, name, email, now, now);
  } else if (existing.email !== email || existing.name !== name) {
    sqlite
      .prepare("UPDATE auth_user SET name = ?, email = ?, updated_at = ? WHERE id = ?")
      .run(name, email, now, userSourceId);
  }
  return email;
}

function credentialHash(sqlite: SqlLike, userSourceId: string): string | null {
  const row = sqlite
    .prepare("SELECT password FROM auth_account WHERE user_id = ? AND provider_id = ?")
    .get(userSourceId, CREDENTIAL_PROVIDER) as { password?: string | null } | undefined;
  return row?.password ?? null;
}

/** Whether the member signs in with a second factor (Better Auth's two-factor plugin). */
export function hasTwoFactor(sqlite: SqlLike, userSourceId: string): boolean {
  const row = sqlite
    .prepare("SELECT two_factor_enabled AS on_ FROM auth_user WHERE id = ?")
    .get(userSourceId) as { on_?: number } | undefined;
  return Boolean(row?.on_);
}

export function hasCredential(sqlite: SqlLike, userSourceId: string): boolean {
  return Boolean(credentialHash(sqlite, userSourceId));
}

export function listUsersWithCredentials(sqlite: SqlLike): Set<string> {
  const rows = sqlite
    .prepare("SELECT user_id FROM auth_account WHERE provider_id = ? AND password IS NOT NULL")
    .all(CREDENTIAL_PROVIDER) as Array<{ user_id: string }>;
  return new Set(rows.map((r) => r.user_id));
}

/** Stores an already-hashed password as the member's Better Auth credential. */
function storeCredential(sqlite: SqlLike, userSourceId: string, hash: string): void {
  if (!ensureAuthUser(sqlite, userSourceId)) return;
  setCredentialHash(sqlite, userSourceId, hash);
}

/** Sets the password hash of an existing Better Auth user (no-op when there's no such user). */
export function setCredentialHash(sqlite: SqlLike, userSourceId: string, hash: string): void {
  if (!sqlite.prepare("SELECT 1 AS x FROM auth_user WHERE id = ?").get(userSourceId)) return;
  const now = Date.now();
  const existing = sqlite
    .prepare("SELECT id FROM auth_account WHERE user_id = ? AND provider_id = ?")
    .get(userSourceId, CREDENTIAL_PROVIDER) as { id?: string } | undefined;
  if (existing?.id) {
    sqlite
      .prepare("UPDATE auth_account SET password = ?, updated_at = ? WHERE id = ?")
      .run(hash, now, existing.id);
  } else {
    sqlite
      .prepare(
        "INSERT INTO auth_account (id, account_id, provider_id, user_id, password, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(betterAuthId(), userSourceId, CREDENTIAL_PROVIDER, userSourceId, hash, now, now);
  }
}

/** Sets a password in this database's own identity tables (tests; the app uses the directory). */
export function setPassword(sqlite: SqlLike, userSourceId: string, password: string): void {
  storeCredential(sqlite, userSourceId, hashPassword(password));
  markHasPassword(sqlite, userSourceId);
}

/** Notes on the member (business `users` row) that they have a password, without secrets. */
export function markHasPassword(sqlite: SqlLike, userSourceId: string): void {
  const row = sqlite.prepare("SELECT raw_json FROM users WHERE source_id = ?").get(userSourceId) as
    | { raw_json?: unknown }
    | undefined;
  if (row) {
    const raw = parseJson(row.raw_json);
    for (const key of SECRET_USER_KEYS) delete raw[key];
    raw.hasPassword = true;
    raw.passwordUpdatedAt = nowIso();
    sqlite
      .prepare("UPDATE users SET raw_json = ? WHERE source_id = ?")
      .run(JSON.stringify(raw), userSourceId);
  }
}

/**
 * Checks a password against a stored hash (scrypt, or a legacy SHA-256 hash from older versions).
 * Also Better Auth's `password.verify` hook. On success, a hash that is legacy or uses old scrypt
 * parameters is replaced with a fresh one.
 */
export function verifyStoredPassword(sqlite: SqlLike, stored: string, password: string): boolean {
  if (stored.startsWith("legacy-sha256$")) {
    const [, salt, hex] = stored.split("$");
    if (!verifyLegacySha256Password(password, salt, hex)) return false;
    if (isKnownDefaultPassword(password)) return false;
  } else if (!verifyPasswordHash(password, stored)) {
    return false;
  } else if (!needsRehash(stored)) {
    return true;
  }
  sqlite
    .prepare("UPDATE auth_account SET password = ?, updated_at = ? WHERE password = ?")
    .run(hashPassword(password), Date.now(), stored);
  return true;
}

/** Verifies a member's password. Upgrades legacy hashes in place on success. */
export function verifyPassword(sqlite: SqlLike, userSourceId: string, password: string): boolean {
  const stored = credentialHash(sqlite, userSourceId);
  if (!stored) {
    // Burn comparable CPU time so response timing does not reveal whether the account has a password.
    verifyPasswordHash(password, dummyHash());
    return false;
  }
  return verifyStoredPassword(sqlite, stored, password);
}

/**
 * One-time copy of passwords from the pre-Better Auth `auth_credentials` table into `auth_account`
 * (hashes are kept as they are, so existing passwords keep working). Runs at startup; only members
 * without a Better Auth credential are copied, so it is idempotent.
 */
export function migrateCredentialsToBetterAuth(sqlite: SqlLike): void {
  const rows = sqlite
    .prepare("SELECT user_source_id, password_hash FROM auth_credentials")
    .all() as Array<{ user_source_id: string; password_hash: string }>;
  for (const row of rows) {
    if (!hasCredential(sqlite, row.user_source_id))
      storeCredential(sqlite, row.user_source_id, row.password_hash);
  }
}

// Computed lazily: Cloudflare Workers forbid random generation at module (global) scope, and it keeps
// an expensive scrypt call out of module import.
let dummyHashValue: string | null = null;
function dummyHash(): string {
  if (!dummyHashValue) dummyHashValue = hashPassword(randomToken(16));
  return dummyHashValue;
}

// ---------------------------------------------------------------------------
// Sessions (Better Auth's `auth_session` rows)
// ---------------------------------------------------------------------------

export type SessionRecord = {
  id: string;
  userSourceId: string;
  createdAt: string;
  expiresAt: string;
};

export function createSession(
  sqlite: SqlLike,
  userSourceId: string,
  userAgent?: string | null,
): { token: string; expiresAt: Date } {
  // The Better Auth user must exist (the directory makes it first: src/server/directory/service.ts).
  const token = betterAuthId();
  const now = Date.now();
  const expiresAt = new Date(now + SESSION_TTL_MS);
  sqlite
    .prepare(
      "INSERT INTO auth_session (id, token, user_id, expires_at, user_agent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      betterAuthId(),
      token,
      userSourceId,
      expiresAt.getTime(),
      (userAgent ?? "").slice(0, 300),
      now,
      now,
    );
  return { token, expiresAt };
}

/**
 * Looks a session up by its token. Returns null for unknown or expired sessions. Extends a session
 * that has less than half its lifetime left (`refreshed` is set: re-send the cookie).
 */
export function getSession(
  sqlite: SqlLike,
  token: string | null | undefined,
): (SessionRecord & { refreshed?: Date }) | null {
  if (!token || token.length < 20 || token.length > 200) return null;
  const row = sqlite
    .prepare("SELECT id, user_id, created_at, expires_at FROM auth_session WHERE token = ?")
    .get(token) as
    | { id: string; user_id: string; created_at: number; expires_at: number }
    | undefined;
  if (!row) return null;
  const expires = Number(row.expires_at);
  if (!Number.isFinite(expires) || expires <= Date.now()) return null;
  const record: SessionRecord & { refreshed?: Date } = {
    id: row.id,
    userSourceId: row.user_id,
    createdAt: new Date(Number(row.created_at)).toISOString(),
    expiresAt: new Date(expires).toISOString(),
  };
  if (expires - Date.now() < SESSION_REFRESH_THRESHOLD_MS) {
    const next = new Date(Date.now() + SESSION_TTL_MS);
    sqlite
      .prepare("UPDATE auth_session SET expires_at = ?, updated_at = ? WHERE id = ?")
      .run(next.getTime(), Date.now(), row.id);
    record.expiresAt = next.toISOString();
    record.refreshed = next;
  }
  return record;
}

export function revokeSession(sqlite: SqlLike, token: string | null | undefined): void {
  if (!token) return;
  sqlite.prepare("DELETE FROM auth_session WHERE token = ?").run(token);
}

/** Revokes every session for a user, optionally keeping the current one. */
export function revokeUserSessions(
  sqlite: SqlLike,
  userSourceId: string,
  exceptToken?: string | null,
): void {
  if (exceptToken) {
    sqlite
      .prepare("DELETE FROM auth_session WHERE user_id = ? AND token != ?")
      .run(userSourceId, exceptToken);
  } else {
    sqlite.prepare("DELETE FROM auth_session WHERE user_id = ?").run(userSourceId);
  }
}

/**
 * A business database's expired rows: rate-limit counters and client portal sessions and links.
 * Its old identity tables (sessions, links) are left alone: since the directory they are kept as
 * the previous version left them, for a rollback (src/server/directory/identity.ts).
 */
export function purgeExpiredAuthRows(sqlite: SqlLike): void {
  sqlite.prepare("DELETE FROM auth_rate_limits WHERE reset_at <= ?").run(Date.now());
  purgeExpiredClientPortalRows(sqlite);
}

/** The directory's expired sessions, verification values, used or expired links and counters. */
export function purgeExpiredIdentityRows(sqlite: SqlLike): void {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  sqlite.prepare("DELETE FROM auth_session WHERE expires_at < ?").run(Date.parse(cutoff));
  sqlite.prepare("DELETE FROM auth_verification WHERE expires_at < ?").run(Date.parse(cutoff));
  sqlite.prepare("DELETE FROM auth_tokens WHERE expires_at < ? OR used_at IS NOT NULL").run(cutoff);
  sqlite.prepare("DELETE FROM auth_rate_limits WHERE reset_at <= ?").run(Date.now());
}

export const DEFAULT_EVENT_RETENTION_DAYS = 365;
export const MAX_EVENT_ROWS = 100_000;
/**
 * Least time a change to a financial record is kept (#171): seven years, the longest of the CRA's
 * six years after the tax year and the IRS's seven years for some records, rounded up to whole
 * leap-year days. A longer APP_EVENTS_RETENTION_DAYS keeps them longer; 0 keeps them forever.
 */
export const FINANCIAL_AUDIT_RETENTION_DAYS = 7 * 366;

/**
 * SQL true for an event the Audit Log keeps as long as the books: a change to a financial record
 * (its payload has `audit`, #171), and changes to settings (lock dates, tax and account settings),
 * the business profile, bank accounts, feeds and transactions (manual and reconnect syncs too),
 * and team members and their permissions (#976). Routine events (sign-ins, the daily automatic
 * bank sync, notifications) follow the shorter retention.
 */
const IS_FINANCIAL_AUDIT = `((CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.audit.action') END) IS NOT NULL
  OR type LIKE 'settings.%' OR type LIKE 'team_members.%' OR type LIKE 'business_profile.%'
  OR type LIKE 'bankConnections.%' OR type LIKE 'bankTransactions.%'
  OR (type LIKE 'banking.%' AND NOT (type = 'banking.sync'
    AND coalesce(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.automatic') END, 0) = 1)))`;

/**
 * Security advisory events are kept alongside `notification_alerts` (never pruned), so
 * GET /api/system/update keeps flagging an unpatched release past event retention or the row cap.
 */
const IS_ROUTINE_EVENT = `NOT (${IS_FINANCIAL_AUDIT}) AND type != 'security.advisory_published'`;

/**
 * Retention for `app_events` (the activity/notification log): deletes routine events older than
 * `retentionDays` (0 keeps them forever), caps routine events at `maxRows`, and drops read markers
 * for events that no longer exist. Changes to financial records are kept apart from both rules:
 * at least FINANCIAL_AUDIT_RETENTION_DAYS (or `retentionDays` if longer), and never by the row cap.
 * Published security advisories are kept so the update banner keeps warning until updated.
 * Returns the number of events deleted.
 */
export function pruneAppEvents(
  sqlite: SqlLike,
  opts: { retentionDays?: number; maxRows?: number; now?: Date } = {},
): number {
  const retentionDays = opts.retentionDays ?? DEFAULT_EVENT_RETENTION_DAYS;
  const maxRows = opts.maxRows ?? MAX_EVENT_ROWS;
  const now = (opts.now ?? new Date()).getTime();
  const cutoffFor = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
  // Counted with SELECT first: the Worker's SQLite adapter does not report `changes`.
  const count = (sql: string, ...params: unknown[]) =>
    Number((sqlite.prepare(sql).get(...params) as { n?: number } | undefined)?.n ?? 0);
  const deleteWhere = (where: string, ...params: unknown[]) => {
    const n = count(`SELECT COUNT(*) AS n FROM app_events WHERE ${where}`, ...params);
    if (n > 0) sqlite.prepare(`DELETE FROM app_events WHERE ${where}`).run(...params);
    return n;
  };
  let deleted = 0;
  if (retentionDays > 0) {
    deleted += deleteWhere(`received_at < ? AND ${IS_ROUTINE_EVENT}`, cutoffFor(retentionDays));
    deleted += deleteWhere(
      `received_at < ? AND ${IS_FINANCIAL_AUDIT}`,
      cutoffFor(Math.max(retentionDays, FINANCIAL_AUDIT_RETENTION_DAYS)),
    );
  }
  if (maxRows > 0) {
    const total = count(`SELECT COUNT(*) AS n FROM app_events WHERE ${IS_ROUTINE_EVENT}`);
    if (total > maxRows) {
      sqlite
        .prepare(
          `DELETE FROM app_events WHERE ${IS_ROUTINE_EVENT} AND id <= (SELECT id FROM app_events WHERE ${IS_ROUTINE_EVENT} ORDER BY id DESC LIMIT 1 OFFSET ?)`,
        )
        .run(maxRows);
      deleted += total - maxRows;
    }
  }
  if (deleted > 0) {
    sqlite
      .prepare("DELETE FROM notification_reads WHERE event_id NOT IN (SELECT id FROM app_events)")
      .run();
  }
  return deleted;
}

// ---------------------------------------------------------------------------
// Single-use tokens (password reset / team invite)
// ---------------------------------------------------------------------------

export type TokenPurpose = "reset" | "invite";

export function createUserToken(
  sqlite: SqlLike,
  userSourceId: string,
  purpose: TokenPurpose,
  replaceExisting = true,
): { token: string; expiresAt: Date } {
  const token = randomToken(32);
  const ttl = purpose === "invite" ? INVITE_TOKEN_TTL_MS : RESET_TOKEN_TTL_MS;
  const expiresAt = new Date(Date.now() + ttl);
  // Only one live token per user and purpose (unless the caller scopes replacements per business).
  if (replaceExisting) {
    sqlite
      .prepare("DELETE FROM auth_tokens WHERE user_source_id = ? AND purpose = ?")
      .run(userSourceId, purpose);
  }
  sqlite
    .prepare(
      "INSERT INTO auth_tokens (token_hash, user_source_id, purpose, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(sha256Hex(token), userSourceId, purpose, nowIso(), expiresAt.toISOString());
  return { token, expiresAt };
}

/** Validates and consumes a single-use token. Returns the user id and purpose, or null. */
export function consumeUserToken(
  sqlite: SqlLike,
  token: string,
): { userSourceId: string; purpose: TokenPurpose } | null {
  if (!token || token.length < 20 || token.length > 200) return null;
  const tokenHash = sha256Hex(token);
  const row = sqlite
    .prepare(
      "SELECT user_source_id, purpose, expires_at, used_at FROM auth_tokens WHERE token_hash = ?",
    )
    .get(tokenHash) as
    | { user_source_id: string; purpose: TokenPurpose; expires_at: string; used_at: string | null }
    | undefined;
  if (!row || row.used_at) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;
  sqlite
    .prepare("UPDATE auth_tokens SET used_at = ? WHERE token_hash = ?")
    .run(nowIso(), tokenHash);
  return { userSourceId: row.user_source_id, purpose: row.purpose };
}

/** Checks a token without consuming it (used to show the "set password" form). */
export function peekUserToken(
  sqlite: SqlLike,
  token: string,
): { userSourceId: string; purpose: TokenPurpose } | null {
  if (!token || token.length < 20 || token.length > 200) return null;
  const row = sqlite
    .prepare(
      "SELECT user_source_id, purpose, expires_at, used_at FROM auth_tokens WHERE token_hash = ?",
    )
    .get(sha256Hex(token)) as
    | { user_source_id: string; purpose: TokenPurpose; expires_at: string; used_at: string | null }
    | undefined;
  if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) return null;
  return { userSourceId: row.user_source_id, purpose: row.purpose };
}

export function deleteUserAuthData(sqlite: SqlLike, userSourceId: string): void {
  sqlite.prepare("DELETE FROM auth_credentials WHERE user_source_id = ?").run(userSourceId);
  sqlite.prepare("DELETE FROM auth_tokens WHERE user_source_id = ?").run(userSourceId);
  revokeUserApiTokens(sqlite, userSourceId);
  // Better Auth identity: connected apps first (they reference the user), then the user, which
  // takes sessions, credentials and two-factor secrets with it.
  for (const table of ["oauth_access_token", "oauth_refresh_token", "oauth_consent"])
    sqlite.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(userSourceId);
  sqlite.prepare("UPDATE oauth_client SET user_id = NULL WHERE user_id = ?").run(userSourceId);
  sqlite.prepare("DELETE FROM auth_user WHERE id = ?").run(userSourceId);
}

// ---------------------------------------------------------------------------
// Personal access tokens (API / MCP bearer tokens)
// ---------------------------------------------------------------------------

export const API_TOKEN_PREFIX = "fbos_";
const API_TOKEN_LAST_USED_THROTTLE_MS = 60_000;

export type ApiTokenRecord = {
  id: string;
  userSourceId: string;
  name: string;
  tokenPrefix: string;
  readOnly: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
};

type ApiTokenRow = {
  id: string;
  user_source_id: string;
  name: string;
  token_prefix: string;
  read_only: number;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at?: string | null;
};

function toApiTokenRecord(row: ApiTokenRow): ApiTokenRecord {
  return {
    id: row.id,
    userSourceId: row.user_source_id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    readOnly: Boolean(row.read_only),
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
  };
}

export function createApiToken(
  sqlite: SqlLike,
  userSourceId: string,
  opts: { name: string; readOnly?: boolean; expiresInDays?: number | null; businessId?: string },
): { token: string; record: ApiTokenRecord } {
  const id = `tok_${randomToken(12)}`;
  const token = `${API_TOKEN_PREFIX}${randomToken(32)}`;
  const tokenPrefix = token.slice(0, API_TOKEN_PREFIX.length + 8);
  const createdAt = nowIso();
  const expiresAt =
    opts.expiresInDays && opts.expiresInDays > 0
      ? new Date(Date.now() + opts.expiresInDays * 24 * 60 * 60 * 1000).toISOString()
      : null;
  const readOnly = Boolean(opts.readOnly);
  const name = opts.name.trim().slice(0, 100) || "MCP Token";

  const values = [
    id,
    sha256Hex(token),
    tokenPrefix,
    userSourceId,
    name,
    readOnly ? 1 : 0,
    createdAt,
    expiresAt,
  ];
  // The directory's tokens belong to one business (src/server/directory/schema.ts).
  if (opts.businessId)
    sqlite
      .prepare(
        `INSERT INTO auth_api_tokens (id, token_hash, token_prefix, user_source_id, name, read_only, created_at, expires_at, business_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(...values, opts.businessId);
  else
    sqlite
      .prepare(
        `INSERT INTO auth_api_tokens (id, token_hash, token_prefix, user_source_id, name, read_only, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(...values);

  return {
    token,
    record: {
      id,
      userSourceId,
      name,
      tokenPrefix,
      readOnly,
      createdAt,
      lastUsedAt: null,
      expiresAt,
    },
  };
}

/** Looks up a personal access token by raw value. Returns null if unknown, revoked, or expired. */
export function getApiToken(
  sqlite: SqlLike,
  token: string | null | undefined,
): ApiTokenRecord | null {
  if (!token || !token.startsWith(API_TOKEN_PREFIX) || token.length < 24 || token.length > 200)
    return null;
  const tokenHash = sha256Hex(token);
  const row = sqlite
    .prepare(
      `SELECT id, user_source_id, name, token_prefix, read_only, created_at, last_used_at, expires_at, revoked_at
       FROM auth_api_tokens WHERE token_hash = ?`,
    )
    .get(tokenHash) as ApiTokenRow | undefined;
  if (!row || row.revoked_at) return null;
  if (row.expires_at) {
    const expires = Date.parse(row.expires_at);
    if (!Number.isFinite(expires) || expires <= Date.now()) return null;
  }
  const now = Date.now();
  const lastUsed = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  let lastUsedAt = row.last_used_at;
  if (!lastUsed || now - lastUsed >= API_TOKEN_LAST_USED_THROTTLE_MS) {
    lastUsedAt = new Date(now).toISOString();
    sqlite
      .prepare("UPDATE auth_api_tokens SET last_used_at = ? WHERE id = ?")
      .run(lastUsedAt, row.id);
  }
  return toApiTokenRecord({ ...row, last_used_at: lastUsedAt });
}

export function listApiTokens(sqlite: SqlLike, userSourceId: string): ApiTokenRecord[] {
  const rows = sqlite
    .prepare(
      `SELECT id, user_source_id, name, token_prefix, read_only, created_at, last_used_at, expires_at
       FROM auth_api_tokens
       WHERE user_source_id = ? AND revoked_at IS NULL
       ORDER BY created_at DESC`,
    )
    .all(userSourceId) as ApiTokenRow[];
  const now = Date.now();
  return rows
    .filter((row) => !row.expires_at || Date.parse(row.expires_at) > now)
    .map(toApiTokenRecord);
}

export function revokeApiToken(sqlite: SqlLike, userSourceId: string, id: string): boolean {
  const existing = sqlite
    .prepare(
      "SELECT id FROM auth_api_tokens WHERE id = ? AND user_source_id = ? AND revoked_at IS NULL",
    )
    .get(id, userSourceId) as { id?: string } | undefined;
  if (!existing) return false;
  sqlite
    .prepare("UPDATE auth_api_tokens SET revoked_at = ? WHERE id = ? AND user_source_id = ?")
    .run(nowIso(), id, userSourceId);
  return true;
}

export function revokeUserApiTokens(sqlite: SqlLike, userSourceId: string): void {
  sqlite
    .prepare(
      "UPDATE auth_api_tokens SET revoked_at = ? WHERE user_source_id = ? AND revoked_at IS NULL",
    )
    .run(nowIso(), userSourceId);
}

// ---------------------------------------------------------------------------
// Public share tokens (invoice / estimate / checkout-link portal URLs)
// ---------------------------------------------------------------------------

export type PublicEntityType =
  | "invoice"
  /**
   * A second link to an invoice, for a client-portal team member limited to invoices and estimates
   * (#555): it opens the same page, without the payment records. The server knows the scope from
   * the token itself, since the portal cookie doesn't reach the share page's routes.
   */
  | "invoice_limited"
  | "estimate"
  | "checkout_link"
  | "agreement_signer";

/** The token types an entity type's lookups and revocations also cover. */
function tokenTypesOf(entityType: PublicEntityType): PublicEntityType[] {
  return entityType === "invoice" ? ["invoice", "invoice_limited"] : [entityType];
}

export function getOrCreatePublicToken(
  sqlite: SqlLike,
  entityType: PublicEntityType,
  entitySourceId: string,
): string {
  const existing = sqlite
    .prepare("SELECT token FROM public_tokens WHERE entity_type = ? AND entity_source_id = ?")
    .get(entityType, entitySourceId) as { token?: string } | undefined;
  if (existing?.token) return existing.token;
  // A business other than #1 starts its tokens with its id (src/server/business-context.ts).
  const token = `${publicTokenPrefix(sqlite)}${randomToken(24)}`; // 192 bits
  sqlite
    .prepare(
      "INSERT INTO public_tokens (token, entity_type, entity_source_id, created_at) VALUES (?, ?, ?, ?)",
    )
    .run(token, entityType, entitySourceId, nowIso());
  return token;
}

export function resolvePublicToken(
  sqlite: SqlLike,
  entityType: PublicEntityType,
  token: string,
): string | null {
  if (!token || token.length < 16 || token.length > 200) return null;
  // An invoice's limited link opens the invoice too: isLimitedInvoiceToken says what it leaves out.
  const types = tokenTypesOf(entityType);
  const row = sqlite
    .prepare(
      `SELECT entity_source_id FROM public_tokens WHERE token = ? AND entity_type IN (${types.map(() => "?").join(", ")})`,
    )
    .get(token, ...types) as { entity_source_id?: string } | undefined;
  return row?.entity_source_id ?? null;
}

/** Whether this is an invoice's limited link (see PublicEntityType): its page has no payment records. */
export function isLimitedInvoiceToken(sqlite: SqlLike, token: string): boolean {
  if (!token || token.length < 16 || token.length > 200) return false;
  return Boolean(
    sqlite
      .prepare("SELECT 1 AS hit FROM public_tokens WHERE token = ? AND entity_type = ?")
      .get(token, "invoice_limited"),
  );
}

export function revokePublicToken(
  sqlite: SqlLike,
  entityType: PublicEntityType,
  entitySourceId: string,
): void {
  // Revoking an invoice's link revokes its limited link with it.
  for (const type of tokenTypesOf(entityType))
    sqlite
      .prepare("DELETE FROM public_tokens WHERE entity_type = ? AND entity_source_id = ?")
      .run(type, entitySourceId);
}

// ---------------------------------------------------------------------------
// Per-user notification read state
// ---------------------------------------------------------------------------

export function listReadNotificationIds(
  sqlite: SqlLike,
  userSourceId: string,
  eventIds: number[],
): Set<number> {
  if (eventIds.length === 0) return new Set();
  const rows = sqlite
    .prepare(
      `SELECT event_id FROM notification_reads WHERE user_source_id = ? AND event_id IN ${JSON_LIST_SQL}`,
    )
    .all(userSourceId, jsonListParam(eventIds)) as Array<{ event_id: number }>;
  return new Set(rows.map((r) => Number(r.event_id)));
}

export function markNotificationsRead(
  sqlite: SqlLike,
  userSourceId: string,
  eventIds: number[],
): void {
  const stmt = sqlite.prepare(
    "INSERT INTO notification_reads (user_source_id, event_id, read_at) VALUES (?, ?, ?) ON CONFLICT(user_source_id, event_id) DO NOTHING",
  );
  const now = nowIso();
  for (const id of eventIds) {
    if (Number.isInteger(id)) stmt.run(userSourceId, id, now);
  }
}

export function markNotificationsUnread(
  sqlite: SqlLike,
  userSourceId: string,
  eventIds: number[],
): void {
  const stmt = sqlite.prepare(
    "DELETE FROM notification_reads WHERE user_source_id = ? AND event_id = ?",
  );
  for (const id of eventIds) {
    if (Number.isInteger(id)) stmt.run(userSourceId, id);
  }
}

// ---------------------------------------------------------------------------
// Stripe event idempotency
// ---------------------------------------------------------------------------

/** Returns true if the event was newly recorded (i.e. not processed before). */
export function recordStripeEventOnce(sqlite: SqlLike, id: string, type: string): boolean {
  const existing = sqlite.prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?").get(id);
  if (existing) return false;
  sqlite
    .prepare("INSERT INTO stripe_events (id, type, processed_at) VALUES (?, ?, ?)")
    .run(id, type, nowIso());
  return true;
}

// ---------------------------------------------------------------------------
// Rate limiting (in-memory, per process / per Durable Object instance)
// ---------------------------------------------------------------------------

/**
 * Kept per database (perDatabase, keyed by the handle the caller passes, normally `ctx.sqlite`): one
 * business's traffic never uses up another's limits when their Durable Objects share an isolate.
 */
const rateBucketsOf = perDatabase(() => new Map<string, { count: number; resetAt: number }>());
/** When each map may next be swept for finished windows. */
const nextSweepOf = perDatabase(() => ({ at: 0 }));

/** Buckets kept per database, at most. */
export const MAX_RATE_BUCKETS = 10_000;

/**
 * Keeps a full map in bounds without scanning it on every request: finished windows are swept at
 * most once a second, and when that isn't enough the oldest tenth of the buckets is dropped, so the
 * next thousand new keys cost nothing.
 */
function makeRoom(scope: object, rateBuckets: Map<string, unknown>, now: number) {
  const sweep = nextSweepOf(scope);
  if (now >= sweep.at) {
    sweep.at = now + 1000;
    for (const [k, v] of rateBuckets as Map<string, { resetAt: number }>)
      if (v.resetAt <= now) rateBuckets.delete(k);
  }
  if (rateBuckets.size < MAX_RATE_BUCKETS) return;
  let drop = rateBuckets.size - Math.floor(MAX_RATE_BUCKETS * 0.9);
  for (const k of rateBuckets.keys()) {
    if (drop-- <= 0) break;
    rateBuckets.delete(k);
  }
}

/** Fixed-window limiter. Returns true when the request is allowed. */
export function rateLimit(scope: object, key: string, limit: number, windowMs: number): boolean {
  const rateBuckets = rateBucketsOf(scope);
  const now = Date.now();
  if (rateBuckets.size >= MAX_RATE_BUCKETS && !rateBuckets.has(key))
    makeRoom(scope, rateBuckets, now);
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= limit;
}

/** True when `key` has used up its `limit` in the current window (counts nothing). */
export function rateLimitReached(scope: object, key: string, limit: number): boolean {
  const bucket = rateBucketsOf(scope).get(key);
  return Boolean(bucket && bucket.resetAt > Date.now() && bucket.count >= limit);
}

export function resetRateLimit(scope: object, key: string): void {
  rateBucketsOf(scope).delete(key);
}

// ---------------------------------------------------------------------------
// Durable rate limiting (SQLite): sign-in, two-factor, password reset and setup counters
// ---------------------------------------------------------------------------

/** What a durable limit check found: allowed or not, and when the window ends. */
export type RateLimitResult = { allowed: boolean; retryAfterMs: number };

const rateKeyHash = (key: string) => sha256Hex(`rate:${key}`);

/**
 * Fixed-window limiter kept in the database, so the count survives the Durable Object restarting
 * or being evicted (the in-memory `rateLimit` starts again from zero). Used for the counters an
 * attacker would otherwise reset by waiting for a restart: sign-in per IP and per account,
 * two-factor codes, password reset and first-run setup. Rows are purged once their window ends
 * (purgeExpiredAuthRows).
 */
export function durableRateLimit(
  sqlite: SqlLike,
  key: string,
  limit: number,
  windowMs: number,
  /** How many uses this call counts for (an MCP batch counts each message). */
  weight = 1,
): RateLimitResult {
  const now = Date.now();
  const hash = rateKeyHash(key);
  const row = sqlite
    .prepare("SELECT count, reset_at FROM auth_rate_limits WHERE key_hash = ?")
    .get(hash) as { count: number; reset_at: number } | undefined;
  if (!row || Number(row.reset_at) <= now) {
    sqlite
      .prepare(
        "INSERT INTO auth_rate_limits (key_hash, count, reset_at) VALUES (?, ?, ?) ON CONFLICT(key_hash) DO UPDATE SET count = excluded.count, reset_at = excluded.reset_at",
      )
      .run(hash, weight, now + windowMs);
    return { allowed: weight <= limit, retryAfterMs: weight <= limit ? 0 : windowMs };
  }
  const count = Number(row.count) + weight;
  sqlite.prepare("UPDATE auth_rate_limits SET count = ? WHERE key_hash = ?").run(count, hash);
  return { allowed: count <= limit, retryAfterMs: Number(row.reset_at) - now };
}

/** True when `key` has used up its `limit` in the current window (counts nothing). */
export function durableRateLimitReached(
  sqlite: SqlLike,
  key: string,
  limit: number,
): RateLimitResult {
  const row = sqlite
    .prepare("SELECT count, reset_at FROM auth_rate_limits WHERE key_hash = ?")
    .get(rateKeyHash(key)) as { count: number; reset_at: number } | undefined;
  const now = Date.now();
  if (!row || Number(row.reset_at) <= now || Number(row.count) < limit)
    return { allowed: true, retryAfterMs: 0 };
  return { allowed: false, retryAfterMs: Number(row.reset_at) - now };
}

export function resetDurableRateLimit(sqlite: SqlLike, key: string): void {
  sqlite.prepare("DELETE FROM auth_rate_limits WHERE key_hash = ?").run(rateKeyHash(key));
}

/** "Try again in 12 minutes." for a lockout message (at least one minute). */
export function retryAfterText(retryAfterMs: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfterMs / 60_000));
  return `Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}
