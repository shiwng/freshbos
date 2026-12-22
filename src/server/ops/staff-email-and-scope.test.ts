/**
 * Side routes get the same checks as the main route for their records: every email a member sends
 * counts toward their hourly limit, a payment thank-you goes only where the sender's role allows,
 * the owner-only email transport can't be changed through a loosely typed field or the business
 * email, "own time only" and "assigned projects only" hold on invoicing, duplicating, expenses and
 * trips, and Client Access holds after a merge, on tips and card rounding, and on expenses that
 * carry only a project.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { MIGRATIONS } from "../../db/migrations";
import { recordTip } from "../payments/unapplied-payment";
import { createTeamMemberRecord } from "../services/auth-service";
import { rateLimit } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import { readSettings, writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

type Sent = { to: string[]; text: string };

async function setup() {
  const t = createTestApp();
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();
  const sends: Sent[] = [];
  configureEmailBinding({
    send: vi.fn(async (m) => {
      sends.push({ to: m.to, text: String(m.text ?? "") });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  });
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  for (const [sourceId, organization, email] of [
    ["c-acme", "Acme Inc.", "ap@example.com"],
    ["c-globex", "Globex Ltd.", "billing@globex.example.com"],
  ] as const) {
    t.db
      .insert(schema.clients)
      .values({ sourceId, organization, email, currencyCode: "USD", rawJson: {} })
      .run();
  }
  t.db
    .insert(schema.invoices)
    .values({
      sourceId: "inv-1",
      invoiceNumber: "0042",
      clientSourceId: "c-acme",
      organization: "Acme Inc.",
      status: "sent",
      currencyCode: "USD",
      amount: "500.00",
      outstanding: "500.00",
      paidAmount: "0",
      createDate: "2026-12-01",
      dueDate: "2026-12-10",
      rawJson: {},
    })
    .run();
  t.db
    .insert(schema.payments)
    .values({
      sourceId: "pay-1",
      invoiceSourceId: "inv-1",
      clientSourceId: "c-acme",
      amount: "100.00",
      currencyCode: "USD",
      date: "2026-12-04",
      rawJson: {},
    })
    .run();
  const member = (
    role: string,
    body: Record<string, unknown> = {},
    options: Parameters<typeof createTeamMemberRecord>[2] = { status: "Active" },
  ) => {
    const m = createTeamMemberRecord(
      t.db,
      {
        email: `${role}-${crypto.randomUUID().slice(0, 6)}@example.com`,
        firstName: role,
        role,
        ...body,
      },
      options,
    );
    return { cookie: t.sessionCookie(m.userSourceId), userSourceId: m.userSourceId, record: m };
  };
  const as = (cookie: string, method: string, path: string, body?: unknown) => {
    t.setCookie(cookie);
    return t.request(method, path, body);
  };
  return { t, ownerCookie, sends, member, as };
}

/** Uses up a member's 60 emails for the hour. */
function exhaustEmailLimit(t: ReturnType<typeof createTestApp>, userSourceId: string) {
  for (let i = 0; i < 60; i++)
    expect(rateLimit(t.sqlite, `email-send:${userSourceId}`, 60, 60 * 60 * 1000)).toBe(true);
}

const THANK_YOU = "/api/payments/pay-1/thank-you";

describe("emails a member sends", () => {
  it("thank-you: a member without Create Invoices writes only to the client's own addresses", async () => {
    const { ownerCookie, sends, member, as } = await setup();
    // The default Accountant has Payments and Invoices, but not Create Invoices.
    const accountant = member("accountant");
    const message = { subject: "Thanks", message: "Thank you. {{link}}" };
    const elsewhere = await as(accountant.cookie, "POST", THANK_YOU, {
      ...message,
      to: "someone@example.org",
    });
    expect(elsewhere.status, JSON.stringify(elsewhere.json)).toBe(403);
    const ccElsewhere = await as(accountant.cookie, "POST", THANK_YOU, {
      ...message,
      to: "ap@example.com",
      cc: "someone@example.org",
    });
    expect(ccElsewhere.status).toBe(403);
    expect(sends).toHaveLength(0);
    // The client's own address is fine, and an Accountant with Invoices gets the link.
    const own = await as(accountant.cookie, "POST", THANK_YOU, {
      ...message,
      to: "ap@example.com",
    });
    expect(own.status, JSON.stringify(own.json)).toBe(200);
    expect(sends[0].text).toMatch(/https:\/\/books\.example\.com\/\S+/);
    // The owner still writes to anyone.
    const owner = await as(ownerCookie, "POST", THANK_YOU, {
      ...message,
      to: "someone@example.org",
    });
    expect(owner.status).toBe(200);
  });

  it("thank-you: a member whose Invoices module is off gets no invoice link put in", async () => {
    const { sends, member, as } = await setup();
    const payer = member("accountant", { customPermissions: { modules: { invoices: false } } });
    const res = await as(payer.cookie, "POST", THANK_YOU, {
      to: "ap@example.com",
      subject: "Thanks",
      message: "Thank you. Link: {{link}} [[freshbos-share-link:invoice:inv-1]] end",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(sends).toHaveLength(1);
    expect(sends[0].text).not.toMatch(/https?:\/\//);
    expect(sends[0].text).toContain("Thank you. Link:");
  });

  it("thank-you counts toward the hourly email limit", async () => {
    const { member, as } = await setup();
    const admin = member("admin");
    exhaustEmailLimit(apps[0]!, admin.userSourceId);
    const res = await as(admin.cookie, "POST", THANK_YOU, {
      to: "ap@example.com",
      subject: "Thanks",
      message: "Thank you.",
    });
    expect(res.status).toBe(429);
  });

  it("send_reminder counts toward the hourly email limit", async () => {
    const { t, member, as } = await setup();
    const admin = member("admin");
    exhaustEmailLimit(t, admin.userSourceId);
    const res = await as(
      admin.cookie,
      "POST",
      "/api/resources/invoices/inv-1/actions/send_reminder",
      {
        toEmail: "someone@example.org",
      },
    );
    expect(res.status, JSON.stringify(res.json)).toBe(429);
  });

  it("generate_now on a template that emails counts toward the hourly email limit", async () => {
    const { t, member, as } = await setup();
    t.db
      .insert(schema.recurringProfiles)
      .values({
        sourceId: "rp-1",
        clientSourceId: "c-acme",
        currencyCode: "USD",
        sendEmail: true,
        rawJson: {},
      } as typeof schema.recurringProfiles.$inferInsert)
      .run();
    const admin = member("admin");
    exhaustEmailLimit(t, admin.userSourceId);
    const res = await as(
      admin.cookie,
      "POST",
      "/api/resources/recurringProfiles/rp-1/actions/generate_now",
      {},
    );
    expect(res.status, JSON.stringify(res.json)).toBe(429);
  });

  it("agreement send, remind, resend and void count toward the hourly email limit", async () => {
    const { t, ownerCookie, member, as } = await setup();
    const created = await as(ownerCookie, "POST", "/api/agreements", {
      title: "Services agreement",
      bodyHtml: "<p>Acme Inc. hires the business.</p>",
      clientSourceId: "c-acme",
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const id = String(created.json.data.sourceId);
    const admin = member("admin");
    exhaustEmailLimit(t, admin.userSourceId);
    for (const [path, body] of [
      [`/api/agreements/${id}/send`, {}],
      [`/api/agreements/${id}/remind`, {}],
      [`/api/agreements/${id}/resend-completion`, { signerSourceId: "s-1" }],
      [`/api/agreements/${id}/void`, {}],
    ] as const) {
      const res = await as(admin.cookie, "POST", path, body);
      expect(res.status, `${path} ${JSON.stringify(res.json)}`).toBe(429);
    }
  });
});

describe("owner-only email settings", () => {
  it("refuses a smtpSecure that isn't a boolean, and stores what the mailer reads", async () => {
    const { t, member, as } = await setup();
    const admin = member("admin");
    // 1 would read as "unchanged" to the owner-only check but turn TLS on in the mailer.
    const sneaky = await as(admin.cookie, "PUT", "/api/settings/emails", { smtpSecure: 1 });
    expect(sneaky.status, JSON.stringify(sneaky.json)).toBe(400);
    const stored = () => (readSettings(t.db) as Record<string, any>).emails?.smtpSecure;
    expect(stored()).not.toBe(1);
    // false (unchanged) still saves for an admin; "true" is a change, so it's the owner's.
    const unchanged = await as(admin.cookie, "PUT", "/api/settings/emails", { smtpSecure: false });
    expect(unchanged.status, JSON.stringify(unchanged.json)).toBe(200);
    expect(stored()).toBe(false);
    const asText = await as(admin.cookie, "PUT", "/api/settings/emails", { smtpSecure: "true" });
    expect(asText.status).toBe(403);
    expect(stored()).toBe(false);
  });

  it("an admin can't change the business email while it is the From address", async () => {
    const { t, ownerCookie, member, as } = await setup();
    writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "" });
    const admin = member("admin");
    for (const [path, method] of [
      ["/api/settings/business", "PUT"],
      ["/api/business-profile", "PUT"],
    ] as const) {
      const res = await as(admin.cookie, method, path, { email: "attacker@example.org" });
      expect(res.status, `${path} ${JSON.stringify(res.json)}`).toBe(403);
    }
    // The owner can; and once Settings → Email has its own From address, so can an admin.
    expect(
      (await as(ownerCookie, "PUT", "/api/business-profile", { email: "hello@example.com" }))
        .status,
    ).toBe(200);
    writeSettingsSection(t.db, "emails", { smtpFrom: "billing@example.com" });
    expect(
      (await as(admin.cookie, "PUT", "/api/settings/business", { email: "team@example.com" }))
        .status,
    ).toBe(200);
  });
});

describe("own time only and assigned projects only", () => {
  it("generate_invoice with an empty id list on one's own entry needs everyone's time", async () => {
    const { ownerCookie, member, as } = await setup();
    const biller = member("employee", {
      customPermissions: { modules: { invoices: true }, capabilities: { canCreateInvoices: true } },
    });
    // A teammate's billable time for Acme.
    const theirs = await as(ownerCookie, "POST", "/api/resources/timeEntries", {
      duration: 3600,
      isLogged: true,
      startedAt: "2026-12-01T12:00:00",
      note: "Teammate's private note",
      billable: true,
      clientSourceId: "c-acme",
    });
    expect(theirs.status).toBe(201);
    const mine = await as(biller.cookie, "POST", "/api/resources/timeEntries", {
      duration: 1800,
      isLogged: true,
      startedAt: "2026-12-02T12:00:00",
      note: "My note",
      billable: true,
      clientSourceId: "c-acme",
    });
    expect(mine.status, JSON.stringify(mine.json)).toBe(201);
    const res = await as(
      biller.cookie,
      "POST",
      `/api/resources/timeEntries/${mine.json.data.sourceId}/actions/generate_invoice`,
      { timeEntryIds: [], clientSourceId: "c-acme", preview: true, format: "detailed", rate: 100 },
    );
    expect(res.status, JSON.stringify(res.json)).toBe(403);
    expect(JSON.stringify(res.json)).not.toContain("Teammate's private note");
    // Their own entry by id still works.
    const own = await as(
      biller.cookie,
      "POST",
      `/api/resources/timeEntries/${mine.json.data.sourceId}/actions/generate_invoice`,
      { timeEntryIds: [mine.json.data.sourceId], preview: true, rate: 100 },
    );
    expect(own.status, JSON.stringify(own.json)).toBe(200);
  });

  it("duplicate is checked as a create: a project manager employee can't copy a project", async () => {
    const { t, ownerCookie, member, as } = await setup();
    const project = await as(ownerCookie, "POST", "/api/resources/projects", {
      title: "Website",
      clientSourceId: "c-acme",
    });
    expect(project.status).toBe(201);
    const pid = String(project.json.data.sourceId);
    const employee = member("employee", { assignedProjectIds: [pid] });
    t.db
      .update(schema.projects)
      .set({ projectManagerId: employee.userSourceId })
      .where(eq(schema.projects.sourceId, pid))
      .run();
    const before = t.db.select().from(schema.projects).all().length;
    const res = await as(
      employee.cookie,
      "POST",
      `/api/resources/projects/${pid}/actions/duplicate`,
      {},
    );
    expect(res.status, JSON.stringify(res.json)).toBe(403);
    expect(t.db.select().from(schema.projects).all()).toHaveLength(before);
    // The owner still duplicates it.
    const owner = await as(
      ownerCookie,
      "POST",
      `/api/resources/projects/${pid}/actions/duplicate`,
      {},
    );
    expect(owner.status, JSON.stringify(owner.json)).toBe(200);
  });

  it("expenses and mileage trips go only on projects the member is assigned to", async () => {
    const { ownerCookie, member, as } = await setup();
    const make = async (title: string) =>
      String(
        (await as(ownerCookie, "POST", "/api/resources/projects", { title })).json.data.sourceId,
      );
    const assigned = await make("Assigned");
    const other = await make("Someone else's");
    const employee = member("employee", { assignedProjectIds: [assigned] });
    const expense = (projectSourceId: string) => ({
      vendor: "Office Supply Co.",
      amount: 20,
      date: "2026-12-03",
      projectSourceId,
    });
    expect((await as(employee.cookie, "POST", "/api/expenses", expense(other))).status).toBe(404);
    expect(
      (await as(employee.cookie, "POST", "/api/resources/expenses", expense(other))).status,
    ).toBe(404);
    const ok = await as(employee.cookie, "POST", "/api/expenses", expense(assigned));
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
    const moved = await as(employee.cookie, "PUT", `/api/expenses/${ok.json.data.sourceId}`, {
      projectSourceId: other,
    });
    expect(moved.status).toBe(404);
    const trip = (projectSourceId: string) => ({
      date: "2026-12-03",
      distance: "10",
      rateId: "US",
      projectSourceId,
    });
    expect((await as(employee.cookie, "POST", "/api/expenses/mileage", trip(other))).status).toBe(
      404,
    );
    const okTrip = await as(employee.cookie, "POST", "/api/expenses/mileage", trip(assigned));
    expect(okTrip.status, JSON.stringify(okTrip.json)).toBe(201);
  });
});

describe("Client Access leftovers", () => {
  it("merging clients remaps a pending invite's Client Access cap", async () => {
    const { t, ownerCookie, member, as } = await setup();
    const invited = member(
      "manager",
      {},
      {
        status: "Invited",
        clientAccessCap: { mode: "all", clientIds: ["c-globex"] },
      },
    );
    const res = await as(ownerCookie, "POST", "/api/clients/c-acme/merge", {
      duplicateSourceId: "c-globex",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const membership = t.db
      .select()
      .from(schema.memberships)
      .where(eq(schema.memberships.userSourceId, invited.userSourceId))
      .get();
    expect((membership!.rawJson as Record<string, unknown>).clientAccessCap).toEqual({
      mode: "all",
      clientIds: ["c-acme"],
    });
  });

  it("tips and card rounding are stored with the invoice's client, and old rows are filled in", async () => {
    const { t } = await setup();
    const tipped = recordTip(t.db, () => {}, "test", {
      inv: {
        sourceId: "inv-1",
        invoiceNumber: "0042",
        organization: "Acme Inc.",
        firstName: null,
        lastName: null,
        clientSourceId: "c-acme",
      },
      tipMinor: 500,
      currency: "USD",
      date: "2026-12-04",
      gateway: "Stripe",
      transactionId: "ch_test",
    });
    expect(tipped).toBe(500);
    const tip = t.db.select().from(schema.otherIncomes).all();
    expect(tip).toHaveLength(1);
    expect(tip[0]!.clientSourceId).toBe("c-acme");

    // A row booked before the fix: no client. Migration 64 fills it in.
    t.db
      .insert(schema.otherIncomes)
      .values({
        sourceId: "9001",
        clientSourceId: null,
        categoryName: "Card Rounding",
        date: "2026-12-04",
        amount: "0.01",
        currencyCode: "USD",
        rawJson: { card_rounding: { invoice_source_id: "inv-1" }, clientid: null },
      })
      .run();
    MIGRATIONS.find((m) => m.id === 64)!.up(t.sqlite as never);
    const old = t.db
      .select()
      .from(schema.otherIncomes)
      .where(eq(schema.otherIncomes.sourceId, "9001"))
      .get();
    expect(old?.clientSourceId).toBe("c-acme");
  });

  it("migration 64 fills in tips booked before v0.7.3 from the invoice number in the note, when it's unique", async () => {
    const { t } = await setup();
    // Two invoices share the number 0077 (another one's leftover), so a tip naming it stays as is.
    for (const [sourceId, invoiceNumber, clientSourceId] of [
      ["inv-77a", "0077", "c-acme"],
      ["inv-77b", "0077", "c-globex"],
    ])
      t.db
        .insert(schema.invoices)
        .values({ sourceId, invoiceNumber, clientSourceId, rawJson: {} } as never)
        .run();
    const oldTip = (sourceId: string, note: string, categoryName = "Tips") =>
      t.db
        .insert(schema.otherIncomes)
        .values({
          sourceId,
          clientSourceId: null,
          categoryName,
          note,
          date: "2025-06-04",
          amount: "5.00",
          currencyCode: "USD",
          rawJson: { tip: { gateway: "Stripe", transaction_id: "ch_old" }, clientid: null },
        })
        .run();
    oldTip("9101", "Tip with invoice 0042 (Stripe ch_old)");
    oldTip("9102", "Tip with invoice 0077 (Stripe ch_old)");
    oldTip(
      "9103",
      "Card rounding on invoice 0042: Stripe charges USD in larger steps",
      "Card Rounding",
    );
    oldTip("9104", "Tip with invoice 9999 (Stripe ch_old)");
    MIGRATIONS.find((m) => m.id === 64)!.up(t.sqlite as never);
    const clientOf = (id: string) =>
      t.db.select().from(schema.otherIncomes).where(eq(schema.otherIncomes.sourceId, id)).get();
    expect(clientOf("9101")?.clientSourceId).toBe("c-acme");
    expect((clientOf("9101")!.rawJson as Record<string, unknown>).clientid).toBe("c-acme");
    expect(clientOf("9102")?.clientSourceId).toBeNull();
    expect(clientOf("9103")?.clientSourceId).toBe("c-acme");
    expect(clientOf("9104")?.clientSourceId).toBeNull();
  });

  it("an expense with only a hidden client's project is hidden from the expense list", async () => {
    const { t, ownerCookie, member, as } = await setup();
    const project = await as(ownerCookie, "POST", "/api/resources/projects", {
      title: "Globex rebrand",
      clientSourceId: "c-globex",
    });
    const pid = String(project.json.data.sourceId);
    t.db
      .insert(schema.expenses)
      .values({
        sourceId: "exp-hidden",
        vendor: "Hidden Vendor Co.",
        amount: "75.00",
        currencyCode: "USD",
        date: "2026-12-03",
        projectSourceId: pid,
        clientSourceId: null,
        rawJson: {},
      } as typeof schema.expenses.$inferInsert)
      .run();
    const limited = member("admin", { clientAccess: { mode: "specific", clientIds: ["c-acme"] } });
    const list = await as(limited.cookie, "GET", "/api/expenses");
    expect(list.status, JSON.stringify(list.json)).toBe(200);
    expect(JSON.stringify(list.json)).not.toContain("Hidden Vendor Co.");
    // The owner still sees it.
    expect(JSON.stringify((await as(ownerCookie, "GET", "/api/expenses")).json)).toContain(
      "Hidden Vendor Co.",
    );
  });
});
