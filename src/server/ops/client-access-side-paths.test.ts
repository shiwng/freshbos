/**
 * Side paths that showed a member more than their role, modules or Client Access allow: banking
 * match labels and duplicate suggestions, the expense categorizer, team rates, the logo setting,
 * the bell, images in rich text, reports and the dashboard for members who see only their own
 * work, recurring templates' unbilled lines, receipts, the Retainer Summary's entries, the client's
 * expenses on Generate Invoice, and agreements' merge fields and signer suggestions.
 * Fictional data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import * as schema from "../../db/schema";
import { proposalSectionFileIds, richTextFileIds } from "../../shared/rich-text";
import { createTeamMemberRecord } from "../services/auth-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner = "";
let ownerId = "";
let globex = "";
let initech = "";
let initechProject = "";
let initechTemplate = "";
let initechExpense = "";
const cookies: Record<string, string> = {};

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);
const INITECH_RECEIPT = "local-file:initech-receipt";
const GLOBEX_RECEIPT = "local-file:globex-receipt";
const LOGO_UPLOAD = "local-file:logo-upload";
const now = new Date().toISOString();
const today = now.slice(0, 10);

async function as(who: string, method: string, path: string, body?: unknown) {
  t.setCookie(who === "owner" ? owner : cookies[who]!);
  return t.request(method, path, body);
}

function member(name: string, role: string, extra: Record<string, unknown> = {}) {
  const m = createTeamMemberRecord(
    t.db,
    { email: `${name}@example.com`, firstName: name, role, ...extra },
    { status: "Active" },
  );
  cookies[name] = t.sessionCookie(m.userSourceId);
  return m;
}

async function storeFile(sourceId: string, raw: Record<string, unknown> = {}) {
  await t.storage.put(`uploads/${sourceId}`, PNG, "image/png");
  t.db
    .insert(schema.files)
    .values({
      sourceId,
      originalFilename: "image.png",
      localPath: `uploads/${sourceId}`,
      mediaType: "image/png",
      storageStatus: "stored",
      rawJson: raw,
    })
    .run();
}

function event(type: string, payloadJson: Record<string, unknown>) {
  t.db
    .insert(schema.appEvents)
    .values({ type, source: "test", payloadJson, receivedAt: new Date().toISOString() })
    .run();
}

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  ownerId = (await as("owner", "GET", "/api/auth/me")).json.user?.sourceId ?? "";
  const client = async (organization: string) =>
    (
      await as("owner", "POST", "/api/resources/clients", {
        organization,
        email: `${organization.split(" ")[0]!.toLowerCase()}@example.com`,
      })
    ).json.data.sourceId as string;
  globex = await client("Globex Ltd.");
  initech = await client("Initech Corp.");
  initechProject = (
    await as("owner", "POST", "/api/resources/projects", {
      title: "Initech rollout",
      clientSourceId: initech,
    })
  ).json.data.sourceId;
  initechTemplate = (
    await as("owner", "POST", "/api/resources/recurringProfiles", {
      clientSourceId: initech,
      nextDate: "2999-01-01",
      amount: 100,
    })
  ).json.data.sourceId;
  initechExpense = (
    await as("owner", "POST", "/api/expenses", {
      vendor: "Initech Supplies",
      amount: 42,
      date: today,
      clientSourceId: initech,
    })
  ).json.data.sourceId;
  expect(initechExpense).toBeTruthy();
  await storeFile(INITECH_RECEIPT);
  t.db
    .insert(schema.fileLinks)
    .values({
      fileSourceId: INITECH_RECEIPT,
      entityType: "expense",
      entitySourceId: initechExpense,
      relation: "receipt",
    })
    .run();
  const globexExpense = (
    await as("owner", "POST", "/api/expenses", {
      vendor: "Example Supplies",
      amount: 30,
      date: today,
      clientSourceId: globex,
      billable: true,
    })
  ).json.data.sourceId as string;
  await storeFile(GLOBEX_RECEIPT);
  t.db
    .insert(schema.fileLinks)
    .values({
      fileSourceId: GLOBEX_RECEIPT,
      entityType: "expense",
      entitySourceId: globexExpense,
      relation: "receipt",
    })
    .run();
  await storeFile(LOGO_UPLOAD, { origin: "upload", entityType: "logo" });

  const onlyGlobex = { mode: "specific", clientIds: [globex] };
  member("alex", "accountant", { clientAccess: onlyGlobex });
  member("ada", "admin", { clientAccess: onlyGlobex });
  member("acc", "accountant");
  member("eve", "employee");
  member("mia", "manager");
  member("mo", "manager", { customPermissions: { modules: { expenses: false } } });
  member("rex", "employee", {
    customPermissions: {
      modules: { reports: true, dashboard: true, invoices: true },
      capabilities: { canViewAllReports: true, canCreateInvoices: true },
    },
  });
  member("tim", "manager", {
    customPermissions: { modules: { timeTracking: false, projects: false } },
  });
  member("sal", "manager", {
    customPermissions: { modules: { clients: false, invoices: false } },
  });
});

afterAll(() => t?.close());

describe("Client Access on side paths", () => {
  let paymentId = "";

  beforeAll(async () => {
    const inv = await as("owner", "POST", "/api/resources/invoices", {
      clientSourceId: initech,
      status: "sent",
      createDate: today,
      dueDate: "2999-01-01",
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    expect(inv.status).toBe(201);
    const pay = await as("owner", "POST", "/api/resources/payments", {
      invoiceSourceId: inv.json.data.sourceId,
      amount: "100.00",
      date: today,
      type: "Cash",
    });
    expect(pay.status).toBe(201);
    paymentId = pay.json.data.sourceId;
    t.db
      .insert(schema.bankConnections)
      .values({
        sourceId: "acct-1",
        institutionName: "Example Bank",
        accountName: "Operating",
        accountType: "checking",
        currencyCode: "USD",
        status: "manual",
        rawJson: {},
      })
      .run();
    t.db
      .insert(schema.bankTransactions)
      .values([
        {
          sourceId: "tx-pay",
          bankConnectionSourceId: "acct-1",
          date: today,
          merchant: "Deposit",
          description: "",
          amount: "100.00",
          currencyCode: "USD",
          status: "matched",
          rawJson: {},
        },
        {
          sourceId: "tx-dup",
          bankConnectionSourceId: "acct-1",
          date: today,
          merchant: "Initech Supplies",
          description: "",
          amount: "-42.00",
          currencyCode: "USD",
          status: "unmatched",
          rawJson: {
            reviewReason: "possible duplicate",
            suggestedExpenseSourceId: initechExpense,
            suggestedExpense: { vendor: "Initech Supplies", date: today, amount: "42.00" },
          },
        },
      ])
      .run();
    t.db
      .insert(schema.bankTransactionMatches)
      .values({
        bankTransactionSourceId: "tx-pay",
        matchType: "payment",
        matchSourceId: paymentId,
        createdAt: now,
      })
      .run();
  });

  it("banking match labels don't name a hidden client (list, record API, reconciliation)", async () => {
    const label = async (who: string) => {
      const res = await as(who, "GET", "/api/banking/transactions/list?connection=acct-1");
      expect(res.status).toBe(200);
      return res.json.data.rows.find((r: { sourceId: string }) => r.sourceId === "tx-pay")
        .matchLabel as string;
    };
    expect(await label("owner")).toContain("Initech");
    expect(await label("alex")).toBe("Payment");

    const one = await as("alex", "GET", "/api/resources/bankTransactions/tx-pay");
    expect(one.status).toBe(200);
    expect(JSON.stringify(one.json)).not.toContain("Initech");
    const all = await as("alex", "GET", "/api/resources/bankTransactions");
    expect(JSON.stringify(all.json)).not.toContain("Initech Corp");

    const started = await as("owner", "POST", "/api/banking/reconciliations", {
      bankConnectionSourceId: "acct-1",
      statementEndDate: "2999-12-31",
      endingBalance: 58,
      openingBalance: 0,
    });
    expect(started.status).toBe(201);
    const recId = started.json.reconciliation.sourceId;
    const ownerView = await as("owner", "GET", `/api/banking/reconciliations/${recId}`);
    expect(JSON.stringify(ownerView.json)).toContain("Initech");
    const view = await as("alex", "GET", `/api/banking/reconciliations/${recId}`);
    expect(view.status).toBe(200);
    expect(JSON.stringify(view.json)).not.toContain("Initech Corp");
    const tx = view.json.transactions.find((r: { sourceId: string }) => r.sourceId === "tx-pay");
    expect(tx.match).toMatchObject({ type: "payment", sourceId: null, label: "Payment" });
    await as("owner", "DELETE", `/api/banking/reconciliations/${recId}`);
  });

  it("the answer to a save of a bank transaction doesn't name a hidden client either", async () => {
    const saved = await as("alex", "PUT", "/api/resources/bankTransactions/tx-pay", {
      description: "dep",
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.data.description).toBe("dep");
    expect(JSON.stringify(saved.json)).not.toContain("Initech");
    const byOwner = await as("owner", "PUT", "/api/resources/bankTransactions/tx-pay", {
      description: "deposit",
    });
    expect(JSON.stringify(byOwner.json)).toContain("Initech");
  });

  it("a duplicate suggestion doesn't show a hidden client's expense", async () => {
    const row = async (who: string) => {
      const res = await as(who, "GET", "/api/banking/transactions/list?connection=acct-1");
      return res.json.data.rows.find((r: { sourceId: string }) => r.sourceId === "tx-dup");
    };
    expect((await row("owner")).rawJson.suggestedExpenseSourceId).toBe(initechExpense);
    const hidden = await row("alex");
    expect(hidden.rawJson.suggestedExpenseSourceId).toBeUndefined();
    expect(hidden.rawJson.suggestedExpense).toBeUndefined();
    const one = await as("alex", "GET", "/api/resources/bankTransactions/tx-dup");
    expect(JSON.stringify(one.json)).not.toContain("suggestedExpense");
  });

  it("the expense categorizer is refused to a member whose Client Access is limited", async () => {
    expect((await as("owner", "GET", "/api/apps/expense-categorizer/stats")).status).toBe(200);
    expect((await as("ada", "GET", "/api/apps/expense-categorizer/stats")).status).toBe(403);
    expect(
      (await as("ada", "POST", "/api/apps/expense-categorizer/run", { dryRun: true })).status,
    ).toBe(403);
    expect(
      (
        await as("ada", "POST", "/api/apps/expense-categorizer/test", {
          merchant: "Initech Supplies",
        })
      ).status,
    ).toBe(403);
  });

  it("team rates of a hidden client's project answer 404", async () => {
    expect((await as("owner", "GET", `/api/projects/${initechProject}/team-rates`)).status).toBe(
      200,
    );
    expect((await as("ada", "GET", `/api/projects/${initechProject}/team-rates`)).status).toBe(404);
    expect(
      (await as("ada", "PUT", `/api/projects/${initechProject}/team-rates`, { rates: [] })).status,
    ).toBe(404);
  });

  it("the logo can't be set to a file the admin may not open", async () => {
    const res = await as("ada", "PUT", "/api/settings/business", {
      logoFileSourceId: INITECH_RECEIPT,
    });
    expect(res.status).toBe(404);
    const ok = await as("ada", "PUT", "/api/settings/business", { logoFileSourceId: LOGO_UPLOAD });
    expect(ok.status).toBe(200);
    await as("ada", "PUT", "/api/settings/business", { logoFileSourceId: "" });
  });

  it("the bell leaves out time logged straight to a hidden client, and hidden skipped dates", async () => {
    const entry = await as("owner", "POST", "/api/resources/timeEntries", {
      clientSourceId: initech,
      duration: 3600,
      isLogged: true,
      startedAt: `${today}T09:00:00`,
      billable: true,
    });
    expect(entry.status).toBe(201);
    event("automation.locked_dates_skipped", {
      items: [
        {
          kind: "recurring_invoice",
          sourceId: initechTemplate,
          label: "Initech Corp.",
          dates: ["2026-01-01"],
        },
      ],
      dates: 1,
    });
    const bell = async (who: string) =>
      JSON.stringify((await as(who, "GET", "/api/notifications?limit=200")).json.data);
    const full = createTeamMemberRecord(
      t.db,
      { email: "full-admin@example.com", firstName: "Fay", role: "admin" },
      { status: "Active" },
    );
    cookies.fay = t.sessionCookie(full.userSourceId);
    const fay = await bell("fay");
    expect(fay).toContain("on Initech Corp.");
    expect(fay).toContain('"Initech Corp."');
    const ada = await bell("ada");
    expect(ada).not.toContain("Initech");
  });

  it("statement emails reach only members who see that client", async () => {
    event("emails.send", {
      userSourceId: ownerId,
      entityType: "client_statement",
      sourceId: globex,
      subject: "Statement for Globex Ltd.",
      clientSourceId: globex,
    });
    const bell = async (who: string) =>
      JSON.stringify((await as(who, "GET", "/api/notifications?limit=200")).json.data);
    expect(await bell("mia")).toContain("Statement for Globex Ltd.");
    // An employee sees only the clients they work with.
    expect(await bell("eve")).not.toContain("Statement for Globex Ltd.");
  });
});

describe("images in rich text are checked as they're kept", () => {
  it("an alt text ending in data-file-id= doesn't hide the next image", () => {
    const html =
      '<img data-file-id="nope" alt="data-file-id="><img data-file-id="local-file:x" alt="">';
    expect(richTextFileIds(html)).toEqual(["nope", "local-file:x"]);
    expect(proposalSectionFileIds([{ id: "s1", title: "Scope", content: html }])).toEqual([
      "nope",
      "local-file:x",
    ]);
  });

  it("an image past the length limit once escaped is still checked in proposals", () => {
    const content = `<p>${"&".repeat(30_000)}</p><img data-file-id="local-file:x" alt="">`;
    expect(proposalSectionFileIds([{ id: "s1", title: "Scope", content }])).toEqual([
      "local-file:x",
    ]);
  });

  it("a proposal save with the alt-text trick is refused", async () => {
    const res = await as("ada", "POST", "/api/resources/estimates", {
      clientSourceId: globex,
      documentType: "proposal",
      rich_proposal: true,
      proposalSections: [
        {
          id: "s1",
          title: "Scope",
          content: `<img data-file-id="nope" alt="data-file-id="><img data-file-id="${INITECH_RECEIPT}" alt="">`,
        },
      ],
      lines: [{ name: "Website", qty: 1, unitCost: 1 }],
    });
    expect(res.status).toBe(404);
  });
});

describe("members who see only their own work", () => {
  it("can't run profitability reports or the Audit Log", async () => {
    expect((await as("owner", "GET", "/api/reports/profitability-summary")).status).toBe(200);
    expect((await as("mia", "GET", "/api/reports/profitability-summary")).status).toBe(200);
    for (const type of ["profitability-summary", "profitability-details", "project-profitability"])
      expect((await as("rex", "GET", `/api/reports/${type}`)).status, type).toBe(403);
    expect((await as("rex", "GET", "/api/reports/audit-log")).status).toBe(403);
    // The default accountant (Projects and Time Tracking off) keeps the Audit Log.
    expect((await as("acc", "GET", "/api/reports/audit-log")).status).toBe(200);
  });

  it("don't get the dashboard's totals of everyone's time and expenses", async () => {
    await as("owner", "POST", "/api/resources/timeEntries", {
      clientSourceId: globex,
      duration: 7200,
      isLogged: true,
      startedAt: `${today}T10:00:00`,
      billable: true,
    });
    const ownerDash = await as("owner", "GET", "/api/dashboard");
    expect(ownerDash.json.unbilledTime.totalSeconds).toBeGreaterThan(0);
    expect(ownerDash.json.expenses.total).toBeGreaterThan(0);
    const dash = await as("rex", "GET", "/api/dashboard");
    expect(dash.status).toBe(200);
    expect(dash.json.unbilledTime.totalSeconds).toBe(0);
    expect(dash.json.expenses.total).toBe(0);
    const card = await as("rex", "GET", "/api/dashboard/unbilled-time");
    expect(card.json.unbilledTime.totalSeconds).toBe(0);
  });

  it("can't give a recurring template an unbilled time line", async () => {
    const res = await as("rex", "POST", "/api/resources/recurringProfiles", {
      clientSourceId: globex,
      nextDate: "2999-01-01",
      amount: 10,
      unbilled: { time: true },
    });
    expect(res.status).toBe(403);
    const plain = await as("rex", "POST", "/api/resources/recurringProfiles", {
      clientSourceId: globex,
      nextDate: "2999-01-01",
      amount: 10,
    });
    expect(plain.status).toBe(201);
    const set = await as(
      "rex",
      "PUT",
      `/api/resources/recurringProfiles/${plain.json.data.sourceId}`,
      {
        unbilled: { time: true },
      },
    );
    expect(set.status).toBe(403);
  });
});

describe("a module turned off for one member", () => {
  it("receipts need the Expenses module", async () => {
    const ids = async (who: string) =>
      ((await as(who, "GET", "/api/files")).json.data as Array<{ source_id: string }>).map(
        (f) => f.source_id,
      );
    expect(await ids("mia")).toContain(GLOBEX_RECEIPT);
    expect(await ids("mo")).not.toContain(GLOBEX_RECEIPT);
    expect(
      (await as("mo", "GET", `/api/files/${encodeURIComponent(GLOBEX_RECEIPT)}/content`)).status,
    ).toBe(404);
  });

  it("profitability reports need Invoices and Expenses too", async () => {
    expect((await as("mo", "GET", "/api/reports/profitability-summary")).status).toBe(403);
  });

  it("the Retainer Summary lists entries only to members who open time", async () => {
    t.db
      .insert(schema.retainers)
      .values({
        sourceId: "ret-globex",
        clientSourceId: globex,
        title: "Globex support",
        status: "active",
        frequency: "monthly",
        startDate: "2026-01-01",
        hoursBudget: "10",
        amount: "500.00",
        currencyCode: "USD",
        rawJson: {},
      })
      .run();
    t.db
      .insert(schema.retainerPeriods)
      .values({
        retainerSourceId: "ret-globex",
        periodStart: "2026-03-01",
        periodEnd: "2026-04-01",
        fee: "500.00",
        hoursBudget: "10",
        excessRate: "120",
        currencyCode: "USD",
        createdAt: "2026-03-01",
      })
      .run();
    t.db
      .insert(schema.timeEntries)
      .values({
        sourceId: "te-ret",
        clientSourceId: globex,
        identitySourceId: ownerId,
        duration: 3600,
        isLogged: true,
        billable: true,
        billed: true,
        retainerId: "ret-globex",
        note: "Confidential retainer note",
        startedAt: "2026-03-10T10:00:00",
        localStartedAt: "2026-03-10T10:00:00",
        rawJson: {},
      })
      .run();
    const path = `/api/reports/retainer-summary?client=${globex}&period=ret-globex:2026-03-01`;
    expect(JSON.stringify((await as("owner", "GET", path)).json)).toContain(
      "Confidential retainer note",
    );
    // A manager sees everyone's time, but their Owner turned Time Tracking and Projects off.
    const res = await as("tim", "GET", path);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.json)).not.toContain("Confidential retainer note");
  });

  it("Generate Invoice leaves the client's expenses out without Expenses", async () => {
    const project = (
      await as("owner", "POST", "/api/resources/projects", {
        title: "Globex site",
        clientSourceId: globex,
        projectType: "hourly_rate",
        billingMethod: "project_rate",
        rateAmount: "100",
      })
    ).json.data.sourceId;
    await as("owner", "POST", "/api/resources/timeEntries", {
      projectSourceId: project,
      clientSourceId: globex,
      duration: 3600,
      isLogged: true,
      startedAt: `${today}T12:00:00`,
      billable: true,
    });
    const preview = (who: string) =>
      as(who, "POST", "/api/resources/timeEntries/all/actions/generate_invoice", {
        clientSourceId: globex,
        projectSourceId: project,
        includeExpenses: "all",
        preview: true,
      });
    const full = await preview("mia");
    expect(JSON.stringify(full.json)).toContain("Example Supplies");
    const res = await preview("mo");
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.json)).not.toContain("Example Supplies");
  });

  it("agreements don't suggest or fill in a client's details without Clients", async () => {
    expect(
      (await as("mia", "GET", `/api/agreements/signers?clientSourceId=${globex}`)).status,
    ).toBe(200);
    expect(
      (await as("sal", "GET", `/api/agreements/signers?clientSourceId=${globex}`)).status,
    ).toBe(404);
    const res = await as("sal", "POST", "/api/agreements", {
      title: "Services agreement",
      clientSourceId: globex,
      bodyHtml: "<p>{{client.email}}</p>",
    });
    expect(res.status).toBe(404);
    // A draft someone else linked: no filled-in preview for them.
    const draft = await as("mia", "POST", "/api/agreements", {
      title: "Services agreement",
      clientSourceId: globex,
      bodyHtml: "<p>{{client.email}}</p>",
    });
    expect(draft.status).toBe(201);
    expect(draft.json.data.preview.html).toContain("globex@example.com");
    const read = await as("sal", "GET", `/api/agreements/${draft.json.data.sourceId}`);
    expect(read.status).toBe(200);
    expect(read.json.data.preview).toBeNull();
  });
});
