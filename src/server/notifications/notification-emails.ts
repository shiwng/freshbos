/**
 * Notification emails, matching FreshBooks: the owner hears about online payments, failed automatic
 * charges, accepted estimates, recurring invoices and bank connections that stop working; clients
 * get a receipt when they pay, and an email when they're given a credit or refunded.
 *
 * Client emails follow their template (Settings → Email → Email templates, src/shared/email-templates.ts):
 * the built-in text in the client's language, or the business's own text sent as written.
 *
 * Links that open a client's documents without signing in (share links) are never stored: the
 * outbox holds a marker, the link is put in when the email is sent, and the copy in Sent Emails
 * says the link was left out (as portal invites do, src/server/ops/client-portal.ts).
 *
 * Reliable delivery without slowing down or failing the action that caused it:
 * - `queueNotificationEmails` runs inside `recordEvent` (src/server/app-context.ts), in the same
 *   transaction as the event. It writes the finished message to the `notification_emails` outbox
 *   under a dedupe key, so a retried Stripe webhook or alarm queues nothing new. It never throws.
 * - `deliverNotificationEmails` runs from the Durable Object alarm and sends what is queued through
 *   `sendEmail` (so every message lands in Sent Emails). A message is marked "sending" before it goes
 *   out and is never sent twice: if the alarm dies mid-send it is marked failed, not resent. Delivery
 *   errors are retried a few times with backoff.
 *
 * Nothing is queued while email isn't set up, or when the setting for that notification is off
 * (Settings → Notifications, the `notifications` settings section).
 *
 * Owner notifications also go to the owners' subscribed devices as push notifications (./push.ts),
 * queued here in the same way. Push follows each event's switch but not "all email notifications",
 * and needs no email setup.
 */
import { and, asc, eq, inArray, isNotNull, lte } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import {
  clients,
  creditNotes,
  agreements,
  agreementSigners,
  documentComments,
  estimates,
  invoices,
  notificationEmails,
  payments,
  projects,
  recurringProfiles,
  retainers,
} from "../../db/schema";
import { creditRefunds } from "../../shared/credits";
import { defaultClientEmail, documentTranslator } from "../../shared/document-i18n";
import {
  appendSignature,
  emailTemplateType,
  fillEmailTemplate,
  resolveEmailTemplate,
  usesField,
} from "../../shared/email-templates";
import type { EmailTemplateId } from "../../shared/email-templates";
import { portalUrlFor } from "../services/document-assets";
import { emailSafeName } from "../services/email-text";
import { portalPath } from "../business-context";
import { clientDocumentLocale } from "../document-locale";
import { APP_NAME, REPO_URL } from "../../shared/app-info";
import { APP_VERSION, compareVersions } from "../../shared/version";
import { localDateTimeISO } from "../../shared/business";

import { listTeamMembers } from "../services/auth-service";
import {
  EmailDeliveryError,
  formatEmailDate,
  isEmailConfigured,
  parseAddress,
  sendEmail,
} from "../services/email-service";
import { formatMoney, getBusinessProfile, readSettings } from "../settings-store";
import { cardLabel, getSavedCard } from "../payments/saved-cards";
import { chargeExtrasFor } from "../payments/refunds";
import { fromThousandths, toThousandths } from "../../shared/money";
import { isBankMethodType } from "../stripe";
import { hasPushSubscriptions, queueOwnerPushes } from "./push";
import { listDocumentAttachments } from "../repositories/files";
import { readAllUserPreferences } from "./preferences";
import { canSeeProject, clientAllowed, recordScopeFor } from "../services/record-scope";
import type { RecordScope } from "../services/record-scope";
import { ALL_MODULE_KEYS } from "../services/auth-service";
import type { ModuleKey } from "../services/auth-service";
import { moduleAllows } from "./event-modules";
import type { OwnerPush } from "./push";

/** Settings → Notifications. Stored in the `notifications` settings section. */
export type NotificationSettings = {
  enabled: boolean;
  invoicePaid: boolean;
  paymentFailed: boolean;
  estimateAccepted: boolean;
  /** A client signs or declines an agreement, or it needs the countersignature (#407). */
  agreementActivity: boolean;
  recurringInvoiceSent: boolean;
  invoiceDeliveryFailed: boolean;
  invoiceViewed: boolean;
  /** A client comments on an invoice. */
  clientComment: boolean;
  /** A client comments on an estimate (unset: follows `clientComment`, the one switch before #353). */
  estimateComment: boolean;
  /** A client posts in a project or shares a project file (unset: follows `clientComment`). */
  projectComment: boolean;
  bankConnectionBroken: boolean;
  /** A client hasn't viewed an invoice or estimate a week after it was sent (#570). */
  notViewed: boolean;
  /** An invoice becomes overdue with a balance left (#570). */
  invoiceOverdue: boolean;
  /**
   * Team members (any role): you're added to a project, or someone posts in a project you're on
   * (#571). Each member's own switch.
   */
  projectActivity: boolean;
  clientPaymentReceipt: boolean;
  /** Email the client when an automatic payment fails (and when it will be tried again). */
  clientPaymentFailed: boolean;
  clientRefund: boolean;
};

/** Owner notifications: each is also behind the `enabled` master switch. */
type OwnerSetting = Exclude<
  keyof NotificationSettings,
  "enabled" | "clientPaymentReceipt" | "clientPaymentFailed" | "clientRefund" | "projectActivity"
>;

/** The emails to clients: business-wide, not anyone's own switch. */
const CLIENT_KEYS = new Set<keyof NotificationSettings>([
  "clientPaymentReceipt",
  "clientPaymentFailed",
  "clientRefund",
]);

/** The switches each owner and admin sets for themselves (#569): all but the emails to clients. */
export const PERSONAL_NOTIFICATION_KEYS = (
  [
    "enabled",
    "invoicePaid",
    "paymentFailed",
    "estimateAccepted",
    "agreementActivity",
    "recurringInvoiceSent",
    "invoiceDeliveryFailed",
    "invoiceViewed",
    "notViewed",
    "invoiceOverdue",
    "clientComment",
    "estimateComment",
    "projectComment",
    "bankConnectionBroken",
    "projectActivity",
  ] as const
).filter((k) => !CLIENT_KEYS.has(k));

/** The switches every other team member has: their projects (#571), and all emails on or off. */
export const TEAM_NOTIFICATION_KEYS = ["enabled", "projectActivity"] as const;

/**
 * A member's own switches: what they set, else the business-wide value. The estimate and project
 * comment switches follow the member's own invoice comment switch until set, as the business ones do.
 */
export function userNotificationSettings(
  business: NotificationSettings,
  stored: Record<string, boolean>,
): NotificationSettings {
  const out = { ...business };
  for (const key of PERSONAL_NOTIFICATION_KEYS)
    if (typeof stored[key] === "boolean") out[key] = stored[key];
  if (typeof stored.estimateComment !== "boolean" && typeof stored.clientComment === "boolean")
    out.estimateComment = stored.clientComment;
  if (typeof stored.projectComment !== "boolean" && typeof stored.clientComment === "boolean")
    out.projectComment = stored.clientComment;
  return out;
}

export const MAX_ATTEMPTS = 3;
/** First retry after a delivery error; doubles for each further attempt. */
const RETRY_BASE_MS = 5 * 60 * 1000;
/** A message still "sending" after this long was cut off (the alarm died): it is not resent. */
const STUCK_SENDING_MS = 10 * 60 * 1000;
/** Messages sent per alarm run; the rest wait for the next run, which is scheduled right away. */
const BATCH = 20;

type Deps = { db: DatabaseClient; sqlite: SqliteDatabase; appUrl?: string | null };

type QueuedEmail = {
  dedupeKey: string;
  kind: string;
  recipient: "owner" | "client";
  toEmail: string;
  clientSourceId?: string | null;
  entityType?: string | null;
  entitySourceId?: string | null;
  subject: string;
  body: string;
};

const isRecord = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (v === undefined || v === null ? "" : String(v).trim());

export function readNotificationSettings(db: DatabaseClient): NotificationSettings {
  const all = readSettings(db) as Record<string, unknown>;
  const n = isRecord(all.notifications) ? all.notifications : {};
  const on = (key: keyof NotificationSettings, fallback: boolean) =>
    typeof n[key] === "boolean" ? (n[key] as boolean) : fallback;
  return {
    enabled: on("enabled", true),
    invoicePaid: on("invoicePaid", true),
    paymentFailed: on("paymentFailed", true),
    estimateAccepted: on("estimateAccepted", true),
    agreementActivity: on("agreementActivity", true),
    recurringInvoiceSent: on("recurringInvoiceSent", true),
    invoiceDeliveryFailed: on("invoiceDeliveryFailed", true),
    invoiceViewed: on("invoiceViewed", false),
    clientComment: on("clientComment", true),
    // One switch covered every comment before #353: an install that turned it off keeps them all off.
    estimateComment: on("estimateComment", on("clientComment", true)),
    projectComment: on("projectComment", on("clientComment", true)),
    bankConnectionBroken: on("bankConnectionBroken", true),
    notViewed: on("notViewed", true),
    invoiceOverdue: on("invoiceOverdue", true),
    projectActivity: on("projectActivity", true),
    clientPaymentReceipt: on("clientPaymentReceipt", true),
    clientPaymentFailed: on("clientPaymentFailed", true),
    clientRefund: on("clientRefund", true),
  };
}

// ---------------------------------------------------------------------------
// Queueing (inside recordEvent)
// ---------------------------------------------------------------------------

/** The events that can send a notification email. Everything else is ignored cheaply. */
const NOTIFYING_EVENTS = new Set([
  "invoice.paid",
  "invoices.paid_together",
  "checkout_link.paid",
  "payments.create",
  "payments.recorded_as_credit",
  "invoice.autobill_failed",
  "invoice.saved_charge_cleared",
  "invoice.autobill_retrying",
  "invoice.card_charge_failed",
  "client_portal.saved_method_charge_failed",
  "estimate.accepted",
  "agreements.signed",
  "agreements.declined",
  "agreements.awaiting_countersign",
  "agreements.completed",
  "recurring.invoice_sent",
  "recurring.send_failed",
  "recurring.error",
  "invoice.viewed",
  "document.comment_added",
  "creditNotes.create",
  "creditNotes.refund_credit",
  "payments.refunded",
  "banking.connection_broken",
  "backups.offsite_failed",
  "security.advisory_published",
  "security.release_announced",
  "project.client_file_added",
  "project.member_added",
  "invoice.not_viewed",
  "estimate.not_viewed",
  "invoice.overdue",
  "invoice.online_payment_declined",
]);

/**
 * Queues the notification emails an event calls for. Called by `recordEvent` for every event; never
 * throws, so a problem here can't undo or fail the action that recorded the event.
 */
export function queueNotificationEmails(
  deps: Deps,
  type: string,
  payload: Record<string, unknown>,
): number {
  if (!NOTIFYING_EVENTS.has(type)) return 0;
  try {
    const emailOn = isEmailConfigured(deps.db);
    const pushOn = hasPushSubscriptions(deps.sqlite);
    if (!emailOn && !pushOn) return 0;
    const pushes: OwnerPush[] = [];
    const messages = buildMessages(deps, type, payload, pushes);
    let queued = pushOn ? queueOwnerPushes(deps, pushes) : 0;
    if (!emailOn) return queued;
    const now = new Date().toISOString();
    for (const m of messages) {
      const res = deps.sqlite
        .prepare(
          `INSERT OR IGNORE INTO notification_emails
            (dedupe_key, kind, recipient, to_email, client_source_id, entity_type, entity_source_id,
             subject, body, status, attempts, next_attempt_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        )
        .run(
          m.dedupeKey,
          m.kind,
          m.recipient,
          m.toEmail,
          m.clientSourceId ?? null,
          m.entityType ?? null,
          m.entitySourceId ?? null,
          m.subject.slice(0, 300),
          m.body,
          now,
          now,
          now,
        ) as { changes?: number };
      queued += res.changes ?? 0;
    }
    return queued;
  } catch (err) {
    console.error(`[${APP_NAME}] Couldn't queue the notification email for ${type}`, err);
    return 0;
  }
}

/** The "paymentFailed" switch, as Settings → Notifications names it. */
const PAYMENT_FAILED_SETTING = "A payment with a saved card or bank account is declined";

/** Someone who may get owner or team notifications, with their own switches (#569). */
type Recipient = {
  /** Null for the business address used when no owner account has one. */
  userSourceId: string | null;
  email: string;
  firstName: string;
  /** An active owner or admin: gets the owner notifications. */
  admin: boolean;
  /** The account owner (or the business address): off-site backup failures (#911). */
  owner?: boolean;
  assignedProjectIds: string[];
  settings: NotificationSettings;
  /** What they may see: Client Access and their projects (src/server/services/record-scope.ts). */
  scope: RecordScope;
  /** Their role's modules: an event their bell hides isn't emailed or pushed either. */
  modules: Partial<Record<ModuleKey, boolean>>;
};

type Context = {
  deps: Deps;
  /** Every settings section, for the email templates. */
  all: Record<string, any>;
  /** The business-wide switches (the client emails, and anyone's switch they never set). */
  settings: NotificationSettings;
  businessName: string;
  signature: string;
  money: (amount: unknown, currency: unknown) => string;
  appLink: (path: string) => string | null;
  /** The client portal of this business (`?business=` for a business other than #1, #751). */
  portalLink: () => string | null;
  /** Active team members with an email address, each with their own switches. */
  members: Recipient[];
  /** Owner notifications as push messages, collected while the emails are built. */
  pushes: OwnerPush[];
  /** The event being told, for the module check (none for a draft such as the thank-you). */
  event: { type: string; payload: Record<string, unknown> } | null;
  /** The business's IANA timezone ("" for UTC): client email dates are its calendar days. */
  timeZone: string;
  /** Settings → Business → Date Format ("" is Automatic), for dates in client emails. */
  dateFormat: string;
};

/** The business address (no member account) has every module, as the owner. */
const ALL_MODULES: Partial<Record<ModuleKey, boolean>> = Object.fromEntries(
  ALL_MODULE_KEYS.map((k) => [k, true]),
);

/** The business address (no member account): sees everything, as the owner. */
const UNSCOPED: RecordScope = {
  expenses: "all",
  timeEntries: "all",
  projects: "all",
  projectsReadOnly: false,
  clients: "all",
  ownerIds: new Set(),
  userSourceId: "",
  assignedProjectIds: new Set(),
  clientAccess: null,
  managedProjectIds: new Set(),
};

function contextFor(deps: Deps, pushes: OwnerPush[], event: Context["event"] = null): Context {
  const profile = getBusinessProfile(deps.db);
  const all = readSettings(deps.db) as Record<string, any>;
  const base = text(deps.appUrl).replace(/\/+$/, "");
  const settings = readNotificationSettings(deps.db);
  const own = readAllUserPreferences(deps.sqlite);
  // The projects each member manages: they see those as if assigned.
  const managed = new Map<string, string[]>();
  for (const p of deps.db
    .select({ sourceId: projects.sourceId, manager: projects.projectManagerId })
    .from(projects)
    .where(isNotNull(projects.projectManagerId))
    .all()) {
    const list = managed.get(p.manager!) ?? [];
    list.push(p.sourceId);
    managed.set(p.manager!, list);
  }
  const members: Recipient[] = listTeamMembers(deps.db)
    .filter((m) => m.status === "Active")
    .map((m) => ({
      scope: recordScopeFor(m, [], managed.get(m.userSourceId) ?? []),
      modules: m.permissions.modules,
      userSourceId: m.userSourceId,
      email: parseAddress(m.email) ?? "",
      firstName: m.firstName,
      admin: m.role === "owner" || m.role === "admin",
      owner: m.role === "owner",
      assignedProjectIds: m.assignedProjectIds,
      settings: userNotificationSettings(settings, own.get(m.userSourceId) ?? {}),
    }))
    .filter((m) => m.email);
  // No owner account with an address (an import, a legacy install): the business address.
  const businessEmail = parseAddress(profile.email);
  if (!members.some((m) => m.admin) && businessEmail)
    members.push({
      userSourceId: null,
      email: businessEmail,
      firstName: "",
      admin: true,
      owner: true,
      assignedProjectIds: [],
      settings,
      scope: UNSCOPED,
      modules: ALL_MODULES,
    });
  return {
    deps,
    all,
    settings,
    businessName: profile.name || APP_NAME,
    signature: text(all.emails?.emailSignature),
    money: (amount, currency) =>
      formatMoney(Number(amount) || 0, text(currency) || profile.currency, profile.locale),
    appLink: (path) => (base ? `${base}${path}` : null),
    portalLink: () => (base ? `${base}${portalPath(deps.sqlite)}` : null),
    members,
    pushes,
    event,
    timeZone: profile.timezone,
    dateFormat: profile.dateFormat,
  };
}

function clientName(
  client: typeof clients.$inferSelect | undefined,
  fallback?: string | null,
): string {
  return (
    text(client?.organization) ||
    [client?.firstName, client?.lastName].filter(Boolean).join(" ") ||
    text(fallback) ||
    "Your client"
  );
}

function loadInvoice(db: DatabaseClient, sourceId: unknown) {
  const id = text(sourceId);
  if (!id) return undefined;
  return db.select().from(invoices).where(eq(invoices.sourceId, id)).get();
}

function loadClient(db: DatabaseClient, sourceId: string | null | undefined) {
  if (!sourceId) return undefined;
  return db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
}

/**
 * Owner emails, one per active owner and admin whose own switch for it is on (and their "all email
 * notifications" switch). The same notification is also collected as a push message (`push`: the
 * in-app path and a one-line summary) for the devices of each of them whose switch is on (#569).
 */
function toOwners(
  ctx: Context,
  setting: OwnerSetting,
  key: string,
  push: { path: string; summary: string },
  build: (owner: { firstName: string }) => Omit<QueuedEmail, "dedupeKey" | "recipient" | "toEmail">,
  /** An owner not to email: the one who did it (e.g. countersigned last). */
  except?: string | null,
): QueuedEmail[] {
  return toRecipients(
    ctx,
    ctx.members.filter((m) => m.admin),
    setting,
    key,
    push,
    build,
    except,
  );
}

/**
 * Team notifications (#571): emails and pushes to the given members, by their own "projectActivity"
 * switch. Same dedupe keys as the owners' emails, so a member who is also an admin hears once.
 */
function toTeam(
  ctx: Context,
  projectSourceId: string,
  userSourceIds: Iterable<string>,
  key: string,
  push: { path: string; summary: string },
  build: (owner: { firstName: string }) => Omit<QueuedEmail, "dedupeKey" | "recipient" | "toEmail">,
): QueuedEmail[] {
  const ids = new Set(userSourceIds);
  return toRecipients(
    ctx,
    // Only members who can open the project (assigned or managing it, or seeing every project).
    ctx.members.filter(
      (m) => m.userSourceId && ids.has(m.userSourceId) && canSeeProject(m.scope, projectSourceId),
    ),
    "projectActivity",
    key,
    push,
    build,
  );
}

function toRecipients(
  ctx: Context,
  candidates: Recipient[],
  setting: keyof NotificationSettings,
  key: string,
  push: { path: string; summary: string },
  build: (owner: { firstName: string }) => Omit<QueuedEmail, "dedupeKey" | "recipient" | "toEmail">,
  except?: string | null,
): QueuedEmail[] {
  const sample = build({ firstName: "" });
  // Client Access (Team → member): nobody hears about a client they can't see, as in their bell.
  const client = sample.clientSourceId ?? null;
  const wanting = candidates.filter(
    (m) =>
      m.settings[setting] &&
      clientAllowed(m.scope, client) &&
      (!ctx.event || moduleAllows(m.modules, ctx.event.type, ctx.event.payload)) &&
      (!except || m.email.toLowerCase() !== except.toLowerCase()),
  );
  if (!wanting.length) return [];
  const emailed = wanting.filter((m) => m.settings.enabled);
  const emails = emailed.map((m) => build(m));
  const userSourceIds = wanting.map((m) => m.userSourceId).filter((id): id is string => !!id);
  if (userSourceIds.length)
    ctx.pushes.push({
      key,
      kind: sample.kind,
      title: sample.subject,
      body: push.summary,
      url: push.path,
      userSourceIds,
    });
  return emails.map((email, i) => ({
    ...email,
    dedupeKey: `owner:${key}:${emailed[i].email.toLowerCase()}`,
    recipient: "owner" as const,
    toEmail: emailed[i].email,
  }));
}

function ownerBody(ctx: Context, owner: { firstName: string }, lines: string[], setting: string) {
  const settingsLink = ctx.appLink("/settings/notifications");
  return [
    owner.firstName ? `Hi ${owner.firstName},` : "Hi,",
    "",
    ...lines,
    "",
    "--",
    `${APP_NAME} for ${ctx.businessName}`,
    settingsLink
      ? `You're getting this email because "${setting}" is on in Settings → Notifications: ${settingsLink}`
      : `You're getting this email because "${setting}" is on in Settings → Notifications.`,
  ].join("\n");
}

function buildMessages(
  deps: Deps,
  type: string,
  p: Record<string, unknown>,
  pushes: OwnerPush[],
): QueuedEmail[] {
  const ctx = contextFor(deps, pushes, { type, payload: p });
  const { db } = deps;

  if (type === "invoice.paid" || type === "checkout_link.paid" || type === "payments.create") {
    // One charge for several invoices: told once, by invoices.paid_together (#721).
    if (type === "invoice.paid" && text(p.sharedCharge)) return [];
    return paymentMessages(ctx, type, p);
  }
  if (type === "invoices.paid_together") return sharedPaymentMessages(ctx, p);

  if (type === "payments.recorded_as_credit") {
    // An online payment for an invoice that was deleted (or can't take it) became client credit
    // (src/server/payments/unapplied-payment.ts). The owner decides: apply it or refund it.
    const client = loadClient(db, text(p.clientSourceId) || null);
    const who = clientName(client, text(p.organization));
    const number = text(p.invoiceNumber);
    const amount = ctx.money(p.amount, text(p.currencyCode));
    const gateway = text(p.gateway) || "online";
    const what = p.invoiceDeleted === true ? `deleted invoice ${number}` : `invoice ${number}`;
    const path = client ? `/clients/${client.sourceId}` : "/payments";
    const link = ctx.appLink(path);
    // The client paid and gets a receipt (FreshBooks emails one for every online payment) that
    // says where the money went: their credit, as the invoice was withdrawn.
    const out: QueuedEmail[] = [];
    const clientEmail = parseAddress(text(client?.email));
    if (client && clientEmail && ctx.settings.clientPaymentReceipt) {
      const { language, locale, quotes } = clientDocumentLocale(db, client.sourceId);
      const email = composeClientEmail(ctx, "payment_receipt", {
        client,
        builtIn: defaultClientEmail({ language, quotes, kind: "payment_receipt", asCredit: true }),
        vars: {
          invoice_number: number,
          amount_paid: formatMoney(Number(p.amount) || 0, text(p.currencyCode), locale),
          payment_date: clientDate(ctx, new Date().toISOString(), locale),
          amount_outstanding: formatMoney(0, text(p.currencyCode), locale),
          link: "",
        },
      });
      out.push({
        dedupeKey: `client:recorded_as_credit:${text(p.creditNoteSourceId)}`,
        kind: "payment_receipt",
        recipient: "client",
        toEmail: clientEmail,
        clientSourceId: client.sourceId,
        entityType: "credit_note",
        entitySourceId: text(p.creditNoteSourceId),
        ...email,
      });
    }
    return [
      ...out,
      ...toOwners(
        ctx,
        "invoicePaid",
        `recorded_as_credit:${text(p.creditNoteSourceId)}`,
        { path, summary: `A ${amount} payment for ${what} was recorded as credit for ${who}.` },
        (owner) => ({
          kind: "payment_recorded_as_credit",
          entityType: "notification",
          entitySourceId: text(p.creditNoteSourceId),
          clientSourceId: client?.sourceId ?? null,
          subject: `A payment for ${what} was recorded as credit for ${who}`,
          body: ownerBody(
            ctx,
            owner,
            [
              `${who} paid ${amount} through ${gateway} (${text(p.transactionId)}) for ${what}, which can't take the payment: ${text(p.reason)}`,
              "",
              `The money is recorded as credit for ${who}. Apply it to another of their invoices, or refund it.`,
              ...(link ? ["", `View the client: ${link}`] : []),
            ],
            "An online payment is received",
          ),
        }),
      ),
    ];
  }

  if (type === "invoice.autobill_failed" || type === "invoice.autobill_retrying") {
    return autoBillFailureMessages(ctx, type, p);
  }
  if (type === "invoice.saved_charge_cleared") return savedChargeClearedMessages(ctx, p);

  if (type === "invoice.card_charge_failed") {
    // Declines staff saw in the Charge Card modal email no one; a bank debit that fails days later does.
    if (p.later === true) return cardChargeFailureMessages(ctx, p);
    // A client's own charge in the portal, declined there and then: the owner hears (#696).
    if (typeof p.portalEmail === "string")
      return portalChargeDeclinedMessages(ctx, { ...p, invoiceSourceIds: [p.invoiceSourceId] });
    return [];
  }

  if (type === "client_portal.saved_method_charge_failed") {
    return portalChargeDeclinedMessages(ctx, p);
  }

  if (type === "estimate.accepted") {
    const id = text(p.estimateSourceId);
    const est = id ? db.select().from(estimates).where(eq(estimates.sourceId, id)).get() : null;
    if (!est) return [];
    const who = clientName(loadClient(db, est.clientSourceId), est.organization);
    const number = est.estimateNumber || est.sourceId;
    const link = ctx.appLink(`/estimates/${est.sourceId}`);
    const push = {
      path: `/estimates/${est.sourceId}`,
      summary: `${who} accepted estimate ${number} for ${ctx.money(est.amount, est.currencyCode)}.`,
    };
    return toOwners(
      ctx,
      "estimateAccepted",
      `estimate_accepted:${est.sourceId}`,
      push,
      (owner) => ({
        kind: "estimate_accepted",
        entityType: "notification",
        entitySourceId: est.sourceId,
        clientSourceId: est.clientSourceId,
        subject: `${who} has accepted Estimate ${number}`,
        body: ownerBody(
          ctx,
          owner,
          [
            `${who} accepted estimate ${number} for ${ctx.money(est.amount, est.currencyCode)}.`,
            ...(text(p.signatureName) ? [`Signed by: ${text(p.signatureName)}`] : []),
            ...(link ? ["", `View the estimate or convert it to an invoice: ${link}`] : []),
          ],
          "An estimate is accepted",
        ),
      }),
    );
  }

  if (type.startsWith("agreements.")) return agreementMessages(ctx, type, p);

  if (type === "recurring.invoice_sent" || type === "recurring.send_failed") {
    const inv = loadInvoice(db, p.invoiceSourceId);
    if (!inv) return [];
    const client = loadClient(db, inv.clientSourceId);
    const who = clientName(client, inv.organization);
    const number = inv.invoiceNumber || inv.sourceId;
    const link = ctx.appLink(`/invoices/${inv.sourceId}`);
    // Retainer periods (src/server/recurring/retainers.ts) record the same events with retainerSourceId.
    const retainerId = text(p.retainerSourceId);
    const retainer = retainerId
      ? db.select().from(retainers).where(eq(retainers.sourceId, retainerId)).get()
      : null;
    const origin = retainerId
      ? `for the retainer "${text(retainer?.title) || "Retainer"}"`
      : "from a recurring template";
    const path = `/invoices/${inv.sourceId}`;
    if (type === "recurring.invoice_sent") {
      const push = {
        path,
        summary: `Invoice ${number} for ${ctx.money(inv.amount, inv.currencyCode)} was emailed to ${who}.`,
      };
      return toOwners(
        ctx,
        "recurringInvoiceSent",
        `recurring_sent:${inv.sourceId}`,
        push,
        (owner) => ({
          kind: "recurring_invoice_sent",
          entityType: "notification",
          entitySourceId: inv.sourceId,
          clientSourceId: inv.clientSourceId,
          subject: `${retainerId ? "Retainer" : "Recurring"} Invoice (${number}) was sent to ${who}`,
          body: ownerBody(
            ctx,
            owner,
            [
              `Invoice ${number} for ${ctx.money(inv.amount, inv.currencyCode)} was created ${origin} and emailed to ${who}${client?.email ? ` (${client.email})` : ""}.`,
              ...(link ? ["", `View the invoice: ${link}`] : []),
            ],
            "A recurring invoice is sent",
          ),
        }),
      );
    }
    // The saved card or bank account AutoPay is charging for it, so it isn't a draft.
    const charging = text(p.charging);
    const push = {
      path,
      summary: `Invoice ${number} for ${who} couldn't be emailed. ${charging ? `${charging} is being charged for it.` : "It's saved as a draft."}`,
    };
    return toOwners(
      ctx,
      "invoiceDeliveryFailed",
      `delivery_failed:${inv.sourceId}`,
      push,
      (owner) => ({
        kind: "invoice_delivery_failed",
        entityType: "notification",
        entitySourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
        subject: `Invoice ${number} delivery was unsuccessful`,
        body: ownerBody(
          ctx,
          owner,
          [
            `Invoice ${number} for ${who} was created ${origin}, but it couldn't be emailed to them.`,
            "",
            text(p.message) || "The email couldn't be delivered.",
            "",
            `${charging ? `${charging} is being charged for it, so it's marked as sent.` : "The invoice is saved as a draft."} Check the client's email address and send it again.`,
            ...(link ? ["", `View the invoice: ${link}`] : []),
          ],
          "An invoice couldn't be delivered",
        ),
      }),
    );
  }

  if (type === "recurring.error") return recurringErrorMessages(ctx, p);
  if (type === "document.comment_added") return commentMessages(ctx, p);
  if (type === "creditNotes.create") return creditMessages(ctx, p);
  if (type === "payments.refunded" || type === "creditNotes.refund_credit")
    return refundMessages(ctx, type, p);
  if (type === "banking.connection_broken") return bankConnectionMessages(ctx, p);
  if (type === "backups.offsite_failed") return offsiteBackupFailedMessages(ctx, p);
  if (type === "security.advisory_published") return securityAdvisoryMessages(ctx, p);
  if (type === "security.release_announced") return securityReleaseMessages(ctx, p);
  if (type === "project.client_file_added") return clientFileMessages(ctx, p);
  if (type === "project.member_added") return memberAddedMessages(ctx, p);
  if (type === "invoice.not_viewed" || type === "estimate.not_viewed")
    return notViewedMessages(ctx, type, p);
  if (type === "invoice.overdue") return overdueMessages(ctx, p);
  if (type === "invoice.online_payment_declined") return declinedMessages(ctx, p);

  if (type === "invoice.viewed") {
    const inv = loadInvoice(db, p.invoiceSourceId);
    if (!inv) return [];
    const who = clientName(loadClient(db, inv.clientSourceId), inv.organization);
    const number = inv.invoiceNumber || inv.sourceId;
    const link = ctx.appLink(`/invoices/${inv.sourceId}`);
    // The first view only: clients open an invoice many times.
    const push = {
      path: `/invoices/${inv.sourceId}`,
      summary: `${ctx.money(inv.outstanding ?? inv.amount, inv.currencyCode)} outstanding.`,
    };
    return toOwners(ctx, "invoiceViewed", `invoice_viewed:${inv.sourceId}`, push, (owner) => ({
      kind: "invoice_viewed",
      entityType: "notification",
      entitySourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      subject: `${who} viewed invoice ${number}`,
      body: ownerBody(
        ctx,
        owner,
        [
          `${who} opened invoice ${number} (${ctx.money(inv.outstanding ?? inv.amount, inv.currencyCode)} outstanding).`,
          ...(link ? ["", `View the invoice: ${link}`] : []),
        ],
        "A client views an invoice",
      ),
    }));
  }
  return [];
}

const PROJECT_ACTIVITY_SETTING =
  "You're added to a project, or someone posts in a project you're on";

/** The members on a project: those it's assigned to, and its manager. */
function projectTeam(ctx: Context, project: typeof projects.$inferSelect): Set<string> {
  const ids = new Set<string>();
  for (const m of ctx.members)
    if (m.userSourceId && m.assignedProjectIds.includes(project.sourceId)) ids.add(m.userSourceId);
  if (project.projectManagerId) ids.add(project.projectManagerId);
  return ids;
}

/** "[Person] added you to the project [Project]" (FreshBooks, #571): to that member only. */
function memberAddedMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  const id = text(p.projectSourceId);
  const recipient = text(p.recipientUserSourceId);
  const project = id ? db.select().from(projects).where(eq(projects.sourceId, id)).get() : null;
  if (!project || !recipient) return [];
  const title = project.title || project.sourceId;
  const who = text(p.actorName) || "Someone";
  const path = `/projects/${project.sourceId}`;
  const link = ctx.appLink(path);
  return toTeam(
    ctx,
    project.sourceId,
    [recipient],
    `member_added:${project.sourceId}:${recipient}:${new Date().toISOString().slice(0, 10)}`,
    { path, summary: `${who} added you to the project ${title}.` },
    (member) => ({
      kind: "project_member_added",
      entityType: "notification",
      entitySourceId: project.sourceId,
      clientSourceId: project.clientSourceId,
      subject: `${who} added you to the project ${title}`,
      body: ownerBody(
        ctx,
        member,
        [
          `${who} added you to the project ${title}.`,
          ...(link ? ["", `Open the project: ${link}`] : []),
        ],
        PROJECT_ACTIVITY_SETTING,
      ),
    }),
  );
}

/** The document a not-viewed or overdue alert is about. */
function alertDocument(ctx: Context, kind: "invoice" | "estimate", id: unknown) {
  const { db } = ctx.deps;
  const doc =
    kind === "invoice"
      ? loadInvoice(db, id)
      : text(id)
        ? db
            .select()
            .from(estimates)
            .where(eq(estimates.sourceId, text(id)))
            .get()
        : undefined;
  if (!doc) return null;
  const number =
    (kind === "invoice"
      ? (doc as typeof invoices.$inferSelect).invoiceNumber
      : (doc as typeof estimates.$inferSelect).estimateNumber) || doc.sourceId;
  return {
    doc,
    number,
    who: clientName(loadClient(db, doc.clientSourceId), doc.organization),
    path: `/${kind}s/${doc.sourceId}`,
  };
}

/** "[Client] still hasn't viewed the invoice you sent last week" (FreshBooks, #570). */
function notViewedMessages(ctx: Context, type: string, p: Record<string, unknown>): QueuedEmail[] {
  const kind = type === "invoice.not_viewed" ? "invoice" : "estimate";
  const found = alertDocument(ctx, kind, p[`${kind}SourceId`]);
  if (!found) return [];
  const { doc, number, who, path } = found;
  const link = ctx.appLink(path);
  const amount = ctx.money(doc.amount, doc.currencyCode);
  return toOwners(
    ctx,
    "notViewed",
    `not_viewed:${kind}:${doc.sourceId}:${text(p.sentAt)}`,
    {
      path,
      summary: `${kind === "invoice" ? "Invoice" : "Estimate"} ${number} (${amount}). Follow up?`,
    },
    (owner) => ({
      kind: `${kind}_not_viewed`,
      entityType: "notification",
      entitySourceId: doc.sourceId,
      clientSourceId: doc.clientSourceId,
      subject: `${who} still hasn't viewed the ${kind} you sent last week`,
      body: ownerBody(
        ctx,
        owner,
        [
          `${who} hasn't opened ${kind} ${number} (${amount}) since you sent it a week ago.`,
          ...(link ? ["", `Follow up from the ${kind}: ${ctx.appLink(`${path}?email=send`)}`] : []),
        ],
        "A client hasn't viewed an invoice or estimate a week after it was sent",
      ),
    }),
  );
}

/** "[Client] is now late to pay invoice [number] ([amount])" (FreshBooks, #570). */
function overdueMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const found = alertDocument(ctx, "invoice", p.invoiceSourceId);
  if (!found) return [];
  const { doc, number, who, path } = found;
  const inv = doc as typeof invoices.$inferSelect;
  const amount = ctx.money(inv.outstanding ?? inv.amount, inv.currencyCode);
  const link = ctx.appLink(path);
  return toOwners(
    ctx,
    "invoiceOverdue",
    `overdue:${inv.sourceId}:${text(p.dueDate)}`,
    { path, summary: `${amount} was due ${text(p.dueDate) || "yesterday"}.` },
    (owner) => ({
      kind: "invoice_overdue",
      entityType: "notification",
      entitySourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      subject: `${who} is now late to pay invoice ${number} (${amount})`,
      body: ownerBody(
        ctx,
        owner,
        [
          `Invoice ${number} for ${who} was due ${text(p.dueDate)}, and ${amount} is still owed.`,
          ...(link ? ["", `Follow up from the invoice: ${ctx.appLink(`${path}?email=send`)}`] : []),
        ],
        "An invoice is overdue",
      ),
    }),
  );
}

/**
 * A client's online payment (Stripe Checkout) was declined (FreshBooks, #572): "[Client] has
 * attempted to process a payment of [amount] on invoice [number]. This payment was declined."
 */
/**
 * Stripe's decline text in plain words for the owner's email (#766): its developer wording ("This
 * payment requires authentication. If the customer is off session, ask them to return to your
 * application…") is replaced; anything else is kept.
 */
export function plainPaymentReason(message: string): string {
  if (/requires authentication|authentication_required|off session/i.test(message))
    return "The client's bank wants them to confirm this payment themselves, so it wasn't charged.";
  return message;
}

/**
 * A saved-method charge that was "being confirmed" (Stripe's answer was lost) turned out not to
 * have been made, or not to have taken money (#659): the owner hears, as they heard it was being
 * confirmed, and the invoice can be paid or charged again.
 */
function savedChargeClearedMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  const inv = loadInvoice(db, p.invoiceSourceId);
  if (!inv) return [];
  const client = loadClient(db, inv.clientSourceId);
  const who = clientName(client, inv.organization);
  const number = inv.invoiceNumber || inv.sourceId;
  const bank = p.method === "bank";
  const what = bank ? "debit" : "charge";
  const path = `/invoices/${inv.sourceId}`;
  const link = ctx.appLink(path);
  const autoPay = p.kind === "autobill";
  return toOwners(
    ctx,
    "paymentFailed",
    `saved_charge_cleared:${inv.sourceId}:${text(p.at) || text(p.message)}`,
    { path, summary: `The ${what} being confirmed for invoice ${number} wasn't made.` },
    (owner) => ({
      kind: "payment_failed",
      entityType: "notification",
      entitySourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      subject: `The ${autoPay ? "automatic " : ""}${what} on invoice ${number} wasn't made`,
      body: ownerBody(
        ctx,
        owner,
        [
          `The ${autoPay ? "automatic " : ""}${what} for invoice ${number} (${who}) that was being confirmed with Stripe didn't take any money.`,
          "",
          plainPaymentReason(text(p.message)) || "Nothing was charged.",
          "",
          autoPay
            ? "The invoice is still unpaid and its pay link is on again. You can use Retry payment on the invoice, or the client can pay it with the invoice's link."
            : "The invoice is still unpaid and its pay link is on again. You can charge it again with Charge Card, or the client can pay it with the invoice's link.",
          ...(link ? ["", `View the invoice: ${link}`] : []),
        ],
        PAYMENT_FAILED_SETTING,
      ),
    }),
  );
}

function declinedMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const found = alertDocument(ctx, "invoice", p.invoiceSourceId);
  if (!found) return [];
  const { doc, number, who, path } = found;
  const amount = ctx.money(p.amount, text(p.currencyCode) || doc.currencyCode);
  const reason = plainPaymentReason(text(p.message));
  const link = ctx.appLink(path);
  return toOwners(
    ctx,
    "paymentFailed",
    `online_declined:${text(p.stripeEventId) || text(p.paymentIntentId)}`,
    { path, summary: `${who} tried to pay ${amount}. ${reason || "The payment was declined."}` },
    (owner) => ({
      kind: "online_payment_declined",
      entityType: "notification",
      entitySourceId: doc.sourceId,
      clientSourceId: doc.clientSourceId,
      subject: `${who}'s payment for invoice ${number} was declined`,
      body: ownerBody(
        ctx,
        owner,
        [
          `${who} has attempted to process a payment of ${amount} on invoice ${number}. This payment was declined.`,
          ...(reason ? ["", `The payment provider said: ${reason}`] : []),
          ...(link ? ["", `View the invoice: ${link}`] : []),
        ],
        PAYMENT_FAILED_SETTING,
      ),
    }),
  );
}

/** The "agreementActivity" switch, as Settings → Notifications names it. */
const AGREEMENT_SETTING = "An agreement is signed, declined or needs your countersignature";

/**
 * Agreements (#361): the owners hear when a client signs (each signer, while others are still to
 * sign), declines (with the reason), when the business's countersignature is needed, and when every
 * signature is in. Like FreshBooks' "client accepted your estimate/proposal" notification, these
 * follow one switch in Settings → Notifications and go out as push notifications too.
 */
function agreementMessages(ctx: Context, type: string, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  const id = text(p.sourceId);
  const row = id ? db.select().from(agreements).where(eq(agreements.sourceId, id)).get() : null;
  if (!row) return [];
  const who = clientName(loadClient(db, row.clientSourceId), null);
  const number = row.agreementNumber || row.sourceId;
  const what = `agreement ${number}${row.title ? ` ("${row.title}")` : ""}`;
  const path = `/agreements/${row.sourceId}`;
  const link = ctx.appLink(path);
  const signer = text(p.signer);
  const signers = db
    .select()
    .from(agreementSigners)
    .where(eq(agreementSigners.agreementSourceId, row.sourceId))
    .all();
  const waiting = signers.filter((s) => s.status !== "signed").length;

  let kind: string;
  let key: string;
  let subject: string;
  let lines: string[];
  let summary: string;
  if (type === "agreements.signed") {
    // The last signature is followed by "completed" or "awaiting_countersign": that one says it.
    if (waiting === 0) return [];
    const by = signer || who;
    kind = "agreement_signed";
    key = `agreement_signed:${row.sourceId}:${text(p.signerSourceId) || signer}`;
    subject = `${by} signed ${what}`;
    summary = `${by} signed ${what}. ${waiting} more ${waiting === 1 ? "signature is" : "signatures are"} needed.`;
    lines = [
      `${by} signed ${what} for ${who}.`,
      `${waiting} more ${waiting === 1 ? "signer has" : "signers have"} still to sign.`,
    ];
  } else if (type === "agreements.declined") {
    const by = signer || who;
    const reason = text(p.reason);
    kind = "agreement_declined";
    key = `agreement_declined:${row.sourceId}`;
    subject = `${by} declined ${what}`;
    summary = reason
      ? `${by} declined ${what}: ${reason.slice(0, 120)}`
      : `${by} declined ${what}.`;
    lines = [
      `${by} declined ${what} for ${who}.`,
      ...(reason
        ? ["", "Their reason:", ...reason.split("\n").map((l) => `> ${l}`)]
        : ["", "They didn't give a reason."]),
    ];
  } else if (type === "agreements.awaiting_countersign") {
    kind = "agreement_awaiting_countersign";
    key = `agreement_countersign:${row.sourceId}`;
    subject = `${what[0].toUpperCase()}${what.slice(1)} needs your countersignature`;
    summary = `${who} signed ${what}. Countersign it to complete it.`;
    lines = [
      `Everyone at ${who} signed ${what}. It's waiting for your countersignature.`,
      "",
      "An owner or admin can countersign it from the agreement's page.",
    ];
  } else if (type === "agreements.completed") {
    kind = "agreement_completed";
    key = `agreement_completed:${row.sourceId}`;
    subject = `${what[0].toUpperCase()}${what.slice(1)} is signed`;
    summary = `${what[0].toUpperCase()}${what.slice(1)} with ${who} is fully signed.`;
    lines = [
      `${what[0].toUpperCase()}${what.slice(1)} with ${who} has every signature. The signed PDF is attached to the agreement.`,
    ];
  } else {
    return [];
  }
  return toOwners(
    ctx,
    "agreementActivity",
    key,
    { path, summary },
    (owner) => ({
      kind,
      entityType: "notification",
      entitySourceId: row.sourceId,
      clientSourceId: row.clientSourceId,
      subject,
      body: ownerBody(
        ctx,
        owner,
        [...lines, ...(link ? ["", `View the agreement: ${link}`] : [])],
        AGREEMENT_SETTING,
      ),
    }),
    // Countersigning completed it: the owner who did that isn't told it's signed.
    type === "agreements.completed" ? text(p.countersignerEmail) || null : null,
  );
}

/** The comment switches, as Settings → Notifications names them. */
const INVOICE_COMMENT_SETTING = "A client comments on an invoice";
const ESTIMATE_COMMENT_SETTING = "A client comments on an estimate";
const PROJECT_COMMENT_SETTING = "A client posts in a project or shares a project file";

/**
 * A new comment on an invoice or estimate: a client's goes to the owners (Settings → Notifications
 * → "A client comments"), the team's reply goes to the client, in the client's language.
 */
function commentMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  const id = text(p.commentSourceId);
  const comment = id
    ? db.select().from(documentComments).where(eq(documentComments.sourceId, id)).get()
    : undefined;
  if (!comment) return [];
  if (comment.entityType === "project") return projectCommentMessages(ctx, comment);
  const kind = comment.entityType === "estimate" ? "estimate" : "invoice";
  const doc =
    kind === "invoice"
      ? loadInvoice(db, comment.entitySourceId)
      : db.select().from(estimates).where(eq(estimates.sourceId, comment.entitySourceId)).get();
  if (!doc) return [];
  const client = loadClient(db, doc.clientSourceId);
  const number =
    (kind === "invoice"
      ? (doc as typeof invoices.$inferSelect).invoiceNumber
      : (doc as typeof estimates.$inferSelect).estimateNumber) || doc.sourceId;

  if (comment.authorType === "client") {
    const who = clientName(client, comment.authorName);
    const link = ctx.appLink(`/${kind}s/${doc.sourceId}`);
    const push = {
      path: `/${kind}s/${doc.sourceId}`,
      summary: comment.body.replaceAll(/\s+/g, " ").slice(0, 160),
    };
    const setting = kind === "estimate" ? "estimateComment" : "clientComment";
    return toOwners(ctx, setting, `comment:${comment.sourceId}`, push, (owner) => ({
      kind: "client_comment",
      entityType: "notification",
      entitySourceId: doc.sourceId,
      clientSourceId: doc.clientSourceId,
      subject: `${who} commented on ${kind} ${number}`,
      body: ownerBody(
        ctx,
        owner,
        [
          `${who}${comment.authorEmail ? ` (${comment.authorEmail})` : ""} wrote on ${kind} ${number}:`,
          "",
          ...comment.body.split("\n").map((line) => `> ${line}`),
          ...(link ? ["", `Reply from the ${kind}: ${link}`] : []),
        ],
        kind === "estimate" ? ESTIMATE_COMMENT_SETTING : INVOICE_COMMENT_SETTING,
      ),
    }));
  }

  // The team replied: tell the client.
  const clientEmail = parseAddress(text(client?.email));
  if (!clientEmail) return [];
  const { language, quotes } = clientDocumentLocale(db, doc.clientSourceId);
  const t = documentTranslator(language, { quotes });
  const name = text(client?.firstName);
  const email = composeClientEmail(ctx, "comment_reply", {
    client,
    builtIn: defaultClientEmail({
      language,
      quotes,
      kind: "comment_reply",
      hasName: Boolean(name),
    }),
    vars: {
      document: t(kind === "invoice" ? "invoice" : "estimate"),
      document_number: number,
      project: "",
      comment: comment.body,
      link: ctx.appLink("") ? shareLinkMarker(kind, doc.sourceId) : "",
    },
  });
  return [
    {
      dedupeKey: `client:comment:${comment.sourceId}`,
      kind: "comment_reply",
      recipient: "client",
      toEmail: clientEmail,
      clientSourceId: client?.sourceId ?? null,
      entityType: kind,
      entitySourceId: doc.sourceId,
      ...email,
    },
  ];
}

// ---------------------------------------------------------------------------
// Client emails from templates
// ---------------------------------------------------------------------------

/** Stands in for a share link in the outbox; see resolveShareLinks. */
function shareLinkMarker(kind: "invoice" | "estimate", sourceId: string): string {
  return `[[freshbos-share-link:${kind}:${sourceId}]]`;
}
const SHARE_LINK_MARKER = /\[\[freshbos-share-link:(invoice|estimate):([^\]\s]+)\]\]/g;

/** The client a document belongs to now, or undefined when there is no such document. */
function currentClientOf(
  db: DatabaseClient,
  kind: "invoice" | "estimate",
  id: string,
): string | null | undefined {
  const table = kind === "invoice" ? invoices : estimates;
  const row = db
    .select({ clientSourceId: table.clientSourceId })
    .from(table)
    .where(eq(table.sourceId, id))
    .get();
  return row ? (row.clientSourceId ?? null) : undefined;
}

/**
 * What was sent (with the real share link) and what Sent Emails keeps (without it). An email only
 * gets the link of the document it is about (`about`), and only while that document still belongs
 * to the client the email was written for: moving it to another client revoked its link, and an
 * email queued before the move mustn't carry a new one to the first client.
 */
export function resolveShareLinks(
  db: DatabaseClient,
  body: string,
  about: {
    entityType: string | null;
    entitySourceId: string | null;
    clientSourceId: string | null;
  },
): { sent: string; stored: string } {
  if (!body.includes("[[freshbos-share-link:")) return { sent: body, stored: body };
  return {
    sent: body.replaceAll(SHARE_LINK_MARKER, (_m, kind: "invoice" | "estimate", id: string) =>
      kind === about.entityType &&
      id === about.entitySourceId &&
      currentClientOf(db, kind, id) === (about.clientSourceId ?? null)
        ? (portalUrlFor(db, kind, id) ?? "")
        : "",
    ),
    stored: body.replaceAll(SHARE_LINK_MARKER, "[link to view online, not stored]"),
  };
}

/**
 * A date for a client email. A moment (an ISO timestamp, or "now") is the business's calendar day in
 * its timezone, not UTC's: a payment at 19:47 in New York on Dec 18 is "Dec 18", not "Dec 19".
 */
function clientDate(ctx: Context, iso: string | null | undefined, locale: string): string {
  if (!iso) return "";
  const day = /^\d{4}-\d{2}-\d{2}T/.test(iso)
    ? localDateTimeISO(iso, ctx.timeZone || "UTC").slice(0, 10)
    : iso;
  return formatEmailDate(day, locale, ctx.dateFormat);
}

/**
 * A client email from its template: the business's own subject and message, sent as written with
 * the merge fields filled in, or the built-in text in the client's language. The signature goes at
 * the end (or where {{signature}} is); a merge field the email can't do without (the comment in a
 * reply) is added at the end when a customised message leaves it out.
 */
function composeClientEmail(
  ctx: Context,
  id: EmailTemplateId,
  opts: {
    client: typeof clients.$inferSelect | undefined;
    builtIn: { subject: string; body: string };
    vars: Record<string, string>;
  },
): { subject: string; body: string } {
  const tpl = resolveEmailTemplate(ctx.all, id);
  const custom = Boolean(tpl.body.trim());
  const bodyTemplate = custom ? tpl.body : opts.builtIn.body;
  const who = clientName(opts.client, "");
  const vars: Record<string, string> = {
    client_name: who === "Your client" ? "" : who,
    client_first_name: text(opts.client?.firstName) || (who === "Your client" ? "" : who),
    company_name: ctx.businessName,
    business_name: ctx.businessName,
    account_link: ctx.portalLink() ?? "",
    ...opts.vars,
    signature: tpl.effectiveSignature || (custom ? "" : ctx.businessName),
  };
  let body = fillEmailTemplate(bodyTemplate, vars);
  if (custom) {
    for (const field of emailTemplateType(id).required ?? []) {
      if (!usesField(bodyTemplate, field) && vars[field]) body = `${body}\n\n${vars[field]}`;
    }
    if (!usesField(bodyTemplate, "signature")) body = appendSignature(body, vars.signature);
  }
  const subject = fillEmailTemplate(tpl.subject.trim() ? tpl.subject : opts.builtIn.subject, vars)
    .replaceAll(/\s+/g, " ")
    .slice(0, 300);
  return { subject, body };
}

/** A credit added for a client, when "Email the client about this credit" was ticked. */
function creditMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  if (p.sendClientNotification !== true) return [];
  const { db } = ctx.deps;
  const id = text(p.sourceId);
  const credit = id
    ? db.select().from(creditNotes).where(eq(creditNotes.sourceId, id)).get()
    : undefined;
  if (!credit || (credit.visibilityState ?? 0) === 1) return [];
  const client = loadClient(db, credit.clientSourceId);
  const clientEmail = parseAddress(text(client?.email));
  if (!client || !clientEmail) return [];
  const { language, locale, quotes } = clientDocumentLocale(db, client.sourceId);
  const currency = credit.currencyCode || getBusinessProfile(db).currency;
  const email = composeClientEmail(ctx, "credit_issued", {
    client,
    builtIn: defaultClientEmail({
      language,
      quotes,
      kind: "credit_issued",
      hasName: Boolean(text(client.firstName) || clientName(client) !== "Your client"),
      hasNumber: Boolean(credit.creditNumber),
    }),
    vars: {
      credit_number: text(credit.creditNumber),
      credit_amount: formatMoney(Number(credit.amount) || 0, currency, locale),
      credit_date: clientDate(ctx, credit.date, locale),
    },
  });
  return [
    {
      dedupeKey: `client:credit:${credit.sourceId}`,
      kind: "credit_issued",
      recipient: "client",
      toEmail: clientEmail,
      clientSourceId: client.sourceId,
      entityType: "credit_note",
      entitySourceId: credit.sourceId,
      ...email,
    },
  ];
}

/**
 * A refund: of an online payment (made in Freshbos or in Stripe; Settings → Notifications → "A
 * refund is made"), or of a credit when "Email the client" was ticked.
 */
function refundMessages(ctx: Context, type: string, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  if (type === "payments.refunded") {
    if (!ctx.settings.clientRefund) return [];
    const payment = text(p.paymentSourceId)
      ? db
          .select()
          .from(payments)
          .where(eq(payments.sourceId, text(p.paymentSourceId)))
          .get()
      : undefined;
    const inv = loadInvoice(db, p.invoiceSourceId ?? payment?.invoiceSourceId);
    const client = loadClient(db, inv?.clientSourceId ?? payment?.clientSourceId);
    const clientEmail = parseAddress(text(client?.email));
    if (!client || !clientEmail || !text(p.refundId)) return [];
    const { language, locale, quotes } = clientDocumentLocale(db, client.sourceId);
    const refund = isRecord(payment?.rawJson)
      ? ((payment.rawJson.stripe_refunds as Array<Record<string, unknown>> | undefined) ?? []).find(
          (r) => r.id === p.refundId,
        )
      : undefined;
    // A refund shared out across payments and credits records an event for each: whichever comes first
    // sends the one email (the dedupe key), with the whole refund (#915).
    const split = isRecord(p.split) ? p.split : null;
    const parts = (Array.isArray(split?.parts) ? split.parts : []).filter(isRecord);
    const numbers = [
      ...new Set([
        ...(Array.isArray(p.sharedChargeInvoices) ? p.sharedChargeInvoices.map(String) : []),
        ...parts.map((x) => text(x.invoiceNumber)).filter(Boolean),
      ]),
    ];
    const shared = numbers.length > 1 ? numbers : null;
    const currency = text(p.currencyCode);
    const t = documentTranslator(language, { quotes });
    const email = composeClientEmail(ctx, "refund", {
      client,
      builtIn: defaultClientEmail({
        language,
        quotes,
        kind: "refund",
        refundOf: "invoice",
        manyInvoices: shared !== null,
      }),
      vars: {
        refund_amount: formatMoney(Number(split?.amount ?? p.amount) || 0, currency, locale),
        refund_breakdown:
          parts.length > 1
            ? parts
                .map(
                  (x) =>
                    `${x.creditNumber ? t("overpaymentCreditNo", { number: text(x.creditNumber) }) : t("invoiceNo", { number: text(x.invoiceNumber) })}: ${formatMoney(Number(x.amount) || 0, currency, locale)}`,
                )
                .join("\n")
            : "",
        refund_date: clientDate(ctx, text(refund?.date) || new Date().toISOString(), locale),
        // One charge for several invoices refunded in Stripe's dashboard: all of them (#766).
        invoice_number: shared
          ? shared.join(", ")
          : text(inv?.invoiceNumber) || text(p.invoiceNumber),
        credit_number: "",
      },
    });
    return [
      {
        dedupeKey: `client:refund:${text(p.refundId)}`,
        kind: "refund",
        recipient: "client",
        toEmail: clientEmail,
        clientSourceId: client.sourceId,
        entityType: inv ? "invoice" : "payment",
        entitySourceId: inv?.sourceId ?? payment?.sourceId ?? null,
        ...email,
      },
    ];
  }
  // A credit refund (the refund_credit action).
  if (p.sendClientNotification !== true || p.ok === false) return [];
  const id = text(p.sourceId);
  const credit = id
    ? db.select().from(creditNotes).where(eq(creditNotes.sourceId, id)).get()
    : undefined;
  const refund = creditRefunds(credit?.rawJson).find((r) => r.id === text(p.refundId));
  if (!credit || !refund) return [];
  const client = loadClient(db, credit.clientSourceId);
  const clientEmail = parseAddress(text(client?.email));
  if (!client || !clientEmail) return [];
  const { language, locale, quotes } = clientDocumentLocale(db, client.sourceId);
  const currency = credit.currencyCode || getBusinessProfile(db).currency;
  const email = composeClientEmail(ctx, "refund", {
    client,
    builtIn: defaultClientEmail({ language, quotes, kind: "refund", refundOf: "credit" }),
    vars: {
      refund_amount: formatMoney(Number(refund.amount) || 0, currency, locale),
      refund_date: clientDate(ctx, refund.date, locale),
      invoice_number: "",
      credit_number: text(credit.creditNumber) || credit.sourceId,
    },
  });
  return [
    {
      dedupeKey: `client:credit_refund:${credit.sourceId}:${refund.id}`,
      kind: "refund",
      recipient: "client",
      toEmail: clientEmail,
      clientSourceId: client.sourceId,
      entityType: "credit_note",
      entitySourceId: credit.sourceId,
      ...email,
    },
  ];
}

/**
 * A live bank connection (Plaid, SimpleFIN) stopped working and needs reconnecting: the owners are
 * emailed and pushed once for each break (src/server/banking/bank-refresh.ts records it).
 */
/**
 * An off-site backup failed (#911): the owner only (backups are theirs), once per run of failures.
 * Not a switch in Settings → Notifications: only the master switch turns it off.
 */
function offsiteBackupFailedMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const failedAt = text(p.failedAt);
  const link = ctx.appLink("/settings/backups");
  const reason = text(p.message);
  const isGoogleDrive = p.provider === "google_drive";
  const reconnectRequired = p.reconnectRequired === true;
  const targetDetail = isGoogleDrive
    ? ` (Google Drive${text(p.folderName) ? `, folder ${text(p.folderName)}` : ""})`
    : text(p.bucket)
      ? ` (bucket ${text(p.bucket)})`
      : "";
  const guidance = isGoogleDrive
    ? reconnectRequired
      ? "Google Drive access expired or was revoked. Open Settings → Backups and reconnect Google Drive."
      : "It will be tried again automatically. If you disconnected or removed the folder in Google Drive, reconnect it in Settings → Backups."
    : "It will be tried again automatically. If the storage keys or bucket changed, update them and use Test connection.";
  return toRecipients(
    ctx,
    ctx.members.filter((m) => m.owner),
    "enabled",
    `offsite_backup_failed:${failedAt}`,
    {
      path: "/settings/backups",
      summary: reconnectRequired
        ? "Google Drive access expired or was revoked. Reconnect it in Settings → Backups."
        : "The off-site copy of your books couldn't be made. It will be tried again.",
    },
    (owner) => ({
      kind: "offsite_backup_failed",
      entityType: "notification",
      entitySourceId: failedAt || "offsite-backup",
      clientSourceId: null,
      subject: `Your off-site backup failed`,
      body: ownerBody(
        ctx,
        owner,
        [
          `${APP_NAME} couldn't copy your books to your off-site backup${targetDetail}.`,
          ...(reason ? ["", `What went wrong: ${reason}`] : []),
          "",
          guidance,
          ...(link ? ["", `Check it in Settings → Backups: ${link}`] : []),
        ],
        "Email notifications",
      ),
    }),
  );
}

/**
 * How to update, in a security email: the two steps of the banner's Update panel (run the workflow,
 * since its pull request may be missing or older, then merge), and the docs.
 */
function updateLines(p: Record<string, unknown>): string[] {
  const links = isRecord(p.updateLinks) ? p.updateLinks : {};
  return [
    ...(text(links.runWorkflow)
      ? [
          `1. Get the update ready: ${text(links.runWorkflow)} (click Run workflow, then Run workflow again; it takes about a minute)`,
        ]
      : []),
    ...(text(links.pullRequest)
      ? [
          `2. Install it: ${text(links.pullRequest)} (open the ${APP_NAME} update, verify it comes from your repository's freshbos-update branch, and click Merge pull request)`,
        ]
      : []),
    ...(text(links.compare)
      ? [
          `   If GitHub Actions isn't allowed to open pull requests, open one from your repository's branch: ${text(links.compare)}`,
        ]
      : []),
    `How to update: ${REPO_URL}/blob/main/docs/updating.md`,
  ];
}

const severityLabel = (s: unknown) =>
  text(s) ? `${text(s)[0].toUpperCase()}${text(s).slice(1)} severity` : "Severity not given";

/** "Tuesday, December 22, 2026 at 10:00 AM EST", in the business's time zone (else UTC). */
function dateTimeIn(iso: string, timeZone: string): string {
  const format = (zone: string) =>
    new Intl.DateTimeFormat("en-US", {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
      timeZone: zone,
    }).format(new Date(iso));
  let out: string;
  try {
    out = format(timeZone || "UTC");
  } catch {
    out = format("UTC");
  }
  // Some ICU versions put a narrow no-break space before AM/PM.
  return out.replaceAll("\u202f", " ");
}

/**
 * Security emails (src/server/notifications/security-alerts.ts) go to the owners and admins, who can
 * update, as the update banner. Not a switch in Settings → Notifications: only the master switch
 * turns them off (and UPDATE_CHECK=off stops the check). The advisory's own words stay on GitHub.
 */
function securityAdvisoryMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const fixes = (Array.isArray(p.advisories) ? p.advisories : []).filter(isRecord);
  if (!fixes.length) return [];
  const ids = fixes.map((f) => text(f.ghsaId));
  const latest = fixes
    .map((f) => text(f.fixedVersion))
    .sort(compareVersions)
    .at(-1)!;
  return toRecipients(
    ctx,
    ctx.members.filter((m) => m.admin),
    "enabled",
    `security_advisory:${ids.join(",")}`,
    { path: "/", summary: `A security fix is out. Update to ${latest}.` },
    (owner) => ({
      kind: "security_advisory",
      entityType: "notification",
      entitySourceId: ids[0],
      clientSourceId: null,
      subject: `Security update for ${APP_NAME}: update to ${latest}`,
      body: ownerBody(
        ctx,
        owner,
        [
          `A security fix for ${APP_NAME} is out. This site runs ${APP_VERSION}: update it to ${latest} or newer.`,
          "",
          ...fixes.map(
            (f) =>
              `- ${severityLabel(f.severity)}, fixed in ${text(f.fixedVersion)}: ${REPO_URL}/security/advisories/${text(f.ghsaId)}`,
          ),
          "",
          ...updateLines(p),
        ],
        "Email notifications",
      ),
    }),
  );
}

/** A security release announced ahead (SECURITY.md), with its date and time. */
function securityReleaseMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const version = text(p.version);
  const releaseAt = text(p.releaseAt);
  if (!version || !releaseAt) return [];
  const when = dateTimeIn(releaseAt, ctx.timeZone);
  const severity = text(p.severity) ? `, ${text(p.severity)} severity` : "";
  return toRecipients(
    ctx,
    ctx.members.filter((m) => m.admin),
    "enabled",
    `security_release:${version}:${releaseAt}`,
    { path: "/", summary: `A security release is planned for ${when}.` },
    (owner) => ({
      kind: "security_release_announced",
      entityType: "notification",
      entitySourceId: version,
      clientSourceId: null,
      subject: `${APP_NAME} security release planned for ${when}`,
      body: ownerBody(
        ctx,
        owner,
        [
          `A security release of ${APP_NAME} (${version}${severity}) is planned for ${when}. This site runs ${APP_VERSION}.`,
          "",
          "Plan to update soon after it's released. You'll get another email then.",
          "",
          ...updateLines(p),
        ],
        "Email notifications",
      ),
    }),
  );
}

function bankConnectionMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const id = text(p.connectionSourceId);
  if (!id) return [];
  const bank = text(p.institutionName) || "Your bank";
  const account = text(p.accountName);
  const name = account ? `${bank} (${account})` : bank;
  const link = ctx.appLink("/banking");
  const reason = text(p.message);
  // A Plaid webhook said consent ends soon (src/server/banking/plaid-webhook.ts): still syncing.
  const expiring = p.expiring === true;
  return toOwners(
    ctx,
    "bankConnectionBroken",
    `bank_broken:${id}:${text(p.brokenAt)}`,
    {
      path: "/banking",
      summary: expiring
        ? `${name} needs to be reconnected soon to keep importing transactions.`
        : `${name} needs to be reconnected to keep importing transactions.`,
    },
    (owner) => ({
      kind: "bank_connection_broken",
      entityType: "notification",
      entitySourceId: id,
      clientSourceId: null,
      subject: `Your bank connection to ${bank} needs attention`,
      body: ownerBody(
        ctx,
        owner,
        [
          expiring
            ? `${name} will stop syncing with ${APP_NAME} unless you reconnect it.`
            : `${name} stopped syncing with ${APP_NAME}, so new transactions aren't being imported.`,
          ...(reason ? ["", `What the bank feed said: ${reason}`] : []),
          "",
          "Reconnect the account to start importing again. Transactions already imported are kept.",
          ...(link ? ["", `Reconnect it in Banking: ${link}`] : []),
        ],
        "A bank connection stops working",
      ),
    }),
  );
}

/**
 * A new post in a project discussion: a client's goes to the owners (same setting as comments on
 * documents), the team's goes to the client when they're invited to the project, with a link to
 * their client account (FreshBooks emails clients when someone posts in a project discussion).
 */
function projectCommentMessages(
  ctx: Context,
  comment: typeof documentComments.$inferSelect,
): QueuedEmail[] {
  const { db } = ctx.deps;
  const project = db
    .select()
    .from(projects)
    .where(eq(projects.sourceId, comment.entitySourceId))
    .get();
  if (!project) return [];
  const title = project.title || project.sourceId;
  const client = loadClient(db, project.clientSourceId);
  // Files shared with the post: named in the email (they're downloaded from the project).
  const names = listDocumentAttachments(db, "project", project.sourceId)
    .filter((a) => a.commentSourceId === comment.sourceId)
    .map((a) => a.filename);
  const quoted = comment.body ? comment.body.split("\n").map((line) => `> ${line}`) : [];

  // A reply to a post (#608): "[Person] commented on your post in [Project]" goes to the post's
  // author only (a team member, by their own switch; a client gets the comment reply email).
  const parent = comment.parentSourceId
    ? (db
        .select()
        .from(documentComments)
        .where(eq(documentComments.sourceId, comment.parentSourceId))
        .get() ?? null)
    : null;

  // "[Person] posted a new message in [Project]" (FreshBooks, #571): the project's team, by each
  // member's own switch, but not whoever wrote it. Same dedupe keys as the owners' emails below.
  const path = `/projects/${project.sourceId}`;
  const team = parent
    ? new Set(parent.authorType === "staff" && parent.userSourceId ? [parent.userSourceId] : [])
    : projectTeam(ctx, project);
  if (comment.userSourceId) team.delete(comment.userSourceId);
  const poster =
    comment.authorType === "client" ? clientName(client, comment.authorName) : comment.authorName;
  const teamLink = ctx.appLink(path);
  // After the owners' (same keys): an admin on the project gets the owner email, once.
  const teamEmails = () =>
    toTeam(
      ctx,
      project.sourceId,
      team,
      `comment:${comment.sourceId}`,
      { path, summary: (comment.body || names.join(", ")).replaceAll(/\s+/g, " ").slice(0, 160) },
      (member) => ({
        kind: "project_post",
        entityType: "notification",
        entitySourceId: project.sourceId,
        clientSourceId: project.clientSourceId,
        subject: parent
          ? `${poster || "Someone"} commented on your post in ${title}`
          : `${poster || "Someone"} posted a new message in ${title}`,
        body: ownerBody(
          ctx,
          member,
          [
            parent
              ? `${poster || "Someone"} commented on your post in project ${title}:`
              : `${poster || "Someone"} ${quoted.length ? "wrote" : "shared files"} in project ${title}:`,
            "",
            ...quoted,
            ...(names.length ? [...(quoted.length ? [""] : []), `Files: ${names.join(", ")}`] : []),
            ...(teamLink ? ["", `Reply from the project: ${teamLink}`] : []),
          ],
          PROJECT_ACTIVITY_SETTING,
        ),
      }),
    );

  if (comment.authorType === "client") {
    const who = clientName(client, comment.authorName);
    const link = ctx.appLink(`/projects/${project.sourceId}`);
    const push = {
      path: `/projects/${project.sourceId}`,
      summary: (comment.body || names.join(", ")).replaceAll(/\s+/g, " ").slice(0, 160),
    };
    const owners = toOwners(
      ctx,
      "projectComment",
      `comment:${comment.sourceId}`,
      push,
      (owner) => ({
        kind: "client_comment",
        entityType: "notification",
        entitySourceId: project.sourceId,
        clientSourceId: project.clientSourceId,
        subject: `${who} posted in project ${title}`,
        body: ownerBody(
          ctx,
          owner,
          [
            `${who}${comment.authorEmail ? ` (${comment.authorEmail})` : ""} ${quoted.length ? "wrote" : "shared files"} in project ${title}:`,
            "",
            ...quoted,
            ...(names.length ? [...(quoted.length ? [""] : []), `Files: ${names.join(", ")}`] : []),
            ...(link ? ["", `Reply from the project: ${link}`] : []),
          ],
          PROJECT_COMMENT_SETTING,
        ),
      }),
    );
    return [...owners, ...teamEmails()];
  }

  // The team posted: tell the project's team, and the client if they were invited to the project.
  // A reply goes to the client only when it answers the client's own post.
  const toTeamMembers = teamEmails();
  if (!project.clientAccess || project.internal) return toTeamMembers;
  if (parent && parent.authorType !== "client") return toTeamMembers;
  const clientEmail = parseAddress(text(client?.email));
  if (!clientEmail) return toTeamMembers;
  // The comment reply template (Settings → Email), with the project name as {{project}}. The link
  // is the client account sign-in page: projects have no share link.
  const { language, quotes } = clientDocumentLocale(db, project.clientSourceId);
  const t = documentTranslator(language, { quotes });
  const email = composeClientEmail(ctx, "comment_reply", {
    client,
    builtIn: defaultClientEmail({
      language,
      quotes,
      kind: "comment_reply",
      hasName: Boolean(text(client?.firstName)),
      project: true,
    }),
    vars: {
      document: t("project").toLocaleLowerCase(language),
      document_number: title,
      project: title,
      comment: [comment.body, names.length ? t("postFilesLine", { names: names.join(", ") }) : ""]
        .filter(Boolean)
        .join("\n\n"),
      link: ctx.portalLink() ?? "",
    },
  });
  return [
    ...toTeamMembers,
    {
      dedupeKey: `client:comment:${comment.sourceId}`,
      kind: "comment_reply",
      recipient: "client",
      toEmail: clientEmail,
      clientSourceId: client?.sourceId ?? null,
      entityType: "project",
      entitySourceId: project.sourceId,
      ...email,
    },
  ];
}

/**
 * A recurring template's invoice couldn't be created (src/server/recurring/recurring.ts): the
 * alarm tries again each day, so the owners hear once per issue date, under "An invoice couldn't be
 * delivered" (FreshBooks' "An invoice couldn't be delivered successfully"), by email and push.
 */
function recurringErrorMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  const id = text(p.profileSourceId);
  if (!id) return [];
  const profile = db
    .select()
    .from(recurringProfiles)
    .where(eq(recurringProfiles.sourceId, id))
    .get();
  const label = text(p.label) || text(profile?.profileNumber) || "a client";
  const path = `/recurring-templates/${id}/edit`;
  const link = ctx.appLink(path);
  const reason = text(p.message) || "The invoice couldn't be created.";
  const push = { path, summary: reason.slice(0, 160) };
  return toOwners(
    ctx,
    "invoiceDeliveryFailed",
    `recurring_error:${id}:${text(profile?.nextDate) || "unknown"}`,
    push,
    (owner) => ({
      kind: "recurring_error",
      entityType: "notification",
      entitySourceId: id,
      clientSourceId: profile?.clientSourceId ?? null,
      subject: `A recurring invoice for ${label} couldn't be created`,
      body: ownerBody(
        ctx,
        owner,
        [
          `The recurring template for ${label} couldn't create its invoice${profile?.nextDate ? ` dated ${profile.nextDate}` : ""}.`,
          "",
          reason,
          "",
          "It will be tried again tomorrow, or as soon as the template is saved.",
          ...(link ? ["", `Open the template: ${link}`] : []),
        ],
        "An invoice couldn't be delivered",
      ),
    }),
  );
}

/** An invited client shared a file on a project: tell the owners (same setting as comments). */
function clientFileMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  const projectId = text(p.projectSourceId);
  const project = projectId
    ? db.select().from(projects).where(eq(projects.sourceId, projectId)).get()
    : undefined;
  if (!project) return [];
  const title = project.title || project.sourceId;
  // The client named and uploaded it: one line each, and no links, in the system's own sentence.
  const who =
    emailSafeName(clientName(loadClient(db, project.clientSourceId), text(p.authorName))) ??
    "A client";
  const filename = emailSafeName(text(p.filename)) ?? "a file";
  const link = ctx.appLink(`/projects/${project.sourceId}`);
  const push = { path: `/projects/${project.sourceId}`, summary: filename };
  return toOwners(ctx, "projectComment", `client_file:${text(p.fileSourceId)}`, push, (owner) => ({
    kind: "client_file",
    entityType: "notification",
    entitySourceId: project.sourceId,
    clientSourceId: project.clientSourceId,
    subject: `${who} shared a file in project ${title}`,
    body: ownerBody(
      ctx,
      owner,
      [
        `${who}${p.authorEmail ? ` (${text(p.authorEmail)})` : ""} shared ${filename} in project ${title}.`,
        ...(link ? ["", `See the project's files: ${link}`] : []),
      ],
      PROJECT_COMMENT_SETTING,
    ),
  }));
}

/** Owner and client emails for a payment: online (Stripe) payments, or a recorded one the owner asked to send a receipt for. */
/**
 * A failed automatic charge (src/server/payments/saved-cards.ts), as FreshBooks emails it: the client
 * hears first ("Failed Payment to <business>"), with when it will be tried again; when the retry
 * fails too the invoice is declined, and the owner and the client are told. One email per attempt.
 */
function autoBillFailureMessages(
  ctx: Context,
  type: string,
  p: Record<string, unknown>,
): QueuedEmail[] {
  const { db } = ctx.deps;
  const inv = loadInvoice(db, p.invoiceSourceId);
  if (!inv) return [];
  const client = loadClient(db, inv.clientSourceId);
  const who = clientName(client, inv.organization);
  const number = inv.invoiceNumber || inv.sourceId;
  const money = ctx.money(inv.outstanding ?? inv.amount, inv.currencyCode);
  const attempt = Number(p.attempt) || 1;
  const bank = p.method === "bank";
  const reason = plainPaymentReason(text(p.message));
  const retrying = type === "invoice.autobill_retrying";
  // A template that saves invoices as drafts: the client hasn't been sent the invoice, so they get
  // no pay link for it; the owner is told to send it (FreshBooks only bills invoices it sends).
  const draft = p.invoiceDraft === true;
  const out: QueuedEmail[] = [];

  // The owner hears when the charge is declined, the first time too, when it will be retried
  // (#834): not only after the retry.
  {
    const link = ctx.appLink(`/invoices/${inv.sourceId}`);
    // Stripe didn't answer: the charge is being confirmed, and may well have gone through (#659).
    const unknown = p.unknown === true;
    const push = {
      path: `/invoices/${inv.sourceId}`,
      summary: unknown
        ? `The automatic ${bank ? "debit" : "charge"} of ${money} is being confirmed with Stripe.`
        : `The automatic ${bank ? "debit" : "charge"} of ${money} didn't go through.`,
    };
    out.push(
      ...toOwners(
        ctx,
        "paymentFailed",
        // "Being confirmed" has its own key: the decline that may follow it is emailed too (#659).
        `autobill_${unknown ? "unknown" : retrying ? "retrying" : "failed"}:${inv.sourceId}${attempt > 1 ? `:${attempt}` : ""}`,
        push,
        (owner) => ({
          kind: "payment_failed",
          entityType: "notification",
          entitySourceId: inv.sourceId,
          clientSourceId: inv.clientSourceId,
          subject: unknown
            ? `The automatic payment on invoice ${number} is being confirmed`
            : `${who} has had an unsuccessful payment on invoice ${number}`,
          body: ownerBody(
            ctx,
            owner,
            unknown
              ? [
                  `The automatic ${bank ? "debit" : "charge"} for invoice ${number} (${money}) is being confirmed with Stripe. Stripe didn't answer, so it's not known yet whether ${bank ? "the account was debited" : "the card was charged"}; it may well have gone through.`,
                  "",
                  "Freshbos checks with Stripe again shortly and records the payment if it went through. Until then the invoice's pay link is off and it isn't charged again. You can also check the payment in Stripe, then use Check with Stripe in Charge Card on the invoice.",
                  ...(link ? ["", `View the invoice: ${link}`] : []),
                ]
              : [
                  `The automatic ${bank ? "debit" : "charge"} for invoice ${number} (${money}) didn't go through${retrying ? `. It will be tried again within 24 hours` : attempt > 1 ? `, and it won't be tried again automatically` : ""}.`,
                  "",
                  reason || "The saved card wasn't charged.",
                  "",
                  draft
                    ? "The invoice is still a draft, so the client wasn't emailed about it. Send them the invoice so they can pay it online, or use Retry payment on the invoice."
                    : p.attempted === true
                      ? "The invoice is declined and still unpaid. The client can pay it with the invoice's link, or use Retry payment on the invoice."
                      : "The invoice is still unpaid. The client can pay it with the invoice's link.",
                  ...(link ? ["", `View the invoice: ${link}`] : []),
                ],
            PAYMENT_FAILED_SETTING,
          ),
        }),
      ),
    );
  }

  // The client hears about charges that were attempted (not "no card saved" or "Stripe is off"),
  // from the "Failed automatic payment" template, in their language.
  if (p.attempted === true && !draft) {
    const email = clientFailedPaymentEmail(ctx, inv, client, {
      card: text(p.card),
      bank,
      code: text(p.code),
      reason: text(p.reason ?? (retrying ? p.message : "")),
      retryAt: retrying ? text(p.retryAt) || null : undefined,
      dedupeKey: `client:autobill_${retrying ? "retrying" : "failed"}:${inv.sourceId}:${attempt}`,
    });
    if (email) out.push(email);
  }
  return out;
}

/**
 * A saved bank debit (or card charge) staff started with Charge Card that Stripe failed later
 * (payment_intent.payment_failed): the owner hears, as for a failed AutoPay charge, and the client
 * gets the "Failed Payment" email with the invoice's pay link. The webhook records this once per
 * PaymentIntent, and the dedupe keys hold to that too.
 */
function cardChargeFailureMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  // One debit that paid several invoices in the client portal (#604): one notice listing them (#620).
  const ids = Array.isArray(p.invoiceSourceIds) ? p.invoiceSourceIds.map(String) : [];
  if (ids.length > 1) return sharedChargeFailureMessages(ctx, p, ids);
  const inv = loadInvoice(db, p.invoiceSourceId);
  if (!inv) return [];
  const client = loadClient(db, inv.clientSourceId);
  const who = clientName(client, inv.organization);
  const number = inv.invoiceNumber || inv.sourceId;
  const bank = p.method === "bank";
  const card = text(p.card);
  const amount = ctx.money(text(p.amount) || inv.outstanding || inv.amount, inv.currencyCode);
  const reason = plainPaymentReason(text(p.message));
  const key = text(p.paymentIntentId) || inv.sourceId;
  const path = `/invoices/${inv.sourceId}`;
  const link = ctx.appLink(path);
  const what = bank ? "debit" : "charge";
  const email = clientFailedPaymentEmail(ctx, inv, client, {
    card,
    bank,
    code: "",
    reason,
    dedupeKey: `client:card_charge_failed:${key}`,
  });
  const out = toOwners(
    ctx,
    "paymentFailed",
    `card_charge_failed:${key}`,
    {
      path,
      summary: `The ${what} of ${amount}${card ? ` from ${card}` : ""} for invoice ${number} didn't go through.`,
    },
    (owner) => ({
      kind: "payment_failed",
      entityType: "notification",
      entitySourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      subject: `${who} has had an unsuccessful payment on invoice ${number}`,
      body: ownerBody(
        ctx,
        owner,
        [
          `The ${amount} ${what}${card ? ` from ${card}` : ""} for invoice ${number}, started with Charge Card, didn't go through.`,
          "",
          reason || "The payment failed.",
          "",
          email
            ? "The invoice is still unpaid. The client was emailed its link to pay it another way, or you can charge it again with Charge Card."
            : "The invoice is still unpaid. The client can pay it with the invoice's link, or you can charge it again with Charge Card.",
          ...(link ? ["", `View the invoice: ${link}`] : []),
        ],
        PAYMENT_FAILED_SETTING,
      ),
    }),
  );
  if (email) out.push(email);
  return out;
}

/**
 * A saved bank debit the client started in the portal for several invoices that failed later: one
 * email to each owner and one to the client, listing every invoice, instead of one per invoice (#620).
 */
function sharedChargeFailureMessages(
  ctx: Context,
  p: Record<string, unknown>,
  ids: string[],
): QueuedEmail[] {
  const { db } = ctx.deps;
  const rows = ids.map((id) => loadInvoice(db, id)).filter((r): r is InvoiceRow => Boolean(r));
  if (!rows.length) return [];
  const first = rows[0];
  const client = loadClient(db, first.clientSourceId);
  const who = clientName(client, first.organization);
  const list = rows.map((r) => r.invoiceNumber || r.sourceId).join(", ");
  const bank = p.method === "bank";
  const card = text(p.card);
  const amount = ctx.money(text(p.amount), first.currencyCode);
  const reason = plainPaymentReason(text(p.message));
  const key = text(p.paymentIntentId) || ids.join(",");
  const what = bank ? "debit" : "charge";
  const email = clientFailedPaymentEmail(ctx, first, client, {
    card,
    bank,
    code: "",
    reason,
    dedupeKey: `client:card_charge_failed:${key}`,
    many: { numbers: list, rows },
  });
  const path = first.clientSourceId ? `/clients/${first.clientSourceId}` : "/invoices";
  const out = toOwners(
    ctx,
    "paymentFailed",
    `card_charge_failed:${key}`,
    {
      path,
      summary: `The ${what} of ${amount}${card ? ` from ${card}` : ""} for invoices ${list} didn't go through.`,
    },
    (owner) => ({
      kind: "payment_failed",
      entityType: "notification",
      entitySourceId: first.sourceId,
      clientSourceId: first.clientSourceId,
      subject: `${who} has had an unsuccessful payment on invoices ${list}`,
      body: ownerBody(
        ctx,
        owner,
        [
          `The ${amount} ${what}${card ? ` from ${card}` : ""} that ${who} started in the client portal for ${rows.length} invoices didn't go through:`,
          "",
          ...rows.map((r) => {
            const link = ctx.appLink(`/invoices/${r.sourceId}`);
            return `- Invoice ${r.invoiceNumber || r.sourceId}${link ? `: ${link}` : ""}`;
          }),
          "",
          reason || "The payment failed.",
          "",
          email
            ? "The invoices are still unpaid. The client was emailed to pay them another way."
            : "The invoices are still unpaid. The client can pay them in their client account, or you can charge them with Charge Card.",
        ],
        PAYMENT_FAILED_SETTING,
      ),
    }),
  );
  if (email) out.push(email);
  return out;
}

/**
 * A saved card or bank account the client charged in the portal was declined there and then (#696):
 * the client saw it on the page, so only the owners hear, with the amount, card and invoices, as for
 * a debit that fails later (#620).
 */
function portalChargeDeclinedMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  const ids = Array.isArray(p.invoiceSourceIds) ? p.invoiceSourceIds.map(String) : [];
  const rows = ids.map((id) => loadInvoice(db, id)).filter((r): r is InvoiceRow => Boolean(r));
  if (!rows.length) return [];
  const first = rows[0];
  const who = clientName(loadClient(db, first.clientSourceId), first.organization);
  const list = rows.map((r) => r.invoiceNumber || r.sourceId).join(", ");
  const many = rows.length > 1;
  const card = text(p.card);
  const what = p.method === "bank" ? "debit" : "charge";
  const amount = ctx.money(text(p.amount), first.currencyCode);
  const reason = plainPaymentReason(text(p.message));
  const key = text(p.paymentIntentId) || `${ids.join(",")}:${Date.now()}`;
  const path =
    many && first.clientSourceId
      ? `/clients/${first.clientSourceId}`
      : `/invoices/${first.sourceId}`;
  const summary = `The ${amount} ${what}${card ? ` from ${card}` : ""} for invoice${many ? "s" : ""} ${list} didn't go through.`;
  return toOwners(
    ctx,
    "paymentFailed",
    `portal_charge_declined:${key}`,
    { path, summary },
    (owner) => ({
      kind: "payment_failed",
      entityType: "notification",
      entitySourceId: first.sourceId,
      clientSourceId: first.clientSourceId,
      subject: `${who} has had an unsuccessful payment on invoice${many ? "s" : ""} ${list}`,
      body: ownerBody(
        ctx,
        owner,
        [
          `${who} tried to pay in the client portal. ${summary}`,
          "",
          ...rows.map((r) => {
            const link = ctx.appLink(`/invoices/${r.sourceId}`);
            return `- Invoice ${r.invoiceNumber || r.sourceId}${link ? `: ${link}` : ""}`;
          }),
          "",
          reason || "The payment was declined.",
          "",
          `The invoice${many ? "s are" : " is"} still unpaid. The client can pay another way in their client account.`,
        ],
        PAYMENT_FAILED_SETTING,
      ),
    }),
  );
}

type InvoiceRow = NonNullable<ReturnType<typeof loadInvoice>>;
type ClientRow = ReturnType<typeof loadClient>;

/**
 * The client's "Failed Payment" email (the "Failed automatic payment" template, in their language)
 * with the invoice's pay link, or null when they have no address or the setting is off.
 * `retryAt` set (even null) means the charge will be tried again.
 */
function clientFailedPaymentEmail(
  ctx: Context,
  inv: InvoiceRow,
  client: ClientRow,
  f: {
    card: string;
    bank: boolean;
    code: string;
    reason: string;
    retryAt?: string | null;
    dedupeKey: string;
    /** Several invoices paid by one charge (#620): listed, their total due, the client account link. */
    many?: { numbers: string; rows: InvoiceRow[] };
  },
): QueuedEmail | null {
  const { db } = ctx.deps;
  const clientEmail = parseAddress(text(client?.email));
  if (!clientEmail || !ctx.settings.clientPaymentFailed) return null;
  const retrying = f.retryAt !== undefined;
  const number = f.many?.numbers ?? (inv.invoiceNumber || inv.sourceId);
  const due = (f.many?.rows ?? [inv]).reduce(
    (sum, r) => sum + (Number(r.outstanding ?? r.amount) || 0),
    0,
  );
  const { language, locale, quotes } = clientDocumentLocale(db, client?.sourceId);
  const t = documentTranslator(language, { quotes });
  // "Visa ending 4242" in the client's words, while the method charged is still the saved one.
  const saved = getSavedCard(db, client?.sourceId);
  const method =
    saved && cardLabel(saved) === f.card
      ? isBankMethodType(saved.methodType)
        ? saved.last4
          ? t("bankAccountEnding", { last4: saved.last4 })
          : t("bankAccount")
        : t("cardEnding", {
            brand: saved.brand
              ? saved.brand.charAt(0).toUpperCase() + saved.brand.slice(1)
              : "Card",
            last4: saved.last4 ?? "",
          })
      : f.card || t(f.bank ? "bankAccount" : "savedCard");
  const retryDate = retrying ? clientDate(ctx, f.retryAt ?? null, locale) : "";
  const email = composeClientEmail(ctx, "payment_failed", {
    client,
    builtIn: defaultClientEmail({ language, quotes, kind: "payment_failed" }),
    vars: {
      invoice_number: number,
      amount_due: formatMoney(
        due,
        text(inv.currencyCode) || getBusinessProfile(db).currency,
        locale,
      ),
      payment_method: method,
      // Written to the client: "Your bank needs you to confirm…", not the owner's wording.
      reason:
        f.code === "authentication_required"
          ? t("paymentFailedConfirmReason")
          : f.code === "mandate_missing"
            ? t("paymentFailedMandateReason")
            : f.reason,
      retry_date: retryDate,
      next_step: retrying
        ? t("paymentFailedRetry", { method, date: retryDate })
        : t("paymentFailedDeclined"),
      // Several invoices: the client account, where they're all listed to pay.
      link: f.many
        ? (ctx.portalLink() ?? "")
        : ctx.appLink("")
          ? shareLinkMarker("invoice", inv.sourceId)
          : "",
    },
  });
  return {
    dedupeKey: f.dedupeKey,
    kind: "payment_failed_client",
    recipient: "client",
    toEmail: clientEmail,
    clientSourceId: client?.sourceId ?? null,
    entityType: "invoice",
    entitySourceId: inv.sourceId,
    ...email,
  };
}

function paymentMessages(ctx: Context, type: string, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  const online = type !== "payments.create";
  const paymentId = text(online ? p.paymentSourceId : p.sourceId);
  const payment = paymentId
    ? db.select().from(payments).where(eq(payments.sourceId, paymentId)).get()
    : undefined;
  if (!online) {
    // A payment recorded in Freshbos: the client is emailed only when "Send client a payment
    // notification email" was ticked, and the owner, who recorded it, isn't emailed.
    const raw = isRecord(payment?.rawJson) ? payment.rawJson : {};
    if (!payment || !(payment.sendClientNotification || raw.send_client_notification === true))
      return [];
  }
  const inv = loadInvoice(db, payment?.invoiceSourceId ?? p.invoiceSourceId);
  if (!inv) return [];
  const client = loadClient(db, inv.clientSourceId ?? payment?.clientSourceId);
  const who = clientName(client, inv.organization || text(p.customerName));
  const number = inv.invoiceNumber || inv.sourceId;
  const currency = payment?.currencyCode || text(p.currencyCode) || inv.currencyCode;
  // What the client was charged (#703): the payment plus the tip and card rounding its charge
  // booked beside it (a $50.10 payment with a $7.77 tip was a $57.87 charge).
  const extras = online && payment ? chargeExtrasFor(db, payment.sourceId) : null;
  const paidMinor =
    toThousandths(payment?.amount ?? (p.amount as string | undefined)) +
    (extras ? extras.tipMinor + extras.roundingMinor : 0);
  const paid = fromThousandths(paidMinor);
  const amount = ctx.money(paid, currency);
  const ownerExtras = extras
    ? [
        extras.tipMinor > 0 ? `a ${ctx.money(fromThousandths(extras.tipMinor), currency)} tip` : "",
        extras.roundingMinor > 0
          ? `${ctx.money(fromThousandths(extras.roundingMinor), currency)} of card rounding`
          : "",
      ].filter(Boolean)
    : [];
  const including = ownerExtras.length ? `, including ${ownerExtras.join(" and ")}` : "";
  const outstandingNum = Number(inv.outstanding ?? 0);
  const balanceLine =
    outstandingNum > 0
      ? `Amount outstanding: ${ctx.money(outstandingNum, inv.currencyCode)}`
      : "The invoice is now paid in full.";
  const autoBill = p.autoBill === true;
  const bankDebit = p.autoBillMethod === "bank";
  // Stripe retries a webhook until it's acknowledged: the payment (or the event) keys the email.
  const key = `${paymentId || `${type}:${inv.sourceId}:${text(p.amount)}`}`;
  const out: QueuedEmail[] = [];

  // A card staff charged themselves (virtual terminal): only the client's receipt.
  if (online && p.virtualTerminal !== true) {
    const link = ctx.appLink(`/invoices/${inv.sourceId}`);
    out.push(
      ...toOwners(
        ctx,
        "invoicePaid",
        `payment:${key}`,
        {
          path: `/invoices/${inv.sourceId}`,
          summary: `${autoBill ? (bankDebit ? "Bank account debited" : "Card charged") : "Paid online"}: ${amount}. ${balanceLine}`,
        },
        (owner) => ({
          kind: "payment_received",
          entityType: "notification",
          entitySourceId: inv.sourceId,
          clientSourceId: inv.clientSourceId,
          // Balance still due: a partial payment, not "has paid".
          subject:
            outstandingNum > 0
              ? `${who} made a partial payment on invoice ${number}`
              : `${who} has paid invoice ${number}`,
          body: ownerBody(
            ctx,
            owner,
            [
              autoBill
                ? `${who}'s saved ${bankDebit ? "bank account was debited" : "card was charged"} ${amount} for invoice ${number}${including}.`
                : `${who} paid ${amount} online for invoice ${number}${including}.`,
              balanceLine,
              ...(link ? ["", `View the invoice: ${link}`] : []),
            ],
            "An online payment is received",
          ),
        }),
      ),
    );
  }

  const clientEmail = parseAddress(text(client?.email));
  if (clientEmail && (!online || ctx.settings.clientPaymentReceipt)) {
    // In the client's language and number format, from the payment receipt template.
    const { language, locale, quotes } = clientDocumentLocale(db, client?.sourceId);
    const t = documentTranslator(language);
    const email = composeClientEmail(ctx, "payment_receipt", {
      client,
      builtIn: defaultClientEmail({
        language,
        quotes,
        kind: "payment_receipt",
        autoBill,
        bankDebit,
        paidInFull: outstandingNum <= 0,
      }),
      vars: {
        invoice_number: number,
        amount_paid: formatMoney(Number(paid) || 0, text(currency), locale),
        payment_breakdown: extras
          ? [
              extras.tipMinor > 0
                ? t("receiptIncludesTip", {
                    amount: formatMoney(
                      Number(fromThousandths(extras.tipMinor)),
                      text(currency),
                      locale,
                    ),
                  })
                : "",
              extras.roundingMinor > 0
                ? t("receiptIncludesRounding", {
                    amount: formatMoney(
                      Number(fromThousandths(extras.roundingMinor)),
                      text(currency),
                      locale,
                    ),
                  })
                : "",
            ]
              .filter(Boolean)
              .join(" ")
          : "",
        payment_date: clientDate(ctx, payment?.date || new Date().toISOString(), locale),
        amount_outstanding: formatMoney(
          Math.max(0, outstandingNum),
          text(inv.currencyCode || currency),
          locale,
        ),
        link: ctx.appLink("") ? shareLinkMarker("invoice", inv.sourceId) : "",
      },
    });
    out.push({
      dedupeKey: `client:payment:${key}`,
      kind: "payment_receipt",
      recipient: "client",
      toEmail: clientEmail,
      clientSourceId: client?.sourceId ?? null,
      entityType: "invoice",
      entitySourceId: inv.sourceId,
      ...email,
    });
  }
  return out;
}

/**
 * Several invoices paid with one charge in the client portal (#721): one owner email and one client
 * receipt for the charge, listing each invoice and what it was paid, instead of one of each per
 * invoice. Keyed by the charge, so a retried webhook queues nothing new.
 */
function sharedPaymentMessages(ctx: Context, p: Record<string, unknown>): QueuedEmail[] {
  const { db } = ctx.deps;
  const list = Array.isArray(p.invoices) ? p.invoices.filter(isRecord) : [];
  const paid = list.flatMap((x) => {
    const inv = loadInvoice(db, x.invoiceSourceId);
    return inv ? [{ inv, amount: text(x.amount) }] : [];
  });
  if (paid.length === 0) return [];
  const first = paid[0].inv;
  const client = loadClient(db, text(p.clientSourceId) || first.clientSourceId);
  const who = clientName(client, first.organization);
  const currency = text(p.currencyCode) || first.currencyCode;
  const numbers = paid.map(({ inv }) => inv.invoiceNumber || inv.sourceId);
  const listed = numbers.join(", ");
  const amount = ctx.money(text(p.amount), currency);
  const outstanding = paid.reduce((sum, { inv }) => sum + (Number(inv.outstanding ?? 0) || 0), 0);
  const key = text(p.chargeRef) || paid.map(({ inv }) => inv.sourceId).join(",");
  const path = client ? `/clients/${client.sourceId}` : "/invoices";
  const link = ctx.appLink(path);
  const out = toOwners(
    ctx,
    "invoicePaid",
    `payment:charge:${key}`,
    { path, summary: `Paid online: ${amount} for invoices ${listed}.` },
    (owner) => ({
      kind: "payment_received",
      entityType: "notification",
      entitySourceId: first.sourceId,
      clientSourceId: client?.sourceId ?? first.clientSourceId,
      subject:
        outstanding > 0
          ? `${who} made a payment on invoices ${listed}`
          : `${who} has paid invoices ${listed}`,
      body: ownerBody(
        ctx,
        owner,
        [
          `${who} paid ${amount} online for ${paid.length} invoices:`,
          ...paid.map(({ inv, amount: a }) => {
            const left = Number(inv.outstanding ?? 0);
            return `- Invoice ${inv.invoiceNumber || inv.sourceId}: ${ctx.money(a, currency)}${left > 0 ? ` (${ctx.money(left, inv.currencyCode)} outstanding)` : " (paid in full)"}`;
          }),
          ...(link ? ["", `View the client: ${link}`] : []),
        ],
        "An online payment is received",
      ),
    }),
  );

  const clientEmail = parseAddress(text(client?.email));
  if (client && clientEmail && ctx.settings.clientPaymentReceipt) {
    const { language, locale, quotes } = clientDocumentLocale(db, client.sourceId);
    const t = documentTranslator(language, { quotes });
    const email = composeClientEmail(ctx, "payment_receipt", {
      client,
      builtIn: defaultClientEmail({
        language,
        quotes,
        kind: "payment_receipt",
        paidInFull: outstanding <= 0,
        manyInvoices: paid.length > 1,
      }),
      vars: {
        invoice_number: listed,
        amount_paid: formatMoney(Number(text(p.amount)) || 0, text(currency), locale),
        // Each invoice and what of the charge paid it.
        payment_breakdown: paid
          .map(
            ({ inv, amount: a }) =>
              `${t("invoiceNo", { number: inv.invoiceNumber || inv.sourceId })}: ${formatMoney(Number(a) || 0, text(currency), locale)}`,
          )
          .join("\n"),
        payment_date: clientDate(ctx, new Date().toISOString(), locale),
        amount_outstanding: formatMoney(Math.max(0, outstanding), text(currency), locale),
        // Several invoices: the client account, where they're all listed.
        link: ctx.portalLink() ?? "",
      },
    });
    out.push({
      dedupeKey: `client:payment:charge:${key}`,
      kind: "payment_receipt",
      recipient: "client",
      toEmail: clientEmail,
      clientSourceId: client.sourceId,
      entityType: "invoice",
      entitySourceId: first.sourceId,
      ...email,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Delivery (Durable Object alarm)
// ---------------------------------------------------------------------------

/** When queued notification emails are next due (epoch ms), or null when there are none. */
export function notificationsPendingAt(db: DatabaseClient): number | null {
  const row = db
    .select({ at: notificationEmails.nextAttemptAt })
    .from(notificationEmails)
    .where(eq(notificationEmails.status, "pending"))
    .orderBy(asc(notificationEmails.nextAttemptAt))
    .limit(1)
    .get();
  if (!row) return null;
  const at = Date.parse(row.at ?? "");
  return Number.isFinite(at) ? at : Date.now();
}

export type DeliveryResult = { sent: number; failed: number; retrying: number; skipped: number };

/**
 * Sends the queued notification emails that are due. Returns when to run next (epoch ms) or null.
 * Never throws.
 */
export async function deliverNotificationEmails(
  deps: { db: DatabaseClient; sqlite: SqliteDatabase },
  opts: { now?: Date; onResult?: (r: DeliveryResult) => void } = {},
): Promise<number | null> {
  const { db } = deps;
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const result: DeliveryResult = { sent: 0, failed: 0, retrying: 0, skipped: 0 };
  try {
    // Cut off mid-send (the alarm died): the message may have gone out, so it isn't sent again.
    db.update(notificationEmails)
      .set({
        status: "failed",
        lastError: "Sending was interrupted, so it wasn't retried in case it was delivered.",
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(notificationEmails.status, "sending"),
          lte(
            notificationEmails.updatedAt,
            new Date(now.getTime() - STUCK_SENDING_MS).toISOString(),
          ),
        ),
      )
      .run();

    const due = db
      .select()
      .from(notificationEmails)
      .where(
        and(
          eq(notificationEmails.status, "pending"),
          lte(notificationEmails.nextAttemptAt, nowIso),
        ),
      )
      .orderBy(asc(notificationEmails.nextAttemptAt))
      .limit(BATCH)
      .all();

    for (const row of due) {
      const attempts = row.attempts + 1;
      // Claim it: an overlapping run that already took it finds it no longer pending.
      const claimed = deps.sqlite
        .prepare(
          "UPDATE notification_emails SET status = 'sending', attempts = ?, updated_at = ? WHERE dedupe_key = ? AND status = 'pending'",
        )
        .run(attempts, new Date().toISOString(), row.dedupeKey) as { changes?: number };
      if (!claimed.changes) continue;

      const finish = (values: Partial<typeof notificationEmails.$inferInsert>) =>
        db
          .update(notificationEmails)
          .set({ ...values, updatedAt: new Date().toISOString() })
          .where(eq(notificationEmails.dedupeKey, row.dedupeKey))
          .run();
      try {
        // Share links go into the email but not into Sent Emails.
        const links = resolveShareLinks(db, row.body, row);
        const sent = await sendEmail(db, {
          toEmail: row.toEmail,
          subject: row.subject,
          body: links.sent,
          storedBody: links.stored,
          clientSourceId: row.clientSourceId,
          entityType: row.entityType,
          entitySourceId: row.entitySourceId,
          // The kind picks the template's Reply-To (src/server/services/email-service.ts).
          kind: row.kind,
          attachPdf: false,
        });
        finish({ status: "sent", sentEmailSourceId: sent.sourceId, lastError: null });
        result.sent++;
      } catch (err) {
        const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
        if (err instanceof EmailDeliveryError && attempts < MAX_ATTEMPTS) {
          const retryAt = new Date(Date.now() + RETRY_BASE_MS * 2 ** (attempts - 1));
          finish({ status: "pending", nextAttemptAt: retryAt.toISOString(), lastError: message });
          result.retrying++;
        } else if (err instanceof EmailDeliveryError) {
          finish({ status: "failed", lastError: message });
          result.failed++;
        } else {
          // Email was switched off or the address is no good: retrying won't help.
          finish({ status: "skipped", lastError: message });
          result.skipped++;
        }
      }
    }
  } catch (err) {
    console.error(`[${APP_NAME}] Sending notification emails failed`, err);
  }
  opts.onResult?.(result);
  try {
    return notificationsPendingAt(db);
  } catch {
    return null;
  }
}

/** Queued notification emails, newest first (tests and diagnostics). */
export function listNotificationEmails(db: DatabaseClient, statuses?: string[]) {
  const q = db.select().from(notificationEmails);
  return (statuses?.length ? q.where(inArray(notificationEmails.status, statuses)) : q).all();
}

// ---------------------------------------------------------------------------
// "Send a thank you" (#629)
// ---------------------------------------------------------------------------

/** Where the thank-you's invoice link goes; filled in when it is sent, never stored. */
export const THANK_YOU_LINK_FIELD = "{{link}}";

/**
 * The "Send a thank you" email for a payment, from the payment thank-you template (Settings →
 * Email → Email templates): the business's own text, or the built-in text in the client's
 * language. The invoice link stays as {{link}} (see sendPaymentThankYou). Null when the payment
 * or its invoice is gone.
 */
export function paymentThankYouDraft(
  deps: Deps,
  paymentSourceId: string,
): {
  toEmail: string;
  subject: string;
  body: string;
  clientSourceId: string | null;
  invoiceSourceId: string;
  /** Nothing is left of the payment: it was refunded in full (#699). */
  refundedInFull: boolean;
} | null {
  const { db } = deps;
  const payment = db.select().from(payments).where(eq(payments.sourceId, paymentSourceId)).get();
  const inv = payment?.invoiceSourceId ? loadInvoice(db, payment.invoiceSourceId) : undefined;
  if (!payment || !inv) return null;
  const ctx = contextFor(deps, []);
  const client = loadClient(db, payment.clientSourceId ?? inv.clientSourceId);
  const { language, locale, quotes } = clientDocumentLocale(db, client?.sourceId);
  const currency = text(payment.currencyCode) || text(inv.currencyCode);
  const email = composeClientEmail(ctx, "payment_thank_you", {
    client,
    builtIn: defaultClientEmail({
      language,
      quotes,
      kind: "payment_thank_you",
      hasName: Boolean(text(client?.firstName)),
    }),
    vars: {
      invoice_number: inv.invoiceNumber || inv.sourceId,
      amount_paid: formatMoney(Number(payment.amount) || 0, currency, locale),
      payment_date: clientDate(ctx, payment.date || "", locale),
      amount_outstanding: formatMoney(
        Math.max(0, Number(inv.outstanding ?? 0) || 0),
        text(inv.currencyCode) || currency,
        locale,
      ),
      // Without APP_URL there's no link, and its line is left out.
      link: ctx.appLink("") ? THANK_YOU_LINK_FIELD : "",
    },
  });
  return {
    toEmail: parseAddress(text(client?.email)) ?? "",
    subject: email.subject,
    body: email.body,
    clientSourceId: client?.sourceId ?? inv.clientSourceId ?? null,
    invoiceSourceId: inv.sourceId,
    refundedInFull: !(Number(payment.amount) > 0) && paymentRefundsOf(payment.rawJson),
  };
}

/** True when the payment had refunds recorded (an online payment's refunds, refunds.ts). */
function paymentRefundsOf(rawJson: unknown): boolean {
  return (
    isRecord(rawJson) && Array.isArray(rawJson.stripe_refunds) && rawJson.stripe_refunds.length > 0
  );
}

/**
 * Sends a thank-you for a payment now: no PDF, filed in Sent Emails under the payment, the
 * invoice's share link put in for the client and left out of the stored copy.
 */
export async function sendPaymentThankYou(
  deps: Deps,
  input: {
    paymentSourceId: string;
    invoiceSourceId: string;
    clientSourceId: string | null;
    to: string;
    cc?: string | null;
    subject: string;
    body: string;
  },
) {
  const links = resolveShareLinks(
    deps.db,
    input.body.replaceAll(THANK_YOU_LINK_FIELD, shareLinkMarker("invoice", input.invoiceSourceId)),
    {
      entityType: "invoice",
      entitySourceId: input.invoiceSourceId,
      clientSourceId: input.clientSourceId,
    },
  );
  return sendEmail(deps.db, {
    toEmail: input.to,
    ccEmail: input.cc ?? null,
    subject: input.subject,
    body: links.sent,
    storedBody: links.stored,
    clientSourceId: input.clientSourceId,
    entityType: "payment",
    entitySourceId: input.paymentSourceId,
    kind: "payment_thank_you",
    attachPdf: false,
  });
}
