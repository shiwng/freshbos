/**
 * Team members and roles (RBAC): the /api/team-members/* endpoints.
 *
 * The coarse check (module + "may mutate team members") runs in executeOp through
 * checkApiEndpointPermission. Each op then checks the specific capability and the role rules
 * (nobody assigns a role above their own, only owners touch owners, the last owner stays).
 */
import { diffValues } from "../../shared/audit-changes";
import { inJsonArray } from "../../db/sql-lists";
import { projects } from "../../db/schema";
import { z } from "zod";
import { APP_NAME } from "../../shared/app-info";
import type { AuthInfo } from "../app-context";
import {
  ALL_CAPABILITY_KEYS,
  ALL_MODULE_KEYS,
  ROLE_DEFINITIONS,
  authorizeTeamMemberChange,
  createTeamMemberRecord,
  deleteTeamMemberRecord,
  effectiveClientAccess,
  findTeamMemberByIdentifier,
  getTeamMemberByUserId,
  isValidEmail,
  listTeamMembers,
  normalizeRoleName,
  parseRoleName,
  permissionsExceedEditor,
  resolveMemberPermissions,
  resolveNextTeamMemberStatus,
  sanitizeCustomPermissions,
  updateTeamMemberRecord,
} from "../services/auth-service";
import type { ResolvedPermissions, TeamMemberRecord } from "../services/auth-service";
import { TeamMemberError } from "../services/auth-service";
import {
  clientAccessWithin,
  defaultClientAccess,
  intersectClientAccess,
  normalizeClientAccess,
  restrictsClients,
} from "../../shared/client-access";
import type { ClientAccess } from "../../shared/client-access";
import {
  businessEmailIsInstallOwned,
  EmailNotConfiguredError,
  isEmailConfigured,
  sendEmail,
} from "../services/email-service";
import { accountMailRoute, canSendAccountEmail, sendAccountEmail } from "../services/account-mail";
import { pauseRecurringExpensesOf, stopRecurringExpensesOf } from "../recurring/recurring-expenses";
import { deleteUserSubscriptions } from "../notifications/push";
import { getBusinessProfile, readSettings } from "../settings-store";
import { businessLinkParam } from "../business-context";
import { isUnscoped } from "../services/record-scope";
import { requirePermission } from "./domain-shared";
import { FreshAuthInput, requireFreshOwnerAuth } from "./fresh-auth";
import { filterVisible, scopeOf } from "./record-scope";
import { emailLinkBase, INACTIVE_STATUSES } from "./session";
import {
  applyProfileRatesToProjects,
  freezeMemberRates,
  memberProjectIds,
  snapshotMemberRates,
} from "../repositories/project-member-rates";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

type Capability = keyof ResolvedPermissions["capabilities"];

/**
 * "[Person] added you to the project [Project]" (FreshBooks, #571): one `project.member_added` per
 * project newly assigned to `member`, for their bell, email and push only (`recipientUserSourceId`).
 */
function recordProjectsAdded(
  ctx: OpContext,
  auth: AuthInfo,
  before: string[],
  member: TeamMemberRecord,
): void {
  if (member.status !== "Active" && member.status !== "Invited") return;
  if (member.userSourceId === auth.userSourceId) return;
  const had = new Set(before);
  const added = [...new Set(member.assignedProjectIds)].filter((id) => !had.has(id));
  if (!added.length) return;
  const found = new Map(
    ctx.db
      .select({ sourceId: projects.sourceId, title: projects.title })
      .from(projects)
      .where(inJsonArray(projects.sourceId, added))
      .all()
      .map((p) => [p.sourceId, p.title]),
  );
  for (const projectSourceId of added) {
    if (!found.has(projectSourceId)) continue;
    ctx.services.recordEvent("project.member_added", "team-api", {
      userSourceId: auth.userSourceId,
      actorName: auth.member.fullName || auth.member.email,
      recipientUserSourceId: member.userSourceId,
      projectSourceId,
      projectTitle: found.get(projectSourceId) ?? "",
    });
  }
}

/** Any JSON object. The services sanitize and allowlist the fields they use. */
export const JsonObject = z.record(z.string(), z.unknown());

export const MemberIdInput = z.object({ sourceId: z.string().trim().min(1).max(200) });
export const MemberBodyInput = MemberIdInput.extend({ body: JsonObject.default({}) });

function requireCapability(ctx: OpContext, capability: Capability, message: string): AuthInfo {
  const auth = ctx.session!;
  if (!auth.member.permissions.capabilities[capability]) throw new OpError(403, message);
  return auth;
}

/** Confirms owner password (and 2FA code, when enabled) before assigning or inviting an owner. */
async function confirmOwnerRoleAction(
  ctx: OpContext,
  body: Record<string, unknown>,
  opts: { what: string; feature: string },
): Promise<void> {
  const reauth = FreshAuthInput.safeParse({
    password: body.password ?? "",
    code: body.code || undefined,
  });
  if (!reauth.success) throw new OpError(400, "Enter your password");
  await requireFreshOwnerAuth(ctx, reauth.data, {
    ...opts,
    failedEvent: "team_members.owner_password_check_failed",
    source: "team-api",
  });
}

/** 400 for a role that isn't one (instead of quietly making the member an employee). */
function assertValidRole(value: unknown): void {
  if (value === undefined || value === null || value === "") return;
  if (!parseRoleName(value)) {
    throw new OpError(
      400,
      `Unknown role '${String(value).slice(0, 40)}'. Use one of: ${Object.keys(ROLE_DEFINITIONS).join(", ")}`,
    );
  }
}

/** The member fields whose before and after go in the audit log (team_members.update). */
const MEMBER_AUDIT_FIELDS = [
  "firstName",
  "lastName",
  "email",
  "phone",
  "address",
  "jobTitle",
  "role",
  "status",
  "billableRate",
  "costRate",
  "capacityHours",
  "currencyCode",
  "clientAccess",
] as const;

/**
 * Rates are for owners and admins (members who edit the team), as in FreshBooks: a Manager "can't
 * view team members' billable rates" (#935), and cost rates are theirs alone.
 */
function seesTeamRates(ctx: OpContext): boolean {
  return ctx.session?.member.permissions.capabilities.canEditTeamRoles === true;
}

/** A team member without the rates the caller may not see. */
export type VisibleMember = Omit<TeamMemberRecord, "billableRate" | "costRate"> & {
  billableRate?: number;
  costRate?: number;
  rateProjectIds?: string[];
};

/**
 * The member as the caller may see it. Members who don't manage the team get no rates: their own
 * billable rate only, and no cost rate at all (#935). Team editors also get `rateProjectIds`: the
 * projects a profile rate change keeps the old rate on (assigned, or with time logged by them), so
 * the form can offer to apply the new rate there (#728).
 */
function visibleMember(ctx: OpContext, member: TeamMemberRecord): VisibleMember {
  if (!seesTeamRates(ctx)) {
    const { billableRate, costRate: _cost, ...rest } = member;
    return member.userSourceId === ctx.session?.userSourceId ? { ...rest, billableRate } : rest;
  }
  let rateProjectIds: string[] = [];
  try {
    rateProjectIds = [...memberProjectIds(ctx.db, member)];
  } catch {
    // No time tables yet (fresh install): only the assigned projects.
    rateProjectIds = member.assignedProjectIds.filter(Boolean);
  }
  return { ...member, rateProjectIds };
}

/**
 * Keeps project rates going forward (#559): a project the member joins gets their current profile
 * rates; a profile rate change keeps the old rate on the projects they're already on, unless
 * `applyRatesToExistingProjects` is true (the editor's explicit choice to re-price their unbilled
 * time on every project). Time already on an invoice keeps its invoiced amount either way.
 */
function syncProjectRates(
  ctx: OpContext,
  before: TeamMemberRecord | null,
  after: TeamMemberRecord,
  body: Record<string, unknown>,
): void {
  const joined = after.assignedProjectIds.filter(
    (id) => !before || !before.assignedProjectIds.includes(id),
  );
  if (before) {
    const changing = {
      billable: before.billableRate !== after.billableRate,
      cost: before.costRate !== after.costRate,
    };
    if (changing.billable || changing.cost) {
      if (body.applyRatesToExistingProjects === true) {
        applyProfileRatesToProjects(ctx.db, after.userSourceId, changing);
      } else {
        const existing = memberProjectIds(ctx.db, before);
        for (const id of joined) existing.delete(id);
        freezeMemberRates(ctx.db, before, changing, existing);
      }
    }
  }
  snapshotMemberRates(ctx.db, after, joined);
}

function findMember(ctx: OpContext, sourceId: string): TeamMemberRecord {
  const found = findTeamMemberByIdentifier(ctx.db, sourceId);
  if (!found) throw new OpError(404, "Team member not found");
  return found.member;
}

/** Owners may grant anything; everyone else is capped at their own permissions. */
const ceilingFor = (auth: AuthInfo) =>
  auth.member.role === "owner" ? null : auth.member.permissions;

/**
 * The inviter's Client Access when it leaves some clients out (owners see every client): nobody
 * they invite may see more (FreshBooks: no one grants more access than they have).
 */
const clientAccessLimitOf = (auth: AuthInfo): ClientAccess | null =>
  auth.member.role !== "owner" && restrictsClients(auth.member.clientAccess)
    ? auth.member.clientAccess
    : null;

const WIDER_CLIENT_ACCESS = "You can't give someone access to clients you can't see yourself";

/**
 * Being on a project shows it to the member, so nobody puts someone on a project they can't open
 * themselves. Projects the member is already on (`before`) stay. An unknown id is refused alike.
 */
function assertProjectsVisible(ctx: OpContext, before: string[], ids: unknown): void {
  if (!Array.isArray(ids) || isUnscoped(scopeOf(ctx))) return;
  const added = ids.map(String).filter((id) => !before.includes(id));
  if (added.length === 0) return;
  const rows = ctx.db.select().from(projects).where(inJsonArray(projects.sourceId, added)).all();
  const visible = new Set(filterVisible(ctx, "projects", rows).map((p) => p.sourceId));
  if (added.some((id) => !visible.has(id)))
    throw new OpError(403, "You can't put someone on a project you can't see yourself");
}

/**
 * Whether the inviter already has everything the member will have: role level, permissions and
 * clients. The invite link signs whoever opens it in as the member, so it's shown to the inviter
 * (the copy-link fallback) only then.
 */
function inviterCovers(ctx: OpContext, inviter: TeamMemberRecord, member: TeamMemberRecord) {
  if (inviter.role === "owner") return true;
  if (member.role === "owner" || member.level > inviter.level) return false;
  if (permissionsExceedEditor(inviter, member.permissions)) return false;
  return clientAccessWithin(effectiveClientAccess(ctx.db, member), inviter.clientAccess);
}

/**
 * The service's own validation errors (bad email, duplicate, last owner) are the caller's problem
 * and keep their message. Anything else (a database error) is rethrown as is, so errorToResult
 * logs it and answers "Internal server error" in production rather than showing its text.
 */
function asBadRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof TeamMemberError) throw new OpError(err.status, err.message);
    throw err;
  }
}

/**
 * Creates a one-time invitation link and emails it when email is configured. Used for both new and
 * existing logins so the API answer, email copy and copy-link fallback never reveal whether the
 * address already has a Freshbos login (#954). The link is returned to the inviter when it couldn't
 * be emailed (or in dev), only if the inviter already has everything the member will.
 */
async function deliverInvite(
  ctx: OpContext,
  inviter: TeamMemberRecord,
  member: TeamMemberRecord,
  personalMessage = "",
) {
  const { token } = await ctx.services.identity.createUserToken(member.userSourceId, "invite");
  const base = emailLinkBase(ctx.env, ctx.request, true)!;
  const inviteUrl = `${base}/login?reset=${encodeURIComponent(token)}&invite=1${businessLinkParam(ctx.sqlite)}`;
  let emailSent = false;
  let emailError: string | null = null;
  if (isEmailConfigured(ctx.db)) {
    const businessName = getBusinessProfile(ctx.db).name;
    try {
      await sendEmail(ctx.db, {
        entityType: "team_invite",
        entitySourceId: member.sourceId,
        toEmail: member.email,
        subject: `${inviter.fullName || "A teammate"} invited you to ${businessName || APP_NAME}`,
        body: `Hi ${member.firstName || "there"},\n\n${inviter.fullName || "A teammate"} has invited you to join ${
          businessName || "their business"
        } on ${APP_NAME} as ${member.roleLabel}.\n\n${personalMessage ? `${personalMessage}\n\n` : ""}Accept your invitation here:\n\n${inviteUrl}\n\nThis link works once and expires in 7 days.\n\n${APP_NAME}`,
        attachPdf: false,
      });
      emailSent = true;
      // Using a link that reached their inbox also confirms the address (#831), for this business
      // (whose mail carried it) or, through the install's own mail, for all.
      await ctx.services.identity.noteInviteEmailed(
        token,
        member.email,
        businessEmailIsInstallOwned(ctx.db) ? "install" : await ctx.services.identity.businessId(),
      );
    } catch (err) {
      emailError = err instanceof Error ? err.message : String(err);
    }
  } else {
    emailError = new EmailNotConfiguredError(ctx.db).message;
  }
  // In production the link is shown to the inviter only when it couldn't be emailed (a development
  // server, which only logs email, shows it always), and never to someone it would give more access.
  const showLink = !(emailSent && ctx.env.production) && inviterCovers(ctx, inviter, member);
  return { ...(showLink ? { inviteUrl } : {}), emailSent, emailError };
}

/**
 * Creates a one-time invite link and emails it when email is configured. Someone who already has a
 * login gets a pending invitation in their business switcher too (sendJoinNotice), with the same
 * link shape so the inviter cannot tell whether the address already has an account (#954).
 */
async function sendInvite(
  ctx: OpContext,
  inviter: TeamMemberRecord,
  member: TeamMemberRecord,
  personalMessage = "",
) {
  if (await ctx.services.identity.hasEstablishedLogin(member.userSourceId))
    return sendJoinNotice(ctx, inviter, member, personalMessage);
  return deliverInvite(ctx, inviter, member, personalMessage);
}

/**
 * Someone who already has a login (in another business) is invited without a second one: the
 * invitation waits in their business switcher (FreshBooks: "You've been added to …"), and uses the
 * same invitation link as a new login (#954) — signing in with their existing password accepts it
 * (after confirming their email when needed), and the link can never set or overwrite their password.
 */
async function sendJoinNotice(
  ctx: OpContext,
  inviter: TeamMemberRecord,
  member: TeamMemberRecord,
  personalMessage = "",
) {
  await ctx.services.identity.inviteMember(member.userSourceId, member.roleLabel);
  return deliverInvite(ctx, inviter, member, personalMessage);
}

/** The inviter's own note for the invite email (FreshBooks: "Add a personal message"). */
function inviteMessage(body: Record<string, unknown>): string {
  const raw = typeof body.message === "string" ? body.message : "";
  return raw.replaceAll("\r\n", "\n").trim().slice(0, 2000);
}

/** GET /api/team-members/roles: the role catalogue, module and capability keys. */
export const roles = defineOp({
  access: "session",
  run: () => ({
    ok: true as const,
    data: Object.values(ROLE_DEFINITIONS),
    modules: ALL_MODULE_KEYS,
    capabilities: ALL_CAPABILITY_KEYS,
  }),
});

/** GET /api/team-members */
export const list = defineOp({
  access: "session",
  run: (ctx) => ({
    ok: true as const,
    data: listTeamMembers(ctx.db).map((m) => visibleMember(ctx, m)),
    roles: Object.values(ROLE_DEFINITIONS),
  }),
});

/** GET /api/team-members/:sourceId (user id, membership id, username or email). */
export const get = defineOp({
  access: "session",
  input: MemberIdInput,
  run: (ctx, { sourceId }) => ({
    ok: true as const,
    data: visibleMember(ctx, findMember(ctx, sourceId)),
  }),
});

/** POST /api/team-members: invite a member (status Invited, no password until they accept). 201. */
export const create = defineOp({
  access: "session",
  input: JsonObject,
  run: async (ctx, body) => {
    const auth = requireCapability(
      ctx,
      "canInviteTeamMembers",
      "You do not have permission to invite team members",
    );
    assertValidRole(body.role ?? body.type);
    const role = normalizeRoleName(body.role ?? body.type);
    if (role === "owner" && auth.member.role !== "owner")
      throw new OpError(403, "Only an owner can assign the Owner role");
    if (role === "owner") {
      await confirmOwnerRoleAction(ctx, body, {
        what: "assign the Owner role",
        feature: "Owner role changes",
      });
    }
    if (auth.member.role !== "owner" && ROLE_DEFINITIONS[role].level > auth.member.level) {
      throw new OpError(403, "You cannot assign a role higher than your own");
    }
    if (auth.member.role !== "owner") {
      const requestedCustom = sanitizeCustomPermissions(body.customPermissions ?? body.permissions);
      const effectivePerms = resolveMemberPermissions(role, requestedCustom);
      if (permissionsExceedEditor(auth.member, effectivePerms)) {
        throw new OpError(
          403,
          "You cannot grant access to modules or permissions you do not have yourself",
        );
      }
    }
    const fields: Record<string, unknown> = { ...body };
    delete fields.message;
    delete fields.password;
    delete fields.code;
    if (!seesTeamRates(ctx)) delete fields.costRate;
    // Inviting a deleted member's email again brings that member back (Invited), so their past
    // time, expenses and name stay linked to one person instead of a new user.
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const deleted = email
      ? listTeamMembers(ctx.db).find(
          (m) => m.status === "Deleted" && m.email.toLowerCase() === email,
        )
      : undefined;
    const existingLogin = email ? await ctx.services.identity.findUserByEmail(email) : null;
    // One id per address in every business that invites it, login or not (the login's when it has
    // one): the id an invite answers with tells the inviter nothing about the address.
    const inviteeId =
      email && !deleted ? await ctx.services.identity.inviteeUserId(email) : undefined;
    // Someone with a login keeps the name typed here until they accept (then their own, from My
    // Account): the invite doesn't tell the inviter that the address has an account.
    if (deleted) {
      const denied = authorizeTeamMemberChange(ctx.db, auth.member, deleted, {
        ...fields,
        role,
        email,
        status: "Invited",
        visibilityState: 0,
      });
      if (denied) throw new OpError(403, denied);
    }
    // A member limited by Client Access invites only within it, and cannot bring back a deleted
    // member whose prior access was wider than their own.
    const clientLimit = clientAccessLimitOf(auth);
    if (clientLimit) {
      if (deleted && !clientAccessWithin(effectiveClientAccess(ctx.db, deleted), clientLimit))
        throw new OpError(403, WIDER_CLIENT_ACCESS);
      if (
        body.clientAccess !== undefined &&
        !clientAccessWithin(normalizeClientAccess(body.clientAccess), clientLimit)
      )
        throw new OpError(403, WIDER_CLIENT_ACCESS);
    }
    assertProjectsVisible(ctx, [], body.assignedProjectIds);
    // Re-inviting a deleted member resets Client Access to the new invite's access (explicit value
    // or the team's current Default Client Access, capped at the inviter's scope) rather than
    // carrying forward the deleted record's previous Client Access. The default is read again when
    // they accept (pendingClientAccess), as on a new invite.
    const revivedClientAccess = deleted
      ? body.clientAccess !== undefined
        ? normalizeClientAccess(body.clientAccess)
        : role === "owner"
          ? normalizeClientAccess(null)
          : clientLimit
            ? intersectClientAccess(defaultClientAccess(readSettings(ctx.db)), clientLimit)
            : defaultClientAccess(readSettings(ctx.db))
      : undefined;
    const created = deleted
      ? asBadRequest(() =>
          updateTeamMemberRecord(
            ctx.db,
            deleted.userSourceId,
            {
              ...fields,
              role,
              email,
              status: "Invited",
              visibilityState: 0,
              assignedProjectIds: Array.isArray(fields.assignedProjectIds)
                ? fields.assignedProjectIds
                : [],
              customPermissions: fields.customPermissions ?? fields.permissions ?? null,
              clientAccess: revivedClientAccess,
            },
            {
              ceiling: ceilingFor(auth),
              ...(body.clientAccess === undefined
                ? { pendingClientAccess: { cap: clientLimit } }
                : {}),
            },
          ),
        )
      : await createInvitedRecord(ctx, inviteeId, () =>
          asBadRequest(() =>
            createTeamMemberRecord(ctx.db, fields, {
              status: "Invited",
              allowOwner: auth.member.role === "owner",
              ceiling: ceilingFor(auth),
              // Someone who already signs in (to another business) keeps their one login (#290).
              userSourceId: inviteeId,
              clientAccessCap: clientLimit,
            }),
          ),
        );
    syncProjectRates(ctx, deleted ?? null, created, fields);
    const invite =
      existingLogin && !deleted
        ? await sendJoinNotice(ctx, auth.member, created, inviteMessage(body))
        : await sendInvite(ctx, auth.member, created, inviteMessage(body));
    recordProjectsAdded(ctx, auth, [], created);
    ctx.services.recordEvent("team_members.create", "team-api", {
      userSourceId: auth.userSourceId,
      memberSourceId: created.sourceId,
      member: created.fullName || created.email,
      role: created.role,
      ...(deleted ? { undeleted: true } : {}),
    });
    ctx.setStatus(201);
    const shown = visibleMember(ctx, created);
    return { ok: true as const, data: shown, member: shown, ...invite };
  },
});

/** POST /api/team-members/:sourceId/invite: send a fresh invite link to a member who has no password yet. */
export const invite = defineOp({
  access: "session",
  input: MemberIdInput.extend({
    message: z.string().max(4000).optional(),
    password: z.string().max(1024).optional(),
    code: z.string().trim().max(64).optional(),
  }),
  run: async (ctx, { sourceId, message, password, code }) => {
    const auth = requireCapability(
      ctx,
      "canInviteTeamMembers",
      "You do not have permission to invite team members",
    );
    const member = findMember(ctx, sourceId);
    // The invite link signs whoever opens it in as this member, so the same rank rules as a password reset apply.
    if (member.role === "owner" && auth.member.role !== "owner")
      throw new OpError(403, "Only an owner can invite another owner");
    if (auth.member.role !== "owner" && member.level > auth.member.level) {
      throw new OpError(403, "You cannot invite a member with a higher role than yours");
    }
    if (permissionsExceedEditor(auth.member, member.permissions)) {
      throw new OpError(
        403,
        "You cannot invite a member with modules or permissions you do not have yourself",
      );
    }
    if (member.role === "owner") {
      await confirmOwnerRoleAction(
        ctx,
        { password, code },
        { what: "resend an Owner invitation", feature: "Owner invitations" },
      );
    }
    if (member.hasPassword)
      throw new OpError(
        400,
        "This member has already set a password. Send a password reset instead.",
      );
    if (member.status === "Deleted")
      throw new OpError(400, "This member was deleted. Undelete them first.");
    const clientLimit = clientAccessLimitOf(auth);
    if (clientLimit && !clientAccessWithin(effectiveClientAccess(ctx.db, member), clientLimit))
      throw new OpError(403, WIDER_CLIENT_ACCESS);
    return {
      ok: true as const,
      ...(await sendInvite(ctx, auth.member, member, inviteMessage({ message }))),
    };
  },
});

/** POST /api/team-members/:sourceId/reset-password: email the member a password reset link. 503 without email. */
export const sendPasswordReset = defineOp({
  access: "session",
  input: MemberIdInput,
  run: async (ctx, { sourceId }) => {
    const auth = requireCapability(
      ctx,
      "canEditTeamRoles",
      "You do not have permission to manage team members",
    );
    const member = findMember(ctx, sourceId);
    if (member.role === "owner" && auth.member.role !== "owner")
      throw new OpError(403, "Only an owner can modify another owner");
    if (auth.member.role !== "owner" && member.level > auth.member.level) {
      throw new OpError(403, "You cannot modify a member with a higher role than yours");
    }
    if (!canSendAccountEmail(ctx)) throw new EmailNotConfiguredError(ctx.db);
    // Someone who hasn't accepted yet gets their invitation again, not a reset: the same answer
    // whether or not their address already has a login elsewhere.
    if (member.status === "Invited")
      throw new OpError(
        400,
        "This person hasn't accepted their invitation yet. Resend the invitation instead.",
      );
    // A login shared with other businesses is the person's own (#831): the link goes only through
    // mail no business reads (src/server/services/account-mail.ts), never through mail the sender
    // here might. Otherwise they reset it themselves, from the sign-in page.
    const route = await accountMailRoute(ctx, member.userSourceId, { ownerFallback: false });
    if (route.via !== "business" && route.via !== "install")
      throw new OpError(
        400,
        `${member.fullName || "This person"} signs in to other businesses too, so they reset their own password: "Forgot password?" on the sign-in page.`,
      );
    const base = emailLinkBase(ctx.env, ctx.request, true)!;
    const loginEmail = await ctx.services.identity.loginEmailOf(member.userSourceId);
    if (loginEmail?.endsWith("@users.invalid"))
      throw new OpError(400, "This person has no sign-in email of their own to send a reset to.");
    const { token } = await ctx.services.identity.createUserToken(
      member.userSourceId,
      "reset",
      route.sentBy,
    );
    await sendAccountEmail(ctx, route, {
      entityType: "auth_password_reset",
      entitySourceId: member.userSourceId,
      // Always to the address the person signs in with, never one a business set for them.
      toEmail: loginEmail ?? member.email,
      subject: `Reset your ${APP_NAME} password`,
      body: `Hi ${member.firstName || "there"},\n\n${auth.member.fullName} sent you a link to set a new ${APP_NAME} password:\n\n${base}/login?reset=${encodeURIComponent(token)}${businessLinkParam(ctx.sqlite)}\n\nThe link works once and expires in 30 minutes.\n\n${APP_NAME}`,
      attachPdf: false,
    });
    return { ok: true as const, emailSent: true };
  },
});

/**
 * A person's name and sign-in email: the same in every business, changed only in My Account (#729,
 * #753). Phone and address stay editable here, like the rest of the team record.
 */
/** Creates the invited member; the id kept for their address goes again if that fails. */
async function createInvitedRecord(
  ctx: OpContext,
  inviteeId: string | undefined,
  create: () => TeamMemberRecord,
): Promise<TeamMemberRecord> {
  try {
    return create();
  } catch (err) {
    if (inviteeId) await ctx.services.identity.dropInviteeId(inviteeId);
    throw err;
  }
}

/** Business columns that name a member by their user id. */
const MEMBER_ID_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["users", "source_id"],
  ["memberships", "user_source_id"],
  ["project_member_rates", "user_source_id"],
  ["time_entries", "identity_source_id"],
  ["expenses", "staff_source_id"],
  ["expense_drafts", "staff_source_id"],
  ["mileage_trips", "staff_source_id"],
  ["recurring_expenses", "staff_source_id"],
  ["document_comments", "user_source_id"],
  ["push_subscriptions", "user_source_id"],
  ["webhook_subscriptions", "created_by_user_source_id"],
];

/**
 * Moves an invited member to another user id (their invite now goes to another address): every
 * business row that names them follows, and this business's copy of the old id's sign-in goes.
 */
function moveInvitedMember(ctx: OpContext, fromId: string, toId: string): void {
  const { sqlite } = ctx;
  const columnsOf = (table: string) =>
    new Set(
      (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
  for (const [table, column] of MEMBER_ID_COLUMNS) {
    if (!columnsOf(table).has(column)) continue;
    sqlite.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE "${column}" = ?`).run(toId, fromId);
  }
  sqlite
    .prepare("UPDATE users SET raw_json = json_set(raw_json, '$.id', ?) WHERE source_id = ?")
    .run(toId, toId);
  sqlite
    .prepare(
      "UPDATE memberships SET raw_json = json_set(raw_json, '$.user_source_id', ?) WHERE user_source_id = ?",
    )
    .run(toId, toId);
  for (const table of ["auth_session", "auth_account", "auth_two_factor"])
    if (columnsOf(table).has("user_id"))
      sqlite.prepare(`DELETE FROM "${table}" WHERE user_id = ?`).run(fromId);
  if (columnsOf("auth_user").has("id"))
    sqlite.prepare("DELETE FROM auth_user WHERE id = ?").run(fromId);
}

/**
 * A pending invite's address was corrected: the member takes the id of the new address (its
 * login's, or the one kept for it), so the old address's link and invitation end and the answer is
 * the same whether either address has a login. Returns the member's id from now on.
 */
async function readdressInvite(
  ctx: OpContext,
  member: TeamMemberRecord,
  newEmail: string,
): Promise<string> {
  const identity = ctx.services.identity;
  if (
    listTeamMembers(ctx.db).some(
      (m) => m.email.toLowerCase() === newEmail && m.userSourceId !== member.userSourceId,
    )
  )
    throw new OpError(400, "Another team member already uses that email");
  const toId = await identity.inviteeUserId(newEmail, member.roleLabel);
  if (toId === member.userSourceId) return toId;
  if (getTeamMemberByUserId(ctx.db, toId)) {
    await identity.dropInviteeId(toId);
    throw new OpError(400, "Another team member already uses that email");
  }
  // This business no longer invites the old id: its link, its pending invitation and the id kept
  // for the old address end (a login of the old address keeps its other businesses).
  await identity.removeMember(member.userSourceId);
  moveInvitedMember(ctx, member.userSourceId, toId);
  return toId;
}

const PERSONAL_FIELDS = ["firstName", "lastName", "email"] as const;

/**
 * Once someone has a login of their own (a password, or another business), their name and email are theirs (FreshBooks: only
 * the team member edits them, from My Account). A team edit that changes them is refused, so no
 * business's copy drifts from the others; the same values (a form saved as it was) pass.
 */
async function refusePersonalChanges(
  ctx: OpContext,
  auth: AuthInfo,
  member: TeamMemberRecord,
  body: Record<string, unknown>,
): Promise<void> {
  const changed = PERSONAL_FIELDS.filter((field) => {
    if (body[field] === undefined) return false;
    // Until they accept, an invited person goes by the name typed in the invite (#753), whether or
    // not their address has a login elsewhere: the business may correct it, and the answer never
    // tells it whether the address has one.
    // A pending invite's address may be corrected too: it moves the invite (readdressInvite).
    if (member.status === "Invited") return false;
    const next = String(body[field] ?? "").trim();
    const current = String(member[field] ?? "").trim();
    return field === "email" ? next.toLowerCase() !== current.toLowerCase() : next !== current;
  });
  if (!changed.length || !(await ctx.services.identity.hasEstablishedLogin(member.userSourceId)))
    return;
  throw new OpError(
    400,
    member.userSourceId === auth.userSourceId
      ? "Change your name and email in My Account."
      : `${member.fullName || "This member"} changes their name and email in My Account.`,
    { fields: changed },
  );
}

/** PUT /api/team-members/:sourceId: edit a member (role, status, details). Disabling signs them out. */
export const update = defineOp({
  access: "session",
  input: MemberBodyInput,
  run: async (ctx, { sourceId, body }) => {
    const auth = requireCapability(
      ctx,
      "canEditTeamRoles",
      "You do not have permission to edit team members",
    );
    const { password, code, ...cleanBody } = body;
    body = cleanBody;
    assertValidRole(body.role);
    const member = findMember(ctx, sourceId);
    // An update that sets the deleted state is a delete: same permission, guards and result as DELETE.
    const next = asBadRequest(() => resolveNextTeamMemberStatus(member, body));
    if (next.status === "Deleted" && member.status !== "Deleted") {
      requirePermission(ctx, "DELETE", `/api/team-members/${encodeURIComponent(sourceId)}`);
      const deleted = visibleMember(ctx, await deleteMember(ctx, sourceId));
      return { ok: true as const, data: deleted, member: deleted };
    }
    const denied = authorizeTeamMemberChange(ctx.db, auth.member, member, body);
    if (denied) throw new OpError(403, denied);
    if (
      body.role !== undefined &&
      body.role !== null &&
      body.role !== "" &&
      normalizeRoleName(body.role) === "owner" &&
      member.role !== "owner"
    ) {
      await confirmOwnerRoleAction(
        ctx,
        { password, code },
        { what: "promote a member to Owner", feature: "Owner role changes" },
      );
    }
    assertProjectsVisible(ctx, member.assignedProjectIds, body.assignedProjectIds);
    // A login's sign-in email is the person's own: they change it in My Account (#729).
    const newEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : null;
    const readdressed =
      newEmail !== null && newEmail !== member.email.toLowerCase() && member.status === "Invited";
    if (
      newEmail !== null &&
      newEmail !== member.email.toLowerCase() &&
      !readdressed &&
      (await ctx.services.identity.hasEstablishedLogin(member.userSourceId))
    )
      throw new OpError(
        400,
        "This person signs in with their own email. They can change it in My Account.",
      );
    await refusePersonalChanges(ctx, auth, member, body);
    if (readdressed && !isValidEmail(newEmail!))
      throw new OpError(400, "A valid email address is required");
    const memberId = readdressed
      ? await readdressInvite(ctx, member, newEmail!)
      : member.userSourceId;
    const updated = asBadRequest(() =>
      updateTeamMemberRecord(ctx.db, memberId, body, { ceiling: ceilingFor(auth) }),
    );
    syncProjectRates(ctx, member, updated, body);
    await syncMembershipRole(ctx, updated);
    // A corrected email on someone who hasn't signed up yet: the links already sent to the old
    // address stop working (only a login of their own changes its email, which was refused above).
    const inviteCancelled = updated.email.toLowerCase() !== member.email.toLowerCase();
    // (A readdressed invite already ended the old id's link; the new address gets a fresh one.)
    if (inviteCancelled && !readdressed)
      await ctx.services.identity.revokeUserTokens(updated.userSourceId);
    // A suspended, archived or deleted member loses every way into this business: its personal
    // access tokens, connected apps and push subscriptions, and their requests here are refused.
    // Their sign-in stays for their other businesses (#814). (Tokens and apps are not restored on
    // reactivation.)
    if (INACTIVE_STATUSES.has(updated.status)) {
      await ctx.services.identity.cutAccess(updated.userSourceId);
      deleteUserSubscriptions(ctx.db, updated.userSourceId);
    }
    // Archiving can be undone, so it only pauses their recurring expenses (#315); deleting removes
    // them (deleteMember). A suspension keeps their schedule.
    if (updated.status === "Archived" && member.status !== "Archived") {
      const paused = pauseRecurringExpensesOf(ctx, [updated.userSourceId]);
      if (paused.length) {
        ctx.services.recordEvent("recurring_expenses.member_archived", "team-api", {
          memberSourceId: updated.sourceId,
          recurringExpenses: paused,
        });
      }
    }
    recordProjectsAdded(ctx, auth, member.assignedProjectIds, updated);
    ctx.services.recordEvent("team_members.update", "team-api", {
      userSourceId: auth.userSourceId,
      memberSourceId: updated.sourceId,
      member: updated.fullName || updated.email,
      fields: Object.keys(body),
      changes: diffValues(
        member as unknown as Record<string, unknown>,
        updated as unknown as Record<string, unknown>,
        MEMBER_AUDIT_FIELDS,
      ),
    });
    const shown = visibleMember(ctx, updated);
    return {
      ok: true as const,
      data: shown,
      member: shown,
      ...(inviteCancelled && !updated.hasPassword ? { inviteCancelled: true } : {}),
    };
  },
});

/**
 * POST/PUT /api/team-members/:sourceId/permissions: set a member's role and custom permissions.
 * Body: `{ role?, customPermissions? , resetToDefault? }`, or the custom permissions object itself.
 */
export const updatePermissions = defineOp({
  access: "session",
  input: MemberBodyInput,
  run: async (ctx, { sourceId, body }) => {
    const auth = requireCapability(
      ctx,
      "canEditTeamRoles",
      "You do not have permission to modify member access",
    );
    const { password, code, ...cleanBody } = body;
    body = cleanBody;
    assertValidRole(body.role);
    const member = findMember(ctx, sourceId);
    const isObject = (v: unknown): v is Record<string, unknown> =>
      typeof v === "object" && v !== null && !Array.isArray(v);
    const change: Record<string, unknown> = {
      ...(body.role ? { role: body.role } : {}),
      customPermissions:
        body.resetToDefault === true
          ? null
          : isObject(body.customPermissions)
            ? body.customPermissions
            : body,
    };
    const denied = authorizeTeamMemberChange(ctx.db, auth.member, member, change);
    if (denied) throw new OpError(403, denied);
    if (
      body.role !== undefined &&
      body.role !== null &&
      body.role !== "" &&
      normalizeRoleName(body.role) === "owner" &&
      member.role !== "owner"
    ) {
      await confirmOwnerRoleAction(
        ctx,
        { password, code },
        { what: "promote a member to Owner", feature: "Owner role changes" },
      );
    }
    const updated = asBadRequest(() =>
      updateTeamMemberRecord(ctx.db, member.userSourceId, change, { ceiling: ceilingFor(auth) }),
    );
    await syncMembershipRole(ctx, updated);
    ctx.services.recordEvent("team_members.permissions.update", "team-api", {
      userSourceId: auth.userSourceId,
      memberSourceId: updated.sourceId,
      member: updated.fullName || updated.email,
      changes: diffValues(
        member as unknown as Record<string, unknown>,
        updated as unknown as Record<string, unknown>,
        ["role", "customPermissions"],
      ),
    });
    return { ok: true as const, data: updated, permissions: updated.permissions };
  },
});

/**
 * The role the directory keeps with the person's membership (the switcher, and who may create a
 * business: an Owner of at least one), updated with the change. A suspended, archived or deleted
 * member has none: they can't act as this business's owner.
 */
async function syncMembershipRole(ctx: OpContext, after: TeamMemberRecord): Promise<void> {
  const label = INACTIVE_STATUSES.has(after.status) ? null : after.roleLabel;
  await ctx.services.identity.setMembershipRole(
    after.userSourceId,
    label,
    after.status === "Active",
  );
}

/**
 * A member deleted from the team: their recurring expenses are deleted, as FreshBooks does. The
 * expenses those already created stay.
 */
function stopMemberRecurringExpenses(ctx: OpContext, member: TeamMemberRecord): void {
  const removed = stopRecurringExpensesOf(ctx, [member.userSourceId]);
  if (removed.length) {
    ctx.services.recordEvent("recurring_expenses.member_removed", "team-api", {
      memberSourceId: member.sourceId,
      recurringExpenses: removed,
    });
  }
}

/**
 * DELETE /api/team-members/:sourceId: deletes the member from the team. Their password, sessions
 * and tokens go; the member record stays (status Deleted) so their time keeps its rate and their
 * name, and they can be undeleted (PUT status Active), as in FreshBooks.
 */
export const remove = defineOp({
  access: "session",
  input: MemberIdInput,
  run: async (ctx, { sourceId }) => {
    await deleteMember(ctx, sourceId);
    return { ok: true as const };
  },
});

async function deleteMember(ctx: OpContext, sourceId: string): Promise<TeamMemberRecord> {
  const auth = requireCapability(
    ctx,
    "canDeleteTeamMembers",
    "You do not have permission to delete team members",
  );
  const member = findMember(ctx, sourceId);
  const denied = authorizeTeamMemberChange(ctx.db, auth.member, member, {}, "delete");
  if (denied) throw new OpError(403, denied);
  const deleted = asBadRequest(() => deleteTeamMemberRecord(ctx.db, member.userSourceId));
  await ctx.services.identity.removeMember(deleted.userSourceId, { deleted: true });
  deleteUserSubscriptions(ctx.db, deleted.userSourceId);
  stopMemberRecurringExpenses(ctx, deleted);
  ctx.services.recordEvent("team_members.delete", "team-api", {
    userSourceId: auth.userSourceId,
    memberSourceId: deleted.sourceId,
    member: deleted.fullName || deleted.email,
    email: deleted.email,
    role: deleted.role,
  });
  return deleted;
}
