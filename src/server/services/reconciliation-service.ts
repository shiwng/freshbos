/**
 * Bank reconciliation (FreshBooks: Accounting → Bank Reconciliation).
 *
 * Two parts:
 *  1. Matching. Each bank transaction is accounted for by a record in the books: an expense
 *     (bank_transactions.matched_expense_source_id), an invoice payment, other income, a bill
 *     payment, a sales tax payment or refund, or a refund paid to a client from their credit
 *     (bank_transaction_matches), or it is marked as a transfer, owner's equity or a loan.
 *  2. Reconciling a statement period. Per bank account: pick the statement end date and ending
 *     balance, tick off the transactions that cleared, and finish when the difference is zero.
 *     Finishing locks the period (src/server/repositories/reconciliation-lock.ts); the latest
 *     completed reconciliation of an account can be undone.
 *
 * Sign convention (as everywhere in banking): a bank transaction's amount is positive for money
 * leaving the account (withdrawal, card charge) and negative for money coming in (deposit, card
 * payment). All arithmetic is in integer minor units.
 */
import { isRealIsoDay } from "../../shared/iso-date";
import { isCreditAccount, openingBalanceOf } from "../repositories/opening-balance";
import { and, asc, eq, gte, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import {
  bankConnections,
  bankReconciliationItems,
  bankReconciliations,
  bankTransactionMatches,
  bankTransactions,
  billPayments,
  clients,
  creditNotes,
  expenseCategories,
  expenses,
  invoices,
  otherIncomes,
  payments,
  taxPayments,
} from "../../db/schema";
import { creditRefunds, isOverpaymentCreditType } from "../../shared/credits";
import { billPaymentLabel, clientDisplayName } from "../repositories/record-labels";
import { moneyDecimals, formatMinor, parseMinor, parseScaled } from "../../shared/money";
import { createTypedResource, inTransaction, updateTypedResource } from "../repositories/resources";
import { getBusinessProfile } from "../settings-store";
import {
  matchedRecords,
  MULTIPLE_MATCH,
  multipleMatchIds,
  clearDeletedMultipleMatch,
  removeMultipleMatch,
  saveMultipleMatch,
  transactionsMatchedTo,
} from "../repositories/bank-match-records";
import {
  assertBankTransactionUnlocked,
  removeBankMatch,
  isBankTransactionReconciled,
} from "../repositories/reconciliation-lock";
import {
  POSTING_BANK_MATCH_TYPES,
  assertBankMatchUnlocked,
  validBankMatch,
  assertDateUnlocked,
  assertTransactionUnlocked,
} from "../repositories/lock-date";
import {
  categorizeTransaction,
  cleanMerchantDisplayName,
  createExpenseFromBankTx,
} from "./banking-service";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Records a bank transaction can be matched to. */
export const RECORD_MATCH_TYPES = [
  "expense",
  "payment",
  "other_income",
  "bill_payment",
  "tax_payment",
  "credit_refund",
] as const;
/** Ways to account for a bank transaction that has no record in the books. */
/**
 * Ways to account for a bank transaction that has no record in the books. `expense_refund`: money
 * back from a vendor (FreshBooks marks a deposit as an expense refund): it lowers expenses.
 */
export const MARK_MATCH_TYPES = ["transfer", "owner_equity", "loan", "expense_refund"] as const;
export const MATCH_TYPES = [...RECORD_MATCH_TYPES, ...MARK_MATCH_TYPES] as const;
export type MatchType = (typeof MATCH_TYPES)[number];
export type RecordMatchType = (typeof RECORD_MATCH_TYPES)[number];

/** One of the records a transaction is matched to, when it is matched to several. */
export type MatchedRecordInfo = { type: RecordMatchType; sourceId: string; label: string };
export type TransactionMatch = {
  type: MatchType | typeof MULTIPLE_MATCH;
  sourceId: string | null;
  label: string;
  /** Matched to several records (a payout less its fees, one deposit of several cheques). */
  records?: MatchedRecordInfo[];
};

export type ReconciliationActor = { userSourceId: string; name: string };

type BankConnectionRow = typeof bankConnections.$inferSelect;
type BankTransactionRow = typeof bankTransactions.$inferSelect;
type ReconciliationRow = typeof bankReconciliations.$inferSelect;

function fail(status: 400 | 404 | 409, message: string): Error {
  return Object.assign(new Error(message), { status });
}

const MARK_LABELS: Record<(typeof MARK_MATCH_TYPES)[number], string> = {
  transfer: "Transfer",
  owner_equity: "Owner's equity",
  loan: "Loan",
  expense_refund: "Expense refund",
};

// ---------------------------------------------------------------------------
// Math (pure)
// ---------------------------------------------------------------------------

export { isCreditAccount };

export type ReconciliationMath = {
  clearedDepositsMinor: number;
  clearedWithdrawalsMinor: number;
  clearedBalanceMinor: number;
  differenceMinor: number;
};

/**
 * The cleared balance and the difference to the statement's ending balance, in minor units.
 * `clearedAmountsMinor` are bank-transaction amounts (positive = money out).
 *
 * Bank account: cleared balance = opening + deposits − withdrawals.
 * Credit card:  cleared balance = opening + charges − payments (the balance owed).
 */
export function reconciliationMath(input: {
  openingMinor: number;
  endingMinor: number;
  clearedAmountsMinor: number[];
  creditAccount?: boolean;
}): ReconciliationMath {
  let deposits = 0;
  let withdrawals = 0;
  for (const amount of input.clearedAmountsMinor) {
    if (!Number.isSafeInteger(amount)) throw new RangeError("Amounts must be integer minor units");
    if (amount < 0) deposits += -amount;
    else withdrawals += amount;
  }
  const cleared = input.creditAccount
    ? input.openingMinor + withdrawals - deposits
    : input.openingMinor + deposits - withdrawals;
  return {
    clearedDepositsMinor: deposits,
    clearedWithdrawalsMinor: withdrawals,
    clearedBalanceMinor: cleared,
    differenceMinor: input.endingMinor - cleared,
  };
}

/** Parses a user-entered balance ("1234.56", "-20", 15) into minor units, or throws a 400. */
export function parseBalanceMinor(value: unknown, decimals: number, field: string): number {
  if (value === null || value === undefined || value === "")
    throw fail(400, `${field} is required`);
  const text = typeof value === "number" ? String(value) : String(value).replaceAll(",", "").trim();
  const scaled = parseScaled(text, decimals);
  if (scaled === null) throw fail(400, `${field} must be a number`);
  // More decimals than the account's currency keeps are refused, not rounded away (#717).
  const fine = parseScaled(text, 6);
  if (fine !== null && fine % 10n ** BigInt(6 - Math.min(6, decimals)) !== 0n)
    throw fail(400, `${field}: enter the amount with no more than ${decimals} decimal places`);
  const minor = Number(scaled);
  if (!Number.isSafeInteger(minor)) throw fail(400, `${field} is too large`);
  return minor;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function requireDate(value: unknown, field: string): string {
  const text = typeof value === "string" ? value.trim().slice(0, 10) : "";
  if (!ISO_DATE.test(text) || !isRealIsoDay(text))
    throw fail(400, `${field} must be a date (YYYY-MM-DD)`);
  return text;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

function connectionCurrency(
  db: DatabaseClient,
  conn: Pick<BankConnectionRow, "currencyCode">,
): string {
  return (conn.currencyCode || getBusinessProfile(db).currency || "USD").toUpperCase();
}

function getConnection(db: DatabaseClient, sourceId: string): BankConnectionRow {
  const conn = db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, sourceId))
    .get();
  if (!conn) throw fail(404, "Bank account not found");
  return conn;
}

function getTransaction(db: DatabaseClient, sourceId: string): BankTransactionRow {
  const tx = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.sourceId, sourceId))
    .get();
  if (!tx) throw fail(404, "Bank transaction not found");
  return tx;
}

function getReconciliationRow(db: DatabaseClient, sourceId: string): ReconciliationRow {
  const rec = db
    .select()
    .from(bankReconciliations)
    .where(eq(bankReconciliations.sourceId, sourceId))
    .get();
  if (!rec) throw fail(404, "Reconciliation not found");
  return rec;
}

function accountReconciliations(db: DatabaseClient, connectionSourceId: string) {
  return db
    .select()
    .from(bankReconciliations)
    .where(eq(bankReconciliations.bankConnectionSourceId, connectionSourceId))
    .orderBy(asc(bankReconciliations.statementEndDate), asc(bankReconciliations.createdAt))
    .all();
}

function latestCompleted(recs: ReconciliationRow[], exceptId?: string) {
  const done = recs.filter((r) => r.status === "completed" && r.sourceId !== exceptId);
  return done.length ? done[done.length - 1] : null;
}

/**
 * A finished reconciliation is worked out as a bank account's or a card's each time it is shown, so
 * an account with one can't change from one to the other.
 */
export function assertAccountTypeChangeable(
  db: DatabaseClient,
  conn: { sourceId: string; accountType: string | null; rawJson: unknown },
  accountType: string | null,
): void {
  if (
    isCreditAccount(conn.accountType, conn.rawJson) === isCreditAccount(accountType, conn.rawJson)
  )
    return;
  // The opening entry changes direction with it (#757).
  const opening = openingBalanceOf(conn.rawJson);
  if (opening) assertDateUnlocked(db, opening.date, "opening balance");
  if (latestCompleted(accountReconciliations(db, conn.sourceId)))
    throw fail(
      409,
      "This account has a finished reconciliation, which a change between a bank account and a credit card would put out of balance. Undo its reconciliations first.",
    );
}

/** Transactions and reconciliations keep the currency they were made in, so the account does too. */
export function assertAccountCurrencyChangeable(
  db: DatabaseClient,
  conn: { sourceId: string; currencyCode: string | null; rawJson: unknown },
  currencyCode: string | null,
): void {
  if (connectionCurrency(db, conn) === connectionCurrency(db, { currencyCode })) return;
  const opening = openingBalanceOf(conn.rawJson);
  if (opening) assertDateUnlocked(db, opening.date, "opening balance");
  const hasTransactions = db
    .select({ id: bankTransactions.id })
    .from(bankTransactions)
    .where(eq(bankTransactions.bankConnectionSourceId, conn.sourceId))
    .limit(1)
    .get();
  if (hasTransactions || accountReconciliations(db, conn.sourceId).length > 0)
    throw fail(
      409,
      "This account has transactions or reconciliations in its currency, so the currency can't change. Add another account for the other currency.",
    );
}

/** The earliest date the account is reconciled from: the start date of its first reconciliation. */
function reconciliationFloor(recs: ReconciliationRow[]): string | null {
  return recs.length ? (recs[0].statementStartDate ?? null) : null;
}

type RecordInfo = {
  sourceId: string;
  /** Always positive: the size of the money movement. */
  amountMinor: number;
  /** Money coming into the account (a tax refund); otherwise the type's usual direction. */
  moneyIn?: boolean;
  currencyCode: string;
  date: string;
  label: string;
};

/** A live (not deleted) record of a matchable type, or null. */
function loadRecord(
  db: DatabaseClient,
  type: RecordMatchType,
  sourceId: string,
  baseCurrency: string,
  decimals = 2,
): RecordInfo | null {
  const cur = (c: string | null | undefined) => (c || baseCurrency).toUpperCase();
  if (type === "expense") {
    const e = db
      .select({
        vendor: expenses.vendor,
        amount: expenses.amount,
        currencyCode: expenses.currencyCode,
        date: expenses.date,
        visibilityState: expenses.visibilityState,
      })
      .from(expenses)
      .where(eq(expenses.sourceId, sourceId))
      .get();
    if (!e || e.visibilityState === 1) return null;
    return {
      sourceId,
      amountMinor: parseMinor(e.amount, decimals),
      currencyCode: cur(e.currencyCode),
      date: (e.date ?? "").slice(0, 10),
      label: `Expense${e.vendor ? ` — ${e.vendor}` : ""}`,
    };
  }
  if (type === "payment") {
    const p = db
      .select({
        amount: payments.amount,
        currencyCode: payments.currencyCode,
        date: payments.date,
        visibilityState: payments.visibilityState,
        fromCredit: payments.fromCredit,
        invoiceSourceId: payments.invoiceSourceId,
        clientSourceId: payments.clientSourceId,
      })
      .from(payments)
      .where(eq(payments.sourceId, sourceId))
      .get();
    if (!p || p.visibilityState === 1 || p.fromCredit) return null;
    const inv = p.invoiceSourceId
      ? db
          .select({ number: invoices.invoiceNumber })
          .from(invoices)
          .where(eq(invoices.sourceId, p.invoiceSourceId))
          .get()
      : undefined;
    const client = clientNameOf(db, p.clientSourceId);
    const detail = [client, inv?.number ? `Invoice #${inv.number}` : null]
      .filter(Boolean)
      .join(", ");
    return {
      sourceId,
      amountMinor: parseMinor(p.amount, decimals),
      currencyCode: cur(p.currencyCode),
      date: (p.date ?? "").slice(0, 10),
      label: `Payment${detail ? ` — ${detail}` : ""}`,
    };
  }
  if (type === "other_income") {
    const o = db.select().from(otherIncomes).where(eq(otherIncomes.sourceId, sourceId)).get();
    if (!o || o.visibilityState === 1) return null;
    return {
      sourceId,
      amountMinor: parseMinor(o.amount, decimals),
      currencyCode: cur(o.currencyCode),
      date: (o.date ?? "").slice(0, 10),
      label: `Other income${o.sourceName ? ` — ${o.sourceName}` : ""}`,
    };
  }
  if (type === "tax_payment") {
    const t = db.select().from(taxPayments).where(eq(taxPayments.sourceId, sourceId)).get();
    if (!t) return null;
    const refund = t.amountMinor < 0;
    return {
      sourceId,
      // Stored in the currency's own minor units; matching compares in the same units.
      amountMinor: Math.abs(t.amountMinor),
      moneyIn: refund,
      currencyCode: cur(t.currencyCode),
      date: (t.date ?? "").slice(0, 10),
      label: `${refund ? "Sales tax refund" : "Sales tax payment"} — ${t.taxName}`,
    };
  }
  if (type === "credit_refund") {
    const ref = parseCreditRefundId(sourceId);
    if (!ref) return null;
    const cn = db
      .select()
      .from(creditNotes)
      .where(eq(creditNotes.sourceId, ref.creditNoteSourceId))
      .get();
    if (!cn || cn.visibilityState === 1) return null;
    const r = creditRefunds(cn.rawJson).find((x) => x.id === ref.refundId);
    if (!r) return null;
    const what = isOverpaymentCreditType(cn.creditType) ? "Overpayment credit" : "Credit";
    const detail = [
      clientNameOf(db, cn.clientSourceId),
      `${what} #${cn.creditNumber || cn.sourceId}`,
    ]
      .filter(Boolean)
      .join(", ");
    return {
      sourceId,
      amountMinor: parseMinor(r.amount, decimals),
      currencyCode: cur(cn.currencyCode),
      date: (r.date ?? "").slice(0, 10),
      label: `Credit refund — ${detail}`,
    };
  }
  const b = db.select().from(billPayments).where(eq(billPayments.sourceId, sourceId)).get();
  if (!b || b.visibilityState === 1) return null;
  return {
    sourceId,
    amountMinor: parseMinor(b.amount, decimals),
    currencyCode: cur(b.currencyCode),
    date: (b.date ?? "").slice(0, 10),
    label: billPaymentLabel(db, sourceId),
  };
}

function clientNameOf(db: DatabaseClient, clientSourceId: string | null | undefined) {
  if (!clientSourceId) return null;
  return clientDisplayName(
    db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get(),
  );
}

/**
 * A refund paid to a client from their credit is stored on the credit (raw_json.refunds), so it is
 * matched by `<credit note source id>:<refund id>`.
 */
export function creditRefundMatchId(creditNoteSourceId: string, refundId: string): string {
  return `${creditNoteSourceId}:${refundId}`;
}

function parseCreditRefundId(id: string) {
  const at = id.lastIndexOf(":");
  if (at <= 0 || at === id.length - 1) return null;
  return { creditNoteSourceId: id.slice(0, at), refundId: id.slice(at + 1) };
}

/** Banking and the generic resource list must agree with Reconcile, including old one-way transfers. */
export function bankTransactionListRow(
  db: DatabaseClient,
  tx: BankTransactionRow,
  /** The match as the reader may see it (Client Access hides other clients' labels). */
  visibleMatch: (match: TransactionMatch | null) => TransactionMatch | null = (m) => m,
) {
  const marked = tx.status === "matched" && !tx.matchedExpenseSourceId;
  const match = marked ? visibleMatch(transactionMatch(db, tx)) : null;
  return {
    ...tx,
    title: tx.merchant || tx.description,
    issueDate: tx.date,
    status: marked && !match ? "unmatched" : tx.status,
    matchLabel: match?.label ?? null,
  };
}

/** How a bank transaction is accounted for, or null when it is unmatched. */
export function transactionMatch(
  db: DatabaseClient,
  tx: BankTransactionRow,
  baseCurrency = getBusinessProfile(db).currency,
): TransactionMatch | null {
  if (tx.matchedExpenseSourceId) {
    const rec = loadRecord(db, "expense", tx.matchedExpenseSourceId, baseCurrency);
    return {
      type: "expense",
      sourceId: tx.matchedExpenseSourceId,
      label: rec?.label ?? "Expense (deleted)",
    };
  }
  const row = db
    .select()
    .from(bankTransactionMatches)
    .where(and(eq(bankTransactionMatches.bankTransactionSourceId, tx.sourceId), validBankMatch(db)))
    .get();
  if (!row) return null;
  if (row.matchType === MULTIPLE_MATCH) {
    const records = matchedRecords(db, tx.sourceId).map((r) => {
      const type = r.type as RecordMatchType;
      const rec = loadRecord(db, type, r.sourceId, baseCurrency);
      return { type, sourceId: r.sourceId, label: rec?.label ?? "Record (deleted)" };
    });
    return {
      type: MULTIPLE_MATCH,
      sourceId: null,
      label: `${records.length} records`,
      records,
    };
  }
  const type = row.matchType as MatchType;
  if (type === "transfer" && row.matchSourceId) {
    // A transfer recorded with both sides (src/server/banking/transfers.ts): name the other account.
    const other = db
      .select({ conn: bankTransactions.bankConnectionSourceId, amount: bankTransactions.amount })
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, row.matchSourceId))
      .get();
    const conn = other?.conn
      ? db.select().from(bankConnections).where(eq(bankConnections.sourceId, other.conn)).get()
      : undefined;
    if (conn) {
      const name = [conn.accountName, conn.institutionName].filter(Boolean).join(" · ");
      const direction = parseMinor(tx.amount ?? 0) > 0 ? "to" : "from";
      return { type, sourceId: null, label: `Transfer ${direction} ${name || "another account"}` };
    }
  }
  if (type === "expense_refund" && row.matchSourceId) {
    const cat = db
      .select({ name: expenseCategories.category })
      .from(expenseCategories)
      .where(eq(expenseCategories.sourceId, row.matchSourceId))
      .get();
    if (cat?.name)
      return {
        type,
        sourceId: row.matchSourceId,
        label: `${MARK_LABELS.expense_refund} — ${cat.name}`,
      };
  }
  if (type in MARK_LABELS) {
    return { type, sourceId: null, label: MARK_LABELS[type as keyof typeof MARK_LABELS] };
  }
  const rec = row.matchSourceId
    ? loadRecord(db, type as RecordMatchType, row.matchSourceId, baseCurrency)
    : null;
  return { type, sourceId: row.matchSourceId, label: rec?.label ?? "Record (deleted)" };
}

/** Source ids of records of `type` already matched to some bank transaction. */
function matchedRecordIds(db: DatabaseClient, type: RecordMatchType): Set<string> {
  const alone =
    type === "expense"
      ? db
          .select({ id: bankTransactions.matchedExpenseSourceId })
          .from(bankTransactions)
          .where(isNotNull(bankTransactions.matchedExpenseSourceId))
          .all()
      : db
          .select({ id: bankTransactionMatches.matchSourceId })
          .from(bankTransactionMatches)
          .where(eq(bankTransactionMatches.matchType, type))
          .all();
  return new Set([...alone.flatMap((r) => (r.id ? [r.id] : [])), ...multipleMatchIds(db, type)]);
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

const MONEY_OUT_TYPES: RecordMatchType[] = [
  "expense",
  "bill_payment",
  "tax_payment",
  "credit_refund",
];
const MONEY_IN_TYPES: RecordMatchType[] = ["payment", "other_income", "tax_payment"];

/** Whether a record moves money into the account (payments, other income, tax refunds). */
function recordIsMoneyIn(type: RecordMatchType, rec: RecordInfo): boolean {
  if (type === "tax_payment") return Boolean(rec.moneyIn);
  return MONEY_IN_TYPES.includes(type);
}
const CANDIDATE_WINDOW_DAYS = 90;

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

/** How many records "Match several records" lists: the ones dated closest to the transaction. */
const SEVERAL_LIMIT = 200;

/**
 * Records that could stand for a bank transaction: same direction, currency and amount, not
 * matched to another transaction, dated within 90 days. Closest date first. With `several`, records
 * of any amount and direction, to match more than one of them (matchBankTransactionToSeveral);
 * `search` finds those whose name, invoice number, amount or date contains it.
 */
export function findMatchCandidates(
  db: DatabaseClient,
  txSourceId: string,
  opts: { several?: boolean; search?: string } = {},
) {
  const tx = getTransaction(db, txSourceId);
  const baseCurrency = getBusinessProfile(db).currency;
  const currency = (tx.currencyCode || baseCurrency).toUpperCase();
  const decimals = moneyDecimals(currency);
  const txMinor = parseMinor(tx.amount, decimals);
  const wanted = Math.abs(txMinor);
  const types = opts.several ? RECORD_MATCH_TYPES : txMinor > 0 ? MONEY_OUT_TYPES : MONEY_IN_TYPES;
  const txDate = (tx.date ?? "").slice(0, 10);
  const limit = opts.several ? SEVERAL_LIMIT : 25;
  const search = opts.several ? (opts.search ?? "").trim().toLowerCase() : "";
  const distance = (date: string) => (txDate && date ? daysBetween(txDate, date) : 1e9);
  const out: Array<{
    type: RecordMatchType;
    sourceId: string;
    date: string;
    label: string;
    amount: string;
    moneyIn: boolean;
  }> = [];
  // The records it is matched to now are offered too, to change the match.
  const ours = opts.several ? ownRecords(transactionMatch(db, tx, baseCurrency)) : [];
  for (const type of types) {
    const taken = matchedRecordIds(db, type);
    const own = new Set(ours.flatMap((r) => (r.type === type ? [r.sourceId] : [])));
    const near = recordsNear(db, type, txDate)
      .filter(
        (r) =>
          !own.has(r.id) &&
          !taken.has(r.id) &&
          (opts.several || r.amount == null || parseMinor(r.amount, decimals) === wanted),
      )
      .sort((a, b) => distance(a.date) - distance(b.date));
    // Closest first, so the rest needn't be read once there are enough.
    let found = 0;
    for (const id of [...own, ...near.map((r) => r.id)]) {
      if (found >= limit) break;
      const rec = loadRecord(db, type, id, baseCurrency, decimals);
      if (!rec || rec.currencyCode !== currency) continue;
      const moneyIn = recordIsMoneyIn(type, rec);
      if (!opts.several && (rec.amountMinor !== wanted || moneyIn !== txMinor < 0)) continue;
      const amount = formatMinor(rec.amountMinor, decimals);
      if (search && !`${rec.label} ${amount} ${rec.date}`.toLowerCase().includes(search)) continue;
      found += 1;
      out.push({ type, sourceId: id, date: rec.date, label: rec.label, amount, moneyIn });
    }
  }
  const isOwn = new Set(ours.map((r) => `${r.type} ${r.sourceId}`));
  const rank = (c: (typeof out)[number]) => (isOwn.has(`${c.type} ${c.sourceId}`) ? 0 : 1);
  out.sort((a, b) => rank(a) - rank(b) || distance(a.date) - distance(b.date));
  return {
    transaction: describeTransaction(db, tx, baseCurrency),
    candidates: out.slice(0, limit),
  };
}

/** The records a match is made of: several, one, or none (a transfer, a loan). */
function ownRecords(match: TransactionMatch | null): Array<{ type: string; sourceId: string }> {
  if (match?.records) return match.records;
  return match?.sourceId ? [{ type: match.type, sourceId: match.sourceId }] : [];
}

/** The records of `type` dated within the window of `near`, or without a date. */
function recordsNear(
  db: DatabaseClient,
  type: RecordMatchType,
  near: string,
): Array<{ id: string; date: string; amount?: string | null }> {
  const inWindow = (date: string) =>
    !near || !date || daysBetween(near, date) <= CANDIDATE_WINDOW_DAYS;
  const day = (date: string | null | undefined) => (date ?? "").slice(0, 10);
  if (type === "credit_refund")
    return db
      .select({ id: creditNotes.sourceId, rawJson: creditNotes.rawJson })
      .from(creditNotes)
      .all()
      .flatMap((cn) =>
        creditRefunds(cn.rawJson).map((r) => ({
          id: creditRefundMatchId(cn.id, r.id),
          date: day(r.date),
        })),
      )
      .filter((r) => inWindow(r.date));
  // A range of plain dates, so it is found through the date indexes; a date may have a time after it.
  const window = (date: typeof expenses.date | typeof taxPayments.date) =>
    near
      ? or(
          isNull(date),
          eq(date, ""),
          and(
            gte(date, addDays(near, -CANDIDATE_WINDOW_DAYS)),
            lt(date, addDays(near, CANDIDATE_WINDOW_DAYS + 1)),
          ),
        )
      : undefined;
  if (type === "tax_payment")
    return db
      .select({ id: taxPayments.sourceId, date: taxPayments.date })
      .from(taxPayments)
      .where(window(taxPayments.date))
      .all();
  const table = {
    expense: expenses,
    payment: payments,
    other_income: otherIncomes,
    bill_payment: billPayments,
  }[type];
  return db
    .select({ id: table.sourceId, date: table.date, amount: table.amount })
    .from(table)
    .where(window(table.date as typeof expenses.date))
    .all()
    .map((r) => ({ ...r, date: day(r.date) }));
}

/** True when an expense was created automatically from this bank transaction by the import. */
function isAutoCreatedExpense(db: DatabaseClient, expenseSourceId: string, txSourceId: string) {
  const e = db.select().from(expenses).where(eq(expenses.sourceId, expenseSourceId)).get();
  return Boolean(
    e &&
    e.visibilityState !== 1 &&
    e.transactionSourceId === txSourceId &&
    e.sourceId.startsWith("local-bank-"),
  );
}

/**
 * Matches a bank transaction to a record, or marks it as a transfer, owner's equity or loan.
 * Replaces any earlier match. As in FreshBooks, when a money-out transaction's expense was created
 * automatically from it and the transaction is now accounted for otherwise, that expense is deleted
 * (it would count the money twice).
 */
export function matchBankTransaction(
  db: DatabaseClient,
  txSourceId: string,
  input: { type: MatchType; sourceId?: string | null; categorySourceId?: string | null },
) {
  return inTransaction(db, () => {
    const tx = getTransaction(db, txSourceId);
    assertBankTransactionUnlocked(db, txSourceId);
    const baseCurrency = getBusinessProfile(db).currency;
    const currency = (tx.currencyCode || baseCurrency).toUpperCase();
    const decimals = moneyDecimals(currency);
    const txMinor = parseMinor(tx.amount, decimals);
    const { type } = input;
    if (!(MATCH_TYPES as readonly string[]).includes(type)) throw fail(400, "Unknown match type");

    let recordId: string | null = null;
    if ((RECORD_MATCH_TYPES as readonly string[]).includes(type)) {
      const recType = type as RecordMatchType;
      recordId = input.sourceId?.trim() || null;
      if (!recordId) throw fail(400, "sourceId of the record to match is required");
      const moneyOut = txMinor > 0;
      if (moneyOut && !MONEY_OUT_TYPES.includes(recType))
        throw fail(
          400,
          "Money leaving the account can only match an expense, a bill payment, a tax payment or a client credit refund",
        );
      if (!moneyOut && !MONEY_IN_TYPES.includes(recType))
        throw fail(400, "Money coming in can only match a payment, other income or a tax refund");
      const rec = loadRecord(db, recType, recordId, baseCurrency, decimals);
      if (!rec) throw fail(404, "Record to match not found");
      if (recordIsMoneyIn(recType, rec) === moneyOut)
        throw fail(
          400,
          moneyOut
            ? "A tax refund is money coming in; it can't match money leaving the account"
            : "A tax payment is money going out; it can't match money coming in",
        );
      if (rec.currencyCode !== currency)
        throw fail(400, `The record is in ${rec.currencyCode}, the transaction in ${currency}`);
      if (rec.amountMinor !== Math.abs(txMinor))
        throw fail(
          400,
          `The record's amount (${formatMinor(rec.amountMinor, decimals)}) doesn't equal the transaction's (${formatMinor(Math.abs(txMinor), decimals)})`,
        );
      const current = transactionMatch(db, tx, baseCurrency);
      const alreadyOurs = ownRecords(current).some(
        (r) => r.type === type && r.sourceId === recordId,
      );
      if (!alreadyOurs && matchedRecordIds(db, recType).has(recordId))
        throw fail(409, "That record is already matched to another bank transaction");
    }

    if (type === "expense_refund" && txMinor > 0)
      throw fail(400, "An expense refund is money coming in; this transaction is money going out");
    if (type === "expense_refund") {
      // The category the refund lowers (FreshBooks asks for one); none: Uncategorized Expenses.
      const categoryId = input.categorySourceId?.trim() || null;
      if (categoryId) {
        const cat = db
          .select({ id: expenseCategories.sourceId })
          .from(expenseCategories)
          .where(eq(expenseCategories.sourceId, categoryId))
          .get();
        if (!cat) throw fail(404, "Expense category not found");
        recordId = categoryId;
      }
    }

    if (POSTING_BANK_MATCH_TYPES.includes(type))
      assertDateUnlocked(db, tx.date, "bank transaction");
    const deletedExpenseSourceId = dropCurrentMatch(
      db,
      tx,
      type === "expense" && recordId ? [recordId] : [],
    );
    clearDeletedMultipleMatch(db, tx.sourceId);
    if (type === "expense") {
      db.update(bankTransactions)
        .set({ matchedExpenseSourceId: recordId, status: "imported" })
        .where(eq(bankTransactions.sourceId, tx.sourceId))
        .run();
    } else {
      db.insert(bankTransactionMatches)
        .values({
          bankTransactionSourceId: tx.sourceId,
          matchType: type,
          matchSourceId: recordId,
          createdAt: new Date().toISOString(),
        })
        .run();
      db.update(bankTransactions)
        .set({ matchedExpenseSourceId: null, status: "matched" })
        .where(eq(bankTransactions.sourceId, tx.sourceId))
        .run();
    }
    return {
      transaction: describeTransaction(db, getTransaction(db, tx.sourceId), baseCurrency),
      deletedExpenseSourceId,
    };
  });
}

/**
 * Removes a transaction's match before another replaces it. An expense created automatically from the
 * transaction is deleted, unless the new match keeps it (`keepExpenses`); returns its id.
 */
function dropCurrentMatch(db: DatabaseClient, tx: BankTransactionRow, keepExpenses: string[]) {
  // Lock Date (#211): marking a line as owner's equity or a loan posts it on its date, and
  // replacing such a mark (or the expense made from the line) removes a posting. So does any match
  // in an account with its own ledger account.
  assertTransactionUnlocked(db, "bankTransactions", tx.sourceId);
  assertBankMatchUnlocked(db, tx);
  let deletedExpenseSourceId: string | null = null;
  const oldExpense = tx.matchedExpenseSourceId;
  if (
    oldExpense &&
    !keepExpenses.includes(oldExpense) &&
    isAutoCreatedExpense(db, oldExpense, tx.sourceId)
  ) {
    assertTransactionUnlocked(db, "expenses", oldExpense);
    db.update(expenses)
      .set({ visibilityState: 1, updatedAt: new Date().toISOString() })
      .where(eq(expenses.sourceId, oldExpense))
      .run();
    deletedExpenseSourceId = oldExpense;
  }
  removeBankMatch(db, tx.sourceId);
  return deletedExpenseSourceId;
}

/**
 * Matches a bank transaction to several records that add up to it, as FreshBooks does for a deposit
 * made of more than one entry: money in less money out, so a payout of $240 is a $250 payment and a
 * $10 fee. Replaces any earlier match.
 */
export function matchBankTransactionToSeveral(
  db: DatabaseClient,
  txSourceId: string,
  records: Array<{ type: RecordMatchType; sourceId: string }>,
) {
  return inTransaction(db, () => {
    const tx = getTransaction(db, txSourceId);
    assertBankTransactionUnlocked(db, txSourceId);
    const baseCurrency = getBusinessProfile(db).currency;
    const currency = (tx.currencyCode || baseCurrency).toUpperCase();
    const decimals = moneyDecimals(currency);
    if (records.length < 2) throw fail(400, "Choose at least two records to match");
    if (new Set(records.map((r) => `${r.type} ${r.sourceId}`)).size !== records.length)
      throw fail(400, "Each record can be matched once");
    // Its own records are free to be matched again when the match is changed.
    const ours = ownRecords(transactionMatch(db, tx, baseCurrency));
    let totalMinor = 0;
    for (const { type, sourceId } of records) {
      const rec = loadRecord(db, type, sourceId, baseCurrency, decimals);
      if (!rec) throw fail(404, "Record to match not found");
      if (rec.currencyCode !== currency)
        throw fail(400, `${rec.label} is in ${rec.currencyCode}, the transaction in ${currency}`);
      if (
        !ours.some((o) => o.type === type && o.sourceId === sourceId) &&
        transactionsMatchedTo(db, type, sourceId).length > 0
      )
        throw fail(409, `${rec.label} is already matched to another bank transaction`);
      // A bank transaction's amount is positive for money out.
      totalMinor += recordIsMoneyIn(type, rec) ? -rec.amountMinor : rec.amountMinor;
    }
    const txMinor = parseMinor(tx.amount, decimals);
    if (txMinor === 0) throw fail(400, "A transaction of zero has nothing to match");
    if (totalMinor !== txMinor) {
      // Shown as the bank does: a withdrawal of 50.00, not of -50.00.
      const way = txMinor < 0 ? -1 : 1;
      throw fail(
        400,
        `The records add up to ${formatMinor(totalMinor * way, decimals)}, the transaction is ${formatMinor(txMinor * way, decimals)}`,
      );
    }
    const deletedExpenseSourceId = dropCurrentMatch(
      db,
      tx,
      records.flatMap((r) => (r.type === "expense" ? [r.sourceId] : [])),
    );
    saveMultipleMatch(db, tx.sourceId, records);
    db.update(bankTransactions)
      .set({ matchedExpenseSourceId: null, status: "matched" })
      .where(eq(bankTransactions.sourceId, tx.sourceId))
      .run();
    return {
      transaction: describeTransaction(db, getTransaction(db, tx.sourceId), baseCurrency),
      deletedExpenseSourceId,
    };
  });
}

/** What the user chose in the Create expense dialog; anything left out keeps the suggestion. */
export type BankExpenseChoices = {
  categorySourceId?: string | null;
  vendor?: string | null;
  notes?: string | null;
  /** A tax included in the amount paid (the bank line is the total); empty name removes it. */
  taxName1?: string | null;
  taxPercent1?: string | null;
  clientSourceId?: string | null;
  projectSourceId?: string | null;
  billable?: boolean;
  isPersonal?: boolean;
  markupPercent?: string | number | null;
};

/** The Plaid category a transaction came with, for the categorizer. */
function plaidCategoryOf(raw: unknown) {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>).raw : null;
  const pfc =
    r && typeof r === "object"
      ? (r as Record<string, unknown>).personal_finance_category
      : undefined;
  return pfc && typeof pfc === "object" ? (pfc as { primary?: string; detailed?: string }) : null;
}

/** The categorizer's pick for an unmatched charge: rules from your history, Plaid's category, keywords. */
function categorizeTx(db: DatabaseClient, tx: BankTransactionRow, currency: string) {
  return categorizeTransaction(db, {
    merchant: tx.merchant,
    description: tx.description,
    amount: tx.amount,
    currencyCode: currency,
    plaidCategory: plaidCategoryOf(tx.rawJson),
  });
}

/**
 * What "Create expense" fills in for an unmatched charge (FreshBooks' categorize-transaction step):
 * the vendor, date, amount and notes from the transaction, and the category and tax the
 * Auto-Categorizer suggests. `suggested` is false when it has no category ("Uncategorized").
 */
export function suggestExpenseForTransaction(db: DatabaseClient, txSourceId: string) {
  const tx = getTransaction(db, txSourceId);
  const currency = (tx.currencyCode || getBusinessProfile(db).currency).toUpperCase();
  const cat = categorizeTx(db, tx, currency);
  return {
    transactionSourceId: tx.sourceId,
    date: (tx.date ?? "").slice(0, 10),
    amount: formatMinor(
      Math.abs(parseMinor(tx.amount, moneyDecimals(currency))),
      moneyDecimals(currency),
    ),
    currencyCode: currency,
    vendor: tx.merchant || cleanMerchantDisplayName(tx.description),
    notes: tx.description || tx.merchant || "",
    categorySourceId: cat.categorySourceId || null,
    categoryName: cat.categorySourceId ? cat.categoryName : null,
    /** How the category was found: "merchant:…", "historical:…", "plaid:…", "keyword:…" or "none". */
    source: cat.matchedRule,
    // Only a real match is a suggestion: the "none" fallback is just the Uncategorized category.
    suggested: Boolean(cat.categorySourceId) && cat.matchedRule !== "none",
    taxName1: cat.taxAmount1 > 0 ? cat.taxName1 : null,
    taxPercent1: cat.taxAmount1 > 0 ? String(cat.taxRate1) : null,
  };
}

/**
 * Records an unmatched charge as a new expense and matches the two, in one step (FreshBooks' "Add
 * as new expense" in Reconcile and categorizing a transaction in Banking). The expense takes the
 * transaction's date, merchant and amount and the Expense Auto-Categorizer's category, and then what
 * the user chose in the dialog (`choices`: category, vendor, tax, client, billable, notes). Refused
 * when the transaction is money in, is already matched (to an expense, a tax payment, a transfer,
 * ...) or is in a completed reconciliation, so the same money is never counted twice.
 */
export function createExpenseForTransaction(
  db: DatabaseClient,
  txSourceId: string,
  choices: BankExpenseChoices = {},
) {
  return inTransaction(db, () => {
    const tx = getTransaction(db, txSourceId);
    assertBankTransactionUnlocked(db, txSourceId);
    const baseCurrency = getBusinessProfile(db).currency;
    const currency = (tx.currencyCode || baseCurrency).toUpperCase();
    const amountMinor = parseMinor(tx.amount, moneyDecimals(currency));
    if (amountMinor <= 0)
      throw fail(400, "Only money leaving the account can be recorded as an expense");
    const current = transactionMatch(db, tx, baseCurrency);
    if (current)
      throw fail(409, `This transaction is already matched (${current.label}). Unmatch it first.`);
    const date = (tx.date ?? "").slice(0, 10);
    const conn = tx.bankConnectionSourceId
      ? db
          .select()
          .from(bankConnections)
          .where(eq(bankConnections.sourceId, tx.bankConnectionSourceId))
          .get()
      : undefined;
    const merchant = tx.merchant || cleanMerchantDisplayName(tx.description);
    const expenseSourceId = createExpenseFromBankTx(db, {
      txSourceId: tx.sourceId,
      date,
      merchant,
      description: tx.description || tx.merchant || "",
      amount: Math.abs(Number(tx.amount)),
      currencyCode: currency,
      bankName: conn?.institutionName ?? null,
      accountName: conn?.accountName ?? null,
      categorization: categorizeTx(db, tx, currency),
    });
    const edits = expenseEdits(choices);
    if (Object.keys(edits).length) updateTypedResource(db, "expenses", expenseSourceId, edits);
    db.update(bankTransactions)
      .set({ matchedExpenseSourceId: expenseSourceId, status: "imported" })
      .where(eq(bankTransactions.sourceId, tx.sourceId))
      .run();
    return {
      expenseSourceId,
      transaction: describeTransaction(db, getTransaction(db, tx.sourceId), baseCurrency),
    };
  });
}

/** The dialog's choices as an expense update (the amount stays the bank line's total). */
function expenseEdits(c: BankExpenseChoices): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (c.categorySourceId) out.categorySourceId = c.categorySourceId;
  if (c.vendor !== undefined && c.vendor !== null && c.vendor.trim()) out.vendor = c.vendor.trim();
  if (c.notes !== undefined) out.notes = c.notes ?? "";
  if (c.taxName1 !== undefined) {
    // The bank line is what was paid, so a tax is included in it.
    out.taxInclusive = true;
    out.taxName1 = c.taxName1 || null;
    out.taxPercent1 = c.taxName1 ? (c.taxPercent1 ?? null) : null;
  }
  if (c.clientSourceId !== undefined) out.clientSourceId = c.clientSourceId || null;
  if (c.projectSourceId !== undefined) out.projectSourceId = c.projectSourceId || null;
  if (c.billable !== undefined) out.billable = c.billable;
  if (c.isPersonal !== undefined) out.isPersonal = c.isPersonal;
  if (c.markupPercent !== undefined && c.markupPercent !== null)
    out.markupPercent = c.markupPercent;
  return out;
}

/**
 * Records unmatched money in as new other income and matches the two, in one step: the counterpart
 * of "Add as new expense" for deposits (FreshBooks lets you add income straight from a bank
 * transaction). The income takes the transaction's date, amount, currency and payer, in the
 * "Other" category (FreshBooks' catch-all income type) paid by bank transfer; it can be edited afterwards under Other Income.
 * Refused for money out, for a transaction that is already matched, or in a completed reconciliation.
 */
export function createIncomeForTransaction(db: DatabaseClient, txSourceId: string) {
  return inTransaction(db, () => {
    const tx = getTransaction(db, txSourceId);
    assertBankTransactionUnlocked(db, txSourceId);
    // The income is dated on the bank line's date, so it can't land in a locked period, whether
    // or not the bank account has a ledger account of its own (checked again on the match).
    assertDateUnlocked(db, tx.date, "income");
    const baseCurrency = getBusinessProfile(db).currency;
    const currency = (tx.currencyCode || baseCurrency).toUpperCase();
    const decimals = moneyDecimals(currency);
    const amountMinor = parseMinor(tx.amount, decimals);
    if (amountMinor >= 0)
      throw fail(400, "Only money coming into the account can be recorded as income");
    const current = transactionMatch(db, tx, baseCurrency);
    if (current)
      throw fail(409, `This transaction is already matched (${current.label}). Unmatch it first.`);
    const payer =
      tx.merchant || cleanMerchantDisplayName(tx.description) || tx.description || "Deposit";
    const income = createTypedResource(db, "otherIncomes", {
      sourceName: payer.slice(0, 200),
      categoryName: "Other",
      paymentType: "Bank Transfer",
      date: (tx.date ?? "").slice(0, 10),
      amount: formatMinor(-amountMinor, decimals),
      currencyCode: currency,
      note: tx.description && tx.description !== payer ? tx.description.slice(0, 500) : "",
    }) as { sourceId: string };
    const incomeSourceId = String(income.sourceId);
    const matched = matchBankTransaction(db, tx.sourceId, {
      type: "other_income",
      sourceId: incomeSourceId,
    });
    return { incomeSourceId, transaction: matched.transaction };
  });
}

/** Returns a bank transaction to unmatched. The record it was matched to is kept. */
export function unmatchBankTransaction(db: DatabaseClient, txSourceId: string) {
  return inTransaction(db, () => {
    const tx = getTransaction(db, txSourceId);
    assertBankTransactionUnlocked(db, txSourceId);
    // Lock Date: unmarking owner's equity or a loan removes its posting.
    assertTransactionUnlocked(db, "bankTransactions", tx.sourceId);
    if (matchedRecords(db, tx.sourceId).length > 0) removeMultipleMatch(db, tx.sourceId);
    const counterpartSourceId = removeBankMatch(db, tx.sourceId);
    db.update(bankTransactions)
      .set({ matchedExpenseSourceId: null, status: "unmatched" })
      .where(eq(bankTransactions.sourceId, tx.sourceId))
      .run();
    return {
      transaction: describeTransaction(db, getTransaction(db, tx.sourceId)),
      counterpartSourceId,
    };
  });
}

// ---------------------------------------------------------------------------
// Reconciliations
// ---------------------------------------------------------------------------

function describeTransaction(
  db: DatabaseClient,
  tx: BankTransactionRow,
  baseCurrency = getBusinessProfile(db).currency,
) {
  const currency = (tx.currencyCode || baseCurrency).toUpperCase();
  const decimals = moneyDecimals(currency);
  return {
    sourceId: tx.sourceId,
    bankConnectionSourceId: tx.bankConnectionSourceId,
    date: (tx.date ?? "").slice(0, 10),
    merchant: tx.merchant || tx.description || "",
    description: tx.description || "",
    amount: formatMinor(parseMinor(tx.amount, decimals), decimals),
    currencyCode: currency,
    match: transactionMatch(db, tx, baseCurrency),
    reconciled: isBankTransactionReconciled(db, tx.sourceId),
  };
}

function describeAccount(db: DatabaseClient, conn: BankConnectionRow) {
  return {
    sourceId: conn.sourceId,
    institutionName: conn.institutionName || "Bank account",
    accountName: conn.accountName || "",
    accountMask: conn.accountMask || "",
    accountType: conn.accountType || "",
    currencyCode: connectionCurrency(db, conn),
    creditAccount: isCreditAccount(conn.accountType, conn.rawJson),
    /** Set on the Accounting page (#757): it seeds the account's first reconciliation. */
    openingBalance: openingBalanceOf(conn.rawJson)?.amount ?? null,
    openingBalanceDate: openingBalanceOf(conn.rawJson)?.date ?? null,
  };
}

function itemsOf(db: DatabaseClient, recSourceId: string) {
  return db
    .select()
    .from(bankReconciliationItems)
    .where(eq(bankReconciliationItems.reconciliationSourceId, recSourceId))
    .all();
}

function summarize(rec: ReconciliationRow, amountsMinor: number[], creditAccount: boolean) {
  const decimals = moneyDecimals(rec.currencyCode);
  const m = reconciliationMath({
    openingMinor: rec.openingBalanceMinor,
    endingMinor: rec.endingBalanceMinor,
    clearedAmountsMinor: amountsMinor,
    creditAccount,
  });
  const f = (minor: number) => formatMinor(minor, decimals);
  return {
    openingBalance: f(rec.openingBalanceMinor),
    endingBalance: f(rec.endingBalanceMinor),
    clearedDeposits: f(m.clearedDepositsMinor),
    clearedWithdrawals: f(m.clearedWithdrawalsMinor),
    clearedBalance: f(m.clearedBalanceMinor),
    difference: f(m.differenceMinor),
    differenceMinor: m.differenceMinor,
    balanced: m.differenceMinor === 0,
    clearedCount: amountsMinor.length,
  };
}

function describeHeader(rec: ReconciliationRow, recs: ReconciliationRow[]) {
  const latest = latestCompleted(recs);
  const draft = recs.find((r) => r.status === "in_progress");
  return {
    sourceId: rec.sourceId,
    bankConnectionSourceId: rec.bankConnectionSourceId,
    statementStartDate: rec.statementStartDate,
    statementEndDate: rec.statementEndDate,
    currencyCode: rec.currencyCode,
    status: rec.status as "in_progress" | "completed",
    createdAt: rec.createdAt,
    createdBy: rec.createdBy,
    completedAt: rec.completedAt,
    completedBy: rec.completedBy,
    /** The first reconciliation of the account sets its opening balance and start date. */
    isFirst: recs[0]?.sourceId === rec.sourceId,
    canUndo: rec.status === "completed" && latest?.sourceId === rec.sourceId && !draft,
  };
}

/** Reconciliations of every bank account, newest first, with each account's status. */
export function listReconciliations(db: DatabaseClient) {
  const conns = db.select().from(bankConnections).all();
  const all = db.select().from(bankReconciliations).all();
  const accounts = conns.map((conn) => {
    const recs = all
      .filter((r) => r.bankConnectionSourceId === conn.sourceId)
      .sort((a, b) => a.statementEndDate.localeCompare(b.statementEndDate));
    const last = latestCompleted(recs);
    const draft = recs.find((r) => r.status === "in_progress") ?? null;
    const decimals = moneyDecimals(connectionCurrency(db, conn));
    return {
      ...describeAccount(db, conn),
      lastReconciledDate: last?.statementEndDate ?? null,
      lastEndingBalance: last ? formatMinor(last.endingBalanceMinor, decimals) : null,
      inProgressSourceId: draft?.sourceId ?? null,
    };
  });
  const credit = new Map(conns.map((c) => [c.sourceId, isCreditAccount(c.accountType, c.rawJson)]));
  const history = all
    .sort(
      (a, b) =>
        b.statementEndDate.localeCompare(a.statementEndDate) ||
        b.createdAt.localeCompare(a.createdAt),
    )
    .map((rec) => {
      const recs = all
        .filter((r) => r.bankConnectionSourceId === rec.bankConnectionSourceId)
        .sort((a, b) => a.statementEndDate.localeCompare(b.statementEndDate));
      const amounts = itemsOf(db, rec.sourceId).map((i) => i.amountMinor);
      return {
        ...describeHeader(rec, recs),
        summary: summarize(rec, amounts, credit.get(rec.bankConnectionSourceId) ?? false),
      };
    });
  return { accounts, reconciliations: history };
}

/**
 * One reconciliation with its transactions. In progress: every transaction of the account dated on
 * or before the statement end date that no completed reconciliation has cleared, each with
 * `cleared` set when ticked. Completed: the transactions it cleared (the reconciliation report).
 */
export function getReconciliation(db: DatabaseClient, sourceId: string) {
  const rec = getReconciliationRow(db, sourceId);
  const conn = getConnection(db, rec.bankConnectionSourceId);
  const recs = accountReconciliations(db, conn.sourceId);
  const baseCurrency = getBusinessProfile(db).currency;
  const items = itemsOf(db, rec.sourceId);
  const ticked = new Map(items.map((i) => [i.bankTransactionSourceId, i.amountMinor]));
  const candidates = candidateTransactions(db, rec, recs);

  const transactions = candidates.map((tx) => ({
    ...describeTransaction(db, tx, baseCurrency),
    cleared: ticked.has(tx.sourceId),
  }));
  // A completed reconciliation also lists cleared transactions that were since removed from the feed.
  const listed = new Set(candidates.map((t) => t.sourceId));
  const decimals = moneyDecimals(rec.currencyCode);
  for (const item of items) {
    if (listed.has(item.bankTransactionSourceId)) continue;
    transactions.push({
      sourceId: item.bankTransactionSourceId,
      bankConnectionSourceId: conn.sourceId,
      date: "",
      merchant: "(removed from the bank feed)",
      description: "",
      amount: formatMinor(item.amountMinor, decimals),
      currencyCode: rec.currencyCode,
      match: null,
      reconciled: rec.status === "completed",
      cleared: true,
    });
  }
  const amounts =
    rec.status === "completed"
      ? items.map((i) => i.amountMinor)
      : transactions.filter((t) => t.cleared).map((t) => parseMinor(t.amount, decimals));
  const summary = summarize(rec, amounts, isCreditAccount(conn.accountType, conn.rawJson));
  return {
    reconciliation: describeHeader(rec, recs),
    account: describeAccount(db, conn),
    summary: {
      ...summary,
      unmatchedClearedCount: transactions.filter((t) => t.cleared && !t.match).length,
    },
    transactions,
  };
}

/** Bank transactions that belong on a reconciliation's list (see getReconciliation). */
function candidateTransactions(
  db: DatabaseClient,
  rec: ReconciliationRow,
  recs: ReconciliationRow[],
): BankTransactionRow[] {
  const floor = reconciliationFloor(recs);
  const mine = new Set(itemsOf(db, rec.sourceId).map((i) => i.bankTransactionSourceId));
  // Cleared in another reconciliation of the account (completed or not).
  const elsewhere = new Set(
    recs
      .filter((r) => r.sourceId !== rec.sourceId)
      .flatMap((r) => itemsOf(db, r.sourceId).map((i) => i.bankTransactionSourceId)),
  );
  return db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.bankConnectionSourceId, rec.bankConnectionSourceId))
    .all()
    .filter((tx) => {
      if (mine.has(tx.sourceId)) return true;
      const date = (tx.date ?? "").slice(0, 10);
      if (!date || date > rec.statementEndDate) return false;
      if (floor && date < floor) return false;
      if (elsewhere.has(tx.sourceId)) return false;
      // A statement is in one currency: the balance can't add up another one's amounts.
      if (tx.currencyCode && tx.currencyCode.toUpperCase() !== rec.currencyCode.toUpperCase())
        return false;
      // A completed reconciliation lists only what it cleared.
      return rec.status !== "completed";
    })
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.id - b.id);
}

export type StartReconciliationInput = {
  bankConnectionSourceId: string;
  statementEndDate: string;
  endingBalance: string | number;
  /** First reconciliation of the account only. Later ones open with the last ending balance. */
  openingBalance?: string | number | null;
  /** First reconciliation of the account only: transactions before it are not reconciled. */
  statementStartDate?: string | null;
};

/** Starts a reconciliation for a statement period. One in progress per account at a time. */
export function startReconciliation(
  db: DatabaseClient,
  input: StartReconciliationInput,
  actor: ReconciliationActor | null,
) {
  const sourceId = inTransaction(db, () => {
    const conn = getConnection(db, input.bankConnectionSourceId);
    const currency = connectionCurrency(db, conn);
    const decimals = moneyDecimals(currency);
    const recs = accountReconciliations(db, conn.sourceId);
    if (recs.some((r) => r.status === "in_progress"))
      throw fail(
        409,
        "This account already has a reconciliation in progress. Finish or delete it first.",
      );
    const endDate = requireDate(input.statementEndDate, "statementEndDate");
    const endingMinor = parseBalanceMinor(input.endingBalance, decimals, "endingBalance");
    const last = latestCompleted(recs);
    let openingMinor: number;
    let startDate: string | null;
    if (last) {
      if (endDate <= last.statementEndDate)
        throw fail(
          400,
          `The statement must end after the last reconciled statement (${last.statementEndDate})`,
        );
      openingMinor = last.endingBalanceMinor;
      startDate = addDays(last.statementEndDate, 1);
    } else {
      // Not sent: the opening balance set on the Accounting page, from its date (#757).
      const saved = input.openingBalance === undefined ? openingBalanceOf(conn.rawJson) : null;
      openingMinor = saved
        ? parseBalanceMinor(saved.amount, decimals, "openingBalance")
        : input.openingBalance === undefined ||
            input.openingBalance === null ||
            input.openingBalance === ""
          ? 0
          : parseBalanceMinor(input.openingBalance, decimals, "openingBalance");
      startDate = input.statementStartDate
        ? requireDate(input.statementStartDate, "statementStartDate")
        : input.statementStartDate === undefined && saved
          ? saved.date
          : null;
      if (startDate && startDate > endDate)
        throw fail(400, "The statement start date must be on or before its end date");
    }
    const now = new Date().toISOString();
    const id = `rec-${crypto.randomUUID()}`;
    db.insert(bankReconciliations)
      .values({
        sourceId: id,
        bankConnectionSourceId: conn.sourceId,
        statementStartDate: startDate,
        statementEndDate: endDate,
        openingBalanceMinor: openingMinor,
        endingBalanceMinor: endingMinor,
        currencyCode: currency,
        status: "in_progress",
        createdAt: now,
        createdBy: actor?.name ?? null,
        updatedAt: now,
      })
      .run();
    return id;
  });
  return getReconciliation(db, sourceId);
}

function requireDraft(rec: ReconciliationRow) {
  if (rec.status !== "in_progress")
    throw fail(409, "This reconciliation is completed. Undo it to make changes.");
}

export type UpdateReconciliationInput = {
  statementEndDate?: string;
  endingBalance?: string | number;
  openingBalance?: string | number;
  statementStartDate?: string | null;
};

/** Changes a reconciliation in progress. Ticked transactions now after the end date are unticked. */
export function updateReconciliation(
  db: DatabaseClient,
  sourceId: string,
  input: UpdateReconciliationInput,
) {
  inTransaction(db, () => {
    const rec = getReconciliationRow(db, sourceId);
    requireDraft(rec);
    const decimals = moneyDecimals(rec.currencyCode);
    const recs = accountReconciliations(db, rec.bankConnectionSourceId);
    const isFirst = recs[0]?.sourceId === rec.sourceId;
    const patch: Partial<ReconciliationRow> = { updatedAt: new Date().toISOString() };
    if (input.endingBalance !== undefined)
      patch.endingBalanceMinor = parseBalanceMinor(input.endingBalance, decimals, "endingBalance");
    if (input.openingBalance !== undefined || input.statementStartDate !== undefined) {
      if (!isFirst)
        throw fail(
          400,
          "Only the first reconciliation of an account sets its opening balance and start date",
        );
      if (input.openingBalance !== undefined)
        patch.openingBalanceMinor = parseBalanceMinor(
          input.openingBalance,
          decimals,
          "openingBalance",
        );
      if (input.statementStartDate !== undefined)
        patch.statementStartDate = input.statementStartDate
          ? requireDate(input.statementStartDate, "statementStartDate")
          : null;
    }
    if (input.statementEndDate !== undefined) {
      const endDate = requireDate(input.statementEndDate, "statementEndDate");
      const last = latestCompleted(recs, rec.sourceId);
      if (last && endDate <= last.statementEndDate)
        throw fail(
          400,
          `The statement must end after the last reconciled statement (${last.statementEndDate})`,
        );
      patch.statementEndDate = endDate;
    }
    const start =
      patch.statementStartDate !== undefined ? patch.statementStartDate : rec.statementStartDate;
    const end = patch.statementEndDate ?? rec.statementEndDate;
    if (isFirst && start && start > end)
      throw fail(400, "The statement start date must be on or before its end date");
    db.update(bankReconciliations)
      .set(patch)
      .where(eq(bankReconciliations.sourceId, sourceId))
      .run();

    // Untick what no longer belongs in the period.
    for (const item of itemsOf(db, sourceId)) {
      const tx = db
        .select({ date: bankTransactions.date })
        .from(bankTransactions)
        .where(eq(bankTransactions.sourceId, item.bankTransactionSourceId))
        .get();
      const date = (tx?.date ?? "").slice(0, 10);
      if (!tx || date > end || (isFirst && start && date < start)) {
        db.delete(bankReconciliationItems)
          .where(
            and(
              eq(bankReconciliationItems.reconciliationSourceId, sourceId),
              eq(bankReconciliationItems.bankTransactionSourceId, item.bankTransactionSourceId),
            ),
          )
          .run();
      }
    }
  });
  return getReconciliation(db, sourceId);
}

/** Ticks (cleared = true) or unticks transactions in a reconciliation in progress. */
export function setCleared(
  db: DatabaseClient,
  sourceId: string,
  transactionSourceIds: string[],
  cleared: boolean,
) {
  inTransaction(db, () => {
    const rec = getReconciliationRow(db, sourceId);
    requireDraft(rec);
    const recs = accountReconciliations(db, rec.bankConnectionSourceId);
    const allowed = new Set(candidateTransactions(db, rec, recs).map((t) => t.sourceId));
    const decimals = moneyDecimals(rec.currencyCode);
    for (const txId of new Set(transactionSourceIds)) {
      if (!cleared) {
        db.delete(bankReconciliationItems)
          .where(
            and(
              eq(bankReconciliationItems.reconciliationSourceId, sourceId),
              eq(bankReconciliationItems.bankTransactionSourceId, txId),
            ),
          )
          .run();
        continue;
      }
      if (!allowed.has(txId))
        throw fail(400, `Transaction ${txId} isn't in this statement period for this account`);
      const tx = getTransaction(db, txId);
      db.insert(bankReconciliationItems)
        .values({
          reconciliationSourceId: sourceId,
          bankTransactionSourceId: txId,
          amountMinor: parseMinor(tx.amount, decimals),
        })
        .onConflictDoNothing()
        .run();
    }
    db.update(bankReconciliations)
      .set({ updatedAt: new Date().toISOString() })
      .where(eq(bankReconciliations.sourceId, sourceId))
      .run();
  });
  return getReconciliation(db, sourceId);
}

/**
 * Finishes a reconciliation: the difference must be zero and every cleared transaction must be
 * accounted for in the books (matched, or marked as a transfer, owner's equity or loan). The
 * cleared transactions and the records they match are then locked.
 */
export function completeReconciliation(
  db: DatabaseClient,
  sourceId: string,
  actor: ReconciliationActor | null,
) {
  inTransaction(db, () => {
    const rec = getReconciliationRow(db, sourceId);
    requireDraft(rec);
    const decimals = moneyDecimals(rec.currencyCode);
    // Snapshot the amounts the period cleared with.
    for (const item of itemsOf(db, sourceId)) {
      const tx = getTransaction(db, item.bankTransactionSourceId);
      db.update(bankReconciliationItems)
        .set({ amountMinor: parseMinor(tx.amount, decimals) })
        .where(
          and(
            eq(bankReconciliationItems.reconciliationSourceId, sourceId),
            eq(bankReconciliationItems.bankTransactionSourceId, item.bankTransactionSourceId),
          ),
        )
        .run();
    }
    const detail = getReconciliation(db, sourceId);
    if (!detail.summary.balanced)
      throw fail(
        409,
        `The difference must be ${formatMinor(0, decimals)} to finish (it is ${detail.summary.difference})`,
      );
    if (detail.summary.unmatchedClearedCount > 0)
      throw fail(
        409,
        `${detail.summary.unmatchedClearedCount} cleared transaction${detail.summary.unmatchedClearedCount === 1 ? " isn't" : "s aren't"} matched. Match each one to a record, or mark it as a transfer, owner's equity or loan.`,
      );
    const now = new Date().toISOString();
    db.update(bankReconciliations)
      .set({
        status: "completed",
        completedAt: now,
        completedBy: actor?.name ?? null,
        updatedAt: now,
      })
      .where(eq(bankReconciliations.sourceId, sourceId))
      .run();
  });
  return getReconciliation(db, sourceId);
}

/**
 * Undoes a completed reconciliation: it goes back to in progress, with its ticks kept, and its
 * transactions and records are unlocked. Only the account's latest completed reconciliation can be
 * undone, and only when the account has no other reconciliation in progress.
 */
export function undoReconciliation(db: DatabaseClient, sourceId: string) {
  inTransaction(db, () => {
    const rec = getReconciliationRow(db, sourceId);
    if (rec.status !== "completed")
      throw fail(409, "Only a completed reconciliation can be undone");
    const recs = accountReconciliations(db, rec.bankConnectionSourceId);
    if (latestCompleted(recs)?.sourceId !== rec.sourceId)
      throw fail(409, "Undo the account's later reconciliations first");
    if (recs.some((r) => r.status === "in_progress"))
      throw fail(409, "Delete the reconciliation in progress for this account first");
    db.update(bankReconciliations)
      .set({
        status: "in_progress",
        completedAt: null,
        completedBy: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(bankReconciliations.sourceId, sourceId))
      .run();
  });
  return getReconciliation(db, sourceId);
}

/** Deletes a reconciliation in progress (completed ones must be undone first). */
export function deleteReconciliation(db: DatabaseClient, sourceId: string) {
  inTransaction(db, () => {
    const rec = getReconciliationRow(db, sourceId);
    requireDraft(rec);
    db.delete(bankReconciliationItems)
      .where(eq(bankReconciliationItems.reconciliationSourceId, sourceId))
      .run();
    db.delete(bankReconciliations).where(eq(bankReconciliations.sourceId, sourceId)).run();
  });
  return { ok: true as const };
}
