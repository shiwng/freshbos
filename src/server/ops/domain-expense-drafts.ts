/**
 * Expense drafts: receipts emailed in and read by receipt scanning, waiting for review
 * (/api/expenses/drafts and /api/expenses/drafts/:sourceId).
 *
 * A draft is not an expense. It lives in `expense_drafts`, so the ledger, reports, the tax summary,
 * bank matching and expense webhooks never see it. Saving it creates the expense the normal way
 * (the lock date is checked at that moment, and `expense.create` webhooks fire); discarding it
 * deletes the draft and leaves the receipt in Uploads.
 */
import { recordAudit } from "../audit/record-changes";
import { z } from "zod";
import {
  createTypedResource,
  inTransaction,
  previewExpenseTotal,
  withStoredAmounts,
} from "../repositories/resources";
import { fileHash, findExpenseDuplicates } from "../repositories/expense-duplicates";
import { toMinor } from "../../shared/business";
import { assertTransactionUnlocked } from "../repositories/lock-date";
import { asClientError, PathId } from "./domain-shared";
import { ExpenseWriteSchema } from "./domain-expenses";
import { assertReceiptAllowed } from "./domain-files";
import {
  assertClientRefsVisible,
  assertExpenseProjectAssigned,
  ownExpensesSql,
  scopedExpensesSql,
} from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

type DraftRow = {
  source_id: string;
  staff_source_id: string;
  file_source_id: string | null;
  fields_json: string;
  review_json: string;
  created_at: string;
  staff_name: string | null;
  original_filename: string | null;
  media_type: string | null;
};

const STAFF_NAME_SQL = `COALESCE(NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''), u.email)`;

function parseJson(text: string | null): Record<string, unknown> {
  try {
    const value = JSON.parse(text ?? "{}") as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function selectDrafts(ctx: OpContext, sourceId?: string): DraftRow[] {
  const own = ownExpensesSql(ctx, "d");
  const clauses = [own?.clause, sourceId ? "d.source_id = ?" : null].filter(Boolean);
  return ctx.sqlite
    .prepare(
      `SELECT d.*, ${STAFF_NAME_SQL} AS staff_name, f.original_filename, f.media_type
       FROM expense_drafts d
       LEFT JOIN users u ON u.source_id = d.staff_source_id
       LEFT JOIN files f ON f.source_id = d.file_source_id
       ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
       ORDER BY d.created_at DESC, d.id DESC`,
    )
    .all(...(own?.params ?? []), ...(sourceId ? [sourceId] : [])) as DraftRow[];
}

function present(row: DraftRow) {
  return {
    sourceId: row.source_id,
    staffSourceId: row.staff_source_id,
    staffName: row.staff_name,
    fileSourceId: row.file_source_id,
    originalFilename: row.original_filename,
    mediaType: row.media_type,
    fields: parseJson(row.fields_json),
    review: parseJson(row.review_json),
    createdAt: row.created_at,
  };
}

/** The draft, or 404 when it doesn't exist or belongs to someone the member can't see. */
function findDraft(ctx: OpContext, sourceId: string): DraftRow {
  const row = selectDrafts(ctx, sourceId)[0];
  if (!row) throw new OpError(404, "Receipt not found");
  return row;
}

/**
 * The expenses (or other receipts waiting) an emailed receipt looks like (#301): the same receipt
 * file sent twice, or one already entered by hand or from the bank.
 */
function draftDuplicates(ctx: OpContext, row: DraftRow, fields: Record<string, unknown>) {
  const preview = previewExpenseTotal(ctx.db, fields);
  const hash = fileHash(ctx.sqlite, row.file_source_id);
  if (!preview && !hash) return [];
  return findExpenseDuplicates(
    ctx,
    {
      date: preview?.date ?? null,
      amountMinor: preview ? toMinor(preview.total, 3) : 0,
      currency: preview?.currencyCode ?? "",
      vendor: preview?.vendor ?? null,
      receiptHashes: hash ? [hash] : [],
    },
    {
      scope: scopedExpensesSql(ctx, "e"),
      draftScope: ownExpensesSql(ctx, "d"),
      excludeDraftSourceId: row.source_id,
    },
  ).slice(0, 3);
}

export const list = defineOp({
  access: "session",
  run: (ctx) => {
    const data = selectDrafts(ctx).map((row) => {
      const draft = present(row);
      return { ...draft, duplicates: draftDuplicates(ctx, row, draft.fields) };
    });
    return { data, count: data.length };
  },
});

export const DraftRefInput = z.object({ sourceId: PathId });

export const SaveDraftInput = z.object({ sourceId: PathId, body: ExpenseWriteSchema });

/**
 * POST /api/expenses/drafts/:sourceId: the reviewed details (the form's fields over what was read
 * from the receipt) become an expense for the member who sent the receipt, and the draft is gone.
 * All or nothing: an expense dated in the locked period is refused and the draft stays.
 */
export const save = defineOp({
  access: "session",
  input: SaveDraftInput,
  run: async (ctx, { sourceId, body }) => {
    const draft = findDraft(ctx, sourceId);
    const read = ExpenseWriteSchema.safeParse(parseJson(draft.fields_json));
    const fields = {
      ...(read.success ? read.data : {}),
      ...body,
      ...(draft.file_source_id && body.receiptFileSourceId === undefined
        ? { receiptFileSourceId: draft.file_source_id }
        : {}),
    };
    assertClientRefsVisible(ctx, fields);
    assertExpenseProjectAssigned(ctx, fields);
    // The draft's own receipt came with it; one picked instead must be the member's to use.
    assertReceiptAllowed(ctx, body);
    const actor = {
      userSourceId: draft.staff_source_id,
      name: draft.staff_name || draft.staff_source_id,
    };
    const created = (await asClientError(() =>
      inTransaction(ctx.db, () => {
        const row = withStoredAmounts(() =>
          createTypedResource(ctx.db, "expenses", fields, { actor }),
        ) as Record<string, unknown> | undefined;
        // Settings → Accounting → Lock Date applies when the receipt is saved, not when it arrived.
        assertTransactionUnlocked(ctx.db, "expenses", row ? String(row.sourceId) : null);
        ctx.sqlite.prepare("DELETE FROM expense_drafts WHERE source_id = ?").run(sourceId);
        return row;
      }),
    )) as Record<string, unknown> | undefined;
    ctx.services.recordEvent("expenses.create", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId: created?.sourceId ?? null,
      fromReceiptDraft: sourceId,
      ...recordAudit(ctx.db, "expenses", created?.sourceId ? String(created.sourceId) : null, null),
    });
    ctx.setStatus(201);
    return { ok: true as const, data: created };
  },
});

/**
 * DELETE /api/expenses/drafts/:sourceId: drops the draft. The receipt file stays in Uploads.
 * A draft never reached the books, so a member without Delete Records may still discard their own
 * drafts; anyone else's is a 404 to them.
 */
export const discard = defineOp({
  access: "session",
  input: DraftRefInput,
  run: (ctx, { sourceId }) => {
    const draft = findDraft(ctx, sourceId);
    const canDelete = ctx.session?.member.permissions.capabilities.canDeleteRecords === true;
    if (!canDelete && draft.staff_source_id !== ctx.session?.userSourceId)
      throw new OpError(404, "Receipt not found");
    ctx.sqlite.prepare("DELETE FROM expense_drafts WHERE source_id = ?").run(sourceId);
    ctx.services.recordEvent("receipts.draft.discarded", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId,
    });
    return { ok: true as const };
  },
});
