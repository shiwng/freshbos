import { eq } from "drizzle-orm";
import { runReport } from "../repositories/reports";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { clearPayPalTokens } from "../paypal";
import {
  PAYPAL_WEBHOOK_MAX_IN_FLIGHT,
  PAYPAL_WEBHOOK_PER_MINUTE,
  paypalReconcilePendingAt,
  runPayPalReconcileStep,
} from "../ops/paypal";
import { getPayPalConfig } from "../ops/public-shared";
import { createTypedResource } from "../repositories/resources";
import { getOrCreatePublicToken } from "../services/auth-store";
import {
  completeReconciliation,
  matchBankTransaction,
  setCleared,
  startReconciliation,
} from "../services/reconciliation-service";
import { readSettings, writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
  clearPayPalTokens();
});

type Call = { method: string; path: string; body: string; requestId: string | null; auth: string };

/** A stand-in for PayPal's REST API: OAuth, Orders v2, capture refunds and webhook verification. */
function fakePayPal(
  opts: { captureStatus?: "COMPLETED" | "PENDING"; loseFirstRefundResponse?: boolean } = {},
) {
  const calls: Call[] = [];
  const orders = new Map<string, Record<string, any>>();
  const refundsByRequestId = new Map<string, Record<string, any>>();
  let lostRefund = false;
  let n = 0;
  const orderJson = (o: Record<string, any>) => ({
    id: o.id,
    status: o.status,
    links: [
      { rel: "payer-action", href: `https://www.sandbox.paypal.com/checkoutnow?token=${o.id}` },
    ],
    purchase_units: [
      {
        custom_id: o.customId,
        amount: o.amount,
        payments: {
          captures: o.captures,
          refunds: o.refunds,
        },
      },
    ],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = String(init?.body ?? "");
      calls.push({
        method,
        path: u.pathname,
        body,
        requestId: headers.get("PayPal-Request-Id"),
        auth: headers.get("Authorization") ?? "",
      });
      expect(u.hostname).toBe("api-m.sandbox.paypal.com");
      if (u.pathname === "/v1/oauth2/token")
        return Response.json({ access_token: "A21_test", expires_in: 32400 });
      if (method === "POST" && u.pathname === "/v2/checkout/orders") {
        n += 1;
        const req = JSON.parse(body);
        const unit = req.purchase_units[0];
        const o = {
          id: `ORDER${n}`,
          status: "PAYER_ACTION_REQUIRED",
          customId: unit.custom_id,
          amount: unit.amount,
          captures: [] as any[],
          refunds: [] as any[],
        };
        orders.set(o.id, o);
        return Response.json(orderJson(o), { status: 201 });
      }
      const cap = /^\/v2\/checkout\/orders\/([^/]+)\/capture$/.exec(u.pathname);
      if (method === "POST" && cap) {
        const o = orders.get(cap[1])!;
        if (o.status === "COMPLETED")
          return Response.json(
            { name: "UNPROCESSABLE_ENTITY", details: [{ issue: "ORDER_ALREADY_CAPTURED" }] },
            { status: 422 },
          );
        o.status = "COMPLETED";
        o.captures = [
          {
            id: `CAP${cap[1]}`,
            status: opts.captureStatus ?? "COMPLETED",
            amount: o.amount,
            custom_id: o.customId,
            seller_receivable_breakdown: {
              gross_amount: o.amount,
              paypal_fee: { currency_code: o.amount.currency_code, value: "3.20" },
              net_amount: {
                currency_code: o.amount.currency_code,
                value: (Number(o.amount.value) - 3.2).toFixed(2),
              },
            },
          },
        ];
        return Response.json(orderJson(o), { status: 201 });
      }
      const get = /^\/v2\/checkout\/orders\/([^/]+)$/.exec(u.pathname);
      if (method === "GET" && get) return Response.json(orderJson(orders.get(get[1])!));
      const capGet = /^\/v2\/payments\/captures\/([^/]+)$/.exec(u.pathname);
      if (method === "GET" && capGet) {
        const order = [...orders.values()].find((o) => o.captures[0]?.id === capGet[1]);
        if (!order) return Response.json({ name: "RESOURCE_NOT_FOUND" }, { status: 404 });
        return Response.json({
          ...order.captures[0],
          supplementary_data: { related_ids: { order_id: order.id } },
        });
      }
      const ref = /^\/v2\/payments\/captures\/([^/]+)\/refund$/.exec(u.pathname);
      if (method === "POST" && ref) {
        const order = [...orders.values()].find((o) => o.captures[0]?.id === ref[1])!;
        const requestId = headers.get("PayPal-Request-Id");
        // PayPal-Request-Id: the same id gets the first refund back.
        let refund = requestId ? refundsByRequestId.get(requestId) : undefined;
        if (!refund) {
          const req = JSON.parse(body);
          refund = {
            id: `REF${order.refunds.length + 1}`,
            status: "COMPLETED",
            amount: req.amount,
            ...(req.custom_id ? { custom_id: req.custom_id } : {}),
            create_time: "2027-01-05T10:00:00Z",
            links: [
              { rel: "up", href: `https://api.sandbox.paypal.com/v2/payments/captures/${ref[1]}` },
            ],
          };
          order.refunds.push(refund);
          if (requestId) refundsByRequestId.set(requestId, refund);
        }
        if (opts.loseFirstRefundResponse && !lostRefund) {
          lostRefund = true;
          throw new TypeError("fetch failed");
        }
        return Response.json(refund, { status: 201 });
      }
      if (u.pathname === "/v1/notifications/verify-webhook-signature") {
        const req = JSON.parse(body);
        return Response.json({
          verification_status:
            req.transmission_sig === "good" && req.webhook_id === "WH-1" ? "SUCCESS" : "FAILURE",
        });
      }
      return Response.json({ message: "Unexpected request" }, { status: 400 });
    }),
  );
  return {
    calls,
    orders,
    posts: (path: string | RegExp) =>
      calls.filter(
        (c) =>
          c.method === "POST" && (typeof path === "string" ? c.path === path : path.test(c.path)),
      ),
  };
}

async function setup(opts: { stripe?: boolean } = {}) {
  const t = createTestApp(
    opts.stripe ? { stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" } : {},
  );
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  // Through the settings API, as the owner saves them.
  const saved = await t.request("PUT", "/api/settings/payments", {
    password: TEST_OWNER.password,
    stripe: Boolean(opts.stripe),
    paypal: true,
    paypalClientId: "client-id",
    paypalClientSecret: "client-secret",
    paypalWebhookId: "WH-1",
    paypalSandbox: true,
  });
  expect(saved.status, JSON.stringify(saved.json)).toBe(200);
  const client = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex",
      email: "ap@example.com",
    })
  ).json.data as { sourceId: string };
  const sentInvoice = (amount = 100) =>
    String(
      (
        createTypedResource(t.db, "invoices", {
          clientSourceId: client.sourceId,
          status: "sent",
          createDate: "2027-01-01",
          dueDate: "2027-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost: amount }],
        }) as Record<string, unknown>
      ).sourceId,
    );
  const invoice = (id: string) =>
    t.db.select().from(schema.invoices).where(eq(schema.invoices.sourceId, id)).get()!;
  const payments = (id: string) =>
    t.db
      .select()
      .from(schema.payments)
      .all()
      .filter((p) => p.invoiceSourceId === id && p.visibilityState !== 1);
  const portal = (id: string) => {
    const token = getOrCreatePublicToken(t.sqlite, "invoice", id);
    return {
      token,
      get: () => t.request("GET", `/api/public/invoices/${token}`),
      pay: (body: Record<string, unknown> = {}) =>
        t.request("POST", `/api/public/invoices/${token}/paypal`, body),
      capture: (orderId: string) =>
        t.request("POST", `/api/public/invoices/${token}/paypal-capture`, { orderId }),
    };
  };
  const webhook = (event: Record<string, unknown>, sig = "good") =>
    t.request("POST", "/api/webhooks/paypal", event, {
      "PAYPAL-TRANSMISSION-ID": "tx-1",
      "PAYPAL-TRANSMISSION-TIME": "2027-01-05T10:00:00Z",
      "PAYPAL-TRANSMISSION-SIG": sig,
      "PAYPAL-CERT-URL": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1",
      "PAYPAL-AUTH-ALGO": "SHA256withRSA",
    });
  return { t, client, sentInvoice, invoice, payments, portal, webhook };
}

describe("PayPal", () => {
  it("isn't offered for a currency PayPal doesn't take (KWD, UGX), and says so instead of a 502", async () => {
    const s = await setup({ stripe: true });
    const paypal = fakePayPal();
    const inv = (currencyCode: string, unitCost: string) =>
      String(
        (
          createTypedResource(s.t.db, "invoices", {
            clientSourceId: s.client.sourceId,
            currencyCode,
            status: "sent",
            createDate: "2027-01-01",
            dueDate: "2027-01-31",
            lines: [{ name: "Consulting", qty: 1, unitCost }],
          }) as Record<string, unknown>
        ).sourceId,
      );
    // UGX: Stripe can take it, PayPal can't, so only the card is offered.
    const ugx = s.portal(inv("UGX", "3618869"));
    expect((await ugx.get()).json.data.onlinePayment).toMatchObject({
      available: true,
      providers: ["stripe"],
      cardUnavailable: null,
    });
    const refused = await ugx.pay();
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: "currency_unsupported", currency: "UGX" });
    expect(paypal.posts("/v2/checkout/orders")).toHaveLength(0);
  });

  it("offers nothing for a KWD invoice when PayPal is the only provider, and tells the client why", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const id = String(
      (
        createTypedResource(s.t.db, "invoices", {
          clientSourceId: s.client.sourceId,
          currencyCode: "KWD",
          status: "sent",
          createDate: "2027-01-01",
          dueDate: "2027-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost: "38.982" }],
        }) as Record<string, unknown>
      ).sourceId,
    );
    const p = s.portal(id);
    const view = (await p.get()).json.data;
    expect(view.onlinePayment).toMatchObject({
      available: false,
      providers: [],
      cardUnavailable: { code: "currency_unsupported", currency: "KWD" },
    });
    expect(view.checkoutEnabled).toBe(false);
    const refused = await p.pay();
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe("currency_unsupported");
    expect(paypal.posts("/v2/checkout/orders")).toHaveLength(0);
  });

  it("keeps the PayPal secret write-only and encrypted like the Stripe key", async () => {
    const s = await setup();
    fakePayPal();
    const settings = await s.t.request("GET", "/api/settings");
    expect(settings.json.payments).toMatchObject({
      paypal: true,
      paypalClientId: "client-id",
      paypalClientSecret: "",
      paypalClientSecretSet: true,
      paypalWebhookId: "WH-1",
      paypalConfigured: true,
    });
    expect(JSON.stringify(settings.json)).not.toContain("client-secret");
    expect((readSettings(s.t.db) as Record<string, any>).payments.paypalClientSecret).toBe(
      "client-secret",
    );
  });

  it("lets the client choose PayPal, captures the approved order once, and records the payment", async () => {
    const s = await setup({ stripe: true });
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    expect((await p.get()).json.data.onlinePayment).toMatchObject({
      available: true,
      providers: ["stripe", "paypal"],
    });

    const started = await p.pay();
    expect(started.status, JSON.stringify(started.json)).toBe(200);
    expect(started.json.url).toBe("https://www.sandbox.paypal.com/checkoutnow?token=ORDER1");
    const [create] = paypal.posts("/v2/checkout/orders");
    expect(create.requestId).toMatch(/^freshbos-paypal-order-/);
    const order = JSON.parse(create.body);
    expect(order.intent).toBe("CAPTURE");
    expect(order.purchase_units[0]).toMatchObject({
      custom_id: `${inv}|primary`,
      amount: { currency_code: "USD", value: "100.00" },
    });
    expect(order.payment_source.paypal.experience_context.return_url).toContain(
      `/view/invoice/${p.token}?paypal=return`,
    );

    // Back from PayPal: captured and recorded.
    const captured = await p.capture("ORDER1");
    expect(captured.status, JSON.stringify(captured.json)).toBe(200);
    expect(captured.json).toMatchObject({
      status: "paid",
      recorded: 1,
      amount: "100.00",
      currency: "USD",
    });
    const [payment] = s.payments(inv);
    expect(payment).toMatchObject({ amount: "100.00", type: "PayPal", gateway: "PayPal" });
    const orderRow = s.t.db
      .select()
      .from(schema.onlinePaymentOrders)
      .where(eq(schema.onlinePaymentOrders.chargeId, "CAPORDER1"))
      .get();
    expect(orderRow).toMatchObject({ gateway: "PayPal", feeAmount: "3.20", netAmount: "96.80" });

    // The page is reloaded, and PayPal's webhooks arrive too: nothing is recorded twice.
    expect((await p.capture("ORDER1")).status).toBe(200);
    const completed = await s.webhook({
      id: "WH-EVT-1",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAPORDER1",
        status: "COMPLETED",
        custom_id: inv,
        amount: { currency_code: "USD", value: "100.00" },
        supplementary_data: { related_ids: { order_id: "ORDER1" } },
      },
    });
    expect(completed.status).toBe(200);
    expect(completed.json).toMatchObject({ duplicate: true });
    expect(s.payments(inv)).toHaveLength(1);
    expect(paypal.posts(/\/capture$/)).toHaveLength(2);
  });

  it("adds PayPal's fee as an expense when the business records them", async () => {
    const s = await setup();
    fakePayPal();
    writeSettingsSection(s.t.db, "payment-options", { feeExpensesFrom: "2000-01-01" });
    const p = s.portal(s.sentInvoice(100));
    await p.pay();
    for (let i = 0; i < 2; i++) expect((await p.capture("ORDER1")).status).toBe(200);
    const recorded = s.t.db.select().from(schema.expenses).all();
    expect(recorded.map((e) => [e.vendor, e.amount])).toEqual([["PayPal", "3.20"]]);
  });

  it("records a tip as Other Income and the rest against the invoice", async () => {
    const s = await setup();
    fakePayPal();
    writeSettingsSection(s.t.db, "payment-options", { allowTips: true });
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    expect((await p.pay({ tipAmount: "15.00" })).status).toBe(200);
    expect((await p.capture("ORDER1")).status).toBe(200);
    expect(s.payments(inv)[0].amount).toBe("100.00");
    const tips = s.t.db.select().from(schema.otherIncomes).all();
    expect(tips).toHaveLength(1);
    expect(tips[0]).toMatchObject({ amount: "15.00" });
    // The audit trail (#171): the tip, the payment and the invoice's new balance, made by PayPal.
    const audits = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type.startsWith("audit."));
    expect(audits.map((e) => e.type).sort()).toEqual([
      "audit.invoices.update",
      "audit.otherIncomes.create",
      "audit.payments.create",
    ]);
    expect(audits.every((e) => (e.payloadJson as { actor: string }).actor === "PayPal")).toBe(true);
    const report = runReport(s.t.db, "audit-log", {}).rows.filter((r) =>
      String(r.cells[5]).startsWith("audit."),
    );
    expect(report.map((r) => r.cells[3])).toEqual(["PayPal", "PayPal", "PayPal"]);
  });

  it("gives the tip back on a full refund, after the payment (#548)", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    writeSettingsSection(s.t.db, "payment-options", { allowTips: true });
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    expect((await p.pay({ tipAmount: "10.00" })).status).toBe(200);
    expect((await p.capture("ORDER1")).status).toBe(200);
    const tips = () =>
      s.t.db
        .select()
        .from(schema.otherIncomes)
        .all()
        .map((i) => [i.categoryName, i.amount]);
    expect(tips()).toEqual([["Tips", "10.00"]]);
    const path = `/api/payments/${s.payments(inv)[0].sourceId}/refund`;
    expect((await s.t.request("GET", path)).json.data).toMatchObject({ refundable: "110.00" });

    // A partial refund comes off the payment; the tip stays.
    expect((await s.t.request("POST", path, { amount: "40.00" })).status).toBe(200);
    expect(s.payments(inv)[0].amount).toBe("60.00");
    expect(tips()).toEqual([["Tips", "10.00"]]);

    // The rest (70.00): the payment drops to 0 and the 10.00 tip goes back to the client.
    const full = await s.t.request("POST", path, {});
    expect(full.status, JSON.stringify(full.json)).toBe(200);
    expect(JSON.parse(paypal.posts(/\/refund$/)[1].body).amount).toEqual({
      currency_code: "USD",
      value: "70.00",
    });
    expect(s.payments(inv)[0].amount).toBe("0.00");
    expect(s.invoice(inv)).toMatchObject({ outstanding: "100.00" });
    expect(tips()).toEqual([["Tips", "0.00"]]);
    const tip = s.t.db.select().from(schema.otherIncomes).get()!;
    expect((tip.rawJson as Record<string, any>).tip).toMatchObject({
      gateway: "PayPal",
      transaction_id: "CAPORDER1",
      original_amount: "10.00",
      refunded_amount: "10.00",
    });

    // PayPal's webhook for the same refund, delivered twice, changes nothing.
    const refund = paypal.orders.get("ORDER1")!.refunds[1];
    for (const id of ["WH-EVT-TIP-REFUND", "WH-EVT-TIP-REFUND-2"]) {
      const hook = await s.webhook({
        id,
        event_type: "PAYMENT.CAPTURE.REFUNDED",
        resource: refund,
      });
      expect(hook.status).toBe(200);
    }
    expect(s.payments(inv)[0].amount).toBe("0.00");
    expect(tips()).toEqual([["Tips", "0.00"]]);
  });

  it("never captures an order that was replaced, or one for an invoice that's been paid", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    await p.pay(); // a second tab: ORDER2 is now the one to pay
    expect((await p.capture("ORDER1")).json).toMatchObject({ code: "stale_order" });
    expect(paypal.posts(/\/capture$/)).toHaveLength(0);

    await s.t.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv,
      amount: 100,
      date: "2027-01-05",
      type: "Check",
    });
    const res = await p.capture("ORDER2");
    expect(res.status).toBe(409);
    expect(paypal.posts(/\/capture$/)).toHaveLength(0);
    // An order for another invoice can't be captured through this one.
    const other = s.portal(s.sentInvoice(50));
    expect((await other.capture("ORDER2")).status).toBe(404);
  });

  it("waits for a pending capture and records it when PayPal completes it", async () => {
    const s = await setup();
    fakePayPal({ captureStatus: "PENDING" });
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    expect((await p.capture("ORDER1")).json).toMatchObject({ status: "pending", recorded: 0 });
    expect(s.payments(inv)).toHaveLength(0);
    const res = await s.webhook({
      id: "WH-EVT-2",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAPORDER1",
        status: "COMPLETED",
        custom_id: inv,
        amount: { currency_code: "USD", value: "100.00" },
        supplementary_data: { related_ids: { order_id: "ORDER1" } },
      },
    });
    expect(res.status).toBe(200);
    expect(s.payments(inv)).toHaveLength(1);
  });

  it("keeps a capture for a deleted invoice as the client's credit, once, and tells the owner", async () => {
    const s = await setup();
    fakePayPal({ captureStatus: "PENDING" });
    const inv = s.sentInvoice(100);
    const number = s.invoice(inv).invoiceNumber;
    const p = s.portal(inv);
    await p.pay();
    expect((await p.capture("ORDER1")).json).toMatchObject({ status: "pending", recorded: 0 });
    // Deleted while PayPal holds the payment; then PayPal completes it.
    expect((await s.t.request("DELETE", `/api/resources/invoices/${inv}`)).status).toBe(200);
    const completed = {
      id: "WH-EVT-DEL",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAPORDER1",
        status: "COMPLETED",
        custom_id: inv,
        amount: { currency_code: "USD", value: "100.00" },
        supplementary_data: { related_ids: { order_id: "ORDER1" } },
      },
    };
    const res = await s.webhook(completed);
    expect(res.status).toBe(200);
    // PayPal retries the webhook: recorded once.
    expect((await s.webhook({ ...completed, id: "WH-EVT-DEL-2" })).status).toBe(200);

    expect(s.t.db.select().from(schema.payments).all()).toHaveLength(0);
    const credits = s.t.db.select().from(schema.creditNotes).all();
    expect(credits).toHaveLength(1);
    expect(credits[0]).toMatchObject({
      clientSourceId: s.client.sourceId,
      creditType: "overpayment",
      amount: "100.00",
      remainingAmount: "100.00",
      currencyCode: "USD",
    });
    const tb = runReport(s.t.db, "trial-balance", { currency: "USD", asOf: "2099-12-31" });
    const bal = (name: string) =>
      tb.rows
        .filter((r) => String(r.label).startsWith(name + " ("))
        .reduce((n, r) => n + Number(r.cells[1] || 0) - Number(r.cells[2] || 0), 0);
    expect([bal("Cash"), bal("Client Credits"), bal("Accounts Receivable")]).toEqual([
      100, -100, 0,
    ]);
    const events = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === "payments.recorded_as_credit");
    expect(events).toHaveLength(1);
    expect(events[0].payloadJson).toMatchObject({
      invoiceNumber: number,
      invoiceDeleted: true,
      gateway: "PayPal",
      transactionId: "CAPORDER1",
    });
  });

  it("keeps the tip in the credit, and a refund made in PayPal comes off it, once (#896)", async () => {
    const s = await setup();
    fakePayPal({ captureStatus: "PENDING" });
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    expect((await p.pay({ tipAmount: "10.00" })).status).toBe(200);
    expect((await p.capture("ORDER1")).json).toMatchObject({ status: "pending", recorded: 0 });
    expect((await s.t.request("DELETE", `/api/resources/invoices/${inv}`)).status).toBe(200);
    const completed = await s.webhook({
      id: "WH-EVT-TIP",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAPORDER1",
        status: "COMPLETED",
        custom_id: inv,
        amount: { currency_code: "USD", value: "110.00" },
        supplementary_data: { related_ids: { order_id: "ORDER1" } },
      },
    });
    expect(completed.status).toBe(200);
    // No Tips income on a deleted invoice: the whole 110.00 is the client's credit.
    expect(s.t.db.select().from(schema.otherIncomes).all()).toHaveLength(0);
    const credit = () => s.t.db.select().from(schema.creditNotes).get()!;
    expect(credit()).toMatchObject({ amount: "110.00", remainingAmount: "110.00" });

    const refunded = {
      id: "WH-EVT-TIP-REF",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      resource: {
        id: "REF-CREDIT",
        status: "COMPLETED",
        amount: { currency_code: "USD", value: "40.00" },
        links: [
          { rel: "up", href: "https://api.sandbox.paypal.com/v2/payments/captures/CAPORDER1" },
        ],
      },
    };
    expect((await s.webhook(refunded)).status).toBe(200);
    expect(credit()).toMatchObject({ amount: "110.00", remainingAmount: "70.00" });
    // Delivered twice: taken off once.
    expect((await s.webhook({ ...refunded, id: "WH-EVT-TIP-REF-2" })).status).toBe(200);
    expect(credit()).toMatchObject({ remainingAmount: "70.00" });
  });

  it("puts the credit back once when PayPal reverses a refund of a kept credit (#908)", async () => {
    const s = await setup();
    const paypal = fakePayPal({ captureStatus: "PENDING" });
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    expect((await p.pay()).status).toBe(200);
    expect((await p.capture("ORDER1")).json).toMatchObject({ status: "pending", recorded: 0 });
    expect((await s.t.request("DELETE", `/api/resources/invoices/${inv}`)).status).toBe(200);
    expect(
      (
        await s.webhook({
          id: "WH-EVT-908",
          event_type: "PAYMENT.CAPTURE.COMPLETED",
          resource: {
            id: "CAPORDER1",
            status: "COMPLETED",
            custom_id: inv,
            amount: { currency_code: "USD", value: "100.00" },
            supplementary_data: { related_ids: { order_id: "ORDER1" } },
          },
        })
      ).status,
    ).toBe(200);
    const credit = () => s.t.db.select().from(schema.creditNotes).get()!;
    expect(credit()).toMatchObject({ amount: "100.00", remainingAmount: "100.00" });

    // A refund made in PayPal's dashboard: PayPal has it on the order too.
    const refund = {
      id: "REF-908",
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "40.00" },
      create_time: "2027-01-05T10:00:00Z",
      links: [{ rel: "up", href: "https://api.sandbox.paypal.com/v2/payments/captures/CAPORDER1" }],
    };
    paypal.orders.get("ORDER1")!.refunds.push(refund);
    const refunded = {
      id: "WH-EVT-908-REF",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      resource: { ...refund },
    };
    expect((await s.webhook(refunded)).status).toBe(200);
    expect(credit()).toMatchObject({ remainingAmount: "60.00" });

    // The bank couldn't pay it out: PayPal fails the refund, and the money is the client's credit again.
    refund.status = "FAILED";
    const failed = {
      id: "WH-EVT-908-FAIL",
      event_type: "PAYMENT.REFUND.FAILED",
      resource: { ...refund },
    };
    expect((await s.webhook(failed)).status).toBe(200);
    expect(credit()).toMatchObject({ amount: "100.00", remainingAmount: "100.00" });
    // Delivered twice: given back once.
    expect((await s.webhook({ ...failed, id: "WH-EVT-908-FAIL-2" })).status).toBe(200);
    expect(credit()).toMatchObject({ remainingAmount: "100.00" });
    // A late copy of the first event: PayPal's list says it failed, so it isn't taken off again.
    expect((await s.webhook({ ...refunded, id: "WH-EVT-908-REF-2" })).status).toBe(200);
    expect(credit()).toMatchObject({ remainingAmount: "100.00" });
  });

  it("re-reads a kept credit's refunds through its capture when the credit doesn't name the order (#908)", async () => {
    const s = await setup();
    const paypal = fakePayPal({ captureStatus: "PENDING" });
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    expect((await p.pay()).status).toBe(200);
    expect((await p.capture("ORDER1")).json).toMatchObject({ status: "pending", recorded: 0 });
    expect((await s.t.request("DELETE", `/api/resources/invoices/${inv}`)).status).toBe(200);
    expect(
      (
        await s.webhook({
          id: "WH-EVT-908B",
          event_type: "PAYMENT.CAPTURE.COMPLETED",
          resource: {
            id: "CAPORDER1",
            status: "COMPLETED",
            custom_id: inv,
            amount: { currency_code: "USD", value: "100.00" },
            supplementary_data: { related_ids: { order_id: "ORDER1" } },
          },
        })
      ).status,
    ).toBe(200);
    // A credit kept before #908 didn't keep its PayPal order id.
    const cn = s.t.db.select().from(schema.creditNotes).get()!;
    const raw = cn.rawJson as Record<string, any>;
    const { order_id: _dropped, ...kept } = raw.unapplied_payment;
    s.t.db
      .update(schema.creditNotes)
      .set({ rawJson: { ...raw, unapplied_payment: kept } })
      .where(eq(schema.creditNotes.sourceId, cn.sourceId))
      .run();
    const credit = () => s.t.db.select().from(schema.creditNotes).get()!;

    const refund = {
      id: "REF-908B",
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "25.00" },
      create_time: "2027-01-05T10:00:00Z",
      links: [{ rel: "up", href: "https://api.sandbox.paypal.com/v2/payments/captures/CAPORDER1" }],
    };
    paypal.orders.get("ORDER1")!.refunds.push(refund);
    expect(
      (
        await s.webhook({
          id: "WH-EVT-908B-REF",
          event_type: "PAYMENT.CAPTURE.REFUNDED",
          resource: { ...refund },
        })
      ).status,
    ).toBe(200);
    expect(credit()).toMatchObject({ remainingAmount: "75.00" });
    refund.status = "FAILED";
    expect(
      (
        await s.webhook({
          id: "WH-EVT-908B-FAIL",
          event_type: "PAYMENT.REFUND.FAILED",
          resource: { ...refund },
        })
      ).status,
    ).toBe(200);
    expect(credit()).toMatchObject({ remainingAmount: "100.00" });
    expect(
      paypal.calls.some((c) => c.method === "GET" && c.path === "/v2/payments/captures/CAPORDER1"),
    ).toBe(true);
  });

  it("tells a client who paid for an invoice deleted meanwhile that it became their credit", async () => {
    const s = await setup();
    fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    // The capture is in flight when the invoice is deleted; PayPal's webhook records it as credit.
    expect((await s.t.request("DELETE", `/api/resources/invoices/${inv}`)).status).toBe(200);
    const res = await s.webhook({
      id: "WH-EVT-GONE",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAPGONE",
        status: "COMPLETED",
        custom_id: inv,
        amount: { currency_code: "USD", value: "100.00" },
        supplementary_data: { related_ids: { order_id: "ORDER1" } },
      },
    });
    expect(res.status).toBe(200);
    const page = await p.get();
    expect(page.status).toBe(404);
    expect(page.json).toMatchObject({
      code: "paid_as_credit",
      paidAsCredit: { amount: "100.00", currency: "USD" },
    });
    // A deleted invoice nobody paid is just not found.
    const other = s.sentInvoice(20);
    const q = s.portal(other);
    expect((await s.t.request("DELETE", `/api/resources/invoices/${other}`)).status).toBe(200);
    const gone = await q.get();
    expect(gone.status).toBe(404);
    expect(gone.json.code).toBeUndefined();
  });

  it("captures an order the client approved but never came back from, on the next invoice view", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    // Not approved yet: the view asks PayPal and leaves it alone.
    expect((await p.get()).status).toBe(200);
    expect(paypal.posts(/\/capture$/)).toHaveLength(0);
    // Approved at PayPal; no return, no webhook. A view a minute later captures it.
    paypal.orders.get("ORDER1")!.status = "APPROVED";
    vi.useFakeTimers({ now: Date.now() + 61_000, toFake: ["Date"] });
    try {
      const page = await p.get();
      expect(page.status).toBe(200);
      expect(page.json.data.invoice.outstanding).toBe("0.00");
    } finally {
      vi.useRealTimers();
    }
    expect(s.payments(inv)).toHaveLength(1);
    expect(paypal.posts(/\/capture$/)).toHaveLength(1);
    // Captured and recorded: nothing more to look at, and later views don't ask PayPal again.
    expect(paypalReconcilePendingAt(s.t.db)).toBeNull();
  });

  it("captures an approved order from the alarm when nobody opens the invoice again", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    await s.portal(inv).pay();
    const deps = {
      db: s.t.db,
      sqlite: s.t.sqlite,
      services: s.t.services,
      paypal: getPayPalConfig(s.t.services),
    };
    // Due a first look 15 minutes after the order was made.
    const due = paypalReconcilePendingAt(s.t.db)!;
    expect(due).toBeGreaterThan(Date.now() + 14 * 60_000);
    // Still waiting for the client: looked at again later.
    expect(await runPayPalReconcileStep(deps, { now: due })).toBeGreaterThan(due);
    expect(s.payments(inv)).toHaveLength(0);

    paypal.orders.get("ORDER1")!.status = "APPROVED";
    const next = paypalReconcilePendingAt(s.t.db)!;
    expect(await runPayPalReconcileStep(deps, { now: next })).toBeNull();
    expect(s.payments(inv)).toMatchObject([{ amount: "100.00", gateway: "PayPal" }]);
    // The webhook arriving late records nothing twice.
    const late = await s.webhook({
      id: "WH-EVT-LATE",
      event_type: "CHECKOUT.ORDER.APPROVED",
      resource: { id: "ORDER1", purchase_units: [{ custom_id: inv }] },
    });
    expect(late.status).toBe(200);
    expect(s.payments(inv)).toHaveLength(1);
  });

  it("never captures an approved order for an invoice deleted or paid another way", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    await s.portal(inv).pay();
    paypal.orders.get("ORDER1")!.status = "APPROVED";
    expect((await s.t.request("DELETE", `/api/resources/invoices/${inv}`)).status).toBe(200);
    const deps = {
      db: s.t.db,
      sqlite: s.t.sqlite,
      services: s.t.services,
      paypal: getPayPalConfig(s.t.services),
    };
    expect(await runPayPalReconcileStep(deps, { now: Date.now() + 3_600_000 })).toBeNull();
    expect(paypal.posts(/\/capture$/)).toHaveLength(0);
    expect(s.t.db.select().from(schema.creditNotes).all()).toHaveLength(0);
  });

  it("verifies webhooks with PayPal, passing the body through untouched, and captures approved orders", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    const approved = {
      id: "WH-EVT-3",
      event_type: "CHECKOUT.ORDER.APPROVED",
      resource: { id: "ORDER1", status: "APPROVED", purchase_units: [{ custom_id: inv }] },
    };
    const logs = vi.spyOn(console, "info").mockImplementation(() => {});
    expect((await s.webhook(approved, "forged")).status).toBe(400);
    expect(s.payments(inv)).toHaveLength(0);

    expect((await s.webhook(approved)).status).toBe(200);
    expect(s.payments(inv)).toHaveLength(1);
    // Each delivery is logged for operators: type, id, verified or not; never the payload.
    const lines = logs.mock.calls.map((c) => String(c[0]));
    logs.mockRestore();
    expect(lines).toEqual([
      "[webhook] paypal CHECKOUT.ORDER.APPROVED WH-EVT-3 not verified: rejected",
      "[webhook] paypal CHECKOUT.ORDER.APPROVED WH-EVT-3 verified: processed",
    ]);
    const verify = paypal.posts("/v1/notifications/verify-webhook-signature").at(-1)!;
    expect(verify.body).toContain(`"webhook_event":${JSON.stringify(approved)}`);
    expect(JSON.parse(verify.body)).toMatchObject({
      webhook_id: "WH-1",
      transmission_id: "tx-1",
      auth_algo: "SHA256withRSA",
    });
    // A certificate URL that isn't PayPal's is refused without asking.
    const before = paypal.posts("/v1/notifications/verify-webhook-signature").length;
    const res = await s.t.request("POST", "/api/webhooks/paypal", approved, {
      "PAYPAL-TRANSMISSION-ID": "tx-1",
      "PAYPAL-TRANSMISSION-TIME": "2027-01-05T10:00:00Z",
      "PAYPAL-TRANSMISSION-SIG": "good",
      "PAYPAL-CERT-URL": "https://evil.example.com/cert",
      "PAYPAL-AUTH-ALGO": "SHA256withRSA",
    });
    expect(res.status).toBe(400);
    expect(paypal.posts("/v1/notifications/verify-webhook-signature")).toHaveLength(before);
  });

  it("refunds a PayPal payment from Freshbos and syncs a refund made in PayPal", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    await p.capture("ORDER1");
    const payment = s.payments(inv)[0];
    const path = `/api/payments/${payment.sourceId}/refund`;

    const info = await s.t.request("GET", path);
    expect(info.status, JSON.stringify(info.json)).toBe(200);
    expect(info.json).toMatchObject({ gateway: "PayPal", data: { refundable: "100.00" } });

    const refunded = await s.t.request("POST", path, {
      amount: "30.00",
      requestId: "req-12345678",
    });
    expect(refunded.status, JSON.stringify(refunded.json)).toBe(200);
    const [call] = paypal.posts("/v2/payments/captures/CAPORDER1/refund");
    expect(call.requestId).toMatch(/^freshbos-refund-/);
    expect(JSON.parse(call.body)).toMatchObject({
      amount: { value: "30.00", currency_code: "USD" },
    });
    expect(s.payments(inv)[0].amount).toBe("70.00");

    // A refund made in PayPal's dashboard arrives by webhook.
    paypal.orders.get("ORDER1")!.refunds.push({
      id: "REF-DASH",
      status: "COMPLETED",
      amount: { currency_code: "USD", value: "20.00" },
      links: [{ rel: "up", href: "https://api.sandbox.paypal.com/v2/payments/captures/CAPORDER1" }],
    });
    const hook = await s.webhook({
      id: "WH-EVT-4",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      resource: {
        id: "REF-DASH",
        status: "COMPLETED",
        amount: { currency_code: "USD", value: "20.00" },
        links: [
          { rel: "up", href: "https://api.sandbox.paypal.com/v2/payments/captures/CAPORDER1" },
        ],
      },
    });
    expect(hook.status).toBe(200);
    expect(s.payments(inv)[0].amount).toBe("50.00");
    // The audit trail (#171): each refund lowered the payment, through PayPal.
    const paymentChanges = s.t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === "audit.payments.update")
      .map((e) => e.payloadJson as { actor: string; audit: { changes: unknown[] } });
    expect(paymentChanges.map((e) => e.actor)).toEqual(["PayPal", "PayPal"]);
    expect(paymentChanges.map((e) => e.audit.changes)).toEqual([
      [{ field: "amount", from: "100.00", to: "70.00" }],
      [{ field: "amount", from: "70.00", to: "50.00" }],
    ]);
    // Delivered twice: counted once.
    await s.webhook({
      id: "WH-EVT-4",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      resource: {
        id: "REF-DASH",
        status: "COMPLETED",
        amount: { currency_code: "USD", value: "20.00" },
        links: [
          { rel: "up", href: "https://api.sandbox.paypal.com/v2/payments/captures/CAPORDER1" },
        ],
      },
    });
    expect(s.payments(inv)[0].amount).toBe("50.00");
  });

  it("refunds once when a PayPal refund's response is lost and the form sends it again", async () => {
    const s = await setup();
    const paypal = fakePayPal({ loseFirstRefundResponse: true });
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    await p.capture("ORDER1");
    const path = `/api/payments/${s.payments(inv)[0].sourceId}/refund`;
    const body = { amount: "40.00", requestId: "req-lost-paypal-1" };

    // PayPal refunded, but the answer never came back: the client is told the outcome is unknown.
    const lost = await s.t.request("POST", path, body);
    expect(lost.status).toBe(502);
    expect(lost.json).toMatchObject({ uncertain: true });
    const [first] = paypal.posts(/\/refund$/);
    expect(first.requestId).toBe(
      `freshbos-refund-${s.payments(inv)[0].sourceId}-req-lost-paypal-1`,
    );
    expect(JSON.parse(first.body)).toMatchObject({ custom_id: "req-lost-paypal-1" });

    // Sent again, even as a full refund: the sync finds the first refund by its request id.
    const retry = await s.t.request("POST", path, { requestId: "req-lost-paypal-1" });
    expect(retry.status, JSON.stringify(retry.json)).toBe(200);
    expect(retry.json).toMatchObject({
      replayed: true,
      refund: { id: "REF1", amount: "40.00", requestId: "req-lost-paypal-1" },
    });
    expect(paypal.posts(/\/refund$/)).toHaveLength(1);
    expect(paypal.orders.get("ORDER1")!.refunds).toHaveLength(1);
    expect(s.payments(inv)[0].amount).toBe("60.00");

    // Once more after it's recorded: answered from Freshbos, without asking PayPal again.
    const again = await s.t.request("POST", path, { requestId: "req-lost-paypal-1" });
    expect(again.json).toMatchObject({ replayed: true, refund: { id: "REF1" } });
    expect(paypal.posts(/\/refund$/)).toHaveLength(1);
    expect(s.payments(inv)[0].amount).toBe("60.00");

    // A new form (new request id) can still refund the rest.
    const rest = await s.t.request("POST", path, { requestId: "req-next-paypal-2" });
    expect(rest.json).toMatchObject({ replayed: false, refund: { amount: "60.00" } });
    expect(s.payments(inv)[0].amount).toBe("0.00");
  });

  it("won't refund a PayPal payment in a finished bank reconciliation", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    await p.pay();
    await p.capture("ORDER1");
    const pay = s.payments(inv)[0];
    s.t.db
      .insert(schema.bankConnections)
      .values({
        sourceId: "acct-1",
        institutionName: "Example Bank",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    s.t.db
      .insert(schema.bankTransactions)
      .values({
        sourceId: "tx-1",
        bankConnectionSourceId: "acct-1",
        date: pay.date,
        amount: "-100.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    matchBankTransaction(s.t.db, "tx-1", { type: "payment", sourceId: pay.sourceId });
    const rec = startReconciliation(
      s.t.db,
      {
        bankConnectionSourceId: "acct-1",
        statementEndDate: pay.date!,
        openingBalance: "0",
        endingBalance: "100.00",
      },
      null,
    );
    setCleared(s.t.db, rec.reconciliation.sourceId, ["tx-1"], true);
    completeReconciliation(s.t.db, rec.reconciliation.sourceId, null);
    const res = await s.t.request("POST", `/api/payments/${pay.sourceId}/refund`, {
      amount: "30.00",
    });
    expect(res.status).toBe(409);
    expect(paypal.posts(/\/refund$/)).toHaveLength(0);
    expect(s.payments(inv)[0].amount).toBe("100.00");
  });

  it("limits webhook deliveries per address before asking PayPal to verify them", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const forged = { id: "WH-EVT-FORGED", event_type: "PAYMENT.CAPTURE.COMPLETED", resource: {} };
    for (let i = 0; i < PAYPAL_WEBHOOK_PER_MINUTE; i++)
      expect((await s.webhook(forged, "forged")).status).toBe(400);
    const verifications = paypal.posts("/v1/notifications/verify-webhook-signature").length;
    expect(verifications).toBe(PAYPAL_WEBHOOK_PER_MINUTE);
    expect((await s.webhook(forged, "forged")).status).toBe(429);
    expect(paypal.posts("/v1/notifications/verify-webhook-signature")).toHaveLength(verifications);
  });

  it("caps webhook verifications waiting on PayPal at once", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const answer = globalThis.fetch;
    const waiting: Array<() => void> = [];
    let hold = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (hold && String(url).includes("/v1/notifications/verify-webhook-signature"))
          await new Promise<void>((resolve) => waiting.push(resolve));
        return answer(url, init);
      }),
    );
    const forged = { id: "WH-EVT-SLOW", event_type: "PAYMENT.CAPTURE.COMPLETED", resource: {} };
    const pending = Array.from({ length: PAYPAL_WEBHOOK_MAX_IN_FLIGHT }, () =>
      s.webhook(forged, "forged"),
    );
    await vi.waitFor(() => expect(waiting).toHaveLength(PAYPAL_WEBHOOK_MAX_IN_FLIGHT));
    // One more while those wait: turned away without a call to PayPal.
    expect((await s.webhook(forged, "forged")).status).toBe(503);
    expect(waiting).toHaveLength(PAYPAL_WEBHOOK_MAX_IN_FLIGHT);
    hold = false;
    for (const release of waiting) release();
    for (const res of await Promise.all(pending)) expect(res.status).toBe(400);
    // Once they're done, deliveries are verified again.
    expect((await s.webhook(forged, "forged")).status).toBe(400);
  });

  it("isn't offered until PayPal has its webhook ID", async () => {
    const s = await setup();
    fakePayPal();
    writeSettingsSection(s.t.db, "payments", { paypalWebhookId: "" });
    const inv = s.sentInvoice(100);
    const p = s.portal(inv);
    expect((await p.get()).json.data.onlinePayment).toMatchObject({ available: false });
    expect((await p.pay()).status).toBe(501);
  });
});

// PayPal takes HUF and TWD in whole units while Freshbos keeps cents (#535): the same rules as
// Stripe's charge steps (#523). A full balance is charged rounded up, the excess booked as Card
// Rounding income; a tip takes the rounding; a partial amount between whole units is refused.
describe("PayPal whole-unit currencies (HUF, TWD)", () => {
  const foreignInvoice = (
    s: Awaited<ReturnType<typeof setup>>,
    currencyCode: string,
    unitCost: string,
    rawJson?: Record<string, unknown>,
  ) => {
    const id = String(
      (
        createTypedResource(s.t.db, "invoices", {
          clientSourceId: s.client.sourceId,
          currencyCode,
          status: "sent",
          createDate: "2027-01-01",
          dueDate: "2027-01-31",
          lines: [{ name: "Consulting", qty: 1, unitCost }],
        }) as Record<string, unknown>
      ).sourceId,
    );
    if (rawJson) {
      const raw = (s.invoice(id).rawJson ?? {}) as Record<string, unknown>;
      s.t.db
        .update(schema.invoices)
        .set({ rawJson: { ...raw, ...rawJson } })
        .where(eq(schema.invoices.sourceId, id))
        .run();
    }
    return id;
  };
  const orderValue = (paypal: ReturnType<typeof fakePayPal>, n: number) =>
    JSON.parse(paypal.posts("/v2/checkout/orders")[n].body).purchase_units[0].amount;
  const incomes = (s: Awaited<ReturnType<typeof setup>>) =>
    s.t.db.select().from(schema.otherIncomes).all();
  const credits = (s: Awaited<ReturnType<typeof setup>>) =>
    s.t.db.select().from(schema.creditNotes).all();

  it("charges a HUF 100.50 balance as 101 and books the 0.50 as Card Rounding, not a credit", async () => {
    const s = await setup({ stripe: true });
    const paypal = fakePayPal();
    const inv = foreignInvoice(s, "HUF", "100.50");
    const p = s.portal(inv);
    const page = (await p.get()).json.data;
    expect(page.paymentOptions.paypalChargeNote).toBe(
      "PayPal payments in HUF are charged in steps of 1: paying 100.50 HUF with PayPal charges 101.00 HUF.",
    );
    // Stripe charges HUF in cents: no note for the card.
    expect(page.paymentOptions.cardChargeNote).toBeNull();

    expect((await p.pay()).status).toBe(200);
    expect(orderValue(paypal, 0)).toEqual({ currency_code: "HUF", value: "101" });
    const captured = await p.capture("ORDER1");
    expect(captured.status, JSON.stringify(captured.json)).toBe(200);
    expect(s.payments(inv).map((x) => x.amount)).toEqual(["100.50"]);
    expect(s.invoice(inv)).toMatchObject({ outstanding: "0.00" });
    expect(incomes(s)).toEqual([
      expect.objectContaining({
        categoryName: "Card Rounding",
        amount: "0.50",
        currencyCode: "HUF",
        paymentType: "PayPal",
      }),
    ]);
    expect(credits(s)).toHaveLength(0);
    // The webhook for the same capture changes nothing.
    const again = await s.webhook({
      id: "WH-EVT-HUF",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAPORDER1",
        status: "COMPLETED",
        custom_id: inv,
        amount: { currency_code: "HUF", value: "101" },
        supplementary_data: { related_ids: { order_id: "ORDER1" } },
      },
    });
    expect(again.status).toBe(200);
    expect(s.payments(inv)).toHaveLength(1);
    expect(incomes(s)).toHaveLength(1);
  });

  it("refunds HUF in whole units only, and a full refund gives back the Card Rounding (#546)", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = foreignInvoice(s, "HUF", "100.50");
    const p = s.portal(inv);
    expect((await p.pay()).status).toBe(200);
    expect((await p.capture("ORDER1")).status).toBe(200);
    const path = `/api/payments/${s.payments(inv)[0].sourceId}/refund`;
    expect((await s.t.request("GET", path)).json.data).toMatchObject({ refundable: "101.00" });

    // PayPal can't refund HUF 10.50: refused here, not sent for PayPal to reject.
    const refused = await s.t.request("POST", path, { amount: "10.50" });
    expect(refused.status).toBe(400);
    expect(refused.json).toMatchObject({
      code: "invalid_amount",
      error:
        "PayPal refunds HUF in steps of 1: enter an amount in those steps, or refund the full payment.",
    });
    expect(paypal.posts(/\/refund$/)).toHaveLength(0);

    // Whole units: refunded off the invoice part, the rounding untouched.
    const partial = await s.t.request("POST", path, { amount: "10" });
    expect(partial.status, JSON.stringify(partial.json)).toBe(200);
    expect(JSON.parse(paypal.posts(/\/refund$/)[0].body).amount).toEqual({
      currency_code: "HUF",
      value: "10",
    });
    expect(s.payments(inv)[0].amount).toBe("90.50");
    expect(incomes(s).map((i) => [i.categoryName, i.amount])).toEqual([["Card Rounding", "0.50"]]);

    // The rest is the 91 PayPal still holds: the 0.50 above the invoice goes back to the client too.
    const full = await s.t.request("POST", path, {});
    expect(full.status, JSON.stringify(full.json)).toBe(200);
    expect(JSON.parse(paypal.posts(/\/refund$/)[1].body).amount).toEqual({
      currency_code: "HUF",
      value: "91",
    });
    expect(s.payments(inv)[0].amount).toBe("0.00");
    expect(s.invoice(inv)).toMatchObject({ outstanding: "100.50" });
    expect(incomes(s).map((i) => [i.categoryName, i.amount])).toEqual([["Card Rounding", "0.00"]]);

    // PayPal's webhook for the same refund changes nothing.
    const refund = paypal.orders.get("ORDER1")!.refunds[1];
    const hook = await s.webhook({
      id: "WH-EVT-HUF-REFUND",
      event_type: "PAYMENT.CAPTURE.REFUNDED",
      resource: refund,
    });
    expect(hook.status).toBe(200);
    expect(s.payments(inv)[0].amount).toBe("0.00");
    expect(incomes(s).map((i) => [i.categoryName, i.amount])).toEqual([["Card Rounding", "0.00"]]);
  });

  it("records a capture that arrives only by webhook the same way", async () => {
    const s = await setup();
    fakePayPal();
    const inv = foreignInvoice(s, "TWD", "250.40");
    const p = s.portal(inv);
    expect((await p.pay()).status).toBe(200);
    const res = await s.webhook({
      id: "WH-EVT-TWD",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAPTWD1",
        status: "COMPLETED",
        custom_id: inv,
        amount: { currency_code: "TWD", value: "251" },
        supplementary_data: { related_ids: { order_id: "ORDER1" } },
      },
    });
    expect(res.status).toBe(200);
    expect(s.payments(inv).map((x) => x.amount)).toEqual(["250.40"]);
    expect(incomes(s).map((i) => [i.categoryName, i.amount])).toEqual([["Card Rounding", "0.60"]]);
    expect(credits(s)).toHaveLength(0);
  });

  it("lets a tip take the rounding, so the invoice is paid exactly", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    writeSettingsSection(s.t.db, "payment-options", { allowTips: true });
    const inv = foreignInvoice(s, "HUF", "100.50");
    const p = s.portal(inv);
    expect((await p.pay({ tipAmount: "5.25" })).status).toBe(200);
    // 100.50 + 5.25 = 105.75, charged 106: the tip is 5.50.
    expect(orderValue(paypal, 0)).toEqual({ currency_code: "HUF", value: "106" });
    expect((await p.capture("ORDER1")).status).toBe(200);
    expect(s.payments(inv).map((x) => x.amount)).toEqual(["100.50"]);
    expect(incomes(s).map((i) => [i.categoryName, i.amount])).toEqual([["Tips", "5.50"]]);
    expect(credits(s)).toHaveLength(0);
  });

  it("refuses a partial amount between whole units, and offers the deposit rounded up", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    writeSettingsSection(s.t.db, "payment-options", { allowPartial: true });
    const inv = foreignInvoice(s, "HUF", "100.50", { depositPercent: 50 });
    const p = s.portal(inv);
    // 50% of 100.50 is 50.25: offered as 51, which PayPal can charge.
    expect((await p.get()).json.data.paymentOptions.deposit.due).toBe("51.00");
    const refused = await p.pay({ amount: "60.50" });
    expect(refused.status).toBe(400);
    expect(refused.json).toMatchObject({ code: "invalid_amount" });
    expect(String(refused.json.error)).toContain(
      "PayPal payments in HUF are charged in steps of 1",
    );
    expect(paypal.posts("/v2/checkout/orders")).toHaveLength(0);

    expect((await p.pay({ amount: "51" })).status).toBe(200);
    expect(orderValue(paypal, 0)).toEqual({ currency_code: "HUF", value: "51" });
    expect((await p.capture("ORDER1")).status).toBe(200);
    expect(s.payments(inv).map((x) => x.amount)).toEqual(["51.00"]);
    expect(incomes(s)).toHaveLength(0);
    // The 49.50 left is charged 50 and closes the invoice.
    expect((await p.pay()).status).toBe(200);
    expect(orderValue(paypal, 1)).toEqual({ currency_code: "HUF", value: "50" });
    expect((await p.capture("ORDER2")).status).toBe(200);
    expect(s.invoice(inv)).toMatchObject({ outstanding: "0.00" });
    expect(incomes(s).map((i) => [i.categoryName, i.amount])).toEqual([["Card Rounding", "0.50"]]);
    expect(credits(s)).toHaveLength(0);
  });

  it("refuses a balance below one whole unit instead of charging 1 and leaving a credit", async () => {
    const s = await setup();
    const paypal = fakePayPal();
    const inv = foreignInvoice(s, "HUF", "100.50");
    await s.t.request("POST", "/api/resources/payments", {
      invoiceSourceId: inv,
      amount: 100,
      date: "2027-01-05",
      type: "Check",
    });
    const refused = await s.portal(inv).pay();
    expect(refused.status).toBe(409);
    expect(refused.json).toMatchObject({ code: "below_card_minimum" });
    expect(paypal.posts("/v2/checkout/orders")).toHaveLength(0);
  });

  // A JPY balance with a fraction (from before #459) charged by an order made before such balances
  // were refused: the 0.50 above it is booked as Card Rounding, not refused as a fraction of a yen,
  // so the capture is recorded instead of the webhook failing (#523).
  it("records a webhook capture of ¥8,766 on a ¥8,765.50 balance, the 0.50 as Card Rounding", async () => {
    const s = await setup();
    fakePayPal();
    s.t.db
      .insert(schema.invoices)
      .values({
        sourceId: "jpy1",
        invoiceNumber: "JPY1",
        clientSourceId: s.client.sourceId,
        status: "sent",
        currencyCode: "JPY",
        createDate: "2027-01-01",
        amount: "8765.50",
        outstanding: "8765.50",
        paidAmount: "0",
        rawJson: {},
      })
      .run();
    const res = await s.webhook({
      id: "WH-EVT-JPY",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAPJPY1",
        status: "COMPLETED",
        custom_id: "jpy1|primary",
        amount: { currency_code: "JPY", value: "8766" },
        supplementary_data: { related_ids: { order_id: "ORDERJPY" } },
      },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(s.payments("jpy1").map((x) => x.amount)).toEqual(["8765.50"]);
    expect(s.invoice("jpy1")).toMatchObject({ outstanding: "0.00" });
    expect(incomes(s).map((i) => [i.categoryName, i.amount])).toEqual([["Card Rounding", "0.50"]]);
    expect(credits(s)).toHaveLength(0);
  });
});
