/**
 * Comment threads on invoices and estimates (FreshBooks: clients comment on an invoice or estimate
 * from the client view, and the business replies from the document;
 * https://support.freshbooks.com/hc/en-us/articles/115011425548).
 *
 * Three ways in, one thread per document:
 * - The share page (/view/invoice/:token): whoever holds the private link is the client, as for
 *   paying or accepting. GET / POST /api/public/{invoices|estimates}/:token/comments.
 * - The client portal (/portal): the signed-in client, only on their own documents.
 *   GET / POST /api/portal/comments.
 * - The app: team members who can see the document. GET / POST /api/{invoices|estimates}/:id/comments.
 *
 * Project discussions use the same threads (FreshBooks: a project's Discuss tab, where the team and
 * the invited client post; the client reaches it from the Projects section of their client account,
 * https://support.freshbooks.com/hc/en-us/articles/227401948). The team posts from the project
 * page (GET / POST /api/projects/:id/comments, for members who may see the project); an invited
 * client posts from the client portal (GET / POST /api/portal/projects/:id/comments). There's no
 * share-page link for a project: the client signs in.
 *
 * Comments are plain text (never HTML: the pages render them as text, emails are plain text),
 * trimmed, at most 2,000 characters, without control characters. Client comments are rate limited
 * per IP and per document. A new comment emails the other side: the business owners (Settings →
 * Notifications → "A client comments on an invoice", "… on an estimate" or "A client posts in a
 * project or shares a project file") or the client.
 */
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { clients, documentComments, estimates, files, invoices, projects } from "../../db/schema";
import { listDocumentAttachments } from "../repositories/files";
import { inTransaction } from "../repositories/resources";
import { MAX_POST_FILES } from "../../shared/project-files";
import type { DocumentAttachment } from "../repositories/files";
import { getOrCreatePublicToken, rateLimit } from "../services/auth-store";
import { getBusinessProfile } from "../settings-store";
import { APP_NAME } from "../../shared/app-info";
import { clientDisplayName, requireFullPortalAccess, requirePortalAuth } from "./client-portal";
import { mayRead, sessionOf } from "./domain-shared";
import {
  findEstimateByToken,
  findInvoiceByToken,
  isInvoiceDraft,
  publicRateLimit,
} from "./public-shared";
import { clientProject, projectIsDeleted } from "./projects";
import { assertVisible, scopeWriteBody } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import { rateLimitIp } from "../client-ip";

export const MAX_COMMENT_LENGTH = 2000;
export { MAX_POST_FILES };
const ONE_HOUR = 60 * 60 * 1000;

export type CommentKind = "invoice" | "estimate";
/** What a thread belongs to: an invoice, an estimate or a project (its discussion). */
export type ThreadKind = CommentKind | "project";
type InvoiceRow = typeof invoices.$inferSelect;
type EstimateRow = typeof estimates.$inferSelect;
type DocumentRow = InvoiceRow | EstimateRow;
type CommentRow = typeof documentComments.$inferSelect;
/** The record a comment is on. */
type ThreadTarget = { sourceId: string; clientSourceId: string | null };

const Kind = z.enum(["invoice", "estimate"]);
const StaffKind = z.enum(["invoice", "estimate", "project"]);
const Body = z.unknown().transform((v) => (typeof v === "string" ? v : ""));
/** Project files (already uploaded to the project) to share with a discussion post. */
const PostFiles = z.array(z.string().min(1).max(300)).max(MAX_POST_FILES).optional();
/** Project discussions: the post a reply answers (#608). */
const ParentId = z.string().min(1).max(200).optional();

/**
 * The comment as stored: plain text, control characters removed, trimmed. Throws when too long, or
 * when empty unless `allowEmpty` (a project post that only shares files).
 */
export function cleanCommentBody(value: string, allowEmpty = false): string {
  const body = value
    .replaceAll(/\r\n?/g, "\n")
    // Control characters (keeping newlines and tabs), and bidi overrides that could disguise text.
    .replaceAll(/[\u0000-\u0008\u000B-\u001F\u007F‪-‮⁦-⁩]/g, "")
    .trim();
  if (!body && !allowEmpty)
    throw new OpError(400, "Write a comment first.", { code: "comment_empty" });
  if (body.length > MAX_COMMENT_LENGTH)
    throw new OpError(400, `Comments can be up to ${MAX_COMMENT_LENGTH} characters.`, {
      code: "comment_too_long",
      max: MAX_COMMENT_LENGTH,
    });
  return body;
}

function isDraftEstimate(est: EstimateRow): boolean {
  return [est.status, est.uiStatus, est.displayStatus, est.v3Status].some(
    (s) =>
      String(s ?? "")
        .trim()
        .toLowerCase() === "draft",
  );
}

/** Clients only comment on documents they were sent: not drafts, not deleted. */
function clientVisible(kind: CommentKind, doc: DocumentRow | null): DocumentRow | null {
  if (!doc || (doc.visibilityState ?? 0) === 1) return null;
  if (kind === "invoice" ? isInvoiceDraft(doc as InvoiceRow) : isDraftEstimate(doc as EstimateRow))
    return null;
  return doc;
}

function docBySourceId(ctx: OpContext, kind: CommentKind, sourceId: string): DocumentRow | null {
  const table = kind === "invoice" ? invoices : estimates;
  return (ctx.db.select().from(table).where(eq(table.sourceId, sourceId)).get() ??
    null) as DocumentRow | null;
}

function listFor(ctx: OpContext, kind: ThreadKind, sourceId: string): CommentRow[] {
  return ctx.db
    .select()
    .from(documentComments)
    .where(
      and(eq(documentComments.entityType, kind), eq(documentComments.entitySourceId, sourceId)),
    )
    .orderBy(asc(documentComments.createdAt), asc(documentComments.sourceId))
    .all();
}

/**
 * The thread as the document's current client sees it: what was said while the document (or
 * project) was theirs. Each comment keeps the client it was posted under, so after a move to
 * another client the earlier conversation, and replies under it, stay with the team and the first
 * client's words never reach the new client. The team sees the whole thread.
 */
function clientThread(rows: CommentRow[], clientSourceId: string | null): CommentRow[] {
  const shown = rows.filter((c) => !c.clientSourceId || c.clientSourceId === clientSourceId);
  const ids = new Set(shown.map((c) => c.sourceId));
  return shown.filter((c) => !c.parentSourceId || ids.has(c.parentSourceId));
}

function clientListFor(ctx: OpContext, kind: ThreadKind, doc: ThreadTarget): CommentRow[] {
  return clientThread(listFor(ctx, kind, doc.sourceId), doc.clientSourceId ?? null);
}

/** A file shared with a project discussion post (downloaded from the project's files). */
export type PostFileDto = {
  fileSourceId: string;
  filename: string;
  mediaType: string;
  byteLength: number | null;
};

/**
 * The files shared with each post of a project's discussion, by comment ID. A file removed from the
 * project's Files is gone from its post too.
 */
function postFiles(ctx: OpContext, rows: CommentRow[]): Map<string, PostFileDto[]> {
  const out = new Map<string, PostFileDto[]>();
  const projectId = rows.find((c) => c.entityType === "project")?.entitySourceId;
  if (!projectId) return out;
  for (const a of listDocumentAttachments(ctx.db, "project", projectId)) {
    if (!a.commentSourceId) continue;
    const list = out.get(a.commentSourceId) ?? [];
    list.push({
      fileSourceId: a.fileSourceId,
      filename: a.filename,
      mediaType: a.mediaType,
      byteLength: a.byteLength,
    });
    out.set(a.commentSourceId, list);
  }
  return out;
}

/** What a client sees: the team's comments carry the business name, never a team member's. */
function clientDto(ctx: OpContext, rows: CommentRow[]) {
  const business = getBusinessProfile(ctx.db).name || APP_NAME;
  const attached = postFiles(ctx, rows);
  return rows.map((c) => ({
    id: c.sourceId,
    fromClient: c.authorType === "client",
    author: c.authorType === "client" ? c.authorName : business,
    body: c.body,
    createdAt: c.createdAt,
    parentId: c.parentSourceId ?? null,
    files: attached.get(c.sourceId) ?? [],
  }));
}

function staffDto(ctx: OpContext, rows: CommentRow[]) {
  const attached = postFiles(ctx, rows);
  // An author's email address: a client's for members who may read clients, a team member's for
  // those who may read the team, as /api/resources/clients and /api/team-members decide.
  const seesClientEmails = mayRead(ctx, "/api/resources/clients");
  const seesTeamEmails = mayRead(ctx, "/api/team-members");
  return rows.map((c) => ({
    id: c.sourceId,
    fromClient: c.authorType === "client",
    author: c.authorName,
    authorEmail: (c.authorType === "client" ? seesClientEmails : seesTeamEmails)
      ? c.authorEmail
      : null,
    body: c.body,
    createdAt: c.createdAt,
    parentId: c.parentSourceId ?? null,
    files: attached.get(c.sourceId) ?? [],
  }));
}

/**
 * The project files a new post shares: each must be on this project, not shared with another post
 * yet, and uploaded by the poster's side (the team's files by the team; a client's by that same
 * signed-in person). Anything else answers 400, before the post is saved.
 */
function filesForPost(
  ctx: OpContext,
  projectSourceId: string,
  ids: string[] | undefined,
  poster: { client: string; email: string } | null,
): DocumentAttachment[] {
  const wanted = [...new Set(ids ?? [])];
  if (!wanted.length) return [];
  const onProject = new Map(
    listDocumentAttachments(ctx.db, "project", projectSourceId).map((a) => [a.fileSourceId, a]),
  );
  return wanted.map((id) => {
    const file = onProject.get(id);
    const posterOwns = poster
      ? file?.uploadedByClient === poster.client && file.uploadedByEmail === poster.email
      : Boolean(file) && !file!.uploadedByClient;
    if (!file || file.commentSourceId || !posterOwns)
      throw new OpError(400, "One of the files can't be shared with this post. Upload it again.", {
        code: "post_file_invalid",
      });
    return file;
  });
}

/** Marks the files as shared with the post (kept on the file row: no schema change). */
function attachFilesToPost(ctx: OpContext, commentSourceId: string, list: DocumentAttachment[]) {
  for (const a of list) {
    const row = ctx.db
      .select({ rawJson: files.rawJson })
      .from(files)
      .where(eq(files.sourceId, a.fileSourceId))
      .get();
    const raw =
      row?.rawJson && typeof row.rawJson === "object"
        ? (row.rawJson as Record<string, unknown>)
        : {};
    ctx.db
      .update(files)
      .set({ rawJson: { ...raw, commentSourceId } })
      .where(eq(files.sourceId, a.fileSourceId))
      .run();
  }
}

/**
 * The post a reply answers: a post (not itself a reply) in the same project discussion. FreshBooks'
 * project discussions have posts with comments under each one, one level deep. Files go with posts.
 */
function parentPost(
  ctx: OpContext,
  projectSourceId: string,
  parentSourceId: string | undefined,
  sharesFiles: boolean,
  /** A client's reply: the post must be one they see (see `clientThread`). */
  clientSourceId?: string,
): CommentRow | null {
  if (!parentSourceId) return null;
  const parent = ctx.db
    .select()
    .from(documentComments)
    .where(eq(documentComments.sourceId, parentSourceId))
    .get();
  if (
    !parent ||
    parent.entityType !== "project" ||
    parent.entitySourceId !== projectSourceId ||
    parent.parentSourceId ||
    (clientSourceId !== undefined &&
      parent.clientSourceId &&
      parent.clientSourceId !== clientSourceId)
  )
    throw new OpError(400, "That post isn't in this discussion.", { code: "parent_invalid" });
  if (sharesFiles)
    throw new OpError(400, "Share files in a new post, not a reply.", { code: "reply_files" });
  return parent;
}

function insertComment(
  ctx: OpContext,
  kind: ThreadKind,
  doc: ThreadTarget,
  author: {
    type: "client" | "staff";
    name: string;
    email?: string | null;
    userSourceId?: string | null;
  },
  body: string,
  via: string,
  /** Project files shared with the post (checked by `filesForPost`). */
  shared: DocumentAttachment[] = [],
  /** A reply: the post it answers (checked by `parentPost`). */
  parent: CommentRow | null = null,
): CommentRow {
  const row: CommentRow = {
    sourceId: `comment-${crypto.randomUUID()}`,
    entityType: kind,
    entitySourceId: doc.sourceId,
    clientSourceId: doc.clientSourceId ?? null,
    authorType: author.type,
    authorName: author.name.slice(0, 200) || (author.type === "client" ? "Client" : "Team"),
    authorEmail: author.email ?? null,
    userSourceId: author.userSourceId ?? null,
    body,
    createdAt: new Date().toISOString(),
    parentSourceId: parent?.sourceId ?? null,
  };
  inTransaction(ctx.db, () => {
    ctx.db.insert(documentComments).values(row).run();
    attachFilesToPost(ctx, row.sourceId, shared);
  });
  ctx.services.recordEvent("document.comment_added", via, {
    commentSourceId: row.sourceId,
    entityType: kind,
    entitySourceId: doc.sourceId,
    clientSourceId: row.clientSourceId,
    authorType: author.type,
    // The team member who wrote it: their own reply isn't news in their bell (#353).
    ...(author.userSourceId ? { userSourceId: author.userSourceId } : {}),
    // A reply (#608): the post it answers and who wrote that post, who is told about it.
    ...(parent
      ? {
          parentSourceId: parent.sourceId,
          parentAuthorType: parent.authorType,
          parentUserSourceId: parent.userSourceId ?? null,
          parentAuthorEmail: parent.authorEmail ?? null,
          // In the bell: news for the post's author only (a team member's post).
          ...(parent.authorType === "staff" && parent.userSourceId
            ? { recipientUserSourceId: parent.userSourceId }
            : {}),
        }
      : {}),
  });
  return row;
}

/** Client comments: a few per minute from one IP, and a cap per document per hour. */
function limitClientComment(ctx: OpContext, kind: ThreadKind, sourceId: string) {
  if (
    !rateLimit(ctx.sqlite, `comment-ip:${rateLimitIp(ctx.request.clientIp)}`, 5, 60 * 1000) ||
    !rateLimit(ctx.sqlite, `comment-doc:${kind}:${sourceId}`, 20, ONE_HOUR)
  )
    throw new OpError(429, "Too many comments. Please wait a few minutes.", {
      code: "rate_limited",
    });
}

function clientNameOf(ctx: OpContext, doc: DocumentRow): string {
  const client = doc.clientSourceId
    ? ctx.db.select().from(clients).where(eq(clients.sourceId, doc.clientSourceId)).get()
    : undefined;
  if (client) return clientDisplayName(client);
  return (
    doc.organization?.trim() ||
    [doc.firstName, doc.lastName].filter(Boolean).join(" ").trim() ||
    "Client"
  );
}

// ---------------------------------------------------------------------------
// Share page (token)
// ---------------------------------------------------------------------------

export const PublicCommentsInput = z.object({ kind: Kind, token: z.string().min(1).max(200) });
export const PublicCommentInput = PublicCommentsInput.extend({ body: Body });

function docByToken(ctx: OpContext, kind: CommentKind, token: string): DocumentRow {
  const doc = clientVisible(
    kind,
    kind === "invoice" ? findInvoiceByToken(ctx, token) : findEstimateByToken(ctx, token),
  );
  if (!doc) throw new OpError(404, kind === "invoice" ? "Invoice not found" : "Estimate not found");
  return doc;
}

export const publicList = defineOp({
  access: "public",
  input: PublicCommentsInput,
  run: (ctx, { kind, token }) => {
    publicRateLimit(ctx, "comments");
    const doc = docByToken(ctx, kind, token);
    return { ok: true as const, data: clientDto(ctx, clientListFor(ctx, kind, doc)) };
  },
});

export const publicCreate = defineOp({
  access: "public",
  input: PublicCommentInput,
  run: (ctx, { kind, token, body }) => {
    publicRateLimit(ctx, "comments");
    const doc = docByToken(ctx, kind, token);
    const text = cleanCommentBody(body);
    limitClientComment(ctx, kind, doc.sourceId);
    insertComment(
      ctx,
      kind,
      doc,
      { type: "client", name: clientNameOf(ctx, doc) },
      text,
      "share-page",
    );
    return { ok: true as const, data: clientDto(ctx, clientListFor(ctx, kind, doc)) };
  },
});

// ---------------------------------------------------------------------------
// Client portal (signed-in client)
// ---------------------------------------------------------------------------

export const PortalCommentsInput = z.object({ kind: Kind, token: z.string().min(1).max(200) });
export const PortalCommentInput = PortalCommentsInput.extend({ body: Body });

/** The signed-in client's own document; another client's answers exactly like an unknown one. */
function portalDoc(ctx: OpContext, kind: CommentKind, token: string) {
  const auth = requirePortalAuth(ctx);
  const doc = clientVisible(
    kind,
    kind === "invoice" ? findInvoiceByToken(ctx, token) : findEstimateByToken(ctx, token),
  );
  if (!doc || doc.clientSourceId !== auth.client.sourceId)
    throw new OpError(404, kind === "invoice" ? "Invoice not found" : "Estimate not found");
  return { auth, doc };
}

export const portalList = defineOp({
  access: "public",
  input: PortalCommentsInput,
  run: (ctx, { kind, token }) => {
    publicRateLimit(ctx, "portal-comments", 60);
    const { doc } = portalDoc(ctx, kind, token);
    return { ok: true as const, data: clientDto(ctx, clientListFor(ctx, kind, doc)) };
  },
});

export const portalCreate = defineOp({
  access: "public",
  input: PortalCommentInput,
  run: (ctx, { kind, token, body }) => {
    publicRateLimit(ctx, "portal-comments", 60);
    const { auth, doc } = portalDoc(ctx, kind, token);
    const text = cleanCommentBody(body);
    limitClientComment(ctx, kind, doc.sourceId);
    insertComment(
      ctx,
      kind,
      doc,
      { type: "client", name: clientDisplayName(auth.client), email: auth.session.email },
      text,
      "client-portal",
    );
    return { ok: true as const, data: clientDto(ctx, clientListFor(ctx, kind, doc)) };
  },
});

// ---------------------------------------------------------------------------
// The app (team members)
// ---------------------------------------------------------------------------

export const StaffCommentsInput = z.object({
  kind: StaffKind,
  sourceId: z.string().min(1).max(200),
});
export const StaffCommentInput = StaffCommentsInput.extend({
  body: Body,
  fileSourceIds: PostFiles,
  parentSourceId: ParentId,
});

function staffDoc(ctx: OpContext, kind: ThreadKind, sourceId: string): ThreadTarget {
  if (kind === "project") {
    const project = ctx.db.select().from(projects).where(eq(projects.sourceId, sourceId)).get();
    if (!project || projectIsDeleted(project)) throw new OpError(404, "Project not found");
    assertVisible(ctx, "projects", project);
    return project;
  }
  const doc = docBySourceId(ctx, kind, sourceId);
  if (!doc || (doc.visibilityState ?? 0) === 1)
    throw new OpError(404, kind === "invoice" ? "Invoice not found" : "Estimate not found");
  // 404 like the rest of the API when the document is outside the member's records.
  assertVisible(ctx, kind === "invoice" ? "invoices" : "estimates", doc);
  return doc;
}

export const staffList = defineOp({
  access: "session",
  input: StaffCommentsInput,
  run: (ctx, { kind, sourceId }) => {
    const doc = staffDoc(ctx, kind, sourceId);
    return {
      ok: true as const,
      data: staffDto(ctx, listFor(ctx, kind, doc.sourceId)),
      // The page the client sees, for "View as client" (a project's client signs in instead).
      shareUrl:
        kind === "project"
          ? null
          : `/view/${kind}/${getOrCreatePublicToken(ctx.sqlite, kind, doc.sourceId)}`,
    };
  },
});

export const staffCreate = defineOp({
  access: "session",
  input: StaffCommentInput,
  run: (ctx, { kind, sourceId, body, fileSourceIds, parentSourceId }) => {
    const auth = sessionOf(ctx);
    if (auth.readOnly) throw new OpError(403, "This access token is read-only");
    const doc = staffDoc(ctx, kind, sourceId);
    if (kind !== "project" && fileSourceIds?.length)
      throw new OpError(400, "Files can be shared only in a project's discussion.");
    if (kind !== "project" && parentSourceId)
      throw new OpError(400, "Replies to a post are only in a project's discussion.");
    const parent =
      kind === "project"
        ? parentPost(ctx, doc.sourceId, parentSourceId, Boolean(fileSourceIds?.length))
        : null;
    // Sharing files changes the project: contractors (who only view projects) can't.
    if (fileSourceIds?.length) scopeWriteBody(ctx, "projects", {}, doc as Record<string, unknown>);
    const shared = kind === "project" ? filesForPost(ctx, doc.sourceId, fileSourceIds, null) : [];
    const text = cleanCommentBody(body, shared.length > 0);
    const member = auth.member;
    const name =
      [member.firstName, member.lastName].filter(Boolean).join(" ").trim() ||
      member.email ||
      "Team";
    insertComment(
      ctx,
      kind,
      doc,
      { type: "staff", name, email: member.email, userSourceId: auth.userSourceId },
      text,
      "domain-api",
      shared,
      parent,
    );
    return { ok: true as const, data: staffDto(ctx, listFor(ctx, kind, doc.sourceId)) };
  },
});

// ---------------------------------------------------------------------------
// Project discussions in the client portal (signed-in, invited client)
// ---------------------------------------------------------------------------

export const PortalProjectCommentsInput = z.object({ projectSourceId: z.string().min(1).max(200) });
export const PortalProjectCommentInput = PortalProjectCommentsInput.extend({
  body: Body,
  fileSourceIds: PostFiles,
  parentSourceId: ParentId,
});

/** The signed-in client's invited project; any other answers exactly like an unknown one. */
function portalProject(ctx: OpContext, projectSourceId: string) {
  // Not for a team member limited to invoices and estimates (#555).
  const auth = requireFullPortalAccess(ctx);
  const project = clientProject(ctx, auth.client.sourceId, projectSourceId);
  if (!project) throw new OpError(404, "Project not found");
  return { auth, project };
}

export const portalProjectList = defineOp({
  access: "public",
  input: PortalProjectCommentsInput,
  run: (ctx, { projectSourceId }) => {
    publicRateLimit(ctx, "portal-comments", 60);
    const { project } = portalProject(ctx, projectSourceId);
    return {
      ok: true as const,
      data: clientDto(ctx, clientListFor(ctx, "project", project)),
    };
  },
});

export const portalProjectCreate = defineOp({
  access: "public",
  input: PortalProjectCommentInput,
  run: (ctx, { projectSourceId, body, fileSourceIds, parentSourceId }) => {
    publicRateLimit(ctx, "portal-comments", 60);
    const { auth, project } = portalProject(ctx, projectSourceId);
    const parent = parentPost(
      ctx,
      project.sourceId,
      parentSourceId,
      Boolean(fileSourceIds?.length),
      auth.client.sourceId,
    );
    const shared = filesForPost(ctx, project.sourceId, fileSourceIds, {
      client: auth.client.sourceId,
      email: auth.session.email,
    });
    const text = cleanCommentBody(body, shared.length > 0);
    limitClientComment(ctx, "project", project.sourceId);
    insertComment(
      ctx,
      "project",
      project,
      { type: "client", name: clientDisplayName(auth.client), email: auth.session.email },
      text,
      "client-portal",
      shared,
      parent,
    );
    return {
      ok: true as const,
      data: clientDto(ctx, clientListFor(ctx, "project", project)),
    };
  },
});

export const documentCommentOps = {
  "comments.publicList": publicList,
  "comments.publicCreate": publicCreate,
  "comments.portalList": portalList,
  "comments.portalCreate": portalCreate,
  "comments.portalProjectList": portalProjectList,
  "comments.portalProjectCreate": portalProjectCreate,
  "comments.list": staffList,
  "comments.create": staffCreate,
} as const;
