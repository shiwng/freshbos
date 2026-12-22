/** Expenses: /api/expenses, /api/expenses/duplicates and /api/expenses/:sourceId. */
import { JSON_LIST_SQL, jsonListParam } from "../../db/sql-lists";
import { z } from "zod";
import {
  createTypedResource,
  deleteTypedResource,
  getResource,
  inTransaction,
  previewExpenseTotal,
  updateTypedResource,
} from "../repositories/resources";
import {
  duplicateSettings,
  expenseDuplicateGroups,
  fileHash,
  findExpenseDuplicates,
  findImportDuplicates,
} from "../repositories/expense-duplicates";
import { toMinor } from "../../shared/business";
import { fromThousandths, toThousandths } from "../../shared/money";
import { auditSnapshot, recordAudit } from "../audit/record-changes";
import { REVIEW_FLAG } from "../receipts/types";
import { assertTransactionUnlocked } from "../repositories/lock-date";
import {
  actorOf,
  asClientError,
  FlagField,
  isoDateField,
  PathId,
  requirePermission,
  stringOrNull,
} from "./domain-shared";
import {
  assertClientRefsVisible,
  assertExpenseProjectAssigned,
  assertMayDelete,
  ownExpensesSql,
  scopedExpensesSql,
} from "./record-scope";
import { assertReceiptAllowed } from "./domain-files";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

const idField = z.string().trim().max(100).nullable().optional();
const moneyField = z.union([z.string().trim().max(32), z.number().finite()]);
const textField = (max: number) => z.string().max(max).nullable().optional();

/**
 * Writable expense fields. Unknown keys (sourceId, rawJson, internal flags, ...) are dropped, so
 * clients can only set what the expense forms actually edit.
 */
export const ExpenseWriteSchema = z.object({
  vendor: textField(200),
  notes: textField(5000),
  description: textField(5000),
  amount: moneyField.optional(),
  currencyCode: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, "currencyCode must be a 3-letter currency code")
    .transform((v) => v.toUpperCase())
    .optional(),
  date: isoDateField("date must be YYYY-MM-DD").optional(),
  categorySourceId: idField,
  clientSourceId: idField,
  projectSourceId: idField,
  invoiceSourceId: idField,
  taxName1: textField(100),
  taxAmount1: moneyField.nullable().optional(),
  taxPercent1: moneyField.nullable().optional(),
  taxName2: textField(100),
  taxAmount2: moneyField.nullable().optional(),
  taxPercent2: moneyField.nullable().optional(),
  markupPercent: moneyField.nullable().optional(),
  billable: FlagField.optional(),
  /** true (default): `amount` is the total paid, tax included; false: `amount` is the pre-tax subtotal. */
  taxInclusive: FlagField.optional(),
  /** A stored file (from /api/files/upload) to attach as the receipt; null detaches the receipt. */
  receiptFileSourceId: idField,
  hasReceipt: FlagField.optional(),
  isDuplicate: FlagField.optional(),
  isPersonal: FlagField.optional(),
  status: z.number().int().optional(),
  visibilityState: z.number().int().min(0).max(2).optional(),
});

/**
 * GET /api/expenses/duplicates: groups of active expenses that look like duplicates (#301): the same
 * amount and currency within a few days from the same or a similar merchant, or the same receipt
 * file, at the business's sensitivity. Each group says why (score and reasons). Groups reviewed with
 * "Keep all" are left out.
 */
export const duplicates = defineOp({
  access: "session",
  run: (ctx) => {
    const groups = expenseDuplicateGroups(ctx, { scope: scopedExpensesSql(ctx, "e") }).map((g) => {
      const first = g.expenses[0] ?? {};
      return {
        key: g.signature,
        signature: g.signature,
        date: String(first.date ?? ""),
        amount: fromThousandths(toThousandths(Number(first.amount ?? 0))),
        currencyCode: String(first.currency_code ?? ""),
        vendor: (first.vendor as string | null) ?? null,
        score: g.score,
        reasons: g.reasons,
        expenses: g.expenses,
      };
    });
    return {
      data: groups,
      count: groups.length,
      sensitivity: duplicateSettings(ctx.db).sensitivity,
    };
  },
});

export const DuplicateCheckInput = ExpenseWriteSchema.extend({
  /** The expense being edited (it isn't its own duplicate). */
  excludeSourceId: z.string().trim().max(100).optional(),
  /** The emailed receipt being reviewed (its own draft isn't a duplicate). */
  draftSourceId: z.string().trim().max(200).optional(),
  /**
   * A bank line about to become an expense: only expenses entered by hand and not matched to a bank
   * line yet (those are what the line can be matched to instead).
   */
  onlyUnmatchedManual: FlagField.optional(),
});

/**
 * POST /api/expenses/duplicates/check: before saving an expense (typed, from a receipt, from a bank
 * line or an emailed receipt), the saved expenses and receipts waiting for review it looks like,
 * best first, with a score and the reasons. Nothing is saved.
 */
export const duplicateCheck = defineOp({
  access: "session",
  input: DuplicateCheckInput,
  run: (ctx, { excludeSourceId, draftSourceId, onlyUnmatchedManual, ...body }) => {
    const preview = previewExpenseTotal(ctx.db, body);
    const draftFile = draftSourceId
      ? (
          ctx.sqlite
            .prepare("SELECT file_source_id FROM expense_drafts WHERE source_id = ?")
            .get(draftSourceId) as { file_source_id: string | null } | undefined
        )?.file_source_id
      : null;
    const hash = fileHash(ctx.sqlite, body.receiptFileSourceId ?? draftFile);
    if (!preview && !hash) return { data: [], sensitivity: duplicateSettings(ctx.db).sensitivity };
    const matches = findExpenseDuplicates(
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
        excludeSourceId: excludeSourceId ?? null,
        excludeDraftSourceId: draftSourceId ?? null,
        onlyUnmatchedManual: Boolean(onlyUnmatchedManual),
      },
    );
    return { data: matches.slice(0, 5), sensitivity: duplicateSettings(ctx.db).sensitivity };
  },
});

/** The most rows one batch duplicate check takes: a bigger file is checked in several requests. */
export const MAX_DUPLICATE_CHECK_ROWS = 500;

export const DuplicateCheckBatchInput = z.object({
  rows: z
    .array(
      z.object({
        date: z.string().trim().max(32).nullable().optional(),
        /** The total paid. */
        amount: z.union([z.number(), z.string().trim().max(40)]),
        currencyCode: z.string().trim().max(3).optional(),
        vendor: z.string().trim().max(500).nullable().optional(),
      }),
    )
    .max(MAX_DUPLICATE_CHECK_ROWS),
});

/**
 * POST /api/expenses/duplicates/batch { rows: [{ date, amount, currencyCode, vendor }] } (#338): the
 * duplicate check for an import (Import Expenses from CSV), up to 500 rows in one request. Each row
 * gets the saved expenses and receipts waiting for review it looks like, best first, with a score
 * and the reasons, at the business's sensitivity. Nothing is saved. Repeats within the file itself
 * are for the caller (duplicatesWithinBatch in src/shared/expense-duplicates.ts).
 */
export const duplicateCheckBatch = defineOp({
  access: "session",
  input: DuplicateCheckBatchInput,
  run: (ctx, { rows }) => {
    const { sensitivity } = duplicateSettings(ctx.db);
    const candidates = rows.map((r) => {
      const amount = Number(r.amount);
      return {
        date: r.date ?? null,
        amountMinor: Number.isFinite(amount) && amount > 0 ? toMinor(amount, 3) : 0,
        currency: (r.currencyCode ?? "").toUpperCase(),
        vendor: r.vendor ?? null,
      };
    });
    const matches = findImportDuplicates(ctx, candidates, {
      scope: scopedExpensesSql(ctx, "e"),
      draftScope: ownExpensesSql(ctx, "d"),
      sensitivity,
    });
    return { data: matches.map((m, index) => ({ index, matches: m })), sensitivity };
  },
});

export const ListExpensesInput = z.object({
  vendor: z.string().max(200).optional(),
  category: z.string().max(200).optional(),
  receipt: z.string().max(10).optional(),
  q: z.string().max(200).optional(),
  includeArchived: z.boolean().optional(),
  /** One client's expenses (the client page): its column, or an older import's raw clientid. */
  clientSourceId: z.string().max(200).optional(),
  /** One project's expenses (the project page). */
  projectSourceId: z.string().max(200).optional(),
  /** Page size; omit for every matching expense. */
  limit: z.number().int().min(0).max(1_000_000).optional(),
  /** Expenses to skip before the page starts. */
  offset: z.number().int().min(0).max(1_000_000).optional(),
});

export const list = defineOp({
  access: "session",
  input: ListExpensesInput,
  run: (
    ctx,
    {
      vendor,
      category,
      receipt,
      q,
      includeArchived,
      clientSourceId,
      projectSourceId,
      limit,
      offset,
    },
  ) => {
    const { sqlite } = ctx;
    const params: unknown[] = [];
    const clauses: string[] = [];
    const own = scopedExpensesSql(ctx, "e");
    if (own) {
      clauses.push(own.clause);
      params.push(...own.params);
    }
    if (!includeArchived) clauses.push("(COALESCE(e.visibility_state, 0) = 0)");
    else clauses.push("(COALESCE(e.visibility_state, 0) != 1)");
    if (vendor) {
      clauses.push("e.vendor LIKE ?");
      params.push(`%${vendor}%`);
    }
    if (category) {
      // A name no category has is a mistake (a typo, or a guess), not "no expenses": say which exist.
      const known = sqlite
        .prepare(
          "SELECT 1 AS x FROM expense_categories WHERE source_id = ? OR category LIKE ? LIMIT 1",
        )
        .get(category, `%${category}%`);
      if (!known) {
        const names = (
          sqlite
            .prepare(
              "SELECT category FROM expense_categories WHERE COALESCE(visibility_state, 0) = 0 AND category IS NOT NULL ORDER BY category COLLATE NOCASE",
            )
            .all() as Array<{ category: string }>
        ).map((r) => r.category);
        throw new OpError(
          400,
          `No expense category is called "${category}". The categories are: ${names.join(", ") || "(none)"}.`,
        );
      }
      // A category id, or its name: exact (any case), else part of a name ("software" finds
      // "Software & Subscriptions"), so an assistant asking by name gets the expenses.
      clauses.push(
        `(e.category_source_id = ? OR c.category = ? COLLATE NOCASE OR (
          NOT EXISTS (SELECT 1 FROM expense_categories WHERE source_id = ? OR category = ? COLLATE NOCASE)
          AND c.category LIKE ?))`,
      );
      params.push(category, category, category, category, `%${category}%`);
    }
    if (clientSourceId) {
      clauses.push(
        `(e.client_source_id = ? OR (COALESCE(e.client_source_id, '') = '' AND CAST(CASE WHEN json_valid(e.raw_json) THEN json_extract(e.raw_json, '$.clientid') END AS TEXT) = ?))`,
      );
      params.push(clientSourceId, clientSourceId);
    }
    if (projectSourceId) {
      clauses.push("e.project_source_id = ?");
      params.push(projectSourceId);
    }
    if (receipt === "true") clauses.push("e.has_receipt = 1");
    if (receipt === "false") clauses.push("(e.has_receipt IS NULL OR e.has_receipt = 0)");
    const orderParams: unknown[] = [];
    let orderPrefix = "";
    const trimmedQ = q?.trim();
    if (trimmedQ) {
      clauses.push("(e.vendor LIKE ? OR e.notes LIKE ? OR c.category LIKE ? OR e.amount LIKE ?)");
      params.push(`%${trimmedQ}%`, `%${trimmedQ}%`, `%${trimmedQ}%`, `%${trimmedQ}%`);
      const lowerQ = trimmedQ.toLowerCase();
      orderPrefix = `CASE
        WHEN LOWER(COALESCE(e.vendor, '')) = ? OR LOWER(COALESCE(c.category, '')) = ? THEN 0
        WHEN INSTR(LOWER(COALESCE(e.vendor, '')), ?) = 1 OR INSTR(LOWER(COALESCE(c.category, '')), ?) = 1 THEN 1
        ELSE 2
      END ASC, `;
      orderParams.push(lowerQ, lowerQ, lowerQ, lowerQ);
    }
    const rows = sqlite
      .prepare(
        `${EXPENSE_LIST_SELECT}
        ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
        ORDER BY ${orderPrefix}e.date DESC, e.updated_at DESC, e.id DESC
        ${limit !== undefined ? "LIMIT ? OFFSET ?" : ""}`,
      )
      .all(...params, ...orderParams, ...(limit !== undefined ? [limit, offset ?? 0] : []));
    return { data: rows };
  },
});

export const create = defineOp({
  access: "session",
  input: ExpenseWriteSchema,
  run: async (ctx, body) => {
    assertClientRefsVisible(ctx, body);
    assertExpenseProjectAssigned(ctx, body);
    assertReceiptAllowed(ctx, body);
    const created = await asClientError(() =>
      // Settings → Accounting → Lock Date: an expense dated in the locked period is rolled back.
      inTransaction(ctx.db, () => {
        const row = createTypedResource(ctx.db, "expenses", body, { actor: actorOf(ctx) }) as
          | Record<string, unknown>
          | undefined;
        assertTransactionUnlocked(ctx.db, "expenses", row ? String(row.sourceId) : null);
        return row;
      }),
    );
    const createdId = (created as Record<string, unknown> | undefined)?.sourceId;
    ctx.services.recordEvent("expenses.create", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId: createdId ?? null,
      ...recordAudit(ctx.db, "expenses", createdId ? String(createdId) : null, null),
    });
    ctx.setStatus(201);
    return { ok: true as const, data: created };
  },
});

/** Name of the member who logged the expense (users joined as `u`), or NULL when unknown (imports). */
const STAFF_NAME_SQL = `COALESCE(NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''), u.email)`;

/** An expense as the Expenses list shows it (`e`), one row per attachment. */
const EXPENSE_LIST_SELECT = `SELECT
          e.*,
          c.category AS category_name,
          ea.source_id AS attachment_source_id,
          ea.file_source_id AS file_source_id,
          f.original_filename,
          f.media_type,
          f.sha256 AS receipt_sha256,
          f.storage_status,
          ${STAFF_NAME_SQL} AS staff_name
        FROM expenses e
        LEFT JOIN expense_categories c ON c.source_id = e.category_source_id
        LEFT JOIN users u ON u.source_id = e.staff_source_id
        LEFT JOIN expense_attachments ea ON ea.expense_source_id = e.source_id
        LEFT JOIN files f ON f.source_id = ea.file_source_id`;

/** These expenses as the list shows them (one row per attachment), in the order of `ids`. */
export function expenseRowsByIds(ctx: OpContext, ids: string[]): Array<Record<string, unknown>> {
  if (ids.length === 0) return [];
  const rows = ctx.sqlite
    .prepare(`${EXPENSE_LIST_SELECT} WHERE e.source_id IN ${JSON_LIST_SQL}`)
    .all(jsonListParam(ids)) as Array<Record<string, unknown>>;
  const order = new Map(ids.map((id, i) => [id, i]));
  return rows.sort(
    (a, b) => (order.get(String(a.source_id)) ?? 0) - (order.get(String(b.source_id)) ?? 0),
  );
}

/** The expense row, or 404 when it doesn't exist or is outside the member's scope (someone else's). */
function findExpense(ctx: OpContext, sourceId: string): Record<string, unknown> {
  const own = scopedExpensesSql(ctx, "e");
  const expense = ctx.sqlite
    .prepare(
      `SELECT e.*, ${STAFF_NAME_SQL} AS staff_name FROM expenses e LEFT JOIN users u ON u.source_id = e.staff_source_id WHERE e.source_id = ?${own ? ` AND ${own.clause}` : ""}`,
    )
    .get(sourceId, ...(own?.params ?? [])) as Record<string, unknown> | undefined;
  if (!expense) throw new OpError(404, "Expense not found");
  return expense;
}

export const ExpenseRefInput = z.object({ sourceId: PathId });

export const get = defineOp({
  access: "session",
  input: ExpenseRefInput,
  run: (ctx, { sourceId }) => {
    const { sqlite } = ctx;
    const expense = findExpense(ctx, sourceId);
    const category = sqlite
      .prepare(
        "SELECT * FROM expense_categories WHERE source_id = (SELECT category_source_id FROM expenses WHERE source_id = ?)",
      )
      .get(sourceId);
    const taxes = sqlite
      .prepare("SELECT * FROM expense_taxes WHERE expense_source_id = ? ORDER BY slot")
      .all(sourceId);
    const attachments = sqlite
      .prepare(
        `SELECT ea.*, f.original_filename, f.local_path, f.media_type AS file_media_type,
          f.byte_length, f.sha256, f.storage_status, f.source_bucket, f.source_key, f.source_filename
         FROM expense_attachments ea
         LEFT JOIN files f ON f.source_id = ea.file_source_id
         WHERE ea.expense_source_id = ?`,
      )
      .all(sourceId);
    return { data: { expense, category, taxes, attachments } };
  },
});

export const UpdateExpenseInput = z.object({ sourceId: PathId, body: ExpenseWriteSchema });

/** Saving an expense made from an emailed receipt completes its review. */
function clearReceiptReview(ctx: OpContext, sourceId: string) {
  ctx.sqlite
    .prepare(
      `UPDATE expenses SET raw_json = json_remove(raw_json, '$.${REVIEW_FLAG}') WHERE source_id = ? AND json_extract(raw_json, '$.${REVIEW_FLAG}') IS NOT NULL`,
    )
    .run(sourceId);
}

export const update = defineOp({
  access: "session",
  input: UpdateExpenseInput,
  run: async (ctx, { sourceId, body }) => {
    const current = findExpense(ctx, sourceId);
    // An update that sets the deleted state (1) is a delete: same permission and guards as DELETE.
    if (body.visibilityState === 1) {
      requirePermission(ctx, "DELETE", `/api/expenses/${encodeURIComponent(sourceId)}`);
      removeExpense(ctx, sourceId);
      return { ok: true as const, data: getResource(ctx.db, "expenses", sourceId) };
    }
    assertClientRefsVisible(ctx, body);
    assertExpenseProjectAssigned(ctx, body, stringOrNull(current.project_source_id));
    assertReceiptAllowed(ctx, body);
    assertTransactionUnlocked(ctx.db, "expenses", sourceId);
    const before = auditSnapshot(ctx.db, "expenses", sourceId);
    const updated = await asClientError(() =>
      inTransaction(ctx.db, () => {
        const row = updateTypedResource(ctx.db, "expenses", sourceId, body);
        assertTransactionUnlocked(ctx.db, "expenses", sourceId);
        clearReceiptReview(ctx, sourceId);
        return row;
      }),
    );
    ctx.services.recordEvent("expenses.update", "domain-api", {
      userSourceId: ctx.session?.userSourceId ?? null,
      sourceId,
      fields: Object.keys(body),
      ...recordAudit(ctx.db, "expenses", sourceId, before),
    });
    return { ok: true as const, data: updated };
  },
});

export const remove = defineOp({
  access: "session",
  input: ExpenseRefInput,
  run: (ctx, { sourceId }) => removeExpense(ctx, sourceId),
});

function removeExpense(ctx: OpContext, sourceId: string) {
  assertMayDelete(ctx, "expenses", findExpense(ctx, sourceId));
  assertTransactionUnlocked(ctx.db, "expenses", sourceId);
  const before = auditSnapshot(ctx.db, "expenses", sourceId);
  deleteTypedResource(ctx.db, "expenses", sourceId);
  ctx.services.recordEvent("expenses.delete", "domain-api", {
    userSourceId: ctx.session?.userSourceId ?? null,
    sourceId,
    ...recordAudit(ctx.db, "expenses", sourceId, before, "delete"),
  });
  return { ok: true as const };
}

/** Most expenses changed by one bulk edit, like FreshBooks' 50 at a time. */
export const MAX_BULK_EXPENSES = 50;

/**
 * Fields a bulk edit can set. An absent field is left alone; null clears it (client, project,
 * vendor, a tax). Taxes are set by name and percent and recomputed per expense, the same rule as
 * editing one expense (the amount paid stays, tax is backed out of it, unless the business enters
 * pre-tax amounts).
 */
export const BulkExpenseChanges = z
  .object({
    vendor: textField(200),
    categorySourceId: z.string().trim().min(1).max(100).optional(),
    clientSourceId: idField,
    projectSourceId: idField,
    billable: z.boolean().optional(),
    isPersonal: z.boolean().optional(),
    taxName1: textField(100),
    taxPercent1: moneyField.nullable().optional(),
    taxName2: textField(100),
    taxPercent2: moneyField.nullable().optional(),
  })
  .refine((c) => Object.values(c).some((v) => v !== undefined), "Choose something to change");

export const BulkUpdateExpensesInput = z.object({
  sourceIds: z
    .array(z.string().trim().min(1).max(100))
    .min(1, "Select at least one expense")
    .max(MAX_BULK_EXPENSES, `Select up to ${MAX_BULK_EXPENSES} expenses at a time`),
  changes: BulkExpenseChanges,
});

/**
 * POST /api/expenses/bulk-update: one change applied to up to 50 expenses (FreshBooks: Change
 * Merchant, Change Client/Project, Change Taxes, Change Category and Billable). All or nothing:
 * an expense outside the member's scope (404), in the locked period, or already on an invoice when
 * its client or taxes would change rolls the whole edit back, with the reason.
 */
export const bulkUpdate = defineOp({
  access: "session",
  input: BulkUpdateExpensesInput,
  run: async (ctx, { sourceIds, changes }) => {
    const ids = [...new Set(sourceIds)];
    const body: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(changes)) if (v !== undefined) body[k] = v;
    // A client change clears a project that belongs to another client unless one is sent.
    if (body.clientSourceId !== undefined && body.projectSourceId === undefined)
      body.projectSourceId = null;
    const touchesTax = ["taxName1", "taxPercent1", "taxName2", "taxPercent2"].some(
      (k) => body[k] !== undefined,
    );
    // Clearing a tax's name clears its rate too.
    for (const n of [1, 2]) {
      if (body[`taxName${n}`] === null && body[`taxPercent${n}`] === undefined)
        body[`taxPercent${n}`] = null;
    }
    const rows = ids.map((id) => findExpense(ctx, id));
    // The client and project set on them: ones the member can see, as when editing one expense.
    assertClientRefsVisible(ctx, body);
    for (const row of rows)
      assertExpenseProjectAssigned(ctx, body, stringOrNull(row.project_source_id));
    for (const row of rows) {
      const invoiced = Boolean(row.invoice_source_id) || Number(row.status ?? 0) >= 2;
      if (invoiced && (touchesTax || body.clientSourceId !== undefined || body.billable === false))
        throw new OpError(
          409,
          `${row.vendor || "An expense"} (${row.date}) is on an invoice, so its client, taxes and billable status can't change`,
        );
      assertTransactionUnlocked(ctx.db, "expenses", String(row.source_id));
    }
    const before = new Map(ids.map((id) => [id, auditSnapshot(ctx.db, "expenses", id)]));
    await asClientError(() =>
      inTransaction(ctx.db, () => {
        for (const id of ids) {
          updateTypedResource(ctx.db, "expenses", id, body);
          clearReceiptReview(ctx, id);
        }
      }),
    );
    for (const id of ids) {
      ctx.services.recordEvent("expenses.update", "domain-api", {
        userSourceId: ctx.session?.userSourceId ?? null,
        sourceId: id,
        fields: Object.keys(body),
        bulk: true,
        ...recordAudit(ctx.db, "expenses", id, before.get(id)),
      });
    }
    return { ok: true as const, updated: ids.length };
  },
});

/** Most receipts in one Export Expense Receipts download (one ZIP, built in the Worker). */
export const MAX_RECEIPT_EXPORT = 300;
const MB = 1024 * 1024;
/**
 * Most bytes of receipts in one download. The ZIP is streamed, so this isn't the RPC limit: it
 * keeps one download (and the Worker's CPU time spent on checksums) reasonable.
 */
export const MAX_RECEIPT_EXPORT_BYTES = 500 * MB;

const DateParam = isoDateField().optional();

export const ExportReceiptsInput = z
  .object({
    start: DateParam,
    end: DateParam,
    currency: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/)
      .transform((v) => v.toUpperCase())
      .optional(),
    includeArchived: z.boolean().default(true),
  })
  .refine((f) => !f.start || !f.end || f.start <= f.end, {
    message: "The start date must be on or before the end date",
    path: ["end"],
  });

/** A file name part: letters, digits, dot, dash and underscore. */
const safePart = (value: unknown) =>
  String(value ?? "")
    .replaceAll(/[^\p{L}\p{N}._-]+/gu, "-")
    .replaceAll(/^[-.]+|[-.]+$/g, "");

async function readBytes(body: Uint8Array | ReadableStream): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/** One receipt of an Export Expense Receipts download: where it's stored and its name in the ZIP. */
export type ReceiptExportEntry = {
  name: string;
  /** The storage key (R2), from the database. */
  key: string;
  fileSourceId: string;
  size: number;
};

/**
 * The receipts (file rows) of the expenses that match: not deleted, within the member's
 * own-records scope, plus the given clauses.
 */
function receiptRows(ctx: OpContext, clauses: string[], params: unknown[]) {
  const own = scopedExpensesSql(ctx, "e");
  const where = [
    "f.local_path IS NOT NULL",
    "COALESCE(e.visibility_state, 0) != 1",
    ...(own ? [own.clause] : []),
    ...clauses,
  ];
  const all = [...(own?.params ?? []), ...params];
  return ctx.sqlite
    .prepare(
      `SELECT e.source_id, e.date, e.vendor, e.amount, f.source_id AS file_source_id, f.local_path,
              f.original_filename, f.byte_length
       FROM expenses e
       JOIN expense_attachments ea ON ea.expense_source_id = e.source_id
       JOIN files f ON f.source_id = ea.file_source_id
       WHERE ${where.join(" AND ")}
       ORDER BY e.date, e.source_id`,
    )
    .all(...all) as Array<Record<string, unknown>>;
}

/**
 * POST /api/expenses/receipts-export: the receipts of the expenses in a date range (and currency),
 * active and archived, as one ZIP (FreshBooks: Expenses → More Actions → Export Expense Receipts).
 * Each file is named date_merchant_amount, so it can be matched to its expense. The member's
 * own-records scope applies, as on the list.
 *
 * The op returns only the list (names and storage keys). The route reads each file in the Worker,
 * straight from R2 (or one `expenses.exportReceiptFile` call per file when it's kept in the
 * database), and streams the ZIP, so the download is never one Durable Object result (capped at
 * 32 MiB).
 */
export const exportReceipts = defineOp({
  access: "session",
  input: ExportReceiptsInput,
  run: (ctx, { start, end, currency, includeArchived }) => {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (!includeArchived) clauses.push("COALESCE(e.visibility_state, 0) = 0");
    if (start) {
      clauses.push("e.date >= ?");
      params.push(start);
    }
    if (end) {
      clauses.push("substr(e.date, 1, 10) <= ?");
      params.push(end);
    }
    if (currency) {
      clauses.push("UPPER(e.currency_code) = ?");
      params.push(currency);
    }
    const rows = receiptRows(ctx, clauses, params);
    if (rows.length === 0) throw new OpError(404, "No receipts in that range.");
    if (rows.length > MAX_RECEIPT_EXPORT)
      throw new OpError(
        400,
        `That range has ${rows.length} receipts. Choose a shorter range (up to ${MAX_RECEIPT_EXPORT} at a time).`,
      );
    const totalBytes = rows.reduce((sum, r) => sum + (Number(r.byte_length) || 0), 0);
    if (totalBytes > MAX_RECEIPT_EXPORT_BYTES)
      throw new OpError(
        400,
        `That range has ${Math.ceil(totalBytes / MB)} MB of receipts. Choose a shorter range (up to ${MAX_RECEIPT_EXPORT_BYTES / MB} MB at a time).`,
      );
    const used = new Set<string>();
    const entries: ReceiptExportEntry[] = rows.map((r) => {
      const ext = /\.([A-Za-z0-9]{1,5})$/.exec(String(r.original_filename ?? ""))?.[1] ?? "bin";
      const base =
        [safePart(String(r.date ?? "").slice(0, 10)), safePart(r.vendor), safePart(r.amount)]
          .filter(Boolean)
          .join("_") || `expense-${safePart(r.source_id)}`;
      let name = `${base}.${ext.toLowerCase()}`;
      for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base}-${i}.${ext.toLowerCase()}`;
      used.add(name.toLowerCase());
      return {
        name,
        key: String(r.local_path),
        fileSourceId: String(r.file_source_id),
        size: Number(r.byte_length) || 0,
      };
    });
    return { entries, filenamePrefix: "Expense-Receipts" };
  },
});

export const ExportReceiptFileInput = z.object({ fileSourceId: z.string().min(1).max(300) });

/**
 * One receipt's bytes for Export Expense Receipts, when the Worker can't read it from R2 (an
 * install without R2 keeps files in the database). Only a receipt of an expense the member can see
 * (not deleted, own-records scope) is read; anything else answers 404. One file is at most the
 * upload limit, far under the 32 MiB RPC cap.
 */
export const exportReceiptFile = defineOp({
  access: "session",
  input: ExportReceiptFileInput,
  run: async (ctx, { fileSourceId }) => {
    const row = receiptRows(ctx, ["f.source_id = ?"], [fileSourceId])[0];
    // Only keys recorded in the database are read from storage.
    const obj = row ? await ctx.storage.get(String(row.local_path)) : null;
    if (!obj) throw new OpError(404, "Receipt not found");
    return { bytes: await readBytes(obj.body) };
  },
});
