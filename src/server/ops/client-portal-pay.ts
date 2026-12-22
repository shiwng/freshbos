/**
 * Client portal payments and saved card (FreshBooks: "Pay Outstanding Invoices" in the client
 * account, and the client's saved payment details; https://support.freshbooks.com/hc/en-us/articles/115011425548).
 *
 * - POST /api/portal/checkout { invoices: [{ token, amount? }] }: one Stripe Checkout for several
 *   of the signed-in client's invoices, all in one currency. The server computes every amount:
 *   the balance by default, or an amount the invoice's own rules allow (its deposit still due, or a
 *   partial payment when partial payments are on), checked like the single-invoice Checkout.
 *   Each invoice and its amount go in the session's metadata, which the verified webhook reads to
 *   record one payment per invoice, once, in one transaction (recordPortalInvoicesPayment).
 * - GET / DELETE /api/portal/saved-card: the client sees, and can remove, the card saved for
 *   auto-bill. Removing it detaches it from the Stripe customer, like the staff Remove button.
 *
 * Same security model as the rest of the portal (client-portal.ts): the client comes only from the
 * portal session, and every invoice must belong to that client.
 */
import { trackAutomaticChanges } from "../audit/record-changes";
import { portalPath } from "../business-context";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { invoices, onlinePaymentOrders } from "../../db/schema";
import { todayISO } from "../../shared/business";
import { chosenAmountError } from "../../shared/deposit";
import {
  currencyMinor,
  formatCurrencyMinor,
  moneyAmountProblem,
  moneyDecimals,
  moneyScale,
  parseScaled,
} from "../../shared/money";
import { isRecord, stringOrNull } from "../app-helpers";
import {
  cardLabel,
  clientUsesAutoBill,
  deleteSavedCard,
  getSavedCard,
  padPayerType,
  paymentTypeFor,
  savedCardDto,
  storeSavedCard,
} from "../payments/saved-cards";
import type { SavedCardRow } from "../payments/saved-cards";
import {
  FIRST_CHECK_MS,
  isCheckoutRecorded,
  rememberedCheckout,
  settlePriorCheckout,
} from "../payments/checkout-reconcile";
import { recordGatewayInvoicePayment } from "../payments/unapplied-payment";
import { hasVerifyingSetup } from "../payments/card-setup";
import type { SavedCardDetails } from "../stripe";
import {
  createStripeCheckoutSession,
  detachStripePaymentMethod,
  expireStripeCheckoutSession,
  stripeCheckoutLocale,
  toStripeAmount,
} from "../stripe";
import { stripeCardCharge } from "../../shared/gateway-amounts";
import { clientDocumentLocale } from "../document-locale";
import { getBusinessProfile } from "../settings-store";
import { requireFullPortalAccess } from "./client-portal";
import { cardAmountProblem } from "../../shared/gateway-amounts";
import { invoicePaymentChoices } from "./public";
import { oneAtATimeAll } from "../payments/charge-lock";
import { settleTypedCharge } from "../payments/virtual-terminal";
import {
  checkoutFailure,
  findInvoiceByToken,
  getStripeCheckoutConfig,
  getStripeConfig,
  isInvoiceDraft,
  isInvoicePayable,
  assertStripeCurrency,
  prefillEmail,
  publicBase,
  publicRateLimit,
  currencyNumber,
  onlinePaymentProviders,
} from "./public-shared";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import type { CheckoutRecorder } from "./stripe";

/** Stripe allows 50 metadata keys; a few are used for the client and the count. */
export const MAX_PORTAL_INVOICES = 40;
/** Several invoices paid with one charge in the portal: their one owner email and receipt (#721). */
export const SHARED_CHARGE_PAID_EVENT = "invoices.paid_together";

export const PORTAL_CHECKOUT_KIND = "portal_invoices";

type InvoiceRow = typeof invoices.$inferSelect;

export const PortalCheckoutInput = z.object({
  invoices: z
    .array(
      z.object({
        token: z.string().min(1).max(200),
        amount: z
          .union([z.number(), z.string().max(40)])
          .optional()
          .nullable(),
      }),
    )
    .min(1)
    .max(MAX_PORTAL_INVOICES),
  email: z.unknown().optional(),
});

/**
 * Several invoices paid in one Stripe charge (the portal's Checkout, or its saved-method charge):
 * Stripe only needs the total on its step (KWD in 0.010s; it refuses a session whose total isn't,
 * and accepts lines that aren't, #668), so the sum is rounded up once. The few fils above it go on
 * the last invoice paying a whole off-step balance (a partial amount is always on the step), where
 * they are Card Rounding when it's recorded (#523, #659). Returns the total and each line.
 */
export function roundTotalOnce(
  amounts: number[],
  currency: string,
): { totalMinor: number; lines: number[] } {
  const sum = amounts.reduce((s, a) => s + a, 0);
  const totalMinor = stripeCardCharge(sum, 0, currency).chargeMinor;
  const lines = [...amounts];
  let offStep = -1;
  lines.forEach((a, i) => {
    if (stripeCardCharge(a, 0, currency).chargeMinor !== a) offStep = i;
  });
  if (totalMinor !== sum && offStep >= 0) lines[offStep] += totalMinor - sum;
  return { totalMinor, lines };
}

export type Allocation = { inv: InvoiceRow; amountMinor: number };

export { oneAtATimeAll };

/** The signed-in client's invoices for these tokens, with the amount to pay on each, checked. */
export function allocate(
  ctx: OpContext,
  clientSourceId: string,
  items: z.infer<typeof PortalCheckoutInput>["invoices"],
): Allocation[] {
  const seen = new Set<string>();
  return items.map((item) => {
    const inv = findInvoiceByToken(ctx, item.token);
    // Another client's invoice answers exactly like an unknown one; drafts aren't in the portal.
    if (!inv || inv.clientSourceId !== clientSourceId || isInvoiceDraft(inv))
      throw new OpError(404, "Invoice not found");
    if (seen.has(inv.sourceId))
      throw new OpError(400, "Each invoice can be selected once.", { code: "invalid_selection" });
    seen.add(inv.sourceId);
    if (!isInvoicePayable(inv))
      throw new OpError(409, `Invoice ${inv.invoiceNumber ?? ""} can't be paid online.`.trim(), {
        code: "not_payable",
      });
    const choices = invoicePaymentChoices(ctx, inv);
    let amountMinor = choices.outstandingMinor;
    if (item.amount !== undefined && item.amount !== null && item.amount !== "") {
      const currency = currencyOf(ctx, inv);
      const requested = parseScaled(item.amount, moneyScale(currency));
      const error =
        requested === null
          ? "Enter the amount to pay."
          : // Whole units in JPY or UGX: a fraction is refused, not rounded when charged. KWD keeps 3,
            // and 10.005 USD is refused, not charged as 10.01 (#717).
            moneyAmountProblem(item.amount, currency) ||
            chosenAmountError(choices, Number(requested));
      if (error)
        throw new OpError(400, `Invoice ${inv.invoiceNumber ?? ""}: ${error}`, {
          code: "invalid_amount",
        });
      amountMinor = Number(requested);
    }
    // An amount Stripe can charge in this currency (KWD in 0.010s; a ¥0.50 balance can't be; #523, #508).
    const problem = cardAmountProblem(amountMinor, choices.outstandingMinor, currencyOf(ctx, inv));
    if (problem)
      throw new OpError(problem.status, `Invoice ${inv.invoiceNumber ?? ""}: ${problem.message}`, {
        code: problem.code,
      });
    return { inv, amountMinor };
  });
}

export function currencyOf(ctx: OpContext, inv: InvoiceRow): string {
  return (inv.currencyCode || getBusinessProfile(ctx.db).currency || "USD").toUpperCase();
}

type StoredCheckout = {
  id: string;
  portal?: boolean;
  amount?: string;
  count?: number;
  save_card?: boolean;
  /** When the alarm looks at it in Stripe if no payment was recorded (checkout-reconcile.ts). */
  check_at?: number;
};

function storedCheckout(inv: InvoiceRow): StoredCheckout | null {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const sc = isRecord(raw.stripe_checkout) ? raw.stripe_checkout : null;
  const id = sc ? stringOrNull(sc.id) : null;
  return id ? ({ ...sc, id } as StoredCheckout) : null;
}

/** POST /api/portal/checkout: one Stripe Checkout for several of the signed-in client's invoices. */
export const portalCheckout = defineOp({
  access: "public",
  input: PortalCheckoutInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "portal-checkout", 20);
    const { client, role } = requireFullPortalAccess(ctx);
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe)
      throw new OpError(501, "Online payment is not available.", { code: "payment_unavailable" });
    // Checked before queueing, so a bad request never waits behind another.
    const first = allocate(ctx, client.sourceId, input.invoices);
    const keys = first.map((a) => a.inv.sourceId);
    return oneAtATimeAll(ctx.db, keys, async () => {
      // Read again: a click queued before this one may have changed the invoices.
      const allocations = allocate(ctx, client.sourceId, input.invoices);
      const currencies = new Set(allocations.map((a) => currencyOf(ctx, a.inv)));
      if (currencies.size > 1)
        throw new OpError(400, "Select invoices in one currency at a time.", {
          code: "mixed_currency",
        });
      const currency = [...currencies][0];
      // A currency the Stripe account can't charge: refused before Stripe is asked (#461).
      assertStripeCurrency(ctx, stripe, currency);
      // What Stripe charges: the total rounded up once to a chargeable amount (three KWD 24.691
      // balances: 74.080). Stripe checks only a session's total against the step, not each line
      // (#668, tried in test mode), so the few fils go on one line and are Card Rounding once (#523).
      const { totalMinor, lines } = roundTotalOnce(
        allocations.map((a) => a.amountMinor),
        currency,
      );
      // Only the account holder may change the client's saved method (as Add a payment method): a
      // team member's own card is never kept for AutoPay.
      const saveCard = role === "holder" && clientUsesAutoBill(ctx.db, client.sourceId);
      try {
        // Charge Card PaymentIntents staff left open for a typed card are canceled first, so they
        // can't be paid as well as this Checkout (#558).
        for (const a of allocations) {
          const typed = await settleTypedCharge(
            { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent, stripe },
            a.inv.sourceId,
          );
          if (typed === "recorded")
            throw new OpError(
              409,
              "A payment was just recorded. Refresh the page to see what's still due.",
              { code: "payment_recorded" },
            );
          if (typed === "clearing")
            throw new OpError(
              409,
              "A payment for one of these invoices is already in progress. Refresh the page later to see it.",
              { code: "payment_in_progress" },
            );
        }
        // Checkouts made earlier for these invoices (here or on their own pages), not yet recorded.
        const priors = new Map<string, StoredCheckout[]>();
        for (const a of allocations) {
          const prior = storedCheckout(a.inv);
          if (!prior || isCheckoutRecorded(ctx.sqlite, prior.id)) continue;
          priors.set(prior.id, [...(priors.get(prior.id) ?? []), prior]);
        }
        for (const [id, stored] of priors) {
          // One paid while its webhook was missed is recorded now (checkout-reconcile.ts).
          const settled = await settlePriorCheckout(ctx, stripe, id);
          if (settled.state === "clearing") {
            throw new OpError(
              409,
              "A payment for one of these invoices is already in progress. Refresh the page later to see it.",
              { code: "payment_in_progress" },
            );
          }
          if (settled.state === "recorded") {
            // What's due changed: the client picks again from the updated list.
            throw new OpError(
              409,
              "A payment was just recorded. Refresh the page to see what's still due.",
              { code: "payment_recorded" },
            );
          }
          if (settled.state !== "open") continue;
          const open = settled.session;
          // The same selection, amounts and card saving: send the client back to it.
          const same =
            priors.size === 1 &&
            stored.length === allocations.length &&
            allocations.every((a) => {
              const s = storedCheckout(a.inv);
              return (
                s?.id === id &&
                s.portal === true &&
                s.count === allocations.length &&
                s.amount === formatCurrencyMinor(a.amountMinor, currency) &&
                Boolean(s.save_card) === saveCard
              );
            }) &&
            open.url &&
            open.currency === currency.toLowerCase() &&
            open.amountTotal === toStripeAmount(currencyNumber(totalMinor, currency), currency);
          if (same) return { ok: true as const, url: open.url!, checkoutUrl: open.url! };
          // Otherwise close it, so it can't be paid as well.
          await expireStripeCheckoutSession(stripe, id);
        }

        const profile = getBusinessProfile(ctx.db);
        const base = publicBase(ctx);
        const metadata: Record<string, string> = {
          freshbos_kind: PORTAL_CHECKOUT_KIND,
          client_source_id: client.sourceId,
          invoice_count: String(allocations.length),
          ...(saveCard ? { save_card: "1" } : {}),
        };
        allocations.forEach((a, i) => {
          metadata[`inv_${i}`] =
            `${formatCurrencyMinor(a.amountMinor, currency)}:${a.inv.sourceId}`;
        });
        const create = (lineMinor: number[]) =>
          createStripeCheckoutSession(stripe, {
            amount: currencyNumber(
              lineMinor.reduce((sum, l) => sum + l, 0),
              currency,
            ),
            currency,
            productName: `Invoices${profile.name ? ` — ${profile.name}` : ""}`,
            lineItems: allocations.map((a, i) => ({
              name: `Invoice ${a.inv.invoiceNumber ?? ""}${profile.name ? ` — ${profile.name}` : ""}`.trim(),
              amount: currencyNumber(lineMinor[i], currency),
            })),
            successUrl: `${base}${portalPath(ctx.sqlite, "checkout=success")}`,
            cancelUrl: `${base}${portalPath(ctx.sqlite, "checkout=cancelled")}`,
            customerEmail: prefillEmail(input.email) ?? prefillEmail(client.email),
            locale: stripeCheckoutLocale(clientDocumentLocale(ctx.db, client.sourceId)),
            metadata,
            ...(saveCard
              ? {
                  saveCard: {
                    customerId: getSavedCard(ctx.db, client.sourceId)?.customerId ?? null,
                    payerType: padPayerType(ctx.db, client.sourceId),
                  },
                }
              : {}),
          });
        let session: Awaited<ReturnType<typeof createStripeCheckoutSession>>;
        try {
          session = await create(lines);
        } catch (err) {
          // The total rounded once was only tried in currencies Stripe charges in whole units (ISK,
          // UGX; #668), not KWD's 0.010 steps. Stripe refusing an off-step line: each line rounded up
          // on its own instead, as before, which the payment is recorded from too. Said, to notice.
          const perLine = allocations.map(
            (a) => stripeCardCharge(a.amountMinor, 0, currency).chargeMinor,
          );
          const message = err instanceof Error ? err.message : String(err);
          if (
            perLine.every((l, i) => l === lines[i]) ||
            !/amount|divisible|decimal|precision/i.test(message)
          )
            throw err;
          ctx.services.recordEvent("stripe.checkout_round_once_refused", "client-portal", {
            clientSourceId: client.sourceId,
            currencyCode: currency,
            invoiceCount: allocations.length,
            total: formatCurrencyMinor(totalMinor, currency),
            message: message.slice(0, 300),
          });
          session = await create(perLine);
        }
        // Each invoice points at the new Checkout, so its own Pay button won't start a second one.
        for (const a of allocations) {
          const latest = ctx.db
            .select({ rawJson: invoices.rawJson })
            .from(invoices)
            .where(eq(invoices.sourceId, a.inv.sourceId))
            .get()?.rawJson;
          const stripeCheckout: StoredCheckout = rememberedCheckout({
            id: session.id,
            portal: true,
            amount: formatCurrencyMinor(a.amountMinor, currency),
            count: allocations.length,
            ...(saveCard ? { save_card: true } : {}),
          });
          ctx.db
            .update(invoices)
            .set({
              rawJson: { ...(isRecord(latest) ? latest : {}), stripe_checkout: stripeCheckout },
            })
            .where(eq(invoices.sourceId, a.inv.sourceId))
            .run();
        }
        // If its webhook never comes, the alarm reads the session from Stripe (checkout-reconcile.ts).
        await ctx.services.scheduleAlarm?.(Date.now() + FIRST_CHECK_MS);
        ctx.services.recordEvent("client_portal.checkout_started", "client-portal", {
          clientSourceId: client.sourceId,
          invoiceCount: allocations.length,
          amount: formatCurrencyMinor(totalMinor, currency),
          currencyCode: currency,
        });
        return { ok: true as const, url: session.url, checkoutUrl: session.url };
      } catch (err) {
        if (err instanceof OpError) throw err;
        throw checkoutFailure(ctx, err, { clientSourceId: client.sourceId });
      }
    });
  },
});

/** The invoices and amounts a portal Checkout paid, from its metadata. Null when malformed. */
export function portalAllocations(
  meta: Record<string, unknown>,
  /** The Checkout's currency: amounts come back at its scale (thousandths for KWD). */
  currency?: string | null,
): Array<{ invoiceSourceId: string; amountMinor: number }> | null {
  const count = Number(meta.invoice_count);
  if (!Number.isInteger(count) || count < 1 || count > MAX_PORTAL_INVOICES) return null;
  const out: Array<{ invoiceSourceId: string; amountMinor: number }> = [];
  for (let i = 0; i < count; i++) {
    const value = typeof meta[`inv_${i}`] === "string" ? (meta[`inv_${i}`] as string) : "";
    const sep = value.indexOf(":");
    if (sep <= 0) return null;
    const amountMinor = currencyMinor(value.slice(0, sep), currency);
    const invoiceSourceId = value.slice(sep + 1);
    if (!invoiceSourceId || !(amountMinor > 0)) return null;
    out.push({ invoiceSourceId, amountMinor });
  }
  return out;
}

/**
 * Records a paid portal Checkout: one payment (and one Stripe order) per invoice. The caller runs
 * it inside the webhook's transaction, after the once-only event marker.
 */
export function recordPortalInvoicesPayment(
  ctx: CheckoutRecorder,
  args: {
    session: Record<string, any>;
    eventId: string | null;
    currency: string;
    amountMinor: number;
    savedCard: SavedCardDetails | null;
    /** Told about the saved method the new card replaced, to detach it in Stripe afterwards. */
    onReplaced?: (clientSourceId: string, card: SavedCardRow) => void;
  },
) {
  const { db, services } = ctx;
  const { session, currency } = args;
  const meta = isRecord(session.metadata) ? session.metadata : {};
  const sessionId = String(session.id ?? "");
  const allocations = portalAllocations(meta, currency);
  if (!allocations) throw new OpError(400, "Malformed portal payment metadata");
  const sum = allocations.reduce((s, a) => s + a.amountMinor, 0);
  // The total rounded up once (roundTotalOnce, #659, #668); Checkouts made before that rounded each
  // invoice's line up to what Stripe can charge (KWD in 0.010s). Whichever was paid, each invoice gets
  // its line, and the fils above a balance are Card Rounding (#523).
  const charges = allocations.map((a) => stripeCardCharge(a.amountMinor, 0, currency).chargeMinor);
  const charged = charges.reduce((s, c) => s + c, 0);
  // The portal's saved-method charge rounds the total once (#659): the few fils above the sum are
  // Card Rounding once, on an invoice paying its whole (off-step) balance.
  const once = roundTotalOnce(
    allocations.map((a) => a.amountMinor),
    currency,
  );
  if (sum === args.amountMinor) {
    // Charged exactly: each invoice gets its line.
  } else if (once.totalMinor === args.amountMinor)
    allocations.forEach((a, i) => (a.amountMinor = once.lines[i]));
  else if (charged === args.amountMinor)
    allocations.forEach((a, i) => (a.amountMinor = charges[i]));
  else {
    // Never happens for a Checkout Freshbos made; record what each invoice was charged, and say so.
    services.recordEvent("stripe.portal_amount_mismatch", "stripe-webhook", {
      checkoutSessionId: sessionId,
      charged: formatCurrencyMinor(args.amountMinor, currency),
      allocated: formatCurrencyMinor(sum, currency),
      currencyCode: currency,
    });
  }
  const profile = getBusinessProfile(db);
  const today = todayISO(profile.timezone);
  const chargeRef = String(session.payment_intent ?? sessionId);
  const rows = allocations.map((a) => {
    const inv = db.select().from(invoices).where(eq(invoices.sourceId, a.invoiceSourceId)).get();
    if (!inv) throw new OpError(404, "Invoice not found");
    return { inv, amountMinor: a.amountMinor };
  });
  const clientSourceId = stringOrNull(meta.client_source_id) ?? rows[0].inv.clientSourceId ?? null;
  // One charge for several invoices: one owner email and one client receipt for all of them (#721).
  const shared = rows.length > 1;
  const paid: Array<{ invoiceSourceId: string; paymentSourceId: string; amount: string }> = [];
  rows.forEach(({ inv, amountMinor }, i) => {
    const amountText = formatCurrencyMinor(amountMinor, currency);
    const audit = trackAutomaticChanges(db);
    audit.watch("invoices", inv.sourceId);
    const recorded = recordGatewayInvoicePayment(db, services.recordEvent, "stripe-webhook", {
      inv,
      amountMinor,
      currency,
      date: today,
      // A saved bank account names its method; a Checkout doesn't.
      type: paymentTypeFor(stringOrNull(meta.payment_method_type)),
      gateway: "Stripe",
      transactionId: chargeRef,
      note: `Paid online with ${rows.length} invoice${rows.length === 1 ? "" : "s"} in the client portal (Stripe ${chargeRef})`,
    });
    // An invoice deleted since the client paid: its share is the client's credit.
    if (recorded.kind === "credit") return;
    const payment = recorded.payment;
    if (recorded.rounding) audit.created("otherIncomes", recorded.rounding.sourceId);
    db.insert(onlinePaymentOrders)
      .values({
        sourceId: `stripe-${sessionId}-${i}`,
        paymentSourceId: String(payment.sourceId),
        invoiceSourceId: inv.sourceId,
        clientSourceId: inv.clientSourceId,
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
          event_id: args.eventId,
          // One Stripe charge paid several invoices: see refunds.ts.
          shared_charge: true,
          invoice_count: rows.length,
          charged_total: formatCurrencyMinor(args.amountMinor, currency),
        },
      })
      .onConflictDoNothing()
      .run();
    audit.created("payments", payment.sourceId);
    audit.record(services.recordEvent, "Stripe", "stripe-webhook");
    services.recordEvent("invoice.paid", "stripe-webhook", {
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      organization: inv.organization,
      paymentSourceId: String(payment.sourceId),
      amount: amountText,
      currencyCode: currency,
      portal: true,
      ...(shared ? { sharedCharge: chargeRef } : {}),
    });
    paid.push({
      invoiceSourceId: inv.sourceId,
      paymentSourceId: String(payment.sourceId),
      amount: amountText,
    });
  });
  if (shared && paid.length > 0)
    services.recordEvent(SHARED_CHARGE_PAID_EVENT, "stripe-webhook", {
      chargeRef,
      clientSourceId,
      currencyCode: currency,
      amount: formatCurrencyMinor(
        paid.reduce((sum, x) => sum + currencyMinor(x.amount, currency), 0),
        currency,
      ),
      invoices: paid,
    });
  if (args.savedCard && clientSourceId) {
    const previous = storeSavedCard(db, clientSourceId, args.savedCard);
    if (previous) args.onReplaced?.(clientSourceId, previous);
    services.recordEvent("clients.card_saved", "stripe-webhook", {
      clientSourceId,
      card: cardLabel(args.savedCard),
      ...(previous ? { replaced: cardLabel(previous) } : {}),
    });
  }
  return { ok: true as const, invoices: rows.length };
}

// ---------------------------------------------------------------------------
// Saved card
// ---------------------------------------------------------------------------

/** GET /api/portal/saved-card: the card saved for the signed-in client (brand, last 4, expiry). */
export const portalSavedCard = defineOp({
  access: "public",
  run: (ctx) => {
    publicRateLimit(ctx, "portal-card", 60);
    const { client, role } = requireFullPortalAccess(ctx);
    const card = getSavedCard(ctx.db, client.sourceId);
    return {
      ok: true as const,
      data: card ? savedCardDto(card) : null,
      autoBill: clientUsesAutoBill(ctx.db, client.sourceId),
      // The account holder can add or update a payment method without paying (card-setup.ts).
      // Not when the Stripe account can't charge the client's currency (a KWD client): a saved card
      // could never pay their invoices.
      canAdd:
        role === "holder" &&
        onlinePaymentProviders(
          ctx,
          (client.currencyCode || getBusinessProfile(ctx.db).currency || "USD").toUpperCase(),
        ).stripe,
      verifying: hasVerifyingSetup(ctx.db, client.sourceId),
    };
  },
});

/** DELETE /api/portal/saved-card: the client removes their saved card (detached in Stripe too). */
export const portalRemoveSavedCard = defineOp({
  access: "public",
  run: async (ctx) => {
    publicRateLimit(ctx, "portal-card-remove", 10);
    const { client, session, role } = requireFullPortalAccess(ctx);
    // Turning off the client's automatic payments is for the client, not a team member they invited.
    if (role !== "holder")
      throw new OpError(403, "Only the account holder can remove the saved card.", {
        code: "not_account_holder",
      });
    const card = getSavedCard(ctx.db, client.sourceId);
    if (!card) throw new OpError(404, "No saved card");
    const stripe = getStripeConfig(ctx);
    if (stripe) {
      try {
        await detachStripePaymentMethod(stripe, card.paymentMethodId);
      } catch (err) {
        ctx.services.recordEvent("stripe.card_remove_failed", "client-portal", {
          clientSourceId: client.sourceId,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
        });
        throw new OpError(502, "The card couldn't be removed. Please try again later.", {
          code: "card_remove_failed",
        });
      }
    }
    // Only this card: a new one saved while Stripe answered stays.
    const current = getSavedCard(ctx.db, client.sourceId);
    if (current?.paymentMethodId === card.paymentMethodId) deleteSavedCard(ctx.db, client.sourceId);
    ctx.services.recordEvent("clients.card_removed", "client-portal", {
      clientSourceId: client.sourceId,
      card: cardLabel(card),
      removedBy: session.email,
      stripeDetached: Boolean(stripe),
    });
    return { ok: true as const };
  },
});

export const clientPortalPayOps = {
  "portal.checkout": portalCheckout,
  "portal.savedCard": portalSavedCard,
  "portal.removeSavedCard": portalRemoveSavedCard,
} as const;
