/**
 * The business side of sign-in (#290): a business Durable Object asks the directory
 * (./service.ts) who a request is and keeps its people's sign-in data there.
 *
 * On first contact the business registers itself and, once, copies the sign-in data that older
 * versions kept in its own database (Better Auth's tables, personal access tokens, reset and invite
 * links, Better Auth's secret) to the directory, keeping every id: nobody is signed out, passwords
 * and two-factor keep working, and connected apps' tokens stay valid. Those tables are then left
 * as they are (a rollback to the previous version still finds them), apart from a backup download
 * refreshing them from the directory so the file is complete (mirrorIdentity).
 *
 * For 30 days after the copy, a session or personal access token the directory doesn't know is
 * looked for in the old tables and copied over: it was made by the previous version during the
 * deploy.
 */
import { eq } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { users } from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { sha256Hex } from "../security/passwords";
import {
  activateInvitedMember,
  getPrimaryBusiness,
  getTeamMemberByUserId,
  listTeamMembers,
  touchLastLogin,
  updateTeamMemberRecord,
} from "../services/auth-service";
import { INACTIVE_STATUSES } from "../ops/session";
import type { AppServices } from "../app-context";
import type { SerializedRequest, SerializedResponse } from "../auth/handler";
import { getMeta } from "../services/auth-store";
import { getBusinessProfile } from "../settings-store";
import type { IdentityProfile, TokenPurpose } from "../services/auth-store";
import { setBusinessContext } from "../business-context";
import { IDENTITY_TABLES } from "./schema";
import type { IdentityTable } from "./schema";
import { parseRefreshTokenRequest } from "./service";
import type {
  AuthenticateResult,
  CredentialMeta,
  DirectoryClient,
  IdentityRows,
  RequestInfo,
} from "./service";

/** Business #1's Durable Object name. Other businesses' objects are `business:<id>`. */
export const PRIMARY_DO_NAME = "primary";

/** The directory's Durable Object name. */
export const DIRECTORY_DO_NAME = "directory";

/** How long sessions and tokens made by the previous version are looked for in the old tables. */
export const LATE_CREDENTIAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Rows per RPC while copying (Workers RPC carries at most 32 MiB). */
const IMPORT_PAGE_ROWS = 200;

/** Members who may sign in to the business as far as the directory is concerned. */
function memberIds(db: DatabaseClient): string[] {
  return db
    .select({ id: users.sourceId, rawJson: users.rawJson })
    .from(users)
    .all()
    .filter((u) => {
      const raw = (u.rawJson ?? {}) as Record<string, unknown>;
      return raw.status !== "Deleted";
    })
    .map((u) => u.id);
}

/**
 * The business's people who can't sign in to it: suspended, archived or deleted. The team list
 * leaves out some deleted people, so this is everyone it doesn't show as active or invited.
 */
function inactiveMemberIds(db: DatabaseClient): string[] {
  const allowed = new Set(
    listTeamMembers(db)
      .filter((m) => !INACTIVE_STATUSES.has(m.status))
      .map((m) => m.userSourceId),
  );
  return db
    .select({ id: users.sourceId })
    .from(users)
    .all()
    .map((u) => u.id)
    .filter((id) => !allowed.has(id));
}

/** A member's name and email for the directory, from the business's `users` table. */
export function identityProfile(db: DatabaseClient, userId: string): IdentityProfile {
  const row = db
    .select({ firstName: users.firstName, lastName: users.lastName, email: users.email })
    .from(users)
    .where(eq(users.sourceId, userId))
    .get();
  return {
    name: [row?.firstName, row?.lastName].filter(Boolean).join(" ").trim(),
    email: row?.email ?? "",
    roleLabel: row ? (getTeamMemberByUserId(db, userId)?.roleLabel ?? null) : null,
  };
}

function tableExists(sqlite: SqliteDatabase, table: string): boolean {
  return Boolean(
    sqlite.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

/** Every identity row of the business's own (old) tables, a page at a time. */
function* legacyPages(sqlite: SqliteDatabase): Generator<IdentityRows> {
  for (const table of IDENTITY_TABLES) {
    if (!tableExists(sqlite, table)) continue;
    let after = 0;
    for (;;) {
      const rows = sqlite
        .prepare(`SELECT rowid AS _rowid, * FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`)
        .all(after, IMPORT_PAGE_ROWS) as Array<Record<string, unknown>>;
      if (!rows.length) break;
      after = Number(rows.at(-1)!._rowid);
      yield { [table]: rows.map(({ _rowid, ...row }) => row) } as IdentityRows;
      if (rows.length < IMPORT_PAGE_ROWS) break;
    }
  }
}

type Deps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  directory: DirectoryClient;
  /** The business's Durable Object name (PRIMARY_DO_NAME). */
  doName?: string;
};

export type Registration = {
  businessId: string;
  identityImportedAt: string;
  /** Rows copied and skipped by this start's copy (null when the copy was done before). */
  imported: { added: number; skipped: number } | null;
};

/**
 * Registers the business with the directory and copies its sign-in data over the first time.
 * Safe to run again: the copy keeps what is already there.
 */
export async function registerWithDirectory(deps: Deps): Promise<Registration> {
  let name = "";
  try {
    name = getBusinessProfile(deps.db).name || getPrimaryBusiness(deps.db)?.name || "";
  } catch {
    // A database that can't say yet (no settings): the name is filled in on a later start.
  }
  const reg = await deps.directory.registerBusiness(deps.doName ?? PRIMARY_DO_NAME, name);
  if (reg.identityImportedAt) {
    if (!reg.membersChecked) await cutInactiveMembers(deps, reg.businessId);
    return {
      businessId: reg.businessId,
      identityImportedAt: reg.identityImportedAt,
      imported: null,
    };
  }
  const imported = { added: 0, skipped: 0 };
  for (const page of legacyPages(deps.sqlite)) {
    const result = await deps.directory.importIdentity(reg.businessId, page);
    imported.added += result.added;
    imported.skipped += result.skipped;
  }
  const done = await deps.directory.finishIdentityImport(reg.businessId, {
    memberIds: memberIds(deps.db),
    secret: tableExists(deps.sqlite, "app_meta")
      ? getMeta(deps.sqlite, "better_auth_secret")
      : null,
  });
  await cutInactiveMembers(deps, reg.businessId);
  if (imported.added || imported.skipped)
    console.log(
      `[${APP_NAME}] Copied sign-in data to the directory: ${imported.added} rows${imported.skipped ? `, ${imported.skipped} already there or skipped` : ""}.`,
    );
  return { businessId: reg.businessId, identityImportedAt: done.identityImportedAt, imported };
}

/**
 * Takes away what the business's inactive people still have in the directory, once. Never keeps the
 * business from starting: the business refuses them itself, and its next start tries again.
 */
async function cutInactiveMembers(deps: Deps, businessId: string): Promise<void> {
  try {
    await deps.directory.cutInactiveMembers(businessId, inactiveMemberIds(deps.db));
  } catch (err) {
    console.warn(
      `[${APP_NAME}] Couldn't update inactive members in the directory:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/** The old tables' rows for one person: user, password, two-factor. */
function legacyUserRows(sqlite: SqliteDatabase, userId: string): IdentityRows {
  const pick = (table: IdentityTable, column: string) =>
    tableExists(sqlite, table)
      ? (sqlite.prepare(`SELECT * FROM "${table}" WHERE "${column}" = ?`).all(userId) as Array<
          Record<string, unknown>
        >)
      : [];
  return {
    auth_user: pick("auth_user", "id"),
    auth_account: pick("auth_account", "user_id"),
    auth_two_factor: pick("auth_two_factor", "user_id"),
  };
}

/** A row's `created_at` in milliseconds: Better Auth stores numbers, our own tables ISO text. */
function createdAtMs(row: Record<string, unknown>): number {
  const value = row.created_at;
  if (typeof value === "number") return value;
  if (typeof value === "string") return /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  return Number.NaN;
}

/**
 * A session or token made by the previous version after the copy, from the old tables. One made
 * before the copy was copied then: if the directory no longer knows it, it was ended since (sign-out,
 * password reset, revoked), and the old row must not bring it back.
 */
function lateCredentialRows(
  sqlite: SqliteDatabase,
  unknown: NonNullable<AuthenticateResult["unknown"]>,
  copiedAt: string,
): { rows: IdentityRows; userId: string } | null {
  const copied = Date.parse(copiedAt);
  const madeAfterCopy = (row: Record<string, unknown>) => {
    const at = createdAtMs(row);
    return Number.isFinite(at) && Number.isFinite(copied) && at >= copied;
  };
  if (unknown.kind === "session") {
    if (!tableExists(sqlite, "auth_session")) return null;
    const session = sqlite
      .prepare("SELECT * FROM auth_session WHERE token = ?")
      .get(unknown.token) as Record<string, unknown> | undefined;
    if (!session || !madeAfterCopy(session)) return null;
    const userId = String(session.user_id);
    return { rows: { ...legacyUserRows(sqlite, userId), auth_session: [session] }, userId };
  }
  if (!tableExists(sqlite, "auth_api_tokens")) return null;
  const token = sqlite
    .prepare("SELECT * FROM auth_api_tokens WHERE token_hash = ?")
    .get(sha256Hex(unknown.token)) as Record<string, unknown> | undefined;
  if (!token || !madeAfterCopy(token)) return null;
  const userId = String(token.user_source_id);
  return { rows: { ...legacyUserRows(sqlite, userId), auth_api_tokens: [token] }, userId };
}

/**
 * Writes the directory's current sign-in data of the business's members into the business's own
 * identity tables, so a backup file made from them is complete (Settings → Backups, `pnpm run
 * backup`). The previous version reads the same tables, so this also keeps a rollback current.
 */
export async function mirrorIdentity(deps: Deps & { businessId: string }): Promise<void> {
  const rows = await deps.directory.exportMembers(deps.businessId);
  const { sqlite } = deps;
  const columnsOf = (table: string) =>
    new Set(
      (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
  sqlite.transaction(() => {
    // Only what the directory exports now: passwords, two-factor secrets and tokens of people who
    // left the team, or whose login also opens another business, don't stay behind for the next
    // backup file.
    for (const table of ["auth_two_factor", "auth_account", "auth_api_tokens"])
      if (tableExists(sqlite, table)) sqlite.prepare(`DELETE FROM "${table}"`).run();
    for (const table of [
      "auth_user",
      "auth_account",
      "auth_two_factor",
      "auth_api_tokens",
    ] as const) {
      const have = columnsOf(table);
      for (const source of rows[table] ?? []) {
        const row = Object.fromEntries(Object.entries(source).filter(([k]) => have.has(k)));
        const cols = Object.keys(row);
        const verb = table === "auth_user" ? "INSERT OR REPLACE" : "INSERT OR IGNORE";
        sqlite
          .prepare(
            `${verb} INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          )
          .run(...cols.map((c) => row[c] as never));
      }
    }
  })();
}

/** After a backup file was restored: the directory takes the restored members' sign-in data. */
export async function pushRestoredIdentity(deps: Deps & { businessId: string }): Promise<void> {
  const { sqlite } = deps;
  const all = (table: string) =>
    tableExists(sqlite, table)
      ? (sqlite.prepare(`SELECT * FROM "${table}"`).all() as Array<Record<string, unknown>>)
      : [];
  const rows = {
    auth_user: all("auth_user"),
    auth_account: all("auth_account"),
    auth_two_factor: all("auth_two_factor"),
    auth_api_tokens: all("auth_api_tokens"),
  };
  // The directory decides whose restored tokens count: the rows left here would otherwise come in
  // later as credentials made after the copy (authenticate), for anyone the file lists.
  for (const table of ["auth_session", "auth_api_tokens"])
    if (tableExists(sqlite, table)) sqlite.prepare(`DELETE FROM "${table}"`).run();
  await deps.directory.replaceMembers(
    deps.businessId,
    rows,
    memberIds(deps.db),
    inactiveMemberIds(deps.db),
  );
}

/** The business's sign-in calls, with its id and its members' profiles filled in. */
export function createIdentity(deps: Deps) {
  let ready: Promise<Registration> | null = null;
  const registration = (): Promise<Registration> => {
    ready ??= registerWithDirectory(deps).then(
      (reg) => {
        const context = {
          businessId: reg.businessId,
          primary: (deps.doName ?? PRIMARY_DO_NAME) === PRIMARY_DO_NAME,
        };
        // Both handles: helpers get one or the other.
        setBusinessContext(deps.sqlite, context);
        setBusinessContext(deps.db, context);
        return reg;
      },
      (err) => {
        ready = null;
        throw err;
      },
    );
    return ready;
  };
  const businessId = async () => (await registration()).businessId;
  const dir = deps.directory;
  const profile = (userId: string) => identityProfile(deps.db, userId);

  return {
    directory: dir,
    registration,
    businessId,

    /**
     * Who the request is (in this business), or null. A session or token the directory doesn't know
     * is looked for in the old tables for 30 days after the copy (see the file comment).
     */
    async authenticate(meta: CredentialMeta): Promise<AuthenticateResult> {
      const reg = await registration();
      const first = await dir.authenticate(reg.businessId, meta);
      if (!first.unknown) return first;
      if (Date.now() - Date.parse(reg.identityImportedAt) > LATE_CREDENTIAL_WINDOW_MS) return first;
      const late = lateCredentialRows(deps.sqlite, first.unknown, reg.identityImportedAt);
      if (!late) return first;
      const status = getTeamMemberByUserId(deps.db, late.userId)?.status;
      if (!status || INACTIVE_STATUSES.has(status)) return first;
      await dir.importLateCredential(reg.businessId, late.rows, [late.userId]);
      return dir.authenticate(reg.businessId, meta);
    },
    async startSession(userId: string, userAgent: string | null) {
      return dir.startSession(await businessId(), userId, profile(userId), userAgent);
    },
    async signIn(userId: string, password: string, request: RequestInfo) {
      return dir.signIn(await businessId(), userId, profile(userId), password, request);
    },
    logout: (raw: string) => dir.logout(raw),
    verifyPassword: (userId: string, password: string) => dir.verifyPassword(userId, password),
    hasCredential: (userId: string) => dir.hasCredential(userId),
    hasTwoFactor: (userId: string) => dir.hasTwoFactor(userId),
    usersWithCredentials: (userIds: string[]) => dir.usersWithCredentials(userIds),
    async setPassword(
      userId: string,
      password: string,
      opts: { revokeSessions: boolean; keepToken?: string | null; join?: boolean },
    ) {
      return dir.setPassword(await businessId(), userId, profile(userId), password, opts);
    },
    revokeSessions: (userId: string, exceptToken: string | null = null) =>
      dir.revokeSessions(userId, exceptToken),
    async createUserToken(userId: string, purpose: TokenPurpose, sentBy: string | null = null) {
      return dir.createUserToken(
        userId,
        purpose,
        sentBy,
        purpose === "invite" ? await businessId() : null,
      );
    },
    peekUserToken: (token: string) => dir.peekUserToken(token),
    async revokeUserTokens(userId: string) {
      return dir.revokeUserTokens(userId, await businessId());
    },
    consumeUserToken: (token: string) => dir.consumeUserToken(token),
    async createApiToken(
      userId: string,
      opts: { name: string; readOnly?: boolean; expiresInDays?: number | null },
    ) {
      return dir.createApiToken(await businessId(), userId, opts);
    },
    async listApiTokens(userId: string) {
      return dir.listApiTokens(await businessId(), userId);
    },
    async revokeApiToken(userId: string, id: string) {
      return dir.revokeApiToken(await businessId(), userId, id);
    },
    async cutAccess(userId: string) {
      return dir.cutAccess(await businessId(), userId);
    },
    async revokeApiTokens(userId: string) {
      return dir.revokeApiTokens(await businessId(), userId);
    },
    async listConnectedApps(userId: string) {
      return dir.listConnectedApps(await businessId(), userId);
    },
    async disconnectConsent(userId: string, consentId: string) {
      return dir.disconnectConsent(await businessId(), userId, consentId);
    },
    async disconnectAllApps(userId: string) {
      return dir.disconnectAllApps(await businessId(), userId);
    },
    accessEverywhere: (userId: string) => dir.accessEverywhere(userId),
    revokeAccessEverywhere: (userId: string) => dir.revokeAccessEverywhere(userId),
    markAccessReview: (userId: string) => dir.markAccessReview(userId),
    accessReviewSince: (userId: string) => dir.accessReviewSince(userId),
    clearAccessReview: (userId: string) => dir.clearAccessReview(userId),
    async accountMailFacts(userId: string) {
      return dir.accountMailFacts(await businessId(), userId);
    },
    async removeMember(userId: string, opts?: { deleted?: boolean }) {
      return dir.removeMember(await businessId(), userId, opts);
    },
    verifyTwoFactorCode: (request: RequestInfo, code: string) =>
      dir.verifyTwoFactorCode(request, code),
    authRequest: (
      request: Parameters<DirectoryClient["authRequest"]>[0],
      opts?: Parameters<DirectoryClient["authRequest"]>[1],
    ) => dir.authRequest(request, opts),
    // One login, several businesses (#290 stage 4).
    findUserByEmail: (email: string) => dir.findUserByEmail(email),
    async inviteeUserId(email: string, roleLabel: string | null = null) {
      return dir.inviteeUserId(await businessId(), email, roleLabel);
    },
    async dropInviteeId(userId: string) {
      return dir.dropInviteeId(await businessId(), userId);
    },
    listBusinessesOf: (userId: string) => dir.listBusinessesOf(userId),
    nameOf: (userId: string) => dir.nameOf(userId),
    noteInviteEmailed: (token: string, email: string, sentBy: string) =>
      dir.noteInviteEmailed(token, email, sentBy),
    async confirmEmailedInvite(userId: string, token: string) {
      return dir.confirmEmailedInvite(await businessId(), userId, token);
    },
    async inviteMember(userId: string, roleLabel: string | null) {
      return dir.inviteMember(await businessId(), userId, roleLabel);
    },
    async setMembershipRole(userId: string, roleLabel: string | null, reactivate = false) {
      return dir.setMembershipRole(await businessId(), userId, roleLabel, reactivate);
    },
    async acceptInvitation(userId: string) {
      return dir.acceptInvitation(await businessId(), userId);
    },
    async declineInvitation(userId: string) {
      return dir.declineInvitation(await businessId(), userId);
    },
    async touchMembership(userId: string, roleLabel: string | null) {
      return dir.touchMembership(await businessId(), userId, roleLabel);
    },
    whoIs: (meta: CredentialMeta) => dir.whoIs(meta),
    /** Confirmed through this business's mail or the install's: what joining this business needs. */
    async isEmailVerified(userId: string) {
      return dir.isEmailVerified(userId, await businessId());
    },
    rateLimit: (key: string, limit: number, windowMs: number) =>
      dir.rateLimit(key, limit, windowMs),
    rateLimitTake: (key: string, limit: number, windowMs: number) =>
      dir.rateLimitTake(key, limit, windowMs),
    rateLimitRelease: (key: string) => dir.rateLimitRelease(key),
    async membershipStatus(userId: string) {
      return dir.membershipStatus(await businessId(), userId);
    },
    rateLimitReached: (key: string, limit: number) => dir.rateLimitReached(key, limit),
    resetRateLimit: (key: string) => dir.resetRateLimit(key),
    startEmailVerification: (userId: string, sentBy: string) =>
      dir.startEmailVerification(userId, sentBy),
    confirmEmailVerification: (token: string) => dir.confirmEmailVerification(token),
    startEmailChange: (userId: string, newEmail: string, sentBy: string) =>
      dir.startEmailChange(userId, newEmail, sentBy),
    confirmEmailChange: (token: string) => dir.confirmEmailChange(token),
    loginEmailOf: (userId: string) => dir.loginEmailOf(userId),
    async hasEstablishedLogin(userId: string) {
      return dir.hasEstablishedLogin(await businessId(), userId);
    },
    profileOf: (userId: string) => dir.profileOf(userId),
    updateProfile: (userId: string, profile: Parameters<DirectoryClient["updateProfile"]>[1]) =>
      dir.updateProfile(userId, profile),
    /**
     * Tells the directory this business's name (#861), for the business menu in the person's
     * other businesses. The name is also sent on each start, but that can be before setup names it.
     */
    async setBusinessName(name: string) {
      const trimmed = name.trim();
      if (!trimmed) return;
      await dir.registerBusiness(deps.doName ?? PRIMARY_DO_NAME, trimmed);
    },
    async otherBusinessesOf(userId: string) {
      return dir.otherBusinessesOf(userId, await businessId());
    },
    signInAnywhere: (
      email: string,
      password: string,
      request: RequestInfo,
      excludeBusinessId: string | null = null,
    ) => dir.signInAnywhere(email, password, request, excludeBusinessId),
    /** A new business, with `userId` (an owner here) as its first member. */
    async createBusiness(userId: string, name: string) {
      const created = await dir.createBusiness(name);
      // Its owner there, whatever their role here.
      await dir.ensureMember(created.businessId, userId, {
        ...profile(userId),
        roleLabel: "Owner",
      });
      return created;
    },
    async mirrorForBackup() {
      return mirrorIdentity({ ...deps, businessId: await businessId() });
    },
    async afterRestore() {
      return pushRestoredIdentity({ ...deps, businessId: await businessId() });
    },
    getOidcConfig: () => dir.getOidcConfig(),
    getOidcPublicStatus: () => dir.getOidcPublicStatus(),
    saveOidcConfig: (input: Parameters<DirectoryClient["saveOidcConfig"]>[0]) =>
      dir.saveOidcConfig(input),
    testOidcConnection: (input: Parameters<DirectoryClient["testOidcConnection"]>[0]) =>
      dir.testOidcConnection(input),
    startOidcAuth: (input: Parameters<DirectoryClient["startOidcAuth"]>[0]) =>
      dir.startOidcAuth(input),
    consumeOidcFinalize: (token: string) => dir.consumeOidcFinalize(token),
    async finishOidcProvision(
      userId: string,
      link: { issuer: string; subject: string; email: string },
      userAgent: string | null,
    ) {
      return dir.finishOidcProvision(await businessId(), userId, profile(userId), link, userAgent);
    },
    startTwoFactorChallenge: (userId: string, origin: string) =>
      dir.startTwoFactorChallenge(userId, origin),
    getOidcLinkForUser: (userId: string) => dir.getOidcLinkForUser(userId),
    unlinkOidcForUser: (userId: string) => dir.unlinkOidcForUser(userId),
  };
}

export type Identity = ReturnType<typeof createIdentity>;

/**
 * A Better Auth request (/api/auth/*, OAuth discovery) for this business: run in the directory, then
 * its audit events recorded here (Reports → Audit Log), and a sign-in finished there (two-factor)
 * noted on the member.
 */
export async function forwardAuthRequest(
  services: Pick<AppServices, "identity" | "recordEvent" | "db" | "recordAuthEventIn">,
  request: SerializedRequest,
): Promise<SerializedResponse> {
  let opts: { businessId: string; inactiveUserIds: string[] } | undefined;
  if (parseRefreshTokenRequest(request)) {
    const inactiveUserIds = inactiveMemberIds(services.db);
    if (inactiveUserIds.length)
      opts = { businessId: await services.identity.businessId(), inactiveUserIds };
  }
  const { response, events } = await services.identity.authRequest(request, opts);
  for (const event of events) {
    const userId = event.payload.userSourceId;
    if (recordMemberAuthEvent(services, event)) {
      if (event.type === "auth.login" && typeof userId === "string")
        await completeInviteAfterTwoFactor(services, userId);
      continue;
    }
    // The request may name any business (a header, ?business=, the cookie): a person's events go
    // only into the audit log of a business they're on the team of. Not this one: the business
    // they used last, so naming another business never keeps a change out of every log.
    if (typeof userId === "string") await recordInOwnBusiness(services, userId, event);
  }
  return response;
}

/**
 * Records a sign-in event here when the person it names (if any) is on this team: true when it
 * was recorded.
 */
export function recordMemberAuthEvent(
  services: Pick<AppServices, "recordEvent" | "db">,
  event: { type: string; source: string; payload: Record<string, unknown> },
): boolean {
  const userId = event.payload.userSourceId;
  if (typeof userId === "string") {
    const member = getTeamMemberByUserId(services.db, userId);
    if (!member || member.status === "Deleted") return false;
  }
  services.recordEvent(event.type, event.source, event.payload);
  if (event.type === "auth.login" && typeof userId === "string")
    touchLastLogin(services.db, userId);
  return true;
}

async function recordInOwnBusiness(
  services: Pick<AppServices, "identity" | "recordAuthEventIn">,
  userId: string,
  event: { type: string; source: string; payload: Record<string, unknown> },
): Promise<void> {
  if (!services.recordAuthEventIn) return;
  try {
    const memberships = (await services.identity.listBusinessesOf(userId))
      .filter((b) => b.status === "active")
      .sort((a, b) => String(b.lastUsedAt ?? "").localeCompare(String(a.lastUsedAt ?? "")));
    const target = memberships[0];
    if (!target) return;
    const business = await services.identity.directory.resolveBusiness(target.businessId);
    if (business) await services.recordAuthEventIn(business.doName, event);
  } catch (err) {
    console.warn("Couldn't record a sign-in event in the person's business:", err);
  }
}

/**
 * A two-factor sign-in finished for someone this business invited: the directory joined them
 * once the code was right (its password step only waited), so the invitation is accepted here.
 */
async function completeInviteAfterTwoFactor(
  services: Pick<AppServices, "identity" | "recordEvent" | "db">,
  userId: string,
): Promise<void> {
  const member = getTeamMemberByUserId(services.db, userId);
  if (member?.status !== "Invited") return;
  if ((await services.identity.membershipStatus(userId)) !== "active") return;
  activateInvitedMember(services.db, userId);
  const own = await services.identity.nameOf(userId);
  if (own) {
    try {
      updateTeamMemberRecord(services.db, userId, own);
    } catch (err) {
      console.warn("Couldn't take the member's own name:", err);
    }
  }
  services.recordEvent("auth.invite_accepted", "auth-api", { userSourceId: userId });
}
