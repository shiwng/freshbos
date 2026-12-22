import { createHmac } from "node:crypto";
import { createTestDirectory } from "../directory/test-directory";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDatabase, migrateDatabase, WORKER_SCHEMA_DDL } from "../../db/client";
import {
  checkoutLinks,
  clients,
  estimates,
  files,
  invoices,
  otherIncomes,
  payments,
} from "../../db/schema";
import { createServices } from "../app-context";
import type { RuntimeEnv } from "../app-context";
import { createTypedResource, executeResourceAction } from "../repositories/resources";
import { writeSettingsSection } from "../settings-store";
import { createTeamMemberRecord } from "../services/auth-service";
import {
  createSession,
  ensureAuthTables,
  getOrCreatePublicToken,
  SESSION_COOKIE_NAME,
} from "../services/auth-store";
import { createMemoryStorage, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { executeOp } from "./execute";
import { appBaseUrl, checkoutLinkPricing, totalsFor } from "./public-shared";
import type { RequestMeta } from "./types";

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

let ipCounter = 0;

async function setup(envOverrides: Partial<RuntimeEnv> = {}) {
  const database = createDatabase(":memory:");
  database.sqlite.exec(WORKER_SCHEMA_DDL);
  migrateDatabase(database.sqlite);
  ensureAuthTables(database.sqlite);
  closers.push(() => database.sqlite.close());
  const directory = createTestDirectory();
  const services = createServices({
    directory: directory.client,
    db: database.db,
    sqlite: database.sqlite,
    storage: createMemoryStorage(),
    env: {
      runtime: "worker",
      appUrl: "https://books.example.com",
      production: true,
      allowedOrigins: [],
      stripeSecretKey: null,
      stripeWebhookSecret: null,
      stripePublishableKey: null,
      ...envOverrides,
    },
  });
  const storage = services.storage as ReturnType<typeof createMemoryStorage>;
  const deps = { services, adminToken: null };
  // Each test gets its own client IP so the in-memory rate limiter doesn't leak between tests.
  const clientIp = `10.0.0.${++ipCounter}`;
  let cookie: string | null = null;
  const meta = (method: string, path: string): RequestMeta => ({
    method,
    url: `https://books.example.com${path}`,
    cookie,
    authorization: null,
    userAgent: "vitest",
    forwardedProto: null,
    clientIp,
  });
  const run = (op: string, input: unknown, method: string, path: string) =>
    executeOp(deps, op, input, meta(method, path));
  const done = await run(
    "setup.complete",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    "POST",
    "/api/setup",
  );
  expect(done.ok).toBe(true);
  const signedIn = (done.headers.find(([k]) => k === "Set-Cookie")?.[1] ?? "").split(";")[0];
  cookie = signedIn;
  return {
    storage,
    services,
    db: database.db,
    sqlite: database.sqlite,
    run,
    signOut: () => {
      cookie = null;
    },
    /** Signs in as a new active team member with `role`. */
    signInAs: async (role: string) => {
      const member = createTeamMemberRecord(
        database.db,
        { email: `${role}@example.com`, firstName: role, role },
        { status: "Active" },
      );
      const { signed } = await services.identity.startSession(member.userSourceId, null);
      cookie = `freshbos_session=${encodeURIComponent(signed)}`;
    },
  };
}

function data<T = any>(res: { ok: boolean } & Record<string, any>): T {
  expect(res.ok, JSON.stringify(res)).toBe(true);
  return res.data as T;
}

describe("share links", () => {
  it("need a session, and build URLs from APP_URL", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1001",
        invoiceNumber: "0001",
        status: "sent",
        amount: "100.00",
        rawJson: {},
      })
      .run();
    const share = data(
      await t.run(
        "public.shareLink",
        { kind: "invoice", sourceId: "1001" },
        "GET",
        "/api/invoices/1001/share-link",
      ),
    );
    expect(share.url).toMatch(/^https:\/\/books\.example\.com\/view\/invoice\/[A-Za-z0-9_-]{32,}$/);
    expect(share.url.endsWith(share.token)).toBe(true);
    // Stable: asking again returns the same token.
    const again = data(
      await t.run(
        "public.shareLink",
        { kind: "invoice", sourceId: "1001" },
        "GET",
        "/api/invoices/1001/share-link",
      ),
    );
    expect(again.token).toBe(share.token);

    expect(
      await t.run(
        "public.shareLink",
        { kind: "estimate", sourceId: "nope" },
        "GET",
        "/api/estimates/nope/share-link",
      ),
    ).toMatchObject({
      ok: false,
      status: 404,
      error: "Estimate not found",
    });
    t.signOut();
    expect(
      await t.run(
        "public.shareLink",
        { kind: "invoice", sourceId: "1001" },
        "GET",
        "/api/invoices/1001/share-link",
      ),
    ).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it("are refused for roles without the module", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1001",
        invoiceNumber: "0001",
        status: "sent",
        amount: "100.00",
        rawJson: {},
      })
      .run();
    t.db
      .insert(checkoutLinks)
      .values({ sourceId: "cl1", name: "Deposit", amount: "25", rawJson: {} })
      .run();
    await t.signInAs("employee");
    expect(
      await t.run(
        "public.shareLink",
        { kind: "invoice", sourceId: "1001" },
        "GET",
        "/api/invoices/1001/share-link",
      ),
    ).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(
      await t.run(
        "public.shareLink",
        { kind: "checkout_link", sourceId: "cl1" },
        "GET",
        "/api/checkout-links/cl1/share-link",
      ),
    ).toMatchObject({
      ok: false,
      status: 403,
    });
    // No token was created for the refused requests.
    expect(t.sqlite.prepare("SELECT COUNT(*) AS n FROM public_tokens").get()).toEqual({ n: 0 });
  });

  it("fall back to the request origin when APP_URL is not set", async () => {
    const t = await setup({ appUrl: null });
    t.db
      .insert(checkoutLinks)
      .values({ sourceId: "cl1", name: "Deposit", amount: "25", rawJson: {} })
      .run();
    const share = data(
      await t.run(
        "public.shareLink",
        { kind: "checkout_link", sourceId: "cl1" },
        "GET",
        "/api/checkout-links/cl1/share-link",
      ),
    );
    expect(share.url).toMatch(/^https:\/\/books\.example\.com\/checkout\/[A-Za-z0-9_-]{32,}$/);
    expect(appBaseUrl("https://app.example.com/", "http://localhost:5173/api/x")).toBe(
      "https://app.example.com",
    );
    expect(appBaseUrl(null, "http://localhost:5173/api/x")).toBe("http://localhost:5173");
  });
});

describe("public invoice portal", () => {
  it("serves invoices only by unguessable token, with a minimal DTO and no fake payments", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1001",
        invoiceNumber: "0001",
        status: "sent",
        amount: "100.00",
        outstanding: "100.00",
        currencyCode: "USD",
        organization: "Client Co",
        rawJson: { secret: "internal" },
      })
      .run();
    t.signOut();
    expect(
      await t.run("public.invoice", { token: "1001" }, "GET", "/api/public/invoices/1001"),
    ).toMatchObject({ ok: false, status: 404 });
    expect(
      await t.run("public.invoice", { token: "0001" }, "GET", "/api/public/invoices/0001"),
    ).toMatchObject({ ok: false, status: 404 });

    const token = getOrCreatePublicToken(t.sqlite, "invoice", "1001");
    const pub = data(
      await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`),
    );
    expect(pub.ok).toBe(true);
    expect(pub.data.invoice.invoiceNumber).toBe("0001");
    expect(pub.data.invoice.outstanding).toBe("100.00");
    expect(JSON.stringify(pub)).not.toContain("internal");
    expect(pub.data.invoice.sourceId).toBeUndefined();
    expect(pub.data.onlinePayment.available).toBe(false);
    expect(pub.data.business.name).toBe(TEST_BUSINESS.name);

    const pay = await t.run(
      "public.invoiceCheckout",
      { token, amount: 100 },
      "POST",
      `/api/public/invoices/${token}/pay`,
    );
    expect(pay).toMatchObject({ ok: false, status: 501 });
    expect((t.sqlite.prepare("SELECT COUNT(*) AS n FROM payments").get() as { n: number }).n).toBe(
      0,
    );

    expect(pub.data.pdfUrl).toBe(`/api/public/invoices/${token}/pdf`);
    expect(pub.data.checkoutEnabled).toBe(false);
    const viewed = await t.run(
      "public.invoiceViewed",
      { token },
      "POST",
      `/api/public/invoices/${token}/viewed`,
    );
    expect(viewed).toMatchObject({ ok: true, data: { ok: true } });
    const row = t.db.select().from(invoices).all()[0];
    expect(row.displayStatus).toBe("viewed");
  });

  it("renders the invoice PDF", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1002",
        invoiceNumber: "0002",
        status: "sent",
        amount: "10.00",
        rawJson: {},
      })
      .run();
    const token = getOrCreatePublicToken(t.sqlite, "invoice", "1002");
    t.signOut();
    const pdf = data<{ bytes: Uint8Array; filename: string }>(
      await t.run("public.invoicePdf", { token }, "GET", `/api/public/invoices/${token}/pdf`),
    );
    expect(pdf.filename).toBe("Invoice-0002.pdf");
    expect(new TextDecoder().decode(pdf.bytes.slice(0, 5))).toBe("%PDF-");
  });
});

describe("public estimate portal", () => {
  it("only accepts sent estimates, with a typed signer name", async () => {
    const t = await setup();
    t.db
      .insert(estimates)
      .values({ sourceId: "e1", estimateNumber: "E1", status: "draft", amount: "50", rawJson: {} })
      .run();
    t.db
      .insert(estimates)
      .values({ sourceId: "e2", estimateNumber: "E2", status: "sent", amount: "50", rawJson: {} })
      .run();
    const draftToken = getOrCreatePublicToken(t.sqlite, "estimate", "e1");
    const sentToken = getOrCreatePublicToken(t.sqlite, "estimate", "e2");
    t.signOut();
    const accept = (token: string, body: Record<string, unknown>) =>
      t.run(
        "public.estimateAccept",
        { token, ...body },
        "POST",
        `/api/public/estimates/${token}/accept`,
      );
    expect(await accept(draftToken, { signerName: "A" })).toMatchObject({ status: 409 });
    expect(await accept(sentToken, {})).toMatchObject({ status: 400 });
    expect(await accept(sentToken, { signerName: "Pat Client" })).toMatchObject({
      status: 200,
      data: { ok: true, data: { accepted: true } },
    });
    expect(await accept(sentToken, { signerName: "Pat Client" })).toMatchObject({ status: 409 });

    const row = t.sqlite.prepare("SELECT raw_json FROM estimates WHERE source_id = 'e2'").get() as {
      raw_json: string;
    };
    expect(JSON.parse(row.raw_json).signature).toMatchObject({
      name: "Pat Client",
      userAgent: "vitest",
    });

    const pdf = data<{ bytes: Uint8Array; filename: string }>(
      await t.run(
        "public.estimatePdf",
        { token: sentToken },
        "GET",
        `/api/public/estimates/${sentToken}/pdf`,
      ),
    );
    expect(pdf.filename).toBe("Estimate-E2.pdf");
    expect(new TextDecoder().decode(pdf.bytes.slice(0, 5))).toBe("%PDF-");

    const est = data(
      await t.run(
        "public.estimate",
        { token: sentToken },
        "GET",
        `/api/public/estimates/${sentToken}`,
      ),
    );
    expect(est.data.pdfUrl).toBe(`/api/public/estimates/${sentToken}/pdf`);
    expect(est.data.estimate).toMatchObject({
      accepted: true,
      acceptable: false,
      acceptedBy: { name: "Pat Client" },
    });
  });
});

describe("public checkout links", () => {
  it("serve by share token and refuse payment without Stripe", async () => {
    const t = await setup();
    t.db
      .insert(checkoutLinks)
      .values({ sourceId: "cl1", name: "Deposit", amount: "25.00", rawJson: {} })
      .run();
    const token = getOrCreatePublicToken(t.sqlite, "checkout_link", "cl1");
    t.signOut();
    expect(
      await t.run("public.checkoutLink", { slug: "cl1" }, "GET", "/api/public/checkout-links/cl1"),
    ).toMatchObject({ status: 404 });
    const link = data(
      await t.run(
        "public.checkoutLink",
        { slug: token },
        "GET",
        `/api/public/checkout-links/${token}`,
      ),
    );
    expect(link.data).toMatchObject({
      name: "Deposit",
      amount: "25.00",
      currencyCode: "USD",
      onlinePayment: { available: false },
    });
    expect(
      await t.run(
        "public.checkoutLinkCheckout",
        { slug: token },
        "POST",
        `/api/public/checkout-links/${token}/checkout`,
      ),
    ).toMatchObject({
      status: 501,
    });
  });

  it("prices in integer minor units", async () => {
    const t = await setup();
    const link = (values: Record<string, unknown>) =>
      ({ amount: null, taxSourceId: null, currencyCode: "USD", ...values }) as any;
    expect(() => checkoutLinkPricing(t, link({}), { amount: 0 })).toThrow(/greater than 0/);
    expect(checkoutLinkPricing(t, link({ amount: "0.1", currencyCode: "usd" }), {})).toMatchObject({
      base: 0.1,
      total: 0.1,
      currency: "USD",
    });
    // More decimals than the currency keeps are refused, not rounded (#717).
    expect(() => checkoutLinkPricing(t, link({}), { amount: "1.005" })).toThrow(/2 decimal places/);
    expect(totalsFor([{ amount: "0.10" }, { amount: "0.20" }] as any, null, null)).toMatchObject({
      subtotal: "0.30",
      total: "0.30",
    });
  });
});

describe("public portal visibility and Pay now", () => {
  it("hides deleted invoices and estimates but keeps archived ones viewable", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "d1",
        invoiceNumber: "D1",
        status: "deleted",
        visibilityState: 1,
        amount: "10.00",
        rawJson: {},
      })
      .run();
    t.db
      .insert(invoices)
      .values({
        sourceId: "a1",
        invoiceNumber: "A1",
        status: "sent",
        visibilityState: 2,
        amount: "10.00",
        rawJson: {},
      })
      .run();
    t.db
      .insert(estimates)
      .values({
        sourceId: "e1",
        estimateNumber: "E1",
        status: "deleted",
        visibilityState: 1,
        amount: "10.00",
        rawJson: {},
      })
      .run();
    const deleted = getOrCreatePublicToken(t.sqlite, "invoice", "d1");
    const archived = getOrCreatePublicToken(t.sqlite, "invoice", "a1");
    const deletedEstimate = getOrCreatePublicToken(t.sqlite, "estimate", "e1");
    t.signOut();
    expect(
      await t.run("public.invoice", { token: deleted }, "GET", `/api/public/invoices/${deleted}`),
    ).toMatchObject({ status: 404 });
    expect(
      await t.run(
        "public.invoicePdf",
        { token: deleted },
        "GET",
        `/api/public/invoices/${deleted}/pdf`,
      ),
    ).toMatchObject({ status: 404 });
    expect(
      await t.run(
        "public.estimate",
        { token: deletedEstimate },
        "GET",
        `/api/public/estimates/${deletedEstimate}`,
      ),
    ).toMatchObject({ status: 404 });
    expect(
      data(
        await t.run(
          "public.invoice",
          { token: archived },
          "GET",
          `/api/public/invoices/${archived}`,
        ),
      ).data.invoice.invoiceNumber,
    ).toBe("A1");
  });

  it("offers Pay now only when Stripe is switched on and the webhook secret is set", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: null });
    t.db
      .insert(invoices)
      .values({
        sourceId: "p1",
        invoiceNumber: "P1",
        status: "sent",
        amount: "10.00",
        outstanding: "10.00",
        rawJson: {},
      })
      .run();
    const token = getOrCreatePublicToken(t.sqlite, "invoice", "p1");
    const available = async () =>
      data(await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`)).data
        .onlinePayment.available;

    writeSettingsSection(t.db, "payments", { stripe: true });
    expect(await available()).toBe(false); // no webhook secret: payments would never be recorded
    expect(
      await t.run("public.invoiceCheckout", { token }, "POST", `/api/public/invoices/${token}/pay`),
    ).toMatchObject({ status: 501 });

    writeSettingsSection(t.db, "payments", { stripeWebhookSecret: "whsec_saved" });
    expect(await available()).toBe(true);
    const settings = data(await t.run("settings.getAll", undefined, "GET", "/api/settings"));
    expect(settings.payments).toMatchObject({
      stripeConfigured: true,
      stripeWebhookSecretConfigured: true,
      stripeWebhookSecret: "",
    });

    writeSettingsSection(t.db, "payments", { stripe: false });
    expect(await available()).toBe(false); // switched off in Settings

    // An archived unpaid invoice is still owed (#217) and can be paid online (#344); deleted can't.
    writeSettingsSection(t.db, "payments", { stripe: true });
    t.sqlite.prepare("UPDATE invoices SET visibility_state = 2 WHERE source_id = 'p1'").run();
    expect(await available()).toBe(true);
    t.sqlite.prepare("UPDATE invoices SET visibility_state = 1 WHERE source_id = 'p1'").run();
    expect(
      await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`),
    ).toMatchObject({ status: 404 });
  });
});

describe("notifications", () => {
  it("only show events covered by the caller's modules", async () => {
    const t = await setup();
    const insert = t.sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES (?, 'test', ?, ?)",
    );
    insert.run(
      "invoice.paid",
      JSON.stringify({ invoiceNumber: "0007", organization: "Client Co", amount: "50" }),
      new Date().toISOString(),
    );
    insert.run("settings.emails.update", "{}", new Date().toISOString());
    const owner = await t.run("notifications.list", undefined, "GET", "/api/notifications");
    expect(JSON.stringify(owner)).toContain("Client Co");
    await t.signInAs("employee");
    const employee = await t.run("notifications.list", undefined, "GET", "/api/notifications");
    expect(employee.ok, JSON.stringify(employee)).toBe(true);
    expect(JSON.stringify(employee)).not.toContain("Client Co");
    expect(JSON.stringify(employee)).not.toContain("settings.emails.update");
  });
});

describe("deposit on the share page", () => {
  it("sends the deposit a document requests, from the editor's fields or a FreshBooks import's", async () => {
    const t = await setup();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1003",
        invoiceNumber: "0003",
        status: "sent",
        amount: "200.00",
        outstanding: "200.00",
        currencyCode: "USD",
        depositPercentage: "50",
        depositAmount: "100.00",
        rawJson: { depositPercent: 50, depositAmount: 100 },
      })
      .run();
    t.db
      .insert(invoices)
      .values({
        sourceId: "1004",
        invoiceNumber: "0004",
        status: "sent",
        amount: "200.00",
        outstanding: "200.00",
        currencyCode: "USD",
        depositAmount: "75.00",
        rawJson: { deposit_amount: { amount: "75.00", code: "USD" } },
      })
      .run();
    t.db
      .insert(estimates)
      .values({
        sourceId: "e3",
        estimateNumber: "E3",
        status: "sent",
        amount: "200",
        rawJson: { depositPercent: 25, depositAmount: 50 },
      })
      .run();
    t.signOut();
    const invoice = async (sourceId: string) => {
      const token = getOrCreatePublicToken(t.sqlite, "invoice", sourceId);
      return data(await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`))
        .data.invoice;
    };
    expect(await invoice("1003")).toMatchObject({ depositPercent: 50, depositAmount: "100.00" });
    expect(await invoice("1004")).toMatchObject({ depositPercent: null, depositAmount: "75.00" });
    const token = getOrCreatePublicToken(t.sqlite, "estimate", "e3");
    expect(
      data(await t.run("public.estimate", { token }, "GET", `/api/public/estimates/${token}`)).data
        .estimate,
    ).toMatchObject({ depositPercent: 25, depositAmount: "50.00" });
  });
});

describe("estimate address (#216)", () => {
  it("stores address line 2 and the tax ID like invoices, and the public page shows them", async () => {
    const t = await setup();
    const client = createTypedResource(t.db, "clients", {
      organization: "Acme Inc.",
      email: "jane@example.com",
      pStreet: "123 Example Street",
      pStreet2: "Suite 4B",
      pCity: "Springfield",
      vatName: "GST",
      vatNumber: "123456789RT0001",
    }) as Record<string, any>;
    const est = createTypedResource(t.db, "estimates", {
      clientSourceId: client.sourceId,
      lines: [{ name: "Work", qty: 1, unitCost: "10.00" }],
    }) as Record<string, any>;
    const stored = t.db
      .select()
      .from(estimates)
      .where(eq(estimates.sourceId, String(est.sourceId)))
      .get()!;
    expect([stored.street2, stored.vatName, stored.vatNumber]).toEqual([
      "Suite 4B",
      "GST",
      "123456789RT0001",
    ]);
    // An estimate saved before this fix has no copy: the page takes them from the client, as the
    // in-app page and the PDF do.
    t.db
      .update(estimates)
      .set({ street2: null, vatName: null, vatNumber: null })
      .where(eq(estimates.sourceId, String(est.sourceId)))
      .run();
    const token = getOrCreatePublicToken(t.sqlite, "estimate", String(est.sourceId));
    t.signOut();
    const shown = data(
      await t.run("public.estimate", { token }, "GET", `/api/public/estimates/${token}`),
    ).data.estimate;
    expect(shown).toMatchObject({
      street: "123 Example Street",
      street2: "Suite 4B",
      vatName: "GST",
      vatNumber: "123456789RT0001",
    });
  });
});

describe("Stripe webhook", () => {
  it("records payments only from signature-verified events, once", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    t.db
      .insert(invoices)
      .values({
        sourceId: "2001",
        invoiceNumber: "0002",
        status: "sent",
        amount: "80.00",
        outstanding: "80.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    t.signOut();
    const event = JSON.stringify({
      id: "evt_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          payment_status: "paid",
          amount_total: 8000,
          currency: "usd",
          payment_intent: "pi_1",
          metadata: {
            freshbos_kind: "invoice",
            freshbos_business: "primary",
            invoice_source_id: "2001",
          },
        },
      },
    });
    const hook = (signature: string | null) =>
      t.run("stripe.webhook", { rawBody: event, signature }, "POST", "/api/webhooks/stripe");
    expect(await hook("t=1,v1=00")).toMatchObject({
      ok: false,
      status: 400,
      error: "Invalid signature",
    });
    expect(await hook(null)).toMatchObject({ ok: false, status: 400 });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    expect(await hook(`t=${ts},v1=${sig}`)).toMatchObject({ ok: true, data: { ok: true } });
    expect(await hook(`t=${ts},v1=${sig}`)).toMatchObject({ ok: true, data: { duplicate: true } });
    const payments = t.sqlite
      .prepare("SELECT amount FROM payments WHERE invoice_source_id = '2001'")
      .all() as Array<{ amount: string }>;
    expect(payments).toHaveLength(1);
    expect(Number(payments[0].amount)).toBe(80);
    expect(
      (t.sqlite.prepare("SELECT COUNT(*) AS n FROM online_payment_orders").get() as { n: number })
        .n,
    ).toBe(1);
  });

  it("records a payment once when Stripe retries after a failure partway through", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    t.db
      .insert(invoices)
      .values({
        sourceId: "2002",
        invoiceNumber: "0003",
        status: "sent",
        amount: "80.00",
        outstanding: "80.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    t.signOut();
    const event = JSON.stringify({
      id: "evt_2",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 8000,
          currency: "usd",
          payment_intent: "pi_2",
          metadata: {
            freshbos_kind: "invoice",
            freshbos_business: "primary",
            invoice_source_id: "2002",
          },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    const hook = () =>
      t.run(
        "stripe.webhook",
        { rawBody: event, signature: `t=${ts},v1=${sig}` },
        "POST",
        "/api/webhooks/stripe",
      );
    // The activity log write fails after the payment is saved: Stripe gets an error and sends the event again.
    const recordEvent = t.services.recordEvent;
    t.services.recordEvent = () => {
      throw new Error("activity log unavailable");
    };
    expect(await hook()).toMatchObject({ ok: false });
    t.services.recordEvent = recordEvent;
    expect(await hook()).toMatchObject({ ok: true, data: { ok: true } });
    expect(
      t.sqlite.prepare("SELECT amount FROM payments WHERE invoice_source_id = '2002'").all(),
    ).toHaveLength(1);
    expect(
      t.sqlite.prepare("SELECT outstanding FROM invoices WHERE source_id = '2002'").get(),
    ).toEqual({ outstanding: "0.00" });
  });

  it("is 501 when no webhook secret is configured", async () => {
    const t = await setup();
    t.signOut();
    expect(
      await t.run(
        "stripe.webhook",
        { rawBody: "{}", signature: "t=1,v1=00" },
        "POST",
        "/api/webhooks/stripe",
      ),
    ).toMatchObject({ status: 501 });
  });
});

describe("public logo", () => {
  it("is 404 without a logo and serves the configured image", async () => {
    const t = await setup();
    expect(await t.run("public.logo", undefined, "GET", "/api/public/logo")).toMatchObject({
      ok: false,
      status: 404,
    });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    await t.storage.put("logos/logo.png", png, "image/png");
    t.db
      .insert(files)
      .values({
        sourceId: "f1",
        originalFilename: "logo.png",
        localPath: "logos/logo.png",
        mediaType: "image/png",
        storageStatus: "stored",
        rawJson: {},
      })
      .run();
    writeSettingsSection(t.db, "business", { logoFileSourceId: "f1" });
    const logo = data<{ bytes: Uint8Array; mediaType: string }>(
      await t.run("public.logo", undefined, "GET", "/api/public/logo"),
    );
    expect(logo.mediaType).toBe("image/png");
    expect(Array.from(logo.bytes)).toEqual(Array.from(png));
  });
});

describe("Stripe webhook for checkout links", () => {
  it("creates the client, invoice and payment, and updates the link totals", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    t.db
      .insert(checkoutLinks)
      .values({
        sourceId: "cl9",
        name: "Workshop",
        amount: "40.00",
        totalCollected: "0",
        paymentsCount: 0,
        rawJson: {},
      })
      .run();
    t.signOut();
    const event = JSON.stringify({
      id: "evt_2",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 4500,
          currency: "usd",
          payment_intent: "pi_2",
          customer_details: {
            email: "Sam@Example.com",
            name: "Sam Lee",
            address: { city: "Springfield" },
          },
          metadata: {
            freshbos_kind: "checkout_link",
            freshbos_business: "primary",
            checkout_link_source_id: "cl9",
            base_amount: "40.00",
            tip_amount: "5.00",
          },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    expect(
      await t.run(
        "stripe.webhook",
        { rawBody: event, signature: `t=${ts},v1=${sig}` },
        "POST",
        "/api/webhooks/stripe",
      ),
    ).toMatchObject({
      ok: true,
      data: { ok: true },
    });
    const link = t.db.select().from(checkoutLinks).all()[0];
    expect(link).toMatchObject({ paymentsCount: 1, totalCollected: "45.00" });
    const client = t.sqlite.prepare("SELECT email, organization FROM clients").get() as {
      email: string;
      organization: string;
    };
    expect(client).toEqual({ email: "sam@example.com", organization: "Sam Lee" });
    const payment = t.sqlite.prepare("SELECT amount, gateway FROM payments").get() as {
      amount: string;
      gateway: string;
    };
    expect(Number(payment.amount)).toBe(45);
    expect(payment.gateway).toBe("Stripe");
  });

  /** A paid checkout-link session from a payer who typed `email` (Stripe doesn't verify it). */
  async function linkSale(t: Awaited<ReturnType<typeof setup>>, n: number, email: string) {
    const event = JSON.stringify({
      id: `evt_link_${n}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id: `cs_link_${n}`,
          payment_status: "paid",
          amount_total: 4000,
          currency: "usd",
          payment_intent: `pi_link_${n}`,
          customer_details: { email, name: "Sam Lee" },
          metadata: {
            freshbos_kind: "checkout_link",
            freshbos_business: "primary",
            checkout_link_source_id: "cl-m",
            base_amount: "40.00",
          },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    const res = await t.run(
      "stripe.webhook",
      { rawBody: event, signature: `t=${ts},v1=${sig}` },
      "POST",
      "/api/webhooks/stripe",
    );
    expect(res.ok, JSON.stringify(res)).toBe(true);
    // The client of the payment this sale just recorded.
    return t.db.select().from(payments).all().at(-1)?.clientSourceId ?? null;
  }

  it("never files a sale on a client staff made by the typed email, and flags it to merge", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    t.db
      .insert(checkoutLinks)
      .values({ sourceId: "cl-m", name: "Workshop", amount: "40.00", rawJson: {} })
      .run();
    const existing = String(
      (
        createTypedResource(t.db, "clients", {
          organization: "Acme Inc.",
          email: "jane@example.com",
        }) as Record<string, unknown>
      ).sourceId,
    );
    const deleted = String(
      (
        createTypedResource(t.db, "clients", {
          organization: "Old Co.",
          email: "old@example.com",
        }) as Record<string, unknown>
      ).sourceId,
    );
    t.sqlite.prepare("UPDATE clients SET visibility_state = 1 WHERE source_id = ?").run(deleted);
    t.signOut();

    const first = await linkSale(t, 1, "Jane@Example.com");
    expect(first).toBeTruthy();
    expect(first).not.toBe(existing);
    const row = (id: string) => t.db.select().from(clients).where(eq(clients.sourceId, id)).get()!;
    expect(row(first!).rawJson).toMatchObject({
      checkout_link_client: true,
      possible_duplicates: [existing],
    });
    // Nothing landed on the client staff made.
    expect(
      t.db.select().from(payments).where(eq(payments.clientSourceId, existing)).all(),
    ).toHaveLength(0);
    expect(row(existing).rawJson).not.toHaveProperty("checkout_link_client");

    // A repeat buyer with that email goes on the client the first sale made, not a third one.
    expect(await linkSale(t, 2, "jane@example.com")).toBe(first);

    // A deleted client is never matched or flagged.
    const third = await linkSale(t, 3, "old@example.com");
    expect(third).not.toBe(deleted);
    expect(row(third!).rawJson).not.toHaveProperty("possible_duplicates");
    expect(
      t.db.select().from(payments).where(eq(payments.clientSourceId, deleted)).all(),
    ).toHaveLength(0);
  });

  it("re-flags a dismissed checkout-link client when a later sale arrives with the same email", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    t.db
      .insert(checkoutLinks)
      .values({ sourceId: "cl-m", name: "Workshop", amount: "40.00", rawJson: {} })
      .run();
    const existing = String(
      (
        createTypedResource(t.db, "clients", {
          organization: "Acme Inc.",
          email: "jane@example.com",
        }) as Record<string, unknown>
      ).sourceId,
    );
    t.signOut();

    const first = await linkSale(t, 10, "Jane@Example.com");
    expect(first).toBeTruthy();
    expect(first).not.toBe(existing);
    const row = (id: string) => t.db.select().from(clients).where(eq(clients.sourceId, id)).get()!;
    expect(row(first!).rawJson).toMatchObject({
      checkout_link_client: true,
      possible_duplicates: [existing],
    });

    // Staff dismisses the possible-duplicate notice.
    await t.signInAs("admin");
    const dismissed = await t.run(
      "clients.dismissDuplicates",
      { sourceId: first! },
      "POST",
      `/api/clients/${first}/dismiss-duplicates`,
    );
    expect(dismissed.ok, JSON.stringify(dismissed)).toBe(true);
    expect(row(first!).rawJson).not.toHaveProperty("possible_duplicates");
    expect(row(first!).rawJson).toMatchObject({ checkout_link_client: true });

    // A later checkout-link sale with the same email reuses the checkout-link client and flags it again.
    t.signOut();
    expect(await linkSale(t, 11, "jane@example.com")).toBe(first);
    expect(row(first!).rawJson).toMatchObject({
      checkout_link_client: true,
      possible_duplicates: [existing],
    });
  });
});

describe("Stripe Checkout for an invoice", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  type FakeSession = {
    status: string;
    amount_total: number;
    currency: string;
    payment_status: string;
    pi_status: string;
    metadata: Record<string, string>;
  };

  /** A stand-in for Stripe's Checkout Sessions API that remembers each session's state. */
  function fakeStripe() {
    const sessions = new Map<string, FakeSession>();
    const created: number[] = [];
    /** What paying a session does: a card pays at once; a bank debit completes the session and then clears or fails. */
    const pay = (id: string, outcome: "paid" | "processing" | "failed") =>
      Object.assign(sessions.get(id)!, {
        status: "complete",
        payment_status: outcome === "paid" ? "paid" : "unpaid",
        pi_status: {
          paid: "succeeded",
          processing: "processing",
          failed: "requires_payment_method",
        }[outcome],
      });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const { pathname: path, searchParams } = new URL(String(url));
        if ((init?.method ?? "GET") === "POST" && path === "/v1/checkout/sessions") {
          const id = `cs_${sessions.size + 1}`;
          const body = new URLSearchParams(String(init?.body));
          const amount = Number(body.get("line_items[0][price_data][unit_amount]"));
          const metadata: Record<string, string> = {};
          for (const [k, v] of body) {
            const mk = k.match(/^metadata\[(.+)\]$/);
            if (mk) metadata[mk[1]] = v;
          }
          sessions.set(id, {
            status: "open",
            amount_total: amount,
            currency: String(body.get("line_items[0][price_data][currency]")),
            payment_status: "unpaid",
            pi_status: "requires_payment_method",
            metadata,
          });
          created.push(amount);
          return Response.json({ id, url: `https://checkout.stripe.com/c/${id}` });
        }
        const m = path.match(/^\/v1\/checkout\/sessions\/(cs_\d+)(\/expire)?$/);
        const s = m ? sessions.get(m[1]) : undefined;
        if (!m || !s)
          return Response.json({ error: { message: "No such checkout session" } }, { status: 404 });
        if (m[2]) {
          if (s.status !== "open")
            return Response.json(
              { error: { message: "Only open sessions can be expired" } },
              { status: 400 },
            );
          s.status = "expired";
        }
        const { pi_status, ...session } = s;
        // Like Stripe, only an expanded payment_intent carries its status.
        const expanded = searchParams.getAll("expand[]").includes("payment_intent");
        return Response.json({
          id: m[1],
          ...session,
          payment_intent: expanded ? { id: `pi_${m[1]}`, status: pi_status } : `pi_${m[1]}`,
          url: s.status === "open" ? `https://checkout.stripe.com/c/${m[1]}` : null,
        });
      }),
    );
    return { sessions, created, pay };
  }

  function payable(
    t: Awaited<ReturnType<typeof setup>>,
    sourceId: string,
    amount: string,
    currencyCode = "USD",
  ) {
    writeSettingsSection(t.db, "payments", { stripe: true, stripeWebhookSecret: "whsec_test" });
    t.db
      .insert(invoices)
      .values({
        sourceId,
        invoiceNumber: sourceId,
        status: "sent",
        amount,
        outstanding: amount,
        currencyCode,
        rawJson: {},
      })
      .run();
    return getOrCreatePublicToken(t.sqlite, "invoice", sourceId);
  }

  it("reuses the open Checkout, so a double click or a second tab can't charge twice", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    const token = payable(t, "p2", "80.00");
    t.signOut();
    const stripe = fakeStripe();
    const pay = () =>
      t.run("public.invoiceCheckout", { token }, "POST", `/api/public/invoices/${token}/pay`);

    const [a, b] = await Promise.all([pay(), pay()]);
    expect([data(a).url, data(b).url]).toEqual([
      "https://checkout.stripe.com/c/cs_1",
      "https://checkout.stripe.com/c/cs_1",
    ]);
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_1");
    expect(stripe.created).toEqual([8000]);

    // Paid in Stripe, but the webhook never came: the payment is recorded from Stripe, once, and
    // no second Checkout is started.
    stripe.pay("cs_1", "paid");
    expect(await pay()).toMatchObject({
      ok: false,
      status: 409,
      details: { code: "already_paid" },
    });
    expect(stripe.created).toEqual([8000]);
    const recorded = t.db.select().from(payments).where(eq(payments.invoiceSourceId, "p2")).all();
    expect(recorded.map((p) => [p.amount, p.gateway])).toEqual([["80.00", "Stripe"]]);
    expect(t.db.select().from(invoices).where(eq(invoices.sourceId, "p2")).get()?.outstanding).toBe(
      "0.00",
    );
    expect(await pay()).toMatchObject({ ok: false, status: 409, details: { code: "not_payable" } });
    expect(
      t.db.select().from(payments).where(eq(payments.invoiceSourceId, "p2")).all(),
    ).toHaveLength(1);
  });

  it("sends each currency in Stripe's minor units and records it back the same way (#366)", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    // [currency, invoice total, what Stripe is sent, what is recorded]
    const cases: Array<[string, string, number, string]> = [
      ["UGX", "5.00", 500, "5.00"], // special case: zero-decimal, but written ×100
      ["ISK", "5.00", 500, "5.00"],
      ["JPY", "1500.00", 1500, "1500.00"], // zero-decimal
      ["KWD", "5.12", 5120, "5.120"], // three-decimal: stored with its 3 decimals (#460)
      ["USD", "19.99", 1999, "19.99"],
    ];
    const tokens = cases.map(([currency, total]) => payable(t, `cur-${currency}`, total, currency));
    t.signOut();
    const stripe = fakeStripe();
    for (const [i, [currency, , sent, recorded]] of cases.entries()) {
      const token = tokens[i];
      const res = await t.run(
        "public.invoiceCheckout",
        { token },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );
      expect(data(res).url).toBe(`https://checkout.stripe.com/c/cs_${i + 1}`);
      expect(stripe.sessions.get(`cs_${i + 1}`)).toMatchObject({
        amount_total: sent,
        currency: currency.toLowerCase(),
      });
      stripe.pay(`cs_${i + 1}`, "paid");
      expect(
        await t.run(
          "public.invoiceCheckout",
          { token },
          "POST",
          `/api/public/invoices/${token}/pay`,
        ),
      ).toMatchObject({ ok: false, status: 409 });
      const rows = t.db
        .select()
        .from(payments)
        .where(eq(payments.invoiceSourceId, `cur-${currency}`))
        .all();
      expect(rows.map((p) => p.amount)).toEqual([recorded]);
    }
  });

  it("records a partial payment whose webhook never came, then starts a Checkout for the rest", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    const token = payable(t, "p2b", "80.00");
    writeSettingsSection(t.db, "payment-options", { allowPartial: true });
    t.signOut();
    const stripe = fakeStripe();
    const pay = (amount?: number) =>
      t.run(
        "public.invoiceCheckout",
        { token, amount },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );
    expect(data(await pay(30)).url).toBe("https://checkout.stripe.com/c/cs_1");
    stripe.pay("cs_1", "paid");
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.created).toEqual([3000, 5000]);
    const recorded = t.db.select().from(payments).where(eq(payments.invoiceSourceId, "p2b")).all();
    expect(recorded.map((p) => p.amount)).toEqual(["30.00"]);
  });

  it("holds the invoice only while a bank debit clears, and lets it be paid again once it fails", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    const token = payable(t, "p2c", "80.00");
    t.signOut();
    const stripe = fakeStripe();
    const pay = () =>
      t.run("public.invoiceCheckout", { token }, "POST", `/api/public/invoices/${token}/pay`);
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_1");
    stripe.pay("cs_1", "processing");
    expect(await pay()).toMatchObject({
      ok: false,
      status: 409,
      details: { code: "payment_in_progress" },
    });
    stripe.pay("cs_1", "failed");
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_2");
  });

  it("closes an open Checkout for another amount before starting one, and starts fresh once a payment is recorded", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    const token = payable(t, "p3", "80.00");
    writeSettingsSection(t.db, "payment-options", { allowPartial: true });
    t.signOut();
    const stripe = fakeStripe();
    const pay = (amount?: number) =>
      t.run(
        "public.invoiceCheckout",
        { token, amount },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );

    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_1");
    // A partial payment of 30.00: the 80.00 Checkout is expired so it can't also be paid.
    expect(data(await pay(30)).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.sessions.get("cs_1")!.status).toBe("expired");

    // Back from Stripe before the webhook: the page says "being processed" (QA round 3: it said so
    // after the payment was recorded too).
    const view = async () =>
      data(await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`)).data;
    expect((await view()).checkoutPending).toBe(true);

    // cs_2 is paid and recorded; the remaining 50.00 gets a new Checkout.
    stripe.pay("cs_2", "paid");
    const event = JSON.stringify({
      id: "evt_p3",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 3000,
          currency: "usd",
          payment_intent: "pi_p3",
          metadata: {
            freshbos_kind: "invoice",
            freshbos_business: "primary",
            invoice_source_id: "p3",
          },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    expect(
      await t.run(
        "stripe.webhook",
        { rawBody: event, signature: `t=${ts},v1=${sig}` },
        "POST",
        "/api/webhooks/stripe",
      ),
    ).toMatchObject({ ok: true });
    expect((await view()).checkoutPending).toBe(false);
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_3");
    expect(stripe.created).toEqual([8000, 3000, 5000]);
  });

  it("Payment Options: partial payments and tips only when turned on; a tip is Other Income, not invoice payment", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    const token = payable(t, "p9", "80.00");
    t.signOut();
    const stripe = fakeStripe();
    const portal = async () =>
      data(await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`)).data;
    const pay = (body: Record<string, unknown>) =>
      t.run(
        "public.invoiceCheckout",
        { token, ...body },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );

    // Off (the default): the portal offers neither, a partial amount is refused, and a tip is ignored.
    expect((await portal()).paymentOptions).toMatchObject({
      allowPartialPayments: false,
      allowTips: false,
    });
    expect(await pay({ amount: 30, tipAmount: 5 })).toMatchObject({ ok: false, status: 400 });
    expect(data(await pay({ tipAmount: 5 })).url).toContain("cs_1");
    expect(stripe.created).toEqual([8000]);

    writeSettingsSection(t.db, "payment-options", { allowPartial: true, allowTips: true });
    expect((await portal()).paymentOptions).toMatchObject({
      allowPartialPayments: true,
      allowTips: true,
    });
    expect(await pay({ amount: 90 })).toMatchObject({ ok: false, status: 400 });
    expect(await pay({ tipAmount: -1 })).toMatchObject({ ok: false, status: 400 });
    // Too large a tip says the most a client can add, not "0 or more" (#701).
    expect(await pay({ tipAmount: "99999999" })).toMatchObject({
      ok: false,
      status: 400,
      error: "Enter a tip up to 1,000,000.",
      details: { code: "tip_too_large", max: "1000000" },
    });
    // 30.00 of the invoice plus a 5.00 tip.
    expect(data(await pay({ amount: "30.00", tipAmount: "5.00" })).url).toContain("cs_2");
    expect(stripe.created).toEqual([8000, 3500]);

    const event = JSON.stringify({
      id: "evt_p9",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_2",
          payment_status: "paid",
          amount_total: 3500,
          currency: "usd",
          payment_intent: "pi_p9",
          metadata: {
            freshbos_kind: "invoice",
            freshbos_business: "primary",
            invoice_source_id: "p9",
            tip_amount: "5.00",
          },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    expect(
      await t.run(
        "stripe.webhook",
        { rawBody: event, signature: `t=${ts},v1=${sig}` },
        "POST",
        "/api/webhooks/stripe",
      ),
    ).toMatchObject({ ok: true });
    const paid = t.sqlite
      .prepare("SELECT amount FROM payments WHERE invoice_source_id = 'p9'")
      .all() as Array<{ amount: string }>;
    expect(paid.map((p) => Number(p.amount))).toEqual([30]);
    const inv = t.db.select().from(invoices).where(eq(invoices.sourceId, "p9")).get()!;
    expect(Number(inv.outstanding)).toBe(50);
    const tips = t.sqlite
      .prepare("SELECT category_name, amount, currency_code FROM other_incomes")
      .all() as Array<{ category_name: string; amount: string; currency_code: string }>;
    expect(tips).toEqual([{ category_name: "Tips", amount: "5.00", currency_code: "USD" }]);
  });

  it("waits while a bank debit clears, and lets the client pay again when it fails", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    const token = payable(t, "p4", "80.00");
    t.signOut();
    const stripe = fakeStripe();
    const pay = () =>
      t.run("public.invoiceCheckout", { token }, "POST", `/api/public/invoices/${token}/pay`);

    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_1");
    stripe.pay("cs_1", "processing");
    expect(await pay()).toMatchObject({ ok: false, status: 409 });
    stripe.pay("cs_1", "failed");
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.created).toEqual([8000, 8000]);
  });

  it("doesn't reuse an open Checkout after the invoice's currency changed", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    const token = payable(t, "p5", "100.00");
    t.signOut();
    const stripe = fakeStripe();
    const pay = () =>
      t.run("public.invoiceCheckout", { token }, "POST", `/api/public/invoices/${token}/pay`);

    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_1");
    t.db.update(invoices).set({ currencyCode: "CAD" }).where(eq(invoices.sourceId, "p5")).run();
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.sessions.get("cs_1")!.status).toBe("expired");
    expect(stripe.sessions.get("cs_2")!.currency).toBe("cad");
  });

  it("doesn't reuse an open Checkout whose tip split differs, even when the total matches", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    const token = payable(t, "p-tip", "100.00");
    writeSettingsSection(t.db, "payment-options", { allowPartial: true, allowTips: true });
    t.signOut();
    const stripe = fakeStripe();
    const pay = (body: Record<string, string> = {}) =>
      t.run(
        "public.invoiceCheckout",
        { token, ...body },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );

    // 90.00 on the invoice plus a 10.00 tip, then back to pay the full 100.00 with no tip.
    expect(data(await pay({ amount: "90.00", tipAmount: "10.00" })).url).toBe(
      "https://checkout.stripe.com/c/cs_1",
    );
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.sessions.get("cs_1")!.status).toBe("expired");
    expect(stripe.sessions.get("cs_2")!.metadata.tip_amount).toBeUndefined();
    // The same split again sends the client back to the same Checkout.
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.created).toEqual([10000, 10000]);

    await webhookPaid(t, "cs_2", "p-tip", 10000);
    expect(
      t.db.select().from(invoices).where(eq(invoices.sourceId, "p-tip")).get()?.outstanding,
    ).toBe("0.00");
    expect(t.db.select().from(otherIncomes).all()).toHaveLength(0);
  });

  /** Records a Checkout payment of `amountMinor` on `invoiceSourceId` through the signed webhook. */
  async function webhookPaid(
    t: Awaited<ReturnType<typeof setup>>,
    sessionId: string,
    invoiceSourceId: string,
    amountMinor: number,
  ) {
    const event = JSON.stringify({
      id: `evt_${sessionId}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          payment_status: "paid",
          amount_total: amountMinor,
          currency: "usd",
          payment_intent: `pi_${sessionId}`,
          metadata: {
            freshbos_kind: "invoice",
            freshbos_business: "primary",
            invoice_source_id: invoiceSourceId,
          },
        },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${ts}.${event}`).digest("hex");
    expect(
      await t.run(
        "stripe.webhook",
        { rawBody: event, signature: `t=${ts},v1=${sig}` },
        "POST",
        "/api/webhooks/stripe",
      ),
    ).toMatchObject({ ok: true });
  }

  it("charges a partial amount only when partial payments are on, between the minimum and the balance", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    const token = payable(t, "pp1", "80.00");
    t.signOut();
    const stripe = fakeStripe();
    const pay = (amount?: number | string) =>
      t.run(
        "public.invoiceCheckout",
        { token, amount },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );
    const options = async () =>
      data(await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`)).data
        .paymentOptions;

    // Off by default: only the whole balance.
    expect(await options()).toMatchObject({ allowPartialPayments: false, outstanding: "80.00" });
    expect(await pay(30)).toMatchObject({ ok: false, status: 400 });
    expect(data(await pay("80.00")).url).toBe("https://checkout.stripe.com/c/cs_1");

    writeSettingsSection(t.db, "payment-options", { allowPartial: true });
    expect(await options()).toMatchObject({ allowPartialPayments: true, minimum: "0.50" });
    for (const bad of [0, 0.49, 80.01, -5, "abc"]) {
      expect(await pay(bad)).toMatchObject({ ok: false, status: 400 });
    }
    expect(data(await pay(30)).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.created).toEqual([8000, 3000]);

    // Recorded as a partial payment: the invoice is partly paid and 50.00 remains.
    stripe.pay("cs_2", "paid");
    await webhookPaid(t, "cs_2", "pp1", 3000);
    const inv = t.db.select().from(invoices).where(eq(invoices.sourceId, "pp1")).get()!;
    expect([inv.paidAmount, inv.outstanding, inv.paymentStatus]).toEqual([
      "30.00",
      "50.00",
      "partial",
    ]);
    expect(await pay(50.01)).toMatchObject({ ok: false, status: 400 });
  });

  it("lets an invoice's own setting override the Payment Options default", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x" });
    const onToken = payable(t, "pp2", "80.00");
    const offToken = payable(t, "pp3", "80.00");
    t.db
      .update(invoices)
      .set({ rawJson: { allowPartialPayments: true } })
      .where(eq(invoices.sourceId, "pp2"))
      .run();
    t.db
      .update(invoices)
      .set({ rawJson: { allowPartialPayments: false } })
      .where(eq(invoices.sourceId, "pp3"))
      .run();
    t.signOut();
    fakeStripe();
    const pay = (token: string, amount: number) =>
      t.run(
        "public.invoiceCheckout",
        { token, amount },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );
    expect(data(await pay(onToken, 10)).url).toBeTruthy();
    writeSettingsSection(t.db, "payment-options", { allowPartial: true });
    expect(await pay(offToken, 10)).toMatchObject({ ok: false, status: 400 });
  });

  it("lets the client pay just the deposit, then the rest of the balance", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    const token = payable(t, "pd1", "80.00");
    t.db
      .update(invoices)
      .set({ depositPercentage: "25", depositAmount: "20.00", rawJson: { depositPercent: 25 } })
      .where(eq(invoices.sourceId, "pd1"))
      .run();
    t.signOut();
    const stripe = fakeStripe();
    const pay = (amount?: number) =>
      t.run(
        "public.invoiceCheckout",
        { token, amount },
        "POST",
        `/api/public/invoices/${token}/pay`,
      );
    const options = async () =>
      data(await t.run("public.invoice", { token }, "GET", `/api/public/invoices/${token}`)).data
        .paymentOptions;

    expect(await options()).toMatchObject({
      allowPartialPayments: false,
      deposit: { amount: "20.00", due: "20.00", status: "due" },
    });
    // Partial payments are off, but the deposit can be paid on its own; other amounts can't.
    expect(await pay(10)).toMatchObject({ ok: false, status: 400 });
    expect(data(await pay(20)).url).toBe("https://checkout.stripe.com/c/cs_1");
    stripe.pay("cs_1", "paid");
    await webhookPaid(t, "cs_1", "pd1", 2000);

    expect(await options()).toMatchObject({
      outstanding: "60.00",
      deposit: { amount: "20.00", due: "0.00", status: "paid" },
    });
    // The deposit is paid: the rest is due as usual, in full.
    expect(await pay(20)).toMatchObject({ ok: false, status: 400 });
    expect(data(await pay()).url).toBe("https://checkout.stripe.com/c/cs_2");
    expect(stripe.created).toEqual([2000, 6000]);
  });

  it("charges the deposit the estimate's page shows, with a fixed discount", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    writeSettingsSection(t.db, "payments", { stripe: true, stripeWebhookSecret: "whsec_test" });
    // 5 × 100 − 50 = 450, + 8.5% tax = 488.25; a 20% deposit is 97.65.
    const est = createTypedResource(t.db, "estimates", {
      currencyCode: "USD",
      discountTotal: 50,
      depositPercent: 20,
      lines: [{ name: "Widget", qty: 5, unitCost: "100.00", taxName1: "Tax", taxPercent1: 8.5 }],
    }) as Record<string, any>;
    expect(est.amount).toBe("488.25");
    await executeResourceAction(t.db, "estimates", String(est.sourceId), "mark_sent");
    await executeResourceAction(t.db, "estimates", String(est.sourceId), "accept");
    const token = getOrCreatePublicToken(t.sqlite, "estimate", String(est.sourceId));
    t.signOut();
    const stripe = fakeStripe();
    const shown = data(
      await t.run("public.estimate", { token }, "GET", `/api/public/estimates/${token}`),
    ).data.deposit;
    expect(shown).toMatchObject({ amount: "97.65", due: "97.65", payable: true });
    expect(
      data(
        await t.run(
          "public.estimateCheckout",
          { token, pay: "deposit" },
          "POST",
          `/api/public/estimates/${token}/checkout`,
        ),
      ).url,
    ).toBeTruthy();
    expect(stripe.created).toEqual([9765]);
    const inv = t.db
      .select()
      .from(invoices)
      .where(eq(invoices.estimateSourceId, String(est.sourceId)))
      .get()!;
    expect([inv.amount, inv.discountTotal, inv.depositAmount]).toEqual([
      "488.25",
      "-50.00",
      "97.65",
    ]);
  });

  it("doesn't make the estimate's invoice again after staff deleted it", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    writeSettingsSection(t.db, "payments", { stripe: true, stripeWebhookSecret: "whsec_test" });
    const est = createTypedResource(t.db, "estimates", {
      currencyCode: "USD",
      depositAmount: 30,
      lines: [{ name: "Design", qty: 1, unitCost: "100.00" }],
    }) as Record<string, any>;
    const estId = String(est.sourceId);
    await executeResourceAction(t.db, "estimates", estId, "mark_sent");
    await executeResourceAction(t.db, "estimates", estId, "accept");
    const token = getOrCreatePublicToken(t.sqlite, "estimate", estId);
    t.signOut();
    const stripe = fakeStripe();
    const payDeposit = () =>
      t.run(
        "public.estimateCheckout",
        { token, pay: "deposit" },
        "POST",
        `/api/public/estimates/${token}/checkout`,
      );
    const fromEstimate = () =>
      t.db.select().from(invoices).where(eq(invoices.estimateSourceId, estId)).all();

    expect(data(await payDeposit()).url).toBe("https://checkout.stripe.com/c/cs_1");
    expect(fromEstimate()).toHaveLength(1);
    // Staff delete the invoice the estimate became.
    t.sqlite
      .prepare("UPDATE invoices SET visibility_state = 1 WHERE estimate_source_id = ?")
      .run(estId);

    expect(await payDeposit()).toMatchObject({
      ok: false,
      status: 409,
      details: { code: "contact_business" },
    });
    expect(fromEstimate()).toHaveLength(1);
    expect(stripe.created).toEqual([3000]);
    expect(
      data(await t.run("public.estimate", { token }, "GET", `/api/public/estimates/${token}`)).data
        .deposit,
    ).toMatchObject({ payable: false, contactToPay: true, invoiceUrl: null });
  });

  it("gives the estimate's client no link to its invoice once staff move it to another client", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    writeSettingsSection(t.db, "payments", { stripe: true, stripeWebhookSecret: "whsec_test" });
    t.db
      .insert(clients)
      .values([
        { sourceId: "c-acme", organization: "Acme Inc.", currencyCode: "USD", rawJson: {} },
        { sourceId: "c-globex", organization: "Globex", currencyCode: "USD", rawJson: {} },
      ])
      .run();
    const est = createTypedResource(t.db, "estimates", {
      clientSourceId: "c-acme",
      currencyCode: "USD",
      depositAmount: 30,
      lines: [{ name: "Design", qty: 1, unitCost: "100.00" }],
    }) as Record<string, any>;
    const estId = String(est.sourceId);
    await executeResourceAction(t.db, "estimates", estId, "mark_sent");
    await executeResourceAction(t.db, "estimates", estId, "accept");
    const token = getOrCreatePublicToken(t.sqlite, "estimate", estId);
    t.signOut();
    const stripe = fakeStripe();
    const payDeposit = () =>
      t.run(
        "public.estimateCheckout",
        { token, pay: "deposit" },
        "POST",
        `/api/public/estimates/${token}/checkout`,
      );
    const deposit = async () =>
      data(await t.run("public.estimate", { token }, "GET", `/api/public/estimates/${token}`)).data
        .deposit;
    const fromEstimate = () =>
      t.db.select().from(invoices).where(eq(invoices.estimateSourceId, estId)).all();

    expect(data(await payDeposit()).invoiceUrl).toContain("/view/invoice/");
    expect((await deposit()).invoiceUrl).toContain("/view/invoice/");
    // Staff find the invoice belongs to another client and move it.
    t.sqlite
      .prepare("UPDATE invoices SET client_source_id = 'c-globex' WHERE estimate_source_id = ?")
      .run(estId);

    expect(await deposit()).toMatchObject({ payable: false, contactToPay: true, invoiceUrl: null });
    const again = await payDeposit();
    expect(again).toMatchObject({ ok: false, status: 409, details: { code: "contact_business" } });
    expect(JSON.stringify(again)).not.toContain("/view/invoice/");
    expect(fromEstimate()).toHaveLength(1);
    expect(stripe.created).toEqual([3000]);
  });

  it("pays an accepted estimate's deposit on the invoice it becomes", async () => {
    const t = await setup({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: "whsec_test" });
    writeSettingsSection(t.db, "payments", { stripe: true, stripeWebhookSecret: "whsec_test" });
    const est = createTypedResource(t.db, "estimates", {
      currencyCode: "USD",
      depositAmount: 30,
      lines: [{ name: "Design", qty: 1, unitCost: "100.00" }],
    }) as Record<string, any>;
    await executeResourceAction(t.db, "estimates", String(est.sourceId), "mark_sent");
    const token = getOrCreatePublicToken(t.sqlite, "estimate", String(est.sourceId));
    t.signOut();
    const stripe = fakeStripe();
    const payDeposit = (pay?: "deposit" | "full") =>
      t.run(
        "public.estimateCheckout",
        { token, pay },
        "POST",
        `/api/public/estimates/${token}/checkout`,
      );
    const deposit = async () =>
      data(await t.run("public.estimate", { token }, "GET", `/api/public/estimates/${token}`)).data
        .deposit;

    expect(await deposit()).toMatchObject({
      amount: "30.00",
      due: "30.00",
      status: "due",
      payable: false,
    });
    // Accept first.
    expect(await payDeposit()).toMatchObject({ ok: false, status: 409 });
    expect(
      await t.run(
        "public.estimateAccept",
        { token, signerName: "Pat Client" },
        "POST",
        `/api/public/estimates/${token}/accept`,
      ),
    ).toMatchObject({ ok: true });
    expect(await deposit()).toMatchObject({ payable: true, invoiceUrl: null });

    const first = data(await payDeposit());
    expect(first.url).toBe("https://checkout.stripe.com/c/cs_1");
    // A second click reuses the invoice and its open Checkout.
    expect(data(await payDeposit()).url).toBe("https://checkout.stripe.com/c/cs_1");
    expect(stripe.created).toEqual([3000]);

    const inv = t.db
      .select()
      .from(invoices)
      .where(eq(invoices.estimateSourceId, String(est.sourceId)))
      .all();
    expect(inv).toHaveLength(1);
    expect([inv[0].amount, inv[0].displayStatus, inv[0].depositAmount]).toEqual([
      "100.00",
      "sent",
      "30.00",
    ]);
    expect(first.invoiceUrl).toContain("/view/invoice/");

    stripe.pay("cs_1", "paid");
    await webhookPaid(t, "cs_1", inv[0].sourceId, 3000);
    expect(await deposit()).toMatchObject({ due: "0.00", status: "paid", payable: false });
    const after = t.db.select().from(invoices).where(eq(invoices.sourceId, inv[0].sourceId)).get()!;
    expect([after.paidAmount, after.outstanding]).toEqual(["30.00", "70.00"]);
  });
});
