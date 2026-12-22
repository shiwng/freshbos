/**
 * Session helpers shared by the auth, team and setup ops: the signed-in user's public shape, the
 * GET /api/auth/session payload, and the "does this install still need first-run setup?" check.
 */
import { eq } from "drizzle-orm";
import { users } from "../../db/schema";
import type { AppServices, RuntimeEnv } from "../app-context";
import { ROLE_DEFINITIONS, getPrimaryBusiness, listTeamMembers } from "../services/auth-service";
import type { TeamMemberRecord } from "../services/auth-service";
import { demoExpiry } from "../demo/seed-state";
import { getBusinessProfile } from "../settings-store";
import type { RequestMeta } from "./types";

/** Members with these statuses cannot sign in, and their sessions are ignored. */
export const INACTIVE_STATUSES = new Set(["Suspended", "Archived", "Deleted"]);

export type SessionUser = {
  sourceId: string;
  username: string;
  firstName: string;
  lastName: string;
  fullName: string;
  email: string;
  phone: string;
  jobTitle: string;
  role: string;
  roleLabel: string;
  level: number;
  status: string;
  timezone: string;
  language: string;
  assignedProjectIds: string[];
  lastLoginAt: string | null;
};

/** The signed-in user as the client sees it. Never includes credentials. */
export function toSessionUser(
  services: Pick<AppServices, "db">,
  member: TeamMemberRecord,
): SessionUser {
  const row = services.db.select().from(users).where(eq(users.sourceId, member.userSourceId)).get();
  return {
    sourceId: member.userSourceId,
    username: member.username,
    firstName: member.firstName,
    lastName: member.lastName,
    fullName: member.fullName,
    email: member.email,
    phone: member.phone,
    jobTitle: member.jobTitle,
    role: member.role,
    roleLabel: member.roleLabel,
    level: member.level,
    status: member.status,
    timezone: row?.timezone ?? "",
    language: row?.language ?? "",
    assignedProjectIds: member.assignedProjectIds,
    lastLoginAt: member.lastLoginAt,
  };
}

/** True when no owner account can sign in yet (fresh install, or an import without an owner password). */
export async function computeNeedsSetup(
  services: Pick<AppServices, "db" | "identity"> & { env?: AppServices["env"] },
): Promise<boolean> {
  // Nobody sets up the public demo: visitors start one of their own (docs/demo.md).
  if (services.env?.demo) return false;
  const owners = listTeamMembers(services.db).filter(
    (m) => m.role === "owner" && !INACTIVE_STATUSES.has(m.status),
  );
  if (!owners.length) return true;
  const withPassword = await services.identity.usersWithCredentials(
    owners.map((m) => m.userSourceId),
  );
  return withPassword.length === 0;
}

/** GET /api/auth/session payload. Login, setup and password reset return the same shape. */
export async function buildSessionPayload(services: AppServices, member: TeamMemberRecord | null) {
  if (!member) {
    return {
      ok: true as const,
      authenticated: false,
      user: null,
      business: null,
      permissions: null,
      needsSetup: await computeNeedsSetup(services),
      ...(services.env.demo ? { demo: { expiresAt: null } } : {}),
    };
  }
  const biz = getPrimaryBusiness(services.db);
  const profile = getBusinessProfile(services.db);
  return {
    ok: true as const,
    authenticated: true,
    user: toSessionUser(services, member),
    business: biz ? { id: biz.sourceId, name: profile.name || biz.name || "" } : null,
    permissions: member.permissions,
    role: member.role,
    roleLabel: member.roleLabel,
    level: member.level,
    roles: Object.values(ROLE_DEFINITIONS),
    needsSetup: false,
    ...(services.env.demo ? { demo: { expiresAt: demoExpiry(services.sqlite) } } : {}),
  };
}

/** True when the database has user rows (e.g. an import) but nobody can sign in as owner. */
export function hasAnyUser(services: Pick<AppServices, "db">): boolean {
  return Boolean(services.db.select({ id: users.sourceId }).from(users).limit(1).get());
}

/**
 * Base URL for links sent by email (password reset, invites). Uses APP_URL. Without it, falls back
 * to the request origin only when `allowRequestOrigin` (staff-initiated links) or in local development,
 * so an anonymous caller can't make the server email links to a host they control.
 */
export function emailLinkBase(
  env: RuntimeEnv,
  request: RequestMeta,
  allowRequestOrigin: boolean,
): string | null {
  if (env.appUrl) return env.appUrl.replace(/\/$/, "");
  const url = new URL(request.url);
  if (allowRequestOrigin) return url.origin;
  if (!env.production && (url.hostname === "localhost" || url.hostname === "127.0.0.1"))
    return url.origin;
  return null;
}
