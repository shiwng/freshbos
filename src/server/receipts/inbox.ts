/**
 * Receipts emailed in (FreshBooks' "email your receipts" parity), the Durable Object side.
 *
 * The Worker's `email()` handler (./email-handler.ts) checks the message's size and DMARC result,
 * parses it and hands the attachments to `ingestReceiptEmail` over RPC. Here:
 *
 *   sender is an active team member who can add expenses?  no ──▶ rejected (nothing stored)
 *     each PDF/image attachment ──▶ stored like an upload
 *       receipt scanning on and a total was read ──▶ a draft (expense_drafts) for that member,
 *                                                    listed under "Review". It is not an expense
 *                                                    and never touches the books until someone
 *                                                    saves it (ops/domain-expense-drafts.ts)
 *       otherwise                                ──▶ left in Uploads, to turn into an expense
 *
 * The same Message-ID is only processed once: a message that comes again stores only the attachments
 * it didn't store the first time.
 */
import { sql } from "drizzle-orm";
import { files } from "../../db/schema";
import type { AppServices } from "../app-context";
import { suggestExpenseCategory } from "../ai/categorize";
import { scanReceipt } from "../ai/receipt-scan";
import { MAX_UPLOAD_BYTES, sniffMediaType } from "../file-storage";
import { storeFile } from "../ops/domain-files";
import { ExpenseWriteSchema } from "../ops/domain-expenses";
import { findLoginMember } from "../services/auth-service";
import { rateLimit } from "../services/auth-store";
import { MAX_RECEIPT_ATTACHMENTS, normalizeAddress } from "./types";
import type { InboundReceiptEmail, IngestResult } from "./types";

export type { InboundReceiptEmail, IngestResult } from "./types";

/**
 * Which of this message's attachments are already stored, by their place in the message, or "all"
 * for a message stored before attachments were numbered.
 */
function storedAttachments(services: AppServices, messageId: string): Set<number> | "all" {
  const rows = services.db
    .select({ index: sql<unknown>`json_extract(${files.rawJson}, '$.emailAttachment')` })
    .from(files)
    .where(sql`json_extract(${files.rawJson}, '$.emailMessageId') = ${messageId}`)
    .all();
  if (rows.some((r) => typeof r.index !== "number")) return "all";
  return new Set(rows.map((r) => r.index as number));
}

/** How often a message from someone who isn't on the team is recorded, at most. */
const REJECTED_EVENT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Creates expense drafts (or Uploads) from an emailed receipt. Never throws for bad input. */
export async function ingestReceiptEmail(
  services: AppServices,
  email: InboundReceiptEmail,
): Promise<IngestResult> {
  const { db } = services;
  const from = normalizeAddress(email.from);
  const member = from ? findLoginMember(db, from) : null;
  if (!member || member.status !== "Active" || !member.permissions.modules.expenses) {
    // Anyone whose domain passes DMARC gets this far: one event a day, not one per message, so a
    // stream of them can't push the team's notifications and sign-in records out.
    if (rateLimit(services.sqlite, "receipts:rejected:not-a-member", 1, REJECTED_EVENT_WINDOW_MS))
      services.recordEvent("receipts.email.rejected", "receipt-inbox", {
        reason: "not-a-member",
      });
    return { ok: false, reason: "This address only accepts receipts from team members." };
  }

  const receipts = email.attachments
    .map((a) => ({ ...a, mediaType: sniffMediaType(a.bytes) }))
    .filter(
      (a): a is typeof a & { mediaType: string } =>
        a.mediaType !== null && a.bytes.byteLength > 0 && a.bytes.byteLength <= MAX_UPLOAD_BYTES,
    )
    .slice(0, MAX_RECEIPT_ATTACHMENTS);
  if (!receipts.length) {
    services.recordEvent("receipts.email.rejected", "receipt-inbox", {
      userSourceId: member.userSourceId,
      reason: "no-receipt",
    });
    return {
      ok: false,
      reason: "No receipt found. Attach a PDF, JPEG, PNG, GIF, WebP or HEIC file (max 10 MB each).",
    };
  }

  const messageId = email.messageId?.trim().slice(0, 300) || null;
  const stored = messageId ? storedAttachments(services, messageId) : new Set<number>();
  if (stored === "all" || receipts.every((_, i) => stored.has(i)))
    return { ok: true, drafts: [], uploads: [], duplicate: true };

  const subject = (email.subject ?? "").replaceAll(/\s+/g, " ").trim().slice(0, 200);
  const receivedAt = new Date().toISOString();
  const actor = { userSourceId: member.userSourceId, name: member.fullName || member.email };
  const drafts: string[] = [];
  const uploads: string[] = [];

  for (const [index, receipt] of receipts.entries()) {
    // Stored when this message came before and failed part way; the rest are stored now.
    if (stored.has(index)) continue;
    const fileSourceId = await storeFile(services, {
      bytes: receipt.bytes,
      filename: receipt.filename || "receipt",
      mediaType: receipt.mediaType,
      rawJson: {
        origin: "email",
        uploadedBy: member.userSourceId,
        emailSubject: subject || null,
        ...(messageId ? { emailMessageId: messageId, emailAttachment: index } : {}),
      },
    });

    const scan = await scanReceipt(db, receipt);
    if (!scan.scanned || !scan.fields.total) {
      uploads.push(fileSourceId);
      continue;
    }
    const f = scan.fields;
    const category = await suggestExpenseCategory(db, {
      merchant: f.vendor,
      amount: f.total,
      currency: f.currency,
      date: f.date,
    });
    const fields = ExpenseWriteSchema.safeParse({
      vendor: f.vendor ?? (subject || "Emailed receipt"),
      amount: f.total,
      ...(f.currency ? { currencyCode: f.currency } : {}),
      ...(f.date ? { date: f.date } : {}),
      ...(category ? { categorySourceId: category.categorySourceId } : {}),
      ...(f.tax ? { taxName1: f.taxName ?? "Tax", taxAmount1: f.tax } : {}),
      taxInclusive: true,
      notes: subject ? `Emailed receipt: ${subject}` : "Emailed receipt",
    });
    if (!fields.success) {
      // The model read something the expense form refuses: keep the file in Uploads.
      uploads.push(fileSourceId);
      continue;
    }
    // A draft, not an expense: nothing reaches the books until someone reviews and saves it.
    const sourceId = `expense-draft:${crypto.randomUUID()}`;
    services.sqlite
      .prepare(
        `INSERT INTO expense_drafts (source_id, staff_source_id, file_source_id, fields_json, review_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sourceId,
        member.userSourceId,
        fileSourceId,
        JSON.stringify(fields.data),
        JSON.stringify({
          source: "email",
          receivedAt,
          provider: scan.provider,
          model: scan.model,
          ...(category ? { categorizedBy: category.source } : {}),
        }),
        receivedAt,
      );
    drafts.push(sourceId);
  }

  services.recordEvent("receipts.email", "receipt-inbox", {
    userSourceId: member.userSourceId,
    drafts,
    uploads,
  });
  return { ok: true, drafts, uploads };
}
