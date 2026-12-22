/**
 * Charge Card's confirm records only a payment this business made: with a Stripe account shared by
 * two businesses on one install, the other business's PaymentIntent (its `freshbos_business` names
 * that business) is never recorded here, even for an invoice with the same id. Fictional data only.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { VIRTUAL_TERMINAL_KIND } from "../payments/virtual-terminal";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  vi.unstubAllGlobals();
});

function stubIntent(intent: Record<string, any>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname === `/v1/payment_intents/${intent.id}`) return Response.json(intent);
      return Response.json({ error: { message: "Unexpected request" } }, { status: 400 });
    }),
  );
}

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_vt", stripeWebhookSecret: "whsec_vt" });
  apps.push(t);
  const res = await t.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    { "CF-Connecting-IP": "10.66.0.1" },
  );
  expect(res.status).toBe(200);
  writeSettingsSection(t.db, "payments", { stripe: true, stripePublishableKey: "pk_test_vt" });
  t.db
    .insert(schema.clients)
    .values({ sourceId: "c-acme", organization: "Acme Inc.", currencyCode: "USD", rawJson: {} })
    .run();
  t.db
    .insert(schema.invoices)
    .values({
      sourceId: "inv-1",
      invoiceNumber: "INV-1",
      clientSourceId: "c-acme",
      status: "sent",
      currencyCode: "USD",
      createDate: "2026-11-01",
      paidAmount: "0",
      amount: "100.00",
      outstanding: "100.00",
      rawJson: {},
    })
    .run();
  const payments = () =>
    t.db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.invoiceSourceId, "inv-1"))
      .all()
      .filter((p) => p.visibilityState !== 1);
  return { t, payments };
}

const intent = (business: string) => ({
  id: "pi_shared",
  object: "payment_intent",
  status: "succeeded",
  amount: 10000,
  amount_received: 10000,
  currency: "usd",
  metadata: {
    freshbos_kind: VIRTUAL_TERMINAL_KIND,
    invoice_source_id: "inv-1",
    freshbos_business: business,
  },
  payment_method: {
    id: "pm_typed",
    type: "card",
    card: { brand: "visa", last4: "4242", exp_month: 4, exp_year: 2031 },
  },
});

describe("Charge Card confirm with a Stripe account shared by two businesses", () => {
  it("won't record another business's payment on an invoice with the same id here", async () => {
    const { t, payments } = await setup();
    stubIntent(intent("b-globex"));
    const res = await t.request("POST", "/api/invoices/inv-1/charge/confirm", {
      paymentIntentId: "pi_shared",
    });
    expect(res.status).toBe(404);
    expect(payments()).toHaveLength(0);
  });

  it("records this business's own payment", async () => {
    const { t, payments } = await setup();
    stubIntent(intent("primary"));
    const res = await t.request("POST", "/api/invoices/inv-1/charge/confirm", {
      paymentIntentId: "pi_shared",
    });
    expect(res.status).toBe(200);
    expect(payments()).toHaveLength(1);
  });
});
