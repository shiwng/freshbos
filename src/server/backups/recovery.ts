/**
 * Recovery mode: when the database Durable Object can't start (a migration in an update threw),
 * it doesn't leave the site dead. It records the error and serves only this:
 *
 * - every API request answers 503 with `{ recovery: true }` (the app sends people to /recovery);
 * - /api/recovery (src/routes/api/recovery.ts) shows the error and the restore point saved before
 *   the update, and can restore the database to it. Nothing else.
 *
 * Cloudflare's free daily limit stops start-up too, with nothing broken (#1178). Then it says that
 * instead, asks for nothing, and a later request starts the object again (`inRecovery` in
 * src/server/runtime/database-do.ts).
 *
 * It needs the SETUP_TOKEN secret or, without one, a one-time code printed to the Worker log, the
 * same proof first-run setup asks for (src/server/ops/setup.ts).
 *
 * Restoring sets the pre-update bookmark for the next start (`onNextSessionRestoreBookmark`) and
 * restarts the object. The new version would then run the same migrations again, so first it
 * leaves a "hold" in the R2 bucket, one per business (`migrationHoldKey`): while this version and commit still
 * run, the object doesn't migrate and stays in recovery mode, waiting for the Worker to be rolled
 * back to the matching version (dashboard → Deployments). A different version (the rollback, or a
 * fixed release) ignores the hold. Without an R2 bucket there's no hold: the restore happens at
 * the next start, so roll the Worker back right after. See docs/updating.md.
 */
import type { MigratableDatabase } from "../../db/migrations";
import { schemaStatus } from "../../db/migrations";
import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { safeEqual } from "../security/passwords";
import { rateLimit } from "../services/auth-store";
import { printOneTimeCode } from "../ops/setup";
import type { OpResult } from "../ops/types";
import {
  isRestorable,
  pitrConfigured,
  PitrUnavailableError,
  scheduleRestore,
  updateRestorePoint,
} from "./restore-points";
import type { RestoreCarry, RestorePoint } from "./restore-points";
import { rateLimitIp } from "../client-ip";

export const RECOVERY_DOCS_URL = `${REPO_URL}/blob/main/docs/updating.md#if-an-update-fails`;

export const RECOVERY_MESSAGE = `${APP_NAME} couldn't start after an update. An owner can restore the database at /recovery.`;

const START_FAILED_MESSAGE = `${APP_NAME} couldn't start. An owner can see why at /recovery.`;

const DAILY_LIMIT_MESSAGE = `${APP_NAME} has used up the database reads or writes Cloudflare's free plan allows in a day. It works again after 00:00 UTC, when the limit resets, or sooner on the Workers Paid plan.`;

/**
 * Cloudflare's docs don't give the error's text. Reports quote "Exceeded allowed rows written in
 * Durable Objects free tier." and "rows read" (#20), so match it loosely. Drizzle keeps it as `cause`.
 */
function isDailyLimitError(err: unknown): boolean {
  const text = err instanceof Error ? `${err.message} ${String(err.cause)}` : String(err);
  return /rows[ _](read|written)/i.test(text) && /free tier/i.test(text);
}

/**
 * Where business #1's hold lives in the R2 bucket. Another business keeps its own hold under its
 * prefix (`b/<id>/…`, migrationHoldKey), so restoring one business never holds back, or releases,
 * another (#290).
 */
export const MIGRATION_HOLD_KEY = "_freshbos/migration-hold.json";

/** The business a hold belongs to: business #1's is "primary". */
export const PRIMARY_HOLD_BUSINESS = "primary";

export type MigrationHold = {
  appVersion: string;
  commit: string;
  /** The schema version the database was restored to. */
  schemaVersion: number | null;
  at: string;
  /**
   * The business the hold is for: "primary" (business #1) or another business's id. A hold written
   * before holds were per business has none, and is business #1's: the only business those
   * versions ran.
   */
  businessId?: string;
};

export type HoldStore = {
  get(): Promise<MigrationHold | null>;
  put(hold: MigrationHold): Promise<void>;
  delete(): Promise<void>;
};

/** The business a Durable Object's hold is for: "primary", or the id in `business:<id>`. */
export function holdBusinessForDoName(doName: string, primaryDoName: string): string {
  if (doName === primaryDoName) return PRIMARY_HOLD_BUSINESS;
  return doName.startsWith("business:") ? doName.slice("business:".length) : doName;
}

/** The R2 key of a business's hold: business #1's is MIGRATION_HOLD_KEY, as it always was. */
export function migrationHoldKey(businessId: string): string {
  return businessId === PRIMARY_HOLD_BUSINESS
    ? MIGRATION_HOLD_KEY
    : `b/${businessId}/${MIGRATION_HOLD_KEY}`;
}

/** Whether a stored hold is `businessId`'s (one with no business is business #1's). */
function holdIsFor(hold: MigrationHold, businessId: string): boolean {
  return (hold.businessId ?? PRIMARY_HOLD_BUSINESS) === businessId;
}

/**
 * The hold of one business (`businessId()`: "primary" or its id), kept in the R2 bucket (outside
 * the database, so a restore doesn't remove it).
 */
export function r2HoldStore(
  bucket: R2Bucket | undefined,
  businessId: () => string = () => PRIMARY_HOLD_BUSINESS,
): HoldStore | null {
  if (!bucket) return null;
  return {
    async get() {
      const business = businessId();
      const object = await bucket.get(migrationHoldKey(business));
      if (!object) return null;
      try {
        const hold = (await object.json()) as MigrationHold;
        return hold && holdIsFor(hold, business) ? hold : null;
      } catch {
        return null;
      }
    },
    async put(hold) {
      const business = businessId();
      await bucket.put(
        migrationHoldKey(business),
        JSON.stringify({ ...hold, businessId: business }),
        { httpMetadata: { contentType: "application/json" } },
      );
    },
    async delete() {
      await bucket.delete(migrationHoldKey(businessId()));
    },
  };
}

/** Whether `hold` stops this version from migrating. */
export function holdApplies(
  hold: MigrationHold | null,
  current: { appVersion: string; commit: string },
): boolean {
  return Boolean(hold && hold.appVersion === current.appVersion && hold.commit === current.commit);
}

export type RecoveryState = {
  /** The database was restored and this version is held back from migrating it again. */
  held: boolean;
  /** The startup error (shown only after the token or code is checked). */
  error: string;
  at: string;
  appVersion: string;
  schemaFrom: number | null;
  schemaTo: number | null;
  /**
   * Whether an update failed: migrations were still pending when start-up threw (or a restore
   * holds this version back). False when start-up failed with the database fully up to date: that
   * isn't the update's doing, so no restore point is offered.
   */
  updateFailed: boolean;
  /** Start-up hit Cloudflare's free daily limit: nothing to repair, it starts again after the reset. */
  dailyLimit: boolean;
  /** The restore point saved before this update (never an earlier one's), if there is one. */
  restorePoint: RestorePoint | null;
  /** The one-time code printed to the log (null when SETUP_TOKEN is set, or at the daily limit). */
  code: string | null;
};

/** Called by the Durable Object when start-up throws. Never throws. */
export function enterRecovery(
  sqlite: MigratableDatabase | null,
  err: unknown,
  options: { appVersion: string; setupToken: string | null | undefined; held?: boolean },
): RecoveryState {
  const error = options.held
    ? "The database was restored to before the update. This version is held back from updating it again until the Worker is rolled back to the previous version."
    : err instanceof Error
      ? `${err.name}: ${err.message}`
      : String(err);
  let restorePoint: RestorePoint | null = null;
  let schemaFrom: number | null = null;
  let schemaTo: number | null = null;
  let updateFailed = Boolean(options.held);
  const dailyLimit = !options.held && isDailyLimitError(err);
  if (sqlite) {
    try {
      const status = schemaStatus(sqlite);
      schemaFrom = status.current;
      schemaTo = status.latest;
      updateFailed ||= status.pending.length > 0;
      // Only this update's point, never an earlier or a completed update's (#116), and none when
      // no update was under way.
      restorePoint = updateFailed ? updateRestorePoint(sqlite) : null;
    } catch {
      restorePoint = null;
    }
  }
  if (options.held)
    console.warn(
      `[${APP_NAME}] The database was restored to before the update: roll the Worker back to the previous version (dashboard → Deployments). Serving recovery mode only (/recovery).`,
    );
  else if (dailyLimit) console.warn(`[${APP_NAME}] ${DAILY_LIMIT_MESSAGE}`, err);
  else console.error(`[${APP_NAME}] Start-up failed; serving recovery mode only (/recovery).`, err);
  const code =
    options.setupToken || dailyLimit
      ? null
      : printOneTimeCode(
          (c) =>
            `${APP_NAME} is in recovery mode. Enter this one-time code at /recovery to see what went wrong: ${c}`,
        );
  return {
    held: Boolean(options.held),
    error,
    at: new Date().toISOString(),
    appVersion: options.appVersion,
    schemaFrom,
    schemaTo,
    updateFailed,
    dailyLimit,
    restorePoint,
    code,
  };
}

/** What people and API clients are told in recovery mode. */
export function recoveryMessage(state: RecoveryState): string {
  if (state.dailyLimit) return DAILY_LIMIT_MESSAGE;
  return state.updateFailed ? RECOVERY_MESSAGE : START_FAILED_MESSAGE;
}

/** What every op answers in recovery mode. */
export function recoveryOpResult(state: RecoveryState): OpResult {
  return {
    ok: false,
    status: 503,
    error: recoveryMessage(state),
    details: {
      recovery: true,
      recoveryUrl: "/recovery",
      updateFailed: state.updateFailed,
      dailyLimit: state.dailyLimit,
    },
    headers: [["Retry-After", "60"]],
  };
}

export type RecoveryInput = {
  /** status: the error and restore point. restore: restore the pre-update point. retry: drop the hold and start again. */
  action: "status" | "restore" | "retry";
  code?: string;
};

export type RecoveryResponse = {
  status: number;
  body: Record<string, unknown>;
  /** The route restarts the object (`ctx.abort()`), then hands it `carry`. */
  restart?: boolean;
  carry?: RestoreCarry;
};

const FIFTEEN_MIN = 15 * 60 * 1000;

/** Start-up failed with no database update pending: restoring a restore point wouldn't help. */
export const NOT_AN_UPDATE_FAILURE = `This isn't a failed update: the database is up to date, so there's no restore point to go back to. If it started after deploying a new version, roll the Worker back to the previous version (Cloudflare dashboard → Workers & Pages → your Worker → Deployments). See ${RECOVERY_DOCS_URL}.`;

function pointSummary(point: RestorePoint | null) {
  if (!point) return null;
  return {
    id: point.id,
    createdAt: point.createdAt,
    schemaFrom: point.schemaFrom,
    schemaTo: point.schemaTo,
    appVersion: point.appVersion,
    restorable: isRestorable(point),
  };
}

/**
 * GET /api/recovery (no input) and POST /api/recovery `{ action, code }`. `state` is null when the
 * object started normally.
 */
export async function handleRecovery(
  state: RecoveryState | null,
  input: RecoveryInput | null,
  deps: {
    sqlite: MigratableDatabase | null;
    clientIp: string;
    setupToken: string | null | undefined;
    hold: HoldStore | null;
    current: { appVersion: string; commit: string };
    /** This object's name, stamped on the restore's carry (only it may take it). */
    doName: string;
  },
): Promise<RecoveryResponse> {
  const codeKind = deps.setupToken ? "token" : "code";
  if (!input) {
    return {
      status: 200,
      body: {
        recovery: Boolean(state),
        updateFailed: Boolean(state?.updateFailed),
        dailyLimit: Boolean(state?.dailyLimit),
        codeKind: state && !state.dailyLimit ? codeKind : null,
        docsUrl: RECOVERY_DOCS_URL,
      },
    };
  }
  if (!state)
    return {
      status: 409,
      body: { ok: false, recovery: false, error: `${APP_NAME} is running normally.` },
    };
  if (state.dailyLimit)
    return {
      status: 503,
      body: { ok: false, recovery: true, dailyLimit: true, error: DAILY_LIMIT_MESSAGE },
    };
  if (!rateLimit(state, `recovery-ip:${rateLimitIp(deps.clientIp)}`, 10, FIFTEEN_MIN))
    return {
      status: 429,
      body: { ok: false, recovery: true, error: "Too many attempts. Try again later." },
    };
  const presented = String(input.code ?? "").trim();
  const expected = deps.setupToken ?? state.code;
  if (!expected || !presented || !safeEqual(presented, expected)) {
    return {
      status: 403,
      body: {
        ok: false,
        recovery: true,
        error:
          codeKind === "token"
            ? "Enter the SETUP_TOKEN secret you set on the server."
            : "Enter the one-time code printed in the Worker log.",
      },
    };
  }

  const details = {
    ok: true,
    recovery: true,
    held: state.held,
    error: state.error,
    failedAt: state.at,
    appVersion: state.appVersion,
    schemaFrom: state.schemaFrom,
    schemaTo: state.schemaTo,
    updateFailed: state.updateFailed,
    restorePoint: state.held ? null : pointSummary(state.restorePoint),
    pitrAvailable: pitrConfigured(deps.sqlite),
    holdAvailable: deps.hold !== null,
    docsUrl: RECOVERY_DOCS_URL,
  };
  if (input.action === "status") return { status: 200, body: details };

  if (input.action === "retry") {
    if (state.held) await deps.hold?.delete();
    console.warn(`[${APP_NAME}] Recovery: starting again.`);
    return {
      status: 200,
      restart: true,
      body: {
        ...details,
        message: state.updateFailed
          ? "Restarting: the update runs again."
          : `${APP_NAME} is starting again. Open it to see whether it works now.`,
      },
    };
  }

  // action: restore. Only the restore point saved before the update.
  const point = state.restorePoint;
  if (!state.updateFailed)
    return {
      status: 409,
      body: {
        ...details,
        ok: false,
        error: NOT_AN_UPDATE_FAILURE,
      },
    };
  if (state.held || !point)
    return {
      status: 404,
      body: {
        ...details,
        ok: false,
        error: state.held
          ? "The database was already restored. Roll the Worker back to the previous version."
          : "This update saved no restore point, so there's nothing to restore here (an earlier update's point isn't offered). Roll the Worker back to the previous version and restore a backup file instead.",
      },
    };
  if (!isRestorable(point))
    return {
      status: 410,
      body: {
        ...details,
        ok: false,
        error: "This restore point is older than 30 days, the longest Cloudflare keeps.",
      },
    };
  if (!deps.sqlite) return { status: 500, body: { ...details, ok: false, error: "No database" } };
  let carry: RestoreCarry;
  try {
    // The hold first: once the restore is scheduled, any restart applies it.
    await deps.hold?.put({
      ...deps.current,
      schemaVersion: point.schemaFrom,
      at: new Date().toISOString(),
    });
    carry = await scheduleRestore(deps.sqlite, point, {
      appVersion: state.appVersion,
      by: null,
      reason: "recovery",
      doName: deps.doName,
    });
  } catch (err) {
    await deps.hold?.delete().catch(() => {});
    if (err instanceof PitrUnavailableError)
      return { status: 501, body: { ...details, ok: false, error: err.message } };
    throw err;
  }
  const rollBack =
    "Now roll the Worker back to the version before the update: Cloudflare dashboard → Workers & Pages → your Worker → Deployments.";
  return {
    status: 200,
    restart: deps.hold !== null,
    carry,
    body: {
      ...details,
      restored: true,
      message:
        deps.hold !== null
          ? `The database is restored to before the update. ${rollBack}`
          : `The restore happens when the database next starts. ${rollBack} That restarts it.`,
    },
  };
}
