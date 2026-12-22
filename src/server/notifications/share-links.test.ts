/** An email gets the link of the document it is about, whatever else its text holds. */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { getOrCreatePublicToken } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { deliverNotificationEmails, listNotificationEmails } from "./notification-emails";

const WEBHOOK_SECRET = "whsec_test";
const TYPED = "[[freshbos-share-link:invoice:22]]";

let app: ReturnType<typeof createTestApp> | null = null;
afterEach(() => {
  app?.close();
  app = null;
  configureEmailBinding(null);
});

async function setup() {
  const t = createTestApp({ stripeSecretKey: "sk_test_x", stripeWebhookSecret: WEBHOOK_SECRET });
  app = t;
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  writeSettingsSection(t.db, "payments", { stripe: true });
  const sends: Array<{ to: string[]; all: string }> = [];
  configureEmailBinding({
    send: vi.fn(async (m) => {
      // Every part of the message: the subject, the text and any HTML.
      sends.push({ to: m.to, all: JSON.stringify(m) });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  });
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  for (const [sourceId, organization, email, invoice] of [
    ["1", "Acme Inc.", "ap@acme.example.com", "11"],
    ["2", "Globex", "billing@globex.example.com", "22"],
  ]) {
    t.db
      .insert(schema.clients)
      .values({ sourceId, organization, email, currencyCode: "USD", rawJson: {} })
      .run();
    t.db
      .insert(schema.invoices)
      .values({
        sourceId: invoice,
        invoiceNumber: `INV-${invoice}`,
        clientSourceId: sourceId,
        status: "sent",
        currencyCode: "USD",
        amount: "100.00",
        outstanding: "100.00",
        paidAmount: "0",
        rawJson: {},
      })
      .run();
  }
  const link = (id: string) =>
    `https://books.example.com/view/invoice/${getOrCreatePublicToken(t.sqlite, "invoice", id)}`;
  const mailTo = (to: string) => {
    const mail = sends.find((m) => m.to.includes(to));
    expect(mail, `an email to ${to}`).toBeTruthy();
    return mail!.all;
  };
  const deliver = () => deliverNotificationEmails({ db: t.db, sqlite: t.sqlite });
  /** Sent Emails keeps neither a link nor what stands in for one. */
  const expectNoLinkStored = () => {
    for (const { body } of t.db.select().from(schema.sentEmails).all()) {
      expect(body).not.toContain("/view/invoice/");
      expect(body).not.toContain("freshbos-share-link");
    }
  };
  return { t, link, mailTo, deliver, expectNoLinkStored };
}

describe("the share link in a notification email", () => {
  it("is the invoice's own in a reply, also for an email already waiting to be sent", async () => {
    const s = await setup();
    const res = await s.t.request("POST", "/api/invoices/11/comments", { body: `Hi ${TYPED}` });
    expect(res.status).toBe(200);
    // The queued text as it has been written since 0.3.0.
    const [queued] = listNotificationEmails(s.t.db);
    expect(queued).toMatchObject({ entityType: "invoice", entitySourceId: "11" });
    expect(queued.body).toContain("[[freshbos-share-link:invoice:11]]");
    await s.deliver();
    const mail = s.mailTo("ap@acme.example.com");
    expect(mail).toContain(s.link("11"));
    expect(mail).not.toContain(s.link("22"));
    s.expectNoLinkStored();
  });

  it("is left out of an email queued for a client the invoice was then moved away from", async () => {
    const s = await setup();
    const res = await s.t.request("POST", "/api/invoices/11/comments", { body: "Thanks" });
    expect(res.status).toBe(200);
    const [queued] = listNotificationEmails(s.t.db);
    expect(queued).toMatchObject({ entitySourceId: "11", clientSourceId: "1" });
    // Staff move the invoice to Globex before the email goes out (or while it waits for a retry).
    s.t.sqlite.prepare("UPDATE invoices SET client_source_id = '2' WHERE source_id = '11'").run();
    await s.deliver();
    const mail = s.mailTo("ap@acme.example.com");
    expect(mail).not.toContain("/view/invoice/");
    expect(mail).not.toContain("freshbos-share-link");
    s.expectNoLinkStored();
  });

  it("isn't added to the owner's email about a comment", async () => {
    const s = await setup();
    const token = getOrCreatePublicToken(s.t.sqlite, "invoice", "11");
    // Without the owner's session: the client, from the link.
    const res = await s.t.app.request(
      `https://books.example.com/api/public/invoices/${token}/comments`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "10.1.1.1" },
        body: JSON.stringify({ body: `Hi ${TYPED}` }),
      },
    );
    expect(res.status).toBe(200);
    await s.deliver();
    expect(s.mailTo(TEST_OWNER.email)).not.toContain("/view/invoice/");
    s.expectNoLinkStored();
  });

  it("isn't added to a project post", async () => {
    const s = await setup();
    s.t.db
      .insert(schema.projects)
      .values({
        sourceId: "5",
        title: `Website ${TYPED}`,
        clientSourceId: "1",
        clientAccess: true,
        rawJson: {},
      })
      .run();
    const res = await s.t.request("POST", "/api/projects/5/comments", { body: `See ${TYPED}` });
    expect(res.status).toBe(200);
    await s.deliver();
    expect(s.mailTo("ap@acme.example.com")).not.toContain("/view/invoice/");
    s.expectNoLinkStored();
  });

  it("is the sale's own in the receipt for a checkout link, whatever name the buyer gave", async () => {
    const s = await setup();
    s.t.db
      .insert(schema.checkoutLinks)
      .values({ sourceId: "cl1", name: "Workshop", amount: "40.00", rawJson: {} })
      .run();
    const event = {
      id: "evt_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_1",
          payment_status: "paid",
          amount_total: 4000,
          currency: "usd",
          payment_intent: "pi_1",
          customer_details: { email: "sam@example.com", name: `${TYPED} Lee` },
          metadata: {
            freshbos_kind: "checkout_link",
            freshbos_business: "primary",
            checkout_link_source_id: "cl1",
            base_amount: "40.00",
          },
        },
      },
    };
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", WEBHOOK_SECRET)
      .update(`${ts}.${JSON.stringify(event)}`)
      .digest("hex");
    const paid = await s.t.request("POST", "/api/webhooks/stripe", event, {
      "Stripe-Signature": `t=${ts},v1=${sig}`,
    });
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    await s.deliver();
    const sale = s.t.db.select().from(schema.payments).all()[0];
    const mail = s.mailTo("sam@example.com");
    expect(mail).toContain(s.link(String(sale.invoiceSourceId)));
    expect(mail).not.toContain(s.link("22"));
    s.expectNoLinkStored();
  });

  it("is the paid invoice's own in a thank-you", async () => {
    const s = await setup();
    s.t.db
      .insert(schema.payments)
      .values({
        sourceId: "7",
        invoiceSourceId: "11",
        clientSourceId: "1",
        amount: "50.00",
        currencyCode: "USD",
        date: "2027-02-03",
        rawJson: {},
      })
      .run();
    const res = await s.t.request("POST", "/api/payments/7/thank-you", {
      to: "ap@acme.example.com",
      subject: `Thank you ${TYPED}`,
      message: `Thanks! ${TYPED}\n\nView it: {{link}}`,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const mail = s.mailTo("ap@acme.example.com");
    expect(mail).toContain(s.link("11"));
    expect(mail).not.toContain(s.link("22"));
    s.expectNoLinkStored();
  });
});
