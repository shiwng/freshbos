/**
 * Images in proposal sections (src/shared/rich-text.ts): a section refers to a stored file by id
 * (`<img data-file-id="…">`). The share page reads them through a token route that serves only the
 * files the estimate's sections refer to; the binary PDF embeds the PNG and JPEG ones.
 */
import { and, eq } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import { estimates, fileLinks, files } from "../../db/schema";
import { INLINE_IMAGE_RELATION } from "../repositories/files";
import { proposalSectionFileIds } from "../../shared/rich-text";
import type { FileStorage } from "../file-storage";
import { INLINE_SAFE_TYPES } from "../file-storage";
import { pdfImageFrom } from "./pdf-image";
import type { PdfImage } from "./pdf-image";

type EstimateLike = { sourceId?: string | null; proposalSectionsJson?: unknown; rawJson?: unknown };

/**
 * The sections a create or update body sets, under any of the keys the repository reads
 * (src/server/repositories/resources.ts). Undefined when it doesn't set them.
 */
export function proposalSectionsInput(body: Record<string, unknown>): unknown {
  return body.proposalSections ?? body.proposal_sections ?? body.proposalSectionsJson;
}

/** Whether the estimate's text may show the file: saving linked it (relation `inline-image`). */
function linkedToEstimate(db: DatabaseClient, estimateSourceId: string, fileSourceId: string) {
  return Boolean(
    db
      .select({ id: fileLinks.id })
      .from(fileLinks)
      .where(
        and(
          eq(fileLinks.fileSourceId, fileSourceId),
          eq(fileLinks.entityType, "estimate"),
          eq(fileLinks.entitySourceId, estimateSourceId),
          eq(fileLinks.relation, INLINE_IMAGE_RELATION),
        ),
      )
      .get(),
  );
}

/** The stored sections of an estimate (column first, then the raw record). */
export function storedProposalSections(est: EstimateLike): unknown {
  if (est.proposalSectionsJson) return est.proposalSectionsJson;
  const raw = est.rawJson;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    return r.proposalSections ?? r.proposal_sections ?? null;
  }
  return null;
}

/** The file ids an estimate's sections show as images. */
export function proposalImageIds(est: EstimateLike): string[] {
  return proposalSectionFileIds(storedProposalSections(est));
}

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/**
 * The bytes of an image a proposal's sections refer to, or null when the file isn't referenced,
 * isn't linked to the estimate, isn't an inline-safe image, or is missing. Only keys from the
 * database are read.
 */
export async function readProposalImage(
  db: DatabaseClient,
  storage: FileStorage,
  est: EstimateLike,
  fileSourceId: string,
): Promise<{ bytes: Uint8Array; mediaType: string; filename: string } | null> {
  if (!proposalImageIds(est).includes(fileSourceId)) return null;
  if (!est.sourceId || !linkedToEstimate(db, est.sourceId, fileSourceId)) return null;
  const row = db.select().from(files).where(eq(files.sourceId, fileSourceId)).get();
  const mediaType = row?.mediaType === "image/jpg" ? "image/jpeg" : (row?.mediaType ?? "");
  if (!row?.localPath || !mediaType.startsWith("image/") || !INLINE_SAFE_TYPES.has(mediaType)) {
    return null;
  }
  const obj = await storage.get(row.localPath);
  if (!obj) return null;
  return {
    bytes: await readAll(obj.body),
    mediaType,
    filename: row.originalFilename ?? "image",
  };
}

/** Most images one proposal PDF embeds. */
const MAX_PROPOSAL_PDF_IMAGES = 30;
/**
 * Most bytes of stored images one proposal PDF reads, all images together: past it, the rest are
 * left out (their alt text is shown). Each image is up to 10 MB, and the PDF copies them again.
 */
export const MAX_PROPOSAL_PDF_IMAGE_BYTES = 24 * 1024 * 1024;

/**
 * The PNG and JPEG images of an estimate's proposal sections, decoded for the binary PDF, by file
 * id. Images that can't be read or decoded are left out (the PDF then shows their alt text), and so
 * are those past MAX_PROPOSAL_PDF_IMAGE_BYTES, by their stored size before they're read.
 */
export async function loadProposalImages(
  db: DatabaseClient,
  storage: FileStorage | null,
  estimateSourceId: string,
): Promise<Map<string, PdfImage>> {
  const out = new Map<string, PdfImage>();
  if (!storage) return out;
  const est = db.select().from(estimates).where(eq(estimates.sourceId, estimateSourceId)).get();
  if (!est) return out;
  let total = 0;
  for (const id of proposalImageIds(est).slice(0, MAX_PROPOSAL_PDF_IMAGES)) {
    try {
      const stored = db
        .select({ byteLength: files.byteLength })
        .from(files)
        .where(eq(files.sourceId, id))
        .get();
      const storedBytes = Math.max(0, stored?.byteLength ?? 0);
      if (total + storedBytes > MAX_PROPOSAL_PDF_IMAGE_BYTES) continue;
      const found = await readProposalImage(db, storage, est, id);
      if (!found) continue;
      // Counted by the larger of its stored size and what was read (a missing or wrong size).
      const size = Math.max(storedBytes, found.bytes.byteLength);
      if (total + size > MAX_PROPOSAL_PDF_IMAGE_BYTES) continue;
      total += size;
      const img = await pdfImageFrom(found.bytes);
      if (img) out.set(id, img);
    } catch {
      // Unreadable image: left out.
    }
  }
  return out;
}

const proposalPdfQueue = new WeakMap<object, Promise<unknown>>();

/**
 * Runs `build` after any other one queued under `key` (a business's database) has finished: a
 * proposal PDF holds its images in memory twice while it's built, so share-link requests build one
 * at a time instead of all at once.
 */
export function oneProposalPdfAtATime<T>(key: object, build: () => Promise<T>): Promise<T> {
  const before = proposalPdfQueue.get(key) ?? Promise.resolve();
  const run = before.then(build, build);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  proposalPdfQueue.set(key, settled);
  void settled.then(() => {
    if (proposalPdfQueue.get(key) === settled) proposalPdfQueue.delete(key);
  });
  return run;
}
