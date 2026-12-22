/**
 * GET / POST /api/payments/:sourceId/thank-you: "Send a thank you" for a payment, as FreshBooks
 * offers on a payment notification (#629). GET fills the payment thank-you template (Settings →
 * Email → Email templates) for this payment; POST sends what the dialog shows, with no PDF, filed
 * in Sent Emails under the payment. The invoice link stays {{link}} until it is sent.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { clientContacts, clients } from "../../db/schema";
import { paymentThankYouDraft, sendPaymentThankYou } from "../notifications/notification-emails";
import { isEmailConfigured, parseAddressList } from "../services/email-service";
import { assertEmailHourlyLimit } from "./domain-activity";
import { assertClientRefsVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const ThankYouInfoInput = z.object({ sourceId: z.string().min(1).max(200) });

export const ThankYouInput = ThankYouInfoInput.extend({
  to: z.string().trim().min(3).max(1000),
  cc: z.string().trim().max(1000).optional().nullable(),
  subject: z.string().trim().min(1).max(300),
  message: z.string().min(1).max(20_000),
});

const depsOf = (ctx: OpContext) => ({ db: ctx.db, sqlite: ctx.sqlite, appUrl: ctx.env.appUrl });

function draftFor(ctx: OpContext, sourceId: string) {
  const draft = paymentThankYouDraft(depsOf(ctx), sourceId);
  if (!draft) throw new OpError(404, "Payment not found");
  // Client Access: a payment of a client the member can't see doesn't exist for them.
  try {
    assertClientRefsVisible(ctx, {
      clientSourceId: draft.clientSourceId,
      invoiceSourceId: draft.invoiceSourceId,
    });
  } catch {
    throw new OpError(404, "Payment not found");
  }
  // A payment refunded in full (#699): no "Thank you for your payment of $0.00".
  if (draft.refundedInFull)
    throw new OpError(
      409,
      "This payment was refunded in full, so there's nothing to thank the client for.",
    );
  return draft;
}

export const info = defineOp({
  access: "session",
  input: ThankYouInfoInput,
  run: (ctx, { sourceId }) => {
    const draft = draftFor(ctx, sourceId);
    return {
      ok: true as const,
      data: {
        to: draft.toEmail,
        subject: draft.subject,
        message: draft.body,
        invoiceSourceId: draft.invoiceSourceId,
        emailConfigured: isEmailConfigured(ctx.db),
      },
    };
  },
});

/** The client's own addresses (its email and its contacts'), lower-cased. */
function clientAddresses(ctx: OpContext, clientSourceId: string | null): Set<string> {
  const out = new Set<string>();
  if (!clientSourceId) return out;
  const add = (value: string | null | undefined) => {
    try {
      for (const a of parseAddressList(value ?? null)) out.add(a.toLowerCase());
    } catch {
      // A stored address that doesn't parse isn't one the email can go to anyway.
    }
  };
  add(
    ctx.db
      .select({ email: clients.email })
      .from(clients)
      .where(eq(clients.sourceId, clientSourceId))
      .get()?.email,
  );
  for (const c of ctx.db
    .select({ email: clientContacts.email })
    .from(clientContacts)
    .where(eq(clientContacts.clientSourceId, clientSourceId))
    .all())
    add(c.email);
  return out;
}

/**
 * Whoever handles payments may thank the client (#629), but only members who may write invoices
 * (Create Invoices) choose other recipients, and only members with Invoices get the invoice's
 * link put in: a thank-you is not a way to mail anyone, or to hand out invoice links.
 */
function thankYouLimits(
  ctx: OpContext,
  input: { to: string; cc?: string | null },
  clientSourceId: string | null,
): { includeLink: boolean } {
  const perms = ctx.session?.member.permissions;
  if (!perms || perms.role === "owner") return { includeLink: true };
  if (!(perms.modules.invoices && perms.capabilities.canCreateInvoices)) {
    let asked: string[];
    try {
      asked = [...parseAddressList(input.to), ...parseAddressList(input.cc ?? null)];
    } catch (err) {
      throw new OpError(400, err instanceof Error ? err.message : String(err));
    }
    const own = clientAddresses(ctx, clientSourceId);
    if (asked.some((a) => !own.has(a.toLowerCase())))
      throw new OpError(
        403,
        "Your role can send a thank-you only to the client's own email addresses",
      );
  }
  return { includeLink: perms.modules.invoices };
}

export const send = defineOp({
  access: "session",
  input: ThankYouInput,
  run: async (ctx, input) => {
    const draft = draftFor(ctx, input.sourceId);
    const { includeLink } = thankYouLimits(ctx, input, draft.clientSourceId);
    assertEmailHourlyLimit(ctx);
    const email = await sendPaymentThankYou(depsOf(ctx), {
      includeLink,
      paymentSourceId: input.sourceId,
      invoiceSourceId: draft.invoiceSourceId,
      clientSourceId: draft.clientSourceId,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      body: input.message,
    });
    ctx.services.recordEvent("payments.thank_you_sent", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      paymentSourceId: input.sourceId,
      invoiceSourceId: draft.invoiceSourceId,
      clientSourceId: draft.clientSourceId,
    });
    return { ok: true as const, email };
  },
});
