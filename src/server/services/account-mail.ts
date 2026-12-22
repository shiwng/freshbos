/**
 * Which mail may carry a link that acts on someone's login: a password reset, an invite's
 * set-password link, or a sign-in email change.
 *
 * A login is one across the install (#290), but a business's own email settings (Settings → Email:
 * an SMTP server, a Resend or Postmark key) are its Owner's, who can read what goes through them.
 * So a business's own mail carries these links only for a login that is the business's alone: an
 * active member there, of no other business, invited nowhere else. That is every login on a
 * single-business install, which works as it always has. For any other login:
 *
 *   1. the install's own email (installEmailConfig: the Worker's EMAIL_PROVIDER / SMTP_* /
 *      EMAIL_API_KEY variables, or Cloudflare Email Service), when there is one;
 *   2. else the mail of a business where the person is an Owner (`relay`, for the sign-in page's
 *      "Forgot password?": src/routes/api/auth/forgot-password.ts asks that business);
 *   3. else nothing is sent. "Forgot password?" answers the same either way, so nobody learns
 *      whether the address has an account (docs/multiple-businesses.md).
 *
 * A business whose email already goes through the install's transport (Cloudflare Email Service,
 * or a server or key from the Worker's variables) is treated as the install's: no business reads it.
 *
 * For an Owner, a business's own mail is only used when an Owner last saved/confirmed that sending
 * setup (`transportChangedByRole === "owner"`, #953); otherwise it falls through to the install's
 * mail (or another business they own, or nothing).
 *
 * For a shared login, the Owner exception (and the relay to a business they own, which asks that
 * business the same question) is narrower still: the person must be the business's only active
 * Owner and must have saved its sending setup themselves. Any owner can make a teammate an Owner,
 * and the mail account is whoever saved it, so otherwise someone else could read the link.
 */
import type { OpContext } from "../ops/types";
import { countActiveOwners, getTeamMemberByUserId } from "./auth-service";
import {
  businessEmailIsInstallOwned,
  emailTransportChangedByRole,
  emailTransportChangedByUserId,
  installEmailConfig,
  isEmailConfigured,
  sendEmail,
} from "./email-service";
import type { SendEmailInput } from "./email-service";

/** "install", or the id of the business whose mail sent a link (recorded with the link). */
export type MailSender = string;

export type AccountMailRoute =
  | { via: "business"; sentBy: MailSender }
  | { via: "install"; sentBy: "install" }
  | { via: "relay"; businessId: string }
  | { via: "none" };

/** Whether this business can email account links at all (its own email, or the install's). */
export function canSendAccountEmail(ctx: Pick<OpContext, "db">): boolean {
  return isEmailConfigured(ctx.db) || installEmailConfig(ctx.db) !== null;
}

/**
 * How a link acting on `userId`'s login may be emailed from this business (see the file comment).
 * `ownerFallback: false` leaves out the mail of a business the person owns (a teammate's "Send
 * password reset", whose sender may read this business's mail).
 */
export async function accountMailRoute(
  ctx: OpContext,
  userId: string,
  { ownerFallback = true }: { ownerFallback?: boolean } = {},
): Promise<AccountMailRoute> {
  const here = await ctx.services.identity.businessId();
  const businessMail = isEmailConfigured(ctx.db);
  if (businessMail && businessEmailIsInstallOwned(ctx.db))
    return { via: "business", sentBy: "install" };
  const facts = await ctx.services.identity.accountMailFacts(userId);
  const member = getTeamMemberByUserId(ctx.db, userId);
  const targetIsOwner = facts.ownerHere || member?.role === "owner";
  const businessMailAllowed =
    businessMail && (!targetIsOwner || emailTransportChangedByRole(ctx.db) === "owner");
  if (facts.onlyHere && businessMailAllowed) return { via: "business", sentBy: here };
  if (installEmailConfig(ctx.db)) return { via: "install", sentBy: "install" };
  if (!ownerFallback) return { via: "none" };
  const ownMailHere =
    businessMailAllowed &&
    facts.ownerHere &&
    member?.role === "owner" &&
    member.status === "Active" &&
    countActiveOwners(ctx.db) === 1 &&
    emailTransportChangedByUserId(ctx.db) === userId;
  if (ownMailHere) return { via: "business", sentBy: here };
  if (facts.ownerOf) return { via: "relay", businessId: facts.ownerOf };
  return { via: "none" };
}

/**
 * How to email a sign-in email confirmation from this business: the install's mail when there is
 * one, else this business's own. Its link confirms the address only for the sender (`sentBy`): a
 * business's own mail can vouch for the address to itself (joining it), never to another business.
 */
export function confirmationMailRoute(
  ctx: Pick<OpContext, "db">,
  here: string,
): AccountMailRoute | null {
  const businessMail = isEmailConfigured(ctx.db);
  if (businessMail && businessEmailIsInstallOwned(ctx.db))
    return { via: "business", sentBy: "install" };
  if (installEmailConfig(ctx.db)) return { via: "install", sentBy: "install" };
  if (businessMail) return { via: "business", sentBy: here };
  return null;
}

/** Sends an account email the way `route` says (a "business" or "install" route). */
export function sendAccountEmail(
  ctx: Pick<OpContext, "db">,
  route: Extract<AccountMailRoute, { via: "business" | "install" }>,
  input: SendEmailInput,
) {
  return sendEmail(ctx.db, { ...input, ...(route.via === "install" ? { via: "install" } : {}) });
}
