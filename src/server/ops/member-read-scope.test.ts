/**
 * What a team member reads stays within their role, modules and the team's rules on side paths:
 * cost rates in the profitability reports, notification emails in Sent Emails, internal notes,
 * email events in the Audit Log, client balances from the picker, a save and webhooks, emails in a
 * project's discussion, a project manager's invoice preview, and the reply email to a post of a
 * project's earlier client. Fictional data only.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { createTeamMemberRecord } from "../services/auth-service";
import {
  CLIENT_PORTAL_COOKIE_NAME,
  createClientPortalSession,
} from "../services/client-portal-store";
import { configureEmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
let ownerCookie: string;
let ip = 0;
const nextIp = () => `10.77.${Math.floor(++ip / 250)}.${ip % 250}`;

beforeEach(async () => {
  t = createTestApp();
  const setup = await t.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, currency: "USD", timezone: "UTC" }, owner: TEST_OWNER },
    { "CF-Connecting-IP": nextIp() },
  );
  expect(setup.status).toBe(200);
  ownerCookie = t.getCookie();
  configureEmailBinding({ send: vi.fn(async () => ({ messageId: "<m@example.com>" })) });
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  for (const [sourceId, organization, email] of [
    ["c-acme", "Acme Inc.", "ap@acme.example.com"],
    ["c-globex", "Globex", "billing@globex.example.com"],
  ])
    t.db
      .insert(schema.clients)
      .values({
        sourceId,
        organization,
        email,
        currencyCode: "USD",
        outstandingBalanceJson: [{ amount: { amount: "1234.00", code: "USD" } }],
        rawJson: {},
      })
      .run();
});
afterEach(() => {
  configureEmailBinding(null);
  t.close();
});

async function call(cookie: string, method: string, path: string, body?: unknown) {
  const res = await t.app.request(`https://books.example.com${path}`, {
    method,
    headers: {
      "CF-Connecting-IP": nextIp(),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get("Content-Type") ?? "";
  return { status: res.status, json: (type.includes("json") ? await res.json() : {}) as any };
}

function member(role: string, extra: Record<string, unknown> = {}) {
  const m = createTeamMemberRecord(
    t.db,
    {
      email: `${role}-${crypto.randomUUID().slice(0, 8)}@example.com`,
      firstName: role,
      role,
      ...extra,
    },
    { status: "Active" },
  );
  return { id: m.userSourceId, cookie: t.sessionCookie(m.userSourceId) };
}

function project(sourceId: string, v: Partial<typeof schema.projects.$inferInsert> = {}) {
  t.db
    .insert(schema.projects)
    .values({
      sourceId,
      title: "Website",
      clientSourceId: "c-acme",
      active: true,
      projectType: "hourly_rate",
      billingMethod: "project_rate",
      rateAmount: "100",
      rawJson: {},
      ...v,
    })
    .run();
}

function time(sourceId: string, projectSourceId: string, identitySourceId: string, rate?: string) {
  t.db
    .insert(schema.timeEntries)
    .values({
      sourceId,
      projectSourceId,
      clientSourceId: "c-acme",
      identitySourceId,
      duration: 7200,
      startedAt: "2026-03-02T10:00:00",
      localStartedAt: "2026-03-02T10:00:00",
      isLogged: true,
      billable: true,
      note: "Homepage layout",
      rawJson: rate ? { rate } : {},
    })
    .run();
}

describe("cost rates in the profitability reports", () => {
  it("leaves Labour Cost out of Profitability Details for a manager who can't see team rates", async () => {
    const eve = member("employee", { costRate: 40 });
    const mia = member("manager");
    project("p-1");
    time("t-1", "p-1", eve.id);
    const path =
      "/api/reports/profitability-details?showTeamMembers=yes&asOf=2026-12-31&currency=USD";
    const labourOf = (report: any, label: string) => {
      const col = report.columns.findIndex((c: { key: string }) => c.key === "labour") - 1;
      return report.rows.find((r: { label: string }) => r.label === label)?.cells[col];
    };

    const asOwner = await call(ownerCookie, "GET", path);
    expect(asOwner.status, JSON.stringify(asOwner.json)).toBe(200);
    const ownerReport = asOwner.json.data ?? asOwner.json;
    expect(Number(labourOf(ownerReport, "employee"))).toBe(80);

    const asManager = await call(mia.cookie, "GET", path);
    expect(asManager.status, JSON.stringify(asManager.json)).toBe(200);
    const report = asManager.json.data ?? asManager.json;
    expect(labourOf(report, "employee")).toBe("—");
    expect(labourOf(report, "Total Website")).toBe("—");
    expect(JSON.stringify(report.summaryCards)).not.toContain("80");
  });
});

describe("Sent Emails and history for modules a member doesn't have", () => {
  function sentEmail(sourceId: string, kind: string | null, entitySourceId = "x") {
    t.db
      .insert(schema.sentEmails)
      .values({
        sourceId,
        entityType: "notification",
        entitySourceId,
        toEmail: TEST_OWNER.email,
        subject: `Subject ${sourceId}`,
        body: "Body",
        status: "sent",
        sentAt: "2026-03-02T10:00:00.000Z",
        rawJson: kind ? { type: kind } : {},
      })
      .run();
  }

  it("shows notification emails by their event's module, backups to owners, security notices to owners and admins", async () => {
    sentEmail("n-backup", "offsite_backup_failed");
    sentEmail("n-security", "security_advisory");
    sentEmail("n-estimate", "estimate_accepted");
    sentEmail("n-invoice", "invoice_viewed");
    sentEmail("n-bank", "bank_connection_broken");
    sentEmail("n-unknown", null);
    const ids = async (cookie: string) =>
      ((await call(cookie, "GET", "/api/emails")).json.data as Array<{ sourceId: string }>)
        .map((e) => e.sourceId)
        .filter((id) => id.startsWith("n-"))
        .sort();

    expect(await ids(member("accountant").cookie)).toEqual(["n-bank", "n-invoice"]);
    expect(await ids(member("manager").cookie)).toEqual(["n-estimate", "n-invoice"]);
    expect(await ids(member("admin").cookie)).toEqual([
      "n-bank",
      "n-estimate",
      "n-invoice",
      "n-security",
    ]);
    expect(await ids(ownerCookie)).toEqual([
      "n-backup",
      "n-bank",
      "n-estimate",
      "n-invoice",
      "n-security",
      "n-unknown",
    ]);
  });

  it("lists an internal note only to members with its document's module", async () => {
    t.db
      .insert(schema.invoices)
      .values({ sourceId: "inv-1", invoiceNumber: "INV-1", clientSourceId: "c-acme", rawJson: {} })
      .run();
    t.db
      .insert(schema.estimates)
      .values({ sourceId: "est-1", estimateNumber: "E-1", clientSourceId: "c-acme", rawJson: {} })
      .run();
    const note = async (entityType: string, entitySourceId: string, description: string) => {
      const res = await call(ownerCookie, "POST", "/api/resources/auditLogs", {
        entityType,
        entitySourceId,
        description,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      return res.json.data.sourceId as string;
    };
    const invoiceNote = await note("invoice", "inv-1", "Invoice note");
    const estimateNote = await note("estimate", "est-1", "Estimate note");
    const accountant = member("accountant");
    const listed = (await call(accountant.cookie, "GET", "/api/resources/auditLogs")).json
      .data as Array<{
      sourceId: string;
    }>;
    expect(listed.map((n) => n.sourceId)).toEqual([invoiceNote]);
    expect(
      (await call(accountant.cookie, "GET", `/api/resources/auditLogs/${estimateNote}`)).status,
    ).toBe(404);
    expect(
      (await call(accountant.cookie, "GET", `/api/resources/auditLogs/${invoiceNote}`)).status,
    ).toBe(200);
    // The owner reads both.
    const all = (await call(ownerCookie, "GET", "/api/resources/auditLogs")).json.data as unknown[];
    expect(all).toHaveLength(2);
  });

  it("leaves estimate emails out of the Audit Log for a member without Estimates", async () => {
    t.db
      .insert(schema.estimates)
      .values({ sourceId: "est-1", estimateNumber: "E-1", clientSourceId: "c-acme", rawJson: {} })
      .run();
    for (const [entityType, entitySourceId, subject] of [
      ["estimate", "est-1", "Proposal subject for Acme"],
      ["custom", "", "Custom subject for Acme"],
    ]) {
      const sent = await call(ownerCookie, "POST", "/api/emails/send", {
        entityType,
        ...(entitySourceId ? { entitySourceId } : {}),
        clientSourceId: "c-acme",
        toEmail: "ap@acme.example.com",
        subject,
        body: "Hello",
      });
      expect(sent.status, JSON.stringify(sent.json)).toBe(200);
    }
    const path = "/api/reports/audit-log?start=2000-01-01&end=2100-12-31";
    const text = async (cookie: string) => {
      const res = await call(cookie, "GET", path);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      return JSON.stringify(res.json);
    };
    const owner = await text(ownerCookie);
    expect(owner).toContain("Proposal subject for Acme");
    const accountant = await text(member("accountant").cookie);
    expect(accountant).toContain("Custom subject for Acme");
    expect(accountant).not.toContain("Proposal subject for Acme");
  });
});

describe("client balances", () => {
  const hasBalance = (row: Record<string, unknown>) =>
    JSON.stringify(row).includes("1234.00") || "outstandingBalanceJson" in row;

  it("leaves balances out of the client picker for members without Invoices", async () => {
    project("p-1");
    const eve = member("employee", { assignedProjectIds: ["p-1"] });
    const picked = await call(eve.cookie, "GET", "/api/clients/pick?ids=c-acme");
    expect(picked.status, JSON.stringify(picked.json)).toBe(200);
    expect(picked.json.data).toHaveLength(1);
    expect(hasBalance(picked.json.data[0])).toBe(false);
    const searched = await call(eve.cookie, "GET", "/api/clients/pick?q=acme");
    expect(searched.json.data.some(hasBalance)).toBe(false);
    // With Invoices: the balances are there.
    const owner = await call(ownerCookie, "GET", "/api/clients/pick?ids=c-acme");
    expect(hasBalance(owner.json.data[0])).toBe(true);
  });

  it("leaves balances out of a save's and an action's answer for members without Invoices", async () => {
    const mo = member("manager", { permissions: { modules: { invoices: false } } });
    const saved = await call(mo.cookie, "PUT", "/api/resources/clients/c-acme", {
      organization: "Acme Inc.",
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(hasBalance(saved.json.data)).toBe(false);
    const archived = await call(
      mo.cookie,
      "POST",
      "/api/resources/clients/c-acme/actions/archive",
      {},
    );
    expect(archived.status, JSON.stringify(archived.json)).toBe(200);
    expect(hasBalance(archived.json.data)).toBe(false);
  });

  it("leaves balances out of client webhook payloads for a webhook made by an admin without Invoices", async () => {
    const ada = member("admin", { permissions: { modules: { invoices: false } } });
    const hook = await call(ownerCookie, "POST", "/api/integrations/webhooks", {
      url: "https://hooks.example.com/freshbos",
      events: ["client.update"],
    });
    expect(hook.status, JSON.stringify(hook.json)).toBe(201);
    t.sqlite.prepare("UPDATE webhook_subscriptions SET created_by_user_source_id = ?").run(ada.id);
    expect(
      (await call(ownerCookie, "PUT", "/api/resources/clients/c-acme", { organization: "Acme" }))
        .status,
    ).toBe(200);
    const rows = t.sqlite.prepare("SELECT payload FROM webhook_deliveries").all() as Array<{
      payload: string;
    }>;
    expect(rows).toHaveLength(1);
    const payload = JSON.parse(rows[0]!.payload);
    expect(payload.data.organization).toBe("Acme");
    expect(hasBalance(payload.data)).toBe(false);
  });
});

describe("a project's discussion and invoice", () => {
  it("doesn't give a contractor the authors' email addresses", async () => {
    project("p-1", { clientAccess: true });
    const cal = member("contractor", { assignedProjectIds: ["p-1"] });
    const portal = `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(
      createClientPortalSession(t.sqlite, "c-acme", "ap@acme.example.com").token,
    )}`;
    expect(
      (await call(portal, "POST", "/api/portal/projects/p-1/comments", { body: "Question" }))
        .status,
    ).toBe(200);
    expect(
      (await call(ownerCookie, "POST", "/api/projects/p-1/comments", { body: "Answer" })).status,
    ).toBe(200);
    const asContractor = await call(cal.cookie, "GET", "/api/projects/p-1/comments");
    expect(asContractor.status, JSON.stringify(asContractor.json)).toBe(200);
    expect(asContractor.json.data).toHaveLength(2);
    for (const c of asContractor.json.data) expect(c.authorEmail).toBeNull();
    const asOwner = await call(ownerCookie, "GET", "/api/projects/p-1/comments");
    expect(asOwner.json.data.map((c: { authorEmail: string }) => c.authorEmail)).toEqual([
      "ap@acme.example.com",
      TEST_OWNER.email,
    ]);
  });

  it("gives a project manager without Invoices only the totals of an invoice preview", async () => {
    const eve = member("employee", { assignedProjectIds: ["p-1"] });
    const teammate = member("employee", { assignedProjectIds: ["p-1"] });
    project("p-1", { projectManagerId: eve.id, billingMethod: "team_member_rate" });
    time("t-1", "p-1", teammate.id);
    t.db
      .insert(schema.expenses)
      .values({
        sourceId: "x-1",
        projectSourceId: "p-1",
        clientSourceId: "c-acme",
        vendor: "Office Supply Co.",
        amount: "50.00",
        currencyCode: "USD",
        date: "2026-03-02",
        billable: true,
        rawJson: {},
      } as typeof schema.expenses.$inferInsert)
      .run();
    const body = { preview: true, format: "detailed", currencyCode: "USD", includeExpenses: true };
    const path = "/api/resources/projects/p-1/actions/generate_invoice";
    const asOwner = await call(ownerCookie, "POST", path, body);
    expect(asOwner.status, JSON.stringify(asOwner.json)).toBe(200);
    expect(asOwner.json.preview.lines.length).toBeGreaterThan(0);

    const asManager = await call(eve.cookie, "POST", path, body);
    expect(asManager.status, JSON.stringify(asManager.json)).toBe(200);
    expect(Object.keys(asManager.json.preview).sort()).toEqual([
      "currencyCode",
      "entriesCount",
      "total",
    ]);
    expect(JSON.stringify(asManager.json)).not.toContain("Office Supply Co.");
    expect(JSON.stringify(asManager.json)).not.toContain("Homepage layout");
    // No invoice was made.
    expect(t.db.select().from(schema.invoices).all()).toHaveLength(0);
  });

  it("doesn't email the project's new client a reply to the earlier client's post", async () => {
    project("p-1", { clientAccess: true });
    const portal = `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(
      createClientPortalSession(t.sqlite, "c-acme", "ap@acme.example.com").token,
    )}`;
    const post = await call(portal, "POST", "/api/portal/projects/p-1/comments", {
      body: "Acme's question",
    });
    expect(post.status, JSON.stringify(post.json)).toBe(200);
    const postId = post.json.data[0].id as string;
    // The project moves to Globex, and the team invites Globex to it.
    expect(
      (
        await call(ownerCookie, "PUT", "/api/resources/projects/p-1", {
          clientSourceId: "c-globex",
        })
      ).status,
    ).toBe(200);
    expect(
      (await call(ownerCookie, "PUT", "/api/resources/projects/p-1", { clientAccess: true }))
        .status,
    ).toBe(200);
    expect(
      t.db.select().from(schema.projects).where(eq(schema.projects.sourceId, "p-1")).get(),
    ).toMatchObject({ clientSourceId: "c-globex", clientAccess: true });
    const toGlobex = () =>
      t.db
        .select()
        .from(schema.notificationEmails)
        .all()
        .filter((m) => m.recipient === "client" && m.toEmail === "billing@globex.example.com");

    const reply = await call(ownerCookie, "POST", "/api/projects/p-1/comments", {
      body: "Answer about Acme's matter",
      parentSourceId: postId,
    });
    expect(reply.status, JSON.stringify(reply.json)).toBe(200);
    expect(toGlobex()).toHaveLength(0);
    // A new post of the team still goes to Globex.
    await call(ownerCookie, "POST", "/api/projects/p-1/comments", { body: "Welcome, Globex" });
    expect(toGlobex()).toHaveLength(1);
  });
});

describe("side paths a member's role and scope still cover", () => {
  /** An employee given Invoices and Create Invoices, but still only their own time. */
  const ownTimeInvoicer = () =>
    member("employee", {
      assignedProjectIds: ["p-1"],
      customPermissions: { modules: { invoices: true }, capabilities: { canCreateInvoices: true } },
    });

  it("doesn't preview a project's invoice, with teammates' time, for a member who sees only their own time", async () => {
    const teammate = member("employee", { assignedProjectIds: ["p-1"] });
    project("p-1");
    time("t-1", "p-1", teammate.id, "90");
    const own = ownTimeInvoicer();
    const path = "/api/resources/projects/p-1/actions/generate_invoice";
    const body = { preview: true, format: "detailed", currencyCode: "USD" };
    const res = await call(own.cookie, "POST", path, body);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.json)).not.toContain("Homepage layout");
    // A manager (everyone's time) still invoices the project.
    const manager = member("manager");
    expect((await call(manager.cookie, "POST", path, body)).status).toBe(200);
  });

  it("doesn't let that member move an unbilled-time template's next date (the scheduler would invoice everyone's time)", async () => {
    project("p-1");
    const own = ownTimeInvoicer();
    const made = await call(ownerCookie, "POST", "/api/resources/recurringProfiles", {
      clientSourceId: "c-acme",
      nextDate: "2999-01-01",
      amount: 10,
      unbilled: { time: true },
    });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const id = made.json.data.sourceId as string;
    const today = new Date().toISOString().slice(0, 10);
    const res = await call(own.cookie, "PUT", `/api/resources/recurringProfiles/${id}`, {
      nextDate: today,
    });
    expect(res.status).toBe(403);
    const row = t.db
      .select()
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.sourceId, id))
      .get();
    expect(String(row?.nextDate ?? "").slice(0, 10)).not.toBe(today);
    // The owner still may.
    expect(
      (
        await call(ownerCookie, "PUT", `/api/resources/recurringProfiles/${id}`, {
          nextDate: today,
        })
      ).status,
    ).toBe(200);
  });

  it("leaves a project's expenses out of its invoice for a manager whose Expenses module is off", async () => {
    project("p-1");
    t.db
      .insert(schema.expenses)
      .values({
        sourceId: "x-1",
        projectSourceId: "p-1",
        clientSourceId: "c-acme",
        vendor: "Office Supply Co.",
        amount: "50.00",
        currencyCode: "USD",
        date: "2026-03-02",
        billable: true,
        rawJson: {},
      } as typeof schema.expenses.$inferInsert)
      .run();
    time("t-1", "p-1", "someone");
    const body = { preview: true, format: "detailed", currencyCode: "USD", includeExpenses: true };
    const path = "/api/resources/projects/p-1/actions/generate_invoice";
    const asOwner = await call(ownerCookie, "POST", path, body);
    expect(JSON.stringify(asOwner.json)).toContain("Office Supply Co.");
    const noExpenses = member("manager", { customPermissions: { modules: { expenses: false } } });
    const res = await call(noExpenses.cookie, "POST", path, body);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(JSON.stringify(res.json)).not.toContain("Office Supply Co.");
  });

  it("puts recurring expenses and saved receipts only on projects the member is assigned to", async () => {
    project("p-1");
    project("p-2", { title: "Other work" });
    const eve = member("employee", { assignedProjectIds: ["p-1"] });
    const template = { vendor: "Hosting Co.", amount: 25, billable: true };
    const refused = await call(eve.cookie, "POST", "/api/expenses/recurring", {
      frequency: "m",
      nextDate: "2031-02-01",
      template: { ...template, projectSourceId: "p-2" },
    });
    expect(refused.status).toBe(404);
    const mine = await call(eve.cookie, "POST", "/api/expenses/recurring", {
      frequency: "m",
      nextDate: "2031-02-01",
      template: { ...template, projectSourceId: "p-1" },
    });
    expect(mine.status, JSON.stringify(mine.json)).toBe(201);
    const moved = await call(
      eve.cookie,
      "PUT",
      `/api/expenses/recurring/${mine.json.data.sourceId}`,
      {
        template: { ...template, projectSourceId: "p-2" },
      },
    );
    expect(moved.status).toBe(404);

    t.sqlite
      .prepare(
        `INSERT INTO expense_drafts (source_id, staff_source_id, file_source_id, fields_json, review_json, created_at)
         VALUES ('expense-draft:9', ?, NULL, ?, '{}', '2026-03-02T00:00:00Z')`,
      )
      .run(
        eve.id,
        JSON.stringify({
          vendor: "Paper Co.",
          amount: "12.00",
          date: "2026-03-02",
          currencyCode: "USD",
        }),
      );
    const draft = await call(
      eve.cookie,
      "POST",
      `/api/expenses/drafts/${encodeURIComponent("expense-draft:9")}`,
      { projectSourceId: "p-2", billable: true },
    );
    expect(draft.status).toBe(404);
    expect(
      t.db.select().from(schema.expenses).where(eq(schema.expenses.projectSourceId, "p-2")).all(),
    ).toHaveLength(0);
  });
});
