/**
 * Restore points: bookmarks of the database Durable Object's point-in-time recovery (PITR).
 *
 * Cloudflare keeps 30 days of history for every SQLite-backed Durable Object. A bookmark names a
 * moment in it (`ctx.storage.getCurrentBookmark()`); `ctx.storage.onNextSessionRestoreBookmark()`
 * makes the object's next start restore the whole database to that moment, and `ctx.abort()`
 * restarts it. That call returns a bookmark for the moment just before the restore, so a restore
 * can be undone. See https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api
 *
 * - Before the Durable Object runs pending migrations (an update), it saves a restore point with
 *   the old and new schema versions (src/server/runtime/database-do.ts).
 * - Before a backup file is restored from Settings → Backups, another one.
 * - A restore records the bookmark it returned, as an "undo" point.
 * - "Restore to a moment" (Settings → Backups) asks Cloudflare for the bookmark nearest any time
 *   in the last 30 days (`ctx.storage.getBookmarkForTime()`) and restores that the same way.
 *
 * Only this business's Durable Object is restored: the login directory (members' sign-in data,
 * another object) is never rolled back, like every restore point.
 *
 * The `restore_points` table is created at start-up, before migrations run (not by a migration),
 * so the restore point for the first migration can be saved. It isn't part of backups: bookmarks
 * belong to this Durable Object only. Restoring a bookmark also restores this table to that
 * moment, so a restore carries the list over (`applyRestoreCarry`).
 *
 * PITR isn't available in local development (there's no durable change log): there, and in tests
 * without a fake, no restore points are made and restores answer 501.
 */
import { perDatabase } from "../runtime/per-database";
import type { MigratableDatabase } from "../../db/migrations";
import { schemaStatus } from "../../db/migrations";
import { APP_NAME } from "../../shared/app-info";

export type PitrStorage = {
  getCurrentBookmark(): Promise<string>;
  onNextSessionRestoreBookmark(bookmark: string): Promise<string>;
  /** A bookmark for about that moment, which must be within the last 30 days. */
  getBookmarkForTime?(timestamp: number | Date): Promise<string>;
};

/** Cloudflare keeps 30 days of history: older bookmarks can't be restored. */
export const PITR_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export const RESTORE_POINTS_TABLE = "restore_points";

/** The PITR API of each database's Durable Object storage (perDatabase, keyed by its sqlite handle). */
const pitrOf = perDatabase<{ pitr: PitrStorage | null }>(() => ({ pitr: null }));

/**
 * The Durable Object's storage (`ctx.storage`) for this database, when it has the PITR API. Kept
 * with the database, not the isolate: several Durable Objects can share one isolate, and a restore
 * point must be taken from (and restored to) this database's own object.
 */
export function configurePitr(
  sqlite: object,
  storage: Partial<PitrStorage> | null | undefined,
): void {
  pitrOf(sqlite).pitr =
    storage &&
    typeof storage.getCurrentBookmark === "function" &&
    typeof storage.onNextSessionRestoreBookmark === "function"
      ? (storage as PitrStorage)
      : null;
}

function pitrFor(sqlite: object | null | undefined): PitrStorage | null {
  return sqlite ? pitrOf(sqlite).pitr : null;
}

export function pitrConfigured(sqlite: object | null | undefined): boolean {
  return pitrFor(sqlite) !== null;
}

export class PitrUnavailableError extends Error {
  readonly status = 501;
  constructor() {
    super(
      "Restore points need Cloudflare's point-in-time recovery, which isn't available in local development.",
    );
    this.name = "PitrUnavailableError";
  }
}

export type RestorePointKind = "update" | "before_restore" | "undo";

export type RestorePoint = {
  id: number;
  bookmark: string;
  kind: RestorePointKind;
  schemaFrom: number | null;
  schemaTo: number | null;
  appVersion: string | null;
  note: string | null;
  createdAt: string;
  /** For an "update" point: when start-up finished that update's migrations. Null until then. */
  completedAt?: string | null;
};

const DDL = `CREATE TABLE IF NOT EXISTS ${RESTORE_POINTS_TABLE} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bookmark TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  schema_from INTEGER,
  schema_to INTEGER,
  app_version TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
)`;

/** Databases whose table is known to be up to date (checked once per handle). */
const ensured = new WeakSet<object>();

export function ensureRestorePointsTable(sqlite: MigratableDatabase): void {
  if (ensured.has(sqlite)) return;
  sqlite.exec(DDL);
  // The table isn't made by a migration: add columns added since it was first created.
  const columns = (
    sqlite.prepare(`PRAGMA table_info(${RESTORE_POINTS_TABLE})`).all() as Array<{ name: string }>
  ).map((c) => c.name);
  if (!columns.includes("completed_at"))
    sqlite.exec(`ALTER TABLE ${RESTORE_POINTS_TABLE} ADD COLUMN completed_at TEXT`);
  ensured.add(sqlite);
}

type Row = {
  id: number;
  bookmark: string;
  kind: string;
  schema_from: number | null;
  schema_to: number | null;
  app_version: string | null;
  note: string | null;
  created_at: string;
  completed_at: string | null;
};

function toPoint(row: Row): RestorePoint {
  return {
    id: Number(row.id),
    bookmark: row.bookmark,
    kind: row.kind as RestorePointKind,
    schemaFrom: row.schema_from === null ? null : Number(row.schema_from),
    schemaTo: row.schema_to === null ? null : Number(row.schema_to),
    appVersion: row.app_version,
    note: row.note,
    createdAt: row.created_at,
    completedAt: row.completed_at ?? null,
  };
}

/**
 * Saves a restore point (a bookmark already saved is kept as it is, apart from gaining a
 * completion time it didn't have).
 */
export function recordRestorePoint(
  sqlite: MigratableDatabase,
  point: Omit<RestorePoint, "id">,
): RestorePoint | null {
  ensureRestorePointsTable(sqlite);
  sqlite
    .prepare(
      `INSERT INTO ${RESTORE_POINTS_TABLE} (bookmark, kind, schema_from, schema_to, app_version, note, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (bookmark) DO UPDATE SET completed_at = COALESCE(completed_at, excluded.completed_at)`,
    )
    .run(
      point.bookmark,
      point.kind,
      point.schemaFrom,
      point.schemaTo,
      point.appVersion,
      point.note,
      point.createdAt,
      point.completedAt ?? null,
    );
  const row = sqlite
    .prepare(`SELECT * FROM ${RESTORE_POINTS_TABLE} WHERE bookmark = ?`)
    .all(point.bookmark)[0] as Row | undefined;
  return row ? toPoint(row) : null;
}

/** Newest first. */
export function listRestorePoints(sqlite: MigratableDatabase, limit = 100): RestorePoint[] {
  ensureRestorePointsTable(sqlite);
  return (
    sqlite
      .prepare(`SELECT * FROM ${RESTORE_POINTS_TABLE} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(limit) as Row[]
  ).map(toPoint);
}

export function getRestorePoint(sqlite: MigratableDatabase, id: number): RestorePoint | null {
  ensureRestorePointsTable(sqlite);
  const row = sqlite.prepare(`SELECT * FROM ${RESTORE_POINTS_TABLE} WHERE id = ?`).all(id)[0] as
    | Row
    | undefined;
  return row ? toPoint(row) : null;
}

/**
 * The newest unbroken run of not-yet-completed "update" points whose target schema is this
 * build's latest, newest first.
 */
function currentUpdateRun(sqlite: MigratableDatabase): RestorePoint[] {
  const { latest } = schemaStatus(sqlite);
  const run: RestorePoint[] = [];
  for (const point of listRestorePoints(sqlite, 100)) {
    if (point.kind !== "update" || point.schemaTo !== latest || point.completedAt) break;
    run.push(point);
  }
  return run;
}

/**
 * The restore point saved before THIS update, while it hasn't completed: the earliest "update"
 * point whose target schema is this build's latest migration (`schemaTo`). Only the newest
 * unbroken run of such points counts: a restore (its "undo" point), a backup restore, an update to
 * another version or a completed update (`markUpdateCompleted`) ends it, so an earlier attempt at
 * the same update is never offered. Null when this update saved none or already completed (#116):
 * an older update's point is never offered in its place.
 *
 * The earliest, not the newest: start-up runs again while the object sits in recovery, and by
 * then some of the update's migrations may have committed.
 */
export function updateRestorePoint(sqlite: MigratableDatabase): RestorePoint | null {
  // A completed update ends the run: its point is never offered for a later start-up error.
  return currentUpdateRun(sqlite).at(-1) ?? null;
}

/**
 * After start-up has run every migration: marks this update's restore points completed, so
 * recovery never offers them for a later, unrelated start-up failure. Never throws.
 */
export function markUpdateCompleted(sqlite: MigratableDatabase, now = new Date()): void {
  try {
    if (schemaStatus(sqlite).pending.length) return;
    for (const { id } of currentUpdateRun(sqlite))
      sqlite
        .prepare(`UPDATE ${RESTORE_POINTS_TABLE} SET completed_at = ? WHERE id = ?`)
        .run(now.toISOString(), id);
  } catch (err) {
    console.error(`[${APP_NAME}] Couldn't mark the update's restore point completed`, err);
  }
}

/** Whether Cloudflare still has the history for this point (30 days). */
export function isRestorable(point: Pick<RestorePoint, "createdAt">, now = Date.now()): boolean {
  const at = Date.parse(point.createdAt);
  return Number.isFinite(at) && now - at < PITR_WINDOW_MS;
}

async function currentBookmark(sqlite: object): Promise<string | null> {
  const pitr = pitrFor(sqlite);
  if (!pitr) return null;
  try {
    return await pitr.getCurrentBookmark();
  } catch (err) {
    // Local development: the API exists but there is no change log to bookmark.
    console.warn(
      `[${APP_NAME}] No restore point: point-in-time recovery is unavailable here (${err instanceof Error ? err.message : String(err)}).`,
    );
    return null;
  }
}

/**
 * Before migrations: saves a restore point when there are migrations to run on an existing
 * database. Returns it, or null (nothing pending, a new database, or no PITR). Never throws.
 */
export async function createUpdateRestorePoint(
  sqlite: MigratableDatabase,
  appVersion: string,
): Promise<RestorePoint | null> {
  try {
    const status = schemaStatus(sqlite);
    // A new database has nothing to go back to.
    if (!status.pending.length || status.current === 0) return null;
    ensureRestorePointsTable(sqlite);
    // Start-up runs again while the object sits in recovery: keep the point from before the update,
    // not one of a half-updated database (#116).
    const existing = updateRestorePoint(sqlite);
    if (existing) return existing;
    const bookmark = await currentBookmark(sqlite);
    if (!bookmark) return null;
    const point = recordRestorePoint(sqlite, {
      bookmark,
      kind: "update",
      schemaFrom: status.current,
      schemaTo: status.latest,
      appVersion,
      note: `Before updating the database from version ${status.current} to ${status.latest}`,
      createdAt: new Date().toISOString(),
    });
    console.log(
      `[${APP_NAME}] Saved a restore point before updating the database from version ${status.current} to ${status.latest}.`,
    );
    return point;
  } catch (err) {
    console.error(`[${APP_NAME}] Couldn't save a restore point before the update`, err);
    return null;
  }
}

/** A restore point now (before restoring a backup file). Null without PITR. */
export async function createRestorePoint(
  sqlite: MigratableDatabase,
  kind: RestorePointKind,
  note: string,
  appVersion: string,
): Promise<RestorePoint | null> {
  ensureRestorePointsTable(sqlite);
  const bookmark = await currentBookmark(sqlite);
  if (!bookmark) return null;
  const { current } = schemaStatus(sqlite);
  return recordRestorePoint(sqlite, {
    bookmark,
    kind,
    schemaFrom: current,
    schemaTo: current,
    appVersion,
    note,
    createdAt: new Date().toISOString(),
  });
}

/** What a restore goes back to: a saved restore point, or a moment picked in Settings → Backups. */
export type RestoreTarget =
  | RestorePoint
  | { id: null; kind: "moment"; bookmark: string; createdAt: string };

function isPitrUnavailable(err: unknown): boolean {
  // workerd in local development: "storage back-end does not implement point-in-time recovery".
  return /point-in-time recovery/i.test(err instanceof Error ? err.message : "");
}

/**
 * The bookmark Cloudflare has for about `at` (`ctx.storage.getBookmarkForTime`). `at` must be in
 * the last 30 days; the caller checks. Throws PitrUnavailableError without PITR.
 */
export async function bookmarkForTime(sqlite: object, at: Date): Promise<RestoreTarget> {
  const pitr = pitrFor(sqlite);
  if (!pitr || typeof pitr.getBookmarkForTime !== "function") throw new PitrUnavailableError();
  let bookmark: string;
  try {
    bookmark = await pitr.getBookmarkForTime(at.getTime());
  } catch (err) {
    if (isPitrUnavailable(err)) throw new PitrUnavailableError();
    throw err;
  }
  return { id: null, kind: "moment", bookmark, createdAt: at.toISOString() };
}

/** What a restore carries over to the restarted object, whose database no longer has it. */
export type RestoreCarry = {
  /**
   * The object that scheduled the restore: only it restarts and takes the carry (a carry handed to
   * another business's object is refused, see FreshbosDatabaseDO.afterRestore).
   */
  doName: string;
  /** Every restore point known before the restore (the restore rolls the table back too). */
  points: RestorePoint[];
  /** The bookmark for the moment before the restore: restoring it undoes the restore. */
  undo: Omit<RestorePoint, "id"> | null;
  /** The activity log entry for the restore. */
  event: { type: string; payload: Record<string, unknown> } | null;
};

/**
 * Makes the Durable Object's next start restore `point`. The caller then restarts it
 * (`ctx.abort()`) and, on the restarted object, calls `applyRestoreCarry` with the result.
 */
export async function scheduleRestore(
  sqlite: MigratableDatabase,
  point: RestoreTarget,
  details: { appVersion: string; by: string | null; reason: string; doName: string },
): Promise<RestoreCarry> {
  const pitr = pitrFor(sqlite);
  if (!pitr) throw new PitrUnavailableError();
  const points = listRestorePoints(sqlite, 100);
  const { current } = schemaStatus(sqlite);
  let undoBookmark: string;
  try {
    undoBookmark = await pitr.onNextSessionRestoreBookmark(point.bookmark);
  } catch (err) {
    if (isPitrUnavailable(err)) throw new PitrUnavailableError();
    throw err;
  }
  const at = new Date().toISOString();
  console.warn(
    `[${APP_NAME}] Restoring the database to ${point.id === null ? "the moment" : `restore point ${point.id}`} (${point.createdAt}). To undo it, restore bookmark ${undoBookmark}.`,
  );
  return {
    doName: details.doName,
    points,
    undo: {
      bookmark: undoBookmark,
      kind: "undo",
      schemaFrom: current,
      schemaTo: current,
      appVersion: details.appVersion,
      note: `Undo the restore of ${at.slice(0, 16).replace("T", " ")} UTC (to ${point.createdAt.slice(0, 16).replace("T", " ")} UTC)`,
      createdAt: at,
    },
    event:
      point.id === null
        ? {
            type: "backup.restored_to_moment",
            payload: { moment: point.createdAt, reason: details.reason, userSourceId: details.by },
          }
        : {
            type: "backup.restore_point_restored",
            payload: {
              restorePointId: point.id,
              restorePointKind: point.kind,
              restorePointCreatedAt: point.createdAt,
              reason: details.reason,
              userSourceId: details.by,
            },
          },
  };
}

/** On the restarted object: puts the restore points list back and records the restore. */
export function applyRestoreCarry(
  sqlite: MigratableDatabase,
  carry: RestoreCarry,
  recordEvent?: (type: string, source: string, payload: Record<string, unknown>) => void,
): void {
  ensureRestorePointsTable(sqlite);
  // Oldest first, so ids keep their order.
  for (const p of [...carry.points].reverse()) {
    const { id: _id, ...rest } = p;
    recordRestorePoint(sqlite, rest);
  }
  if (carry.undo) recordRestorePoint(sqlite, carry.undo);
  if (carry.event && recordEvent) {
    try {
      recordEvent(carry.event.type, "backups", carry.event.payload);
    } catch (err) {
      console.error(`[${APP_NAME}] Couldn't log the restore in the activity log`, err);
    }
  }
}
