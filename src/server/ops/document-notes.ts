/**
 * Internal comments on an invoice's or estimate's History (#689): "Add Comment" under History and
 * Comments writes a note only the team sees, kept with the document's activity (auditLogs, the
 * generic records imported from FreshBooks). The client-facing thread is document-comments.ts.
 */
import { eq } from "drizzle-orm";
import { businessResources, estimates, invoices } from "../../db/schema";
import { actorOf, requirePermission } from "./domain-shared";
import { cleanCommentBody } from "./document-comments";
import { assertVisible } from "./record-scope";
import { OpError } from "./types";
import type { OpContext } from "./types";

export function createDocumentNote(ctx: OpContext, body: Record<string, unknown>) {
  const entityType = body.entityType;
  if (entityType !== "invoice" && entityType !== "estimate")
    throw new OpError(400, "A comment belongs to an invoice or an estimate");
  // The notes route opens with Invoices or Estimates: a note needs its own document's module.
  requirePermission(
    ctx,
    "GET",
    entityType === "invoice" ? "/api/resources/invoices" : "/api/resources/estimates",
  );
  const sourceIdIn =
    body.entitySourceId ??
    (entityType === "invoice" ? body.invoiceSourceId : body.estimateSourceId);
  const sourceId =
    typeof sourceIdIn === "string" || typeof sourceIdIn === "number" ? String(sourceIdIn) : "";
  const table = entityType === "invoice" ? invoices : estimates;
  const doc = sourceId
    ? ctx.db.select().from(table).where(eq(table.sourceId, sourceId)).get()
    : undefined;
  const notFound = entityType === "invoice" ? "Invoice not found" : "Estimate not found";
  if (!doc) throw new OpError(404, notFound);
  assertVisible(ctx, entityType === "invoice" ? "invoices" : "estimates", doc);

  const textIn = body.description ?? body.title ?? body.body;
  const text = cleanCommentBody(typeof textIn === "string" ? textIn : "");
  const actor = actorOf(ctx);
  // The server's clock and the signed-in member, never what the request claims.
  const createdAt = new Date().toISOString();
  const noteId = `note-${crypto.randomUUID()}`;
  const idKey = entityType === "invoice" ? "invoiceSourceId" : "estimateSourceId";
  const rawJson = {
    id: noteId,
    category: "comment",
    title: text,
    description: text,
    createdAt,
    actorName: actor.name,
    userSourceId: actor.userSourceId,
    entityType,
    entitySourceId: sourceId,
    [idKey]: sourceId,
  };
  return ctx.db
    .insert(businessResources)
    .values({
      endpointId: "auditLogs",
      sourceId: noteId,
      title: text,
      type: "comment",
      clientSourceId: doc.clientSourceId ?? null,
      invoiceSourceId: entityType === "invoice" ? sourceId : null,
      parentSourceId: sourceId,
      issueDate: createdAt,
      updatedAt: createdAt,
      visibilityState: 0,
      rawJson,
    })
    .returning()
    .get();
}
