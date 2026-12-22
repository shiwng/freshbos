/**
 * A route that runs an op and then acts on its business again (reads the op's file from R2,
 * restarts the object after a restore) does so in the business the op ran in. callOp may run the
 * op somewhere else than the request names (a remembered business the person isn't in, or one that
 * doesn't exist: src/server/rpc.ts fallBack), so the follow-up never works the business out from
 * the request a second time.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { configurePitr, listRestorePoints, recordRestorePoint } from "./backups/restore-points";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });

const SAM = { ...TEST_OWNER, firstName: "Sam", email: "sam@globex.example.com" };

/** Jane owns Acme (business #1); Sam owns Globex only. */
async function install() {
  const acme = createTestApp();
  apps.push(acme);
  expect(
    (
      await acme.request(
        "POST",
        "/api/setup",
        { business: { ...TEST_BUSINESS, name: "Acme Inc." }, owner: TEST_OWNER },
        ip(),
      )
    ).status,
  ).toBe(200);
  const globex = createSecondBusiness(acme, "Globex Ltd.");
  apps.push(globex);
  expect(
    (
      await globex.request(
        "POST",
        "/api/setup",
        { business: { ...TEST_BUSINESS, name: "Globex Ltd." }, owner: SAM },
        ip(),
      )
    ).status,
  ).toBe(200);
  const acmeId = acme.world.directory.service.registerBusiness("primary", "").businessId;
  return { acme, globex, acmeId, globexId: globex.businessId!, samCookie: globex.getCookie() };
}

function fakePitr() {
  let n = 0;
  return {
    getCurrentBookmark: vi.fn(async () => `bookmark-${++n}`),
    onNextSessionRestoreBookmark: vi.fn(async () => `undo-${++n}`),
  };
}

describe("a route's follow-up stays in the business its op ran in", { timeout: 60_000 }, () => {
  it("a restore restarts the restoring business, never the one a stale cookie names", async () => {
    const { acme, globex, acmeId, samCookie } = await install();
    const acmePitr = fakePitr();
    const globexPitr = fakePitr();
    configurePitr(acme.sqlite, acmePitr);
    configurePitr(globex.sqlite, globexPitr);
    const point = recordRestorePoint(globex.sqlite, {
      bookmark: "globex-before-update",
      kind: "update",
      schemaFrom: 16,
      schemaTo: 17,
      appVersion: "1.0.0",
      note: null,
      createdAt: new Date().toISOString(),
    })!;
    // Sam's browser remembers Acme (a business he isn't in), and the request names no business.
    acme.setCookie(`${samCookie}; freshbos_business=${acmeId}`);
    const res = await acme.request(
      "POST",
      "/api/backups/restore-points/restore",
      { id: point.id, password: SAM.password },
      ip(),
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    // The op ran in Globex, Sam's own business...
    expect(globexPitr.onNextSessionRestoreBookmark).toHaveBeenCalledWith("globex-before-update");
    // ...so Globex restarts and records it; Acme is left alone.
    expect(globex.backend.restarts ?? 0).toBe(1);
    expect(acme.backend.restarts ?? 0).toBe(0);
    expect(listRestorePoints(acme.sqlite).some((p) => p.kind === "undo")).toBe(false);
    expect(listRestorePoints(globex.sqlite).some((p) => p.kind === "undo")).toBe(true);
  });

  it("a stored file is read from the R2 place of the business that checked access", async () => {
    const { acme, globex, globexId, samCookie } = await install();
    const KEY = "blobs/expense-attachment-1001.pdf";
    const ACME_BYTES = new TextEncoder().encode("%PDF-1.4 Acme Inc. receipt");
    const GLOBEX_BYTES = new TextEncoder().encode("%PDF-1.4 Globex Ltd. receipt");
    // One bucket for the install: business #1 keeps plain keys, Globex keeps b/<its id>/….
    const objects = new Map<string, Uint8Array>([
      [KEY, ACME_BYTES],
      [`b/${globexId}/${KEY}`, GLOBEX_BYTES],
    ]);
    const gets: string[] = [];
    const bucket = {
      async get(key: string) {
        gets.push(key);
        const bytes = objects.get(key);
        return bytes
          ? { body: new Blob([bytes as BlobPart]).stream(), size: bytes.byteLength }
          : null;
      },
    };
    acme.backend.bindings = { FILES: bucket };
    globex.backend.bindings = { FILES: bucket };
    // A row in Globex's own books naming that key (as a restored backup could).
    globex.sqlite
      .prepare(
        `INSERT INTO files (source_id, original_filename, local_path, media_type, byte_length, storage_status, raw_json)
         VALUES ('f-1001', 'receipt.pdf', ?, 'application/pdf', ?, 'stored', '{}')`,
      )
      .run(KEY, GLOBEX_BYTES.byteLength);
    // Sam's request names no business, and his cookie names one that doesn't exist.
    const res = await acme.app.request("https://books.example.com/api/files/f-1001/content", {
      headers: { Cookie: `${samCookie}; freshbos_business=x`, ...ip() },
    });
    expect(res.status).toBe(200);
    const body = new Uint8Array(await res.arrayBuffer());
    expect(new TextDecoder().decode(body)).toBe(new TextDecoder().decode(GLOBEX_BYTES));
    expect(gets).toEqual([`b/${globexId}/${KEY}`]);
  });
});
