/**
 * Shared helpers for the public portal, checkout link and Stripe ops (src/server/ops/public.ts,
 * src/server/ops/stripe.ts).
 *
 * - Public documents are only reachable through an unguessable share token, never by id or number.
 * - Responses are minimal DTOs: no raw rows, no client records, no internal ids.
 * - Online payment only exists when Stripe is configured, and only goes through Stripe Checkout.
 */
import { isDemoDatabase } from "../demo/outbox";
import { isStripeTestKey } from "../demo/policy";
import { PRIMARY_DO_NAME } from "../directory/identity";
import { writeSettingsSection } from "../settings-store";
import { eq } from "drizzle-orm";
import { documentAddress } from "../../shared/address";
import { todayISO } from "../../shared/business";
import { checkoutLinkTotalsMinor } from "../../shared/checkout-link-pricing";
import { paypalSupportsCurrency } from "../../shared/currencies";
import {
  checkoutLinks,
  clients,
  estimateLines,
  estimates,
  invoiceLines,
  invoices,
  taxes,
} from "../../db/schema";
import {
  currencyMinor,
  formatCurrencyMinor,
  formatMinor,
  moneyAmountProblem,
  parseMinor,
} from "../../shared/money";
import type { AppServices } from "../app-context";
import { isRecord, stringOrNull } from "../app-helpers";
import { isSavedChargePending, paypalCaptureUnknown } from "../payments/saved-cards";
import { rateLimit, resolvePublicToken } from "../services/auth-store";
import { getBusinessProfile, readSettings } from "../settings-store";
import { uniqueTaxesByName } from "../repositories/account-mapping";
import { documentBrandFrom, taxRegistrationNumbers } from "../../shared/document-style";
import type { PayPalConfig } from "../paypal";
import { STRIPE_API_BASE, stripeApiBase } from "../stripe";
import type { StripeConfig } from "../stripe";
import { OpError } from "./types";
import {
  CURRENCY_UNSUPPORTED,
  currencyUnsupportedMessage,
  stripeCanCharge,
} from "../payments/stripe-currencies";
import type { OpContext } from "./types";
import { rateLimitIp } from "../client-ip";

export type InvoiceRow = typeof invoices.$inferSelect;
type ClientRow = typeof clients.$inferSelect;
export type EstimateRow = typeof estimates.$inferSelect;
export type CheckoutLinkRow = typeof checkoutLinks.$inferSelect;
type LineRow = typeof invoiceLines.$inferSelect | typeof estimateLines.$inferSelect;

export const MAX_AMOUNT = 1_000_000;

/** Minor units back to a number (only for values handed to Stripe or the resource layer). */
export function toNumber(minor: number): number {
  return Number(formatMinor(minor));
}

/** Minor units at a currency's scale (moneyScale: thousandths for KWD) back to a number. */
export function currencyNumber(minor: number, currency: string | null | undefined): number {
  return Number(formatCurrencyMinor(minor, currency));
}

/** The sum of amounts in minor units: cents, or at a currency's scale when one is given (thousandths for KWD). */
export function sumMinor(
  values: Array<string | number | null | undefined>,
  currency?: string | null,
): number {
  return values.reduce<number>((sum, v) => sum + currencyMinor(v, currency), 0);
}

/** A money amount as a 2-decimal string, computed in integer minor units. */
export function money2(value: number | string | null | undefined): string {
  return formatMinor(parseMinor(value));
}

function lc(v: unknown): string {
  return String(v ?? "").toLowerCase();
}

export function settingsOf(services: Pick<AppServices, "db">): Record<string, any> {
  return readSettings(services.db) as Record<string, any>;
}

/** Stripe is configured through Worker secrets, or the Payments section in Settings. */
/**
 * The business this database is (its Durable Object name: "primary" for business #1): put on every
 * Stripe object and PayPal order Freshbos makes, so two businesses sharing one Stripe or PayPal
 * account never record each other's payments (#826).
 */
export function businessTagOf(services: {
  businessDoName?: string;
  services?: { businessDoName?: string };
}): string {
  return services.businessDoName ?? services.services?.businessDoName ?? PRIMARY_DO_NAME;
}

export function getStripeConfig(
  services: Pick<AppServices, "db" | "env"> & {
    businessDoName?: string;
    services?: { businessDoName?: string };
  },
): StripeConfig | null {
  const settings = settingsOf(services);
  const secretKey =
    services.env.stripeSecretKey ?? stringOrNull(settings.payments?.stripeSecretKey);
  if (!secretKey) return null;
  // The public demo never uses a live key, however it got there.
  if (services.env.demo && !isStripeTestKey(secretKey)) return null;
  const webhookSecret =
    services.env.stripeWebhookSecret ?? stringOrNull(settings.payments?.stripeWebhookSecret);
  // A development server may talk to a fake Stripe (STRIPE_API_BASE_URL); production never does.
  const apiBase = stripeApiBase(services.env);
  return {
    secretKey,
    webhookSecret,
    ...(apiBase !== STRIPE_API_BASE ? { apiBase } : {}),
    // Named on every Stripe object it makes, and checked on every event (#826).
    business: businessTagOf(services),
  };
}

const PUBLISHABLE_KEY = /^pk_(live|test)_[A-Za-z0-9]+$/;

/**
 * The Stripe publishable key for Charge card: STRIPE_PUBLISHABLE_KEY when set, otherwise the one saved
 * in Settings → Payments. A saved value that isn't a publishable key counts as unset.
 */
export function getStripePublishableKey(services: Pick<AppServices, "db" | "env">): string | null {
  if (services.env.stripePublishableKey) return services.env.stripePublishableKey;
  const key = stringOrNull(settingsOf(services).payments?.stripePublishableKey);
  if (services.env.demo && !isStripeTestKey(key)) return null;
  return key && PUBLISHABLE_KEY.test(key) ? key : null;
}

/** "live" or "test" from a Stripe key (sk_, rk_ or pk_), or null when it doesn't say. */
export function stripeKeyMode(key: string | null | undefined): "live" | "test" | null {
  const m = /^(?:sk|rk|pk)_(live|test)_/.exec(key ?? "");
  return m ? (m[1] as "live" | "test") : null;
}

/**
 * True when the publishable key and the secret key in effect are from different modes (one live, one
 * test). Stripe rejects card payments made that way, so Settings warns about it.
 */
export function stripeKeyModeMismatch(services: Pick<AppServices, "db" | "env">): boolean {
  const publishable = stripeKeyMode(getStripePublishableKey(services));
  const secret = stripeKeyMode(getStripeConfig(services)?.secretKey);
  return Boolean(publishable && secret && publishable !== secret);
}

export interface StripeStatus {
  /** A secret key is set (Worker secret or Settings). */
  secretKeySet: boolean;
  /** A webhook signing secret is set (Worker secret or Settings). Without it payments are never recorded. */
  webhookSecretSet: boolean;
  /** The Stripe toggle in Settings → Payments. */
  enabled: boolean;
  /** Clients may be offered "Pay now": enabled, with both secrets. */
  ready: boolean;
}

export function getStripeStatus(services: Pick<AppServices, "db" | "env">): StripeStatus {
  const settings = settingsOf(services);
  const config = getStripeConfig(services);
  const secretKeySet = Boolean(config);
  const webhookSecretSet = Boolean(config?.webhookSecret);
  const enabled = settings.payments?.stripe === true;
  return {
    secretKeySet,
    webhookSecretSet,
    enabled,
    ready: enabled && secretKeySet && webhookSecretSet,
  };
}

/**
 * PayPal (Settings → Payments): the app's client ID and secret (the secret encrypted at rest, like
 * the Stripe key), the webhook ID used to verify PayPal's webhooks, and sandbox or live.
 */
export function getPayPalConfig(services: Pick<AppServices, "db">): PayPalConfig | null {
  const payments = settingsOf(services).payments ?? {};
  const clientId = stringOrNull(payments.paypalClientId);
  const clientSecret = stringOrNull(payments.paypalClientSecret);
  if (!clientId || !clientSecret) return null;
  // The public demo only uses PayPal's sandbox.
  if (payments.paypalSandbox !== true && isDemoDatabase(services.db)) return null;
  return {
    clientId,
    clientSecret,
    webhookId: stringOrNull(payments.paypalWebhookId),
    sandbox: payments.paypalSandbox === true,
  };
}

export interface PayPalStatus {
  credentialsSet: boolean;
  webhookIdSet: boolean;
  enabled: boolean;
  sandbox: boolean;
  /** Clients may be offered PayPal: switched on, with credentials and the webhook ID. */
  ready: boolean;
}

export function getPayPalStatus(services: Pick<AppServices, "db">): PayPalStatus {
  const payments = settingsOf(services).payments ?? {};
  const config = getPayPalConfig(services);
  const enabled = payments.paypal === true;
  return {
    credentialsSet: Boolean(config),
    webhookIdSet: Boolean(config?.webhookId),
    enabled,
    sandbox: payments.paypalSandbox === true,
    ready: enabled && Boolean(config?.webhookId),
  };
}

/** PayPal config for taking a payment: switched on, with credentials and the webhook ID. */
export function getPayPalCheckoutConfig(services: Pick<AppServices, "db">): PayPalConfig | null {
  return getPayPalStatus(services).ready ? getPayPalConfig(services) : null;
}

/**
 * Stripe config for starting a Checkout session. Only when Stripe is switched on and BOTH secrets are
 * set: without the webhook secret a client could pay and the payment would never be recorded.
 */
export function getStripeCheckoutConfig(
  services: Pick<AppServices, "db" | "env">,
): StripeConfig | null {
  return getStripeStatus(services).ready ? getStripeConfig(services) : null;
}

/**
 * Refuses a Stripe payment in a currency the connected account can't charge (#461), before Stripe is
 * asked: 409 `currency_unsupported`. A currency list that isn't known lets it through.
 */
export function assertStripeCurrency(
  ctx: Pick<OpContext, "db">,
  stripe: StripeConfig | null,
  currency: string,
): void {
  const code = currency.toUpperCase();
  if (!stripeCanCharge(ctx.db, stripe, code))
    throw new OpError(409, currencyUnsupportedMessage(code), {
      code: CURRENCY_UNSUPPORTED,
      currency: code,
    });
}

/**
 * Refuses a PayPal payment in a currency PayPal doesn't take (KWD, UGX, …), before PayPal is asked:
 * 409 `currency_unsupported`, not PayPal's 502 that reads as "try again later".
 */
export function assertPayPalCurrency(currency: string): void {
  const code = currency.toUpperCase();
  if (!paypalSupportsCurrency(code))
    throw new OpError(409, currencyUnsupportedMessage(code), {
      code: CURRENCY_UNSUPPORTED,
      currency: code,
    });
}

export type OnlinePaymentProviders = {
  /** Stripe is set up and can charge the currency (as far as is known). */
  stripe: boolean;
  /** PayPal is set up and takes the currency. */
  paypal: boolean;
  /**
   * A payment provider is set up but none can take this currency: the client is told to pay another
   * way, and no Pay button, Pay now link or saved card is offered.
   */
  currencyUnsupported: boolean;
};

/**
 * Which providers can take a payment in a currency: the one check behind every pay surface (the
 * invoice page, the email's Pay now link, the client portal). Stripe's account list (#461/#477) and
 * PayPal's currency list.
 */
export function onlinePaymentProviders(
  services: Pick<AppServices, "db" | "env">,
  currency: string,
): OnlinePaymentProviders {
  const stripeConfig = getStripeCheckoutConfig(services);
  const paypalOn = Boolean(getPayPalCheckoutConfig(services));
  const stripe = Boolean(stripeConfig) && stripeCanCharge(services.db, stripeConfig, currency);
  const paypal = paypalOn && paypalSupportsCurrency(currency);
  return {
    stripe,
    paypal,
    currencyUnsupported: (Boolean(stripeConfig) || paypalOn) && !stripe && !paypal,
  };
}

/**
 * Base URL for links people open in a browser (share links, Stripe redirects): APP_URL when it is
 * configured, otherwise the origin the request came in on (the Worker serves the app and the API
 * from the same origin).
 */
export function appBaseUrl(appUrl: string | null | undefined, requestUrl: string): string {
  const configured = appUrl?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  return new URL(requestUrl).origin;
}

export function publicBase(ctx: Pick<OpContext, "env" | "request">): string {
  return appBaseUrl(ctx.env.appUrl, ctx.request.url);
}

/** Per-IP rate limit for public endpoints. Throws 429. */
export function publicRateLimit(
  ctx: Pick<OpContext, "request" | "sqlite">,
  bucket: string,
  limit = 120,
): void {
  if (
    !rateLimit(
      ctx.sqlite,
      `public:${bucket}:${rateLimitIp(ctx.request.clientIp)}`,
      limit,
      60 * 1000,
    )
  )
    throw new OpError(429, "Too many requests");
}

export function publicBusiness(services: Pick<AppServices, "db">) {
  const p = getBusinessProfile(services.db);
  const settings = settingsOf(services);
  // Settings → Brand → Show Logo and Settings → Tax → Show Tax Number decide what clients see.
  const brand = documentBrandFrom(settings);
  return {
    name: p.name,
    email: p.email,
    phone: p.phone,
    address1: p.address1,
    address2: p.address2,
    city: p.city,
    province: p.province,
    postalCode: p.postalCode,
    country: p.country,
    taxNumber: brand.showTaxNumber ? p.taxNumber : "",
    // Each tax's registration number, printed beside the tax (FreshBooks); empty when hidden.
    taxNumbers: taxRegistrationNumbers(
      uniqueTaxesByName(
        services.db
          .select({
            id: taxes.id,
            name: taxes.name,
            number: taxes.number,
            visibilityState: taxes.visibilityState,
          })
          .from(taxes)
          .all(),
      ),
      brand.showTaxNumber,
    ),
    logoUrl: brand.showLogo ? p.logoUrl : "",
    currency: p.currency,
    locale: p.locale,
    // Settings → Business → Date Format: the portal writes dates as the business's documents do.
    dateFormat: p.dateFormat,
    // "Today" for due and overdue on the client's pages is the business's day, as on the server.
    timezone: p.timezone,
    accentColor: brand.accentColor,
  };
}

export function paymentInstructions(
  services: Pick<AppServices, "db">,
  terms?: string | null,
): string {
  const settings = settingsOf(services);
  return stringOrNull(settings.payments?.instructions) ?? stringOrNull(terms) ?? "";
}

export function lineDto(l: LineRow) {
  return {
    name: l.name ?? "",
    description: l.description ?? "",
    lineType: l.lineType ?? null,
    quantity: l.quantity ?? "0",
    unitCostAmount: l.unitCostAmount ?? "0",
    amount: l.amount ?? "0",
    taxName1: l.taxName1 ?? null,
    taxRate1: l.taxRate1 ?? null,
    taxAmount1: l.taxAmount1 ?? null,
    taxName2: l.taxName2 ?? null,
    taxRate2: l.taxRate2 ?? null,
    taxAmount2: l.taxAmount2 ?? null,
  };
}

export function totalsFor(
  lines: LineRow[],
  discountTotal: string | null,
  total: string | null,
  currency?: string | null,
) {
  const subtotalMinor = sumMinor(
    lines.map((l) => l.amount),
    currency,
  );
  const taxMinor = sumMinor(
    lines.flatMap((l) => [l.taxAmount1, l.taxAmount2]),
    currency,
  );
  const discountMinor = currencyMinor(discountTotal, currency);
  const totalMinor = Number(total)
    ? currencyMinor(total, currency)
    : subtotalMinor + taxMinor - discountMinor;
  return {
    subtotal: formatCurrencyMinor(subtotalMinor, currency),
    taxTotal: formatCurrencyMinor(taxMinor, currency),
    discountTotal: formatCurrencyMinor(discountMinor, currency),
    total: formatCurrencyMinor(totalMinor, currency),
  };
}

/**
 * Who the document is billed to, as the in-app page and the PDF print it: the document's own
 * snapshot, each missing part (address line 2, tax ID) taken from the client
 * (src/shared/address.ts documentAddress).
 */
export function billTo(doc: InvoiceRow | EstimateRow, client?: ClientRow | null) {
  const address = documentAddress(doc, client);
  const ownVat = (doc.vatNumber ?? "").trim();
  return {
    organization: doc.organization ?? "",
    firstName: doc.firstName ?? "",
    lastName: doc.lastName ?? "",
    street: address.street ?? "",
    street2: address.street2 ?? "",
    city: address.city ?? "",
    province: address.province ?? "",
    postalCode: address.postalCode ?? "",
    country: address.country ?? "",
    vatName: (ownVat ? doc.vatName : client?.vatName) ?? "",
    vatNumber: ownVat || (client?.vatNumber ?? "").trim(),
  };
}

/** The document's client row, for `billTo`'s fallbacks. */
export function documentClient(
  db: OpContext["db"],
  doc: { clientSourceId?: string | null },
): ClientRow | undefined {
  if (!doc.clientSourceId) return undefined;
  return db.select().from(clients).where(eq(clients.sourceId, doc.clientSourceId)).get();
}

export function isInvoiceDraft(inv: InvoiceRow): boolean {
  return [inv.status, inv.v3Status, inv.displayStatus].some((s) => lc(s) === "draft");
}

export function isInvoiceSent(inv: InvoiceRow): boolean {
  return [inv.status, inv.displayStatus, inv.v3Status].some((s) => lc(s) === "sent");
}

/** Outstanding balance in minor units at the invoice currency's scale (thousandths for KWD, moneyScale). */
export function invoiceOutstandingMinor(inv: InvoiceRow): number {
  const c = inv.currencyCode;
  if (
    inv.outstanding !== null &&
    inv.outstanding !== "" &&
    Number.isFinite(Number(inv.outstanding))
  )
    return currencyMinor(inv.outstanding, c);
  return currencyMinor(inv.amount, c) - currencyMinor(inv.paidAmount ?? 0, c);
}

export function isInvoicePayable(
  inv: InvoiceRow,
  /** Finishing the PayPal capture that holds the invoice itself (src/server/ops/paypal.ts). */
  opts: { ignorePayPal?: boolean } = {},
): boolean {
  // Deleted invoices can't be paid; archived ones are still owed and can be paid online (#217, #344).
  if (inv.visibilityState === 1) return false;
  if (isInvoiceDraft(inv)) return false;
  if ([inv.v3Status, inv.paymentStatus, inv.displayStatus].some((s) => lc(s) === "paid"))
    return false;
  // The saved card is being charged (auto-bill, or staff with Charge Card); Stripe's webhook will
  // record the payment.
  if (isSavedChargePending(inv)) return false;
  // A PayPal capture whose answer was lost may have taken the money (#659).
  if (!opts.ignorePayPal && paypalCaptureUnknown(inv)) return false;
  // Online payments turned off for this invoice (its settings panel): the client pays another way.
  if (!invoiceOnlinePaymentsEnabled(inv)) return false;
  return invoiceOutstandingMinor(inv) > 0;
}

/** Whether this invoice accepts online payments (on unless turned off in its settings, as in FreshBooks). */
export function invoiceOnlinePaymentsEnabled(inv: Pick<InvoiceRow, "rawJson">): boolean {
  const raw = inv.rawJson;
  return !(
    typeof raw === "object" &&
    raw !== null &&
    (raw as Record<string, unknown>).onlinePaymentsEnabled === false
  );
}

/** An estimate's Valid Until day (YYYY-MM-DD, kept as rawJson.dueDate since #509), or null. */
export function estimateValidUntil(est: Pick<EstimateRow, "rawJson">): string | null {
  const raw = isRecord(est.rawJson) ? est.rawJson : {};
  const value = typeof raw.dueDate === "string" ? raw.dueDate.slice(0, 10) : "";
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

/**
 * True once an open estimate's Valid Until day has passed in the business's timezone. It is still
 * valid on the day itself; after that the client can no longer accept it (FreshBooks: an expired
 * estimate can't be accepted, the business sends an updated one).
 */
export function isEstimateExpired(
  services: Pick<AppServices, "db">,
  est: Pick<EstimateRow, "rawJson">,
  now: Date = new Date(),
): boolean {
  const validUntil = estimateValidUntil(est);
  if (!validUntil) return false;
  return todayISO(getBusinessProfile(services.db).timezone || "UTC", now) > validUntil;
}

export function isEstimateAcceptable(
  est: EstimateRow,
  services?: Pick<AppServices, "db">,
): boolean {
  if (est.accepted || est.invoiced) return false;
  if (services && isEstimateExpired(services, est)) return false;
  if ((est.visibilityState ?? 0) !== 0) return false;
  const statuses = [est.status, est.uiStatus, est.displayStatus, est.v3Status].map(lc);
  if (statuses.some((s) => ["accepted", "declined", "invoiced", "draft"].includes(s))) return false;
  return statuses.some((s) => ["sent", "viewed", "replied", "changes_requested"].includes(s));
}

export function isEstimateSent(est: EstimateRow): boolean {
  return [est.status, est.uiStatus, est.displayStatus].some((s) => lc(s) === "sent");
}

export function findInvoiceByToken(
  services: Pick<AppServices, "db" | "sqlite">,
  token: string,
): InvoiceRow | null {
  const sourceId = resolvePublicToken(services.sqlite, "invoice", token);
  if (!sourceId) return null;
  const inv = services.db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
  if (!inv || inv.visibilityState === 1) return null; // 1 = deleted; archived documents stay viewable
  return inv;
}

export function findEstimateByToken(
  services: Pick<AppServices, "db" | "sqlite">,
  token: string,
): EstimateRow | null {
  const sourceId = resolvePublicToken(services.sqlite, "estimate", token);
  if (!sourceId) return null;
  const est = services.db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get();
  if (!est || est.visibilityState === 1) return null; // 1 = deleted; archived documents stay viewable
  return est;
}

/** Checkout links are found by share token, or by a custom URL slug long enough not to be guessed. */
export function findPublicCheckoutLink(
  services: Pick<AppServices, "db" | "sqlite">,
  slug: string,
): CheckoutLinkRow | null {
  const bySourceId = resolvePublicToken(services.sqlite, "checkout_link", slug);
  let link = bySourceId
    ? services.db.select().from(checkoutLinks).where(eq(checkoutLinks.sourceId, bySourceId)).get()
    : undefined;
  if (!link && slug.length >= 16) {
    link = services.db.select().from(checkoutLinks).where(eq(checkoutLinks.urlSlug, slug)).get();
  }
  // Deleted or archived links stop taking payments (#342); restoring one brings its page back.
  if (!link || (link.visibilityState ?? 0) !== 0 || link.active === false) return null;
  return link;
}

export function taxFor(
  services: Pick<AppServices, "db">,
  taxSourceId: string | null | undefined,
): { rate: number; name: string | null } {
  if (!taxSourceId) return { rate: 0, name: null };
  const row = services.db.select().from(taxes).where(eq(taxes.sourceId, taxSourceId)).get();
  if (!row) return { rate: 0, name: null };
  return { rate: Number(row.amount ?? 0) || 0, name: row.name || null };
}

/** Server-side pricing for a checkout link payment. Throws OpError(400) for invalid amounts. */
export function checkoutLinkPricing(
  services: Pick<AppServices, "db">,
  link: CheckoutLinkRow,
  body: { amount?: unknown; tipAmount?: unknown },
) {
  const settings = settingsOf(services);
  const fixed = Number(link.amount);
  const requested = Number.isFinite(fixed) && fixed > 0 ? fixed : Number(body.amount);
  if (!Number.isFinite(requested) || requested <= 0 || requested > MAX_AMOUNT)
    throw new OpError(400, "Enter an amount greater than 0");
  const currency = (link.currencyCode || getBusinessProfile(services.db).currency).toUpperCase();
  // An amount the payer typed with more decimals than the currency keeps is refused, not rounded (#717).
  if (
    !(Number.isFinite(fixed) && fixed > 0) &&
    (typeof body.amount === "string" || typeof body.amount === "number")
  ) {
    const problem = moneyAmountProblem(body.amount, currency);
    if (problem) throw new OpError(400, problem);
  }
  let tip: number = 0;
  if (
    settings["payment-options"]?.allowTips &&
    body.tipAmount !== undefined &&
    body.tipAmount !== null &&
    body.tipAmount !== ""
  ) {
    tip = Number(body.tipAmount);
    if (!Number.isFinite(tip) || tip < 0) throw new OpError(400, "Invalid tip amount");
    if (typeof body.tipAmount === "string" || typeof body.tipAmount === "number") {
      const problem = moneyAmountProblem(body.tipAmount, currency);
      if (problem) throw new OpError(400, problem, { code: "invalid_tip" });
    }
    if (tip > MAX_AMOUNT)
      throw new OpError(400, `Enter a tip up to ${MAX_AMOUNT.toLocaleString("en-US")}.`, {
        code: "tip_too_large",
      });
  }
  const tax = taxFor(services, link.taxSourceId);
  // The same sums the checkout page shows (shared/checkout-link-pricing.ts).
  const { baseMinor, taxMinor, cardTipMinor, chargeMinor } = checkoutLinkTotalsMinor(
    requested,
    tax.rate,
    tip,
    currency,
  );
  return {
    base: currencyNumber(baseMinor, currency),
    // The tip takes the rounding to what Stripe can charge (KWD in 0.010s; #523).
    tip: currencyNumber(cardTipMinor, currency),
    taxRate: tax.rate,
    taxName: tax.name,
    taxAmount: currencyNumber(taxMinor, currency),
    total: currencyNumber(chargeMinor, currency),
    currency,
  };
}

/** A plausible email address for Stripe's prefill, or null. */
export function prefillEmail(value: unknown): string | null {
  return typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(value)
    ? value
    : null;
}

/**
 * The smallest charge learned from Stripe's refusals per currency, in minor units (moneyScale):
 * Stripe's own minimum is in the account's settlement currency, so a ¥50 charge on a CAD account
 * is refused (#828). Kept in Settings → Payments, never lowered.
 */
export function learnedStripeMinimumMinor(ctx: Pick<OpContext, "db">, currency: string): number {
  const learned = settingsOf(ctx).payments?.stripeLearnedMinimums;
  const value = isRecord(learned) ? Number(learned[currency.toUpperCase()]) : 0;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Reads "¥50 converts to approximately $0.45" with "at least 50 cents" and keeps the least that works. */
function learnStripeMinimum(ctx: Pick<OpContext, "db">, currency: string, message: string) {
  const converted = /(\d+(?:[.,]\d+)*) converts to approximately \D*(\d+(?:[.,]\d+)*)/i.exec(
    message,
  );
  const atLeast = /at least (\d+) cents/i.exec(message);
  if (!converted || !atLeast) return;
  const attempted = Number(converted[1].replaceAll(",", ""));
  const worth = Number(converted[2].replaceAll(",", ""));
  const needed = Number(atLeast[1]) / 100;
  if (!(attempted > 0 && worth > 0 && needed > 0)) return;
  // A little above what converts to the minimum, rounded up to a whole unit of the currency.
  const least = Math.ceil((attempted * needed) / worth + 1e-9);
  const minor = currencyMinor(least, currency);
  const code = currency.toUpperCase();
  if (minor <= learnedStripeMinimumMinor(ctx, code)) return;
  const prev = settingsOf(ctx).payments?.stripeLearnedMinimums;
  writeSettingsSection(ctx.db, "payments", {
    stripeLearnedMinimums: { ...(isRecord(prev) ? prev : {}), [code]: minor },
  });
}

/**
 * A Stripe failure while starting a Checkout. The client gets a plain, translatable answer
 * (`code: "payment_unavailable"`); Stripe's own message goes to the event log for the owner.
 */
export function checkoutFailure(
  ctx: Pick<OpContext, "services" | "db">,
  err: unknown,
  where: Record<string, unknown> = {},
): OpError {
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  ctx.services.recordEvent("stripe.checkout_failed", "public-portal", { ...where, message });
  console.warn("[Freshbos] Stripe Checkout couldn't be started:", message);
  // Below Stripe's smallest charge (in the currency, or once converted to the account's): a larger
  // amount works, trying again later never will (#764).
  if (isRecord(err) && (err as { code?: unknown }).code === "amount_too_small") {
    // Stripe says what the amount converted to: the smallest one that works is learned, so the pay
    // page offers it from then on (#828: ¥50 is about CAD 0.45, so ¥56 is the least).
    const currency = typeof where.currencyCode === "string" ? where.currencyCode : null;
    if (currency) learnStripeMinimum(ctx, currency, message);
    return new OpError(
      400,
      "This amount is below the smallest amount that can be paid online by card. Please pay a larger amount.",
      { code: "amount_too_small" },
    );
  }
  return new OpError(502, "Online payment couldn't be started. Please try again later.", {
    code: "payment_unavailable",
  });
}
