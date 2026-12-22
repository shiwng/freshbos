/**
 * Agreements clients e-sign (#361): templates and merge fields, signing in order with typed and
 * drawn signatures, the countersignature, the signed PDF and its audit trail, the tamper checks
 * (SHA-256 of the signed text and of the stored PDF), decline, void, expiry, reminders, the "when
 * signed" actions and permissions.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { agreementHashInput, sha256Hex } from "../../shared/agreements";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { ROLE_DEFINITIONS } from "../../shared/roles";
import { createTypedResource } from "../repositories/resources";
import { createSession } from "../services/auth-store";
import { createTeamMemberRecord } from "../services/auth-service";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import {
  AGREEMENTS_RETRY_MS,
  agreementsPendingAt,
  drawnSignatureHasInk,
  expiryAt,
  pdfFilename,
  runAgreementsStep,
} from "./agreements";
import type { AgreementDeps } from "./agreements";
import { readablePdf } from "../pdf-test-text";

/** A 1×1 PNG: a "drawing" with no real mark on it, which the server refuses. */
const BLANK_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** A greyscale PNG data URL, `width`×`height`, white with a dark stroke where `ink(x, y)`. */
async function pngDataUrl(width: number, height: number, ink: (x: number, y: number) => boolean) {
  const raw = new Uint8Array(height * (width + 1));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) raw[y * (width + 1) + 1 + x] = ink(x, y) ? 20 : 255;
  const idat = new Uint8Array(
    await new Response(
      new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate")),
    ).arrayBuffer(),
  );
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    return out;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, width);
  new DataView(ihdr.buffer).setUint32(4, height);
  ihdr.set([8, 0, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array()),
  ];
  return `data:image/png;base64,${Buffer.from(Buffer.concat(parts)).toString("base64")}`;
}

/** A drawn signature as the signature pad sends it: a stroke across a 600×160 canvas. */
let PNG = "";
/** The same canvas with a single dot. */
let DOT_PNG = "";
beforeAll(async () => {
  PNG = await pngDataUrl(600, 160, (x, y) => x > 40 && x < 400 && Math.abs(y - 80 - (x % 30)) < 3);
  DOT_PNG = await pngDataUrl(600, 160, (x, y) => x >= 300 && x < 303 && y >= 80 && y < 83);
});

type App = ReturnType<typeof createTestApp>;
let t: App;
let owner = "";
let sends: Array<{ to: string[]; subject: string; text: string; attachments: string[] }>;
let clientId = "";

const any = (v: unknown) => v as Record<string, any>;

beforeEach(async () => {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  owner = t.getCookie();
  sends = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sends.push({
        to: m.to,
        subject: m.subject,
        text: String(m.text ?? ""),
        attachments: (m.attachments ?? []).map((a: { filename: string }) => a.filename),
      });
      return { messageId: `<m${sends.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  clientId = any(
    createTypedResource(t.db, "clients", {
      organization: "Globex Corp",
      firstName: "Sam",
      lastName: "Client",
      email: "sam@example.com",
    }),
  ).sourceId;
});

afterEach(() => {
  configureEmailBinding(null);
  t.close();
});

function as(cookie: string) {
  t.setCookie(cookie);
  return t;
}

/** The signing link token from the last email sent to `email`. */
function tokenFor(email: string): string {
  const mail = [...sends].reverse().find((s) => s.to.includes(email) && s.text.includes("/sign/"));
  const m = mail ? /\/sign\/([A-Za-z0-9_-]+)/.exec(mail.text) : null;
  if (!m) throw new Error(`No signing link sent to ${email}`);
  return m[1];
}

async function draft(body: Record<string, unknown> = {}) {
  const res = await as(owner).request("POST", "/api/agreements", {
    title: "Services agreement with {{client.name}}",
    bodyHtml:
      "<p>{{client.name}} hires {{business.name}} for {{agreement.amount}}, from {{agreement.effective_date}}.</p>",
    clientSourceId: clientId,
    amount: "1500",
    currencyCode: "USD",
    effectiveDate: "2027-01-04",
    signers: [
      { name: "Sam Client", email: "sam@example.com" },
      { name: "Pat Partner", email: "pat@example.com" },
    ],
    ...body,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.data as Record<string, any>;
}

const sign = (
  token: string,
  signature: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) =>
  t.request("POST", `/api/public/agreements/${token}/sign`, {
    signature,
    consent: true,
    ...extra,
  });

describe("agreements", () => {
  it("fills merge fields when sent, signs in order (typed then drawn), countersigns and stores a signed PDF with its audit trail", async () => {
    const a = await draft({ signingOrder: true, requiresCountersign: true });
    expect(a.status).toBe("draft");
    expect(a.preview.html).toContain("Globex Corp hires Acme Inc. for $1,500.00");
    expect(a.agreementNumber).toBe("AGR-0001");

    const sent = await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    expect(sent.status, JSON.stringify(sent.json)).toBe(200);
    expect(sent.json.data.title).toBe("Services agreement with Globex Corp");
    expect(sent.json.data.contentHtml).toContain("January 4, 2027");
    const hash = sent.json.data.contentHash as string;
    expect(hash).toBe(
      await sha256Hex(agreementHashInput(sent.json.data.title, sent.json.data.contentHtml)),
    );
    // In order: only the first signer is emailed, and the link isn't kept in the email history.
    expect(sends.map((s) => s.to[0])).toEqual(["sam@example.com"]);
    expect(sends[0].subject).toBe("Please sign: Services agreement with Globex Corp");
    const stored = t.db.select().from(schema.sentEmails).all();
    expect(stored.every((e) => !String(e.body).includes("/sign/"))).toBe(true);

    // The second signer's link doesn't work before it's their turn: there isn't one yet.
    expect(() => tokenFor("pat@example.com")).toThrow();
    const sam = tokenFor("sam@example.com");
    t.setCookie("");
    const page = await t.request("GET", `/api/public/agreements/${sam}`);
    expect(page.status).toBe(200);
    expect(page.json.data.you).toMatchObject({ canSign: true, name: "Sam Client" });
    expect(page.json.data.agreement).toMatchObject({ intact: true, contentHash: hash });
    expect(JSON.stringify(page.json)).not.toContain("pat@example.com");
    await t.request("POST", `/api/public/agreements/${sam}/viewed`, {});

    // Consent and a name are required.
    expect(
      (await sign(sam, { type: "typed", text: "Sam Client" }, { consent: false })).status,
    ).toBe(400);
    expect(
      (await sign(sam, { type: "drawn", text: "Sam Client", image: "data:image/gif;base64,R0lG" }))
        .status,
    ).toBe(400);
    const s1 = await sign(sam, { type: "typed", text: "Sam Client" }, { contentHash: hash });
    expect(s1.status, JSON.stringify(s1.json)).toBe(200);
    expect((await sign(sam, { type: "typed", text: "Sam Client" })).status).toBe(409);

    // The next signer is emailed now.
    const pat = tokenFor("pat@example.com");
    const s2 = await sign(
      pat,
      { type: "drawn", text: "Pat Partner", image: PNG },
      { contentHash: hash },
    );
    expect(s2.status, JSON.stringify(s2.json)).toBe(200);

    let detail = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(detail.status).toBe("awaiting_countersign");
    expect(detail.signers.map((s: any) => [s.status, s.signature.type])).toEqual([
      ["signed", "typed"],
      ["signed", "drawn"],
    ]);

    const cs = await as(owner).request("POST", `/api/agreements/${a.sourceId}/countersign`, {
      signature: { type: "typed", text: "Jane Doe" },
      consent: true,
      contentHash: hash,
    });
    expect(cs.status, JSON.stringify(cs.json)).toBe(200);
    detail = cs.json.data;
    expect(detail.status).toBe("completed");
    expect(detail.signedPdfHash).toMatch(/^[0-9a-f]{64}$/);
    expect(detail.trail.map((e: any) => e.text)).toEqual([
      "Created by Jane Doe",
      "Sent to Sam Client <sam@example.com>",
      "Opened by Sam Client",
      "Signed by Sam Client (typed signature)",
      "Sent to Pat Partner <pat@example.com>",
      "Signed by Pat Partner (drawn signature)",
      "Everyone signed: waiting for the countersignature",
      "Countersigned by Jane Doe (typed signature)",
      "Completed: everyone signed",
    ]);

    // The signed PDF: stored in R2 with its SHA-256, emailed to both signers, downloadable by both sides.
    const key = `agreements/${a.sourceId}/signed.pdf`;
    const bytes = t.storage.objects.get(key)!;
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    expect(await sha256Hex(bytes)).toBe(detail.signedPdfHash);
    const pdfText = readablePdf(bytes);
    expect(pdfText).toContain(hash);
    expect(pdfText).toContain("AUDIT TRAIL");
    const completedMails = sends.filter((s) => s.subject.startsWith("Signed:"));
    expect(completedMails.map((s) => s.to[0]).sort()).toEqual([
      "pat@example.com",
      "sam@example.com",
    ]);
    expect(completedMails[0].attachments).toEqual(["Agreement-AGR-0001-signed.pdf"]);
    const own = await t.app.request(`https://books.example.com/api/agreements/${a.sourceId}/pdf`, {
      headers: { Cookie: owner },
    });
    expect(own.status).toBe(200);
    expect(await sha256Hex(new Uint8Array(await own.arrayBuffer()))).toBe(detail.signedPdfHash);
    const theirs = await t.app.request(
      `https://books.example.com/api/public/agreements/${pat}/pdf`,
    );
    expect(theirs.status).toBe(200);
    expect(theirs.headers.get("content-disposition")).toContain("Agreement-AGR-0001-signed.pdf");

    // Every step is in the audit log (app events).
    const types = t.db
      .select()
      .from(schema.appEvents)
      .all()
      .map((e) => e.type)
      .filter((x) => x.startsWith("agreements."));
    expect(types).toEqual(
      expect.arrayContaining([
        "agreements.create",
        "agreements.sent",
        "agreements.viewed",
        "agreements.signed",
        "agreements.awaiting_countersign",
        "agreements.countersigned",
        "agreements.completed",
      ]),
    );
  });

  it("gives a signer's link a PDF without the other signers' emails, signatures or audit trail before completion", async () => {
    const a = await draft({ signingOrder: true, requiresCountersign: true });
    const sent = await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const hash = sent.json.data.contentHash as string;
    const sam = tokenFor("sam@example.com");
    t.setCookie("");
    await t.request("POST", `/api/public/agreements/${sam}/viewed`, {});
    const signed = await sign(
      sam,
      { type: "drawn", text: "Sam Client", image: PNG },
      { contentHash: hash },
    );
    expect(signed.status, JSON.stringify(signed.json)).toBe(200);
    const pat = tokenFor("pat@example.com");
    const pdfOf = async (token: string) => {
      const res = await t.app.request(
        `https://books.example.com/api/public/agreements/${token}/pdf`,
      );
      expect(res.status).toBe(200);
      return new Uint8Array(await res.arrayBuffer());
    };
    const patText = readablePdf(await pdfOf(pat));
    expect(patText).toContain("Sam Client");
    expect(patText).not.toContain("sam@example.com");
    expect(patText).not.toContain("Signed by Sam Client");
    expect(patText).not.toContain("Opened by Sam Client");
    // Sam's drawn signature isn't in Pat's copy; it's in the owner's.
    const ownerPdf = await t.app.request(
      `https://books.example.com/api/agreements/${a.sourceId}/pdf`,
      { headers: { Cookie: owner } },
    );
    const full = readablePdf(new Uint8Array(await ownerPdf.arrayBuffer()));
    expect(full).toContain("sam@example.com");
    expect(full).toContain("Signed by Sam Client");
    expect(full.match(/\/Subtype\s*\/Image/g)?.length ?? 0).toBeGreaterThan(
      patText.match(/\/Subtype\s*\/Image/g)?.length ?? 0,
    );
  });

  it("refuses to sign text that changed after it was sent, and a stored PDF that changed", async () => {
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    const sent = (await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {})).json
      .data;
    const token = tokenFor("sam@example.com");
    t.setCookie("");

    // The page shows one text, the signer posts the fingerprint of another: refused.
    const wrong = await sign(
      token,
      { type: "typed", text: "Sam Client" },
      { contentHash: "0".repeat(64) },
    );
    expect(wrong.status).toBe(409);
    expect(wrong.json.code).toBe("content_changed");

    // The stored text is changed behind the fingerprint's back.
    t.sqlite
      .prepare("UPDATE agreements SET content_html = ? WHERE source_id = ?")
      .run("<p>Globex Corp owes everything.</p>", a.sourceId);
    const page = await t.request("GET", `/api/public/agreements/${token}`);
    expect(page.json.data.agreement.intact).toBe(false);
    expect(page.json.data.you.canSign).toBe(false);
    const tampered = await sign(
      token,
      { type: "typed", text: "Sam Client" },
      { contentHash: sent.contentHash },
    );
    expect(tampered.status).toBe(409);
    expect(tampered.json.code).toBe("content_changed");
    expect((await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data.intact).toBe(
      false,
    );

    // Put the text back: it signs, completes, and the stored PDF is checked when downloaded.
    t.sqlite
      .prepare("UPDATE agreements SET content_html = ? WHERE source_id = ?")
      .run(sent.contentHtml, a.sourceId);
    t.setCookie("");
    expect((await sign(token, { type: "typed", text: "Sam Client" })).status).toBe(200);
    const key = `agreements/${a.sourceId}/signed.pdf`;
    const pdf = t.storage.objects.get(key)!;
    t.storage.objects.set(key, new Uint8Array([...pdf.slice(0, -10), 1, 2, 3]));
    const res = await t.app.request(`https://books.example.com/api/public/agreements/${token}/pdf`);
    expect(res.status).toBe(409);
  });

  it("makes a missing signed PDF again only when it's the same file, and keeps its fingerprint", async () => {
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const token = tokenFor("sam@example.com");
    t.setCookie("");
    expect((await sign(token, { type: "typed", text: "Sam Client" })).status).toBe(200);
    const key = `agreements/${a.sourceId}/signed.pdf`;
    const pdf = t.storage.objects.get(key)!;
    const fingerprint = async () =>
      (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data.signedPdfHash;
    const download = () =>
      t.app.request(`https://books.example.com/api/public/agreements/${token}/pdf`);
    const signedHash = await sha256Hex(pdf);
    expect(await fingerprint()).toBe(signedHash);

    // Nothing it's made from has changed: the same file is made and stored again.
    t.storage.objects.delete(key);
    expect((await download()).status).toBe(200);
    expect(await sha256Hex(t.storage.objects.get(key)!)).toBe(signedHash);

    // The client's name, which the PDF shows, has changed since: a new file would be another one.
    await as(owner).request("PUT", `/api/resources/clients/${clientId}`, {
      organization: "Globex Holdings",
    });
    t.storage.objects.delete(key);
    const refused = await download();
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe("pdf_missing");
    expect(t.storage.objects.has(key)).toBe(false);
    expect(await fingerprint()).toBe(signedHash);
    // The agreement's page still shows what was signed, by whom and when.
    const page = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(page).toMatchObject({ status: "completed", intact: true });
    expect(page.contentHtml).toContain("Globex Corp hires Acme Inc. for $1,500.00");
    expect(page.signers[0]).toMatchObject({
      name: "Sam Client",
      status: "signed",
      signedAt: expect.any(String),
      signature: { type: "typed", text: "Sam Client" },
    });
    expect(page.trail.map((e: any) => e.text)).toContain("Signed by Sam Client (typed signature)");

    // The signed file is back in storage (from a backup): it's served again.
    t.storage.objects.set(key, pdf);
    expect((await download()).status).toBe(200);
  });

  it("won't send with an unknown merge field, and a sent agreement can't be edited", async () => {
    const a = await draft({ bodyHtml: "<p>Hello {{client.nmae}}</p>" });
    const res = await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    expect(res.status).toBe(400);
    expect(res.json.error).toContain("{{client.nmae}}");
    await as(owner).request("PUT", `/api/agreements/${a.sourceId}`, { bodyHtml: "<p>Hello</p>" });
    expect((await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {})).status).toBe(
      200,
    );
    const edit = await as(owner).request("PUT", `/api/agreements/${a.sourceId}`, {
      title: "Other",
    });
    expect(edit.status).toBe(409);
  });

  it("creates from a template, and lists templates", async () => {
    const tpl = await as(owner).request("POST", "/api/agreements/templates", {
      name: "Retainer",
      title: "Retainer for {{client.name}}",
      bodyHtml: "<p>Monthly {{recurring.amount}}</p><script>alert(1)</script>",
    });
    expect(tpl.status).toBe(201);
    expect(tpl.json.data.bodyHtml).not.toContain("script");
    const a = await as(owner).request("POST", "/api/agreements", {
      templateSourceId: tpl.json.data.sourceId,
      clientSourceId: clientId,
    });
    expect(a.json.data.title).toBe("Retainer for {{client.name}}");
    expect(a.json.data.preview.title).toBe("Retainer for Globex Corp");
    expect((await t.request("GET", "/api/agreements/templates")).json.data).toHaveLength(1);
  });

  it("a signer can decline with a reason; the business can void; drafts and voided ones can be deleted", async () => {
    const a = await draft();
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    const declined = await t.request(
      "POST",
      `/api/public/agreements/${tokenFor("pat@example.com")}/decline`,
      {
        reason: "Wrong amount",
      },
    );
    expect(declined.status).toBe(200);
    const d = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(d.status).toBe("declined");
    expect(d.signers[1]).toMatchObject({ status: "declined", declineReason: "Wrong amount" });
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(409);

    const b = await draft();
    await as(owner).request("POST", `/api/agreements/${b.sourceId}/send`, {});
    const before = sends.length;
    const voided = await as(owner).request("POST", `/api/agreements/${b.sourceId}/void`, {
      reason: "Sent by mistake",
    });
    expect(voided.json.data.status).toBe("voided");
    expect(sends.slice(before).map((s) => s.subject)).toEqual([
      "Cancelled: Services agreement with Globex Corp",
      "Cancelled: Services agreement with Globex Corp",
    ]);
    t.setCookie("");
    const page = await t.request("GET", `/api/public/agreements/${tokenFor("sam@example.com")}`);
    expect(page.json.data.agreement.status).toBe("voided");
    expect((await as(owner).request("DELETE", `/api/agreements/${b.sourceId}`)).status).toBe(200);
    t.setCookie("");
    expect(
      (await t.request("GET", `/api/public/agreements/${tokenFor("sam@example.com")}`)).status,
    ).toBe(404);
  });

  it("expires after the sign-by date and reminds signers who haven't signed", async () => {
    const a = await draft({ reminderDays: 2, expiresOn: "2099-01-31" });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const deps: AgreementDeps = {
      db: t.db,
      sqlite: t.sqlite,
      storage: t.storage,
      recordEvent: t.services.recordEvent,
      linkBase: "https://books.example.com",
    };
    const due = agreementsPendingAt(t.db)!;
    expect(due - Date.now()).toBeGreaterThan(1.9 * 86_400_000);
    const before = sends.length;
    await runAgreementsStep(deps, new Date(due + 1000));
    const reminders = sends.slice(before);
    expect(reminders.map((s) => s.subject)).toEqual([
      "Reminder: Services agreement with Globex Corp is waiting for your signature",
      "Reminder: Services agreement with Globex Corp is waiting for your signature",
    ]);
    expect(reminders[0].text).toContain("/sign/");
    // Not again until another two days have passed.
    await runAgreementsStep(deps, new Date(due + 2000));
    expect(sends.length).toBe(before + 2);

    t.db
      .update(schema.agreements)
      .set({ expiresOn: "2020-01-01" })
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .run();
    await runAgreementsStep(deps);
    const row = t.db
      .select()
      .from(schema.agreements)
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .get()!;
    expect(row.status).toBe("expired");
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(409);
  });

  it("knows when the next reminder is due with more than 100 agreements waiting", async () => {
    const a = await draft({ reminderDays: 2 });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const due = agreementsPendingAt(t.db);
    expect(due).not.toBeNull();
    const sent = t.db.select().from(schema.agreements).get()!;
    const signer = t.db.select().from(schema.agreementSigners).get()!;
    for (let i = 0; i < 100; i++) {
      const copy = { id: undefined, sourceId: `copy-${i}` };
      t.db
        .insert(schema.agreements)
        .values({ ...sent, ...copy, agreementNumber: `COPY-${i}` })
        .run();
      t.db
        .insert(schema.agreementSigners)
        .values({ ...signer, ...copy, agreementSourceId: copy.sourceId })
        .run();
    }
    expect(agreementsPendingAt(t.db)).toBe(due);
  });

  it("when signed, sends the linked draft invoice and activates the linked recurring template", async () => {
    const invoice = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: clientId,
        lines: [{ name: "First month", qty: 1, unitCost: 1500 }],
      }),
    );
    const template = any(
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: clientId,
        frequency: "m",
        status: "paused",
        lines: [{ name: "Retainer", qty: 1, unitCost: 1500 }],
      }),
    );
    const a = await draft({
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
      invoiceSourceId: invoice.sourceId,
      onSignedSendInvoice: true,
      recurringProfileSourceId: template.sourceId,
      onSignedActivateRecurring: true,
    });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    const d = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(d.onSignedResult).toMatchObject({ invoice: { ok: true }, recurring: { ok: true } });
    const inv = t.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.sourceId, invoice.sourceId))
      .get()!;
    expect(String(inv.status).toLowerCase()).not.toBe("draft");
    const rec = t.db
      .select()
      .from(schema.recurringProfiles)
      .where(eq(schema.recurringProfiles.sourceId, template.sourceId))
      .get()!;
    expect(rec.status).toBe("active");
    expect(sends.some((s) => s.to.includes("sam@example.com") && /invoice/i.test(s.subject))).toBe(
      true,
    );
  });

  it("doesn't email a linked invoice that was archived before the client signed", async () => {
    const invoice = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: clientId,
        lines: [{ name: "First month", qty: 1, unitCost: 1500 }],
      }),
    );
    const a = await draft({
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
      invoiceSourceId: invoice.sourceId,
      onSignedSendInvoice: true,
    });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const path = `/api/resources/invoices/${invoice.sourceId}`;
    expect((await as(owner).request("PUT", path, { visibilityState: 2 })).status).toBe(200);
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    expect(sends.some((s) => /invoice/i.test(s.subject))).toBe(false);
    const d = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(d.onSignedResult.invoice.ok).toBe(false);
    expect(d.onSignedResult.invoice.error).toMatch(/is archived.*Unarchive it first/);
  });

  it("doesn't email a linked invoice that was deleted before the client signed", async () => {
    const invoice = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: clientId,
        lines: [{ name: "First month", qty: 1, unitCost: 1500 }],
      }),
    );
    const a = await draft({
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
      invoiceSourceId: invoice.sourceId,
      onSignedSendInvoice: true,
    });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    await as(owner).request("DELETE", `/api/resources/invoices/${invoice.sourceId}`);
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    const d = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(d.onSignedResult).toMatchObject({
      invoice: { ok: false, error: "The invoice no longer exists." },
    });
    expect(sends.some((s) => /invoice/i.test(s.subject))).toBe(false);
  });
});

describe("a signed PDF that fails (#897)", () => {
  const deps = (): AgreementDeps => ({
    db: t.db,
    sqlite: t.sqlite,
    storage: t.storage,
    recordEvent: t.services.recordEvent,
    linkBase: "https://books.example.com",
  });
  const agreementRow = (sourceId: string) =>
    t.db.select().from(schema.agreements).where(eq(schema.agreements.sourceId, sourceId)).get()!;

  it("keeps the signature, then the alarm makes the PDF, emails it and runs the action, once", async () => {
    const invoice = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: clientId,
        lines: [{ name: "First month", qty: 1, unitCost: 1500 }],
      }),
    );
    const a = await draft({
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
      invoiceSourceId: invoice.sourceId,
      onSignedSendInvoice: true,
    });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const token = tokenFor("sam@example.com");

    // R2 fails while the last signature completes the agreement.
    const put = t.storage.put.bind(t.storage);
    const failing = vi.spyOn(t.storage, "put").mockImplementation(async (key, ...rest) => {
      if (String(key).endsWith("signed.pdf")) throw new Error("R2 is down");
      return put(key, ...rest);
    });
    const before = sends.length;
    t.setCookie("");
    const res = await sign(token, { type: "typed", text: "Sam Client" });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    let row = agreementRow(a.sourceId);
    expect(row.status).toBe("completed");
    expect(row.signedPdfKey).toBeNull();
    expect(row.onSignedResult).toBeNull();
    expect(sends.length).toBe(before);
    // Signing again is still refused: the signature is kept, not asked for twice.
    expect((await sign(token, { type: "typed", text: "Sam Client" })).status).toBe(409);
    // The alarm is due now, and while storage is still down it waits before trying again.
    const now = Date.now();
    expect(agreementsPendingAt(t.db, now)).toBe(now);
    const retryAt = await runAgreementsStep(deps());
    expect(retryAt! - Date.now()).toBeGreaterThan(AGREEMENTS_RETRY_MS - 5000);
    expect(agreementRow(a.sourceId).signedPdfKey).toBeNull();
    // The download says it's on its way rather than "not signed yet".
    const pending = await t.app.request(
      `https://books.example.com/api/agreements/${a.sourceId}/pdf`,
      { headers: { Cookie: owner } },
    );
    expect(pending.status).toBe(503);

    // Storage is back: the alarm finishes the agreement.
    failing.mockRestore();
    await runAgreementsStep(deps());
    row = agreementRow(a.sourceId);
    expect(row.signedPdfKey).toMatch(/signed\.pdf$/);
    expect(row.signedPdfHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.onSignedResult).toMatchObject({ invoice: { ok: true } });
    const mail = sends.slice(before);
    expect(mail.filter((m) => m.attachments.some((f) => f.endsWith("-signed.pdf")))).toHaveLength(
      1,
    );
    expect(mail.filter((m) => /invoice/i.test(m.subject))).toHaveLength(1);
    expect(agreementsPendingAt(t.db)).toBeNull();

    // Nothing runs twice.
    const after = sends.length;
    await runAgreementsStep(deps());
    expect(sends.length).toBe(after);
  });

  it("a retried finish doesn't email anyone the signed copy twice (#910)", async () => {
    const a = await draft();
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    expect(
      (await sign(tokenFor("pat@example.com"), { type: "typed", text: "Pat Partner" })).status,
    ).toBe(200);
    const signed = () => sends.filter((m) => m.subject.startsWith("Signed:")).map((m) => m.to[0]);
    expect(signed().sort()).toEqual(["pat@example.com", "sam@example.com"]);
    // The Worker stopped after the emails went out but before the finish was recorded.
    t.db
      .update(schema.agreements)
      .set({ onSignedResult: null })
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .run();
    expect(agreementsPendingAt(t.db)).not.toBeNull();
    await runAgreementsStep(deps());
    expect(agreementRow(a.sourceId).onSignedResult).not.toBeNull();
    expect(signed().sort()).toEqual(["pat@example.com", "sam@example.com"]);
    const history = t.db
      .select()
      .from(schema.sentEmails)
      .where(eq(schema.sentEmails.entitySourceId, a.sourceId))
      .all()
      .filter((e) => any(e.rawJson).kind === "completed");
    expect(history.map((e) => `${e.toEmail} ${e.status}`).sort()).toEqual([
      "pat@example.com sent",
      "sam@example.com sent",
    ]);
  });

  it("a completion email whose send was cut off isn't sent again (#910)", async () => {
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const token = tokenFor("sam@example.com");
    // The Worker stops while the completion email is being handed to the provider: it may have
    // gone out, so a retry must not send it again.
    class WorkerStopped extends Error {}
    const binding: EmailBinding = {
      send: vi.fn(async (m) => {
        if (String(m.subject).startsWith("Signed:")) throw new WorkerStopped();
        return { messageId: "<x@example.com>" };
      }),
    };
    configureEmailBinding(binding);
    t.setCookie("");
    expect((await sign(token, { type: "typed", text: "Sam Client" })).status).toBe(200);
    t.db
      .update(schema.agreements)
      .set({ onSignedResult: null })
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .run();
    const calls = (binding.send as ReturnType<typeof vi.fn>).mock.calls.length;
    await runAgreementsStep(deps());
    expect((binding.send as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls);
    expect(agreementRow(a.sourceId).onSignedResult).not.toBeNull();
  });

  it("a download finishes an agreement whose PDF wasn't stored", async () => {
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const token = tokenFor("sam@example.com");
    const put = t.storage.put.bind(t.storage);
    const failing = vi.spyOn(t.storage, "put").mockImplementation(async (key, ...rest) => {
      if (String(key).endsWith("signed.pdf")) throw new Error("R2 is down");
      return put(key, ...rest);
    });
    t.setCookie("");
    expect((await sign(token, { type: "typed", text: "Sam Client" })).status).toBe(200);
    failing.mockRestore();
    const before = sends.length;
    const pdf = await t.app.request(`https://books.example.com/api/agreements/${a.sourceId}/pdf`, {
      headers: { Cookie: owner },
    });
    expect(pdf.status).toBe(200);
    const row = agreementRow(a.sourceId);
    expect(row.signedPdfHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.onSignedResult).not.toBeNull();
    expect(sends.slice(before).filter((m) => m.attachments.length > 0)).toHaveLength(1);
  });
});

describe("agreement QA fixes (R5)", () => {
  const deps = (): AgreementDeps => ({
    db: t.db,
    sqlite: t.sqlite,
    storage: t.storage,
    recordEvent: t.services.recordEvent,
    linkBase: "https://books.example.com",
  });
  const signerRows = (agreementSourceId: string) =>
    t.db
      .select()
      .from(schema.agreementSigners)
      .where(eq(schema.agreementSigners.agreementSourceId, agreementSourceId))
      .all();

  it("expires at local midnight in the business timezone", () => {
    // America/New_York in December is UTC-5: the day after Dec 18 starts at 05:00 UTC.
    expect(expiryAt({ expiresOn: "2026-12-18" }, "America/New_York")).toBe(
      Date.UTC(2026, 11, 19, 5),
    );
    // In summer, UTC-4.
    expect(expiryAt({ expiresOn: "2026-07-01" }, "America/New_York")).toBe(Date.UTC(2026, 6, 2, 4));
    // Ahead of UTC: Auckland in December is UTC+13.
    expect(expiryAt({ expiresOn: "2026-12-18" }, "Pacific/Auckland")).toBe(
      Date.UTC(2026, 11, 18, 11),
    );
    expect(expiryAt({ expiresOn: "2027-02-30" }, "UTC")).toBeNull();
  });

  it("never asks the alarm to fire again straight away", async () => {
    // Signed-by today: before the fix, the alarm was set to UTC midnight, which in a timezone
    // behind UTC had passed while the business's day hadn't, and the alarm fired over and over.
    const a = await draft({ reminderDays: 1 });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(
      new Date(),
    );
    t.db
      .update(schema.agreements)
      .set({ expiresOn: today })
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .run();
    const before = Date.now();
    const next = await runAgreementsStep(deps());
    expect(next).not.toBeNull();
    expect(next!).toBeGreaterThan(before);
    expect(next!).toBe(Math.min(expiryAt({ expiresOn: today }, "America/New_York")!, next!));

    // A reminder that is due but can't go out (the step ran and it's still due) waits, too.
    t.db
      .update(schema.agreementSigners)
      .set({ sentAt: new Date(Date.now() - 3 * 86_400_000).toISOString() })
      .where(eq(schema.agreementSigners.agreementSourceId, a.sourceId))
      .run();
    const now = Date.now();
    expect(agreementsPendingAt(t.db, now, AGREEMENTS_RETRY_MS)).toBe(now + AGREEMENTS_RETRY_MS);
    configureEmailBinding({
      send: vi.fn(async () => {
        throw new Error("down");
      }),
    });
    const t0 = Date.now();
    const retry = await runAgreementsStep(deps());
    expect(retry!).toBeGreaterThan(t0);
  });

  it("refuses links to another client's invoice, estimate or recurring template", async () => {
    const other = any(
      createTypedResource(t.db, "clients", { organization: "Initech", email: "o@example.com" }),
    ).sourceId;
    const theirs = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: other,
        lines: [{ name: "Work", qty: 1, unitCost: 10 }],
      }),
    ).sourceId;
    const template = any(
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: other,
        frequency: "m",
        status: "paused",
        lines: [{ name: "Retainer", qty: 1, unitCost: 10 }],
      }),
    ).sourceId;
    const base = {
      title: "Links",
      bodyHtml: "<p>Text</p>",
      clientSourceId: clientId,
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    };
    let res = await as(owner).request("POST", "/api/agreements", {
      ...base,
      invoiceSourceId: theirs,
      onSignedSendInvoice: true,
    });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/another client/);
    res = await as(owner).request("POST", "/api/agreements", {
      ...base,
      recurringProfileSourceId: template,
    });
    expect(res.status).toBe(400);
    // Nothing was saved by the failed requests.
    expect(t.db.select().from(schema.agreements).all()).toHaveLength(0);

    // Linking this client's own invoice, then switching the client, is refused too.
    const mine = any(
      createTypedResource(t.db, "invoices", {
        clientSourceId: clientId,
        lines: [{ name: "Work", qty: 1, unitCost: 10 }],
      }),
    ).sourceId;
    const a = await draft({ invoiceSourceId: mine });
    res = await as(owner).request("PUT", `/api/agreements/${a.sourceId}`, {
      clientSourceId: other,
    });
    expect(res.status).toBe(400);
    // A draft invoice with no client can be linked.
    const loose = any(
      createTypedResource(t.db, "invoices", { lines: [{ name: "Work", qty: 1, unitCost: 10 }] }),
    ).sourceId;
    res = await as(owner).request("PUT", `/api/agreements/${a.sourceId}`, {
      invoiceSourceId: loose,
    });
    expect(res.status).toBe(200);
  });

  it("saves nothing when a create fails, and refuses impossible dates and amounts", async () => {
    const res = await as(owner).request("POST", "/api/agreements", {
      title: "Dupes",
      signers: [
        { name: "A", email: "a@example.com" },
        { name: "B", email: "A@example.com" },
      ],
    });
    expect(res.status).toBe(400);
    expect(t.db.select().from(schema.agreements).all()).toHaveLength(0);
    for (const body of [
      { expiresOn: "2027-02-30" },
      { effectiveDate: "2027-13-45" },
      { expiresOn: "not-a-date" },
      { amount: "-50" },
      { amount: "1e20" },
      { amount: "12.345" },
    ]) {
      const r = await as(owner).request("POST", "/api/agreements", { title: "Bad", ...body });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(t.db.select().from(schema.agreements).all()).toHaveLength(0);
    const ok = await draft({ expiresOn: "", effectiveDate: "2028-02-29", amount: "0" });
    expect(ok.agreementNumber).toBe("AGR-0001");
    expect(ok.expiresOn).toBeNull();
    expect(ok.effectiveDate).toBe("2028-02-29");
  });

  it("fills {{recurring.frequency}} in words and {{agreement.title}} with the filled title", async () => {
    const template = any(
      createTypedResource(t.db, "recurringProfiles", {
        clientSourceId: clientId,
        frequency: "m",
        status: "paused",
        lines: [{ name: "Retainer", qty: 1, unitCost: 10 }],
      }),
    ).sourceId;
    const a = await draft({
      recurringProfileSourceId: template,
      bodyHtml: "<p>{{agreement.title}}: billed {{recurring.frequency}}.</p>",
    });
    expect(a.preview.html).toContain("Services agreement with Globex Corp: billed monthly.");
    const fr = await draft({
      language: "fr",
      recurringProfileSourceId: template,
      bodyHtml: "<p>{{recurring.frequency}}</p>",
    });
    expect(fr.preview.html).toContain("mensuel");

    // Duplicating a sent agreement starts from the title as written, merge fields and all.
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const copy = await as(owner).request("POST", `/api/agreements/${a.sourceId}/duplicate`, {});
    expect(copy.json.data.title).toBe("Services agreement with {{client.name}}");
  });

  it("throttles reminders sent by hand, and they don't use up the automatic ones", async () => {
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const remind = () => as(owner).request("POST", `/api/agreements/${a.sourceId}/remind`, {});
    // The invite just went out.
    expect((await remind()).status).toBe(429);
    t.db
      .update(schema.agreementSigners)
      .set({ sentAt: new Date(Date.now() - 2 * 3_600_000).toISOString() })
      .where(eq(schema.agreementSigners.agreementSourceId, a.sourceId))
      .run();
    const before = sends.length;
    expect((await remind()).status).toBe(200);
    expect((await remind()).status).toBe(429);
    expect(sends.length).toBe(before + 1);
    expect(signerRows(a.sourceId)[0].reminderCount).toBe(0);
  });

  it("records a signature once when the same signer submits twice at the same moment", async () => {
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    const token = tokenFor("sam@example.com");
    const results = await Promise.all([
      sign(token, { type: "drawn", text: "Sam Client", image: PNG }),
      sign(token, { type: "typed", text: "Sam Client" }),
    ]);
    expect(results.map((r) => r.status).sort((x, y) => x - y)).toEqual([200, 409]);
    const signed = t.sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM agreement_events WHERE agreement_source_id = ? AND action = 'signed'",
      )
      .get(a.sourceId) as { n: number };
    expect(signed.n).toBe(1);
  });

  it("refuses a drawn signature far bigger than the pad makes, without decoding it", async () => {
    // Inked, so only its size refuses it: decoding 2000×2000 pixels takes tens of megabytes.
    const huge = await pngDataUrl(2000, 2000, (x, y) => x > 40 && x < 1800 && Math.abs(y - x) < 3);
    expect(await drawnSignatureHasInk(huge)).toBe(false);
    const wide = await pngDataUrl(4000, 160, (x, y) => x > 40 && x < 400 && Math.abs(y - 80) < 3);
    expect(await drawnSignatureHasInk(wide)).toBe(false);
    expect(await drawnSignatureHasInk(PNG)).toBe(true);
  });

  it("refuses a blank or tiny drawn signature", async () => {
    expect(await drawnSignatureHasInk(PNG)).toBe(true);
    expect(await drawnSignatureHasInk(BLANK_PNG)).toBe(false);
    expect(await drawnSignatureHasInk(DOT_PNG)).toBe(false);
    const a = await draft({
      requiresCountersign: true,
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    const token = tokenFor("sam@example.com");
    for (const image of [BLANK_PNG, DOT_PNG]) {
      const r = await sign(token, { type: "drawn", text: "Sam Client", image });
      expect(r.status).toBe(400);
      expect(r.json.code).toBe("signature_invalid");
    }
    expect((await sign(token, { type: "drawn", text: "Sam Client", image: PNG })).status).toBe(200);
    const cs = await as(owner).request("POST", `/api/agreements/${a.sourceId}/countersign`, {
      signature: { type: "drawn", text: "Owner Person", image: BLANK_PNG },
      consent: true,
    });
    expect(cs.status).toBe(400);
  });

  it("hides agreement emails from members without Estimates, and names the agreement in notifications", async () => {
    const m = createTeamMemberRecord(
      t.db,
      { email: "accountant@example.com", firstName: "Ada", role: "accountant" },
      { status: "Active" },
    );
    const accountant = t.sessionCookie(m.userSourceId);
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    const agreementEmails = (rows: Array<Record<string, unknown>>) =>
      rows.filter((r) => (r.entityType ?? r.entity_type) === "agreement");
    expect(agreementEmails((await as(owner).request("GET", "/api/emails")).json.data)).toHaveLength(
      1,
    );
    expect(
      agreementEmails((await as(accountant).request("GET", "/api/emails")).json.data),
    ).toHaveLength(0);

    t.setCookie("");
    const declined = await t.request(
      "POST",
      `/api/public/agreements/${tokenFor("sam@example.com")}/decline`,
      { reason: "Too expensive" },
    );
    expect(declined.status).toBe(200);
    const notes = (await as(owner).request("GET", "/api/notifications")).json.data as Array<
      Record<string, any>
    >;
    const note = notes.find((n) => n.type === "agreements.declined");
    expect(note).toMatchObject({
      title: "Sam Client declined AGR-0001 (Services agreement with Globex Corp)",
      message: "Too expensive",
      linkUrl: `/agreements/${a.sourceId}`,
    });
    const forAccountant = (await as(accountant).request("GET", "/api/notifications")).json
      .data as Array<Record<string, any>>;
    expect(forAccountant.some((n) => String(n.type).startsWith("agreements."))).toBe(false);
  });

  it("refuses to send an agreement with no text or only blank markup", async () => {
    for (const bodyHtml of [
      "",
      "   ",
      "<p><br></p>",
      "<p>&nbsp;</p>",
      "<p>{{client.address}}</p>",
    ]) {
      const a = await draft({
        bodyHtml,
        signers: [{ name: "Sam Client", email: "sam@example.com" }],
      });
      const res = await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
      expect(res.status, `bodyHtml=${JSON.stringify(bodyHtml)}`).toBe(400);
      expect(res.json.error).toBe("Write the agreement first.");
    }
  });
});

describe("agreement permissions", () => {
  const perms = (role: keyof typeof ROLE_DEFINITIONS) => ROLE_DEFINITIONS[role];

  it("reads with Estimates, changes with Create Invoices, countersigns as owner or admin", () => {
    const check = (role: keyof typeof ROLE_DEFINITIONS, method: string, path: string) =>
      checkApiEndpointPermission(method, path, perms(role)).allowed;
    expect(check("manager", "GET", "/api/agreements")).toBe(true);
    expect(check("manager", "POST", "/api/agreements")).toBe(true);
    expect(check("manager", "POST", "/api/agreements/agr-1/send")).toBe(true);
    expect(check("manager", "POST", "/api/agreements/agr-1/resend-completion")).toBe(true);
    expect(check("manager", "POST", "/api/agreements/agr-1/countersign")).toBe(false);
    expect(check("admin", "POST", "/api/agreements/agr-1/countersign")).toBe(true);
    for (const role of ["accountant", "employee", "contractor"] as const) {
      expect(check(role, "GET", "/api/agreements")).toBe(false);
      expect(check(role, "POST", "/api/agreements")).toBe(false);
      expect(check(role, "POST", "/api/agreements/agr-1/resend-completion")).toBe(false);
    }
    const readOnly = {
      ...perms("manager"),
      capabilities: { ...perms("manager").capabilities, canCreateInvoices: false },
    };
    expect(
      checkApiEndpointPermission("POST", "/api/agreements/agr-1/resend-completion", readOnly)
        .allowed,
    ).toBe(false);
  });

  it("is enforced on the API", async () => {
    const member = (email: string, role: "manager" | "employee") => {
      const m = createTeamMemberRecord(
        t.db,
        { email, firstName: "Sam", role },
        { status: "Active" },
      );
      return t.sessionCookie(m.userSourceId);
    };
    const manager = member("manager@example.com", "manager");
    const employee = member("employee@example.com", "employee");
    const a = await draft({
      requiresCountersign: true,
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    });
    expect((await as(employee).request("GET", "/api/agreements")).status).toBe(403);
    expect((await as(employee).request("POST", "/api/agreements", { title: "x" })).status).toBe(
      403,
    );
    expect((await as(manager).request("GET", "/api/agreements")).status).toBe(200);
    expect(
      (await as(manager).request("POST", `/api/agreements/${a.sourceId}/send`, {})).status,
    ).toBe(200);
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    const cs = await as(manager).request("POST", `/api/agreements/${a.sourceId}/countersign`, {
      signature: { type: "typed", text: "Sam Manager" },
      consent: true,
    });
    expect(cs.status).toBe(403);
    // Signing links can't be used to read anything in the app.
    t.setCookie("");
    expect((await t.request("GET", `/api/agreements/${a.sourceId}`)).status).toBe(401);
  });
});

describe("agreement PDF file names", () => {
  it("are in the agreement's language, in plain ASCII", () => {
    const row = (language: string | null) =>
      ({ language, agreementNumber: "AGR-0047" }) as Parameters<typeof pdfFilename>[0];
    expect(pdfFilename(row("fr"), true)).toBe("Contrat-AGR-0047-signe.pdf");
    expect(pdfFilename(row("de"), false)).toBe("Vereinbarung-AGR-0047.pdf");
    expect(pdfFilename(row(null), true)).toBe("Agreement-AGR-0047-signed.pdf");
    // No Latin letters: English.
    expect(pdfFilename(row("ru"), true)).toBe("Agreement-AGR-0047-signed.pdf");
  });
});

describe("resending failed completion emails (#934)", () => {
  const deps = (): AgreementDeps => ({
    db: t.db,
    sqlite: t.sqlite,
    storage: t.storage,
    recordEvent: t.services.recordEvent,
    linkBase: "https://books.example.com",
  });
  const agreementRow = (sourceId: string) =>
    t.db.select().from(schema.agreements).where(eq(schema.agreements.sourceId, sourceId)).get()!;

  it("resends a failed completion email, updates email history and activity log, and keeps the alarm from auto-retrying", async () => {
    let failSam = true;
    configureEmailBinding({
      send: vi.fn(async (m) => {
        if (String(m.subject).startsWith("Signed:") && m.to.includes("sam@example.com") && failSam)
          throw new Error("Temporary provider outage");
        sends.push({
          to: m.to,
          subject: m.subject,
          text: String(m.text ?? ""),
          attachments: (m.attachments ?? []).map((a: { filename: string }) => a.filename),
        });
        return { messageId: `<m${sends.length}@example.com>` };
      }),
    });

    const a = await draft();
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    expect(
      (await sign(tokenFor("pat@example.com"), { type: "typed", text: "Pat Partner" })).status,
    ).toBe(200);

    const before = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    const sam = before.signers.find((s: any) => s.email === "sam@example.com");
    const pat = before.signers.find((s: any) => s.email === "pat@example.com");
    expect(sam.completionEmail).toMatchObject({
      status: "failed",
      detail: expect.stringContaining("Temporary provider outage"),
    });
    expect(pat.completionEmail).toMatchObject({ status: "sent" });

    // Even when the alarm retries an unfinished agreement, failed completion emails are never
    // retried automatically (#928).
    failSam = false;
    t.db
      .update(schema.agreements)
      .set({ onSignedResult: null })
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .run();
    const sentBeforeAlarm = sends.length;
    await runAgreementsStep(deps());
    expect(sends.length).toBe(sentBeforeAlarm);

    // Refuses to resend for a signer who already received the signed copy.
    const alreadySent = await as(owner).request(
      "POST",
      `/api/agreements/${a.sourceId}/resend-completion`,
      { signerSourceId: pat.sourceId },
    );
    expect(alreadySent.status).toBe(409);
    expect(alreadySent.json.code).toBe("completion_already_sent");

    // Staff manually resends Sam's failed completion email.
    const resent = await as(owner).request(
      "POST",
      `/api/agreements/${a.sourceId}/resend-completion`,
      { signerSourceId: sam.sourceId },
    );
    expect(resent.status, JSON.stringify(resent.json)).toBe(200);
    expect(resent.json.delivered).toBe(true);
    const updatedSam = resent.json.data.signers.find((s: any) => s.sourceId === sam.sourceId);
    expect(updatedSam.completionEmail).toMatchObject({ status: "sent" });

    // Signed copy email with PDF attachment went out to Sam.
    const samSigned = sends.filter(
      (m) => m.to.includes("sam@example.com") && m.subject.startsWith("Signed:"),
    );
    expect(samSigned).toHaveLength(1);
    expect(samSigned[0].attachments.some((f) => f.endsWith("-signed.pdf"))).toBe(true);

    // Email history keeps the original failed row AND records the manual resend row.
    const history = t.db
      .select()
      .from(schema.sentEmails)
      .where(eq(schema.sentEmails.entitySourceId, a.sourceId))
      .all()
      .filter((e) => any(e.rawJson).kind === "completed" && e.toEmail === "sam@example.com");
    expect(history.map((e) => e.status)).toEqual(["failed", "sent"]);
    expect(history[0].sourceId).toBe(`email-agreement-completed-${a.sourceId}-${sam.sourceId}`);
    expect(any(history[1].rawJson).manual_resend).toBe(true);
    expect(any(history[1].rawJson).signer_source_id).toBe(sam.sourceId);

    // Agreement events and activity log record the manual resend.
    const agEvents = t.db
      .select()
      .from(schema.agreementEvents)
      .where(eq(schema.agreementEvents.agreementSourceId, a.sourceId))
      .all();
    expect(
      agEvents.some((e) => e.action === "completion_resent" && e.signerSourceId === sam.sourceId),
    ).toBe(true);
    const appEvents = t.db
      .select()
      .from(schema.appEvents)
      .all()
      .filter((e) => e.type === "agreements.completion_resent");
    expect(appEvents).toHaveLength(1);
    expect(any(appEvents[0].payloadJson)).toMatchObject({
      sourceId: a.sourceId,
      signerSourceId: sam.sourceId,
      email: "sam@example.com",
      delivered: true,
    });

    // Once resent successfully, another resend is refused.
    const second = await as(owner).request(
      "POST",
      `/api/agreements/${a.sourceId}/resend-completion`,
      { signerSourceId: sam.sourceId },
    );
    expect(second.status).toBe(409);
    expect(second.json.code).toBe("completion_already_sent");

    // Alarm still never resends automatically.
    t.db
      .update(schema.agreements)
      .set({ onSignedResult: null })
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .run();
    const afterResend = sends.length;
    await runAgreementsStep(deps());
    expect(sends.length).toBe(afterResend);
  });

  it("lets staff resend a completion email that was interrupted mid-send", async () => {
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    const sam = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data
      .signers[0];
    // Simulate a Worker cut off mid-send: the row was left in "sending" and finish hasn't run again.
    t.db
      .update(schema.sentEmails)
      .set({ status: "sending" })
      .where(
        eq(schema.sentEmails.sourceId, `email-agreement-completed-${a.sourceId}-${sam.sourceId}`),
      )
      .run();
    t.db
      .update(schema.agreements)
      .set({ onSignedResult: null })
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .run();

    const before = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(before.signers[0].completionEmail).toMatchObject({
      status: "failed",
      detail: expect.stringMatching(/interrupted while sending/i),
    });

    const resent = await as(owner).request(
      "POST",
      `/api/agreements/${a.sourceId}/resend-completion`,
      { signerSourceId: sam.sourceId },
    );
    expect(resent.status, JSON.stringify(resent.json)).toBe(200);
    expect(resent.json.data.signers[0].completionEmail).toMatchObject({ status: "sent" });

    // Running the alarm afterwards finishes onSignedResult without sending another email.
    const countBeforeAlarm = sends.length;
    await runAgreementsStep(deps());
    expect(sends.length).toBe(countBeforeAlarm);
    expect(agreementRow(a.sourceId).onSignedResult).not.toBeNull();
  });

  it("returns 502 and keeps failed status when a manual resend fails again", async () => {
    let failCompletion = true;
    configureEmailBinding({
      send: vi.fn(async (m) => {
        if (String(m.subject).startsWith("Signed:") && failCompletion)
          throw new Error("Provider rejected message");
        sends.push({
          to: m.to,
          subject: m.subject,
          text: String(m.text ?? ""),
          attachments: (m.attachments ?? []).map((a: { filename: string }) => a.filename),
        });
        return { messageId: `<m${sends.length}@example.com>` };
      }),
    });

    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    const sam = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data
      .signers[0];

    const failedAgain = await as(owner).request(
      "POST",
      `/api/agreements/${a.sourceId}/resend-completion`,
      { signerSourceId: sam.sourceId },
    );
    expect(failedAgain.status).toBe(502);
    expect(failedAgain.json.code).toBe("email_delivery_failed");

    const afterFail = (await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data;
    expect(afterFail.signers[0].completionEmail).toMatchObject({
      status: "failed",
      detail: expect.stringContaining("Provider rejected message"),
    });

    // Once the provider recovers, staff can resend successfully.
    failCompletion = false;
    const recovered = await as(owner).request(
      "POST",
      `/api/agreements/${a.sourceId}/resend-completion`,
      { signerSourceId: sam.sourceId },
    );
    expect(recovered.status).toBe(200);
    expect(recovered.json.data.signers[0].completionEmail).toMatchObject({ status: "sent" });
  });

  it("refuses resend for non-completed agreements, unknown signers, and callers without permission or Client Access", async () => {
    const a = await draft({ signers: [{ name: "Sam Client", email: "sam@example.com" }] });
    const draftSigner = a.signers[0];

    // Draft -> 409
    expect(
      (
        await as(owner).request("POST", `/api/agreements/${a.sourceId}/resend-completion`, {
          signerSourceId: draftSigner.sourceId,
        })
      ).status,
    ).toBe(409);

    // Sent (not completed yet) -> 409
    await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    expect(
      (
        await as(owner).request("POST", `/api/agreements/${a.sourceId}/resend-completion`, {
          signerSourceId: draftSigner.sourceId,
        })
      ).status,
    ).toBe(409);

    // Complete with a failed completion email.
    let failCompletion = true;
    configureEmailBinding({
      send: vi.fn(async (m) => {
        if (String(m.subject).startsWith("Signed:") && failCompletion)
          throw new Error("Temporary bounce");
        sends.push({
          to: m.to,
          subject: m.subject,
          text: String(m.text ?? ""),
          attachments: (m.attachments ?? []).map((att: { filename: string }) => att.filename),
        });
        return { messageId: `<m${sends.length}@example.com>` };
      }),
    });
    t.setCookie("");
    expect(
      (await sign(tokenFor("sam@example.com"), { type: "typed", text: "Sam Client" })).status,
    ).toBe(200);
    failCompletion = false;

    // Signer not on this agreement -> 404
    expect(
      (
        await as(owner).request("POST", `/api/agreements/${a.sourceId}/resend-completion`, {
          signerSourceId: "ags-does-not-exist",
        })
      ).status,
    ).toBe(404);

    // Employee / Accountant -> 403
    const employee = createTeamMemberRecord(
      t.db,
      { email: "emp-resend@example.com", firstName: "Eli", role: "employee" },
      { status: "Active" },
    );
    expect(
      (
        await as(t.sessionCookie(employee.userSourceId)).request(
          "POST",
          `/api/agreements/${a.sourceId}/resend-completion`,
          { signerSourceId: draftSigner.sourceId },
        )
      ).status,
    ).toBe(403);

    // Manager restricted via Client Access to a different client -> 404
    const otherClient = String(
      (
        createTypedResource(t.db, "clients", {
          organization: "Initech Corp",
          firstName: "Lee",
          email: "lee@example.com",
        }) as Record<string, unknown>
      ).sourceId,
    );
    const manager = createTeamMemberRecord(
      t.db,
      { email: "mgr-resend@example.com", firstName: "Morgan", role: "manager" },
      { status: "Active" },
    );
    const restrictedRes = await as(owner).request("PUT", `/api/team-members/${manager.sourceId}`, {
      clientAccess: { mode: "specific", clientIds: [otherClient] },
    });
    expect(restrictedRes.status).toBe(200);
    expect(
      (
        await as(t.sessionCookie(manager.userSourceId)).request(
          "POST",
          `/api/agreements/${a.sourceId}/resend-completion`,
          { signerSourceId: draftSigner.sourceId },
        )
      ).status,
    ).toBe(404);

    // Granting Client Access to this agreement's client lets the manager resend -> 200
    const grantedRes = await as(owner).request("PUT", `/api/team-members/${manager.sourceId}`, {
      clientAccess: { mode: "specific", clientIds: [clientId] },
    });
    expect(grantedRes.status).toBe(200);
    expect(
      (
        await as(t.sessionCookie(manager.userSourceId)).request(
          "POST",
          `/api/agreements/${a.sourceId}/resend-completion`,
          { signerSourceId: draftSigner.sourceId },
        )
      ).status,
    ).toBe(200);
  });

  it("refuses blank or whitespace-only template names and agreement titles (#1074)", async () => {
    // Blank template name on create is refused (never defaults to "Untitled template").
    for (const body of [{}, { name: "" }, { name: "   " }]) {
      const res = await as(owner).request("POST", "/api/agreements/templates", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error).toMatch(/template name/i);
    }
    expect((await as(owner).request("GET", "/api/agreements/templates")).json.data).toHaveLength(0);

    // Editing a template to blank name is refused and keeps its existing name.
    const tpl = await as(owner).request("POST", "/api/agreements/templates", {
      name: "MSA Template",
      bodyHtml: "<p>Standard terms.</p>",
    });
    expect(tpl.status).toBe(201);
    expect(tpl.json.data.title).toBe("MSA Template");
    const badEdit = await as(owner).request(
      "PUT",
      `/api/agreements/templates/${tpl.json.data.sourceId}`,
      { name: "   ", title: "MSA", bodyHtml: "<p>Updated.</p>" },
    );
    expect(badEdit.status).toBe(400);
    expect(badEdit.json.error).toMatch(/template name/i);
    expect((await as(owner).request("GET", "/api/agreements/templates")).json.data[0].name).toBe(
      "MSA Template",
    );

    // Blank agreement title on create is refused (never defaults to "Agreement").
    for (const body of [
      {},
      { title: "" },
      { title: "   " },
      { templateSourceId: tpl.json.data.sourceId, title: "   " },
    ]) {
      const res = await as(owner).request("POST", "/api/agreements", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error).toMatch(/agreement title/i);
    }
    expect((await as(owner).request("GET", "/api/agreements")).json.data).toHaveLength(0);

    // Updating a draft's title to blank is refused and keeps its existing title.
    const a = await draft({ title: "Design contract" });
    const badUpdate = await as(owner).request("PUT", `/api/agreements/${a.sourceId}`, {
      title: "   ",
    });
    expect(badUpdate.status).toBe(400);
    expect(badUpdate.json.error).toMatch(/agreement title/i);
    expect((await as(owner).request("GET", `/api/agreements/${a.sourceId}`)).json.data.title).toBe(
      "Design contract",
    );

    // A legacy draft stored with a blank title cannot be sent.
    t.db
      .update(schema.agreements)
      .set({ title: "   " })
      .where(eq(schema.agreements.sourceId, a.sourceId))
      .run();
    const badSend = await as(owner).request("POST", `/api/agreements/${a.sourceId}/send`, {});
    expect(badSend.status).toBe(400);
    expect(badSend.json.error).toMatch(/agreement title/i);
  });

  it("lists and restores soft-deleted agreements and templates, keeping revoked links dead (#1089)", async () => {
    // 1. Draft agreement: delete -> appears in deleted list -> restore -> send -> sign.
    const d = await draft({
      title: "Restorable draft",
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    });
    expect((await as(owner).request("DELETE", `/api/agreements/${d.sourceId}`)).status).toBe(200);
    expect((await as(owner).request("GET", "/api/agreements")).json.data).toHaveLength(0);
    const deletedList = await as(owner).request("GET", "/api/agreements?deleted=1");
    expect(deletedList.status).toBe(200);
    expect(deletedList.json.data).toHaveLength(1);
    expect(deletedList.json.data[0].sourceId).toBe(d.sourceId);
    expect(deletedList.json.data[0].deletedAt).toBeTruthy();

    const restoredDraft = await as(owner).request(
      "POST",
      `/api/agreements/${d.sourceId}/restore`,
      {},
    );
    expect(restoredDraft.status).toBe(200);
    expect(restoredDraft.json.data.deletedAt).toBeNull();
    expect(restoredDraft.json.data.status).toBe("draft");
    expect((await as(owner).request("GET", "/api/agreements?deleted=1")).json.data).toHaveLength(0);
    expect((await as(owner).request("GET", "/api/agreements")).json.data).toHaveLength(1);

    // Restored draft can be sent with a fresh signing link and completed.
    expect((await as(owner).request("POST", `/api/agreements/${d.sourceId}/send`, {})).status).toBe(
      200,
    );
    const freshToken = tokenFor("sam@example.com");
    t.setCookie("");
    expect((await sign(freshToken, { type: "typed", text: "Sam Client" })).status).toBe(200);

    // 2. Voided agreement: delete revokes signer link; restore brings back record without re-enabling old link.
    const v = await draft({
      title: "Voided contract",
      signers: [{ name: "Pat Partner", email: "pat@example.com" }],
    });
    expect((await as(owner).request("POST", `/api/agreements/${v.sourceId}/send`, {})).status).toBe(
      200,
    );
    const oldToken = tokenFor("pat@example.com");
    expect(
      (
        await as(owner).request("POST", `/api/agreements/${v.sourceId}/void`, {
          reason: "Superseded",
        })
      ).status,
    ).toBe(200);
    expect((await as(owner).request("DELETE", `/api/agreements/${v.sourceId}`)).status).toBe(200);
    const restoredVoided = await as(owner).request(
      "POST",
      `/api/agreements/${v.sourceId}/restore`,
      {},
    );
    expect(restoredVoided.status).toBe(200);
    expect(restoredVoided.json.data.status).toBe("voided");
    expect(restoredVoided.json.data.deletedAt).toBeNull();
    // Old revoked signing link stays dead even after restore.
    t.setCookie("");
    expect((await t.request("GET", `/api/public/agreements/${oldToken}`)).status).toBe(404);
    // Restored voided agreement can still be duplicated into a fresh draft.
    const dup = await as(owner).request("POST", `/api/agreements/${v.sourceId}/duplicate`, {});
    expect(dup.status).toBe(201);
    expect(dup.json.data.status).toBe("draft");

    // 3. Templates: delete -> appears in deleted templates -> restore -> back in active templates.
    const tpl = await as(owner).request("POST", "/api/agreements/templates", {
      name: "NDA Template",
      title: "Mutual NDA",
      bodyHtml: "<p>Confidentiality terms.</p>",
    });
    expect(tpl.status).toBe(201);
    const tplId = tpl.json.data.sourceId;
    expect((await as(owner).request("DELETE", `/api/agreements/templates/${tplId}`)).status).toBe(
      200,
    );
    expect((await as(owner).request("GET", "/api/agreements/templates")).json.data).toHaveLength(0);
    const deletedTpls = await as(owner).request("GET", "/api/agreements/templates?deleted=1");
    expect(deletedTpls.status).toBe(200);
    expect(deletedTpls.json.data).toHaveLength(1);
    expect(deletedTpls.json.data[0].sourceId).toBe(tplId);

    const restoredTpl = await as(owner).request(
      "POST",
      `/api/agreements/templates/${tplId}/restore`,
      {},
    );
    expect(restoredTpl.status).toBe(200);
    expect(restoredTpl.json.data.deletedAt).toBeNull();
    expect((await as(owner).request("GET", "/api/agreements/templates")).json.data).toHaveLength(1);
    expect(
      (await as(owner).request("GET", "/api/agreements/templates?deleted=1")).json.data,
    ).toHaveLength(0);
  });

  it("enforces role permissions and client access scope when listing or restoring deleted agreements (#1089)", async () => {
    const a = await draft({ title: "Scoped draft" });
    expect((await as(owner).request("DELETE", `/api/agreements/${a.sourceId}`)).status).toBe(200);
    const tpl = await as(owner).request("POST", "/api/agreements/templates", {
      name: "Scoped template",
      bodyHtml: "<p>Terms.</p>",
    });
    expect(
      (await as(owner).request("DELETE", `/api/agreements/templates/${tpl.json.data.sourceId}`))
        .status,
    ).toBe(200);

    // Employee without Estimates module -> 403 on restore and deleted list.
    const employee = createTeamMemberRecord(
      t.db,
      { email: "emp-restore@example.com", firstName: "Eli", role: "employee" },
      { status: "Active" },
    );
    expect(
      (await as(t.sessionCookie(employee.userSourceId)).request("GET", "/api/agreements?deleted=1"))
        .status,
    ).toBe(403);
    expect(
      (
        await as(t.sessionCookie(employee.userSourceId)).request(
          "POST",
          `/api/agreements/${a.sourceId}/restore`,
          {},
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await as(t.sessionCookie(employee.userSourceId)).request(
          "POST",
          `/api/agreements/templates/${tpl.json.data.sourceId}/restore`,
          {},
        )
      ).status,
    ).toBe(403);

    // Manager restricted to another client cannot see or restore this client's deleted agreement.
    const otherClient = String(
      (
        createTypedResource(t.db, "clients", {
          organization: "Initech Corp",
          firstName: "Lee",
          email: "lee@example.com",
        }) as Record<string, unknown>
      ).sourceId,
    );
    const manager = createTeamMemberRecord(
      t.db,
      { email: "mgr-restore@example.com", firstName: "Morgan", role: "manager" },
      { status: "Active" },
    );
    expect(
      (
        await as(owner).request("PUT", `/api/team-members/${manager.sourceId}`, {
          clientAccess: { mode: "specific", clientIds: [otherClient] },
        })
      ).status,
    ).toBe(200);
    const mgrDeleted = await as(t.sessionCookie(manager.userSourceId)).request(
      "GET",
      "/api/agreements?deleted=1",
    );
    expect(mgrDeleted.status).toBe(200);
    expect(mgrDeleted.json.data).toHaveLength(0);
    expect(
      (
        await as(t.sessionCookie(manager.userSourceId)).request(
          "POST",
          `/api/agreements/${a.sourceId}/restore`,
          {},
        )
      ).status,
    ).toBe(404);

    // Granting access to the client lets the manager list and restore it (and restore templates).
    expect(
      (
        await as(owner).request("PUT", `/api/team-members/${manager.sourceId}`, {
          clientAccess: { mode: "specific", clientIds: [clientId] },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await as(t.sessionCookie(manager.userSourceId)).request(
          "POST",
          `/api/agreements/${a.sourceId}/restore`,
          {},
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await as(t.sessionCookie(manager.userSourceId)).request(
          "POST",
          `/api/agreements/templates/${tpl.json.data.sourceId}/restore`,
          {},
        )
      ).status,
    ).toBe(200);
  });
});
