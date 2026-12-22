/**
 * Actions that need a fresh confirmation of the signed-in user's password (and two-factor code,
 * when enabled): backups (./backups.ts, ./offsite-backups.ts), payment gateway keys and email
 * transport settings (./settings.ts), owner role changes (./team.ts), and OIDC configuration and
 * account linking (./oidc.ts).
 */
import { z } from "zod";
import { rateLimitIp } from "../client-ip";
import { durableRateLimit, releaseDurableRateLimit } from "../services/auth-store";
import { requestInfo } from "./auth";
import { OpError } from "./types";
import type { OpContext } from "./types";

const FIFTEEN_MIN = 15 * 60 * 1000;
/** How recent a passwordless (SSO-only) browser sign-in must be for sensitive account actions. */
export const RECENT_SIGN_IN_MS = 10 * 60 * 1000;

/** True when the browser session was created within `windowMs` (default 10 minutes). */
export function hasRecentSignIn(
  session: { sessionCreatedAt?: string } | null | undefined,
  windowMs = RECENT_SIGN_IN_MS,
): boolean {
  if (!session?.sessionCreatedAt) return false;
  const created = Date.parse(session.sessionCreatedAt);
  return Number.isFinite(created) && Date.now() - created <= windowMs;
}

/**
 * The signed-in owner, with a browser session. Throws 403 otherwise.
 * `what` finishes "Only the account owner can …"; `feature` starts "… need a signed-in browser session".
 */
export function requireOwnerSession(ctx: OpContext, what: string, feature: string) {
  const session = ctx.session;
  if (!session || session.member.role !== "owner")
    throw new OpError(403, `Only the account owner can ${what}`);
  if (session.apiTokenId || session.oauthGrantId)
    throw new OpError(403, `${feature} need a signed-in browser session, not an API token`);
  return session;
}

const FRESH_AUTH_TRIES_PER_USER = 10;
const FRESH_AUTH_TRIES_PER_IP = 20;

/**
 * Takes one try of the fresh-auth budget before the password is checked: 10 per person across the
 * install (the password is theirs everywhere) and 20 per address, in 15 minutes, kept in the
 * database, so neither a restart of the business's object nor requests sent together hand out
 * fresh tries. Returns what gives the try back once the check passed: only failures count.
 */
async function takeFreshAuthTry(
  ctx: OpContext,
  userSourceId: string,
): Promise<() => Promise<void>> {
  const identity = ctx.services.identity;
  const ipKey = `fresh-auth-ip:${rateLimitIp(ctx.request.clientIp)}`;
  const userKey = `fresh-auth:${userSourceId}`;
  const byIp = durableRateLimit(ctx.sqlite, ipKey, FRESH_AUTH_TRIES_PER_IP, FIFTEEN_MIN);
  if (!byIp.allowed) throw new OpError(429, "Too many attempts. Try again in a few minutes.");
  const byUser = await identity.rateLimitTake(userKey, FRESH_AUTH_TRIES_PER_USER, FIFTEEN_MIN);
  if (!byUser.allowed) throw new OpError(429, "Too many attempts. Try again in a few minutes.");
  return async () => {
    releaseDurableRateLimit(ctx.sqlite, ipKey);
    await identity.rateLimitRelease(userKey);
  };
}

export const FreshAuthInput = z.object({
  password: z.string().max(1024).default(""),
  /** The two-factor code (authenticator app) or a backup code, when two-factor is on. */
  code: z.string().trim().max(64).optional(),
});

/**
 * The owner's password again (and the two-factor code, when it's on). Rate limited per owner and
 * per address, one budget for every check here. Answers 403, not 401, to a wrong password: 401
 * would sign the browser out.
 */
export async function requireFreshOwnerAuth(
  ctx: OpContext,
  input: z.infer<typeof FreshAuthInput>,
  opts: {
    what: string;
    feature: string;
    /** The activity log's event for a wrong password, and where it came from. */
    failedEvent?: string;
    source?: string;
  },
): Promise<{ userSourceId: string }> {
  const session = requireOwnerSession(ctx, opts.what, opts.feature);
  const identity = ctx.services.identity;
  const passed = await takeFreshAuthTry(ctx, session.userSourceId);
  if (
    !input.password ||
    !(await identity.hasCredential(session.userSourceId)) ||
    !(await identity.verifyPassword(session.userSourceId, input.password))
  ) {
    ctx.services.recordEvent(
      opts.failedEvent ?? "backup.password_check_failed",
      opts.source ?? "backups",
      { userSourceId: session.userSourceId },
    );
    throw new OpError(403, "Your password is incorrect", { reauth: "password" });
  }
  if (await identity.hasTwoFactor(session.userSourceId)) {
    if (!input.code)
      throw new OpError(403, "Enter the code from your authenticator app, or a backup code", {
        reauth: "twoFactor",
        twoFactorRequired: true,
      });
    if (!(await identity.verifyTwoFactorCode(requestInfo(ctx), input.code)))
      throw new OpError(403, "That two-factor code isn't right", {
        reauth: "twoFactor",
        twoFactorRequired: true,
      });
  }
  await passed();
  return { userSourceId: session.userSourceId };
}

/**
 * Fresh confirmation for any signed-in member with a browser session (refusing API tokens and
 * connected apps). Members with a password confirm their password (and two-factor code, when on);
 * passwordless SSO-only members must have signed in recently (within RECENT_SIGN_IN_MS).
 */
export async function requireFreshUserAuth(
  ctx: OpContext,
  input: z.infer<typeof FreshAuthInput>,
  opts: {
    feature: string;
    failedEvent?: string;
    source?: string;
    recentSignInMessage?: string;
  },
): Promise<{ userSourceId: string }> {
  const session = ctx.session;
  if (!session) throw new OpError(401, "unauthorized");
  if (session.apiTokenId || session.oauthGrantId)
    throw new OpError(403, `${opts.feature} need a signed-in browser session, not an API token`);
  const identity = ctx.services.identity;
  const passed = await takeFreshAuthTry(ctx, session.userSourceId);
  const hasPassword = await identity.hasCredential(session.userSourceId);
  if (hasPassword) {
    if (!input.password || !(await identity.verifyPassword(session.userSourceId, input.password))) {
      ctx.services.recordEvent(
        opts.failedEvent ?? "auth.password_check_failed",
        opts.source ?? "auth-api",
        { userSourceId: session.userSourceId },
      );
      throw new OpError(403, "Your password is incorrect", { reauth: "password" });
    }
  } else if (!hasRecentSignIn(session)) {
    throw new OpError(
      403,
      opts.recentSignInMessage ??
        "Sign in again within the last 10 minutes before making this change.",
      { reauth: "recentSignIn" },
    );
  }
  if (await identity.hasTwoFactor(session.userSourceId)) {
    if (!input.code)
      throw new OpError(403, "Enter the code from your authenticator app, or a backup code", {
        reauth: "twoFactor",
        twoFactorRequired: true,
      });
    if (!(await identity.verifyTwoFactorCode(requestInfo(ctx), input.code)))
      throw new OpError(403, "That two-factor code isn't right", {
        reauth: "twoFactor",
        twoFactorRequired: true,
      });
  }
  await passed();
  return { userSourceId: session.userSourceId };
}
