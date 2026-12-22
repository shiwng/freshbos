/**
 * The directory: who people are and which businesses they may open (#290). Runs in its own
 * Durable Object (./directory-do.ts, `idFromName("directory")`), on its own SQLite database
 * (./schema.ts). Runtime-agnostic, so tests run it in-process (src/server/test-utils.ts).
 *
 * It holds sign-in identity: Better Auth's users, passwords, sessions, two-factor secrets and OAuth
 * (connected apps, MCP tokens and their signing keys), personal access tokens, reset and invite
 * links, the businesses of the install and each person's memberships. What a person may do in a
 * business (role, module permissions, own-records scoping) stays in that business's Durable
 * Object, which calls the directory (./identity.ts) and runs a request only when both agree: the
 * directory lists an active membership, and the business holds an active member.
 *
 * Every method takes and returns plain data (Workers RPC copies it), and none calls back into a
 * business: the business Durable Object drives every exchange.
 */
import { createHash } from "node:crypto";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { authFor, authSecret, forgetAuthInstances, handleAuthRequest } from "../auth/handler";
import type { AuthStoreDeps, SerializedRequest, SerializedResponse } from "../auth/handler";
import { isMcpPath, originOf } from "../auth/mcp-http";
import { looksLikeJwt, verifyMcpAccessToken } from "../auth/mcp-token";
import { readSessionToken, signSessionToken } from "../auth/session-cookie";
import { randomToken, safeEqual, sha256Hex } from "../security/passwords";
import { openSealedSecret, sealSecret } from "../security/secret-box";
import {
  exchangeOidcCode,
  fetchJwks,
  fetchOidcDiscovery,
  fetchOidcUserinfo,
  generatePkceS256,
  isOidcDefaultRole,
  normalizeIssuerUrl,
  emailDomainAllowed,
  isGoogleIssuer,
  isSharedOidcIssuer,
  normalizeAllowedDomains,
  splitOidcName,
  verifyIdToken,
} from "../auth/oidc";
import type { OidcDefaultRole } from "../auth/oidc";
import { isValidEmail, parseSessionTokenFromHeaders } from "../services/auth-service";
import {
  API_TOKEN_PREFIX,
  consumeUserToken,
  createApiToken,
  createSession,
  createUserToken,
  durableRateLimit,
  durableRateLimitReached,
  releaseDurableRateLimit,
  resetDurableRateLimit,
  getApiToken,
  getMeta,
  getSession,
  hasCredential,
  hasTwoFactor,
  listApiTokens,
  peekUserToken,
  purgeExpiredIdentityRows,
  revokeSession,
  revokeUserSessions,
  setCredentialHash,
  setMeta,
  upsertAuthUser,
  verifyPassword,
} from "../services/auth-store";
import type { ApiTokenRecord, IdentityProfile, TokenPurpose } from "../services/auth-store";
import { hashPassword } from "../security/passwords";
import {
  disconnectAppIn,
  listConnectedAppsIn,
  markAppUsed,
  revokePendingAuthorizationCodesIn,
} from "../ops/connected-apps";
import type { ConnectedApp } from "../ops/connected-apps";
import { BACKFILL_MCP_GRANTS, IDENTITY_TABLES } from "./schema";
import type { IdentityTable } from "./schema";

/** Rows of identity tables, as copied between a business database and the directory. */
export type IdentityRows = Partial<Record<IdentityTable, Array<Record<string, unknown>>>>;

/** What a request presented, as the business Durable Object received it. */
export type CredentialMeta = {
  url: string;
  forwardedProto: string | null;
  authorization: string | null;
  cookie: string | null;
};

export type Principal = {
  userId: string;
  /** The session token, personal access token or OAuth access token presented. */
  token: string;
  /** When this browser session was created (ISO string; omitted for API tokens and OAuth apps). */
  sessionCreatedAt?: string;
  readOnly?: boolean;
  apiTokenId?: string;
  apiTokenName?: string;
  oauthClientId?: string;
  oauthClientName?: string;
};

export type AuthenticateResult = {
  principal: Principal | null;
  /** A session the directory extended: re-send the cookie with this signed value. */
  refreshedCookie: string | null;
  /** A session or personal access token the directory doesn't know (see ./identity.ts fallback). */
  unknown: { kind: "session" | "apiToken"; token: string } | null;
  /** A valid credential of someone who isn't a member of this business (403, not 401). */
  notMember?: boolean;
};

export type RequestInfo = {
  url: string;
  forwardedProto: string | null;
  userAgent: string | null;
  clientIp: string;
  cookie: string | null;
  authorization: string | null;
};

/** A person's own details, the same in every business they belong to (#729). */
export type PersonalProfile = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  timezone: string;
  /**
   * The person's language for the app and their emails ("" = the business's; null = not known yet,
   * each business keeps its own).
   */
  language: string | null;
  updatedAt: string;
};

export type AuthEvent = { type: string; source: string; payload: Record<string, unknown> };

export type OidcFinalizePayload =
  | {
      kind: "login";
      userId: string;
      businessId: string;
      issuer: string;
      subject: string;
    }
  | {
      kind: "provision";
      businessId: string;
      role: OidcDefaultRole;
      email: string;
      firstName: string;
      lastName: string;
      issuer: string;
      subject: string;
    };

const nowIso = () => new Date().toISOString();

/** An emailed invite's note: the address, and whose mail sent it (older notes: the address only). */
function parseSentNote(value: string | null): { email: string; by: string | null } | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as { email?: unknown; by?: unknown };
    if (parsed && typeof parsed.email === "string")
      return { email: parsed.email, by: typeof parsed.by === "string" ? parsed.by : null };
  } catch {
    // An address noted by an older version.
  }
  return { email: value, by: null };
}

/** A stored resource list: JSON array or space-separated URLs. */
function parseResourceList(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === "string");
    if (typeof parsed === "string") return [parsed];
  } catch {
    // space-separated
  }
  return value.split(/\s+/).filter(Boolean);
}

/** Normalized pathname of a URI (without trailing slash), or null when invalid. */
function pathnameOf(uri: string): string | null {
  try {
    return new URL(uri).pathname.replace(/\/$/, "");
  } catch {
    return null;
  }
}

/** SHA-256 base64url (unpadded), matching Better Auth's default stored OAuth token hash. */
function hashOAuthToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

/** Extracts refresh_token grant fields from a serialized /api/auth/oauth2/token POST body. */
export function parseRefreshTokenRequest(
  request: SerializedRequest,
): { refreshToken: string; resources: string[] } | null {
  if (request.method !== "POST" || !request.body) return null;
  let pathname: string;
  try {
    pathname = new URL(request.url).pathname;
  } catch {
    return null;
  }
  if (pathname !== "/api/auth/oauth2/token") return null;
  const contentType =
    request.headers.find(([name]) => name.toLowerCase() === "content-type")?.[1]?.toLowerCase() ??
    "";
  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(request.body) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || parsed.grant_type !== "refresh_token")
        return null;
      const refreshToken = typeof parsed.refresh_token === "string" ? parsed.refresh_token : "";
      if (!refreshToken) return null;
      const rawRes = parsed.resource;
      const resources = Array.isArray(rawRes)
        ? rawRes.filter((v): v is string => typeof v === "string" && v.length > 0)
        : typeof rawRes === "string" && rawRes
          ? [rawRes]
          : [];
      return { refreshToken, resources };
    } catch {
      return null;
    }
  }
  const form = new URLSearchParams(request.body);
  if (form.get("grant_type") !== "refresh_token") return null;
  const refreshToken = form.get("refresh_token") ?? "";
  if (!refreshToken) return null;
  return { refreshToken, resources: form.getAll("resource").filter(Boolean) };
}

/** Set once a business's inactive people have lost their access (cutInactiveMembers). */
const membersCheckedKey = (businessId: string) => `members-checked:${businessId}`;

/** Business ids are opaque: `biz_` and 10 random hex characters. */
function newBusinessId(): string {
  return `biz_${sha256Hex(randomToken(16)).slice(0, 10)}`;
}

function insertRow(sqlite: SqliteDatabase, table: string, row: Record<string, unknown>): void {
  const columns = Object.keys(row);
  const quoted = columns.map((c) => `"${c.replaceAll('"', '""')}"`).join(", ");
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO "${table}" (${quoted}) VALUES (${columns.map(() => "?").join(", ")})`,
    )
    .run(...columns.map((c) => row[c] as never));
}

export class DirectoryService {
  readonly db: DatabaseClient;
  readonly sqlite: SqliteDatabase;
  private readonly fetcher?: AuthStoreDeps["fetch"];

  constructor(deps: AuthStoreDeps) {
    this.db = deps.db;
    this.sqlite = deps.sqlite;
    this.fetcher = deps.fetch;
  }

  private get authDeps(): AuthStoreDeps {
    return { db: this.db, sqlite: this.sqlite, fetch: this.fetcher };
  }

  private secret(): string {
    return authSecret(this.authDeps);
  }

  // -------------------------------------------------------------------------
  // Businesses, memberships and the one-time copy of a business's sign-in data
  // -------------------------------------------------------------------------

  /**
   * The business that lives in the Durable Object named `doName`: registered on first contact.
   * `identityImportedAt` is null until its sign-in data has been copied in (importIdentity),
   * `membersChecked` is false until its inactive people have lost their access (cutInactiveMembers).
   */
  registerBusiness(
    doName: string,
    name: string,
  ): { businessId: string; identityImportedAt: string | null; membersChecked: boolean } {
    const existing = this.sqlite
      .prepare("SELECT id, name, identity_imported_at FROM businesses WHERE do_name = ?")
      .get(doName) as { id: string; name: string; identity_imported_at: string | null } | undefined;
    if (existing) {
      if (name && existing.name !== name)
        this.sqlite.prepare("UPDATE businesses SET name = ? WHERE id = ?").run(name, existing.id);
      return {
        businessId: existing.id,
        identityImportedAt: existing.identity_imported_at,
        membersChecked: getMeta(this.sqlite, membersCheckedKey(existing.id)) !== null,
      };
    }
    const id = newBusinessId();
    this.sqlite
      .prepare("INSERT INTO businesses (id, do_name, name, created_at) VALUES (?, ?, ?, ?)")
      .run(id, doName, name, nowIso());
    return { businessId: id, identityImportedAt: null, membersChecked: false };
  }

  /** The Durable Object name of an active business, or null when there's no such business. */
  resolveBusiness(businessId: string): { doName: string } | null {
    const row = this.sqlite
      .prepare("SELECT do_name, status FROM businesses WHERE id = ?")
      .get(businessId) as { do_name: string; status: string } | undefined;
    return row && row.status === "active" ? { doName: row.do_name } : null;
  }

  /**
   * A new business: its id, and the name of the Durable Object that will hold its books
   * (`business:<id>`). Newly created businesses have no legacy identity rows to import.
   */
  createBusiness(name: string): { businessId: string; doName: string } {
    const id = newBusinessId();
    const doName = `business:${id}`;
    const at = nowIso();
    this.sqlite
      .prepare(
        "INSERT INTO businesses (id, do_name, name, created_at, identity_imported_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, doName, name, at, at);
    // Its MCP endpoint becomes a protected resource of the next Better Auth instance.
    forgetAuthInstances(this.authDeps);
    return { businessId: id, doName };
  }

  /**
   * Copies a page of a business's identity rows in, keeping every id. Rows already here are left
   * alone, so an interrupted copy can run again. Returns how many rows were added and skipped
   * (skipped: already here, or rejected by a constraint).
   */
  importIdentity(businessId: string, rows: IdentityRows): { added: number; skipped: number } {
    let added = 0;
    let skipped = 0;
    for (const table of IDENTITY_TABLES) {
      for (const source of rows[table] ?? []) {
        const row = table === "auth_api_tokens" ? { ...source, business_id: businessId } : source;
        const before = this.changes();
        try {
          insertRow(this.sqlite, table, row);
        } catch (err) {
          console.warn(
            `Directory: a ${table} row couldn't be copied:`,
            err instanceof Error ? err.message : err,
          );
        }
        if (this.changes() > before) added += 1;
        else skipped += 1;
      }
    }
    return { added, skipped };
  }

  private changes(): number {
    const row = this.sqlite.prepare("SELECT total_changes() AS n").get() as { n?: number };
    return Number(row?.n ?? 0);
  }

  /**
   * Ends the copy: the business's members become members here, and on the first copy of an install
   * Better Auth's secret comes along, so session cookies and connected apps' tokens stay valid.
   */
  finishIdentityImport(
    businessId: string,
    info: { memberIds: string[]; secret: string | null },
  ): { identityImportedAt: string } {
    const row = this.sqlite
      .prepare("SELECT do_name, identity_imported_at FROM businesses WHERE id = ?")
      .get(businessId) as { do_name: string; identity_imported_at: string | null } | undefined;
    if (!row) throw new Error("Unknown business");
    if (row.identity_imported_at) return { identityImportedAt: row.identity_imported_at };
    const otherImports = this.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM businesses WHERE identity_imported_at IS NOT NULL AND do_name NOT LIKE 'business:%' AND id != ?",
      )
      .get(businessId) as { n: number };
    const isInitialImport = Number(otherImports.n) === 0;
    if (info.secret && isInitialImport) {
      setMeta(this.sqlite, "better_auth_secret", info.secret);
      forgetAuthInstances(this.authDeps);
    }
    this.addMembers(businessId, info.memberIds);
    // Initial grant backfill: run once on the first primary import of pre-0.8 auth rows, never
    // for a newly created business or after the initial backfill has completed.
    const backfillKey = "mcp_grants_backfilled_at";
    if (isInitialImport && row.do_name === "primary" && !getMeta(this.sqlite, backfillKey)) {
      this.sqlite.exec(BACKFILL_MCP_GRANTS);
      setMeta(this.sqlite, backfillKey, nowIso());
    }
    const at = nowIso();
    this.sqlite
      .prepare("UPDATE businesses SET identity_imported_at = ? WHERE id = ?")
      .run(at, businessId);
    return { identityImportedAt: at };
  }

  private addMembers(businessId: string, userIds: string[], roleLabel: string | null = null): void {
    for (const userId of userIds)
      this.sqlite
        .prepare(
          `INSERT INTO business_memberships (user_id, business_id, status, role_label, created_at) VALUES (?, ?, 'active', ?, ?)
           ON CONFLICT(user_id, business_id) DO UPDATE SET status = 'active',
             role_label = COALESCE(excluded.role_label, business_memberships.role_label)`,
        )
        .run(userId, businessId, roleLabel, nowIso());
  }

  /**
   * Makes the person an active member, as addMembers does, but leaves a pending invitation as it is
   * (and adds no membership at all for someone the business has only invited).
   */
  private addMemberUnlessInvited(businessId: string, userId: string, roleLabel: string | null) {
    const row = this.sqlite
      .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .get(userId, businessId) as { status?: string } | undefined;
    if (row?.status === "invited") return;
    this.addMembers(businessId, [userId], roleLabel);
  }

  /**
   * A session or token made in the business after the copy (an old Worker version during the
   * deploy): its rows are copied in like the rest, with its member's membership.
   */
  importLateCredential(
    businessId: string,
    rows: IdentityRows,
    memberIds: string[],
  ): { added: number; skipped: number } {
    const result = this.importIdentity(businessId, rows);
    this.addMembers(businessId, memberIds);
    return result;
  }

  private membershipOf(businessId: string, userId: string): string | null {
    const row = this.sqlite
      .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .get(userId, businessId) as { status?: string } | undefined;
    return row?.status ?? null;
  }

  private isMember(businessId: string, userId: string): boolean {
    const row = this.sqlite
      .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .get(userId, businessId) as { status?: string } | undefined;
    return row?.status === "active";
  }

  // -------------------------------------------------------------------------
  // One login, several businesses (#290 stage 4)
  // -------------------------------------------------------------------------

  /** The person who signs in with `email`, if anyone does. */
  findUserByEmail(email: string): { userId: string } | null {
    const row = this.sqlite
      .prepare("SELECT id FROM auth_user WHERE email = ?")
      .get(email.trim().toLowerCase()) as { id: string } | undefined;
    return row ? { userId: row.id } : null;
  }

  /**
   * The id a business gives someone it invites at `email`: their login's, when the address has one;
   * else the one already kept for the address by any business that invited it; else a new one,
   * kept for this business. So every business that invites an address gets the same id, whether or
   * not it has a login, and the answer tells an inviter nothing about that.
   */
  inviteeUserId(businessId: string, email: string, roleLabel: string | null = null): string {
    const address = email.trim().toLowerCase();
    const login = this.findUserByEmail(address);
    if (login) return login.userId;
    const kept = this.sqlite
      .prepare("SELECT user_id FROM invitee_ids WHERE email = ? LIMIT 1")
      .get(address) as { user_id: string } | undefined;
    const userId = kept?.user_id ?? `user-${crypto.randomUUID()}`;
    this.sqlite
      .prepare(
        `INSERT INTO invitee_ids (email, business_id, user_id, role_label, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(email, business_id) DO UPDATE SET user_id = excluded.user_id, role_label = excluded.role_label`,
      )
      .run(address, businessId, userId, roleLabel, nowIso());
    return userId;
  }

  /** The business no longer invites `userId` (the invite was deleted, or its address changed). */
  dropInviteeId(businessId: string, userId: string): void {
    this.sqlite
      .prepare("DELETE FROM invitee_ids WHERE business_id = ? AND user_id = ?")
      .run(businessId, userId);
  }

  /**
   * A login now exists for `userId` (set up through `businessId`'s invitation, or SSO there): the
   * other businesses that invited the address before it had one become pending invitations, as they
   * would be for an address with a login, and the kept ids go.
   */
  private settleInviteeIds(businessId: string, userId: string): void {
    const rows = this.sqlite
      .prepare("SELECT business_id, role_label FROM invitee_ids WHERE user_id = ?")
      .all(userId) as Array<{ business_id: string; role_label: string | null }>;
    if (!rows.length) return;
    for (const row of rows)
      if (row.business_id !== businessId)
        this.inviteMember(row.business_id, userId, row.role_label);
    this.sqlite.prepare("DELETE FROM invitee_ids WHERE user_id = ?").run(userId);
  }

  /** Ids other businesses than `businessId` keep for addresses they invited. */
  private inviteeIdsElsewhere(businessId: string): Set<string> {
    const rows = this.sqlite
      .prepare("SELECT DISTINCT user_id FROM invitee_ids WHERE business_id != ?")
      .all(businessId) as Array<{ user_id: string }>;
    return new Set(rows.map((row) => row.user_id));
  }

  /**
   * The name someone with a login goes by (#831): their My Account name, else their login's. A
   * business that invites them uses it, not the name typed in the invite.
   */
  nameOf(userId: string): { firstName: string; lastName: string } | null {
    const profile = this.sqlite
      .prepare("SELECT first_name, last_name FROM user_profiles WHERE user_id = ?")
      .get(userId) as { first_name: string; last_name: string } | undefined;
    if (profile?.first_name || profile?.last_name)
      return { firstName: profile.first_name, lastName: profile.last_name };
    const user = this.sqlite.prepare("SELECT name FROM auth_user WHERE id = ?").get(userId) as
      | { name: string }
      | undefined;
    const name = user?.name.trim() ?? "";
    if (!name) return null;
    const space = name.indexOf(" ");
    return space < 0
      ? { firstName: name, lastName: "" }
      : { firstName: name.slice(0, space), lastName: name.slice(space + 1).trim() };
  }

  /** A person's businesses: the ones they belong to, and the ones they're invited to. */
  listBusinessesOf(userId: string): Array<{
    businessId: string;
    name: string;
    primary: boolean;
    status: "active" | "invited";
    roleLabel: string | null;
    lastUsedAt: string | null;
  }> {
    const rows = this.sqlite
      .prepare(
        `SELECT b.id, b.name, b.do_name, m.status, m.role_label, m.last_used_at
         FROM business_memberships m JOIN businesses b ON b.id = m.business_id
         WHERE m.user_id = ? AND b.status = 'active' AND m.status IN ('active', 'invited')
         ORDER BY b.created_at`,
      )
      .all(userId) as Array<{
      id: string;
      name: string;
      do_name: string;
      status: "active" | "invited";
      role_label: string | null;
      last_used_at: string | null;
    }>;
    return rows.map((r) => ({
      businessId: r.id,
      name: r.name,
      primary: r.do_name === "primary",
      status: r.status,
      roleLabel: r.role_label,
      lastUsedAt: r.last_used_at,
    }));
  }

  /**
   * Invites someone who already has a login to the business: a pending membership, which they
   * accept (or decline) from their business switcher. No second login is made.
   */
  inviteMember(businessId: string, userId: string, roleLabel: string | null): void {
    this.sqlite
      .prepare(
        `INSERT INTO business_memberships (user_id, business_id, status, role_label, created_at)
         VALUES (?, ?, 'invited', ?, ?)
         ON CONFLICT(user_id, business_id) DO UPDATE SET status =
           CASE WHEN business_memberships.status = 'active' THEN 'active' ELSE 'invited' END,
           role_label = excluded.role_label`,
      )
      .run(userId, businessId, roleLabel, nowIso());
  }

  /**
   * The member's role in the business changed (or they were suspended, archived or deleted: null),
   * recorded in the same operation, so "Owner of at least one business" is always current.
   * When `reactivate` is true (restoring a suspended or archived member to Active), their
   * membership status flips from 'inactive' back to 'active' (leaving pending invitations alone).
   */
  setMembershipRole(
    businessId: string,
    userId: string,
    roleLabel: string | null,
    reactivate = false,
  ): void {
    if (reactivate) {
      this.sqlite
        .prepare(
          `UPDATE business_memberships
           SET role_label = ?,
               status = CASE WHEN status = 'inactive' THEN 'active' ELSE status END
           WHERE user_id = ? AND business_id = ?`,
        )
        .run(roleLabel, userId, businessId);
      return;
    }
    this.sqlite
      .prepare(
        "UPDATE business_memberships SET role_label = ? WHERE user_id = ? AND business_id = ?",
      )
      .run(roleLabel, userId, businessId);
  }

  /** Accepts a pending invitation. False when there's none. */
  acceptInvitation(businessId: string, userId: string): boolean | "verify_email" {
    const row = this.sqlite
      .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .get(userId, businessId) as { status?: string } | undefined;
    if (row?.status !== "invited") return row?.status === "active";
    // Joining another business needs a sign-in email the person proved they receive mail at: a
    // business that made the login (and maybe saw its invite link) can't use it to join others.
    // Only an address this business or the install confirmed counts (see email_confirmations).
    if (!this.isEmailVerified(userId, businessId)) return "verify_email";
    this.sqlite
      .prepare(
        "UPDATE business_memberships SET status = 'active', last_used_at = ? WHERE user_id = ? AND business_id = ?",
      )
      .run(nowIso(), userId, businessId);
    this.revokeBusinessInviteToken(businessId, userId);
    return true;
  }

  /** Declines a pending invitation. False when there's none. */
  declineInvitation(businessId: string, userId: string): boolean {
    const row = this.sqlite
      .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .get(userId, businessId) as { status?: string } | undefined;
    if (row?.status !== "invited") return false;
    this.sqlite
      .prepare("DELETE FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .run(userId, businessId);
    this.revokeBusinessInviteToken(businessId, userId);
    return true;
  }

  /**
   * The person's profile, the same in every business (#729): name, email, phone and time zone.
   * Null when they never set one here (an older install): their businesses' records stand.
   */
  profileOf(userId: string): PersonalProfile | null {
    const row = this.sqlite
      .prepare(
        `SELECT p.first_name, p.last_name, p.phone, p.timezone, p.language, p.updated_at, u.email
         FROM user_profiles p JOIN auth_user u ON u.id = p.user_id WHERE p.user_id = ?`,
      )
      .get(userId) as
      | {
          first_name: string;
          last_name: string;
          phone: string;
          timezone: string;
          language: string | null;
          updated_at: string;
          email: string;
        }
      | undefined;
    if (!row) return null;
    return {
      firstName: row.first_name,
      lastName: row.last_name,
      email: row.email.endsWith("@users.invalid") ? "" : row.email,
      phone: row.phone,
      timezone: row.timezone,
      language: row.language,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Saves the person's profile for every business. The email is their sign-in: refused when
   * someone else on the install signs in with it (the business checked the current password).
   */
  updateProfile(
    userId: string,
    profile: Omit<PersonalProfile, "updatedAt">,
  ): { ok: true; profile: PersonalProfile } | { ok: false; error: string } {
    if (!this.sqlite.prepare("SELECT 1 AS x FROM auth_user WHERE id = ?").get(userId))
      return { ok: false, error: "Unknown person" };
    // The sign-in email isn't changed here: only by its emailed link (startEmailChange).
    const name = [profile.firstName, profile.lastName].filter(Boolean).join(" ").trim();
    this.sqlite
      .prepare(
        `UPDATE auth_user SET name = COALESCE(NULLIF(?, ''), name), updated_at = ? WHERE id = ?`,
      )
      .run(name, Date.now(), userId);
    const at = nowIso();
    this.sqlite
      .prepare(
        `INSERT INTO user_profiles (user_id, first_name, last_name, phone, timezone, language, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET first_name = excluded.first_name,
           last_name = excluded.last_name, phone = excluded.phone, timezone = excluded.timezone,
           language = excluded.language, updated_at = excluded.updated_at`,
      )
      .run(
        userId,
        profile.firstName,
        profile.lastName,
        profile.phone,
        profile.timezone,
        profile.language ?? "",
        at,
      );
    return { ok: true, profile: this.profileOf(userId)! };
  }

  /**
   * The person's other businesses, including the ones they're invited to (to bring their profile
   * there, #753).
   */
  otherBusinessesOf(userId: string, businessId: string): string[] {
    return this.listBusinessesOf(userId)
      .filter((b) => b.businessId !== businessId)
      .map((b) => b.businessId);
  }

  /** The business was opened: the next sign-in starts there. Answers the person's profile. */
  touchMembership(
    businessId: string,
    userId: string,
    roleLabel: string | null,
  ): PersonalProfile | null {
    this.touchMembershipRow(businessId, userId, roleLabel);
    return this.profileOf(userId);
  }

  private touchMembershipRow(businessId: string, userId: string, roleLabel: string | null): void {
    this.sqlite
      .prepare(
        "UPDATE business_memberships SET last_used_at = ?, role_label = COALESCE(?, role_label) WHERE user_id = ? AND business_id = ? AND status = 'active'",
      )
      .run(nowIso(), roleLabel, userId, businessId);
  }

  /** Who the request's credential belongs to, whatever business it is for (invitations, setup). */
  async whoIs(meta: CredentialMeta): Promise<{ userId: string } | null> {
    const raw = parseSessionTokenFromHeaders({
      authorization: meta.authorization ?? undefined,
      cookie: meta.cookie ?? undefined,
    });
    if (!raw || raw.startsWith(API_TOKEN_PREFIX) || looksLikeJwt(raw)) return null;
    const token = readSessionToken(raw, this.secret());
    const session = token ? getSession(this.sqlite, token) : null;
    return session ? { userId: session.userSourceId } : null;
  }

  /**
   * Email and password sign-in for someone who isn't a member of the business the request reached
   * (they belong to another one): Better Auth's sign-in, then the business to open.
   */
  async signInAnywhere(
    email: string,
    password: string,
    request: RequestInfo,
    /** A business not to open (the one that refused them, #748). */
    excludeBusinessId: string | null = null,
  ): Promise<{
    ok: boolean;
    twoFactorRequired: boolean;
    cookies: string[];
    businessId: string | null;
    /** Better Auth's sign-in limiter refused the try (#754): seconds until it may be tried again. */
    retryAfterSeconds?: number;
  }> {
    const failed = { ok: false, twoFactorRequired: false, cookies: [], businessId: null };
    const user = this.findUserByEmail(email);
    if (!user || !hasCredential(this.sqlite, user.userId)) {
      verifyPassword(this.sqlite, "__none__", password);
      return failed;
    }
    const businesses = this.listBusinessesOf(user.userId).filter(
      (b) => b.status === "active" && b.businessId !== excludeBusinessId,
    );
    if (!businesses.length) {
      verifyPassword(this.sqlite, "__none__", password);
      return failed;
    }
    const origin = originOf(request.url, request.forwardedProto);
    const response = await authFor(this.authDeps, origin).handler(
      new Request(`${origin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "user-agent": request.userAgent ?? "",
          "cf-connecting-ip": request.clientIp,
        },
        body: JSON.stringify({ email: email.trim().toLowerCase(), password, rememberMe: true }),
      }),
    );
    if (response.status === 429) return { ...failed, retryAfterSeconds: retryAfterOf(response) };
    if (!response.ok) return failed;
    const body = (await response.json().catch(() => ({}))) as { twoFactorRedirect?: boolean };
    const lastUsed = [...businesses].sort((a, b) =>
      String(b.lastUsedAt ?? "").localeCompare(String(a.lastUsedAt ?? "")),
    )[0]!;
    return {
      ok: true,
      twoFactorRequired: Boolean(body.twoFactorRedirect),
      cookies: response.headers.getSetCookie(),
      businessId: lastUsed.businessId,
    };
  }

  /** The email someone signs in with, or null when they have no login. */
  loginEmailOf(userId: string): string | null {
    const row = this.sqlite.prepare("SELECT email FROM auth_user WHERE id = ?").get(userId) as
      | { email: string }
      | undefined;
    return row ? row.email : null;
  }

  /**
   * Whether this person already has a login of their own: a password, or another business. Such
   * a login is never given a set-password (invite) link by a business, and its sign-in email is
   * theirs to change.
   */
  hasEstablishedLogin(businessId: string, userId: string): boolean {
    if (this.loginEmailOf(userId) === null) return false;
    return (
      hasCredential(this.sqlite, userId) ||
      this.hasOidcLink(userId) ||
      this.hasOtherMembership(businessId, userId)
    );
  }

  private hasOidcLink(userId: string): boolean {
    return Boolean(
      this.sqlite.prepare("SELECT 1 AS x FROM oidc_links WHERE user_id = ?").get(userId),
    );
  }

  private hasOtherMembership(businessId: string, userId: string): boolean {
    return Boolean(
      this.sqlite
        .prepare(
          "SELECT 1 AS x FROM business_memberships WHERE user_id = ? AND business_id != ? AND status IN ('active', 'invited')",
        )
        .get(userId, businessId),
    );
  }

  /** Creates or updates the person and makes them a member of the business. Returns their email. */
  ensureMember(businessId: string, userId: string, profile: IdentityProfile): string {
    const email = this.ensureLogin(businessId, userId, profile);
    this.addMembers(businessId, [userId], profile.roleLabel ?? null);
    return email;
  }

  /** Creates or updates the person's login (not their membership). Returns their email. */
  private ensureLogin(businessId: string, userId: string, profile: IdentityProfile): string {
    // A profile saved in My Account (#729) wins over any one business's copy of it.
    // So does an established login (a password, or another business): a business's copy of the
    // person never rewrites their sign-in. Only My Account (updateProfile) does.
    const existing = this.loginEmailOf(userId);
    const established =
      existing !== null &&
      (hasCredential(this.sqlite, userId) || this.hasOtherMembership(businessId, userId));
    const own = this.sqlite
      .prepare("SELECT 1 AS x FROM user_profiles WHERE user_id = ?")
      .get(userId);
    return existing !== null && (own || established)
      ? existing
      : upsertAuthUser(this.sqlite, userId, profile);
  }

  /**
   * The member left the business (deleted from its team): the membership goes, and with no other
   * membership left, the person's sign-in data goes too (sessions, password, two-factor, apps).
   */
  removeMember(businessId: string, userId: string, opts: { deleted?: boolean } = {}): void {
    // Deleted from the team: SSO's automatic provisioning won't add them back to this business.
    if (opts.deleted) this.rememberRemovedForSso(businessId, userId);
    this.disconnectAllApps(businessId, userId);
    this.sqlite
      .prepare("DELETE FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .run(userId, businessId);
    this.revokeApiTokens(businessId, userId);
    this.revokeBusinessInviteToken(businessId, userId);
    this.dropInviteeId(businessId, userId);
    const activeElsewhere = this.sqlite
      .prepare("SELECT 1 AS x FROM business_memberships WHERE user_id = ? AND status = 'active'")
      .get(userId);
    if (!activeElsewhere) this.revokeSessions(userId);
    const others = this.sqlite
      .prepare("SELECT COUNT(*) AS n FROM business_memberships WHERE user_id = ?")
      .get(userId) as { n: number };
    if (Number(others.n) > 0) return;
    this.sqlite.prepare("DELETE FROM auth_tokens WHERE user_source_id = ?").run(userId);
    for (const table of ["oauth_access_token", "oauth_refresh_token", "oauth_consent"])
      this.sqlite.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(userId);
    this.sqlite.prepare("UPDATE oauth_client SET user_id = NULL WHERE user_id = ?").run(userId);
    this.sqlite.prepare("DELETE FROM oidc_links WHERE user_id = ?").run(userId);
    this.sqlite.prepare("DELETE FROM auth_user WHERE id = ?").run(userId);
  }

  private rememberRemovedForSso(businessId: string, userId: string): void {
    const now = nowIso();
    const insert = this.sqlite.prepare(
      "INSERT INTO oidc_removed (business_id, issuer, subject, email, removed_at) VALUES (?, ?, ?, ?, ?)",
    );
    const links = this.sqlite
      .prepare("SELECT issuer, subject, email FROM oidc_links WHERE user_id = ?")
      .all(userId) as Array<{ issuer: string; subject: string; email: string }>;
    for (const link of links)
      insert.run(businessId, link.issuer, link.subject, link.email.trim().toLowerCase(), now);
    const login = this.sqlite.prepare("SELECT email FROM auth_user WHERE id = ?").get(userId) as
      | { email: string }
      | undefined;
    if (login?.email) insert.run(businessId, "", "", login.email.trim().toLowerCase(), now);
  }

  /**
   * The member was suspended, archived or deleted in this business (#814): their personal access
   * tokens and connected apps for it stop now, and their membership here becomes inactive. Their
   * sign-in is shared with their other businesses, so it stays while another active business
   * remains. With no other active business left, their sessions go too.
   */
  cutAccess(businessId: string, userId: string): void {
    this.sqlite
      .prepare(
        "UPDATE business_memberships SET status = 'inactive' WHERE user_id = ? AND business_id = ? AND status = 'active'",
      )
      .run(userId, businessId);
    this.revokeApiTokens(businessId, userId);
    this.disconnectAllApps(businessId, userId);
    this.revokeBusinessInviteToken(businessId, userId);
    const elsewhere = this.sqlite
      .prepare(
        "SELECT 1 AS x FROM business_memberships WHERE user_id = ? AND business_id != ? AND status = 'active'",
      )
      .get(userId, businessId);
    if (!elsewhere) this.revokeSessions(userId);
  }

  /**
   * Once per business, on upgrade: people suspended, archived or deleted before cutAccess existed
   * (0.8.10) still have an active membership here, so it is cut now. The mark is set with it: a call
   * that fails is made again at the business's next start.
   */
  cutInactiveMembers(businessId: string, userIds: string[]): void {
    this.sqlite.transaction(() => {
      for (const userId of userIds) this.cutAccess(businessId, userId);
      setMeta(this.sqlite, membersCheckedKey(businessId), nowIso());
    })();
  }

  // -------------------------------------------------------------------------
  // Authentication
  // -------------------------------------------------------------------------

  /**
   * Who the request's credential (session cookie or bearer, personal access token, or on /api/mcp
   * an OAuth access token) belongs to, if they are an active member of `businessId`.
   */
  async authenticate(businessId: string, meta: CredentialMeta): Promise<AuthenticateResult> {
    const none: AuthenticateResult = { principal: null, refreshedCookie: null, unknown: null };
    const raw = parseSessionTokenFromHeaders({
      authorization: meta.authorization ?? undefined,
      cookie: meta.cookie ?? undefined,
    });
    if (!raw) return none;
    const viaBearer = (meta.authorization ?? "").toLowerCase().startsWith("bearer ");
    const pathname = new URL(meta.url).pathname;

    if (raw.startsWith(API_TOKEN_PREFIX)) {
      const apiToken = getApiToken(this.sqlite, raw);
      if (!apiToken) return { ...none, unknown: { kind: "apiToken", token: raw } };
      if (!this.apiTokenInBusiness(apiToken.id, businessId)) return { ...none, notMember: true };
      if (!this.isMember(businessId, apiToken.userSourceId)) return { ...none, notMember: true };
      return {
        ...none,
        principal: {
          userId: apiToken.userSourceId,
          token: raw,
          readOnly: apiToken.readOnly,
          apiTokenId: apiToken.id,
          apiTokenName: apiToken.name,
        },
      };
    }

    if (viaBearer && looksLikeJwt(raw)) {
      // OAuth access tokens only work on the MCP endpoint of the host they were issued for
      // (RFC 8707 audience), and that endpoint is one business's: the token must be for the
      // business the request reached, whatever the request names.
      if (!isMcpPath(pathname)) return none;
      const endpoint = this.mcpPathOf(businessId);
      if (!endpoint || pathname !== endpoint) return none;
      const grant = await verifyMcpAccessToken(
        this.authDeps,
        originOf(meta.url, meta.forwardedProto),
        raw,
        endpoint,
      );
      if (!grant) return none;
      // Connected to this business, and not disconnected here since.
      if (!this.hasGrant(businessId, grant.userSourceId, grant.clientId)) return none;
      if (!this.isMember(businessId, grant.userSourceId)) return { ...none, notMember: true };
      markAppUsed(this.sqlite, grant.userSourceId, grant.clientId);
      const client = this.sqlite
        .prepare("SELECT name FROM oauth_client WHERE client_id = ?")
        .get(grant.clientId) as { name?: string | null } | undefined;
      return {
        ...none,
        principal: {
          userId: grant.userSourceId,
          token: raw,
          readOnly: grant.readOnly,
          oauthClientId: grant.clientId,
          oauthClientName: client?.name ?? undefined,
        },
      };
    }

    const token = readSessionToken(raw, this.secret());
    if (!token) return none;
    const session = getSession(this.sqlite, token);
    if (!session) return { ...none, unknown: { kind: "session", token } };
    if (!this.isMember(businessId, session.userSourceId)) return { ...none, notMember: true };
    return {
      principal: { userId: session.userSourceId, token, sessionCreatedAt: session.createdAt },
      refreshedCookie:
        session.refreshed && !viaBearer ? signSessionToken(token, this.secret()) : null,
      unknown: null,
    };
  }

  private apiTokenInBusiness(id: string, businessId: string): boolean {
    const row = this.sqlite
      .prepare("SELECT business_id FROM auth_api_tokens WHERE id = ?")
      .get(id) as { business_id?: string } | undefined;
    return row?.business_id === businessId;
  }

  /** Starts a browser session for a member. Returns the token and the signed cookie value. */
  startSession(
    businessId: string,
    userId: string,
    profile: IdentityProfile,
    userAgent: string | null,
  ): { token: string; signed: string } {
    // A session never accepts an invitation: only acceptInvitation (or signing in, signIn) does.
    this.ensureLogin(businessId, userId, profile);
    this.addMemberUnlessInvited(businessId, userId, profile.roleLabel ?? null);
    const { token } = createSession(this.sqlite, userId, userAgent);
    return { token, signed: signSessionToken(token, this.secret()) };
  }

  /**
   * Email and password sign-in through Better Auth (which runs two-factor). Without a password on
   * file the answer is a failure that takes as long as a wrong password.
   */
  async signIn(
    businessId: string,
    userId: string,
    profile: IdentityProfile,
    password: string,
    request: RequestInfo,
  ): Promise<{
    ok: boolean;
    twoFactorRequired: boolean;
    cookies: string[];
    /** Better Auth's sign-in limiter refused the try (#754): seconds until it may be tried again. */
    retryAfterSeconds?: number;
  }> {
    // A login that belongs to other businesses and was never invited here (no membership of any
    // status) isn't this business's member, whatever id its team list shows: only an invitation
    // (inviteMember, or an invite link) joins it.
    if (
      !this.membershipOf(businessId, userId) &&
      this.otherMembershipCount(businessId, userId) > 0
    ) {
      verifyPassword(this.sqlite, "__none__", password);
      return { ok: false, twoFactorRequired: false, cookies: [] };
    }
    // The membership is made only once the password is right: a wrong one never joins (invitations).
    const email = this.ensureLogin(businessId, userId, profile);
    if (!hasCredential(this.sqlite, userId)) {
      verifyPassword(this.sqlite, "__none__", password);
      return { ok: false, twoFactorRequired: false, cookies: [] };
    }
    const origin = originOf(request.url, request.forwardedProto);
    const response = await authFor(this.authDeps, origin).handler(
      new Request(`${origin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "user-agent": request.userAgent ?? "",
          "cf-connecting-ip": request.clientIp,
        },
        body: JSON.stringify({ email, password, rememberMe: true }),
      }),
    );
    if (response.status === 429)
      return {
        ok: false,
        twoFactorRequired: false,
        cookies: [],
        retryAfterSeconds: retryAfterOf(response),
      };
    if (!response.ok) return { ok: false, twoFactorRequired: false, cookies: [] };
    const body = (await response.json().catch(() => ({}))) as { twoFactorRedirect?: boolean };
    if (body.twoFactorRedirect) {
      // The password alone never joins: an invitation is accepted once the code is right too
      // (completePendingJoins, after the two-factor sign-in).
      this.deferJoin(businessId, userId, profile.roleLabel ?? null);
    } else {
      this.addMembers(businessId, [userId], profile.roleLabel ?? null);
      this.revokeBusinessInviteToken(businessId, userId);
    }
    return {
      ok: true,
      twoFactorRequired: Boolean(body.twoFactorRedirect),
      cookies: response.headers.getSetCookie(),
    };
  }

  /** Joining `businessId` waits for the person's two-factor code (signIn). */
  private deferJoin(businessId: string, userId: string, roleLabel: string | null): void {
    const row = this.sqlite
      .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .get(userId, businessId) as { status?: string } | undefined;
    if (row?.status === "active") return;
    const now = Date.now();
    this.sqlite.prepare("DELETE FROM pending_joins WHERE expires_at <= ?").run(now);
    this.sqlite
      .prepare(
        `INSERT INTO pending_joins (user_id, business_id, role_label, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, business_id) DO UPDATE SET role_label = excluded.role_label, expires_at = excluded.expires_at`,
      )
      .run(userId, businessId, roleLabel, now + PENDING_JOIN_MS);
  }

  /**
   * The person finished a two-factor sign-in: the businesses whose invitation their password
   * sign-in was waiting to accept are joined now. A membership suspended meanwhile stays so.
   */
  private completePendingJoins(userId: string): void {
    const now = Date.now();
    const rows = this.sqlite
      .prepare(
        "SELECT business_id, role_label FROM pending_joins WHERE user_id = ? AND expires_at > ?",
      )
      .all(userId, now) as Array<{ business_id: string; role_label: string | null }>;
    this.sqlite.prepare("DELETE FROM pending_joins WHERE user_id = ?").run(userId);
    for (const row of rows) {
      const current = this.sqlite
        .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
        .get(userId, row.business_id) as { status?: string } | undefined;
      if (current && current.status !== "invited") continue;
      this.addMembers(row.business_id, [userId], row.role_label);
      this.revokeBusinessInviteToken(row.business_id, userId);
    }
  }

  /** The person's membership status in `businessId` (active, invited, inactive), or null. */
  membershipStatus(businessId: string, userId: string): string | null {
    const row = this.sqlite
      .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
      .get(userId, businessId) as { status?: string } | undefined;
    return row?.status ?? null;
  }

  /** Revokes the session a request presented (a signed cookie value or a bare bearer token). */
  logout(raw: string): void {
    const token = readSessionToken(raw, this.secret());
    if (token) revokeSession(this.sqlite, token);
  }

  verifyPassword(userId: string, password: string): boolean {
    return verifyPassword(this.sqlite, userId, password);
  }

  hasCredential(userId: string): boolean {
    return hasCredential(this.sqlite, userId);
  }

  hasTwoFactor(userId: string): boolean {
    return hasTwoFactor(this.sqlite, userId);
  }

  /** Which of these people have a password. */
  usersWithCredentials(userIds: string[]): string[] {
    return userIds.filter((id) => hasCredential(this.sqlite, id));
  }

  /** Sets a member's password. `revokeSessions`: sign them out everywhere, except `keepToken`. */
  setPassword(
    businessId: string,
    userId: string,
    profile: IdentityProfile,
    password: string,
    opts: { revokeSessions: boolean; keepToken?: string | null; join?: boolean },
  ): void {
    // Setting a password never accepts an invitation (a reset link opened in a business the person
    // is only invited to): only an invite link for a new login (`join`) or acceptInvitation does.
    this.ensureLogin(businessId, userId, profile);
    if (opts.join) this.addMembers(businessId, [userId], profile.roleLabel ?? null);
    else this.addMemberUnlessInvited(businessId, userId, profile.roleLabel ?? null);
    setCredentialHash(this.sqlite, userId, hashPassword(password));
    this.settleInviteeIds(businessId, userId);
    if (opts.revokeSessions) revokeUserSessions(this.sqlite, userId, opts.keepToken ?? null);
    // Cancel any pending email-change links and unused password-reset links when a password is set.
    this.sqlite.prepare("DELETE FROM email_change_tokens WHERE user_id = ?").run(userId);
    this.cancelResetLinks(userId);
    // The password came from an emailed invite link (consumeUserToken): its address is confirmed.
    const emailed = parseSentNote(this.takeMeta(`invite-confirms:${userId}`));
    if (emailed && this.loginEmailOf(userId) === emailed.email)
      this.markEmailVerified(userId, emailed.email, emailed.by);
  }

  /** Cancels the person's unused password-reset links, with the notes kept for each. */
  private cancelResetLinks(userId: string): void {
    const resetRows = this.sqlite
      .prepare("SELECT token_hash FROM auth_tokens WHERE user_source_id = ? AND purpose = 'reset'")
      .all(userId) as Array<{ token_hash: string }>;
    if (!resetRows.length) return;
    this.sqlite
      .prepare("DELETE FROM auth_tokens WHERE user_source_id = ? AND purpose = 'reset'")
      .run(userId);
    for (const row of resetRows) {
      this.takeMeta(`link-sent-by:${row.token_hash}`);
      this.takeMeta(`link-sent-to:${row.token_hash}`);
    }
  }

  revokeSessions(userId: string, exceptToken: string | null = null): void {
    revokeUserSessions(this.sqlite, userId, exceptToken);
  }

  /**
   * A reset or invite link. `sentBy`: whose mail it is emailed through (a business id, or
   * "install"), noted so that using it confirms the address for that sender only.
   * `businessId`: for invite tokens, scopes the link to one inviting business so concurrent
   * invitations from different businesses do not overwrite each other or probe other businesses.
   */
  createUserToken(
    userId: string,
    purpose: TokenPurpose,
    sentBy: string | null = null,
    businessId: string | null = null,
  ): { token: string; expiresAt: string } {
    if (purpose === "invite" && businessId) {
      this.revokeBusinessInviteToken(businessId, userId);
      const { token, expiresAt } = createUserToken(this.sqlite, userId, purpose, false);
      const hash = sha256Hex(token);
      setMeta(this.sqlite, `invite-token:${businessId}:${userId}`, hash);
      setMeta(this.sqlite, `invite-business:${hash}`, businessId);
      if (sentBy) setMeta(this.sqlite, `link-sent-by:${hash}`, sentBy);
      return { token, expiresAt: expiresAt.toISOString() };
    }
    const { token, expiresAt } = createUserToken(this.sqlite, userId, purpose);
    if (sentBy) setMeta(this.sqlite, `link-sent-by:${sha256Hex(token)}`, sentBy);
    // A reset link is emailed to the sign-in address of now: only that address is what using it
    // proves, and only while it is still the login's (an email change may land in between).
    const sentTo = purpose === "reset" ? this.loginEmailOf(userId) : null;
    if (sentTo) setMeta(this.sqlite, `link-sent-to:${sha256Hex(token)}`, sentTo);
    return { token, expiresAt: expiresAt.toISOString() };
  }

  peekUserToken(token: string) {
    const found = peekUserToken(this.sqlite, token);
    if (!found) return null;
    const businessId =
      found.purpose === "invite"
        ? getMeta(this.sqlite, `invite-business:${sha256Hex(token)}`)
        : null;
    return { ...found, businessId };
  }

  /** Revokes the single pending invite token for one `(businessId, userId)` pair, if any. */
  private revokeBusinessInviteToken(businessId: string, userId: string): void {
    const hash = this.takeMeta(`invite-token:${businessId}:${userId}`);
    if (!hash) return;
    this.sqlite.prepare("DELETE FROM auth_tokens WHERE token_hash = ?").run(hash);
    this.takeMeta(`invite-business:${hash}`);
    this.takeMeta(`invite-emailed:${hash}`);
    this.takeMeta(`link-sent-by:${hash}`);
  }

  /** Cancels open invite/reset links (an invitee's email was corrected). */
  revokeUserTokens(userId: string, businessId: string | null = null): void {
    if (businessId) this.revokeBusinessInviteToken(businessId, userId);
    if (!businessId || !this.hasEstablishedLogin(businessId, userId))
      this.sqlite.prepare("DELETE FROM auth_tokens WHERE user_source_id = ?").run(userId);
  }

  /**
   * An invite link was emailed to `email` (noted only when the email went out: a link the inviter
   * was shown, to pass on, proves nothing). Using it then proves the person gets mail there (#831).
   */
  noteInviteEmailed(token: string, email: string, sentBy: string): void {
    const hash = sha256Hex(token);
    const live = this.sqlite
      .prepare("SELECT 1 AS x FROM auth_tokens WHERE token_hash = ? AND purpose = 'invite'")
      .get(hash);
    if (live)
      setMeta(
        this.sqlite,
        `invite-emailed:${hash}`,
        JSON.stringify({ email: email.trim().toLowerCase(), by: sentBy }),
      );
  }

  /**
   * For an existing login signing in via an emailed invite link: if `token` is a live invite token
   * for this `(businessId, userId)` that was emailed to their current sign-in address through this
   * business's or the install's mail, consume it and mark their address confirmed for that sender.
   * Copy-link fallbacks were never noted as emailed, so they return false without confirming.
   */
  confirmEmailedInvite(businessId: string, userId: string, token: string): boolean {
    const peeked = this.peekUserToken(token);
    if (!peeked || peeked.purpose !== "invite" || peeked.userSourceId !== userId) return false;
    if (peeked.businessId && peeked.businessId !== businessId) return false;
    const hash = sha256Hex(token);
    const emailed = parseSentNote(getMeta(this.sqlite, `invite-emailed:${hash}`));
    if (!emailed) return false;
    if (emailed.by !== businessId && emailed.by !== "install") return false;
    if (this.loginEmailOf(userId) !== emailed.email) return false;
    const consumed = this.consumeUserToken(token);
    if (!consumed) return false;
    this.takeMeta(`invite-confirms:${userId}`);
    this.markEmailVerified(userId, emailed.email, emailed.by);
    return true;
  }

  /** Takes a note made by noteInviteEmailed or consumeUserToken (it's used once). */
  private takeMeta(key: string): string | null {
    const value = getMeta(this.sqlite, key);
    if (value !== null) this.sqlite.prepare("DELETE FROM app_meta WHERE key = ?").run(key);
    return value;
  }

  consumeUserToken(token: string) {
    const hash = token ? sha256Hex(token) : "";
    const consumed = consumeUserToken(this.sqlite, token);
    if (!consumed) return null;
    const businessId = hash ? this.takeMeta(`invite-business:${hash}`) : null;
    if (
      businessId &&
      getMeta(this.sqlite, `invite-token:${businessId}:${consumed.userSourceId}`) === hash
    ) {
      this.takeMeta(`invite-token:${businessId}:${consumed.userSourceId}`);
    }
    const sentBy = hash ? this.takeMeta(`link-sent-by:${hash}`) : null;
    const sentTo = hash ? this.takeMeta(`link-sent-to:${hash}`) : null;
    if (consumed.purpose === "reset") {
      // A reset through mail one business reads (its own, or a link nobody emailed) gives that
      // business's owner the password: earlier proofs of the address stop counting anywhere.
      if (sentBy !== "install") this.forgetEmailConfirmations(consumed.userSourceId);
      // The link went to the sign-in address it was made for: using it proves the person gets
      // mail there, as far as the mail it went through can tell, if that is still the address.
      const loginEmail = this.loginEmailOf(consumed.userSourceId);
      if (sentTo && loginEmail === sentTo)
        this.markEmailVerified(consumed.userSourceId, sentTo, sentBy);
    }
    // So does an emailed invite link, once its password is set (setPassword makes the login).
    const emailed = hash ? this.takeMeta(`invite-emailed:${hash}`) : null;
    if (consumed.purpose === "invite" && emailed)
      setMeta(this.sqlite, `invite-confirms:${consumed.userSourceId}`, emailed);
    return { ...consumed, businessId };
  }

  /**
   * Counts one use of `key` against an install-wide limit (every business shares it): for limits
   * on a person's login rather than one business's copy of it. True while under the limit.
   */
  rateLimit(key: string, limit: number, windowMs: number): boolean {
    return durableRateLimit(this.sqlite, key, limit, windowMs).allowed;
  }

  /**
   * Takes one use of `key`'s install-wide `limit` now, before the work it guards (a sign-in's
   * password check), so requests sent together can't all pass before the first is counted.
   * `firstRefused` is true for the one use that went over the limit (record a lockout once).
   */
  rateLimitTake(
    key: string,
    limit: number,
    windowMs: number,
  ): { allowed: boolean; retryAfterMs: number; firstRefused: boolean } {
    const result = durableRateLimit(this.sqlite, key, limit, windowMs);
    return { ...result, firstRefused: result.count === limit + 1 };
  }

  /** Gives back one use taken with rateLimitTake (the guarded work went through). */
  rateLimitRelease(key: string): void {
    releaseDurableRateLimit(this.sqlite, key);
  }

  /** Whether `key` has used up its install-wide `limit` (counts nothing), and for how long. */
  rateLimitReached(key: string, limit: number): { allowed: boolean; retryAfterMs: number } {
    return durableRateLimitReached(this.sqlite, key, limit);
  }

  /** Starts an install-wide count again (a successful sign-in clears the account's failures). */
  resetRateLimit(key: string): void {
    resetDurableRateLimit(this.sqlite, key);
  }

  /**
   * Whether the person's current sign-in email is one they proved they receive mail at. With
   * `businessId`: proved through that business's mail or the install's (email_confirmations), the
   * only proof that counts for joining it.
   */
  isEmailVerified(userId: string, businessId?: string | null): boolean {
    const email = this.loginEmailOf(userId);
    if (!email) return false;
    if (businessId)
      return Boolean(
        this.sqlite
          .prepare(
            "SELECT 1 AS x FROM email_confirmations WHERE user_id = ? AND email = ? AND confirmed_by IN (?, 'install')",
          )
          .get(userId, email, businessId),
      );
    return Boolean(
      this.sqlite
        .prepare("SELECT 1 AS x FROM email_verifications WHERE user_id = ? AND email = ?")
        .get(userId, email),
    );
  }

  /**
   * Drops every record of the person having proved their sign-in address (and pending changes
   * of it): for when their password was set by something a single business controls (a restore,
   * or a reset link through that business's own mail), so the marks can't vouch for whoever now
   * holds the password, to this business or any other.
   */
  private forgetEmailConfirmations(userId: string): void {
    this.sqlite.prepare("DELETE FROM email_confirmations WHERE user_id = ?").run(userId);
    this.sqlite.prepare("DELETE FROM email_verifications WHERE user_id = ?").run(userId);
    this.sqlite.prepare("DELETE FROM email_verification_tokens WHERE user_id = ?").run(userId);
  }

  /** `by`: whose mail carried the link (a business id or "install"); null when unknown. */
  private markEmailVerified(userId: string, email: string | null, by: string | null): void {
    if (!email || email.endsWith("@users.invalid")) return;
    this.sqlite
      .prepare(
        "INSERT OR IGNORE INTO email_verifications (user_id, email, verified_at) VALUES (?, ?, ?)",
      )
      .run(userId, email, nowIso());
    if (by)
      this.sqlite
        .prepare(
          "INSERT OR IGNORE INTO email_confirmations (user_id, email, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?)",
        )
        .run(userId, email, by, nowIso());
  }

  /**
   * A link to prove the person receives mail at their sign-in email: the token, and the address to
   * email it to. Null without a real sign-in email.
   */
  startEmailVerification(userId: string, sentBy: string): { token: string; email: string } | null {
    const email = this.loginEmailOf(userId);
    if (!email || email.endsWith("@users.invalid")) return null;
    this.sqlite
      .prepare("DELETE FROM email_verification_tokens WHERE user_id = ? OR expires_at < ?")
      .run(userId, nowIso());
    const token = randomToken(32);
    this.sqlite
      .prepare(
        "INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at, sent_by) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        sha256Hex(token),
        userId,
        email,
        new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        sentBy,
      );
    return { token, email };
  }

  /** Uses a verification link. The person, or null when it's unknown, used or expired. */
  confirmEmailVerification(token: string): { userId: string } | null {
    if (!token || token.length > 200) return null;
    const hash = sha256Hex(token);
    const row = this.sqlite
      .prepare(
        "SELECT user_id, email, expires_at, sent_by FROM email_verification_tokens WHERE token_hash = ?",
      )
      .get(hash) as
      | { user_id: string; email: string; expires_at: string; sent_by: string | null }
      | undefined;
    this.sqlite.prepare("DELETE FROM email_verification_tokens WHERE token_hash = ?").run(hash);
    if (!row || Date.parse(row.expires_at) <= Date.now()) return null;
    // Only for the address the link was sent to.
    if (this.loginEmailOf(row.user_id) !== row.email) return null;
    this.markEmailVerified(row.user_id, row.email, row.sent_by);
    return { userId: row.user_id };
  }

  /**
   * Starts a change of the person's sign-in email (My Account): the new address takes effect only
   * when the link emailed to it is opened (confirmEmailChange); until then the old one keeps
   * working. Null when the address is someone else's, or the person has no login.
   */
  startEmailChange(
    userId: string,
    newEmail: string,
    sentBy: string,
  ): { token: string; oldEmail: string; newEmail: string } | null {
    const oldEmail = this.loginEmailOf(userId);
    const email = newEmail.trim().toLowerCase();
    if (!oldEmail || !email || email === oldEmail) return null;
    if (this.sqlite.prepare("SELECT 1 AS x FROM auth_user WHERE email = ?").get(email)) return null;
    // One pending change at a time: a new request replaces the last.
    this.sqlite
      .prepare("DELETE FROM email_change_tokens WHERE user_id = ? OR expires_at < ?")
      .run(userId, nowIso());
    const token = randomToken(32);
    this.sqlite
      .prepare(
        "INSERT INTO email_change_tokens (token_hash, user_id, new_email, expires_at, sent_by) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        sha256Hex(token),
        userId,
        email,
        new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        sentBy,
      );
    return { token, oldEmail, newEmail: email };
  }

  /**
   * Uses an email-change link: the person now signs in with the new address, which counts as
   * confirmed. Null when the link is unknown, used or expired, or the address was taken meanwhile.
   */
  confirmEmailChange(token: string): { userId: string; oldEmail: string; newEmail: string } | null {
    if (!token || token.length > 200) return null;
    const hash = sha256Hex(token);
    const row = this.sqlite
      .prepare(
        "SELECT user_id, new_email, expires_at, sent_by FROM email_change_tokens WHERE token_hash = ?",
      )
      .get(hash) as
      | { user_id: string; new_email: string; expires_at: string; sent_by: string | null }
      | undefined;
    this.sqlite.prepare("DELETE FROM email_change_tokens WHERE token_hash = ?").run(hash);
    if (!row || Date.parse(row.expires_at) <= Date.now()) return null;
    const oldEmail = this.loginEmailOf(row.user_id);
    if (!oldEmail) return null;
    const taken = this.sqlite
      .prepare("SELECT 1 AS x FROM auth_user WHERE email = ? AND id != ?")
      .get(row.new_email, row.user_id);
    if (taken) return null;
    this.sqlite
      .prepare("UPDATE auth_user SET email = ?, email_verified = 1, updated_at = ? WHERE id = ?")
      .run(row.new_email, Date.now(), row.user_id);
    this.sqlite.prepare("DELETE FROM email_change_tokens WHERE user_id = ?").run(row.user_id);
    // Reset links still open were emailed to the old address.
    this.cancelResetLinks(row.user_id);
    this.markEmailVerified(row.user_id, row.new_email, row.sent_by);
    return { userId: row.user_id, oldEmail, newEmail: row.new_email };
  }

  // -------------------------------------------------------------------------
  // Personal access tokens (one business each) and connected apps
  // -------------------------------------------------------------------------

  createApiToken(
    businessId: string,
    userId: string,
    opts: { name: string; readOnly?: boolean; expiresInDays?: number | null },
  ): { token: string; record: ApiTokenRecord } {
    return createApiToken(this.sqlite, userId, { ...opts, businessId });
  }

  listApiTokens(businessId: string, userId: string): ApiTokenRecord[] {
    return listApiTokens(this.sqlite, userId).filter((t) =>
      this.apiTokenInBusiness(t.id, businessId),
    );
  }

  revokeApiToken(businessId: string, userId: string, id: string): boolean {
    const live = this.sqlite
      .prepare(
        "SELECT 1 AS x FROM auth_api_tokens WHERE id = ? AND user_source_id = ? AND business_id = ? AND revoked_at IS NULL",
      )
      .get(id, userId, businessId);
    if (!live) return false;
    this.sqlite.prepare("UPDATE auth_api_tokens SET revoked_at = ? WHERE id = ?").run(nowIso(), id);
    return true;
  }

  revokeApiTokens(businessId: string, userId: string): void {
    this.sqlite
      .prepare(
        "UPDATE auth_api_tokens SET revoked_at = ? WHERE user_source_id = ? AND business_id = ? AND revoked_at IS NULL",
      )
      .run(nowIso(), userId, businessId);
  }

  /** The MCP endpoint path of a business: `/api/mcp` for business #1, else `/api/mcp/<id>`. */
  private mcpPathOf(businessId: string): string | null {
    const row = this.sqlite
      .prepare("SELECT do_name FROM businesses WHERE id = ?")
      .get(businessId) as { do_name?: string } | undefined;
    if (!row?.do_name) return null;
    return row.do_name === "primary" ? "/api/mcp" : `/api/mcp/${businessId}`;
  }

  /** The business whose MCP endpoint `resource` (a URL) is, or null. */
  private businessOfMcpResource(resource: string): string | null {
    let path: string;
    try {
      path = new URL(resource).pathname.replace(/\/$/, "");
    } catch {
      return null;
    }
    if (path === "/api/mcp") {
      const row = this.sqlite
        .prepare("SELECT id FROM businesses WHERE do_name = 'primary'")
        .get() as { id?: string } | undefined;
      return row?.id ?? null;
    }
    const id = /^\/api\/mcp\/(biz_[a-f0-9]{10})$/.exec(path)?.[1];
    return id && this.mcpPathOf(id) ? id : null;
  }

  /**
   * Prunes any MCP resource endpoints from `oauth_consent.resources` that lack a matching active
   * `mcp_grants` row (e.g. a prior consent whose authorization code was never exchanged) so
   * `/oauth2/authorize` prompts for fresh consent cleanly.
   */
  private reconcileConsentResources(userId: string, clientId: string): void {
    const rows = this.sqlite
      .prepare("SELECT id, resources FROM oauth_consent WHERE user_id = ? AND client_id = ?")
      .all(userId, clientId) as Array<{ id: string; resources: string | null }>;
    if (!rows.length) return;
    const grantedIds = (
      this.sqlite
        .prepare("SELECT business_id FROM mcp_grants WHERE user_id = ? AND client_id = ?")
        .all(userId, clientId) as Array<{ business_id: string }>
    ).map((r) => r.business_id);
    const grantedPaths = new Set(
      grantedIds
        .filter((id) => this.isMember(id, userId))
        .map((id) => this.mcpPathOf(id))
        .filter((p): p is string => Boolean(p)),
    );
    const now = Date.now();
    for (const row of rows) {
      const current = parseResourceList(row.resources);
      const kept = current.filter((uri) => {
        const path = pathnameOf(uri);
        return !(path && isMcpPath(path) && !grantedPaths.has(path));
      });
      if (kept.length === current.length) continue;
      this.sqlite
        .prepare("UPDATE oauth_consent SET resources = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(kept), now, row.id);
    }
  }

  /** Whether `userId` may consent to `resource` (active member when it is an MCP endpoint). */
  private canConsentResource(userId: string, resource: string): boolean {
    const path = pathnameOf(resource);
    if (!path || !isMcpPath(path)) return true;
    const businessId = this.businessOfMcpResource(resource);
    return Boolean(businessId && this.isMember(businessId, userId));
  }

  /**
   * Records a per-business MCP grant from an explicit member consent, and keeps `oauth_consent.resources`
   * in sync with all businesses currently granted for `(userId, clientId)`.
   */
  private recordConsentGrant(
    userId: string,
    clientId: string,
    resource: string,
    origin: string,
  ): void {
    const businessId = this.businessOfMcpResource(resource);
    if (!businessId || !this.isMember(businessId, userId)) return;
    this.sqlite
      .prepare(
        "INSERT OR IGNORE INTO mcp_grants (user_id, client_id, business_id, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(userId, clientId, businessId, nowIso());
    let resourceOrigin = origin;
    try {
      resourceOrigin = new URL(resource).origin;
    } catch {
      // fall back to request origin
    }
    const grantedIds = (
      this.sqlite
        .prepare("SELECT business_id FROM mcp_grants WHERE user_id = ? AND client_id = ?")
        .all(userId, clientId) as Array<{ business_id: string }>
    ).map((r) => r.business_id);
    const grantedPaths = new Set(
      grantedIds
        .filter((id) => this.isMember(id, userId))
        .map((id) => this.mcpPathOf(id))
        .filter((p): p is string => Boolean(p)),
    );
    const rows = this.sqlite
      .prepare("SELECT id, resources FROM oauth_consent WHERE user_id = ? AND client_id = ?")
      .all(userId, clientId) as Array<{ id: string; resources: string | null }>;
    for (const row of rows) {
      const next: string[] = [];
      const seen = new Set<string>();
      for (const uri of parseResourceList(row.resources)) {
        const path = pathnameOf(uri);
        if (path && isMcpPath(path) && !grantedPaths.has(path)) continue;
        if (!seen.has(uri)) {
          seen.add(uri);
          next.push(uri);
        }
      }
      for (const path of grantedPaths) {
        const uri = `${resourceOrigin}${path}`;
        if (!seen.has(uri)) {
          seen.add(uri);
          next.push(uri);
        }
      }
      this.sqlite
        .prepare("UPDATE oauth_consent SET resources = ? WHERE id = ?")
        .run(JSON.stringify(next), row.id);
    }
  }

  /** Whether `userId` has an active consented grant for `clientId` on the MCP endpoint `resource`. */
  private hasConsentedGrant(userId: string, clientId: string, resource: string): boolean {
    const businessId = this.businessOfMcpResource(resource);
    return Boolean(
      businessId &&
      this.isMember(businessId, userId) &&
      this.hasGrant(businessId, userId, clientId),
    );
  }

  /** Revokes tokens persisted during a token exchange that did not pass consented-business checks. */
  private revokeIssuedTokens(refreshToken: string | null, accessToken: string | null): void {
    const now = Date.now();
    if (refreshToken) {
      this.sqlite
        .prepare(
          `UPDATE oauth_refresh_token
           SET revoked = COALESCE(revoked, ?),
               rotation_replay_response = NULL,
               rotation_replay_expires_at = NULL
           WHERE token = ?`,
        )
        .run(now, hashOAuthToken(refreshToken));
    }
    if (accessToken) {
      this.sqlite
        .prepare("UPDATE oauth_access_token SET revoked = COALESCE(revoked, ?) WHERE token = ?")
        .run(now, hashOAuthToken(accessToken));
    }
  }

  private hasGrant(businessId: string, userId: string, clientId: string): boolean {
    return Boolean(
      this.sqlite
        .prepare(
          "SELECT 1 AS x FROM mcp_grants WHERE user_id = ? AND client_id = ? AND business_id = ?",
        )
        .get(userId, clientId, businessId),
    );
  }

  /** The member's connected apps in this business. */
  listConnectedApps(businessId: string, userId: string): ConnectedApp[] {
    return listConnectedAppsIn(this.sqlite, userId).filter((app) =>
      this.hasGrant(businessId, userId, app.clientId),
    );
  }

  /**
   * Updates stored `oauth_consent.resources` after disconnecting one business so the removed
   * endpoint requires consent again while remaining granted businesses stay authorized.
   */
  private pruneConsentResource(
    userId: string,
    clientId: string,
    removedEndpoint: string | null,
    remainingBusinessIds: string[],
  ): void {
    const rows = this.sqlite
      .prepare("SELECT id, resources FROM oauth_consent WHERE user_id = ? AND client_id = ?")
      .all(userId, clientId) as Array<{ id: string; resources: string | null }>;
    const remainingPaths = new Set(
      remainingBusinessIds.map((id) => this.mcpPathOf(id)).filter((p): p is string => Boolean(p)),
    );
    const now = Date.now();
    for (const row of rows) {
      const current = parseResourceList(row.resources);
      let origin: string | null = null;
      for (const uri of current) {
        try {
          origin = new URL(uri).origin;
          break;
        } catch {
          // ignore malformed URI
        }
      }
      const next: string[] = [];
      const seen = new Set<string>();
      for (const uri of current) {
        const path = pathnameOf(uri);
        if (path && removedEndpoint && path === removedEndpoint) continue;
        if (path && isMcpPath(path) && !remainingPaths.has(path)) continue;
        if (!seen.has(uri)) {
          seen.add(uri);
          next.push(uri);
        }
      }
      if (origin) {
        for (const path of remainingPaths) {
          const uri = `${origin}${path}`;
          if (!seen.has(uri)) {
            seen.add(uri);
            next.push(uri);
          }
        }
      }
      this.sqlite
        .prepare("UPDATE oauth_consent SET resources = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(next), now, row.id);
    }
  }

  /**
   * Disconnects an app from this business only: its grant here, pending authorization codes,
   * its endpoint in `oauth_consent.resources`, and its tokens for this business's endpoint.
   * With no business left, Better Auth's consent goes too.
   */
  private disconnectHere(businessId: string, userId: string, clientId: string): void {
    this.sqlite
      .prepare("DELETE FROM mcp_grants WHERE user_id = ? AND client_id = ? AND business_id = ?")
      .run(userId, clientId, businessId);
    revokePendingAuthorizationCodesIn(this.sqlite, userId, clientId);
    const remaining = (
      this.sqlite
        .prepare("SELECT business_id FROM mcp_grants WHERE user_id = ? AND client_id = ?")
        .all(userId, clientId) as Array<{ business_id: string }>
    ).map((r) => r.business_id);
    if (remaining.length === 0) {
      disconnectAppIn(this.sqlite, userId, clientId);
      return;
    }
    const endpoint = this.mcpPathOf(businessId);
    this.pruneConsentResource(userId, clientId, endpoint, remaining);
    const now = Date.now();
    for (const table of ["oauth_access_token", "oauth_refresh_token"] as const) {
      const rows = this.sqlite
        .prepare(`SELECT id, resources FROM ${table} WHERE user_id = ? AND client_id = ?`)
        .all(userId, clientId) as Array<{ id: string; resources: string | null }>;
      for (const row of rows) {
        const resources = parseResourceList(row.resources);
        const forHere =
          resources.some((uri) => pathnameOf(uri) === endpoint) ||
          (endpoint === "/api/mcp" && resources.length === 0);
        if (!forHere) continue;
        if (table === "oauth_refresh_token") {
          this.sqlite
            .prepare(
              `UPDATE oauth_refresh_token
               SET revoked = COALESCE(revoked, ?),
                   rotation_replay_response = NULL,
                   rotation_replay_expires_at = NULL
               WHERE id = ?`,
            )
            .run(now, row.id);
        } else {
          this.sqlite
            .prepare("UPDATE oauth_access_token SET revoked = COALESCE(revoked, ?) WHERE id = ?")
            .run(now, row.id);
        }
      }
    }
  }

  /** Disconnects the app of one of the member's consents, in this business. Its client id, or null. */
  disconnectConsent(businessId: string, userId: string, consentId: string): string | null {
    const consent = this.sqlite
      .prepare("SELECT client_id FROM oauth_consent WHERE id = ? AND user_id = ?")
      .get(consentId, userId) as { client_id?: string } | undefined;
    if (!consent?.client_id || !this.hasGrant(businessId, userId, consent.client_id)) return null;
    this.disconnectHere(businessId, userId, consent.client_id);
    return consent.client_id;
  }

  /** Disconnects every app of the member in this business. Returns how many. */
  disconnectAllApps(businessId: string, userId: string): number {
    const endpoint = this.mcpPathOf(businessId);
    const clientIds = new Set(
      (
        this.sqlite
          .prepare("SELECT client_id FROM mcp_grants WHERE user_id = ? AND business_id = ?")
          .all(userId, businessId) as Array<{ client_id: string }>
      ).map((r) => r.client_id),
    );
    const otherGrants = new Set(
      (
        this.sqlite
          .prepare("SELECT client_id FROM mcp_grants WHERE user_id = ? AND business_id != ?")
          .all(userId, businessId) as Array<{ client_id: string }>
      ).map((r) => r.client_id),
    );
    const hasOtherActive = Boolean(
      this.sqlite
        .prepare(
          "SELECT 1 AS x FROM business_memberships WHERE user_id = ? AND business_id != ? AND status = 'active'",
        )
        .get(userId, businessId),
    );
    for (const table of ["oauth_consent", "oauth_refresh_token", "oauth_access_token"] as const) {
      const rows = this.sqlite
        .prepare(`SELECT client_id, resources FROM ${table} WHERE user_id = ?`)
        .all(userId) as Array<{ client_id: string; resources: string | null }>;
      for (const row of rows) {
        if (clientIds.has(row.client_id)) continue;
        const matchesHere = parseResourceList(row.resources).some((uri) => {
          try {
            return new URL(uri).pathname.replace(/\/$/, "") === endpoint;
          } catch {
            return false;
          }
        });
        if (matchesHere || (!otherGrants.has(row.client_id) && !hasOtherActive))
          clientIds.add(row.client_id);
      }
    }
    for (const clientId of clientIds) this.disconnectHere(businessId, userId, clientId);
    return clientIds.size;
  }

  /**
   * What still reaches the person's account besides browser sessions, in every business: personal
   * access tokens and connected apps, each with the businesses it reaches (a password reset's
   * review, src/server/ops/access-review.ts).
   */
  accessEverywhere(userId: string): {
    tokens: Array<ApiTokenRecord & { businessId: string | null; businessName: string }>;
    apps: Array<ConnectedApp & { businessNames: string[] }>;
    oidcLinks: Array<{
      issuer: string;
      subject: string;
      email: string;
      providerName: string | null;
      linkedAt: string;
    }>;
  } {
    const nameOf = (id: string | null) =>
      id
        ? ((
            this.sqlite.prepare("SELECT name FROM businesses WHERE id = ?").get(id) as
              | { name?: string }
              | undefined
          )?.name ?? "")
        : "";
    const tokens = listApiTokens(this.sqlite, userId).map((t) => {
      const row = this.sqlite
        .prepare("SELECT business_id FROM auth_api_tokens WHERE id = ?")
        .get(t.id) as { business_id?: string | null } | undefined;
      const businessId = row?.business_id ?? null;
      return { ...t, businessId, businessName: nameOf(businessId) };
    });
    const apps = listConnectedAppsIn(this.sqlite, userId).map((app) => {
      const ids = (
        this.sqlite
          .prepare("SELECT business_id FROM mcp_grants WHERE user_id = ? AND client_id = ?")
          .all(userId, app.clientId) as Array<{ business_id: string }>
      ).map((r) => r.business_id);
      return { ...app, businessNames: ids.map(nameOf).filter(Boolean) };
    });
    const oidcStatus = this.getOidcPublicStatus();
    const oidcLinks = (
      this.sqlite
        .prepare(
          "SELECT issuer, subject, email, created_at FROM oidc_links WHERE user_id = ? ORDER BY created_at DESC",
        )
        .all(userId) as Array<{
        issuer: string;
        subject: string;
        email: string;
        created_at: string;
      }>
    ).map((r) => ({
      issuer: r.issuer,
      subject: r.subject,
      email: r.email,
      providerName: oidcStatus.providerName,
      linkedAt: r.created_at,
    }));
    return { tokens, apps, oidcLinks };
  }

  /**
   * Revokes every personal access token and disconnects every app of the person, in every business.
   * Also unlinks linked SSO identities when the person has a local password so they aren't locked out.
   */
  revokeAccessEverywhere(userId: string): { tokens: number; apps: number; oidcLinks: number } {
    const tokens = listApiTokens(this.sqlite, userId).length;
    this.sqlite
      .prepare(
        "UPDATE auth_api_tokens SET revoked_at = ? WHERE user_source_id = ? AND revoked_at IS NULL",
      )
      .run(nowIso(), userId);
    const apps = listConnectedAppsIn(this.sqlite, userId);
    for (const app of apps) {
      this.sqlite
        .prepare("DELETE FROM mcp_grants WHERE user_id = ? AND client_id = ?")
        .run(userId, app.clientId);
      disconnectAppIn(this.sqlite, userId, app.clientId);
    }
    let oidcLinks = 0;
    if (hasCredential(this.sqlite, userId)) {
      const row = this.sqlite
        .prepare("SELECT COUNT(*) AS n FROM oidc_links WHERE user_id = ?")
        .get(userId) as { n?: number } | undefined;
      oidcLinks = Number(row?.n ?? 0);
      if (oidcLinks > 0) {
        this.sqlite.prepare("DELETE FROM oidc_links WHERE user_id = ?").run(userId);
      }
    }
    return { tokens, apps: apps.length, oidcLinks };
  }

  /** Asks the person, in whichever business they open next, to review what still has access. */
  markAccessReview(userId: string): void {
    setMeta(this.sqlite, `access-review:${userId}`, nowIso());
  }

  /** When the review was asked for, or null. */
  accessReviewSince(userId: string): string | null {
    return getMeta(this.sqlite, `access-review:${userId}`);
  }

  clearAccessReview(userId: string): void {
    this.sqlite.prepare("DELETE FROM app_meta WHERE key = ?").run(`access-review:${userId}`);
  }

  // -------------------------------------------------------------------------
  // Whose mail may carry links that act on a login (src/server/services/account-mail.ts)
  // -------------------------------------------------------------------------

  /**
   * Where the person belongs, as far as account emails go: whether the login is this business's
   * alone (an active member here, of no other business, and invited nowhere else), whether they
   * are an Owner here, and another business they own (the one used last), if any.
   *
   * A membership another business suspended or archived (`inactive`) still counts as "elsewhere":
   * that business can reactivate it, and the login would then open it with whatever password a
   * business's own mail set. removeMember counts memberships of every status the same way.
   */
  accountMailFacts(
    businessId: string,
    userId: string,
  ): { onlyHere: boolean; ownerHere: boolean; ownerOf: string | null } {
    const rows = this.listBusinessesOf(userId);
    const here = rows.find((b) => b.businessId === businessId);
    const elsewhere = this.sqlite
      .prepare("SELECT 1 AS x FROM business_memberships WHERE user_id = ? AND business_id != ?")
      .get(userId, businessId);
    const others = rows.filter((b) => b.businessId !== businessId);
    const owned = others
      .filter((b) => b.status === "active" && b.roleLabel === "Owner")
      .sort((a, b) => String(b.lastUsedAt ?? "").localeCompare(String(a.lastUsedAt ?? "")));
    return {
      onlyHere: !elsewhere && (!here || here.status === "active"),
      ownerHere: here?.status === "active" && here.roleLabel === "Owner",
      ownerOf: owned[0]?.businessId ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // Better Auth over HTTP (two-factor, OAuth, discovery)
  // -------------------------------------------------------------------------

  /**
   * Refuses OAuth refresh_token grants when the member is no longer active or their app grant for
   * the target business has been revoked. Returns a 400 invalid_grant response when refused, or
   * null to let Better Auth proceed.
   */
  private refuseInactiveRefresh(
    request: SerializedRequest,
    opts?: { businessId: string; inactiveUserIds: string[] },
  ): SerializedResponse | null {
    const parsed = parseRefreshTokenRequest(request);
    if (!parsed) return null;
    const row = this.sqlite
      .prepare("SELECT user_id, client_id, resources FROM oauth_refresh_token WHERE token = ?")
      .get(hashOAuthToken(parsed.refreshToken)) as
      | { user_id: string; client_id: string; resources: string | null }
      | undefined;
    if (!row) return null;
    const inactiveHere = new Set(opts?.inactiveUserIds ?? []);
    const isActiveIn = (businessId: string) =>
      this.isMember(businessId, row.user_id) &&
      !(opts?.businessId === businessId && inactiveHere.has(row.user_id));
    const targetResources = parsed.resources.length
      ? parsed.resources
      : parseResourceList(row.resources);
    const businessIds = targetResources
      .map((uri) => this.businessOfMcpResource(uri))
      .filter((id): id is string => Boolean(id));
    let allowed: boolean;
    if (businessIds.length > 0) {
      allowed = businessIds.every(
        (businessId) =>
          isActiveIn(businessId) && this.hasGrant(businessId, row.user_id, row.client_id),
      );
    } else {
      const activeBusinesses = (
        this.sqlite
          .prepare(
            "SELECT business_id FROM business_memberships WHERE user_id = ? AND status = 'active'",
          )
          .all(row.user_id) as Array<{ business_id: string }>
      ).filter((b) => !(opts?.businessId === b.business_id && inactiveHere.has(row.user_id)));
      const hasConsent = Boolean(
        this.sqlite
          .prepare("SELECT 1 AS x FROM oauth_consent WHERE user_id = ? AND client_id = ?")
          .get(row.user_id, row.client_id),
      );
      allowed = activeBusinesses.length > 0 && hasConsent;
    }
    if (allowed) return null;
    return {
      status: 400,
      headers: [["content-type", "application/json"]],
      body: JSON.stringify({ error: "invalid_grant", error_description: "invalid refresh token" }),
    };
  }

  /** Runs a Better Auth request. Returns its response and the audit events to record. */
  async authRequest(
    request: SerializedRequest,
    opts?: { businessId: string; inactiveUserIds: string[] },
  ): Promise<{ response: SerializedResponse; events: AuthEvent[] }> {
    const refused = this.refuseInactiveRefresh(request, opts);
    if (refused) return { response: refused, events: [] };
    const events: AuthEvent[] = [];
    const response = await handleAuthRequest(
      {
        ...this.authDeps,
        recordEvent: (type, source, payload) => events.push({ type, source, payload }),
        onBeforeAuthorize: (userId, clientId) => this.reconcileConsentResources(userId, clientId),
        canConsentResource: (userId, resource) => this.canConsentResource(userId, resource),
        onConsent: (userId, clientId, resource, origin) =>
          this.recordConsentGrant(userId, clientId, resource, origin),
        hasConsentedGrant: (userId, clientId, resource) =>
          this.hasConsentedGrant(userId, clientId, resource),
        onRefusedToken: (refreshToken, accessToken) =>
          this.revokeIssuedTokens(refreshToken, accessToken),
      },
      request,
    );
    // A two-factor sign-in finished: a join its password step was waiting on happens now.
    for (const event of events)
      if (event.type === "auth.login" && typeof event.payload.userSourceId === "string")
        this.completePendingJoins(event.payload.userSourceId);
    return { response, events };
  }

  /**
   * Checks a two-factor code for the signed-in session (re-confirming before a backup): an
   * authenticator code with `verify-totp`, otherwise a backup code, which uses it up.
   */
  async verifyTwoFactorCode(request: RequestInfo, code: string): Promise<boolean> {
    const origin = originOf(request.url, request.forwardedProto);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      origin,
      "user-agent": request.userAgent ?? "",
      "cf-connecting-ip": request.clientIp,
    };
    if (request.cookie) headers.cookie = request.cookie;
    if (request.authorization) headers.authorization = request.authorization;
    const totp = /^\d{6}$/.test(code);
    const response = await authFor(this.authDeps, origin).handler(
      new Request(`${origin}/api/auth/two-factor/${totp ? "verify-totp" : "verify-backup-code"}`, {
        method: "POST",
        headers,
        // The session already exists: a backup code must not start another one.
        body: JSON.stringify(totp ? { code } : { code, disableSession: true }),
      }),
    );
    return response.ok;
  }

  // -------------------------------------------------------------------------
  // Backups: a business's backup file carries its members' sign-in data
  // -------------------------------------------------------------------------

  /**
   * The members' users, passwords, two-factor secrets and the business's access tokens. Someone only
   * invited hasn't joined: nothing of their login goes in the backup. A login that also opens
   * another business (a membership there of any status) keeps its password and two-factor out of
   * it: a restore never takes them back for such a login, and the business has no claim to them.
   */
  exportMembers(businessId: string): IdentityRows {
    const ids = this.memberIds(businessId);
    const pick = (sql: string, ...params: unknown[]) =>
      this.sqlite.prepare(sql).all(...(params as never[])) as Array<Record<string, unknown>>;
    const rows: IdentityRows = { auth_user: [], auth_account: [], auth_two_factor: [] };
    const active = new Set(this.memberIds(businessId, "active"));
    const inactive = new Set(this.memberIds(businessId, "inactive"));
    for (const id of ids) {
      if (!active.has(id) && !inactive.has(id)) continue;
      rows.auth_user!.push(...pick("SELECT * FROM auth_user WHERE id = ?", id));
      if (!active.has(id) || this.otherMembershipCount(businessId, id) > 0) continue;
      rows.auth_account!.push(...pick("SELECT * FROM auth_account WHERE user_id = ?", id));
      rows.auth_two_factor!.push(...pick("SELECT * FROM auth_two_factor WHERE user_id = ?", id));
    }
    rows.auth_api_tokens = pick(
      "SELECT * FROM auth_api_tokens WHERE business_id = ?",
      businessId,
    ).map(({ business_id: _b, ...row }) => row);
    return rows;
  }

  /** Ids that a business other than `businessId` has an open invite link for. */
  private idsInvitedElsewhere(businessId: string): Set<string> {
    const ownPrefix = `invite-token:${businessId}:`;
    const keys = this.sqlite
      .prepare("SELECT key FROM app_meta WHERE key LIKE 'invite-token:%'")
      .all() as Array<{ key: string }>;
    const ids = new Set<string>();
    for (const { key } of keys) {
      if (key.startsWith(ownPrefix)) continue;
      const userId = key.slice(key.lastIndexOf(":") + 1);
      if (userId) ids.add(userId);
    }
    return ids;
  }

  /** Memberships of `userId` in businesses other than `businessId`, of any status. */
  private otherMembershipCount(businessId: string, userId: string): number {
    return Number(
      (
        this.sqlite
          .prepare(
            "SELECT COUNT(*) AS n FROM business_memberships WHERE user_id = ? AND business_id != ?",
          )
          .get(userId, businessId) as { n: number }
      ).n,
    );
  }

  private memberIds(businessId: string, status: "active" | "inactive" | null = null): string[] {
    return (
      this.sqlite
        .prepare(
          "SELECT user_id FROM business_memberships WHERE business_id = ? AND status = COALESCE(?, status)",
        )
        .all(businessId, status) as Array<{ user_id: string }>
    ).map((r) => r.user_id);
  }

  /**
   * After a backup file was restored into the business: its members are the restored ones. Those
   * who belong only to this business are signed out (sessions and connected apps) and get the
   * passwords, two-factor secrets and access tokens of the backup. Someone who also belongs to
   * another business, or is only invited here, keeps all of their sign-in data as it is: password,
   * two-factor, sessions, and their access tokens here too. Whoever is suspended or archived in the
   * backup (`inactiveIds`) has no access afterwards; a member brought back since keeps their
   * password and two-factor, for when they're brought back again.
   */
  replaceMembers(
    businessId: string,
    rows: IdentityRows,
    memberIds: string[],
    inactiveIds: string[] = [],
  ): void {
    const keep = new Set(memberIds);
    const activeHere = new Set(this.memberIds(businessId, "active"));
    // Suspended or archived since this backup: they had joined, so they're members again.
    const inactive = new Set(inactiveIds);
    const backHere = new Set(
      this.memberIds(businessId, "inactive").filter((id) => !inactive.has(id)),
    );
    // Not a member now (only invited, or inactive in the backup too): like a shared login, their
    // sign-in data isn't this backup's.
    const notJoined = new Set(
      this.memberIds(businessId).filter((id) => !activeHere.has(id) && !backHere.has(id)),
    );
    for (const id of this.memberIds(businessId)) {
      if (keep.has(id)) continue;
      this.removeMember(businessId, id);
    }
    const shared = (id: string) => this.otherMembershipCount(businessId, id) > 0;
    // Backups leave out inactive members' passwords and two-factor rows, so someone reactivated after
    // the backup keeps their sign-in data as it is (cutAccess still ends access). On a new install
    // there's nothing to keep: they get what the backup has.
    const reactivated = (id: string) => inactive.has(id) && activeHere.has(id);
    // An id another business has an open invite link for is that business's person, not this
    // backup's: the restore makes no login for it and leaves their link alone.
    const invitedElsewhere = this.idsInvitedElsewhere(businessId);
    // So is an id another business keeps for an address it invited before it had a login.
    for (const id of this.inviteeIdsElsewhere(businessId)) invitedElsewhere.add(id);
    const own = memberIds.filter(
      (id) => !shared(id) && !notJoined.has(id) && !reactivated(id) && !invitedElsewhere.has(id),
    );
    for (const id of own) {
      this.sqlite.prepare("DELETE FROM auth_session WHERE user_id = ?").run(id);
      for (const table of ["oauth_access_token", "oauth_refresh_token", "oauth_consent"])
        this.sqlite.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(id);
      this.sqlite.prepare("DELETE FROM auth_two_factor WHERE user_id = ?").run(id);
      this.sqlite.prepare("DELETE FROM auth_account WHERE user_id = ?").run(id);
      this.sqlite.prepare("DELETE FROM auth_tokens WHERE user_source_id = ?").run(id);
      // The password is now the backup's, which this business's owner may know: whatever proof
      // the person gave of receiving mail at their address no longer stands for this login.
      this.forgetEmailConfirmations(id);
    }
    const ownSet = new Set(own);
    // This business's access tokens: the backup's for its own logins; a shared login keeps its own.
    for (const row of this.sqlite
      .prepare("SELECT id, user_source_id FROM auth_api_tokens WHERE business_id = ?")
      .all(businessId) as Array<{ id: string; user_source_id: string }>) {
      if (!shared(row.user_source_id))
        this.sqlite.prepare("DELETE FROM auth_api_tokens WHERE id = ?").run(row.id);
    }
    const forOwn = (list: Array<Record<string, unknown>> | undefined, key: string) =>
      (list ?? []).filter((r) => ownSet.has(String(r[key])));
    const withSecret = new Set((rows.auth_two_factor ?? []).map((r) => String(r.user_id)));
    for (const row of forOwn(rows.auth_user, "id")) {
      // Without its secret in the backup, two-factor would ask for a code nobody can give.
      const user = withSecret.has(String(row.id)) ? row : { ...row, two_factor_enabled: 0 };
      const exists = this.sqlite.prepare("SELECT 1 AS x FROM auth_user WHERE id = ?").get(user.id);
      if (!exists) insertRow(this.sqlite, "auth_user", user);
      else
        this.sqlite
          .prepare(
            "UPDATE auth_user SET name = ?, two_factor_enabled = ?, updated_at = ? WHERE id = ?",
          )
          .run(
            user.name as never,
            (user.two_factor_enabled ?? 0) as never,
            Date.now(),
            user.id as never,
          );
    }
    this.importIdentity(businessId, {
      auth_account: forOwn(rows.auth_account, "user_id"),
      auth_two_factor: forOwn(rows.auth_two_factor, "user_id"),
      auth_api_tokens: (rows.auth_api_tokens ?? []).filter((r) =>
        ownSet.has(String(r.user_source_id)),
      ),
    });
    // A restore never accepts an invitation, and a login that's also another business's joins here
    // only by accepting: it stays a member only if it was one.
    this.addMembers(
      businessId,
      memberIds.filter((id) => ownSet.has(id) || activeHere.has(id) || backHere.has(id)),
    );
    for (const id of inactiveIds) this.cutAccess(businessId, id);
  }

  /** Expired sessions, links, verification values and counters. */
  prune(): void {
    purgeExpiredIdentityRows(this.sqlite);
    const now = Date.now();
    this.sqlite.prepare("DELETE FROM oidc_states WHERE expires_at <= ?").run(now);
    this.sqlite.prepare("DELETE FROM oidc_finalize WHERE expires_at <= ?").run(now);
  }

  // -------------------------------------------------------------------------
  // OIDC single sign-on (#1114): install-level config, links and PKCE states
  // -------------------------------------------------------------------------

  private listActiveBusinesses(): Array<{ id: string; name: string; primary: boolean }> {
    const rows = this.sqlite
      .prepare(
        "SELECT id, name, do_name FROM businesses WHERE status = 'active' ORDER BY created_at",
      )
      .all() as Array<{ id: string; name: string; do_name: string }>;
    return rows.map((r) => ({ id: r.id, name: r.name, primary: r.do_name === "primary" }));
  }

  private rawOidcRow():
    | {
        enabled: number;
        provider_name: string;
        issuer_url: string;
        client_id: string;
        client_secret: string;
        auto_provision: number;
        default_role: string;
        default_business_id: string;
        allowed_domains?: string;
        updated_at: string;
      }
    | undefined {
    return this.sqlite.prepare("SELECT * FROM oidc_config WHERE id = 1").get() as
      | {
          enabled: number;
          provider_name: string;
          issuer_url: string;
          client_id: string;
          client_secret: string;
          auto_provision: number;
          default_role: string;
          default_business_id: string;
          allowed_domains?: string;
          updated_at: string;
        }
      | undefined;
  }

  /** Install-level OIDC configuration (owner settings). Never returns clientSecret. */
  getOidcConfig(): {
    enabled: boolean;
    providerName: string;
    issuerUrl: string;
    clientId: string;
    hasClientSecret: boolean;
    autoProvision: boolean;
    defaultRole: OidcDefaultRole;
    defaultBusinessId: string;
    allowedDomains: string[];
    updatedAt: string | null;
    businesses: Array<{ id: string; name: string; primary: boolean }>;
  } {
    const row = this.rawOidcRow();
    const businesses = this.listActiveBusinesses();
    const primaryId = businesses.find((b) => b.primary)?.id ?? businesses[0]?.id ?? "";
    const defaultRole: OidcDefaultRole =
      row && isOidcDefaultRole(row.default_role) ? row.default_role : "employee";
    const defaultBusinessId =
      row?.default_business_id && businesses.some((b) => b.id === row.default_business_id)
        ? row.default_business_id
        : primaryId;
    return {
      enabled: Boolean(row?.enabled),
      providerName: row?.provider_name || "SSO",
      issuerUrl: row?.issuer_url ?? "",
      clientId: row?.client_id ?? "",
      hasClientSecret: Boolean(row?.client_secret),
      autoProvision: Boolean(row?.auto_provision),
      defaultRole,
      defaultBusinessId,
      allowedDomains: allowedDomainsOf(row?.allowed_domains),
      updatedAt: row?.updated_at ?? null,
      businesses,
    };
  }

  /** Minimal public OIDC status for the sign-in screen: leaks no config or secrets. */
  getOidcPublicStatus(): { enabled: boolean; providerName: string | null } {
    const row = this.rawOidcRow();
    const active = Boolean(row && row.enabled && row.issuer_url && row.client_id);
    return {
      enabled: active,
      providerName: active ? row!.provider_name || "SSO" : null,
    };
  }

  /** Saves install-level OIDC configuration. Refuses owner default role and invalid issuer URLs. */
  saveOidcConfig(input: {
    enabled: boolean;
    providerName?: string;
    issuerUrl: string;
    clientId: string;
    clientSecret?: string | null;
    autoProvision: boolean;
    defaultRole: string;
    defaultBusinessId?: string;
    /** Email domains automatic provisioning lets in; undefined keeps the saved list. */
    allowedDomains?: string[] | string;
    ownOrigin?: string;
    allowLocalhost?: boolean;
  }):
    | { ok: true; config: ReturnType<DirectoryService["getOidcConfig"]> }
    | { ok: false; error: string } {
    if (!isOidcDefaultRole(input.defaultRole)) {
      return {
        ok: false,
        error:
          "Default role must be a non-owner role (employee, contractor, accountant, manager, or admin).",
      };
    }
    const providerName = (input.providerName ?? "").trim().slice(0, 60) || "SSO";
    const clientId = input.clientId.trim().slice(0, 256);
    const rawIssuer = input.issuerUrl.trim();
    let issuerUrl = "";
    if (rawIssuer || input.enabled) {
      const norm = normalizeIssuerUrl(rawIssuer, {
        ownOrigin: input.ownOrigin,
        allowLocalhost: input.allowLocalhost,
      });
      if (!norm.ok) return { ok: false, error: norm.error };
      issuerUrl = norm.issuer;
    }
    if (input.enabled && !clientId) {
      return { ok: false, error: "Client ID is required when OIDC is enabled." };
    }
    const businesses = this.listActiveBusinesses();
    const primaryId = businesses.find((b) => b.primary)?.id ?? businesses[0]?.id ?? "";
    const wantedBusiness = (input.defaultBusinessId ?? "").trim();
    if (wantedBusiness && !businesses.some((b) => b.id === wantedBusiness)) {
      return { ok: false, error: "Selected default business was not found." };
    }
    const defaultBusinessId = wantedBusiness || primaryId;

    const existing = this.rawOidcRow();
    let allowedDomains = allowedDomainsOf(existing?.allowed_domains);
    if (input.allowedDomains !== undefined) {
      const domains = normalizeAllowedDomains(input.allowedDomains);
      if (!domains.ok) return { ok: false, error: domains.error };
      allowedDomains = domains.domains;
    }
    // Anyone can get an account from a shared issuer (Google, Microsoft, Apple…): provisioning from
    // one lets in only the organization's own domains.
    if (input.autoProvision && issuerUrl && isSharedOidcIssuer(issuerUrl) && !allowedDomains.length)
      return {
        ok: false,
        error:
          "Automatic provisioning with this provider needs at least one allowed email domain (your organization's), or anyone with an account there could join.",
      };
    let storedSecret: string;
    if (input.clientSecret === null) {
      storedSecret = "";
    } else if (typeof input.clientSecret === "string" && input.clientSecret.length > 0) {
      storedSecret = sealSecret(input.clientSecret);
    } else {
      storedSecret = existing?.client_secret ?? "";
    }

    this.sqlite
      .prepare(
        `INSERT INTO oidc_config (
           id, enabled, provider_name, issuer_url, client_id, client_secret,
           auto_provision, default_role, default_business_id, allowed_domains, updated_at
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = excluded.enabled,
           provider_name = excluded.provider_name,
           issuer_url = excluded.issuer_url,
           client_id = excluded.client_id,
           client_secret = excluded.client_secret,
           auto_provision = excluded.auto_provision,
           default_role = excluded.default_role,
           default_business_id = excluded.default_business_id,
           allowed_domains = excluded.allowed_domains,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.enabled ? 1 : 0,
        providerName,
        issuerUrl,
        clientId,
        storedSecret,
        input.autoProvision ? 1 : 0,
        input.defaultRole,
        defaultBusinessId,
        allowedDomains.join(","),
        nowIso(),
      );
    return { ok: true, config: this.getOidcConfig() };
  }

  /** Tests OIDC discovery and JWKS reachability/validity (owner settings). */
  async testOidcConnection(input: {
    issuerUrl?: string;
    ownOrigin?: string;
    allowLocalhost?: boolean;
  }): Promise<
    | {
        ok: true;
        issuer: string;
        authorizationEndpoint: string;
        tokenEndpoint: string;
        jwksUri: string;
        keyCount: number;
      }
    | { ok: false; error: string }
  > {
    const rawIssuer = (input.issuerUrl ?? "").trim() || this.rawOidcRow()?.issuer_url || "";
    if (!rawIssuer) return { ok: false, error: "Enter an Issuer URL to test." };
    const netOpts = {
      fetch: this.fetcher,
      ownOrigin: input.ownOrigin,
      allowLocalhost: input.allowLocalhost,
    };
    try {
      const discovery = await fetchOidcDiscovery(rawIssuer, netOpts);
      const keys = await fetchJwks(discovery.jwksUri, netOpts);
      return {
        ok: true,
        issuer: discovery.issuer,
        authorizationEndpoint: discovery.authorizationEndpoint,
        tokenEndpoint: discovery.tokenEndpoint,
        jwksUri: discovery.jwksUri,
        keyCount: keys.length,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "OIDC discovery failed." };
    }
  }

  /** Starts an Authorization Code + PKCE (S256) flow for login or account linking. */
  async startOidcAuth(input: {
    origin: string;
    mode: "login" | "link";
    userId?: string | null;
    allowLocalhost?: boolean;
  }): Promise<
    { ok: true; authorizeUrl: string; bindingToken: string } | { ok: false; error: string }
  > {
    const row = this.rawOidcRow();
    if (!row || !row.enabled || !row.issuer_url || !row.client_id) {
      return { ok: false, error: "Single Sign-On is not enabled." };
    }
    if (input.mode === "link" && !input.userId) {
      return { ok: false, error: "Sign in before linking your SSO account." };
    }
    const netOpts = {
      fetch: this.fetcher,
      ownOrigin: input.origin,
      allowLocalhost: input.allowLocalhost,
    };
    let discovery;
    try {
      discovery = await fetchOidcDiscovery(row.issuer_url, netOpts);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Could not reach identity provider.",
      };
    }
    const now = Date.now();
    this.sqlite.prepare("DELETE FROM oidc_states WHERE expires_at <= ?").run(now);
    const state = randomToken(32);
    const nonce = randomToken(32);
    const bindingToken = randomToken(32);
    const { codeVerifier, codeChallenge } = await generatePkceS256();
    this.sqlite
      .prepare(
        `INSERT INTO oidc_states (state_hash, nonce, code_verifier, binding_hash, mode, user_id, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sha256Hex(state),
        nonce,
        codeVerifier,
        sha256Hex(bindingToken),
        input.mode,
        input.userId ?? null,
        now + 10 * 60 * 1000,
        nowIso(),
      );
    const authUrl = new URL(discovery.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", row.client_id);
    authUrl.searchParams.set("redirect_uri", `${input.origin}/api/auth/oidc/callback`);
    authUrl.searchParams.set("scope", "openid profile email");
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("nonce", nonce);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    return { ok: true, authorizeUrl: authUrl.toString(), bindingToken };
  }

  /**
   * Completes the OIDC callback: validates single-use state + browser binding cookie, exchanges
   * the code with PKCE, verifies the ID token against JWKS, and either links an existing account
   * or issues a short-lived finalize token for the target business DO.
   */
  async completeOidcCallback(input: {
    origin: string;
    code: string;
    state: string;
    bindingToken: string;
    signedInUserId: string | null;
    allowLocalhost?: boolean;
  }): Promise<
    | { action: "error"; mode: "login" | "link"; message: string }
    | { action: "linked"; userId: string; issuer: string; subject: string }
    | {
        action: "finalize";
        doName: string;
        businessId: string;
        isPrimary: boolean;
        finalizeToken: string;
      }
  > {
    const stateHash = input.state ? sha256Hex(input.state) : "";
    const stateRow = stateHash
      ? (this.sqlite
          .prepare(
            "SELECT nonce, code_verifier, binding_hash, mode, user_id, expires_at FROM oidc_states WHERE state_hash = ?",
          )
          .get(stateHash) as
          | {
              nonce: string;
              code_verifier: string;
              binding_hash: string;
              mode: string;
              user_id: string | null;
              expires_at: number;
            }
          | undefined)
      : undefined;
    // Always delete immediately so state can never be replayed.
    if (stateHash)
      this.sqlite.prepare("DELETE FROM oidc_states WHERE state_hash = ?").run(stateHash);

    const mode: "login" | "link" = stateRow?.mode === "link" ? "link" : "login";
    const fail = (message: string) => ({ action: "error" as const, mode, message });

    if (
      !stateRow ||
      stateRow.expires_at <= Date.now() ||
      !input.bindingToken ||
      !safeEqual(stateRow.binding_hash, sha256Hex(input.bindingToken))
    ) {
      return fail("Your sign-in session expired or could not be verified. Please try again.");
    }
    if (!input.code) {
      return fail("The identity provider did not return an authorization code.");
    }

    const config = this.rawOidcRow();
    if (!config || !config.enabled || !config.issuer_url || !config.client_id) {
      return fail("Single Sign-On is not enabled.");
    }
    let clientSecret: string | null = null;
    if (config.client_secret) {
      clientSecret = openSealedSecret(config.client_secret);
      if (clientSecret === null) {
        return fail("OIDC client secret could not be decrypted. Ask the owner to re-save it.");
      }
    }

    const netOpts = {
      fetch: this.fetcher,
      ownOrigin: input.origin,
      allowLocalhost: input.allowLocalhost,
    };

    let discovery;
    let exchanged;
    let verified;
    try {
      discovery = await fetchOidcDiscovery(config.issuer_url, netOpts);
      exchanged = await exchangeOidcCode(
        discovery,
        {
          code: input.code,
          codeVerifier: stateRow.code_verifier,
          redirectUri: `${input.origin}/api/auth/oidc/callback`,
          clientId: config.client_id,
          clientSecret,
        },
        netOpts,
      );
      verified = await verifyIdToken(
        exchanged.idToken,
        {
          issuer: discovery.issuer,
          clientId: config.client_id,
          nonce: stateRow.nonce,
          jwksUri: discovery.jwksUri,
        },
        netOpts,
      );
    } catch (err) {
      return fail(err instanceof Error ? err.message : "OIDC sign-in verification failed.");
    }

    // Mode 1: Explicit account linking from My Account.
    if (mode === "link") {
      if (!input.signedInUserId || !stateRow.user_id || input.signedInUserId !== stateRow.user_id) {
        return fail("Sign in to your account and try linking again.");
      }
      const existingLink = this.sqlite
        .prepare("SELECT user_id FROM oidc_links WHERE issuer = ? AND subject = ?")
        .get(verified.iss, verified.sub) as { user_id: string } | undefined;
      if (existingLink && existingLink.user_id !== stateRow.user_id) {
        return fail("This SSO account is already linked to another Freshbos user.");
      }
      this.sqlite
        .prepare("DELETE FROM oidc_links WHERE user_id = ? AND issuer = ? AND subject != ?")
        .run(stateRow.user_id, verified.iss, verified.sub);
      this.sqlite
        .prepare(
          `INSERT INTO oidc_links (issuer, subject, user_id, email, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(issuer, subject) DO UPDATE SET email = excluded.email`,
        )
        .run(verified.iss, verified.sub, stateRow.user_id, verified.email ?? "", nowIso());
      return {
        action: "linked",
        userId: stateRow.user_id,
        issuer: verified.iss,
        subject: verified.sub,
      };
    }

    // Mode 2: Normal sign-in — strict (issuer, sub) lookup, NEVER silently matched by email.
    const existingLink = this.sqlite
      .prepare("SELECT user_id FROM oidc_links WHERE issuer = ? AND subject = ?")
      .get(verified.iss, verified.sub) as { user_id: string } | undefined;

    if (existingLink) {
      if (verified.email) {
        this.sqlite
          .prepare("UPDATE oidc_links SET email = ? WHERE issuer = ? AND subject = ?")
          .run(verified.email, verified.iss, verified.sub);
      }
      const activeBusinesses = this.listBusinessesOf(existingLink.user_id)
        .filter((b) => b.status === "active")
        .sort((a, b) => String(b.lastUsedAt ?? "").localeCompare(String(a.lastUsedAt ?? "")));
      if (!activeBusinesses.length) {
        return fail("This account is disabled. Ask an owner to reactivate it.");
      }
      const target = activeBusinesses[0]!;
      const resolved = this.resolveBusiness(target.businessId);
      if (!resolved) return fail("No active business was found for this account.");
      const finalizeToken = this.storeOidcFinalize({
        kind: "login",
        userId: existingLink.user_id,
        businessId: target.businessId,
        issuer: verified.iss,
        subject: verified.sub,
      });
      return {
        action: "finalize",
        doName: resolved.doName,
        businessId: target.businessId,
        isPrimary: resolved.doName === "primary",
        finalizeToken,
      };
    }

    // Unknown (issuer, sub): refuse unless auto-provisioning is explicitly enabled.
    if (!config.auto_provision) {
      return fail(
        "This SSO account isn't linked to a Freshbos user yet. Sign in with your password and link it in My Account, or ask the account owner to enable automatic provisioning.",
      );
    }

    let email = verified.email;
    let emailVerified = verified.email ? verified.emailVerified : false;
    let givenName = verified.givenName;
    let familyName = verified.familyName;
    let name = verified.name;
    if ((!email || (!givenName && !name)) && discovery.userinfoEndpoint && exchanged.accessToken) {
      try {
        const info = await fetchOidcUserinfo(
          discovery.userinfoEndpoint,
          exchanged.accessToken,
          verified.sub,
          netOpts,
        );
        if (!email && info.email) {
          email = info.email;
          emailVerified = info.emailVerified;
        }
        givenName = givenName ?? info.givenName;
        familyName = familyName ?? info.familyName;
        name = name ?? info.name;
      } catch {
        // Userinfo fallback is best-effort when ID token is missing claims.
      }
    }
    if (!email || !isValidEmail(email)) {
      return fail("Your identity provider did not share a valid email address.");
    }
    // A new member gets this address as their sign-in email: only one the provider confirmed.
    if (!emailVerified) {
      return fail(
        "Your identity provider didn't confirm your email address (email_verified), so a Freshbos account can't be created for it. Ask the account owner to invite you instead.",
      );
    }
    // Only the organization's own domains, when the owner named them (required for a shared issuer).
    const allowedDomains = allowedDomainsOf(config.allowed_domains);
    if (isSharedOidcIssuer(verified.iss) && !allowedDomains.length) {
      return fail(
        "Automatic provisioning needs an allowed email domain for this provider. Ask the account owner to invite you instead.",
      );
    }
    if (allowedDomains.length) {
      const domainOk = emailDomainAllowed(email, allowedDomains);
      // Google says which Workspace an account belongs to (`hd`); a personal account has none.
      const hostedOk =
        !isGoogleIssuer(verified.iss) ||
        (verified.hostedDomain ? allowedDomains.includes(verified.hostedDomain) : false);
      if (!domainOk || !hostedOk) {
        return fail(
          "Your email address isn't in a domain this account lets in. Ask the account owner to invite you instead.",
        );
      }
    }
    // CRITICAL: Never silently hijack or sign into an existing Freshbos account by email!
    if (this.findUserByEmail(email)) {
      return fail(
        "An account with this email already exists. Sign in with your password and link your SSO account in My Account.",
      );
    }
    if (!isOidcDefaultRole(config.default_role)) {
      return fail("OIDC default role configuration is invalid.");
    }
    const businesses = this.listActiveBusinesses();
    const targetBiz =
      businesses.find((b) => b.id === config.default_business_id) ??
      businesses.find((b) => b.primary) ??
      businesses[0];
    if (!targetBiz) return fail("No active business is configured for provisioning.");
    const resolved = this.resolveBusiness(targetBiz.id);
    if (!resolved) return fail("No active business is configured for provisioning.");
    // Someone deleted from that business isn't let back in by SSO, whichever email the provider
    // now gives: by their provider identity, or their sign-in email.
    if (this.removedFromBusinessForSso(targetBiz.id, verified.iss, verified.sub, email)) {
      return fail(
        "This account was removed from the business. Ask the account owner to invite you instead.",
      );
    }

    const split = splitOidcName({ givenName, familyName, name, email });
    const finalizeToken = this.storeOidcFinalize({
      kind: "provision",
      businessId: targetBiz.id,
      role: config.default_role,
      email,
      firstName: split.firstName,
      lastName: split.lastName,
      issuer: verified.iss,
      subject: verified.sub,
    });
    return {
      action: "finalize",
      doName: resolved.doName,
      businessId: targetBiz.id,
      isPrimary: resolved.doName === "primary",
      finalizeToken,
    };
  }

  /** Whether a member deleted from `businessId` had this provider identity or sign-in email. */
  private removedFromBusinessForSso(
    businessId: string,
    issuer: string,
    subject: string,
    email: string,
  ): boolean {
    return Boolean(
      this.sqlite
        .prepare(
          `SELECT 1 AS x FROM oidc_removed WHERE business_id = ?
             AND ((issuer = ? AND subject = ? AND subject != '') OR (email = ? AND email != ''))
           LIMIT 1`,
        )
        .get(businessId, issuer, subject, email.trim().toLowerCase()),
    );
  }

  private storeOidcFinalize(payload: OidcFinalizePayload): string {
    const now = Date.now();
    this.sqlite.prepare("DELETE FROM oidc_finalize WHERE expires_at <= ?").run(now);
    const token = randomToken(32);
    this.sqlite
      .prepare("INSERT INTO oidc_finalize (token_hash, payload_json, expires_at) VALUES (?, ?, ?)")
      .run(sha256Hex(token), JSON.stringify(payload), now + 60 * 1000);
    return token;
  }

  /** Consumes a short-lived single-use finalize token created by completeOidcCallback. */
  consumeOidcFinalize(token: string): OidcFinalizePayload | null {
    if (!token) return null;
    const hash = sha256Hex(token);
    const row = this.sqlite
      .prepare("SELECT payload_json, expires_at FROM oidc_finalize WHERE token_hash = ?")
      .get(hash) as { payload_json: string; expires_at: number } | undefined;
    this.sqlite.prepare("DELETE FROM oidc_finalize WHERE token_hash = ?").run(hash);
    if (!row || row.expires_at <= Date.now()) return null;
    try {
      return JSON.parse(row.payload_json) as OidcFinalizePayload;
    } catch {
      return null;
    }
  }

  /**
   * Atomically creates an OIDC-only identity (no password), active membership, (issuer, sub) link,
   * and Better Auth session for a newly auto-provisioned member.
   */
  finishOidcProvision(
    businessId: string,
    userId: string,
    profile: IdentityProfile,
    link: { issuer: string; subject: string; email: string },
    userAgent: string | null,
  ): { ok: true; token: string; signed: string } | { ok: false; error: string } {
    const normalizedEmail = profile.email.trim().toLowerCase();
    return this.sqlite.transaction(() => {
      if (this.findUserByEmail(normalizedEmail)) {
        return {
          ok: false as const,
          error:
            "An account with this email already exists. Sign in with your password and link your SSO account in My Account.",
        };
      }
      const existingLink = this.sqlite
        .prepare("SELECT 1 AS x FROM oidc_links WHERE issuer = ? AND subject = ?")
        .get(link.issuer, link.subject);
      if (existingLink) {
        return {
          ok: false as const,
          error: "This SSO account is already linked to a Freshbos user.",
        };
      }
      upsertAuthUser(this.sqlite, userId, profile);
      this.addMembers(businessId, [userId], profile.roleLabel ?? null);
      this.sqlite
        .prepare(
          "INSERT INTO oidc_links (issuer, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(link.issuer, link.subject, userId, normalizedEmail, nowIso());
      this.settleInviteeIds(businessId, userId);
      const { token } = createSession(this.sqlite, userId, userAgent);
      return { ok: true as const, token, signed: signSessionToken(token, this.secret()) };
    })();
  }

  /**
   * A two-factor step for a member with two-factor authentication who signed in through SSO: the
   * same pending sign-in (verification row and signed `two_factor` cookie) Better Auth's
   * two-factor plugin makes after a right password, so the code step on /login finishes it.
   * Returns the Set-Cookie header.
   */
  async startTwoFactorChallenge(userId: string, origin: string): Promise<string> {
    const context = await authFor(this.authDeps, origin).$context;
    const maxAge = 600;
    const identifier = `2fa-${randomToken(20)}`;
    const expiresAt = new Date(Date.now() + maxAge * 1000);
    await context.internalAdapter.createVerificationValue({ value: userId, identifier, expiresAt });
    await context.internalAdapter.createVerificationValue({
      value: "0",
      identifier: `2fa-attempts-${identifier}`,
      expiresAt,
    });
    const cookie = context.createAuthCookie("two_factor", { maxAge });
    const value = encodeURIComponent(signSessionToken(identifier, this.secret()));
    const secure = origin.startsWith("https://") ? "; Secure" : "";
    return `${cookie.name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
  }

  /** Current user's OIDC link status (My Account). */
  getOidcLinkForUser(userId: string): {
    enabled: boolean;
    providerName: string | null;
    hasPassword: boolean;
    twoFactorRequired: boolean;
    link: { issuer: string; subject: string; linkedAt: string } | null;
  } {
    const status = this.getOidcPublicStatus();
    const linkRow = this.sqlite
      .prepare(
        "SELECT issuer, subject, created_at FROM oidc_links WHERE user_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(userId) as { issuer: string; subject: string; created_at: string } | undefined;
    return {
      enabled: status.enabled,
      providerName: status.providerName,
      hasPassword: hasCredential(this.sqlite, userId),
      twoFactorRequired: hasTwoFactor(this.sqlite, userId),
      link: linkRow
        ? { issuer: linkRow.issuer, subject: linkRow.subject, linkedAt: linkRow.created_at }
        : null,
    };
  }

  /** Unlinks OIDC from the current user, refusing if they have no local password. */
  unlinkOidcForUser(userId: string): { ok: true } | { ok: false; error: string } {
    if (!hasCredential(this.sqlite, userId)) {
      return {
        ok: false,
        error: "Set a password in My Account before unlinking SSO, so you don't lock yourself out.",
      };
    }
    this.sqlite.prepare("DELETE FROM oidc_links WHERE user_id = ?").run(userId);
    return { ok: true };
  }

  /** Test hook: the raw token hash a personal access token is stored under. */
  static tokenHash(token: string): string {
    return sha256Hex(token);
  }

  /** The meta value `key` (tests and diagnostics). */
  meta(key: string): string | null {
    return getMeta(this.sqlite, key);
  }

  /** Cached security-releases feed shared across businesses on this install (#955). */
  getSecurityAlertsCache(): string | null {
    return getMeta(this.sqlite, "security_alerts_cache");
  }

  setSecurityAlertsCache(value: string): void {
    setMeta(this.sqlite, "security_alerts_cache", value);
  }
}

/** The methods a business may call (Workers RPC: `FreshbosDirectoryDO.invoke`). */
export const DIRECTORY_METHODS = [
  "registerBusiness",
  "resolveBusiness",
  "createBusiness",
  "importIdentity",
  "finishIdentityImport",
  "importLateCredential",
  "ensureMember",
  "removeMember",
  "cutAccess",
  "cutInactiveMembers",
  "findUserByEmail",
  "inviteeUserId",
  "dropInviteeId",
  "nameOf",
  "noteInviteEmailed",
  "confirmEmailedInvite",
  "loginEmailOf",
  "hasEstablishedLogin",
  "listBusinessesOf",
  "inviteMember",
  "setMembershipRole",
  "acceptInvitation",
  "isEmailVerified",
  "rateLimit",
  "rateLimitTake",
  "rateLimitRelease",
  "membershipStatus",
  "rateLimitReached",
  "resetRateLimit",
  "startEmailVerification",
  "confirmEmailVerification",
  "startEmailChange",
  "confirmEmailChange",
  "declineInvitation",
  "touchMembership",
  "profileOf",
  "updateProfile",
  "otherBusinessesOf",
  "whoIs",
  "signInAnywhere",
  "authenticate",
  "startSession",
  "signIn",
  "logout",
  "verifyPassword",
  "hasCredential",
  "hasTwoFactor",
  "usersWithCredentials",
  "setPassword",
  "revokeSessions",
  "createUserToken",
  "peekUserToken",
  "revokeUserTokens",
  "consumeUserToken",
  "createApiToken",
  "listApiTokens",
  "revokeApiToken",
  "revokeApiTokens",
  "listConnectedApps",
  "disconnectConsent",
  "disconnectAllApps",
  "accessEverywhere",
  "revokeAccessEverywhere",
  "markAccessReview",
  "accessReviewSince",
  "clearAccessReview",
  "accountMailFacts",
  "authRequest",
  "verifyTwoFactorCode",
  "exportMembers",
  "replaceMembers",
  "getSecurityAlertsCache",
  "setSecurityAlertsCache",
  "getOidcConfig",
  "getOidcPublicStatus",
  "saveOidcConfig",
  "testOidcConnection",
  "startOidcAuth",
  "completeOidcCallback",
  "consumeOidcFinalize",
  "finishOidcProvision",
  "startTwoFactorChallenge",
  "getOidcLinkForUser",
  "unlinkOidcForUser",
] as const satisfies ReadonlyArray<keyof DirectoryService>;
export type DirectoryMethod = (typeof DIRECTORY_METHODS)[number];

/** The directory as a business sees it: every method async (an RPC). */
export type DirectoryClient = {
  [K in DirectoryMethod]: (
    ...args: Parameters<DirectoryService[K]>
  ) => Promise<Awaited<ReturnType<DirectoryService[K]>>>;
};

/** Runs one allowed method. Used by the Durable Object's `invoke` and the in-process client. */
export async function invokeDirectory(
  service: DirectoryService,
  method: string,
  args: unknown[],
): Promise<unknown> {
  if (!(DIRECTORY_METHODS as readonly string[]).includes(method))
    throw new Error(`Unknown directory method: ${method}`);
  const fn = service[method as DirectoryMethod] as (...a: unknown[]) => unknown;
  return fn.apply(service, args);
}

/** A DirectoryClient over `invoke(method, args)` (an RPC stub, or an in-process call). */
export function directoryClient(
  invoke: (method: DirectoryMethod, args: unknown[]) => Promise<unknown>,
): DirectoryClient {
  const client = {} as Record<string, unknown>;
  for (const method of DIRECTORY_METHODS)
    client[method] = (...args: unknown[]) => invoke(method, args);
  return client as DirectoryClient;
}

/** In-process client for tests: values are copied both ways, as Workers RPC does. */
export function localDirectoryClient(service: DirectoryService): DirectoryClient {
  const copy = <T>(v: T): T => (v === undefined ? v : structuredClone(v));
  return directoryClient(async (method, args) =>
    copy(await invokeDirectory(service, method, copy(args))),
  );
}

/** Seconds from a Better Auth 429 (`X-Retry-After`), at least 1. */
function retryAfterOf(response: Response): number {
  const seconds = Number(response.headers.get("x-retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 60;
}

/** How long a password sign-in waits for its two-factor code before its join is forgotten. */
const PENDING_JOIN_MS = 15 * 60 * 1000;

/** The saved allowed email domains (comma-separated) as a list. */
function allowedDomainsOf(stored: string | null | undefined): string[] {
  return String(stored ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
}
