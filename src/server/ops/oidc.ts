/**
 * OIDC Single Sign-On ops (#1114):
 * - Owner-only configuration (`settings.oidc.get`, `settings.oidc.save` with fresh auth, `settings.oidc.test`)
 * - Public login status & Authorization Code + PKCE flow (`auth.oidc.status`, `auth.oidc.start`, `auth.oidc.finalize`)
 * - Per-user My Account linking/unlinking (`auth.oidc.linkStatus`, `auth.oidc.unlink`, `auth.oidc.recordLinked`)
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { memberships, users } from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { defaultClientAccess } from "../../shared/client-access";
import { runAfterResponse } from "../app-context";
import { isOidcDefaultRole } from "../auth/oidc";
import { originOf } from "../auth/mcp-http";
import { nonPrimaryBusinessId } from "../business-context";
import { rateLimitIp } from "../client-ip";
import { accountMailRoute, sendAccountEmail } from "../services/account-mail";
import { readSettings } from "../settings-store";
import {
  createTeamMemberRecord,
  getTeamMemberByUserId,
  listTeamMembers,
  touchLastLogin,
} from "../services/auth-service";
import {
  FreshAuthInput,
  requireFreshOwnerAuth,
  requireFreshUserAuth,
  requireOwnerSession,
} from "./fresh-auth";
import { emailLinkBase, INACTIVE_STATUSES } from "./session";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const OIDC_STATE_COOKIE = "freshbos_oidc_state";
/**
 * Carries a sign-in error message to /login or /account. A cookie, not the query string, so a
 * link from somewhere else can't put its own words on the sign-in page.
 */
export const OIDC_ERROR_COOKIE = "freshbos_oidc_error";

/** The Set-Cookie header that hands `message` to the next page (read once, then cleared). */
export function oidcErrorCookie(message: string, secure: boolean): string {
  const value = encodeURIComponent(message.replaceAll(/[\r\n]+/g, " ").slice(0, 300));
  return `${OIDC_ERROR_COOKIE}=${value}; Path=/; SameSite=Lax; Max-Age=60${secure ? "; Secure" : ""}`;
}

/** SSO starts per IP address across the install, in 15 minutes (each one fetches the provider). */
const OIDC_STARTS_PER_IP = 60;
const FIFTEEN_MIN = 15 * 60 * 1000;

export function oidcPublicOrigin(
  env: { appUrl: string | null },
  request: { url: string; forwardedProto: string | null },
): string {
  if (env.appUrl) return env.appUrl.replace(/\/$/, "");
  return originOf(request.url, request.forwardedProto);
}

export function oidcAllowLocalhost(env: {
  production: boolean;
  vars?: Record<string, unknown>;
}): boolean {
  if (env.production) return false;
  const v = String(env.vars?.OIDC_ALLOW_LOCALHOST ?? "")
    .trim()
    .toLowerCase();
  return v === "1" || v === "true";
}

export const OidcSaveInput = FreshAuthInput.extend({
  enabled: z.boolean().default(false),
  providerName: z.string().trim().max(60).default("SSO"),
  issuerUrl: z.string().trim().max(2000).default(""),
  clientId: z.string().trim().max(256).default(""),
  /** Undefined or empty keeps existing secret; null clears it; non-empty replaces it. */
  clientSecret: z.string().max(2048).nullable().optional(),
  autoProvision: z.boolean().default(false),
  defaultRole: z.string().trim().max(32).default("employee"),
  defaultBusinessId: z.string().trim().max(64).optional(),
  /** Email domains automatic provisioning lets in (required for Google and other shared issuers). */
  allowedDomains: z.union([z.array(z.string().max(253)).max(50), z.string().max(4000)]).optional(),
});

export const OidcTestInput = z.object({
  issuerUrl: z.string().trim().max(2000).optional(),
});

export const OidcStartInput = z.object({
  mode: z.enum(["login", "link"]).default("login"),
});

export const OidcFinalizeInput = z.object({
  finalizeToken: z.string().min(1).max(256),
});

export const OidcRecordLinkedInput = z.object({
  issuer: z.string().max(2000),
  subject: z.string().max(256),
});

/**
 * Every business on the install shares these settings, and they can add an admin to any of them, so
 * they are business #1's to manage: the owner of another business may own nothing else here.
 */
function assertInstallBusiness(ctx: OpContext): void {
  if (nonPrimaryBusinessId(ctx.db))
    throw new OpError(
      403,
      "Single Sign-On is shared by every business here. Only the owner of the first business can manage it, from that business's settings.",
    );
}

/** GET /api/settings/oidc: owner-only config + callback URL + active businesses list. */
export const getConfig = defineOp({
  access: "session",
  run: async (ctx) => {
    const session = requireOwnerSession(ctx, "configure Single Sign-On", "OIDC settings");
    assertInstallBusiness(ctx);
    const config = await ctx.services.identity.getOidcConfig();
    const origin = oidcPublicOrigin(ctx.env, ctx.request);
    return {
      ok: true as const,
      data: {
        ...config,
        callbackUrl: `${origin}/api/auth/oidc/callback`,
        twoFactorRequired: await ctx.services.identity.hasTwoFactor(session.userSourceId),
      },
    };
  },
});

/** PUT /api/settings/oidc: owner-only + fresh owner auth. */
export const saveConfig = defineOp({
  access: "session",
  input: OidcSaveInput,
  run: async (ctx, input) => {
    assertInstallBusiness(ctx);
    const { userSourceId } = await requireFreshOwnerAuth(ctx, input, {
      what: "configure Single Sign-On",
      feature: "OIDC settings",
      failedEvent: "auth.oidc_password_check_failed",
      source: "oidc-settings",
    });
    if (!isOidcDefaultRole(input.defaultRole)) {
      throw new OpError(
        400,
        "Default role must be a non-owner role (employee, contractor, accountant, manager, or admin).",
      );
    }
    const origin = oidcPublicOrigin(ctx.env, ctx.request);
    const saved = await ctx.services.identity.saveOidcConfig({
      enabled: input.enabled,
      providerName: input.providerName,
      issuerUrl: input.issuerUrl,
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      autoProvision: input.autoProvision,
      defaultRole: input.defaultRole,
      defaultBusinessId: input.defaultBusinessId,
      allowedDomains: input.allowedDomains,
      ownOrigin: origin,
      allowLocalhost: oidcAllowLocalhost(ctx.env),
    });
    if (!saved.ok) throw new OpError(400, saved.error);
    ctx.services.recordEvent("auth.oidc_configured", "oidc-settings", {
      userSourceId,
      enabled: saved.config.enabled,
      providerName: saved.config.providerName,
      issuerUrl: saved.config.issuerUrl,
      autoProvision: saved.config.autoProvision,
      defaultRole: saved.config.defaultRole,
      defaultBusinessId: saved.config.defaultBusinessId,
      allowedDomains: saved.config.allowedDomains,
    });
    return {
      ok: true as const,
      data: {
        ...saved.config,
        callbackUrl: `${origin}/api/auth/oidc/callback`,
      },
    };
  },
});

/** POST /api/settings/oidc/test: owner-only discovery + JWKS validation. */
export const testConnection = defineOp({
  access: "session",
  input: OidcTestInput,
  run: async (ctx, input) => {
    requireOwnerSession(ctx, "test Single Sign-On", "OIDC settings");
    assertInstallBusiness(ctx);
    const origin = oidcPublicOrigin(ctx.env, ctx.request);
    const result = await ctx.services.identity.testOidcConnection({
      issuerUrl: input.issuerUrl,
      ownOrigin: origin,
      allowLocalhost: oidcAllowLocalhost(ctx.env),
    });
    if (!result.ok) throw new OpError(400, result.error);
    return result;
  },
});

/** GET /api/auth/oidc/status: minimal public status for the login screen button. */
export const publicStatus = defineOp({
  access: "public",
  run: async (ctx) => ctx.services.identity.getOidcPublicStatus(),
});

/** GET /api/auth/oidc/start: creates PKCE state for sign-in and returns redirect URL + binding cookie token. */
export const start = defineOp({
  access: "public",
  input: OidcStartInput,
  run: async (ctx, input) => {
    if (input.mode === "link") {
      throw new OpError(
        403,
        "Confirm your password in My Account before linking your SSO account.",
      );
    }
    const origin = oidcPublicOrigin(ctx.env, ctx.request);
    const allowed = await ctx.services.identity.rateLimit(
      `oidc-start:${rateLimitIp(ctx.request.clientIp)}`,
      OIDC_STARTS_PER_IP,
      FIFTEEN_MIN,
    );
    if (!allowed) throw new OpError(429, "Too many sign-in attempts. Try again in a few minutes.");
    const started = await ctx.services.identity.startOidcAuth({
      origin,
      mode: "login",
      userId: null,
      allowLocalhost: oidcAllowLocalhost(ctx.env),
    });
    if (!started.ok) throw new OpError(400, started.error);
    return started;
  },
});

/**
 * POST /api/auth/oidc/link: confirms the signed-in user's password (and two-factor code, when on)
 * — or a recent sign-in for passwordless SSO accounts — before starting an OIDC link flow.
 */
export const startLink = defineOp({
  access: "session",
  input: FreshAuthInput,
  run: async (ctx, input) => {
    const origin = oidcPublicOrigin(ctx.env, ctx.request);
    const allowed = await ctx.services.identity.rateLimit(
      `oidc-start:${rateLimitIp(ctx.request.clientIp)}`,
      OIDC_STARTS_PER_IP,
      FIFTEEN_MIN,
    );
    if (!allowed) throw new OpError(429, "Too many sign-in attempts. Try again in a few minutes.");
    const { userSourceId } = await requireFreshUserAuth(ctx, input, {
      feature: "Single Sign-On linking",
      failedEvent: "auth.oidc_link_password_check_failed",
      source: "auth-api",
      recentSignInMessage:
        "Sign in again within the last 10 minutes before linking your SSO account.",
    });
    const started = await ctx.services.identity.startOidcAuth({
      origin,
      mode: "link",
      userId: userSourceId,
      allowLocalhost: oidcAllowLocalhost(ctx.env),
    });
    if (!started.ok) throw new OpError(400, started.error);
    return started;
  },
});

/**
 * Internal finalize step called by GET /api/auth/oidc/callback on the target business DO.
 * Consumes a single-use short-lived token minted by DirectoryService.completeOidcCallback so
 * caller-supplied user IDs or roles are never trusted.
 */
export const finalize = defineOp({
  access: "public",
  input: OidcFinalizeInput,
  run: async (ctx, input) => {
    const payload = await ctx.services.identity.consumeOidcFinalize(input.finalizeToken);
    if (!payload) {
      throw new OpError(400, "Your sign-in session expired. Please try again.");
    }
    const thisBusinessId = await ctx.services.identity.businessId();
    if (payload.businessId !== thisBusinessId) {
      throw new OpError(400, "Sign-in target business mismatch. Please try again.");
    }

    if (payload.kind === "login") {
      const member = getTeamMemberByUserId(ctx.db, payload.userId);
      if (!member || INACTIVE_STATUSES.has(member.status)) {
        if (member) await ctx.services.identity.cutAccess(member.userSourceId);
        throw new OpError(403, "This account is disabled. Ask an owner to reactivate it.");
      }
      // The provider vouches for the password step only: a member with two-factor authentication
      // still enters their code, as after a password sign-in.
      if (await ctx.services.identity.hasTwoFactor(member.userSourceId)) {
        ctx.appendHeader(
          "Set-Cookie",
          await ctx.services.identity.startTwoFactorChallenge(
            member.userSourceId,
            oidcPublicOrigin(ctx.env, ctx.request),
          ),
        );
        return {
          ok: true as const,
          userSourceId: member.userSourceId,
          twoFactorRequired: true as const,
        };
      }
      await ctx.startSession(member);
      ctx.services.recordEvent("auth.oidc_login", "auth-api", {
        userSourceId: member.userSourceId,
        issuer: payload.issuer,
      });
      return { ok: true as const, userSourceId: member.userSourceId };
    }

    // Auto-provision a brand new non-owner team member in this business.
    if (!isOidcDefaultRole(payload.role)) {
      throw new OpError(400, "OIDC default role configuration is invalid.");
    }
    const normalizedEmail = payload.email.trim().toLowerCase();
    const existingHere = listTeamMembers(ctx.db).find(
      (m) => m.email.toLowerCase() === normalizedEmail,
    );
    if (existingHere) {
      throw new OpError(
        409,
        "An account with this email already exists. Sign in with your password and link your SSO account in My Account.",
      );
    }

    const created = createTeamMemberRecord(
      ctx.db,
      {
        email: normalizedEmail,
        firstName: payload.firstName,
        lastName: payload.lastName,
        role: payload.role,
        // The team's Default Client Access, as for anyone invited without one.
        clientAccess: defaultClientAccess(readSettings(ctx.db)),
      },
      { status: "Active", allowOwner: false },
    );

    const provisioned = await ctx.services.identity.finishOidcProvision(
      created.userSourceId,
      { issuer: payload.issuer, subject: payload.subject, email: normalizedEmail },
      ctx.request.userAgent,
    );
    if (!provisioned.ok) {
      // Roll back the local team member if Directory rejected the race condition.
      ctx.db.delete(memberships).where(eq(memberships.userSourceId, created.userSourceId)).run();
      ctx.db.delete(users).where(eq(users.sourceId, created.userSourceId)).run();
      throw new OpError(409, provisioned.error);
    }

    touchLastLogin(ctx.db, created.userSourceId);
    ctx.setSessionCookie(provisioned.signed);
    ctx.services.recordEvent("auth.oidc_provisioned", "auth-api", {
      userSourceId: created.userSourceId,
      email: normalizedEmail,
      role: created.role,
      issuer: payload.issuer,
    });
    ctx.services.recordEvent("auth.oidc_login", "auth-api", {
      userSourceId: created.userSourceId,
      issuer: payload.issuer,
    });
    return { ok: true as const, userSourceId: created.userSourceId, provisioned: true as const };
  },
});

/** Records auth.oidc_linked in the signed-in user's current business audit log and notifies them. */
export const recordLinked = defineOp({
  access: "public",
  input: OidcRecordLinkedInput,
  run: async (ctx, input) => {
    const who = await ctx.services.identity.whoIs({
      url: ctx.request.url,
      forwardedProto: ctx.request.forwardedProto,
      authorization: ctx.request.authorization,
      cookie: ctx.request.cookie,
    });
    if (!who) return { ok: true as const };
    const member = getTeamMemberByUserId(ctx.db, who.userId);
    if (!member || INACTIVE_STATUSES.has(member.status)) return { ok: true as const };
    ctx.services.recordEvent("auth.oidc_linked", "auth-api", {
      userSourceId: who.userId,
      issuer: input.issuer,
    });
    const loginEmail = await ctx.services.identity.loginEmailOf(member.userSourceId);
    const toEmail =
      loginEmail && !loginEmail.endsWith("@users.invalid") ? loginEmail : member.email;
    if (toEmail && !toEmail.endsWith("@users.invalid")) {
      const route = await accountMailRoute(ctx, member.userSourceId);
      if (route.via === "business" || route.via === "install") {
        const base = emailLinkBase(ctx.env, ctx.request, false);
        const status = await ctx.services.identity.getOidcPublicStatus();
        const provider = status.providerName || input.issuer;
        const body = `Hi ${member.firstName || "there"},\n\nA Single Sign-On identity (${provider}, ${input.issuer}) was just linked to your ${APP_NAME} account.\n\nIf you didn't make this change, unlink it in My Account${base ? ` (${base}/account)` : ""}, change your password right away, and tell the account owner.\n\n${APP_NAME}`;
        runAfterResponse(ctx.services, "SSO linked email", () =>
          sendAccountEmail(ctx, route, {
            entityType: "auth_oidc_linked",
            entitySourceId: member.userSourceId,
            toEmail,
            subject: `Single Sign-On linked to your ${APP_NAME} account`,
            body,
            attachPdf: false,
          }),
        );
      }
    }
    return { ok: true as const };
  },
});

/** GET /api/auth/oidc/link: whether OIDC is enabled and linked for the signed-in user. */
export const linkStatus = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = ctx.session!;
    const data = await ctx.services.identity.getOidcLinkForUser(auth.userSourceId);
    return { ok: true as const, ...data };
  },
});

/** DELETE /api/auth/oidc/link: unlinks OIDC for the signed-in user (requires a local password). */
export const unlink = defineOp({
  access: "session",
  run: async (ctx) => {
    const auth = ctx.session!;
    const res = await ctx.services.identity.unlinkOidcForUser(auth.userSourceId);
    if (!res.ok) throw new OpError(400, res.error);
    ctx.services.recordEvent("auth.oidc_unlinked", "auth-api", {
      userSourceId: auth.userSourceId,
    });
    return { ok: true as const };
  },
});
