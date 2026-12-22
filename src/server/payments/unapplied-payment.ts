/**
 * Money that actually arrived is never dropped. A Stripe or PayPal payment (webhook, Checkout
 * reconcile, AutoPay) can complete for an invoice that can no longer take it: deleted after the
 * checkout started, or charged in another currency. Recording it on that invoice is refused
 * (#231), and refusing the webhook would only make the provider retry forever. So the payment is
 * kept as the client's credit (an Overpayment credit with no invoice: Dr Cash / Cr Client Credits),
 * in the currency it was paid in, and the owner is told. The caller's once-only event marker, in the
 * same transaction, keeps a retried webhook from recording it twice.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { creditNotes } from "../../db/schema";
import type { invoices } from "../../db/schema";
import { fromMinor, todayISO, toMinor } from "../../shared/business";
import { creditRefunds } from "../../shared/credits";
import { chargeStepMinor } from "../../shared/gateway-amounts";
import { currencyMinor, formatCurrencyMinor, storedMoney } from "../../shared/money";
import { isRecord } from "../app-helpers";
import { assertDateUnlocked } from "../repositories/lock-date";
import {
  createTypedResource,
  creditUsage,
  paymentLinkProblem,
  recomputeCreditNoteBalance,
  recordClientCreditOnAccount,
  recordSystemOtherIncome,
} from "../repositories/resources";
import type { StripeRefund } from "../stripe";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

export type GatewayInvoicePayment = {
  inv: typeof invoices.$inferSelect;
  /** At the currency's scale (moneyScale: cents, or thousandths for KWD): the whole charge, tip included. */
  amountMinor: number;
  /**
   * The tip in it (Settings → Payment Options), booked as Tips income only when the invoice takes
   * the payment. When the payment becomes the client's credit, the tip goes with it (#896).
   */
  tip?: { minor: number; onCreated?: (sourceId: unknown) => void };
  currency: string;
  date: string;
  type: string;
  gateway: "Stripe" | "PayPal";
  transactionId: string;
  /** The PayPal order the capture came from: kept on a credit, so its refunds can be re-read (#908). */
  orderId?: string | null;
  note: string;
};

export type GatewayPaymentResult =
  | {
      kind: "payment";
      payment: Record<string, unknown>;
      /** The Card Rounding income for what a Stripe or PayPal charge was above the balance, if any (#523, #535). */
      rounding?: Record<string, unknown>;
      /** The tip booked as Tips income (0 when there was none, or it stayed with the payment). */
      tipMinor: number;
    }
  | { kind: "credit"; credit: Record<string, unknown>; reason: string };

/** The event the owner's "a payment became credit" notification is sent from. */
export const UNAPPLIED_PAYMENT_EVENT = "payments.recorded_as_credit";

/** Records a gateway payment on its invoice, or as the client's credit when the invoice can't take it. */
export function recordGatewayInvoicePayment(
  db: DatabaseClient,
  recordEvent: RecordEvent,
  source: string,
  p: GatewayInvoicePayment,
): GatewayPaymentResult {
  const { inv } = p;
  const reason = paymentLinkProblem(db, {
    invoiceSourceId: inv.sourceId,
    clientSourceId: inv.clientSourceId,
    currency: p.currency,
  });
  if (!reason) {
    // A tip isn't part of the invoice: Tips income, and the rest pays the invoice. If it can't be
    // booked it stays with the payment (the client's credit) rather than losing the charge.
    const tipMinor = p.tip
      ? recordTip(db, recordEvent, source, {
          inv,
          tipMinor: Math.min(p.amountMinor, Math.max(0, p.tip.minor)),
          currency: p.currency,
          date: p.date,
          gateway: p.gateway,
          transactionId: p.transactionId,
          onCreated: p.tip.onCreated,
        })
      : 0;
    const paid = { ...p, amountMinor: p.amountMinor - tipMinor };
    // The rounding is booked first: if it can't be, the payment is still recorded in full, the few
    // fils above the balance becoming the client's credit as before #523. Money that arrived is
    // never lost because of how its rounding is booked.
    let roundingMinor = cardRoundingMinor(paid);
    const rounding =
      roundingMinor > 0
        ? tryRecordCardRounding(db, recordEvent, source, {
            inv,
            amountMinor: roundingMinor,
            currency: p.currency,
            date: p.date,
            transactionId: p.transactionId,
            gateway: p.gateway,
          })
        : undefined;
    if (!rounding) roundingMinor = 0;
    const payment = createTypedResource(db, "payments", {
      invoiceSourceId: inv.sourceId,
      clientSourceId: inv.clientSourceId,
      amount: Number(formatCurrencyMinor(paid.amountMinor - roundingMinor, p.currency)),
      currencyCode: p.currency,
      date: p.date,
      type: p.type,
      gateway: p.gateway,
      transactionId: p.transactionId,
      note: p.note,
    }) as Record<string, unknown>;
    return rounding
      ? { kind: "payment", payment, rounding, tipMinor }
      : { kind: "payment", payment, tipMinor };
  }

  const number = inv.invoiceNumber || inv.sourceId;
  const deleted = (inv.visibilityState ?? 0) === 1;
  const credit = recordClientCreditOnAccount(db, {
    clientSourceId: inv.clientSourceId ?? null,
    currency: p.currency,
    amountMinor: p.amountMinor,
    date: p.date,
    description: `${p.gateway} payment for ${deleted ? "deleted " : ""}invoice #${number} (${p.transactionId})`,
    extra: {
      unapplied_payment: {
        gateway: p.gateway,
        transaction_id: p.transactionId,
        ...(p.orderId ? { order_id: p.orderId } : {}),
        invoice_source_id: inv.sourceId,
        invoice_number: number,
        reason,
      },
    },
  });
  recordEvent(UNAPPLIED_PAYMENT_EVENT, source, {
    creditNoteSourceId: String(credit.sourceId),
    invoiceSourceId: inv.sourceId,
    invoiceNumber: number,
    invoiceDeleted: deleted,
    clientSourceId: inv.clientSourceId,
    organization: inv.organization,
    amount: formatCurrencyMinor(p.amountMinor, p.currency),
    currencyCode: p.currency.toUpperCase(),
    gateway: p.gateway,
    transactionId: p.transactionId,
    reason,
  });
  return { kind: "credit", credit, reason };
}

/**
 * What a Stripe or PayPal payment is above the invoice's balance only because the gateway charges
 * this currency in steps (Stripe: KWD in 0.010s, JPY in whole yen; PayPal: HUF and TWD in whole
 * units, #535): a full payment of a KWD 24.695 balance is charged 24.700. Less than one step, and
 * only above the balance; 0 otherwise (a real overpayment stays the client's credit, as before).
 */
function cardRoundingMinor(p: GatewayInvoicePayment): number {
  const step = chargeStepMinor(p.currency, p.gateway === "PayPal" ? "paypal" : "stripe");
  if (step === 1) return 0;
  const { inv } = p;
  const outstanding =
    inv.outstanding !== null && inv.outstanding !== "" && Number.isFinite(Number(inv.outstanding))
      ? currencyMinor(inv.outstanding, p.currency)
      : currencyMinor(inv.amount, p.currency) - currencyMinor(inv.paidAmount ?? 0, p.currency);
  const extra = p.amountMinor - outstanding;
  return outstanding > 0 && extra > 0 && extra < step ? extra : 0;
}

/**
 * The few fils (or the fraction of a yen) a card charge was above what it paid, because Stripe can't
 * charge the exact amount (#523). Money that arrived is never dropped and never becomes a credit too
 * small to use: it is Other Income in the Card Rounding category (Dr Cash / Cr Other Income), so the
 * invoice closes exactly and the books match the charge. Returns the income record.
 */
export function recordCardRounding(
  db: DatabaseClient,
  input: {
    inv: Pick<
      typeof invoices.$inferSelect,
      "sourceId" | "invoiceNumber" | "organization" | "firstName" | "lastName" | "clientSourceId"
    >;
    amountMinor: number;
    currency: string;
    date: string;
    transactionId: string;
    gateway?: "Stripe" | "PayPal";
  },
): Record<string, unknown> {
  const { inv } = input;
  const gateway = input.gateway ?? "Stripe";
  return recordSystemOtherIncome(db, {
    categoryName: CARD_ROUNDING_CATEGORY,
    paymentType: gateway === "PayPal" ? "PayPal" : "Credit Card",
    sourceName:
      inv.organization || [inv.firstName, inv.lastName].filter(Boolean).join(" ") || "Client",
    date: input.date,
    amountMinor: input.amountMinor,
    currency: input.currency,
    clientSourceId: inv.clientSourceId,
    note: `Card rounding on invoice ${inv.invoiceNumber ?? inv.sourceId}: ${gateway} charges ${input.currency.toUpperCase()} in larger steps than the balance (${gateway} ${input.transactionId})`,
    // The charge it came from: a refund of that payment past its invoice part gives it back (#546).
    extra: {
      card_rounding: {
        gateway,
        transaction_id: input.transactionId,
        invoice_source_id: inv.sourceId,
      },
    },
  });
}

/**
 * recordCardRounding for a payment being recorded: undefined (and the owner's event log says why)
 * when it can't be booked, so the caller records the payment in full instead of failing the webhook.
 */
export function tryRecordCardRounding(
  db: DatabaseClient,
  recordEvent: RecordEvent,
  source: string,
  input: Parameters<typeof recordCardRounding>[1],
): Record<string, unknown> | undefined {
  try {
    return recordCardRounding(db, input);
  } catch (err) {
    recordEvent(CARD_ROUNDING_FAILED_EVENT, source, {
      invoiceSourceId: input.inv.sourceId,
      transactionId: input.transactionId,
      amount: formatCurrencyMinor(input.amountMinor, input.currency),
      currencyCode: input.currency.toUpperCase(),
      message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    });
    return undefined;
  }
}

/**
 * A tip paid with an invoice (Settings → Payment Options): Other Income in the Tips category, at the
 * currency's own scale (a KWD 0.004 tip too, #523). Returns the tip booked; 0 when there is none or it
 * couldn't be booked, in which case it stays with the payment (the client's credit) rather than
 * failing the webhook and losing the charge.
 */
export function recordTip(
  db: DatabaseClient,
  recordEvent: RecordEvent,
  source: string,
  input: {
    inv: Pick<
      typeof invoices.$inferSelect,
      "sourceId" | "invoiceNumber" | "organization" | "firstName" | "lastName" | "clientSourceId"
    >;
    tipMinor: number;
    currency: string;
    date: string;
    gateway: "Stripe" | "PayPal";
    transactionId: string;
    onCreated?: (sourceId: unknown) => void;
  },
): number {
  const { inv } = input;
  if (!(input.tipMinor > 0)) return 0;
  try {
    const tip = recordSystemOtherIncome(db, {
      categoryName: TIPS_CATEGORY,
      paymentType: input.gateway === "PayPal" ? "PayPal" : "Credit Card",
      sourceName:
        inv.organization || [inv.firstName, inv.lastName].filter(Boolean).join(" ") || "Client",
      date: input.date,
      amountMinor: input.tipMinor,
      currency: input.currency,
      clientSourceId: inv.clientSourceId,
      note: `Tip with invoice ${inv.invoiceNumber ?? inv.sourceId} (${input.gateway} ${input.transactionId})`,
      // The charge it came from: a full refund of that payment gives the tip back too (#548).
      extra: {
        tip: {
          gateway: input.gateway,
          transaction_id: input.transactionId,
          invoice_source_id: inv.sourceId,
        },
      },
    });
    input.onCreated?.(tip.sourceId);
    return input.tipMinor;
  } catch (err) {
    recordEvent(CARD_ROUNDING_FAILED_EVENT, source, {
      invoiceSourceId: inv.sourceId,
      transactionId: input.transactionId,
      tip: formatCurrencyMinor(input.tipMinor, input.currency),
      currencyCode: input.currency.toUpperCase(),
      message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    });
    return 0;
  }
}

/** Recorded when a payment's card rounding or tip couldn't be booked and became the client's credit instead. */
export const CARD_ROUNDING_FAILED_EVENT = "payments.card_rounding_failed";

/** The Other Income category a tip paid with an invoice is recorded in. */
export const TIPS_CATEGORY = "Tips";

/** The Other Income category card rounding is recorded in (#523). */
export const CARD_ROUNDING_CATEGORY = "Card Rounding";

/**
 * What a gateway refund took off a payment kept as credit: on the credit's `unapplied_payment`.
 * `held` is this credit's part of a shared charge's refund that hasn't gone through yet (#909).
 */
type PlacedRefund = { creditRefundId: string | null; amount: string; held?: string };

const keptCreditWhere = (gateway: "Stripe" | "PayPal", transactionId: string) =>
  and(
    sql`json_extract(${creditNotes.rawJson}, '$.unapplied_payment.gateway') = ${gateway}`,
    sql`json_extract(${creditNotes.rawJson}, '$.unapplied_payment.transaction_id') = ${transactionId}`,
  );

/** The PayPal order a kept credit's capture came from, when the credit names it (#908). */
export function keptCreditOrderId(
  db: DatabaseClient,
  gateway: "Stripe" | "PayPal",
  transactionId: string,
): string | null {
  for (const cn of db
    .select()
    .from(creditNotes)
    .where(keptCreditWhere(gateway, transactionId))
    .all()) {
    const kept = isRecord(cn.rawJson) ? cn.rawJson.unapplied_payment : null;
    if (isRecord(kept) && typeof kept.order_id === "string" && kept.order_id) return kept.order_id;
  }
  return null;
}

/** The refunds placed on a kept credit, by the gateway's refund id. */
function placedRefunds(cn: typeof creditNotes.$inferSelect): Record<string, PlacedRefund> {
  const kept = isRecord(cn.rawJson) ? cn.rawJson.unapplied_payment : null;
  return isRecord(kept) && isRecord(kept.refunds)
    ? { ...(kept.refunds as Record<string, PlacedRefund>) }
    : {};
}

/**
 * A refund that was shared out, on each of its `payments.refunded` events (#915): the client gets one
 * email for it, with the whole amount and what it came off.
 */
export type RefundSplit = {
  /** What the client was refunded: the parts, and any of it that nothing could take. */
  amount: string;
  parts: Array<{ invoiceNumber: string; creditNumber?: string; amount: string }>;
};

/**
 * The credits a charge was kept as, oldest first: one charge that paid several invoices keeps one for
 * each invoice that couldn't take its part (#909). With each, its part of the refunds placed on it
 * and what a refund can still take off it (nothing once it's deleted).
 */
export function keptCreditsOf(
  db: DatabaseClient,
  gateway: "Stripe" | "PayPal",
  transactionId: string,
) {
  return db
    .select()
    .from(creditNotes)
    .where(keptCreditWhere(gateway, transactionId))
    .orderBy(asc(creditNotes.id))
    .all()
    .map((cn) => {
      const placed = Object.entries(placedRefunds(cn));
      const kept = (cn.rawJson as { unapplied_payment: { invoice_number?: unknown } })
        .unapplied_payment;
      const heldMinor = placed.reduce((sum, [, p]) => sum + toMinor(p.held ?? 0, 3), 0);
      return {
        creditNoteSourceId: cn.sourceId,
        creditNumber: cn.creditNumber || cn.sourceId,
        /** The invoice that couldn't take it. */
        invoiceNumber: String(kept.invoice_number ?? ""),
        currency: (cn.currencyCode || "USD").toUpperCase(),
        parts: new Map(placed.map(([id, p]) => [id, toMinor(p.held ?? p.amount, 3)])),
        roomMinor:
          (cn.visibilityState ?? 0) === 1
            ? 0
            : Math.max(0, creditUsage(db, cn).remainingMinor - heldMinor),
      };
    });
}

/**
 * A refund of a charge that became the client's credit (#896): no payment or online order records
 * it, so the refund comes off the credit instead, as a credit refund paid out through the gateway.
 * Each gateway refund is placed once (kept by its id on the credit); a refund that fails afterwards
 * gives the credit back. What's more than is left of the credit (some was applied to an invoice), or
 * a refund that can't be placed (locked books), is told to the owner. Returns null when the charge
 * isn't a credit Freshbos kept, so the caller ignores the refund as before.
 */
export function refundUnappliedPaymentCredit(
  db: DatabaseClient,
  recordEvent: RecordEvent,
  actor: string,
  input: {
    gateway: "Stripe" | "PayPal";
    transactionId: string;
    incoming: StripeRefund[];
    /** `incoming` is the gateway's full, current list: a placed refund may have failed since. */
    authoritative: boolean;
    timeZone: string;
    /**
     * One of the several credits (and payments) a charge was kept as (#909): `incoming` has only this
     * credit's part of each refund, and a refund that hasn't gone through yet holds its part.
     */
    creditNoteSourceId?: string;
    /** The refunds of `incoming` that were shared out, by id. */
    splits?: Map<string, RefundSplit>;
  },
): { refunded: number } | null {
  const cn = db
    .select()
    .from(creditNotes)
    .where(
      and(
        keptCreditWhere(input.gateway, input.transactionId),
        input.creditNoteSourceId ? eq(creditNotes.sourceId, input.creditNoteSourceId) : undefined,
      ),
    )
    .get();
  if (!cn) return null;
  const currency = (cn.currencyCode || "USD").toUpperCase();
  const source = input.gateway === "PayPal" ? "paypal" : "stripe";
  const kept =
    isRecord(cn.rawJson) && isRecord(cn.rawJson.unapplied_payment)
      ? cn.rawJson.unapplied_payment
      : {};
  const invoiceNumber = kept.invoice_number ?? null;
  const invoiceSourceId = kept.invoice_source_id ?? null;
  const placed = placedRefunds(cn);
  const tell = (message: string) =>
    recordEvent("payments.refund_not_applied", actor, {
      creditNoteSourceId: cn.sourceId,
      invoiceSourceId,
      invoiceNumber,
      clientSourceId: cn.clientSourceId,
      source,
      message,
    });
  const deleted = (cn.visibilityState ?? 0) === 1;
  let refunds = [...creditRefunds(cn.rawJson)];
  let refunded = 0;
  let changed = false;
  for (const r of input.incoming) {
    if (r.currency && r.currency.toUpperCase() !== currency) continue;
    const prev = placed[r.id];
    if ((!prev || prev.held) && r.status === "succeeded") {
      const requested = toMinor(r.amount, 3);
      const date = todayISO(input.timeZone, r.created ? new Date(r.created * 1000) : new Date());
      const day = cn.date && date < cn.date.slice(0, 10) ? cn.date.slice(0, 10) : date;
      const text = (minor: number) => `${storedMoney(fromMinor(minor, 3), currency)} ${currency}`;
      let amountMinor = 0;
      try {
        if (deleted) throw new Error(`Credit #${cn.creditNumber || cn.sourceId} was deleted.`);
        assertDateUnlocked(db, day, "refund");
        // Read again: an earlier refund in this list may have used some of it.
        const now = db
          .select()
          .from(creditNotes)
          .where(eq(creditNotes.sourceId, cn.sourceId))
          .get()!;
        amountMinor = Math.min(
          requested,
          creditUsage(db, { ...now, rawJson: { ...(now.rawJson as object), refunds } })
            .remainingMinor,
        );
      } catch (err) {
        placed[r.id] = { creditRefundId: null, amount: "0" };
        changed = true;
        tell(
          `A refund of ${text(requested)} made in ${input.gateway} (${r.id}) was for a payment kept as credit #${cn.creditNumber || cn.sourceId}, and couldn't be taken off it: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)} Check the client's credit.`,
        );
        continue;
      }
      let creditRefundId: string | null = null;
      if (amountMinor > 0) {
        creditRefundId = String(refunds.reduce((m, x) => Math.max(m, Number(x.id) || 0), 0) + 1);
        refunds.push({
          id: creditRefundId,
          amount: storedMoney(fromMinor(amountMinor, 3), currency),
          date: day,
          method: input.gateway === "PayPal" ? "PayPal" : "Credit Card",
          note: `Refunded in ${input.gateway} (${r.id})`,
          createdAt: new Date().toISOString(),
        });
        refunded++;
        recordEvent("payments.refunded", actor, {
          creditNoteSourceId: cn.sourceId,
          invoiceSourceId,
          invoiceNumber,
          clientSourceId: cn.clientSourceId,
          refundId: r.id,
          amount: fromMinor(amountMinor, 3),
          currencyCode: currency,
          full: false,
          source,
          ...(input.splits?.has(r.id) ? { split: input.splits.get(r.id) } : {}),
        });
      }
      placed[r.id] = { creditRefundId, amount: storedMoney(fromMinor(amountMinor, 3), currency) };
      changed = true;
      if (requested > amountMinor)
        tell(
          `A refund made in ${input.gateway} (${r.id}) is ${text(requested - amountMinor)} more than was left of credit #${cn.creditNumber || cn.sourceId}, the payment it came from. Check the client's credit.`,
        );
    } else if (
      !prev &&
      input.creditNoteSourceId &&
      (r.status === "pending" || r.status === "requires_action")
    ) {
      placed[r.id] = {
        creditRefundId: null,
        amount: "0",
        held: storedMoney(fromMinor(toMinor(r.amount, 3), 3), currency),
      };
      changed = true;
    } else if (prev?.held && (r.status === "failed" || r.status === "canceled")) {
      placed[r.id] = { creditRefundId: null, amount: "0" };
      changed = true;
    } else if (
      prev?.creditRefundId &&
      input.authoritative &&
      (r.status === "failed" || r.status === "canceled")
    ) {
      // The refund didn't go through after all: the money is the client's credit again.
      const target = refunds.find((x) => x.id === prev.creditRefundId);
      try {
        if (target) assertDateUnlocked(db, target.date, "refund");
      } catch (err) {
        tell(
          `A refund made in ${input.gateway} (${r.id}) ${r.status === "failed" ? "failed" : "was canceled"}, but it can't be given back to credit #${cn.creditNumber || cn.sourceId}: ${(err instanceof Error ? err.message : String(err)).slice(0, 300)}`,
        );
        continue;
      }
      refunds = refunds.filter((x) => x.id !== prev.creditRefundId);
      placed[r.id] = { creditRefundId: null, amount: "0" };
      changed = true;
    }
  }
  if (changed) {
    const raw = isRecord(cn.rawJson) ? { ...cn.rawJson } : {};
    raw.refunds = refunds;
    raw.unapplied_payment = { ...kept, refunds: placed };
    db.update(creditNotes).set({ rawJson: raw }).where(eq(creditNotes.sourceId, cn.sourceId)).run();
    recomputeCreditNoteBalance(db, cn.sourceId);
  }
  return { refunded };
}
