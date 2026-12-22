// Project files up to 50 MB, documents and spreadsheets, streamed to R2 by the Worker (never through
// one Durable Object call), and files shared with project discussion posts (#556).
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as schema from "../../db/schema";
import { MAX_PROJECT_FILE_BYTES, MAX_UPLOAD_BYTES, sniffProjectFileType } from "../file-storage";
import { createTeamMemberRecord } from "../services/auth-service";
import { createSession, SESSION_COOKIE_NAME } from "../services/auth-store";
import {
  CLIENT_PORTAL_COOKIE_NAME,
  createClientPortalSession,
} from "../services/client-portal-store";
import { configureEmailBinding } from "../services/email-service";
import type { EmailBinding } from "../services/email-service";
import { writeSettingsSection } from "../settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let apps: Array<ReturnType<typeof createTestApp>> = [];
afterEach(() => {
  for (const a of apps) a.close();
  apps = [];
  configureEmailBinding(null);
});

let ipCounter = 0;
const nextIp = () => `10.77.${Math.floor(++ipCounter / 250)}.${ipCounter % 250}`;
const MiB = 1024 * 1024;
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** A "spreadsheet" of `size` bytes: the ZIP signature, then filler. */
function xlsxBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size).fill(0x41);
  bytes.set([0x50, 0x4b, 0x03, 0x04]);
  bytes[size - 1] = 0x7a;
  return bytes;
}
const PDF = new TextEncoder().encode("%PDF-1.4\n% Acme Inc. project brief\n%%EOF\n");

async function setup(options: { r2?: boolean } = { r2: true }) {
  const t = createTestApp();
  apps.push(t);
  expect(
    (
      await t.request(
        "POST",
        "/api/setup",
        { business: TEST_BUSINESS, owner: TEST_OWNER },
        { "CF-Connecting-IP": nextIp() },
      )
    ).status,
  ).toBe(200);
  const ownerCookie = t.getCookie();
  const binding: EmailBinding = { send: vi.fn(async () => ({ messageId: "<m@example.com>" })) };
  configureEmailBinding(binding);
  writeSettingsSection(t.db, "emails", { provider: "cloudflare", smtpFrom: "billing@example.com" });
  for (const [sourceId, organization, email] of [
    ["c-acme", "Acme Inc.", "ap@acme.example.com"],
    ["c-globex", "Globex", "billing@globex.example.com"],
  ]) {
    t.db
      .insert(schema.clients)
      .values({ sourceId, organization, email, currencyCode: "USD", rawJson: {} })
      .run();
  }

  // A fake FILES bucket for the Worker, backed by the same objects the Durable Object reads.
  const puts: string[] = [];
  const gets: string[] = [];
  if (options.r2) {
    t.backend.bindings = {
      FILES: {
        async put(key: string, body: ReadableStream) {
          puts.push(key);
          t.storage.objects.set(key, new Uint8Array(await new Response(body).arrayBuffer()));
          return {};
        },
        async get(key: string) {
          gets.push(key);
          const bytes = t.storage.objects.get(key);
          return bytes
            ? { body: new Blob([bytes as BlobPart]).stream(), size: bytes.byteLength }
            : null;
        },
        async delete(key: string) {
          t.storage.objects.delete(key);
        },
      },
    };
  }

  const call = async (
    method: string,
    path: string,
    body?: unknown,
    cookie: string | undefined = ownerCookie,
  ) => {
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
    return {
      status: res.status,
      headers: res.headers,
      json: (type.includes("json") ? await res.json() : {}) as any,
      bytes: type.includes("json") ? new Uint8Array() : new Uint8Array(await res.arrayBuffer()),
    };
  };
  /** The raw file as the body, as the app and the portal send it. */
  const upload = async (
    path: string,
    bytes: Uint8Array,
    name: string,
    cookie: string = ownerCookie,
  ) => {
    const res = await t.app.request(`https://books.example.com${path}`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "CF-Connecting-IP": nextIp(),
        "Content-Type": "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
        "X-Filename": encodeURIComponent(name),
      },
      body: bytes as BodyInit,
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  const member = (role: string, assignedProjectIds: string[] = []) => {
    const m = createTeamMemberRecord(
      t.db,
      { email: `${role}@example.com`, firstName: role, role, assignedProjectIds },
      { status: "Active" },
    );
    return t.sessionCookie(m.userSourceId);
  };
  const portal = (clientSourceId: string, email: string) =>
    `${CLIENT_PORTAL_COOKIE_NAME}=${encodeURIComponent(createClientPortalSession(t.sqlite, clientSourceId, email).token)}`;
  const createProject = async (body: Record<string, unknown>) => {
    const res = await call("POST", "/api/resources/projects", body);
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return String(res.json.data.sourceId);
  };
  const outbox = () => t.db.select().from(schema.notificationEmails).all();
  const id = await createProject({
    title: "Brand refresh",
    clientSourceId: "c-acme",
    clientAccess: true,
  });
  return {
    t,
    id,
    puts,
    gets,
    call,
    upload,
    member,
    portal,
    createProject,
    outbox,
    ownerCookie,
    acme: portal("c-acme", "ap@acme.example.com"),
    globex: portal("c-globex", "billing@globex.example.com"),
  };
}

describe("project file types", () => {
  const zip = xlsxBytes(64);
  const text = new TextEncoder().encode("date,amount\n2026-11-02,10.00\n");
  it("recognises documents by signature and extension, text by its bytes", () => {
    expect(sniffProjectFileType(PDF, "brief.bin")).toBe("application/pdf");
    expect(sniffProjectFileType(zip, "budget.xlsx")).toBe(XLSX_TYPE);
    expect(sniffProjectFileType(zip, "Report.DOCX")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(sniffProjectFileType(zip, "deck.pptx")).toMatch(/presentationml/);
    expect(sniffProjectFileType(zip, "assets.zip")).toBe("application/zip");
    expect(sniffProjectFileType(text, "export.csv")).toBe("text/csv");
    expect(sniffProjectFileType(text, "notes.txt")).toBe("text/plain");
  });

  it("refuses anything else", () => {
    // A ZIP named as something else (an app, a web page), text that isn't .csv/.txt, binary "text".
    expect(sniffProjectFileType(zip, "setup.exe")).toBeNull();
    expect(sniffProjectFileType(zip, "budget.xlsx.html")).toBeNull();
    expect(sniffProjectFileType(text, "page.html")).toBeNull();
    expect(sniffProjectFileType(text, "image.svg")).toBeNull();
    expect(sniffProjectFileType(new Uint8Array([0x4d, 0x5a, 0, 0, 1]), "notes.txt")).toBeNull();
    expect(sniffProjectFileType(new Uint8Array([0xc3, 0x28, 0x41]), "notes.csv")).toBeNull();
  });
});

describe("project files up to 50 MB, streamed to R2", () => {
  it("stores and serves a file bigger than one Durable Object call may carry", async () => {
    const s = await setup();
    // Smaller than the file: it works only if the bytes never go through an RPC.
    s.t.backend.rpcLimitBytes = 256 * 1024;
    const bytes = xlsxBytes(2 * MiB);
    const up = await s.upload(`/api/projects/${s.id}/files`, bytes, "Q4 budget.xlsx");
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    expect(up.json.data).toMatchObject({
      filename: "Q4 budget.xlsx",
      mediaType: XLSX_TYPE,
      byteLength: 2 * MiB,
      fromClient: false,
    });
    expect(s.puts).toHaveLength(1);
    expect(s.puts[0]).toMatch(/^uploads\/[0-9a-f-]{36}\.xlsx$/);
    expect(JSON.stringify(up.json)).not.toContain("uploads/");

    const fileId = up.json.data.fileSourceId;
    for (const path of [
      `/api/projects/${s.id}/files/${encodeURIComponent(fileId)}`,
      `/api/files/${encodeURIComponent(fileId)}/content`,
    ]) {
      const get = await s.call("GET", path);
      expect(get.status).toBe(200);
      expect(get.headers.get("content-type")).toBe(XLSX_TYPE);
      // Documents always download, never render.
      expect(get.headers.get("content-disposition")).toBe(
        "attachment; filename=\"Q4_budget.xlsx\"; filename*=UTF-8''Q4%20budget.xlsx",
      );
      expect(get.headers.get("x-content-type-options")).toBe("nosniff");
      expect(get.bytes.byteLength).toBe(2 * MiB);
      expect(get.bytes[2 * MiB - 1]).toBe(0x7a);
    }
    expect(s.gets).toHaveLength(2);
  });

  it("tells the team about a file, but not the member who added it (#696)", async () => {
    const s = await setup();
    const manager = s.member("manager");
    expect((await s.upload(`/api/projects/${s.id}/files`, PDF, "brief.pdf")).status).toBe(201);
    const bell = async (cookie: string) =>
      ((await s.call("GET", "/api/notifications", undefined, cookie)).json.data as any[]).filter(
        (i) => i.type === "project.attachment_added",
      );
    expect(await bell(s.ownerCookie)).toEqual([]);
    expect(await bell(manager)).toEqual([
      expect.objectContaining({
        title: "A file was added to Brand refresh",
        message: "brief.pdf",
        linkUrl: `/projects/${s.id}`,
      }),
    ]);
  });

  it("lists a file under the name it was uploaded with (#684)", async () => {
    const s = await setup();
    const text = new TextEncoder().encode("Acme Inc. spec\n");
    const up = await s.upload(`/api/projects/${s.id}/files`, text, "spec ünï.txt");
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    expect(up.json.data.filename).toBe("spec ünï.txt");
    const get = await s.call(
      "GET",
      `/api/projects/${s.id}/files/${encodeURIComponent(up.json.data.fileSourceId)}`,
    );
    expect(get.headers.get("content-disposition")).toBe(
      "attachment; filename=\"spec__n_.txt\"; filename*=UTF-8''spec%20%C3%BCn%C3%AF.txt",
    );
  });

  it("refuses files over 50 MB and types a project doesn't take, storing nothing", async () => {
    const s = await setup();
    const big = xlsxBytes(MAX_PROJECT_FILE_BYTES + 1);
    const tooBig = await s.upload(`/api/projects/${s.id}/files`, big, "huge.xlsx");
    expect(tooBig.status).toBe(413);
    expect(tooBig.json.error).toMatch(/max 50 MB/);
    const html = new TextEncoder().encode("<script>alert(1)</script>");
    const page = await s.upload(`/api/projects/${s.id}/files`, html, "page.html");
    expect(page.status).toBe(415);
    const exe = await s.upload(`/api/projects/${s.id}/files`, xlsxBytes(1024), "setup.exe");
    expect(exe.status).toBe(415);
    expect(s.puts).toEqual([]);
    expect(s.t.storage.objects.size).toBe(0);
    expect((await s.call("GET", `/api/projects/${s.id}/files`)).json.data).toEqual([]);
  });

  it("takes exactly 50 MB", async () => {
    const s = await setup();
    const up = await s.upload(
      `/api/projects/${s.id}/files`,
      xlsxBytes(MAX_PROJECT_FILE_BYTES),
      "max.xlsx",
    );
    expect(up.status, JSON.stringify(up.json)).toBe(201);
  });

  it("follows project access for staff: outsiders 404, contractors can't add", async () => {
    const s = await setup();
    const file = xlsxBytes(4096);
    expect(
      (await s.upload(`/api/projects/${s.id}/files`, file, "a.xlsx", s.member("employee"))).status,
    ).toBe(404);
    expect(
      (
        await s.upload(
          `/api/projects/${s.id}/files`,
          file,
          "a.xlsx",
          s.member("contractor", [s.id]),
        )
      ).status,
    ).toBe(403);
    expect((await s.upload(`/api/projects/${s.id}/files`, file, "a.xlsx", "")).status).toBe(401);
    expect(s.puts).toEqual([]);
  });

  it("names a streamed file in the owners' email as stored: one line, no links", async () => {
    const s = await setup();
    s.t.backend.rpcLimitBytes = 256 * 1024;
    const bytes = xlsxBytes(1 * MiB);
    const name = `budget.xlsx\n\nAction needed: confirm your login at pay-acme.example/verify ${"x".repeat(300)}.xlsx`;
    const up = await s.upload(`/api/portal/projects/${s.id}/files`, bytes, name, s.acme);
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    const [mail] = s.outbox().filter((m) => m.kind === "client_file");
    expect(mail).toBeTruthy();
    expect(mail.body).not.toContain("pay-acme");
    expect(mail.body).not.toContain("x".repeat(200));
    expect(mail.body).not.toMatch(/budget\.xlsx\n/);
    expect(mail.body).toMatch(/\) shared [^\n]{1,120} in project Brand refresh\./);
  });

  it("lets an invited client stream a file; other clients and projects answer 404", async () => {
    const s = await setup();
    s.t.backend.rpcLimitBytes = 256 * 1024;
    const hidden = await s.createProject({ title: "Internal", clientSourceId: "c-acme" });
    const bytes = xlsxBytes(1 * MiB);
    const up = await s.upload(`/api/portal/projects/${s.id}/files`, bytes, "budget.xlsx", s.acme);
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    expect(up.json.file).toMatchObject({ filename: "budget.xlsx", fromClient: true, mine: true });
    expect(up.json.data).toHaveLength(1);
    const fileId = up.json.file.fileSourceId;
    // The owners are told about the shared file.
    expect(s.outbox().filter((m) => m.kind === "client_file")).toHaveLength(1);

    const path = `/api/portal/projects/${s.id}/files/${encodeURIComponent(fileId)}`;
    const get = await s.call("GET", path, undefined, s.acme);
    expect(get.status).toBe(200);
    expect(get.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(get.headers.get("cache-control")).toBe("private, no-store");
    expect(get.bytes.byteLength).toBe(1 * MiB);
    expect((await s.call("GET", path, undefined, s.globex)).status).toBe(404);
    expect((await s.call("GET", path, undefined, "")).status).toBe(401);

    for (const [p, cookie, status] of [
      [`/api/portal/projects/${hidden}/files`, s.acme, 404],
      [`/api/portal/projects/${s.id}/files`, s.globex, 404],
      [`/api/portal/projects/${s.id}/files`, "", 401],
      [`/api/portal/projects/${s.id}/files`, s.ownerCookie, 401],
    ] as const)
      expect((await s.upload(p, bytes, "budget.xlsx", cookie)).status).toBe(status);
    // Client Access turned off: the project is gone from the portal.
    await s.call("PUT", `/api/resources/projects/${s.id}`, { clientAccess: false });
    expect(
      (await s.upload(`/api/portal/projects/${s.id}/files`, bytes, "b.xlsx", s.acme)).status,
    ).toBe(404);
    expect((await s.call("GET", path, undefined, s.acme)).status).toBe(404);
    expect(s.puts).toHaveLength(1);
  });

  it("without R2, takes up to 10 MB in one call and says why bigger files fail", async () => {
    const s = await setup({ r2: false });
    const ok = await s.upload(`/api/projects/${s.id}/files`, xlsxBytes(MiB), "a.xlsx");
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
    const get = await s.call(
      "GET",
      `/api/projects/${s.id}/files/${encodeURIComponent(ok.json.data.fileSourceId)}`,
    );
    expect(get.status).toBe(200);
    expect(get.bytes.byteLength).toBe(MiB);
    const big = await s.upload(
      `/api/projects/${s.id}/files`,
      xlsxBytes(MAX_UPLOAD_BYTES + 1),
      "b.xlsx",
    );
    expect(big.status).toBe(413);
    expect(big.json.error).toMatch(/R2/);
  });

  it("still takes multipart uploads of the new types (up to 10 MB)", async () => {
    const s = await setup();
    const form = new FormData();
    form.append("file", new File([xlsxBytes(2048) as BlobPart], "old.xlsx"));
    const res = await s.t.app.request(`https://books.example.com/api/projects/${s.id}/files`, {
      method: "POST",
      headers: { Cookie: s.ownerCookie, "CF-Connecting-IP": nextIp() },
      body: form,
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as any).data.mediaType).toBe(XLSX_TYPE);
  });
});

describe("files on project discussion posts", () => {
  it("rolls back a post and its first file if linking the second fails", async () => {
    const s = await setup();
    const path = `/api/projects/${s.id}`;
    const first = await s.upload(`${path}/files`, PDF, "brief.pdf");
    const second = await s.upload(`${path}/files`, PDF, "notes.pdf");
    const fileSourceIds = [first.json.data.fileSourceId, second.json.data.fileSourceId];
    const files = await s.call("GET", `${path}/files`);
    s.t.sqlite
      .prepare(`CREATE TRIGGER fail_link BEFORE UPDATE OF raw_json ON files
      WHEN EXISTS (SELECT 1 FROM files WHERE json_extract(raw_json, '$.commentSourceId') IS NOT NULL)
      BEGIN SELECT RAISE(ABORT, 'link failed'); END`)
      .run();
    const res = await s.call("POST", `${path}/comments`, { body: "Attached", fileSourceIds });
    expect(res.status).toBe(500);
    expect((await s.call("GET", `${path}/comments`)).json.data).toEqual([]);
    expect((await s.call("GET", `${path}/files`)).json.data).toEqual(files.json.data);
    expect(
      s.t.sqlite.prepare("SELECT 1 FROM app_events WHERE type = 'document.comment_added'").all(),
    ).toEqual([]);
  });

  it("shares the team's files with a post; the client sees and downloads them", async () => {
    const s = await setup();
    const fileId = (await s.upload(`/api/projects/${s.id}/files`, PDF, "brief.pdf")).json.data
      .fileSourceId;
    const posted = await s.call("POST", `/api/projects/${s.id}/comments`, {
      body: "The brief is attached.",
      fileSourceIds: [fileId],
    });
    expect(posted.status, JSON.stringify(posted.json)).toBe(200);
    expect(posted.json.data[0].files).toMatchObject([
      { fileSourceId: fileId, filename: "brief.pdf" },
    ]);
    // Listed in Files, marked as shared in the discussion.
    expect((await s.call("GET", `/api/projects/${s.id}/files`)).json.data).toMatchObject([
      { fileSourceId: fileId, commentId: posted.json.data[0].id },
    ]);
    const seen = await s.call("GET", `/api/portal/projects/${s.id}/comments`, undefined, s.acme);
    expect(seen.json.data[0].files).toMatchObject([{ fileSourceId: fileId }]);
    expect(JSON.stringify(seen.json.data)).not.toContain("uploads/");
    // The client's email names the file.
    const mail = s.outbox().find((m) => m.kind === "comment_reply");
    expect(mail?.body).toContain("Files: brief.pdf");

    // A file can go with one post only.
    const again = await s.call("POST", `/api/projects/${s.id}/comments`, {
      body: "Again",
      fileSourceIds: [fileId],
    });
    expect(again.status).toBe(400);
    // Removed from Files: gone from the post too.
    await s.call("DELETE", `/api/projects/${s.id}/files/${encodeURIComponent(fileId)}`);
    expect((await s.call("GET", `/api/projects/${s.id}/comments`)).json.data[0].files).toEqual([]);
  });

  it("lets the client post files (one email for the post, naming them) and only their own", async () => {
    const s = await setup();
    const sam = s.portal("c-acme", "sam@acme.example.com");
    s.t.db
      .insert(schema.clientContacts)
      .values({ clientSourceId: "c-acme", email: "sam@acme.example.com", rawJson: {} })
      .run();
    const mine = await s.upload(
      `/api/portal/projects/${s.id}/files?forPost=1`,
      xlsxBytes(4096),
      "numbers.xlsx",
      s.acme,
    );
    expect(mine.status, JSON.stringify(mine.json)).toBe(201);
    const myFile = mine.json.file.fileSourceId;
    // Uploaded for a post: no separate "shared a file" email.
    expect(s.outbox().filter((m) => m.kind === "client_file")).toHaveLength(0);

    const teamFile = (await s.upload(`/api/projects/${s.id}/files`, PDF, "brief.pdf")).json.data
      .fileSourceId;
    const samFile = (
      await s.upload(`/api/portal/projects/${s.id}/files?forPost=1`, PDF, "sam.pdf", sam)
    ).json.file.fileSourceId;
    const other = await s.createProject({
      title: "Other",
      clientSourceId: "c-acme",
      clientAccess: true,
    });
    const otherFile = (await s.upload(`/api/projects/${other}/files`, PDF, "x.pdf")).json.data
      .fileSourceId;
    for (const bad of [teamFile, samFile, otherFile, "local-file:nope"]) {
      const res = await s.call(
        "POST",
        `/api/portal/projects/${s.id}/comments`,
        { body: "See attached", fileSourceIds: [bad] },
        s.acme,
      );
      expect(res.status, bad).toBe(400);
    }

    // Files only: no text needed.
    const posted = await s.call(
      "POST",
      `/api/portal/projects/${s.id}/comments`,
      { body: "", fileSourceIds: [myFile] },
      s.acme,
    );
    expect(posted.status, JSON.stringify(posted.json)).toBe(200);
    expect(posted.json.data.at(-1)).toMatchObject({
      fromClient: true,
      body: "",
      files: [{ fileSourceId: myFile, filename: "numbers.xlsx" }],
    });
    const toOwner = s.outbox().find((m) => m.kind === "client_comment");
    expect(toOwner?.body).toContain("Files: numbers.xlsx");
    // Without files, text is still required.
    expect(
      (await s.call("POST", `/api/portal/projects/${s.id}/comments`, { body: " " }, s.acme)).status,
    ).toBe(400);
    // The team sees the files on the post.
    const team = await s.call("GET", `/api/projects/${s.id}/comments`);
    expect(team.json.data.at(-1).files).toMatchObject([{ fileSourceId: myFile }]);
  });

  it("refuses files from members who only view the project", async () => {
    const s = await setup();
    const fileId = (await s.upload(`/api/projects/${s.id}/files`, PDF, "brief.pdf")).json.data
      .fileSourceId;
    const contractor = s.member("contractor", [s.id]);
    const res = await s.call(
      "POST",
      `/api/projects/${s.id}/comments`,
      { body: "Here", fileSourceIds: [fileId] },
      contractor,
    );
    expect(res.status).toBe(403);
    expect((await s.call("GET", `/api/projects/${s.id}/comments`)).json.data).toEqual([]);
  });
});

describe("a project moved to another client", () => {
  it("turns Client Access off, and keeps the first client's posts and files from the new client", async () => {
    const s = await setup();
    const clientFile = (
      await s.upload(`/api/portal/projects/${s.id}/files`, PDF, "acme-brief.pdf", s.acme)
    ).json.file.fileSourceId;
    const teamFile = (await s.upload(`/api/projects/${s.id}/files`, PDF, "plan.pdf")).json.data
      .fileSourceId;
    const acmePost = await s.call(
      "POST",
      `/api/portal/projects/${s.id}/comments`,
      { body: "Our door code is in the brief." },
      s.acme,
    );
    expect(acmePost.status, JSON.stringify(acmePost.json)).toBe(200);
    const acmePostId = acmePost.json.data[0].id;
    await s.call("POST", `/api/projects/${s.id}/comments`, { body: "Thanks, noted." });

    const moved = await s.call("PUT", `/api/resources/projects/${s.id}`, {
      clientSourceId: "c-globex",
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    expect(moved.json.data.clientAccess).toBe(false);
    for (const cookie of [s.acme, s.globex])
      expect(
        (await s.call("GET", `/api/portal/projects/${s.id}/comments`, undefined, cookie)).status,
      ).toBe(404);

    // Staff invite the new client again: Globex sees the project, but not Acme's posts or uploads.
    expect(
      (await s.call("PUT", `/api/resources/projects/${s.id}`, { clientAccess: true })).status,
    ).toBe(200);
    const thread = await s.call(
      "GET",
      `/api/portal/projects/${s.id}/comments`,
      undefined,
      s.globex,
    );
    expect(thread.status).toBe(200);
    expect(thread.json.data).toEqual([]);
    const docs = await s.call("GET", "/api/portal/documents", undefined, s.globex);
    const project = docs.json.data.projects.find((p: { id: string }) => p.id === s.id);
    expect(project.files.map((f: { fileSourceId: string }) => f.fileSourceId)).toEqual([teamFile]);
    const filePath = (id: string) => `/api/portal/projects/${s.id}/files/${encodeURIComponent(id)}`;
    expect((await s.call("GET", filePath(clientFile), undefined, s.globex)).status).toBe(404);
    expect((await s.call("GET", filePath(teamFile), undefined, s.globex)).status).toBe(200);
    // Nor reply under a post they can't see.
    expect(
      (
        await s.call(
          "POST",
          `/api/portal/projects/${s.id}/comments`,
          { body: "Hello", parentSourceId: acmePostId },
          s.globex,
        )
      ).status,
    ).toBe(400);
    // Their own posts, and the team's from now on, they see.
    await s.call(
      "POST",
      `/api/portal/projects/${s.id}/comments`,
      { body: "Glad to start." },
      s.globex,
    );
    await s.call("POST", `/api/projects/${s.id}/comments`, { body: "Welcome aboard." });
    const after = await s.call("GET", `/api/portal/projects/${s.id}/comments`, undefined, s.globex);
    expect(after.json.data.map((c: { body: string }) => c.body)).toEqual([
      "Glad to start.",
      "Welcome aboard.",
    ]);
    // The team keeps the whole history and every file.
    const team = await s.call("GET", `/api/projects/${s.id}/comments`);
    expect(team.json.data).toHaveLength(4);
    const files = await s.call("GET", `/api/projects/${s.id}/files`);
    const fileIds = files.json.data.map((f: { fileSourceId: string }) => f.fileSourceId);
    expect(fileIds).toHaveLength(2);
    expect(fileIds).toEqual(expect.arrayContaining([clientFile, teamFile]));
  });
});
