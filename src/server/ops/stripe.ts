/**
 * POST /api/webhooks/stripe: the only place online payments are recorded.
 *
 * The route handler passes the raw body and the `Stripe-Signature` header; the signature is checked
 * here, inside the Durable Object, against the webhook secret (Worker secret or Settings → Payments).
 *
 * Events: checkout.session.completed / async_payment_succeeded (Checkout payments, and saving the
 * card or bank account for auto-bill clients), a declined Checkout payment (payment_intent.payment_failed,
 * checkout.session.async_payment_failed: the owners are told, #572), payment_intent.succeeded / payment_failed (auto-bill
 * charges of a saved card or bank account; a bank debit settles days later), payment_method.detached
 * (a card removed in Stripe), mandate.updated (a client revoked a bank debit mandate),
 * checkout.session.completed in setup mode / setup_intent.succeeded / setup_intent.setup_failed (a
 * card or bank account saved without a payment: src/server/payments/card-setup.ts), and charge.refunded /
 * refund.created / refund.updated / refund.failed (refunds, including ones made in the Stripe
 * dashboard: see src/server/payments/refunds.ts), and charge.updated (Stripe's fee on a payment, once
 * its balance transaction is ready: see src/server/payments/stripe-fees.ts).
 */
import {
  PORTAL_SAVED_KIND,
  recordPortalSavedFailure,
  recordPortalSavedPayment,
} from "../payments/portal-saved-multi";
import { trackAutomaticChanges } from "../audit/record-changes";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { checkoutLinks, clients, invoices, onlinePaymentOrders, payments } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { currencyMinor, formatCurrencyMinor, fromThousandths } from "../../shared/money";
import {
  recordGatewayInvoicePayment,
  keptCreditsOf,
  refundUnappliedPaymentCredit,
  tryRecordCardRounding,
} from "../payments/unapplied-payment";
import { stripeChargeStepMinor } from "../../shared/gateway-amounts";
import { isRecord, stringOrNull } from "../app-helpers";
import {
  autoBillStateOf,
  cancelScheduledRetries,
  cardLabel,
  detachReplacedMethod,
  forgetMandate,
  forgetPaymentMethod,
  getSavedCard,
  paymentTypeFor,
  recordAutoBillFailure,
  setAutoBillState,
  storeSavedCard,
} from "../payments/saved-cards";
import type { SavedCardRow } from "../payments/saved-cards";
import {
  applyStripeRefunds,
  applySharedChargeRefunds,
  isSharedCharge,
  sharedChargeOrders,
  stripeOrderForPaymentIntent,
} from "../payments/refunds";
import {
  recordVirtualTerminalFailure,
  recordVirtualTerminalPayment,
  VIRTUAL_TERMINAL_KIND,
} from "../payments/virtual-terminal";
import { recordFeeExpenses } from "../payments/fee-expenses";
import { stripeFeeFromCharge } from "../payments/stripe-fees";
import { CARD_SETUP_KIND, markSetupIntentFailed, settleSetupIntent } from "../payments/card-setup";
import { createTypedResource, inTransaction, withStoredAmounts } from "../repositories/resources";
import { recordStripeEventOnce } from "../services/auth-store";
import { getBusinessProfile } from "../settings-store";
import {
  fromStripeAmount,
  getSavedCardFromPaymentIntent,
  getStripePaymentIntentFull,
  isBankMethodType,
  savedMethodFromPaymentIntent,
  listStripeRefunds,
  parseStripeRefund,
  verifyStripeSignature,
  BUSINESS_METADATA_KEY,
} from "../stripe";
import type { SavedCardDetails, StripeConfig, StripeRefund } from "../stripe";
import {
  PORTAL_CHECKOUT_KIND,
  portalAllocations,
  recordPortalInvoicesPayment,
} from "./client-portal-pay";
import { businessTagOf, currencyNumber, getStripeConfig, sumMinor, taxFor } from "./public-shared";
import { refreshStripeAccountCurrencies } from "../payments/stripe-currencies";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import { logWebhook, webhookOutcome } from "./webhook-log";

/** On a client a checkout-link sale made: its details are what an unverified payer typed. */
export const CHECKOUT_LINK_CLIENT = "checkout_link_client";
/** Live clients, made by staff or imported, that share its email: for staff to merge or ignore. */
export const POSSIBLE_DUPLICATES = "possible_duplicates";

/** Largest webhook payload we accept. */
export const STRIPE_WEBHOOK_MAX_BYTES = 512 * 1024;

export const StripeWebhookInput = z.object({
  rawBody: z.string(),
  signature: z.string().max(4096).nullable(),
});

type CheckoutSession = Record<string, any>;

export const webhook = defineOp({
  access: "public",
  input: StripeWebhookInput,
  run: async (ctx, input) => {
    // One log line per event (type, id, verified, outcome), never its payload.
    let type = "";
    let id = "";
    try {
      const peek = JSON.parse(input.rawBody) as { type?: unknown; id?: unknown };
      type = String(peek?.type ?? "");
      id = String(peek?.id ?? "");
    } catch {
      // Reported below as rejected.
    }
    try {
      const result = await handleWebhook(ctx, input);
      logWebhook({ gateway: "stripe", type, id, verified: true, outcome: webhookOutcome(result) });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const unverified =
        err instanceof OpError && (err.status === 400 || err.status === 501 || err.status === 413);
      logWebhook({
        gateway: "stripe",
        type,
        id,
        verified: !unverified,
        outcome: unverified ? `rejected (${message})` : `error: ${message}`,
      });
      throw err;
    }
  },
});

async function handleWebhook(
  ctx: OpContext,
  { rawBody, signature }: z.infer<typeof StripeWebhookInput>,
) {
  const { db, sqlite, services } = ctx;
  const stripe = getStripeConfig(ctx);
  if (!stripe?.webhookSecret) throw new OpError(501, "Stripe webhooks are not configured");
  if (rawBody.length > STRIPE_WEBHOOK_MAX_BYTES) throw new OpError(413, "Payload too large");
  if (!(await verifyStripeSignature(rawBody, signature, stripe.webhookSecret)))
    throw new OpError(400, "Invalid signature");

  let event: { id?: string; type?: string; data?: { object?: CheckoutSession } };
  try {
    event = JSON.parse(rawBody);
  } catch {
    throw new OpError(400, "Invalid JSON");
  }
  const type = String(event.type ?? "");
  // Another business on this install that shares the Stripe account made this object: Stripe sends
  // every event to every endpoint, and it's theirs to record, never this one's (#826).
  const object = (event.data?.object ?? {}) as Record<string, any>;
  const owner = isRecord(object.metadata) ? object.metadata[BUSINESS_METADATA_KEY] : undefined;
  if (typeof owner === "string" && owner && owner !== businessTagOf(ctx)) {
    services.recordEvent("stripe.event_for_other_business", "stripe-webhook", {
      eventId: event.id ?? null,
      type,
    });
    return { ok: true as const, ignored: true, otherBusiness: true };
  }
  if (type === "account.updated") {
    // The account's country (and so the currencies it can charge) may have changed (#461).
    await refreshStripeAccountCurrencies(db, stripe);
    return { ok: true as const };
  }
  if (type === "payment_intent.succeeded" || type === "payment_intent.payment_failed")
    return paymentIntentEvent(ctx, stripe, type, String(event.id ?? ""), event.data?.object ?? {});
  if (type === "checkout.session.async_payment_failed") {
    // A bank debit paid at Checkout failed days later (#572).
    const session = event.data?.object ?? {};
    if (!isCheckoutKind(session.metadata?.freshbos_kind))
      return { ok: true as const, ignored: true };
    return checkoutDeclinedEvent(ctx, String(event.id ?? ""), null, session);
  }
  if (type === "setup_intent.succeeded" || type === "setup_intent.setup_failed")
    return setupIntentEvent(ctx, stripe, type, event.data?.object ?? {}, null);
  if (type === "checkout.session.completed" && event.data?.object?.mode === "setup") {
    // A client saved a card or bank account without paying (src/server/payments/card-setup.ts).
    const session = event.data.object;
    const intentId = stringOrNull(session.setup_intent);
    if (session.metadata?.freshbos_kind !== CARD_SETUP_KIND || !intentId)
      return { ok: true as const, ignored: true };
    return setupIntentEvent(
      ctx,
      stripe,
      type,
      { id: intentId, metadata: session.metadata },
      stringOrNull(session.id),
    );
  }
  if (type === "charge.updated") {
    // The charge's balance transaction (Stripe's fee) is ready: fill the fee of the payment it paid.
    const filled = await stripeFeeFromCharge(db, stripe, event.data?.object ?? {});
    if (filled) recordFeeExpenses(db, services.recordEvent);
    return { ok: true as const, ...(filled ? { feesFilled: filled } : { ignored: true }) };
  }
  if (REFUND_EVENTS.has(type)) return refundEvent(ctx, stripe, type, event.data?.object ?? {});
  if (type === "payment_method.detached") {
    const paymentMethodId = stringOrNull(event.data?.object?.id);
    if (paymentMethodId) forgetPaymentMethod(db, paymentMethodId);
    return { ok: true as const };
  }
  if (type === "mandate.updated") {
    // The client revoked the mandate (or their bank closed it): the account can't be debited again.
    const mandate = event.data?.object ?? {};
    const mandateId = stringOrNull(mandate.id);
    if (!mandateId || mandate.status !== "inactive") return { ok: true as const, ignored: true };
    const removed = forgetMandate(
      db,
      mandateId,
      typeof mandate.payment_method === "string" ? mandate.payment_method : null,
    );
    if (removed)
      services.recordEvent("clients.card_removed", "stripe-webhook", {
        clientSourceId: removed.clientSourceId,
        card: cardLabel(removed),
        reason: "mandate_inactive",
      });
    return { ok: true as const };
  }
  if (
    type !== "checkout.session.completed" &&
    type !== "checkout.session.async_payment_succeeded"
  ) {
    return { ok: true as const, ignored: true };
  }
  return recordCheckoutSession(ctx, stripe, event.data?.object ?? {}, {
    id: event.id ? String(event.id) : null,
    type,
  });
}

/** What recording a PaymentIntent's outcome needs: an op's context, or the alarm's. */
export type IntentRecorder = Pick<OpContext, "db" | "sqlite" | "services">;

/**
 * payment_intent.succeeded / payment_failed: from Stripe's webhook, or from the alarm reading a
 * saved-method charge whose answer was lost (../payments/saved-charge-reconcile.ts, #659).
 */
export async function paymentIntentEvent(
  ctx: IntentRecorder,
  stripe: StripeConfig,
  type: "payment_intent.succeeded" | "payment_intent.payment_failed",
  eventId: string,
  intent: Record<string, any>,
) {
  if (intent.metadata?.freshbos_kind === VIRTUAL_TERMINAL_KIND)
    return virtualTerminalEvent(ctx, stripe, type, intent);
  if (intent.metadata?.freshbos_kind === PORTAL_SAVED_KIND) {
    // Several invoices paid together with the saved method in the client portal (#604).
    const deps = { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent };
    const done =
      type === "payment_intent.succeeded"
        ? recordPortalSavedPayment(deps, intent, "stripe-webhook")
        : recordPortalSavedFailure(deps, intent, "stripe-webhook");
    return { ok: true as const, ...(done ? {} : { ignored: true }) };
  }
  if (type === "payment_intent.payment_failed" && isCheckoutKind(intent.metadata?.freshbos_kind))
    return checkoutDeclinedEvent(ctx, eventId, intent, null);
  return autoBillEvent(ctx, type, eventId, intent);
}

/**
 * A card or bank account saved without a payment: `checkout.session.completed` (setup mode) or
 * `setup_intent.succeeded` / `setup_failed`. The SetupIntent is read from Stripe with its payment
 * method; when Stripe can't be reached the webhook fails, so Stripe sends it again.
 */
async function setupIntentEvent(
  ctx: OpContext,
  stripe: StripeConfig,
  type: string,
  intent: Record<string, any>,
  sessionId: string | null,
) {
  const intentId = stringOrNull(intent.id);
  if (intent.metadata?.freshbos_kind !== CARD_SETUP_KIND || !intentId)
    return { ok: true as const, ignored: true };
  const deps = { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent };
  if (type === "setup_intent.setup_failed") {
    markSetupIntentFailed(ctx.db, intentId);
    ctx.services.recordEvent("clients.card_setup_failed", "stripe-webhook", {
      clientSourceId: stringOrNull(intent.metadata?.client_source_id),
      message: String(
        intent.last_setup_error?.message ?? "The payment method couldn't be set up",
      ).slice(0, 300),
    });
    return { ok: true as const };
  }
  let result: string;
  try {
    result = await settleSetupIntent(deps, stripe, intentId, {
      sessionId,
      actor: "stripe-webhook",
    });
  } catch (err) {
    throw new OpError(
      502,
      err instanceof Error ? err.message : "Couldn't read the setup from Stripe",
    );
  }
  if (result === "duplicate") return { ok: true as const, duplicate: true };
  if (result === "ignored") return { ok: true as const, ignored: true };
  return { ok: true as const, setup: result };
}

/**
 * Whether a Checkout Session with no business named in its metadata is this business's (#826): an
 * invoice it pays remembers the session, or (a session replaced by a newer one) the invoice exists in
 * the session's currency, the client is the one who paid, and the amount isn't more than is owed.
 * A checkout link must exist here, in the session's currency.
 */
function checkoutBelongsHere(
  db: OpContext["db"],
  session: CheckoutSession,
  currency: string,
  amountMinor: number,
): boolean {
  const meta = isRecord(session.metadata) ? session.metadata : {};
  const sessionId = String(session.id ?? "");
  const email = String(
    (isRecord(session.customer_details) ? session.customer_details.email : null) ??
      session.customer_email ??
      "",
  )
    .trim()
    .toLowerCase();
  const tipMinor = meta.tip_amount ? currencyMinor(String(meta.tip_amount), currency) : 0;
  const remembers = (inv: typeof invoices.$inferSelect) => {
    const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
    return isRecord(raw.stripe_checkout) && raw.stripe_checkout.id === sessionId;
  };
  const sameCurrency = (inv: typeof invoices.$inferSelect) =>
    (inv.currencyCode || getBusinessProfile(db).currency).toUpperCase() === currency;
  const clientEmail = (clientSourceId: string | null) => {
    if (!clientSourceId) return "";
    const c = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
    return String(c?.email ?? "")
      .trim()
      .toLowerCase();
  };
  const load = (id: unknown) =>
    db
      .select()
      .from(invoices)
      .where(eq(invoices.sourceId, String(id ?? "")))
      .get();
  const kind = meta.freshbos_kind;
  if (kind === "invoice") {
    const inv = load(meta.invoice_source_id);
    if (!inv) return false;
    if (remembers(inv)) return true;
    const owed = currencyMinor(inv.outstanding ?? inv.amount ?? 0, currency);
    return (
      sameCurrency(inv) &&
      amountMinor - tipMinor <= owed + 10 &&
      Boolean(email) &&
      email === clientEmail(inv.clientSourceId)
    );
  }
  if (kind === PORTAL_CHECKOUT_KIND) {
    const allocations = portalAllocations(meta, currency);
    if (!allocations?.length) return false;
    return allocations.every((a) => {
      const inv = load(a.invoiceSourceId);
      return (
        Boolean(inv) &&
        inv!.clientSourceId === meta.client_source_id &&
        sameCurrency(inv!) &&
        (remembers(inv!) || a.amountMinor <= currencyMinor(inv!.outstanding ?? 0, currency))
      );
    });
  }
  if (kind === "checkout_link") {
    const link = db
      .select()
      .from(checkoutLinks)
      .where(eq(checkoutLinks.sourceId, String(meta.checkout_link_source_id ?? "")))
      .get();
    return Boolean(link);
  }
  return false;
}

/** What recording a Checkout payment needs: the database and the event log. */
export type CheckoutRecorder = Pick<OpContext, "db" | "sqlite"> & {
  services: Pick<OpContext["services"], "recordEvent">;
};

/**
 * Records a paid Checkout Session: an invoice payment, a checkout link sale, or a portal payment of
 * several invoices. Called by the verified webhook, and with the session fetched from Stripe when the
 * webhook never came (src/server/payments/checkout-reconcile.ts). The `session:<id>` marker makes it
 * once-only whichever path gets there first.
 */
export async function recordCheckoutSession(
  ctx: CheckoutRecorder,
  stripe: StripeConfig,
  session: CheckoutSession,
  event: { id: string | null; type: string },
) {
  const { db, sqlite, services } = ctx;
  const type = event.type;
  if (session.payment_status !== "paid") return { ok: true as const, ignored: true };
  const sessionId = String(session.id ?? "");
  if (!sessionId) throw new OpError(400, "Missing session id");
  const eventKey = `session:${sessionId}`;

  const profile = getBusinessProfile(db);
  const meta = isRecord(session.metadata) ? session.metadata : {};
  const currency = String(session.currency ?? "").toUpperCase() || profile.currency;
  const amountMinor = currencyMinor(
    fromStripeAmount(Number(session.amount_total ?? 0), currency),
    currency,
  );
  const amount = currencyNumber(amountMinor, currency);
  const amountText = formatCurrencyMinor(amountMinor, currency);
  const chargeRef = String(session.payment_intent ?? sessionId);
  const today = todayISO(profile.timezone);

  const recordOrder = (
    paymentSourceId: string,
    invoiceSourceId: string,
    clientSourceId: string | null,
  ) => {
    db.insert(onlinePaymentOrders)
      .values({
        sourceId: `stripe-${sessionId}`,
        paymentSourceId,
        invoiceSourceId,
        clientSourceId,
        gateway: "Stripe",
        chargeId: chargeRef,
        transactionDate: today,
        status: "paid",
        amount: amountText,
        feeAmount: null,
        netAmount: null,
        currencyCode: currency,
        rawJson: {
          checkout_session_id: sessionId,
          payment_intent: session.payment_intent ?? null,
          event_id: event.id ?? null,
        },
      })
      .onConflictDoNothing()
      .run();
  };

  const kind = meta.freshbos_kind;
  if (kind !== "invoice" && kind !== "checkout_link" && kind !== PORTAL_CHECKOUT_KIND)
    return { ok: true as const, ignored: true };
  // A session made before sessions named their business (#826), or by another install sharing
  // the Stripe account: recorded only when it's provably this business's, never on a record of the
  // same id that doesn't match.
  if (!meta[BUSINESS_METADATA_KEY] && !checkoutBelongsHere(db, session, currency, amountMinor)) {
    services.recordEvent("stripe.checkout_not_ours", "stripe-webhook", {
      checkoutSessionId: sessionId,
      kind: String(kind),
      eventId: event.id,
    });
    console.warn(
      `[Freshbos] Ignored Checkout Session ${sessionId}: it doesn't match this business.`,
    );
    return { ok: true as const, ignored: true, notOurs: true };
  }
  // Read before the transaction (it awaits Stripe); a failed lookup never fails the payment.
  const savedCard =
    (kind === "invoice" || kind === PORTAL_CHECKOUT_KIND) && meta.save_card === "1"
      ? await cardSavedBySession(ctx, stripe, session)
      : null;

  // A card saved with the payment replaces the client's saved one, which is then detached in Stripe.
  let replaced: { clientSourceId: string; card: SavedCardRow } | null = null;
  const onReplaced = (clientSourceId: string, card: SavedCardRow) => {
    replaced = { clientSourceId, card };
  };
  const detachReplaced = async () => {
    const r = replaced as { clientSourceId: string; card: SavedCardRow } | null;
    if (r)
      await detachReplacedMethod(
        stripe,
        services.recordEvent,
        "stripe-webhook",
        r.clientSourceId,
        r.card,
      );
  };

  if (kind === PORTAL_CHECKOUT_KIND) {
    // Several invoices paid together in the client portal: one payment per invoice, all or none.
    const result = inTransaction(db, () => {
      if (!recordStripeEventOnce(sqlite, eventKey, type))
        return { ok: true as const, duplicate: true };
      return recordPortalInvoicesPayment(ctx, {
        session,
        eventId: event.id,
        currency,
        amountMinor,
        savedCard,
        onReplaced,
      });
    });
    await detachReplaced();
    return result;
  }

  // The marker and everything recorded for the payment commit together: when any step fails nothing is
  // kept, so Stripe's retry records the payment once instead of finding a payment without its marker.
  const result = inTransaction(db, () => {
    if (!recordStripeEventOnce(sqlite, eventKey, type))
      return { ok: true as const, duplicate: true };
    if (kind === "invoice") {
      const inv = db
        .select()
        .from(invoices)
        .where(eq(invoices.sourceId, String(meta.invoice_source_id ?? "")))
        .get();
      if (!inv) throw new OpError(404, "Invoice not found");
      const audit = trackAutomaticChanges(db);
      audit.watch("invoices", inv.sourceId);
      // A tip (Settings → Payment Options) isn't part of the invoice: it's recorded as Other Income
      // in the Tips category, and the rest pays the invoice. Booked as it arrived (a KWD 0.004 tip
      // too, #523). When the invoice can't take the payment, the tip is the client's credit with it
      // (#896).
      const recorded = recordGatewayInvoicePayment(db, services.recordEvent, "stripe-webhook", {
        inv,
        amountMinor,
        tip: {
          minor: currencyMinor(meta.tip_amount as string | undefined, currency),
          onCreated: (id) => audit.created("otherIncomes", id),
        },
        currency,
        date: today,
        type: "Credit Card",
        gateway: "Stripe",
        transactionId: chargeRef,
        note: `Paid online (Stripe ${chargeRef})`,
      });
      // A share-link payment saves a card only for a client without one (startInvoiceCheckout): one
      // the holder put on file while this Checkout was open is kept.
      if (savedCard && inv.clientSourceId && !getSavedCard(db, inv.clientSourceId)) {
        const previous = storeSavedCard(db, inv.clientSourceId, savedCard);
        if (previous) onReplaced(inv.clientSourceId, previous);
        services.recordEvent("clients.card_saved", "stripe-webhook", {
          clientSourceId: inv.clientSourceId,
          card: cardLabel(savedCard),
          ...(previous ? { replaced: cardLabel(previous) } : {}),
        });
      }
      // The invoice was deleted (or can't take it): the money is the client's credit, the owner is
      // told, and Stripe gets its 200.
      if (recorded.kind === "credit") {
        audit.record(services.recordEvent, "Stripe", "stripe-webhook");
        return { ok: true as const, recordedAsCredit: true };
      }
      const payment = recorded.payment;
      audit.created("payments", payment.sourceId);
      if (recorded.rounding) audit.created("otherIncomes", recorded.rounding.sourceId);
      recordOrder(String(payment.sourceId), inv.sourceId, inv.clientSourceId);
      audit.record(services.recordEvent, "Stripe", "stripe-webhook");
      services.recordEvent("invoice.paid", "stripe-webhook", {
        invoiceSourceId: inv.sourceId,
        invoiceNumber: inv.invoiceNumber,
        organization: inv.organization,
        paymentSourceId: String(payment.sourceId),
        amount: amountText,
        currencyCode: currency,
      });
    } else {
      const link = db
        .select()
        .from(checkoutLinks)
        .where(eq(checkoutLinks.sourceId, String(meta.checkout_link_source_id ?? "")))
        .get();
      if (!link) throw new OpError(404, "Checkout link not found");
      const customer = isRecord(session.customer_details) ? session.customer_details : {};
      const email = stringOrNull(customer.email ?? session.customer_email)?.toLowerCase() ?? null;
      const fullName = stringOrNull(customer.name) ?? "";
      const [firstName, ...rest] = fullName.split(/\s+/).filter(Boolean);
      const address = isRecord(customer.address) ? customer.address : {};

      // Stripe doesn't verify the email the payer typed, so a sale is never filed on a client staff
      // made or imported because of it: that would put a sent invoice and payment on their account.
      // It goes on a client an earlier checkout-link sale made for that email (itself unverified), or
      // a new one, and live clients with the same email are flagged on it as possible duplicates for
      // staff to merge (Clients → Merge). Deleted clients are never matched.
      const sameEmail = email
        ? db
            .select()
            .from(clients)
            .all()
            .filter(
              (cl) =>
                (cl.email || "").trim().toLowerCase() === email &&
                cl.visibilityState !== 1 &&
                !(isRecord(cl.rawJson) && cl.rawJson.merged_into),
            )
        : [];
      const fromCheckoutLink = (cl: (typeof sameEmail)[number]) =>
        isRecord(cl.rawJson) && cl.rawJson[CHECKOUT_LINK_CLIENT] === true;
      let clientRow = sameEmail.find(fromCheckoutLink);
      if (!clientRow) {
        const created = createTypedResource(db, "clients", {
          organization: fullName || email || "",
          firstName: firstName ?? "",
          lastName: rest.join(" "),
          email: email ?? "",
          pStreet: stringOrNull(address.line1) ?? "",
          pCity: stringOrNull(address.city) ?? "",
          pProvince: stringOrNull(address.state) ?? "",
          pCode: stringOrNull(address.postal_code) ?? "",
          pCountry: stringOrNull(address.country) ?? "",
          currencyCode: currency,
        }) as Record<string, unknown>;
        clientRow = db
          .select()
          .from(clients)
          .where(eq(clients.sourceId, String(created.sourceId)))
          .get();
      }
      const possibleDuplicates = sameEmail
        .filter((cl) => !fromCheckoutLink(cl) && cl.sourceId !== clientRow?.sourceId)
        .map((cl) => cl.sourceId);
      if (clientRow) {
        const raw = isRecord(clientRow.rawJson) ? clientRow.rawJson : {};
        const known = Array.isArray(raw[POSSIBLE_DUPLICATES])
          ? (raw[POSSIBLE_DUPLICATES] as unknown[]).map(String)
          : [];
        const rawJson = {
          ...raw,
          [CHECKOUT_LINK_CLIENT]: true,
          ...(possibleDuplicates.length > 0 || known.length > 0
            ? { [POSSIBLE_DUPLICATES]: [...new Set([...known, ...possibleDuplicates])] }
            : {}),
        };
        db.update(clients).set({ rawJson }).where(eq(clients.sourceId, clientRow.sourceId)).run();
        clientRow = { ...clientRow, rawJson };
      }
      const clientSourceId = clientRow?.sourceId ?? null;
      const baseAmount =
        currencyMinor(meta.base_amount as string | undefined, currency) > 0
          ? currencyNumber(currencyMinor(meta.base_amount as string, currency), currency)
          : amount;
      const tipAmount = Math.max(
        0,
        currencyNumber(currencyMinor(meta.tip_amount as string | undefined, currency), currency),
      );
      const tax = taxFor(ctx, link.taxSourceId);
      const lines: Array<Record<string, unknown>> = [
        {
          name: link.name || "Payment",
          description: link.description || "",
          qty: 1,
          unitCost: baseAmount,
          taxName1: tax.name,
          taxRate1: tax.rate,
        },
      ];
      if (tipAmount > 0) lines.push({ name: "Tip", description: "", qty: 1, unitCost: tipAmount });
      const invoice = withStoredAmounts(() =>
        createTypedResource(db, "invoices", {
          clientSourceId,
          organization: clientRow?.organization || fullName,
          firstName: clientRow?.firstName || firstName || "",
          lastName: clientRow?.lastName || rest.join(" "),
          createDate: today,
          dueDate: today,
          currencyCode: currency,
          status: "sent",
          description: link.name || "Online payment",
          lines,
        }),
      ) as Record<string, unknown>;
      const invoiceSourceId = String(invoice.sourceId);
      const audit = trackAutomaticChanges(db);
      audit.created("invoices", invoiceSourceId);
      // Stripe charges KWD in 0.010s: a 11.083 total is charged 11.090. The invoice is paid its total
      // and the fils above it are Card Rounding income, not a credit (#523).
      const invoiceMinor = currencyMinor(invoice.amount as string | undefined, currency);
      const roundingMinor =
        invoiceMinor > 0 &&
        amountMinor > invoiceMinor &&
        amountMinor - invoiceMinor < stripeChargeStepMinor(currency)
          ? amountMinor - invoiceMinor
          : 0;
      let bookedRoundingMinor = 0;
      if (roundingMinor > 0) {
        // If the rounding can't be booked, the payment is still recorded in full (the client's credit).
        const rounding = tryRecordCardRounding(db, services.recordEvent, "stripe-webhook", {
          inv: {
            sourceId: invoiceSourceId,
            invoiceNumber: stringOrNull(invoice.invoiceNumber),
            organization: clientRow?.organization || fullName,
            firstName: null,
            lastName: null,
          },
          amountMinor: roundingMinor,
          currency,
          date: today,
          transactionId: chargeRef,
        });
        if (rounding) {
          bookedRoundingMinor = roundingMinor;
          audit.created("otherIncomes", rounding.sourceId);
        }
      }
      const payment = createTypedResource(db, "payments", {
        invoiceSourceId,
        clientSourceId,
        amount: bookedRoundingMinor > 0 ? currencyNumber(invoiceMinor, currency) : amount,
        currencyCode: currency,
        date: today,
        type: "Credit Card",
        gateway: "Stripe",
        transactionId: chargeRef,
        note: `Paid online via checkout link (Stripe ${chargeRef})`,
      }) as Record<string, unknown>;
      // Marked as a checkout link payment, for Payments Collected's Payment For filter (#969).
      const paymentRaw = db
        .select({ rawJson: payments.rawJson })
        .from(payments)
        .where(eq(payments.sourceId, String(payment.sourceId)))
        .get();
      db.update(payments)
        .set({
          rawJson: {
            ...(isRecord(paymentRaw?.rawJson) ? paymentRaw.rawJson : {}),
            checkout_link_source_id: link.sourceId,
          },
        })
        .where(eq(payments.sourceId, String(payment.sourceId)))
        .run();
      audit.created("payments", payment.sourceId);
      recordOrder(String(payment.sourceId), invoiceSourceId, clientSourceId);
      audit.record(services.recordEvent, "Stripe", "stripe-webhook");
      const nextCount = (link.paymentsCount ?? 0) + 1;
      const nextCollected = formatCurrencyMinor(
        sumMinor([link.totalCollected, amountText], currency),
        currency,
      );
      const linkRaw = isRecord(link.rawJson) ? link.rawJson : {};
      db.update(checkoutLinks)
        .set({
          paymentsCount: nextCount,
          totalCollected: nextCollected,
          rawJson: { ...linkRaw, payments_count: nextCount, total_collected: nextCollected },
        })
        .where(eq(checkoutLinks.sourceId, link.sourceId))
        .run();
      services.recordEvent("checkout_link.paid", "stripe-webhook", {
        checkoutLinkSourceId: link.sourceId,
        invoiceSourceId,
        paymentSourceId: String(payment.sourceId),
        amount: amountText,
        currencyCode: currency,
        customerName: clientRow?.organization || fullName,
        ...(possibleDuplicates.length > 0 ? { possibleDuplicateOf: possibleDuplicates } : {}),
      });
    }
    return { ok: true as const };
  });
  await detachReplaced();
  return result;
}

/** The card a Checkout payment saved for auto-bill. A failed lookup never fails the payment. */
async function cardSavedBySession(
  ctx: CheckoutRecorder,
  stripe: StripeConfig,
  session: CheckoutSession,
): Promise<SavedCardDetails | null> {
  const paymentIntentId = stringOrNull(session.payment_intent);
  if (!paymentIntentId || !stringOrNull(session.customer)) return null;
  try {
    return await getSavedCardFromPaymentIntent(stripe, paymentIntentId);
  } catch (err) {
    ctx.services.recordEvent("stripe.card_not_saved", "stripe-webhook", {
      invoiceSourceId: stringOrNull(session.metadata?.invoice_source_id),
      message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    });
    return null;
  }
}

/**
 * A card staff charged with Charge card (the virtual terminal). A typed card's failures are shown to
 * them in the browser, so only a success is recorded; the card is saved when they ticked "Save card".
 * A saved bank account debited from Charge card can fail days later: that clears its pending state.
 */
async function virtualTerminalEvent(
  ctx: IntentRecorder,
  stripe: StripeConfig,
  type: string,
  intent: Record<string, any>,
) {
  if (type === "payment_intent.payment_failed") {
    const updated = recordVirtualTerminalFailure(
      { db: ctx.db, recordEvent: ctx.services.recordEvent },
      intent,
      "stripe-webhook",
    );
    return { ok: true as const, ...(updated ? {} : { ignored: true }) };
  }
  if (type !== "payment_intent.succeeded") return { ok: true as const, ignored: true };
  let full: Record<string, any> = intent;
  if (intent.metadata?.save_card === "1") {
    try {
      full = (await getStripePaymentIntentFull(stripe, String(intent.id ?? ""))) ?? intent;
    } catch {
      // The payment still counts; the card just isn't saved.
      full = intent;
    }
  }
  const recorded = await recordVirtualTerminalPayment(
    { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent, stripe },
    { ...intent, ...full, metadata: intent.metadata, status: intent.status },
    savedMethodFromPaymentIntent(full),
    "stripe-webhook",
  );
  return { ok: true as const, ...(recorded ? {} : { duplicate: true }) };
}

/** A Checkout session for invoices: one invoice, or several from the client portal. */
function isCheckoutKind(kind: unknown): boolean {
  return kind === "invoice" || kind === PORTAL_CHECKOUT_KIND;
}

/** The invoices a Checkout session's metadata pays: `invoice_source_id`, or the portal's `inv_N`. */
function checkoutInvoiceIds(meta: Record<string, unknown>): string[] {
  if (meta.freshbos_kind === "invoice") {
    const id = stringOrNull(meta.invoice_source_id);
    return id ? [id] : [];
  }
  const out: string[] = [];
  for (let i = 0; i < 50; i++) {
    const v = stringOrNull(meta[`inv_${i}`]);
    if (!v) break;
    const id = v.slice(v.indexOf(":") + 1);
    if (id) out.push(id);
  }
  return out;
}

/**
 * A client's online payment at Stripe Checkout was declined (#572): a card declined on the
 * Checkout page (`payment_intent.payment_failed`, one per attempt), or a bank debit that failed
 * later (`checkout.session.async_payment_failed`). Records `invoice.online_payment_declined`, which
 * tells the owners (FreshBooks: "[Client] has attempted to process a payment of [amount] on invoice
 * [number]. This payment was declined."). Once per Stripe event.
 */
function checkoutDeclinedEvent(
  ctx: IntentRecorder,
  eventId: string,
  intent: Record<string, any> | null,
  session: Record<string, any> | null,
) {
  const { db, sqlite, services } = ctx;
  const source = (intent ?? session)!;
  const meta = isRecord(source.metadata) ? source.metadata : {};
  // A bank debit's failure is told by checkout.session.async_payment_failed; its PaymentIntent
  // event would say it twice.
  const methodType =
    stringOrNull(intent?.last_payment_error?.payment_method?.type) ??
    stringOrNull(intent?.payment_method_types?.[0]);
  if (intent && isBankMethodType(methodType)) return { ok: true as const, ignored: true };
  if (!eventId) throw new OpError(400, "Missing event id");
  const ids = checkoutInvoiceIds(meta);
  const inv = ids.length
    ? db.select().from(invoices).where(eq(invoices.sourceId, ids[0])).get()
    : undefined;
  // The invoice was deleted since: acknowledge, or Stripe retries for days.
  if (!inv) return { ok: true as const, ignored: true };
  const currency = String(source.currency ?? "").toUpperCase() || inv.currencyCode || "USD";
  const amountMinor = currencyMinor(
    fromStripeAmount(Number(intent ? intent.amount : session!.amount_total) || 0, currency),
    currency,
  );
  const message = intent
    ? String(intent.last_payment_error?.message ?? "The card was declined.").slice(0, 300)
    : "The bank payment failed.";
  return inTransaction(db, () => {
    if (!recordStripeEventOnce(sqlite, `declined:${eventId}`, "online_payment_declined"))
      return { ok: true as const, duplicate: true };
    services.recordEvent("invoice.online_payment_declined", "stripe-webhook", {
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      ...(ids.length > 1 ? { invoiceCount: ids.length } : {}),
      clientSourceId: inv.clientSourceId,
      organization: inv.organization,
      amount: formatCurrencyMinor(amountMinor, currency),
      currencyCode: currency,
      message,
      stripeEventId: eventId,
      paymentIntentId: stringOrNull(intent?.id ?? session?.payment_intent),
      code:
        stringOrNull(intent?.last_payment_error?.decline_code) ??
        stringOrNull(intent?.last_payment_error?.code),
    });
    return { ok: true as const, declined: true };
  });
}

/** payment_intent.succeeded / payment_failed for a saved card charged by auto-bill. */
function autoBillEvent(
  ctx: IntentRecorder,
  type: string,
  eventId: string,
  intent: Record<string, any>,
) {
  const { db, sqlite, services } = ctx;
  const meta = isRecord(intent.metadata) ? intent.metadata : {};
  // Checkout payments also send payment_intent events; those are recorded from the session.
  if (meta.freshbos_kind !== "autobill") return { ok: true as const, ignored: true };
  const paymentIntentId = String(intent.id ?? "");
  if (!paymentIntentId) throw new OpError(400, "Missing payment intent id");
  const inv = db
    .select()
    .from(invoices)
    .where(eq(invoices.sourceId, String(meta.invoice_source_id ?? "")))
    .get();
  // The invoice was deleted after the charge started: acknowledge, or Stripe retries for days.
  if (!inv) return { ok: true as const, ignored: true };

  const attempt = Math.max(1, Number(meta.autobill_attempt) || 1);
  const methodType = stringOrNull(meta.payment_method_type) ?? "card";
  const method = isBankMethodType(methodType) ? ("bank" as const) : ("card" as const);

  if (type === "payment_intent.payment_failed") {
    const eventKey = `pi_failed:${paymentIntentId}`;
    if (sqlite.prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?").get(eventKey))
      return { ok: true as const, duplicate: true };
    const prev = autoBillStateOf(inv);
    const message = String(intent.last_payment_error?.message ?? "The payment failed").slice(
      0,
      300,
    );
    // Already reported when Stripe declined the charge outright; an earlier attempt's failure
    // arriving late says nothing new; a paid invoice stays paid.
    const alreadyReported =
      (prev?.status === "failed" || prev?.status === "retrying") &&
      prev.paymentIntentId === paymentIntentId;
    const stale = (prev?.attempt ?? 1) > attempt || prev?.status === "paid";
    if (!alreadyReported && !stale) {
      // A bank debit can fail days after it was made (insufficient funds, closed account): the same
      // retry rule as a declined card.
      inTransaction(db, () => {
        recordAutoBillFailure(db, inv.sourceId, {
          attempt,
          paymentIntentId,
          code:
            stringOrNull(intent.last_payment_error?.decline_code) ??
            stringOrNull(intent.last_payment_error?.code),
          message,
          card: prev?.card ?? null,
          method,
          recordEvent: services.recordEvent,
        });
        recordStripeEventOnce(sqlite, eventKey, type);
      });
      return { ok: true as const };
    }
    recordStripeEventOnce(sqlite, eventKey, type);
    return { ok: true as const };
  }

  const eventKey = `pi:${paymentIntentId}`;
  // The marker and the payment commit together, like Checkout payments: a failed step keeps neither.
  return inTransaction(db, () => {
    if (!recordStripeEventOnce(sqlite, eventKey, type))
      return { ok: true as const, duplicate: true };
    const profile = getBusinessProfile(db);
    const currency = String(intent.currency ?? "").toUpperCase() || profile.currency;
    const amountMinor = currencyMinor(
      fromStripeAmount(Number(intent.amount_received ?? intent.amount ?? 0), currency),
      currency,
    );
    const amountText = formatCurrencyMinor(amountMinor, currency);
    const today = todayISO(profile.timezone);
    const audit = trackAutomaticChanges(db);
    audit.watch("invoices", inv.sourceId);
    const recorded = recordGatewayInvoicePayment(db, services.recordEvent, "stripe-webhook", {
      inv,
      amountMinor,
      currency,
      date: today,
      type: paymentTypeFor(methodType),
      gateway: "Stripe",
      transactionId: paymentIntentId,
      note:
        method === "bank"
          ? `Saved bank account debited automatically (Stripe ${paymentIntentId})`
          : `Saved card charged automatically (Stripe ${paymentIntentId})`,
    });
    if (recorded.kind === "credit") {
      // The invoice was deleted while AutoPay charged it: the money is the client's credit.
      cancelScheduledRetries(db, inv.sourceId);
      return { ok: true as const, recordedAsCredit: true };
    }
    const payment = recorded.payment;
    db.insert(onlinePaymentOrders)
      .values({
        sourceId: `stripe-${paymentIntentId}`,
        paymentSourceId: String(payment.sourceId),
        invoiceSourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
        gateway: "Stripe",
        chargeId: paymentIntentId,
        transactionDate: today,
        status: "paid",
        amount: amountText,
        feeAmount: null,
        netAmount: null,
        currencyCode: currency,
        rawJson: { payment_intent: paymentIntentId, event_id: eventId || null, autobill: true },
      })
      .onConflictDoNothing()
      .run();
    setAutoBillState(db, inv.sourceId, { status: "paid", paymentIntentId });
    cancelScheduledRetries(db, inv.sourceId);
    audit.created("payments", payment.sourceId);
    if (recorded.rounding) audit.created("otherIncomes", recorded.rounding.sourceId);
    audit.record(services.recordEvent, "Stripe", "stripe-webhook");
    services.recordEvent("invoice.paid", "stripe-webhook", {
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      paymentSourceId: String(payment.sourceId),
      amount: amountText,
      currencyCode: currency,
      autoBill: true,
      autoBillMethod: method,
    });
    return { ok: true as const };
  });
}

const REFUND_EVENTS = new Set([
  "charge.refunded",
  "charge.refund.updated",
  "refund.created",
  "refund.updated",
  "refund.failed",
]);

/**
 * A refund made or changed in Stripe (from Freshbos or the Stripe dashboard). The payment's refunds
 * are re-read from Stripe and reconciled by refund id, so a repeated or out-of-order event, or the
 * webhook for a refund Freshbos already recorded, never takes the amount off twice.
 */
async function refundEvent(
  ctx: OpContext,
  stripe: StripeConfig,
  type: string,
  object: Record<string, any>,
) {
  const { db, services } = ctx;
  let fromEvent: StripeRefund[];
  let paymentIntentId: string | null;
  if (type === "charge.refunded") {
    paymentIntentId = stringOrNull(object.payment_intent);
    const list: unknown[] = Array.isArray(object.refunds?.data) ? object.refunds.data : [];
    fromEvent = list.map(parseStripeRefund).filter((r): r is StripeRefund => r !== null);
  } else {
    const refund = parseStripeRefund(object);
    paymentIntentId = refund?.paymentIntentId ?? null;
    fromEvent = refund ? [refund] : [];
  }
  if (!paymentIntentId) return { ok: true as const, ignored: true };
  // Only payments Freshbos recorded; other charges on the Stripe account aren't ours.
  const order = stripeOrderForPaymentIntent(db, paymentIntentId);
  const payment = order?.paymentSourceId
    ? db.select().from(payments).where(eq(payments.sourceId, order.paymentSourceId)).get()
    : undefined;
  if (!order || !payment) {
    // None of the invoices took their part of one charge: a credit for each (#909).
    if (keptCreditsOf(db, "Stripe", paymentIntentId).length > 1)
      return sharedChargeRefundEvent(ctx, stripe, type, paymentIntentId, null);
    return refundKeptCredit(ctx, stripe, paymentIntentId, fromEvent);
  }
  if (isSharedCharge(order))
    return sharedChargeRefundEvent(ctx, stripe, type, paymentIntentId, payment);

  let incoming = fromEvent;
  let authoritative = false;
  try {
    incoming = await listStripeRefunds(stripe, paymentIntentId);
    authoritative = true;
  } catch (err) {
    // Without the list, the event's own refund is enough; a charge.refunded event since API
    // version 2022-11-15 carries none, so let Stripe retry it.
    if (fromEvent.length === 0)
      throw new OpError(502, err instanceof Error ? err.message : "Couldn't read the refunds");
  }
  try {
    const { newlyRefunded } = applyStripeRefunds(db, services.recordEvent, {
      payment,
      order,
      incoming,
      authoritative,
      source: "stripe",
      actor: "stripe-webhook",
    });
    return { ok: true as const, refunded: newlyRefunded.length };
  } catch (err) {
    // The invoice can't take the change (its overpayment credit was used). Acknowledge, so Stripe
    // stops retrying, and tell the owner; the payment's next refund sync records it.
    const inv = payment.invoiceSourceId
      ? db.select().from(invoices).where(eq(invoices.sourceId, payment.invoiceSourceId)).get()
      : undefined;
    services.recordEvent("payments.refund_not_applied", "stripe-webhook", {
      paymentSourceId: payment.sourceId,
      invoiceSourceId: payment.invoiceSourceId,
      invoiceNumber: inv?.invoiceNumber ?? null,
      organization: inv?.organization ?? null,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });
    return { ok: true as const, ignored: true };
  }
}

/**
 * A refund of a charge Freshbos kept as the client's credit (its invoice was deleted or couldn't take
 * it, #896): it comes off that credit. Other charges on the Stripe account aren't ours: ignored.
 */
async function refundKeptCredit(
  ctx: OpContext,
  stripe: StripeConfig,
  paymentIntentId: string,
  fromEvent: StripeRefund[],
) {
  const { db, services } = ctx;
  const apply = (incoming: StripeRefund[], authoritative: boolean) =>
    inTransaction(db, () =>
      refundUnappliedPaymentCredit(db, services.recordEvent, "stripe-webhook", {
        gateway: "Stripe",
        transactionId: paymentIntentId,
        incoming,
        authoritative,
        timeZone: getBusinessProfile(db).timezone,
      }),
    );
  // Nothing is asked of Stripe for a charge that isn't a kept credit.
  if (!apply([], false)) return { ok: true as const, ignored: true };
  let incoming = fromEvent;
  let authoritative = false;
  try {
    incoming = await listStripeRefunds(stripe, paymentIntentId);
    authoritative = true;
  } catch (err) {
    if (fromEvent.length === 0)
      throw new OpError(502, err instanceof Error ? err.message : "Couldn't read the refunds");
  }
  const result = apply(incoming, authoritative);
  return { ok: true as const, refunded: result?.refunded ?? 0 };
}

/**
 * A refund of a charge that paid several invoices (#698): Stripe's full list of the charge's refunds
 * is shared out across the credits it was partly kept as (#909) and the invoices' payments
 * (src/server/payments/refunds.ts). Needs the list, so a refund isn't placed twice: when Stripe can't
 * be read the webhook is retried.
 */
async function sharedChargeRefundEvent(
  ctx: OpContext,
  stripe: StripeConfig,
  type: string,
  paymentIntentId: string,
  /** One of the charge's payments, to tell the owner about; null when it was all kept as credit. */
  payment: typeof payments.$inferSelect | null,
) {
  const { db, services } = ctx;
  let incoming: StripeRefund[];
  try {
    incoming = await listStripeRefunds(stripe, paymentIntentId);
  } catch (err) {
    throw new OpError(502, err instanceof Error ? err.message : "Couldn't read the refunds");
  }
  try {
    const { newlyRefunded, creditsRefunded, unplacedMinor } = applySharedChargeRefunds(
      db,
      services.recordEvent,
      {
        paymentIntentId,
        orders: sharedChargeOrders(db, paymentIntentId),
        incoming,
        authoritative: true,
        source: "stripe",
        actor: "stripe-webhook",
      },
    );
    // Told once per refund (charge.refunded; the refund.* events for it say nothing new).
    if (unplacedMinor > 0 && type === "charge.refunded")
      services.recordEvent("payments.refund_not_applied", "stripe-webhook", {
        paymentSourceId: payment?.sourceId ?? null,
        invoiceSourceId: payment?.invoiceSourceId ?? null,
        message: `A refund made in Stripe is ${fromThousandths(unplacedMinor)} ${String(payment?.currencyCode ?? incoming[0]?.currency ?? "").toUpperCase()} more than is left of the invoices' payments it covered. Check the client's credit.`,
      });
    return { ok: true as const, refunded: newlyRefunded.length + creditsRefunded };
  } catch (err) {
    services.recordEvent("payments.refund_not_applied", "stripe-webhook", {
      paymentSourceId: payment?.sourceId ?? null,
      invoiceSourceId: payment?.invoiceSourceId ?? null,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });
    return { ok: true as const, ignored: true };
  }
}
