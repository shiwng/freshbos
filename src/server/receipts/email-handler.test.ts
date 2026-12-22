/**
 * Receipts emailed in (FreshBooks parity: a forwarded receipt waits for review). A synthetic MIME
 * message goes through the Worker's `email()` handler and into the inbox, with a fake Workers AI
 * binding standing in for the vision model. No real AI or mail is involved.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { configureAiBinding } from "../ai/decider";
import type { WorkersAiBinding } from "../ai/decider";
import { ensureDefaultExpenseCategories } from "../repositories/expense-categories";
import { createTeamMemberRecord } from "../services/auth-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { opCaller } from "../ops/domain-test-helpers";
import { dmarcPassed, handleReceiptEmail, MAX_EMAIL_BYTES } from "./email-handler";
import type { IncomingEmail } from "./email-handler";
import { ingestReceiptEmail } from "./inbox";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
const CF_AUTH =
  "mx.cloudflare.net; dkim=pass header.d=example.com; dmarc=pass header.from=example.com policy.dmarc=reject; spf=pass smtp.mailfrom=sam@example.com";

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

/** A minimal multipart message with one PNG attachment, as Email Routing would hand it over. */
function mime(opts: {
  from?: string;
  /** Whole `From:` header lines, instead of the one from `from`. */
  fromHeaders?: string[];
  auth?: string | null;
  messageId?: string;
  attachment?: Uint8Array | null;
}) {
  const boundary = "freshbos-test-boundary";
  const lines = [
    ...(opts.auth === null ? [] : [`Authentication-Results: ${opts.auth ?? CF_AUTH}`]),
    ...(opts.fromHeaders ?? [`From: Sam Tester <${opts.from ?? "sam@example.com"}>`]),
    "To: receipts@books.example.com",
    "Subject: Fwd: Your Acme Hardware receipt",
    `Message-ID: <${opts.messageId ?? crypto.randomUUID()}@example.com>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Receipt attached.",
  ];
  if (opts.attachment !== null)
    lines.push(
      `--${boundary}`,
      'Content-Type: image/png; name="receipt.png"',
      'Content-Disposition: attachment; filename="receipt.png"',
      "Content-Transfer-Encoding: base64",
      "",
      base64(opts.attachment ?? PNG),
    );
  lines.push(`--${boundary}--`, "");
  return lines.join("\r\n");
}

function message(raw: string, envelope: { from?: string; to?: string; rawSize?: number } = {}) {
  const bytes = new TextEncoder().encode(raw);
  const rejected: string[] = [];
  const msg: IncomingEmail = {
    from: envelope.from ?? "sam@example.com",
    to: envelope.to ?? "receipts@books.example.com",
    rawSize: envelope.rawSize ?? bytes.byteLength,
    raw: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    setReject(reason) {
      rejected.push(reason);
    },
  };
  return { msg, rejected };
}

function fakeVision(reply: Record<string, unknown> | null = null) {
  const calls: string[] = [];
  const binding: WorkersAiBinding = {
    async run(model) {
      calls.push(model);
      return {
        response: reply ?? {
          vendor: "Acme Hardware",
          date: "2026-11-02",
          total: 54.12,
          tax: 4.12,
          taxName: "Sales tax",
          currency: "USD",
        },
      };
    },
  };
  configureAiBinding(binding);
  return calls;
}

afterEach(() => configureAiBinding(null));

function setup(ai: Record<string, unknown> = { provider: "cloudflare", receiptScanning: true }) {
  const t = createTestApp();
  ensureDefaultExpenseCategories(t.db);
  writeSettingsSection(t.db, "ai", ai);
  const sam = createTeamMemberRecord(
    t.db,
    { email: "sam@example.com", firstName: "Sam", role: "employee" },
    { status: "Active" },
  );
  createTeamMemberRecord(
    t.db,
    { email: "pat@example.com", firstName: "Pat", role: "employee" },
    { status: "Invited" },
  );
  const deliver = (email: Parameters<typeof ingestReceiptEmail>[1]) =>
    ingestReceiptEmail(t.services, email);
  const expenses = () =>
    t.sqlite.prepare("SELECT * FROM expenses ORDER BY id").all() as Array<Record<string, any>>;
  const drafts = () =>
    t.sqlite.prepare("SELECT * FROM expense_drafts ORDER BY id").all() as Array<
      Record<string, any>
    >;
  const fileCount = () =>
    (t.sqlite.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n;
  return { t, sam, deliver, expenses, drafts, fileCount };
}

describe("dmarcPassed", () => {
  const h = (value: string) => ({ key: "authentication-results", originalKey: "", value });
  const from = (value: string) => ({ key: "from", originalKey: "From", value });
  const sam = from("Sam Tester <sam@example.com>");

  it("trusts only the first Authentication-Results header, from Cloudflare's MX", () => {
    expect(dmarcPassed([h(CF_AUTH), sam])).toBe(true);
    expect(
      dmarcPassed([
        h("mx.cloudflare.net; dmarc=fail header.from=example.com"),
        h("mx.cloudflare.net; dmarc=pass header.from=example.com"),
        sam,
      ]),
    ).toBe(false);
    expect(dmarcPassed([h("evil.example.com; dmarc=pass header.from=example.com"), sam])).toBe(
      false,
    );
    expect(dmarcPassed([sam])).toBe(false);
  });

  it("needs the pass to be for the domain of the one From: address", () => {
    expect(dmarcPassed([h("mx.cloudflare.net; dmarc=pass"), sam])).toBe(false);
    expect(dmarcPassed([h("mx.cloudflare.net; dmarc=pass header.from=EXAMPLE.com"), sam])).toBe(
      true,
    );
    expect(dmarcPassed([h("mx.cloudflare.net; dmarc=pass header.from=example.org"), sam])).toBe(
      false,
    );
    // header.from of another result (DKIM's) doesn't count.
    expect(
      dmarcPassed([
        h(
          "mx.cloudflare.net; dkim=pass header.from=example.com; dmarc=pass header.from=example.org",
        ),
        sam,
      ]),
    ).toBe(false);
    expect(dmarcPassed([h(CF_AUTH)])).toBe(false);
    expect(dmarcPassed([h(CF_AUTH), from("sam@example.com, mallory@example.org")])).toBe(false);
    expect(dmarcPassed([h(CF_AUTH), sam, from("mallory@example.org")])).toBe(false);
  });
});

describe("receipts emailed in", () => {
  it("turns a team member's emailed receipt into a draft to review, not an expense", async () => {
    const { sam, deliver, expenses, drafts, t } = setup();
    const calls = fakeVision();
    const { msg, rejected } = message(mime({}));
    await handleReceiptEmail(msg, { deliver, inboxAddress: "receipts@books.example.com" });
    expect(rejected).toEqual([]);
    // The vision model reads the receipt (the categorizer may then ask Clef for a category).
    expect(calls[0]).toBe("@cf/meta/llama-4-scout-17b-16e-instruct");

    // Nothing reaches the books until someone reviews it.
    expect(expenses()).toHaveLength(0);
    const [draft] = drafts();
    expect(draft.staff_source_id).toBe(sam.userSourceId);
    expect(JSON.parse(draft.fields_json)).toMatchObject({
      vendor: "Acme Hardware",
      amount: "54.12",
      currencyCode: "USD",
      date: "2026-11-02",
      taxName1: "Sales tax",
      taxAmount1: "4.12",
    });
    expect(JSON.parse(draft.review_json)).toMatchObject({
      source: "email",
      provider: "cloudflare",
    });

    // Saving the reviewed draft creates the expense, with its tax and receipt, and drops the draft.
    t.setCookie(t.sessionCookie(sam.userSourceId));
    const call = opCaller(t);
    const list = await call("GET", "/api/expenses/drafts", "expenses.drafts.list");
    expect((list.json as { data: unknown[] }).data).toHaveLength(1);
    const res = await call(
      "POST",
      `/api/expenses/drafts/${draft.source_id}`,
      "expenses.drafts.save",
      { sourceId: draft.source_id, body: { vendor: "Acme Hardware Store" } },
    );
    expect(res.status).toBe(201);
    expect(drafts()).toHaveLength(0);
    const [exp] = expenses();
    expect(exp).toMatchObject({
      vendor: "Acme Hardware Store",
      amount: "54.12",
      currency_code: "USD",
      date: "2026-11-02",
      staff_source_id: sam.userSourceId,
      has_receipt: 1,
    });
    const tax = t.sqlite
      .prepare("SELECT tax_name, tax_amount FROM expense_taxes WHERE expense_source_id = ?")
      .get(exp.source_id);
    expect(tax).toEqual({ tax_name: "Sales tax", tax_amount: "4.12" });
  });

  it("keeps a draft to its sender: another employee can't see, save or discard it", async () => {
    const { deliver, drafts, expenses, t } = setup();
    fakeVision();
    await handleReceiptEmail(message(mime({})).msg, { deliver });
    const [draft] = drafts();
    const other = createTeamMemberRecord(
      t.db,
      { email: "lee@example.com", firstName: "Lee", role: "employee" },
      { status: "Active" },
    );
    t.setCookie(t.sessionCookie(other.userSourceId));
    const call = opCaller(t);
    const list = await call("GET", "/api/expenses/drafts", "expenses.drafts.list");
    expect((list.json as { data: unknown[] }).data).toHaveLength(0);
    const path = `/api/expenses/drafts/${draft.source_id}`;
    const save = await call("POST", path, "expenses.drafts.save", {
      sourceId: draft.source_id,
      body: {},
    });
    expect(save.status).toBe(404);
    const discard = await call("DELETE", path, "expenses.drafts.discard", {
      sourceId: draft.source_id,
    });
    expect(discard.status).toBe(404);
    expect(drafts()).toHaveLength(1);
    expect(expenses()).toHaveLength(0);
  });

  it("lets an employee discard their own draft without the Delete Records permission", async () => {
    const { sam, deliver, drafts, expenses, fileCount, t } = setup();
    fakeVision();
    await handleReceiptEmail(message(mime({})).msg, { deliver });
    const [draft] = drafts();
    const { createSession } = await import("../services/auth-store");
    // A manager sees everyone's expenses but can't delete records: only their own drafts.
    const manager = createTeamMemberRecord(
      t.db,
      { email: "mo@example.com", firstName: "Mo", role: "manager" },
      { status: "Active" },
    );
    t.setCookie(t.sessionCookie(manager.userSourceId));
    const path = `/api/expenses/drafts/${draft.source_id}`;
    const input = { sourceId: draft.source_id };
    expect((await opCaller(t)("DELETE", path, "expenses.drafts.discard", input)).status).toBe(404);
    expect(drafts()).toHaveLength(1);

    // The sender (an employee, who can't delete records) may discard it.
    t.setCookie(t.sessionCookie(sam.userSourceId));
    expect((await opCaller(t)("DELETE", path, "expenses.drafts.discard", input)).status).toBe(200);
    expect(drafts()).toHaveLength(0);
    expect(expenses()).toHaveLength(0);
    expect(fileCount()).toBe(1);
    // Other deletes still need the permission (their own expenses are theirs to delete; an
    // expense category isn't).
    expect(
      (
        await opCaller(t)("DELETE", "/api/resources/expenseCategories/1", "resources.delete", {
          resource: "expenseCategories",
          sourceId: "1",
        })
      ).status,
    ).toBe(403);
  });

  it("processes the same message only once", async () => {
    const { deliver, drafts } = setup();
    fakeVision();
    const raw = mime({ messageId: "same-id" });
    await handleReceiptEmail(message(raw).msg, { deliver });
    const again = message(raw);
    await handleReceiptEmail(again.msg, { deliver });
    expect(again.rejected).toEqual([]);
    expect(drafts()).toHaveLength(1);
  });

  it("stores the rest of a message that failed part way when it comes again", async () => {
    const { t, deliver, fileCount } = setup({});
    const email = {
      from: "sam@example.com",
      subject: "Two receipts",
      messageId: "two-files@example.com",
      attachments: [
        { filename: "a.png", bytes: PNG },
        { filename: "b.png", bytes: new Uint8Array([...PNG, 1]) },
      ],
    };
    const put = t.services.storage.put.bind(t.services.storage);
    let puts = 0;
    t.services.storage.put = (async (...args: Parameters<typeof put>) => {
      if (++puts === 2) throw new Error("Storage is unavailable");
      return put(...args);
    }) as typeof put;
    await expect(deliver(email)).rejects.toThrow("Storage is unavailable");
    expect(fileCount()).toBe(1);

    const again = await deliver(email);
    expect(again).toMatchObject({ ok: true, uploads: [expect.any(String)] });
    expect(fileCount()).toBe(2);
    // A third time, nothing is left to store.
    expect(await deliver(email)).toMatchObject({ ok: true, duplicate: true });
    expect(fileCount()).toBe(2);
  });

  it("keeps the receipt in Uploads when AI is off", async () => {
    const { deliver, drafts, fileCount } = setup({});
    const { msg, rejected } = message(mime({}));
    await handleReceiptEmail(msg, { deliver });
    expect(rejected).toEqual([]);
    expect(drafts()).toHaveLength(0);
    expect(fileCount()).toBe(1);
  });

  it("keeps the receipt in Uploads when no total could be read", async () => {
    const { deliver, drafts, fileCount } = setup();
    fakeVision({ vendor: "Smudged", total: null });
    await handleReceiptEmail(message(mime({})).msg, { deliver });
    expect(drafts()).toHaveLength(0);
    expect(fileCount()).toBe(1);
  });

  it("refuses strangers, invited members, forged senders, big mail and other addresses", async () => {
    const { deliver, drafts, fileCount } = setup();
    const calls = fakeVision();
    const cases: Array<
      [string, ReturnType<typeof message>, Parameters<typeof handleReceiptEmail>[1]]
    > = [
      ["stranger", message(mime({ from: "jane.roe@example.org" })), { deliver }],
      ["invited", message(mime({ from: "pat@example.com" })), { deliver }],
      [
        "dmarc fail",
        message(mime({ auth: "mx.cloudflare.net; spf=fail; dmarc=fail" })),
        { deliver },
      ],
      ["no auth header", message(mime({ auth: null })), { deliver }],
      [
        "dmarc pass for another domain",
        message(
          mime({ auth: CF_AUTH.replace("header.from=example.com", "header.from=example.org") }),
        ),
        { deliver },
      ],
      [
        "several From addresses",
        message(mime({ fromHeaders: ["From: sam@example.com, jane.roe@example.org"] })),
        { deliver, skipDmarc: true },
      ],
      [
        "two From headers",
        message(mime({ fromHeaders: ["From: sam@example.com", "From: jane.roe@example.org"] })),
        { deliver, skipDmarc: true },
      ],
      ["too large", message(mime({}), { rawSize: MAX_EMAIL_BYTES + 1 }), { deliver }],
      [
        "other address",
        message(mime({}), { to: "sales@books.example.com" }),
        { deliver, inboxAddress: "receipts@books.example.com" },
      ],
      ["no attachment", message(mime({ attachment: null })), { deliver }],
      [
        "not a receipt file",
        message(mime({ attachment: new TextEncoder().encode("<html></html>") })),
        { deliver },
      ],
    ];
    for (const [name, { msg, rejected }, deps] of cases) {
      await handleReceiptEmail(msg, deps);
      expect(rejected, name).toHaveLength(1);
    }
    expect(drafts()).toHaveLength(0);
    expect(fileCount()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("records messages from outsiders once a day, not once each", async () => {
    const { deliver, t } = setup();
    for (let i = 0; i < 5; i++) {
      const result = await deliver({
        from: "jane.roe@example.org",
        subject: "Hello",
        messageId: `<m-${i}@example.org>`,
        attachments: [{ filename: "receipt.png", bytes: PNG }],
      });
      expect(result.ok).toBe(false);
    }
    const rows = t.sqlite
      .prepare("SELECT COUNT(*) AS n FROM app_events WHERE type = 'receipts.email.rejected'")
      .get() as { n: number };
    expect(rows.n).toBe(1);
  });

  it("keeps the team's notifications in the bell however many outsiders write", async () => {
    const t = createTestApp();
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    t.services.recordEvent("recurring.error", "recurring", {
      profileSourceId: "rp-1",
      label: "Acme Inc.",
      message: "The template has no lines.",
    });
    // More than the bell reads, all newer than the real notice (from before the daily limit).
    const now = new Date().toISOString();
    const insert = t.sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES ('receipts.email.rejected', 'receipt-inbox', '{\"reason\":\"not-a-member\"}', ?)",
    );
    for (let i = 0; i < 5200; i++) insert.run(now);
    const bell = await t.request("GET", "/api/notifications");
    expect(bell.status).toBe(200);
    expect(JSON.stringify(bell.json.data)).toContain("The template has no lines.");
    t.close();
  });

  it("skips the DMARC check only when told to (local development)", async () => {
    const { deliver, drafts } = setup();
    fakeVision();
    const { msg, rejected } = message(mime({ auth: null }));
    await handleReceiptEmail(msg, { deliver, skipDmarc: true });
    expect(rejected).toEqual([]);
    expect(drafts()).toHaveLength(1);
  });

  it("rejects instead of throwing when delivery fails", async () => {
    const { msg, rejected } = message(mime({}));
    await handleReceiptEmail(msg, {
      deliver: async () => {
        throw new Error("Durable Object unavailable");
      },
    });
    expect(rejected).toHaveLength(1);
  });
});
