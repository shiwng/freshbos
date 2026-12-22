/**
 * Record actions (POST /api/resources/:resource/:id/actions/:action) run only on the kind of
 * record they belong to, and the email an action sends gets the same checks as POST
 * /api/emails/send. Client Access covers Other Income, and the expense and mileage reports show a
 * member only the rows they may see.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { writeSettingsSection } from "../settings-store";
import { configureEmailBinding } from "../services/email-service";
import { ACTION_RESOURCES, KNOWN_ACTIONS } from "./domain-resources";

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner: string;
const cookies: Record<string, string> = {};
const memberIds: Record<string, { sourceId: string; userSourceId: string }> = {};
const sent: Array<{ to: unknown; subject: unknown }> = [];

let acme: string;
let globex: string;
let ownerEntry: string;
let ownerExpense: string;
let acmeInvoice: string;

async function invite(role: string, email: string) {
  t.setCookie(owner);
  const res = await t.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: role,
    email,
    role,
  });
  expect(res.status).toBe(201);
  memberIds[role] = {
    sourceId: res.json.data.sourceId,
    userSourceId: res.json.data.userSourceId,
  };
  const token = new URL(res.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  const reset = await t.request("POST", "/api/auth/reset-password", {
    token,
    password: `pw-${crypto.randomUUID()}`,
  });
  expect(reset.status).toBe(200);
  cookies[role] = t.getCookie();
}

function as(who: string) {
  t.setCookie(who === "owner" ? owner : cookies[who]!);
  return t;
}

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  acme = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Acme Inc.",
      email: "acme@example.com",
    })
  ).json.data.sourceId;
  globex = (
    await t.request("POST", "/api/resources/clients", {
      organization: "Globex Ltd.",
      email: "globex@example.com",
    })
  ).json.data.sourceId;
  const te = await t.request("POST", "/api/resources/timeEntries", {
    duration: 3600,
    isLogged: true,
    startedAt: "2026-12-01T12:00:00",
    note: "Owner work",
    billable: true,
  });
  expect(te.status).toBe(201);
  ownerEntry = te.json.data.sourceId;
  ownerExpense = (
    await t.request("POST", "/api/resources/expenses", {
      vendor: "Office Supply Co.",
      amount: 50,
      date: "2026-12-02",
    })
  ).json.data.sourceId;
  // A service whose id matches the entry's and the expense's.
  expect((await t.request("POST", "/api/resources/services", { name: "Design" })).status).toBe(201);
  acmeInvoice = (
    await t.request("POST", "/api/resources/invoices", {
      clientSourceId: acme,
      lines: [{ name: "Design", qty: 1, unitCost: 100 }],
    })
  ).json.data.sourceId;

  await invite("contractor", "contractor@example.com");
  await invite("employee", "employee@example.com");
  await invite("manager", "manager@example.com");
  await invite("accountant", "accountant@example.com");

  configureEmailBinding({
    send: vi.fn(async (m) => {
      sent.push({ to: m.to, subject: m.subject });
      return { messageId: "<m@example.com>" };
    }),
  });
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });

  // The manager sees every client but Globex.
  as("owner");
  const access = await t.request("PUT", `/api/team-members/${memberIds.manager!.sourceId}`, {
    clientAccess: { mode: "all", clientIds: [globex] },
  });
  expect(access.status).toBe(200);
});

afterAll(() => {
  configureEmailBinding(null);
  t?.close();
});

describe("actions run only on their own kind of record", () => {
  it("every known action names the resources it runs on", () => {
    for (const action of KNOWN_ACTIONS) expect(ACTION_RESOURCES[action], action).toBeDefined();
  });

  it("refuses time and expense actions sent through another resource's URL", async () => {
    as("contractor");
    for (const [action, body] of [
      ["stop_timer", { duration: 360000, note: "Changed" }],
      ["start_timer", {}],
      ["mark_billed", {}],
      ["mark_unbilled", {}],
      ["resolve_duplicate", { archive: true }],
      ["mark_sent", {}],
      ["send_by_email", { toEmail: "jane@example.com", attachPdf: false }],
    ] as const) {
      const res = await t.request(
        "POST",
        `/api/resources/services/${ownerEntry}/actions/${action}`,
        body,
      );
      // 403 since contractors may not change services at all; 400 for the mismatch otherwise.
      expect([400, 403], action).toContain(res.status);
    }
    as("owner");
    const entry = (await t.request("GET", `/api/resources/timeEntries/${ownerEntry}`)).json.data;
    expect(entry).toMatchObject({ duration: 3600, note: "Owner work" });
    expect(entry.billed).toBeFalsy();
    const expense = (await t.request("GET", `/api/resources/expenses/${ownerExpense}`)).json.data;
    expect(Number(expense.visibilityState ?? 0)).toBe(0);
  });

  it("still runs them on their own records", async () => {
    as("owner");
    const billed = await t.request(
      "POST",
      `/api/resources/timeEntries/${ownerEntry}/actions/mark_billed`,
      {},
    );
    expect(billed.status).toBe(200);
    expect(billed.json.data.billed).toBe(true);
    const unbilled = await t.request(
      "POST",
      `/api/resources/timeEntries/${ownerEntry}/actions/mark_unbilled`,
      {},
    );
    expect(unbilled.status).toBe(200);
    const dup = await t.request(
      "POST",
      `/api/resources/expenses/${ownerExpense}/actions/resolve_duplicate`,
      {},
    );
    expect(dup.status).toBe(200);
  });
});

describe("send_by_email", () => {
  it("is refused on records that aren't documents", async () => {
    as("employee");
    const te = await t.request("POST", "/api/resources/timeEntries", {
      duration: 60,
      isLogged: true,
      startedAt: "2026-12-01T12:00:00",
    });
    expect(te.status).toBe(201);
    const before = sent.length;
    const res = await t.request(
      "POST",
      `/api/resources/timeEntries/${te.json.data.sourceId}/actions/send_by_email`,
      { toEmail: "jane@example.com", subject: "Hello", body: "Hello", attachPdf: false },
    );
    expect(res.status).toBe(400);
    const named = await t.request(
      "POST",
      `/api/resources/timeEntries/${te.json.data.sourceId}/actions/send_by_email`,
      { clientSourceId: globex, subject: "Hello", body: "Hello", attachPdf: false },
    );
    expect(named.status).toBe(400);
    expect(sent.length).toBe(before);
  });

  it("won't send a visible invoice to a client the member can't see", async () => {
    as("manager");
    const before = sent.length;
    const res = await t.request(
      "POST",
      `/api/resources/invoices/${acmeInvoice}/actions/send_by_email`,
      { clientSourceId: globex, attachPdf: false },
    );
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.json)).not.toContain("globex@example.com");
    expect(sent.length).toBe(before);
    // The invoice's own client is fine.
    const ok = await t.request(
      "POST",
      `/api/resources/invoices/${acmeInvoice}/actions/send_by_email`,
      { attachPdf: false },
    );
    expect(ok.status).toBe(200);
    expect(sent.length).toBe(before + 1);
  });

  it("needs Create Invoices for a credit note, as POST /api/emails/send does", async () => {
    as("owner");
    const credit = await t.request("POST", "/api/resources/creditNotes", {
      clientSourceId: acme,
      lines: [{ name: "Refund", qty: 1, unitCost: 10 }],
    });
    expect(credit.status).toBe(201);
    const before = sent.length;
    as("accountant");
    const res = await t.request(
      "POST",
      `/api/resources/creditNotes/${credit.json.data.sourceId}/actions/send_by_email`,
      { attachPdf: false },
    );
    expect(res.status).toBe(403);
    expect(sent.length).toBe(before);
    as("owner");
    const ok = await t.request(
      "POST",
      `/api/resources/creditNotes/${credit.json.data.sourceId}/actions/send_by_email`,
      {},
    );
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.email.clientSourceId).toBe(acme);
    expect(ok.json.email.toEmail).toBe("acme@example.com");
    expect(sent.length).toBe(before + 1);
    expect(sent.at(-1)?.to).toEqual(["acme@example.com"]);
  });

  it("falls back to a credit note's own client while enforcing Client Access and recipient email", async () => {
    as("owner");
    const acmeCredit = (
      await t.request("POST", "/api/resources/creditNotes", {
        clientSourceId: acme,
        lines: [{ name: "Service credit", qty: 1, unitCost: 25 }],
      })
    ).json.data.sourceId;
    const globexCredit = (
      await t.request("POST", "/api/resources/creditNotes", {
        clientSourceId: globex,
        lines: [{ name: "Hidden client credit", qty: 1, unitCost: 30 }],
      })
    ).json.data.sourceId;
    const noEmailClient = (
      await t.request("POST", "/api/resources/clients", {
        organization: "No Email Co.",
      })
    ).json.data.sourceId;
    const noEmailCredit = (
      await t.request("POST", "/api/resources/creditNotes", {
        clientSourceId: noEmailClient,
        lines: [{ name: "Credit without email", qty: 1, unitCost: 15 }],
      })
    ).json.data.sourceId;

    // A manager can send a visible credit note without passing clientSourceId.
    as("manager");
    const before = sent.length;
    const ok = await t.request(
      "POST",
      `/api/resources/creditNotes/${acmeCredit}/actions/send_by_email`,
      {},
    );
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.email.clientSourceId).toBe(acme);
    expect(ok.json.email.toEmail).toBe("acme@example.com");
    expect(sent.length).toBe(before + 1);

    // Out of Client Access scope: refused without leaking or sending.
    const hiddenOwn = await t.request(
      "POST",
      `/api/resources/creditNotes/${globexCredit}/actions/send_by_email`,
      {},
    );
    expect(hiddenOwn.status).toBe(404);
    expect(JSON.stringify(hiddenOwn.json)).not.toContain("globex@example.com");

    const hiddenTarget = await t.request(
      "POST",
      `/api/resources/creditNotes/${acmeCredit}/actions/send_by_email`,
      { clientSourceId: globex },
    );
    expect(hiddenTarget.status).toBe(404);
    expect(JSON.stringify(hiddenTarget.json)).not.toContain("globex@example.com");

    // A credit note whose client has no email fails cleanly with 400.
    as("owner");
    const missingEmail = await t.request(
      "POST",
      `/api/resources/creditNotes/${noEmailCredit}/actions/send_by_email`,
      {},
    );
    expect(missingEmail.status).toBe(400);
    expect(String(missingEmail.json.error ?? "")).toContain("No recipient email address");
    expect(sent.length).toBe(before + 1);
  });

  it("counts towards the hourly email limit", async () => {
    as("manager");
    let last = 0;
    for (let i = 0; i < 61 && last !== 429; i++) {
      last = (
        await t.request("POST", `/api/resources/invoices/${acmeInvoice}/actions/send_by_email`, {
          attachPdf: false,
        })
      ).status;
    }
    expect(last).toBe(429);
  });
});

describe("Client Access covers Other Income", () => {
  let globexIncome: string;
  let acmeIncome: string;
  beforeAll(async () => {
    as("owner");
    const g = await t.request("POST", "/api/resources/otherIncomes", {
      sourceName: "Globex royalty",
      amount: 999,
      date: "2026-12-01",
      clientSourceId: globex,
      categoryName: "Royalties",
    });
    expect(g.status).toBe(201);
    globexIncome = g.json.data.sourceId;
    const a = await t.request("POST", "/api/resources/otherIncomes", {
      sourceName: "Acme royalty",
      amount: 10,
      date: "2026-12-01",
      clientSourceId: acme,
      categoryName: "Royalties",
    });
    expect(a.status).toBe(201);
    acmeIncome = a.json.data.sourceId;
  });

  it("hides a hidden client's income from lists and reads", async () => {
    as("manager");
    const list = await t.request("GET", "/api/resources/otherIncomes");
    expect(list.status).toBe(200);
    const ids = list.json.data.map((r: { sourceId: string }) => r.sourceId);
    expect(ids).toContain(acmeIncome);
    expect(ids).not.toContain(globexIncome);
    const page = await t.request("GET", "/api/other-income/list");
    expect(page.status).toBe(200);
    expect(JSON.stringify(page.json)).not.toContain("Globex");
    expect((await t.request("GET", `/api/resources/otherIncomes/${globexIncome}`)).status).toBe(
      404,
    );
  });

  it("refuses income for, or moved to, a hidden client", async () => {
    as("manager");
    const created = await t.request("POST", "/api/resources/otherIncomes", {
      sourceName: "Moved",
      amount: 5,
      date: "2026-12-01",
      clientSourceId: globex,
    });
    expect(created.status).toBe(404);
    const moved = await t.request("PUT", `/api/resources/otherIncomes/${acmeIncome}`, {
      clientSourceId: globex,
    });
    expect(moved.status).toBe(404);
    expect(
      (await t.request("PUT", `/api/resources/otherIncomes/${globexIncome}`, { amount: 1 })).status,
    ).toBe(404);
  });
});

describe("expense and mileage reports show only the rows the member may see", () => {
  beforeAll(async () => {
    as("owner");
    for (const [clientSourceId, distance] of [
      [globex, 100],
      [acme, 10],
    ] as const) {
      const trip = await t.request("POST", "/api/expenses/mileage", {
        date: "2026-12-03",
        distance,
        rateId: "US",
        purpose: "Site visit",
        clientSourceId,
      });
      expect(trip.status).toBe(201);
    }
    // The employee's own trip and expense, and Financial Reports turned on for them.
    as("employee");
    expect(
      (
        await t.request("POST", "/api/expenses/mileage", {
          date: "2026-12-04",
          distance: 1,
          rateId: "US",
          purpose: "Supplies run",
        })
      ).status,
    ).toBe(201);
    as("owner");
    const perms = await t.request(
      "PUT",
      `/api/team-members/${memberIds.employee!.userSourceId}/permissions`,
      { customPermissions: { modules: { reports: true } } },
    );
    expect(perms.status).toBe(200);
  });

  const range = "start=2026-12-01&end=2026-12-31&currency=USD";
  const tripsIn = (report: { rows: Array<{ kind: string; cells: unknown[] }> }) =>
    report.rows.filter((r) => r.kind === "line" && r.cells[0] !== "");

  it("leaves a hidden client's trips out of the mileage report", async () => {
    as("manager");
    const res = await t.request("GET", `/api/reports/mileage?${range}`);
    expect(res.status).toBe(200);
    const clientsShown = tripsIn(res.json.data ?? res.json).map((r) => r.cells[2]);
    expect(clientsShown).toContain("Acme Inc.");
    expect(JSON.stringify(res.json)).not.toContain("Globex");
    // 10 mi of Acme and the employee's 1 mi, not Globex's 100.
    expect(tripsIn(res.json.data ?? res.json)).toHaveLength(2);
  });

  it("shows a member who sees only their own expenses only their own trips and expenses", async () => {
    as("employee");
    const mileage = await t.request("GET", `/api/reports/mileage?${range}`);
    expect(mileage.status).toBe(200);
    expect(tripsIn(mileage.json.data ?? mileage.json)).toHaveLength(1);
    const expenses = await t.request("GET", `/api/reports/expense-report?${range}`);
    expect(expenses.status).toBe(200);
    const report = expenses.json.data ?? expenses.json;
    const count = report.summaryCards.find(
      (c: { label: string }) => c.label === "Expense Count",
    ).value;
    // Only the expense recorded for their own trip.
    expect(count).toBe(1);
  });
});
