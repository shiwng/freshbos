import { createHmac } from "node:crypto";
type AuditShape = {
  action: string;
  resource: string;
  changes: Array<{ field: string; from: unknown; to: unknown }>;
};
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { storeSavedCard } from "../payments/saved-cards";
import { createTeamMemberRecord } from "../services/auth-service";
import {
  createSession,
  getOrCreatePublicToken,
  resetDurableRateLimit,
  SESSION_COOKIE_NAME,
} from "../services/auth-store";
import {
  CLIENT_PORTAL_COOKIE_NAME,
  createClientPortalSession,
} from "../services/client-portal-store";
import { configureEmailBinding } from "../services/email-service";
import { deliverNotificationEmails } from "../notifications/notification-emails";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { portalAllocations } from "./client-portal-pay";
import {
  checkoutReconcilePendingAt,
  runCheckoutReconcileStep,
} from "../payments/checkout-reconcile";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

let ipCounter = 0;
const nextIp = () => `10.42.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
const WEBHOOK_SECRET = "whsec_portal";

type FakeSession = {
  params: URLSearchParams;
  status: string;
  amount_total: number;
  currency: string;
  payment_status: string;
  pi_status: string;
  expires_at: number;
};

/** Stripe's Checkout Sessions, PaymentIntents and PaymentMethods, as far as the portal uses them. */
function fakeStripe() {
  const sessions = new Map<string, FakeSession>();
  const calls: Array<{ method: string; path: string }> = [];
  const detached: string[] = [];
  const refunds: Array<Record<string, any>> = [];
  const refundPosts: URLSearchParams[] = [];
  let refundTime = 1_800_000_000;
  const addRefund = (pi: string, amount: number, metadata: Record<string, string> = {}) => {
    const refund = {
      id: `re_${refunds.length + 1}`,
      object: "refund",
      amount,
      currency: "usd",
      payment_intent: pi,
      status: "succeeded",
      reason: null,
      created: ++refundTime,
      metadata,
    };
    refunds.push(refund);
    return refund;
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const path = u.pathname;
      const method = init?.method ?? "GET";
      calls.push({ method, path });
      if (path === "/v1/refunds") {
        if (method === "GET")
          return Response.json({
            object: "list",
            has_more: false,
            data: refunds
              .filter((r) => r.payment_intent === u.searchParams.get("payment_intent"))
              .reverse(),
          });
        const params = new URLSearchParams(String(init?.body));
        refundPosts.push(params);
        const metadata: Record<string, string> = {};
        for (const [k, v] of params) {
          const mk = k.match(/^metadata\[(.+)\]$/);
          if (mk) metadata[mk[1]] = v;
        }
        return Response.json(
          addRefund(String(params.get("payment_intent")), Number(params.get("amount")), metadata),
        );
      }
      if (method === "POST" && path === "/v1/checkout/sessions") {
        const id = `cs_${sessions.size + 1}`;
        const params = new URLSearchParams(String(init?.body));
        let total = 0;
        for (let i = 0; params.has(`line_items[${i}][price_data][unit_amount]`); i++)
          total += Number(params.get(`line_items[${i}][price_data][unit_amount]`));
        sessions.set(id, {
          params,
          status: "open",
          amount_total: total,
          currency: String(params.get("line_items[0][price_data][currency]")),
          payment_status: "unpaid",
          pi_status: "requires_payment_method",
          expires_at: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
        });
        return Response.json({ id, url: `https://checkout.stripe.com/c/${id}` });
      }
      const pm = path.match(/^\/v1\/payment_methods\/([^/]+)\/detach$/);
      if (pm) {
        detached.push(pm[1]);
        return Response.json({ id: pm[1] });
      }
      const pi = path.match(/^\/v1\/payment_intents\/([^/]+)$/);
      if (pi) {
        return Response.json({
          id: pi[1],
          customer: "cus_portal",
          payment_method: {
            id: "pm_new",
            type: "card",
            card: { brand: "visa", last4: "4242", exp_month: 4, exp_year: 2031 },
          },
        });
      }
      const m = path.match(/^\/v1\/checkout\/sessions\/(cs_\d+)(\/expire)?$/);
      const s = m ? sessions.get(m[1]) : undefined;
      if (!m || !s) return Response.json({ error: { message: "Not found" } }, { status: 404 });
      if (m[2]) s.status = "expired";
      const metadata: Record<string, string> = {};
      for (const [k, v] of s.params) {
        const mk = k.match(/^metadata\[(.+)\]$/);
        if (mk) metadata[mk[1]] = v;
      }
      return Response.json({
        id: m[1],
        object: "checkout.session",
        status: s.status,
        amount_total: s.amount_total,
        currency: s.currency,
        payment_status: s.payment_status,
        payment_intent: { id: `pi_${m[1]}`, status: s.pi_status },
        customer: metadata.save_card ? "cus_portal" : null,
        expires_at: s.expires_at,
        metadata,
        url: s.status === "open" ? `https://checkout.stripe.com/c/${m[1]}` : null,
      });
    }),
  );
  const created = () =>
    calls.filter((c) => c.method === "POST" && c.path === "/v1/checkout/sessions");
  return {
    sessions,
    calls,
    created,
    detached,
    refundPosts,
    /** A refund made in the Stripe dashboard. */
    dashboardRefund: (pi: string, amount: number) => addRefund(pi, amount),
  };
}

async function setup(opts: { stripe?: boolean } = {}) {
  const t = createTestApp(
    opts.stripe === false
      ? {}
      : { stripeSecretKey: "sk_test_portal", stripeWebhookSecret: WEBHOOK_SECRET },
  );
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  if (opts.stripe !== false) writeSettingsSection(t.db, "payments", { stripe: true });
  const staffCookie = t.getCookie();

  const addClient = (sourceId: string, values: Partial<typeof schema.clients.$inferInsert>) =>
    t.db
      .insert(schema.clients)
      .values({ sourceId, rawJson: {}, currencyCode: "USD", ...values })
      .run();
  addClient("c-acme", {
    organization: "Acme Inc.",
    email: "ap@acme.example.com",
    firstName: "Ada",
  });
  addClient("c-globex", { organization: "Globex", email: "billing@globex.example.com" });

  const invoice = (sourceId: string, values: Partial<typeof schema.invoices.$inferInsert>) => {
    t.db
      .insert(schema.invoices)
      .values({
        sourceId,
        invoiceNumber: sourceId.toUpperCase(),
        status: "sent",
        currencyCode: "USD",
        createDate: "2026-11-01",
        paidAmount: "0",
        rawJson: {},
        ...values,
      })
      .run();
    return getOrCreatePublicToken(t.sqlite, "invoice", sourceId);
  };
  const tokens = {
    a1: invoice("a1", { clientSourceId: "c-acme", amount: "100.00", outstanding: "100.00" }),
    a2: invoice("a2", { clientSourceId: "c-acme", amount: "250.50", outstanding: "250.50" }),
    // Asks for a 40% deposit (40.00 of 100.00).
    aDeposit: invoice("a-dep", {
      clientSourceId: "c-acme",
      amount: "100.00",
      outstanding: "100.00",
      rawJson: { depositPercent: 40 },
    }),
    aEur: invoice("a-eur", {
      clientSourceId: "c-acme",
      amount: "80.00",
      outstanding: "80.00",
      currencyCode: "EUR",
    }),
    aDraft: invoice("a-draft", {
      clientSourceId: "c-acme",
      status: "draft",
      amount: "5.00",
      outstanding: "5.00",
    }),
    aPaid: invoice("a-paid", {
      clientSourceId: "c-acme",
      status: "paid",
      v3Status: "paid",
      amount: "5.00",
      paidAmount: "5.00",
      outstanding: "0",
    }),
    g1: invoice("g1", { clientSourceId: "c-globex", amount: "5000.00", outstanding: "5000.00" }),
  };

  const portalCookie = (clientSourceId: string, email: string) =>
    `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(createClientPortalSession(t.sqlite, clientSourceId, email).token)}`;
  const acme = portalCookie("c-acme", "ap@acme.example.com");
  const globex = portalCookie("c-globex", "billing@globex.example.com");

  const call = async (method: string, path: string, body?: unknown, cookie?: string) => {
    const res = await t.app.request(`https://books.example.com${path}`, {
      method,
      headers: {
        "CF-Connecting-IP": nextIp(),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
  };
  const checkout = (invoices: Array<{ token: string; amount?: string }>, cookie = acme) =>
    call("POST", "/api/portal/checkout", { invoices }, cookie);

  const webhook = async (event: Record<string, unknown>) => {
    const raw = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET).update(`${ts}.${raw}`).digest("hex");
    const res = await t.app.request("https://books.example.com/api/webhooks/stripe", {
      method: "POST",
      headers: { "Stripe-Signature": `t=${ts},v1=${sig}`, "Content-Type": "application/json" },
      body: raw,
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
  };
  /** The `checkout.session.completed` event Stripe sends for a fake session. */
  const completedEvent = (
    stripe: ReturnType<typeof fakeStripe>,
    sessionId: string,
    eventId = `evt_${sessionId}`,
  ) => {
    const s = stripe.sessions.get(sessionId)!;
    const metadata: Record<string, string> = {};
    for (const [k, v] of s.params) {
      const m = k.match(/^metadata\[(.+)\]$/);
      if (m) metadata[m[1]] = v;
    }
    return {
      id: eventId,
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          payment_status: "paid",
          amount_total: s.amount_total,
          currency: s.currency,
          payment_intent: `pi_${sessionId}`,
          customer: metadata.save_card ? "cus_portal" : null,
          metadata,
        },
      },
    };
  };

  const inv = (sourceId: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, sourceId)).get()!;
  const paymentsOf = (sourceId: string) =>
    t.db.select().from(schema.payments).where(eq(schema.payments.invoiceSourceId, sourceId)).all();

  const signInAs = (role: string) => {
    const member = createTeamMemberRecord(
      t.db,
      { email: `${role}@example.com`, firstName: role, role },
      { status: "Active" },
    );
    return t.sessionCookie(member.userSourceId);
  };

  return {
    t,
    staffCookie,
    tokens,
    acme,
    globex,
    call,
    checkout,
    webhook,
    completedEvent,
    inv,
    paymentsOf,
    signInAs,
  };
}

describe("paying several invoices from the client portal", () => {
  it("starts one Checkout with a line per invoice, for amounts the server computes", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const res = await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }]);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.url).toBe("https://checkout.stripe.com/c/cs_1");
    const session = stripe.sessions.get("cs_1")!;
    expect(session.amount_total).toBe(35050);
    expect(session.params.get("line_items[0][price_data][unit_amount]")).toBe("10000");
    expect(session.params.get("line_items[1][price_data][unit_amount]")).toBe("25050");
    expect(session.params.get("line_items[0][price_data][product_data][name]")).toContain("A1");
    expect(session.params.get("success_url")).toBe(
      "https://books.example.com/portal?checkout=success",
    );
    expect(session.params.get("metadata[freshbos_kind]")).toBe("portal_invoices");
    expect(session.params.get("metadata[client_source_id]")).toBe("c-acme");
    expect(session.params.get("metadata[invoice_count]")).toBe("2");
    expect(session.params.get("metadata[inv_0]")).toBe("100.00:a1");
    expect(session.params.get("metadata[inv_1]")).toBe("250.50:a2");
    expect(session.params.get("customer_email")).toBe("ap@acme.example.com");
  });

  it("refuses another client's invoice exactly like an unknown one, and never reaches Stripe", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    for (const invoices of [
      [{ token: s.tokens.g1 }],
      [{ token: s.tokens.a1 }, { token: s.tokens.g1 }],
      [{ token: "made-up-token-made-up-token" }],
    ]) {
      const res = await s.checkout(invoices);
      expect(res.status).toBe(404);
      expect(res.json.error).toBe("Invoice not found");
    }
    // Globex can't pay Acme's invoice either.
    expect((await s.checkout([{ token: s.tokens.a1 }], s.globex)).status).toBe(404);
    expect(stripe.calls).toHaveLength(0);
  });

  it("needs a client portal session: a staff session or no session is refused", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    expect((await s.checkout([{ token: s.tokens.a1 }], "")).status).toBe(401);
    expect((await s.checkout([{ token: s.tokens.a1 }], s.staffCookie)).status).toBe(401);
    // A staff token in the portal cookie's name is still not a client session.
    const staffToken = s.staffCookie.split("=")[1];
    expect(
      (await s.checkout([{ token: s.tokens.a1 }], `${CLIENT_PORTAL_COOKIE_NAME}=${staffToken}`))
        .status,
    ).toBe(401);
    expect(stripe.calls).toHaveLength(0);
  });

  it("refuses drafts, paid invoices, repeats and invoices in two currencies", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    expect((await s.checkout([{ token: s.tokens.aDraft }])).status).toBe(404);
    expect((await s.checkout([{ token: s.tokens.aPaid }])).status).toBe(409);
    expect((await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a1 }])).status).toBe(400);
    const mixed = await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.aEur }]);
    expect(mixed.status).toBe(400);
    expect(mixed.json.error).toMatch(/one currency/);
    expect(stripe.created()).toHaveLength(0);
    // One currency at a time works, in that currency.
    expect((await s.checkout([{ token: s.tokens.aEur }])).status).toBe(200);
    expect(stripe.sessions.get("cs_1")!.currency).toBe("eur");
  });

  it("keeps each invoice's deposit and partial-payment rules", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    // Partial payments off: the deposit still due (40.00) or the balance, nothing else.
    const odd = await s.checkout([
      { token: s.tokens.a1 },
      { token: s.tokens.aDeposit, amount: "25.00" },
    ]);
    expect(odd.status).toBe(400);
    expect(odd.json.error).toMatch(/A-DEP/);
    expect((await s.checkout([{ token: s.tokens.a1, amount: "30.00" }])).status).toBe(400);
    const deposit = await s.checkout([
      { token: s.tokens.a1 },
      { token: s.tokens.aDeposit, amount: "40.00" },
    ]);
    expect(deposit.status, JSON.stringify(deposit.json)).toBe(200);
    expect(stripe.sessions.get("cs_1")!.amount_total).toBe(14000);

    // Partial payments on (Settings → Payment Options): any amount from the minimum to the balance.
    writeSettingsSection(s.t.db, "payment-options", { allowPartial: true });
    expect((await s.checkout([{ token: s.tokens.a1, amount: "30.00" }])).status).toBe(200);
    expect((await s.checkout([{ token: s.tokens.a1, amount: "100.01" }])).status).toBe(400);
    expect((await s.checkout([{ token: s.tokens.a1, amount: "0.10" }])).status).toBe(400);
    // An invoice's own setting beats the business default.
    s.t.db
      .update(schema.invoices)
      .set({ rawJson: { allowPartialPayments: false } })
      .where(eq(schema.invoices.sourceId, "a2"))
      .run();
    expect((await s.checkout([{ token: s.tokens.a2, amount: "50.00" }])).status).toBe(400);
  });

  it("is off without Stripe", async () => {
    const s = await setup({ stripe: false });
    const stripe = fakeStripe();
    expect((await s.checkout([{ token: s.tokens.a1 }])).status).toBe(501);
    expect(stripe.calls).toHaveLength(0);
    const docs = await s.call("GET", "/api/portal/documents", undefined, s.acme);
    expect(docs.json.data.onlinePayment).toBe(false);
    expect(docs.json.data.invoices.every((i: any) => i.payable === false)).toBe(true);
  });

  it("lists which invoices can be paid, and what may be paid on each", async () => {
    const s = await setup();
    fakeStripe();
    const docs = await s.call("GET", "/api/portal/documents", undefined, s.acme);
    expect(docs.status).toBe(200);
    const byNumber = Object.fromEntries(
      docs.json.data.invoices.map((i: any) => [i.invoiceNumber, i]),
    );
    expect(docs.json.data.onlinePayment).toBe(true);
    expect(byNumber.A1).toMatchObject({ token: s.tokens.a1, payable: true });
    expect(byNumber["A-DEP"].payment).toEqual({
      allowPartial: false,
      // While a deposit is due, a partial payment is at least the deposit (#314).
      minimum: "40.00",
      depositDue: "40.00",
      installmentDue: null,
    });
    expect(byNumber["A-PAID"]).toMatchObject({ payable: false, payment: null });
    expect(byNumber["A-DRAFT"]).toBeUndefined();
    expect(byNumber.G1).toBeUndefined();
  });

  it("sends a repeat click to the same Checkout, and closes it when the selection changes", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const both = [{ token: s.tokens.a1 }, { token: s.tokens.a2 }];
    const [x, y] = await Promise.all([s.checkout(both), s.checkout(both)]);
    expect([x.json.url, y.json.url]).toEqual([
      "https://checkout.stripe.com/c/cs_1",
      "https://checkout.stripe.com/c/cs_1",
    ]);
    expect(stripe.created()).toHaveLength(1);

    // Only one of them now: the two-invoice Checkout is closed so it can't also be paid.
    expect((await s.checkout([{ token: s.tokens.a1 }])).json.url).toBe(
      "https://checkout.stripe.com/c/cs_2",
    );
    expect(stripe.sessions.get("cs_1")!.status).toBe("expired");

    // The same charge (one invoice, its balance): the invoice's own Pay button reuses it.
    expect((await s.call("POST", `/api/public/invoices/${s.tokens.a1}/pay`, {})).json.url).toBe(
      "https://checkout.stripe.com/c/cs_2",
    );
    // A Checkout for both again; then the invoice's own Pay button closes it (another amount).
    expect((await s.checkout(both)).json.url).toBe("https://checkout.stripe.com/c/cs_3");
    expect(stripe.sessions.get("cs_2")!.status).toBe("expired");
    const single = await s.call("POST", `/api/public/invoices/${s.tokens.a1}/pay`, {});
    expect(single.json.url).toBe("https://checkout.stripe.com/c/cs_4");
    expect(stripe.sessions.get("cs_3")!.status).toBe("expired");
    // So a2's portal Checkout is gone too: it gets a fresh one.
    expect((await s.checkout([{ token: s.tokens.a2 }])).json.url).toBe(
      "https://checkout.stripe.com/c/cs_5",
    );
  });

  it("won't start a second payment while a bank debit from one is clearing", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    expect((await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }])).status).toBe(200);
    // Completed in Stripe, and the bank debit is still clearing.
    Object.assign(stripe.sessions.get("cs_1")!, {
      status: "complete",
      payment_status: "unpaid",
      pi_status: "processing",
    });
    expect((await s.checkout([{ token: s.tokens.a2 }])).json).toMatchObject({
      code: "payment_in_progress",
    });
    expect((await s.call("POST", `/api/public/invoices/${s.tokens.a1}/pay`, {})).status).toBe(409);
    expect(stripe.created()).toHaveLength(1);
    expect(s.paymentsOf("a1")).toHaveLength(0);
  });

  it("records a paid Checkout whose webhook never came, once, instead of locking the invoices", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    expect((await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }])).status).toBe(200);
    // Paid in Stripe; the webhook never arrives.
    Object.assign(stripe.sessions.get("cs_1")!, {
      status: "complete",
      payment_status: "paid",
      pi_status: "succeeded",
    });
    expect((await s.checkout([{ token: s.tokens.a2 }])).json).toMatchObject({
      code: "payment_recorded",
    });
    expect(s.paymentsOf("a1").map((p) => p.amount)).toEqual(["100.00"]);
    expect(s.paymentsOf("a2").map((p) => p.amount)).toEqual(["250.50"]);
    expect(s.inv("a2").outstanding).toBe("0.00");
    // Paid: no new Checkout for either, and the late webhook records nothing more.
    expect((await s.checkout([{ token: s.tokens.a2 }])).json).toMatchObject({
      code: "not_payable",
    });
    expect((await s.webhook(s.completedEvent(stripe, "cs_1"))).json).toMatchObject({
      duplicate: true,
    });
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(s.paymentsOf("a2")).toHaveLength(1);
    expect(s.t.db.select().from(schema.onlinePaymentOrders).all()).toHaveLength(2);
    expect(stripe.created()).toHaveLength(1);
  });

  it("lets an invoice be paid again once the Checkout it was in expired unpaid", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }]);
    stripe.sessions.get("cs_1")!.status = "expired";
    const res = await s.checkout([{ token: s.tokens.a2 }]);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.url).toBe("https://checkout.stripe.com/c/cs_2");
  });
});

describe("Checkouts whose webhook was missed, in the background", () => {
  const HOUR = 60 * 60 * 1000;
  const deps = (s: Awaited<ReturnType<typeof setup>>) => ({
    db: s.t.db,
    sqlite: s.t.sqlite,
    services: { recordEvent: () => {} },
    stripe: { secretKey: "sk_test_portal", webhookSecret: WEBHOOK_SECRET },
  });
  const remembered = (s: Awaited<ReturnType<typeof setup>>, id: string) =>
    (s.inv(id).rawJson as { stripe_checkout?: Record<string, unknown> }).stripe_checkout;

  it("looks an hour after the Checkout started, and records it if it was paid", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    const started = Date.now();
    await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }]);
    const at = checkoutReconcilePendingAt(s.t.db, started)!;
    expect(at).toBeGreaterThanOrEqual(started + HOUR);
    expect(at).toBeLessThan(started + HOUR + 60_000);
    // Not due yet: Stripe isn't asked.
    const before = stripe.calls.length;
    await runCheckoutReconcileStep(deps(s), { now: started + 60_000 });
    expect(stripe.calls.length).toBe(before);

    Object.assign(stripe.sessions.get("cs_1")!, {
      status: "complete",
      payment_status: "paid",
      pi_status: "succeeded",
    });
    expect(await runCheckoutReconcileStep(deps(s), { now: at })).toBeNull();
    // One session, looked at once for both invoices.
    expect(stripe.calls.filter((c) => c.path === "/v1/checkout/sessions/cs_1")).toHaveLength(1);
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(s.paymentsOf("a2")).toHaveLength(1);
    expect((await s.webhook(s.completedEvent(stripe, "cs_1"))).json).toMatchObject({
      duplicate: true,
    });
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });

  it("waits for an open Checkout to expire, then forgets it", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.checkout([{ token: s.tokens.a1 }]);
    const session = stripe.sessions.get("cs_1")!;
    const now = Date.now() + HOUR;
    const next = await runCheckoutReconcileStep(deps(s), { now });
    expect(next).toBe(session.expires_at * 1000 + 60_000);
    expect(remembered(s, "a1")).toMatchObject({ id: "cs_1", check_at: next });

    session.status = "expired";
    expect(await runCheckoutReconcileStep(deps(s), { now: next! })).toBeNull();
    expect(remembered(s, "a1")).toBeUndefined();
    expect(s.paymentsOf("a1")).toHaveLength(0);
  });

  it("does nothing for a Checkout the webhook already recorded", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.checkout([{ token: s.tokens.a1 }]);
    expect((await s.webhook(s.completedEvent(stripe, "cs_1"))).status).toBe(200);
    expect(checkoutReconcilePendingAt(s.t.db)).toBeNull();
    const before = stripe.calls.length;
    await runCheckoutReconcileStep(deps(s), { now: Date.now() + 2 * HOUR });
    expect(stripe.calls.length).toBe(before);
    expect(s.paymentsOf("a1")).toHaveLength(1);
  });
});

describe("the webhook for a portal payment", () => {
  it("records one payment per invoice, once, and marks the invoices paid", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.aDeposit, amount: "40.00" }]);
    const event = s.completedEvent(stripe, "cs_1");

    expect((await s.webhook(event)).json).toMatchObject({ ok: true, invoices: 2 });
    const [p1] = s.paymentsOf("a1");
    const [pDep] = s.paymentsOf("a-dep");
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(p1).toMatchObject({ amount: "100.00", gateway: "Stripe", clientSourceId: "c-acme" });
    expect(pDep.amount).toBe("40.00");
    expect(s.inv("a1").outstanding).toBe("0.00");
    expect(s.inv("a-dep").outstanding).toBe("60.00");
    const orders = s.t.db.select().from(schema.onlinePaymentOrders).all();
    expect(orders.map((o) => [o.invoiceSourceId, o.amount, o.chargeId])).toEqual([
      ["a1", "100.00", "pi_cs_1"],
      ["a-dep", "40.00", "pi_cs_1"],
    ]);
    // The audit trail (#171): each payment and the invoice it paid, made by Stripe.
    const audits = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type.startsWith("audit."))
      .map((e) => e.payloadJson as { actor: string; sourceId: string; audit: AuditShape });
    expect(audits.every((a) => a.actor === "Stripe")).toBe(true);
    const paymentAudit = audits.find((a) => a.sourceId === p1.sourceId)!;
    expect(paymentAudit.audit).toMatchObject({ action: "create", resource: "payments" });
    expect(paymentAudit.audit.changes).toContainEqual({
      field: "amount",
      from: null,
      to: "100.00",
    });
    const invoiceAudit = audits.find(
      (a) => a.audit.resource === "invoices" && a.sourceId === "a1",
    )!;
    expect(invoiceAudit.audit.action).toBe("update");
    expect(invoiceAudit.audit.changes.map((c) => c.field)).toContain("status");

    // Stripe retries the event, and sends checkout.session.async_payment_succeeded for the same session.
    expect((await s.webhook(event)).json).toMatchObject({ ok: true, duplicate: true });
    expect(
      (
        await s.webhook({
          ...event,
          id: "evt_other",
          type: "checkout.session.async_payment_succeeded",
        })
      ).json,
    ).toMatchObject({ duplicate: true });
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(s.paymentsOf("a-dep")).toHaveLength(1);
    expect(s.t.db.select().from(schema.onlinePaymentOrders).all()).toHaveLength(2);

    // Paid: neither invoice offers the Checkout again.
    expect((await s.checkout([{ token: s.tokens.a1 }])).status).toBe(409);
  });

  it("sends one owner email and one client receipt for the charge, listing the invoices (#721)", async () => {
    const s = await setup();
    const sends: Array<{ to: string; subject: string; text: string }> = [];
    configureEmailBinding({
      send: vi.fn(async (m) => {
        sends.push({ to: m.to.join(","), subject: m.subject, text: String(m.text ?? "") });
        return { messageId: `<m${sends.length}@example.com>` };
      }),
    });
    writeSettingsSection(s.t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    const stripe = fakeStripe();
    await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }]);
    const event = s.completedEvent(stripe, "cs_1");
    expect((await s.webhook(event)).status).toBe(200);
    // Stripe retries: nothing more.
    await s.webhook({ ...event, id: "evt_retry" });
    await deliverNotificationEmails({ db: s.t.db, sqlite: s.t.sqlite });
    expect(sends).toHaveLength(2);
    const owner = sends.find((m) => m.to !== "ap@acme.example.com")!;
    expect(owner.subject).toBe("Acme Inc. has paid invoices A1, A2");
    expect(owner.text).toContain("paid $350.50 online for 2 invoices:");
    expect(owner.text).toContain("- Invoice A1: $100.00 (paid in full)");
    expect(owner.text).toContain("- Invoice A2: $250.50 (paid in full)");
    const client = sends.find((m) => m.to === "ap@acme.example.com")!;
    expect(client.subject).toBe("Acme Inc. has received your payment for invoices A1, A2");
    expect(client.text).toContain("Thank you for your payment of $350.50 for invoices A1, A2");
    expect(client.text).toContain("Invoice #A1: $100.00");
    expect(client.text).toContain("Invoice #A2: $250.50");
    expect(client.text).toContain("These invoices are now paid in full.");
    expect(client.text).toContain("View your invoices:");
    // The bell still has each invoice's payment, and nothing else for the charge.
    s.t.setCookie(s.staffCookie);
    const bell = (await s.t.request("GET", "/api/notifications")).json.data as Array<{
      type: string;
    }>;
    expect(bell.filter((n) => n.type === "invoice.paid")).toHaveLength(2);
    expect(bell.some((n) => n.type === "invoices.paid_together")).toBe(false);
  });

  it("records all the invoices or none: a failed step keeps nothing, so Stripe's retry records them once", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }]);
    const event = s.completedEvent(stripe, "cs_1");
    // The second invoice disappeared (hard-deleted) before the webhook.
    const a2 = s.inv("a2");
    s.t.db.delete(schema.invoices).where(eq(schema.invoices.sourceId, "a2")).run();
    expect((await s.webhook(event)).status).toBe(404);
    expect(s.paymentsOf("a1")).toHaveLength(0);
    expect(s.t.db.select().from(schema.onlinePaymentOrders).all()).toHaveLength(0);

    s.t.db.insert(schema.invoices).values(a2).run();
    expect((await s.webhook(event)).json).toMatchObject({ ok: true, invoices: 2 });
    expect((await s.webhook(event)).json).toMatchObject({ duplicate: true });
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(s.paymentsOf("a2")).toHaveLength(1);
  });

  it("rejects an unsigned or forged event", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.checkout([{ token: s.tokens.a1 }]);
    const raw = JSON.stringify(s.completedEvent(stripe, "cs_1"));
    const forged = await s.t.app.request("https://books.example.com/api/webhooks/stripe", {
      method: "POST",
      headers: { "Stripe-Signature": "t=1,v1=00", "Content-Type": "application/json" },
      body: raw,
    });
    expect(forged.status).toBe(400);
    expect(s.paymentsOf("a1")).toHaveLength(0);
  });

  it("saves the card for an auto-bill client", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    s.t.db
      .insert(schema.recurringProfiles)
      .values({ sourceId: "rp-1", clientSourceId: "c-acme", autoBill: true, rawJson: {} })
      .run();
    await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }]);
    const params = stripe.sessions.get("cs_1")!.params;
    expect(params.get("payment_intent_data[setup_future_usage]")).toBe("off_session");
    expect(params.get("metadata[save_card]")).toBe("1");
    await s.webhook(s.completedEvent(stripe, "cs_1"));
    const card = s.t.db
      .select()
      .from(schema.clientPaymentMethods)
      .where(eq(schema.clientPaymentMethods.clientSourceId, "c-acme"))
      .get();
    expect(card).toMatchObject({ paymentMethodId: "pm_new", last4: "4242" });
  });

  it("never saves an invited team member's card as the client's AutoPay method", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    s.t.db
      .insert(schema.recurringProfiles)
      .values({ sourceId: "rp-1", clientSourceId: "c-acme", autoBill: true, rawJson: {} })
      .run();
    s.t.db
      .insert(schema.clientPortalMembers)
      .values({
        sourceId: "m-lee",
        clientSourceId: "c-acme",
        email: "lee@acme.example.com",
        createdAt: "2026-12-01T00:00:00.000Z",
      })
      .run();
    const lee = `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(createClientPortalSession(s.t.sqlite, "c-acme", "lee@acme.example.com").token)}`;
    expect((await s.checkout([{ token: s.tokens.a1 }], lee)).status).toBe(200);
    const params = stripe.sessions.get("cs_1")!.params;
    expect(params.get("payment_intent_data[setup_future_usage]")).toBeNull();
    expect(params.get("metadata[save_card]")).toBeNull();
    await s.webhook(s.completedEvent(stripe, "cs_1"));
    expect(s.paymentsOf("a1")).toHaveLength(1);
    expect(
      s.t.db
        .select()
        .from(schema.clientPaymentMethods)
        .where(eq(schema.clientPaymentMethods.clientSourceId, "c-acme"))
        .get(),
    ).toBeUndefined();
  });

  it("refunds one invoice's part of a shared charge from the app, in full (#698)", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }]);
    await s.webhook(s.completedEvent(stripe, "cs_1"));
    const [p1] = s.paymentsOf("a1");
    const [p2] = s.paymentsOf("a2");
    s.t.setCookie(s.staffCookie);
    const info = await s.t.request("GET", `/api/payments/${p2.sourceId}/refund`);
    expect(info.status, JSON.stringify(info.json)).toBe(200);
    expect(info.json.data).toMatchObject({ charged: "250.50", refundable: "250.50" });

    const refund = await s.t.request("POST", `/api/payments/${p2.sourceId}/refund`, {
      requestId: "req-shared-1",
    });
    expect(refund.status, JSON.stringify(refund.json)).toBe(200);
    // Against the one charge, for this invoice's part, naming the payment.
    expect(stripe.refundPosts).toHaveLength(1);
    expect(stripe.refundPosts[0].get("payment_intent")).toBe("pi_cs_1");
    expect(stripe.refundPosts[0].get("amount")).toBe("25050");
    expect(stripe.refundPosts[0].get("metadata[freshbos_payment_source_id]")).toBe(p2.sourceId);
    expect(s.paymentsOf("a2")[0].amount).toBe("0.00");
    expect(s.inv("a2").outstanding).toBe("250.50");
    expect(s.paymentsOf("a1")[0].amount).toBe("100.00");
    expect(s.inv("a1").outstanding).toBe("0.00");

    // Stripe's webhook for the same refund changes nothing, and the other invoice can still be refunded.
    const hook = await s.webhook({
      id: "evt_refund_app",
      type: "charge.refunded",
      data: { object: { id: "ch_1", object: "charge", payment_intent: "pi_cs_1" } },
    });
    expect(hook.status).toBe(200);
    expect(s.paymentsOf("a1")[0].amount).toBe("100.00");
    expect(s.paymentsOf("a2")[0].amount).toBe("0.00");
    expect(
      (await s.t.request("GET", `/api/payments/${p1.sourceId}/refund`)).json.data.refundable,
    ).toBe("100.00");
    expect(
      (await s.t.request("GET", `/api/payments/${p2.sourceId}/refund`)).json.data.refundable,
    ).toBe("0.00");
  });

  it("shares a Stripe dashboard refund of a shared charge across its invoices, in order, once (#698)", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }]);
    await s.webhook(s.completedEvent(stripe, "cs_1"));
    let n = 0;
    const refunded = () =>
      s.webhook({
        id: `evt_dash_${++n}`,
        type: "charge.refunded",
        data: { object: { id: "ch_1", object: "charge", payment_intent: "pi_cs_1" } },
      });
    // 150.00: the first invoice's 100.00, then 50.00 of the second.
    stripe.dashboardRefund("pi_cs_1", 15000);
    expect((await refunded()).status).toBe(200);
    expect(s.paymentsOf("a1")[0].amount).toBe("0.00");
    expect(s.paymentsOf("a2")[0].amount).toBe("200.50");
    // The owner and the client are told every invoice the charge paid, not only the one it was
    // put on (#766).
    const refundedEvents = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === "payments.refunded");
    expect(refundedEvents.length).toBeGreaterThan(0);
    for (const e of refundedEvents)
      expect((e.payloadJson as Record<string, unknown>).sharedChargeInvoices).toEqual(["A1", "A2"]);
    // Delivered again: nothing moves.
    expect((await refunded()).status).toBe(200);
    expect(s.paymentsOf("a1")[0].amount).toBe("0.00");
    expect(s.paymentsOf("a2")[0].amount).toBe("200.50");
    // The rest: a full refund of the charge is recorded too.
    stripe.dashboardRefund("pi_cs_1", 20050);
    expect((await refunded()).status).toBe(200);
    expect(s.paymentsOf("a1")[0].amount).toBe("0.00");
    expect(s.paymentsOf("a2")[0].amount).toBe("0.00");
    expect(s.inv("a1").outstanding).toBe("100.00");
    expect(s.inv("a2").outstanding).toBe("250.50");
    const orders = s.t.db.select().from(schema.onlinePaymentOrders).all();
    expect(orders.map((o) => o.status)).toEqual(["refunded", "refunded"]);
    // The client's Payments tab says what was refunded, not just 0.00 (#699).
    const docs = await s.call("GET", "/api/portal/documents", undefined, s.acme);
    expect(
      (docs.json.data.payments as Array<{ amount: string; refunded: string | null }>)
        .map((p) => [p.amount, p.refunded])
        .sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
    ).toEqual([
      ["0.00", "100.00"],
      ["0.00", "250.50"],
    ]);
    expect(
      s.t.db
        .select()
        .from(schema.appEvents)
        .all()
        .some((e) => e.type === "payments.refund_not_applied"),
    ).toBe(false);
  });

  it("a payment lowered by hand for a dashboard refund before #698 isn't lowered twice", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }]);
    await s.webhook(s.completedEvent(stripe, "cs_1"));
    // The owner refunded 50.00 of the second invoice in Stripe and lowered its payment by hand.
    const [p2] = s.paymentsOf("a2");
    s.t.db
      .update(schema.payments)
      .set({ amount: "200.50" })
      .where(eq(schema.payments.sourceId, p2.sourceId))
      .run();
    stripe.dashboardRefund("pi_cs_1", 5000);
    s.t.setCookie(s.staffCookie);
    const info = await s.t.request("GET", `/api/payments/${p2.sourceId}/refund`);
    expect(info.json.data).toMatchObject({ refunded: "50.00", refundable: "200.50" });
    expect(s.paymentsOf("a2")[0].amount).toBe("200.50");
    expect(s.paymentsOf("a1")[0].amount).toBe("100.00");
  });

  it("an online payment's amount isn't edited by hand, even when it shared its charge", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    await s.checkout([{ token: s.tokens.a1 }, { token: s.tokens.a2 }]);
    await s.webhook(s.completedEvent(stripe, "cs_1"));
    const [p1] = s.paymentsOf("a1");
    s.t.setCookie(s.staffCookie);
    const res = await s.t.request("PUT", `/api/resources/payments/${p1.sourceId}`, {
      amount: "40.00",
    });
    expect(res.status).toBe(409);
    expect(res.json.error).toMatch(/refund it/);
  });
});

describe("portal allocations", () => {
  it("reads the invoices and amounts from the metadata, and refuses anything malformed", () => {
    expect(portalAllocations({ invoice_count: "2", inv_0: "10.00:a:b", inv_1: "0.50:x" })).toEqual([
      { invoiceSourceId: "a:b", amountMinor: 1000 },
      { invoiceSourceId: "x", amountMinor: 50 },
    ]);
    expect(portalAllocations({ invoice_count: "2", inv_0: "10.00:a" })).toBeNull();
    expect(portalAllocations({ invoice_count: "1", inv_0: "0:a" })).toBeNull();
    expect(portalAllocations({ invoice_count: "0" })).toBeNull();
    expect(portalAllocations({ invoice_count: "41" })).toBeNull();
  });
});

describe("the saved card in the portal", () => {
  const card = (last4: string, paymentMethodId: string) => ({
    customerId: "cus_x",
    paymentMethodId,
    brand: "visa",
    last4,
    expMonth: 4,
    expYear: 2031,
  });

  it("shows only the signed-in client's card, and removes it in Stripe and here", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    storeSavedCard(s.t.db, "c-acme", card("4242", "pm_acme"));
    storeSavedCard(s.t.db, "c-globex", card("1881", "pm_globex"));

    const mine = await s.call("GET", "/api/portal/saved-card", undefined, s.acme);
    expect(mine.json).toMatchObject({ data: { brand: "visa", last4: "4242" }, autoBill: false });
    expect(JSON.stringify(mine.json)).not.toContain("pm_acme");
    expect(JSON.stringify(mine.json)).not.toContain("cus_x");

    expect((await s.call("DELETE", "/api/portal/saved-card", undefined, s.acme)).status).toBe(200);
    expect(stripe.detached).toEqual(["pm_acme"]);
    expect((await s.call("GET", "/api/portal/saved-card", undefined, s.acme)).json.data).toBeNull();
    expect((await s.call("DELETE", "/api/portal/saved-card", undefined, s.acme)).status).toBe(404);
    // Globex's card is untouched.
    expect(
      (await s.call("GET", "/api/portal/saved-card", undefined, s.globex)).json.data.last4,
    ).toBe("1881");
  });

  it("needs a client portal session", async () => {
    const s = await setup();
    const stripe = fakeStripe();
    storeSavedCard(s.t.db, "c-acme", card("4242", "pm_acme"));
    expect((await s.call("GET", "/api/portal/saved-card")).status).toBe(401);
    expect((await s.call("DELETE", "/api/portal/saved-card")).status).toBe(401);
    expect(
      (await s.call("DELETE", "/api/portal/saved-card", undefined, s.staffCookie)).status,
    ).toBe(401);
    expect(stripe.detached).toEqual([]);
  });
});

describe("Send portal invite", () => {
  function captureEmail(t: ReturnType<typeof createTestApp>) {
    const sent: Array<{ to: string[]; subject: string; text: string }> = [];
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        sent.push({ to: m.to, subject: m.subject, text: m.text });
        return { messageId: `<m${sent.length}@example.com>` };
      }),
    };
    configureEmailBinding(binding);
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    return sent;
  }

  it("emails the client a sign-in link that works once, for 7 days, and isn't kept in the email log", async () => {
    const s = await setup();
    const sent = captureEmail(s.t);
    resetDurableRateLimit(s.t.sqlite, `portal-link-email:ap@acme.example.com`);
    s.t.setCookie(s.staffCookie);
    const res = await s.t.request("POST", "/api/clients/c-acme/portal-invite");
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.email).toBe("ap@acme.example.com");
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(["ap@acme.example.com"]);
    expect(sent[0].subject).toBe(`Your client account with ${TEST_BUSINESS.name}`);
    expect(sent[0].text).toMatch(/^Hi Ada,/);
    expect(sent[0].text).toContain("https://books.example.com/portal");
    const token = decodeURIComponent(sent[0].text.match(/\/portal#token=([^\s]+)/)![1]);

    const logged = s.t.db
      .select()
      .from(schema.sentEmails)
      .where(eq(schema.sentEmails.clientSourceId, "c-acme"))
      .all();
    expect(logged).toHaveLength(1);
    expect(logged[0].entityType).toBe("client_portal_invite");
    expect(logged[0].body).not.toContain(token);
    expect(logged[0].body).not.toContain("#token=");

    // Still good six days later, once.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 6 * 24 * 60 * 60 * 1000);
    const verify = () =>
      s.t.app.request("https://books.example.com/api/portal/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": nextIp() },
        body: JSON.stringify({ token }),
      });
    expect((await verify()).status).toBe(200);
    expect((await verify()).status).toBe(400);
  });

  it("is in the client's language", async () => {
    const s = await setup();
    const sent = captureEmail(s.t);
    s.t.db
      .update(schema.clients)
      .set({ language: "fr" })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    s.t.setCookie(s.staffCookie);
    expect((await s.t.request("POST", "/api/clients/c-acme/portal-invite")).status).toBe(200);
    expect(sent[0].subject).toBe(`Votre espace client chez ${TEST_BUSINESS.name}`);
    expect(sent[0].text).toMatch(/^Bonjour Ada,/);
  });

  it("expires after 7 days", async () => {
    const s = await setup();
    const sent = captureEmail(s.t);
    s.t.setCookie(s.staffCookie);
    await s.t.request("POST", "/api/clients/c-acme/portal-invite");
    const token = decodeURIComponent(sent[0].text.match(/\/portal#token=([^\s]+)/)![1]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60 * 1000 + 1000);
    const res = await s.t.app.request("https://books.example.com/api/portal/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": nextIp() },
      body: JSON.stringify({ token }),
    });
    expect(res.status).toBe(400);
  });

  it("is for owners and admins only", async () => {
    const s = await setup();
    const sent = captureEmail(s.t);
    for (const role of ["manager", "employee", "accountant"]) {
      s.t.setCookie(s.signInAs(role));
      expect((await s.t.request("POST", "/api/clients/c-acme/portal-invite")).status).toBe(403);
    }
    s.t.setCookie(s.signInAs("admin"));
    expect((await s.t.request("POST", "/api/clients/c-acme/portal-invite")).status).toBe(200);
    expect(sent).toHaveLength(1);
    // A client session can't send one.
    expect((await s.call("POST", "/api/clients/c-acme/portal-invite", {}, s.acme)).status).toBe(
      401,
    );
  });

  it("needs a client with an email address, and email set up", async () => {
    const s = await setup();
    s.t.setCookie(s.staffCookie);
    expect((await s.t.request("POST", "/api/clients/c-acme/portal-invite")).status).toBe(503);
    captureEmail(s.t);
    s.t.db
      .update(schema.clients)
      .set({ email: "" })
      .where(eq(schema.clients.sourceId, "c-acme"))
      .run();
    expect((await s.t.request("POST", "/api/clients/c-acme/portal-invite")).status).toBe(400);
    expect((await s.t.request("POST", "/api/clients/c-nope/portal-invite")).status).toBe(404);
  });
});
