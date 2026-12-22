/**
 * Client portal accounts: a client signs in with a one-time email link and sees all of their own
 * invoices, estimates, payments and credits in one place (FreshBooks' client account,
 * https://support.freshbooks.com/hc/en-us/articles/115011425548), and the projects they were
 * invited to, with each project's discussion and files.
 *
 * Security model:
 * - Every op is `access: "public"` as far as staff auth goes, and authenticates the CLIENT itself
 *   from the `freshbos_client_portal` cookie (client-portal-store.ts). A client session never becomes
 *   `ctx.session`, so it never passes staff RBAC, and a staff session never opens the portal.
 * - The client comes only from the session row on the server. No op takes a client id as input, and
 *   every query is filtered by that id.
 * - The session is re-checked on every request: the client must still exist and the session's
 *   email must still be the client's email, one of its contacts' emails, or a member of the client's
 *   own portal team (client-portal-team.ts). Team members see the same documents but can't manage
 *   the team or remove the saved card.
 * - Sign-in requests always get the same answer, whether or not the address belongs to a client.
 *   The email goes out after the response, so both answers take the same time. Links are
 *   single-use, expire in 15 minutes, are stored hashed, and are not written to the sent-email log.
 * - The per-document share links (/view/invoice/:token) keep working on their own; the portal links
 *   to them.
 */
import { CURRENCY_UNSUPPORTED, stripeCanCharge } from "../payments/stripe-currencies";
import { nonPrimaryBusinessId, portalPath } from "../business-context";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { inJsonArray } from "../../db/sql-lists";
import { z } from "zod";
import {
  clientContacts,
  clientPortalMembers,
  clients,
  creditNotes,
  estimates,
  files,
  invoices,
  payments,
  sentEmails,
} from "../../db/schema";
import { defaultClientEmail, localeTranslator } from "../../shared/document-i18n";
import { emailSafeName } from "../services/email-text";
import {
  appendSignature,
  fillEmailTemplate,
  resolveEmailTemplate,
  usesField,
} from "../../shared/email-templates";
import { clientDocumentLocale } from "../document-locale";
import { APP_NAME } from "../../shared/app-info";
import { listTeamMembers } from "../services/auth-service";
import { runAfterResponse } from "../app-context";
import { formatCurrencyMinor, fromThousandths, toThousandths } from "../../shared/money";
import {
  durableRateLimit,
  getOrCreatePublicToken,
  rateLimit,
  retryAfterText,
} from "../services/auth-store";
import {
  CLIENT_PORTAL_INVITE_TTL_MS,
  clientPortalCookieName,
  CLIENT_PORTAL_COOKIE_PATH,
  CLIENT_PORTAL_SESSION_TTL_MS,
  consumeClientPortalLinkToken,
  createClientPortalLinkToken,
  createClientPortalSession,
  getClientPortalSession,
  parseClientPortalCookie,
  revokeClientPortalSession,
} from "../services/client-portal-store";
import type { ClientPortalSession } from "../services/client-portal-store";
import {
  createEmailTransport,
  EmailNotConfiguredError,
  isEmailConfigured,
  parseAddress,
  resolveEmailTransportConfig,
} from "../services/email-service";
import { getBusinessProfile, readSettings } from "../settings-store";
import { emailLinkBase } from "./session";
import { invoicePaymentChoices } from "./public";
import {
  getStripeCheckoutConfig,
  invoiceOutstandingMinor,
  isInvoiceDraft,
  isInvoicePayable,
  publicBusiness,
  publicRateLimit,
} from "./public-shared";
import { isRecord, sessionOf } from "./domain-shared";
import {
  detachDocumentAttachment,
  DOCUMENT_ATTACHMENT_RELATION,
  listDocumentAttachments,
} from "../repositories/files";
import {
  attachmentDto,
  locateDocumentAttachment,
  readDocumentAttachment,
} from "./document-attachments";
import {
  assertProjectHasRoom,
  finishProjectUpload,
  ProjectUploadFinishFields,
  ProjectUploadStartFields,
  startProjectUpload,
} from "./project-file-uploads";
import { storeUpload } from "./domain-files";
import { clientProject, clientProjects } from "./projects";
import { assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import { rateLimitIp } from "../client-ip";

const FIFTEEN_MIN = 15 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;
/** At most this many client accounts get a link for one address. */
const MAX_CLIENTS_PER_EMAIL = 10;

export const GENERIC_LINK_MESSAGE =
  "If that address belongs to a client account, we've emailed a sign-in link. It works once and expires in 15 minutes.";
const INVALID_LINK = "This sign-in link is invalid, expired or already used. Request a new one.";

type ClientRow = typeof clients.$inferSelect;

const lc = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase();

export function normalizeEmail(value: unknown): string | null {
  const email = lc(value);
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function isDeleted(row: { visibilityState: number | null }): boolean {
  return row.visibilityState === 1;
}

export function clientDisplayName(client: ClientRow): string {
  return (
    client.organization?.trim() ||
    [client.firstName, client.lastName].filter(Boolean).join(" ").trim() ||
    client.email ||
    "Client"
  );
}

/** True when `email` belongs to an active (or invited) team member of this business. */
export function isActiveTeamEmail(db: OpContext["db"], email: string): boolean {
  const normalized = lc(email);
  if (!normalized) return false;
  return listTeamMembers(db).some((m) => m.active && lc(m.email) === normalized);
}

/** Client ids (not deleted) whose own email, or one of whose contacts' emails, is `email`. */
export function clientsForEmail(ctx: Pick<OpContext, "db">, email: string): ClientRow[] {
  if (isActiveTeamEmail(ctx.db, email)) return [];
  const byClientEmail = ctx.db
    .select()
    .from(clients)
    .where(sql`lower(trim(${clients.email})) = ${email}`)
    .all()
    .filter((c) => !(isRecord(c.rawJson) && c.rawJson.portalRestricted === true));
  const contactClientIds = ctx.db
    .select({
      clientSourceId: clientContacts.clientSourceId,
      rawJson: clientContacts.rawJson,
    })
    .from(clientContacts)
    .where(sql`lower(trim(${clientContacts.email})) = ${email}`)
    .all()
    .filter((r) => !(isRecord(r.rawJson) && r.rawJson.portalRestricted === true))
    .map((r) => r.clientSourceId);
  const memberClientIds = ctx.db
    .select({ clientSourceId: clientPortalMembers.clientSourceId })
    .from(clientPortalMembers)
    .where(eq(clientPortalMembers.email, email))
    .all()
    .map((r) => r.clientSourceId);
  const otherIds = [...contactClientIds, ...memberClientIds];
  const byContact = otherIds.length
    ? ctx.db.select().from(clients).where(inJsonArray(clients.sourceId, otherIds)).all()
    : [];
  const seen = new Set<string>();
  const out: ClientRow[] = [];
  for (const c of [...byClientEmail, ...byContact]) {
    if (isDeleted(c) || seen.has(c.sourceId)) continue;
    seen.add(c.sourceId);
    out.push(c);
  }
  return out;
}

/**
 * How an address reaches a client's account: "holder" for the client's own email and the contacts
 * the business added (they manage the client's portal team), "member" for someone the client invited.
 */
export type PortalRole = "holder" | "member";

/**
 * What an address may see in the client's account (#555). "full": everything (an invited member
 * still can't manage the team or the saved card). "documents": the invoices and estimates the
 * client received, and nothing else (FreshBooks: an invited employee gets "access to your received
 * invoices and estimates/proposals only"). Account holders always have full access.
 */
export type PortalAccess = "full" | "documents";
export const PORTAL_ACCESS_LEVELS = ["full", "documents"] as const;

const toAccess = (value: unknown): PortalAccess => (value === "documents" ? "documents" : "full");

/** The client and the address's role, if the client still exists and `email` still belongs to it. */
export function activeClientFor(
  ctx: Pick<OpContext, "db">,
  clientSourceId: string,
  email: string,
): { client: ClientRow; role: PortalRole; access: PortalAccess } | null {
  if (isActiveTeamEmail(ctx.db, email)) return null;
  const client = ctx.db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!client || isDeleted(client)) return null;
  const matchesClientEmail = lc(client.email) === email;
  const clientEmailRestricted =
    isRecord(client.rawJson) && client.rawJson.portalRestricted === true;
  if (matchesClientEmail && !clientEmailRestricted)
    return { client, role: "holder", access: "full" };
  const contacts = ctx.db
    .select({ id: clientContacts.id, rawJson: clientContacts.rawJson })
    .from(clientContacts)
    .where(
      and(
        eq(clientContacts.clientSourceId, clientSourceId),
        sql`lower(trim(${clientContacts.email})) = ${email}`,
      ),
    )
    .all();
  if (contacts.some((c) => !(isRecord(c.rawJson) && c.rawJson.portalRestricted === true))) {
    return { client, role: "holder", access: "full" };
  }
  const member = ctx.db
    .select({ sourceId: clientPortalMembers.sourceId, access: clientPortalMembers.access })
    .from(clientPortalMembers)
    .where(
      and(
        eq(clientPortalMembers.clientSourceId, clientSourceId),
        eq(clientPortalMembers.email, email),
      ),
    )
    .get();
  return member ? { client, role: "member", access: toAccess(member.access) } : null;
}

// ---------------------------------------------------------------------------
// Cookie
// ---------------------------------------------------------------------------

function isHttps(ctx: Pick<OpContext, "env" | "request">): boolean {
  if (ctx.env.appUrl?.startsWith("https://")) return true;
  try {
    if (new URL(ctx.request.url).protocol === "https:") return true;
  } catch {
    // ignore
  }
  return ctx.request.forwardedProto === "https";
}

/** This business's portal cookie (src/server/services/client-portal-store.ts). */
function portalCookieName(ctx: OpContext): string {
  return clientPortalCookieName(nonPrimaryBusinessId(ctx.sqlite));
}

function setPortalCookie(ctx: OpContext, value: string, maxAgeSeconds: number) {
  ctx.appendHeader(
    "Set-Cookie",
    `${portalCookieName(ctx)}=${value}; Path=${CLIENT_PORTAL_COOKIE_PATH}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${isHttps(ctx) ? "; Secure" : ""}`,
  );
}

const clearPortalCookie = (ctx: OpContext) => setPortalCookie(ctx, "", 0);

export type PortalAuth = {
  session: ClientPortalSession;
  client: ClientRow;
  role: PortalRole;
  access: PortalAccess;
  token: string;
};

/** The signed-in client, or null. Only the portal cookie counts: never a bearer token or staff cookie. */
export function portalAuth(ctx: OpContext): PortalAuth | null {
  const token = parseClientPortalCookie(ctx.request.cookie, portalCookieName(ctx));
  if (!token) return null;
  const session = getClientPortalSession(ctx.sqlite, token);
  if (!session) return null;
  const access = activeClientFor(ctx, session.clientSourceId, session.email);
  if (!access) {
    // The client was deleted or this address was removed from it: end the session for good.
    revokeClientPortalSession(ctx.sqlite, token);
    return null;
  }
  return { session, client: access.client, role: access.role, access: access.access, token };
}

export function requirePortalAuth(ctx: OpContext): PortalAuth {
  const auth = portalAuth(ctx);
  if (!auth) {
    if (parseClientPortalCookie(ctx.request.cookie, portalCookieName(ctx))) clearPortalCookie(ctx);
    throw new OpError(401, "Please sign in to your client account.");
  }
  return auth;
}

/**
 * The signed-in client, with full access: a team member limited to invoices and estimates (#555)
 * is refused payments, credits, projects, the saved payment method, paying in the portal, the team
 * list and agreements. Every portal op outside invoices and estimates calls this, not
 * requirePortalAuth.
 */
export function requireFullPortalAccess(ctx: OpContext): PortalAuth {
  const auth = requirePortalAuth(ctx);
  if (auth.access !== "full")
    throw new OpError(403, "Your access to this account is limited to invoices and estimates.", {
      code: "limited_access",
    });
  return auth;
}

// ---------------------------------------------------------------------------
// Ops
// ---------------------------------------------------------------------------

export const RequestLinkInput = z.object({
  email: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v : "")),
});

/**
 * POST /api/portal/request-link { email }: emails a one-time sign-in link to a client. The answer
 * is the same whether or not the address belongs to a client.
 */
export const requestLink = defineOp({
  access: "public",
  input: RequestLinkInput,
  run: (ctx, input) => {
    const generic = { ok: true as const, message: GENERIC_LINK_MESSAGE };
    const email = normalizeEmail(input.email);
    if (!email) throw new OpError(400, "Enter a valid email address.");

    // Kept in the database, so a restart of the Durable Object doesn't reset them.
    const byIp = durableRateLimit(
      ctx.sqlite,
      `portal-link-ip:${rateLimitIp(ctx.request.clientIp)}`,
      5,
      FIFTEEN_MIN,
    );
    if (!byIp.allowed)
      throw new OpError(429, `Too many sign-in requests. ${retryAfterText(byIp.retryAfterMs)}`);
    // Per address: quietly stop sending, so the limit says nothing about whether the account exists.
    if (!durableRateLimit(ctx.sqlite, `portal-link-email:${email}`, 3, ONE_HOUR).allowed)
      return generic;

    // Install-wide problems are reported the same way for every address.
    if (!isEmailConfigured(ctx.db)) throw new EmailNotConfiguredError(ctx.db);
    const base = emailLinkBase(ctx.env, ctx.request, false);
    if (!base) {
      console.warn(
        `[${APP_NAME}] Client portal sign-in requested but APP_URL is not set, so no link can be emailed.`,
      );
      throw new OpError(503, "Client sign-in links are not available: APP_URL is not set.");
    }

    const matches = clientsForEmail(ctx, email).slice(0, MAX_CLIENTS_PER_EMAIL);
    if (matches.length === 0) return generic;

    const links = matches.map((client) => {
      const { token } = createClientPortalLinkToken(ctx.sqlite, client.sourceId, email);
      return { client, url: `${base}${portalPath(ctx.sqlite)}#token=${encodeURIComponent(token)}` };
    });
    const businessName = getBusinessProfile(ctx.db).name || APP_NAME;
    const linkText =
      links.length === 1
        ? links[0].url
        : // A client's name can be what a buyer typed at a checkout link: one line, no links, or
          // just the link's number.
          links
            .map(
              (l, i) => `${emailSafeName(clientDisplayName(l.client)) ?? `${i + 1}.`}:\n${l.url}`,
            )
            .join("\n\n");
    // In the (first) client's language, like the documents they're sent.
    const t = localeTranslator(clientDocumentLocale(ctx.db, links[0].client.sourceId));
    const body = [
      t("emailGreetingNoName"),
      t(links.length === 1 ? "portalSignInIntro" : "portalSignInIntroMany", {
        business: businessName,
      }),
      linkText,
      t("portalSignInExpiry"),
      businessName,
    ].join("\n\n");

    // Sent after the response, so a request for a real client answers as fast as one for an
    // unknown address. Straight through the transport, not sendEmail(): the sign-in link must not
    // be stored in the sent-email log, where staff could read and use it.
    const config = resolveEmailTransportConfig(ctx.db);
    const transport = createEmailTransport(config);
    const from = config.from;
    if (transport && from) {
      runAfterResponse(ctx.services, "Client portal sign-in email", () =>
        transport.send({
          from,
          fromName: config.fromName,
          replyTo: config.replyTo,
          to: [email],
          cc: [],
          subject: t("portalSignInSubject", { business: businessName }),
          body,
        }),
      );
    }
    for (const { client } of links) {
      ctx.services.recordEvent("client_portal.link_requested", "client-portal", {
        clientSourceId: client.sourceId,
      });
    }
    return generic;
  },
});

export const VerifyLinkInput = z.object({
  token: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" ? v.trim() : "")),
});

/** POST /api/portal/verify { token }: trades a sign-in link for a client session cookie. */
export const verifyLink = defineOp({
  access: "public",
  input: VerifyLinkInput,
  run: (ctx, { token }) => {
    const limit = durableRateLimit(
      ctx.sqlite,
      `portal-verify-ip:${rateLimitIp(ctx.request.clientIp)}`,
      20,
      FIFTEEN_MIN,
    );
    if (!limit.allowed)
      throw new OpError(429, `Too many attempts. ${retryAfterText(limit.retryAfterMs)}`);
    if (!token) throw new OpError(400, INVALID_LINK);
    const consumed = consumeClientPortalLinkToken(ctx.sqlite, token);
    if (!consumed) throw new OpError(400, INVALID_LINK);
    const access = activeClientFor(ctx, consumed.clientSourceId, consumed.email);
    if (!access) throw new OpError(400, INVALID_LINK);
    const { client, role } = access;
    const level = access.access;

    // A stale portal session in this browser is replaced, never reused.
    const previous = parseClientPortalCookie(ctx.request.cookie, portalCookieName(ctx));
    if (previous) revokeClientPortalSession(ctx.sqlite, previous);
    const created = createClientPortalSession(
      ctx.sqlite,
      client.sourceId,
      consumed.email,
      ctx.request.userAgent,
    );
    setPortalCookie(
      ctx,
      encodeURIComponent(created.token),
      Math.floor(CLIENT_PORTAL_SESSION_TTL_MS / 1000),
    );
    if (role === "member") {
      ctx.db
        .update(clientPortalMembers)
        .set({ lastSignInAt: new Date().toISOString() })
        .where(
          and(
            eq(clientPortalMembers.clientSourceId, client.sourceId),
            eq(clientPortalMembers.email, consumed.email),
          ),
        )
        .run();
    }
    ctx.services.recordEvent("client_portal.login", "client-portal", {
      clientSourceId: client.sourceId,
    });
    return sessionPayload(ctx, { client, role, access: level, email: consumed.email });
  },
});

function sessionPayload(
  ctx: OpContext,
  who: { client: ClientRow; role: PortalRole; access: PortalAccess; email: string } | null,
) {
  if (!who) {
    // Anyone can ask, with no token: only what the sign-in page shows, never the business's
    // address, phone, email or tax numbers.
    const b = publicBusiness(ctx);
    return {
      ok: true as const,
      authenticated: false as const,
      business: {
        name: b.name,
        logoUrl: b.logoUrl,
        accentColor: b.accentColor,
        locale: b.locale,
        dateFormat: b.dateFormat,
      },
    };
  }
  return {
    ok: true as const,
    authenticated: true as const,
    client: { name: clientDisplayName(who.client), email: who.email },
    // Only the client's own addresses manage the client's portal team.
    canManageTeam: who.role === "holder",
    // "documents": a team member who sees invoices and estimates only (#555).
    access: who.access,
    business: publicBusiness(ctx),
    // The client's language, for pages that have nothing else to go by (an agreement not found).
    documentLocale: clientDocumentLocale(ctx.db, who.client.sourceId),
  };
}

/** GET /api/portal/session: who is signed in to the client portal (if anyone). */
export const portalSession = defineOp({
  access: "public",
  run: (ctx) => {
    publicRateLimit(ctx, "portal-session");
    const auth = portalAuth(ctx);
    if (!auth && parseClientPortalCookie(ctx.request.cookie, portalCookieName(ctx)))
      clearPortalCookie(ctx);
    return sessionPayload(
      ctx,
      auth
        ? { client: auth.client, role: auth.role, access: auth.access, email: auth.session.email }
        : null,
    );
  },
});

/** POST /api/portal/logout: ends the client portal session. Never touches a staff session. */
export const portalLogout = defineOp({
  access: "public",
  run: (ctx) => {
    const token = parseClientPortalCookie(ctx.request.cookie, portalCookieName(ctx));
    if (token) revokeClientPortalSession(ctx.sqlite, token);
    clearPortalCookie(ctx);
    return { ok: true as const, authenticated: false as const };
  },
});

const isDraftStatus = (...values: Array<string | null | undefined>) =>
  values.some((v) => lc(v) === "draft");

function addTo(map: Map<string, number>, currency: string, minor: number) {
  if (minor === 0) return;
  map.set(currency, (map.get(currency) ?? 0) + minor);
}

const totalsList = (map: Map<string, number>) =>
  [...map.entries()]
    .filter(([, minor]) => minor !== 0)
    .map(([currencyCode, minor]) => ({ currencyCode, amount: fromThousandths(minor) }));

/**
 * GET /api/portal/documents: the signed-in client's invoices, estimates, payments and credits.
 * Drafts and deleted records are never shown. Each invoice and estimate links to its share page.
 */
export const portalDocuments = defineOp({
  access: "public",
  run: (ctx) => {
    publicRateLimit(ctx, "portal-docs", 60);
    const { client, session, access } = requirePortalAuth(ctx);
    // A team member limited to invoices and estimates (#555) sees those, without paying in the
    // portal, payments, credits or projects.
    const full = access === "full";
    const { db, sqlite } = ctx;
    const clientId = client.sourceId;
    const fallbackCurrency = client.currencyCode || getBusinessProfile(db).currency || "USD";

    const invoiceRows = db
      .select()
      .from(invoices)
      .where(eq(invoices.clientSourceId, clientId))
      .orderBy(desc(invoices.createDate), desc(invoices.id))
      .all()
      .filter((inv) => !isDeleted(inv) && !isInvoiceDraft(inv));
    const outstanding = new Map<string, number>();
    const stripeConfig = full ? getStripeCheckoutConfig(ctx) : null;
    const onlinePayment = Boolean(stripeConfig);
    const invoiceList = invoiceRows.map((inv) => {
      const currencyCode = inv.currencyCode || fallbackCurrency;
      // In thousandths, so totals across invoices add up whatever the currency (#460).
      const outstandingMinor = toThousandths(
        formatCurrencyMinor(Math.max(0, invoiceOutstandingMinor(inv)), inv.currencyCode),
      );
      addTo(outstanding, currencyCode, outstandingMinor);
      // A member limited to invoices and estimates gets the invoice's limited link, whose page
      // leaves out the payment records.
      const token = getOrCreatePublicToken(
        sqlite,
        full ? "invoice" : "invoice_limited",
        inv.sourceId,
      );
      // A currency the Stripe account can't charge isn't payable here (#461); its page says why.
      const currencyUnsupported =
        onlinePayment && isInvoicePayable(inv) && !stripeCanCharge(db, stripeConfig, currencyCode);
      const payable = onlinePayment && isInvoicePayable(inv) && !currencyUnsupported;
      const choices = payable ? invoicePaymentChoices(ctx, inv) : null;
      return {
        // The share token identifies the invoice when paying several at once.
        token,
        payable,
        unpayableReason: currencyUnsupported ? CURRENCY_UNSUPPORTED : null,
        // What may be paid on it: the balance, the deposit still due, or (partial payments on) an amount between.
        payment: choices
          ? {
              allowPartial: choices.allowPartial,
              minimum: formatCurrencyMinor(choices.minimumMinor, inv.currencyCode),
              depositDue:
                choices.depositDueMinor > 0
                  ? formatCurrencyMinor(choices.depositDueMinor, inv.currencyCode)
                  : null,
              // A payment schedule's next installment: what's owed on it now.
              installmentDue: choices.installment
                ? formatCurrencyMinor(choices.installment.dueMinor, inv.currencyCode)
                : null,
            }
          : null,
        invoiceNumber: inv.invoiceNumber ?? "",
        status: inv.v3Status ?? inv.displayStatus ?? inv.status ?? "",
        createDate: inv.createDate ?? "",
        dueDate: inv.dueDate ?? "",
        amount: fromThousandths(toThousandths(inv.amount)),
        paidAmount: fromThousandths(toThousandths(inv.paidAmount)),
        outstanding: fromThousandths(outstandingMinor),
        currencyCode,
        url: `/view/invoice/${token}`,
      };
    });

    const estimateList = db
      .select()
      .from(estimates)
      .where(eq(estimates.clientSourceId, clientId))
      .orderBy(desc(estimates.createDate), desc(estimates.id))
      .all()
      .filter(
        (est) =>
          !isDeleted(est) &&
          !isDraftStatus(est.status, est.uiStatus, est.displayStatus, est.v3Status),
      )
      .map((est) => ({
        token: getOrCreatePublicToken(sqlite, "estimate", est.sourceId),
        estimateNumber: est.estimateNumber ?? "",
        status: est.uiStatus ?? est.v3Status ?? est.displayStatus ?? est.status ?? "",
        isProposal: Boolean(est.isProposal),
        createDate: est.createDate ?? "",
        amount: fromThousandths(toThousandths(est.amount)),
        currencyCode: est.currencyCode || fallbackCurrency,
        url: `/view/estimate/${getOrCreatePublicToken(sqlite, "estimate", est.sourceId)}`,
      }));

    // Payments on this client's visible invoices, plus payments recorded against the client directly.
    const invoiceNumbers = new Map(invoiceRows.map((inv) => [inv.sourceId, inv.invoiceNumber]));
    const invoiceIds = [...invoiceNumbers.keys()];
    const paymentRows = !full
      ? []
      : db
          .select()
          .from(payments)
          .where(
            and(
              sql`${payments.visibilityState} IS NOT 1`,
              or(
                inJsonArray(payments.invoiceSourceId, invoiceIds),
                and(
                  sql`coalesce(${payments.invoiceSourceId}, '') = ''`,
                  eq(payments.clientSourceId, clientId),
                ),
              ),
            ),
          )
          .orderBy(desc(payments.date), desc(payments.id))
          .all();
    const paymentList = paymentRows.map((p) => ({
      date: p.date ?? "",
      amount: fromThousandths(toThousandths(p.amount)),
      currencyCode: p.currencyCode || fallbackCurrency,
      type: p.type ?? "",
      invoiceNumber: p.invoiceSourceId ? (invoiceNumbers.get(p.invoiceSourceId) ?? "") : "",
      // What of an online payment was refunded (#699): a refunded payment isn't just "0.00".
      refunded:
        isRecord(p.rawJson) && toThousandths(p.rawJson.refunded_amount as string | undefined) > 0
          ? fromThousandths(toThousandths(p.rawJson.refunded_amount as string))
          : null,
    }));

    const creditBalance = new Map<string, number>();
    const creditRows = full
      ? db
          .select()
          .from(creditNotes)
          .where(eq(creditNotes.clientSourceId, clientId))
          .orderBy(desc(creditNotes.date), desc(creditNotes.id))
          .all()
      : [];
    const creditList = creditRows
      .filter((c) => !isDeleted(c) && !isDraftStatus(c.status, c.displayStatus, c.v3Status))
      .map((c) => {
        const currencyCode = c.currencyCode || fallbackCurrency;
        const remainingMinor = Math.max(0, toThousandths(c.remainingAmount));
        addTo(creditBalance, currencyCode, remainingMinor);
        return {
          creditNumber: c.creditNumber ?? "",
          date: c.date ?? "",
          description: c.description ?? "",
          amount: fromThousandths(toThousandths(c.amount)),
          remaining: fromThousandths(remainingMinor),
          currencyCode,
          status: c.v3Status ?? c.displayStatus ?? c.status ?? "",
        };
      });

    return {
      ok: true as const,
      data: {
        // currencyCode: what an empty total (no balance, no credit) is shown in.
        client: { name: clientDisplayName(client), currencyCode: fallbackCurrency },
        business: publicBusiness(ctx),
        onlinePayment,
        // The client's language, for the portal's words (see shared/document-i18n.ts).
        documentLocale: clientDocumentLocale(db, clientId),
        totals: { outstanding: totalsList(outstanding), credit: totalsList(creditBalance) },
        invoices: invoiceList,
        estimates: estimateList,
        payments: paymentList,
        credits: creditList,
        // Projects the client was invited to: their discussion and files.
        projects: (full ? clientProjects(ctx, clientId) : []).map((p) => ({
          id: p.sourceId,
          title: p.title ?? "",
          description: p.description ?? "",
          dueDate: p.dueDate ?? "",
          complete: Boolean(p.complete),
          files: portalFiles(ctx, p, session.email),
        })),
      },
    };
  },
});

export const PortalProjectFileInput = z.object({
  projectSourceId: z.string().min(1).max(200),
  fileSourceId: z.string().min(1).max(300),
});

/**
 * GET /api/portal/projects/:projectSourceId/files/:fileSourceId: a file of a project the signed-in
 * client was invited to. Any other project or file answers 404.
 */
export const portalProjectFile = defineOp({
  access: "public",
  input: PortalProjectFileInput,
  run: (ctx, { projectSourceId, fileSourceId }) => {
    publicRateLimit(ctx, "portal-files", 60);
    const { client } = requireFullPortalAccess(ctx);
    const project = clientProject(ctx, client.sourceId, projectSourceId);
    if (!project) throw new OpError(404, "Project not found");
    assertClientSeesFile(ctx, project, fileSourceId);
    return readDocumentAttachment(ctx, "project", project.sourceId, fileSourceId);
  },
});

/** Where that file is stored, for the route to stream it from R2. Same checks as `portalProjectFile`. */
export const portalProjectFileLocate = defineOp({
  access: "public",
  input: PortalProjectFileInput,
  run: (ctx, { projectSourceId, fileSourceId }) => {
    publicRateLimit(ctx, "portal-files", 60);
    const { client } = requireFullPortalAccess(ctx);
    const project = clientProject(ctx, client.sourceId, projectSourceId);
    if (!project) throw new OpError(404, "Project not found");
    assertClientSeesFile(ctx, project, fileSourceId);
    return locateDocumentAttachment(ctx, "project", project.sourceId, fileSourceId);
  },
});

/**
 * The project's files a client sees: the team's, and the ones this client shared. A file another
 * client shared (before the project moved to this one) stays with the team.
 */
function clientProjectFiles(
  ctx: Pick<OpContext, "db">,
  projectSourceId: string,
  clientSourceId: string,
) {
  return listDocumentAttachments(ctx.db, "project", projectSourceId).filter(
    (a) => !a.uploadedByClient || a.uploadedByClient === clientSourceId,
  );
}

/** 404 for a file of the project the client doesn't see (see `clientProjectFiles`). */
function assertClientSeesFile(
  ctx: Pick<OpContext, "db">,
  project: { sourceId: string; clientSourceId: string | null },
  fileSourceId: string,
) {
  const seen = clientProjectFiles(ctx, project.sourceId, project.clientSourceId ?? "").some(
    (a) => a.fileSourceId === fileSourceId,
  );
  if (!seen) throw new OpError(404, "File not found");
}

/** The client-facing list of a project's files: which ones this person shared (and may remove). */
function portalFiles(
  ctx: Pick<OpContext, "db">,
  project: { sourceId: string; clientSourceId: string | null },
  email: string,
) {
  return clientProjectFiles(ctx, project.sourceId, project.clientSourceId ?? "").map((a) => ({
    ...attachmentDto(a),
    mine: Boolean(a.uploadedByClient) && a.uploadedByEmail === email,
  }));
}

/** Files an invited client can add to one project per hour, and from one address per 10 minutes. */
export const PORTAL_PROJECT_UPLOADS_PER_HOUR = 30;
const PORTAL_UPLOADS_PER_IP = 10;

export const PortalProjectUploadInput = z.object({
  projectSourceId: z.string().min(1).max(200),
  filename: z.string().max(500),
  bytes: z.instanceof(Uint8Array),
  /** Uploaded to go with a discussion post: the post's email tells the team, not one per file. */
  forPost: z.boolean().optional(),
});

/** The signed-in client's invited project, with the upload rate limits counted. */
function portalUploadTarget(ctx: OpContext, projectSourceId: string) {
  publicRateLimit(ctx, "portal-files", 60);
  const { client, session } = requireFullPortalAccess(ctx);
  const project = clientProject(ctx, client.sourceId, projectSourceId);
  if (!project) throw new OpError(404, "Project not found");
  if (
    !rateLimit(
      ctx.sqlite,
      `portal-upload-ip:${rateLimitIp(ctx.request.clientIp)}`,
      PORTAL_UPLOADS_PER_IP,
      10 * 60 * 1000,
    ) ||
    !rateLimit(
      ctx.sqlite,
      `portal-upload-project:${project.sourceId}`,
      PORTAL_PROJECT_UPLOADS_PER_HOUR,
      ONE_HOUR,
    )
  )
    throw new OpError(429, "Too many uploads. Please wait a few minutes.", {
      code: "rate_limited",
    });
  return { client, session, project };
}

/** The team hears about a file the client shared, unless it came with a post (that email lists it). */
function clientFileAdded(
  ctx: OpContext,
  target: { client: ClientRow; session: { email: string }; project: { sourceId: string } },
  file: { sourceId: string; filename: string },
  forPost: boolean | undefined,
) {
  ctx.services.recordEvent(
    forPost ? "project.client_file_attached" : "project.client_file_added",
    "client-portal",
    {
      projectSourceId: target.project.sourceId,
      clientSourceId: target.client.sourceId,
      fileSourceId: file.sourceId,
      filename: file.filename,
      authorName: clientDisplayName(target.client),
      authorEmail: target.session.email,
    },
  );
}

/** The portal's answer to an upload: the project's files, and the one just added. */
function portalUploadResult(
  ctx: OpContext,
  project: { sourceId: string; clientSourceId: string | null },
  email: string,
  fileSourceId: string,
) {
  const list = portalFiles(ctx, project, email);
  return {
    ok: true as const,
    data: list,
    file: list.find((f) => f.fileSourceId === fileSourceId) ?? null,
  };
}

/**
 * POST /api/portal/projects/:projectSourceId/files: an invited client shares a file on the project
 * (FreshBooks: clients post files in a project's discussion). The same checks as the team's uploads
 * (size, type sniffed from the bytes, the project's file limit), rate limited, and the owners are
 * emailed (Settings → Notifications → "A client comments…"). Files up to 10 MB come in one call;
 * bigger ones are streamed to R2 by the route (`portalProjectFileUploadStart` / `…Finish`).
 */
export const portalProjectFileUpload = defineOp({
  access: "public",
  input: PortalProjectUploadInput,
  run: async (ctx, { projectSourceId, filename, bytes, forPost }) => {
    const target = portalUploadTarget(ctx, projectSourceId);
    const { client, session, project } = target;
    assertProjectHasRoom(ctx, project.sourceId);
    const file = await storeUpload(
      ctx,
      {
        filename,
        bytes,
        entityType: "project",
        entitySourceId: project.sourceId,
        relation: DOCUMENT_ATTACHMENT_RELATION,
      },
      { uploadedByClient: client.sourceId, uploadedByEmail: session.email },
      { projectFile: true },
    );
    const fileSourceId = String(file.sourceId);
    clientFileAdded(
      ctx,
      target,
      { sourceId: fileSourceId, filename: file.originalFilename || filename },
      forPost,
    );
    ctx.setStatus(201);
    return portalUploadResult(ctx, project, session.email, fileSourceId);
  },
});

const PortalProjectRef = z.object({ projectSourceId: z.string().min(1).max(200) });

/** Streamed upload, step 1 (src/server/project-file-upload.ts): may this client add it, and where does it go. */
export const portalProjectFileUploadStart = defineOp({
  access: "public",
  input: PortalProjectRef.merge(ProjectUploadStartFields),
  run: (ctx, { projectSourceId, ...input }) => {
    const { project } = portalUploadTarget(ctx, projectSourceId);
    return startProjectUpload(ctx, project.sourceId, input);
  },
});

/** Streamed upload, step 2: the bytes are in storage; record the file on the project. */
export const portalProjectFileUploadFinish = defineOp({
  access: "public",
  input: PortalProjectRef.merge(ProjectUploadFinishFields).extend({
    forPost: z.boolean().optional(),
  }),
  run: async (ctx, { projectSourceId, forPost, ...input }) => {
    publicRateLimit(ctx, "portal-files", 60);
    const { client, session } = requireFullPortalAccess(ctx);
    const project = clientProject(ctx, client.sourceId, projectSourceId);
    if (!project) throw new OpError(404, "Project not found");
    const fileSourceId = await finishProjectUpload(ctx, project.sourceId, input, {
      uploadedByClient: client.sourceId,
      uploadedByEmail: session.email,
    });
    // The name as stored (displayFilename: one line, at most 120 characters), as the one-call
    // upload passes it, not the raw name the browser sent.
    const stored = ctx.db
      .select({ originalFilename: files.originalFilename })
      .from(files)
      .where(eq(files.sourceId, fileSourceId))
      .get();
    clientFileAdded(
      ctx,
      { client, session, project },
      { sourceId: fileSourceId, filename: stored?.originalFilename || "" },
      forPost,
    );
    ctx.setStatus(201);
    return portalUploadResult(ctx, project, session.email, fileSourceId);
  },
});

/**
 * DELETE /api/portal/projects/:projectSourceId/files/:fileSourceId: a client removes a file they
 * shared. The team's files, and files someone else at the client shared, can't be removed here.
 */
export const portalProjectFileDelete = defineOp({
  access: "public",
  input: PortalProjectFileInput,
  run: async (ctx, { projectSourceId, fileSourceId }) => {
    publicRateLimit(ctx, "portal-files", 60);
    const { client, session } = requireFullPortalAccess(ctx);
    const project = clientProject(ctx, client.sourceId, projectSourceId);
    if (!project) throw new OpError(404, "Project not found");
    const file = clientProjectFiles(ctx, project.sourceId, client.sourceId).find(
      (a) => a.fileSourceId === fileSourceId,
    );
    if (!file) throw new OpError(404, "File not found");
    if (file.uploadedByClient !== client.sourceId || file.uploadedByEmail !== session.email)
      throw new OpError(403, "You can only remove files you shared.", { code: "not_yours" });
    const { storageKey } = detachDocumentAttachment(
      ctx.db,
      "project",
      project.sourceId,
      fileSourceId,
    );
    if (storageKey && ctx.storage.delete)
      await ctx.storage.delete(storageKey).catch(() => undefined);
    ctx.services.recordEvent("project.client_file_removed", "client-portal", {
      projectSourceId: project.sourceId,
      clientSourceId: client.sourceId,
      fileSourceId,
      // Named in the owner's bell ("Acme Inc. removed a file from Website").
      filename: file.filename,
    });
    return { ok: true as const, data: portalFiles(ctx, project, session.email) };
  },
});

export const PortalInviteInput = z.object({ sourceId: z.string().min(1).max(200) });

/** Staff-initiated portal / project invitations allowed per client per window. */
export const CLIENT_PORTAL_INVITE_LIMIT = 5;
export const CLIENT_PORTAL_INVITE_WINDOW_MS = ONE_HOUR;

export function assertClientPortalInviteRateLimit(ctx: OpContext, clientSourceId: string): void {
  const limit = durableRateLimit(
    ctx.sqlite,
    `client-portal-invite:${clientSourceId}`,
    CLIENT_PORTAL_INVITE_LIMIT,
    CLIENT_PORTAL_INVITE_WINDOW_MS,
  );
  if (!limit.allowed) {
    const retryAfterSeconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
    throw new OpError(
      429,
      `Too many portal invitations sent to this client. ${retryAfterText(limit.retryAfterMs)}`,
      { retryAfterSeconds },
    );
  }
}

/**
 * POST /api/clients/:sourceId/portal-invite: emails the client a one-time link to their client
 * account (FreshBooks invites clients to create an account from the documents they're sent). Owners
 * and admins only. The link works once and expires in 7 days; the email is sent straight through the
 * transport, and the copy kept in the client's email history has the link left out, so nobody on
 * the team can sign in as the client.
 */
export const portalInvite = defineOp({
  access: "session",
  input: PortalInviteInput,
  run: async (ctx, { sourceId }) => {
    const auth = sessionOf(ctx);
    if (auth.member.role !== "owner" && auth.member.role !== "admin")
      throw new OpError(403, "Only owners and admins can send portal invites");
    const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
    if (!client || isDeleted(client)) throw new OpError(404, "Client not found");
    assertVisible(ctx, "clients", client);
    const { email } = await emailClientSignInLink(ctx, client, {
      templateId: "portal_invite",
      entityType: "client_portal_invite",
      what: "a portal invite",
    });
    ctx.services.recordEvent("client_portal.invite_sent", "domain-api", {
      userSourceId: auth.userSourceId,
      clientSourceId: client.sourceId,
    });
    return { ok: true as const, email };
  },
});

/**
 * Emails the client a one-time link to their client account (7 days), with a template from
 * Settings → Email (the built-in text in the client's language, or the business's own, which must
 * keep the link). The email goes straight through the transport; the copy kept in the client's
 * email history has the link left out, so nobody on the team can sign in as the client. Throws
 * when the client has no email, email isn't set up, or it couldn't be delivered.
 */
export async function emailClientSignInLink(
  ctx: OpContext,
  client: ClientRow,
  opts: {
    templateId: "portal_invite" | "card_request" | "project_invite";
    entityType: string;
    /** "a portal invite": for the error messages. */
    what: string;
    /** Added to /portal, before the link's fragment (`?card=add`). */
    query?: string;
    /**
     * Card requests: the card or bank account already on file ("Visa ending 4242"). The built-in
     * text then asks the client to update it, and custom templates get it as {{saved_method}}.
     */
    savedMethod?: string | null;
    /** Project invites: the project's name ({{project}}). */
    projectTitle?: string;
    /** What the email-history row points at (default: the client). */
    entitySourceId?: string;
  },
): Promise<{ email: string; sentAt: string }> {
  const email = normalizeEmail(client.email);
  if (!email)
    throw new OpError(400, `Add an email address to this client before sending ${opts.what}.`);
  if (isActiveTeamEmail(ctx.db, email))
    throw new OpError(
      400,
      "Team member email addresses can't be sent client portal sign-in links.",
    );
  // An owner sending an explicit portal invite or card request authorizes the client's
  // primary email as an account holder if it was previously restricted.
  if (
    ctx.session?.member.role === "owner" &&
    isRecord(client.rawJson) &&
    client.rawJson.portalRestricted === true
  ) {
    const updatedRaw = { ...client.rawJson };
    delete updatedRaw.portalRestricted;
    ctx.db
      .update(clients)
      .set({ rawJson: updatedRaw })
      .where(eq(clients.sourceId, client.sourceId))
      .run();
    const primary = ctx.db
      .select()
      .from(clientContacts)
      .where(
        and(eq(clientContacts.clientSourceId, client.sourceId), eq(clientContacts.isPrimary, true)),
      )
      .get();
    if (primary && isRecord(primary.rawJson) && primary.rawJson.portalRestricted === true) {
      const updatedPrimaryRaw = { ...primary.rawJson };
      delete updatedPrimaryRaw.portalRestricted;
      ctx.db
        .update(clientContacts)
        .set({ rawJson: updatedPrimaryRaw })
        .where(eq(clientContacts.id, primary.id))
        .run();
    }
  }
  if (!isEmailConfigured(ctx.db)) throw new EmailNotConfiguredError(ctx.db);
  const base = emailLinkBase(ctx.env, ctx.request, false);
  if (!base)
    throw new OpError(
      503,
      "Set APP_URL first: the email links to your Freshbos address, and it isn't known yet.",
    );
  const config = resolveEmailTransportConfig(ctx.db);
  const transport = createEmailTransport(config);
  if (!transport || !config.from) throw new EmailNotConfiguredError(ctx.db);
  if (opts.templateId === "portal_invite" || opts.templateId === "project_invite") {
    assertClientPortalInviteRateLimit(ctx, client.sourceId);
  }

  const businessName = getBusinessProfile(ctx.db).name || APP_NAME;
  const { token } = createClientPortalLinkToken(
    ctx.sqlite,
    client.sourceId,
    email,
    CLIENT_PORTAL_INVITE_TTL_MS,
  );
  const settings = readSettings(ctx.db) as Record<string, unknown>;
  const template = resolveEmailTemplate(settings, opts.templateId);
  const firstName = client.firstName?.trim();
  const clientName =
    client.organization || [client.firstName, client.lastName].filter(Boolean).join(" ") || "";
  const custom = Boolean(template.body.trim());
  const docLocale = clientDocumentLocale(ctx.db, client.sourceId);
  const builtIn = defaultClientEmail({
    language: docLocale.language,
    quotes: docLocale.quotes,
    kind: opts.templateId,
    hasName: Boolean(firstName),
    hasSavedMethod: Boolean(opts.savedMethod),
  });
  const vars = (link: string): Record<string, string> => ({
    client_first_name: firstName || clientName,
    client_name: clientName,
    company_name: businessName,
    business_name: businessName,
    account_link: `${base}${portalPath(ctx.sqlite)}`,
    sign_in_link: link,
    saved_method: opts.savedMethod ?? "",
    project: opts.projectTitle ?? "",
    signature: template.effectiveSignature || (custom ? "" : businessName),
  });
  const compose = (link: string) => {
    const bodyTemplate = custom ? template.body : builtIn.body;
    let body = fillEmailTemplate(bodyTemplate, vars(link));
    if (custom && !usesField(bodyTemplate, "sign_in_link")) body = `${body}\n\n${link}`;
    if (custom && !usesField(bodyTemplate, "signature"))
      body = appendSignature(body, template.effectiveSignature);
    return body;
  };
  const subject = fillEmailTemplate(
    template.subject.trim() ? template.subject : builtIn.subject,
    vars(""),
  )
    .replaceAll(/\s+/g, " ")
    .slice(0, 300);

  const sentAt = new Date().toISOString();
  let status: "sent" | "failed" = "sent";
  let errorMessage: string | null = null;
  try {
    await transport.send({
      from: config.from,
      fromName: config.fromName,
      replyTo: parseAddress(template.effectiveReplyTo) ?? config.replyTo,
      to: [email],
      cc: [],
      subject,
      body: compose(
        `${base}${portalPath(ctx.sqlite, opts.query ?? "")}#token=${encodeURIComponent(token)}`,
      ),
    });
  } catch (err) {
    status = "failed";
    errorMessage = err instanceof Error ? err.message : String(err);
  }
  const emailSourceId = `email-${crypto.randomUUID()}`;
  ctx.db
    .insert(sentEmails)
    .values({
      sourceId: emailSourceId,
      clientSourceId: client.sourceId,
      entityType: opts.entityType,
      entitySourceId: opts.entitySourceId ?? client.sourceId,
      toEmail: email,
      ccEmail: null,
      subject,
      body: compose("[one-time sign-in link, not stored]"),
      status,
      sentAt,
      rawJson: {
        id: emailSourceId,
        entity_type: opts.entityType,
        status,
        sent_at: sentAt,
        provider: transport.provider,
        delivery_detail:
          status === "sent" ? `Delivered via ${transport.label}` : `Error: ${errorMessage}`,
      },
    })
    .run();
  if (status === "failed")
    throw new OpError(502, `The email couldn't be delivered: ${errorMessage}`);
  return { email, sentAt };
}

export const clientPortalOps = {
  "clients.portalInvite": portalInvite,
  "portal.requestLink": requestLink,
  "portal.verify": verifyLink,
  "portal.session": portalSession,
  "portal.logout": portalLogout,
  "portal.documents": portalDocuments,
  "portal.projectFile": portalProjectFile,
  "portal.projectFileUpload": portalProjectFileUpload,
  "portal.projectFileLocate": portalProjectFileLocate,
  "portal.projectFileUploadStart": portalProjectFileUploadStart,
  "portal.projectFileUploadFinish": portalProjectFileUploadFinish,
  "portal.projectFileDelete": portalProjectFileDelete,
} as const;
