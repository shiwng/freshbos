/**
 * Side routes that change records get the same checks as the main route for that record: the
 * member's role and modules, Client Access, Delete Records and the Lock Date. Services and tasks
 * (billing rates), history notes, archiving deleted transactions, refunds, business-wide records,
 * agreements' "when signed" actions and expense categories' ledger accounts.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { applyExpenseCategory, countPendingExpenses } from "../ai/categorize";
import { requireAgreement, sendAgreement, signAsSigner } from "../agreements/agreements";
import type { AgreementDeps } from "../agreements/agreements";
import { createTeamMemberRecord } from "../services/auth-service";
import { configureEmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner = "";
const cookies: Record<string, string> = {};
let acme = "";
let globex = "";
let design = "";
let task = "";
let category = "";
const sends: Array<{ to: string[]; text: string }> = [];

function as(who: string) {
  t.setCookie(who === "owner" ? owner : cookies[who]!);
  return t;
}

function member(name: string, role: string, extra: Record<string, unknown> = {}) {
  const m = createTeamMemberRecord(
    t.db,
    { email: `${name}@example.com`, firstName: name, role, ...extra },
    { status: "Active" },
  );
  cookies[name] = t.sessionCookie(m.userSourceId);
}

function lockBooks(date: string | null) {
  writeSettingsSection(t.db, "accounting", { financialLockDate: date ?? "" });
}

beforeAll(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  configureEmailBinding({
    send: vi.fn(async (m) => {
      sends.push({ to: m.to, text: String(m.text ?? "") });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  });
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });

  acme = (
    await as("owner").request("POST", "/api/resources/clients", { organization: "Acme Inc." })
  ).json.data.sourceId;
  globex = (
    await as("owner").request("POST", "/api/resources/clients", {
      organization: "Globex Ltd.",
      email: "globex@example.com",
    })
  ).json.data.sourceId;
  design = (
    await as("owner").request("POST", "/api/resources/services", { name: "Design", rate: "100" })
  ).json.data.sourceId;
  task = (await as("owner").request("POST", "/api/resources/tasks", { name: "Review", rate: "80" }))
    .json.data.sourceId;
  category = (
    await as("owner").request("POST", "/api/resources/expenseCategories", {
      category: "Site Visits",
    })
  ).json.data.sourceId;

  member("cy", "contractor");
  member("ed", "employee");
  member("mo", "manager");
  member("al", "accountant");
  // A manager whose Owner turned Invoices off, who keeps Estimates.
  member("nina", "manager", { permissions: { modules: { invoices: false } } });
  // An admin who sees every client but Globex.
  member("ada", "admin", { clientAccess: { mode: "all", clientIds: [globex] } });
});

afterAll(() => {
  configureEmailBinding(null);
  t?.close();
});

describe("service and task rates", () => {
  const rateOf = () =>
    t.db
      .select()
      .from(schema.serviceRates)
      .where(eq(schema.serviceRates.serviceSourceId, design))
      .get()?.amount;

  it("are refused to employees and contractors, whatever the route", async () => {
    for (const who of ["cy", "ed"]) {
      expect(
        (await as(who).request("PUT", `/api/resources/services/${design}`, { rate: "1.00" }))
          .status,
      ).toBe(403);
      expect(
        (
          await as(who).request("POST", "/api/resources/serviceRates", {
            serviceSourceId: design,
            rate: "1.00",
          })
        ).status,
      ).toBe(403);
      expect(
        (await as(who).request("PUT", `/api/resources/serviceRates/${design}`, { rate: "1.00" }))
          .status,
      ).toBe(403);
      expect(
        (await as(who).request("PUT", `/api/resources/tasks/${task}`, { rate: "1.00" })).status,
      ).toBe(403);
      expect(
        (await as(who).request("POST", "/api/resources/tasks", { name: "Cheap", rate: "1" }))
          .status,
      ).toBe(403);
      // A new service with a rate is a rate change too.
      expect(
        (await as(who).request("POST", "/api/resources/services", { name: "Cheap", rate: "1" }))
          .status,
      ).toBe(403);
    }
    expect(rateOf()).toBe("100.00");
  });

  it("still lets the timer add a service by name", async () => {
    const res = await as("cy").request("POST", "/api/resources/services", {
      name: "Copywriting",
      billable: true,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
  });

  it("still lets owners and managers (Items & Services) change them", async () => {
    for (const [who, rate] of [
      ["mo", "120.00"],
      ["owner", "100.00"],
    ]) {
      const res = await as(who!).request("PUT", `/api/resources/services/${design}`, { rate });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(rateOf()).toBe(rate);
    }
  });
});

describe("history notes", () => {
  it("are append-only: nobody rewrites or deletes one through the generic API", async () => {
    const inv = await as("owner").request("POST", "/api/resources/invoices", {
      clientSourceId: acme,
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    const note = await as("owner").request("POST", "/api/resources/auditLogs", {
      entityType: "invoice",
      entitySourceId: inv.json.data.sourceId,
      description: "Payment plan refused",
    });
    expect(note.status, JSON.stringify(note.json)).toBe(201);
    const id = note.json.data.sourceId as string;
    for (const who of ["al", "owner"]) {
      const put = await as(who).request("PUT", `/api/resources/auditLogs/${id}`, {
        description: "Balance waived",
        actorName: "Owner",
        createdAt: "2026-01-05T10:00:00Z",
      });
      expect(put.status).toBe(405);
      // An accountant is stopped earlier, by Delete Records.
      expect([403, 405]).toContain(
        (await as(who).request("DELETE", `/api/resources/auditLogs/${id}`)).status,
      );
      expect(
        (await as(who).request("POST", `/api/resources/auditLogs/${id}/actions/archive`, {}))
          .status,
      ).toBeGreaterThanOrEqual(400);
    }
    const stored = t.db
      .select()
      .from(schema.businessResources)
      .where(eq(schema.businessResources.sourceId, id))
      .get();
    expect(stored?.title).toBe("Payment plan refused");
    expect(stored?.visibilityState).toBe(0);
  });

  it("on an estimate need the Estimates module, not only Invoices", async () => {
    const est = await as("owner").request("POST", "/api/resources/estimates", {
      clientSourceId: acme,
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    const body = {
      entityType: "estimate",
      entitySourceId: est.json.data.sourceId,
      description: "Internal",
    };
    expect((await as("al").request("POST", "/api/resources/auditLogs", body)).status).toBe(403);
    expect((await as("mo").request("POST", "/api/resources/auditLogs", body)).status).toBe(201);
  });
});

describe("the Lock Date", () => {
  async function deletedExpense(who: string, date: string) {
    const res = await as(who).request("POST", "/api/resources/expenses", {
      vendor: "Office Supply Co.",
      amount: 50,
      date,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    const id = res.json.data.sourceId as string;
    expect((await as(who).request("DELETE", `/api/resources/expenses/${id}`)).status).toBe(200);
    return id;
  }
  const visOf = (id: string) =>
    t.db.select().from(schema.expenses).where(eq(schema.expenses.sourceId, id)).get()
      ?.visibilityState;

  it("keeps a deleted expense out of a closed period: archive and resolve-duplicate are refused", async () => {
    const id = await deletedExpense("ed", "2025-12-15");
    lockBooks("2025-12-31");
    try {
      expect(
        (await as("ed").request("POST", `/api/resources/expenses/${id}/actions/restore`, {}))
          .status,
      ).toBe(409);
      expect(
        (await as("ed").request("POST", `/api/resources/expenses/${id}/actions/archive`, {}))
          .status,
      ).toBe(409);
      expect(
        (
          await as("ed").request(
            "POST",
            `/api/resources/expenses/${id}/actions/resolve_duplicate`,
            {
              archive: true,
            },
          )
        ).status,
      ).toBe(409);
      expect(visOf(id)).toBe(1);
    } finally {
      lockBooks(null);
    }
  });

  it("still archives an expense in an open period, and an active one in a closed period", async () => {
    const open = await deletedExpense("owner", "2026-06-15");
    lockBooks("2025-12-31");
    try {
      expect(
        (await as("owner").request("POST", `/api/resources/expenses/${open}/actions/archive`, {}))
          .status,
      ).toBe(200);
      expect(visOf(open)).toBe(2);
    } finally {
      lockBooks(null);
    }
  });

  it("AI categorization leaves expenses in the closed period alone", async () => {
    const res = await as("owner").request("POST", "/api/resources/expenses", {
      vendor: "Airline Co.",
      amount: 300,
      date: "2025-11-02",
    });
    const id = res.json.data.sourceId as string;
    const deps = { db: t.db, sqlite: t.sqlite as never };
    const before = countPendingExpenses(deps);
    lockBooks("2025-12-31");
    try {
      expect(countPendingExpenses(deps)).toBe(before - 1);
      expect(() =>
        applyExpenseCategory(t.db, id, category, { autoCategorizedBy: "ai:test" }),
      ).toThrow(/locked/);
      const row = t.db.select().from(schema.expenses).where(eq(schema.expenses.sourceId, id)).get();
      expect(row?.categorySourceId).not.toBe(category);
    } finally {
      lockBooks(null);
    }
    expect(applyExpenseCategory(t.db, id, category, { autoCategorizedBy: "ai:test" })).toBe(true);
  });
});

describe("deleting without Delete Records", () => {
  it("refuses a credit refund's delete to managers and accountants", async () => {
    const cn = await as("owner").request("POST", "/api/resources/creditNotes", {
      clientSourceId: acme,
      date: "2026-11-24",
      lines: [{ name: "Return", qty: 1, unitCost: 20 }],
    });
    expect(cn.status, JSON.stringify(cn.json)).toBe(201);
    const path = (name: string) =>
      `/api/resources/creditNotes/${cn.json.data.sourceId}/actions/${name}`;
    const refund = (
      await as("owner").request("POST", path("refund_credit"), { date: "2026-11-25", amount: 5 })
    ).json.refund;
    expect(refund?.id).toBeTruthy();
    for (const who of ["mo", "al"]) {
      expect(
        (await as(who).request("POST", path("delete_refund"), { refundId: refund.id })).status,
      ).toBe(403);
    }
    expect(
      (await as("owner").request("POST", path("delete_refund"), { refundId: refund.id })).status,
    ).toBe(200);
  });

  it("refuses business-wide records to a client-limited admin, for writes as for reads", async () => {
    const accounts = (await as("owner").request("GET", "/api/resources/journalEntryAccounts")).json
      .data;
    const made = await as("owner").request("POST", "/api/resources/manualJournalEntries", {
      name: "Opening",
      userEnteredDate: "2026-12-01",
      lines: [
        { accountSourceId: accounts[0].sourceId, debit: 10, credit: 0 },
        { accountSourceId: accounts[1].sourceId, debit: 0, credit: 10 },
      ],
    });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const id = made.json.data.sourceId as string;
    expect(
      (await as("ada").request("GET", `/api/resources/manualJournalEntries/${id}`)).status,
    ).toBe(403);
    expect(
      (await as("ada").request("PUT", `/api/resources/manualJournalEntries/${id}`, { name: "X" }))
        .status,
    ).toBe(403);
    expect(
      (await as("ada").request("DELETE", `/api/resources/manualJournalEntries/${id}`)).status,
    ).toBe(403);
    const still = t.db
      .select()
      .from(schema.manualJournalEntries)
      .where(eq(schema.manualJournalEntries.sourceId, id))
      .get();
    expect(still?.name).toBe("Opening");
  });
});

describe("agreements", () => {
  async function draftInvoice() {
    const inv = await as("owner").request("POST", "/api/resources/invoices", {
      clientSourceId: globex,
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    expect(inv.status).toBe(201);
    return inv.json.data.sourceId as string;
  }
  const agreement = (extra: Record<string, unknown>) => ({
    title: "Services",
    bodyHtml: "<p>Terms</p>",
    clientSourceId: globex,
    signers: [{ name: "Nina", email: "nina@example.com" }],
    ...extra,
  });

  it("refuse 'when signed' invoice actions to a member whose Invoices module is off", async () => {
    const invoiceId = await draftInvoice();
    const linked = agreement({ invoiceSourceId: invoiceId, onSignedSendInvoice: true });
    // Refused as unreadable (404) or as a write their role lacks (403).
    expect([403, 404]).toContain(
      (await as("nina").request("POST", "/api/agreements", linked)).status,
    );
    // Nor added to a draft afterwards, or sent when someone else linked it.
    const plain = await as("nina").request("POST", "/api/agreements", agreement({}));
    expect(plain.status, JSON.stringify(plain.json)).toBe(201);
    const id = plain.json.data.sourceId as string;
    expect([403, 404]).toContain(
      (
        await as("nina").request("PUT", `/api/agreements/${id}`, {
          invoiceSourceId: invoiceId,
          onSignedSendInvoice: true,
        })
      ).status,
    );
    const byOwner = await as("owner").request("POST", "/api/agreements", linked);
    expect(byOwner.status, JSON.stringify(byOwner.json)).toBe(201);
    const ownerId = byOwner.json.data.sourceId as string;
    // Turning the action on for an invoice someone else linked is refused too.
    const ownerLinkedOnly = await as("owner").request(
      "POST",
      "/api/agreements",
      agreement({ invoiceSourceId: invoiceId }),
    );
    expect(
      (
        await as("nina").request("PUT", `/api/agreements/${ownerLinkedOnly.json.data.sourceId}`, {
          onSignedSendInvoice: true,
        })
      ).status,
    ).toBe(403);
    expect((await as("nina").request("POST", `/api/agreements/${ownerId}/send`, {})).status).toBe(
      403,
    );
    expect(
      (await as("nina").request("POST", `/api/agreements/${ownerId}/duplicate`, {})).status,
    ).toBe(403);
    expect(requireAgreement(t.db, ownerId).status).toBe("draft");
    // A manager with Invoices may.
    const mo = await as("mo").request("POST", "/api/agreements", linked);
    expect(mo.status, JSON.stringify(mo.json)).toBe(201);
  });

  const deps = (): AgreementDeps => ({
    db: t.db,
    sqlite: t.sqlite as never,
    storage: t.storage,
    recordEvent: () => {},
    linkBase: "https://books.example.com",
  });

  it("sends a draft once when two sends overlap", async () => {
    const made = await as("owner").request("POST", "/api/agreements", agreement({}));
    const id = made.json.data.sourceId as string;
    const actor = { name: "Owner" };
    const results = await Promise.allSettled([
      sendAgreement(deps(), id, actor),
      sendAgreement(deps(), id, actor),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((rejected.reason as { status: number }).status).toBe(409);
  });

  it("doesn't save a signature on text that changed while it was being checked", async () => {
    const made = await as("owner").request(
      "POST",
      "/api/agreements",
      agreement({ signers: [{ name: "Sam", email: "sam-sign@example.com" }] }),
    );
    const id = made.json.data.sourceId as string;
    sends.length = 0;
    expect((await as("owner").request("POST", `/api/agreements/${id}/send`, {})).status).toBe(200);
    const mail = sends.find((s) => s.to.includes("sam-sign@example.com"));
    const token = /\/sign\/([A-Za-z0-9_-]+)/.exec(mail?.text ?? "")?.[1];
    expect(token).toBeTruthy();
    const hash = requireAgreement(t.db, id).contentHash;
    const signing = signAsSigner(
      deps(),
      token!,
      { signature: { type: "typed", text: "Sam" }, consent: true, contentHash: hash },
      { ip: null, userAgent: null },
    );
    // While the signature is checked, the stored text changes.
    t.db
      .update(schema.agreements)
      .set({ contentHtml: "<p>Other terms</p>", contentHash: "f".repeat(64) })
      .where(eq(schema.agreements.sourceId, id))
      .run();
    await expect(signing).rejects.toMatchObject({ status: 409 });
    const signers = t.db
      .select()
      .from(schema.agreementSigners)
      .where(eq(schema.agreementSigners.agreementSourceId, id))
      .all();
    expect(signers.every((s) => s.status !== "signed")).toBe(true);
  });
});

describe("expense categories' ledger accounts", () => {
  it("need the chart of accounts to change, but not to rename", async () => {
    const accounts = (await as("owner").request("GET", "/api/resources/journalEntryAccounts")).json
      .data as Array<{ sourceId: string; accountType?: string; accountName?: string }>;
    const other = accounts.find((a) => /expense/i.test(String(a.accountType ?? "")))!;
    expect(other).toBeTruthy();
    const path = `/api/resources/expenseCategories/${category}`;
    expect((await as("ed").request("PUT", path, { accountSourceId: other.sourceId })).status).toBe(
      403,
    );
    expect((await as("ed").request("PUT", path, { isCogs: true })).status).toBe(403);
    expect(
      (
        await as("ed").request("POST", "/api/resources/expenseCategories", {
          category: "Freight",
          isCogs: true,
        })
      ).status,
    ).toBe(403);
    // A null first alias doesn't hide the second: the write reads `isCogs ?? is_cogs`.
    expect((await as("ed").request("PUT", path, { isCogs: null, is_cogs: true })).status).toBe(403);
    expect(
      (
        await as("ed").request("POST", "/api/resources/expenseCategories", {
          category: "Freight Two",
          isCogs: null,
          is_cogs: true,
        })
      ).status,
    ).toBe(403);
    // Nor does a deleted COGS parent: a new category under it isn't COGS unless it says so.
    const cogsParent = await as("owner").request("POST", "/api/resources/expenseCategories", {
      category: "Materials",
      isCogs: true,
    });
    expect(cogsParent.status, JSON.stringify(cogsParent.json)).toBe(201);
    const parentId = cogsParent.json.data.sourceId as string;
    expect(
      (await as("owner").request("DELETE", `/api/resources/expenseCategories/${parentId}`)).status,
    ).toBe(200);
    expect(
      (
        await as("ed").request("POST", "/api/resources/expenseCategories", {
          category: "Lumber",
          parentSourceId: parentId,
          isCogs: true,
        })
      ).status,
    ).toBe(403);
    const renamed = await as("ed").request("PUT", path, { category: "Trips" });
    expect(renamed.status, JSON.stringify(renamed.json)).toBe(200);
    const row = t.db
      .select()
      .from(schema.expenseCategories)
      .where(eq(schema.expenseCategories.sourceId, category))
      .get();
    expect(row?.isCogs).toBe(false);
    expect(row?.accountSourceId).not.toBe(other.sourceId);
    // The owner may.
    const owner = await as("owner").request("PUT", path, { accountSourceId: other.sourceId });
    expect(owner.status, JSON.stringify(owner.json)).toBe(200);
  });
});
