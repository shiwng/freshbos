/**
 * The virtual terminal (FreshBooks Advanced Payments → Charge Card,
 * https://support.freshbooks.com/hc/en-us/articles/360007126671), owners and admins only:
 *
 * - GET  /api/invoices/:sourceId/charge: whether it's available (Stripe ready and a publishable key
 *   in Settings → Payments), the publishable key, what's due and the currency.
 * - POST /api/invoices/:sourceId/charge: a card PaymentIntent for the amount (up to what's due),
 *   optionally set up to save the card for AutoPay → its client secret, which the browser confirms
 *   with Stripe Elements. The card is entered in Stripe's field and goes straight to Stripe.
 * - POST /api/invoices/:sourceId/charge with useSavedMethod: charges the client's saved card or bank
 *   account (AutoPay's, src/server/payments/saved-cards.ts) off-session, like FreshBooks' Charge Card
 *   with a card on file. A card that succeeds is recorded straight away; a bank debit is "processing"
 *   until Stripe's webhook, and the invoice's pay link is off meanwhile. A bank that wants the client
 *   to confirm (SCA, authentication_required) or a decline is answered in the modal: nothing charged.
 * - POST /api/invoices/:sourceId/charge/confirm: reads the PaymentIntent back from Stripe and records
 *   the payment if it succeeded (the webhook does the same; whichever is first records it, once).
 */
import { stripeCurrencyProblem } from "../payments/stripe-currencies";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { clients, invoices } from "../../db/schema";
import {
  cardAmountProblem,
  stripeCardCharge,
  stripeMinimumChargeMinor,
} from "../../shared/gateway-amounts";
import { currencyMinor, formatCurrencyMinor, moneyAmountProblem } from "../../shared/money";
import { isRecord, stringOrNull } from "../app-helpers";
import {
  cardChargeStateOf,
  cardLabel,
  claimSavedCharge,
  forgetMethodWithoutMandate,
  getSavedCard,
  isSameSavedCharge,
  isSavedCardExpired,
  paypalCaptureUnknown,
  savedCardDto,
  savedChargePending,
  updateOwnCardCharge,
} from "../payments/saved-cards";
import type { SavedCardRow } from "../payments/saved-cards";
import { oneAtATime } from "../payments/charge-lock";
import {
  recordVirtualTerminalPayment,
  setTypedCharge,
  settleTypedCharge,
  VIRTUAL_TERMINAL_KIND,
} from "../payments/virtual-terminal";
import { settlePriorCheckout } from "../payments/checkout-reconcile";
import {
  reconcileSavedCharge,
  SAVED_CHARGE_FIRST_CHECK_MS,
} from "../payments/saved-charge-reconcile";
import type { SavedChargeOutcome } from "../payments/saved-charge-reconcile";
import {
  chargeSavedCardPatiently,
  expireStripeCheckoutSession,
  createCardPaymentIntent,
  isBankMethodType,
  createStripeCustomer,
  getStripePaymentIntentFull,
  savedMethodFromPaymentIntent,
  stripeObjectOfOtherBusiness,
} from "../stripe";
import { isDraftInvoice } from "../repositories/resources";
import { sessionOf } from "./domain-shared";
import {
  getStripeCheckoutConfig,
  getStripePublishableKey,
  invoiceOutstandingMinor,
  settingsOf,
} from "./public-shared";
import { assertVisible } from "./record-scope";
import type { StripeConfig } from "../stripe";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import { perDatabase } from "../runtime/per-database";

export const ChargeInfoInput = z.object({ sourceId: z.string().min(1).max(200) });
export const ChargeInput = ChargeInfoInput.extend({
  amount: z
    .union([z.string().max(40), z.number()])
    .optional()
    .nullable(),
  saveCard: z.boolean().optional(),
  /** Charge the client's saved card or bank account instead of a card typed into Stripe's field. */
  useSavedMethod: z.boolean().optional(),
  /** Made once per Charge card form: a retried request gets the same PaymentIntent back. */
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
});
export const ChargeConfirmInput = ChargeInfoInput.extend({
  paymentIntentId: z.string().regex(/^pi_[A-Za-z0-9]{1,80}$/),
});

function requireAdmin(ctx: OpContext) {
  const role = sessionOf(ctx).member.role;
  if (role !== "owner" && role !== "admin")
    throw new OpError(403, "Only owners and admins can charge a client's card");
}

function loadInvoice(ctx: OpContext, sourceId: string) {
  const inv = ctx.db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
  // Deleted invoices can't be charged; archived ones are still owed and can (#217, #342).
  if (!inv || inv.visibilityState === 1) throw new OpError(404, "Invoice not found");
  assertVisible(ctx, "invoices", inv);
  return inv;
}

function draftChargeMessage(inv: InvoiceRow): string {
  return `Invoice #${inv.invoiceNumber || inv.sourceId} is a draft. Send or mark the invoice as sent first, then charge a card.`;
}

function assertNotDraftForCharge(inv: InvoiceRow) {
  if (isDraftInvoice(inv))
    throw new OpError(409, draftChargeMessage(inv), { code: "invoice_draft" });
}

export const info = defineOp({
  access: "session",
  input: ChargeInfoInput,
  run: (ctx, { sourceId }) => {
    requireAdmin(ctx);
    const inv = loadInvoice(ctx, sourceId);
    const draft = isDraftInvoice(inv);
    const draftReason = draft ? draftChargeMessage(inv) : null;
    const stripe = getStripeCheckoutConfig(ctx);
    // The Stripe account can't charge the invoice's currency (#461): Charge card isn't offered.
    const currencyProblem = stripeCurrencyProblem(
      ctx.db,
      stripe,
      inv.currencyCode || settingsOf(ctx).business?.currency || "USD",
    );
    const key = getStripePublishableKey(ctx);
    const saved = stripe ? getSavedCard(ctx.db, inv.clientSourceId) : null;
    const pending = savedChargePending(inv);
    const last = cardChargeStateOf(inv);
    return {
      ok: true as const,
      data: {
        // A saved method can be charged without Stripe.js, so without the publishable key too.
        available: !draft && Boolean(stripe && (key || saved)) && !currencyProblem,
        reason: draftReason
          ? draftReason
          : !stripe
            ? "Set up Stripe in Settings → Payments first."
            : currencyProblem
              ? currencyProblem
              : !key && !saved
                ? "Add your Stripe publishable key in Settings → Payments to charge cards here."
                : null,
        /** A new card can be typed in (Stripe Elements needs the publishable key). */
        canEnterCard: !draft && Boolean(stripe && key),
        enterCardReason: draftReason
          ? draftReason
          : stripe && !key
            ? "Add your Stripe publishable key in Settings → Payments to enter a new card."
            : null,
        /** The client's card or bank account on file (FreshBooks: saved under the client's details). */
        savedMethod: saved ? { ...savedCardDto(saved), expired: isSavedCardExpired(saved) } : null,
        /** A saved method is being charged for this invoice (AutoPay or Charge Card): wait for it. */
        pendingCharge: pending,
        /** A saved bank debit from Charge Card that failed after it was made. */
        lastFailure:
          last?.status === "failed"
            ? { card: last.card, amount: last.amount, message: last.message ?? null, at: last.at }
            : null,
        publishableKey: stripe ? key : null,
        outstanding: formatCurrencyMinor(invoiceOutstandingMinor(inv), inv.currencyCode),
        currencyCode: (
          inv.currencyCode ||
          settingsOf(ctx).business?.currency ||
          "USD"
        ).toUpperCase(),
        canSaveCard: Boolean(inv.clientSourceId),
      },
    };
  },
});

export const create = defineOp({
  access: "session",
  input: ChargeInput,
  run: async (ctx, input) => {
    requireAdmin(ctx);
    assertNotDraftForCharge(loadInvoice(ctx, input.sourceId));
    // One charge at a time per invoice, with Checkout, the portal and AutoPay (#558).
    return oneAtATime(ctx.db, input.sourceId, () => createCharge(ctx, input));
  },
});

async function createCharge(ctx: OpContext, input: z.infer<typeof ChargeInput>) {
  const { sourceId, amount, saveCard, requestId } = input;
  // Read inside the hold: a charge or payment queued before this one may have changed it.
  const inv = loadInvoice(ctx, sourceId);
  assertNotDraftForCharge(inv);
  const stripe = getStripeCheckoutConfig(ctx);
  // The Stripe account can't charge the invoice's currency (#461): say so before asking Stripe.
  const currencyProblem = stripeCurrencyProblem(
    ctx.db,
    stripe,
    inv.currencyCode || settingsOf(ctx).business?.currency || "USD",
  );
  if (currencyProblem) throw new OpError(409, currencyProblem, { code: "currency_unsupported" });
  if (input.useSavedMethod) {
    if (!stripe) throw new OpError(409, "Charging a card needs Stripe in Settings → Payments.");
    return chargeSavedMethod(ctx, stripe, inv, amount, requestId, staffActor(sessionOf(ctx)));
  }
  const key = getStripePublishableKey(ctx);
  if (!stripe || !key)
    throw new OpError(
      409,
      "Charging a card needs Stripe and its publishable key in Settings → Payments.",
    );
  if (savedChargePending(inv))
    throw new OpError(409, "The client's saved payment method is being charged for this invoice.");
  if (paypalCaptureUnknown(inv))
    throw new OpError(
      409,
      "A PayPal payment for this invoice is being confirmed with PayPal. Try again in a few minutes.",
      { code: "payment_in_progress" },
    );
  const save = Boolean(saveCard && inv.clientSourceId);
  const currency = (inv.currencyCode || settingsOf(ctx).business?.currency || "USD").toUpperCase();
  const { amountMinor, chargeText } = chargeAmountMinor(inv, amount, currency);
  const idempotencyKey = `freshbos-vt-${inv.sourceId}-${requestId}-${amountMinor}-${save ? 1 : 0}`;
  // Nothing else may be paid alongside it: the client's open Checkout is closed, and a typed-card
  // PaymentIntent from another Charge Card form (another tab, another amount) is canceled.
  await closeOtherPayments(ctx, stripe, inv, { keepTypedKey: idempotencyKey });
  const auth = sessionOf(ctx);
  let customerId: string | null = null;
  try {
    if (save && inv.clientSourceId) {
      customerId = getSavedCard(ctx.db, inv.clientSourceId)?.customerId ?? null;
      if (!customerId) {
        const client = ctx.db
          .select()
          .from(clients)
          .where(eq(clients.sourceId, inv.clientSourceId))
          .get();
        customerId = await createStripeCustomer(stripe, {
          name:
            client?.organization ||
            [client?.firstName, client?.lastName].filter(Boolean).join(" ") ||
            null,
          email: client?.email || null,
          idempotencyKey: `freshbos-customer-${inv.clientSourceId}`,
          metadata: { freshbos_client_source_id: inv.clientSourceId },
        });
      }
    }
    const intent = await createCardPaymentIntent(stripe, {
      amount: chargeText,
      currency,
      customerId,
      saveCard: save,
      description: `Invoice ${inv.invoiceNumber ?? inv.sourceId}`,
      idempotencyKey,
      metadata: {
        freshbos_kind: VIRTUAL_TERMINAL_KIND,
        invoice_source_id: inv.sourceId,
        charged_by: chargedBy(auth),
        // Who charged it: they aren't told about their own payment, even when the webhook records it (#762).
        charged_by_user: auth.userSourceId,
        ...(save ? { save_card: "1" } : {}),
      },
    });
    // Open until staff confirm it in the browser: whatever else charges the invoice cancels it first
    // (#558). Set with no await since the checks above, while the invoice is held.
    setTypedCharge(ctx.db, inv.sourceId, { paymentIntentId: intent.id, key: idempotencyKey });
    ctx.services.recordEvent("invoice.card_charge_started", "domain-api", {
      userSourceId: auth.userSourceId,
      invoiceSourceId: inv.sourceId,
      amount: chargeText,
      currencyCode: currency,
      saveCard: save,
    });
    return {
      ok: true as const,
      data: {
        paymentIntentId: intent.id,
        clientSecret: intent.clientSecret,
        publishableKey: key,
        amount: chargeText,
        currencyCode: currency,
      },
    };
  } catch (err) {
    throw new OpError(502, err instanceof Error ? err.message : "Stripe couldn't start the charge");
  }
}

type InvoiceRow = typeof invoices.$inferSelect;
type ChargeAuth = ReturnType<typeof sessionOf>;

/**
 * The amount to charge: what's due when blank, never more than that. `chargeText` is what Stripe is
 * asked for: the amount rounded up to a step Stripe charges exactly (KWD 24.696 → 24.700, #523), the
 * few fils above the balance being Card Rounding income when the payment is recorded. An amount
 * Stripe can't charge exactly is refused here, before Stripe is asked, as in Checkout, the client
 * portal and AutoPay (#508, #543): a partial KWD 10.005, or a ¥8,765.50 balance.
 */
function chargeAmountMinor(
  inv: InvoiceRow,
  amount: string | number | null | undefined,
  currency: string,
): { amountMinor: number; chargeText: string } {
  const outstandingMinor = invoiceOutstandingMinor(inv);
  if (outstandingMinor <= 0) throw new OpError(409, "This invoice has nothing left to pay.");
  const typed = !(amount === undefined || amount === null || amount === "");
  // The same rule as a payment: 2 decimals, and whole units in JPY or UGX.
  const problem = typed ? moneyAmountProblem(amount, inv.currencyCode) : null;
  if (problem) throw new OpError(400, problem);
  const amountMinor = typed ? currencyMinor(amount, inv.currencyCode) : outstandingMinor;
  if (!(amountMinor > 0)) throw new OpError(400, "Enter an amount greater than 0");
  if (amountMinor > outstandingMinor)
    throw new OpError(
      400,
      // Also a dialog opened before another payment (#829): it shows what's due now.
      `This invoice has ${formatCurrencyMinor(outstandingMinor, inv.currencyCode)} ${inv.currencyCode || currency} due now. Check the amount and try again.`,
    );
  // Staff get the next step (record the fraction, or charge the whole units first), not the client's
  // "contact the business" (#545).
  const step = cardAmountProblem(amountMinor, outstandingMinor, currency, "stripe", "staff");
  if (step) throw new OpError(step.status, step.message, { code: step.code });
  // Stripe's smallest charge in the currency, as on the pay page (#764): $0.49 is refused here, not
  // by Stripe after the card is entered.
  const minimumMinor = stripeMinimumChargeMinor(inv.currencyCode || currency);
  if (amountMinor < minimumMinor)
    throw new OpError(
      400,
      `Stripe can't charge less than ${formatCurrencyMinor(minimumMinor, inv.currencyCode || currency)} ${currency}. Record the payment instead.`,
      { code: "amount_too_small" },
    );
  const chargeMinor = stripeCardCharge(amountMinor, 0, currency).chargeMinor;
  return { amountMinor, chargeText: formatCurrencyMinor(chargeMinor, currency) };
}

/**
 * A Stripe Checkout the client opened for this invoice (its share page or the portal) is closed before
 * staff charge it, as AutoPay retries do: otherwise the client could finish it and pay twice (#344).
 * One the client already paid is recorded now and the charge is refused.
 */
export async function closeClientCheckout(ctx: OpContext, stripe: StripeConfig, inv: InvoiceRow) {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const checkoutId = isRecord(raw.stripe_checkout) ? stringOrNull(raw.stripe_checkout.id) : null;
  if (!checkoutId) return;
  const recorder = { db: ctx.db, sqlite: ctx.sqlite, services: ctx.services };
  const unreachable = () =>
    new OpError(
      502,
      "Stripe couldn't be reached to close the client's open payment page. Try again.",
    );
  let settled: Awaited<ReturnType<typeof settlePriorCheckout>>;
  try {
    settled = await settlePriorCheckout(recorder, stripe, checkoutId);
  } catch {
    throw unreachable();
  }
  let expireFailed = false;
  if (settled.state === "open") {
    try {
      await expireStripeCheckoutSession(stripe, checkoutId);
    } catch {
      expireFailed = true;
      // Stripe refuses to expire a session the client finished meanwhile: read it again to tell
      // that apart from Stripe not answering (#659).
    }
    try {
      settled = await settlePriorCheckout(recorder, stripe, checkoutId);
    } catch {
      throw unreachable();
    }
  }
  if (settled.state === "recorded")
    throw new OpError(
      409,
      "The client just paid this invoice online. Reload the invoice to see the payment.",
      { code: "paid_online" },
    );
  // A bank debit from the client's Checkout: nothing is recorded until it clears (#659).
  if (settled.state === "clearing")
    throw new OpError(
      409,
      "The client paid this invoice by bank debit, and it's still clearing. The payment shows on the invoice once it clears, usually in a few business days.",
      { code: "payment_clearing" },
    );
  if (settled.state === "open") {
    if (expireFailed) throw unreachable();
    throw new OpError(
      409,
      "The client has this invoice open in Stripe Checkout. Try again in a moment.",
    );
  }
}

/**
 * Everything else that could still take money for the invoice is closed before a charge: the client's
 * open Checkout (closeClientCheckout) and a Charge Card PaymentIntent left open for a typed card
 * (canceled in Stripe, #558). One that already went through is recorded and the charge is refused
 * (409, code paid_online); one still going through refuses it too. Call it while holding the invoice.
 */
export async function closeOtherPayments(
  ctx: OpContext,
  stripe: StripeConfig,
  inv: InvoiceRow,
  opts: { keepTypedKey?: string } = {},
) {
  await closeClientCheckout(ctx, stripe, inv);
  let typed: Awaited<ReturnType<typeof settleTypedCharge>>;
  try {
    typed = await settleTypedCharge(
      { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent, stripe },
      inv.sourceId,
      { keepKey: opts.keepTypedKey },
    );
  } catch {
    throw new OpError(
      502,
      "Stripe couldn't be reached to cancel the card charge started for this invoice. Try again.",
    );
  }
  if (typed === "recorded")
    throw new OpError(
      409,
      "A card charge for this invoice just went through. Reload the invoice.",
      {
        code: "paid_online",
      },
    );
  if (typed === "clearing")
    throw new OpError(409, "A card charge for this invoice is going through. Try again shortly.", {
      code: "payment_in_progress",
    });
}

function chargedBy(auth: ChargeAuth): string {
  return (auth.member.fullName || auth.member.email || "staff").slice(0, 100);
}

/** Who charges a saved method: staff with Charge Card, or the client in their portal (#553). */
export type SavedChargeActor = {
  /** In the PaymentIntent's metadata and the payment's note ("Saved card charged by …"). */
  chargedBy: string;
  /** The events' source. */
  source: string;
  /** Added to the events: who started it. */
  fields: Record<string, unknown>;
  /** Stripe idempotency key prefix: one per place a charge starts. */
  keyPrefix: string;
  /** Shown when the bank wants the cardholder to confirm the payment themselves (SCA). */
  scaMessage: string;
};

function staffActor(auth: ChargeAuth): SavedChargeActor {
  return {
    chargedBy: chargedBy(auth),
    source: "domain-api",
    fields: { userSourceId: auth.userSourceId },
    keyPrefix: "freshbos-vt-saved",
    scaMessage:
      "The client's bank wants them to confirm this payment themselves. Send them the invoice so they can pay it with the card.",
  };
}

/** Invoices whose saved method is being charged by this Durable Object right now (per database). */
const inFlightOf = perDatabase(() => new Set<string>());

export type SavedChargeResult =
  /** Charged and recorded (a card), or Stripe has it and its webhook records it. */
  | { status: "succeeded"; recorded: boolean; paymentIntentId: string }
  /** A bank debit: it settles in a few business days (payment_intent.succeeded). */
  | { status: "processing"; paymentIntentId: string }
  /** The client's bank wants them to confirm the payment (SCA): send them the invoice to pay. */
  | { status: "requires_authentication"; message: string; paymentIntentId: string | null }
  | { status: "declined"; message: string; code: string | null; paymentIntentId: string | null };

/**
 * Charge Card with the client's saved method (FreshBooks: a saved card "can be used to pay for future
 * invoices", https://support.freshbooks.com/hc/en-us/articles/360007126671). Off-session, with an
 * idempotency key per invoice, form and amount: a double click or a retried request is one charge.
 * The invoice is marked pending first (Stripe's webhook can arrive before its answer), which also
 * turns its pay link off and stops another charge until this one is settled.
 */
export async function chargeSavedMethod(
  ctx: OpContext,
  stripe: StripeConfig,
  invoice: InvoiceRow,
  amount: string | number | null | undefined,
  requestId: string,
  actor: SavedChargeActor,
  /** Closes whatever else could be paid for the invoice (default: closeOtherPayments). */
  closeOthers: (inv: InvoiceRow) => Promise<void> = (inv) => closeOtherPayments(ctx, stripe, inv),
): Promise<{ ok: true; data: SavedChargeResult & { card: string; amount: string } }> {
  // Read fresh: the caller's row may be from before an await.
  const inv =
    ctx.db.select().from(invoices).where(eq(invoices.sourceId, invoice.sourceId)).get() ?? invoice;
  assertNotDraftForCharge(inv);
  const found = getSavedCard(ctx.db, inv.clientSourceId);
  if (!found)
    throw new OpError(
      409,
      "This client has no saved card or bank account. Use a different card, or use Request card details on the client's page.",
    );
  const card: SavedCardRow = found;
  if (isSavedCardExpired(card))
    throw new OpError(
      409,
      `${cardLabel(card)} has expired. Use a different card, or ask the client to update it.`,
    );
  const currency = (inv.currencyCode || settingsOf(ctx).business?.currency || "USD").toUpperCase();
  // What Stripe charges (KWD 24.696 → 24.700): what staff see and what the debit's state says.
  const { amountMinor, chargeText: amountText } = chargeAmountMinor(inv, amount, currency);
  const prior = cardChargeStateOf(inv);
  // A retried request continues its own charge only for the same amount: Stripe's key carries the
  // amount, so another amount would be a second charge while the first may have gone through (#895).
  const sameRequest = isSameSavedCharge(inv, { requestId, amount: amountText });
  const busy = () =>
    prior?.status === "pending" && prior.requestId === requestId && !sameRequest
      ? new OpError(
          409,
          `The charge of ${prior.amount} from this form isn't settled yet, so another amount can't be charged. Use Check with Stripe in Charge Card first, or charge ${prior.amount} again.`,
          { code: "payment_in_progress" },
        )
      : new OpError(
          409,
          "The client's saved payment method is already being charged for this invoice.",
        );
  // A charge waiting on Stripe's answer (a double click): one request at a time per invoice.
  const inFlight = inFlightOf(ctx.db);
  if (inFlight.has(inv.sourceId) || (savedChargePending(inv) && !sameRequest)) throw busy();
  const label = cardLabel(card);
  const method = isBankMethodType(card.methodType) ? ("bank" as const) : ("card" as const);
  const state = {
    status: "pending" as const,
    requestId,
    card: label,
    method,
    amount: amountText,
    paymentIntentId: prior && sameRequest ? prior.paymentIntentId : null,
    customerId: card.customerId,
  };
  // Claimed before any await (#597, #619): from here nothing else can start a charge on the invoice,
  // and Stripe's webhook, which can arrive before its answer, finds it pending.
  if (claimSavedCharge(ctx.db, [{ invoiceSourceId: inv.sourceId, state }])) throw busy();
  inFlight.add(inv.sourceId);
  try {
    try {
      await closeOthers(inv);
    } catch (err) {
      // Nothing was charged: the claim is let go.
      updateOwnCardCharge(ctx.db, inv.sourceId, requestId, null);
      throw err;
    }
    return await runSavedCharge();
  } finally {
    inFlight.delete(inv.sourceId);
  }

  async function runSavedCharge(): Promise<{
    ok: true;
    data: SavedChargeResult & { card: string; amount: string };
  }> {
    ctx.services.recordEvent("invoice.card_charge_started", actor.source, {
      ...actor.fields,
      invoiceSourceId: inv.sourceId,
      amount: amountText,
      currencyCode: currency,
      savedMethod: label,
    });
    const charge = () =>
      chargeSavedCardPatiently(stripe, {
        amount: amountText,
        currency,
        customerId: card.customerId,
        paymentMethodId: card.paymentMethodId,
        methodType: card.methodType,
        mandateId: card.mandateId,
        description: `Invoice ${inv.invoiceNumber ?? inv.sourceId}`,
        idempotencyKey: `${actor.keyPrefix}-${inv.sourceId}-${requestId}-${amountMinor}`,
        metadata: {
          freshbos_kind: VIRTUAL_TERMINAL_KIND,
          invoice_source_id: inv.sourceId,
          charged_by: actor.chargedBy,
          saved_method: "1",
          payment_method_type: card.methodType ?? "card",
          // Lets Stripe's webhook, when it comes before this answer, clear this charge's state.
          request_id: requestId,
          // The client paid in the portal, not staff: the owner hears about it (#697).
          ...(actor.source === "client-portal" ? { client_portal: "1" } : {}),
          // The staff member who charged it is not told about their own payment (#762).
          ...(typeof actor.fields.userSourceId === "string"
            ? { charged_by_user: actor.fields.userSourceId }
            : {}),
        },
      });
    // A lost answer isn't a decline: asking again with the same key returns the first charge.
    const result = await charge();
    if (result.outcome === "failed" && result.code === "network_error") {
      // Still unknown: it stays pending (no pay link, no second charge) until Stripe's webhook says,
      // or the alarm asks Stripe about it (../payments/saved-charge-reconcile.ts). Stripe said it
      // was still making it: it's never cleared for not being found.
      updateOwnCardCharge(ctx.db, inv.sourceId, requestId, {
        stripeHasIt: result.stripeHasIt === true,
        replay: result.replay ?? null,
      });
      await ctx.services.scheduleAlarm?.(Date.now() + SAVED_CHARGE_FIRST_CHECK_MS);
      throw new OpError(
        502,
        "Stripe couldn't be reached, so it's not known yet whether the client was charged. Freshbos checks with Stripe again shortly; or check the payment in Stripe, then use Check with Stripe in Charge Card.",
      );
    }
    const data = { card: label, amount: amountText };
    if (result.outcome === "started") {
      if (result.status === "processing") {
        updateOwnCardCharge(ctx.db, inv.sourceId, requestId, {
          paymentIntentId: result.paymentIntentId,
        });
        return {
          ok: true,
          data: { ...data, status: "processing", paymentIntentId: result.paymentIntentId },
        };
      }
      // Only this charge's own state: one Stripe's webhook already recorded (and cleared) stays cleared.
      updateOwnCardCharge(ctx.db, inv.sourceId, requestId, {
        paymentIntentId: result.paymentIntentId,
      });
      // Succeeded: record it now from Stripe's copy (the webhook records it if this read fails).
      let recorded = false;
      try {
        const intent = await getStripePaymentIntentFull(stripe, result.paymentIntentId);
        if (intent)
          recorded = await recordVirtualTerminalPayment(
            { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent, stripe },
            intent,
            null,
            "domain-api",
          );
      } catch {
        // payment_intent.succeeded records it.
      }
      return {
        ok: true,
        data: { ...data, status: "succeeded", recorded, paymentIntentId: result.paymentIntentId },
      };
    }
    // Nothing was charged: the invoice can be paid again.
    updateOwnCardCharge(ctx.db, inv.sourceId, requestId, null);
    if (result.code === "mandate_missing")
      forgetMethodWithoutMandate(
        ctx.db,
        inv.clientSourceId,
        card.paymentMethodId,
        ctx.services.recordEvent,
        actor.source,
      );
    const sca = result.code === "authentication_required";
    const message = sca ? actor.scaMessage : result.message.replace(/^Stripe: /, "").slice(0, 300);
    ctx.services.recordEvent("invoice.card_charge_failed", actor.source, {
      ...actor.fields,
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      card: label,
      method,
      amount: amountText,
      code: result.code,
      message,
      paymentIntentId: result.paymentIntentId,
    });
    return {
      ok: true,
      data: sca
        ? {
            ...data,
            status: "requires_authentication",
            message,
            paymentIntentId: result.paymentIntentId,
          }
        : {
            ...data,
            status: "declined",
            message,
            code: result.code,
            paymentIntentId: result.paymentIntentId,
          },
    };
  }
}

export const confirm = defineOp({
  access: "session",
  input: ChargeConfirmInput,
  run: async (ctx, { sourceId, paymentIntentId }) => {
    requireAdmin(ctx);
    loadInvoice(ctx, sourceId);
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe) throw new OpError(409, "Stripe isn't set up.");
    let intent: Record<string, any> | null;
    try {
      intent = await getStripePaymentIntentFull(stripe, paymentIntentId);
    } catch (err) {
      throw new OpError(502, err instanceof Error ? err.message : "Couldn't read the payment");
    }
    const meta = isRecord(intent?.metadata) ? intent.metadata : {};
    // Another business sharing the Stripe account made this payment: it's theirs to record, never
    // this one's, even for an invoice with the same id here (#826).
    if (
      !intent ||
      meta.freshbos_kind !== VIRTUAL_TERMINAL_KIND ||
      meta.invoice_source_id !== sourceId ||
      stripeObjectOfOtherBusiness(intent, stripe.business ?? "")
    )
      throw new OpError(404, "Payment not found");
    const recorded = await recordVirtualTerminalPayment(
      { db: ctx.db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent, stripe },
      intent,
      savedMethodFromPaymentIntent(intent),
      "domain-api",
    );
    // What's still due: a charge canceled because the client paid tells staff so; one canceled because
    // another payment was only started leaves the invoice owing (#659).
    const now = loadInvoice(ctx, sourceId);
    return {
      ok: true as const,
      status: String(intent.status ?? ""),
      recorded,
      outstanding: formatCurrencyMinor(invoiceOutstandingMinor(now), now.currencyCode),
    };
  },
});

/**
 * POST /api/invoices/:sourceId/charge/pending (owners and admins): a saved-method charge left pending
 * because Stripe's answer was lost. Stripe is asked about it now, rather than waiting for the alarm:
 * one that went through is recorded, one still processing keeps waiting, and one Stripe has no
 * record of (or that didn't take money) is cleared, so the invoice can be paid or charged again.
 */
export const checkPending = defineOp({
  access: "session",
  input: ChargeInfoInput,
  run: async (ctx, { sourceId }) => {
    requireAdmin(ctx);
    loadInvoice(ctx, sourceId);
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe) throw new OpError(409, "Stripe isn't set up.");
    return oneAtATime(ctx.db, sourceId, async () => {
      let outcome: SavedChargeOutcome;
      try {
        outcome = await reconcileSavedCharge(ctx, stripe, sourceId, { force: true });
      } catch (err) {
        throw new OpError(
          502,
          err instanceof Error ? err.message : "Stripe couldn't be reached. Try again.",
        );
      }
      ctx.services.recordEvent("invoice.saved_charge_checked", "domain-api", {
        userSourceId: sessionOf(ctx).userSourceId,
        invoiceSourceId: sourceId,
        outcome,
      });
      return { ok: true as const, outcome };
    });
  },
});
