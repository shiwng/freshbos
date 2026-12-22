import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { deliverNotificationEmails } from "../notifications/notification-emails";
import { runProfile } from "../recurring/recurring";
import { createTypedResource } from "../repositories/resources";
import { getOrCreatePublicToken } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { STRIPE_API_VERSION } from "../stripe";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { getSavedCard, storeSavedCard } from "./saved-cards";

const WEBHOOK_SECRET = "whsec_test";
let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
  configureEmailBinding(null);
});

type Call = {
  method: string;
  path: string;
  params: URLSearchParams;
  idempotencyKey: string | null;
  stripeVersion: string | null;
};

/** A stand-in for the parts of Stripe's API that Freshbos calls. */
function fakeStripe(
  opts: { charge?: "succeed" | "decline" | "authenticate" | "lost-once" | "unreachable" } = {},
) {
  const calls: Call[] = [];
  let sessions = 0;
  let chargeCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const params = new URLSearchParams(method === "POST" ? String(init?.body ?? "") : u.search);
      calls.push({
        method,
        path: u.pathname,
        params,
        idempotencyKey: headers.get("Idempotency-Key"),
        stripeVersion: headers.get("Stripe-Version"),
      });
      if (method === "POST" && u.pathname === "/v1/checkout/sessions") {
        sessions += 1;
        return Response.json({
          id: `cs_${sessions}`,
          url: `https://checkout.stripe.com/c/cs_${sessions}`,
        });
      }
      if (method === "GET" && u.pathname.startsWith("/v1/checkout/sessions/")) {
        const id = u.pathname.split("/").pop();
        return Response.json({
          id,
          status: "open",
          url: `https://checkout.stripe.com/c/${id}`,
          amount_total: 8000,
          currency: "usd",
          payment_status: "unpaid",
        });
      }
      if (method === "POST" && /^\/v1\/checkout\/sessions\/[^/]+\/expire$/.test(u.pathname)) {
        return Response.json({ id: u.pathname.split("/")[4], status: "expired" });
      }
      if (method === "GET" && u.pathname.startsWith("/v1/payment_intents/")) {
        return Response.json({
          id: u.pathname.split("/").pop(),
          customer: "cus_1",
          payment_method: {
            id: "pm_1",
            type: "card",
            card: { brand: "visa", last4: "4242", exp_month: 4, exp_year: 2030 },
          },
        });
      }
      if (method === "POST" && u.pathname === "/v1/payment_intents") {
        chargeCalls += 1;
        // The request may or may not have reached Stripe: no answer came back.
        if (opts.charge === "unreachable" || (opts.charge === "lost-once" && chargeCalls === 1))
          throw new TypeError("fetch failed");
        if (opts.charge === "decline") {
          return Response.json(
            {
              error: {
                type: "card_error",
                code: "card_declined",
                decline_code: "insufficient_funds",
                message: "Your card has insufficient funds.",
                payment_intent: { id: "pi_declined", status: "requires_payment_method" },
              },
            },
            { status: 402 },
          );
        }
        if (opts.charge === "authenticate") {
          return Response.json(
            {
              error: {
                type: "card_error",
                code: "authentication_required",
                decline_code: "authentication_required",
                message:
                  "This payment requires authentication. If the customer is off session, ask them to return to your application.",
                payment_intent: { id: "pi_sca", status: "requires_payment_method" },
              },
            },
            { status: 402 },
          );
        }
        return Response.json({ id: "pi_auto_1", status: "succeeded" });
      }
      if (method === "POST" && /^\/v1\/payment_methods\/[^/]+\/detach$/.test(u.pathname)) {
        return Response.json({ id: u.pathname.split("/")[3], customer: null });
      }
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
  return {
    calls,
    posts: (path: string) => calls.filter((c) => c.method === "POST" && c.path === path),
  };
}

async function setup(opts: { email?: boolean } = {}) {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true });
  const sends: Array<{ to: string[]; subject: string }> = [];
  if (opts.email) {
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        sends.push({ to: m.to, subject: m.subject });
        return { messageId: `<m${sends.length}@example.com>` };
      }),
    };
    configureEmailBinding(binding);
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
  }
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      email: "ap@example.com",
    })
  ).json.data;
  const template = async (body: Record<string, unknown>) => {
    const res = await t.request("POST", "/api/resources/recurringProfiles", {
      clientSourceId: client.sourceId,
      frequency: "m",
      amount: "1500.00",
      description: "Monthly retainer",
      nextDate: "2027-01-01",
      ...body,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.data as { sourceId: string };
  };
  const invoice = (sourceId: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, sourceId)).get()!;
  const sentInvoice = (amount: number) => {
    const inv = createTypedResource(t.db, "invoices", {
      clientSourceId: client.sourceId,
      status: "sent",
      createDate: "2027-01-01",
      dueDate: "2027-01-31",
      lines: [{ name: "Consulting", qty: 1, unitCost: amount }],
    }) as Record<string, unknown>;
    return String(inv.sourceId);
  };
  const webhook = async (event: Record<string, unknown>) => {
    const body = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
    return t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
  };
  const profile = (id: string) =>
    t.db
      .select()
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.sourceId, id))
      .get()!;
  const run = (id: string) =>
    runProfile(
      {
        db: t.db,
        sqlite: t.sqlite,
        stripe: { secretKey: "sk_test_x", webhookSecret: WEBHOOK_SECRET },
      },
      profile(id),
      {
        today: "2027-01-01",
        recordEvent: t.services.recordEvent,
      },
    );
  const events = (type: string) =>
    t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === type)
      .map((e) => e.payloadJson as Record<string, any>);
  const payments = (invoiceSourceId: string) =>
    t.db
      .select()
      .from(schema.payments)
      .all()
      .filter((p) => p.invoiceSourceId === invoiceSourceId && p.visibilityState !== 1);
  const saveCard = () =>
    t.db
      .insert(schema.clientPaymentMethods)
      .values({
        clientSourceId: client.sourceId,
        provider: "stripe",
        customerId: "cus_1",
        paymentMethodId: "pm_1",
        brand: "visa",
        last4: "4242",
        expMonth: 4,
        expYear: 2030,
        createdAt: "2027-01-01T00:00:00.000Z",
        updatedAt: "2027-01-01T00:00:00.000Z",
      })
      .run();
  return {
    t,
    client,
    template,
    invoice,
    sentInvoice,
    webhook,
    run,
    events,
    payments,
    saveCard,
    sends,
  };
}

const succeeded = (invoiceSourceId: string, id = "pi_auto_1", amount = 150000) => ({
  id: `evt_${id}`,
  type: "payment_intent.succeeded",
  data: {
    object: {
      id,
      amount,
      amount_received: amount,
      currency: "usd",
      metadata: { freshbos_kind: "autobill", invoice_source_id: invoiceSourceId },
    },
  },
});

describe("Stripe Checkout for an invoice", () => {
  it("opens in the client's language with the client's email filled in", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const invoiceId = s.sentInvoice(80);
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", invoiceId);

    // An English-speaking client: English Checkout, the client's own address.
    expect((await s.t.request("POST", `/api/public/invoices/${token}/pay`, {})).status).toBe(200);
    let params = stripe.posts("/v1/checkout/sessions")[0].params;
    expect(params.get("locale")).toBe("en");
    expect(params.get("customer_email")).toBe("ap@example.com");

    // A French client in Canada: Canadian French. An address typed on the page wins.
    s.t.db
      .update(schema.clients)
      .set({ language: "fr", pCountry: "CA" })
      .where(eq(schema.clients.sourceId, s.client.sourceId))
      .run();
    const second = getOrCreatePublicToken(s.t.sqlite, "invoice", s.sentInvoice(95));
    const res = await s.t.request("POST", `/api/public/invoices/${second}/pay`, {
      email: "jane@example.com",
    });
    expect(res.status).toBe(200);
    params = stripe.posts("/v1/checkout/sessions").at(-1)!.params;
    expect(params.get("locale")).toBe("fr-CA");
    expect(params.get("customer_email")).toBe("jane@example.com");
  });
});

describe("saving a card at Checkout", () => {
  it("asks Stripe to save the card only for clients with an auto-bill template, and stores it from the webhook", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const invoiceId = s.sentInvoice(80);
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", invoiceId);
    const pay = () => s.t.request("POST", `/api/public/invoices/${token}/pay`, {});

    // No auto-bill template: a one-time payment, as before.
    expect((await pay()).status).toBe(200);
    expect(
      stripe
        .posts("/v1/checkout/sessions")[0]
        .params.get("payment_intent_data[setup_future_usage]"),
    ).toBeNull();

    const tpl = await s.template({ autoBill: true, status: "paused" });
    expect(
      s.t.db
        .select()
        .from(schema.recurringProfiles)
        .all()
        .find((p) => p.sourceId === tpl.sourceId)?.autoBill,
    ).toBe(true);
    expect((await pay()).status).toBe(200);
    const saving = stripe.posts("/v1/checkout/sessions")[1].params;
    expect(saving.get("payment_intent_data[setup_future_usage]")).toBe("off_session");
    expect(saving.get("customer_creation")).toBe("always");
    expect(saving.get("metadata[save_card]")).toBe("1");

    const completed = {
      id: "evt_cs_2",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 8000,
          currency: "usd",
          payment_intent: "pi_checkout_2",
          customer: "cus_1",
          metadata: {
            freshbos_kind: "invoice",
            freshbos_business: "primary",
            invoice_source_id: invoiceId,
            save_card: "1",
          },
        },
      },
    };
    expect((await s.webhook(completed)).status).toBe(200);
    expect(getSavedCard(s.t.db, s.client.sourceId)).toMatchObject({
      customerId: "cus_1",
      paymentMethodId: "pm_1",
      brand: "visa",
      last4: "4242",
    });
    const lookup = stripe.calls.find(
      (c) => c.method === "GET" && c.path === "/v1/payment_intents/pi_checkout_2",
    );
    expect(lookup?.stripeVersion).toBe(STRIPE_API_VERSION);
    expect(s.payments(invoiceId)).toHaveLength(1);
    // Checkout's own PaymentIntent event is not a second payment.
    const checkoutIntent = {
      id: "evt_pi_checkout_2",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_checkout_2",
          amount_received: 8000,
          currency: "usd",
          metadata: {
            freshbos_kind: "invoice",
            freshbos_business: "primary",
            invoice_source_id: invoiceId,
          },
        },
      },
    };
    expect((await s.webhook(checkoutIntent)).json).toMatchObject({ ignored: true });
    expect(s.payments(invoiceId)).toHaveLength(1);

    // The owner sees brand and last 4 only.
    const card = await s.t.request("GET", `/api/clients/${s.client.sourceId}/saved-card`);
    expect(card.json).toMatchObject({
      data: { brand: "visa", last4: "4242", expMonth: 4, expYear: 2030 },
      autoBill: { enabled: true, stripeReady: true },
    });
    expect(JSON.stringify(card.json)).not.toMatch(/pm_1|cus_1/);

    // With a card on file, a share link (whoever holds it) pays without replacing it.
    const next = s.sentInvoice(20);
    const nextToken = getOrCreatePublicToken(s.t.sqlite, "invoice", next);
    expect((await s.t.request("POST", `/api/public/invoices/${nextToken}/pay`, {})).status).toBe(
      200,
    );
    const again = stripe.posts("/v1/checkout/sessions")[2].params;
    expect(again.get("payment_intent_data[setup_future_usage]")).toBeNull();
    expect(again.get("metadata[save_card]")).toBeNull();
  });

  it("keeps the saved card when a share-link Checkout saved another while it was open", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const invoiceId = s.sentInvoice(80);
    storeSavedCard(s.t.db, s.client.sourceId, {
      customerId: "cus_1",
      paymentMethodId: "pm_old",
      brand: "mastercard",
      last4: "4444",
      expMonth: 1,
      expYear: 2031,
    });
    const completed = {
      id: "evt_cs_keep",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_keep",
          payment_status: "paid",
          amount_total: 8000,
          currency: "usd",
          payment_intent: "pi_checkout_keep",
          customer: "cus_2",
          metadata: {
            freshbos_kind: "invoice",
            freshbos_business: "primary",
            invoice_source_id: invoiceId,
            save_card: "1",
          },
        },
      },
    };
    expect((await s.webhook(completed)).status).toBe(200);
    expect(s.payments(invoiceId)).toHaveLength(1);
    expect(getSavedCard(s.t.db, s.client.sourceId)?.paymentMethodId).toBe("pm_old");
    expect(stripe.calls.filter((c) => c.path.endsWith("/detach"))).toHaveLength(0);
  });
});

describe("auto-bill on recurring invoices", () => {
  it("charges the saved card once, keeps the pay link off until the webhook records the payment", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    s.saveCard();
    const tpl = await s.template({ autoBill: true, sendEmail: false });

    const [result] = await s.run(tpl.sourceId);
    expect(result.autoBill).toMatchObject({
      status: "charging",
      paymentIntentId: "pi_auto_1",
      card: "Visa ending 4242",
    });
    const charge = stripe.posts("/v1/payment_intents");
    expect(charge).toHaveLength(1);
    expect(charge[0].params.get("amount")).toBe("150000");
    expect(charge[0].params.get("customer")).toBe("cus_1");
    expect(charge[0].params.get("payment_method")).toBe("pm_1");
    expect(charge[0].params.get("off_session")).toBe("true");
    expect(charge[0].params.get("metadata[freshbos_kind]")).toBe("autobill");
    expect(charge[0].idempotencyKey).toBe(`freshbos-autobill-${result.invoiceSourceId}`);
    expect(charge[0].stripeVersion).toBe(STRIPE_API_VERSION);

    // Charged, so issued (not a draft), and the client isn't offered the pay link meanwhile.
    const invoiceId = result.invoiceSourceId!;
    expect(s.invoice(invoiceId).displayStatus).toBe("sent");
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", invoiceId);
    const portal = await s.t.request("GET", `/api/public/invoices/${token}`);
    expect(portal.json.data).toMatchObject({
      checkoutEnabled: false,
      autoBillCharging: "Visa ending 4242",
    });
    expect((await s.t.request("POST", `/api/public/invoices/${token}/pay`, {})).status).toBe(409);

    expect((await s.webhook(succeeded(invoiceId))).status).toBe(200);
    expect((await s.webhook(succeeded(invoiceId))).json).toMatchObject({ duplicate: true });
    expect(s.payments(invoiceId)).toHaveLength(1);
    expect(s.payments(invoiceId)[0]).toMatchObject({
      amount: "1500.00",
      gateway: "Stripe",
      note: expect.stringContaining("pi_auto_1"),
    });
    expect(s.t.db.select().from(schema.onlinePaymentOrders).all()).toEqual([
      expect.objectContaining({ invoiceSourceId: invoiceId, chargeId: "pi_auto_1" }),
    ]);
    expect(s.invoice(invoiceId)).toMatchObject({ v3Status: "paid", outstanding: "0.00" });
    expect((s.invoice(invoiceId).rawJson as Record<string, any>).autobill).toMatchObject({
      status: "paid",
      paymentIntentId: "pi_auto_1",
    });
    expect(s.events("invoice.paid").at(-1)).toMatchObject({
      invoiceSourceId: invoiceId,
      autoBill: true,
    });

    // A retried run for the same date never charges again.
    expect(await s.run(tpl.sourceId)).toEqual([]);
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(1);
  });

  it("is issued, not a draft, when the card is charged and the email fails", async () => {
    const s = await setup({ email: true });
    fakeStripe();
    s.saveCard();
    const toOwner: string[] = [];
    configureEmailBinding({
      send: async (m) => {
        if (m.to.includes("ap@example.com")) throw new Error("Mailbox unavailable");
        toOwner.push(m.text);
        return { messageId: "<m@example.com>" };
      },
    });
    // A credit on it already shows the draft as sent, but keeps it marked as one.
    createTypedResource(s.t.db, "creditNotes", { clientSourceId: s.client.sourceId, amount: 40 });
    const tpl = await s.template({ autoBill: true, sendEmail: true });
    const [result] = await s.run(tpl.sourceId);
    expect(result).toMatchObject({
      sent: false,
      sendError: expect.stringContaining("Mailbox unavailable"),
      creditApplied: "40.00",
      autoBill: { status: "charging" },
    });
    const invoiceId = result.invoiceSourceId!;
    expect(s.invoice(invoiceId).displayStatus).toBe("sent");
    expect(s.invoice(invoiceId).rawJson).not.toHaveProperty("draft_until_paid");
    // The owner isn't told it's a draft.
    await deliverNotificationEmails({ db: s.t.db, sqlite: s.t.sqlite });
    expect(toOwner.join("\n")).toContain(
      "Visa ending 4242 is being charged for it, so it's marked as sent. Check the client's email address and send it again.",
    );

    expect((await s.webhook(succeeded(invoiceId, "pi_auto_1", 146000))).status).toBe(200);
    expect(s.invoice(invoiceId)).toMatchObject({ v3Status: "paid", outstanding: "0.00" });
  });

  it("emails the invoice with its pay link when the card is declined, and schedules a retry", async () => {
    const s = await setup({ email: true });
    fakeStripe({ charge: "decline" });
    s.saveCard();
    const tpl = await s.template({ autoBill: true, sendEmail: true });

    const [result] = await s.run(tpl.sourceId);
    expect(result).toMatchObject({
      sent: true,
      autoBill: { status: "failed", card: "Visa ending 4242", retrying: true },
    });
    expect(s.sends).toHaveLength(1);
    const invoiceId = result.invoiceSourceId!;
    expect(s.payments(invoiceId)).toHaveLength(0);
    expect((s.invoice(invoiceId).rawJson as Record<string, any>).autobill).toMatchObject({
      status: "retrying",
      paymentIntentId: "pi_declined",
      attempt: 1,
    });
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", invoiceId);
    expect((await s.t.request("GET", `/api/public/invoices/${token}`)).json.data).toMatchObject({
      checkoutEnabled: true,
      autoBillCharging: null,
    });
    expect(s.events("invoice.autobill_failed")).toEqual([]);
    expect(s.events("invoice.autobill_retrying")).toEqual([
      expect.objectContaining({
        invoiceSourceId: invoiceId,
        attempt: 1,
        message: "Your card has insufficient funds.",
      }),
    ]);

    // Stripe's payment_failed event for the same charge doesn't notify twice.
    const failed = {
      id: "evt_pi_declined",
      type: "payment_intent.payment_failed",
      data: {
        object: {
          id: "pi_declined",
          last_payment_error: { message: "Your card has insufficient funds." },
          metadata: { freshbos_kind: "autobill", invoice_source_id: invoiceId },
        },
      },
    };
    expect((await s.webhook(failed)).status).toBe(200);
    expect(s.events("invoice.autobill_retrying")).toHaveLength(1);
    expect(s.events("invoice.autobill_failed")).toHaveLength(0);

    // The retry day is in the business's date format (#761).
    await s.t.request("PUT", "/api/settings/business", { dateFormat: "dd/mm/yyyy" });
    const notes = await s.t.request("GET", "/api/notifications");
    expect(JSON.stringify(notes.json)).toContain("Automatic payment failed, retrying");
    const [y, m, d] = String(s.events("invoice.autobill_retrying")[0].retryAt)
      .slice(0, 10)
      .split("-");
    expect(JSON.stringify(notes.json)).toContain(`tried again on ${d}/${m}/${y}.`);
  });

  it("tells the owner in plain words when the client's bank wants them to confirm the payment", async () => {
    const s = await setup({ email: true });
    fakeStripe({ charge: "authenticate" });
    s.saveCard();
    const tpl = await s.template({ autoBill: true, sendEmail: true });
    const [result] = await s.run(tpl.sourceId);
    expect(result).toMatchObject({ sent: true, autoBill: { status: "failed" } });
    expect(s.payments(result.invoiceSourceId!)).toHaveLength(0);
    const [event] = s.events("invoice.autobill_failed");
    expect(event.message).toContain("bank wants them to confirm");
    expect(event.message).not.toMatch(/off session|Stripe:/);
  });

  it("asks Stripe again with the same idempotency key when its answer is lost", async () => {
    const s = await setup({ email: true });
    const stripe = fakeStripe({ charge: "lost-once" });
    s.saveCard();
    const tpl = await s.template({ autoBill: true, sendEmail: true });
    const [result] = await s.run(tpl.sourceId);
    expect(result.autoBill).toMatchObject({ status: "charging" });
    const charges = stripe.posts("/v1/payment_intents");
    expect(charges).toHaveLength(2);
    expect(charges[1].idempotencyKey).toBe(charges[0].idempotencyKey);
    expect(s.events("invoice.autobill_failed")).toHaveLength(0);
  });

  it("keeps the pay link off and tells the owner when Stripe can't be reached", async () => {
    const s = await setup({ email: true });
    fakeStripe({ charge: "unreachable" });
    s.saveCard();
    const tpl = await s.template({ autoBill: true, sendEmail: true });
    const [result] = await s.run(tpl.sourceId);
    expect(result.autoBill).toMatchObject({ status: "failed" });
    const invoiceId = result.invoiceSourceId!;
    // The card may have been charged, so the client isn't offered a second way to pay.
    expect((s.invoice(invoiceId).rawJson as Record<string, any>).autobill).toMatchObject({
      status: "pending",
    });
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", invoiceId);
    expect((await s.t.request("GET", `/api/public/invoices/${token}`)).json.data).toMatchObject({
      checkoutEnabled: false,
    });
    expect(s.events("invoice.autobill_failed")[0].message).toContain(
      "Freshbos is confirming it with Stripe",
    );
    expect(s.events("invoice.autobill_failed")[0].unknown).toBe(true);
  });

  it("acknowledges an auto-bill event for an invoice that no longer exists", async () => {
    const s = await setup();
    fakeStripe();
    const res = await s.webhook({
      id: "evt_gone",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_gone",
          amount_received: 1000,
          currency: "usd",
          metadata: { freshbos_kind: "autobill", invoice_source_id: "deleted" },
        },
      },
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ignored: true });
  });

  it("sends the invoice with its pay link when the client has no saved card yet", async () => {
    const s = await setup({ email: true });
    const stripe = fakeStripe();
    const tpl = await s.template({ autoBill: true, sendEmail: true });
    const [result] = await s.run(tpl.sourceId);
    expect(result).toMatchObject({
      sent: true,
      autoBill: { status: "skipped", reason: "no-card" },
    });
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(0);
    expect(s.events("invoice.autobill_failed")[0].message).toContain("no saved card");
  });

  it("only charges the latest invoice when several issue dates were missed", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    s.saveCard();
    const tpl = await s.template({ autoBill: true, sendEmail: false });
    // The schedule fell behind (the Worker was down): the API won't take a past date itself.
    s.t.db
      .update(schema.recurringProfiles)
      .set({ nextDate: "2026-11-01" })
      .where(eq(schema.recurringProfiles.sourceId, tpl.sourceId))
      .run();
    const results = await s.run(tpl.sourceId);
    expect(results.map((r) => r.autoBill?.status ?? null)).toEqual([null, null, "charging"]);
    expect(stripe.posts("/v1/payment_intents")).toHaveLength(1);
  });
});

describe("removing a saved card", () => {
  it("detaches it in Stripe and forgets it; a card removed in Stripe is forgotten too", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    s.saveCard();
    const path = `/api/clients/${s.client.sourceId}/saved-card`;
    expect((await s.t.request("DELETE", path)).status).toBe(200);
    expect(stripe.posts("/v1/payment_methods/pm_1/detach")).toHaveLength(1);
    expect(getSavedCard(s.t.db, s.client.sourceId)).toBeNull();
    expect((await s.t.request("DELETE", path)).status).toBe(404);
    expect((await s.t.request("GET", path)).json).toMatchObject({ data: null });

    s.saveCard();
    expect(
      (
        await s.webhook({
          id: "evt_detach",
          type: "payment_method.detached",
          data: { object: { id: "pm_1" } },
        })
      ).status,
    ).toBe(200);
    expect(getSavedCard(s.t.db, s.client.sourceId)).toBeNull();
  });

  it("only owners and admins can remove it", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    s.saveCard();
    const path = `/api/clients/${s.client.sourceId}/saved-card`;
    const ownerCookie = s.t.getCookie();
    const invited = await s.t.request("POST", "/api/team-members", {
      firstName: "Casey",
      lastName: "Manager",
      email: "manager@example.com",
      role: "manager",
    });
    expect(invited.status).toBe(201);
    const token = new URL(invited.json.inviteUrl).searchParams.get("reset");
    s.t.setCookie("");
    expect(
      (
        await s.t.request("POST", "/api/auth/reset-password", {
          token,
          password: `pw-${crypto.randomUUID()}`,
        })
      ).status,
    ).toBe(200);
    expect((await s.t.request("DELETE", path)).status).toBe(403);
    expect(stripe.posts("/v1/payment_methods/pm_1/detach")).toHaveLength(0);
    expect(getSavedCard(s.t.db, s.client.sourceId)).not.toBeNull();
    s.t.setCookie(ownerCookie);
    expect((await s.t.request("DELETE", path)).status).toBe(200);
  });

  it("is 404 for an unknown client", async () => {
    const s = await setup();
    expect((await s.t.request("GET", "/api/clients/nope/saved-card")).status).toBe(404);
  });
});
