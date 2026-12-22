/**
 * Business settings, stored only in the database (`business_settings`): typed columns plus a JSON
 * blob of UI sections. There is no settings file and no per-user state in here.
 *
 * Secrets (SMTP password, Stripe keys, webhook secrets, ...) are write-only: `redactSettings` replaces
 * them with "" and adds a `<field>Set` boolean. On write, "" / missing means "unchanged" and `null`
 * clears the value. With SETTINGS_ENCRYPTION_KEY set, secrets are also encrypted at rest
 * (see security/secret-box.ts).
 */
import { DEFAULT_INVOICE_DUE_DAYS, normalizePaymentTermsDays } from "../shared/invoice-terms";
import { moneyFractionDigits } from "../shared/money";
import { eq } from "drizzle-orm";
import type { DatabaseClient } from "../db/client";
import { businessSettings, businesses } from "../db/schema";
import { nonPrimaryBusinessId } from "./business-context";
import { EMPTY_BUSINESS_PROFILE } from "../shared/business";
import type { BusinessProfile } from "../shared/business";
import { documentBrandFrom } from "../shared/document-style";
import { formatBusinessDate, normalizeDateFormat } from "../shared/field-date-format";
import { timeEntryFormat, timeWeekStart } from "../shared/time-entry-times";
import {
  fiscalStartFromStored,
  fiscalStartMonthFromEnd,
  parseFiscalYearEndDay,
  parseFiscalYearEndMonth,
} from "../shared/fiscal-year";
import {
  isEncryptedValue,
  isEncryptionEnabled,
  openSecret,
  sealSecret,
} from "./security/secret-box";

type Section = Record<string, unknown>;
export type AllSettings = Record<string, unknown>;

export const SETTINGS_SECTIONS = [
  "business",
  "finance",
  "brand",
  "emails",
  "notifications",
  "payments",
  "payment-options",
  "time-tracking",
  "recurring-templates",
  "accounting",
  "apps",
  "banking",
  "invoices",
  "estimates",
  "reminders",
  "taxes",
  "integrations",
  // Expenses: "Keep both" duplicate dismissals ({ ignoredGroups: string[] }).
  "expenseDuplicates",
  // AI categorization (src/server/ai): provider, model, write-only API key, threshold.
  "ai",
  // Team: { defaultClientAccess } for members invited without one (src/shared/client-access.ts).
  "team",
  // Mileage rates (Expenses → Mileage → Rates): { defaultRateId, rates: [{ id, periods }] }.
  "mileage",
] as const;

const SECTION_SET = new Set<string>(SETTINGS_SECTIONS);

export function isEditableSection(section: string): boolean {
  return SECTION_SET.has(section);
}

const DEFAULT_SETTINGS: Record<string, Section> = {
  business: {
    businessSourceId: "",
    name: "",
    email: "",
    businessPhone: "",
    mobilePhone: "",
    country: "",
    address1: "",
    address2: "",
    city: "",
    province: "",
    postalCode: "",
    timezone: "",
    locale: "",
    startWeekOn: "Sunday",
    dateFormat: "",
    industry: "",
    logoFileSourceId: "",
  },
  finance: {
    defaultCurrency: "",
    baseCurrencyCode: "",
    taxName: "",
    taxNumber: "",
    taxRate: "",
    fiscalYearStart: "January",
  },
  brand: {
    accentColor: "",
    themePrimaryColor: "",
    template: "Modern",
    font: "Modern",
    themeFontName: "",
  },
  emails: {
    // Empty: emails use the built-in text in the client's language (shared/document-i18n.ts) until
    // the owner saves a template. The client-portal link is added to every invoice and estimate email.
    defaultSubject: "",
    defaultMessage: "",
    ccSelf: false,
    smtpHost: "",
    smtpPort: 587,
    smtpSecure: false,
    smtpUser: "",
    smtpPass: "",
    smtpFrom: "",
    /** "smtp" (default), "cloudflare", "resend" or "postmark". */
    provider: "",
    /** API key / server token for the HTTP providers (write-only secret). */
    apiKey: "",
  },
  ai: {
    /** "" (off), "cloudflare", "typesafe", "openai", "gemini" or "openrouter". */
    provider: "",
    /** Empty for the provider's default model. */
    model: "",
    /** API key for providers that need one (write-only secret). */
    apiKey: "",
    /** Percent. Decisions at or above it are applied; below it they wait for review. */
    autoApplyThreshold: 85,
    /**
     * Send uncategorized expenses to the provider in the background. Off until the owner turns it on
     * (Settings → AI), and off again whenever the provider changes: it sends data to a third party.
     */
    autoCategorize: false,
    /**
     * Read receipts with the provider's vision model (receipt scanning, email-in receipts). Off until
     * the owner turns it on (Settings → AI), and off again whenever the provider changes.
     */
    receiptScanning: false,
    /** Empty for the provider's default receipt model (src/server/ai/receipt-scan.ts). */
    receiptModel: "",
  },
  // Settings → Notifications: which notification emails are sent (src/server/notifications).
  notifications: {
    /** All emails to the owner ("Turn on/off all email notifications" in FreshBooks). */
    enabled: true,
    /** An online payment is received for an invoice (Stripe Checkout, auto-bill, checkout links). */
    invoicePaid: true,
    /** An automatic card charge on an invoice didn't go through. */
    paymentFailed: true,
    /** A client accepts an estimate. */
    estimateAccepted: true,
    /** A client signs or declines an agreement, or one needs the business's countersignature. */
    agreementActivity: true,
    /** A recurring invoice is sent. */
    recurringInvoiceSent: true,
    /** A recurring invoice couldn't be emailed to the client. */
    invoiceDeliveryFailed: true,
    /** A client opens an invoice for the first time. Not a FreshBooks email, so off by default. */
    invoiceViewed: false,
    /** A client comments on an invoice, estimate or project, or shares a project file (the team's replies always email the client). */
    clientComment: true,
    /** A live bank connection (Plaid, SimpleFIN) stops working and needs reconnecting. */
    bankConnectionBroken: true,
    /** Email the client a receipt when they pay an invoice online. */
    clientPaymentReceipt: true,
    /** Email the client when an automatic payment fails, and when it will be tried again. */
    clientPaymentFailed: true,
    /** Email the client when an online payment is refunded (from Freshbos or in Stripe). */
    clientRefund: true,
    latePayment: true,
    weeklySummary: false,
  },
  payments: {
    stripe: false,
    paypal: false,
    bankTransfer: false,
    instructions: "",
  },
  "payment-options": {
    allowCreditCard: false,
    allowBankTransfer: false,
    allowPartial: false,
    allowTips: false,
    /** Processing fees of online payments from this date (YYYY-MM-DD) are recorded as expenses; "" is off. */
    feeExpensesFrom: "",
  },
  "time-tracking": {
    format: "decimal",
    roundTo: "none",
    entryFormat: "duration",
    weekStart: "0",
    defaultProjectServiceIds: [],
  },
  "recurring-templates": { autoApplyCredits: true },
  // Settings → Invoices → Payment terms (#735): days from issue to due for new invoices.
  invoices: { paymentTermsDays: 30 },
  accounting: { advancedAccounting: false, financialLockDate: "" },
  apps: { connectedApps: [] },
};

/** Keys whose values are secrets. Matched case-insensitively against the end of the key. */
const SECRET_KEY_RE =
  /(pass|password|secret|secretkey|apikey|api_key|token|accesstoken|accessurl|access_url|privatekey|webhooksecret)$/i;

export function isSecretKey(key: string): boolean {
  if (/Set$/.test(key)) return false;
  return SECRET_KEY_RE.test(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value);
}

function strOrNull(value: unknown): string | null {
  const s = str(value).trim();
  return s ? s : null;
}

/** Applies `fn` to every string secret value in a nested settings object. */
function mapSecrets(value: unknown, fn: (secret: string) => string | null): unknown {
  if (Array.isArray(value)) return value.map((v) => mapSecrets(v, fn));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSecretKey(k) && typeof v === "string" && v.length > 0) {
      const mapped = fn(v);
      if (mapped !== null) out[k] = mapped;
    } else {
      out[k] = mapSecrets(v, fn);
    }
  }
  return out;
}

function storedSections(rawJson: unknown): Record<string, unknown> {
  if (!isRecord(rawJson)) return {};
  if (isRecord(rawJson.settings)) return rawJson.settings;
  // Older installs stored the sections at the top level of raw_json.
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(rawJson)) {
    if (SECTION_SET.has(key) && isRecord(rawJson[key])) out[key] = rawJson[key];
  }
  return out;
}

/** Full settings including secret values. Never send this to a client: use `redactSettings`. */
export function readSettings(db: DatabaseClient): AllSettings {
  const merged: Record<string, any> = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  const row = db.select().from(businessSettings).get();
  if (!row) return merged;

  const sections = mapSecrets(storedSections(row.rawJson), openSecret) as Record<string, unknown>;
  for (const [k, v] of Object.entries(sections)) {
    if (k === "auth") continue;
    merged[k] = isRecord(v) ? { ...(isRecord(merged[k]) ? merged[k] : {}), ...v } : v;
  }

  const biz = db
    .select()
    .from(businesses)
    .where(eq(businesses.sourceId, row.businessSourceId ?? ""))
    .get();
  const pick = (a: unknown, b: unknown) => strOrNull(a) ?? b;

  merged.business = {
    ...merged.business,
    businessSourceId: row.businessSourceId ?? merged.business.businessSourceId,
    name: pick(row.companyName, merged.business.name),
    email: pick(row.email, merged.business.email),
    businessPhone: pick(row.phone, merged.business.businessPhone),
    country: pick(row.country, merged.business.country),
    address1: pick(row.street, merged.business.address1),
    address2: pick(row.street2, merged.business.address2),
    city: pick(row.city, merged.business.city),
    province: pick(row.province, merged.business.province),
    postalCode: pick(row.postalCode, merged.business.postalCode),
    logoFileSourceId: pick(row.logoFileSourceId, merged.business.logoFileSourceId),
    timezone: pick(merged.business.timezone, biz?.timezone ?? ""),
    dateFormat: pick(merged.business.dateFormat, biz?.dateFormat ?? ""),
  };
  merged.finance = {
    ...merged.finance,
    defaultCurrency: pick(row.baseCurrency, merged.finance.defaultCurrency),
    baseCurrencyCode: pick(row.baseCurrency, merged.finance.baseCurrencyCode),
    taxName: pick(row.taxName, merged.finance.taxName),
    taxNumber: pick(row.taxNumber, merged.finance.taxNumber),
    taxRate: row.defaultTaxRate
      ? Number(row.defaultTaxRate) || row.defaultTaxRate
      : merged.finance.taxRate,
  };
  // An imported fiscal year end lives only in the typed column: show it in the form too.
  if (!str(merged.finance.fiscalYearEnd).trim() && row.fiscalYearEnd) {
    const fy = fiscalYearFrom({ fiscalYearEnd: row.fiscalYearEnd });
    if (fy)
      merged.finance = {
        ...merged.finance,
        fiscalYearEnd: fy.fiscalYearEnd,
        fiscalYearStart: fy.fiscalYearStart,
      };
  }
  merged.brand = {
    ...merged.brand,
    accentColor: pick(row.themePrimaryColor, merged.brand.accentColor),
    themePrimaryColor: pick(row.themePrimaryColor, merged.brand.themePrimaryColor),
    template: row.themeTemplate
      ? row.themeTemplate.charAt(0).toUpperCase() + row.themeTemplate.slice(1)
      : merged.brand.template,
    themeFontName: pick(row.themeFontName, merged.brand.themeFontName),
  };
  merged.emails = {
    ...merged.emails,
    defaultSubject: pick(row.invoiceEmailSubject, merged.emails.defaultSubject),
    defaultMessage: pick(row.invoiceEmailBody, merged.emails.defaultMessage),
    smtpHost: pick(row.smtpHost, merged.emails.smtpHost),
    smtpPort: row.smtpPort ?? merged.emails.smtpPort,
    smtpUser: pick(row.smtpUser, merged.emails.smtpUser),
    smtpFrom: pick(row.smtpFrom, merged.emails.smtpFrom),
  };
  if (row.stripeEnabled !== null && row.stripeEnabled !== undefined) {
    merged.payments = { ...merged.payments, stripe: Boolean(row.stripeEnabled) };
  }
  return merged;
}

/** Returns a deep copy with every secret replaced by "" and a `<key>Set` boolean added. */
export function redactSettings<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactSettings(v)) as T;
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSecretKey(k) && (typeof v === "string" || v === null || v === undefined)) {
      out[k] = "";
      out[`${k}Set`] = typeof v === "string" && v.length > 0;
    } else {
      out[k] = redactSettings(v);
    }
  }
  return out as T;
}

/** Merges an update into a section, applying the write-only secret rules. */
function mergeSection(current: unknown, update: unknown): unknown {
  if (!isRecord(update)) return update;
  const base: Record<string, unknown> = isRecord(current) ? { ...current } : {};
  for (const [k, v] of Object.entries(update)) {
    if (/Set$/.test(k) && isSecretKey(k.slice(0, -3))) continue; // derived flag, never stored
    if (isSecretKey(k)) {
      if (v === null) delete base[k];
      else if (typeof v === "string" && v.trim().length > 0) base[k] = v;
      // Blank or undefined: unchanged
      continue;
    }
    base[k] = isRecord(v) && isRecord(base[k]) ? mergeSection(base[k], v) : v;
  }
  return base;
}

function ensureSettingsRow(db: DatabaseClient) {
  const existing = db.select().from(businessSettings).get();
  if (existing) return existing;
  const biz = db.select().from(businesses).get();
  db.insert(businessSettings)
    .values({ businessSourceId: biz?.sourceId ?? null, rawJson: { settings: {} } })
    .run();
  return db.select().from(businessSettings).get()!;
}

/** Writes one settings section. Returns the stored (unredacted) section. */
export function writeSettingsSection(db: DatabaseClient, section: string, body: unknown): unknown {
  if (!isEditableSection(section)) throw new Error(`Unknown settings section '${section}'`);
  const row = ensureSettingsRow(db);
  const current = readSettings(db);
  const nextSection = Array.isArray(body) ? body : mergeSection(current[section], body);
  // The email API key belongs to the provider it was entered for: switching provider without a new key drops it,
  // so a Resend key is never sent to Postmark (or the other way round).
  if (
    section === "emails" &&
    isRecord(body) &&
    isRecord(nextSection) &&
    body.provider !== undefined
  ) {
    const providerOf = (v: unknown) =>
      String(v ?? "")
        .trim()
        .toLowerCase() || "smtp";
    const before = isRecord(current.emails) ? current.emails.provider : undefined;
    const newKey = typeof body.apiKey === "string" && body.apiKey.length > 0;
    if (providerOf(body.provider) !== providerOf(before) && !newKey) delete nextSection.apiKey;
  }
  // The SMTP password belongs to the server and user it was entered for: changing the host, port or
  // user without a new password drops it, so it's never sent to a different server.
  if (section === "emails" && isRecord(body) && isRecord(nextSection)) {
    const before = isRecord(current.emails) ? current.emails : {};
    const norm = (v: unknown) =>
      String(v ?? "")
        .trim()
        .toLowerCase();
    const changed = (["smtpHost", "smtpPort", "smtpUser"] as const).some(
      (k) => body[k] !== undefined && norm(body[k]) !== norm(before[k]),
    );
    const newPass = typeof body.smtpPass === "string" && body.smtpPass.length > 0;
    if (changed && !newPass) delete nextSection.smtpPass;
  }

  // Background AI categorization sends expenses to the provider: a new provider starts with it off,
  // unless the same request explicitly turns it on.
  if (section === "ai" && isRecord(body) && isRecord(nextSection) && body.provider !== undefined) {
    const before = isRecord(current.ai) ? String(current.ai.provider ?? "") : "";
    if (String(body.provider ?? "") !== before) {
      if (body.autoCategorize !== true) nextSection.autoCategorize = false;
      // Receipt scanning sends receipt images to the provider: the same rule applies.
      if (body.receiptScanning !== true) nextSection.receiptScanning = false;
      if (body.receiptModel === undefined) nextSection.receiptModel = "";
    }
  }

  // The fiscal year the request sets, normalized so the section and the typed column agree.
  const fiscal = section === "finance" && isRecord(body) ? fiscalYearFrom(body) : null;
  if (fiscal && isRecord(nextSection)) {
    nextSection.fiscalYearEnd = fiscal.fiscalYearEnd;
    nextSection.fiscalYearStart = fiscal.fiscalYearStart;
  }

  const raw = isRecord(row.rawJson) ? { ...row.rawJson } : {};
  const stored = { ...storedSections(row.rawJson) };
  stored[section] = mapSecrets(nextSection, sealSecret);
  // Drop legacy top-level copies once sections live under `settings`.
  for (const key of SETTINGS_SECTIONS) delete raw[key];
  delete raw.auth;
  delete raw.smtpPass;
  raw.settings = stored;

  const s = isRecord(nextSection) ? nextSection : {};
  const typed: Partial<typeof businessSettings.$inferInsert> = { rawJson: raw };
  if (section === "business") {
    Object.assign(typed, {
      companyName: strOrNull(s.name ?? s.companyName),
      email: strOrNull(s.email),
      phone: strOrNull(s.businessPhone ?? s.phone),
      street: strOrNull(s.address1 ?? s.street),
      street2: strOrNull(s.address2 ?? s.street2),
      city: strOrNull(s.city),
      province: strOrNull(s.province),
      postalCode: strOrNull(s.postalCode),
      country: strOrNull(s.country),
      logoFileSourceId: strOrNull(s.logoFileSourceId),
      ...(strOrNull(s.baseCurrency)
        ? { baseCurrency: strOrNull(s.baseCurrency)!.toUpperCase() }
        : {}),
    });
    // Reports and "today" read the business timezone from rawJson.timezone.
    raw.timezone = str(s.timezone);
  } else if (section === "finance") {
    Object.assign(typed, {
      baseCurrency: strOrNull(s.defaultCurrency ?? s.baseCurrencyCode)?.toUpperCase() ?? null,
      taxName: strOrNull(s.taxName),
      taxNumber: strOrNull(s.taxNumber),
      defaultTaxRate: strOrNull(s.taxRate),
    });
    // Only when the request sets it, so saving other finance fields keeps an imported fiscal year end.
    if (fiscal) typed.fiscalYearEnd = fiscal.column;
  } else if (section === "brand") {
    Object.assign(typed, {
      themePrimaryColor: strOrNull(s.accentColor ?? s.themePrimaryColor),
      themeTemplate: strOrNull(s.template),
      themeFontName: strOrNull(s.themeFontName ?? s.font),
    });
  } else if (section === "emails") {
    Object.assign(typed, {
      invoiceEmailSubject: strOrNull(s.defaultSubject),
      invoiceEmailBody: strOrNull(s.defaultMessage),
      smtpHost: strOrNull(s.smtpHost),
      smtpPort: s.smtpPort !== undefined && s.smtpPort !== "" ? Number(s.smtpPort) || null : null,
      smtpUser: strOrNull(s.smtpUser),
      smtpFrom: strOrNull(s.smtpFrom),
    });
  } else if (section === "payments") {
    Object.assign(typed, { stripeEnabled: Boolean(s.stripe) });
  }

  db.update(businessSettings).set(typed).where(eq(businessSettings.id, row.id)).run();
  syncBusinessRow(db, section === "business" && isRecord(body) ? body : null);
  return readSettings(db)[section];
}

/**
 * Encrypts any plaintext secrets already in the database once SETTINGS_ENCRYPTION_KEY is set.
 * Runs at startup; a no-op without a key. Returns the number of secrets encrypted.
 */
export function sealStoredSecrets(db: DatabaseClient): number {
  if (!isEncryptionEnabled()) return 0;
  const row = db.select().from(businessSettings).get();
  if (!row || !isRecord(row.rawJson)) return 0;
  let count = 0;
  const sections = storedSections(row.rawJson);
  const sealed = mapSecrets(sections, (v) => {
    if (isEncryptedValue(v)) return v;
    count += 1;
    return sealSecret(v);
  });
  if (count === 0) return 0;
  const raw: Record<string, unknown> = { ...row.rawJson };
  for (const key of SETTINGS_SECTIONS) delete raw[key];
  raw.settings = sealed;
  db.update(businessSettings).set({ rawJson: raw }).where(eq(businessSettings.id, row.id)).run();
  return count;
}

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/**
 * Normalizes the fiscal year in a finance update. The settings form sends `fiscalYearEnd` as
 * "June 30"; the API also takes "MM", "MM-DD", "YYYY-MM-DD" or a `fiscalYearStart` month
 * (name or number). Whatever the request sets wins over what was stored before.
 * Returns the typed column value ("MM-DD", what business-info.ts reads) and the section fields
 * kept in step with it, or null when the request has no readable fiscal year.
 */
export function fiscalYearFrom(
  body: Record<string, unknown>,
): { column: string; fiscalYearEnd: string; fiscalYearStart: string } | null {
  let endMonth: number | null = null;
  let endDay: number | null = null;
  if (body.fiscalYearEnd !== undefined && str(body.fiscalYearEnd).trim()) {
    endMonth = parseFiscalYearEndMonth(body.fiscalYearEnd);
    endDay = parseFiscalYearEndDay(body.fiscalYearEnd);
  } else if (body.fiscalYearStart !== undefined) {
    const startMonth = parseFiscalYearEndMonth(body.fiscalYearStart);
    if (startMonth) endMonth = startMonth === 1 ? 12 : startMonth - 1;
  }
  if (!endMonth) return null;
  const lastDay = new Date(Date.UTC(2001, endMonth, 0)).getUTCDate();
  const day = Math.min(endDay ?? lastDay, lastDay);
  const mm = String(endMonth).padStart(2, "0");
  return {
    column: `${mm}-${String(day).padStart(2, "0")}`,
    fiscalYearEnd: `${MONTH_NAMES[endMonth - 1]} ${day}`,
    fiscalYearStart: MONTH_NAMES[fiscalStartMonthFromEnd(endMonth) - 1],
  };
}

/** Keeps the `businesses` row for the configured business in step with the settings. */
function syncBusinessRow(db: DatabaseClient, businessBody: Record<string, unknown> | null) {
  const all = readSettings(db) as Record<string, any>;
  const id = str(all.business?.businessSourceId);
  if (!id) return;
  const bizRow = db.select().from(businesses).where(eq(businesses.sourceId, id)).get();
  if (!bizRow) return;
  db.update(businesses)
    .set({
      name: strOrNull(all.business.name) ?? bizRow.name,
      defaultCurrencyCode:
        strOrNull(all.business?.baseCurrency)?.toUpperCase() ??
        strOrNull(all.finance?.defaultCurrency) ??
        bizRow.defaultCurrencyCode,
      timezone: strOrNull(all.business.timezone) ?? bizRow.timezone,
      country: strOrNull(all.business.country) ?? bizRow.country,
      addressStreet: strOrNull(all.business.address1) ?? bizRow.addressStreet,
      addressCity: strOrNull(all.business.city) ?? bizRow.addressCity,
      addressProvince: strOrNull(all.business.province) ?? bizRow.addressProvince,
      addressPostalCode: strOrNull(all.business.postalCode) ?? bizRow.addressPostalCode,
      addressCountry: strOrNull(all.business.country) ?? bizRow.addressCountry,
      phoneNumber: strOrNull(all.business.businessPhone) ?? bizRow.phoneNumber,
      // A date format the request sets is kept as set (Automatic clears an imported one); else unchanged.
      dateFormat:
        businessBody && businessBody.dateFormat !== undefined
          ? normalizeDateFormat(businessBody.dateFormat) || null
          : (strOrNull(all.business.dateFormat) ?? bizRow.dateFormat),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(businesses.sourceId, id))
    .run();
}

/**
 * URL the client (and public portal) can load the business logo from, or "". A business other than
 * #1 names itself: an `<img>` sends no business header, and client pages ignore the staff cookie.
 */
export function logoUrlFor(db: object, logoFileSourceId: string | null | undefined): string {
  if (!logoFileSourceId) return "";
  const business = nonPrimaryBusinessId(db);
  return business
    ? `/api/public/logo?business=${encodeURIComponent(business)}`
    : "/api/public/logo";
}

/**
 * A date (YYYY-MM-DD, or a timestamp's date) in the business's date format, for messages the server
 * writes (#761): "12/31/2020", "31/12/2020" or "2020-12-31".
 */
export function businessDate(db: DatabaseClient, value: string): string {
  const profile = getBusinessProfile(db);
  return formatBusinessDate(value, profile.locale || "en-US", profile.dateFormat);
}

export function getBusinessProfile(db: DatabaseClient): BusinessProfile {
  const all = readSettings(db) as Record<string, any>;
  const b = all.business ?? {};
  const f = all.finance ?? {};
  // Same source as the reports (business-info.ts): the typed fiscal_year_end column.
  const fiscalStart = fiscalStartFromStored(
    db.select().from(businessSettings).get()?.fiscalYearEnd,
  );
  return {
    name: str(b.name),
    email: str(b.email),
    phone: str(b.businessPhone),
    address1: str(b.address1),
    address2: str(b.address2),
    city: str(b.city),
    province: str(b.province),
    postalCode: str(b.postalCode),
    country: str(b.country),
    currency: str(f.defaultCurrency || f.baseCurrencyCode) || EMPTY_BUSINESS_PROFILE.currency,
    locale: str(b.locale) || EMPTY_BUSINESS_PROFILE.locale,
    dateFormat: normalizeDateFormat(b.dateFormat),
    timezone: str(b.timezone) || EMPTY_BUSINESS_PROFILE.timezone,
    taxNumber: str(f.taxNumber),
    logoUrl: logoUrlFor(db, str(b.logoFileSourceId)),
    fiscalYearStartMonth: fiscalStart.month,
    fiscalYearStartDay: fiscalStart.day,
    documentBrand: documentBrandFrom(all),
    timeEntryFormat: timeEntryFormat(all["time-tracking"]?.entryFormat),
    timeWeekStart: timeWeekStart(all["time-tracking"]?.weekStart),
    defaultProjectServiceIds: Array.isArray(all["time-tracking"]?.defaultProjectServiceIds)
      ? all["time-tracking"].defaultProjectServiceIds.map(String)
      : [],
    expenseAmountsIncludeTax: expenseAmountsIncludeTax(db),
    paymentTermsDays:
      normalizePaymentTermsDays(all.invoices?.paymentTermsDays) ?? DEFAULT_INVOICE_DUE_DAYS,
  };
}

/**
 * Business-wide default for expense tax entry (finance.expenseAmountsIncludeTax). Older installs kept
 * it at the top level of raw_json. Default: true, the receipt's total with tax included (FreshBooks).
 */
export function expenseAmountsIncludeTax(db: DatabaseClient): boolean {
  const finance = (readSettings(db) as Record<string, any>).finance;
  const fromSettings =
    finance && typeof finance === "object" ? finance.expenseAmountsIncludeTax : undefined;
  if (fromSettings !== undefined) return fromSettings !== false;
  const raw = db.select({ rawJson: businessSettings.rawJson }).from(businessSettings).limit(1).get()
    ?.rawJson as Record<string, unknown> | null | undefined;
  return !(raw && typeof raw === "object" && raw.expenseAmountsIncludeTax === false);
}

const PROFILE_TO_SETTINGS: Record<keyof BusinessProfile, [string, string] | null> = {
  name: ["business", "name"],
  email: ["business", "email"],
  phone: ["business", "businessPhone"],
  address1: ["business", "address1"],
  address2: ["business", "address2"],
  city: ["business", "city"],
  province: ["business", "province"],
  postalCode: ["business", "postalCode"],
  country: ["business", "country"],
  currency: ["finance", "defaultCurrency"],
  locale: ["business", "locale"],
  dateFormat: ["business", "dateFormat"],
  timezone: ["business", "timezone"],
  taxNumber: ["finance", "taxNumber"],
  logoUrl: null,
  fiscalYearStartMonth: null,
  fiscalYearStartDay: null,
  documentBrand: null,
  timeEntryFormat: null,
  timeWeekStart: null,
  defaultProjectServiceIds: null,
  expenseAmountsIncludeTax: null,
  paymentTermsDays: null,
};

export function updateBusinessProfile(
  db: DatabaseClient,
  partial: Partial<BusinessProfile>,
): BusinessProfile {
  const updates: Record<string, Record<string, unknown>> = {};
  for (const [key, target] of Object.entries(PROFILE_TO_SETTINGS) as Array<
    [keyof BusinessProfile, [string, string] | null]
  >) {
    if (!target || partial[key] === undefined) continue;
    const value = String(partial[key] ?? "")
      .trim()
      .slice(0, 300);
    updates[target[0]] = {
      ...(updates[target[0]] ?? {}),
      [target[1]]: key === "currency" ? value.toUpperCase() : value,
    };
    if (key === "currency") updates.finance.baseCurrencyCode = value.toUpperCase();
  }
  for (const [section, body] of Object.entries(updates)) writeSettingsSection(db, section, body);
  return getBusinessProfile(db);
}

/** Validates an IANA timezone name. */
export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Validates an ISO 4217 currency code. */
export function isValidCurrency(code: string): boolean {
  if (!/^[A-Z]{3}$/.test(code)) return false;
  try {
    new Intl.NumberFormat("en", { style: "currency", currency: code });
    return true;
  } catch {
    return false;
  }
}

/**
 * Formats money in the business locale. Never assumes a currency: without a valid code the amount
 * is formatted as a plain number followed by whatever code was given.
 */
export function formatMoney(amount: number | string, currency: string, locale?: string): string {
  const n = Number(amount) || 0;
  const code = String(currency || "")
    .trim()
    .toUpperCase();
  const loc = locale || undefined;
  if (isValidCurrency(code)) {
    try {
      return new Intl.NumberFormat(loc, {
        style: "currency",
        currency: code,
        ...moneyFractionDigits(code),
      }).format(n);
    } catch {
      // fall through
    }
  }
  let plain: string;
  try {
    plain = new Intl.NumberFormat(loc, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(n);
  } catch {
    plain = n.toFixed(2);
  }
  return code ? `${plain} ${code}` : plain;
}
