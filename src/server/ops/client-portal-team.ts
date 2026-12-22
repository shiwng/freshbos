/**
 * A client's own team in the client portal (FreshBooks: in a client account, My Team → Invite →
 * Employee lets a client give co-workers access to the invoices and estimates they received,
 * https://support.freshbooks.com/hc/en-us/articles/115011425548).
 *
 * - The client's own email and the contacts the business added are the account holders. Only they
 *   invite and remove team members (and remove the saved card, client-portal-pay.ts).
 * - A team member signs in with their own email and a one-time link, like any client address
 *   (client-portal.ts). Their session names the one client that invited them, and every portal query
 *   is filtered by that client: a member never sees another client's records.
 * - Removing a member (in the portal, or by an owner or admin on the client page) ends their
 *   sessions and sign-in links at once.
 * - The account holder picks each member's access (#555): "full", or "documents" for the invoices
 *   and estimates the client received only (FreshBooks: "access to your received invoices and
 *   estimates/proposals only"). The limited level is enforced by requireFullPortalAccess on every
 *   other portal op, and it is the one a limited member's own session can't see the team list with.
 * - The invite can carry a short personal message (FreshBooks' invite has one). It is plain text,
 *   capped at MAX_INVITE_MESSAGE characters and a few lines, and rate limited with the invite,
 *   because it puts the client's own words in an email sent from the business's address.
 * - Invite emails go straight through the transport. The copy kept in the client's email history
 *   has the link left out, so nobody on the business's team can sign in as the member.
 */
import { and, asc, eq } from "drizzle-orm";
import { portalPath } from "../business-context";
import { z } from "zod";
import { clientPortalMembers, clients, sentEmails } from "../../db/schema";
import { APP_NAME } from "../../shared/app-info";
import { localeTranslator } from "../../shared/document-i18n";
import { clientDocumentLocale } from "../document-locale";
import { rateLimit } from "../services/auth-store";
import {
  CLIENT_PORTAL_INVITE_TTL_MS,
  createClientPortalLinkToken,
  revokeClientPortalAccess,
} from "../services/client-portal-store";
import {
  createEmailTransport,
  EmailNotConfiguredError,
  isEmailConfigured,
  resolveEmailTransportConfig,
} from "../services/email-service";
import { emailSafeName, inviteMessageHasLink } from "../services/email-text";
import { getBusinessProfile } from "../settings-store";
import {
  PORTAL_ACCESS_LEVELS,
  activeClientFor,
  clientDisplayName,
  isActiveTeamEmail,
  normalizeEmail,
  requireFullPortalAccess,
} from "./client-portal";
import type { PortalAuth } from "./client-portal";
import { sessionOf } from "./domain-shared";
import { publicRateLimit } from "./public-shared";
import { assertVisible } from "./record-scope";
import { emailLinkBase } from "./session";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** At most this many invited team members per client. */
export const MAX_PORTAL_MEMBERS = 25;
/** The longest personal message on a team invite, in characters, and its most lines. */
export const MAX_INVITE_MESSAGE = 500;
const MAX_INVITE_MESSAGE_LINES = 10;
const ONE_HOUR = 60 * 60 * 1000;

type MemberRow = typeof clientPortalMembers.$inferSelect;

const memberDto = (m: MemberRow) => ({
  id: m.sourceId,
  name: m.name ?? "",
  email: m.email,
  invitedAt: m.createdAt,
  lastSignInAt: m.lastSignInAt,
  access: m.access === "documents" ? ("documents" as const) : ("full" as const),
});

export { inviteMessageHasLink } from "../services/email-text";

/**
 * The personal message as plain text: control characters (bar new lines) removed, blank-line runs
 * and trailing spaces trimmed, at most MAX_INVITE_MESSAGE_LINES lines. Null when empty.
 */
export function cleanInviteMessage(value: string | null | undefined): string | null {
  if (!value) return null;
  const lines = value
    .replaceAll(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replaceAll(
      /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g,
      "",
    )
    .split("\n")
    .map((line) => line.trimEnd());
  const kept: string[] = [];
  for (const line of lines) {
    if (line === "" && (kept.length === 0 || kept[kept.length - 1] === "")) continue;
    kept.push(line);
  }
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  const text = kept.slice(0, MAX_INVITE_MESSAGE_LINES).join("\n").trim();
  return text ? text.slice(0, MAX_INVITE_MESSAGE) : null;
}

function listMembers(ctx: Pick<OpContext, "db">, clientSourceId: string): MemberRow[] {
  return ctx.db
    .select()
    .from(clientPortalMembers)
    .where(eq(clientPortalMembers.clientSourceId, clientSourceId))
    .orderBy(asc(clientPortalMembers.createdAt), asc(clientPortalMembers.email))
    .all();
}

function requireHolder(auth: PortalAuth) {
  if (auth.role !== "holder")
    throw new OpError(403, "Only the account holder can manage the team.", {
      code: "not_account_holder",
    });
}

/** Removes a member and ends their sessions. Returns the removed row, or null. */
function removeMember(ctx: OpContext, clientSourceId: string, memberId: string): MemberRow | null {
  const member = ctx.db
    .select()
    .from(clientPortalMembers)
    .where(
      and(
        eq(clientPortalMembers.sourceId, memberId),
        eq(clientPortalMembers.clientSourceId, clientSourceId),
      ),
    )
    .get();
  if (!member) return null;
  ctx.db.delete(clientPortalMembers).where(eq(clientPortalMembers.sourceId, memberId)).run();
  revokeClientPortalAccess(ctx.sqlite, clientSourceId, member.email);
  return member;
}

// ---------------------------------------------------------------------------
// Client portal (signed-in client)
// ---------------------------------------------------------------------------

/** GET /api/portal/team: the client's invited team, and whether this address may change it. */
export const portalTeam = defineOp({
  access: "public",
  run: (ctx) => {
    publicRateLimit(ctx, "portal-team", 60);
    const auth = requireFullPortalAccess(ctx);
    return {
      ok: true as const,
      canManage: auth.role === "holder",
      max: MAX_PORTAL_MEMBERS,
      data: listMembers(ctx, auth.client.sourceId).map(memberDto),
    };
  },
});

export const PortalTeamInviteInput = z.object({
  email: z.string().max(254),
  name: z.string().max(120).optional().nullable(),
  /** Also accepted as first and last name, like the business's own client contact forms. */
  firstName: z.string().max(60).optional().nullable(),
  lastName: z.string().max(60).optional().nullable(),
  /** "full" (the default) or "documents": invoices and estimates only (#555). */
  access: z.enum(PORTAL_ACCESS_LEVELS).optional().nullable(),
  /** An optional personal message, plain text, included in the invite email. */
  message: z.string().max(MAX_INVITE_MESSAGE).optional().nullable(),
});

/**
 * POST /api/portal/team { email, name? | firstName?, lastName?, access?, message? }: the account
 * holder invites a co-worker, with full access or invoices and estimates only.
 */
export const portalTeamInvite = defineOp({
  access: "public",
  input: PortalTeamInviteInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "portal-team-invite", 10);
    const auth = requireFullPortalAccess(ctx);
    requireHolder(auth);
    const { client, session } = auth;
    const email = normalizeEmail(input.email);
    if (!email) throw new OpError(400, "Enter a valid email address.", { code: "invalid_email" });
    if (isActiveTeamEmail(ctx.db, email))
      throw new OpError(400, "Team member email addresses can't be invited to a client account.", {
        code: "team_member_email",
      });
    // The name opens the email sent from the business's address: one line, and never a link.
    const typedName =
      input.name?.trim() ||
      [input.firstName, input.lastName]
        .map((n) => n?.trim())
        .filter(Boolean)
        .join(" ");
    const name = emailSafeName(typedName);
    if (typedName && !name && inviteMessageHasLink(typedName))
      throw new OpError(400, "Names cannot include links or web addresses.", {
        code: "name_has_link",
      });
    const access = input.access === "documents" ? "documents" : "full";
    const personalMessage = cleanInviteMessage(input.message);
    if (personalMessage && inviteMessageHasLink(personalMessage))
      throw new OpError(400, "Personal messages cannot include links or web addresses.", {
        code: "message_has_link",
      });
    if (activeClientFor(ctx, client.sourceId, email))
      throw new OpError(409, "That address already has access to this account.", {
        code: "already_member",
      });
    if (listMembers(ctx, client.sourceId).length >= MAX_PORTAL_MEMBERS)
      throw new OpError(
        409,
        `A client account can have up to ${MAX_PORTAL_MEMBERS} team members.`,
        {
          code: "team_full",
        },
      );
    if (!rateLimit(ctx.sqlite, `portal-team-invite-client:${client.sourceId}`, 20, ONE_HOUR))
      throw new OpError(429, "Too many invites. Try again later.");

    if (!isEmailConfigured(ctx.db)) throw new EmailNotConfiguredError(ctx.db);
    const base = emailLinkBase(ctx.env, ctx.request, false);
    if (!base) throw new OpError(503, "Invites are not available right now.");
    const config = resolveEmailTransportConfig(ctx.db);
    const transport = createEmailTransport(config);
    if (!transport || !config.from) throw new EmailNotConfiguredError(ctx.db);

    const sourceId = `cpm-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    ctx.db
      .insert(clientPortalMembers)
      .values({
        sourceId,
        clientSourceId: client.sourceId,
        email,
        name,
        invitedBy: session.email,
        createdAt: now,
        access,
      })
      .run();

    const businessName = getBusinessProfile(ctx.db).name || APP_NAME;
    // The client's name may be what a stranger typed when buying through a checkout link: one line
    // without links, else the holder's own address, which the invite already names.
    const clientName = emailSafeName(clientDisplayName(client)) ?? session.email;
    const t = localeTranslator(clientDocumentLocale(ctx.db, client.sourceId));
    const { token } = createClientPortalLinkToken(
      ctx.sqlite,
      client.sourceId,
      email,
      CLIENT_PORTAL_INVITE_TTL_MS,
    );
    const compose = (link: string) =>
      [
        name ? t("emailGreeting", { name }) : t("emailGreetingNoName"),
        t(access === "documents" ? "portalTeamInviteIntroDocuments" : "portalTeamInviteIntro", {
          inviter: session.email,
          client: clientName,
          business: businessName,
        }),
        ...(personalMessage
          ? [
              `${t("portalTeamInviteMessage", { inviter: session.email, business: businessName })}\n${personalMessage
                .split("\n")
                .map((line) => (line ? `> ${line}` : ">"))
                .join("\n")}`,
            ]
          : []),
        `${t("portalInviteLink")}\n${link}`,
        `${t("portalInviteLater")}\n${base}${portalPath(ctx.sqlite)}`,
        businessName,
      ].join("\n\n");
    const subject = t("portalTeamInviteSubject", { client: clientName, business: businessName });
    let errorMessage: string | null = null;
    try {
      await transport.send({
        from: config.from,
        fromName: config.fromName,
        replyTo: config.replyTo,
        to: [email],
        cc: [],
        subject,
        body: compose(`${base}${portalPath(ctx.sqlite)}#token=${encodeURIComponent(token)}`),
      });
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    const status = errorMessage ? "failed" : "sent";
    const emailSourceId = `email-${crypto.randomUUID()}`;
    ctx.db
      .insert(sentEmails)
      .values({
        sourceId: emailSourceId,
        clientSourceId: client.sourceId,
        entityType: "client_portal_team_invite",
        entitySourceId: client.sourceId,
        toEmail: email,
        ccEmail: null,
        subject,
        body: compose("[one-time sign-in link, not stored]"),
        status,
        sentAt: now,
        rawJson: {
          id: emailSourceId,
          entity_type: "client_portal_team_invite",
          status,
          sent_at: now,
          provider: transport.provider,
          delivery_detail: errorMessage
            ? `Error: ${errorMessage}`
            : `Delivered via ${transport.label}`,
        },
      })
      .run();
    if (errorMessage) {
      // Nobody got a way in: take the invite back so it can be sent again.
      removeMember(ctx, client.sourceId, sourceId);
      throw new OpError(502, "The invite couldn't be sent. Please try again later.", {
        code: "invite_failed",
      });
    }
    ctx.services.recordEvent("client_portal.team_invited", "client-portal", {
      clientSourceId: client.sourceId,
      memberSourceId: sourceId,
      email,
      access,
      invitedBy: session.email,
    });
    const created = listMembers(ctx, client.sourceId).find((m) => m.sourceId === sourceId);
    return { ok: true as const, data: created ? memberDto(created) : null };
  },
});

export const PortalTeamRemoveInput = z.object({ id: z.string().min(1).max(200) });

/** DELETE /api/portal/team/:id: the account holder removes a team member. */
export const portalTeamRemove = defineOp({
  access: "public",
  input: PortalTeamRemoveInput,
  run: (ctx, { id }) => {
    publicRateLimit(ctx, "portal-team-remove", 20);
    const auth = requireFullPortalAccess(ctx);
    requireHolder(auth);
    const removed = removeMember(ctx, auth.client.sourceId, id);
    if (!removed) throw new OpError(404, "Team member not found");
    ctx.services.recordEvent("client_portal.team_removed", "client-portal", {
      clientSourceId: auth.client.sourceId,
      memberSourceId: removed.sourceId,
      email: removed.email,
      removedBy: auth.session.email,
    });
    return { ok: true as const };
  },
});

// ---------------------------------------------------------------------------
// Staff: the client page
// ---------------------------------------------------------------------------

export const ClientTeamInput = z.object({ sourceId: z.string().min(1).max(200) });
export const ClientTeamRemoveInput = ClientTeamInput.extend({
  memberId: z.string().min(1).max(200),
});

function requireClient(ctx: OpContext, sourceId: string) {
  const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
  if (!client) throw new OpError(404, "Client not found");
  assertVisible(ctx, "clients", client);
  return client;
}

/** GET /api/clients/:sourceId/portal-team: who the client invited to their client account. */
export const clientPortalTeam = defineOp({
  access: "session",
  input: ClientTeamInput,
  run: (ctx, { sourceId }) => {
    requireClient(ctx, sourceId);
    return { ok: true as const, data: listMembers(ctx, sourceId).map(memberDto) };
  },
});

/** DELETE /api/clients/:sourceId/portal-team/:memberId: owners and admins take a member's access away. */
export const clientPortalTeamRemove = defineOp({
  access: "session",
  input: ClientTeamRemoveInput,
  run: (ctx, { sourceId, memberId }) => {
    const auth = sessionOf(ctx);
    if (auth.member.role !== "owner" && auth.member.role !== "admin")
      throw new OpError(403, "Only owners and admins can remove portal team members");
    requireClient(ctx, sourceId);
    const removed = removeMember(ctx, sourceId, memberId);
    if (!removed) throw new OpError(404, "Team member not found");
    ctx.services.recordEvent("client_portal.team_removed", "domain-api", {
      userSourceId: auth.userSourceId,
      clientSourceId: sourceId,
      memberSourceId: removed.sourceId,
      email: removed.email,
    });
    return { ok: true as const };
  },
});

export const clientPortalTeamOps = {
  "portal.team": portalTeam,
  "portal.teamInvite": portalTeamInvite,
  "portal.teamRemove": portalTeamRemove,
  "clients.portalTeam": clientPortalTeam,
  "clients.portalTeamRemove": clientPortalTeamRemove,
} as const;
