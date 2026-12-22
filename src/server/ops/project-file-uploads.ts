/**
 * Project files up to 50 MB (FreshBooks: documents and spreadsheets on a project). A Durable Object
 * call carries at most 32 MiB, so these never pass through one: the Worker route
 * (src/server/project-file-upload.ts) asks `start` here with the file's name, size and first bytes,
 * streams the body straight into the FILES R2 bucket under the key it gets back, then calls
 * `finish`, which checks the stored object and records the file. Only metadata reaches the
 * database. Without R2 the routes send the bytes in one call instead (10 MB limit).
 *
 * Staff and the client portal share these checks; each op does its own access check first.
 */
import { z } from "zod";
import { files } from "../../db/schema";
import { eq } from "drizzle-orm";
import {
  ALLOWED_UPLOAD_TYPES,
  MAX_PROJECT_FILE_BYTES,
  PROJECT_DOCUMENT_TYPES,
  SNIFF_BYTES,
  sniffProjectFileType,
  storageExtension,
} from "../file-storage";
import {
  DOCUMENT_ATTACHMENT_RELATION,
  linkFileToEntity,
  listDocumentAttachments,
} from "../repositories/files";
import {
  newStorageKey,
  PROJECT_FILE_TYPE_ERROR,
  recordStoredFile,
  UPLOAD_KEY_PATTERN,
} from "./domain-files";
import { reserveDemoUpload } from "../demo/uploads";
import { OpError } from "./types";
import type { OpContext } from "./types";

/** Most files one project can hold. */
export const MAX_PROJECT_FILES = 200;

export const PROJECT_FILE_TOO_LARGE = "File is too large (max 50 MB)";

/** What the route knows before it stores the bytes. */
export const ProjectUploadStartFields = z.object({
  filename: z.string().max(500),
  byteLength: z.number().int().nonnegative(),
  head: z.instanceof(Uint8Array),
});

/** What the route stored. */
export const ProjectUploadFinishFields = z.object({
  filename: z.string().max(500),
  byteLength: z.number().int().positive(),
  key: z.string().max(200),
  mediaType: z.string().max(200),
});

export function assertProjectHasRoom(ctx: Pick<OpContext, "db">, projectSourceId: string): void {
  if (listDocumentAttachments(ctx.db, "project", projectSourceId).length >= MAX_PROJECT_FILES)
    throw new OpError(
      400,
      `A project can have at most ${MAX_PROJECT_FILES} files. Remove one first.`,
      {
        code: "too_many_files",
      },
    );
}

/** Checks the size, the type (from the first bytes and the name) and the project's file limit; returns where to store it. */
export function startProjectUpload(
  ctx: Pick<OpContext, "db" | "sqlite" | "env">,
  projectSourceId: string,
  input: z.infer<typeof ProjectUploadStartFields>,
): { key: string; mediaType: string } {
  if (input.byteLength === 0) throw new OpError(400, "No file payload provided");
  if (input.byteLength > MAX_PROJECT_FILE_BYTES) throw new OpError(413, PROJECT_FILE_TOO_LARGE);
  if (input.head.byteLength === 0 || input.head.byteLength > SNIFF_BYTES)
    throw new OpError(400, "No file payload provided");
  assertProjectHasRoom(ctx, projectSourceId);
  const mediaType = sniffProjectFileType(input.head, input.filename);
  if (!mediaType) throw new OpError(415, PROJECT_FILE_TYPE_ERROR);
  const key = newStorageKey(mediaType);
  if (ctx.env.demo) reserveDemoUpload(ctx.sqlite, key, input.byteLength);
  return { key, mediaType };
}

/**
 * Records a file the route stored under `key`: the key must be a fresh one of ours for that type,
 * the stored object must be there with the size the route sent, and the project must still have
 * room. Links it to the project and returns the file's source ID.
 */
export async function finishProjectUpload(
  ctx: Pick<OpContext, "db" | "storage" | "session">,
  projectSourceId: string,
  input: z.infer<typeof ProjectUploadFinishFields>,
  extraRaw: Record<string, unknown> = {},
): Promise<string> {
  const { key, mediaType, byteLength } = input;
  if (!(mediaType in ALLOWED_UPLOAD_TYPES) && !(mediaType in PROJECT_DOCUMENT_TYPES))
    throw new OpError(415, PROJECT_FILE_TYPE_ERROR);
  const match = UPLOAD_KEY_PATTERN.exec(key);
  if (!match || (match[2] ?? "") !== storageExtension(mediaType))
    throw new OpError(400, "Invalid storage key");
  if (byteLength > MAX_PROJECT_FILE_BYTES) throw new OpError(413, PROJECT_FILE_TOO_LARGE);
  if (ctx.db.select({ id: files.id }).from(files).where(eq(files.localPath, key)).get())
    throw new OpError(409, "This upload was already recorded");
  assertProjectHasRoom(ctx, projectSourceId);
  const stored = ctx.storage.head ? await ctx.storage.head(key) : null;
  if (!stored || stored.size !== byteLength)
    throw new OpError(400, "The upload didn't finish. Try again.", { code: "upload_incomplete" });
  const fileSourceId = recordStoredFile(ctx.db, {
    key,
    filename: input.filename,
    mediaType,
    byteLength,
    sha256: null,
    rawJson: {
      origin: "upload",
      entityType: "project",
      entitySourceId: projectSourceId,
      ...(ctx.session ? { uploadedBy: ctx.session.member.userSourceId } : {}),
      ...extraRaw,
    },
  });
  linkFileToEntity(ctx.db, {
    fileSourceId,
    entityType: "project",
    entitySourceId: projectSourceId,
    relation: DOCUMENT_ATTACHMENT_RELATION,
  });
  return fileSourceId;
}

/** Where a stored file is, for the Worker to stream it from R2 (keys only ever come from here). */
export type StoredFileLocation = {
  key: string;
  mediaType: string;
  filename: string;
  byteLength: number | null;
};
