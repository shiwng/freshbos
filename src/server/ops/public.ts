/**
 * Public client portal, checkout links and share links.
 *
 * The portal ops are `access: "public"`: a document is only reachable through its unguessable share
 * token, and every op is rate limited per client IP. Share-link ops need a session (and pass the
 * same RBAC check as the rest of the API).
 */
import { businessLinkParam, nonPrimaryBusinessId } from "../business-context";
import { oneAtATime } from "../payments/charge-lock";
import { settleTypedCharge } from "../payments/virtual-terminal";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  checkoutLinks,
  clients,
  creditNotes,
  estimateLines,
  estimates,
  files,
  invoiceLines,
  invoicePaymentOptions as invoicePaymentOptionsTable,
  invoices,
  payments,
  taxes,
} from "../../db/schema";
import {
  chosenAmountError,
  depositProgress,
  partialPaymentsAllowed,
  paymentChoices,
  requestedDepositMinor,
} from "../../shared/deposit";
import type { PaymentChoices } from "../../shared/deposit";
import type { InstallmentProgress } from "../../shared/payment-schedule";
import {
  currencyMinor,
  formatCurrencyMinor,
  moneyAmountProblem,
  moneyDecimals,
  moneyScale,
  parseScaled,
  roundMinorToCurrency,
  storedMoney,
} from "../../shared/money";
import {
  belowCardStepMessage,
  cardAmountProblem,
  chargeStepMinor,
  gatewayPayments,
  isStripeChargeable,
  paypalChargeStepMinor,
  stripeCardCharge,
  stripeChargeStepMinor,
  stripeChargeStepText,
  MAX_TIP,
  stripeMinimumChargeMinor,
} from "../../shared/gateway-amounts";
import type { ChargeGateway } from "../../shared/gateway-amounts";
import { paypalSupportsCurrency } from "../../shared/currencies";
import { isRecord, stringOrNull } from "../app-helpers";
import { INLINE_SAFE_TYPES } from "../file-storage";
import {
  clientUsesAutoBill,
  getSavedCard,
  padPayerType,
  savedChargePending,
} from "../payments/saved-cards";
import { listDocumentAttachments } from "../repositories/files";
import { invoiceLateFeeMinor, invoiceSchedule } from "../repositories/payment-schedule";
import type { AttachmentDocumentKind } from "../repositories/files";
import {
  getOrCreatePublicToken,
  isLimitedInvoiceToken,
  resolvePublicToken,
} from "../services/auth-store";
import type { PublicEntityType } from "../services/auth-store";
import {
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
  pdfWithFonts,
} from "../services/pdf-service";
import { clientDocumentLocale } from "../document-locale";
import { loadDocumentLogo } from "../services/document-assets";
import {
  loadProposalImages,
  oneProposalPdfAtATime,
  readProposalImage,
  storedProposalSections,
} from "../services/proposal-images";
import { normalizeProposalSections } from "../../shared/rich-text";
import { documentBrandFrom, resolveDocumentStyle } from "../../shared/document-style";
import { getBusinessProfile } from "../settings-store";
import {
  assertDocumentNotDeleted,
  documentStyleFields,
  executeResourceAction,
  recomputeInvoiceBalances,
} from "../repositories/resources";
import {
  createStripeCheckoutSession,
  expireStripeCheckoutSession,
  stripeCheckoutLocale,
  toStripeAmount,
} from "../stripe";
import {
  assertStripeCurrency,
  billTo,
  documentClient,
  learnedStripeMinimumMinor,
  checkoutFailure,
  checkoutLinkPricing,
  findEstimateByToken,
  findInvoiceByToken,
  findPublicCheckoutLink,
  getPayPalCheckoutConfig,
  getStripeCheckoutConfig,
  invoiceOutstandingMinor,
  estimateValidUntil,
  isEstimateAcceptable,
  isEstimateExpired,
  isInvoiceDraft,
  isEstimateSent,
  isInvoicePayable,
  isInvoiceSent,
  lineDto,
  currencyNumber,
  onlinePaymentProviders,
  paymentInstructions,
  prefillEmail,
  publicBase,
  publicBusiness,
  publicRateLimit,
  settingsOf,
  totalsFor,
} from "./public-shared";
import { locateDocumentAttachment, readDocumentAttachment } from "./document-attachments";
import {
  CURRENCY_UNSUPPORTED,
  currencyUnsupportedMessage,
  stripeCanCharge,
} from "../payments/stripe-currencies";
import { canSeeClient } from "./record-scope";
import {
  FIRST_CHECK_MS,
  isCheckoutRecorded,
  rememberedCheckout,
  healStripeCheckoutOnView,
  settlePriorCheckout,
} from "../payments/checkout-reconcile";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const Token = z.string().min(1).max(200);
/** The client's email address, for prefilling Stripe Checkout; null when it isn't a usable address. */
function clientEmail(
  db: OpContext["db"],
  clientSourceId: string | null | undefined,
): string | null {
  if (!clientSourceId) return null;
  const row = db
    .select({ email: clients.email })
    .from(clients)
    .where(eq(clients.sourceId, clientSourceId))
    .get();
  return prefillEmail(row?.email?.trim());
}

export const TokenInput = z.object({ token: Token });
export const AttachmentTokenInput = TokenInput.extend({ fileSourceId: z.string().min(1).max(300) });
export const SlugInput = z.object({ slug: Token });

/** A binary body (PDF, image) for the route handler to wrap in a Response. */
export type BinaryResult = { bytes: Uint8Array; filename: string; mediaType: string };

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

// ---------------------------------------------------------------------------
// Share links (authenticated)
// ---------------------------------------------------------------------------

export const ShareLinkInput = z.object({
  kind: z.enum(["invoice", "estimate", "checkout_link"]),
  sourceId: z.string().min(1).max(200),
});

const SHARE_KINDS: Record<
  z.infer<typeof ShareLinkInput>["kind"],
  { table: typeof invoices | typeof estimates | typeof checkoutLinks; label: string; path: string }
> = {
  invoice: { table: invoices, label: "Invoice", path: "view/invoice" },
  estimate: { table: estimates, label: "Estimate", path: "view/estimate" },
  checkout_link: { table: checkoutLinks, label: "Checkout link", path: "checkout" },
};

export const shareLink = defineOp({
  access: "session",
  input: ShareLinkInput,
  run: (ctx, { kind, sourceId }) => {
    const spec = SHARE_KINDS[kind];
    const row = ctx.db
      .select({ sourceId: spec.table.sourceId })
      .from(spec.table)
      .where(eq(spec.table.sourceId, sourceId))
      .get();
    if (!row) throw new OpError(404, `${spec.label} not found`);
    // Client Access: no share link for a document of a client the member can't see.
    if (kind !== "checkout_link") {
      const doc = ctx.sqlite
        .prepare(`SELECT client_source_id AS id FROM ${kind}s WHERE source_id = ?`)
        .get(row.sourceId) as { id: string | null } | undefined;
      if (!canSeeClient(ctx, doc?.id ?? null)) throw new OpError(404, `${spec.label} not found`);
      assertDocumentNotDeleted(
        ctx.db,
        kind === "invoice" ? "invoices" : "estimates",
        row.sourceId,
        "share_link",
      );
    }
    const token = getOrCreatePublicToken(ctx.sqlite, kind satisfies PublicEntityType, row.sourceId);
    const business = kind === "checkout_link" ? nonPrimaryBusinessId(ctx.sqlite) : null;
    const suffix = business ? `?business=${encodeURIComponent(business)}` : "";
    return { ok: true as const, url: `${publicBase(ctx)}/${spec.path}/${token}${suffix}`, token };
  },
});

/**
 * The document's attachments as the client sees them: names and sizes, with a download URL that
 * only works with the share token.
 */
function publicAttachments(
  ctx: Pick<OpContext, "db">,
  kind: AttachmentDocumentKind,
  sourceId: string,
  token: string,
) {
  return listDocumentAttachments(ctx.db, kind, sourceId).map((a) => ({
    id: a.fileSourceId,
    filename: a.filename,
    mediaType: a.mediaType,
    byteLength: a.byteLength,
    url: `/api/public/${kind}s/${encodeURIComponent(token)}/attachments/${encodeURIComponent(a.fileSourceId)}`,
  }));
}

// ---------------------------------------------------------------------------
// Public business logo
// ---------------------------------------------------------------------------

export const logo = defineOp({
  access: "public",
  run: async (ctx): Promise<BinaryResult> => {
    publicRateLimit(ctx, "logo", 300);
    const logoId = stringOrNull(settingsOf(ctx).business?.logoFileSourceId);
    if (!logoId) throw new OpError(404, "No logo configured");
    const row = ctx.db.select().from(files).where(eq(files.sourceId, logoId)).get();
    const mediaType = row?.mediaType === "image/jpg" ? "image/jpeg" : (row?.mediaType ?? "");
    if (!row?.localPath || !mediaType.startsWith("image/") || !INLINE_SAFE_TYPES.has(mediaType)) {
      throw new OpError(404, "No logo configured");
    }
    const obj = await ctx.storage.get(row.localPath);
    if (!obj) throw new OpError(404, "Logo file missing");
    return { bytes: await readAll(obj.body), mediaType, filename: row.originalFilename ?? "logo" };
  },
});

// ---------------------------------------------------------------------------
// Public invoice portal
// ---------------------------------------------------------------------------

/**
 * What a client paid online for an invoice deleted while they were paying: kept as their credit
 * (src/server/payments/unapplied-payment.ts). Null when the token isn't such an invoice's.
 */
function paidAsCreditFor(ctx: OpContext, token: string) {
  const sourceId = resolvePublicToken(ctx.sqlite, "invoice", token);
  if (!sourceId) return null;
  const inv = ctx.db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
  if (!inv || inv.visibilityState !== 1) return null;
  const credits = ctx.db
    .select()
    .from(creditNotes)
    .where(
      and(
        sql`json_extract(${creditNotes.rawJson}, '$.unapplied_payment.invoice_source_id') = ${sourceId}`,
        sql`${creditNotes.visibilityState} IS NOT 1`,
      ),
    )
    .all();
  if (credits.length === 0) return null;
  const currency = (credits[0].currencyCode || getBusinessProfile(ctx.db).currency).toUpperCase();
  const amountMinor = credits
    .filter((c) => (c.currencyCode || currency).toUpperCase() === currency)
    .reduce((sum, c) => sum + currencyMinor(c.amount, currency), 0);
  return {
    amount: formatCurrencyMinor(amountMinor, currency),
    currency,
    invoiceNumber: inv.invoiceNumber || null,
    business: getBusinessProfile(ctx.db).name || null,
  };
}

export const getInvoice = defineOp({
  access: "public",
  input: TokenInput,
  run: async (ctx, { token }) => {
    publicRateLimit(ctx, "doc");
    const { db } = ctx;
    const found = findInvoiceByToken(ctx, token);
    if (!found) {
      // Paid while it was being deleted: the money is the client's credit. Say so, not "not found".
      const paidAsCredit = paidAsCreditFor(ctx, token);
      if (paidAsCredit)
        throw new OpError(404, "Invoice not found", { code: "paid_as_credit", paidAsCredit });
      throw new OpError(404, "Invoice not found");
    }
    // A PayPal order the client approved without coming back (and no webhook): capture it now,
    // so the page shows the payment (src/server/ops/paypal.ts). Loaded lazily: paypal.ts imports this file.
    const { healPayPalOrderOnView } = await import("./paypal");
    await healPayPalOrderOnView(ctx, found.sourceId);
    // The same for a Stripe Checkout whose webhook hasn't come (#830): back from its success page,
    // the client sees the payment.
    await healStripeCheckoutOnView(ctx, getStripeCheckoutConfig(ctx), found.sourceId);
    const inv = findInvoiceByToken(ctx, token);
    if (!inv) throw new OpError(404, "Invoice not found");
    const lines = db
      .select()
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceSourceId, inv.sourceId))
      .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
      .all();
    // A portal member limited to invoices and estimates opens invoices by their limited link (the
    // portal's list gives them no other): it has no payment records. Decided by the token, not a
    // cookie, which this route never receives from the portal.
    const hidePayments = isLimitedInvoiceToken(ctx.sqlite, token);
    const invPayments = hidePayments
      ? []
      : db
          .select()
          .from(payments)
          .where(
            and(
              eq(payments.invoiceSourceId, inv.sourceId),
              sql`${payments.visibilityState} IS NOT 1`,
            ),
          )
          .orderBy(asc(payments.id))
          .all();
    const payable = isInvoicePayable(inv);
    const invoiceCurrency = (inv.currencyCode || getBusinessProfile(db).currency).toUpperCase();
    // Only providers that can take this currency are offered (Stripe's account list, #461; PayPal's
    // currencies). When none can, there's no Pay button, and the client is told why.
    const providersFor = onlinePaymentProviders(ctx, invoiceCurrency);
    const currencyUnsupported = payable && providersFor.currencyUnsupported;
    const stripeAvailable = payable && providersFor.stripe;
    const paypalAvailable = payable && providersFor.paypal;
    const onlinePaymentAvailable = stripeAvailable || paypalAvailable;
    const choices = invoicePaymentChoices(ctx, inv);
    const schedule = invoiceSchedule(db, inv);
    return {
      ok: true as const,
      data: {
        token,
        invoice: {
          token,
          invoiceNumber: inv.invoiceNumber ?? "",
          status: inv.v3Status ?? inv.displayStatus ?? inv.status ?? "",
          paymentStatus: inv.paymentStatus ?? "",
          createDate: inv.createDate ?? "",
          dueDate: inv.dueDate ?? "",
          datePaid: inv.datePaid ?? null,
          currencyCode: inv.currencyCode ?? getBusinessProfile(db).currency,
          description: inv.description ?? "",
          notes: inv.notes ?? "",
          terms: inv.terms ?? "",
          poNumber: inv.poNumber ?? "",
          discountValue: inv.discountValue ?? "0",
          discountTotal: inv.discountTotal ?? "0",
          ...publicDeposit(inv.rawJson, inv),
          amount: inv.amount ?? "0",
          paidAmount: inv.paidAmount ?? "0",
          outstanding: formatCurrencyMinor(invoiceOutstandingMinor(inv), inv.currencyCode),
          // The style it's shown with: the editor's choice for this document over Settings → Brand Appearance.
          style: {
            ...resolveDocumentStyle(inv.rawJson, documentBrandFrom(settingsOf(ctx))),
            styleOverride: true,
          },
          ...billTo(inv, documentClient(db, inv)),
        },
        lines: lines.map(lineDto),
        totals: totalsFor(lines, inv.discountTotal, inv.amount, inv.currencyCode),
        ...(hidePayments
          ? {}
          : {
              payments: invPayments.map((p) => ({
                date: p.date ?? "",
                amount: p.amount ?? "0",
                type: p.type ?? "",
                currencyCode: p.currencyCode ?? "",
              })),
            }),
        // A Stripe Checkout the client finished whose payment isn't recorded yet (webhook on its
        // way, or a bank debit clearing): back from Stripe, the page says "being processed" only then.
        checkoutPending: stripeCheckoutPending(ctx, inv.rawJson),
        business: publicBusiness(ctx),
        onlinePayment: {
          available: onlinePaymentAvailable,
          provider: stripeAvailable
            ? ("stripe" as const)
            : paypalAvailable
              ? ("paypal" as const)
              : null,
          // The client chooses between them when both are on (FreshBooks: card or PayPal).
          providers: [
            ...(stripeAvailable ? (["stripe"] as const) : []),
            ...(paypalAvailable ? (["paypal"] as const) : []),
          ],
          // Why card payment isn't offered when it otherwise would be.
          cardUnavailable: currencyUnsupported
            ? {
                code: CURRENCY_UNSUPPORTED,
                currency: invoiceCurrency,
                message: currencyUnsupportedMessage(invoiceCurrency),
              }
            : null,
        },
        checkoutEnabled: onlinePaymentAvailable,
        // Settings → Payment Options (tips; partial payments with this invoice's own override), and what the
        // client may pay: the deposit still due, the balance, or (partial payments on) an amount between.
        paymentOptions: {
          ...invoicePaymentOptions(ctx),
          allowPartialPayments: choices.allowPartial,
          minimum: formatCurrencyMinor(choices.minimumMinor, inv.currencyCode),
          outstanding: formatCurrencyMinor(choices.outstandingMinor, inv.currencyCode),
          deposit: publicDepositStatus(choices),
          // Stripe charges a three-decimal currency (KWD) to 2 decimals: say so when the balance has a third.
          cardChargeNote: cardChargeNote(choices.outstandingMinor, inv.currencyCode),
          // PayPal takes HUF and TWD in whole units (#535): the same note for paying with PayPal.
          paypalChargeNote: paypalAvailable
            ? cardChargeNote(choices.outstandingMinor, inv.currencyCode, "paypal")
            : null,
          // A payment schedule's next installment (FreshBooks: the client pays it, or the whole balance).
          installment: choices.installment
            ? {
                position: choices.installment.position,
                count: choices.installment.count,
                dueDate: choices.installment.dueDate,
                due: formatCurrencyMinor(choices.installment.dueMinor, inv.currencyCode),
              }
            : null,
          // The installments still owed on, from the next: the client may tick several to pay at once.
          openInstallments: choices.openInstallments.map((i) => ({
            position: i.position,
            dueDate: i.dueDate,
            due: formatCurrencyMinor(i.dueMinor, inv.currencyCode),
          })),
        },
        // The installments and how far each is paid, for the "Payment Schedule" table.
        paymentSchedule: schedule ? publicSchedule(schedule.installments, inv.currencyCode) : null,
        // "Visa ending 4242" while the saved card is being charged (auto-bill), so the portal can say so.
        autoBillCharging: savedChargePending(inv)?.card ?? null,
        // "bank" while a saved bank account is debited: it takes days to clear.
        autoBillMethod: savedChargePending(inv)?.method ?? null,
        paymentInstructions: paymentInstructions(ctx, inv.terms),
        pdfUrl: `/api/public/invoices/${encodeURIComponent(token)}/pdf`,
        // The client's language and locale: the portal shows the document the way the PDF does.
        documentLocale: clientDocumentLocale(db, inv.clientSourceId),
        attachments: publicAttachments(ctx, "invoice", inv.sourceId, token),
      },
    };
  },
});

export const invoicePdf = defineOp({
  access: "public",
  input: TokenInput,
  run: async (ctx, { token }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "pdf", 30);
    const inv = findInvoiceByToken(ctx, token);
    if (!inv) throw new OpError(404, "Invoice not found");
    const logo = await loadDocumentLogo(ctx.db, ctx.storage);
    const bytes = await pdfWithFonts(() =>
      generateInvoicePdfBuffer(ctx.db, inv.sourceId, { logo }),
    );
    if (!bytes) throw new OpError(404, "Invoice not found");
    return {
      bytes: new Uint8Array(bytes),
      filename: `Invoice-${inv.invoiceNumber || "document"}.pdf`,
      mediaType: "application/pdf",
    };
  },
});

/** GET /api/public/invoices/:token/attachments/:fileSourceId: one of the invoice's attachments. */
export const invoiceAttachment = defineOp({
  access: "public",
  input: AttachmentTokenInput,
  run: (ctx, { token, fileSourceId }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "attachment", 60);
    const inv = findInvoiceByToken(ctx, token);
    if (!inv) throw new OpError(404, "Invoice not found");
    return readDocumentAttachment(ctx, "invoice", inv.sourceId, fileSourceId);
  },
});

/**
 * Where that attachment is stored (no bytes), for the route to stream it from R2 in the Worker: a
 * file of up to 10 MB is never read into the Durable Object. Same checks as `invoiceAttachment`.
 */
export const invoiceAttachmentLocate = defineOp({
  access: "public",
  input: AttachmentTokenInput,
  run: (ctx, { token, fileSourceId }) => {
    publicRateLimit(ctx, "attachment", 60);
    const inv = findInvoiceByToken(ctx, token);
    if (!inv) throw new OpError(404, "Invoice not found");
    return locateDocumentAttachment(ctx, "invoice", inv.sourceId, fileSourceId);
  },
});

export const invoiceViewed = defineOp({
  access: "public",
  input: TokenInput,
  run: (ctx, { token }) => {
    publicRateLimit(ctx, "viewed", 30);
    const inv = findInvoiceByToken(ctx, token);
    if (!inv) throw new OpError(404, "Invoice not found");
    // Only the client's view counts: a signed-in team member opening the link isn't one, and a paid
    // invoice stays paid, not "viewed" (#762).
    if (ctx.session || isInvoicePaid(inv)) return { ok: true as const };
    if (isInvoiceSent(inv)) {
      const rawObj = isRecord(inv.rawJson) ? inv.rawJson : {};
      ctx.db
        .update(invoices)
        .set({
          displayStatus: "viewed",
          rawJson: {
            ...rawObj,
            display_status: "viewed",
            last_viewed_at: new Date().toISOString(),
          },
        })
        .where(eq(invoices.sourceId, inv.sourceId))
        .run();
      // Derive v3Status/status from the payments and due date: a viewed invoice can still be overdue or partly paid.
      recomputeInvoiceBalances(ctx.db, inv.sourceId);
      ctx.services.recordEvent("invoice.viewed", "public-portal", {
        invoiceSourceId: inv.sourceId,
        invoiceNumber: inv.invoiceNumber,
        organization: inv.organization,
      });
    }
    return { ok: true as const };
  },
});

/** Whether the invoice is paid in full: opening it then is no news, and it never goes back to "viewed". */
function isInvoicePaid(inv: {
  status: string | null;
  v3Status: string | null;
  paymentStatus: string | null;
}): boolean {
  return [inv.status, inv.v3Status, inv.paymentStatus].some(
    (s) => String(s ?? "").toLowerCase() === "paid",
  );
}

/** The deposit a document requests (the editor's fields, else a FreshBooks import's), for the share page. */
function publicDeposit(
  rawJson: unknown,
  columns: {
    depositPercentage?: string | null;
    depositAmount?: string | null;
    currencyCode?: string | null;
  } = {},
) {
  const raw = isRecord(rawJson) ? rawJson : {};
  const value = (v: unknown) => Number(isRecord(v) ? v.amount : v) || 0;
  const percent = value(
    raw.depositPercent ??
      raw.deposit_percentage ??
      raw.deposit_percent ??
      columns.depositPercentage,
  );
  const amount = value(raw.depositAmount ?? raw.deposit_amount ?? columns.depositAmount);
  return {
    depositPercent: percent > 0 ? percent : null,
    depositAmount: amount > 0 ? storedMoney(amount, columns.currencyCode) : null,
  };
}

type InvoiceRow = typeof invoices.$inferSelect;

/** A FreshBooks import's per-invoice "allow partial payments", from its payment options. */
function importedPartialSetting(ctx: OpContext, invoiceSourceId: string): unknown {
  const row = ctx.db
    .select({ rawJson: invoicePaymentOptionsTable.rawJson })
    .from(invoicePaymentOptionsTable)
    .where(eq(invoicePaymentOptionsTable.invoiceSourceId, invoiceSourceId))
    .get();
  return isRecord(row?.rawJson) ? row.rawJson.allow_partial_payments : undefined;
}

/** What a client may pay on this invoice: its balance, the deposit still due, and whether partial payments are on. */
export function invoicePaymentChoices(ctx: OpContext, inv: InvoiceRow): PaymentChoices {
  // A percentage deposit is of the total without late fees: a late fee never raises the deposit.
  const totalMinor =
    currencyMinor(inv.amount, inv.currencyCode) - invoiceLateFeeMinor(ctx.db, inv.sourceId);
  // A payment schedule takes the deposit's place: its next installment is what's due now.
  const schedule = invoiceSchedule(ctx.db, inv);
  const deposit = schedule
    ? { amountMinor: 0 }
    : requestedDepositMinor(inv.rawJson, totalMinor, inv);
  const currency = (inv.currencyCode || getBusinessProfile(ctx.db).currency).toUpperCase();
  return chargeableChoices(
    chargeStepOfChoices(ctx, currency),
    // Stripe's smallest charge in the currency when Stripe takes it (¥50, not ¥0.50; #764).
    stripeTakesPayments(ctx)
      ? Math.max(stripeMinimumChargeMinor(currency), learnedStripeMinimumMinor(ctx, currency))
      : 0,
    paymentChoices({
      outstandingMinor: invoiceOutstandingMinor(inv),
      paidMinor: currencyMinor(inv.paidAmount ?? 0, inv.currencyCode),
      currency: inv.currencyCode,
      depositMinor: deposit.amountMinor,
      installment: schedule?.next
        ? {
            dueMinor: schedule.next.dueMinor,
            position: schedule.next.position,
            count: schedule.installments.length,
            dueDate: schedule.next.dueDate,
          }
        : null,
      openInstallments: (schedule?.installments ?? []).map((i) => ({
        position: i.position,
        dueDate: i.dueDate,
        dueMinor: i.dueMinor,
      })),
      allowPartial: partialPaymentsAllowed(
        inv.rawJson,
        settingsOf(ctx)["payment-options"]?.allowPartial,
        importedPartialSetting(ctx, inv.sourceId),
      ),
    }),
  );
}

/**
 * The step the amounts a client is offered are rounded up to: Stripe's (KWD 0.010; JPY, UGX, ISK
 * whole units), or PayPal's when PayPal can take the invoice (HUF and TWD in whole units, #535). The
 * steps are powers of ten, so the larger one is chargeable by both.
 */
function chargeStepOfChoices(ctx: OpContext, currency: string): number {
  const stripe = stripeChargeStepMinor(currency);
  const paypalOffered = paypalSupportsCurrency(currency) && Boolean(getPayPalCheckoutConfig(ctx));
  return paypalOffered ? Math.max(stripe, paypalChargeStepMinor(currency)) : stripe;
}

/** Whether Stripe takes this business's card payments (its settings; env keys when there are any). */
function stripeTakesPayments(
  ctx: Pick<OpContext, "db"> & Partial<Pick<OpContext, "env">>,
): boolean {
  if (ctx.env) return Boolean(getStripeCheckoutConfig(ctx as OpContext));
  return settingsOf(ctx).payments?.stripe === true;
}

/**
 * The deposit, installments and minimum a client is offered, rounded UP to amounts a card can be
 * charged exactly (#523): a KWD 12.345 deposit is offered as 12.350, which Stripe charges and the
 * invoice records in full (the balance is then 12.340), so the button, the charge and the books
 * agree. The same for PayPal's whole HUF and TWD (#535). Never more than the balance. Amounts are
 * unchanged in currencies both charge exactly.
 */
function chargeableChoices(
  step: number,
  minimumChargeMinor: number,
  given: PaymentChoices,
): PaymentChoices {
  // A partial amount below what the card gateway charges at all is never offered.
  const choices: PaymentChoices = {
    ...given,
    minimumMinor: Math.min(
      Math.max(given.minimumMinor, minimumChargeMinor),
      given.outstandingMinor,
    ),
  };
  if (step === 1) return choices;
  const up = (minor: number) => Math.min(Math.ceil(minor / step) * step, choices.outstandingMinor);
  return {
    ...choices,
    depositDueMinor: up(choices.depositDueMinor),
    minimumMinor: up(choices.minimumMinor),
    installment: choices.installment
      ? { ...choices.installment, dueMinor: up(choices.installment.dueMinor) }
      : null,
    openInstallments: choices.openInstallments.map((i) => ({ ...i, dueMinor: up(i.dueMinor) })),
  };
}

/**
 * Stripe charges a three-decimal currency (KWD, BHD…) only in steps of 0.010, and JPY, UGX and ISK in
 * whole units. A balance between steps is charged rounded up, so paying it in full settles it, and
 * the extra fils are recorded as card rounding, not left as a credit (#460, #523). The portal says so
 * before the client pays. A balance below one step can't be charged at all (#508). Null when the
 * balance can be charged exactly.
 */
export function cardChargeNote(
  balanceMinor: number,
  currency: string | null | undefined,
  gateway: ChargeGateway = "stripe",
): string | null {
  if (!currency || balanceMinor <= 0 || isStripeChargeable(balanceMinor, currency, gateway))
    return null;
  const code = currency.toUpperCase();
  const step = stripeChargeStepText(code, gateway);
  if (balanceMinor < chargeStepMinor(code, gateway) || moneyDecimals(code) === 0)
    return belowCardStepMessage(balanceMinor, code, gateway);
  const charged = stripeCardCharge(balanceMinor, 0, code, gateway).chargeMinor;
  const by = gateway === "paypal" ? "with PayPal" : "by card";
  return `${gatewayPayments(gateway)} in ${code} are charged in steps of ${step}: paying ${formatCurrencyMinor(balanceMinor, code)} ${code} ${by} charges ${formatCurrencyMinor(charged, code)} ${code}.`;
}

/** A payment schedule's installments for the portal and the PDF: amounts as decimal strings. */
export function publicSchedule(installments: InstallmentProgress[], currency?: string | null) {
  return installments.map((i) => ({
    position: i.position,
    dueDate: i.dueDate,
    amount: formatCurrencyMinor(i.amountMinor, currency),
    paid: formatCurrencyMinor(i.paidMinor, currency),
    due: formatCurrencyMinor(i.dueMinor, currency),
    status: i.status,
  }));
}

/** The deposit's status for the portal ("due", "partial", "paid"), or null when none is requested. */
function publicDepositStatus(
  choices: Pick<PaymentChoices, "depositMinor" | "depositDueMinor" | "depositStatus" | "currency">,
) {
  if (choices.depositStatus === "none") return null;
  return {
    amount: formatCurrencyMinor(choices.depositMinor, choices.currency),
    due: formatCurrencyMinor(choices.depositDueMinor, choices.currency),
    status: choices.depositStatus,
  };
}

export const InvoiceCheckoutInput = TokenInput.extend({
  amount: z.union([z.number(), z.string().max(40)]).optional(),
  tipAmount: z
    .union([z.number(), z.string().max(40)])
    .nullable()
    .optional(),
  email: z.unknown().optional(),
});

/**
 * Settings → Payment Options, as the client portal sees them: whether a client may pay part of the
 * balance (FreshBooks "partial payments") and add a tip on top of what's due.
 */
export function invoicePaymentOptions(ctx: Pick<OpContext, "db">) {
  const options = settingsOf(ctx)["payment-options"];
  return {
    allowPartialPayments: Boolean(options?.allowPartial),
    allowTips: Boolean(options?.allowTips),
  };
}

/**
 * Runs one Pay click at a time per invoice, so a double click or a second tab sees the Checkout the
 * first one made; staff's Charge Card and AutoPay wait in the same queue (../payments/charge-lock.ts).
 */
export { oneAtATime };

/** POST /api/public/invoices/:token/checkout (and /pay): starts a Stripe Checkout session, or reuses the open one. */
export const invoiceCheckout = defineOp({
  access: "public",
  input: InvoiceCheckoutInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "checkout", 20);
    const found = findInvoiceByToken(ctx, input.token);
    if (!found) throw new OpError(404, "Invoice not found");
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe) {
      throw new OpError(501, "Online payment is not available for this invoice.", {
        code: "payment_unavailable",
        paymentInstructions: paymentInstructions(ctx, found.terms),
      });
    }
    return oneAtATime(ctx.db, found.sourceId, () => startInvoiceCheckout(ctx, input, stripe));
  },
});

/**
 * What a Pay click charges: the balance, the deposit or installment due, or (partial payments on) the
 * amount entered, plus a tip when tips are on. Shared by Stripe Checkout and PayPal.
 */
export function resolveInvoicePayAmount(
  ctx: OpContext,
  inv: InvoiceRow,
  input: { amount?: number | string; tipAmount?: number | string | null },
  /** The amounts are fitted to what the gateway can charge exactly (stripeCardCharge, #523, #535). */
  gateway: ChargeGateway = "paypal",
): { amountMinor: number; tipMinor: number; chargeMinor: number } {
  const paymentOptions = invoicePaymentOptions(ctx);
  const choices = invoicePaymentChoices(ctx, inv);
  let amountMinor = choices.outstandingMinor;
  if (input.amount !== undefined && input.amount !== "") {
    // The whole balance, the deposit still due, or (partial payments on) an amount from the minimum up.
    const currency = inv.currencyCode || getBusinessProfile(ctx.db).currency;
    const requested = parseScaled(input.amount, moneyScale(currency));
    const error =
      requested === null
        ? "Enter the amount to pay."
        : // Whole units in JPY or UGX: 100,000.50 UGX is refused, not charged as 100,001. KWD keeps 3,
          // and 10.005 USD is refused, not charged as 10.01 (#717).
          moneyAmountProblem(input.amount, currency) ||
          chosenAmountError(choices, Number(requested));
    if (error) throw new OpError(400, error, { code: "invalid_amount" });
    amountMinor = Number(requested);
  }
  // Settings → Payment Options → tips: added on top and recorded as Other Income (Tips).
  let tipMinor = 0;
  if (
    paymentOptions.allowTips &&
    input.tipAmount !== undefined &&
    input.tipAmount !== null &&
    input.tipAmount !== ""
  ) {
    const tip = Number(input.tipAmount);
    if (!Number.isFinite(tip) || tip < 0)
      throw new OpError(400, "Invalid tip amount", { code: "invalid_tip" });
    // Too large a tip is its own error, so the client is told the most it can add (#701).
    if (tip > MAX_TIP)
      throw new OpError(400, `Enter a tip up to ${MAX_TIP.toLocaleString("en-US")}.`, {
        code: "tip_too_large",
        max: String(MAX_TIP),
      });
    // A tip in JPY or UGX is whole units too, so the charge is one Stripe can take exactly.
    const tipCurrency = inv.currencyCode || getBusinessProfile(ctx.db).currency;
    // More decimals than the currency keeps are refused, not rounded (#717).
    const tipProblem = moneyAmountProblem(input.tipAmount, tipCurrency);
    if (tipProblem) throw new OpError(400, tipProblem, { code: "invalid_tip" });
    tipMinor = roundMinorToCurrency(currencyMinor(input.tipAmount, tipCurrency), tipCurrency);
  }
  return cardPayAmount(ctx, inv, choices, amountMinor, tipMinor, gateway);
}

/**
 * A card payment's amounts in a currency Stripe charges in steps (KWD 0.010; JPY, UGX, ISK whole
 * units; #523, #508), or a PayPal payment's in one PayPal charges in whole units (HUF, TWD; #535). The amount the page showed and sent is what Stripe charges and what the invoice
 * records: a partial amount must be one Stripe can charge; the balance is charged rounded up, the few
 * fils above it recorded as card rounding when the payment arrives; a tip takes the rounding of the
 * total. A balance below one step (a pre-#459 ¥0.50) can't be charged without making a new fraction
 * of credit, so it is refused and staff settle it with an exact payment.
 */
function cardPayAmount(
  ctx: OpContext,
  inv: InvoiceRow,
  choices: PaymentChoices,
  amountMinor: number,
  tipMinor: number,
  gateway: ChargeGateway,
): { amountMinor: number; tipMinor: number; chargeMinor: number } {
  const currency = (inv.currencyCode || getBusinessProfile(ctx.db).currency).toUpperCase();
  const problem = cardAmountProblem(amountMinor, choices.outstandingMinor, currency, gateway);
  if (problem) throw new OpError(problem.status, problem.message, { code: problem.code });
  const charge = stripeCardCharge(amountMinor, tipMinor, currency, gateway);
  return { amountMinor, tipMinor: charge.tipMinor, chargeMinor: charge.chargeMinor };
}

async function startInvoiceCheckout(
  ctx: OpContext,
  input: z.infer<typeof InvoiceCheckoutInput>,
  stripe: NonNullable<ReturnType<typeof getStripeCheckoutConfig>>,
) {
  const { db } = ctx;
  // Read again: the click queued before this one may have changed it.
  const inv = findInvoiceByToken(ctx, input.token);
  if (!inv) throw new OpError(404, "Invoice not found");
  if (!isInvoicePayable(inv))
    throw new OpError(409, "This invoice cannot be paid online.", { code: "not_payable" });
  assertStripeCurrency(ctx, stripe, inv.currencyCode || getBusinessProfile(db).currency);
  const { amountMinor, tipMinor, chargeMinor } = resolveInvoicePayAmount(ctx, inv, input, "stripe");
  const base = publicBase(ctx);
  const profile = getBusinessProfile(db);
  const currency = (inv.currencyCode || profile.currency).toUpperCase();
  const encoded = encodeURIComponent(input.token);
  // Auto-bill clients: Stripe saves the card for the next recurring invoice. A share link carries no
  // sign-in, so whoever pays through it may not be the account holder: the card is saved only when
  // the client has none yet. Replacing one is the holder's, through their client account.
  const saveCard =
    clientUsesAutoBill(db, inv.clientSourceId) && !getSavedCard(db, inv.clientSourceId);
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const prior = isRecord(raw.stripe_checkout) ? stringOrNull(raw.stripe_checkout.id) : null;
  // A Checkout made before auto-bill was turned on (or off) doesn't match: make a new one.
  const priorSavesCard = isRecord(raw.stripe_checkout) && raw.stripe_checkout.save_card === true;
  // The same total can split differently between the invoice and a tip: only the same split is reused.
  // A client-portal Checkout for this one invoice (no tip there) records its amount as text.
  const stored = isRecord(raw.stripe_checkout) ? raw.stripe_checkout : null;
  const priorSplitMatches =
    stored !== null &&
    (stored.portal === true
      ? stored.count === 1 &&
        tipMinor === 0 &&
        stored.amount ===
          formatCurrencyMinor(amountMinor, inv.currencyCode || getBusinessProfile(db).currency)
      : stored.amount_minor === amountMinor && stored.tip_minor === tipMinor);
  try {
    // A Charge Card PaymentIntent staff left open for a typed card is canceled first, so it can't be
    // paid as well as this Checkout (#558). Staff's card that went through first is recorded now.
    const typed = await settleTypedCharge(
      { db, sqlite: ctx.sqlite, recordEvent: ctx.services.recordEvent, stripe },
      inv.sourceId,
    );
    if (typed === "clearing")
      throw new OpError(
        409,
        "A payment for this invoice is already in progress. Refresh the page later to see it.",
        { code: "payment_in_progress" },
      );
    if (typed === "recorded") {
      const now = findInvoiceByToken(ctx, input.token);
      if (!now || !isInvoicePayable(now))
        throw new OpError(409, "This invoice has been paid. Refresh the page to see it.", {
          code: "already_paid",
        });
      return await startInvoiceCheckout(ctx, input, stripe);
    }
    // A Checkout made earlier for this invoice: reuse it if it can still be paid, or expire it before
    // making another. One paid while its webhook was missed is recorded now (checkout-reconcile.ts).
    if (prior) {
      const settled = await settlePriorCheckout(ctx, stripe, prior);
      if (settled.state === "clearing") {
        throw new OpError(
          409,
          "A payment for this invoice is already in progress. Refresh the page later to see it.",
          { code: "payment_in_progress" },
        );
      }
      if (settled.state === "recorded") {
        // The amount due changed: start over with the invoice as it is now.
        const now = findInvoiceByToken(ctx, input.token);
        if (!now || !isInvoicePayable(now))
          throw new OpError(409, "This invoice has been paid. Refresh the page to see it.", {
            code: "already_paid",
          });
        return await startInvoiceCheckout(ctx, input, stripe);
      }
      if (settled.state === "open") {
        const open = settled.session;
        if (
          priorSavesCard === saveCard &&
          priorSplitMatches &&
          open.url &&
          open.currency === currency.toLowerCase() &&
          open.amountTotal === toStripeAmount(currencyNumber(chargeMinor, currency), currency)
        ) {
          return { ok: true as const, url: open.url, checkoutUrl: open.url };
        }
        await expireStripeCheckoutSession(stripe, prior);
      }
    }
    const session = await createStripeCheckoutSession(stripe, {
      amount: currencyNumber(chargeMinor, currency),
      currency,
      productName:
        `Invoice ${inv.invoiceNumber ?? ""}${profile.name ? ` — ${profile.name}` : ""}${tipMinor > 0 ? " (with tip)" : ""}`.trim(),
      successUrl: `${base}/view/invoice/${encoded}?checkout=success`,
      cancelUrl: `${base}/view/invoice/${encoded}?checkout=cancelled`,
      // The address the client typed, else the client's own (FreshBooks fills in the client's email).
      customerEmail: prefillEmail(input.email) ?? clientEmail(db, inv.clientSourceId),
      locale: stripeCheckoutLocale(clientDocumentLocale(db, inv.clientSourceId)),
      metadata: {
        freshbos_kind: "invoice",
        invoice_source_id: inv.sourceId,
        ...(tipMinor > 0 ? { tip_amount: formatCurrencyMinor(tipMinor, currency) } : {}),
        ...(saveCard ? { save_card: "1" } : {}),
      },
      ...(saveCard
        ? {
            saveCard: {
              customerId: getSavedCard(db, inv.clientSourceId)?.customerId ?? null,
              payerType: padPayerType(db, inv.clientSourceId),
            },
          }
        : {}),
    });
    // Read raw JSON again so an edit saved while Stripe answered isn't overwritten.
    const latest = db
      .select({ rawJson: invoices.rawJson })
      .from(invoices)
      .where(eq(invoices.sourceId, inv.sourceId))
      .get()?.rawJson;
    db.update(invoices)
      .set({
        rawJson: {
          ...(isRecord(latest) ? latest : {}),
          stripe_checkout: rememberedCheckout({
            id: session.id,
            amount_minor: amountMinor,
            tip_minor: tipMinor,
            ...(saveCard ? { save_card: true } : {}),
          }),
        },
      })
      .where(eq(invoices.sourceId, inv.sourceId))
      .run();
    // If its webhook never comes, the alarm reads the session from Stripe (checkout-reconcile.ts).
    await ctx.services.scheduleAlarm?.(Date.now() + FIRST_CHECK_MS);
    return { ok: true as const, url: session.url, checkoutUrl: session.url };
  } catch (err) {
    if (err instanceof OpError) throw err;
    throw checkoutFailure(ctx, err, {
      invoiceSourceId: inv.sourceId,
      invoiceNumber: inv.invoiceNumber,
      currencyCode: currency,
    });
  }
}

// ---------------------------------------------------------------------------
// Public estimate portal
// ---------------------------------------------------------------------------

export const getEstimate = defineOp({
  access: "public",
  input: TokenInput,
  run: (ctx, { token }) => {
    publicRateLimit(ctx, "doc");
    const { db } = ctx;
    const est = findEstimateByToken(ctx, token);
    if (!est) throw new OpError(404, "Estimate not found");
    const lines = db
      .select()
      .from(estimateLines)
      .where(eq(estimateLines.estimateSourceId, est.sourceId))
      .orderBy(asc(estimateLines.position), asc(estimateLines.id))
      .all();
    const raw = isRecord(est.rawJson) ? est.rawJson : {};
    const signature = isRecord(raw.signature) ? raw.signature : null;
    const deposit = estimateDeposit(ctx, est);
    return {
      ok: true as const,
      data: {
        token,
        estimate: {
          token,
          estimateNumber: est.estimateNumber ?? "",
          status: est.uiStatus ?? est.displayStatus ?? est.status ?? "",
          accepted: Boolean(est.accepted),
          acceptable: isEstimateAcceptable(est, ctx),
          // Valid Until (#509), and whether it has passed (the client can't accept it then).
          validUntil: estimateValidUntil(est),
          expired: !est.accepted && !est.invoiced && isEstimateExpired(ctx, est),
          createDate: est.createDate ?? "",
          currencyCode: est.currencyCode ?? getBusinessProfile(db).currency,
          description: est.description ?? "",
          notes: est.notes ?? "",
          terms: est.terms ?? "",
          poNumber: est.poNumber ?? "",
          discountValue: est.discountValue ?? "0",
          discountTotal: est.discountTotal ?? "0",
          ...publicDeposit(est.rawJson, { currencyCode: est.currencyCode }),
          amount: est.amount ?? "0",
          isProposal: Boolean(est.isProposal),
          // Sanitised again on the way out; images are served by the estimateImage op below.
          proposalSections: normalizeProposalSections(storedProposalSections(est)),
          acceptedBy: signature
            ? { name: String(signature.name ?? ""), acceptedAt: String(signature.acceptedAt ?? "") }
            : null,
          style: {
            ...resolveDocumentStyle(raw, documentBrandFrom(settingsOf(ctx))),
            styleOverride: true,
          },
          ...billTo(est, documentClient(db, est)),
        },
        lines: lines.map(lineDto),
        totals: totalsFor(lines, est.discountTotal, est.amount, est.currencyCode),
        business: publicBusiness(ctx),
        // The deposit the client pays once they accept (FreshBooks: "Deposit Due"), and the invoice it went to.
        deposit,
        pdfUrl: `/api/public/estimates/${encodeURIComponent(token)}/pdf`,
        documentLocale: clientDocumentLocale(db, est.clientSourceId),
        attachments: publicAttachments(ctx, "estimate", est.sourceId, token),
      },
    };
  },
});

type EstimateRow = typeof estimates.$inferSelect;

/** The live invoice an estimate was converted to, if any. */
function invoiceFromEstimate(ctx: OpContext, estimateSourceId: string): InvoiceRow | undefined {
  return ctx.db
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.estimateSourceId, estimateSourceId),
        sql`coalesce(${invoices.visibilityState}, 0) <> 1`,
      ),
    )
    .get();
}

/**
 * Whether staff moved the invoice made from this estimate to another client. That revoked the
 * invoice's share link, so the estimate's link mustn't hand its first client a new one.
 */
function invoiceMovedAway(est: EstimateRow, inv: InvoiceRow | undefined): boolean {
  return Boolean(inv) && (inv!.clientSourceId ?? null) !== (est.clientSourceId ?? null);
}

/**
 * Whether staff deleted an invoice made from this estimate. The client's link doesn't make another:
 * the business decides what's owed now, so the client is asked to contact it.
 */
function estimateInvoiceDeleted(ctx: OpContext, estimateSourceId: string): boolean {
  return Boolean(
    ctx.db
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(
          eq(invoices.estimateSourceId, estimateSourceId),
          sql`coalesce(${invoices.visibilityState}, 0) = 1`,
        ),
      )
      .get(),
  );
}

/** An estimate's deposit for the portal: what it asks for, its status, and whether the client can pay it now. */
function estimateDeposit(ctx: OpContext, est: EstimateRow) {
  const { amountMinor } = requestedDepositMinor(
    est.rawJson,
    currencyMinor(est.amount, est.currencyCode),
    {
      currencyCode: est.currencyCode,
    },
  );
  if (amountMinor <= 0) return null;
  const accepted = Boolean(est.accepted);
  const found = invoiceFromEstimate(ctx, est.sourceId);
  // An invoice moved to another client is no longer this client's: shown as if staff deleted it.
  const moved = invoiceMovedAway(est, found);
  const inv = moved ? undefined : found;
  const currency = (
    est.currencyCode ||
    inv?.currencyCode ||
    getBusinessProfile(ctx.db).currency
  ).toUpperCase();
  const stripeConfig = getStripeCheckoutConfig(ctx);
  const stripe = Boolean(stripeConfig) && stripeCanCharge(ctx.db, stripeConfig, currency);
  if (inv) {
    // Converted: the invoice holds the deposit and its payments.
    const choices = invoicePaymentChoices(ctx, inv);
    const payable = stripe && isInvoicePayable(inv) && accepted;
    return {
      amount: formatCurrencyMinor(choices.depositMinor || amountMinor, est.currencyCode),
      due: formatCurrencyMinor(choices.depositDueMinor, est.currencyCode),
      status: choices.depositStatus === "none" ? ("due" as const) : choices.depositStatus,
      payable: payable && choices.depositDueMinor > 0,
      // A draft invoice isn't the client's to see yet.
      invoiceUrl: isInvoiceDraft(inv)
        ? null
        : `${publicBase(ctx)}/view/invoice/${getOrCreatePublicToken(ctx.sqlite, "invoice", inv.sourceId)}`,
    };
  }
  const { dueMinor, status } = depositProgress(amountMinor, 0);
  // Rounded up as the invoice it becomes will ask for it (chargeableChoices).
  const step = chargeStepOfChoices(ctx, currency);
  const offeredMinor = Math.min(
    Math.ceil(dueMinor / step) * step,
    currencyMinor(est.amount, est.currencyCode),
  );
  const invoiceDeleted = moved || estimateInvoiceDeleted(ctx, est.sourceId);
  return {
    amount: formatCurrencyMinor(amountMinor, est.currencyCode),
    due: formatCurrencyMinor(offeredMinor, est.currencyCode),
    status,
    // Payable once accepted, while the estimate isn't archived or deleted and staff haven't deleted
    // the invoice it became.
    payable: stripe && accepted && (est.visibilityState ?? 0) === 0 && !invoiceDeleted,
    ...(invoiceDeleted ? { contactToPay: true } : {}),
    invoiceUrl: null,
  };
}

export const EstimateCheckoutInput = TokenInput.extend({
  /** "deposit" pays the deposit still due; "full" pays the whole balance. */
  pay: z.enum(["deposit", "full"]).optional(),
  email: z.unknown().optional(),
});

/**
 * POST /api/public/estimates/:token/checkout: pays an accepted estimate's deposit (or all of it). Like FreshBooks,
 * the estimate becomes an invoice (sent to the client) and the payment is recorded on that invoice, so the rest
 * of the balance is then due on it as usual.
 */
export const estimateCheckout = defineOp({
  access: "public",
  input: EstimateCheckoutInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "checkout", 20);
    const found = findEstimateByToken(ctx, input.token);
    if (!found) throw new OpError(404, "Estimate not found");
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe) {
      throw new OpError(501, "Online payment is not available for this estimate.", {
        code: "payment_unavailable",
        paymentInstructions: paymentInstructions(ctx, found.terms),
      });
    }
    // Before the estimate is converted: a currency Stripe can't charge is refused up front (#461).
    assertStripeCurrency(ctx, stripe, found.currencyCode || getBusinessProfile(ctx.db).currency);
    // The deposit the share page shows the client: the charge must be exactly that.
    const shown = estimateDeposit(ctx, found);
    const invoiceToken = await oneAtATime(ctx.db, `estimate:${found.sourceId}`, async () =>
      invoiceForEstimatePayment(ctx, input.token),
    );
    const inv = findInvoiceByToken(ctx, invoiceToken);
    if (!inv) throw new OpError(404, "Invoice not found");
    const choices = invoicePaymentChoices(ctx, inv);
    if (
      input.pay !== "full" &&
      shown &&
      shown.due !== formatCurrencyMinor(choices.depositDueMinor, inv.currencyCode)
    ) {
      // The invoice asks for a different deposit than the page showed (it was edited after the estimate
      // was converted): don't charge an amount the client didn't see. The page shows the invoice's now.
      throw new OpError(409, "The deposit has changed. Reload the page to see the amount due.", {
        code: "deposit_changed",
      });
    }
    const amount =
      input.pay === "full" || choices.depositDueMinor <= 0
        ? undefined
        : formatCurrencyMinor(choices.depositDueMinor, inv.currencyCode);
    const result = await oneAtATime(ctx.db, inv.sourceId, () =>
      startInvoiceCheckout(ctx, { token: invoiceToken, amount, email: input.email }, stripe),
    );
    return {
      ...result,
      invoiceUrl: `${publicBase(ctx)}/view/invoice/${encodeURIComponent(invoiceToken)}`,
    };
  },
});

/** The share token of the invoice an accepted estimate's payment goes to, converting the estimate if needed. */
async function invoiceForEstimatePayment(ctx: OpContext, token: string): Promise<string> {
  const est = findEstimateByToken(ctx, token);
  if (!est) throw new OpError(404, "Estimate not found");
  if (!est.accepted) throw new OpError(409, "Accept the estimate before paying its deposit.");
  if ((est.visibilityState ?? 0) !== 0)
    throw new OpError(409, "This estimate can no longer be paid online.", { code: "not_payable" });
  if (
    requestedDepositMinor(est.rawJson, currencyMinor(est.amount, est.currencyCode), {
      currencyCode: est.currencyCode,
    }).amountMinor <= 0
  )
    throw new OpError(409, "This estimate doesn't ask for a deposit.");
  let inv = invoiceFromEstimate(ctx, est.sourceId);
  if (invoiceMovedAway(est, inv) || (!inv && estimateInvoiceDeleted(ctx, est.sourceId)))
    throw new OpError(
      409,
      "This estimate can't be paid online. Please contact the business to pay it.",
      { code: "contact_business" },
    );
  if (!inv) {
    const converted = (await executeResourceAction(
      ctx.db,
      "estimates",
      est.sourceId,
      "convert_to_invoice",
    )) as { ok: boolean; invoiceSourceId?: string; error?: string };
    if (!converted.ok || !converted.invoiceSourceId)
      throw new OpError(409, converted.error ?? "This estimate can't be paid online.", {
        code: "not_payable",
      });
    // The client is paying it now, so it is sent, not a draft.
    await executeResourceAction(ctx.db, "invoices", converted.invoiceSourceId, "mark_sent");
    inv = invoiceFromEstimate(ctx, est.sourceId);
  }
  if (!inv || invoiceMovedAway(est, inv) || !isInvoicePayable(inv))
    throw new OpError(409, "This estimate's invoice can't be paid online.", {
      code: "not_payable",
    });
  return getOrCreatePublicToken(ctx.sqlite, "invoice", inv.sourceId);
}

export const estimatePdf = defineOp({
  access: "public",
  input: TokenInput,
  run: async (ctx, { token }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "pdf", 30);
    const est = findEstimateByToken(ctx, token);
    if (!est) throw new OpError(404, "Estimate not found");
    const bytes = await oneProposalPdfAtATime(ctx.sqlite, async () => {
      const options = {
        logo: await loadDocumentLogo(ctx.db, ctx.storage),
        proposalImages: await loadProposalImages(ctx.db, ctx.storage, est.sourceId),
      };
      return pdfWithFonts(() => generateEstimatePdfBuffer(ctx.db, est.sourceId, options));
    });
    if (!bytes) throw new OpError(404, "Estimate not found");
    return {
      bytes: new Uint8Array(bytes),
      filename: `Estimate-${est.estimateNumber || "document"}.pdf`,
      mediaType: "application/pdf",
    };
  },
});

/** GET /api/public/estimates/:token/attachments/:fileSourceId: one of the estimate's attachments. */
export const estimateAttachment = defineOp({
  access: "public",
  input: AttachmentTokenInput,
  run: (ctx, { token, fileSourceId }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "attachment", 60);
    const est = findEstimateByToken(ctx, token);
    if (!est) throw new OpError(404, "Estimate not found");
    return readDocumentAttachment(ctx, "estimate", est.sourceId, fileSourceId);
  },
});

/** Where that attachment is stored, for the route to stream it from R2. Same checks as `estimateAttachment`. */
export const estimateAttachmentLocate = defineOp({
  access: "public",
  input: AttachmentTokenInput,
  run: (ctx, { token, fileSourceId }) => {
    publicRateLimit(ctx, "attachment", 60);
    const est = findEstimateByToken(ctx, token);
    if (!est) throw new OpError(404, "Estimate not found");
    return locateDocumentAttachment(ctx, "estimate", est.sourceId, fileSourceId);
  },
});

/**
 * GET /api/public/estimates/:token/images/:fileSourceId: an image shown in the proposal's sections.
 * Only files the sections refer to are served.
 */
export const estimateImage = defineOp({
  access: "public",
  input: AttachmentTokenInput,
  run: async (ctx, { token, fileSourceId }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "attachment", 120);
    const est = findEstimateByToken(ctx, token);
    if (!est) throw new OpError(404, "Estimate not found");
    const found = await readProposalImage(ctx.db, ctx.storage, est, fileSourceId);
    if (!found) throw new OpError(404, "Image not found");
    return found;
  },
});

export const estimateViewed = defineOp({
  access: "public",
  input: TokenInput,
  run: (ctx, { token }) => {
    publicRateLimit(ctx, "viewed", 30);
    const est = findEstimateByToken(ctx, token);
    if (!est) throw new OpError(404, "Estimate not found");
    // A signed-in team member opening the client's link isn't the client viewing it (#762).
    if (ctx.session) return { ok: true as const };
    // An accepted or converted (invoiced) estimate keeps its status: opening it isn't a new view.
    if (!est.accepted && !est.invoiced && isEstimateSent(est)) {
      const rawObj = isRecord(est.rawJson) ? est.rawJson : {};
      ctx.db
        .update(estimates)
        .set({
          displayStatus: "viewed",
          uiStatus: "viewed",
          rawJson: {
            ...rawObj,
            display_status: "viewed",
            ui_status: "viewed",
            last_viewed_at: new Date().toISOString(),
          },
        })
        .where(eq(estimates.sourceId, est.sourceId))
        .run();
      ctx.services.recordEvent("estimate.viewed", "public-portal", {
        estimateSourceId: est.sourceId,
        estimateNumber: est.estimateNumber,
        organization: est.organization,
      });
    }
    return { ok: true as const };
  },
});

export const EstimateAcceptInput = TokenInput.extend({
  signerName: z.unknown().optional(),
  /** Older clients sent `signatureName`. */
  signatureName: z.unknown().optional(),
  comment: z.unknown().optional(),
});

export const estimateAccept = defineOp({
  access: "public",
  input: EstimateAcceptInput,
  run: (ctx, input) => {
    publicRateLimit(ctx, "accept", 10);
    const est = findEstimateByToken(ctx, input.token);
    if (!est) throw new OpError(404, "Estimate not found");
    if (!est.accepted && !est.invoiced && isEstimateExpired(ctx, est))
      throw new OpError(
        409,
        `This estimate expired on ${estimateValidUntil(est)} and can no longer be accepted. Contact the business for an updated one.`,
        { code: "estimate_expired" },
      );
    if (!isEstimateAcceptable(est))
      throw new OpError(409, "This estimate can no longer be accepted.");
    const signerName = String(input.signerName ?? input.signatureName ?? "")
      .replaceAll(/[\u0000-\u001f]/g, " ")
      .trim()
      .slice(0, 120);
    if (!signerName) throw new OpError(400, "Type your full name to accept");
    const comment = typeof input.comment === "string" ? input.comment.slice(0, 2000) : null;

    const acceptedAt = new Date().toISOString();
    const ip = ctx.request.clientIp;
    const userAgent = (ctx.request.userAgent ?? "").slice(0, 300);
    const existingLogs = Array.isArray(est.auditLogsJson) ? est.auditLogsJson : [];
    const rawObj = isRecord(est.rawJson) ? est.rawJson : {};
    ctx.db
      .update(estimates)
      .set({
        accepted: true,
        status: "accepted",
        uiStatus: "accepted",
        displayStatus: "accepted",
        v3Status: "accepted",
        auditLogsJson: [
          ...existingLogs,
          {
            action: "accepted",
            signatureName: signerName,
            comment,
            timestamp: acceptedAt,
            via: "client-portal",
          },
        ],
        updatedAt: acceptedAt.replace("T", " ").slice(0, 19),
        rawJson: {
          ...rawObj,
          accepted: true,
          status: "accepted",
          ui_status: "accepted",
          display_status: "accepted",
          v3_status: "accepted",
          signature: { name: signerName, comment, acceptedAt, ip, userAgent },
        },
      })
      .where(eq(estimates.sourceId, est.sourceId))
      .run();

    ctx.services.recordEvent("estimate.accepted", "public-portal", {
      estimateSourceId: est.sourceId,
      estimateNumber: est.estimateNumber,
      organization: est.organization,
      signatureName: signerName,
    });
    return {
      ok: true as const,
      data: { accepted: true, signature: { name: signerName, acceptedAt } },
    };
  },
});

// ---------------------------------------------------------------------------
// Public checkout links
// ---------------------------------------------------------------------------

export const getCheckoutLink = defineOp({
  access: "public",
  input: SlugInput,
  run: (ctx, { slug }) => {
    publicRateLimit(ctx, "doc");
    const link = findPublicCheckoutLink(ctx, slug);
    if (!link) throw new OpError(404, "Checkout link not found");
    const taxRow = link.taxSourceId
      ? ctx.db.select().from(taxes).where(eq(taxes.sourceId, link.taxSourceId)).get()
      : undefined;
    const currencyCode = (link.currencyCode || getBusinessProfile(ctx.db).currency).toUpperCase();
    const stripeConfig = getStripeCheckoutConfig(ctx);
    const stripe = Boolean(stripeConfig) && stripeCanCharge(ctx.db, stripeConfig, currencyCode);
    return {
      ok: true as const,
      data: {
        urlSlug: slug,
        name: link.name ?? "",
        description: link.description ?? "",
        amount: link.amount ?? "",
        currencyCode,
        tax: taxRow ? { name: taxRow.name ?? "", rate: taxRow.amount ?? "0" } : null,
        allowTips: Boolean(settingsOf(ctx)["payment-options"]?.allowTips),
        onlinePayment: {
          available: stripe,
          provider: stripe ? ("stripe" as const) : null,
        },
        paymentInstructions: paymentInstructions(ctx),
        business: publicBusiness(ctx),
      },
    };
  },
});

export const CheckoutLinkCheckoutInput = SlugInput.extend({
  amount: z.union([z.number(), z.string().max(40)]).optional(),
  tipAmount: z
    .union([z.number(), z.string().max(40)])
    .nullable()
    .optional(),
  email: z.unknown().optional(),
});

export const checkoutLinkCheckout = defineOp({
  access: "public",
  input: CheckoutLinkCheckoutInput,
  run: async (ctx, input) => {
    publicRateLimit(ctx, "checkout", 20);
    const link = findPublicCheckoutLink(ctx, input.slug);
    if (!link) throw new OpError(404, "Checkout link not found");
    const stripe = getStripeCheckoutConfig(ctx);
    if (!stripe)
      throw new OpError(501, "Online payment is not available.", {
        paymentInstructions: paymentInstructions(ctx),
      });
    const pricing = checkoutLinkPricing(ctx, link, input);
    assertStripeCurrency(ctx, stripe, pricing.currency);
    const base = publicBase(ctx);
    const encoded = encodeURIComponent(input.slug);
    const business = businessLinkParam(ctx.sqlite);
    try {
      const session = await createStripeCheckoutSession(stripe, {
        amount: pricing.total,
        currency: pricing.currency,
        productName: link.name || "Payment",
        successUrl: `${base}/checkout/${encoded}?checkout=success${business}`,
        cancelUrl: `${base}/checkout/${encoded}?checkout=cancelled${business}`,
        customerEmail: prefillEmail(input.email),
        metadata: {
          freshbos_kind: "checkout_link",
          checkout_link_source_id: link.sourceId,
          base_amount: storedMoney(pricing.base, pricing.currency),
          tip_amount: storedMoney(pricing.tip, pricing.currency),
        },
      });
      return { ok: true as const, url: session.url, checkoutUrl: session.url };
    } catch (err) {
      throw checkoutFailure(ctx, err, {
        checkoutLinkSourceId: link.sourceId,
        currencyCode: pricing.currency,
      });
    }
  },
});

/** True while the Checkout remembered on an invoice has no recorded payment. */
function stripeCheckoutPending(ctx: OpContext, rawJson: unknown): boolean {
  const raw = isRecord(rawJson) ? rawJson : {};
  const id = isRecord(raw.stripe_checkout) ? stringOrNull(raw.stripe_checkout.id) : null;
  return Boolean(id && !isCheckoutRecorded(ctx.sqlite, id));
}
