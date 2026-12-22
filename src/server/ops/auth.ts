/**
 * Sign-in, sign-out, password reset / invite acceptance and the signed-in user's own profile:
 * the /api/auth/* endpoints. Plus an admin-token op to set a password when an owner is locked out.
 */
import { z } from "zod";
import { APP_NAME } from "../../shared/app-info";
import { runAfterResponse } from "../app-context";
import { MAX_PASSWORD_LENGTH, validatePasswordPolicy } from "../security/passwords";
import {
  activateInvitedMember,
  findLoginMember,
  getTeamMemberByUserId,
  isValidEmail,
  parseSessionTokenFromHeaders,
  TeamMemberError,
  touchLastLogin,
  updateTeamMemberRecord,
} from "../services/auth-service";
import type { TeamMemberRecord } from "../services/auth-service";
import {
  durableRateLimit,
  markHasPassword,
  releaseDurableRateLimit,
  retryAfterText,
} from "../services/auth-store";
import { EmailNotConfiguredError, isEmailConfigured, sendEmail } from "../services/email-service";
import {
  accountMailRoute,
  canSendAccountEmail,
  confirmationMailRoute,
  sendAccountEmail,
} from "../services/account-mail";
import { getBusinessProfile, isValidTimezone } from "../settings-store";
import { stopPush } from "../notifications/push";
import { buildSessionPayload, emailLinkBase, INACTIVE_STATUSES, toSessionUser } from "./session";
import { accessItems, markAccessReview } from "./access-review";
import { hasRecentSignIn } from "./fresh-auth";
import { businessLinkParam, nonPrimaryBusinessId } from "../business-context";
import { BUSINESS_COOKIE } from "../business-id";
import type { PersonalProfile } from "../directory/service";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import { rateLimitIp } from "../client-ip";

const GENERIC_LOGIN_ERROR = "Invalid email/username or password";
const INVALID_LINK = "This link is invalid or has expired.";
const FIFTEEN_MIN = 15 * 60 * 1000;

/** Text field that may be absent; other JSON types are tolerated and treated as absent. */
const looseText = z
  .unknown()
  .optional()
  .transform((v) => (typeof v === "string" || typeof v === "number" ? String(v) : undefined));

const firstIdentifier = (...values: Array<string | undefined>) =>
  (values.find((v) => v !== undefined) ?? "").trim().toLowerCase().slice(0, 254);

/** Starts a session, then re-reads the member so the payload has the new status and lastLoginAt. */
async function signedInPayload(ctx: OpContext, member: TeamMemberRecord) {
  await ctx.startSession(member);
  const fresh = getTeamMemberByUserId(ctx.db, member.userSourceId)!;
  return {
    ...(await buildSessionPayload(ctx.services, fresh)),
    ok: true as const,
    user: toSessionUser(ctx.services, fresh),
  };
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/** GET /api/auth/session */
export const session = defineOp({
  access: "public",
  run: async (ctx) => {
    const payload = await buildSessionPayload(ctx.services, ctx.session?.member ?? null);
    if (!ctx.session) return payload;
    // The business opened last is where the next sign-in starts (#290).
    const profile = await ctx.services.identity
      .touchMembership(ctx.session.userSourceId, ctx.session.member.roleLabel)
      .catch(() => null);
    // A profile changed in another business (#729) shows here too.
    if (profile && applyPersonalProfile(ctx, ctx.session.member, profile)) {
      const fresh = getTeamMemberByUserId(ctx.db, ctx.session.userSourceId)!;
      return {
        ...(await buildSessionPayload(ctx.services, fresh)),
        businessId: await ctx.services.identity.businessId(),
      };
    }
    return { ...payload, businessId: await ctx.services.identity.businessId() };
  },
});

export const LoginInput = z.object({
  identifier: looseText,
  email: looseText,
  username: looseText,
  inviteToken: looseText,
  password: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v : "")),
});

/**
 * POST /api/auth/login { identifier, password }: signs in through Better Auth's email/password
 * sign-in (src/server/auth/better-auth.ts), which checks the password and, for members with
 * two-factor authentication, answers `twoFactorRequired` instead of starting a session. The second
 * step is Better Auth's /api/auth/two-factor/verify-totp (or verify-backup-code).
 */
const LOGIN_FAILURES_PER_IP = 30;
const LOGIN_FAILURES_PER_ACCOUNT = 10;

export const login = defineOp({
  access: "public",
  input: LoginInput,
  run: async (ctx, input) => {
    const { db, sqlite } = ctx;
    const identifier = firstIdentifier(input.identifier, input.email, input.username);
    const password = input.password;
    if (!identifier || !password)
      throw new OpError(400, "Email/username and password are required");

    // Kept in the database, so a restart of the Durable Object doesn't hand out fresh tries. Only
    // failed sign-ins count (#833): an office behind one IP signing in each morning, or a script,
    // never locks anyone out. 30 failures per IP and 10 per account in 15 minutes. The account is
    // the login being tried, whatever it's named by (an email, or a username any business can give
    // it), and its count is kept in the directory: trying it through several businesses or names
    // doesn't give more tries. A try is counted before the password is checked, so requests sent
    // together can't all get past the limit, and given back when the password was right.
    const identity = ctx.services.identity;
    const ipKey = `login-ip:${rateLimitIp(ctx.request.clientIp)}`;
    const byIp = durableRateLimit(sqlite, ipKey, LOGIN_FAILURES_PER_IP, FIFTEEN_MIN);
    if (!byIp.allowed)
      throw new OpError(429, `Too many sign-in attempts. ${retryAfterText(byIp.retryAfterMs)}`, {
        retryAfterSeconds: Math.ceil(byIp.retryAfterMs / 1000),
      });
    let member = findLoginMember(db, identifier);
    const loginId =
      member?.userSourceId ??
      (identifier.includes("@")
        ? ((await identity.findUserByEmail(identifier))?.userId ?? null)
        : null);
    const accountKey = loginId ? `login-user:${loginId}` : `login-id:${identifier.toLowerCase()}`;
    const byAccount = await identity.rateLimitTake(
      accountKey,
      LOGIN_FAILURES_PER_ACCOUNT,
      FIFTEEN_MIN,
    );
    /** The password was right: neither count keeps this try, and the account starts again. */
    const succeeded = async () => {
      releaseDurableRateLimit(sqlite, ipKey);
      await identity.resetRateLimit(accountKey);
    };
    /** A wrong email or password: the try stays counted against the IP and the account. */
    const failed = async () => new OpError(401, GENERIC_LOGIN_ERROR);
    if (!byAccount.allowed) {
      // Once per window, not once per refused try, so a stream of them can't flood the audit log.
      if (byAccount.firstRefused && member)
        ctx.services.recordEvent("auth.login.locked", "auth-api", {
          userSourceId: member.userSourceId,
        });
      throw new OpError(
        429,
        `Too many sign-in attempts. ${retryAfterText(byAccount.retryAfterMs)}`,
        { retryAfterSeconds: Math.ceil(byAccount.retryAfterMs / 1000) },
      );
    }

    // Reject oversized passwords before the account lookup so existing and unknown addresses take
    // the exact same path without hashing.
    if (password.length > MAX_PASSWORD_LENGTH) throw await failed();

    /** Signed in, for a business other than this one: the browser opens that one. */
    const openElsewhere = async (elsewhere: {
      cookies: string[];
      businessId: string | null;
      twoFactorRequired: boolean;
    }) => {
      await succeeded();
      for (const cookie of elsewhere.cookies) ctx.appendHeader("Set-Cookie", cookie);
      ctx.appendHeader(
        "Set-Cookie",
        `${BUSINESS_COOKIE}=${elsewhere.businessId}; Path=/; SameSite=Lax; Max-Age=31536000`,
      );
      return {
        ok: true as const,
        authenticated: false,
        twoFactorRequired: elsewhere.twoFactorRequired,
        /** Open this business: the person isn't a member of the one the request reached. */
        switchBusiness: elsewhere.businessId!,
      };
    };
    if (member && identifier.includes("@") && member.status !== "Invited") {
      // A sign-in email changed (and confirmed) since this business last saw them: take it first,
      // so the old address stops working here too. Only the email, and only for a member here:
      // nothing else of the person's own profile is copied before their password is checked.
      const loginEmail = await identity.loginEmailOf(member.userSourceId);
      if (
        loginEmail &&
        loginEmail.toLowerCase() !== member.email.toLowerCase() &&
        (await identity.membershipStatus(member.userSourceId)) === "active"
      ) {
        try {
          updateTeamMemberRecord(db, member.userSourceId, { email: loginEmail.toLowerCase() });
          member = findLoginMember(db, identifier);
        } catch (err) {
          if (!(err instanceof TeamMemberError)) throw err;
        }
      }
    }
    if (!member) {
      // Someone of another business on this install (#290): one login, so sign them in and open the
      // business they used last. Otherwise the slow hash runs anyway, so a missing account takes as
      // long as a wrong password.
      const elsewhere = identifier.includes("@")
        ? await identity.signInAnywhere(identifier, password, requestInfo(ctx))
        : (await identity.verifyPassword("__none__", password), null);
      if (elsewhere?.retryAfterSeconds) throw tooManySignIns(elsewhere.retryAfterSeconds);
      if (!elsewhere?.ok || !elsewhere.businessId) throw await failed();
      return openElsewhere(elsewhere);
    }
    // Invited with a login whose email isn't confirmed: signing in here doesn't join, as Accept
    // doesn't (#809). Opening an emailed invite link from this business (or the install) and
    // proving the password confirms the address for that sender (#954); a copied link never does.
    let unconfirmedInvite =
      member.status === "Invited" && !(await identity.isEmailVerified(member.userSourceId));
    let passwordChecked = false;
    if (unconfirmedInvite && input.inviteToken?.trim()) {
      if (!(await identity.verifyPassword(member.userSourceId, password))) throw await failed();
      passwordChecked = true;
      if (await identity.confirmEmailedInvite(member.userSourceId, input.inviteToken.trim()))
        unconfirmedInvite = false;
    }
    if (INACTIVE_STATUSES.has(member.status) || unconfirmedInvite) {
      if (!passwordChecked && !(await identity.verifyPassword(member.userSourceId, password)))
        throw await failed();
      await succeeded();
      // Left (or removed from) this business but still in another (#748): open that one.
      const loginEmail = await identity.loginEmailOf(member.userSourceId);
      const elsewhere = loginEmail
        ? await identity.signInAnywhere(
            loginEmail,
            password,
            requestInfo(ctx),
            await identity.businessId(),
          )
        : null;
      if (elsewhere?.ok && elsewhere.businessId) return openElsewhere(elsewhere);
      throw new OpError(
        403,
        unconfirmedInvite
          ? "First confirm your email address, then accept the invitation."
          : "This account is disabled. Ask an owner to reactivate it.",
      );
    }

    // Better Auth's email/password sign-in in the directory (two-factor included); its cookies are
    // passed on. No password on file fails like a wrong one.
    const result = await identity.signIn(member.userSourceId, password, requestInfo(ctx));
    if (result.retryAfterSeconds) throw tooManySignIns(result.retryAfterSeconds);
    if (!result.ok) throw await failed();
    for (const cookie of result.cookies) ctx.appendHeader("Set-Cookie", cookie);
    await succeeded();
    // With two-factor on, the password alone doesn't accept an invitation: the person joins, and
    // their profile is brought here, once the code is right too (completeInviteAfterTwoFactor).
    if (member.status === "Invited" && !result.twoFactorRequired) {
      activateInvitedMember(db, member.userSourceId);
      markHasPassword(sqlite, member.userSourceId);
      // Until now the member kept the name typed in the invite; once accepted, take their own (#753).
      const profile = await identity.profileOf(member.userSourceId);
      if (profile) applyPersonalProfile(ctx, member, profile);
      else {
        const own = await identity.nameOf(member.userSourceId);
        if (own) {
          try {
            updateTeamMemberRecord(db, member.userSourceId, own);
          } catch (err) {
            console.warn("Couldn't take the member's own name:", err);
          }
        }
      }
      ctx.services.recordEvent("auth.invite_accepted", "auth-api", {
        userSourceId: member.userSourceId,
      });
    }
    if (result.twoFactorRequired) {
      return {
        ok: true as const,
        authenticated: false,
        twoFactorRequired: true,
      };
    }
    touchLastLogin(db, member.userSourceId);
    ctx.services.recordEvent("auth.login", "auth-api", { userSourceId: member.userSourceId });
    const fresh = getTeamMemberByUserId(db, member.userSourceId)!;
    return {
      ...(await buildSessionPayload(ctx.services, fresh)),
      ok: true as const,
      user: toSessionUser(ctx.services, fresh),
    };
  },
});

/**
 * Better Auth's own sign-in limiter said no (#754): a 429 like ours, never "invalid password" (the
 * password may be right, e.g. one just set by a reset).
 */
function tooManySignIns(retryAfterSeconds: number): OpError {
  const when =
    retryAfterSeconds <= 60 ? "Try again in a moment." : retryAfterText(retryAfterSeconds * 1000);
  return new OpError(429, `Too many sign-in attempts. ${when}`, { retryAfterSeconds });
}

/** `/<businessId>` after /api/mcp for a business other than #1. */
function mcpSuffix(ctx: OpContext): string {
  const id = nonPrimaryBusinessId(ctx.sqlite);
  return id ? `/${id}` : "";
}

/**
 * Brings the person's profile (#729: name, email, phone, time zone, kept in the directory) to
 * their member record here. True when anything changed. An email another member here already
 * has is left as it is.
 */
export function applyPersonalProfile(
  ctx: OpContext,
  member: TeamMemberRecord,
  profile: PersonalProfile,
): boolean {
  const current = toSessionUser(ctx.services, member);
  const updates: Record<string, unknown> = {};
  if (profile.firstName !== member.firstName) updates.firstName = profile.firstName;
  if (profile.lastName !== member.lastName) updates.lastName = profile.lastName;
  if (profile.phone !== member.phone) updates.phone = profile.phone;
  if (profile.timezone && profile.timezone !== current.timezone)
    updates.timezone = profile.timezone;
  if (profile.language !== null && profile.language !== current.language)
    updates.language = profile.language;
  const email = profile.email.trim().toLowerCase();
  if (email && email !== member.email.toLowerCase()) updates.email = email;
  if (!Object.keys(updates).length) return false;
  try {
    updateTeamMemberRecord(ctx.db, member.userSourceId, updates);
  } catch (err) {
    if (!(err instanceof TeamMemberError) || !("email" in updates)) throw err;
    delete updates.email;
    if (!Object.keys(updates).length) return false;
    updateTeamMemberRecord(ctx.db, member.userSourceId, updates);
  }
  return true;
}

/**
 * This business takes the signed-in person's profile from the directory (after a My Account save,
 * src/routes/api/auth/profile.ts). Also where their member record isn't active (#753): it is their
 * own record, so the copy here never drifts. Not where they're only invited: until they accept,
 * the business keeps the name it typed, and learns nothing about the login (they take their own
 * on accepting).
 */
export const syncProfile = defineOp({
  access: "public",
  run: async (ctx) => {
    const who = await ctx.services.identity.whoIs({
      url: ctx.request.url,
      forwardedProto: ctx.request.forwardedProto,
      authorization: ctx.request.authorization,
      cookie: ctx.request.cookie,
    });
    if (!who) throw new OpError(401, "unauthorized");
    const member = getTeamMemberByUserId(ctx.db, who.userId);
    if (!member || member.status === "Invited") return { ok: true as const, changed: false };
    // The directory says whether they ever joined, not this business's copy of the status, which
    // anyone who can edit the team can set to Active on an invitation.
    const joined = await ctx.services.identity.membershipStatus(who.userId);
    if (joined !== "active" && joined !== "inactive") return { ok: true as const, changed: false };
    const profile = await ctx.services.identity.profileOf(who.userId);
    const changed = profile ? applyPersonalProfile(ctx, member, profile) : false;
    return { ok: true as const, changed };
  },
});

/** The request as the directory needs it for Better Auth calls. */
export function requestInfo(ctx: OpContext) {
  return {
    url: ctx.request.url,
    forwardedProto: ctx.request.forwardedProto,
    userAgent: ctx.request.userAgent,
    clientIp: ctx.request.clientIp,
    cookie: ctx.request.cookie,
    authorization: ctx.request.authorization,
  };
}

const STOP_PUSH_TIMEOUT_MS = 3_000;

/**
 * Stops push notifications in every business the person belongs to, as their sign-in is shared by
 * them: one browser's (`endpoint`, on sign-out), or all of theirs (their password changed). A
 * business that can't be reached or hangs never fails the sign-out or the password change.
 */
async function stopPushEverywhere(
  ctx: OpContext,
  userSourceId: string,
  endpoint: string | null = null,
): Promise<void> {
  stopPush(ctx.db, userSourceId, endpoint);
  const { identity } = ctx.services;
  try {
    const others = await identity.otherBusinessesOf(userSourceId);
    if (!others.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out after ${STOP_PUSH_TIMEOUT_MS}ms`)),
        STOP_PUSH_TIMEOUT_MS,
      );
    });
    const stopped = await Promise.race([
      Promise.allSettled(
        others.map(async (businessId) => {
          const business = await identity.directory.resolveBusiness(businessId);
          if (business) await ctx.services.stopPushIn?.(business.doName, userSourceId, endpoint);
        }),
      ),
      deadline,
    ]).finally(() => clearTimeout(timer));
    for (const result of stopped) if (result.status === "rejected") throw result.reason;
  } catch (err) {
    console.warn(
      `[${APP_NAME}] Couldn't stop push notifications in another business:`,
      err instanceof Error ? err.message : err,
    );
  }
}

export const LogoutInput = z.object({
  pushEndpoint: z.string().trim().max(2048).nullable().optional(),
});

/** POST /api/auth/logout: revokes the session server-side, clears this browser's push subscription, and clears the cookie. */
export const logout = defineOp({
  access: "public",
  input: LogoutInput,
  run: async (ctx, input) => {
    const pushEndpoint = input.pushEndpoint?.trim() || null;
    const userId = pushEndpoint
      ? (ctx.session?.userSourceId ??
        ctx.principalUserId ??
        (
          await ctx.services.identity.whoIs({
            url: ctx.request.url,
            forwardedProto: ctx.request.forwardedProto,
            authorization: ctx.request.authorization,
            cookie: ctx.request.cookie,
          })
        )?.userId ??
        null)
      : null;
    // Revoke whatever token was sent, even when its member has since been disabled, before waiting
    // on other businesses to drop push notifications.
    const raw = parseSessionTokenFromHeaders({
      authorization: ctx.request.authorization ?? undefined,
      cookie: ctx.request.cookie ?? undefined,
    });
    if (raw) await ctx.services.identity.logout(raw);
    ctx.clearSessionCookie();
    if (userId && pushEndpoint) await stopPushEverywhere(ctx, userId, pushEndpoint);
    return { ok: true as const, authenticated: false };
  },
});

// ---------------------------------------------------------------------------
// Password reset (forgot password) and invite acceptance
// ---------------------------------------------------------------------------

export const ForgotPasswordInput = z.object({
  email: looseText,
  identifier: looseText,
  username: looseText,
});

export const FORGOT_PASSWORD_ANSWER =
  "If an account exists for that address, a reset link has been emailed.";

/**
 * POST /api/auth/forgot-password (and its alias /api/auth/magic-link). Never reveals whether an
 * account exists. The link goes out only through mail allowed to carry it
 * (src/server/services/account-mail.ts). `relayTo` (never sent to the browser): ask that business,
 * which the person owns, to send it (src/routes/api/auth/forgot-password.ts).
 */
export const forgotPassword = defineOp({
  access: "public",
  input: ForgotPasswordInput,
  run: async (
    ctx,
    input,
  ): Promise<{ ok: true; message: string; relayTo?: { businessId: string; email: string } }> => {
    const { db, sqlite } = ctx;
    const identifier = firstIdentifier(input.email, input.identifier, input.username);
    const generic = { ok: true as const, message: FORGOT_PASSWORD_ANSWER };
    if (!identifier) throw new OpError(400, "Email is required");

    if (
      !durableRateLimit(sqlite, `forgot-ip:${rateLimitIp(ctx.request.clientIp)}`, 5, FIFTEEN_MIN)
        .allowed ||
      !durableRateLimit(sqlite, `forgot-id:${identifier.toLowerCase()}`, 3, 60 * 60 * 1000).allowed
    ) {
      return generic;
    }

    // Install-wide configuration problems are reported the same way for every address, so they
    // reveal nothing about which accounts exist.
    if (!canSendAccountEmail(ctx)) throw new EmailNotConfiguredError(db);
    const base = emailLinkBase(ctx.env, ctx.request, false);
    if (!base) {
      console.warn(
        `[${APP_NAME}] Password reset requested but APP_URL is not set, so no link can be emailed.`,
      );
      throw new OpError(
        503,
        "Password reset links are not available: APP_URL is not set on the server.",
      );
    }

    const member = findLoginMember(db, identifier);
    if (!member || INACTIVE_STATUSES.has(member.status) || !member.email) return generic;

    // Always to the address the person signs in with, never one a business set for them.
    const loginEmail = await ctx.services.identity.loginEmailOf(member.userSourceId);
    if (loginEmail?.endsWith("@users.invalid")) return generic;
    const toEmail = loginEmail ?? member.email;
    // A login shared with other businesses: only mail this business can't read carries the link.
    const route = await accountMailRoute(ctx, member.userSourceId);
    if (route.via === "none") return generic;
    if (route.via === "relay")
      return loginEmail
        ? { ...generic, relayTo: { businessId: route.businessId, email: loginEmail } }
        : generic;
    // Per address, install-wide: whatever business or identifier (email, username, any case) asks,
    // one inbox gets at most 3 reset emails an hour.
    if (
      !(await ctx.services.identity.rateLimit(
        `forgot-address:${toEmail.toLowerCase()}`,
        3,
        60 * 60 * 1000,
      ))
    )
      return generic;
    const { token } = await ctx.services.identity.createUserToken(
      member.userSourceId,
      "reset",
      route.sentBy,
    );
    const url = `${base}/login?reset=${encodeURIComponent(token)}${businessLinkParam(sqlite)}`;
    const businessName = getBusinessProfile(db).name;
    // Sent after the response, so a request for a real account answers as fast as one for an
    // unknown address (no timing difference to probe for accounts).
    const body = `Hi ${member.firstName || "there"},\n\nSomeone asked to reset the password for your ${APP_NAME} account${
      businessName ? ` at ${businessName}` : ""
    }. Use this link to choose a new password:\n\n${url}\n\nThe link works once and expires in 30 minutes. If you didn't ask for this, you can ignore this email.\n\n${APP_NAME}`;
    runAfterResponse(ctx.services, "Password reset email", () =>
      sendAccountEmail(ctx, route, {
        entityType: "auth_password_reset",
        entitySourceId: member.userSourceId,
        toEmail,
        subject: `Reset your ${APP_NAME} password`,
        body,
        attachPdf: false,
      }),
    );
    ctx.services.recordEvent("auth.password_reset_requested", "auth-api", {
      userSourceId: member.userSourceId,
    });
    return generic;
  },
});

export const CheckResetTokenInput = z.object({ token: z.string().max(512).default("") });

/**
 * GET /api/auth/reset-password?token=: is this reset/invite link still valid, and for whom?
 * For invite tokens, returns the same neutral shape (`purpose: "invite"`) whether or not the
 * address already has a Freshbos login (#954), and never reveals membership in another business.
 */
export const checkResetToken = defineOp({
  access: "public",
  input: CheckResetTokenInput,
  run: async (ctx, { token }) => {
    const found = await ctx.services.identity.peekUserToken(token);
    if (!found) throw new OpError(400, INVALID_LINK, { valid: false });
    const wrongBusiness =
      found.purpose === "invite" &&
      Boolean(found.businessId) &&
      found.businessId !== (await ctx.services.identity.businessId());
    const member = wrongBusiness ? null : getTeamMemberByUserId(ctx.db, found.userSourceId);
    if (found.purpose === "invite" && member && member.status !== "Invited")
      throw new OpError(400, INVALID_LINK, { valid: false });
    return {
      ok: true as const,
      valid: true,
      purpose: found.purpose,
      email: member?.email ?? "",
      firstName: member?.firstName ?? "",
      /** The business the link is for (#749): the invite page names it. */
      business: member ? getBusinessProfile(ctx.db).name : "",
    };
  },
});

export const ResetPasswordInput = z.object({
  token: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v.trim() : "")),
  password: z.unknown().optional(),
  newPassword: z.unknown().optional(),
});

/** POST /api/auth/reset-password (and its alias /api/auth/verify-token): set a password from a reset or invite link. */
export const resetPassword = defineOp({
  access: "public",
  input: ResetPasswordInput,
  run: async (ctx, input) => {
    const { db, sqlite } = ctx;
    const identity = ctx.services.identity;
    const limit = durableRateLimit(
      sqlite,
      `reset-ip:${rateLimitIp(ctx.request.clientIp)}`,
      20,
      FIFTEEN_MIN,
    );
    if (!limit.allowed)
      throw new OpError(429, `Too many attempts. ${retryAfterText(limit.retryAfterMs)}`);
    const policy = validatePasswordPolicy(input.password ?? input.newPassword);
    if (!input.token) throw new OpError(400, "Token is required");
    if (!policy.ok) throw new OpError(400, policy.error);
    const peeked = await identity.peekUserToken(input.token);
    if (!peeked) throw new OpError(400, INVALID_LINK);
    // Checked before the link is used up (#749): a request that reached a business the person
    // isn't in (a link without its `&business=`) leaves the link working. Checked before the
    // existing-login refusal so cross-business requests answer the same for new and existing logins.
    const wrongBusiness =
      peeked.purpose === "invite" &&
      Boolean(peeked.businessId) &&
      peeked.businessId !== (await identity.businessId());
    const found = wrongBusiness ? null : getTeamMemberByUserId(db, peeked.userSourceId);
    if (!found)
      throw new OpError(
        404,
        "This link is for another business. Open it again from the email, without changing it.",
      );
    // An invite link never sets or overwrites the password of a login that already has one (#954).
    if (
      peeked.purpose === "invite" &&
      ((await identity.hasCredential(peeked.userSourceId)) ||
        (await identity.hasEstablishedLogin(peeked.userSourceId)))
    )
      throw new OpError(400, INVALID_LINK);
    if (INACTIVE_STATUSES.has(found.status)) throw new OpError(403, "This account is disabled.");
    const consumed = await identity.consumeUserToken(input.token);
    if (!consumed || consumed.userSourceId !== found.userSourceId)
      throw new OpError(400, INVALID_LINK);
    const member = found;
    // Only an invite link (for a new login) joins the business. A reset link opened where the
    // person is only invited sets the password and nothing else: they accept the invitation
    // themselves, signed in.
    const viaInvite = consumed.purpose === "invite";
    // A reset link for a new login this business alone knows (invited here, nowhere else) works
    // as the invite link would: the business already controls that login.
    const invitedHere = !viaInvite && member.status === "Invited";
    const joining =
      viaInvite || (invitedHere && (await identity.accountMailFacts(member.userSourceId)).onlyHere);
    await identity.setPassword(member.userSourceId, policy.password, {
      revokeSessions: true,
      join: joining,
    });
    markHasPassword(sqlite, member.userSourceId);
    await stopPushEverywhere(ctx, member.userSourceId);
    if (viaInvite) activateInvitedMember(db, member.userSourceId);
    else await afterPasswordChange(ctx, member, "reset");
    // With two-factor authentication on, a reset link alone doesn't sign in: the member signs in
    // with the new password and their second factor. Nor does one for a business they're only
    // invited to.
    const payload =
      (await identity.hasTwoFactor(member.userSourceId)) || (invitedHere && !joining)
        ? { ...(await buildSessionPayload(ctx.services, null)), ok: true as const }
        : await signedInPayload(ctx, member);
    ctx.services.recordEvent(
      consumed.purpose === "invite" ? "auth.invite_accepted" : "auth.password_reset",
      "auth-api",
      {
        userSourceId: member.userSourceId,
      },
    );
    return payload;
  },
});

/**
 * A reset or change signs out every other session, but API tokens and connected apps keep working,
 * in every business the person belongs to. When they have any, the app asks them once whether to
 * revoke them all (src/server/ops/access-review.ts), and the "password changed" email lists them,
 * in case the change wasn't theirs.
 */
async function afterPasswordChange(
  ctx: OpContext,
  member: TeamMemberRecord,
  how: "reset" | "changed" | "admin",
): Promise<void> {
  const { tokens, apps, oidcLinks } = await accessItems(ctx, member.userSourceId);
  if (tokens.length || apps.length || oidcLinks.length)
    await markAccessReview(ctx, member.userSourceId);
  const loginEmail = await ctx.services.identity.loginEmailOf(member.userSourceId);
  const toEmail = loginEmail ?? member.email;
  if (!toEmail || toEmail.endsWith("@users.invalid")) return;
  const route = await accountMailRoute(ctx, member.userSourceId);
  if (route.via !== "business" && route.via !== "install") return;
  const base = emailLinkBase(ctx.env, ctx.request, false);
  const where = (name: string) => (name ? ` in ${name}` : "");
  const access = [
    ...tokens.map(
      (t) => `- API token "${t.name}" (${t.tokenPrefix}…)${where(t.businessName ?? "")}`,
    ),
    ...apps.map(
      (a) =>
        `- Connected app "${a.clientName}"${a.redirectHost ? ` (${a.redirectHost})` : ""}${where(a.businessNames.join(", "))}`,
    ),
    ...oidcLinks.map((l) => `- Single Sign-On "${l.providerName || l.issuer}" (${l.issuer})`),
  ];
  const what =
    how === "reset"
      ? "was just reset, and every signed-in browser was signed out"
      : how === "admin"
        ? "was just reset by an administrator, and every signed-in browser was signed out"
        : "was just changed, and every other signed-in browser was signed out";
  const ifNotYou =
    how === "reset"
      ? "If you didn't reset your password"
      : how === "admin"
        ? "If you didn't ask for this"
        : "If you didn't change your password";
  const body = `Hi ${member.firstName || "there"},\n\nThe password for your ${APP_NAME} account ${what}.\n\n${
    access.length
      ? `These still have access to your account:\n\n${access.join("\n")}\n\n${ifNotYou}, or you don't recognise one of them, revoke them under AI Assistants${base ? ` (${base}/settings/mcp)` : ""}.`
      : "No API tokens or connected apps have access to your account."
  }\n\n${ifNotYou}, reset it again now and tell the account owner.\n\n${APP_NAME}`;
  runAfterResponse(ctx.services, "Password changed email", () =>
    sendAccountEmail(ctx, route, {
      entityType: "auth_password_changed",
      entitySourceId: member.userSourceId,
      toEmail,
      subject: `Your ${APP_NAME} password was changed`,
      body,
      attachPdf: false,
    }),
  );
}

// ---------------------------------------------------------------------------
// Signed-in user: change password, edit own profile
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Verifying the sign-in email (joining another business needs it)
// ---------------------------------------------------------------------------

/** POST /api/auth/verify-email/send: emails a link to the signed-in person's sign-in address. */
/** Shown when the sign-in email needs confirming but this install has no email provider set up. */
export const CANT_CONFIRM_EMAIL =
  "This install can't send email yet, so your address can't be confirmed — ask the owner to set up email.";

/**
 * Emails a link that confirms someone's sign-in email (from this business's email settings).
 * Without an email provider there's no way to prove the address: refuse with
 * {code: "email_not_configured"} rather than skip the check.
 */
export async function sendSignInEmailConfirmation(
  ctx: OpContext,
  userId: string,
  firstName: string,
): Promise<{ sentTo: string }> {
  const route = confirmationMailRoute(ctx, await ctx.services.identity.businessId());
  if (!route || (route.via !== "business" && route.via !== "install"))
    throw new OpError(503, CANT_CONFIRM_EMAIL, { code: "email_not_configured" });
  if (!durableRateLimit(ctx.sqlite, `verify-email:${userId}`, 5, 60 * 60 * 1000).allowed)
    throw new OpError(429, "Too many verification emails. Try again later.");
  const base = emailLinkBase(ctx.env, ctx.request, true);
  // The link confirms the address for whoever's mail carries it (this business, or the install).
  const started = await ctx.services.identity.startEmailVerification(userId, route.sentBy);
  if (!base || !started) throw new OpError(400, "There's no sign-in email to confirm.");
  await sendAccountEmail(ctx, route, {
    entityType: "auth_email_verification",
    entitySourceId: userId,
    toEmail: started.email,
    subject: `Confirm your ${APP_NAME} email address`,
    // Their own name (My Account): an inviting business may have typed another.
    body: `Hi ${(await ctx.services.identity.nameOf(userId))?.firstName || firstName || "there"},\n\nConfirm that you sign in to ${APP_NAME} with this address:\n\n${base}/account?verify=${encodeURIComponent(started.token)}\n\nThe link works once and expires in an hour. If you didn't ask for this, you can ignore this email.\n\n${APP_NAME}`,
    attachPdf: false,
  });
  return { sentTo: maskEmail(started.email) };
}

export const sendEmailVerification = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = ctx.session!;
    if (await ctx.services.identity.isEmailVerified(auth.userSourceId))
      return { ok: true as const, verified: true };
    const { sentTo } = await sendSignInEmailConfirmation(
      ctx,
      auth.userSourceId,
      auth.member.firstName,
    );
    return { ok: true as const, verified: false, sentTo };
  },
});

export const ConfirmEmailInput = z.object({ token: z.string().trim().min(1).max(200) });

/** POST /api/auth/verify-email { token }: the link from that email. */
export const confirmEmailVerification = defineOp({
  access: "public",
  input: ConfirmEmailInput,
  run: async (ctx, { token }) => {
    const done = await ctx.services.identity.confirmEmailVerification(token);
    if (done) {
      ctx.services.recordEvent("auth.email_verified", "auth-api", { userSourceId: done.userId });
      return { ok: true as const, verified: true, emailChanged: false };
    }
    // A new sign-in email's link (My Account): the change happens now.
    const changed = await ctx.services.identity.confirmEmailChange(token);
    if (!changed) throw new OpError(400, INVALID_LINK);
    const member = getTeamMemberByUserId(ctx.db, changed.userId);
    const profile = member ? await ctx.services.identity.profileOf(changed.userId) : null;
    if (member && profile) applyPersonalProfile(ctx, member, profile);
    notifyEmailChanged(
      ctx,
      {
        userSourceId: changed.userId,
        firstName: member?.firstName ?? "",
        oldEmail: changed.oldEmail,
      },
      changed.newEmail,
      "changed",
    );
    ctx.services.recordEvent("auth.email_changed", "auth-api", { userSourceId: changed.userId });
    return { ok: true as const, verified: true, emailChanged: true, email: changed.newEmail };
  },
});

export const ChangePasswordInput = z.object({
  currentPassword: z.unknown().optional(),
  newPassword: z.unknown().optional(),
  password: z.unknown().optional(),
});

/** POST /api/auth/change-password { currentPassword, newPassword }. Signs out the user's other sessions. */
export const changePassword = defineOp({
  access: "session",
  input: ChangePasswordInput,
  run: async (ctx, input) => {
    const auth = ctx.session!;
    if (auth.apiTokenId || auth.oauthGrantId)
      throw new OpError(403, "Passwords can only be changed from a signed-in browser session");
    const { sqlite } = ctx;
    const identity = ctx.services.identity;
    if (!durableRateLimit(sqlite, `change-pw:${auth.userSourceId}`, 10, FIFTEEN_MIN).allowed)
      throw new OpError(429, "Too many attempts. Try again later.");
    const current = typeof input.currentPassword === "string" ? input.currentPassword : "";
    const hasPassword = await identity.hasCredential(auth.userSourceId);
    if (hasPassword) {
      if (!(await identity.verifyPassword(auth.userSourceId, current))) {
        throw new OpError(400, "Current password is incorrect");
      }
    } else if (!hasRecentSignIn(auth)) {
      throw new OpError(
        403,
        "Sign in again with SSO (within the last 10 minutes) or use Forgot password on the sign-in page to set your first password.",
        { reauth: "recentSignIn" },
      );
    }
    const policy = validatePasswordPolicy(input.newPassword ?? input.password);
    if (!policy.ok) throw new OpError(400, policy.error);
    await identity.setPassword(auth.userSourceId, policy.password, {
      revokeSessions: true,
      keepToken: auth.token,
    });
    markHasPassword(sqlite, auth.userSourceId);
    await stopPushEverywhere(ctx, auth.userSourceId);
    await afterPasswordChange(ctx, auth.member, "changed");
    ctx.services.recordEvent("auth.change_password", "auth-api", {
      userSourceId: auth.userSourceId,
    });
    return { ok: true as const };
  },
});

/** j***@example.com: enough for the owner of the old address to recognise it, not the whole address. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

/** Emails the previous sign-in address when it changes, so a takeover doesn't go unnoticed. */
/**
 * Tells the previous sign-in address about a change: when it's asked for (`requested`, the new
 * address must still open its link) and when it's done.
 */
function notifyEmailChanged(
  ctx: OpContext,
  who: { userSourceId: string; firstName: string; oldEmail: string },
  newEmail: string,
  stage: "requested" | "changed",
): void {
  const toEmail = who.oldEmail;
  if (!toEmail || toEmail.endsWith("@users.invalid") || !isEmailConfigured(ctx.db)) return;
  const masked = maskEmail(newEmail);
  const what =
    stage === "requested"
      ? `Someone signed in to your ${APP_NAME} account asked to change its sign-in email to ${masked}. It changes only when the link sent to that address is opened; until then you keep signing in with this one.`
      : `The sign-in email for your ${APP_NAME} account was changed to ${masked}. You'll no longer get account emails at this address.`;
  const body = `Hi ${who.firstName || "there"},\n\n${what}\n\nIf you didn't make this change, change your password right away and tell the account owner.\n\n${APP_NAME}`;
  runAfterResponse(ctx.services, "Email changed notice", () =>
    sendEmail(ctx.db, {
      entityType: "auth_email_changed",
      entitySourceId: who.userSourceId,
      toEmail,
      subject:
        stage === "requested"
          ? `Change of your ${APP_NAME} sign-in email requested`
          : `Your ${APP_NAME} sign-in email was changed`,
      body,
      attachPdf: false,
    }),
  );
}

/**
 * Starts a sign-in email change (My Account): emails a link to the new address, and tells the old
 * one. Nothing changes until the link is opened (confirmEmailVerification).
 */
async function startEmailChange(ctx: OpContext, me: TeamMemberRecord, newEmail: string) {
  if (!isValidEmail(newEmail)) throw new OpError(400, "A valid email address is required");
  if (!canSendAccountEmail(ctx))
    throw new OpError(
      503,
      "This install can't send email yet, so a new sign-in email can't be confirmed. Ask the owner to set up email.",
      { code: "email_not_configured" },
    );
  if (!durableRateLimit(ctx.sqlite, `email-change:${me.userSourceId}`, 5, 60 * 60 * 1000).allowed)
    throw new OpError(429, "Too many email changes. Try again later.");
  // The link changes the sign-in for every business: it goes only through mail allowed to carry it.
  const route = await accountMailRoute(ctx, me.userSourceId);
  if (route.via === "relay") {
    const owned = (await ctx.services.identity.listBusinessesOf(me.userSourceId)).find(
      (b) => b.businessId === route.businessId,
    );
    throw new OpError(
      409,
      `Change your sign-in email from ${owned?.name || "a business you own"}: it's the one whose email sends the confirmation.`,
      { code: "change_email_elsewhere", businessId: route.businessId },
    );
  }
  if (route.via === "none")
    throw new OpError(
      409,
      "Your sign-in email is used by several businesses, so it can only be changed once this install has its own email set up. Ask whoever runs it.",
      { code: "install_email_needed" },
    );
  const base = emailLinkBase(ctx.env, ctx.request, true);
  const started = await ctx.services.identity.startEmailChange(
    me.userSourceId,
    newEmail,
    route.sentBy,
  );
  if (!base) throw new OpError(503, "APP_URL is not set, so no confirmation link can be emailed.");
  // The address is already someone's sign-in: nothing changes and no link is sent, but the answer
  // is the same as for a free address, so this can't tell whether an address has a login.
  if (!started) return newEmail;
  await sendAccountEmail(ctx, route, {
    entityType: "auth_email_change",
    entitySourceId: me.userSourceId,
    toEmail: started.newEmail,
    subject: `Confirm your new ${APP_NAME} sign-in email`,
    body: `Hi ${me.firstName || "there"},\n\nTo sign in to ${APP_NAME} with this address from now on, open this link:\n\n${base}/account?verify=${encodeURIComponent(started.token)}\n\nThe link works once and expires in an hour. Until then you keep signing in with your current email. If you didn't ask for this, you can ignore this email.\n\n${APP_NAME}`,
    attachPdf: false,
  });
  notifyEmailChanged(
    ctx,
    { userSourceId: me.userSourceId, firstName: me.firstName, oldEmail: started.oldEmail },
    started.newEmail,
    "requested",
  );
  return started.newEmail;
}

const optText = (max: number) => z.string().trim().max(max).nullable().optional();

/** Fields a signed-in user may change on their own profile. Unknown keys are dropped. */
export const ProfileUpdateInput = z.object({
  firstName: optText(100),
  lastName: optText(100),
  phone: optText(40),
  timezone: optText(64),
  language: optText(35),
  username: optText(60),
  jobTitle: optText(100),
  email: optText(254),
  currentPassword: z.string().max(1024).nullable().optional(),
  newPassword: z.string().max(1024).nullable().optional(),
  password: z.string().max(1024).nullable().optional(),
});

const PROFILE_FIELDS = [
  "firstName",
  "lastName",
  "phone",
  "timezone",
  "language",
  "username",
  "jobTitle",
] as const;

/** POST/PUT /api/auth/profile. Changing the email or password needs the current password. */
export const updateProfile = defineOp({
  access: "session",
  input: ProfileUpdateInput,
  run: async (ctx, body) => {
    const auth = ctx.session!;
    const { db, sqlite } = ctx;
    const me = auth.member;
    const updates: Record<string, unknown> = {};
    for (const key of PROFILE_FIELDS) if (body[key] !== undefined) updates[key] = body[key];
    if (
      typeof updates.timezone === "string" &&
      updates.timezone &&
      !isValidTimezone(updates.timezone)
    ) {
      throw new OpError(400, "Unknown timezone");
    }

    const wantsEmailChange =
      Boolean(body.email?.trim()) && body.email!.trim().toLowerCase() !== me.email.toLowerCase();
    const newPassword = body.newPassword ?? body.password;
    const wantsPasswordChange = typeof newPassword === "string" && newPassword.length > 0;

    if (wantsEmailChange || wantsPasswordChange) {
      if (auth.apiTokenId || auth.oauthGrantId)
        throw new OpError(
          403,
          "Your email and password can only be changed from a signed-in browser session",
        );
      if (!durableRateLimit(sqlite, `change-pw:${auth.userSourceId}`, 10, FIFTEEN_MIN).allowed)
        throw new OpError(429, "Too many attempts. Try again later.");
      if (
        !(await ctx.services.identity.verifyPassword(auth.userSourceId, body.currentPassword ?? ""))
      ) {
        throw new OpError(400, "Enter your current password to change your email or password");
      }
    }
    // Check the new password before saving anything, so a rejected password doesn't half-apply the update.
    const policy = wantsPasswordChange ? validatePasswordPolicy(newPassword) : null;
    if (policy && !policy.ok) throw new OpError(400, policy.error);

    // The email is the sign-in for every business on the install: nobody else may have it.
    const newEmail = wantsEmailChange ? body.email!.trim().toLowerCase() : null;
    if (newEmail) {
      if (!isValidEmail(newEmail)) throw new OpError(400, "A valid email address is required");
      if (!canSendAccountEmail(ctx))
        throw new OpError(
          503,
          "This install can't send email yet, so a new sign-in email can't be confirmed. Ask the owner to set up email.",
          { code: "email_not_configured" },
        );
    }
    let updated: TeamMemberRecord;
    try {
      updated = updateTeamMemberRecord(db, auth.userSourceId, updates);
    } catch (err) {
      // Validation (email taken) shows its message; anything else is logged and hidden.
      if (err instanceof TeamMemberError) throw new OpError(400, err.message);
      throw err;
    }
    if (policy?.ok) {
      await ctx.services.identity.setPassword(auth.userSourceId, policy.password, {
        revokeSessions: true,
        keepToken: auth.token,
      });
      markHasPassword(sqlite, auth.userSourceId);
      await stopPushEverywhere(ctx, auth.userSourceId);
      await afterPasswordChange(ctx, updated, "changed");
    }
    // The new address takes effect only once its emailed link is opened (after any password change,
    // which cancels earlier pending email-change links).
    const pendingEmail = newEmail ? await startEmailChange(ctx, me, newEmail) : null;
    // One profile across the person's businesses (#729): kept in the directory, and the route
    // brings it to their other businesses (syncProfile).
    const saved = await ctx.services.identity.updateProfile(auth.userSourceId, {
      firstName: updated.firstName,
      lastName: updated.lastName,
      email: updated.email,
      phone: updated.phone,
      timezone: toSessionUser(ctx.services, updated).timezone ?? "",
      // The language is the person's too; their job title stays a role in each business.
      language: toSessionUser(ctx.services, updated).language ?? "",
    });
    if (!saved.ok) console.warn("Profile not saved for the other businesses:", saved.error);
    ctx.services.recordEvent("auth.profile.update", "auth-api", {
      userSourceId: auth.userSourceId,
      fields: Object.keys(updates),
    });
    const user = toSessionUser(ctx.services, updated);
    return {
      ok: true as const,
      user,
      data: user,
      /** A new sign-in email waiting for its emailed link (until then the old one stays). */
      pendingEmail,
      otherBusinesses: await ctx.services.identity.otherBusinessesOf(auth.userSourceId),
    };
  },
});

// ---------------------------------------------------------------------------
// Admin: set a password with the ADMIN_SEED_TOKEN (locked-out owner, no email configured)
// ---------------------------------------------------------------------------

export const AdminSetPasswordInput = z.object({
  identifier: z.string().trim().toLowerCase().min(1).max(254),
  password: z.string().max(1024),
});

/**
 * POST /api/admin/set-password { identifier, password } with `Authorization: Bearer <ADMIN_SEED_TOKEN>`.
 * Sets the password, activates an invited member and signs the user out everywhere.
 * `pnpm run auth:set-password` (src/scripts/set-password.ts) calls this endpoint.
 */
export const adminSetPassword = defineOp({
  access: "admin",
  input: AdminSetPasswordInput,
  run: async (ctx, input) => {
    const member = findLoginMember(ctx.db, input.identifier);
    if (!member) throw new OpError(404, `No user found for "${input.identifier}".`);
    // The business's copy pairs this id with an address; the login the id names must sign in with
    // that same address, or the operator would set someone else's password (a restored team list
    // can pair any id with any address).
    const loginEmail = await ctx.services.identity.loginEmailOf(member.userSourceId);
    if (loginEmail && loginEmail.toLowerCase() !== member.email.toLowerCase())
      throw new OpError(
        409,
        `"${input.identifier}" is ${member.email} in this business, but that login signs in as ${loginEmail}. Nothing was changed.`,
      );
    const policy = validatePasswordPolicy(input.password);
    if (!policy.ok) throw new OpError(400, policy.error);
    const hadPassword = await ctx.services.identity.hasCredential(member.userSourceId);
    // The install's operator (ADMIN_SEED_TOKEN) may also make an invited member a member.
    await ctx.services.identity.setPassword(member.userSourceId, policy.password, {
      revokeSessions: true,
      join: member.status === "Invited",
    });
    markHasPassword(ctx.sqlite, member.userSourceId);
    await stopPushEverywhere(ctx, member.userSourceId);
    if (member.status === "Invited") activateInvitedMember(ctx.db, member.userSourceId);
    if (hadPassword || member.status !== "Invited") {
      await afterPasswordChange(ctx, member, "admin");
    }
    ctx.services.recordEvent("auth.admin_set_password", "admin-api", {
      userSourceId: member.userSourceId,
    });
    return {
      ok: true as const,
      email: (await ctx.services.identity.loginEmailOf(member.userSourceId)) ?? member.email,
      status: getTeamMemberByUserId(ctx.db, member.userSourceId)?.status ?? member.status,
    };
  },
});

// ---------------------------------------------------------------------------
// Personal access tokens (API / MCP bearer tokens)
// ---------------------------------------------------------------------------

/** GET /api/auth/tokens: lists the signed-in user's active personal access tokens (never raw secrets). */
export const listTokens = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = ctx.session!;
    return {
      data: await ctx.services.identity.listApiTokens(auth.userSourceId),
      // The MCP server's address for AI Assistants: APP_URL when set, so the page shows the
      // install's real address even when it's opened through another one (a tunnel, localhost).
      // Another business has its own MCP endpoint (#290).
      mcpUrl: ctx.env.appUrl
        ? `${ctx.env.appUrl.replace(/\/$/, "")}/api/mcp${mcpSuffix(ctx)}`
        : null,
      mcpPath: `/api/mcp${mcpSuffix(ctx)}`,
    };
  },
});

export const CreateApiTokenInput = z.object({
  name: z.string().trim().min(1, "Token name is required").max(100),
  readOnly: z.boolean().optional(),
  expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
});

/** POST /api/auth/tokens: mints a new personal access token for the signed-in user (secret shown once). */
export const createToken = defineOp({
  access: "session",
  input: CreateApiTokenInput,
  run: async (ctx, input) => {
    const auth = ctx.session!;
    if (auth.apiTokenId)
      throw new OpError(403, "Personal access tokens can only be created from a signed-in session");
    const created = await ctx.services.identity.createApiToken(auth.userSourceId, {
      name: input.name,
      readOnly: input.readOnly ?? false,
      expiresInDays: input.expiresInDays ?? null,
    });
    ctx.setStatus(201);
    ctx.services.recordEvent("auth.token.create", "auth-api", {
      userSourceId: auth.userSourceId,
      tokenId: created.record.id,
      readOnly: created.record.readOnly,
    });
    return { ok: true as const, token: created.token, data: created.record };
  },
});

export const RevokeApiTokenInput = z.object({
  id: z.string().trim().min(1).max(100),
});

/** DELETE /api/auth/tokens/:tokenId: revokes one of the signed-in user's personal access tokens. */
export const revokeToken = defineOp({
  access: "session",
  input: RevokeApiTokenInput,
  run: async (ctx, { id }) => {
    const auth = ctx.session!;
    if (auth.apiTokenId)
      throw new OpError(403, "Personal access tokens can only be revoked from a signed-in session");
    const revoked = await ctx.services.identity.revokeApiToken(auth.userSourceId, id);
    if (!revoked) throw new OpError(404, "Token not found");
    ctx.services.recordEvent("auth.token.revoke", "auth-api", {
      userSourceId: auth.userSourceId,
      tokenId: id,
    });
    return { ok: true as const };
  },
});
