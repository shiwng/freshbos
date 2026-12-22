/**
 * Off-site backup restore (#941):
 * - Listing off-site backups newest-first (GET /api/backups/offsite/list)
 * - Owner-only + fresh-auth (password & 2FA) enforcement
 * - Wrong passphrase & corrupt archive fail cleanly (400) without touching live data
 * - Full round-trip: backup business + R2 files → mutate/delete → restore DB + restore point +
 *   batched alarm R2 file restore (including business-prefixed R2 storage) + off-site config intact
 * - First-run setup off-site restore (POST /api/setup/offsite/list & /api/setup/offsite/restore)
 * - Streaming SQL parser chunk-boundary correctness
 */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  BackupFormatError,
  parseBackupSql,
  parseBackupSqlStream,
} from "../../scripts/lib/backup-file";
import type { BackupStatement } from "../../scripts/lib/backup-file";
import { configurePitr, listRestorePoints } from "../backups/restore-points";
import { businessFileStorage } from "../file-storage";
import {
  createMemoryStorage,
  createTestApp,
  signAgreement,
  TEST_BUSINESS,
  TEST_OWNER,
} from "../test-utils";
import { decryptBytes, encryptBytes, newBackupKey } from "./encryption";
import { encryptBytesV1 } from "./test-legacy-file";
import { sha256Hex } from "../../shared/agreements";
import { offsiteRestorePendingAt, parseFolderTimestamp, runOffsiteRestoreStep } from "./restore";
import { offsiteBackupPendingAt, runOffsiteBackupStep } from "./run";
import {
  DAY_MS,
  forgetCopied,
  OFFSITE_RESTORE_STATE_TABLE,
  readOffsiteConfig,
  readOffsiteRestoreStatus,
  saveOffsiteConfig,
} from "./store";

type TestApp = ReturnType<typeof createTestApp>;
const apps: TestApp[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

const PASS = "a long backup passphrase";
const ENDPOINT = "https://s3.example.com";
const BUCKET = "books-backup";
const AKID = "AKIDEXAMPLE";
const SECRET = "secret-example-key";

/** Fake S3 bucket + DoH responder for tests. */
function fakeS3() {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  const calls: string[] = [];
  const state = { failGetKey: null as string | null, failGetCount: 0 };

  const fetch = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    if (url.host === "cloudflare-dns.com") {
      return Response.json({ Status: 0, Answer: [{ type: 1, data: "93.184.215.14" }] });
    }
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    if (!headers.get("authorization")?.startsWith(`AWS4-HMAC-SHA256 Credential=${AKID}/`)) {
      return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    }
    const [, bucket, ...rest] = url.pathname.split("/");
    expect(bucket).toBe(BUCKET);
    const key = rest.map(decodeURIComponent).join("/");
    const body = init.body ? new Uint8Array(init.body as ArrayBuffer) : new Uint8Array();
    calls.push(`${method} ${key}${url.search}`);

    if (method === "PUT" && url.searchParams.has("uploadId")) {
      uploads
        .get(url.searchParams.get("uploadId")!)!
        .parts.set(Number(url.searchParams.get("partNumber")), body);
      return new Response("", {
        headers: { etag: `"part-${url.searchParams.get("partNumber")}"` },
      });
    }
    if (method === "PUT") {
      objects.set(key, body);
      return new Response("");
    }
    if (method === "POST" && url.searchParams.has("uploads")) {
      const id = `upload-${uploads.size + 1}`;
      uploads.set(id, { key, parts: new Map() });
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
    }
    if (method === "POST" && url.searchParams.has("uploadId")) {
      const upload = uploads.get(url.searchParams.get("uploadId")!)!;
      const parts = [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([, p]) => p);
      objects.set(upload.key, Buffer.concat(parts));
      uploads.delete(url.searchParams.get("uploadId")!);
      return new Response("<CompleteMultipartUploadResult/>");
    }
    if (method === "DELETE" && url.searchParams.has("uploadId")) {
      uploads.delete(url.searchParams.get("uploadId")!);
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE") {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const delimiter = url.searchParams.get("delimiter");
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      if (delimiter) {
        const folders = [
          ...new Set(
            keys
              .map((k) => k.slice(prefix.length))
              .filter((k) => k.includes(delimiter))
              .map((k) => prefix + k.slice(0, k.indexOf(delimiter) + 1)),
          ),
        ];
        return new Response(
          `<ListBucketResult>${folders.map((f) => `<CommonPrefixes><Prefix>${f}</Prefix></CommonPrefixes>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`,
        );
      }
      return new Response(
        `<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`,
      );
    }
    if (method === "GET") {
      if (state.failGetKey === key && state.failGetCount > 0) {
        state.failGetCount--;
        return new Response(
          "<Error><Code>InternalError</Code><Message>Temporary</Message></Error>",
          {
            status: 503,
          },
        );
      }
      const data = objects.get(key);
      if (!data) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      return new Response(new Uint8Array(data));
    }
    return new Response("<Error><Code>NotImplemented</Code></Error>", { status: 501 });
  };
  return { objects, calls, state, fetch };
}

function totp(base32Secret: string, nowMs = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of base32Secret.toUpperCase().replaceAll("=", "")) {
    const idx = alphabet.indexOf(ch);
    if (idx >= 0) bits += idx.toString(2).padStart(5, "0");
  }
  const bytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const counter = BigInt(Math.floor(nowMs / 1000 / 30));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter);
  const hash = createHmac("sha1", bytes).update(msg).digest();
  const offset = hash[hash.length - 1]! & 0x0f;
  const code =
    (((hash[offset]! & 0x7f) << 24) |
      (hash[offset + 1]! << 16) |
      (hash[offset + 2]! << 8) |
      hash[offset + 3]!) %
    1_000_000;
  return String(code).padStart(6, "0");
}

function configure(t: TestApp, overrides: Partial<Parameters<typeof saveOffsiteConfig>[1]> = {}) {
  saveOffsiteConfig(t.sqlite, {
    enabled: true,
    endpoint: ENDPOINT,
    region: "auto",
    bucket: BUCKET,
    pathPrefix: "freshbos",
    accessKeyId: AKID,
    secretAccessKey: SECRET,
    passphrase: PASS,
    schedule: "daily",
    keepCopies: 5,
    ...overrides,
  });
}

async function addStoredFile(
  t: TestApp,
  key: string,
  bytes: Uint8Array,
  mediaType = "application/pdf",
) {
  await t.backend.services.storage.put(key, bytes, mediaType);
  t.sqlite
    .prepare(
      "INSERT INTO files (source_id, local_path, media_type, byte_length, storage_status, raw_json) VALUES (?, ?, ?, ?, 'stored', '{}')",
    )
    .run(`file-${key}`, key, mediaType, bytes.byteLength);
}

async function runBackup(t: TestApp, s3: ReturnType<typeof fakeS3>, now: number) {
  await runOffsiteBackupStep({
    sqlite: t.sqlite,
    storage: t.backend.services.storage,
    fetch: s3.fetch,
    recordEvent: (type, source, payload) => t.backend.services.recordEvent(type, source, payload),
    mirrorForBackup: () => t.backend.services.identity.mirrorForBackup(),
    source: "https://books.example.com",
    appVersion: "test",
    now: () => now,
  });
}

async function inviteAdmin(t: TestApp): Promise<string> {
  const owner = t.getCookie();
  const res = await t.request("POST", "/api/team-members", {
    firstName: "Casey",
    lastName: "Admin",
    email: "admin@example.com",
    role: "admin",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const token = new URL(res.json.inviteUrl).searchParams.get("reset");
  t.setCookie("");
  expect(
    (
      await t.request("POST", "/api/auth/reset-password", {
        token,
        password: "admin-password-123",
      })
    ).status,
  ).toBe(200);
  const cookie = t.getCookie();
  t.setCookie(owner);
  return cookie;
}

describe("off-site backup listing & access control (#941)", () => {
  it("parses standard folder timestamps cleanly", () => {
    expect(parseFolderTimestamp("freshbos-2026-12-20T02-00-00-000Z")).toBe(
      "2026-12-20T02:00:00.000Z",
    );
    expect(parseFolderTimestamp("freshbos-custom")).toBeNull();
  });

  it("lists off-site backup folders newest first, ignoring unrelated folders", async () => {
    const s3 = fakeS3();
    const t = createTestApp({}, { fetch: s3.fetch });
    apps.push(t);
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);

    // Before configuring off-site backups: 409.
    expect((await t.request("GET", "/api/backups/offsite/list")).status).toBe(409);

    // Works even when automatic backups are paused (enabled: false).
    configure(t, { enabled: false });
    s3.objects.set(
      "freshbos/backups/freshbos-2026-12-18T02-00-00-000Z/database.sql.enc",
      new Uint8Array([1]),
    );
    s3.objects.set(
      "freshbos/backups/freshbos-2026-12-20T02-00-00-000Z/database.sql.enc",
      new Uint8Array([1]),
    );
    s3.objects.set(
      "freshbos/backups/freshbos-2026-12-19T02-00-00-000Z/database.sql.enc",
      new Uint8Array([1]),
    );
    s3.objects.set("freshbos/backups/unrelated-folder/notes.txt", new Uint8Array([1]));

    const listed = await t.request("GET", "/api/backups/offsite/list");
    expect(listed.status, JSON.stringify(listed.json)).toBe(200);
    expect(listed.json.backups).toEqual([
      { folder: "freshbos-2026-12-20T02-00-00-000Z", createdAt: "2026-12-20T02:00:00.000Z" },
      { folder: "freshbos-2026-12-19T02-00-00-000Z", createdAt: "2026-12-19T02:00:00.000Z" },
      { folder: "freshbos-2026-12-18T02-00-00-000Z", createdAt: "2026-12-18T02:00:00.000Z" },
    ]);
  });

  it("enforces owner-only browser session and fresh password + 2FA auth", async () => {
    const s3 = fakeS3();
    const t = createTestApp({}, { fetch: s3.fetch });
    apps.push(t);
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    configure(t);
    await runBackup(t, s3, Date.parse("2026-12-20T02:00:00Z"));
    const folder = "freshbos-2026-12-20T02-00-00-000Z";

    // Non-owner (admin) gets 403 for both list and restore.
    const adminCookie = await inviteAdmin(t);
    const ownerCookie = t.getCookie();
    t.setCookie(adminCookie);
    expect((await t.request("GET", "/api/backups/offsite/list")).status).toBe(403);
    expect(
      (
        await t.request("POST", "/api/backups/offsite/restore", {
          folder,
          passphrase: PASS,
          password: "admin-password-123",
        })
      ).status,
    ).toBe(403);

    // Owner with API token (not a browser session) gets 403.
    t.setCookie(ownerCookie);
    const pat = (await t.request("POST", "/api/auth/tokens", { name: "CLI" })).json.token;
    const patHeaders = { Authorization: `Bearer ${pat}`, Cookie: "" };
    expect(
      (await t.request("GET", "/api/backups/offsite/list", undefined, patHeaders)).status,
    ).toBe(403);
    expect(
      (
        await t.request(
          "POST",
          "/api/backups/offsite/restore",
          { folder, passphrase: PASS, password: TEST_OWNER.password },
          patHeaders,
        )
      ).status,
    ).toBe(403);

    // Owner with wrong password gets 403.
    const badPass = await t.request("POST", "/api/backups/offsite/restore", {
      folder,
      passphrase: PASS,
      password: "wrong-password",
    });
    expect(badPass.status).toBe(403);
    expect(badPass.json.reauth).toBe("password");

    // Enable 2FA on the owner: restore without 2FA code gets 403 with twoFactorRequired.
    const enabled = await t.request("POST", "/api/auth/two-factor/enable", {
      password: TEST_OWNER.password,
    });
    expect(enabled.status).toBe(200);
    const totpSecret = new URL(enabled.json.totpURI).searchParams.get("secret")!;
    expect(
      (
        await t.request("POST", "/api/auth/two-factor/verify-totp", {
          code: totp(totpSecret),
        })
      ).status,
    ).toBe(200);

    const noCode = await t.request("POST", "/api/backups/offsite/restore", {
      folder,
      passphrase: PASS,
      password: TEST_OWNER.password,
    });
    expect(noCode.status).toBe(403);
    expect(noCode.json.twoFactorRequired).toBe(true);

    const wrongCode = await t.request("POST", "/api/backups/offsite/restore", {
      folder,
      passphrase: PASS,
      password: TEST_OWNER.password,
      code: "000000",
    });
    expect(wrongCode.status).toBe(403);
    expect(wrongCode.json.twoFactorRequired).toBe(true);

    // Valid password + valid TOTP succeeds.
    const ok = await t.request("POST", "/api/backups/offsite/restore", {
      folder,
      passphrase: PASS,
      password: TEST_OWNER.password,
      code: totp(totpSecret),
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.ok).toBe(true);
  });
});

describe("off-site restore safety & full round-trip (#941)", () => {
  it("fails cleanly (400) on wrong passphrase, corrupt archive, or invalid folder without modifying DB", async () => {
    const s3 = fakeS3();
    const t = createTestApp({}, { fetch: s3.fetch });
    apps.push(t);
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    const createdClient = await t.request("POST", "/api/resources/clients", {
      organization: "Northwind Traders",
      email: "billing@example.com",
    });
    expect(createdClient.status).toBe(201);
    configure(t);
    await runBackup(t, s3, Date.parse("2026-12-20T02:00:00Z"));
    const folder = "freshbos-2026-12-20T02-00-00-000Z";

    // Add a second client after the backup to verify nothing gets wiped on failed restore.
    expect(
      (
        await t.request("POST", "/api/resources/clients", {
          organization: "Later Client LLC",
          email: "later@example.com",
        })
      ).status,
    ).toBe(201);

    // Configure PITR fake to verify no restore point is created when decrypt fails.
    let bookmarkCount = 0;
    configurePitr(t.sqlite, {
      getCurrentBookmark: async () => `bm-${++bookmarkCount}`,
      onNextSessionRestoreBookmark: async () => "undo-bm",
    });

    // Wrong passphrase → 400, DB untouched, no restore point created.
    const wrongPass = await t.request("POST", "/api/backups/offsite/restore", {
      folder,
      passphrase: "definitely-the-wrong-passphrase",
      password: TEST_OWNER.password,
    });
    expect(wrongPass.status).toBe(400);
    expect(wrongPass.json.error).toMatch(/passphrase/i);
    expect(bookmarkCount).toBe(0);
    const clientsAfterWrong = t.sqlite
      .prepare("SELECT organization FROM clients ORDER BY organization")
      .all() as Array<{ organization: string }>;
    expect(clientsAfterWrong.map((c) => c.organization)).toEqual([
      "Later Client LLC",
      "Northwind Traders",
    ]);

    // Path traversal folder → 400.
    for (const badFolder of ["../secret", "freshbos-2026/sub", "other-folder"]) {
      const bad = await t.request("POST", "/api/backups/offsite/restore", {
        folder: badFolder,
        passphrase: PASS,
        password: TEST_OWNER.password,
      });
      expect(bad.status, badFolder).toBe(400);
    }

    // Corrupt/truncated database.sql.enc (without manifest so it streams database.sql.enc) → 400,
    // no leftover staging tables, DB untouched.
    s3.objects.delete(`freshbos/backups/${folder}/manifest.json.enc`);
    const encDb = s3.objects.get(`freshbos/backups/${folder}/database.sql.enc`)!;
    s3.objects.set(
      `freshbos/backups/${folder}/database.sql.enc`,
      encDb.slice(0, Math.max(10, encDb.byteLength - 20)),
    );
    const corrupt = await t.request("POST", "/api/backups/offsite/restore", {
      folder,
      passphrase: PASS,
      password: TEST_OWNER.password,
    });
    expect(corrupt.status).toBe(400);
    expect(bookmarkCount).toBe(0);
    const stagingLeft = t.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '_restore_%'")
      .all();
    expect(stagingLeft).toEqual([]);
    const clientsAfterCorrupt = t.sqlite
      .prepare("SELECT organization FROM clients ORDER BY organization")
      .all() as Array<{ organization: string }>;
    expect(clientsAfterCorrupt.map((c) => c.organization)).toEqual([
      "Later Client LLC",
      "Northwind Traders",
    ]);
  });

  it("restores DB records, saves a restore point, preserves off-site config, and copies files back in alarm batches", async () => {
    const s3 = fakeS3();
    const alarms: number[] = [];
    const t = createTestApp(
      { vars: { SETTINGS_ENCRYPTION_KEY: "k".repeat(40) } },
      { fetch: s3.fetch, scheduleAlarm: (at) => void alarms.push(at) },
    );
    apps.push(t);
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);

    // Create business data + 3 R2 files (including binary content and a file we'll simulate missing in S3).
    const c1 = await t.request("POST", "/api/resources/clients", {
      organization: "Original Client Co",
      email: "orig@example.com",
    });
    expect(c1.status).toBe(201);
    const pdfA = new TextEncoder().encode("%PDF-1.4 invoice receipt alpha");
    const binB = new Uint8Array(4096).map((_, i) => (i * 17) % 256);
    const pdfC = new TextEncoder().encode("%PDF-1.4 receipt charlie");
    await addStoredFile(t, "receipts/a.pdf", pdfA, "application/pdf");
    await addStoredFile(t, "projects/b.bin", binB, "application/octet-stream");
    await addStoredFile(t, "receipts/c.pdf", pdfC, "application/pdf");

    configure(t);
    const backupAt = Date.parse("2026-12-20T02:00:00Z");
    await runBackup(t, s3, backupAt);
    const folder = "freshbos-2026-12-20T02-00-00-000Z";

    // Mutate DB and wipe R2 storage completely.
    t.sqlite.prepare("DELETE FROM clients").run();
    expect(
      (
        await t.request("POST", "/api/resources/clients", {
          organization: "Mistaken Import Inc",
          email: "mistake@example.com",
        })
      ).status,
    ).toBe(201);
    t.storage.objects.clear();
    expect(t.storage.objects.size).toBe(0);

    // Simulate one transient 503 on a.pdf (retried cleanly) and one missing object in S3 (c.pdf).
    s3.state.failGetKey = "freshbos/files/receipts/a.pdf.enc";
    s3.state.failGetCount = 1;
    s3.objects.delete("freshbos/files/receipts/c.pdf.enc");

    let bm = 0;
    configurePitr(t.sqlite, {
      getCurrentBookmark: async () => `bm-${++bm}`,
      onNextSessionRestoreBookmark: async () => "undo-bm",
    });
    alarms.length = 0;

    // Trigger restore from Settings → Backups → Off-site backups.
    const restored = await t.request("POST", "/api/backups/offsite/restore", {
      folder,
      passphrase: PASS,
      password: TEST_OWNER.password,
    });
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    expect(restored.json.rows).toBeGreaterThan(0);
    expect(restored.json.queuedFiles).toBe(3);
    expect(restored.json.restorePointId).toBeGreaterThan(0);
    expect(alarms.length).toBeGreaterThanOrEqual(1);

    // 1. DB records restored to Original Client Co (Mistaken Import Inc is gone).
    const restoredClients = t.sqlite
      .prepare("SELECT organization FROM clients ORDER BY organization")
      .all() as Array<{ organization: string }>;
    expect(restoredClients.map((c) => c.organization)).toEqual(["Original Client Co"]);

    // 2. Restore point saved before restore.
    const points = listRestorePoints(t.sqlite);
    expect(points.some((p) => p.kind === "before_restore")).toBe(true);

    // 3. Off-site backup config preserved (never wiped by restore!).
    const savedConfig = readOffsiteConfig(t.sqlite);
    expect(savedConfig?.bucket).toBe(BUCKET);
    expect(savedConfig?.endpoint).toBe(ENDPOINT);
    expect(savedConfig?.secretAccessKey).toBe(SECRET);
    expect(savedConfig?.passphrase).toBe(PASS);

    // 4. Scheduled backups pause while file restore is running, and GET /api/backups/offsite
    //    exposes progress without leaking secrets.
    expect(offsiteRestorePendingAt(t.sqlite)).not.toBeNull();
    expect(offsiteBackupPendingAt(t.sqlite)).toBeNull();

    // Sign back in (restore revoked sessions) to verify GET /api/backups/offsite progress.
    expect(
      (
        await t.request("POST", "/api/auth/login", {
          identifier: TEST_OWNER.email,
          password: TEST_OWNER.password,
        })
      ).status,
    ).toBe(200);
    const statusRunning = await t.request("GET", "/api/backups/offsite");
    expect(statusRunning.status).toBe(200);
    expect(statusRunning.json.restore).toMatchObject({
      status: "running",
      folder,
      totalFiles: 3,
      restoredFiles: 0,
    });
    expect(JSON.stringify(statusRunning.json)).not.toContain(PASS);
    expect(JSON.stringify(statusRunning.json)).not.toContain(SECRET);

    // Verify temporary secrets in offsite_restore_state are sealed at rest.
    const rawState = t.sqlite
      .prepare(
        `SELECT secret_access_key, passphrase FROM ${OFFSITE_RESTORE_STATE_TABLE} WHERE id = 1`,
      )
      .get() as { secret_access_key: string; passphrase: string };
    expect(rawState.secret_access_key).toMatch(/^enc:v1:/);
    expect(rawState.passphrase).toMatch(/^enc:v1:/);

    // 5. Run file restore in batches (batchSize: 1) using a business-prefixed R2 storage wrapper
    //    to verify files land under this business's R2 prefix (`b/biz-42/...`).
    const rawR2 = createMemoryStorage();
    const scopedR2 = businessFileStorage(rawR2, async () => "biz-42");
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const runFileStep = (nowMs: number) =>
      runOffsiteRestoreStep({
        sqlite: t.sqlite,
        storage: scopedR2,
        fetch: s3.fetch,
        recordEvent: (type, _source, payload) => events.push({ type, payload }),
        now: () => nowMs,
        batchSize: 1,
      });

    // Batch 1: projects/b.bin succeeds.
    const next1 = await runFileStep(1_000_000);
    expect(next1).toBe(1_000_000);
    expect(readOffsiteRestoreStatus(t.sqlite)).toMatchObject({
      status: "running",
      restoredFiles: 1,
      totalFiles: 3,
    });
    expect(rawR2.objects.get("b/biz-42/projects/b.bin")).toEqual(binB);

    // Batch 2: receipts/a.pdf hits transient 503 → deferred for retry (30s).
    const next2 = await runFileStep(1_001_000);
    expect(next2).toBe(1_031_000);
    expect(readOffsiteRestoreStatus(t.sqlite)?.status).toBe("running");

    // Batch 3: receipts/a.pdf retry succeeds.
    const next3 = await runFileStep(1_031_000);
    expect(next3).toBe(1_031_000);
    expect(rawR2.objects.get("b/biz-42/receipts/a.pdf")).toEqual(pdfA);

    // Batch 4: receipts/c.pdf is 404 → recorded as missing, job completes cleanly!
    const next4 = await runFileStep(1_032_000);
    expect(next4).toBeNull();
    expect(readOffsiteRestoreStatus(t.sqlite)).toMatchObject({
      status: "completed",
      totalFiles: 3,
      restoredFiles: 2,
      missingFiles: 1,
      failedFiles: 0,
    });
    expect(events.map((e) => e.type)).toEqual(["backups.offsite_files_restored"]);

    // Temporary secrets wiped once completed!
    const afterDone = t.sqlite
      .prepare(
        `SELECT secret_access_key, passphrase FROM ${OFFSITE_RESTORE_STATE_TABLE} WHERE id = 1`,
      )
      .get() as { secret_access_key: string; passphrase: string };
    expect(afterDone.secret_access_key).toBe("");
    expect(afterDone.passphrase).toBe("");

    // Scheduled off-site backups can resume now that file restore finished.
    expect(offsiteRestorePendingAt(t.sqlite)).toBeNull();
    expect(offsiteBackupPendingAt(t.sqlite)).not.toBeNull();
  });

  /** A business with these files backed up, its storage wiped, and the restore under way. */
  async function restoreUnderWay(files: Record<string, Uint8Array>) {
    const s3 = fakeS3();
    const t = createTestApp(
      { vars: { SETTINGS_ENCRYPTION_KEY: "k".repeat(40) } },
      { fetch: s3.fetch },
    );
    apps.push(t);
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    for (const [key, bytes] of Object.entries(files)) await addStoredFile(t, key, bytes);
    configure(t);
    await runBackup(t, s3, Date.parse("2026-12-20T02:00:00Z"));
    t.storage.objects.clear();
    configurePitr(t.sqlite, {
      getCurrentBookmark: async () => "bm-1",
      onNextSessionRestoreBookmark: async () => "undo-bm",
    });
    const restored = await t.request("POST", "/api/backups/offsite/restore", {
      folder: "freshbos-2026-12-20T02-00-00-000Z",
      passphrase: PASS,
      password: TEST_OWNER.password,
    });
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    const step = (storage: Pick<TestApp["storage"], "put" | "get"> = t.storage) =>
      runOffsiteRestoreStep({
        sqlite: t.sqlite,
        storage,
        fetch: s3.fetch,
        recordEvent: () => undefined,
      });
    return { t, step };
  }

  it("goes on with the other files when the Worker stops during one of them every time", async () => {
    const after = new TextEncoder().encode("%PDF-1.4 the file after it");
    const { t, step } = await restoreUnderWay({
      "a-big.pdf": new Uint8Array(4096).fill(7),
      "b-next.pdf": after,
    });
    // A Worker that runs out of memory stops there: nothing after the write runs, not even a catch.
    let tries = 0;
    for (let run = 0; run < 5; run++) {
      await new Promise<void>((stopped) => {
        const dies = {
          get: t.storage.get.bind(t.storage),
          put: async (key: string, bytes: Uint8Array, type: string) => {
            if (key !== "a-big.pdf") return t.storage.put(key, bytes, type);
            tries++;
            stopped();
            return new Promise<never>(() => undefined);
          },
        };
        void step(dies).then(() => stopped());
      });
    }
    expect(tries).toBe(3);
    expect(t.storage.objects.get("b-next.pdf")).toEqual(after);
    expect(readOffsiteRestoreStatus(t.sqlite)).toMatchObject({
      status: "completed",
      restoredFiles: 1,
      failedFiles: 1,
      lastError: "a-big.pdf couldn't be copied back: the copy stopped partway 3 times.",
    });
  });

  it("copies a file back whole whatever size the database has for it", async () => {
    const bytes = new Uint8Array(3 * 1024 * 1024 + 5).map((_, i) => (i * 31) & 255);
    const files = { "a.pdf": bytes, "b.pdf": bytes, "c.pdf": bytes, "d.pdf": bytes };
    const { t, step } = await restoreUnderWay(files);
    const setSize = t.sqlite.prepare("UPDATE files SET byte_length = ? WHERE local_path = ?");
    setSize.run(null, "b.pdf");
    setSize.run(1, "c.pdf");
    setSize.run(bytes.byteLength * 2, "d.pdf");
    expect(await step()).toBeNull();
    for (const key of Object.keys(files))
      expect(Buffer.compare(t.storage.objects.get(key)!, bytes), key).toBe(0);
  });
});

describe("first-run setup off-site restore (#941)", () => {
  it("lists and restores an off-site backup on a fresh deployment gated by SETUP_TOKEN", async () => {
    const s3 = fakeS3();
    // 1. Source install creates data + file and writes an off-site backup.
    const source = createTestApp({}, { fetch: s3.fetch });
    apps.push(source);
    expect(
      (await source.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    expect(
      (
        await source.request("POST", "/api/resources/clients", {
          organization: "Disaster Recovery Client",
          email: "dr@example.com",
        })
      ).status,
    ).toBe(201);
    const receiptBytes = new TextEncoder().encode("%PDF-1.4 dr receipt");
    await addStoredFile(source, "receipts/dr.pdf", receiptBytes, "application/pdf");
    configure(source);
    await runBackup(source, s3, Date.parse("2026-12-20T05:00:00Z"));
    const folder = "freshbos-2026-12-20T05-00-00-000Z";

    // 2. Brand new deployment with SETUP_TOKEN set.
    const alarms: number[] = [];
    const target = createTestApp(
      { setupProtection: "token", setupToken: "setup-secret-token" },
      { fetch: s3.fetch, scheduleAlarm: (at) => void alarms.push(at) },
    );
    apps.push(target);
    expect((await target.request("GET", "/api/setup/status")).json).toMatchObject({
      needsSetup: true,
      setupCodeRequired: true,
      setupCodeKind: "token",
    });

    const dest = {
      endpoint: ENDPOINT,
      region: "auto",
      bucket: BUCKET,
      pathPrefix: "freshbos",
      accessKeyId: AKID,
      secretAccessKey: SECRET,
    };

    // Missing or wrong setup token → 403.
    expect((await target.request("POST", "/api/setup/offsite/list", dest)).status).toBe(403);
    expect(
      (
        await target.request("POST", "/api/setup/offsite/restore", {
          ...dest,
          folder,
          passphrase: PASS,
          setupCode: "wrong-token",
        })
      ).status,
    ).toBe(403);

    // Valid setup token lists backups newest first.
    const listed = await target.request("POST", "/api/setup/offsite/list", {
      ...dest,
      setupCode: "setup-secret-token",
    });
    expect(listed.status, JSON.stringify(listed.json)).toBe(200);
    expect(listed.json.backups).toEqual([{ folder, createdAt: "2026-12-20T05:00:00.000Z" }]);

    // Wrong backup passphrase fails with 400 and leaves needsSetup: true.
    const badPass = await target.request("POST", "/api/setup/offsite/restore", {
      ...dest,
      folder,
      passphrase: "wrong-passphrase-here",
      setupCode: "setup-secret-token",
    });
    expect(badPass.status).toBe(400);
    expect((await target.request("GET", "/api/setup/status")).json.needsSetup).toBe(true);

    // Valid passphrase restores DB, finishes setup, queues R2 files.
    const restored = await target.request("POST", "/api/setup/offsite/restore", {
      ...dest,
      folder,
      passphrase: PASS,
      setupCode: "setup-secret-token",
    });
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    expect(restored.json).toMatchObject({
      ok: true,
      queuedFiles: 1,
      businessName: TEST_BUSINESS.name,
    });
    expect(alarms.length).toBeGreaterThanOrEqual(1);
    expect((await target.request("GET", "/api/setup/status")).json.needsSetup).toBe(false);

    // Setup endpoints refuse calls once restored (409).
    expect(
      (
        await target.request("POST", "/api/setup/offsite/list", {
          ...dest,
          setupCode: "setup-secret-token",
        })
      ).status,
    ).toBe(409);

    // Restored owner can sign in with their original password and see restored clients.
    const login = await target.request("POST", "/api/auth/login", {
      identifier: TEST_OWNER.email,
      password: TEST_OWNER.password,
    });
    expect(login.status, JSON.stringify(login.json)).toBe(200);
    const clients = target.sqlite.prepare("SELECT organization FROM clients").all() as Array<{
      organization: string;
    }>;
    expect(clients.map((c) => c.organization)).toEqual(["Disaster Recovery Client"]);

    // Background alarm copies R2 files into the new deployment's storage.
    expect(target.storage.objects.size).toBe(0);
    const next = await runOffsiteRestoreStep({
      sqlite: target.sqlite,
      storage: target.backend.services.storage,
      fetch: s3.fetch,
      recordEvent: () => {},
    });
    expect(next).toBeNull();
    expect(target.storage.objects.get("receipts/dr.pdf")).toEqual(receiptBytes);
  });

  it(
    "brings signed agreements' PDFs back byte for byte, from an older copy without them too",
    { timeout: 20_000 },
    async () => {
      const s3 = fakeS3();
      const source = createTestApp({}, { fetch: s3.fetch });
      apps.push(source);
      expect(
        (await source.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
          .status,
      ).toBe(200);
      const signed = await signAgreement(source);
      const pdf = source.storage.objects.get(signed.key)!;
      const copy = `freshbos/files/${signed.key}.enc`;
      configure(source);

      // Day 1, as a version that didn't copy signed PDFs left it: not in the list, not in the bucket.
      const start = Date.parse("2026-12-20T02:00:00Z");
      await runBackup(source, s3, start);
      const manifestKey = "freshbos/backups/freshbos-2026-12-20T02-00-00-000Z/manifest.json.enc";
      const manifest = JSON.parse(
        new TextDecoder().decode(await decryptBytes(PASS, s3.objects.get(manifestKey)!)),
      );
      s3.objects.set(
        manifestKey,
        await encryptBytes(
          await newBackupKey(PASS),
          new TextEncoder().encode(JSON.stringify({ ...manifest, fileKeys: [] })),
          "manifest:freshbos-2026-12-20T02-00-00-000Z",
        ),
      );
      s3.objects.delete(copy);
      forgetCopied(source.sqlite, signed.key);

      // Day 2 copies the PDF that was signed before; day 3 doesn't copy it, or ask R2 about it, again.
      await runBackup(source, s3, start + DAY_MS);
      expect(s3.objects.has(copy)).toBe(true);
      s3.calls.length = 0;
      const asked: string[] = [];
      const { head } = source.storage;
      source.storage.head = async (key) => {
        asked.push(key);
        return head!(key);
      };
      await runBackup(source, s3, start + 2 * DAY_MS);
      expect(s3.calls.filter((c) => c.startsWith("PUT freshbos/files/"))).toEqual([]);
      expect(asked).toEqual([]);

      for (const day of ["20", "22"]) {
        const target = createTestApp({}, { fetch: s3.fetch, scheduleAlarm: () => {} });
        apps.push(target);
        const restored = await target.request("POST", "/api/setup/offsite/restore", {
          endpoint: ENDPOINT,
          region: "auto",
          bucket: BUCKET,
          pathPrefix: "freshbos",
          accessKeyId: AKID,
          secretAccessKey: SECRET,
          folder: `freshbos-2026-12-${day}T02-00-00-000Z`,
          passphrase: PASS,
        });
        expect(restored.status, JSON.stringify(restored.json)).toBe(200);
        expect(target.storage.objects.size).toBe(0);
        await runOffsiteRestoreStep({
          sqlite: target.sqlite,
          storage: target.backend.services.storage,
          fetch: s3.fetch,
          recordEvent: () => {},
        });
        expect(target.storage.objects.get(signed.key), `copy of day ${day}`).toEqual(pdf);
        const login = await target.request("POST", "/api/auth/login", {
          identifier: TEST_OWNER.email,
          password: TEST_OWNER.password,
        });
        expect(login.status, JSON.stringify(login.json)).toBe(200);
        const own = await target.app.request(
          `https://books.example.com/api/agreements/${signed.sourceId}/pdf`,
          { headers: { Cookie: target.getCookie() } },
        );
        expect(own.status).toBe(200);
        expect(await sha256Hex(new Uint8Array(await own.arrayBuffer()))).toBe(signed.hash);
      }
    },
  );
});

describe("parseBackupSqlStream", () => {
  it("matches parseBackupSql across arbitrary tiny byte chunks with quotes, comments, newlines, UTF-8, and hex", async () => {
    const sql = [
      "-- Freshbos backup with -- dashes; and 'quotes'\n",
      'DELETE FROM "notes";\n',
      `INSERT OR REPLACE INTO "notes" ("id", "body", "amount", "blob") VALUES (1, 'hello; ''world''\n-- not a comment; café ☕', -42.5, X'deadbeef');\n`,
      `INSERT OR REPLACE INTO "notes" ("id", "body", "amount", "blob") VALUES (2, NULL, 0, X'');\n`,
    ].join("");
    const bytes = new TextEncoder().encode(sql);
    async function* tinyChunks() {
      for (let i = 0; i < bytes.byteLength; i += 7) {
        yield bytes.subarray(i, Math.min(bytes.byteLength, i + 7));
      }
    }
    const streamed: BackupStatement[] = [];
    await parseBackupSqlStream(tinyChunks(), (stmt) => {
      streamed.push(stmt);
    });
    const parsed = parseBackupSql(sql);
    expect(streamed.filter((s) => s.kind === "delete")).toEqual([
      { kind: "delete", table: "notes" },
    ]);
    const inserts = streamed.filter((s) => s.kind === "insert");
    expect(inserts.map((s) => s.row)).toEqual(parsed.tables[0]!.rows);

    // Unterminated string throws BackupFormatError.
    async function* bad() {
      yield new TextEncoder().encode(`INSERT INTO "notes" ("body") VALUES ('unterminated`);
    }
    await expect(parseBackupSqlStream(bad(), () => {})).rejects.toBeInstanceOf(BackupFormatError);
  });

  it("handles backups encrypted with a legacy manifest missing fileKeys by falling back to restored files table", async () => {
    const s3 = fakeS3();
    const t = createTestApp({}, { fetch: s3.fetch });
    apps.push(t);
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    const bytes = new TextEncoder().encode("%PDF-1.4 legacy file");
    await addStoredFile(t, "receipts/legacy.pdf", bytes, "application/pdf");
    configure(t);
    await runBackup(t, s3, Date.parse("2026-12-20T02:00:00Z"));
    const folder = "freshbos-2026-12-20T02-00-00-000Z";
    // Replace manifest with a legacy one that lacks fileKeys.
    const key = await newBackupKey(PASS);
    s3.objects.set(
      `freshbos/backups/${folder}/manifest.json.enc`,
      await encryptBytes(
        key,
        new TextEncoder().encode(JSON.stringify({ tables: [], rows: 0 })),
        `manifest:${folder}`,
      ),
    );
    t.storage.objects.clear();

    const restored = await t.request("POST", "/api/backups/offsite/restore", {
      folder,
      passphrase: PASS,
      password: TEST_OWNER.password,
    });
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    expect(restored.json.queuedFiles).toBe(1);
    await runOffsiteRestoreStep({
      sqlite: t.sqlite,
      storage: t.backend.services.storage,
      fetch: s3.fetch,
      recordEvent: () => {},
    });
    expect(t.storage.objects.get("receipts/legacy.pdf")).toEqual(bytes);
  });
});

describe("off-site files in another file's place", () => {
  async function setUp() {
    const s3 = fakeS3();
    const t = createTestApp({}, { fetch: s3.fetch });
    apps.push(t);
    expect(
      (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    configure(t);
    return { s3, t };
  }
  const restore = (t: TestApp, folder: string) =>
    t.request("POST", "/api/backups/offsite/restore", {
      folder,
      passphrase: PASS,
      password: TEST_OWNER.password,
    });
  const copyFiles = (t: TestApp, s3: ReturnType<typeof fakeS3>) =>
    runOffsiteRestoreStep({
      sqlite: t.sqlite,
      storage: t.backend.services.storage,
      fetch: s3.fetch,
      recordEvent: () => {},
    });

  it("doesn't copy the database back as a stored file", async () => {
    const { s3, t } = await setUp();
    await addStoredFile(t, "logo.png", new TextEncoder().encode("PNG logo"), "image/png");
    await runBackup(t, s3, Date.parse("2026-12-20T02:00:00Z"));
    const folder = "freshbos-2026-12-20T02-00-00-000Z";
    s3.objects.set(
      "freshbos/files/logo.png.enc",
      s3.objects.get(`freshbos/backups/${folder}/database.sql.enc`)!,
    );
    t.storage.objects.clear();

    const restored = await restore(t, folder);
    expect(restored.status, JSON.stringify(restored.json)).toBe(200);
    await copyFiles(t, s3);
    expect(t.storage.objects.has("logo.png")).toBe(false);
    expect(readOffsiteRestoreStatus(t.sqlite)).toMatchObject({ failedFiles: 1, restoredFiles: 0 });
  });

  it("refuses an older backup's database put in a newer one's folder", async () => {
    const { s3, t } = await setUp();
    const day1 = "freshbos-2026-12-20T02-00-00-000Z";
    const day2 = "freshbos-2026-12-21T02-00-00-000Z";
    await runBackup(t, s3, Date.parse("2026-12-20T02:00:00Z"));
    await runBackup(t, s3, Date.parse("2026-12-21T02:00:00Z"));
    s3.objects.set(
      `freshbos/backups/${day2}/database.sql.enc`,
      s3.objects.get(`freshbos/backups/${day1}/database.sql.enc`)!,
    );
    const restored = await restore(t, day2);
    expect(restored.status).toBe(400);
    expect(restored.json.error).toMatch(/belongs elsewhere/);
    // Nor an older-format file in a backup written with labels.
    s3.objects.set(
      `freshbos/backups/${day2}/database.sql.enc`,
      await encryptBytesV1(PASS, new TextEncoder().encode("-- nothing\n")),
    );
    const older = await restore(t, day2);
    expect(older.status).toBe(400);
    expect(older.json.error).toMatch(/older format/);
  });

  it("checks an older-format file against the SHA-256 its record has", async () => {
    const { s3, t } = await setUp();
    const good = new TextEncoder().encode("%PDF-1.4 receipt");
    await addStoredFile(t, "receipts/a.pdf", good);
    await addStoredFile(t, "receipts/b.pdf", new TextEncoder().encode("%PDF-1.4 other"));
    for (const [key, bytes] of [
      ["receipts/a.pdf", good],
      ["receipts/b.pdf", new TextEncoder().encode("%PDF-1.4 other")],
    ] as const)
      t.sqlite
        .prepare("UPDATE files SET sha256 = ? WHERE local_path = ?")
        .run(await sha256Hex(bytes), key);
    await runBackup(t, s3, Date.parse("2026-12-20T02:00:00Z"));
    const folder = "freshbos-2026-12-20T02-00-00-000Z";
    // Copies from before labels: a's is right, b's slot holds other bytes.
    s3.objects.set("freshbos/files/receipts/a.pdf.enc", await encryptBytesV1(PASS, good));
    s3.objects.set(
      "freshbos/files/receipts/b.pdf.enc",
      await encryptBytesV1(PASS, new TextEncoder().encode("something else")),
    );
    t.storage.objects.clear();

    expect((await restore(t, folder)).status).toBe(200);
    await copyFiles(t, s3);
    expect(t.storage.objects.get("receipts/a.pdf")).toEqual(good);
    expect(t.storage.objects.has("receipts/b.pdf")).toBe(false);
    expect(readOffsiteRestoreStatus(t.sqlite)).toMatchObject({ failedFiles: 1, restoredFiles: 1 });
  });
});
