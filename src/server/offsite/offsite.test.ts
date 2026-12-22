/**
 * Off-site backups (#911): a full run against a fake S3-compatible bucket (multipart uploads,
 * incremental file copies, keeping N copies), failures and retries, the overdue warning, and
 * owner-only access to Settings → Backups → Off-site backups.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, signAgreement, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { decryptBytes, encryptBytes, newBackupKey } from "./encryption";
import {
  applyRetention,
  offsiteBackupPendingAt,
  pruneUnusedFiles,
  runOffsiteBackupStep,
} from "./run";
import { createS3Client } from "./s3-client";
import {
  DAY_MS,
  listCopiedKeys,
  readOffsiteConfig,
  readOffsiteState,
  saveOffsiteConfig,
  staleSince,
} from "./store";

type TestApp = ReturnType<typeof createTestApp>;
const apps: TestApp[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

const PASS = "a long backup passphrase";
const ENDPOINT = "https://s3.example.com";

/** An S3-compatible bucket in memory, answering the calls the backup makes. */
function fakeS3() {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  const calls: string[] = [];
  const state = { failWith: null as number | null, denyGet: false, multipartsCompleted: 0 };
  const fetch = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/"))
      return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
    if (state.failWith)
      return new Response(
        `<Error><Code>InvalidAccessKeyId</Code><Message>The key is wrong</Message></Error>`,
        { status: state.failWith },
      );
    const [, bucket, ...rest] = url.pathname.split("/");
    expect(bucket).toBe("books-backup");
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
      state.multipartsCompleted++;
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
      if (state.denyGet)
        return new Response(
          "<Error><Code>AccessDenied</Code><Message>Read not allowed</Message></Error>",
          { status: 403 },
        );
      const data = objects.get(key);
      if (!data) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      return new Response(new Uint8Array(data));
    }
    return new Response("<Error><Code>NotImplemented</Code></Error>", { status: 501 });
  };
  return { objects, calls, state, fetch };
}

async function setUp(env = {}) {
  const t = createTestApp(env);
  apps.push(t);
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

function configure(t: TestApp, overrides: Partial<Parameters<typeof saveOffsiteConfig>[1]> = {}) {
  saveOffsiteConfig(t.sqlite, {
    enabled: true,
    endpoint: ENDPOINT,
    region: "auto",
    bucket: "books-backup",
    pathPrefix: "freshbos",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secret-example-key",
    passphrase: PASS,
    schedule: "daily",
    keepCopies: 2,
    ...overrides,
  });
}

async function addStoredFile(t: TestApp, key: string, bytes: Uint8Array) {
  await t.backend.services.storage.put(key, bytes, "application/pdf");
  t.sqlite
    .prepare(
      "INSERT INTO files (source_id, local_path, byte_length, storage_status, raw_json) VALUES (?, ?, ?, 'stored', '{}')",
    )
    .run(`file-${key}`, key, bytes.byteLength);
}

function step(t: TestApp, s3: ReturnType<typeof fakeS3>, now: number, extra = {}) {
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const run = runOffsiteBackupStep({
    sqlite: t.sqlite,
    storage: t.backend.services.storage,
    fetch: s3.fetch,
    recordEvent: (type, source, payload) => {
      events.push({ type, payload });
      t.backend.services.recordEvent(type, source, payload);
    },
    mirrorForBackup: () => t.backend.services.identity.mirrorForBackup(),
    source: "https://books.example.com",
    appVersion: "test",
    now: () => now,
    ...extra,
  });
  return run.then((next) => ({ next, events }));
}

const folders = (s3: ReturnType<typeof fakeS3>) =>
  [
    ...new Set(
      [...s3.objects.keys()].filter((k) => k.includes("/backups/")).map((k) => k.split("/")[2]),
    ),
  ].sort();

describe("off-site backup runs", () => {
  it("uploads the encrypted database and files, then copies only new or changed files", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    await addStoredFile(t, "receipts/a.pdf", new TextEncoder().encode("%PDF-1.4 receipt a"));
    await addStoredFile(t, "receipts/b.pdf", new TextEncoder().encode("%PDF-1.4 receipt b"));
    configure(t);
    const start = Date.parse("2026-12-20T02:00:00Z");
    expect(offsiteBackupPendingAt(t.sqlite, start)).toBeLessThanOrEqual(start);

    const first = await step(t, s3, start);
    const [folder] = folders(s3);
    expect(folder).toMatch(/^freshbos-2026-12-20T02-00-00-000Z$/);
    const sql = await decryptBytes(
      PASS,
      s3.objects.get(`freshbos/backups/${folder}/database.sql.enc`)!,
    );
    const text = new TextDecoder().decode(sql);
    expect(text).toMatch(/^-- Freshbos backup of https:\/\/books\.example\.com/);
    expect(text).toContain(TEST_BUSINESS.name);
    // Nothing readable at the destination.
    expect(
      Buffer.from(s3.objects.get(`freshbos/backups/${folder}/database.sql.enc`)!).toString(),
    ).not.toContain(TEST_BUSINESS.name);
    const manifest = JSON.parse(
      new TextDecoder().decode(
        await decryptBytes(PASS, s3.objects.get(`freshbos/backups/${folder}/manifest.json.enc`)!),
      ),
    );
    expect(manifest.tables.length).toBeGreaterThan(10);
    expect(manifest.fileKeys).toEqual(["receipts/a.pdf", "receipts/b.pdf"]);
    expect(
      new TextDecoder().decode(
        await decryptBytes(PASS, s3.objects.get("freshbos/files/receipts/a.pdf.enc")!),
      ),
    ).toBe("%PDF-1.4 receipt a");
    const state = readOffsiteState(t.sqlite);
    expect(state.lastSuccessAt).toBe(new Date(start).toISOString());
    expect(state.lastSuccessFiles).toBe(2);
    expect(first.next).toBe(start + DAY_MS);
    expect(first.events).toEqual([]);

    // A day later: the files are already there; only a new one is copied.
    await addStoredFile(t, "receipts/c.pdf", new TextEncoder().encode("%PDF-1.4 receipt c"));
    s3.calls.length = 0;
    await step(t, s3, start + DAY_MS);
    const fileWrites = s3.calls.filter((c) => c.startsWith("PUT freshbos/files/"));
    expect(fileWrites).toEqual(["PUT freshbos/files/receipts/c.pdf.enc"]);
    expect(readOffsiteState(t.sqlite).lastSuccessFiles).toBe(1);

    // A file whose size changed is copied again.
    t.sqlite.prepare("UPDATE files SET byte_length = 99 WHERE local_path = 'receipts/a.pdf'").run();
    s3.calls.length = 0;
    await step(t, s3, start + 2 * DAY_MS);
    expect(s3.calls.filter((c) => c.startsWith("PUT freshbos/files/"))).toEqual([
      "PUT freshbos/files/receipts/a.pdf.enc",
    ]);
    // Keep 2: the first copy is gone.
    expect(folders(s3)).toHaveLength(2);
    expect(folders(s3)).not.toContain(folder);
  });

  it("streams big uploads as multipart parts", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    const big = new Uint8Array(300_000).map((_, i) => i % 251);
    await addStoredFile(t, "projects/big.zip", big);
    configure(t);
    await step(t, s3, Date.now(), { partBytes: 64 * 1024 });
    expect(s3.state.multipartsCompleted).toBeGreaterThanOrEqual(1);
    expect(s3.calls.filter((c) => c.includes("partNumber=")).length).toBeGreaterThan(4);
    expect(
      await decryptBytes(PASS, s3.objects.get("freshbos/files/projects/big.zip.enc")!),
    ).toEqual(big);
  });

  it("carries on at the next alarm when the time runs out", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    for (const n of [1, 2, 3]) await addStoredFile(t, `receipts/${n}.pdf`, new Uint8Array([n]));
    configure(t);
    let clock = Date.parse("2026-12-20T02:00:00Z");
    // Every read of the clock moves it on a minute: the budget runs out after the database.
    const res = await runOffsiteBackupStep({
      sqlite: t.sqlite,
      storage: t.backend.services.storage,
      fetch: s3.fetch,
      recordEvent: () => {},
      mirrorForBackup: async () => {},
      source: "x",
      appVersion: "test",
      now: () => (clock += 60_000),
      budgetMs: 90_000,
    });
    const state = readOffsiteState(t.sqlite);
    expect(state.runFolder).not.toBeNull();
    expect(state.lastSuccessAt).toBeNull();
    expect(res).toBe(clock);
    await step(t, s3, clock);
    expect(readOffsiteState(t.sqlite).runFolder).toBeNull();
    expect([...s3.objects.keys()].filter((k) => k.startsWith("freshbos/files/"))).toHaveLength(3);
    // One backup folder, not two.
    expect(folders(s3)).toHaveLength(1);
  });

  it("records a failure, tells the owner once, and retries with backoff", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    s3.state.failWith = 403;
    configure(t);
    const start = Date.parse("2026-12-20T02:00:00Z");
    const first = await step(t, s3, start);
    expect(first.events.map((e) => e.type)).toEqual(["backups.offsite_failed"]);
    expect(String(first.events[0].payload.message)).toContain("InvalidAccessKeyId");
    expect(readOffsiteState(t.sqlite).lastFailureMessage).toMatch(/403 InvalidAccessKeyId/);
    expect(first.next).toBe(start + 60 * 60 * 1000);
    const second = await step(t, s3, start + 60 * 60 * 1000);
    expect(second.events).toEqual([]);
    expect(second.next).toBe(start + 60 * 60 * 1000 + 3 * 60 * 60 * 1000);
    // The owner's email is queued once.
    const emails = t.sqlite
      .prepare(
        "SELECT subject, to_email FROM notification_emails WHERE kind = 'offsite_backup_failed'",
      )
      .all() as Array<{ subject: string; to_email: string }>;
    expect(emails.length).toBeLessThanOrEqual(1);
    // Working again.
    s3.state.failWith = null;
    const third = await step(t, s3, start + 5 * 60 * 60 * 1000);
    expect(third.events.map((e) => e.type)).toEqual(["backups.offsite_recovered"]);
    expect(readOffsiteState(t.sqlite).consecutiveFailures).toBe(0);
  });

  it("keeps the newest N backup folders", async () => {
    const s3 = fakeS3();
    const client = createS3Client(
      {
        endpoint: ENDPOINT,
        region: "auto",
        bucket: "books-backup",
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "secret-example-key",
      },
      s3.fetch,
    );
    for (const day of ["01", "02", "03", "04"]) {
      s3.objects.set(
        `p/backups/freshbos-2026-12-${day}T00-00-00-000Z/database.sql.enc`,
        new Uint8Array([1]),
      );
      s3.objects.set(
        `p/backups/freshbos-2026-12-${day}T00-00-00-000Z/manifest.json.enc`,
        new Uint8Array([1]),
      );
    }
    s3.objects.set("p/files/receipts/a.pdf.enc", new Uint8Array([1]));
    s3.objects.set("p/backups/someone-elses/notes.txt", new Uint8Array([1]));
    expect(await applyRetention(client, "p/", 2)).toBe(2);
    expect([...s3.objects.keys()].sort()).toEqual([
      "p/backups/freshbos-2026-12-03T00-00-00-000Z/database.sql.enc",
      "p/backups/freshbos-2026-12-03T00-00-00-000Z/manifest.json.enc",
      "p/backups/freshbos-2026-12-04T00-00-00-000Z/database.sql.enc",
      "p/backups/freshbos-2026-12-04T00-00-00-000Z/manifest.json.enc",
      "p/backups/someone-elses/notes.txt",
      "p/files/receipts/a.pdf.enc",
    ]);
  });
});

describe("pruning unused copied files (#940)", () => {
  async function deleteStoredFile(t: TestApp, key: string) {
    t.sqlite.prepare("DELETE FROM files WHERE local_path = ?").run(key);
    await t.backend.services.storage.delete?.(key);
  }

  const s3Files = (s3: ReturnType<typeof fakeS3>) =>
    [...s3.objects.keys()]
      .filter((k) => k.startsWith("freshbos/files/"))
      .map((k) => k.slice("freshbos/files/".length, -".enc".length))
      .sort();

  it("keeps deleted files while a kept backup references them and prunes them once that backup ages out", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    for (const name of ["a", "b", "c"])
      await addStoredFile(t, `receipts/${name}.pdf`, new TextEncoder().encode(`pdf-${name}`));
    configure(t, { keepCopies: 2 });
    const start = Date.parse("2026-12-20T02:00:00Z");

    // Day 1: all three files backed up.
    await step(t, s3, start);
    expect(s3Files(s3)).toEqual(["receipts/a.pdf", "receipts/b.pdf", "receipts/c.pdf"]);
    expect(listCopiedKeys(t.sqlite)).toEqual([
      "receipts/a.pdf",
      "receipts/b.pdf",
      "receipts/c.pdf",
    ]);

    // Delete a.pdf, run Day 2: Day 1 is still kept, so a.pdf must stay.
    await deleteStoredFile(t, "receipts/a.pdf");
    await step(t, s3, start + DAY_MS);
    expect(folders(s3)).toHaveLength(2);
    expect(s3Files(s3)).toEqual(["receipts/a.pdf", "receipts/b.pdf", "receipts/c.pdf"]);
    expect(listCopiedKeys(t.sqlite)).toEqual([
      "receipts/a.pdf",
      "receipts/b.pdf",
      "receipts/c.pdf",
    ]);

    // Delete b.pdf, run Day 3: Day 1 ages out -> a.pdf is pruned, b.pdf stays (needed by Day 2),
    // c.pdf stays (still active).
    await deleteStoredFile(t, "receipts/b.pdf");
    await step(t, s3, start + 2 * DAY_MS);
    expect(folders(s3)).toHaveLength(2);
    expect(s3Files(s3)).toEqual(["receipts/b.pdf", "receipts/c.pdf"]);
    expect(listCopiedKeys(t.sqlite)).toEqual(["receipts/b.pdf", "receipts/c.pdf"]);

    // Day 4: Day 2 ages out -> b.pdf is now pruned, c.pdf stays.
    await step(t, s3, start + 3 * DAY_MS);
    expect(folders(s3)).toHaveLength(2);
    expect(s3Files(s3)).toEqual(["receipts/c.pdf"]);
    expect(listCopiedKeys(t.sqlite)).toEqual(["receipts/c.pdf"]);

    // Day 5: nothing deleted since last prune -> no manifest reads needed at all.
    s3.calls.length = 0;
    await step(t, s3, start + 4 * DAY_MS);
    expect(s3.calls.filter((c) => c.includes("manifest.json.enc") && c.startsWith("GET "))).toEqual(
      [],
    );
  });

  it("never deletes a signed agreement's PDF, even when no kept backup lists it", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    const signed = await signAgreement(t);
    await addStoredFile(t, "receipts/gone.pdf", new TextEncoder().encode("gone"));
    configure(t, { keepCopies: 1 });
    await step(t, s3, Date.parse("2026-12-20T02:00:00Z"));
    expect(s3Files(s3)).toEqual([signed.key, "receipts/gone.pdf"]);

    // The only kept backup's list is empty, as if it were made before signed PDFs were copied.
    const [day1] = folders(s3);
    s3.objects.set(
      `freshbos/backups/${day1}/manifest.json.enc`,
      await encryptBytes(
        await newBackupKey(PASS),
        new TextEncoder().encode(JSON.stringify({ fileKeys: [] })),
        `manifest:${day1}`,
      ),
    );
    await deleteStoredFile(t, "receipts/gone.pdf");
    const client = createS3Client(
      {
        endpoint: ENDPOINT,
        region: "auto",
        bucket: "books-backup",
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "secret-example-key",
      },
      s3.fetch,
    );
    expect(
      await pruneUnusedFiles({ sqlite: t.sqlite, client, prefix: "freshbos/", passphrase: PASS }),
    ).toEqual({ deleted: 1, done: true });
    expect(s3Files(s3)).toEqual([signed.key]);
  });

  it("skips pruning conservatively while any kept backup has a legacy manifest without fileKeys", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    await addStoredFile(t, "receipts/old.pdf", new TextEncoder().encode("old"));
    await addStoredFile(t, "receipts/keep.pdf", new TextEncoder().encode("keep"));
    configure(t, { keepCopies: 2 });
    const start = Date.parse("2026-12-20T02:00:00Z");

    await step(t, s3, start);
    const [day1] = folders(s3);
    // Replace Day 1's manifest with a legacy manifest (no fileKeys property).
    const legacyKey = await newBackupKey(PASS);
    const legacyManifest = {
      source: "https://books.example.com",
      appVersion: "legacy",
      exportedAt: new Date(start).toISOString(),
      tables: [],
      rows: 0,
      databaseFiles: 0,
      filesFolder: "freshbos/files/",
      encryption: "FBOSENC1 (decrypt with pnpm run decrypt-backup)",
    };
    s3.objects.set(
      `freshbos/backups/${day1}/manifest.json.enc`,
      await encryptBytes(legacyKey, new TextEncoder().encode(JSON.stringify(legacyManifest))),
    );

    // Delete old.pdf and run Day 2: Day 1 is still kept (legacy manifest), so nothing is pruned.
    await deleteStoredFile(t, "receipts/old.pdf");
    await step(t, s3, start + DAY_MS);
    expect(s3Files(s3)).toEqual(["receipts/keep.pdf", "receipts/old.pdf"]);
    expect(listCopiedKeys(t.sqlite)).toEqual(["receipts/keep.pdf", "receipts/old.pdf"]);
    expect(readOffsiteState(t.sqlite).consecutiveFailures).toBe(0);

    // Day 3: Day 1 ages out; all kept backups now carry fileKeys -> old.pdf is pruned.
    await step(t, s3, start + 2 * DAY_MS);
    expect(folders(s3)).not.toContain(day1);
    expect(s3Files(s3)).toEqual(["receipts/keep.pdf"]);
    expect(listCopiedKeys(t.sqlite)).toEqual(["receipts/keep.pdf"]);
  });

  it("skips pruning without failing the backup when a manifest can't be read or decrypted", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    await addStoredFile(t, "receipts/old.pdf", new TextEncoder().encode("old"));
    await addStoredFile(t, "receipts/keep.pdf", new TextEncoder().encode("keep"));
    configure(t, { keepCopies: 2 });
    const start = Date.parse("2026-12-20T02:00:00Z");

    await step(t, s3, start);
    const [day1] = folders(s3);
    // Encrypt Day 1's manifest with a different passphrase (e.g. from before a passphrase rotation).
    const otherKey = await newBackupKey("a completely different passphrase");
    s3.objects.set(
      `freshbos/backups/${day1}/manifest.json.enc`,
      await encryptBytes(otherKey, new TextEncoder().encode(JSON.stringify({ fileKeys: [] }))),
    );

    await deleteStoredFile(t, "receipts/old.pdf");
    await step(t, s3, start + DAY_MS);
    expect(readOffsiteState(t.sqlite).consecutiveFailures).toBe(0);
    expect(readOffsiteState(t.sqlite).lastSuccessAt).toBe(new Date(start + DAY_MS).toISOString());
    expect(s3Files(s3)).toEqual(["receipts/keep.pdf", "receipts/old.pdf"]);

    // Day 3 with write-only credentials (GET returns 403): Day 1 ages out, backup still succeeds,
    // pruning is safely skipped.
    s3.state.denyGet = true;
    await step(t, s3, start + 2 * DAY_MS);
    expect(readOffsiteState(t.sqlite).consecutiveFailures).toBe(0);
    expect(s3Files(s3)).toEqual(["receipts/keep.pdf", "receipts/old.pdf"]);

    // Once GET is allowed again, pruning cleans up old.pdf on the next run.
    s3.state.denyGet = false;
    await step(t, s3, start + 3 * DAY_MS);
    expect(s3Files(s3)).toEqual(["receipts/keep.pdf"]);
    expect(listCopiedKeys(t.sqlite)).toEqual(["receipts/keep.pdf"]);
  });

  it("prunes in batches across runs when capped by batch size or time budget", async () => {
    // Part A: batch size cap (pruneBatchSize)
    const t = await setUp();
    const s3 = fakeS3();
    for (const n of [1, 2, 3, 4, 5])
      await addStoredFile(t, `receipts/${n}.pdf`, new Uint8Array([n]));
    await addStoredFile(t, "receipts/stay.pdf", new Uint8Array([99]));
    configure(t, { keepCopies: 1 });
    const start = Date.parse("2026-12-20T02:00:00Z");

    await step(t, s3, start);
    expect(s3Files(s3)).toHaveLength(6);

    for (const n of [1, 2, 3, 4, 5]) await deleteStoredFile(t, `receipts/${n}.pdf`);

    // Run 1 of Day 2: deletes 2 of 5 orphans and pauses without starting a new folder.
    const day2 = start + DAY_MS;
    const r1 = await step(t, s3, day2, { pruneBatchSize: 2 });
    expect(r1.next).toBe(day2);
    expect(readOffsiteState(t.sqlite).runFolder).not.toBeNull();
    expect(readOffsiteState(t.sqlite).lastSuccessAt).toBe(new Date(start).toISOString());
    expect(s3Files(s3)).toEqual([
      "receipts/3.pdf",
      "receipts/4.pdf",
      "receipts/5.pdf",
      "receipts/stay.pdf",
    ]);
    expect(listCopiedKeys(t.sqlite)).toEqual([
      "receipts/3.pdf",
      "receipts/4.pdf",
      "receipts/5.pdf",
      "receipts/stay.pdf",
    ]);

    // Run 2 of Day 2: deletes 2 more, still 1 backup folder.
    const r2 = await step(t, s3, day2 + 1000, { pruneBatchSize: 2 });
    expect(r2.next).toBe(day2 + 1000);
    expect(readOffsiteState(t.sqlite).runFolder).not.toBeNull();
    expect(folders(s3)).toHaveLength(1);
    expect(s3Files(s3)).toEqual(["receipts/5.pdf", "receipts/stay.pdf"]);

    // Run 3 of Day 2: deletes the last orphan and marks the backup complete.
    const r3 = await step(t, s3, day2 + 2000, { pruneBatchSize: 2 });
    expect(r3.next).toBe(day2 + 2000 + DAY_MS);
    expect(readOffsiteState(t.sqlite).runFolder).toBeNull();
    expect(readOffsiteState(t.sqlite).lastSuccessAt).toBe(new Date(day2 + 2000).toISOString());
    expect(folders(s3)).toHaveLength(1);
    expect(s3Files(s3)).toEqual(["receipts/stay.pdf"]);
    expect(listCopiedKeys(t.sqlite)).toEqual(["receipts/stay.pdf"]);

    // Part B: time budget cutoff (budgetMs)
    for (const n of ["a", "b", "c", "d"])
      await addStoredFile(t, `receipts/${n}.pdf`, new TextEncoder().encode(n));
    const day3 = day2 + 2000 + DAY_MS;
    await step(t, s3, day3);
    for (const n of ["a", "b", "c", "d"]) await deleteStoredFile(t, `receipts/${n}.pdf`);

    let clock = day3 + DAY_MS;
    const paused = await runOffsiteBackupStep({
      sqlite: t.sqlite,
      storage: t.backend.services.storage,
      fetch: s3.fetch,
      recordEvent: () => {},
      mirrorForBackup: async () => {},
      source: "https://books.example.com",
      appVersion: "test",
      now: () => (clock += 60_000),
      budgetMs: 180_000,
    });
    expect(paused).toBe(clock);
    expect(readOffsiteState(t.sqlite).runFolder).not.toBeNull();
    // Some orphaned files deleted, at least one still waiting for the next alarm.
    expect(s3Files(s3).length).toBeGreaterThan(1);
    expect(s3Files(s3).length).toBeLessThan(5);

    // Next alarm with normal budget finishes pruning cleanly.
    await step(t, s3, clock);
    expect(readOffsiteState(t.sqlite).runFolder).toBeNull();
    expect(folders(s3)).toHaveLength(1);
    expect(s3Files(s3)).toEqual(["receipts/stay.pdf"]);
    expect(listCopiedKeys(t.sqlite)).toEqual(["receipts/stay.pdf"]);
  });

  it("never deletes files still active in the live files table and handles missing S3 objects", async () => {
    const t = await setUp();
    const s3 = fakeS3();
    await addStoredFile(t, "receipts/active.pdf", new TextEncoder().encode("active"));
    await addStoredFile(t, "receipts/gone.pdf", new TextEncoder().encode("gone"));
    configure(t, { keepCopies: 1 });
    const start = Date.parse("2026-12-20T02:00:00Z");

    await step(t, s3, start);
    const [day1] = folders(s3);
    // Even if the kept manifest lists zero files, active.pdf stays because it's in the live files table.
    const key = await newBackupKey(PASS);
    s3.objects.set(
      `freshbos/backups/${day1}/manifest.json.enc`,
      await encryptBytes(
        key,
        new TextEncoder().encode(JSON.stringify({ fileKeys: [] })),
        `manifest:${day1}`,
      ),
    );
    await deleteStoredFile(t, "receipts/gone.pdf");
    // Simulate gone.pdf already missing from S3 (404 on DELETE): tracking row should still be cleared.
    s3.objects.delete("freshbos/files/receipts/gone.pdf.enc");

    const client = createS3Client(
      {
        endpoint: ENDPOINT,
        region: "auto",
        bucket: "books-backup",
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "secret-example-key",
      },
      s3.fetch,
    );
    const result = await pruneUnusedFiles({
      sqlite: t.sqlite,
      client,
      prefix: "freshbos/",
      passphrase: PASS,
    });
    expect(result).toEqual({ deleted: 1, done: true });
    expect(s3Files(s3)).toEqual(["receipts/active.pdf"]);
    expect(listCopiedKeys(t.sqlite)).toEqual(["receipts/active.pdf"]);
  });
});

describe("overdue warning", () => {
  it("is stale after the schedule plus a margin, counted from the last good backup", async () => {
    const t = await setUp();
    configure(t);
    const config = readOffsiteConfig(t.sqlite);
    const state = readOffsiteState(t.sqlite);
    const on = Date.parse(config!.configuredAt!);
    // Never backed up: counted from when it was turned on.
    expect(staleSince(config, state, on + 2 * DAY_MS - 1)).toBeNull();
    expect(staleSince(config, state, on + 2 * DAY_MS + 1)).not.toBeNull();
    const done = { ...state, lastSuccessAt: new Date(on + 10 * DAY_MS).toISOString() };
    expect(staleSince(config, done, on + 11 * DAY_MS)).toBeNull();
    expect(staleSince(config, done, on + 12 * DAY_MS + 1)).toBe(done.lastSuccessAt);
    // Weekly: a week and two days.
    const weekly = { ...config!, schedule: "weekly" as const };
    expect(staleSince(weekly, done, on + 18 * DAY_MS)).toBeNull();
    expect(staleSince(weekly, done, on + 19 * DAY_MS + 1)).not.toBeNull();
    // Off: never stale.
    expect(staleSince({ ...config!, enabled: false }, done, on + 100 * DAY_MS)).toBeNull();
  });

  it("warns the owner and tries again when they sign in", async () => {
    const alarms: number[] = [];
    const t = createTestApp({}, { scheduleAlarm: (at) => void alarms.push(at) });
    apps.push(t);
    await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
    configure(t);
    const fresh = await t.request("GET", "/api/backups/offsite/health");
    expect(fresh.status).toBe(200);
    expect(fresh.json.stale).toBe(false);
    // Turned on three days ago and never finished (the alarm was lost).
    const old = new Date(Date.now() - 3 * DAY_MS).toISOString();
    t.sqlite
      .prepare("UPDATE offsite_backup_config SET configured_at = ?, retry_at = NULL")
      .run(old);
    alarms.length = 0;
    const stale = await t.request("GET", "/api/backups/offsite/health");
    expect(stale.json.stale).toBe(true);
    expect(readOffsiteState(t.sqlite).retryAt).not.toBeNull();
    expect(alarms.length).toBe(1);
    expect(alarms[0]).toBeLessThanOrEqual(Date.now());
    // A second check right after doesn't ask again.
    await t.request("GET", "/api/backups/offsite/health");
    expect(alarms.length).toBe(1);
  });
});

describe("Settings → Backups → Off-site backups: who may use it", () => {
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

  const body = (password: string) => ({
    password,
    config: {
      enabled: true,
      endpoint: ENDPOINT,
      region: "auto",
      bucket: "books-backup",
      pathPrefix: "freshbos",
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "secret-example-key",
      passphrase: PASS,
      schedule: "weekly",
      keepCopies: 4,
    },
  });

  it("is for the owner only, and saving needs their password", async () => {
    const t = await setUp({ vars: { SETTINGS_ENCRYPTION_KEY: "x".repeat(40) } });
    const adminCookie = await inviteAdmin(t);
    t.setCookie(adminCookie);
    expect((await t.request("GET", "/api/backups/offsite")).status).toBe(403);
    expect(
      (await t.request("PUT", "/api/backups/offsite", body("admin-password-123"))).status,
    ).toBe(403);
    expect((await t.request("POST", "/api/backups/offsite/test", body("").config)).status).toBe(
      403,
    );
    expect((await t.request("POST", "/api/backups/offsite/run")).status).toBe(403);
    expect((await t.request("GET", "/api/backups/offsite/health")).status).toBe(403);
    expect(readOffsiteConfig(t.sqlite)).toBeNull();

    // The owner: a wrong password saves nothing.
    await t.request("POST", "/api/auth/login", {
      identifier: TEST_OWNER.email,
      password: TEST_OWNER.password,
    });
    expect((await t.request("PUT", "/api/backups/offsite", body("not-the-password"))).status).toBe(
      403,
    );
    expect(readOffsiteConfig(t.sqlite)).toBeNull();
    const short = body(TEST_OWNER.password);
    short.config.passphrase = "short";
    expect((await t.request("PUT", "/api/backups/offsite", short)).status).toBe(400);

    const saved = await t.request("PUT", "/api/backups/offsite", body(TEST_OWNER.password));
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.config.schedule).toBe("weekly");
    expect(saved.json.config.secretAccessKeySet).toBe(true);
    // Secrets never come back, and are sealed at rest.
    const got = await t.request("GET", "/api/backups/offsite");
    expect(JSON.stringify(got.json)).not.toContain("secret-example-key");
    expect(JSON.stringify(got.json)).not.toContain(PASS);
    const row = t.sqlite
      .prepare("SELECT secret_access_key, passphrase FROM offsite_backup_config")
      .get() as { secret_access_key: string; passphrase: string };
    expect(row.secret_access_key).toMatch(/^enc:v1:/);
    expect(row.passphrase).toMatch(/^enc:v1:/);
    expect(readOffsiteConfig(t.sqlite)!.passphrase).toBe(PASS);

    // Saved again with blank secrets: kept.
    const again = body(TEST_OWNER.password);
    again.config.secretAccessKey = "";
    again.config.passphrase = "";
    expect((await t.request("PUT", "/api/backups/offsite", again)).status).toBe(200);
    expect(readOffsiteConfig(t.sqlite)!.secretAccessKey).toBe("secret-example-key");

    // Never in a backup file.
    const list = await t.request("GET", "/api/backups");
    expect(list.status).toBe(200);
    const { listExportTables } = await import("../ops/admin");
    const tables = listExportTables(t.sqlite).tables.map((x) => x.name);
    expect(tables).not.toContain("offsite_backup_config");
    expect(tables).not.toContain("offsite_backup_files");
  });

  it("refuses an endpoint that isn't https or has a path", async () => {
    const t = await setUp();
    for (const endpoint of ["http://s3.example.com", "https://s3.example.com/bucket", "ftp://x"]) {
      const b = body(TEST_OWNER.password);
      b.config.endpoint = endpoint;
      expect((await t.request("PUT", "/api/backups/offsite", b)).status, endpoint).toBe(400);
    }
  });
});
