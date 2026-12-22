/**
 * Images in proposal sections are served to anyone with the estimate's share link and drawn in its
 * PDF, so saving one checks that the editor can open the file, whatever key the sections come in
 * and however the HTML quotes the id. Missing and unreadable files are refused alike. The share
 * page and PDF only serve files linked to the estimate (relation `inline-image`).
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { estimates, expenses, fileLinks, files } from "../../db/schema";
import { eq } from "drizzle-orm";
import { createTeamMemberRecord } from "../services/auth-service";
import {
  loadProposalImages,
  MAX_PROPOSAL_PDF_IMAGE_BYTES,
  readProposalImage,
} from "../services/proposal-images";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp>;
afterEach(() => t?.close());

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);
const RECEIPT = "expense-attachment:900";

async function setup() {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const owner = t.getCookie();
  // The owner's receipt, on the owner's expense.
  await t.storage.put("uploads/receipt-900", PNG, "image/png");
  t.db
    .insert(files)
    .values({
      sourceId: RECEIPT,
      originalFilename: "receipt.png",
      localPath: "uploads/receipt-900",
      mediaType: "image/png",
      storageStatus: "stored",
      rawJson: {},
    })
    .run();
  t.db.insert(expenses).values({ sourceId: "exp-owner", rawJson: {} }).run();
  t.db
    .insert(fileLinks)
    .values({
      fileSourceId: RECEIPT,
      entityType: "expense",
      entitySourceId: "exp-owner",
      relation: "receipt",
    })
    .run();
  const member = createTeamMemberRecord(
    t.db,
    {
      email: "sales@example.com",
      firstName: "Sam",
      role: "employee",
      customPermissions: { modules: { estimates: true } },
    },
    { status: "Active" },
  );
  return { owner, member: t.sessionCookie(member.userSourceId) };
}

const section = (content: string) => [{ id: "s1", title: "Scope", content }];

describe("proposal images a member can't open", () => {
  it("are refused on create and update, under every sections key and quoting style", async () => {
    const { member } = await setup();
    t.setCookie(member);
    expect(
      (await t.request("GET", `/api/files/${encodeURIComponent(RECEIPT)}/content`)).status,
    ).toBe(404);

    const bodies = [
      `<p>x</p><img data-file-id="${RECEIPT}" alt="">`,
      `<p>x</p><img data-file-id='${RECEIPT}' alt="">`,
      `<p>x</p><img data-file-id=${RECEIPT}>`,
    ];
    for (const key of ["proposalSections", "proposal_sections", "proposalSectionsJson"]) {
      for (const html of bodies) {
        const res = await t.request("POST", "/api/resources/estimates", {
          documentType: "proposal",
          rich_proposal: true,
          [key]: section(html),
          lines: [{ name: "Website", qty: 1, unitCost: 1 }],
        });
        expect(res.status, `${key} ${html}`).toBe(404);
      }
    }

    const created = await t.request("POST", "/api/resources/estimates", {
      documentType: "proposal",
      rich_proposal: true,
      proposalSections: section("<p>No image</p>"),
      lines: [{ name: "Website", qty: 1, unitCost: 1 }],
    });
    expect(created.status).toBe(201);
    const id = created.json.data.sourceId as string;
    const updated = await t.request("PUT", `/api/resources/estimates/${id}`, {
      proposalSectionsJson: section(`<img data-file-id='${RECEIPT}'>`),
    });
    expect(updated.status).toBe(404);
    const links = t.sqlite
      .prepare("SELECT entity_type FROM file_links WHERE file_source_id = ?")
      .all(RECEIPT);
    expect(links).toEqual([{ entity_type: "expense" }]);
  });

  it("refuse a missing file the same way as one the member can't open", async () => {
    const { member } = await setup();
    t.setCookie(member);
    const save = (fileId: string) =>
      t.request("POST", "/api/resources/estimates", {
        documentType: "proposal",
        rich_proposal: true,
        proposalSections: section(`<img data-file-id="${fileId}" alt="">`),
        lines: [{ name: "Website", qty: 1, unitCost: 1 }],
      });
    const unreadable = await save(RECEIPT);
    const missing = await save("expense-attachment:901");
    expect(missing.status).toBe(unreadable.status);
    expect(missing.json).toEqual(unreadable.json);
  });

  it("keep images the estimate already shows when it's saved again", async () => {
    const { owner } = await setup();
    t.setCookie(owner);
    const created = await t.request("POST", "/api/resources/estimates", {
      documentType: "proposal",
      rich_proposal: true,
      proposalSections: section(`<p>Plan</p><img data-file-id="${RECEIPT}" alt="">`),
      lines: [{ name: "Website", qty: 1, unitCost: 1 }],
    });
    expect(created.status).toBe(201);
    const id = created.json.data.sourceId as string;
    // The file is deleted later: saving the text again still works.
    t.sqlite.prepare("DELETE FROM file_links WHERE file_source_id = ?").run(RECEIPT);
    t.sqlite.prepare("DELETE FROM files WHERE source_id = ?").run(RECEIPT);
    const updated = await t.request("PUT", `/api/resources/estimates/${id}`, {
      proposalSections: section(`<p>Plan, again</p><img data-file-id="${RECEIPT}" alt="">`),
    });
    expect(updated.status, JSON.stringify(updated.json)).toBe(200);
  });
});

describe("the share page and PDF", () => {
  it("serve only images linked to the estimate", async () => {
    const { owner } = await setup();
    t.setCookie(owner);
    const created = await t.request("POST", "/api/resources/estimates", {
      documentType: "proposal",
      rich_proposal: true,
      proposalSections: section(`<img data-file-id="${RECEIPT}" alt="">`),
      lines: [{ name: "Website", qty: 1, unitCost: 1 }],
    });
    expect(created.status).toBe(201);
    const id = created.json.data.sourceId as string;
    const est = () => t.db.select().from(estimates).where(eq(estimates.sourceId, id)).get()!;
    expect(await readProposalImage(t.db, t.storage, est(), RECEIPT)).not.toBeNull();

    // Text that names a file without the estimate's link to it (written some other way).
    t.sqlite
      .prepare(
        "DELETE FROM file_links WHERE file_source_id = ? AND entity_type = 'estimate' AND relation = 'inline-image'",
      )
      .run(RECEIPT);
    expect(await readProposalImage(t.db, t.storage, est(), RECEIPT)).toBeNull();
    expect((await loadProposalImages(t.db, t.storage, id)).size).toBe(0);
    const share = await t.request("GET", `/api/estimates/${id}/share-link`);
    t.setCookie("");
    const img = await t.app.request(
      `https://books.example.com/api/public/estimates/${share.json.token}/images/${encodeURIComponent(RECEIPT)}`,
    );
    expect(img.status).toBe(404);
  });
});

describe("the share-link PDF's work", () => {
  /** An estimate showing `count` linked images, each `claimedBytes` by its stored size. */
  async function proposalWithImages(count: number, claimedBytes: number) {
    const { owner } = await setup();
    t.setCookie(owner);
    const ids = Array.from({ length: count }, (_, i) => `photo-${i}`);
    for (const id of ids) {
      await t.storage.put(`uploads/${id}`, PNG, "image/png");
      t.db
        .insert(files)
        .values({
          sourceId: id,
          originalFilename: `${id}.png`,
          localPath: `uploads/${id}`,
          mediaType: "image/png",
          byteLength: claimedBytes,
          storageStatus: "stored",
          rawJson: {},
        })
        .run();
    }
    const created = await t.request("POST", "/api/resources/estimates", {
      documentType: "proposal",
      rich_proposal: true,
      proposalSections: section(ids.map((id) => `<img data-file-id="${id}" alt="">`).join("")),
      lines: [{ name: "Website", qty: 1, unitCost: 1 }],
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const id = created.json.data.sourceId as string;
    const share = await t.request("GET", `/api/estimates/${id}/share-link`);
    t.setCookie("");
    return { id, token: share.json.token as string, ids };
  }

  it("reads no more image bytes than its limit, all images together", async () => {
    const { id } = await proposalWithImages(5, MAX_PROPOSAL_PDF_IMAGE_BYTES / 2 - 1);
    const reads: string[] = [];
    const get = t.storage.get.bind(t.storage);
    t.storage.get = async (key) => {
      reads.push(key);
      return get(key);
    };
    await loadProposalImages(t.db, t.storage, id);
    expect(reads).toEqual(["uploads/photo-0", "uploads/photo-1"]);
  });

  it("builds one share-link PDF at a time", async () => {
    const { token } = await proposalWithImages(2, 100);
    let reading = 0;
    let most = 0;
    const get = t.storage.get.bind(t.storage);
    t.storage.get = async (key) => {
      most = Math.max(most, ++reading);
      await new Promise((resolve) => setTimeout(resolve, 20));
      reading--;
      return get(key);
    };
    const pdf = () =>
      t.app.request(`https://books.example.com/api/public/estimates/${token}/pdf`, {
        headers: { "CF-Connecting-IP": "10.9.9.9" },
      });
    const results = await Promise.all([pdf(), pdf(), pdf()]);
    for (const res of results) expect(res.status).toBe(200);
    expect(most).toBe(1);
  });
});
