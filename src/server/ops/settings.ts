/**
 * Business settings: GET /api/settings, GET/PUT /api/settings/:section.
 * Secrets never leave the server: they come back as "" plus a `<field>Set` flag (redactSettings).
 */
import { checkedHourlyRate } from "../../shared/money";
import { loadReportBusinessInfo, writeDefaultHourlyRate } from "../repositories/business-info";
import { normalizePaymentTermsDays } from "../../shared/invoice-terms";
import { syncPeriodCloses } from "../repositories/period-closes";
import { runFeeExpensesStep } from "../payments/fee-expenses";
import { diffValues } from "../../shared/audit-changes";
import { normalizeClientAccess, restrictsClients } from "../../shared/client-access";
import { z } from "zod";
import { lateFeeProblem, normalizeRemindersSettings } from "../../shared/late-payments";
import { isValidFiscalYearEnd, parseFiscalYearEndMonth } from "../../shared/fiscal-year";
import { APP_NAME } from "../../shared/app-info";
import { runAfterResponse } from "../app-context";
import { listTeamMembers } from "../services/auth-service";
import {
  createEmailTransport,
  emailSetupProblem,
  emailTransportNeedsOwnerReview,
  fromAddressIsBusinessEmail,
  isEmailConfigured,
  parseAddress,
  resolveEmailTransportConfig,
  sendEmail,
} from "../services/email-service";
import type { EmailTransportConfig } from "../services/email-service";
import {
  EMAIL_TEMPLATE_IDS,
  emailTemplateType,
  TEMPLATE_BODY_MAX,
  TEMPLATE_SUBJECT_MAX,
} from "../../shared/email-templates";
import type { EmailTemplateId, SavedEmailTemplate } from "../../shared/email-templates";
import {
  isEditableSection,
  isSecretKey,
  isValidCurrency,
  isValidTimezone,
  fiscalYearFrom,
  getBusinessProfile,
  readSettings,
  redactSettings,
  writeSettingsSection,
} from "../settings-store";
import {
  getPayPalStatus,
  getStripeConfig,
  getStripeStatus,
  stripeKeyModeMismatch,
} from "./public-shared";
import { stripeAccountCurrencies, stripeCurrencyWarning } from "../payments/stripe-currencies";
import { plaidStatus } from "../services/banking-service";
import { TIME_ROUNDING_CHOICES } from "../../shared/time-rates";
import { TIME_ENTRY_FORMATS } from "../../shared/time-entry-times";
import { nonPrimaryBusinessId } from "../business-context";
import { requirePermission } from "./domain-shared";
import { requireAllExpenses } from "./record-scope";
import { assertFileAllowed } from "./domain-files";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import { FreshAuthInput, requireFreshOwnerAuth } from "./fresh-auth";
import { eq } from "drizzle-orm";
import { files } from "../../db/schema";
import { deleteDocumentLogoCopy } from "../services/document-logo";
import { DATE_FORMAT_CHOICES, normalizeDateFormat } from "../../shared/field-date-format";

/** Stripe secret (sk_) or restricted (rk_) API key, live or test mode. */
export const STRIPE_SECRET_KEY_RE = /^(sk|rk)_(live|test)_[A-Za-z0-9_]{4,}$/;
/** Stripe webhook endpoint signing secret. */
export const STRIPE_WEBHOOK_SECRET_RE = /^whsec_[A-Za-z0-9_+/=]{4,}$/;

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function isValidLocale(tag: string): boolean {
  try {
    return (
      Intl.getCanonicalLocales(tag).length === 1 &&
      Intl.NumberFormat.supportedLocalesOf([tag]).length === 1
    );
  } catch {
    return false;
  }
}

const isRecord = (v: unknown): v is Record<string, any> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Deletes the document copy of the logo the business had before, when it no longer uses it. */
async function dropReplacedLogoCopy(ctx: OpContext, before: unknown, after: unknown) {
  const logoOf = (v: unknown) =>
    isRecord(v) && typeof v.logoFileSourceId === "string" ? v.logoFileSourceId.trim() : "";
  const old = logoOf(before);
  if (!old || old === logoOf(after)) return;
  const row = ctx.db
    .select({ localPath: files.localPath })
    .from(files)
    .where(eq(files.sourceId, old))
    .get();
  await deleteDocumentLogoCopy(ctx.storage, row?.localPath);
}

function stripeCurrenciesStatus(services: Parameters<typeof getStripeConfig>[0]) {
  const cached = stripeAccountCurrencies(services.db, getStripeConfig(services));
  if (!cached) return null;
  return {
    country: cached.country,
    currencies: cached.currencies,
    fetchedAt: cached.fetchedAt ? new Date(cached.fetchedAt).toISOString() : null,
    error: cached.error,
  };
}

/** GET /api/settings: every section, redacted, plus whether email and Stripe are usable. */
export const getAll = defineOp({
  access: "session",
  run: ({ db, env }) => {
    const raw = readSettings(db) as Record<string, any>;
    const all = redactSettings(raw) as Record<string, any>;
    all["time-tracking"] = withDefaultHourlyRate(db, all["time-tracking"]);
    const emailProblem = emailSetupProblem(db);
    all.emails = {
      ...(isRecord(all.emails) ? all.emails : {}),
      configured: emailProblem === null,
      /** What's missing when it isn't configured (e.g. "no From address for Resend"). */
      problem: emailProblem,
      /** The provider mail goes through: EMAIL_PROVIDER (Worker variable) or the saved setting. */
      activeProvider: resolveEmailTransportConfig(db).provider,
      /** True when a business sending setup wasn't saved/confirmed by an owner yet (#953). */
      transportNeedsOwnerReview: emailTransportNeedsOwnerReview(db),
    };
    const stripe = getStripeStatus({ db, env });
    const paypal = getPayPalStatus({ db });
    const plaid = plaidStatus(db, env.vars);
    const { stripeAccount: _cache, ...paymentsSection } = isRecord(all.payments)
      ? all.payments
      : ({} as Record<string, any>);
    all.payments = {
      ...paymentsSection,
      /** "Pay now" is offered: Stripe is switched on and both the secret key and the webhook secret are set. */
      stripeConfigured: stripe.ready,
      stripeSecretKeyConfigured: stripe.secretKeySet,
      stripeWebhookSecretConfigured: stripe.webhookSecretSet,
      stripeSecretsFromEnv: Boolean(env.stripeSecretKey),
      /** This business's webhook paths: business #1 keeps the bare ones (#290). */
      webhookPaths: webhookPaths(db),
      /** STRIPE_PUBLISHABLE_KEY, when set. It wins over the saved key, so Settings shows it read-only. */
      stripePublishableKeyFromEnv: env.stripePublishableKey ?? null,
      /** The publishable and secret keys in effect are from different modes (live vs test). */
      stripeKeyModeMismatch: stripeKeyModeMismatch({ db, env }),
      /**
       * The currencies the Stripe account can charge (#461), read from Stripe and cached; null when
       * not known yet. `stripeAccount` (the raw cache) is replaced by this.
       */
      stripeCurrencies: stripeCurrenciesStatus({ db, env }),
      /** Open invoices and clients in currencies the Stripe account can't charge, or null. */
      stripeCurrencyWarning: stripeCurrencyWarning(
        db,
        getStripeConfig({ db, env }),
        getBusinessProfile(db).currency || "USD",
      ),
      /** PayPal is offered to clients: switched on, with the client ID, secret and webhook ID. */
      paypalConfigured: paypal.ready,
      paypalCredentialsConfigured: paypal.credentialsSet,
      paypalWebhookIdConfigured: paypal.webhookIdSet,
      /** Plaid credentials exist, from PLAID_CLIENT_ID/PLAID_SECRET or Settings. */
      plaidConfigured: plaid.configured,
      /** The Plaid environment in effect (sandbox or production). */
      plaidEnvironment: plaid.environment,
    };
    return all;
  },
});

export const SectionInput = z.object({ section: z.string().trim().min(1).max(64) });

/** GET /api/settings/:section (redacted; `{}` for an unknown section). */
/**
 * Settings → Time Tracking shows the default hourly rate (#795), kept in business settings where
 * time valuing reads it, with the base currency it is in.
 */
function withDefaultHourlyRate(db: OpContext["db"], section: unknown): Record<string, unknown> {
  const info = loadReportBusinessInfo(db);
  return {
    ...(isRecord(section) ? section : {}),
    defaultHourlyRate: info.defaultHourlyRate,
    defaultHourlyRateCurrency: info.baseCurrency,
  };
}

export const getSection = defineOp({
  access: "session",
  input: SectionInput,
  run: ({ db }, { section }) => {
    const all = readSettings(db) as Record<string, unknown>;
    if (section === "reminders") return normalizeRemindersSettings(all.reminders);
    if (section === "time-tracking") return withDefaultHourlyRate(db, all[section]);
    if (section === "emails") {
      const redacted = redactSettings(Object.hasOwn(all, section) ? all[section] : {});
      return {
        ...(isRecord(redacted) ? redacted : {}),
        transportNeedsOwnerReview: emailTransportNeedsOwnerReview(db),
      };
    }
    return redactSettings(Object.hasOwn(all, section) ? all[section] : {});
  },
});

export const UpdateSectionInput = SectionInput.extend({
  // Never a list: it would replace the whole section, its keys included, past the checks below.
  body: z.record(z.string(), z.unknown(), { error: "Body must be an object" }),
});

/** The `templates` map of the emails section, checked: FreshBooks' length limits and real addresses. */
function validateEmailTemplates(value: unknown): Record<string, SavedEmailTemplate> {
  if (!isRecord(value)) throw new OpError(400, "Email templates must be an object");
  const out: Record<string, SavedEmailTemplate> = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!(EMAIL_TEMPLATE_IDS as readonly string[]).includes(id))
      throw new OpError(400, `Unknown email template '${id}'`);
    const t = isRecord(raw) ? raw : {};
    const field = (k: string) => (typeof t[k] === "string" ? (t[k] as string) : "");
    const label = emailTemplateType(id as EmailTemplateId).label;
    const subject = field("subject")
      .replaceAll(/[\r\n]+/g, " ")
      .trim();
    if (subject.length > TEMPLATE_SUBJECT_MAX)
      throw new OpError(
        400,
        `${label} email: the subject can be up to ${TEMPLATE_SUBJECT_MAX} characters`,
      );
    const body = field("body").replace(/\s+$/, "");
    if (body.length > TEMPLATE_BODY_MAX)
      throw new OpError(
        400,
        `${label} email: the message can be up to ${TEMPLATE_BODY_MAX} characters`,
      );
    const signature = field("signature").replace(/\s+$/, "");
    if (signature.length > 1000)
      throw new OpError(400, `${label} email: the signature can be up to 1000 characters`);
    const replyTo = field("replyTo").trim();
    if (replyTo && !parseAddress(replyTo))
      throw new OpError(400, `${label} email: the reply-to address isn't a valid email address`);
    out[id] = { subject, body, signature, replyTo };
  }
  return out;
}

/** Settings → Email fields that decide where mail goes and whose account sends it. */
const EMAIL_TRANSPORT_FIELDS = [
  "provider",
  "smtpHost",
  "smtpPort",
  "smtpSecure",
  "smtpUser",
  "smtpPass",
  "smtpFrom",
  "apiKey",
] as const;
const EMAIL_SECRET_FIELDS = new Set<string>(["smtpPass", "apiKey"]);

/**
 * The transport fields as the mailer reads them, so the owner-only check below compares the value
 * that is stored: smtpSecure a boolean, smtpPort a port number (or empty), the rest text. Anything
 * else is a 400, never a value the check reads one way and the mailer another.
 */
export function normalizeEmailTransportFields(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...body };
  for (const field of EMAIL_TRANSPORT_FIELDS) {
    if (!(field in out)) continue;
    const value = out[field];
    if (field === "smtpSecure") {
      if (value === null || value === undefined || value === "") out[field] = false;
      else if (value === true || value === "true") out[field] = true;
      else if (value === false || value === "false") out[field] = false;
      else throw new OpError(400, "smtpSecure must be true or false");
      continue;
    }
    if (field === "smtpPort") {
      if (value === null || value === undefined || value === "") {
        out[field] = "";
        continue;
      }
      const port = typeof value === "number" ? value : Number(String(value).trim());
      if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof value === "boolean")
        throw new OpError(400, "smtpPort must be a port number from 1 to 65535");
      out[field] = port;
      continue;
    }
    if (value !== null && value !== undefined && typeof value !== "string")
      throw new OpError(400, `${field} must be text`);
  }
  return out;
}

/**
 * With no From address of its own (Settings → Email, EMAIL_FROM or SMTP_FROM), mail goes out from
 * the business email: changing it then changes the From address, which only an owner may do.
 */
export function assertBusinessEmailChangeAllowed(ctx: OpContext, nextEmail: unknown): void {
  if (nextEmail === undefined) return;
  const role = ctx.session?.member.role;
  if (!role || role === "owner") return;
  if (!fromAddressIsBusinessEmail(ctx.db)) return;
  const norm = (v: unknown) =>
    v === null || v === undefined ? "" : String(v).trim().toLowerCase();
  if (norm(nextEmail) === norm(getBusinessProfile(ctx.db).email)) return;
  throw new OpError(
    403,
    "This business sends its email from the business email address, so only an owner can change it. Set a From address in Settings → Email first.",
    { fields: ["email"] },
  );
}

/** The transport fields `body` would change (a secret: any value but empty, which keeps it). */
function changedEmailTransportFields(db: OpContext["db"], body: Record<string, unknown>): string[] {
  const current = (readSettings(db) as Record<string, any>).emails ?? {};
  const norm = (field: string, value: unknown) => {
    const text = value === null || value === undefined ? "" : String(value).trim();
    if (field === "provider") return text.toLowerCase() || "smtp";
    if (field === "smtpSecure") return String(value === true || text === "true");
    return field === "smtpFrom" ? text.toLowerCase() : text;
  };
  return EMAIL_TRANSPORT_FIELDS.filter((field) => {
    if (!(field in body)) return false;
    const next = body[field];
    if (EMAIL_SECRET_FIELDS.has(field)) {
      if (next === null) return String(current[field] ?? "").trim() !== "";
      return typeof next === "string" ? next.trim() !== "" : next !== undefined && next !== "";
    }
    return norm(field, next) !== norm(field, current[field]);
  });
}

/**
 * Settings → Payments fields that decide where clients' payments go: the Stripe and PayPal keys,
 * webhook secrets and PayPal's sandbox switch. Only the owner changes them, with their password
 * again (and the two-factor code, when it's on), like off-site backups. Admins still see the page
 * (secrets masked) and turn payment methods on or off.
 */
export const PAYMENT_GATEWAY_FIELDS = [
  "stripeSecretKey",
  "stripeWebhookSecret",
  "stripePublishableKey",
  "paypalClientId",
  "paypalClientSecret",
  "paypalWebhookId",
  "paypalSandbox",
] as const;

/** The gateway fields this update changes. A blank secret is "unchanged"; `null` clears it. */
function changedGatewayFields(
  current: Record<string, unknown>,
  body: Record<string, unknown>,
): string[] {
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return PAYMENT_GATEWAY_FIELDS.filter((key) => {
    if (!Object.hasOwn(body, key)) return false;
    const next = body[key];
    // Only `true` is the sandbox, as getPayPalConfig reads it.
    if (key === "paypalSandbox") return (next === true) !== (current[key] === true);
    if (isSecretKey(key)) {
      if (next === null) return text(current[key]) !== "";
      return text(next) !== "" && text(next) !== text(current[key]);
    }
    return text(next) !== text(current[key]);
  });
}

/** Whether this update changes the AI provider or its key: whose account expenses are sent to. */
function changesAiAccount(current: unknown, body: Record<string, unknown>): boolean {
  const ai = isRecord(current) ? current : {};
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (body.provider !== undefined && text(body.provider) !== text(ai.provider)) return true;
  return body.apiKey === null ? text(ai.apiKey) !== "" : text(body.apiKey) !== "";
}

/** PUT /api/settings/:section. An empty or missing secret means "unchanged"; `null` clears it. */
export const updateSection = defineOp({
  access: "session",
  input: UpdateSectionInput,
  run: async (ctx, { section, body }) => {
    const auth = ctx.session!;
    if (!isEditableSection(section))
      throw new OpError(400, `Unknown settings section '${section}'`);
    if (!Array.isArray(body)) {
      const cur = body.defaultCurrency ?? body.baseCurrencyCode;
      if (
        section === "finance" &&
        typeof cur === "string" &&
        cur &&
        !isValidCurrency(cur.toUpperCase())
      ) {
        throw new OpError(400, "Unknown currency code");
      }
      if (
        section === "finance" &&
        ((body.fiscalYearEnd !== undefined && String(body.fiscalYearEnd ?? "").trim()) ||
          body.fiscalYearStart !== undefined) &&
        !fiscalYearFrom(body)
      ) {
        throw new OpError(400, 'Fiscal year end must be a date such as "June 30" or "06-30"');
      }
      if (section === "payments") {
        // The Stripe account's currency list is read from Stripe, never written through the API.
        if ("stripeAccount" in body) {
          const { stripeAccount: _ignored, ...rest } = body;
          body = rest;
        }
        const key = typeof body.stripeSecretKey === "string" ? body.stripeSecretKey.trim() : "";
        if (key && !STRIPE_SECRET_KEY_RE.test(key)) {
          throw new OpError(
            400,
            "That isn't a Stripe secret key. Paste the key that starts with sk_live_ or sk_test_ (or a restricted key, rk_live_ / rk_test_) from the Stripe Dashboard → Developers → API keys.",
          );
        }
        const hook =
          typeof body.stripeWebhookSecret === "string" ? body.stripeWebhookSecret.trim() : "";
        if (hook && !STRIPE_WEBHOOK_SECRET_RE.test(hook)) {
          throw new OpError(
            400,
            "That isn't a Stripe webhook signing secret. It starts with whsec_ and is shown on the webhook endpoint in the Stripe Dashboard → Developers → Webhooks.",
          );
        }
        // The owner's password (and code) confirm a key change: never stored with the settings.
        const { password, code, ...fields } = body;
        body = fields;
        const current = (readSettings(ctx.db) as Record<string, unknown>).payments;
        const changed = changedGatewayFields(isRecord(current) ? current : {}, body);
        if (changed.length > 0) {
          const reauth = FreshAuthInput.safeParse({
            password: password ?? "",
            code: code || undefined,
          });
          if (!reauth.success) throw new OpError(400, "Enter your password");
          await requireFreshOwnerAuth(ctx, reauth.data, {
            what: "change payment gateway keys",
            feature: "Payment gateway keys",
            failedEvent: "settings.payments.password_check_failed",
            source: "settings-api",
          });
        }
      }
      if (section === "payment-options" && body.feeExpensesFrom !== undefined) {
        const from = String(body.feeExpensesFrom ?? "").trim();
        if (from && !isCalendarDate(from))
          throw new OpError(400, "For payments from must be a date (YYYY-MM-DD), or empty for off");
        body = { ...body, feeExpensesFrom: from };
      }
      if (section === "accounting" && body.financialLockDate !== undefined) {
        const lock = String(body.financialLockDate ?? "").trim();
        if (lock && !isCalendarDate(lock))
          throw new OpError(400, "Lock date must be a date (YYYY-MM-DD), or empty to unlock");
      }
      // Settings → Invoices → Payment terms (#735): whole days, 0 (due on receipt) to 365.
      if (section === "invoices" && body.paymentTermsDays !== undefined) {
        const days = normalizePaymentTermsDays(body.paymentTermsDays);
        if (days === null)
          throw new OpError(
            400,
            "Payment terms must be a whole number of days from 0 (due on receipt) to 365",
          );
        body = { ...body, paymentTermsDays: days };
      }
      if (
        section === "time-tracking" &&
        body.entryFormat !== undefined &&
        !(TIME_ENTRY_FORMATS as readonly string[]).includes(String(body.entryFormat))
      ) {
        throw new OpError(400, `Track time as must be one of: ${TIME_ENTRY_FORMATS.join(", ")}`);
      }
      if (
        section === "time-tracking" &&
        body.weekStart !== undefined &&
        !/^[0-6]$/.test(String(body.weekStart))
      ) {
        throw new OpError(400, "Week starts on must be a day from 0 (Sunday) to 6 (Saturday)");
      }
      // Settings → Time Tracking → default services for new projects: a list of service ids.
      if (section === "time-tracking" && body.defaultProjectServiceIds !== undefined) {
        const ids = body.defaultProjectServiceIds;
        if (ids !== null && !Array.isArray(ids))
          throw new OpError(400, "Default project services must be a list of service ids");
        body = {
          ...body,
          defaultProjectServiceIds: [
            ...new Set((ids ?? []).map((v: unknown) => String(v ?? "").trim()).filter(Boolean)),
          ].slice(0, 500),
        };
      }
      if (
        section === "time-tracking" &&
        body.roundTo !== undefined &&
        !TIME_ROUNDING_CHOICES.includes(String(body.roundTo))
      ) {
        throw new OpError(
          400,
          `Time rounding must be one of: ${TIME_ROUNDING_CHOICES.join(", ")} (minutes)`,
        );
      }
      if (
        section === "business" &&
        typeof body.locale === "string" &&
        body.locale.trim() &&
        !isValidLocale(body.locale.trim())
      ) {
        throw new OpError(400, "Unknown number and date format (locale)");
      }
      // Date Format: one of FreshBooks' formats, or "" for Automatic (the locale's numeric date).
      if (section === "business") assertBusinessEmailChangeAllowed(ctx, body.email);
      if (section === "business" && body.dateFormat !== undefined) {
        const chosen = normalizeDateFormat(body.dateFormat);
        if (!chosen && String(body.dateFormat ?? "").trim())
          throw new OpError(
            400,
            `Date format must be one of: ${DATE_FORMAT_CHOICES.join(", ")}, or empty for Automatic`,
          );
        body = { ...body, dateFormat: chosen };
      }
      if (
        section === "business" &&
        typeof body.timezone === "string" &&
        body.timezone &&
        !isValidTimezone(body.timezone)
      ) {
        throw new OpError(400, "Unknown timezone");
      }
    }
    // The fiscal year end must be a real day of its month: "June 31" is refused, not moved.
    if (section === "finance" && !Array.isArray(body) && body.fiscalYearEnd !== undefined) {
      const text = String(body.fiscalYearEnd ?? "").trim();
      if (text) {
        const month = parseFiscalYearEndMonth(text) ?? 0;
        const dayText =
          /^(?:\d{4}-)?\d{1,2}-(\d+)$/.exec(text) ?? /^[A-Za-z]+\.?\s+(\d+)$/.exec(text);
        if (month && dayText && !isValidFiscalYearEnd(month, Number(dayText[1])))
          throw new OpError(
            400,
            `Fiscal year end: that month has no day ${Number(dayText[1])}. Choose a day it has.`,
          );
      }
    }
    // Where the business's email goes (provider, server, sign-in, key, From address) is the Owner's
    // to change, with their password again (and two-factor code, when on): that mail also carries
    // sign-in links for the business's people (src/server/services/account-mail.ts). Admins still
    // edit the templates, reply-to and signature. The page saves the whole section: unchanged values pass.
    let previousEmailTransport: EmailTransportConfig | null = null;
    let changedEmailFields: string[] = [];
    if (section === "emails" && !Array.isArray(body)) {
      // Server-managed / computed fields and confirmation credentials: never saved with settings.
      const {
        transportChangedByRole: _ignoredRole,
        transportChangedByUserId: _ignoredUserId,
        transportNeedsOwnerReview: _ignoredReview,
        configured: _ignoredConfigured,
        problem: _ignoredProblem,
        activeProvider: _ignoredActiveProvider,
        password,
        code,
        ...clean
      } = body;
      body = normalizeEmailTransportFields(clean);
      const changed = changedEmailTransportFields(ctx.db, body);
      if (changed.length > 0) {
        if (auth.member.role !== "owner")
          throw new OpError(
            403,
            "Only an owner can change how this business sends email (provider, server, API key and From address).",
            { fields: changed },
          );
        const reauth = FreshAuthInput.safeParse({
          password: password ?? "",
          code: code || undefined,
        });
        if (!reauth.success) throw new OpError(400, "Enter your password");
        await requireFreshOwnerAuth(ctx, reauth.data, {
          what: "change email settings",
          feature: "Email settings",
          failedEvent: "settings.emails.password_check_failed",
          source: "settings-api",
        });
        changedEmailFields = changed;
        if (isEmailConfigured(ctx.db)) {
          previousEmailTransport = resolveEmailTransportConfig(ctx.db);
        }
      }
      // Record which role and user saved the sending setup whenever sending fields change, or when
      // an Owner saves Settings → Email to confirm a pre-existing / non-owner setup (#953).
      if (
        changed.length > 0 ||
        (auth.member.role === "owner" && emailTransportNeedsOwnerReview(ctx.db))
      ) {
        body = {
          ...body,
          transportChangedByRole: auth.member.role,
          transportChangedByUserId: auth.userSourceId,
        };
      }
    }
    // The logo is served to anyone (/api/public/logo): only a file the member may open can be it.
    if (section === "business" && !Array.isArray(body)) {
      const logoId = typeof body.logoFileSourceId === "string" ? body.logoFileSourceId.trim() : "";
      const current = (readSettings(ctx.db) as Record<string, any>).business?.logoFileSourceId;
      if (logoId && logoId !== (typeof current === "string" ? current.trim() : ""))
        assertFileAllowed(ctx, logoId, "read");
    }
    // The AI provider is sent uncategorized expenses and unmatched bank charges, so changing it
    // takes full Expenses and Banking access.
    if (section === "ai" && changesAiAccount(readSettings(ctx.db).ai, body)) {
      requirePermission(ctx, "POST", "/api/expenses/ai/run");
      requirePermission(ctx, "GET", "/api/banking/transactions");
      requireAllExpenses(ctx);
    }
    // Email templates (Settings → Email → Email templates): only known types, checked, trimmed.
    if (section === "emails" && !Array.isArray(body) && body.templates !== undefined) {
      body = { ...body, templates: validateEmailTemplates(body.templates) };
    }
    // Settings → Team: the default Client Access for new team members, checked. Members whose own
    // client access is limited can't change it (they couldn't give out access they don't have).
    if (section === "team") {
      if (Array.isArray(body)) throw new OpError(400, "Team settings must be an object");
      if (auth.member.role !== "owner" && restrictsClients(auth.member.clientAccess))
        throw new OpError(403, "Only members who see every client can change the default");
      body = { defaultClientAccess: normalizeClientAccess(body.defaultClientAccess) };
    }
    // Settings → Time Tracking → Default hourly rate (#795): checked like every hourly rate and kept
    // in business settings, where time is valued from; not in the section itself.
    let rateChange: { before: number | null; after: number | null } | null = null;
    if (section === "time-tracking" && !Array.isArray(body)) {
      const { defaultHourlyRate, defaultHourlyRateCurrency: _c, ...rest } = body;
      const current = loadReportBusinessInfo(ctx.db).defaultHourlyRate;
      // An unchanged rate is left alone (an imported one may have more than 2 decimals).
      if (
        defaultHourlyRate !== undefined &&
        !(current !== null && Number(defaultHourlyRate) === current)
      ) {
        const checked = checkedHourlyRate(
          defaultHourlyRate === "" ? null : defaultHourlyRate,
          "the default hourly rate",
        );
        if ("error" in checked) throw new OpError(400, checked.error);
        const after = checked.rate && checked.rate > 0 ? checked.rate : null;
        writeDefaultHourlyRate(ctx.db, after);
        if (current !== after) rateChange = { before: current, after };
      }
      body = rest;
    }
    // The section before the change, for the audit log's before and after (secrets redacted).
    const beforeAll = readSettings(ctx.db) as Record<string, unknown>;
    const before = redactSettings(Object.hasOwn(beforeAll, section) ? beforeAll[section] : {});
    // A default flat late fee with more decimals than the base currency keeps is refused (#804).
    if (section === "reminders" && !Array.isArray(body)) {
      const problem = lateFeeProblem(
        body.lateFee ?? body.late_fee,
        loadReportBusinessInfo(ctx.db).baseCurrency,
      );
      if (problem) throw new OpError(400, problem);
    }
    // Reminders and late fees (src/server/reminders): stored validated, with defaults filled in.
    const data = writeSettingsSection(
      ctx.db,
      section,
      section === "reminders" && !Array.isArray(body)
        ? normalizeRemindersSettings({
            ...normalizeRemindersSettings(
              (readSettings(ctx.db) as Record<string, unknown>).reminders,
            ),
            ...body,
          })
        : body,
    );
    // A replaced or removed logo: its downscaled document copy goes too (#587).
    if (section === "business") await dropReplacedLogoCopy(ctx, beforeAll.business, data);
    // Notify the owner(s) via the previous email setup whenever outgoing email transport changes.
    if (
      section === "emails" &&
      previousEmailTransport &&
      changedEmailFields.length > 0 &&
      createEmailTransport(previousEmailTransport)
    ) {
      const owners = listTeamMembers(ctx.db).filter(
        (m) => m.role === "owner" && m.status === "Active",
      );
      const targets = owners.length ? owners : [auth.member];
      const recipients: string[] = [];
      for (const owner of targets) {
        const loginEmail = await ctx.services.identity.loginEmailOf(owner.userSourceId);
        const addr =
          loginEmail && !loginEmail.endsWith("@users.invalid") ? loginEmail : owner.email;
        const parsed = addr ? parseAddress(addr) : null;
        if (parsed && !recipients.includes(parsed)) recipients.push(parsed);
      }
      if (recipients.length > 0) {
        const businessName = getBusinessProfile(ctx.db).name || APP_NAME;
        const prevTransport = previousEmailTransport;
        const fieldsText = changedEmailFields.join(", ");
        runAfterResponse(ctx.services, "Email settings changed notice", () =>
          sendEmail(ctx.db, {
            entityType: "settings_email_changed",
            entitySourceId: auth.userSourceId,
            toEmail: recipients,
            subject: `Email settings changed for ${businessName}`,
            body: `Hi ${auth.member.firstName || "there"},\n\nThe outgoing email settings for ${businessName} were just updated (${fieldsText}).\n\nIf you didn't make this change, review Settings → Email and change your password right away.\n\n${APP_NAME}`,
            attachPdf: false,
            transportConfig: prevTransport,
          }),
        );
      }
    }
    // Switched on from an earlier date, or the books unlocked: the fees already known are recorded
    // now, a long history in the alarm.
    if (section === "payment-options" || section === "accounting") {
      const nextAt = runFeeExpensesStep(ctx.db, ctx.services.recordEvent);
      if (nextAt !== null) await ctx.services.scheduleAlarm?.(nextAt);
    }
    // A new lock date records the settings the newly locked dates post with (#170).
    if (section === "accounting") syncPeriodCloses(ctx.db);
    // A new Stripe key (or Stripe just set up): read the account's currencies now, in the alarm (#461).
    if (section === "payments" && getStripeConfig(ctx))
      await ctx.services.scheduleAlarm?.(Date.now());
    ctx.services.recordEvent(`settings.${section}.update`, "settings-api", {
      userSourceId: auth.userSourceId,
      section,
      fields: isRecord(body) ? Object.keys(body) : [],
      changes: [
        ...(isRecord(before) && isRecord(redactSettings(data))
          ? diffValues(
              before as Record<string, unknown>,
              redactSettings(data) as Record<string, unknown>,
              isRecord(body) ? Object.keys(body) : undefined,
            )
          : []),
        ...(rateChange
          ? diffValues(
              { defaultHourlyRate: rateChange.before },
              { defaultHourlyRate: rateChange.after },
            )
          : []),
      ],
    });
    return {
      ok: true as const,
      data:
        section === "time-tracking"
          ? withDefaultHourlyRate(ctx.db, redactSettings(data))
          : section === "emails"
            ? {
                ...(isRecord(redactSettings(data))
                  ? (redactSettings(data) as Record<string, unknown>)
                  : {}),
                transportNeedsOwnerReview: emailTransportNeedsOwnerReview(ctx.db),
              }
            : redactSettings(data),
    };
  },
});

/** The webhook paths to give Stripe and PayPal: with the business id for a business other than #1. */
function webhookPaths(db: object): { stripe: string; paypal: string } {
  const id = nonPrimaryBusinessId(db);
  const suffix = id ? `/${id}` : "";
  return { stripe: `/api/webhooks/stripe${suffix}`, paypal: `/api/webhooks/paypal${suffix}` };
}
