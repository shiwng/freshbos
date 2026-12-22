import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { estimates, files, invoices } from "../../db/schema";
import { writeSettingsSection } from "../settings-store";
import { createTeamMemberRecord } from "../services/auth-service";
import { createSession, SESSION_COOKIE_NAME } from "../services/auth-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

const apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  configureEmailBinding(null);
  while (apps.length) apps.pop()!.close();
});

const PDF = new TextEncoder().encode("%PDF-1.4\n% Acme Inc. scope of work\n%%EOF\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

async function setup() {
  const t = createTestApp();
  apps.push(t);
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  t.db
    .insert(invoices)
    .values({
      sourceId: "inv-1",
      invoiceNumber: "0001",
      status: "sent",
      amount: "100",
      rawJson: {},
    })
    .run();
  t.db
    .insert(invoices)
    .values({ sourceId: "inv-2", invoiceNumber: "0002", status: "sent", amount: "50", rawJson: {} })
    .run();
  t.db
    .insert(estimates)
    .values({ sourceId: "est-1", estimateNumber: "E1", status: "sent", amount: "10", rawJson: {} })
    .run();

  const raw = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (t.getCookie()) headers.set("Cookie", t.getCookie());
    return t.app.request(`https://books.example.com${path}`, { ...init, headers });
  };
  const upload = (path: string, bytes: Uint8Array, name: string) => {
    const form = new FormData();
    form.append("file", new File([bytes as BlobPart], name));
    return raw(path, { method: "POST", body: form });
  };
  const signInAs = (role: string) => {
    const member = createTeamMemberRecord(
      t.db,
      { email: `${role}@example.com`, firstName: role, role },
      { status: "Active" },
    );
    t.setCookie(t.sessionCookie(member.userSourceId));
  };
  return { t, raw, upload, signInAs };
}

describe("invoice and estimate attachments", () => {
  it("uploads, lists, downloads the same bytes and deletes", async () => {
    const { t, raw, upload } = await setup();
    const res = await upload("/api/invoices/inv-1/attachments", PDF, "Scope of work.pdf");
    expect(res.status).toBe(201);
    const added = ((await res.json()) as any).data;
    expect(added).toMatchObject({
      filename: "Scope of work.pdf",
      mediaType: "application/pdf",
      byteLength: PDF.byteLength,
    });
    expect(added).not.toHaveProperty("localPath");
    expect((await upload("/api/invoices/inv-1/attachments", PNG, "photo.png")).status).toBe(201);

    const listed = await t.request("GET", "/api/invoices/inv-1/attachments");
    expect(listed.status).toBe(200);
    expect(listed.json.data.map((a: any) => a.filename)).toEqual([
      "Scope of work.pdf",
      "photo.png",
    ]);
    // Another invoice has none.
    expect((await t.request("GET", "/api/invoices/inv-2/attachments")).json.data).toEqual([]);

    const dl = await raw(
      `/api/invoices/inv-1/attachments/${encodeURIComponent(added.fileSourceId)}`,
    );
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("application/pdf");
    expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(PDF);
    // The file can't be fetched through a different invoice.
    expect(
      (await raw(`/api/invoices/inv-2/attachments/${encodeURIComponent(added.fileSourceId)}`))
        .status,
    ).toBe(404);

    const storedKey = t.db.select().from(files).all()[0].localPath!;
    expect(await t.storage.get(storedKey)).not.toBeNull();
    const del = await t.request(
      "DELETE",
      `/api/invoices/inv-1/attachments/${encodeURIComponent(added.fileSourceId)}`,
    );
    expect(del.status).toBe(200);
    expect(
      (await t.request("GET", "/api/invoices/inv-1/attachments")).json.data.map(
        (a: any) => a.filename,
      ),
    ).toEqual(["photo.png"]);
    // The file row and its stored bytes are gone.
    expect(t.db.select().from(files).all()).toHaveLength(1);
    expect(await t.storage.get(storedKey)).toBeNull();
    expect(
      (
        await t.request(
          "DELETE",
          `/api/invoices/inv-1/attachments/${encodeURIComponent(added.fileSourceId)}`,
        )
      ).status,
    ).toBe(404);
  });

  it("refuses unsupported types, oversized files and unknown documents", async () => {
    const { upload } = await setup();
    const html = new TextEncoder().encode("<html><script>alert(1)</script></html>");
    expect((await upload("/api/invoices/inv-1/attachments", html, "x.pdf")).status).toBe(415);
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set(PDF);
    expect((await upload("/api/invoices/inv-1/attachments", big, "big.pdf")).status).toBe(413);
    expect((await upload("/api/invoices/nope/attachments", PDF, "a.pdf")).status).toBe(404);
    expect((await upload("/api/estimates/est-1/attachments", PDF, "a.pdf")).status).toBe(201);
  });

  it("are downloadable in the client portal only through the document's share token", async () => {
    const { t, raw, upload } = await setup();
    await upload("/api/invoices/inv-1/attachments", PDF, "terms.pdf");
    await upload("/api/estimates/est-1/attachments", PNG, "mockup.png");
    const invToken = (await t.request("GET", "/api/invoices/inv-1/share-link")).json.token;
    const otherToken = (await t.request("GET", "/api/invoices/inv-2/share-link")).json.token;
    const estToken = (await t.request("GET", "/api/estimates/est-1/share-link")).json.token;
    t.setCookie("");

    const portal = await t.request("GET", `/api/public/invoices/${invToken}`);
    expect(portal.status).toBe(200);
    expect(portal.json.data.attachments).toHaveLength(1);
    const att = portal.json.data.attachments[0];
    expect(att).toMatchObject({ filename: "terms.pdf", mediaType: "application/pdf" });
    expect(att).not.toHaveProperty("localPath");
    expect(att.url).toBe(
      `/api/public/invoices/${invToken}/attachments/${encodeURIComponent(att.id)}`,
    );

    const dl = await raw(att.url);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(PDF);

    // Without the right token: another invoice's token, a made-up token, or the signed-in URL.
    const id = encodeURIComponent(att.id);
    expect((await raw(`/api/public/invoices/${otherToken}/attachments/${id}`)).status).toBe(404);
    expect((await raw(`/api/public/invoices/not-a-token/attachments/${id}`)).status).toBe(404);
    expect((await raw(`/api/public/estimates/${invToken}/attachments/${id}`)).status).toBe(404);
    expect((await raw(`/api/invoices/inv-1/attachments/${id}`)).status).toBe(401);
    expect((await raw(`/api/files/${id}/content`)).status).toBe(401);
    expect(
      (await t.request("GET", `/api/public/invoices/${otherToken}`)).json.data.attachments,
    ).toEqual([]);

    const est = await t.request("GET", `/api/public/estimates/${estToken}`);
    expect(est.json.data.attachments.map((a: any) => a.filename)).toEqual(["mockup.png"]);
    const estDl = await raw(est.json.data.attachments[0].url);
    expect(estDl.status).toBe(200);
    expect(new Uint8Array(await estDl.arrayBuffer())).toEqual(PNG);

    // A deleted invoice's link stops working.
    t.db.update(invoices).set({ visibilityState: 1 }).run();
    expect((await raw(att.url)).status).toBe(404);
  });

  it("stream from R2 in the Worker on share links, never through one Durable Object call", async () => {
    const { t, raw, upload } = await setup();
    const big = new Uint8Array(1024 * 1024).fill(0x20);
    big.set(PDF);
    expect((await upload("/api/invoices/inv-1/attachments", big, "Large scope.pdf")).status).toBe(
      201,
    );
    expect((await upload("/api/estimates/est-1/attachments", big, "Large plan.pdf")).status).toBe(
      201,
    );
    const invToken = (await t.request("GET", "/api/invoices/inv-1/share-link")).json.token;
    const estToken = (await t.request("GET", "/api/estimates/est-1/share-link")).json.token;
    t.setCookie("");
    const urls = [
      (await t.request("GET", `/api/public/invoices/${invToken}`)).json.data.attachments[0].url,
      (await t.request("GET", `/api/public/estimates/${estToken}`)).json.data.attachments[0].url,
    ];
    // A FILES bucket for the Worker, backed by the objects the Durable Object wrote.
    const gets: string[] = [];
    t.backend.bindings = {
      FILES: {
        async get(key: string) {
          gets.push(key);
          const bytes = t.storage.objects.get(key);
          return bytes
            ? { body: new Blob([bytes as BlobPart]).stream(), size: bytes.byteLength }
            : null;
        },
      },
    };
    // Smaller than the file: the download works only if the bytes never go through an RPC.
    t.backend.rpcLimitBytes = 256 * 1024;
    for (const url of urls) {
      const dl = await raw(url);
      expect(dl.status).toBe(200);
      expect(dl.headers.get("cache-control")).toBe("private, no-store");
      expect(new Uint8Array(await dl.arrayBuffer())).toEqual(big);
    }
    expect(gets).toHaveLength(2);
  });

  it("follow invoice permissions, also through the generic files API", async () => {
    const { t, raw, upload, signInAs } = await setup();
    const added = (
      (await (await upload("/api/invoices/inv-1/attachments", PDF, "a.pdf")).json()) as any
    ).data;
    const id = encodeURIComponent(added.fileSourceId);

    // Employees have no invoices module: no listing, upload, download or delete, by any route.
    signInAs("employee");
    expect((await t.request("GET", "/api/invoices/inv-1/attachments")).status).toBe(403);
    expect((await upload("/api/invoices/inv-1/attachments", PDF, "b.pdf")).status).toBe(403);
    expect((await raw(`/api/invoices/inv-1/attachments/${id}`)).status).toBe(403);
    const fileList = await t.request("GET", "/api/files");
    expect(fileList.status).toBe(200);
    expect(fileList.json.data).toEqual([]);
    expect((await raw(`/api/files/${id}/content`)).status).toBe(404);
    expect((await t.request("GET", `/api/files/${id}`)).status).toBe(404);
    const form = new FormData();
    form.append("file", new File([PDF as BlobPart], "c.pdf"));
    form.append("entityType", "invoice");
    form.append("entitySourceId", "inv-1");
    expect((await raw("/api/files/upload", { method: "POST", body: form })).status).toBe(404);
    expect(t.db.select().from(files).all()).toHaveLength(1);
    // Receipt scanning can't read an invoice attachment either.
    expect(
      (await t.request("POST", "/api/expenses/scan-receipt", { fileSourceId: added.fileSourceId }))
        .status,
    ).toBe(404);

    // Accountants can read invoices but not change them.
    signInAs("accountant");
    expect((await t.request("GET", "/api/invoices/inv-1/attachments")).json.data).toHaveLength(1);
    expect((await raw(`/api/invoices/inv-1/attachments/${id}`)).status).toBe(200);
    expect((await upload("/api/invoices/inv-1/attachments", PDF, "b.pdf")).status).toBe(403);
    expect((await t.request("DELETE", `/api/invoices/inv-1/attachments/${id}`)).status).toBe(403);
  });

  it("are sent with the invoice email", async () => {
    const { t, upload } = await setup();
    const sent: Parameters<EmailBinding["send"]>[0][] = [];
    configureEmailBinding({
      send: vi.fn(async (m) => {
        sent.push(m);
        return { messageId: "<m1@example.com>" };
      }),
    });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "billing@example.com",
    });
    await upload("/api/invoices/inv-1/attachments", PNG, "photo.png");

    const send = (body: Record<string, unknown>) =>
      t.request("POST", "/api/resources/invoices/inv-1/actions/send_by_email", {
        to: "jane@example.com",
        ...body,
      });
    expect((await send({ attachPdf: true })).status).toBe(200);
    expect(sent[0].attachments?.map((a) => [a.filename, a.type])).toEqual([
      ["Invoice-0001.pdf", "application/pdf"],
      ["photo.png", "image/png"],
    ]);
    expect(new Uint8Array(sent[0].attachments![1].content.buffer)).toEqual(PNG);

    expect((await send({ attachPdf: true, includeAttachments: false })).status).toBe(200);
    expect(sent[1].attachments?.map((a) => a.filename)).toEqual(["Invoice-0001.pdf"]);

    expect((await send({ attachPdf: false, includeAttachments: true })).status).toBe(200);
    expect(sent[2].attachments?.map((a) => a.filename)).toEqual(["photo.png"]);
  });
});
