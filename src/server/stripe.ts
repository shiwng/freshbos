/**
 * Minimal Stripe integration over the REST API (no SDK dependency):
 * - create a Checkout Session for a server-computed amount (optionally saving the card),
 * - charge a saved card off-session (auto-bill), read a PaymentIntent's card, detach a card,
 * - refund a PaymentIntent and list its refunds,
 * - verify webhook signatures (`Stripe-Signature`, HMAC-SHA256, 5 minute tolerance).
 * Payments are only recorded from verified webhooks; nothing here pretends a charge happened.
 */
import { gatewayFetch } from "./gateway-fetch";
import { fromStripeAmount, toStripeAmount, toStripeAmountExact } from "../shared/gateway-amounts";

export type StripeConfig = {
  secretKey: string;
  webhookSecret: string | null;
  /**
   * Where the Stripe API is: https://api.stripe.com unless STRIPE_API_BASE_URL points a development
   * server at a fake Stripe (scripts/mock-stripe.mjs, the end-to-end tests). See stripeApiBase().
   */
  apiBase?: string | null;
  /**
   * The business that makes Stripe objects with this config (its Durable Object name). Put in the
   * metadata of every object Freshbos creates, so a business sharing the Stripe account with another
   * never records the other's payments (#826).
   */
  business?: string | null;
};

/** Metadata key naming the business a Stripe object belongs to (#826). */
export const BUSINESS_METADATA_KEY = "freshbos_business";

/** `metadata` with the config's business added, when it has one. */
function tagMetadata(
  config: StripeConfig,
  metadata: Record<string, string>,
): Record<string, string> {
  return config.business ? { ...metadata, [BUSINESS_METADATA_KEY]: config.business } : metadata;
}

/** The real Stripe API. The only base a production Worker ever talks to. */
export const STRIPE_API_BASE = "https://api.stripe.com";

/**
 * The Stripe API origin for this Worker: STRIPE_API_BASE_URL (its origin) in development, and always
 * https://api.stripe.com in production, whatever the variable says (runtime/env.ts also refuses to
 * start a production Worker with another value).
 */
export function stripeApiBase(env: { production: boolean; stripeApiBase?: string | null }): string {
  const override = env.stripeApiBase?.trim();
  if (!override || env.production) return STRIPE_API_BASE;
  try {
    const url = new URL(override);
    if (url.protocol !== "http:" && url.protocol !== "https:") return STRIPE_API_BASE;
    return url.origin;
  } catch {
    return STRIPE_API_BASE;
  }
}

/** The full URL of a Stripe API path (`/v1/...`) for this config. */
function stripeUrl(config: StripeConfig, path: string): string {
  return `${config.apiBase || STRIPE_API_BASE}${path}`;
}

// Stripe's minor units per currency (zero-decimal, ISK/UGX ×100, three-decimal) live in
// shared/gateway-amounts.ts, next to PayPal's.
export { fromStripeAmount, toStripeAmount } from "../shared/gateway-amounts";

/**
 * The Checkout page language for a client's document locale (shared/document-i18n.ts): Stripe's
 * `locale` (https://docs.stripe.com/api/checkout/sessions/create#create_checkout_session-locale), with
 * the regional variants Stripe has (en-GB, es-419, fr-CA, pt-BR). Every Freshbos document language is
 * a Stripe Checkout language; anything else is left to Stripe ("auto", the browser's language).
 */
export function stripeCheckoutLocale(
  doc: { language: string; locale?: string | null } | null | undefined,
): string | null {
  if (!doc?.language) return null;
  const language = doc.language.toLowerCase();
  const region = (String(doc.locale ?? "").split(/[-_]/)[1] ?? "").toUpperCase();
  if (language === "en") return region === "GB" ? "en-GB" : "en";
  if (language === "fr") return region === "CA" ? "fr-CA" : "fr";
  if (language === "pt") return region === "BR" ? "pt-BR" : "pt";
  if (language === "es") return region && region !== "ES" ? "es-419" : "es";
  return STRIPE_CHECKOUT_LANGUAGES.has(language) ? language : null;
}

const STRIPE_CHECKOUT_LANGUAGES = new Set([
  "bg",
  "cs",
  "da",
  "de",
  "el",
  "et",
  "fi",
  "hr",
  "hu",
  "id",
  "it",
  "ja",
  "ko",
  "lt",
  "lv",
  "ms",
  "mt",
  "nb",
  "nl",
  "pl",
  "ro",
  "ru",
  "sk",
  "sl",
  "sv",
  "th",
  "tr",
  "vi",
  "zh",
]);

export async function createStripeCheckoutSession(
  config: StripeConfig,
  input: {
    amount: number;
    currency: string;
    productName: string;
    successUrl: string;
    cancelUrl: string;
    customerEmail?: string | null;
    /** Checkout's language (stripeCheckoutLocale); Stripe picks the browser's when it's left out. */
    locale?: string | null;
    metadata: Record<string, string>;
    /**
     * One line per item instead of a single `productName` line (a portal payment of several
     * invoices). `amount` must equal their sum, and be one Stripe can charge; the lines are sent
     * exactly.
     */
    lineItems?: Array<{ name: string; amount: number | string }>;
    /** Save the card on a Stripe customer for later off-session charges (the client's existing customer, if known). */
    saveCard?: {
      customerId: string | null;
      /** Who a Canadian PAD mandate is with: an individual ("personal") or a business. */
      payerType?: "personal" | "business";
    };
  },
): Promise<{ id: string; url: string; expiresAt: number | null }> {
  const params = new URLSearchParams();
  params.set("mode", "payment");
  params.set("success_url", input.successUrl);
  params.set("cancel_url", input.cancelUrl);
  if (input.saveCard) {
    params.set("payment_intent_data[setup_future_usage]", "off_session");
    if (input.saveCard.customerId) params.set("customer", input.saveCard.customerId);
    else params.set("customer_creation", "always");
    // Canadian pre-authorized debit (PAD) can only be saved under a mandate that says how it's used:
    // sporadic debits, one per invoice, with an individual ("personal") or a business. Without this
    // Checkout doesn't offer PAD at all.
    const cur = input.currency.toUpperCase();
    if (cur === "CAD" || cur === "USD") {
      params.set(
        "payment_method_options[acss_debit][mandate_options][payment_schedule]",
        "sporadic",
      );
      params.set(
        "payment_method_options[acss_debit][mandate_options][transaction_type]",
        input.saveCard.payerType ?? "business",
      );
    }
  }
  if (input.customerEmail && !input.saveCard?.customerId)
    params.set("customer_email", input.customerEmail);
  if (input.locale) params.set("locale", input.locale);
  const items = input.lineItems?.length
    ? input.lineItems
    : [{ name: input.productName, amount: input.amount }];
  items.forEach((item, i) => {
    params.set(`line_items[${i}][price_data][currency]`, input.currency.toLowerCase());
    params.set(
      `line_items[${i}][price_data][product_data][name]`,
      item.name.slice(0, 250) || "Payment",
    );
    params.set(
      `line_items[${i}][price_data][unit_amount]`,
      // Several lines: each exactly, as only their total must be on Stripe's step (#668).
      String(
        input.lineItems?.length
          ? toStripeAmountExact(item.amount, input.currency)
          : toStripeAmount(item.amount, input.currency),
      ),
    );
    params.set(`line_items[${i}][quantity]`, "1");
  });
  for (const [k, v] of Object.entries(tagMetadata(config, input.metadata))) {
    params.set(`metadata[${k}]`, v);
    params.set(`payment_intent_data[metadata][${k}]`, v);
  }

  const resp = await gatewayFetch("Stripe", stripeUrl(config, "/v1/checkout/sessions"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  const json = resp.json as {
    id?: string;
    url?: string;
    expires_at?: number;
    error?: { message?: string; code?: string };
  };
  if (!resp.ok || !json.url || !json.id) {
    // Stripe's error code goes with it: amount_too_small is the client's to fix, not "try later" (#764).
    throw Object.assign(
      new Error(
        json.error?.message
          ? `Stripe: ${json.error.message}`
          : `Stripe returned HTTP ${resp.status}`,
      ),
      { status: resp.status, code: json.error?.code ?? null },
    );
  }
  return {
    id: json.id,
    url: json.url,
    expiresAt: typeof json.expires_at === "number" ? json.expires_at : null,
  };
}

/**
 * Accounts default to the API version they were created on. Before 2022-11-15 a PaymentIntent embeds its
 * charges, which a restricted key can only read with Charges and Disputes access, so pin a newer version.
 */
export const STRIPE_API_VERSION = "2024-06-20";

type StripeErrorBody = {
  error?: {
    message?: string;
    code?: string;
    decline_code?: string;
    type?: string;
    payment_intent?: { id?: string; status?: string };
  };
};

async function stripeCall(
  config: StripeConfig,
  method: "GET" | "POST",
  path: string,
  params?: URLSearchParams,
  idempotencyKey?: string,
): Promise<{ ok: boolean; status: number; json: Record<string, any> & StripeErrorBody }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.secretKey}`,
    "Stripe-Version": STRIPE_API_VERSION,
  };
  if (method === "POST") headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const resp = await gatewayFetch("Stripe", stripeUrl(config, path), {
    method,
    headers,
    body: method === "POST" ? (params?.toString() ?? "") : undefined,
  });
  return {
    ok: resp.ok,
    status: resp.status,
    json: resp.json as Record<string, any> & StripeErrorBody,
  };
}

function stripeError(status: number, json: StripeErrorBody): Error & { status: number } {
  return Object.assign(
    new Error(
      json.error?.message ? `Stripe: ${json.error.message}` : `Stripe returned HTTP ${status}`,
    ),
    { status },
  );
}

/**
 * Payment methods AutoPay can charge again without the client: cards, and bank accounts debited under
 * a mandate (ACH in the US, pre-authorized debit in Canada, SEPA Direct Debit in Europe).
 */
export const SAVABLE_METHOD_TYPES = [
  "card",
  "us_bank_account",
  "acss_debit",
  "sepa_debit",
] as const;
export type SavedMethodType = (typeof SAVABLE_METHOD_TYPES)[number];

export function isBankMethodType(type: string | null | undefined): boolean {
  return type === "us_bank_account" || type === "acss_debit" || type === "sepa_debit";
}

export type SavedCardDetails = {
  customerId: string;
  paymentMethodId: string;
  /** "card" when omitted (cards saved before bank accounts could be). */
  methodType?: SavedMethodType;
  /** Card brand ("visa"); null for a bank account. */
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
  bankName?: string | null;
  /** The mandate a bank account is debited under (from the payment's charge). */
  mandateId?: string | null;
};

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/**
 * The card or bank account a payment used, when Stripe saved it on a customer (setup_future_usage).
 * Null when the payment method can't be saved for AutoPay or the payment has no customer.
 */
export async function getSavedCardFromPaymentIntent(
  config: StripeConfig,
  paymentIntentId: string,
): Promise<SavedCardDetails | null> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=payment_method&expand[]=latest_charge`,
  );
  if (!ok) throw stripeError(status, json);
  return savedMethodFromPaymentIntent(json);
}

/** The savable payment method of a PaymentIntent with `payment_method` (and `latest_charge`) expanded. */
export function savedMethodFromPaymentIntent(json: Record<string, any>): SavedCardDetails | null {
  const pm = json.payment_method;
  const customerId = typeof json.customer === "string" ? json.customer : json.customer?.id;
  if (!customerId || !pm || typeof pm !== "object" || !pm.id) return null;
  const type = String(pm.type ?? "");
  if (!(SAVABLE_METHOD_TYPES as readonly string[]).includes(type)) return null;
  const details = (pm[type] ?? {}) as Record<string, any>;
  const charge = json.latest_charge;
  const chargeDetails =
    charge && typeof charge === "object" ? (charge.payment_method_details?.[type] ?? {}) : {};
  if (type === "card") {
    return {
      customerId,
      paymentMethodId: String(pm.id),
      methodType: "card",
      brand: str(details.brand),
      last4: str(details.last4),
      expMonth: Number.isFinite(Number(details.exp_month)) ? Number(details.exp_month) : null,
      expYear: Number.isFinite(Number(details.exp_year)) ? Number(details.exp_year) : null,
    };
  }
  return {
    customerId,
    paymentMethodId: String(pm.id),
    methodType: type as SavedMethodType,
    brand: null,
    last4: str(details.last4),
    expMonth: null,
    expYear: null,
    bankName: str(details.bank_name) ?? str(chargeDetails.bank_name),
    mandateId: str(chargeDetails.mandate) ?? str(json.mandate),
  };
}

export type OffSessionChargeResult =
  /** Stripe accepted the charge; the webhook records the payment. */
  | { outcome: "started"; paymentIntentId: string; status: string }
  /** Declined, or the bank wants the client to confirm (SCA): nothing was charged. */
  | {
      outcome: "failed";
      paymentIntentId: string | null;
      code: string | null;
      message: string;
      /**
       * Stripe answered that it is still working on this key's first request (409
       * idempotency_key_in_use): it has the charge, so not finding it later doesn't mean it was
       * never made (#659).
       */
      stripeHasIt?: boolean;
      /**
       * The request as sent, only when Stripe answered it (a stored 5xx, or 409 while it was still
       * making it): asked again with the same key later, Stripe replays what it did, and can't make
       * a new charge (#659; keys last 24 hours). Never for a request with no answer at all (a
       * timeout or network error): Stripe may never have got it, and asking again would charge.
       */
      replay?: { key: string; body: string };
    };

/**
 * Charges a saved card without the client present (auto-bill). The idempotency key makes a repeated
 * call for the same invoice return the first charge instead of charging again.
 */
export async function chargeSavedCard(
  config: StripeConfig,
  input: {
    amount: number | string;
    currency: string;
    customerId: string;
    paymentMethodId: string;
    /** "card" when omitted. A saved bank account is debited under its mandate. */
    methodType?: string | null;
    mandateId?: string | null;
    description: string;
    idempotencyKey: string;
    metadata: Record<string, string>;
  },
): Promise<OffSessionChargeResult> {
  const params = new URLSearchParams();
  params.set("amount", String(toStripeAmount(input.amount, input.currency)));
  params.set("currency", input.currency.toLowerCase());
  params.set("customer", input.customerId);
  params.set("payment_method", input.paymentMethodId);
  // Without the type, a PaymentIntent only allows the account's default methods, which leave out bank
  // debits, so a saved bank account would be refused.
  params.set("payment_method_types[]", input.methodType || "card");
  if (input.mandateId && isBankMethodType(input.methodType)) params.set("mandate", input.mandateId);
  params.set("off_session", "true");
  params.set("confirm", "true");
  params.set("description", input.description.slice(0, 1000));
  for (const [k, v] of Object.entries(tagMetadata(config, input.metadata)))
    params.set(`metadata[${k}]`, v);
  let res: Awaited<ReturnType<typeof stripeCall>>;
  try {
    res = await stripeCall(config, "POST", "/v1/payment_intents", params, input.idempotencyKey);
  } catch (err) {
    return {
      outcome: "failed",
      paymentIntentId: null,
      code: "network_error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
  const { ok, status, json } = res;
  // Stripe still working on this key's first request (409 idempotency_key_in_use), a conflict, rate
  // limiting or its own error: not an answer about the card. Like a lost answer, it may have charged,
  // so it's asked again with the same key, never taken for a decline (#659).
  if (!ok && (status === 409 || status === 429 || status >= 500))
    return {
      outcome: "failed",
      paymentIntentId: json.error?.payment_intent?.id ?? null,
      code: "network_error",
      message: stripeError(status, json).message,
      ...(status === 409 && json.error?.code === "idempotency_key_in_use"
        ? { stripeHasIt: true }
        : {}),
      // Evidence Stripe acted on the request, so asking again with the key replays its answer and
      // can't make a new charge: a 500 (Stripe stores a response once the endpoint started running)
      // or 409 idempotency_key_in_use (it's making it). Not a 502, 503 or 504 (it may never have
      // started), a 429 (not stored) or any other answer: those are treated as no answer (#659).
      ...(status === 500 || (status === 409 && json.error?.code === "idempotency_key_in_use")
        ? { replay: { key: input.idempotencyKey, body: params.toString() } }
        : {}),
    };
  if (ok && json.id && (json.status === "succeeded" || json.status === "processing")) {
    return { outcome: "started", paymentIntentId: String(json.id), status: String(json.status) };
  }
  if (ok && json.id) {
    return {
      outcome: "failed",
      paymentIntentId: String(json.id),
      code: String(json.status ?? "") || null,
      message: `Payment ${json.status}`,
    };
  }
  // A bank account with no debit mandate in this Stripe account, such as one copied from another
  // account without its mandate (#658): Stripe looks for the method's active mandate itself and
  // refuses when there is none. Only the client can authorize debits again.
  if (isBankMethodType(input.methodType) && MANDATE_MISSING.test(json.error?.message ?? "")) {
    return {
      outcome: "failed",
      paymentIntentId: json.error?.payment_intent?.id ?? null,
      code: "mandate_missing",
      message: MANDATE_MISSING_MESSAGE,
    };
  }
  return {
    outcome: "failed",
    paymentIntentId: json.error?.payment_intent?.id ?? null,
    code: json.error?.decline_code ?? json.error?.code ?? null,
    message: stripeError(status, json).message,
  };
}

/** Stripe's answer for a bank debit without a mandate ("…requires a mandate, but no existing mandate was found…"). */
const MANDATE_MISSING = /requires a mandate|no existing mandate/i;
export const MANDATE_MISSING_MESSAGE =
  "Stripe has no debit authorization (mandate) for this bank account, so it can't be debited. Ask the client to add the bank account again from their client account (Request card details).";

/** Pauses before asking again with the same key (Stripe: wait, then retry; tests shorten them). */
export const CHARGE_RETRY_BACKOFF_MS = [1000, 3000, 6000];

/**
 * chargeSavedCard, asked again with the same idempotency key while the answer is lost or Stripe is
 * still working on it (network_error), pausing between tries. Still unknown after the last try: the
 * caller keeps the invoice pending and says it's not known yet whether it was charged; the alarm
 * reads it back later (payments/saved-charge-reconcile.ts). Never a decline.
 */
export async function chargeSavedCardPatiently(
  config: StripeConfig,
  input: Parameters<typeof chargeSavedCard>[1],
): Promise<OffSessionChargeResult> {
  let result = await chargeSavedCard(config, input);
  let stripeHasIt = result.outcome === "failed" && result.stripeHasIt === true;
  // Every try is the same request and key: one Stripe answered is evidence it has the key, so the
  // request may be replayed later; the last try's lost answer doesn't take that away.
  let replay = result.outcome === "failed" ? result.replay : undefined;
  for (const pause of CHARGE_RETRY_BACKOFF_MS) {
    if (!(result.outcome === "failed" && result.code === "network_error")) break;
    await new Promise((r) => setTimeout(r, pause));
    result = await chargeSavedCard(config, input);
    if (result.outcome === "failed" && result.stripeHasIt) stripeHasIt = true;
    if (result.outcome === "failed" && result.replay) replay = result.replay;
  }
  // Any try that Stripe said it was still making: Stripe has the charge.
  if (result.outcome !== "failed") return result;
  return {
    ...result,
    ...(stripeHasIt ? { stripeHasIt } : {}),
    ...(replay ? { replay } : { replay: undefined }),
  };
}

/**
 * A Checkout Session in setup mode: the client saves a card (or a bank account, when the account
 * offers one in this currency) for later off-session charges, and nothing is charged now
 * (https://docs.stripe.com/payments/checkout/save-and-reuse). Checkout picks the payment methods the
 * owner turned on in the Stripe dashboard for `currency`, which setup mode requires. The SetupIntent
 * attaches the method to `customerId` and carries `metadata`, so `setup_intent.succeeded` can be
 * matched to the client too.
 */
export async function createStripeSetupCheckoutSession(
  config: StripeConfig,
  input: {
    currency: string;
    customerId: string;
    successUrl: string;
    cancelUrl: string;
    locale?: string | null;
    description?: string | null;
    /** Who a Canadian PAD mandate is with: an individual ("personal") or a business. */
    payerType?: "personal" | "business";
    metadata: Record<string, string>;
    /** Makes a retry of the same request return the same session. */
    idempotencyKey?: string;
  },
): Promise<{ id: string; url: string; expiresAt: number | null }> {
  const params = new URLSearchParams();
  params.set("mode", "setup");
  params.set("currency", input.currency.toLowerCase());
  params.set("customer", input.customerId);
  params.set("success_url", input.successUrl);
  params.set("cancel_url", input.cancelUrl);
  if (input.locale) params.set("locale", input.locale);
  if (input.description)
    params.set("setup_intent_data[description]", input.description.slice(0, 500));
  const cur = input.currency.toUpperCase();
  if (cur === "CAD" || cur === "USD") {
    // Canadian PAD can only be saved under a mandate that says how it's used (as in payment mode);
    // setup mode also needs the currency the debits will be in.
    params.set("payment_method_options[acss_debit][currency]", cur.toLowerCase());
    params.set("payment_method_options[acss_debit][mandate_options][payment_schedule]", "sporadic");
    params.set(
      "payment_method_options[acss_debit][mandate_options][transaction_type]",
      input.payerType ?? "business",
    );
  }
  for (const [k, v] of Object.entries(tagMetadata(config, input.metadata))) {
    params.set(`metadata[${k}]`, v);
    params.set(`setup_intent_data[metadata][${k}]`, v);
  }
  const { ok, status, json } = await stripeCall(
    config,
    "POST",
    "/v1/checkout/sessions",
    params,
    input.idempotencyKey,
  );
  if (!ok || typeof json.id !== "string" || typeof json.url !== "string")
    throw stripeError(status, json);
  return {
    id: json.id,
    url: json.url,
    expiresAt: typeof json.expires_at === "number" ? json.expires_at : null,
  };
}

/** A SetupIntent with its payment method expanded, or null when Stripe has no such one. */
export async function getStripeSetupIntent(
  config: StripeConfig,
  setupIntentId: string,
): Promise<Record<string, any> | null> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/setup_intents/${encodeURIComponent(setupIntentId)}?expand[]=payment_method`,
  );
  if (status === 404) return null;
  if (!ok) throw stripeError(status, json);
  return json;
}

/** A setup-mode Checkout Session with its SetupIntent (and payment method) expanded, or null. */
export async function getStripeSetupCheckoutSession(
  config: StripeConfig,
  sessionId: string,
): Promise<Record<string, any> | null> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=setup_intent.payment_method`,
  );
  if (status === 404) return null;
  if (!ok) throw stripeError(status, json);
  return json;
}

/**
 * The card or bank account a succeeded SetupIntent saved (with `payment_method` expanded), in the
 * shape AutoPay stores. Null when it isn't a method AutoPay can charge, or has no customer.
 */
export function savedMethodFromSetupIntent(json: Record<string, any>): SavedCardDetails | null {
  const pm = json.payment_method;
  const customerId = typeof json.customer === "string" ? json.customer : json.customer?.id;
  if (!customerId || !pm || typeof pm !== "object" || !pm.id) return null;
  const type = String(pm.type ?? "");
  if (!(SAVABLE_METHOD_TYPES as readonly string[]).includes(type)) return null;
  const details = (pm[type] ?? {}) as Record<string, any>;
  if (type === "card") {
    return {
      customerId,
      paymentMethodId: String(pm.id),
      methodType: "card",
      brand: str(details.brand),
      last4: str(details.last4),
      expMonth: Number.isFinite(Number(details.exp_month)) ? Number(details.exp_month) : null,
      expYear: Number.isFinite(Number(details.exp_year)) ? Number(details.exp_year) : null,
    };
  }
  const mandate = typeof json.mandate === "string" ? json.mandate : json.mandate?.id;
  return {
    customerId,
    paymentMethodId: String(pm.id),
    methodType: type as SavedMethodType,
    brand: null,
    last4: str(details.last4),
    expMonth: null,
    expYear: null,
    bankName: str(details.bank_name),
    mandateId: str(mandate),
  };
}

/**
 * A savable payment method (or a legacy `card_` Card) in the shape AutoPay stores, for `customerId`.
 * Null when AutoPay can't charge it (another type) or it has no id.
 */
export function savedMethodFromPaymentMethod(
  customerId: string,
  pm: Record<string, any> | null | undefined,
): SavedCardDetails | null {
  if (!pm || typeof pm !== "object" || typeof pm.id !== "string" || !pm.id) return null;
  // A legacy Card object (card_…): PaymentIntents take its id as the payment method.
  if (pm.object === "card") {
    return {
      customerId,
      paymentMethodId: pm.id,
      methodType: "card",
      brand: str(pm.brand)?.toLowerCase() ?? null,
      last4: str(pm.last4),
      expMonth: Number.isFinite(Number(pm.exp_month)) ? Number(pm.exp_month) : null,
      expYear: Number.isFinite(Number(pm.exp_year)) ? Number(pm.exp_year) : null,
    };
  }
  const type = String(pm.type ?? "");
  if (!(SAVABLE_METHOD_TYPES as readonly string[]).includes(type)) return null;
  const details = (pm[type] ?? {}) as Record<string, any>;
  if (type === "card") {
    return {
      customerId,
      paymentMethodId: pm.id,
      methodType: "card",
      brand: str(details.brand),
      last4: str(details.last4),
      expMonth: Number.isFinite(Number(details.exp_month)) ? Number(details.exp_month) : null,
      expYear: Number.isFinite(Number(details.exp_year)) ? Number(details.exp_year) : null,
    };
  }
  return {
    customerId,
    paymentMethodId: pm.id,
    methodType: type as SavedMethodType,
    brand: null,
    last4: str(details.last4),
    expMonth: null,
    expYear: null,
    bankName: str(details.bank_name),
    mandateId: null,
  };
}

/** One page of the account's customers, newest first, with their default card or payment method. */
export async function listStripeCustomersPage(
  config: StripeConfig,
  input: { limit: number; startingAfter?: string | null },
): Promise<{ data: Record<string, any>[]; hasMore: boolean }> {
  const q = new URLSearchParams({ limit: String(input.limit) });
  if (input.startingAfter) q.set("starting_after", input.startingAfter);
  q.append("expand[]", "data.invoice_settings.default_payment_method");
  q.append("expand[]", "data.default_source");
  const { ok, status, json } = await stripeCall(config, "GET", `/v1/customers?${q.toString()}`);
  if (!ok) throw stripeError(status, json);
  const data = Array.isArray(json.data) ? (json.data as Record<string, any>[]) : [];
  return { data, hasMore: Boolean(json.has_more) };
}

/** A customer's payment methods (the newest `limit`), every type. */
export async function listStripeCustomerPaymentMethods(
  config: StripeConfig,
  customerId: string,
  limit = 20,
): Promise<Record<string, any>[]> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/customers/${encodeURIComponent(customerId)}/payment_methods?limit=${limit}`,
  );
  if (!ok) throw stripeError(status, json);
  return Array.isArray(json.data) ? (json.data as Record<string, any>[]) : [];
}

/**
 * A payment method attached to this customer, or null when Stripe has no such one on the customer
 * (Stripe answers 404 for a method attached to someone else).
 */
export async function getStripeCustomerPaymentMethod(
  config: StripeConfig,
  customerId: string,
  paymentMethodId: string,
): Promise<Record<string, any> | null> {
  // A legacy Card (card_…) is one of the customer's sources.
  const kind = paymentMethodId.startsWith("card_") ? "sources" : "payment_methods";
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/customers/${encodeURIComponent(customerId)}/${kind}/${encodeURIComponent(paymentMethodId)}`,
  );
  if (status === 404) return null;
  if (!ok) throw stripeError(status, json);
  return json;
}

/** A Stripe customer, or null when Stripe has no such customer (or it was deleted). */
export async function getStripeCustomer(
  config: StripeConfig,
  customerId: string,
): Promise<Record<string, any> | null> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/customers/${encodeURIComponent(customerId)}`,
  );
  if (status === 404) return null;
  if (!ok) throw stripeError(status, json);
  return json.deleted ? null : json;
}

/**
 * The business named in a Stripe object's `freshbos_business` metadata, or null when it has none
 * (older objects, and customers copied from another account, carry no tag).
 */
export function businessTagOfStripeObject(object: unknown): string | null {
  if (!object || typeof object !== "object") return null;
  const metadata = (object as { metadata?: unknown }).metadata;
  if (!metadata || typeof metadata !== "object") return null;
  const tag = (metadata as Record<string, unknown>)[BUSINESS_METADATA_KEY];
  return typeof tag === "string" && tag ? tag : null;
}

/**
 * Whether a Stripe object was made by another business on this install that shares the Stripe
 * account: it names a business, and not this one (#826). Untagged objects aren't anyone else's.
 */
export function stripeObjectOfOtherBusiness(object: unknown, business: string): boolean {
  const tag = businessTagOfStripeObject(object);
  return tag !== null && tag !== business;
}

/** Removes a saved card from its Stripe customer. A card that's already gone counts as removed. */
export async function detachStripePaymentMethod(
  config: StripeConfig,
  paymentMethodId: string,
): Promise<void> {
  const { ok, status, json } = await stripeCall(
    config,
    "POST",
    `/v1/payment_methods/${encodeURIComponent(paymentMethodId)}/detach`,
  );
  if (ok || status === 404) return;
  if (json.error?.code === "resource_missing" || /not attached/i.test(json.error?.message ?? ""))
    return;
  throw stripeError(status, json);
}

/** Makes a Stripe customer for a client (to save a card on). The key makes a retry return the same one. */
export async function createStripeCustomer(
  config: StripeConfig,
  input: {
    name: string | null;
    email: string | null;
    idempotencyKey: string;
    metadata: Record<string, string>;
  },
): Promise<string> {
  const params = new URLSearchParams();
  if (input.name) params.set("name", input.name.slice(0, 250));
  if (input.email) params.set("email", input.email.slice(0, 250));
  for (const [k, v] of Object.entries(tagMetadata(config, input.metadata)))
    params.set(`metadata[${k}]`, v);
  const { ok, status, json } = await stripeCall(
    config,
    "POST",
    "/v1/customers",
    params,
    input.idempotencyKey,
  );
  if (!ok || typeof json.id !== "string") throw stripeError(status, json);
  return json.id;
}

/**
 * A card PaymentIntent that staff confirm in the browser with Stripe Elements (the virtual terminal):
 * the card goes from Stripe's field to Stripe, never through Freshbos. Returns its client secret.
 */
export async function createCardPaymentIntent(
  config: StripeConfig,
  input: {
    amount: number | string;
    currency: string;
    customerId: string | null;
    saveCard: boolean;
    description: string;
    idempotencyKey: string;
    metadata: Record<string, string>;
  },
): Promise<{ id: string; clientSecret: string; status: string }> {
  const params = new URLSearchParams();
  params.set("amount", String(toStripeAmount(input.amount, input.currency)));
  params.set("currency", input.currency.toLowerCase());
  params.set("payment_method_types[]", "card");
  if (input.customerId) params.set("customer", input.customerId);
  if (input.saveCard) params.set("setup_future_usage", "off_session");
  params.set("description", input.description.slice(0, 1000));
  for (const [k, v] of Object.entries(tagMetadata(config, input.metadata)))
    params.set(`metadata[${k}]`, v);
  const { ok, status, json } = await stripeCall(
    config,
    "POST",
    "/v1/payment_intents",
    params,
    input.idempotencyKey,
  );
  if (!ok || typeof json.id !== "string" || typeof json.client_secret !== "string")
    throw stripeError(status, json);
  return { id: json.id, clientSecret: json.client_secret, status: String(json.status ?? "") };
}

/** The Stripe account's country and default currency (GET /v1/account). */
export async function getStripeAccountCountry(
  config: StripeConfig,
): Promise<{ country: string | null; defaultCurrency: string | null }> {
  const { ok, status, json } = await stripeCall(config, "GET", "/v1/account");
  if (!ok) throw stripeError(status, json);
  return {
    country: typeof json.country === "string" && json.country ? json.country : null,
    defaultCurrency:
      typeof json.default_currency === "string" && json.default_currency
        ? json.default_currency
        : null,
  };
}

/**
 * The currencies an account in this country can charge: the country spec's
 * `supported_payment_currencies` (GET /v1/country_specs/{country}), lower-case as Stripe gives them.
 */
export async function getStripeCountryCurrencies(
  config: StripeConfig,
  country: string,
): Promise<string[]> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/country_specs/${encodeURIComponent(country.toUpperCase())}`,
  );
  if (!ok) throw stripeError(status, json);
  const list = json.supported_payment_currencies;
  if (!Array.isArray(list) || list.length === 0)
    throw new Error("Stripe didn't list the currencies for the account's country");
  return list.filter((c): c is string => typeof c === "string" && /^[a-z]{3}$/i.test(c));
}

/** A PaymentIntent with its payment method and charge, or null when Stripe has no such one. */
export async function getStripePaymentIntentFull(
  config: StripeConfig,
  paymentIntentId: string,
): Promise<Record<string, any> | null> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=payment_method&expand[]=latest_charge`,
  );
  if (status === 404) return null;
  if (!ok) throw stripeError(status, json);
  return json;
}

/** A charge's balance transaction: what Stripe took as its fee, in Stripe's integer minor units. */
export type StripeBalanceTransaction = {
  id: string;
  /** The account's settlement currency (uppercase), which can differ from the charge's currency. */
  currency: string;
  amount: number;
  fee: number;
  net: number;
  /**
   * Stripe's rate from the charge's currency to the settlement currency, when the money was
   * converted (a EUR charge settled in USD): charge amount × exchange_rate = `amount`, both as
   * Stripe's integers (101,884 JPY × 0.891506 = 90,830 CAD cents). Null otherwise.
   * https://docs.stripe.com/api/balance_transactions/object#balance_transaction_object-exchange_rate
   */
  exchangeRate: number | null;
};

/** A balance transaction object from the API, or null when it isn't one (an unexpanded id, null). */
export function parseBalanceTransaction(obj: unknown): StripeBalanceTransaction | null {
  if (!obj || typeof obj !== "object") return null;
  const bt = obj as Record<string, unknown>;
  if (typeof bt.id !== "string" || typeof bt.currency !== "string") return null;
  const amount = Number(bt.amount);
  const fee = Number(bt.fee);
  const net = Number(bt.net);
  if (![amount, fee, net].every(Number.isFinite)) return null;
  const rate =
    bt.exchange_rate === null || bt.exchange_rate === undefined
      ? Number.NaN
      : Number(bt.exchange_rate);
  const exchangeRate = Number.isFinite(rate) && rate > 0 ? rate : null;
  return { id: bt.id, currency: bt.currency.toUpperCase(), amount, fee, net, exchangeRate };
}

/** The balance transaction of a PaymentIntent's charge, when `latest_charge.balance_transaction` is expanded. */
export function balanceTransactionOfIntent(
  intent: Record<string, any> | null | undefined,
): StripeBalanceTransaction | null {
  const charge = intent?.latest_charge;
  return charge && typeof charge === "object"
    ? parseBalanceTransaction(charge.balance_transaction)
    : null;
}

/**
 * A PaymentIntent with its charge's balance transaction expanded (Stripe's fee), or null when
 * Stripe has no such PaymentIntent. The balance transaction is null until Stripe has made it.
 */
export async function getStripePaymentIntentFee(
  config: StripeConfig,
  paymentIntentId: string,
): Promise<{ status: string; balanceTransaction: StripeBalanceTransaction | null } | null> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}?expand[]=latest_charge.balance_transaction`,
  );
  if (status === 404) return null;
  if (!ok) throw stripeError(status, json);
  return {
    status: String(json.status ?? ""),
    balanceTransaction: balanceTransactionOfIntent(json),
  };
}

/** A balance transaction by id, or null when Stripe has no such one. */
export async function getStripeBalanceTransaction(
  config: StripeConfig,
  id: string,
): Promise<StripeBalanceTransaction | null> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/balance_transactions/${encodeURIComponent(id)}`,
  );
  if (status === 404) return null;
  if (!ok) throw stripeError(status, json);
  return parseBalanceTransaction(json);
}

export type StripePaymentIntentState = {
  id: string;
  /** `requires_payment_method`, `processing`, `succeeded`, `canceled`, ... */
  status: string;
};

export type ReplayAnswer =
  /** Stripe has (or now made) a PaymentIntent for the key. */
  | { kind: "intent"; paymentIntentId: string }
  /** Still working on the key's first request. */
  | { kind: "in_progress" }
  /** The key's answer was an error with no PaymentIntent: nothing was charged. */
  | { kind: "no_charge"; message: string }
  /** Stripe couldn't be reached now. */
  | { kind: "unknown" };

/**
 * Asks Stripe again with a saved-method charge's idempotency key and the same request (#659). Stripe
 * answers with what it did the first time (its stored answer, a 500 included, for 24 hours), so a
 * charge whose answer was lost is settled either way.
 */
export async function replayStripeCharge(
  config: StripeConfig,
  replay: { key: string; body: string },
): Promise<ReplayAnswer> {
  let res: Awaited<ReturnType<typeof stripeCall>>;
  try {
    res = await stripeCall(
      config,
      "POST",
      "/v1/payment_intents",
      new URLSearchParams(replay.body),
      replay.key,
    );
  } catch {
    return { kind: "unknown" };
  }
  const { ok, status, json } = res;
  if (ok && typeof json.id === "string") return { kind: "intent", paymentIntentId: json.id };
  const pi = json.error?.payment_intent?.id;
  if (typeof pi === "string" && pi) return { kind: "intent", paymentIntentId: pi };
  if (status === 409 && json.error?.code === "idempotency_key_in_use")
    return { kind: "in_progress" };
  // A 502, 503 or 504 is Stripe not answering now, not the key's stored answer (Stripe stores 500s).
  if (status === 429 || status > 500) return { kind: "unknown" };
  return { kind: "no_charge", message: stripeError(status, json).message };
}

/**
 * The customer's PaymentIntents created in a time window (List PaymentIntents: no Search lag, and
 * available to every Stripe account, India's included; #659). Newest first, up to 500.
 */
export async function listStripePaymentIntents(
  config: StripeConfig,
  input: { customerId: string; createdFrom: number; createdTo: number },
): Promise<Array<Record<string, any>>> {
  const out: Array<Record<string, any>> = [];
  let after: string | null = null;
  for (let page = 0; page < 5; page++) {
    const q = new URLSearchParams({
      customer: input.customerId,
      "created[gte]": String(Math.floor(input.createdFrom / 1000)),
      "created[lte]": String(Math.ceil(input.createdTo / 1000)),
      limit: "100",
    });
    if (after) q.set("starting_after", after);
    const { ok, status, json } = await stripeCall(
      config,
      "GET",
      `/v1/payment_intents?${q.toString()}`,
    );
    if (!ok) throw stripeError(status, json);
    const data = Array.isArray(json.data) ? (json.data as Array<Record<string, any>>) : [];
    out.push(...data);
    if (!json.has_more || data.length === 0) break;
    after = String(data[data.length - 1].id);
  }
  return out;
}

/** A PaymentIntent's status, or null when Stripe has no such PaymentIntent. */
export async function getStripePaymentIntent(
  config: StripeConfig,
  paymentIntentId: string,
): Promise<StripePaymentIntentState | null> {
  const { ok, status, json } = await stripeCall(
    config,
    "GET",
    `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`,
  );
  if (status === 404) return null;
  if (!ok) throw stripeError(status, json);
  return { id: String(json.id ?? paymentIntentId), status: String(json.status ?? "") };
}

/**
 * Cancels a PaymentIntent that hasn't been paid, so it can never be paid later. Returns its status
 * afterwards: `canceled`, or (when it had already gone through) `processing` or `succeeded`.
 */
export async function cancelStripePaymentIntent(
  config: StripeConfig,
  paymentIntentId: string,
  idempotencyKey: string,
): Promise<string> {
  const { ok, status, json } = await stripeCall(
    config,
    "POST",
    `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}/cancel`,
    new URLSearchParams(),
    idempotencyKey,
  );
  if (ok) return String(json.status ?? "canceled");
  // Already canceled, or past the point where it can be: report what it is now.
  const current = await getStripePaymentIntent(config, paymentIntentId);
  if (current) return current.status;
  throw stripeError(status, json);
}

export type StripeRefund = {
  id: string;
  paymentIntentId: string | null;
  /** In the currency's major unit (12.5 = $12.50). */
  amount: number;
  /** Uppercase ISO code. */
  currency: string;
  /** `pending`, `requires_action`, `succeeded`, `failed` or `canceled`. */
  status: string;
  reason: string | null;
  /** Unix seconds. */
  created: number | null;
  /** The refund form's request id, when Freshbos made the refund (kept in the refund's metadata). */
  requestId?: string | null;
  /** The payment Freshbos made the refund for (metadata), which a shared charge's refund goes to. */
  paymentSourceId?: string | null;
};

/** A Stripe Refund object (from the API or a webhook) in Freshbos' terms; null when it isn't one. */
export function parseStripeRefund(obj: unknown): StripeRefund | null {
  if (!obj || typeof obj !== "object") return null;
  const r = obj as Record<string, any>;
  if (typeof r.id !== "string" || !r.id.startsWith("re_")) return null;
  const currency = String(r.currency ?? "").toUpperCase();
  const pi = typeof r.payment_intent === "string" ? r.payment_intent : r.payment_intent?.id;
  return {
    id: r.id,
    paymentIntentId: typeof pi === "string" ? pi : null,
    amount: fromStripeAmount(Number(r.amount ?? 0), currency),
    currency,
    status: String(r.status ?? "pending"),
    reason: typeof r.reason === "string" ? r.reason : null,
    created: Number.isFinite(Number(r.created)) ? Number(r.created) : null,
    requestId:
      typeof r.metadata?.freshbos_request_id === "string" ? r.metadata.freshbos_request_id : null,
    paymentSourceId:
      typeof r.metadata?.freshbos_payment_source_id === "string"
        ? r.metadata.freshbos_payment_source_id
        : null,
  };
}

export const STRIPE_REFUND_REASONS = ["duplicate", "fraudulent", "requested_by_customer"] as const;
export type StripeRefundReason = (typeof STRIPE_REFUND_REASONS)[number];

/**
 * Refunds (part of) a PaymentIntent. The idempotency key makes a retried request return the first
 * refund instead of refunding twice.
 */
export async function createStripeRefund(
  config: StripeConfig,
  input: {
    paymentIntentId: string;
    amount: number | string;
    currency: string;
    reason: StripeRefundReason | null;
    idempotencyKey: string;
    metadata: Record<string, string>;
  },
): Promise<StripeRefund> {
  const params = new URLSearchParams();
  params.set("payment_intent", input.paymentIntentId);
  params.set("amount", String(toStripeAmount(input.amount, input.currency)));
  if (input.reason) params.set("reason", input.reason);
  for (const [k, v] of Object.entries(tagMetadata(config, input.metadata)))
    params.set(`metadata[${k}]`, v);
  const { ok, status, json } = await stripeCall(
    config,
    "POST",
    "/v1/refunds",
    params,
    input.idempotencyKey,
  );
  const refund = ok ? parseStripeRefund(json) : null;
  if (!refund) throw stripeError(status, json);
  return refund;
}

/** Every refund of a PaymentIntent, as Stripe has them now. */
export async function listStripeRefunds(
  config: StripeConfig,
  paymentIntentId: string,
): Promise<StripeRefund[]> {
  const out: StripeRefund[] = [];
  let startingAfter: string | null = null;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ payment_intent: paymentIntentId, limit: "100" });
    if (startingAfter) q.set("starting_after", startingAfter);
    const { ok, status, json } = await stripeCall(config, "GET", `/v1/refunds?${q.toString()}`);
    if (!ok) throw stripeError(status, json);
    const data: unknown[] = Array.isArray(json.data) ? json.data : [];
    for (const item of data) {
      const r = parseStripeRefund(item);
      if (r) out.push(r);
    }
    if (!json.has_more || data.length === 0) break;
    startingAfter = out[out.length - 1]?.id ?? null;
    if (!startingAfter) break;
  }
  return out;
}

export type StripeCheckoutSessionState = {
  /** `open`, `complete` or `expired`. */
  status: string | null;
  url: string | null;
  amountTotal: number | null;
  /** Lowercase ISO code. */
  currency: string | null;
  /** `paid`, `unpaid` or `no_payment_required`. */
  paymentStatus: string | null;
  /** The PaymentIntent's status: `processing` while a bank debit clears, `requires_payment_method` after it failed. */
  paymentIntentStatus: string | null;
  /** When an open session stops taking payment (Unix seconds). */
  expiresAt: number | null;
  /**
   * The session as the webhook's `checkout.session.completed` carries it (payment_intent as an id), so
   * a payment whose webhook never arrived can be recorded from it (src/server/payments/checkout-reconcile.ts).
   */
  session: Record<string, unknown>;
};

/** A Checkout Session's state, or null when Stripe has no such session. */
export async function getStripeCheckoutSession(
  config: StripeConfig,
  id: string,
): Promise<StripeCheckoutSessionState | null> {
  const resp = await gatewayFetch(
    "Stripe",
    stripeUrl(config, `/v1/checkout/sessions/${encodeURIComponent(id)}?expand[]=payment_intent`),
    {
      headers: { Authorization: `Bearer ${config.secretKey}` },
    },
  );
  if (resp.status === 404) return null;
  const json = resp.json as {
    status?: string;
    url?: string;
    amount_total?: number;
    currency?: string;
    payment_status?: string;
    expires_at?: number;
    payment_intent?: { id?: string; status?: string } | string | null;
    error?: { message?: string };
  };
  if (!resp.ok)
    throw new Error(
      json.error?.message ? `Stripe: ${json.error.message}` : `Stripe returned HTTP ${resp.status}`,
    );
  const intentId =
    typeof json.payment_intent === "object" && json.payment_intent
      ? (json.payment_intent.id ?? null)
      : (json.payment_intent ?? null);
  return {
    expiresAt: typeof json.expires_at === "number" ? json.expires_at : null,
    session: { ...(json as Record<string, unknown>), payment_intent: intentId },
    status: json.status ?? null,
    url: json.url ?? null,
    amountTotal: typeof json.amount_total === "number" ? json.amount_total : null,
    currency: json.currency?.toLowerCase() ?? null,
    paymentStatus: json.payment_status ?? null,
    paymentIntentStatus:
      typeof json.payment_intent === "object" && json.payment_intent
        ? (json.payment_intent.status ?? null)
        : null,
  };
}

/** Expires an open Checkout Session, so the customer can no longer pay it. */
export async function expireStripeCheckoutSession(config: StripeConfig, id: string): Promise<void> {
  const resp = await gatewayFetch(
    "Stripe",
    stripeUrl(config, `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`),
    {
      method: "POST",
      headers: { Authorization: `Bearer ${config.secretKey}` },
    },
  );
  if (!resp.ok) {
    const json = resp.json as { error?: { message?: string } };
    throw new Error(
      json.error?.message ? `Stripe: ${json.error.message}` : `Stripe returned HTTP ${resp.status}`,
    );
  }
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Verifies a `Stripe-Signature` header against the raw request body (WebCrypto HMAC-SHA256, so it
 * runs the same in Workers and in tests).
 */
export async function verifyStripeSignature(
  rawBody: string,
  header: string | null | undefined,
  secret: string,
  toleranceSeconds = 300,
): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim());
  const timestamp = Number(parts.find((p) => p.startsWith("t="))?.slice(2));
  const signatures = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!Number.isFinite(timestamp) || signatures.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`)),
  );
  return signatures.some((sig) => {
    const given = hexToBytes(sig);
    return given !== null && constantTimeEqual(given, expected);
  });
}
