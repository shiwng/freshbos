/** Files and uploads: /api/files, /api/files/upload, /api/files/:sourceId[/content|/links]. */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { files } from "../../db/schema";
import {
  MAX_UPLOAD_BYTES,
  displayFilename,
  safeFilename,
  SNIFF_BYTES,
  sniffMediaType,
  sniffProjectFileType,
  storageExtension,
} from "../file-storage";
import {
  cleanRelation,
  deleteFileRecord,
  fileEntityExists,
  INLINE_IMAGE_RELATION,
  isFileEntityType,
  linkFileToEntity,
} from "../repositories/files";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { assertClientRefsVisible, assertVisible, canSeeClient, scopeOf } from "./record-scope";
import { canSeeProject, ownsExpense } from "../services/record-scope";
import { asClientError, PathId, stringOrNull } from "./domain-shared";
import { deleteDocumentLogoCopy } from "../services/document-logo";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const TOO_LARGE_ERROR = "File is too large (max 10 MB)";
export const UPLOAD_TYPE_ERROR =
  "Unsupported file type. Upload a PDF, PNG, JPEG, GIF, WebP or HEIC file.";
export const PROJECT_FILE_TYPE_ERROR =
  "Unsupported file type. Upload a PDF, an image, a Word, Excel or PowerPoint file (.docx, .xlsx, .pptx), a CSV or text file, or a ZIP.";

function inferMediaType(filename: string): string {
  const ext = (filename.match(/\.[a-z0-9]+$/i)?.[0] ?? "").toLowerCase();
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".heic") return "image/heic";
  return "application/octet-stream";
}

/**
 * Stores bytes whose type was already sniffed (an allowed upload type) in file storage and adds the
 * `files` row. Returns the new file's source ID. Used by uploads and by receipts emailed in.
 */
export async function storeFile(
  deps: { db: OpContext["db"]; storage: OpContext["storage"] },
  input: {
    bytes: Uint8Array;
    filename: string;
    mediaType: string;
    rawJson?: Record<string, unknown>;
  },
): Promise<string> {
  const { db, storage } = deps;
  const id = crypto.randomUUID();
  const key = `uploads/${id}${storageExtension(input.mediaType)}`;
  await storage.put(key, input.bytes, input.mediaType);
  const digest = await crypto.subtle.digest("SHA-256", input.bytes as unknown as ArrayBuffer);
  const sha256 = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return recordStoredFile(db, {
    key,
    filename: input.filename,
    mediaType: input.mediaType,
    byteLength: input.bytes.byteLength,
    sha256,
    rawJson: input.rawJson,
  });
}

/** A new storage key for a file of this media type (`uploads/<uuid><ext>`). */
export function newStorageKey(mediaType: string): string {
  return `uploads/${crypto.randomUUID()}${storageExtension(mediaType)}`;
}

/** The shape of every key `storeFile` and `newStorageKey` make. */
export const UPLOAD_KEY_PATTERN = /^uploads\/([0-9a-f-]{36})(\.[a-z]{2,5})?$/;

/**
 * Adds the `files` row for bytes already in storage under `key` (one of ours: `uploads/<uuid>…`).
 * Returns the new file's source ID.
 */
export function recordStoredFile(
  db: OpContext["db"],
  input: {
    key: string;
    filename: string;
    mediaType: string;
    byteLength: number;
    sha256: string | null;
    rawJson?: Record<string, unknown>;
  },
): string {
  const id = UPLOAD_KEY_PATTERN.exec(input.key)?.[1];
  if (!id) throw new OpError(400, "Invalid storage key");
  const safeName = safeFilename(input.filename);
  // Listed under the name it was uploaded with; stored and served under a plain one (#684).
  const displayName = displayFilename(input.filename);
  const fileSourceId = `local-file:${id}`;
  const now = new Date().toISOString();
  db.insert(files)
    .values({
      sourceId: fileSourceId,
      originalFilename: displayName,
      sourceFilename: safeName,
      mediaType: input.mediaType,
      localPath: input.key,
      byteLength: input.byteLength,
      sha256: input.sha256,
      storageStatus: "stored",
      downloadedAt: now,
      rawJson: { uploadedAt: now, ...input.rawJson },
    })
    .run();
  return fileSourceId;
}

type FileAccess = "read" | "write" | "delete";
type LinkRef = { entityType: string; entitySourceId: string };

const ACCESS_METHOD: Record<FileAccess, string> = { read: "GET", write: "POST", delete: "DELETE" };

/**
 * Whether the member may use a file linked to these records: an invoice or estimate attachment
 * needs the same permission as the document's own attachment endpoints, an expense receipt
 * needs the expense to be in the member's scope (employees see only their own expenses), a
 * project file needs the project (employees see only their assigned projects), and a bill's
 * document needs the Bills permission (the same as /api/bills/:id/files).
 */
function linksAllowed(ctx: OpContext, links: LinkRef[], access: FileAccess): boolean {
  const perms = ctx.session?.member.permissions;
  if (!perms) return false;
  let ownedExpense: ((id: string) => boolean) | null = null;
  let projectScope: ReturnType<typeof scopeOf> | null = null;
  for (const link of links) {
    if (link.entityType === "invoice" || link.entityType === "estimate") {
      const path = `/api/${link.entityType}s/${encodeURIComponent(link.entitySourceId)}/attachments`;
      if (!checkApiEndpointPermission(ACCESS_METHOD[access], path, perms).allowed) return false;
    } else if (link.entityType === "project") {
      // Project files: the project's own file endpoints' permission, a project the member may see,
      // and for changes a role that may change it (contractors only view).
      const path = `/api/projects/${encodeURIComponent(link.entitySourceId)}/files`;
      if (!checkApiEndpointPermission(ACCESS_METHOD[access], path, perms).allowed) return false;
      projectScope ??= scopeOf(ctx);
      if (!canSeeProject(projectScope, link.entitySourceId)) return false;
      if (access !== "read" && projectScope.projectsReadOnly) return false;
    } else if (link.entityType === "bill") {
      const path = `/api/bills/${encodeURIComponent(link.entitySourceId)}/files`;
      if (!checkApiEndpointPermission(ACCESS_METHOD[access], path, perms).allowed) return false;
    } else if (link.entityType === "agreement" || link.entityType === "agreement_template") {
      // An image in an agreement's (or template's) text: the permission to open the agreement.
      if (!checkApiEndpointPermission(ACCESS_METHOD[access], "/api/agreements", perms).allowed)
        return false;
      if (link.entityType === "agreement") {
        const row = ctx.sqlite
          .prepare("SELECT client_source_id FROM agreements WHERE source_id = ?")
          .get(link.entitySourceId) as { client_source_id: string | null } | undefined;
        if (!row || !canSeeClient(ctx, row.client_source_id)) return false;
      }
    } else if (link.entityType === "business" || link.entityType === "logo") {
      // The business profile and its logo: anyone on the team reads them (the logo is on every
      // document); only those who may change Settings (owners and admins) attach or change them.
      if (access !== "read" && !mayChangeBusinessProfile(ctx)) return false;
    } else if (link.entityType === "client") {
      // A client's files: the Clients permission, as for the client itself (reading also opens
      // through Invoices, as the client record does). Then members who see only the clients they work with (employees) read the
      // files of those clients, and change none (their clients are read-only to them).
      const path = `/api/clients/${encodeURIComponent(link.entitySourceId)}`;
      if (!checkApiEndpointPermission(ACCESS_METHOD[access], path, perms).allowed) return false;
      projectScope ??= scopeOf(ctx);
      if (projectScope.clients === "related") {
        if (access !== "read") return false;
        try {
          assertVisible(ctx, "clients", { sourceId: link.entitySourceId });
        } catch {
          return false;
        }
      }
    } else if (link.entityType === "expense") {
      // A receipt: the Expenses module first, as the other branches check their record's module.
      const path = `/api/expenses/${encodeURIComponent(link.entitySourceId)}`;
      if (!checkApiEndpointPermission(ACCESS_METHOD[access], path, perms).allowed) return false;
      if (!ownedExpense) {
        const scope = scopeOf(ctx);
        ownedExpense = (id) => {
          if (scope.expenses === "all") return true;
          const row = ctx.sqlite
            .prepare("SELECT staff_source_id FROM expenses WHERE source_id = ?")
            .get(id) as Record<string, unknown> | undefined;
          return Boolean(row) && ownsExpense(scope, row!);
        };
      }
      if (!ownedExpense(link.entitySourceId)) return false;
    }
    // Client Access: files of a hidden client's invoice, estimate, expense, project or client record.
    const parentKey =
      link.entityType === "invoice"
        ? "invoiceSourceId"
        : link.entityType === "estimate"
          ? "estimateSourceId"
          : link.entityType === "expense"
            ? "expenseSourceId"
            : link.entityType === "client"
              ? "clientSourceId"
              : link.entityType === "project"
                ? "projectSourceId"
                : null;
    if (parentKey) {
      try {
        assertClientRefsVisible(ctx, { [parentKey]: link.entitySourceId });
      } catch {
        return false;
      }
    }
  }
  return true;
}

function rawJsonOf(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object") return value as Record<string, unknown>;
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Owners and admins: the members who may change the business profile and Settings. */
function mayChangeBusinessProfile(ctx: OpContext): boolean {
  const perms = ctx.session?.member.permissions;
  return (
    Boolean(perms) && checkApiEndpointPermission("PUT", "/api/business-profile", perms!).allowed
  );
}

/**
 * A file linked to nothing yet: an upload waiting to become a receipt or a bill's document, a
 * receipt emailed in, an image pasted into rich text that hasn't been saved with its record. A
 * document uploaded for a new bill needs the Bills permission. Members who see only their own
 * expenses (employees) list and open only what they uploaded themselves; other people's receipts
 * and uploads stay hidden, even by id. Images in a saved record are linked to it
 * (syncInlineImageLinks) and follow that record's permission instead. A logo upload is readable by
 * the team (it's on every document).
 */
function unlinkedAllowed(
  ctx: OpContext,
  raw: Record<string, unknown>,
  access: FileAccess,
  listing: boolean,
): boolean {
  const perms = ctx.session?.member.permissions;
  if (!perms) return false;
  if (raw.entityType === "bill") {
    return checkApiEndpointPermission(ACCESS_METHOD[access], "/api/bills/upload/files", perms)
      .allowed;
  }
  if (raw.entityType === "business" || raw.entityType === "logo") {
    return access === "read" || mayChangeBusinessProfile(ctx);
  }
  if (listing && raw.inlineImage === true) return false;
  // A receipt waiting to be filed (uploaded or emailed in): the Expenses module, as a filed one.
  if (
    raw.inlineImage !== true &&
    (raw.entityType === "expense" || raw.origin === "email" || !raw.entityType) &&
    !checkApiEndpointPermission(ACCESS_METHOD[access], "/api/expenses", perms).allowed
  )
    return false;
  const scope = scopeOf(ctx);
  if (scope.expenses === "all") return true;
  return typeof raw.uploadedBy === "string" && scope.ownerIds.has(raw.uploadedBy);
}

function fileLinksOf(ctx: OpContext, fileSourceId: string): LinkRef[] {
  const fromLinks = (
    ctx.sqlite
      .prepare("SELECT entity_type, entity_source_id FROM file_links WHERE file_source_id = ?")
      .all(fileSourceId) as Array<{ entity_type: string; entity_source_id: string }>
  ).map((l) => ({ entityType: l.entity_type, entitySourceId: l.entity_source_id }));
  const seen = new Set(fromLinks.map((l) => `${l.entityType}\u0000${l.entitySourceId}`));
  const attachments = ctx.sqlite
    .prepare("SELECT expense_source_id FROM expense_attachments WHERE file_source_id = ?")
    .all(fileSourceId) as Array<{ expense_source_id: string | null }>;
  for (const row of attachments) {
    const id = row.expense_source_id;
    if (!id) continue;
    const key = `expense\u0000${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    fromLinks.push({ entityType: "expense", entitySourceId: id });
  }
  return fromLinks;
}

/**
 * The Document inbox (Expenses → Document inbox): an unfiled receipt or bill document waiting for
 * review, either uploaded (`upload`) or emailed in (`email`). Project files, logos, inline images
 * and imports are not inbox documents. Null when the file isn't one.
 */
export function inboxOrigin(row: Record<string, unknown>): "upload" | "email" | null {
  const meta = rawJsonOf(row.raw_json);
  if (row.storage_status !== "stored" || !row.local_path || meta.entitySourceId) return null;
  if (meta.origin === "email") return "email";
  return meta.origin === "upload" && (meta.entityType === "expense" || meta.entityType === "bill")
    ? "upload"
    : null;
}

/** 404 (not 403, so IDs leak nothing) when the file is missing or linked to a record the member can't use. */
export function assertFileAllowed(ctx: OpContext, fileSourceId: string, access: FileAccess): void {
  const id = fileSourceId.trim();
  if (!id) throw new OpError(404, "File not found");
  const links = fileLinksOf(ctx, id);
  if (!linksAllowed(ctx, links, access)) throw new OpError(404, "File not found");
  if (links.length === 0) {
    const row = ctx.sqlite.prepare("SELECT raw_json FROM files WHERE source_id = ?").get(id) as
      | { raw_json?: unknown }
      | undefined;
    if (!row || !unlinkedAllowed(ctx, rawJsonOf(row.raw_json), access, false))
      throw new OpError(404, "File not found");
  }
}

/** A receipt picked by id (receiptFileSourceId) is linked like POST /api/files/:id/link: the member must be able to open it. */
export function assertReceiptAllowed(ctx: OpContext, body: Record<string, unknown>): void {
  for (const key of ["receiptFileSourceId", "receipt_file_source_id"] as const) {
    const raw = body[key];
    if (raw === undefined || raw === null) continue;
    const trimmed = String(raw).trim();
    if (trimmed === "") {
      body[key] = null;
      continue;
    }
    body[key] = trimmed;
    assertFileAllowed(ctx, trimmed, "read");
  }
}

export const ListFilesInput = z.object({
  /** Files per page; omit for every file. */
  limit: z.number().int().min(1).max(5000).optional(),
  /** Files to skip before the page starts. */
  offset: z.number().int().min(0).max(100_000_000).optional(),
});

/**
 * GET /api/files: the stored files the member may see, one row per file with its links (`links`;
 * the first one is also in entity_type / entity_source_id / relation). Paged by file in SQL: the
 * route streams the whole list a page at a time (callDbList), so tens of thousands of receipts are
 * never one Durable Object result. Files the member can't see are dropped from a page, so a page
 * can be short: `nextOffset` says where the next one starts (null on the last page).
 */
export const list = defineOp({
  access: "session",
  input: ListFilesInput,
  run: (ctx, { limit, offset = 0 }) => {
    const paged = limit !== undefined;
    const rows = ctx.sqlite
      .prepare(
        `SELECT f.*, fl.entity_type, fl.entity_source_id, fl.relation
         FROM (SELECT * FROM files ORDER BY storage_status, original_filename, source_id
               ${paged ? "LIMIT ? OFFSET ?" : ""}) f
         LEFT JOIN file_links fl ON fl.file_source_id = f.source_id
         ORDER BY f.storage_status, f.original_filename, f.source_id, fl.id`,
      )
      .all(...(paged ? [limit, offset] : [])) as Array<Record<string, unknown>>;
    const byFile = new Map<string, { row: Record<string, unknown>; links: FileListLink[] }>();
    for (const row of rows) {
      const id = String(row.source_id);
      let file = byFile.get(id);
      if (!file) {
        file = { row, links: [] };
        byFile.set(id, file);
      }
      if (row.entity_type)
        file.links.push({
          entityType: String(row.entity_type),
          entitySourceId: String(row.entity_source_id),
          relation: stringOrNull(row.relation),
        });
    }
    const data = [...byFile.values()]
      .filter(({ row, links }) =>
        links.length === 0
          ? unlinkedAllowed(ctx, rawJsonOf(row.raw_json), "read", true)
          : linksAllowed(ctx, links, "read"),
      )
      .map(({ row, links }) => ({
        ...row,
        links,
        inbox_origin: links.length ? null : inboxOrigin(row),
      }));
    const nextOffset = paged && byFile.size >= limit ? offset + byFile.size : null;
    return { data, nextOffset };
  },
});

type FileListLink = LinkRef & { relation: string | null };

/** An upload, already read from the multipart form or the JSON (base64) body by the route. */
export const UploadInput = z.object({
  filename: z.string().max(500),
  bytes: z.instanceof(Uint8Array),
  entityType: z.string().max(40),
  entitySourceId: z.string().max(300).nullable(),
  relation: z.string().max(100),
});

export const upload = defineOp({
  access: "session",
  input: UploadInput,
  run: async (ctx, input) => {
    if (
      (input.entityType === "business" || input.entityType === "logo") &&
      !mayChangeBusinessProfile(ctx)
    )
      throw new OpError(403, "Only owners and admins can change the business logo");
    if (
      input.entitySourceId &&
      !linksAllowed(
        ctx,
        [{ entityType: input.entityType, entitySourceId: input.entitySourceId }],
        "write",
      )
    )
      throw new OpError(404, `${input.entityType} not found`);
    const file = await storeUpload(ctx, input);
    ctx.services.recordEvent("files.upload", "domain-api", {
      fileSourceId: file.sourceId,
      entityType: input.entityType,
      entitySourceId: input.entitySourceId,
    });
    ctx.setStatus(201);
    return { ok: true as const, data: file };
  },
});

/**
 * Checks an upload (size, type sniffed from the bytes, the record it's for), stores the bytes and
 * records the file, linked to the record when one is given. Returns the file row.
 */
export async function storeUpload(
  ctx: OpContext,
  input: z.infer<typeof UploadInput>,
  /** More provenance for the file row (e.g. which client uploaded it from the portal). */
  extraRaw: Record<string, unknown> = {},
  /** A project file: documents, spreadsheets, text and ZIP files are allowed too. */
  options: { projectFile?: boolean } = {},
) {
  const { db } = ctx;
  const { bytes, entityType, entitySourceId } = input;
  if (bytes.byteLength === 0) throw new OpError(400, "No file payload provided");
  if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new OpError(413, TOO_LARGE_ERROR);

  // Trust the bytes, not the client's declared type.
  const mediaType = options.projectFile
    ? sniffProjectFileType(bytes.subarray(0, SNIFF_BYTES), input.filename)
    : sniffMediaType(bytes);
  if (!mediaType)
    throw new OpError(415, options.projectFile ? PROJECT_FILE_TYPE_ERROR : UPLOAD_TYPE_ERROR);
  if (!isFileEntityType(entityType)) throw new OpError(400, "Unknown entityType");
  const relation = cleanRelation(input.relation);
  if (entitySourceId && !fileEntityExists(db, entityType, entitySourceId))
    throw new OpError(404, `${entityType} not found`);

  const fileSourceId = await storeFile(ctx, {
    bytes,
    filename: input.filename,
    mediaType,
    rawJson: {
      origin: "upload",
      entityType,
      entitySourceId,
      // Who uploaded it: an unlinked upload is listed only to its uploader (and to members who
      // see every expense).
      ...(ctx.session ? { uploadedBy: ctx.session.member.userSourceId } : {}),
      // An image pasted into rich text: linked to its record when that's saved, deleted after a
      // grace period if it never is (purgeOrphanInlineImages).
      ...(relation === INLINE_IMAGE_RELATION && !entitySourceId
        ? { inlineImage: true, uploadedAt: new Date().toISOString() }
        : {}),
      ...extraRaw,
    },
  });
  if (entitySourceId) linkFileToEntity(db, { fileSourceId, entityType, entitySourceId, relation });
  return db.select().from(files).where(eq(files.sourceId, fileSourceId)).get()!;
}

export const FileRefInput = z.object({ sourceId: PathId });

async function readAll(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/** The file row the content routes serve: a file by ID, or an expense's first attachment. 404 otherwise. */
function contentFileRow(ctx: OpContext, sourceId: string): Record<string, unknown> {
  const { sqlite } = ctx;
  let fileRow = sqlite.prepare("SELECT * FROM files WHERE source_id = ?").get(sourceId) as
    | Record<string, unknown>
    | undefined;
  if (!fileRow) {
    fileRow = sqlite
      .prepare(
        `SELECT f.* FROM expense_attachments ea
         JOIN files f ON f.source_id = ea.file_source_id
         WHERE ea.source_id = ? OR ea.expense_source_id = ?
         LIMIT 1`,
      )
      .get(sourceId, sourceId) as Record<string, unknown> | undefined;
  }
  if (!fileRow) throw new OpError(404, "File not found");
  assertFileAllowed(ctx, String(fileRow.source_id), "read");
  return fileRow;
}

function servedType(fileRow: Record<string, unknown>): string {
  const storedType = String(fileRow.media_type || inferMediaType(String(fileRow.local_path ?? "")));
  return storedType === "image/jpg" ? "image/jpeg" : storedType;
}

/**
 * The stored bytes of a file (or of an expense's first attachment, by attachment or expense ID),
 * with the media type and name to serve it with. The route sends it with `fileResponseHeaders`.
 */
export const content = defineOp({
  access: "session",
  input: FileRefInput,
  run: async (ctx, { sourceId }) => {
    const fileRow = contentFileRow(ctx, sourceId);
    // Only keys recorded in the database are ever looked up in storage.
    const candidateKeys = [
      stringOrNull(fileRow.local_path),
      stringOrNull(fileRow.source_id),
    ].filter((k): k is string => Boolean(k));
    for (const key of candidateKeys) {
      const obj = await ctx.storage.get(key);
      if (!obj) continue;
      return {
        bytes: await readAll(obj.body),
        mediaType: servedType(fileRow),
        filename: String(fileRow.original_filename || "file"),
      };
    }
    throw new OpError(404, "File content is missing from storage");
  },
});

/**
 * Where the file `content` would serve is stored, for the route to stream it from R2 (project
 * files can be bigger than one Durable Object call may return). Same checks as `content`.
 */
export const locate = defineOp({
  access: "session",
  input: FileRefInput,
  run: (ctx, { sourceId }) => {
    const fileRow = contentFileRow(ctx, sourceId);
    const byteLength = Number(fileRow.byte_length);
    return {
      key: stringOrNull(fileRow.local_path) ?? "",
      mediaType: servedType(fileRow),
      filename: String(fileRow.original_filename || "file"),
      byteLength: Number.isFinite(byteLength) && byteLength > 0 ? byteLength : null,
    };
  },
});

export const LinkFileInput = z.object({
  sourceId: PathId,
  entityType: z.unknown().optional(),
  entitySourceId: z.unknown().optional(),
  relation: z.unknown().optional(),
});

/**
 * Links an existing upload to another entity (e.g. turn a stored document into an expense receipt)
 * without downloading and uploading the file again.
 */
export const link = defineOp({
  access: "session",
  input: LinkFileInput,
  run: (ctx, input) => {
    const { db } = ctx;
    const fileSourceId = input.sourceId;
    const entityType = String(input.entityType ?? "");
    const entitySourceId = stringOrNull(input.entitySourceId);
    if (!isFileEntityType(entityType)) throw new OpError(400, "Unknown entityType");
    if (!entitySourceId) throw new OpError(400, "entitySourceId is required");
    if (!db.select({ id: files.id }).from(files).where(eq(files.sourceId, fileSourceId)).get()) {
      throw new OpError(404, "File not found");
    }
    assertFileAllowed(ctx, fileSourceId, "read");
    if (!linksAllowed(ctx, [{ entityType, entitySourceId }], "write"))
      throw new OpError(404, `${entityType} not found`);
    if (!fileEntityExists(db, entityType, entitySourceId))
      throw new OpError(404, `${entityType} not found`);
    const result = linkFileToEntity(db, {
      fileSourceId,
      entityType,
      entitySourceId,
      relation: stringOrNull(input.relation),
    });
    ctx.services.recordEvent("files.link", "domain-api", {
      fileSourceId,
      entityType,
      entitySourceId,
    });
    ctx.setStatus(result.created ? 201 : 200);
    return { ok: true as const, created: result.created };
  },
});

export const get = defineOp({
  access: "session",
  input: FileRefInput,
  run: (ctx, { sourceId }) => {
    const { sqlite } = ctx;
    const file = sqlite.prepare("SELECT * FROM files WHERE source_id = ?").get(sourceId);
    if (!file) throw new OpError(404, "File not found");
    assertFileAllowed(ctx, sourceId, "read");
    const links = sqlite.prepare("SELECT * FROM file_links WHERE file_source_id = ?").all(sourceId);
    return { data: { file, links } };
  },
});

/**
 * Deletes an uploaded file: its rows, its links (an expense it was the receipt of no longer has a
 * receipt) and the stored bytes. Business logo files are refused.
 */
export const remove = defineOp({
  access: "session",
  input: FileRefInput,
  run: async (ctx, { sourceId }) => {
    assertFileAllowed(ctx, sourceId, "delete");
    const { storageKey } = await asClientError(() => deleteFileRecord(ctx.db, sourceId));
    // The rows are gone; a storage failure only leaves an orphaned object behind.
    if (storageKey && ctx.storage.delete)
      await ctx.storage.delete(storageKey).catch(() => undefined);
    // A file that was once the logo may have a downscaled document copy (#587).
    await deleteDocumentLogoCopy(ctx.storage, storageKey);
    ctx.services.recordEvent("files.delete", "domain-api", { fileSourceId: sourceId });
    return { ok: true as const };
  },
});
