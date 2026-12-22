/**
 * Bank reconciliation (/api/banking/reconciliations/*, /api/banking/transactions/:id/*).
 * Business logic lives in services/reconciliation-service.ts. Access is the banking rule in
 * src/shared/api-permissions.ts: the Banking module to read, Manage Bank Connections to change.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { creditNotes, expenses, otherIncomes, payments } from "../../db/schema";
import {
  completeReconciliation,
  createExpenseForTransaction,
  createIncomeForTransaction,
  deleteReconciliation,
  findMatchCandidates,
  getReconciliation,
  listReconciliations,
  MATCH_TYPES,
  RECORD_MATCH_TYPES,
  matchBankTransaction,
  matchBankTransactionToSeveral,
  setCleared,
  startReconciliation,
  suggestExpenseForTransaction,
  undoReconciliation,
  unmatchBankTransaction,
  updateReconciliation,
} from "../services/reconciliation-service";
import { recordTransfer, suggestTransfers, transferCandidates } from "../banking/transfers";
import { aiCategoryForBankTransaction } from "../ai/bank-category";
import { actorOf, asClientError, PathId } from "./domain-shared";
import { assertClientRefsVisible, assertVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";
import type { TransactionMatch } from "../services/reconciliation-service";

const Balance = z.union([z.number(), z.string().max(32)]);
const IsoDate = z.string().max(32);

export const list = defineOp({
  access: "session",
  run: (ctx) => asClientError(() => listReconciliations(ctx.db)),
});

export const ReconciliationIdInput = z.object({ sourceId: PathId });

export const get = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: (ctx, { sourceId }) =>
    asClientError(() => withVisibleMatches(ctx, getReconciliation(ctx.db, sourceId))),
});

export const StartReconciliationInput = z.object({
  bankConnectionSourceId: PathId,
  statementEndDate: IsoDate,
  endingBalance: Balance,
  openingBalance: Balance.nullable().optional(),
  statementStartDate: IsoDate.nullable().optional(),
});

export const start = defineOp({
  access: "session",
  input: StartReconciliationInput,
  run: async (ctx, input) => {
    const result = await asClientError(() => startReconciliation(ctx.db, input, actorOf(ctx)));
    ctx.services.recordEvent("banking.reconciliation.start", "reconciliation", {
      sourceId: result.reconciliation.sourceId,
      bankConnectionSourceId: input.bankConnectionSourceId,
    });
    ctx.setStatus(201);
    return withVisibleMatches(ctx, result);
  },
});

export const UpdateReconciliationBody = z.object({
  statementEndDate: IsoDate.optional(),
  endingBalance: Balance.optional(),
  openingBalance: Balance.optional(),
  statementStartDate: IsoDate.nullable().optional(),
});

export const update = defineOp({
  access: "session",
  input: z.object({ sourceId: PathId, body: UpdateReconciliationBody }),
  run: (ctx, { sourceId, body }) =>
    asClientError(() => withVisibleMatches(ctx, updateReconciliation(ctx.db, sourceId, body))),
});

export const ClearBody = z.object({
  transactionSourceIds: z.array(PathId).max(5000),
  cleared: z.boolean(),
});

export const clear = defineOp({
  access: "session",
  input: z.object({ sourceId: PathId, body: ClearBody }),
  run: (ctx, { sourceId, body }) =>
    asClientError(() =>
      withVisibleMatches(
        ctx,
        setCleared(ctx.db, sourceId, body.transactionSourceIds, body.cleared),
      ),
    ),
});

export const finish = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: async (ctx, { sourceId }) => {
    const result = await asClientError(() =>
      completeReconciliation(ctx.db, sourceId, actorOf(ctx)),
    );
    ctx.services.recordEvent("banking.reconciliation.complete", "reconciliation", {
      sourceId,
      clearedCount: result.summary.clearedCount,
    });
    return withVisibleMatches(ctx, result);
  },
});

export const undo = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: async (ctx, { sourceId }) => {
    const result = await asClientError(() => undoReconciliation(ctx.db, sourceId));
    ctx.services.recordEvent("banking.reconciliation.undo", "reconciliation", { sourceId });
    return withVisibleMatches(ctx, result);
  },
});

export const remove = defineOp({
  access: "session",
  input: ReconciliationIdInput,
  run: (ctx, { sourceId }) => asClientError(() => deleteReconciliation(ctx.db, sourceId)),
});

export const TransactionIdInput = z.object({ transactionId: PathId });

/**
 * Verifies a bank-match target record is within the caller's scope before matching or returning
 * amount/label details. Throws 404 when the record exists outside the caller's scope.
 */
function assertMatchRecordVisible(
  ctx: OpContext,
  type: string,
  rawSourceId: string | null | undefined,
): void {
  const id = rawSourceId?.trim() || "";
  if (!id) return;
  const deny = () => new OpError(404, "Record to match not found");
  try {
    if (type === "expense") {
      const row = ctx.db.select().from(expenses).where(eq(expenses.sourceId, id)).get();
      if (row) assertVisible(ctx, "expenses", row);
      return;
    }
    if (type === "payment") {
      const row = ctx.db.select().from(payments).where(eq(payments.sourceId, id)).get();
      if (row) {
        assertVisible(ctx, "payments", row);
        if (row.invoiceSourceId)
          assertClientRefsVisible(ctx, { invoiceSourceId: row.invoiceSourceId });
      }
      return;
    }
    if (type === "other_income") {
      const row = ctx.db.select().from(otherIncomes).where(eq(otherIncomes.sourceId, id)).get();
      if (row) assertVisible(ctx, "otherIncomes", row);
      return;
    }
    if (type === "credit_refund") {
      const at = id.lastIndexOf(":");
      const creditNoteId = at > 0 && at < id.length - 1 ? id.slice(0, at) : "";
      if (!creditNoteId) return;
      const cn = ctx.db
        .select()
        .from(creditNotes)
        .where(eq(creditNotes.sourceId, creditNoteId))
        .get();
      if (cn) assertVisible(ctx, "creditNotes", cn);
    }
  } catch (err) {
    if (err instanceof OpError && err.status === 404) throw deny();
    throw err;
  }
}

function isMatchRecordVisible(ctx: OpContext, type: string, sourceId: string): boolean {
  try {
    assertMatchRecordVisible(ctx, type, sourceId);
    return true;
  } catch {
    return false;
  }
}

/** What a match to a record the member may not see reads as: its kind, no client or number. */
const HIDDEN_MATCH_LABELS: Record<string, string> = {
  expense: "Expense",
  payment: "Payment",
  other_income: "Other income",
  credit_refund: "Credit refund",
  bill_payment: "Bill payment",
  tax_payment: "Tax payment",
};

/**
 * A transaction's match as the member may see it: a match to a record outside their Client Access
 * (or own-records scope) keeps its kind but loses the label (client, invoice number) and the id.
 */
export function visibleTransactionMatch(
  ctx: OpContext,
  match: TransactionMatch | null | undefined,
): TransactionMatch | null {
  if (!match || !ctx.session) return match ?? null;
  const hide = (type: string, sourceId: string | null) =>
    Boolean(sourceId) && type in HIDDEN_MATCH_LABELS && !isMatchRecordVisible(ctx, type, sourceId!);
  if (match.records) {
    const records = match.records.map((r) =>
      hide(r.type, r.sourceId) ? { ...r, sourceId: "", label: HIDDEN_MATCH_LABELS[r.type]! } : r,
    );
    return { ...match, records };
  }
  return hide(match.type, match.sourceId)
    ? { ...match, sourceId: null, label: HIDDEN_MATCH_LABELS[match.type]! }
    : match;
}

/**
 * A bank line held as a possible duplicate names the expense it looks like (vendor, date, amount).
 * When that expense is one the member may not see, the suggestion is left out of the row.
 */
export function withoutHiddenSuggestion<T>(ctx: OpContext, row: T): T {
  if (!ctx.session || !row || typeof row !== "object") return row;
  const raw = (row as { rawJson?: unknown }).rawJson;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return row;
  const id = (raw as Record<string, unknown>).suggestedExpenseSourceId;
  if (typeof id !== "string" || !id || isMatchRecordVisible(ctx, "expense", id)) return row;
  const {
    suggestedExpense: _hiddenExpense,
    suggestedExpenseSourceId: _hiddenId,
    ...rest
  } = raw as Record<string, unknown>;
  return { ...row, rawJson: rest };
}

/** Applies visibleTransactionMatch to every described transaction in a banking answer. */
export function withVisibleMatches<T>(ctx: OpContext, result: T): T {
  if (!ctx.session || !result || typeof result !== "object") return result;
  const fix = (tx: unknown) =>
    tx && typeof tx === "object" && "match" in tx
      ? { ...tx, match: visibleTransactionMatch(ctx, (tx as { match: TransactionMatch }).match) }
      : tx;
  const out = { ...(result as Record<string, unknown>) };
  if (Array.isArray(out.transactions)) out.transactions = out.transactions.map(fix);
  if (out.transaction) out.transaction = fix(out.transaction);
  if (out.data && typeof out.data === "object" && !Array.isArray(out.data))
    out.data = withVisibleMatches(ctx, out.data);
  return out as T;
}

export const matchCandidates = defineOp({
  access: "session",
  input: TransactionIdInput.extend({
    several: z.boolean().optional(),
    search: z.string().max(200).optional(),
  }),
  run: (ctx, { transactionId, several, search }) =>
    asClientError(() => {
      const result = findMatchCandidates(ctx.db, transactionId, { several, search });
      const visibleCandidates = result.candidates.filter((c) =>
        isMatchRecordVisible(ctx, c.type, c.sourceId),
      );
      if (several) return { ...result, candidates: visibleCandidates };
      // The other side of a transfer in another of your accounts comes first (#339); matching one
      // posts to …/transfer, which records both sides.
      return {
        ...result,
        candidates: [...transferCandidates(ctx.db, transactionId), ...visibleCandidates],
      };
    }),
});

export const MatchBody = z.object({
  type: z.enum(MATCH_TYPES),
  sourceId: z.string().max(300).nullable().optional(),
  /** An expense refund's category (FreshBooks asks for one); left out: Uncategorized Expenses. */
  categorySourceId: z.string().max(300).nullable().optional(),
});

export const match = defineOp({
  access: "session",
  input: z.object({ transactionId: PathId, body: MatchBody }),
  run: async (ctx, { transactionId, body }) => {
    assertMatchRecordVisible(ctx, body.type, body.sourceId);
    const result = await asClientError(() => matchBankTransaction(ctx.db, transactionId, body));
    ctx.services.recordEvent("banking.transaction.match", "reconciliation", {
      transactionId,
      type: body.type,
      sourceId: body.sourceId ?? null,
    });
    return result;
  },
});

export const MatchSeveralBody = z.object({
  records: z
    .array(z.object({ type: z.enum(RECORD_MATCH_TYPES), sourceId: z.string().min(1).max(300) }))
    .min(2, "Choose at least two records to match")
    .max(500),
});

/** Matches a transaction to several records that add up to it (a payout less its fees). */
export const matchSeveral = defineOp({
  access: "session",
  input: TransactionIdInput.extend({ body: MatchSeveralBody }),
  run: async (ctx, { transactionId, body }) => {
    for (const rec of body.records) assertMatchRecordVisible(ctx, rec.type, rec.sourceId);
    const result = await asClientError(() =>
      matchBankTransactionToSeveral(ctx.db, transactionId, body.records),
    );
    ctx.services.recordEvent("banking.transaction.match", "reconciliation", {
      transactionId,
      type: "multiple",
      records: body.records,
    });
    return result;
  },
});

export const unmatch = defineOp({
  access: "session",
  input: TransactionIdInput,
  run: async (ctx, { transactionId }) => {
    // A transfer recorded with both sides is unmatched on both.
    const result = await asClientError(() => unmatchBankTransaction(ctx.db, transactionId));
    ctx.services.recordEvent("banking.transaction.unmatch", "reconciliation", {
      transactionId,
      ...(result.counterpartSourceId ? { counterpartSourceId: result.counterpartSourceId } : {}),
    });
    return result;
  },
});

/** Suggested transfers between your own accounts (equal and opposite amounts, a few days apart). */
export const transferSuggestions = defineOp({
  access: "session",
  run: (ctx) => {
    const data = suggestTransfers(ctx.db);
    return { ok: true as const, data };
  },
});

export const TransferBody = z.object({ counterpartSourceId: z.string().min(1).max(300) });

/** Marks a transaction and its other side in another account as one transfer. */
export const transfer = defineOp({
  access: "session",
  input: TransactionIdInput.extend({ body: TransferBody }),
  run: async (ctx, { transactionId, body }) => {
    const result = await asClientError(() =>
      recordTransfer(ctx.db, transactionId, body.counterpartSourceId),
    );
    ctx.services.recordEvent("banking.transaction.match", "reconciliation", {
      transactionId,
      type: "transfer",
      counterpartSourceId: body.counterpartSourceId,
    });
    return { ok: true as const, data: result, ...result };
  },
});

/** Records unmatched money in as new other income and matches the two. */
export const createIncome = defineOp({
  access: "session",
  input: TransactionIdInput,
  run: async (ctx, { transactionId }) => {
    const result = await asClientError(() => createIncomeForTransaction(ctx.db, transactionId));
    ctx.services.recordEvent("banking.transaction.create_income", "reconciliation", {
      transactionId,
      incomeSourceId: result.incomeSourceId,
    });
    ctx.setStatus(201);
    return result;
  },
});

/** The Create expense dialog's choices; all optional (left out = the suggestion). */
export const CreateExpenseBody = z.object({
  categorySourceId: z.string().max(300).nullable().optional(),
  vendor: z.string().max(300).nullable().optional(),
  notes: z.string().max(5000).nullable().optional(),
  taxName1: z.string().max(200).nullable().optional(),
  taxPercent1: z
    .union([z.string().max(32), z.number()])
    .nullable()
    .optional(),
  clientSourceId: z.string().max(300).nullable().optional(),
  projectSourceId: z.string().max(300).nullable().optional(),
  billable: z.boolean().optional(),
  isPersonal: z.boolean().optional(),
  markupPercent: z
    .union([z.string().max(32), z.number()])
    .nullable()
    .optional(),
});

/** What Create expense fills in for an unmatched charge (category suggestion, vendor, tax). */
export const expenseSuggestion = defineOp({
  access: "session",
  input: TransactionIdInput,
  run: async (ctx, { transactionId }) => ({
    data: await asClientError(() => suggestExpenseForTransaction(ctx.db, transactionId)),
  }),
});

/** The AI's category for an unmatched charge (Create expense dialog), cached on the transaction. */
export const aiCategory = defineOp({
  access: "session",
  input: TransactionIdInput,
  run: async (ctx, { transactionId }) => ({
    data: await asClientError(() => aiCategoryForBankTransaction(ctx.db, transactionId)),
  }),
});

/** Records an unmatched charge as a new expense (with the dialog's choices) and matches the two. */
export const createExpense = defineOp({
  access: "session",
  input: TransactionIdInput.extend({ body: CreateExpenseBody.optional() }),
  run: async (ctx, { transactionId, body }) => {
    if (body) assertClientRefsVisible(ctx, body as Record<string, unknown>);
    const result = await asClientError(() =>
      createExpenseForTransaction(ctx.db, transactionId, {
        ...body,
        taxPercent1:
          body?.taxPercent1 === undefined || body.taxPercent1 === null
            ? body?.taxPercent1
            : String(body.taxPercent1),
      }),
    );
    ctx.services.recordEvent("banking.transaction.create_expense", "reconciliation", {
      transactionId,
      expenseSourceId: result.expenseSourceId,
    });
    ctx.setStatus(201);
    return result;
  },
});
