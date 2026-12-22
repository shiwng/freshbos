/**
 * PayPal, the second payment gateway (FreshBooks: "Accept online payments with PayPal",
 * https://support.freshbooks.com/hc/en-us/articles/360049689732). When PayPal is switched on in
 * Settings → Payments (client ID, secret and webhook ID), clients choose between paying by card or
 * bank through Stripe and paying with PayPal on the invoice's page.
 *
 * - POST /api/public/invoices/:token/paypal creates a PayPal order (Orders v2) for the amount the
 *   client chose (balance, deposit, installment or a partial amount, plus a tip), the same rules as
 *   Stripe Checkout, and returns PayPal's approval page.
 * - The client approves at PayPal and comes back; the portal calls
 *   POST /api/public/invoices/:token/paypal-capture, which captures the order. PayPal's verified
 *   webhook (CHECKOUT.ORDER.APPROVED) does the same when the client never comes back.
 * - A capture is recorded from PayPal's own answer or the verified PAYMENT.CAPTURE.COMPLETED webhook,
 *   once (a marker per capture, committed with the payment). A pending capture (an eCheck) is
 *   recorded when PayPal completes it.
 * - Only the invoice's latest order is captured, and only while the invoice still owes what it pays,
 *   so two orders (or a Stripe payment in between) can't both be charged.
 * - Refunds go through the same Refund action as Stripe (src/server/ops/payment-refunds.ts);
 *   PAYMENT.CAPTURE.REFUNDED syncs refunds made in PayPal.
 * - Self-healing, like Stripe's checkout-reconcile.ts: an order the client approved but never came
 *   back from is captured when the invoice is next opened, or by the Durable Object alarm, so a
 *   webhook that isn't subscribed (or never arrives) can't leave money approved and not taken.
 */
import { sessionOf } from "./domain-shared";
import { assertVisible } from "./record-scope";
import { settleTypedCharge } from "../payments/virtual-terminal";
import { trackAutomaticChanges } from "../audit/record-changes";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { invoices, onlinePaymentOrders, payments } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { formatMinor } from "../../shared/money";
import { logWebhook, webhookOutcome } from "./webhook-log";
import { isRecord, stringOrNull } from "../app-helpers";
import { applyStripeRefunds, paypalOrderForCapture } from "../payments/refunds";
import {
  capturePayPalOrder,
  createPayPalOrder,
  parsePayPalCustomId,
  paypalCustomId,
  getPayPalCapture,
  getPayPalOrder,
  PayPalError,
  parsePayPalCapture,
  parsePayPalRefund,
  refundStatusOf,
  verifyPayPalWebhook,
} from "../paypal";
import type { PayPalCapture, PayPalConfig, PayPalOrder, PayPalRefund } from "../paypal";
import type { StripeRefund } from "../stripe";
import { createTypedResource, inTransaction } from "../repositories/resources";
import {
  keptCreditOrderId,
  recordGatewayInvoicePayment,
  refundUnappliedPaymentCredit,
} from "../payments/unapplied-payment";
import { recordFeeExpenses } from "../payments/fee-expenses";
import { settlePriorCheckout } from "../payments/checkout-reconcile";
import { expireStripeCheckoutSession } from "../stripe";
import { recordStripeEventOnce } from "../services/auth-store";
import { getBusinessProfile } from "../settings-store";
import { InvoiceCheckoutInput, oneAtATime, resolveInvoicePayAmount } from "./public";
import {
  findInvoiceByToken,
  assertPayPalCurrency,
  getPayPalCheckoutConfig,
  getPayPalConfig,
  getStripeConfig,
  invoiceOutstandingMinor,
  isInvoicePayable,
  paymentInstructions,
  publicBase,
  publicRateLimit,
  toNumber,
  businessTagOf,
} from "./public-shared";
import type { InvoiceRow } from "./public-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** Largest webhook payload we accept. */
export const PAYPAL_WEBHOOK_MAX_BYTES = 512 * 1024;
/**
 * Webhook deliveries accepted per minute from one address. Each one costs a call to PayPal (with the
 * merchant's token) before it's known to be genuine, so forged ones mustn't be free. PayPal sends
 * again later when it gets 429.
 */
export const PAYPAL_WEBHOOK_PER_MINUTE = 60;
/**
 * Verifications waiting on PayPal at once, per business database. Each holds its body and parsed
 * event in memory for up to the call's timeout; further deliveries get 503 and PayPal retries them.
 */
export const PAYPAL_WEBHOOK_MAX_IN_FLIGHT = 8;
const webhookVerificationsInFlight = new WeakMap<object, number>();

type OrderNote = {
  id: string;
  /**
   * The invoice part of the charge (#535). PayPal takes HUF and TWD in whole units, so a full
   * balance of 100.50 is charged 101: the 0.50 above it is Card Rounding income, not a credit.
   * Missing on orders made before: chargeMinor - tipMinor.
   */
  amountMinor?: number;
  tipMinor: number;
  chargeMinor: number;
  at: string;
  /** When the reconcile step next asks PayPal about it (epoch ms). */
  check_at?: number;
  /** When an invoice view last asked PayPal about it (epoch ms). */
  viewed_check_at?: number;
  /** Nothing more to do: captured and recorded, voided, expired, or not capturable. */
  settled?: boolean;
  /**
   * A capture was asked for and PayPal's answer was lost (#659): it may have taken the money, so the
   * invoice can't be paid or charged another way until PayPal says (the return page, the webhook, or
   * the reconcile step reading the order back). paypalCaptureUnknown in ../payments/saved-cards.ts.
   */
  capturing?: boolean;
};

/** What capturing and recording a PayPal order needs: an op's context, or the alarm's. */
export type PayPalRecorder = Pick<OpContext, "db" | "sqlite"> & {
  /** The env and database too: Stripe's settings, to cancel a Charge Card PaymentIntent (#632). */
  services: Pick<
    OpContext["services"],
    "recordEvent" | "db" | "env" | "scheduleAlarm" | "businessDoName"
  >;
};

function paypalOrdersOf(inv: Pick<InvoiceRow, "rawJson">): OrderNote[] {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  return Array.isArray(raw.paypal_orders)
    ? (raw.paypal_orders as unknown[]).filter(
        (o): o is OrderNote => isRecord(o) && typeof o.id === "string",
      )
    : [];
}

/** What an order pays on the invoice: the charge without the tip and the rounding (#535). */
function orderInvoiceMinor(note: OrderNote): number {
  return typeof note.amountMinor === "number" ? note.amountMinor : note.chargeMinor - note.tipMinor;
}

/** The order the client was last sent to PayPal with: the only one Freshbos captures. */
function currentOrder(inv: Pick<InvoiceRow, "rawJson">): OrderNote | null {
  const list = paypalOrdersOf(inv);
  return list.length ? list[list.length - 1] : null;
}

function loadInvoice(ctx: Pick<OpContext, "db">, sourceId: string | null | undefined) {
  if (!sourceId) return undefined;
  return ctx.db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
}

function paypalFailure(err: unknown): OpError {
  if (err instanceof OpError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new OpError(502, message.slice(0, 300), { code: "paypal_error" });
}

// ---------------------------------------------------------------------------
// Pay with PayPal (client portal)
// ---------------------------------------------------------------------------

export const InvoicePayPalInput = InvoiceCheckoutInput;

/** POST /api/public/invoices/:token/paypal: a PayPal order for the amount chosen → { url }. */
export const invoicePayPal = defineOp({
  access: "public",
  input: InvoicePayPalInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "checkout", 20);
    const found = findInvoiceByToken(ctx, input.token);
    if (!found) throw new OpError(404, "Invoice not found");
    const paypal = getPayPalCheckoutConfig(ctx);
    if (!paypal)
      throw new OpError(501, "PayPal is not available for this invoice.", {
        code: "payment_unavailable",
        paymentInstructions: paymentInstructions(ctx, found.terms),
      });
    return oneAtATime(ctx.db, found.sourceId, async () => {
      const inv = findInvoiceByToken(ctx, input.token);
      if (!inv) throw new OpError(404, "Invoice not found");
      if (!isInvoicePayable(inv))
        throw new OpError(409, "This invoice cannot be paid online.", { code: "not_payable" });
      // PayPal doesn't take every currency (KWD, UGX): say so, rather than PayPal's 502.
      assertPayPalCurrency(inv.currencyCode || getBusinessProfile(ctx.db).currency);
      const { amountMinor, tipMinor, chargeMinor } = resolveInvoicePayAmount(
        ctx,
        inv,
        input,
        "paypal",
      );
      // A Stripe Checkout the client opened before switching to PayPal: never let both be paid.
      await closeStripeCheckout(ctx, inv);
      const profile = getBusinessProfile(ctx.db);
      const currency = (inv.currencyCode || profile.currency).toUpperCase();
      const encoded = encodeURIComponent(input.token);
      const base = publicBase(ctx);
      const n = paypalOrdersOf(inv).length + 1;
      let order: PayPalOrder;
      try {
        order = await createPayPalOrder(paypal, {
          amountMinor: chargeMinor,
          currency,
          description:
            `Invoice ${inv.invoiceNumber ?? ""}${profile.name ? ` — ${profile.name}` : ""}${tipMinor > 0 ? " (with tip)" : ""}`.trim(),
          // Names the business too: another business sharing the PayPal account ignores it (#826).
          customId: paypalCustomId(inv.sourceId, businessTagOf(ctx)),
          returnUrl: `${base}/view/invoice/${encoded}?paypal=return`,
          cancelUrl: `${base}/view/invoice/${encoded}?paypal=cancelled`,
          brandName: profile.name || null,
          requestId: `freshbos-paypal-order-${inv.sourceId}-${n}-${chargeMinor}-${tipMinor}`,
        });
      } catch (err) {
        ctx.services.recordEvent("paypal.order_failed", "public-api", {
          invoiceSourceId: inv.sourceId,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
        throw paypalFailure(err);
      }
      // Read again so an edit saved while PayPal answered isn't overwritten.
      const latest = loadInvoice(ctx, inv.sourceId);
      const raw = isRecord(latest?.rawJson) ? latest.rawJson : {};
      const list = [
        ...paypalOrdersOf({ rawJson: raw }).filter((o) => o.id !== order.id),
        {
          id: order.id,
          amountMinor,
          tipMinor,
          chargeMinor,
          at: new Date().toISOString(),
          check_at: Date.now() + PAYPAL_FIRST_CHECK_MS,
        },
      ].slice(-20);
      ctx.db
        .update(invoices)
        .set({ rawJson: { ...raw, paypal_orders: list } })
        .where(eq(invoices.sourceId, inv.sourceId))
        .run();
      // If the client never comes back and the webhook never comes, the alarm captures it.
      await ctx.services.scheduleAlarm?.(Date.now() + PAYPAL_FIRST_CHECK_MS);
      return { ok: true as const, url: order.approveUrl, orderId: order.id };
    });
  },
});

/** Cancels the invoice's open typed-card Charge Card PaymentIntent, or refuses (409) the PayPal payment. */
async function cancelTypedCharge(ctx: PayPalRecorder, invoiceSourceId: string): Promise<void> {
  const stripe = getStripeConfig(ctx.services);
  if (!stripe) return;
  let typed: Awaited<ReturnType<typeof settleTypedCharge>>;
  try {
    typed = await settleTypedCharge(
      { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent, stripe },
      invoiceSourceId,
    );
  } catch {
    throw new OpError(502, "Online payment is unavailable right now. Please try again shortly.", {
      code: "payment_unavailable",
    });
  }
  if (typed === "recorded")
    throw new OpError(
      409,
      "A payment was just recorded. Refresh the page to see what's still due.",
      {
        code: "payment_recorded",
      },
    );
  if (typed === "clearing")
    throw new OpError(
      409,
      "A payment for this invoice is already in progress. Refresh the page later to see it.",
      { code: "payment_in_progress" },
    );
}

/**
 * Expires the invoice's open Stripe Checkout, or refuses when one was completed and its payment is
 * still being recorded (a bank debit clearing).
 */
async function closeStripeCheckout(ctx: PayPalRecorder, inv: InvoiceRow): Promise<void> {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const sessionId = isRecord(raw.stripe_checkout) ? stringOrNull(raw.stripe_checkout.id) : null;
  const stripe = getStripeConfig(ctx.services);
  if (!stripe) return;
  // A Charge Card PaymentIntent staff left open for a typed card: canceled, so it can't be paid too
  // (#558). One that went through first is recorded now.
  await cancelTypedCharge(ctx, inv.sourceId);
  if (!sessionId) return;
  try {
    // One paid while its webhook was missed is recorded now (checkout-reconcile.ts).
    const settled = await settlePriorCheckout(ctx, stripe, sessionId);
    if (settled.state === "clearing")
      throw new OpError(
        409,
        "A payment for this invoice is already in progress. Refresh the page later to see it.",
        { code: "payment_in_progress" },
      );
    if (settled.state === "recorded")
      throw new OpError(
        409,
        "A payment was just recorded. Refresh the page to see what's still due.",
        {
          code: "payment_recorded",
        },
      );
    if (settled.state === "open") await expireStripeCheckoutSession(stripe, sessionId);
  } catch (err) {
    if (err instanceof OpError) throw err;
    throw new OpError(502, "Online payment is unavailable right now. Please try again shortly.", {
      code: "payment_unavailable",
    });
  }
}

export const PayPalCaptureInput = z.object({
  token: z.string().min(1).max(200),
  orderId: z
    .string()
    .regex(/^[A-Z0-9]{5,40}$/)
    .max(40),
});

/** POST /api/public/invoices/:token/paypal-capture: the client is back from PayPal. */
export const invoicePayPalCapture = defineOp({
  access: "public",
  input: PayPalCaptureInput,
  run: async (ctx, { token, orderId }) => {
    publicRateLimit(ctx, "checkout", 20);
    const inv = findInvoiceByToken(ctx, token);
    if (!inv) throw new OpError(404, "Invoice not found");
    const paypal = getPayPalConfig(ctx);
    if (!paypal) throw new OpError(501, "PayPal is not available for this invoice.");
    return oneAtATime(ctx.db, inv.sourceId, () =>
      captureForInvoice(ctx, paypal, inv.sourceId, orderId),
    );
  },
});

/**
 * Captures the invoice's current PayPal order and records what PayPal captured. Safe to call more
 * than once (the return page and the webhook both do): PayPal returns the earlier capture, and each
 * capture is recorded once.
 */
async function captureForInvoice(
  ctx: PayPalRecorder,
  paypal: PayPalConfig,
  invoiceSourceId: string,
  orderId: string,
): Promise<{
  ok: true;
  status: "paid" | "pending" | "ignored";
  recorded?: number;
  /** What PayPal captured for this order, for the client's "payment received" message. */
  amount?: string;
  currency?: string;
}> {
  const inv = loadInvoice(ctx, invoiceSourceId);
  if (!inv) throw new OpError(404, "Invoice not found");
  const note = paypalOrdersOf(inv).find((o) => o.id === orderId);
  if (!note) throw new OpError(404, "This PayPal payment isn't for this invoice.");
  const already = ctx.sqlite
    .prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?")
    .get(`paypal:order:${orderId}`);
  if (!already) {
    // Only the latest order, and only while the invoice still owes what it pays: an older order the
    // client approved, or one overtaken by another payment, is never charged.
    if (currentOrder(inv)?.id !== orderId)
      throw new OpError(409, "This PayPal payment was replaced by a newer one. Please pay again.", {
        code: "stale_order",
      });
    // A capture of this same order whose answer was lost is finished, not refused (#659): it holds
    // the invoice itself, and PayPal-Request-Id makes asking again the same capture.
    const payable = note.capturing
      ? isInvoicePayable(inv, { ignorePayPal: true })
      : isInvoicePayable(inv);
    if (!payable || orderInvoiceMinor(note) > invoiceOutstandingMinor(inv))
      throw new OpError(409, "This invoice has already been paid.", { code: "not_payable" });
    // A Stripe Checkout the client opened after this order was made, or a Charge Card PaymentIntent
    // staff opened for a typed card (#632): closed in Stripe before PayPal takes the money. One that
    // went through first (a bank debit still clearing included) stops this order from being captured
    // (an approved order costs nothing).
    await closeStripeCheckout(ctx, inv);
  }
  // Held from here until PayPal says what the capture did (#659): its answer may be lost.
  updateOrderNote(ctx, invoiceSourceId, orderId, { capturing: true });
  let order: PayPalOrder;
  try {
    order = await captureKnowingly(paypal, orderId);
  } catch (err) {
    if (isPayPalRefusal(err)) {
      // PayPal refused it: nothing was captured.
      updateOrderNote(ctx, invoiceSourceId, orderId, { capturing: false });
      throw paypalFailure(err);
    }
    // Still unknown: the invoice stays held; the reconcile step reads the order back soon.
    updateOrderNote(ctx, invoiceSourceId, orderId, {
      check_at: Date.now() + PAYPAL_UNKNOWN_CHECK_MS,
    });
    await ctx.services.scheduleAlarm?.(Date.now() + PAYPAL_UNKNOWN_CHECK_MS);
    throw new OpError(
      502,
      "PayPal didn't answer, so it's not known yet whether this payment went through. Refresh the page in a few minutes to see it.",
      { code: "payment_in_progress" },
    );
  }
  if (!order.captures.some((c) => c.status === "PENDING"))
    updateOrderNote(ctx, invoiceSourceId, orderId, { capturing: false });
  if (order.customId && order.customId !== invoiceSourceId)
    throw new OpError(409, "This PayPal payment isn't for this invoice.");
  let recorded = 0;
  let pending = false;
  let capturedMinor = 0;
  for (const capture of order.captures) {
    if (capture.status === "COMPLETED") {
      capturedMinor += capture.amountMinor;
      if (recordPayPalCapture(ctx, { ...capture, orderId: capture.orderId ?? orderId })) recorded++;
    } else if (capture.status === "PENDING") pending = true;
  }
  return {
    ok: true as const,
    status: pending && recorded === 0 ? "pending" : order.captures.length ? "paid" : "ignored",
    recorded,
    ...(capturedMinor > 0
      ? {
          amount: formatMinor(capturedMinor),
          currency: order.captures[0]?.currency || order.currency,
        }
      : {}),
  };
}

/** PayPal answered no (not its own error, a conflict or rate limiting, which say nothing). */
function isPayPalRefusal(err: unknown): err is PayPalError {
  return err instanceof PayPalError && err.status < 500 && err.status !== 409 && err.status !== 429;
}

/** A capture whose answer is lost is looked at again this soon. */
const PAYPAL_UNKNOWN_CHECK_MS = 5 * 60 * 1000;

/**
 * Captures, asking again with the same PayPal-Request-Id when the answer is lost (a timeout or a
 * network error), then reading the order back. Throws PayPalError when PayPal refused the capture,
 * anything else when it's still not known what happened.
 */
async function captureKnowingly(paypal: PayPalConfig, orderId: string): Promise<PayPalOrder> {
  for (let tries = 0; tries < 2; tries++) {
    try {
      return await capturePayPalOrder(paypal, orderId);
    } catch (err) {
      if (isPayPalRefusal(err)) throw err;
    }
  }
  // Read it back: captured means done; otherwise still not known (a capture may be in flight).
  const order = await getPayPalOrder(paypal, orderId);
  if (order.status === "COMPLETED") return order;
  throw new Error("PayPal's capture answer was lost");
}

/**
 * Records a completed PayPal capture as a payment on its invoice, once. Returns false when it was
 * recorded before, or doesn't belong to an invoice here.
 */
export function recordPayPalCapture(ctx: PayPalRecorder, capture: PayPalCapture): boolean {
  // Another business's order on a shared PayPal account: theirs to record (#826).
  if (capture.business && capture.business !== businessTagOf(ctx.services)) return false;
  const recorded = recordPayPalCaptureOnce(ctx, capture);
  // PayPal said what the capture did: the order no longer holds the invoice (#659).
  if (capture.customId && capture.orderId)
    updateOrderNote(ctx, capture.customId, capture.orderId, { capturing: false });
  return recorded;
}

function recordPayPalCaptureOnce(ctx: PayPalRecorder, capture: PayPalCapture): boolean {
  const { db, sqlite, services } = ctx;
  const recorded = inTransaction(db, () => {
    const inv = loadInvoice(ctx, capture.customId);
    // A capture for something else on the merchant's PayPal account.
    if (!inv) return false;
    // An order that names no business (made before #826): only one this invoice made.
    if (
      !capture.business &&
      capture.orderId &&
      !paypalOrdersOf(inv).some((o) => o.id === capture.orderId)
    )
      return false;
    if (!recordStripeEventOnce(sqlite, `paypal:capture:${capture.id}`, "PAYMENT.CAPTURE.COMPLETED"))
      return false;
    if (capture.orderId)
      recordStripeEventOnce(sqlite, `paypal:order:${capture.orderId}`, "CHECKOUT.ORDER.COMPLETED");
    const profile = getBusinessProfile(db);
    const today = todayISO(profile.timezone);
    const currency = capture.currency || (inv.currencyCode ?? profile.currency).toUpperCase();
    const note = paypalOrdersOf(inv).find((o) => o.id === capture.orderId);
    // A tip isn't part of the invoice: Other Income in the Tips category, like Stripe.
    const audit = trackAutomaticChanges(db);
    audit.watch("invoices", inv.sourceId);
    // Kept with the payment as the client's credit when the invoice can't take it (#896).
    const recorded = recordGatewayInvoicePayment(db, services.recordEvent, "paypal", {
      inv,
      amountMinor: capture.amountMinor,
      tip: {
        minor: note?.tipMinor ?? 0,
        onCreated: (id) => audit.created("otherIncomes", id),
      },
      currency,
      date: today,
      type: "PayPal",
      gateway: "PayPal",
      transactionId: capture.id,
      orderId: capture.orderId,
      note: `Paid online (PayPal ${capture.id})`,
    });
    // The invoice was deleted (or can't take it): the money is the client's credit, the owner is told.
    if (recorded.kind === "credit") return true;
    const payment = recorded.payment;
    db.insert(onlinePaymentOrders)
      .values({
        sourceId: `paypal-${capture.id}`,
        paymentSourceId: String(payment.sourceId),
        invoiceSourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
        gateway: "PayPal",
        chargeId: capture.id,
        transactionDate: today,
        status: "paid",
        amount: formatMinor(capture.amountMinor),
        feeAmount: capture.feeMinor !== null ? formatMinor(capture.feeMinor) : null,
        netAmount: capture.netMinor !== null ? formatMinor(capture.netMinor) : null,
        currencyCode: currency,
        rawJson: { paypal_order_id: capture.orderId, capture_id: capture.id },
      })
      .onConflictDoNothing()
      .run();
    audit.created("payments", payment.sourceId);
    // HUF or TWD charged in whole units above a balance with cents: Card Rounding income (#535).
    if (recorded.rounding) audit.created("otherIncomes", recorded.rounding.sourceId);
    audit.record(services.recordEvent, "PayPal", "paypal");
    services.recordEvent("invoice.paid", "paypal", {
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      paymentSourceId: String(payment.sourceId),
      amount: formatMinor(capture.amountMinor - recorded.tipMinor),
      currencyCode: currency,
      gateway: "PayPal",
    });
    return true;
  });
  // PayPal sends its fee with the capture, so it is known now.
  if (recorded) recordFeeExpenses(db, services.recordEvent);
  return recorded;
}

// ---------------------------------------------------------------------------
// Self-healing: approved orders the client never came back from
// ---------------------------------------------------------------------------

/** First look at a new order, if the client hasn't come back (or the webhook captured it) by then. */
export const PAYPAL_FIRST_CHECK_MS = 15 * 60 * 1000;
/** An order still waiting for the client (or PayPal unreachable) is looked at again this often. */
const PAYPAL_RECHECK_MS = 60 * 60 * 1000;
/** An invoice view asks PayPal about its order at most this often. */
const PAYPAL_VIEW_CHECK_MS = 60 * 1000;
/** PayPal keeps an approved order capturable for 3 days; after that it's given up. */
const PAYPAL_ORDER_LIFETIME_MS = 3 * 24 * 60 * 60 * 1000;
/** Orders looked at per alarm run; the rest wait for the next run, scheduled right away. */
const PAYPAL_BATCH = 10;

const ORDER_ID = sql<string>`json_extract(${invoices.rawJson}, '$.paypal_orders[#-1].id')`;
const ORDER_CHECK_AT = sql<
  number | null
>`json_extract(${invoices.rawJson}, '$.paypal_orders[#-1].check_at')`;
const ORDER_OPEN = sql`${ORDER_ID} IS NOT NULL AND COALESCE(json_extract(${invoices.rawJson}, '$.paypal_orders[#-1].settled'), 0) = 0 AND NOT EXISTS (SELECT 1 FROM stripe_events e WHERE e.id = 'paypal:order:' || ${ORDER_ID})`;

function orderRecorded(ctx: Pick<OpContext, "sqlite">, orderId: string): boolean {
  return Boolean(
    ctx.sqlite
      .prepare("SELECT 1 AS x FROM stripe_events WHERE id = ?")
      .get(`paypal:order:${orderId}`),
  );
}

/** Changes the note of an invoice's PayPal order, if it is still there. */
function updateOrderNote(
  ctx: Pick<OpContext, "db">,
  invoiceSourceId: string,
  orderId: string,
  patch: Partial<OrderNote>,
) {
  const inv = loadInvoice(ctx, invoiceSourceId);
  if (!inv) return;
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const list = paypalOrdersOf(inv);
  if (!list.some((o) => o.id === orderId)) return;
  ctx.db
    .update(invoices)
    .set({
      rawJson: {
        ...raw,
        paypal_orders: list.map((o) => (o.id === orderId ? { ...o, ...patch } : o)),
      },
    })
    .where(eq(invoices.sourceId, invoiceSourceId))
    .run();
}

export type PayPalReconcileOutcome = "recorded" | "open" | "settled";

/**
 * Asks PayPal about an invoice's current order and finishes what the client's return (or the
 * CHECKOUT.ORDER.APPROVED webhook) would have: an approved order is captured and recorded, a
 * completed one's captures are recorded (once each), a voided or expired one is forgotten. One
 * still waiting for the client is looked at again later. Throws when PayPal can't be reached.
 */
export async function reconcilePayPalOrder(
  ctx: PayPalRecorder,
  paypal: PayPalConfig,
  invoiceSourceId: string,
  now = Date.now(),
): Promise<PayPalReconcileOutcome> {
  const inv = loadInvoice(ctx, invoiceSourceId);
  const note = inv ? currentOrder(inv) : null;
  if (!inv || !note || note.settled || orderRecorded(ctx, note.id)) return "settled";
  const settle = () => {
    updateOrderNote(ctx, invoiceSourceId, note.id, { settled: true, capturing: false });
    return "settled" as const;
  };
  const later = (ms = PAYPAL_RECHECK_MS) => {
    updateOrderNote(ctx, invoiceSourceId, note.id, { check_at: now + ms });
    return "open" as const;
  };
  let order: PayPalOrder;
  try {
    order = await getPayPalOrder(paypal, note.id);
  } catch (err) {
    // PayPal no longer has it (expired and removed): nothing was charged.
    if (err instanceof PayPalError && err.status === 404) return settle();
    throw err;
  }
  if (order.customId && order.customId !== invoiceSourceId) return settle();
  if (order.status === "APPROVED") {
    try {
      const res = await oneAtATime(ctx.db, invoiceSourceId, () =>
        captureForInvoice(ctx, paypal, invoiceSourceId, note.id),
      );
      ctx.services.recordEvent("paypal.order_reconciled", "paypal-reconcile", {
        invoiceSourceId,
        orderId: note.id,
        status: res.status,
      });
      // A pending capture (an eCheck) is recorded when PayPal completes it.
      return res.status === "pending" ? later() : "recorded";
    } catch (err) {
      // Paid another way meanwhile, replaced by a newer order, or the invoice was deleted: an
      // approved order that isn't captured costs the client nothing.
      if (err instanceof OpError && (err.status === 409 || err.status === 404)) return settle();
      throw err;
    }
  }
  if (order.status === "COMPLETED") {
    // Captured (by the return page or the webhook) without being recorded here.
    let recorded = 0;
    let pending = false;
    for (const capture of order.captures) {
      if (capture.status === "COMPLETED") {
        const ok = recordPayPalCapture(ctx, {
          ...capture,
          customId: capture.customId ?? order.customId ?? invoiceSourceId,
          orderId: capture.orderId ?? note.id,
        });
        if (ok) recorded++;
      } else if (capture.status === "PENDING") pending = true;
    }
    if (recorded > 0)
      ctx.services.recordEvent("paypal.order_reconciled", "paypal-reconcile", {
        invoiceSourceId,
        orderId: note.id,
        status: "paid",
      });
    if (pending) return later();
    settle();
    return recorded > 0 ? "recorded" : "settled";
  }
  if (order.status === "VOIDED") return settle();
  // CREATED or PAYER_ACTION_REQUIRED: the client hasn't approved it (yet).
  const age = now - (Date.parse(note.at) || now);
  if (age > PAYPAL_ORDER_LIFETIME_MS) return settle();
  return later();
}

/**
 * Called when a client opens an invoice: an order they approved at PayPal without coming back is
 * captured now, so the page shows the payment. At most once a minute per order; never throws.
 */
export async function healPayPalOrderOnView(
  ctx: OpContext,
  invoiceSourceId: string,
  now = Date.now(),
): Promise<void> {
  try {
    const paypal = getPayPalConfig(ctx);
    if (!paypal) return;
    const inv = loadInvoice(ctx, invoiceSourceId);
    const note = inv ? currentOrder(inv) : null;
    if (!note || note.settled || orderRecorded(ctx, note.id)) return;
    if ((note.viewed_check_at ?? 0) > now - PAYPAL_VIEW_CHECK_MS) return;
    updateOrderNote(ctx, invoiceSourceId, note.id, { viewed_check_at: now });
    await reconcilePayPalOrder(ctx, paypal, invoiceSourceId, now);
  } catch (err) {
    console.error("[Freshbos] Checking a PayPal order on an invoice view failed", err);
  }
}

/** When an invoice's PayPal order is next due a look (epoch ms), or null. */
export function paypalReconcilePendingAt(db: OpContext["db"], now = Date.now()): number | null {
  const row = db
    .select({ at: sql<number | null>`MIN(COALESCE(${ORDER_CHECK_AT}, 0))` })
    .from(invoices)
    .where(ORDER_OPEN)
    .get();
  if (!row || row.at === null || row.at === undefined) return null;
  return Math.max(Number(row.at), now);
}

/**
 * Alarm step: looks at the PayPal orders that are due, captures the approved ones and forgets the
 * finished ones. Returns when to run next (epoch ms) or null. Never throws.
 */
export async function runPayPalReconcileStep(
  deps: PayPalRecorder & { paypal: PayPalConfig | null },
  opts: { now?: number } = {},
): Promise<number | null> {
  const { db, paypal } = deps;
  if (!paypal) return null;
  const now = opts.now ?? Date.now();
  try {
    const due = db
      .select({ sourceId: invoices.sourceId, orderId: ORDER_ID })
      .from(invoices)
      .where(sql`${ORDER_OPEN} AND COALESCE(${ORDER_CHECK_AT}, 0) <= ${now}`)
      .orderBy(sql`COALESCE(${ORDER_CHECK_AT}, 0)`)
      .limit(PAYPAL_BATCH)
      .all();
    for (const row of due) {
      try {
        await reconcilePayPalOrder(deps, paypal, row.sourceId, now);
      } catch (err) {
        deps.services.recordEvent("paypal.order_reconcile_failed", "paypal-reconcile", {
          invoiceSourceId: row.sourceId,
          orderId: row.orderId,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
        updateOrderNote(deps, row.sourceId, row.orderId, { check_at: now + PAYPAL_RECHECK_MS });
      }
    }
    return paypalReconcilePendingAt(db, now);
  } catch (err) {
    console.error("[Freshbos] Reconciling PayPal orders failed", err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Refunds (used by src/server/ops/payment-refunds.ts and the webhook)
// ---------------------------------------------------------------------------

/** A PayPal capture's refunds, as PayPal has them now, in the refunds module's shape. */
export async function listPayPalRefunds(paypal: PayPalConfig, orderId: string, captureId: string) {
  const order = await getPayPalOrder(paypal, orderId);
  return order.refunds
    .filter((r) => !r.captureId || r.captureId === captureId)
    .map((r) => ({
      id: r.id,
      paymentIntentId: captureId,
      amount: Number(formatMinor(r.amountMinor)),
      currency: r.currency,
      status: refundStatusOf(r.status),
      reason: null,
      created: r.created,
      requestId: r.customId ?? null,
    }));
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

export const PayPalWebhookInput = z.object({
  rawBody: z.string(),
  headers: z.object({
    transmissionId: z.string().max(200).nullable(),
    transmissionTime: z.string().max(100).nullable(),
    transmissionSig: z.string().max(4096).nullable(),
    certUrl: z.string().max(2048).nullable(),
    authAlgo: z.string().max(100).nullable(),
  }),
});

/** POST /api/webhooks/paypal: PayPal events, verified with PayPal before anything is done. */
export const webhook = defineOp({
  access: "public",
  input: PayPalWebhookInput,
  run: async (ctx, { rawBody, headers }) => {
    const paypal = getPayPalConfig(ctx);
    if (!paypal?.webhookId) throw new OpError(501, "PayPal webhooks are not configured");
    if (rawBody.length > PAYPAL_WEBHOOK_MAX_BYTES) throw new OpError(413, "Payload too large");
    publicRateLimit(ctx, "paypal-webhook", PAYPAL_WEBHOOK_PER_MINUTE);
    const inFlight = webhookVerificationsInFlight.get(ctx.sqlite) ?? 0;
    if (inFlight >= PAYPAL_WEBHOOK_MAX_IN_FLIGHT) throw new OpError(503, "Busy, try again later");
    let event: { id?: string; event_type?: string; resource?: Record<string, any> };
    try {
      // Parsed before it's sent to PayPal for verification: it must be one JSON value.
      event = JSON.parse(rawBody);
    } catch {
      throw new OpError(400, "Invalid JSON");
    }
    if (!isRecord(event)) throw new OpError(400, "Invalid JSON");
    const type = String(event.event_type ?? "");
    const id = String(event.id ?? "");
    let verified = false;
    webhookVerificationsInFlight.set(ctx.sqlite, inFlight + 1);
    try {
      verified = await verifyPayPalWebhook(paypal, rawBody, headers);
    } catch (err) {
      // PayPal couldn't be asked: let PayPal send it again.
      const message = err instanceof Error ? err.message : "Couldn't verify the webhook";
      logWebhook({ gateway: "paypal", type, id, verified: false, outcome: `error: ${message}` });
      throw new OpError(502, message);
    } finally {
      webhookVerificationsInFlight.set(
        ctx.sqlite,
        Math.max(0, (webhookVerificationsInFlight.get(ctx.sqlite) ?? 1) - 1),
      );
    }
    if (!verified) {
      logWebhook({ gateway: "paypal", type, id, verified: false, outcome: "rejected" });
      throw new OpError(400, "Invalid signature");
    }
    const resource: Record<string, any> = isRecord(event.resource) ? event.resource : {};
    try {
      const result = await handleWebhookEvent(ctx, paypal, type, resource);
      logWebhook({ gateway: "paypal", type, id, verified, outcome: webhookOutcome(result) });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logWebhook({ gateway: "paypal", type, id, verified, outcome: `error: ${message}` });
      throw err;
    }
  },
});

/** Acts on a verified PayPal event. */
async function handleWebhookEvent(
  ctx: OpContext,
  paypal: PayPalConfig,
  type: string,
  resource: Record<string, any>,
) {
  if (type === "CHECKOUT.ORDER.APPROVED") {
    // The client approved but may never come back to the invoice page: capture here.
    const orderId = stringOrNull(resource.id);
    const named = parsePayPalCustomId(resource.purchase_units?.[0]?.custom_id);
    // Another business's order on a shared PayPal account: theirs to capture (#826).
    if (named.business && named.business !== businessTagOf(ctx))
      return { ok: true as const, ignored: true };
    const invoiceSourceId = named.invoiceSourceId;
    const inv = loadInvoice(ctx, invoiceSourceId);
    if (!orderId || !inv || currentOrder(inv)?.id !== orderId)
      return { ok: true as const, ignored: true };
    try {
      const res = await oneAtATime(ctx.db, inv.sourceId, () =>
        captureForInvoice(ctx, paypal, inv.sourceId, orderId),
      );
      return { ok: true as const, status: res.status };
    } catch (err) {
      // Paid meanwhile, or replaced: nothing to capture. Anything else: PayPal retries.
      if (err instanceof OpError && err.status === 409) return { ok: true as const, ignored: true };
      throw err;
    }
  }
  if (type === "PAYMENT.CAPTURE.COMPLETED") {
    const capture = parsePayPalCapture(resource);
    if (!capture || capture.status !== "COMPLETED") return { ok: true as const, ignored: true };
    const recorded = recordPayPalCapture(ctx, capture);
    return { ok: true as const, ...(recorded ? {} : { duplicate: true }) };
  }
  if (
    type === "PAYMENT.CAPTURE.REFUNDED" ||
    type === "PAYMENT.CAPTURE.REVERSED" ||
    // A refund that went through and then didn't (the bank couldn't pay it out, #908).
    type === "PAYMENT.REFUND.FAILED"
  ) {
    return refundEvent(ctx, paypal, type, resource);
  }
  return { ok: true as const, ignored: true };
}

/** A refund (or reversal) made in PayPal: re-read the capture's refunds and reconcile by id. */
async function refundEvent(
  ctx: OpContext,
  paypal: PayPalConfig,
  type: string,
  resource: Record<string, any>,
) {
  const { db, services } = ctx;
  const refund = parsePayPalRefund(resource);
  const captureId = refund?.captureId ?? null;
  if (!captureId) return { ok: true as const, ignored: true };
  const order = paypalOrderForCapture(db, captureId);
  const payment = order?.paymentSourceId
    ? db.select().from(payments).where(eq(payments.sourceId, order.paymentSourceId)).get()
    : undefined;
  const orderId =
    order && isRecord(order.rawJson) ? stringOrNull(order.rawJson.paypal_order_id) : null;
  const fromEvent = refund ? [asIncomingRefund(refund, captureId)] : [];
  if (!order || !payment) return refundKeptCredit(ctx, paypal, type, captureId, orderId, fromEvent);
  let incoming;
  let authoritative = false;
  try {
    if (!orderId) throw new Error("No PayPal order id");
    incoming = await listPayPalRefunds(paypal, orderId, captureId);
    authoritative = true;
  } catch {
    incoming = fromEvent;
  }
  try {
    const { newlyRefunded } = applyStripeRefunds(db, services.recordEvent, {
      payment,
      order,
      incoming,
      authoritative,
      source: "paypal",
      actor: "paypal-webhook",
    });
    return { ok: true as const, refunded: newlyRefunded.length, type };
  } catch (err) {
    const inv = payment.invoiceSourceId ? loadInvoice(ctx, payment.invoiceSourceId) : undefined;
    services.recordEvent("payments.refund_not_applied", "paypal-webhook", {
      source: "paypal",
      paymentSourceId: payment.sourceId,
      invoiceSourceId: payment.invoiceSourceId,
      invoiceNumber: inv?.invoiceNumber ?? null,
      organization: inv?.organization ?? null,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });
    return { ok: true as const, ignored: true };
  }
}

/** A refund from a webhook event, in the refunds module's shape. */
function asIncomingRefund(refund: PayPalRefund, captureId: string): StripeRefund {
  return {
    id: refund.id,
    paymentIntentId: captureId,
    amount: Number(formatMinor(refund.amountMinor)),
    currency: refund.currency,
    status: refundStatusOf(refund.status),
    reason: null,
    created: refund.created,
  };
}

/**
 * A refund of a capture kept as the client's credit (its invoice was deleted or couldn't take it,
 * #896): it comes off that credit. PayPal's full list of the capture's refunds is read, as for a
 * payment, so a refund PayPal later fails or cancels puts the credit back, once (#908), and a late
 * copy of an earlier event doesn't take it off again. Other captures on the account: ignored.
 */
async function refundKeptCredit(
  ctx: OpContext,
  paypal: PayPalConfig,
  type: string,
  captureId: string,
  orderId: string | null,
  fromEvent: StripeRefund[],
) {
  const { db, services } = ctx;
  const apply = (incoming: StripeRefund[], authoritative: boolean) =>
    inTransaction(db, () =>
      refundUnappliedPaymentCredit(db, services.recordEvent, "paypal-webhook", {
        gateway: "PayPal",
        transactionId: captureId,
        incoming,
        authoritative,
        timeZone: getBusinessProfile(db).timezone,
      }),
    );
  // Nothing is asked of PayPal for a capture that isn't a kept credit.
  if (!apply([], false)) return { ok: true as const, ignored: true };
  let incoming = fromEvent;
  let authoritative = false;
  try {
    // A credit kept before #908 doesn't name its order: the capture does.
    const order =
      orderId ??
      keptCreditOrderId(db, "PayPal", captureId) ??
      (await getPayPalCapture(paypal, captureId)).orderId;
    if (!order) throw new Error("PayPal didn't say which order the capture came from");
    incoming = await listPayPalRefunds(paypal, order, captureId);
    // The event's refund may not be on PayPal's order yet.
    for (const r of fromEvent) if (!incoming.some((x) => x.id === r.id)) incoming.push(r);
    authoritative = true;
  } catch (err) {
    // A refund that didn't go through is only given back from PayPal's own list: PayPal retries.
    if (fromEvent.length === 0 || fromEvent.some((r) => !COUNTED_REFUND.has(r.status)))
      throw new OpError(502, err instanceof Error ? err.message : "Couldn't read the refunds");
  }
  const result = apply(incoming, authoritative);
  return { ok: true as const, refunded: result?.refunded ?? 0, type };
}

/** Refund statuses that hold money: anything else can't be placed without PayPal's full list. */
const COUNTED_REFUND = new Set(["succeeded", "pending"]);

export const PayPalHoldInput = z.object({ sourceId: z.string().min(1).max(200) });

function requireOwnerOrAdmin(ctx: OpContext) {
  const role = sessionOf(ctx).member.role;
  if (role !== "owner" && role !== "admin")
    throw new OpError(403, "Only owners and admins can release a PayPal hold");
}

function heldOrder(ctx: OpContext, sourceId: string) {
  const inv = loadInvoice(ctx, sourceId);
  if (!inv || inv.visibilityState === 1) throw new OpError(404, "Invoice not found");
  assertVisible(ctx, "invoices", inv);
  const note = currentOrder(inv);
  return { inv, note: note?.capturing === true && !note.settled ? note : null };
}

/**
 * GET /api/invoices/:sourceId/charge/paypal-hold: whether a PayPal capture whose answer was lost
 * holds the invoice (#659), and whether PayPal is still set up to confirm it.
 */
export const paypalHold = defineOp({
  access: "session",
  input: PayPalHoldInput,
  run: (ctx, { sourceId }) => {
    // Anyone who can see the invoice sees the hold; only owners and admins release it.
    const { note } = heldOrder(ctx, sourceId);
    return {
      ok: true as const,
      data: note
        ? { held: true, orderId: note.id, paypalConfigured: Boolean(getPayPalConfig(ctx)) }
        : { held: false, orderId: null, paypalConfigured: Boolean(getPayPalConfig(ctx)) },
    };
  },
});

/**
 * POST /api/invoices/:sourceId/charge/paypal-hold (owners and admins). With PayPal set up, PayPal is
 * asked about the order now, as the reconcile step would: a capture that went through is recorded,
 * one still being approved stays held; nothing is released blindly, so the client can't pay twice
 * (#659). Without PayPal (its credentials were removed, so nobody can ask it), the hold is released
 * after the owner checked the order in PayPal themselves; a capture there is then theirs to record.
 */
export const releasePayPalHold = defineOp({
  access: "session",
  input: PayPalHoldInput,
  run: async (ctx, { sourceId }) => {
    requireOwnerOrAdmin(ctx);
    const { inv, note } = heldOrder(ctx, sourceId);
    if (!note) return { ok: true as const, released: false, outcome: "none" as const };
    const paypal = getPayPalConfig(ctx);
    if (paypal) {
      let outcome: PayPalReconcileOutcome;
      try {
        outcome = await reconcilePayPalOrder(ctx, paypal, inv.sourceId);
      } catch (err) {
        throw new OpError(502, err instanceof Error ? err.message : "PayPal couldn't be reached.");
      }
      const after = heldOrder(ctx, sourceId).note;
      return { ok: true as const, released: !after, outcome };
    }
    updateOrderNote(ctx, inv.sourceId, note.id, { capturing: false, settled: true });
    ctx.services.recordEvent("paypal.hold_released", "domain-api", {
      userSourceId: sessionOf(ctx).userSourceId,
      invoiceSourceId: inv.sourceId,
      orderId: note.id,
    });
    return { ok: true as const, released: true, outcome: "released" as const };
  },
});
