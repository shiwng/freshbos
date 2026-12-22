import { AsyncLocalStorage } from "node:async_hooks";
import { documentStyleForUpdate } from "../../shared/document-style";
import { invalidDateMessage, isRealIsoDate, isRealIsoDay } from "../../shared/iso-date";
import { lineTimeEntryIds } from "../../shared/line-time-entries";
import {
  parseMarkupPercent,
  parseServiceBudgets,
  projectExpenseMarkup,
} from "../../shared/project-settings";
import {
  currencyDecimalsProblem,
  isKnownCurrency,
  unknownCurrencyMessage,
} from "../../shared/currencies";
import { and, asc, desc, eq, getTableName, inArray, isNull, ne, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { transactionsMatchedTo, unmatchFromOthers } from "./bank-match-records";
import {
  assertRecordDeletable,
  assertRecordUpdatable,
  dropOneWayTransfer,
} from "./reconciliation-lock";
import { assertDocumentNumberFree, nextDocumentNumber } from "./document-numbers";
import {
  baselineItemInventory,
  normalizeStockInput,
  normalizeThresholdInput,
  stockFields,
  stockOf,
  syncInvoiceInventory,
} from "./inventory";
import type { DatabaseClient } from "../../db/client";
import { inJsonArray, notInJsonArray } from "../../db/sql-lists";
import type { ClientAccess } from "../../shared/client-access";
import {
  accounts,
  bankConnections,
  bankTransactionMatches,
  bankTransactions,
  billLines,
  billPayments,
  bills,
  billVendors,
  businesses,
  businessResources,
  businessSettings,
  checkoutLinks,
  clientContacts,
  clients,
  creditNoteLines,
  creditNotes,
  estimateLines,
  estimates,
  expenseAttachments,
  expenseCategories,
  expenses,
  expenseTaxes,
  files,
  invoiceLines,
  invoicePaymentOptions,
  invoices,
  items,
  journalEntryAccounts,
  journalEntryDetails,
  journalEntrySubAccounts,
  manualJournalEntries,
  memberships,
  mileageTrips,
  onlinePaymentOrders,
  otherIncomes,
  payments,
  projects,
  projectServices,
  recurringExpenses,
  recurringProfiles,
  recurringRuns,
  autobillRetries,
  retainers,
  sentEmails,
  serviceRates,
  services,
  sourceRecords,
  tasks,
  taxes,
  timeEntries,
  users,
} from "../../db/schema";
import { sendEmail } from "../services/email-service";
import { expenseAmountsIncludeTax, getBusinessProfile, readSettings } from "../settings-store";
import { normalizeDocumentLanguage } from "../../shared/document-i18n";
import {
  applyClientRemindersToOpenInvoices,
  lateFeeFromBody,
  lateSettingsForNewInvoice,
  readRemindersSettings,
  remindersFromBody,
  saveClientLateFee,
} from "../reminders/config";
import { businessToday, loadReportBusinessInfo } from "./business-info";
import { recordRecurringHistory } from "../recurring/mrr-history";
import {
  addMoney,
  fromMinor,
  fromMinor as fromMinorAt,
  toMinor,
  toMinor as toMinorAt,
} from "../../shared/business";
import { otherIncomeTaxes } from "./tax-lines";
import {
  formatCurrencyMinor,
  formatMinor,
  fromThousandths,
  formatUnitCost,
  lineAmountIn,
  lineAmountMinor,
  MAX_MONEY_MINOR,
  MAX_MONEY_TEXT,
  maxMoneyMinor,
  applyCreditAmountProblem,
  applyCreditDefaultThousandths,
  isWholeUnitResidue,
  moneyAmountProblem,
  settleAmountProblem,
  moneyScale,
  normalizeHourlyRate,
  normalizeUnitCost,
  parseMinor,
  parseScaled,
  percentOfMinor,
  roundMinorToCurrency,
  roundMoney,
  storedItemRate,
  storedMoney,
  toThousandths,
  UNIT_COST_DECIMALS,
} from "../../shared/money";
import {
  compoundTaxLookup,
  computeDocumentMath,
  lineCompounding,
} from "../../shared/document-math";
import { normalizeProposalSections } from "../../shared/rich-text";
import type { ProposalSection } from "../../shared/rich-text";
import { isLateFeeLine, normalizeReminders } from "../../shared/late-payments";
import { requestedDepositMinor } from "../../shared/deposit";
import {
  copiedSchedule,
  invoicePaymentSchedule,
  normalizePaymentSchedule,
  schedulePayload,
  validatePaymentSchedule,
} from "../../shared/payment-schedule";
import type { PaymentSchedule } from "../../shared/payment-schedule";
import {
  creditRefunds,
  isMoneyOnAccountCreditType,
  isOverpaymentCreditType,
  isPrepaymentCreditType,
  OVERPAYMENT_CREDIT_TYPE,
  OVERPAYMENT_INVOICE_KEY,
  overpaymentInvoiceSourceId,
} from "../../shared/credits";
import { billLineCategory } from "../../shared/bill-category";
import { isEntryStart, validateResourceBody } from "./validation";
import {
  billPaymentMismatch,
  billPaymentProblem,
  billPaymentsToReview,
  billTaxMinor,
  pickBillTax,
} from "./bill-tax";
import {
  assertBankMatchUnlocked,
  assertDateUnlocked,
  assertTransactionUnlocked,
} from "./lock-date";
import { setExpenseReceipt, syncInlineImageLinks } from "./files";
import { proposalSectionsInput } from "../services/proposal-images";
import { teamNames } from "./team-names";
import { readdressClientDrafts, readdressForClient } from "./document-client";
import {
  flatProjectBilling,
  flatProjectsWithoutTime,
  inTimeInvoiceRange,
  noRateAdvice,
  projectCurrencyResolver,
  projectServiceAmounts,
  timeInvoiceRange,
  timeRateResolver,
  valueUnbilledTime,
} from "./time-rates";
import {
  currentRetainerPeriod,
  detachTimeEntryFromRetainer,
  isRetainerTime,
  entryDate,
  lockedRetainerExcessInvoice,
  retainerPeriodsWithUsage,
  syncTimeEntryRetainer,
} from "./retainer-usage";
import { emptyUnbilledTime, monthlyProfitLoss, summarizeUnbilledTime } from "./reports";
import { expenseCost, loadRecoverableExpenseTaxMinor } from "./income";
import { bankTransactionListRow } from "../services/reconciliation-service";
import type { TransactionMatch } from "../services/reconciliation-service";
import {
  canonicalUncategorized,
  isUncategorizedName,
  UNCATEGORIZED_LABEL,
} from "../../shared/uncategorized";
import { entryHours, isFlatRateProject, normalizeBillingMethod } from "../../shared/time-rates";
import {
  entryLocalStart,
  entryStartMs,
  isInstant,
  startEndToEntry,
  timeInvoiceFormat,
  timerMinuteSeconds,
} from "../../shared/time-entry-times";
import { timeInvoiceLines } from "../../shared/time-invoice-lines";
import { formatBusinessDate } from "../../shared/field-date-format";

/**
 * Sum money values in integer thousandths (no spread, safe for large arrays). Thousandths hold
 * 2-decimal amounts exactly and keep the third decimal of a KWD amount (#460).
 */
const sumMoney = (values: number[]): number =>
  fromMinor(
    values.reduce((acc, v) => acc + toMinor(v, 3), 0),
    3,
  );
import { ensureDefaultChartOfAccounts } from "./chart-of-accounts";
import { normalizeAccountType } from "./ledger";
import { accountUsage, archiveBlocker, deleteBlocker, typeLocked } from "./chart-account-usage";
import {
  accountRoleSummary,
  checkedAccountMapping,
  isActiveTax,
  loadChart,
  resolveRoleAccounts,
  sameNameAccount,
  SUB_ACCOUNT_PREFIX,
  uniqueTaxesByName,
} from "./account-mapping";
import { fiscalPeriod, fiscalStartOf, fiscalYearDates } from "../../shared/fiscal-year";
import { splitExpenseTotal } from "../../shared/expense-tax";
import {
  isReceivableInvoice,
  receivableBalance,
  summarizeReceivables,
} from "../../shared/receivables";
import {
  CLIENT_PAYMENT_TERMS_KEY,
  defaultInvoiceDueDate,
  normalizePaymentTermsDays,
} from "../../shared/invoice-terms";
import { paymentTermsDaysFor, termsDueDate } from "./payment-terms";
import { perDatabase } from "../runtime/per-database";

export type ResourceName =
  | "clients"
  | "clientContacts"
  | "sentEmails"
  | "invoices"
  | "invoiceLines"
  | "paymentOptions"
  | "invoicePaymentOptions"
  | "estimates"
  | "estimateLines"
  | "payments"
  | "onlinePaymentOrders"
  | "checkoutLinks"
  | "otherIncomes"
  | "otherIncome"
  | "expenses"
  | "expenseCategories"
  | "expenseTaxes"
  | "expenseAttachments"
  | "files"
  | "items"
  | "taxes"
  | "projects"
  | "projectServices"
  | "services"
  | "serviceRates"
  | "tasks"
  | "timeEntries"
  | "webhookCallbacks"
  | "bills"
  | "billLines"
  | "billPayments"
  | "billVendors"
  | "creditNotes"
  | "creditNoteLines"
  | "journalEntryAccounts"
  | "journalEntrySubAccounts"
  | "journalEntryDetails"
  | "manualJournalEntries"
  | "recurringProfiles"
  | "invoiceProfiles"
  | "retainers"
  | "bankConnections"
  | "bankTransactions"
  | "users"
  | "memberships"
  | "businessMemberships"
  | "businesses"
  | "businessSettings"
  | "accounts";

export type ListResourcesOptions = {
  includeArchived?: boolean;
  includeDeleted?: boolean;
  visibilityState?: number | string | null;
  status?: string | null;
  clientSourceId?: string | null;
  projectSourceId?: string | null;
  invoiceSourceId?: string | null;
  /**
   * Only the rows about one record (an invoice's or estimate's sent emails and audit entries): the
   * row's entitySourceId, invoiceSourceId, or an invoice / estimate id in its raw JSON.
   */
  entitySourceId?: string | null;
  currencyCode?: string | null;
  /** Only rows whose primary date (date / createDate / startedAt / issueDate) is on or after this YYYY-MM-DD. */
  from?: string | null;
  /** Only rows whose primary date is on or before this YYYY-MM-DD. */
  to?: string | null;
  /** Page size. When omitted every matching row is returned (backwards compatible). */
  limit?: number | null;
  /** Rows to skip before the page starts. */
  offset?: number | null;
  /** Bank transactions: the match as the reader may see it (Client Access hides other clients'). */
  visibleMatch?: (match: TransactionMatch | null) => TransactionMatch | null;
};

type Body = Record<string, unknown>;

/** Disambiguates lookups for resources whose sourceId is scoped to a parent (e.g. clientContacts). */
export type ResourceLookupOptions = {
  /** Explicit client filter (e.g. from query string or an already-resolved row). */
  clientSourceId?: string | null;
  /** Fallback client from a write body, used only when sourceId is ambiguous across clients. */
  bodyClientSourceId?: string | null;
};

/** The signed-in user performing a write, for audit trails. */
export type ResourceActor = { userSourceId: string; name: string };
export type ResourceWriteOptions = {
  actor?: ResourceActor | null;
  /** send_by_email: files to send with the email (the document's attachments). */
  emailAttachments?: Array<{ filename: string; mediaType: string; bytes: Uint8Array }>;
  /**
   * Internal recurring/retainer delivery: allows applying client credit to a freshly created
   * invoice right before it is emailed and marked sent.
   */
  allowDraftInvoice?: boolean;
  /** Optional Client Access filter for actions that scan across clients (e.g. generate_invoice). */
  canSeeClient?: ((clientSourceId: string | null) => boolean) | null;
  /**
   * Whether the caller (owner/admin, or internal seed/import) may authorize client or contact
   * emails as client-portal account holders. Defaults to true for internal callers.
   */
  portalHolderAuthorized?: boolean;
  /**
   * Whether the caller (owner only) may explicitly lift an existing `portalRestricted` flag when
   * `portalRestricted: false` is passed in the update body.
   */
  canLiftPortalRestriction?: boolean;
};

/** Error carrying an HTTP status for the route error handler (e.g. 409 for a refused delete). */
function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

/** Actor and ISO timestamp fields stamped onto every audit-log entry. */
function auditStamp(actor: ResourceActor | null | undefined, nowIso: string) {
  return {
    actorUserId: actor?.userSourceId ?? null,
    actorName: actor?.name ?? null,
    createdAt: nowIso,
  };
}

export const ALL_RESOURCE_NAMES = new Set<string>([
  "clients",
  "clientContacts",
  "sentEmails",
  "invoices",
  "invoiceLines",
  "paymentOptions",
  "invoicePaymentOptions",
  "estimates",
  "estimateLines",
  "payments",
  "onlinePaymentOrders",
  "checkoutLinks",
  "otherIncomes",
  "otherIncome",
  "expenses",
  "expenseCategories",
  "expenseTaxes",
  "expenseAttachments",
  "files",
  "items",
  "taxes",
  "projects",
  "projectServices",
  "services",
  "serviceRates",
  "tasks",
  "timeEntries",
  "webhookCallbacks",
  "bills",
  "billLines",
  "billPayments",
  "billVendors",
  "creditNotes",
  "creditNoteLines",
  "journalEntryAccounts",
  "journalEntrySubAccounts",
  "journalEntryDetails",
  "manualJournalEntries",
  "recurringProfiles",
  "invoiceProfiles",
  "retainers",
  "bankConnections",
  "bankTransactions",
  "users",
  "memberships",
  "businessMemberships",
  "businesses",
  "businessSettings",
  "accounts",
]);

export function isTypedResource(resource: string): resource is ResourceName {
  return ALL_RESOURCE_NAMES.has(resource);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keys that hold credentials. Matched case-insensitively against the end of the key (after dropping `_`/`-`). */
const CREDENTIAL_KEY_RE =
  /(pass|password|passwordhash|hash|salt|secret|apikey|token|accesstoken|accessurl|privatekey|credentials?)$/i;

/**
 * Drops credential-like keys (tokens, access URLs, secrets, password hashes) from a JSON value.
 * Defense in depth for rows whose raw JSON came from an import or a bank provider: live bank
 * credentials live in bank_connection_credentials and are never read here.
 */
export function stripCredentialKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripCredentialKeys(v)) as T;
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (CREDENTIAL_KEY_RE.test(k.replaceAll(/[_-]/g, ""))) continue;
    out[k] = stripCredentialKeys(v);
  }
  return out as T;
}

/** Description and default taxes (tax1, tax2) of a service, kept in its rawJson. */
function serviceExtras(rawJson: unknown): {
  description: string;
  tax1: string | null;
  tax2: string | null;
} {
  const raw = isRecord(rawJson) ? rawJson : {};
  return {
    description: str(raw.description) ?? "",
    tax1: str(raw.tax1),
    tax2: str(raw.tax2),
  };
}

function withSafeRaw<T extends { rawJson?: unknown }>(row: T): T {
  return { ...row, rawJson: stripCredentialKeys(row.rawJson ?? {}) };
}

/**
 * A bank account as every reader gets it. One added by hand before its balance could be left out was
 * saved with 0.00, in the column and in raw_json, whether or not that was entered. Nothing tells that
 * zero from a real one, so it reads as unknown. A feed's zero, or a statement's, is real.
 */
function bankConnectionRow(row: typeof bankConnections.$inferSelect) {
  const safe = withSafeRaw(row);
  if (!isRecord(safe.rawJson) || safe.rawJson.provider === "simplefin") return safe;
  const { balance: addedWith, ...rawJson } = safe.rawJson;
  if (addedWith === undefined || Number(addedWith) !== 0 || Number(row.balance) !== 0) return safe;
  return { ...safe, balance: null, rawJson };
}

/** A client language from a request: a supported document language code, or the cleaned value as sent. */
function clientLanguage(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return normalizeDocumentLanguage(value) ?? value.trim().slice(0, 35);
}

/** An account's or sub-account's archive flag and description, kept in its raw JSON. */
function chartFlags(raw: unknown): { archived: boolean; description: string | null } {
  const r = isRecord(raw) ? raw : {};
  return {
    archived: r.archived === true,
    description: typeof r.description === "string" ? r.description : null,
  };
}

/**
 * The account an expense category or tax is mapped to, from a request body: undefined when the
 * body doesn't set it, null to clear it (use the default), else an account of the given type.
 */
function mappedAccountFromBody(
  db: DatabaseClient,
  body: Record<string, unknown>,
  type: "expense" | "liability",
): string | null | undefined {
  const value = body.accountSourceId !== undefined ? body.accountSourceId : body.account_source_id;
  if (value === undefined) return undefined;
  try {
    return checkedAccountMapping(db, value, type);
  } catch (err) {
    throw httpError(400, (err as Error).message);
  }
}

/** A tax's Recoverable setting from a request body: undefined (unchanged), null (default) or a boolean. */
function recoverableFromBody(body: Record<string, unknown>): boolean | null | undefined {
  const value = body.recoverable;
  if (value === undefined) return undefined;
  if (value === null || value === "" || value === "default") return null;
  if (typeof value === "boolean") return value;
  if (value === "true" || value === 1 || value === "1") return true;
  if (value === "false" || value === 0 || value === "0") return false;
  throw httpError(400, "recoverable must be true, false or null (follow the business setting)");
}

function str(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s.length > 0 ? s : null;
}

/** An id in an update, under either name: undefined when it's left out, null when it's cleared. */
function sentId(body: Record<string, unknown>, key: string, alias: string) {
  const value = body[key] !== undefined ? body[key] : body[alias];
  return value === undefined ? undefined : str(value);
}

function num(value: unknown): number {
  if (isRecord(value) && "amount" in value) {
    const inner = Number(value.amount);
    return Number.isFinite(inner) ? inner : 0;
  }
  const n = typeof value === "string" ? Number(value) : (value as number);
  return Number.isFinite(n) ? n : 0;
}

/**
 * An amount rounded to the cent, or with a currency to the decimals it keeps amounts at (moneyScale:
 * 3 for KWD, BHD, JOD, OMR and TND, #460).
 */
function round2(value: number, currency?: string | null): number {
  if (currency && moneyScale(currency) === 3) return roundMoney(value, currency);
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

type Deposit = { percent: number; amount: number };

/** The deposit saved on a document: the editor's fields, else a FreshBooks import's (deposit_amount may be { amount, code }). */
function savedDeposit(raw: Record<string, unknown>): Deposit {
  return {
    percent: num(raw.depositPercent ?? raw.deposit_percentage ?? raw.deposit_percent),
    amount: num(raw.depositAmount ?? raw.deposit_amount),
  };
}

/** The deposit an invoice or estimate requests, as the editor sends it: a percent of the total (amount worked out
 *  the way the editor shows it) or, without a percent, a fixed amount. Undefined when the body doesn't change it.
 *  The editor shows only a percent, so its 0% clears a percent deposit but leaves a fixed one (from the API or a
 *  FreshBooks import) alone; a body with only depositAmount: 0 clears either. */
function depositFromBody(
  body: Record<string, unknown>,
  total: number,
  prevRaw: Record<string, unknown> = {},
  currency?: string | null,
): Deposit | undefined {
  if (body.depositPercent === undefined && body.depositAmount === undefined) return undefined;
  const percent = Math.min(100, Math.max(0, num(body.depositPercent)));
  // A flat deposit with more decimals than the currency keeps is refused, not rounded (#717).
  if (!(percent > 0)) assertCentsAmount(body.depositAmount, currency);
  // A flat deposit is at most the total (FreshBooks can't ask for more than the invoice either).
  const amount =
    percent > 0
      ? percentAmount(total, percent, currency)
      : Math.min(
          round2(Math.max(0, num(body.depositAmount)), currency),
          Math.max(0, round2(total, currency)),
        );
  if (amount <= 0 && body.depositPercent !== undefined && savedDeposit(prevRaw).percent <= 0)
    return undefined;
  return { percent, amount };
}

/**
 * An update that doesn't mention the deposit keeps a saved percent, against the new total. A saved
 * flat amount changes only when the currency can't hold it (50.55 USD is 51 in JPY).
 */
function depositKept(
  prevRaw: Record<string, unknown>,
  total: number,
  currency?: string | null,
): Deposit | undefined {
  const { percent, amount } = savedDeposit(prevRaw);
  if (percent > 0) return { percent, amount: percentAmount(total, percent, currency) };
  const scale = moneyScale(currency);
  const held = fromMinor(roundMinorToCurrency(parseMinor(amount, scale), currency), scale);
  return held === amount ? undefined : { percent: 0, amount: held };
}

/** `percent` of `total`, rounded as Checkout asks for it. */
function percentAmount(total: number, percent: number, currency?: string | null): number {
  const scale = moneyScale(currency);
  const { amountMinor } = requestedDepositMinor(
    { depositPercent: percent },
    toMinor(total, scale),
    { currencyCode: currency },
  );
  return fromMinor(amountMinor, scale);
}

/** A document's deposit, as fields for a copy of it (duplicate, estimate to invoice). */
function depositCopied(rawJson: unknown): Record<string, unknown> {
  const { percent, amount } = savedDeposit(isRecord(rawJson) ? rawJson : {});
  return percent > 0 ? { depositPercent: percent } : amount > 0 ? { depositAmount: amount } : {};
}

/**
 * A document's discount, as fields for a copy of it (duplicate, estimate to invoice, recurring run): a
 * percentage as its rate, a fixed amount as its total. A fixed discount is stored only as the total,
 * so copying the rate alone would drop it.
 */
export function discountCopied(doc: {
  discountValue?: unknown;
  discountTotal?: unknown;
}): Record<string, unknown> {
  const percent = num(doc.discountValue);
  if (percent > 0) return { discountValue: percent };
  const fixed = Math.abs(num(doc.discountTotal));
  return fixed > 0 ? { discountTotal: fixed } : {};
}

/** A document line, as fields for a copy of it: amounts, taxes and the saved item it sells. */
function lineCopied(
  l: Record<string, unknown>,
  opts: { keepProject?: boolean } = {},
): Record<string, unknown> {
  const raw = isRecord(l.rawJson) ? l.rawJson : {};
  const itemSourceId = str(l.itemSourceId ?? l.itemid ?? raw.itemid);
  const projectSourceId = opts.keepProject
    ? str(l.projectSourceId ?? l.project_id ?? raw.project_id ?? raw.projectSourceId)
    : null;
  return {
    name: l.name,
    description: l.description,
    qty: l.quantity ?? l.qty ?? 1,
    unitCost: l.unitCostAmount ?? l.unitCost ?? 0,
    taxName1: l.taxName1,
    taxRate1: l.taxRate1 ?? raw.taxRate1 ?? raw.taxPercent1 ?? raw.tax_rate_1,
    taxName2: l.taxName2,
    taxRate2: l.taxRate2 ?? raw.taxRate2 ?? raw.taxPercent2 ?? raw.tax_rate_2,
    compoundedTax: l.compoundedTax ?? raw.compoundedTax ?? raw.compounded_tax,
    ...(itemSourceId ? { itemSourceId } : {}),
    ...(projectSourceId ? { projectSourceId, project_id: projectSourceId } : {}),
  };
}

/** A document's lines, as fields for a copy of it. A late fee is left out: it was charged for that
 *  document being paid late, and the copy gets its own if it is paid late. */
function linesCopied(
  lines: unknown,
  opts: { keepProject?: boolean } = {},
): Record<string, unknown>[] {
  return (Array.isArray(lines) ? lines : [])
    .filter((l): l is Record<string, unknown> => isRecord(l) && !isLateFeeLine(l))
    .map((l) => lineCopied(l, opts));
}

/** A document's payment schedule, as fields for a duplicate issued on `toDate` (see copiedSchedule). */
function scheduleCopied(
  rawJson: unknown,
  fromDate: unknown,
  toDate: string,
): Record<string, unknown> {
  const schedule = copiedSchedule(rawJson, typeof fromDate === "string" ? fromDate : null, toDate);
  return schedule ? { paymentSchedule: schedule } : {};
}

/** Raw JSON fields for a deposit, in the editor's names only: a FreshBooks import's are dropped, since the detail
 *  page and PDF fall back to them. */
function depositRaw(d: Deposit | undefined): Record<string, unknown> {
  if (!d) return {};
  const imported = {
    deposit_percent: undefined,
    deposit_percentage: undefined,
    deposit_amount: undefined,
  };
  return d.amount > 0
    ? { ...imported, depositPercent: d.percent, depositAmount: d.amount }
    : { ...imported, depositPercent: undefined, depositAmount: undefined };
}

/** An invoice's own "allow partial payments" (true / false), or null for the Payment Options default. Raw JSON
 *  fields for it when the body sets it, else {} so an update keeps the saved choice. */
function partialPaymentsRaw(body: Record<string, unknown>): Record<string, unknown> {
  if (!("allowPartialPayments" in body)) return {};
  const v = body.allowPartialPayments;
  return { allowPartialPayments: typeof v === "boolean" ? v : undefined };
}

/**
 * A recurring template's own options, kept in its raw JSON when the body sets them (else {} so an
 * update keeps them): `unbilled` (pull the client's unbilled time and/or expenses onto each invoice;
 * null removes it) and `email` (its own To, Cc, subject and message; empty fields use the defaults).
 * See src/server/recurring/recurring.ts.
 */
function templateOptionsRaw(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if ("unbilled" in body) {
    const u = isRecord(body.unbilled) ? body.unbilled : null;
    out.unbilled =
      u && (u.time || u.expenses)
        ? {
            time: Boolean(u.time),
            expenses: Boolean(u.expenses),
            format: u.format === "grouped" || u.format === "simple" ? u.format : "detailed",
          }
        : null;
  }
  if ("email" in body) {
    const e = isRecord(body.email) ? body.email : {};
    const text = (v: unknown, max: number) =>
      typeof v === "string" && v.trim() ? v.trim().slice(0, max) : "";
    const addresses = (v: unknown) => {
      const list = text(v, 2000)
        .split(/[,;]/)
        .map((a) => a.trim())
        .filter(Boolean);
      const bad = list.find((a) => !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(a));
      if (bad) throw httpError(400, `"${bad}" isn't an email address`);
      return list.join(", ");
    };
    const next = {
      to: addresses(e.to),
      cc: addresses(e.cc),
      subject: text(e.subject, 300),
      message: text(e.message, 10000),
    };
    out.email = Object.values(next).some(Boolean) ? next : null;
  }
  return out;
}

/** This invoice's own "accept online payments" (FreshBooks: per-invoice online payment options). Raw JSON fields
 *  for it when the body sets it, else {} so an update keeps the saved choice. */
function onlinePaymentsRaw(body: Record<string, unknown>): Record<string, unknown> {
  if (!("onlinePaymentsEnabled" in body)) return {};
  return { onlinePaymentsEnabled: body.onlinePaymentsEnabled !== false };
}

/**
 * The payment schedule a request sets on an invoice: a schedule, null to remove it, or undefined when the body
 * doesn't mention it. Refused (400) when it doesn't add up to the invoice (`baseMinor`: its total without late
 * fees), has fewer than 2 or more than 12 installments, or its dates don't go forward.
 */
function paymentScheduleFromBody(
  body: Record<string, unknown>,
  baseMinor: number,
  currency?: string | null,
): PaymentSchedule | null | undefined {
  const key = "paymentSchedule" in body ? "paymentSchedule" : "payment_schedule";
  if (!(key in body)) return undefined;
  const value = body[key];
  if (value === null || value === false || value === "") return null;
  const schedule = normalizePaymentSchedule(value);
  if (!schedule) return null;
  const error = validatePaymentSchedule(schedule, baseMinor, currency, !writingStoredAmounts());
  if (error) throw httpError(400, error);
  return schedulePayload(schedule, currency);
}

function depositColumns(
  d: Deposit | undefined,
  currency?: string | null,
): {
  depositPercentage?: string | null;
  depositAmount?: string | null;
} {
  if (!d) return {};
  return {
    depositPercentage: d.amount > 0 && d.percent > 0 ? String(d.percent) : null,
    depositAmount: d.amount > 0 ? fmt2(d.amount, currency) : null,
  };
}

/**
 * Writes made from amounts already stored or worked out (a recurring invoice or expense, a retainer
 * period, a late fee line, a rerounding, an approved receipt draft) aren't refused for having more
 * decimals than a field keeps: they are rounded as before. The refusal is for typed amounts (#717).
 */
const storedAmountsScope = new AsyncLocalStorage<true>();
export function withStoredAmounts<T>(fn: () => T): T {
  // Scoped to this call and what it runs, never to other requests of this isolate (#643): another
  // business's Durable Object, or a request that runs while this one waits, is checked as typed.
  return storedAmountsScope.run(true, fn);
}
/** True inside withStoredAmounts: the write's amounts are stored ones, rounded rather than refused. */
function writingStoredAmounts(): boolean {
  return storedAmountsScope.getStore() === true;
}

/**
 * A typed total or fee (not a unit cost): refused with 400 when it has more than 2 decimals, like
 * payment amounts (src/shared/money.ts moneyAmountProblem), so what is stored is what was typed.
 * Money objects ({ amount, code }) are checked by their amount; empty values are left to callers.
 */
function assertCentsAmount(value: unknown, currency?: string | null): void {
  if (writingStoredAmounts()) return;
  const v = isRecord(value) ? value.amount : value;
  if (v === undefined || v === null || v === "") return;
  if (typeof v !== "string" && typeof v !== "number") return;
  const code = currency ?? (isRecord(value) ? str(value.code) : null);
  const problem = moneyAmountProblem(v, code);
  if (problem) throw httpError(400, problem);
}

/** fmt2 for an amount or rate from a request: more decimals than the currency keeps is a 400 (#717). */
function checkedFmt2(value: unknown, currency?: string | null): string {
  assertCentsAmount(value, currency);
  return fmt2(value, currency);
}

/**
 * A unit cost or rate from a request (a line's rate, an item's rate): refused with 400 when it has
 * more than UNIT_COST_DECIMALS decimals, so what is stored is what was typed (#717). Text that isn't
 * a number is left to the caller's own check.
 */
function assertUnitCost(value: unknown, label = "Rate"): void {
  if (writingStoredAmounts()) return;
  const v = isRecord(value) ? value.amount : value;
  if (v === undefined || v === null || v === "") return;
  if (typeof v !== "string" && typeof v !== "number") return;
  const scaled = parseScaled(v, 6);
  if (scaled === null) return;
  if (scaled % 10n ** BigInt(6 - UNIT_COST_DECIMALS) !== 0n)
    throw httpError(
      400,
      `${label}: enter the rate with no more than ${UNIT_COST_DECIMALS} decimal places`,
    );
}

/** An amount as stored text: 2 decimals, or with a currency its own (moneyScale: "10.005" KWD). */
function fmt2(value: unknown, currency?: string | null): string {
  if (currency && moneyScale(currency) === 3)
    return storedMoney(round2(num(value), currency), currency);
  return round2(num(value)).toFixed(2);
}

/**
 * An item's rate as stored text: the line's precision (up to 4 decimals, like formatUnitCost), never
 * fewer than the currency keeps ("25.50", KWD "1.500"), so an item saved from a line at 0.0055 or
 * 1234.565 fills that exact rate on the next document (#688).
 */
function itemRate(value: unknown, currency?: string | null): string {
  assertUnitCost(value);
  const raw = isRecord(value) ? value.amount : value;
  return storedItemRate(typeof raw === "number" || typeof raw === "string" ? raw : 0, currency);
}

/**
 * A client's own payment terms from a write (#735): `paymentTermsDays` 0–365, or null / "" to use
 * the business's (Settings → Invoices). Nothing when the write doesn't send it.
 */
function clientTermsRaw(body: Record<string, unknown>): Record<string, number | null> {
  const key = "paymentTermsDays" in body ? "paymentTermsDays" : "payment_terms_days";
  if (!(key in body)) return {};
  const value = body[key];
  if (value === null || (typeof value === "string" && !value.trim()))
    return { [CLIENT_PAYMENT_TERMS_KEY]: null };
  const days = normalizePaymentTermsDays(value);
  if (days === null)
    throw httpError(
      400,
      "Payment terms must be a whole number of days from 0 (due on receipt) to 365",
    );
  return { [CLIENT_PAYMENT_TERMS_KEY]: days };
}

/**
 * The currency a project's rates and fixed price are kept in: its client's, else the business's
 * base currency, so a KWD client's project keeps 3 decimals (#491).
 */
function projectCurrency(db: DatabaseClient, clientSourceId: string | null | undefined): string {
  const client = clientSourceId
    ? db
        .select({ currencyCode: clients.currencyCode })
        .from(clients)
        .where(eq(clients.sourceId, clientSourceId))
        .get()
    : undefined;
  return client?.currencyCode || loadReportBusinessInfo(db).baseCurrency;
}

/** A project's visibility: 1 deleted, 2 archived (inactive), 0 active. */
function projectVisibility(p: { active: boolean | null; rawJson: unknown }): number {
  const raw = isRecord(p.rawJson) ? p.rawJson : {};
  if (Number(raw.vis_state) === 1) return 1;
  return p.active === false ? 2 : 0;
}

/**
 * New time and timers go only on active projects: an archived project is one "you/your team no longer
 * needs to track time to" (FreshBooks), and a deleted one is gone (#343). Restore it first.
 */
function assertProjectTakesTime(db: DatabaseClient, projectSourceId: string | null): void {
  if (!projectSourceId) return;
  const p = db
    .select({ active: projects.active, rawJson: projects.rawJson })
    .from(projects)
    .where(eq(projects.sourceId, projectSourceId))
    .get();
  if (!p) throw httpError(400, "Project not found");
  const vis = projectVisibility(p);
  if (vis === 1) throw httpError(400, "This project is deleted. Restore it to track time to it.");
  if (vis === 2) throw httpError(400, "This project is archived. Restore it to track time to it.");
}

/** "fixed_price" / "hourly_rate" from the project type (or an older billing-method value), else null. */
function normalizeProjectType(value: string | null): string | null {
  const v = (value ?? "").toLowerCase();
  if (v === "fixed_price" || v === "flat_rate" || v === "flat") return "fixed_price";
  if (v === "hourly_rate" || v === "hourly" || v === "time_and_materials") return "hourly_rate";
  return null;
}

/**
 * A project's hours budget in seconds (how FreshBooks stores it), from `budget` (seconds) or
 * `budgetHours` / `budget_hours` (hours, what the forms send). Undefined when not sent, null to clear.
 */
function projectBudgetSeconds(body: Body): number | null {
  const hours = body.budgetHours ?? body.budget_hours;
  if (hours !== undefined)
    return str(hours) === null ? null : Math.max(0, Math.round(num(hours) * 3600)) || null;
  if (body.budget !== undefined)
    return str(body.budget) === null ? null : Math.max(0, Math.round(num(body.budget))) || null;
  return null;
}

/**
 * The sales taxes on an other-income entry, from a request body: a list of `{ name, percent,
 * amount }` (FreshBooks' shape). The amount is the tax included in the entry's amount. Entries
 * with no tax amount are dropped unless named (a 0% tax); anything else that isn't a list is refused.
 */
function otherIncomeTaxesFromBody(
  value: unknown,
  currency?: string | null,
): Array<{ name: string; percent: string | null; amount: string }> {
  if (value === undefined || value === null || value === "") return [];
  if (!Array.isArray(value)) throw httpError(400, "taxes must be a list of { name, amount }");
  const out: Array<{ name: string; percent: string | null; amount: string }> = [];
  for (const t of value) {
    if (!isRecord(t)) throw httpError(400, "taxes must be a list of { name, amount }");
    const rawAmount = t.amount ?? t.taxAmount;
    if (str(rawAmount) === null) continue;
    const amount = Number(isRecord(rawAmount) ? rawAmount.amount : rawAmount);
    if (!Number.isFinite(amount) || amount < 0)
      throw httpError(400, "A tax amount must be zero or more");
    assertCentsAmount(rawAmount, currency);
    // A named tax at 0% is kept (zero-rated sales count in the Sales Tax Summary, #970).
    if (minorOf(amount, currency) === 0 && str(t.name ?? t.taxName) === null) continue;
    const rate = str(t.percent ?? t.rate ?? t.taxPercent);
    if (rate !== null && !(Number.isFinite(Number(rate)) && Number(rate) >= 0))
      throw httpError(400, "A tax rate must be a number of percent, zero or more");
    out.push({
      name: str(t.name ?? t.taxName) ?? "Tax",
      percent: rate,
      amount: formatCurrencyMinor(minorOf(amount, currency), currency),
    });
  }
  return out;
}

/**
 * The client an other-income entry is assigned to (FreshBooks' "Assign to Client"), from a request
 * body: undefined when not sent, null to clear it. Refuses a client that doesn't exist or is deleted.
 */
function otherIncomeClientFromBody(db: DatabaseClient, body: Body): string | null | undefined {
  const key = ["clientSourceId", "clientid", "client_id"].find((k) => body[k] !== undefined);
  if (!key) return undefined;
  const value = body[key];
  const id = str(value);
  if (id === null || id === "0") return null;
  const client = db
    .select({ vis: clients.visibilityState })
    .from(clients)
    .where(eq(clients.sourceId, id))
    .get();
  if (!client || client.vis === 1) throw httpError(400, "That client doesn't exist");
  return id;
}

/**
 * Refuses a tax name another active tax already has, without regard to case or spaces (#970):
 * reports, tax payments and account mapping find a tax by its name, so two active taxes with one
 * name would be mixed up. Soft-archived/deleted taxes free their name for reuse (#998).
 */
function assertUniqueTaxName(db: DatabaseClient, name: string | null, exceptSourceId?: string) {
  const key = (name ?? "").trim().toLowerCase();
  if (!key) return;
  const clash = db
    .select({ sourceId: taxes.sourceId, name: taxes.name, visibilityState: taxes.visibilityState })
    .from(taxes)
    .all()
    .find(
      (t) =>
        isActiveTax(t) &&
        t.sourceId !== exceptSourceId &&
        (t.name ?? "").trim().toLowerCase() === key,
    );
  if (clash) throw httpError(400, `A tax named "${clash.name?.trim()}" already exists`);
}

/**
 * Finds or creates a liability sub-account named after a new tax under Sales Taxes Payable (#998),
 * returning its `sub:<id>` mapping key (or null when the chart has no active Sales Tax parent).
 */
function ensureTaxSubAccount(
  db: DatabaseClient,
  name: string,
  currencyCode: string,
): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  ensureDefaultChartOfAccounts(db, currencyCode);
  const chart = loadChart(db);
  const parentId = resolveRoleAccounts(chart).salesTax.accountSourceId;
  if (!parentId) return null;
  const parent = chart.find((a) => a.sourceId === parentId && !a.archived);
  if (!parent) return null;
  const key = trimmed.toLowerCase();
  const existingSub = chart.find(
    (a) =>
      a.parentSourceId === parent.sourceId && !a.archived && a.name.trim().toLowerCase() === key,
  );
  if (existingSub) return existingSub.sourceId;
  const created = createTypedResource(db, "journalEntrySubAccounts", {
    parentAccountSourceId: parent.sourceId,
    name: trimmed,
    currencyCode,
  }) as { sourceId?: string } | undefined;
  return created?.sourceId ? `${SUB_ACCOUNT_PREFIX}${created.sourceId}` : null;
}

/** Refuses sales tax larger than the amount it is part of (which would book negative income). */
function assertOtherIncomeTaxFits(amount: unknown, taxesJson: unknown, currency?: string | null) {
  const taxMinor = otherIncomeTaxes(taxesJson, currency).reduce((n, t) => n + t.amountMinor, 0);
  if (taxMinor > 0 && taxMinor > minorOf(amount, currency))
    throw httpError(400, "The tax can't be more than the amount, which includes it.");
}

/**
 * The date of an other-income entry from a request body: a real YYYY-MM-DD day. An empty value is
 * refused rather than read as today, on create as on update.
 */
function otherIncomeDateFromBody(value: unknown): string {
  const v = str(value);
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v.slice(0, 10)))
    throw httpError(400, "Enter the date as YYYY-MM-DD");
  if (!isRealIsoDay(v)) throw httpError(400, invalidDateMessage(v));
  return v.slice(0, 10);
}

/** A currency code from a request body: a known ISO 4217 code, upper-cased. */
function otherIncomeCurrencyFromBody(value: unknown): string {
  const code = str(value)?.toUpperCase() ?? "";
  if (!/^[A-Z]{3}$/.test(code))
    throw httpError(400, "Enter the currency as a three-letter code, such as USD");
  if (!isKnownCurrency(code)) throw httpError(400, unknownCurrencyMessage(code));
  return code;
}

/**
 * Other income is money received: more than zero, at most two decimals, and whole units in a
 * currency without decimals (JPY). The form checks the same; this covers the API and MCP.
 */
function assertOtherIncomeAmount(amount: unknown, currency: string) {
  const v = isRecord(amount) ? amount.amount : amount;
  if (v === undefined || v === null || v === "") throw httpError(400, "Enter the amount");
  if (typeof v !== "string" && typeof v !== "number")
    throw httpError(400, "Enter the amount as a number, like 125.50");
  const problem = moneyAmountProblem(v, currency) ?? currencyDecimalsProblem(v, currency);
  if (problem) throw httpError(400, problem);
  // In thousandths: KWD 0.004 is an amount (#460).
  if (toMinor(num(v), 3) <= 0) throw httpError(400, "Enter an amount greater than zero");
}

/**
 * Other income a payment books by itself: a tip, or the Card Rounding fils above a balance (#523).
 * Money that already arrived, in minor units at the currency's scale, so none of the user-input
 * checks apply (assertOtherIncomeAmount refuses KWD 0.004, which is 0 at two decimals, and a JPY
 * fraction): the webhook recording the charge must never fail because of the amount. Returns the
 * income record.
 */
export function recordSystemOtherIncome(
  db: DatabaseClient,
  input: {
    categoryName: string;
    paymentType: string;
    sourceName: string;
    date: string;
    amountMinor: number;
    currency: string;
    note: string;
    /**
     * The client of the invoice it came from: the record names them and their invoice, so Client
     * Access must see it as theirs.
     */
    clientSourceId?: string | null;
    /** Kept on the record's raw JSON: what it was booked for (a Card Rounding's payment). */
    extra?: Record<string, unknown>;
  },
): Record<string, unknown> {
  const currency = input.currency.toUpperCase();
  const clientSourceId = input.clientSourceId?.trim() || null;
  const sourceId = nextNumericSourceId(db, otherIncomes);
  const amountVal = formatCurrencyMinor(Math.max(0, Math.trunc(input.amountMinor)), currency);
  const nowFb = fbTimestamp();
  const rawJson = {
    id: Number(sourceId) || sourceId,
    incomeid: Number(sourceId) || sourceId,
    category_name: input.categoryName,
    payment_type: input.paymentType,
    source: input.sourceName,
    date: input.date,
    amount: { amount: amountVal, code: currency },
    note: input.note,
    taxes: [],
    clientid: clientSourceId === null ? null : Number(clientSourceId) || clientSourceId,
    vis_state: 0,
    updated: nowFb,
    ...input.extra,
  };
  db.insert(otherIncomes)
    .values({
      sourceId,
      clientSourceId,
      categoryName: input.categoryName,
      paymentType: input.paymentType,
      sourceName: input.sourceName,
      date: input.date,
      amount: amountVal,
      currencyCode: currency,
      note: input.note,
      taxesJson: [],
      visibilityState: 0,
      updatedAt: nowFb,
      rawJson,
    })
    .run();
  return getResource(db, "otherIncomes", sourceId) as Record<string, unknown>;
}

function moneyObj(amount: unknown, code: string) {
  return { amount: fmt2(amount, code), code };
}

/** An amount in minor units of its currency (moneyScale): cents, or fils for KWD (#481). */
function minorOf(value: unknown, currency?: string | null): number {
  return toMinorAt(num(value), moneyScale(currency));
}

/** Minor units of a currency (minorOf) back as an amount. */
function majorOf(minor: number, currency?: string | null): number {
  return fromMinorAt(minor, moneyScale(currency));
}

/** The client a project belongs to (null for internal projects or none). */
function projectClientOf(db: DatabaseClient, projectSourceId: string | null): string | null {
  if (!projectSourceId) return null;
  const row = db
    .select({ clientSourceId: projects.clientSourceId })
    .from(projects)
    .where(eq(projects.sourceId, projectSourceId))
    .get();
  return row?.clientSourceId ?? null;
}

/**
 * Refuses (400) an expense for one client on another client's project (#660): the project's
 * invoices couldn't bill it, and a move of the project would take it from its client. Time on a
 * project is always for the project's client too. An internal project (no client) takes any.
 */
function assertExpenseProjectClient(
  db: DatabaseClient,
  projectSourceId: string | null,
  clientSourceId: string | null,
): void {
  if (!projectSourceId || !clientSourceId) return;
  const projectClient = projectClientOf(db, projectSourceId);
  if (projectClient && projectClient !== clientSourceId)
    throw httpError(
      400,
      "That project belongs to another client. Choose the project's client, or one of this client's projects.",
    );
}

/**
 * Refuses (400) linking an invoice to another client's project: an invoice only goes on its own
 * client's projects (FreshBooks lists only those in Assign to Project).
 */
function assertInvoiceProject(
  db: DatabaseClient,
  projectSourceId: string | null,
  clientSourceId: string | null,
): void {
  if (!projectSourceId) return;
  const row = db
    .select({ clientSourceId: projects.clientSourceId })
    .from(projects)
    .where(eq(projects.sourceId, projectSourceId))
    .get();
  if (row?.clientSourceId && row.clientSourceId !== clientSourceId) {
    throw httpError(
      400,
      "That project belongs to another client. Choose one of this invoice's client's projects.",
    );
  }
}

/** Raw JSON stored on a credit note line: keeps `project_id` like invoice lines for Profitability (#1006). */
function creditNoteLineRaw(l: NormalizedLineItem): Record<string, unknown> {
  return {
    ...l,
    ...(l.projectSourceId ? { project_id: l.projectSourceId } : {}),
  };
}

/**
 * Refuses (400) assigning a credit note line to a missing/deleted project, another client's
 * project, or a project whose billing currency differs from the credit note's currency (#1006).
 * Projects already on the credit note's lines stay valid during edits.
 */
function assertCreditNoteLineProjects(
  db: DatabaseClient,
  lines: ReadonlyArray<{ projectSourceId: string | null }>,
  clientSourceId: string | null,
  currency: string,
  existingProjectIds?: ReadonlySet<string>,
): void {
  const wanted = new Set<string>();
  for (const l of lines) {
    if (!l.projectSourceId) continue;
    if (existingProjectIds?.has(l.projectSourceId)) continue;
    wanted.add(l.projectSourceId);
  }
  if (wanted.size === 0) return;
  const currencyOf = projectCurrencyResolver(db);
  const targetCurrency = currency.toUpperCase();
  for (const pid of wanted) {
    const row = db
      .select({
        sourceId: projects.sourceId,
        clientSourceId: projects.clientSourceId,
        active: projects.active,
        internal: projects.internal,
        rawJson: projects.rawJson,
      })
      .from(projects)
      .where(eq(projects.sourceId, pid))
      .get();
    if (!row || projectVisibility(row) === 1) {
      throw httpError(400, "Project not found. Choose one of this client's projects.");
    }
    if (row.internal || !clientSourceId || row.clientSourceId !== clientSourceId) {
      throw httpError(
        400,
        "That project belongs to another client. Choose one of this credit note's client's projects.",
      );
    }
    const projCurrency = currencyOf(row).toUpperCase();
    if (projCurrency !== targetCurrency) {
      throw httpError(
        400,
        `That project bills in ${projCurrency}, not ${targetCurrency}. Choose a project in ${targetCurrency}.`,
      );
    }
  }
}

function isValidProjectForCreditNote(
  db: DatabaseClient,
  projectSourceId: string | null,
  clientSourceId: string | null,
  currency: string,
): boolean {
  if (!projectSourceId || !clientSourceId) return false;
  const row = db
    .select({
      clientSourceId: projects.clientSourceId,
      active: projects.active,
      internal: projects.internal,
      rawJson: projects.rawJson,
    })
    .from(projects)
    .where(eq(projects.sourceId, projectSourceId))
    .get();
  if (!row || row.internal || projectVisibility(row) === 1) return false;
  if (row.clientSourceId !== clientSourceId) return false;
  return projectCurrencyResolver(db)(row).toUpperCase() === currency.toUpperCase();
}

function fbTimestamp(date = new Date()): string {
  return date.toISOString().replace("T", " ").slice(0, 19);
}

/**
 * A recurring template read from the API has its lines as `linesJson`: sent back that way, they are
 * its lines, as `lines` are (#834). Before, they were ignored and an active 0.00 template saved.
 */
function linesJsonAlias(resource: ResourceName, body: Body): Body {
  if (
    (resource !== "recurringProfiles" && resource !== "invoiceProfiles") ||
    body.lines !== undefined
  )
    return body;
  const sent = body.linesJson ?? body.lines_json;
  if (sent === undefined || sent === null) return body;
  let lines: unknown = sent;
  if (typeof sent === "string") {
    try {
      lines = JSON.parse(sent);
    } catch {
      lines = null;
    }
  }
  if (!Array.isArray(lines)) throw new Error("linesJson must be a list of lines");
  return { ...body, lines };
}

const WRAPPER_KEYS = [
  "client",
  "invoice",
  "estimate",
  "payment",
  "expense",
  "category",
  "item",
  "tax",
  "project",
  "service",
  "service_rate",
  "task",
  "time_entry",
  "bill",
  "billPayment",
  "bill_payment",
  "bill_vendor",
  "vendor",
  "credit_note",
  "creditNote",
  "otherIncome",
  "other_income",
  "profile",
  "retainer",
  "journal_entry_account",
  "journal_entry_detail",
  "manual_journal_entry",
] as const;

export const VISIBILITY_STATE_KEYS = ["visibilityState", "visibility_state", "vis_state"] as const;
export type CanonicalVisibilityState = 0 | 1 | 2;

const VISIBILITY_STATE_ERROR = "visibilityState must be 0, 1, or 2";

/**
 * Parses a visibility state from an update body: only canonical 0, 1, or 2 (or exact strings
 * "0", "1", "2") are accepted. Booleans, padded or leading-zero strings, floats and out-of-range
 * values are rejected with 400.
 */
export function parseVisibilityState(value: unknown): CanonicalVisibilityState {
  if (value === 0 || value === "0") return 0;
  if (value === 1 || value === "1") return 1;
  if (value === 2 || value === "2") return 2;
  throw httpError(400, VISIBILITY_STATE_ERROR);
}

/**
 * Validates and normalizes `visibilityState`, `visibility_state`, and `vis_state` across a request
 * body (and any nested resource wrapper object that `unwrapBody` flattens). Rejects non-canonical
 * values or conflicting alias fields with 400, and canonicalizes to a single numeric
 * `visibilityState` field when present.
 */
export function normalizeVisibilityFields(rawBody: Body): {
  body: Body;
  visibilityState: CanonicalVisibilityState | undefined;
} {
  let found: CanonicalVisibilityState | undefined;
  let sawAny = false;
  const readFrom = (obj: Body): boolean => {
    let localFound = false;
    for (const key of VISIBILITY_STATE_KEYS) {
      if (obj[key] === undefined) continue;
      localFound = true;
      sawAny = true;
      const parsed = parseVisibilityState(obj[key]);
      if (found !== undefined && found !== parsed) {
        throw httpError(400, "visibilityState, visibility_state, and vis_state must match");
      }
      found = parsed;
    }
    return localFound;
  };

  readFrom(rawBody);
  const touchedWrappers: string[] = [];
  for (const key of WRAPPER_KEYS) {
    if (isRecord(rawBody[key]) && readFrom(rawBody[key] as Body)) {
      touchedWrappers.push(key);
    }
  }

  if (!sawAny || found === undefined) {
    return { body: rawBody, visibilityState: undefined };
  }

  const next: Body = { ...rawBody };
  delete next.visibility_state;
  delete next.vis_state;
  next.visibilityState = found;
  for (const key of touchedWrappers) {
    const inner: Body = { ...(rawBody[key] as Body) };
    delete inner.visibility_state;
    delete inner.vis_state;
    inner.visibilityState = found;
    next[key] = inner;
  }
  return { body: next, visibilityState: found };
}

/** Legitimate inner object fields on a resource that share a name with WRAPPER_KEYS. */
const INNER_OBJECT_FIELDS: Partial<Record<string, ReadonlySet<string>>> = {
  bills: new Set(["tax"]),
};

/**
 * A body sent as `{ invoice: {...} }`, flat. The access checks and the write both use this, and no
 * wrapper is left in the result, so a second call changes nothing: what was checked is what's saved.
 */
export function unwrapBody(body: Body, resource?: string): Body {
  const keep = resource ? INNER_OBJECT_FIELDS[resource] : undefined;
  const keys = keep ? WRAPPER_KEYS.filter((k) => !keep.has(k)) : WRAPPER_KEYS;
  const wrapper = keys.find((key) => isRecord(body[key]));
  if (!wrapper) return body;
  const flat: Body = { ...body, ...(body[wrapper] as Body) };
  const innerKeep = keep ?? (wrapper === "bill" ? INNER_OBJECT_FIELDS.bills : undefined);
  for (const key of keys) {
    if (!innerKeep?.has(key) && isRecord(flat[key])) delete flat[key];
  }
  return flat;
}

function matchesVisibility(
  visState: number | null | undefined,
  opts?: ListResourcesOptions,
  activeFlag?: boolean | null,
): boolean {
  const effectiveVis =
    visState !== undefined && visState !== null ? Number(visState) : activeFlag === false ? 2 : 0;

  if (
    opts?.visibilityState !== undefined &&
    opts?.visibilityState !== null &&
    opts?.visibilityState !== ""
  ) {
    const v = String(opts.visibilityState).toLowerCase();
    if (v === "all") return true;
    if (v === "archived" || v === "2") return effectiveVis === 2;
    if (v === "deleted" || v === "1") return effectiveVis === 1;
    if (v === "active" || v === "0") return effectiveVis === 0;
  }

  if (opts?.includeDeleted && opts?.includeArchived) return true;
  if (opts?.includeArchived) return effectiveVis !== 1;
  if (opts?.includeDeleted) return effectiveVis !== 2;
  return effectiveVis !== 1 && effectiveVis !== 2;
}

/** Keys that name the record a sent email or audit entry is about. */
const ENTITY_KEYS = [
  "entitySourceId",
  "invoiceSourceId",
  "invoiceId",
  "invoiceid",
  "estimateSourceId",
  "estimateId",
  "estimateid",
];

/** Whether a sent email or audit entry is about the record `id` (ListResourcesOptions.entitySourceId). */
function isAboutEntity(row: Record<string, unknown>, id: string): boolean {
  const raw = isRecord(row.rawJson) ? row.rawJson : {};
  return ENTITY_KEYS.some((k) => String(row[k] ?? raw[k] ?? "") === id);
}

/**
 * A row of client `id`: its client column, or (when that is empty) the `client_id` an older
 * FreshBooks import left only in the row's raw data (time entries, projects).
 */
function clientOrRawSql(column: SQLWrapper, raw: SQLWrapper, id: string): SQL {
  return sql`(${column} = ${id} or (coalesce(${column}, '') = '' and cast(case when json_valid(${raw}) then json_extract(${raw}, '$.client_id') end as text) = ${id}))`;
}

/** The client of a row whose client column is empty: the `client_id` in its raw data (see clientOrRawSql). */
function rawClientId(raw: unknown): string | null {
  const id = isRecord(raw) ? raw.client_id : undefined;
  if (id === undefined || id === null || id === "" || id === 0 || id === "0") return null;
  return String(id);
}

/** A project's logged time (#492: the Projects page no longer reads every time entry). */
export type ProjectTimeTotals = {
  loggedSeconds: number;
  billedSeconds: number;
  /** Billable time not billed yet. */
  unbilledLoggedSeconds: number;
  entryCount: number;
};

/**
 * Each project's logged, billed and billable-unbilled seconds and entry count, in one grouped
 * query (a time entry's columns, else its raw data, like the Projects page counted them).
 */
export function projectTimeTotals(
  db: DatabaseClient,
  projectSourceId?: string,
): Map<string, ProjectTimeTotals> {
  const raw = (path: string) =>
    sql`case when json_valid(${timeEntries.rawJson}) then json_extract(${timeEntries.rawJson}, ${path}) end`;
  const project = sql<string>`coalesce(nullif(${timeEntries.projectSourceId}, ''), cast(${raw("$.project_id")} as text))`;
  const seconds = sql`coalesce(${timeEntries.duration}, ${raw("$.duration")}, 0)`;
  const billed = sql`coalesce(${timeEntries.billed}, ${raw("$.billed")}, 0)`;
  const billable = sql`coalesce(${timeEntries.billable}, ${raw("$.billable")}, 1)`;
  const notActiveTimer = sql`not (coalesce(${timeEntries.isLogged}, 1) = 0 and coalesce(${timeEntries.activeTimer}, 0) <> 0)`;
  const rows = db
    .select({
      project,
      logged: sql<number>`sum(${seconds})`,
      billed: sql<number>`sum(case when ${billed} then ${seconds} else 0 end)`,
      unbilled: sql<number>`sum(case when not ${billed} and ${billable} then ${seconds} else 0 end)`,
      entries: sql<number>`count(*)`,
    })
    .from(timeEntries)
    .where(
      projectSourceId
        ? sql`${project} = ${projectSourceId} and ${notActiveTimer}`
        : sql`${project} is not null and ${project} != '' and ${notActiveTimer}`,
    )
    .groupBy(project)
    .all();
  return new Map(
    rows.map((r) => [
      String(r.project),
      {
        loggedSeconds: Number(r.logged) || 0,
        billedSeconds: Number(r.billed) || 0,
        unbilledLoggedSeconds: Number(r.unbilled) || 0,
        entryCount: Number(r.entries) || 0,
      },
    ]),
  );
}

const NO_PROJECT_TIME: ProjectTimeTotals = {
  loggedSeconds: 0,
  billedSeconds: 0,
  unbilledLoggedSeconds: 0,
  entryCount: 0,
};

/** A project's invoices: billed from its time entries, or naming it in their raw data. */
function projectInvoicesSql(projectSourceId: string): SQL {
  return sql`(${invoices.sourceId} in (select ${timeEntries.invoiceSourceId} from ${timeEntries} where ${timeEntries.projectSourceId} = ${projectSourceId} and ${timeEntries.invoiceSourceId} is not null) or cast(case when json_valid(${invoices.rawJson}) then json_extract(${invoices.rawJson}, '$.project_id') end as text) = ${projectSourceId})`;
}

/** Rows to read for a client's or one record's list: the SQL side of applyCommonFilters' filters. */
function ownerSql(
  opts: ListResourcesOptions | undefined,
  columns: {
    client?: SQLWrapper;
    invoice?: SQLWrapper;
    entity?: SQLWrapper;
    project?: SQLWrapper;
    raw?: SQLWrapper;
  },
): SQL | undefined {
  const parts: SQL[] = [];
  if (opts?.projectSourceId && columns.project)
    parts.push(sql`${columns.project} = ${String(opts.projectSourceId)}`);
  if (opts?.clientSourceId && columns.client)
    parts.push(
      columns.raw
        ? clientOrRawSql(columns.client, columns.raw, String(opts.clientSourceId))
        : sql`${columns.client} = ${String(opts.clientSourceId)}`,
    );
  if (opts?.invoiceSourceId && columns.invoice)
    parts.push(sql`${columns.invoice} = ${String(opts.invoiceSourceId)}`);
  if (opts?.entitySourceId && columns.entity)
    parts.push(sql`${columns.entity} = ${String(opts.entitySourceId)}`);
  return parts.length ? and(...parts) : undefined;
}

const DOCUMENT_NUMBER_KEYS = new Set([
  "invoiceNumber",
  "estimateNumber",
  "creditNumber",
  "billNumber",
  "profileNumber",
  "sourceNumber",
  "poNumber",
  "accountNumber",
  "subAccountNumber",
]);

const PRIMARY_NAME_KEYS = [
  "organization",
  "firstName",
  "lastName",
  "email",
  "name",
  "title",
  "vendor",
  "sourceName",
  "accountName",
];

const SEARCHABLE_KEYS = [
  "sourceId",
  "organization",
  "firstName",
  "lastName",
  "email",
  "phone",
  "busPhone",
  "mobPhone",
  "invoiceNumber",
  "estimateNumber",
  "creditNumber",
  "billNumber",
  "profileNumber",
  "sourceNumber",
  "description",
  "notes",
  "note",
  "terms",
  "poNumber",
  "vendor",
  "name",
  "accountName",
  "accountNumber",
  "subAccountName",
  "subAccountNumber",
  "title",
  "category",
  "categoryName",
  "sourceName",
  "sku",
  "type",
  "status",
  "displayStatus",
  "v3Status",
  "uiStatus",
  "paymentStatus",
  "amount",
  "currencyCode",
  "institutionName",
  "merchant",
  "originalFilename",
  "toEmail",
  "subject",
];

/** When a search starts with `#` (e.g. `#0000008`), return the trimmed text after `#` for document numbers (#1093). */
export function stripLeadingHash(query: string): string {
  const q = query.trim().toLowerCase();
  if (!q.startsWith("#")) return "";
  return q.slice(1).trim();
}

export function matchesQuery(row: Record<string, unknown>, query?: string): boolean {
  if (!query || !query.trim()) return true;
  const q = query.trim().toLowerCase();
  const numQuery = stripLeadingHash(q);
  for (const key of SEARCHABLE_KEYS) {
    const val = row[key];
    if (val === undefined || val === null) continue;
    const text = String(val).toLowerCase();
    if (text.includes(q)) return true;
    if (numQuery && DOCUMENT_NUMBER_KEYS.has(key) && text.includes(numQuery)) return true;
  }
  return false;
}

/**
 * Relevance tier for a search match (lower ranks first, preserving recency within each tier, #1093):
 * 0 = exact document number or primary name/email match,
 * 1 = prefix match on a document number or primary name/email,
 * 2 = substring match elsewhere.
 */
export function rankSearchMatch(row: Record<string, unknown>, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 2;
  const numQuery = stripLeadingHash(q);
  const docTerms = numQuery ? [q, numQuery] : [q];
  let best = 2;

  const check = (val: unknown, terms: string[]) => {
    if (val === undefined || val === null) return;
    const text = String(val).trim().toLowerCase();
    if (!text) return;
    for (const t of terms) {
      if (text === t) {
        best = 0;
        return;
      }
      if (best > 1 && text.startsWith(t)) best = 1;
    }
  };

  for (const key of DOCUMENT_NUMBER_KEYS) {
    check(row[key], docTerms);
    if (best === 0) return 0;
  }
  for (const key of PRIMARY_NAME_KEYS) {
    check(row[key], [q]);
    if (best === 0) return 0;
  }
  const full = [row.firstName, row.lastName]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim())
    .join(" ");
  if (full) check(full, [q]);
  return best;
}

function applyCommonFilters<T extends Record<string, unknown>>(
  rows: T[],
  query?: string,
  opts?: ListResourcesOptions,
): T[] {
  const filtered = rows.filter((row) => {
    const vis = row.visibilityState as number | null | undefined;
    const active = row.active as boolean | null | undefined;
    if (!matchesVisibility(vis, opts, active)) return false;

    if (opts?.clientSourceId && String(row.clientSourceId ?? "") !== String(opts.clientSourceId)) {
      return false;
    }
    if (
      opts?.projectSourceId &&
      String(row.projectSourceId ?? "") !== String(opts.projectSourceId)
    ) {
      return false;
    }
    if (
      opts?.invoiceSourceId &&
      String(row.invoiceSourceId ?? "") !== String(opts.invoiceSourceId)
    ) {
      return false;
    }
    if (
      opts?.currencyCode &&
      String(row.currencyCode ?? "").toUpperCase() !== String(opts.currencyCode).toUpperCase()
    ) {
      return false;
    }
    if (opts?.entitySourceId && !isAboutEntity(row, String(opts.entitySourceId))) return false;
    if (opts?.status && opts.status !== "all") {
      const target = opts.status.toLowerCase();
      const candidates = [
        row.status,
        row.v3Status,
        row.displayStatus,
        row.uiStatus,
        row.paymentStatus,
        row.billedStatus,
      ]
        .filter(Boolean)
        .map((s) => String(s).toLowerCase());
      if (!candidates.includes(target)) return false;
    }
    return matchesQuery(row, query);
  });
  if (query && query.trim()) {
    return [...filtered].sort((a, b) => rankSearchMatch(a, query) - rankSearchMatch(b, query));
  }
  return filtered;
}

function formatInvoiceRow(
  inv: typeof invoices.$inferSelect,
  lines: Array<typeof invoiceLines.$inferSelect>,
  invPayments?: Array<typeof payments.$inferSelect>,
  baseCurrency = "",
) {
  const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
  const cur = inv.currencyCode || baseCurrency;
  const rawLines = Array.isArray(raw.lines) ? (raw.lines as Array<Record<string, unknown>>) : [];

  const normalizedLines =
    lines.length > 0
      ? lines.map((l, idx) => ({
          ...l,
          lineid: Number(l.sourceId) || l.position || idx + 1,
          qty: l.quantity ?? "1",
          unitCost: l.unitCostAmount ?? "0.00",
          unit_cost: {
            amount: formatUnitCost(l.unitCostAmount ?? 0),
            code: l.currencyCode ?? inv.currencyCode ?? baseCurrency,
          },
        }))
      : rawLines.map((l, idx) => {
          const qty = String(l.qty ?? l.quantity ?? "1");
          const unitCostAmt = formatUnitCost(num(l.unit_cost ?? l.unitCost ?? 0));
          const lineAmt =
            l.amount != null
              ? fmt2(l.amount, cur)
              : storedMoney(
                  fromMinor(lineAmountMinor(qty, unitCostAmt, moneyScale(cur)), moneyScale(cur)),
                  cur,
                );
          const r1 = str(l.taxPercent1 ?? l.taxAmount1 ?? l.taxRate1) ?? "0";
          const r2 = str(l.taxPercent2 ?? l.taxAmount2 ?? l.taxRate2) ?? "0";
          const t1 = fmt2((num(lineAmt) * num(r1)) / 100, cur);
          const t2 = fmt2((num(lineAmt) * num(r2)) / 100, cur);
          return {
            id: idx + 1,
            invoiceSourceId: inv.sourceId,
            sourceId: String(l.lineid ?? idx + 1),
            position: idx + 1,
            lineType: String(l.type ?? "0"),
            name: str(l.name),
            description: str(l.description),
            quantity: qty,
            qty,
            unitCostAmount: unitCostAmt,
            unitCost: unitCostAmt,
            unit_cost: { amount: unitCostAmt, code: inv.currencyCode ?? baseCurrency },
            unitCostCurrencyCode: inv.currencyCode ?? baseCurrency,
            amount: lineAmt,
            currencyCode: inv.currencyCode ?? baseCurrency,
            taxName1: str(l.taxName1),
            taxRate1: r1,
            taxAmount1: t1,
            taxName2: str(l.taxName2),
            taxRate2: r2,
            taxAmount2: t2,
            compoundedTax: Boolean(l.compounded_tax),
            modernTimeEntriesJson: Array.isArray(l.modern_time_entries)
              ? l.modern_time_entries
              : [],
            expenseSourceId: l.expenseid && Number(l.expenseid) > 0 ? String(l.expenseid) : null,
            itemSourceId: null,
            taskSourceId: l.taskno ? String(l.taskno) : null,
            updatedAt: inv.updatedAt,
            rawJson: l,
          };
        });

  const taxTotalNum = sumMoney(
    normalizedLines.flatMap((l) => [num(l.taxAmount1), num(l.taxAmount2)]),
  );
  const amountNum = num(inv.amount);
  const paidNum =
    invPayments !== undefined
      ? invPayments
          .filter((p) => (p.visibilityState ?? 0) !== 1)
          .reduce((s, p) => s + num(p.amount), 0)
      : num(inv.paidAmount ?? amountNum - num(inv.outstanding));
  const outstandingNum =
    inv.outstanding !== null && inv.outstanding !== undefined
      ? num(inv.outstanding)
      : Math.max(0, round2(amountNum - paidNum, cur));

  const v3Status = inv.v3Status || inv.status || "draft";
  // A deleted invoice reads "deleted", as its status does (#763). The stored display status (and
  // v3Status) keep what it had, so a restore brings that back.
  const displayStatus =
    Number(inv.visibilityState ?? 0) === 1
      ? "deleted"
      : inv.displayStatus || (v3Status === "draft" ? "draft" : "sent");
  const paymentStatus =
    inv.paymentStatus ||
    (outstandingNum <= 0 && amountNum > 0 ? "paid" : paidNum > 0 ? "partial" : "unpaid");

  const projectRef = raw.projectSourceId ?? raw.project_id ?? raw.projectid;
  return {
    ...inv,
    projectSourceId:
      projectRef !== undefined && projectRef !== null && projectRef !== "" && projectRef !== 0
        ? String(projectRef)
        : null,
    status: inv.status || v3Status,
    v3Status,
    displayStatus,
    paymentStatus,
    amount: fmt2(amountNum, cur),
    paidAmount: fmt2(paidNum, cur),
    netPaidAmount: fmt2(inv.netPaidAmount ?? paidNum, cur),
    outstanding: fmt2(outstandingNum, cur),
    discountTotal: fmt2(inv.discountTotal ?? 0, cur),
    taxTotal: fmt2(taxTotalNum, cur),
    currencyCode: inv.currencyCode || baseCurrency,
    lines: normalizedLines,
    ...(invPayments !== undefined ? { payments: invPayments } : {}),
  };
}

function formatEstimateRow(
  est: typeof estimates.$inferSelect,
  lines: Array<typeof estimateLines.$inferSelect>,
  baseCurrency = "",
) {
  const raw = isRecord(est.rawJson) ? est.rawJson : {};
  const cur = est.currencyCode || baseCurrency;
  const rawLines = Array.isArray(raw.lines) ? (raw.lines as Array<Record<string, unknown>>) : [];

  const normalizedLines =
    lines.length > 0
      ? lines.map((l, idx) => ({
          ...l,
          lineid: Number(l.sourceId) || l.position || idx + 1,
          qty: l.quantity ?? "1",
          unitCost: l.unitCostAmount ?? "0.00",
          unit_cost: {
            amount: formatUnitCost(l.unitCostAmount ?? 0),
            code: l.currencyCode ?? est.currencyCode ?? baseCurrency,
          },
        }))
      : rawLines.map((l, idx) => {
          const qty = String(l.qty ?? l.quantity ?? "1");
          const unitCostAmt = formatUnitCost(num(l.unit_cost ?? l.unitCost ?? 0));
          const lineAmt =
            l.amount != null
              ? fmt2(l.amount, cur)
              : storedMoney(
                  fromMinor(lineAmountMinor(qty, unitCostAmt, moneyScale(cur)), moneyScale(cur)),
                  cur,
                );
          const r1 = str(l.taxPercent1 ?? l.taxAmount1 ?? l.taxRate1) ?? "0";
          const r2 = str(l.taxPercent2 ?? l.taxAmount2 ?? l.taxRate2) ?? "0";
          const t1 = fmt2((num(lineAmt) * num(r1)) / 100, cur);
          const t2 = fmt2((num(lineAmt) * num(r2)) / 100, cur);
          return {
            id: idx + 1,
            estimateSourceId: est.sourceId,
            sourceId: String(l.lineid ?? idx + 1),
            position: idx + 1,
            lineType: String(l.type ?? "0"),
            name: str(l.name),
            description: str(l.description),
            quantity: qty,
            qty,
            unitCostAmount: unitCostAmt,
            unitCost: unitCostAmt,
            unit_cost: { amount: unitCostAmt, code: est.currencyCode ?? baseCurrency },
            unitCostCurrencyCode: est.currencyCode ?? baseCurrency,
            amount: lineAmt,
            currencyCode: est.currencyCode ?? baseCurrency,
            taxName1: str(l.taxName1),
            taxRate1: r1,
            taxAmount1: t1,
            taxName2: str(l.taxName2),
            taxRate2: r2,
            taxAmount2: t2,
            compoundedTax: Boolean(l.compounded_tax),
            itemSourceId: null,
            taskSourceId: l.taskid ? String(l.taskid) : null,
            rawJson: l,
          };
        });

  const taxTotalNum = sumMoney(
    normalizedLines.flatMap((l) => [num(l.taxAmount1), num(l.taxAmount2)]),
  );
  const uiStatus = est.uiStatus || est.v3Status || est.status || "draft";
  // Converted estimates saved before #690 kept FreshBooks' numeric status "6" and their old display
  // status: they read as Invoiced everywhere, so a status filter finds them as invoiced only.
  const invoicedRow = uiStatus === "invoiced";
  // The deposit it requests, in the same fields an invoice has (it's kept in the raw JSON).
  const deposit = requestedDepositMinor(raw, toMinor(est.amount ?? 0, moneyScale(cur)), {
    currencyCode: est.currencyCode,
  });

  return {
    ...est,
    depositPercentage:
      deposit.amountMinor > 0 && deposit.percent > 0 ? String(deposit.percent) : null,
    depositAmount:
      deposit.amountMinor > 0 ? fmt2(fromMinor(deposit.amountMinor, moneyScale(cur)), cur) : null,
    status: invoicedRow ? "invoiced" : est.status || uiStatus,
    uiStatus,
    v3Status: invoicedRow ? "invoiced" : est.v3Status || uiStatus,
    displayStatus: invoicedRow
      ? "invoiced"
      : est.displayStatus || (uiStatus === "draft" ? "draft" : "sent"),
    amount: fmt2(est.amount ?? 0, cur),
    discountTotal: fmt2(est.discountTotal ?? 0, cur),
    taxTotal: fmt2(taxTotalNum, cur),
    currencyCode: est.currencyCode || baseCurrency,
    lines: normalizedLines,
  };
}

/** Primary calendar date of a listed row, used by the from/to filters. */
function rowDate(row: Record<string, unknown>): string | null {
  for (const key of [
    "date",
    "createDate",
    // A time entry's day: its start in the business timezone.
    "localStartedAt",
    "startedAt",
    "startDate",
    "issueDate",
    "userEnteredDate",
  ]) {
    const v = row[key];
    if (typeof v === "string" && v.length >= 10) return v.slice(0, 10);
  }
  return null;
}

export function listResources(
  db: DatabaseClient,
  resource: ResourceName,
  query?: string,
  opts?: ListResourcesOptions,
) {
  // A page of the big lists comes straight from SQL (only that page's rows are read and formatted).
  const page = listPageFromSql(db, resource, query, opts);
  if (page) return page as unknown as ReturnType<typeof listResourcesUnpaged>;
  const rows = listResourcesUnpaged(db, resource, query, opts) as unknown;
  if (!Array.isArray(rows)) return rows as ReturnType<typeof listResourcesUnpaged>;
  let out = rows as Array<Record<string, unknown>>;
  const from = opts?.from?.slice(0, 10);
  const to = opts?.to?.slice(0, 10);
  if (from || to) {
    out = out.filter((r) => {
      const d = rowDate(r);
      if (!d) return false;
      return (!from || d >= from) && (!to || d <= to);
    });
  }
  const offset = Math.max(0, Math.floor(Number(opts?.offset ?? 0)) || 0);
  const limit = opts?.limit != null ? Math.max(0, Math.floor(Number(opts.limit)) || 0) : undefined;
  if (offset || limit !== undefined)
    out = out.slice(offset, limit !== undefined ? offset + limit : undefined);
  return out as unknown as ReturnType<typeof listResourcesUnpaged>;
}

/** `coalesce(visibility, 0)` against the list's visibility options, as matchesVisibility. Null: every row. */
function visibilitySql(column: SQLWrapper, opts?: ListResourcesOptions): SQL | null {
  const eff = sql`coalesce(${column}, 0)`;
  const asked = opts?.visibilityState;
  if (asked !== undefined && asked !== null && asked !== "") {
    const v = String(asked).toLowerCase();
    if (v === "all") return null;
    if (v === "archived" || v === "2") return sql`${eff} = 2`;
    if (v === "deleted" || v === "1") return sql`${eff} = 1`;
    if (v === "active" || v === "0") return sql`${eff} = 0`;
  }
  if (opts?.includeDeleted && opts?.includeArchived) return null;
  if (opts?.includeArchived) return sql`${eff} <> 1`;
  if (opts?.includeDeleted) return sql`${eff} <> 2`;
  return sql`${eff} not in (1, 2)`;
}

/** A from/to (YYYY-MM-DD) range on a date or timestamp column, as rowDate reads it. */
function dateRangeSql(column: SQLWrapper, from?: string, to?: string): SQL[] {
  const out: SQL[] = [];
  if (from || to) out.push(sql`length(${column}) >= 10`);
  if (from) out.push(sql`substr(${column}, 1, 10) >= ${from}`);
  if (to) out.push(sql`substr(${column}, 1, 10) <= ${to}`);
  return out;
}

/**
 * What a member may see of a page of a list (src/server/ops/domain-resources.ts). `keep` decides
 * (filterVisible); the rest only narrows what SQL reads, so other clients' rows aren't read at all.
 */
export type ListPageScope = {
  /** Who the member is (the scan of a filtered list is resumed only for them). */
  key: string;
  /** Drops the formatted rows the member may not see. */
  keep: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
  /** The member's Client Access, or null when they see every client. */
  clientAccess: ClientAccess | null;
  /**
   * Members who see only their own time: their ids and the projects they manage (whose team's time
   * they see). Null when they see every time entry.
   */
  ownTime: { ownerIds: string[]; managedProjectIds: string[] } | null;
};

/** Rows read per statement while a filtered page is filled (doubling up to PAGE_CHUNK_MAX). */
const PAGE_CHUNK = 250;
const PAGE_CHUNK_MAX = 4000;
/** Sent emails carry their bodies: read fewer at a time. */
const SENT_EMAIL_CHUNK = 200;

/**
 * Where the last filtered page stopped: `matched` rows of the list were found in its first `read`
 * rows. Kept while nothing has changed in the database (SQLite's total_changes()), a minute at most.
 * One per database (perDatabase).
 */
const filteredScanOf = perDatabase<{
  last: {
    key: string;
    changes: number;
    at: number;
    matched: number;
    read: number;
  } | null;
}>(() => ({ last: null }));
const PAGED_SCAN_TTL_MS = 60_000;

/**
 * One page (limit/offset) of invoices, payments or time entries, filtered, ordered and paged in
 * SQL, with the same rows, order and fields as listResourcesUnpaged gives for those filters. Large
 * books have tens of thousands of each: reading and formatting every row (and every invoice line)
 * for each page took seconds, and every row at once is more than a Durable Object can hold or
 * return. Undefined when this can't be done in SQL (a filter on a computed field): the caller
 * lists every row as before.
 *
 * A search, a status and a member's limited access (`scope`) can match values the list works out
 * (an invoice's payment status, the base currency, a time entry's status) or that need a lookup
 * (a time entry's project). Those rows are read in the list's order a chunk at a time, narrowed in
 * SQL where that's exact or safely loose, then checked with the same filters as the whole list,
 * until the page is full (#530).
 */
export function listPageFromSql(
  db: DatabaseClient,
  resource: ResourceName,
  query?: string,
  opts?: ListResourcesOptions,
  scope?: ListPageScope,
): Array<Record<string, unknown>> | undefined {
  if (opts?.limit === undefined || opts.limit === null) return undefined;
  if (opts.entitySourceId && resource !== "sentEmails") return undefined;
  const q = query?.trim() || undefined;
  const status = opts.status && opts.status !== "all" ? opts.status : undefined;
  const limit = Math.max(0, Math.floor(Number(opts.limit)) || 0);
  const offset = Math.max(0, Math.floor(Number(opts.offset ?? 0)) || 0);
  const from = opts.from?.slice(0, 10) || undefined;
  const to = opts.to?.slice(0, 10) || undefined;
  const where = (conditions: Array<SQL | null | undefined>) => {
    const list = conditions.filter((c): c is SQL => Boolean(c));
    return list.length ? and(...list) : undefined;
  };
  const baseCurrency = () => loadReportBusinessInfo(db).baseCurrency;
  // Read `limit` rows from `offset` in the list's order, and format them as the list does.
  // `filter`: the list's own filters, run on every row read (instead of only the search and status).
  const page = <R>(
    read: (limit: number, offset: number) => R[],
    format: (rows: R[]) => Array<Record<string, unknown>>,
    filter?: (rows: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
    maxChunk = PAGE_CHUNK_MAX,
  ): Array<Record<string, unknown>> => {
    if (!q && !status && !scope && !filter) return format(read(limit, offset));
    const want = offset + limit;
    // A whole list is read a page per call (src/server/rpc.ts callDbList): the next page goes on
    // from where the last one stopped, not from the start.
    const key = JSON.stringify([
      resource,
      q,
      status,
      scope?.key ?? "",
      { ...opts, limit: 0, offset: 0 },
    ]);
    const changes = db.get<{ n: number }>(sql`SELECT total_changes() AS n`)?.n ?? -1;
    const now = Date.now();
    const scan = filteredScanOf(db);
    const lastFilteredScan = scan.last;
    const resume =
      lastFilteredScan &&
      lastFilteredScan.key === key &&
      lastFilteredScan.changes === changes &&
      now - lastFilteredScan.at < PAGED_SCAN_TTL_MS &&
      lastFilteredScan.matched <= offset
        ? lastFilteredScan
        : null;
    let matched = resume?.matched ?? 0;
    let at = resume?.read ?? 0;
    const out: Array<Record<string, unknown>> = [];
    let chunk = Math.min(PAGE_CHUNK, maxChunk);
    while (matched < want) {
      const rows = read(chunk, at);
      const formatted = format(rows);
      let kept = formatted;
      if (filter) kept = filter(kept);
      else if (q || status) kept = applyCommonFilters(kept, q, { visibilityState: "all", status });
      if (scope) kept = scope.keep(kept);
      const keep = new Set(kept);
      let used = 0;
      for (const row of formatted) {
        used += 1;
        if (!keep.has(row)) continue;
        if (matched >= offset) out.push(row);
        matched += 1;
        if (matched >= want) break;
      }
      at += used;
      if (rows.length < chunk) break;
      chunk = Math.min(chunk * 2, maxChunk);
    }
    scan.last = { key, changes, at: now, matched, read: at };
    return out;
  };
  switch (resource) {
    case "invoices": {
      // Projects are read from each invoice's raw JSON, and an invoice has no invoice id.
      if (opts.projectSourceId || opts.invoiceSourceId) return undefined;
      const base = baseCurrency();
      const filter = where([
        visibilitySql(invoices.visibilityState, opts),
        opts.clientSourceId ? eq(invoices.clientSourceId, opts.clientSourceId) : null,
        opts.currencyCode
          ? sql`upper(coalesce(nullif(${invoices.currencyCode}, ''), ${base})) = ${opts.currencyCode.toUpperCase()}`
          : null,
        ...dateRangeSql(invoices.createDate, from, to),
        invoiceSearchSql(q, base),
        status ? invoiceStatusSql(status) : null,
        scope?.clientAccess ? clientAccessSql(invoices.clientSourceId, scope.clientAccess) : null,
      ]);
      const rank = invoiceSearchRankSql(q);
      return page(
        (n, skip) =>
          db
            .select()
            .from(invoices)
            .where(filter)
            .orderBy(...(rank ? [rank] : []), desc(invoices.createDate), desc(invoices.id))
            .limit(n)
            .offset(skip)
            .all(),
        (rows) => formatInvoicesForList(db, rows, base),
      );
    }
    case "payments": {
      // A payment has no project.
      if (opts.projectSourceId) return undefined;
      const filter = where([
        visibilitySql(payments.visibilityState, opts),
        opts.clientSourceId ? eq(payments.clientSourceId, opts.clientSourceId) : null,
        opts.invoiceSourceId ? eq(payments.invoiceSourceId, opts.invoiceSourceId) : null,
        opts.currencyCode
          ? sql`upper(coalesce(${payments.currencyCode}, '')) = ${opts.currencyCode.toUpperCase()}`
          : null,
        ...dateRangeSql(payments.date, from, to),
        // Every field of a payment the search reads is a stored text column.
        textSearchSql(q, [
          payments.sourceId,
          payments.type,
          payments.note,
          payments.amount,
          payments.currencyCode,
        ]),
        scope?.clientAccess ? clientAccessSql(payments.clientSourceId, scope.clientAccess) : null,
      ]);
      return page(
        (n, skip) =>
          db
            .select()
            .from(payments)
            .where(filter)
            .orderBy(desc(payments.date), desc(payments.id))
            .limit(n)
            .offset(skip)
            .all(),
        (rows) => rows as Array<Record<string, unknown>>,
      );
    }
    case "timeEntries": {
      // Time entries have no currency, and are never archived or deleted (visibility 0).
      if (opts.currencyCode) return undefined;
      if (!visibilityAllows(0, opts)) return [];
      const filter = where([
        opts.clientSourceId
          ? clientOrRawSql(timeEntries.clientSourceId, timeEntries.rawJson, opts.clientSourceId)
          : null,
        opts.projectSourceId ? eq(timeEntries.projectSourceId, opts.projectSourceId) : null,
        opts.invoiceSourceId ? eq(timeEntries.invoiceSourceId, opts.invoiceSourceId) : null,
        // The entry's day is its local start, as rowDate reads it.
        ...dateRangeSql(
          sql`coalesce(nullif(${timeEntries.localStartedAt}, ''), ${timeEntries.startedAt})`,
          from,
          to,
        ),
        timeEntrySearchSql(q),
        // The status is worked out from the entry's flags (formatTimeEntryRow).
        status ? timeEntryStatusSql(status) : null,
        // An entry with no client of its own may have its project's (or its raw data's): kept for `keep`.
        scope?.clientAccess
          ? sql`(coalesce(${timeEntries.clientSourceId}, '') = '' or ${clientAccessSql(timeEntries.clientSourceId, scope.clientAccess)})`
          : null,
        scope?.ownTime
          ? sql`(${inJsonArray(timeEntries.identitySourceId, scope.ownTime.ownerIds)} or ${inJsonArray(timeEntries.projectSourceId, scope.ownTime.managedProjectIds)})`
          : null,
      ]);
      const names = timeEntryNames(db);
      return page(
        (n, skip) =>
          db
            .select()
            .from(timeEntries)
            .where(filter)
            .orderBy(desc(timeEntries.startedAt), desc(timeEntries.id))
            .limit(n)
            .offset(skip)
            .all(),
        (rows) => rows.map((r) => formatTimeEntryRow(r, names)),
      );
    }
    case "sentEmails": {
      // A long mail history (bodies included) is read a chunk at a time, never whole (#899). The
      // client, document and project narrow in SQL; the list's own filters decide (listResources).
      const filter = ownerSql(opts, {
        client: sentEmails.clientSourceId,
        entity: sentEmails.entitySourceId,
      });
      return page(
        (n, skip) =>
          db
            .select()
            .from(sentEmails)
            .where(filter)
            .orderBy(desc(sentEmails.sentAt), desc(sentEmails.id))
            .limit(n)
            .offset(skip)
            .all(),
        (rows) => rows as Array<Record<string, unknown>>,
        (rows) => applyCommonFilters(rows, q, { ...opts, visibilityState: "all" }),
        SENT_EMAIL_CHUNK,
      );
    }
    default:
      return undefined;
  }
}

/** Rows of clients Client Access lets the member see (rows with no client pass), as clientAllowed. */
function clientAccessSql(column: SQLWrapper, access: ClientAccess): SQL {
  const blank = sql`coalesce(${column}, '') = ''`;
  return access.mode === "specific"
    ? sql`(${blank} or ${inJsonArray(column, access.clientIds)})`
    : sql`(${blank} or ${notInJsonArray(column, access.clientIds)})`;
}

/** A search (matchesQuery) on stored text columns, in SQL. Null (no narrowing) unless plain ASCII. */
function textSearchSql(query: string | undefined, columns: SQLWrapper[]): SQL | null {
  const q = query?.trim().toLowerCase();
  if (!q || !/^[ -~]+$/.test(q)) return null;
  return sql`(${sql.join(
    columns.map((c) => sql`instr(lower(coalesce(${c}, '')), ${q}) > 0`),
    sql` or `,
  )})`;
}

/**
 * The time entries a search can match (matchesQuery on formatTimeEntryRow): its id or note, or the
 * "Time Entry" title of one without a note. Null (no narrowing) when it could match a status.
 */
function timeEntrySearchSql(query: string | undefined): SQL | null {
  const q = query?.trim().toLowerCase();
  if (!q || !/^[ -~]+$/.test(q)) return null;
  if (TIME_ENTRY_STATUSES.some((v) => v.includes(q))) return null;
  const text = textSearchSql(q, [timeEntries.sourceId, timeEntries.note]);
  return "time entry".includes(q) ? sql`(${text} or coalesce(${timeEntries.note}, '') = '')` : text;
}

const TIME_ENTRY_STATUSES = ["billed", "running", "non-billable", "unbilled"];

/** Time entries with this status, as formatTimeEntryRow works it out. */
function timeEntryStatusSql(status: string): SQL {
  const t = status.toLowerCase();
  const running = sql`(coalesce(${timeEntries.isLogged}, 0) = 0 and coalesce(${timeEntries.activeTimer}, 0) <> 0)`;
  const billed = sql`(coalesce(${timeEntries.billed}, 0) <> 0)`;
  if (t === "billed") return billed;
  if (t === "running") return sql`(not ${billed} and ${running})`;
  if (t === "non-billable")
    return sql`(not ${billed} and not ${running} and ${timeEntries.billable} = 0)`;
  if (t === "unbilled")
    return sql`(not ${billed} and not ${running} and (${timeEntries.billable} is null or ${timeEntries.billable} <> 0))`;
  return sql`0`;
}

/**
 * The invoices a status filter can match (applyCommonFilters on formatInvoiceRow): a stored status
 * equal to it, or an empty one the list fills in with it (a draft or sent status, a payment
 * status). Loose: the filter in JavaScript still decides.
 */
function invoiceStatusSql(status: string): SQL {
  const t = status.toLowerCase();
  const columns = [
    invoices.status,
    invoices.v3Status,
    invoices.displayStatus,
    invoices.paymentStatus,
  ];
  const parts = columns.map((c) => sql`lower(coalesce(${c}, '')) = ${t}`);
  const blank = (c: SQLWrapper) => sql`coalesce(${c}, '') = ''`;
  if (t === "draft") parts.push(blank(invoices.v3Status), blank(invoices.displayStatus));
  if (t === "sent") parts.push(blank(invoices.displayStatus));
  if (t === "paid" || t === "partial" || t === "unpaid") parts.push(blank(invoices.paymentStatus));
  return sql`(${sql.join(parts, sql` or `)})`;
}

/**
 * For a search of the invoice list: the invoices whose stored text contains it, in SQL, so a search
 * doesn't format every invoice. Every invoice matchesQuery could match is kept. Null (read them all)
 * when the search could match a value the list works out (a default status or the base
 * currency) or isn't plain ASCII (SQLite's lower() only folds ASCII).
 */
function invoiceSearchRankSql(query: string | undefined): SQL | null {
  const q = query?.trim().toLowerCase();
  if (!q || !/^[ -~]+$/.test(q)) return null;
  const numQ = stripLeadingHash(q);
  const docCols = [invoices.invoiceNumber, invoices.poNumber];
  const nameCols = [
    invoices.organization,
    invoices.firstName,
    invoices.lastName,
    sql`trim(coalesce(${invoices.firstName}, '') || ' ' || coalesce(${invoices.lastName}, ''))`,
  ];
  const exactDoc = docCols.flatMap((c) =>
    numQ
      ? [
          sql`lower(trim(coalesce(${c}, ''))) = ${q}`,
          sql`lower(trim(coalesce(${c}, ''))) = ${numQ}`,
        ]
      : [sql`lower(trim(coalesce(${c}, ''))) = ${q}`],
  );
  const prefixDoc = docCols.flatMap((c) =>
    numQ
      ? [
          sql`instr(lower(trim(coalesce(${c}, ''))), ${q}) = 1`,
          sql`instr(lower(trim(coalesce(${c}, ''))), ${numQ}) = 1`,
        ]
      : [sql`instr(lower(trim(coalesce(${c}, ''))), ${q}) = 1`],
  );
  const exactName = nameCols.map((c) => sql`lower(trim(coalesce(${c}, ''))) = ${q}`);
  const prefixName = nameCols.map((c) => sql`instr(lower(trim(coalesce(${c}, ''))), ${q}) = 1`);
  return sql`case
    when ${sql.join([...exactDoc, ...exactName], sql` or `)} then 0
    when ${sql.join([...prefixDoc, ...prefixName], sql` or `)} then 1
    else 2
  end`;
}

function invoiceSearchSql(query: string | undefined, baseCurrency: string): SQL | null {
  const q = query?.trim().toLowerCase();
  if (!q) return null;
  if (!/^[ -~]+$/.test(q)) return null;
  const numQ = stripLeadingHash(q);
  const derived = ["draft", "sent", "paid", "partial", "unpaid", baseCurrency.toLowerCase()];
  if (derived.some((v) => v.includes(q))) return null;
  const columns = [
    invoices.sourceId,
    invoices.organization,
    invoices.firstName,
    invoices.lastName,
    invoices.invoiceNumber,
    invoices.description,
    invoices.notes,
    invoices.terms,
    invoices.poNumber,
    invoices.status,
    invoices.displayStatus,
    invoices.v3Status,
    invoices.paymentStatus,
    invoices.currencyCode,
    invoices.amount,
  ];
  const any = sql.join(
    [
      ...columns.map((c) => sql`instr(lower(coalesce(${c}, '')), ${q}) > 0`),
      ...(numQ
        ? [
            sql`instr(lower(coalesce(${invoices.invoiceNumber}, '')), ${numQ}) > 0`,
            sql`instr(lower(coalesce(${invoices.poNumber}, '')), ${numQ}) > 0`,
          ]
        : []),
      // The list shows the amount with two decimals.
      sql`instr(printf('%.2f', coalesce(${invoices.amount}, 0)), ${q}) > 0`,
    ],
    sql` or `,
  );
  return sql`(${any})`;
}

/** Invoices as the invoice list shows them (lines, the template each came from), in this order. */
function formatInvoicesForList(
  db: DatabaseClient,
  rows: Array<typeof invoices.$inferSelect>,
  base: string,
): Array<Record<string, unknown>> {
  const ids = rows.map((r) => r.sourceId);
  const linesByInv = new Map<string, Array<typeof invoiceLines.$inferSelect>>();
  for (const line of db
    .select()
    .from(invoiceLines)
    .where(inJsonArray(invoiceLines.invoiceSourceId, ids))
    .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
    .all()) {
    const arr = linesByInv.get(line.invoiceSourceId) ?? [];
    arr.push(line);
    linesByInv.set(line.invoiceSourceId, arr);
  }
  const fromTemplate = new Map(
    db
      .select({
        profile: recurringRuns.profileSourceId,
        invoice: recurringRuns.invoiceSourceId,
      })
      .from(recurringRuns)
      .where(inJsonArray(recurringRuns.invoiceSourceId, ids))
      .all()
      .map((r) => [r.invoice as string, r.profile]),
  );
  return rows.map((inv) => {
    const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
    return {
      ...formatInvoiceRow(inv, linesByInv.get(inv.sourceId) ?? [], undefined, base),
      recurringProfileSourceId:
        fromTemplate.get(inv.sourceId) ?? str(raw.recurring_profile_source_id) ?? null,
    };
  });
}

/**
 * These time entries as the time entry list shows them, in the order of `ids`. Their invoices'
 * numbers are only for members who can open Invoices.
 */
export function timeEntryListRowsByIds(
  db: DatabaseClient,
  ids: string[],
  showInvoiceNumbers: boolean,
): Array<Record<string, unknown>> {
  if (ids.length === 0) return [];
  const found = db.select().from(timeEntries).where(inJsonArray(timeEntries.sourceId, ids)).all();
  const byId = new Map(found.map((r) => [r.sourceId, r]));
  const names = timeEntryNames(db);
  const invoiceIds = showInvoiceNumbers ? found.flatMap((r) => r.invoiceSourceId ?? []) : [];
  const invoiceNumbers = new Map(
    db
      .select({ sourceId: invoices.sourceId, number: invoices.invoiceNumber })
      .from(invoices)
      .where(inJsonArray(invoices.sourceId, invoiceIds))
      .all()
      .map((i) => [i.sourceId, i.number]),
  );
  return ids.flatMap((id) => {
    const r = byId.get(id);
    if (!r) return [];
    const invoiceNumber = invoiceNumbers.get(r.invoiceSourceId ?? "") ?? null;
    return [{ ...formatTimeEntryRow(r, names), invoiceNumber }];
  });
}

/** These invoices as the invoice list shows them, in the order of `ids` (missing ones left out). */
export function invoiceListRowsByIds(
  db: DatabaseClient,
  ids: string[],
): Array<Record<string, unknown>> {
  if (ids.length === 0) return [];
  const base = loadReportBusinessInfo(db).baseCurrency;
  const found = db.select().from(invoices).where(inJsonArray(invoices.sourceId, ids)).all();
  const byId = new Map(found.map((r) => [r.sourceId, r]));
  return formatInvoicesForList(
    db,
    ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])),
    base,
  );
}

/** Whether a row with this visibility passes the list's visibility options. */
function visibilityAllows(vis: number, opts?: ListResourcesOptions): boolean {
  return matchesVisibility(vis, opts);
}

/** A time entry as the list shows it (names, title, status). */
function formatTimeEntryRow(
  r: typeof timeEntries.$inferSelect,
  names: ReturnType<typeof timeEntryNames>,
) {
  // An older import's entry keeps its client only in the raw data (clientOrRawSql).
  const clientSourceId = r.clientSourceId || rawClientId(r.rawJson);
  return {
    ...r,
    clientSourceId,
    ...names({ ...r, clientSourceId }),
    title: r.note || "Time Entry",
    issueDate: (r.localStartedAt || r.startedAt)?.slice(0, 10) ?? null,
    startDate: r.startedAt,
    status: r.billed
      ? "billed"
      : !r.isLogged && r.activeTimer
        ? "running"
        : r.billable === false
          ? "non-billable"
          : "unbilled",
    visibilityState: 0,
  };
}

function listResourcesUnpaged(
  db: DatabaseClient,
  resource: ResourceName,
  query?: string,
  opts?: ListResourcesOptions,
) {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  switch (resource) {
    case "clients": {
      const rows = db
        .select()
        .from(clients)
        .orderBy(desc(clients.updatedAt), desc(clients.id))
        .all();
      const allContacts = db.select().from(clientContacts).all();
      const byClient = new Map<string, Array<typeof clientContacts.$inferSelect>>();
      for (const ct of allContacts) {
        const list = byClient.get(ct.clientSourceId) ?? [];
        list.push(ct);
        byClient.set(ct.clientSourceId, list);
      }
      const enriched = rows.map((r) => ({
        ...r,
        contacts: byClient.get(r.sourceId) ?? [],
      }));
      return applyCommonFilters(enriched, query, opts);
    }

    case "clientContacts": {
      const rows = db
        .select()
        .from(clientContacts)
        .where(ownerSql(opts, { client: clientContacts.clientSourceId }))
        .orderBy(desc(clientContacts.id))
        .all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "sentEmails": {
      const rows = db
        .select()
        .from(sentEmails)
        .where(
          ownerSql(opts, { client: sentEmails.clientSourceId, entity: sentEmails.entitySourceId }),
        )
        .orderBy(desc(sentEmails.sentAt), desc(sentEmails.id))
        .all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "invoices": {
      // A search reads only the invoices that can match (applyCommonFilters still decides).
      const search = invoiceSearchSql(query, baseCurrency);
      // A client's invoices (the client page), or a project's: billed from its time, or linked to
      // it in the raw data (the project page).
      const owner = and(
        ownerSql(opts, { client: invoices.clientSourceId }),
        opts?.projectSourceId ? projectInvoicesSql(String(opts.projectSourceId)) : undefined,
      );
      const narrowed = Boolean(search || owner);
      const rows = db
        .select()
        .from(invoices)
        .where(and(search ?? undefined, owner))
        .orderBy(desc(invoices.createDate), desc(invoices.id))
        .all();
      const allLines = db
        .select()
        .from(invoiceLines)
        .where(
          narrowed
            ? inJsonArray(
                invoiceLines.invoiceSourceId,
                rows.map((r) => r.sourceId),
              )
            : undefined,
        )
        .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
        .all();
      const linesByInv = new Map<string, Array<typeof invoiceLines.$inferSelect>>();
      for (const line of allLines) {
        const arr = linesByInv.get(line.invoiceSourceId) ?? [];
        arr.push(line);
        linesByInv.set(line.invoiceSourceId, arr);
      }
      // The recurring template each invoice came from ("View invoices from this template"): the
      // runs table links every invoice a template made, older ones included.
      const fromTemplate = new Map(
        db
          .select({
            profile: recurringRuns.profileSourceId,
            invoice: recurringRuns.invoiceSourceId,
          })
          .from(recurringRuns)
          .all()
          .filter((r) => r.invoice)
          .map((r) => [r.invoice as string, r.profile]),
      );
      const formatted = rows.map((inv) => {
        const raw = isRecord(inv.rawJson) ? inv.rawJson : {};
        return {
          ...formatInvoiceRow(inv, linesByInv.get(inv.sourceId) ?? [], undefined, baseCurrency),
          recurringProfileSourceId:
            fromTemplate.get(inv.sourceId) ?? str(raw.recurring_profile_source_id) ?? null,
        };
      });
      // The project filter is done in SQL above (an invoice has no project column).
      return applyCommonFilters(formatted, query, { ...opts, projectSourceId: null });
    }

    case "invoiceLines": {
      const rows = db
        .select()
        .from(invoiceLines)
        .orderBy(asc(invoiceLines.invoiceSourceId), asc(invoiceLines.position))
        .all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "paymentOptions":
    case "invoicePaymentOptions": {
      const rows = db
        .select()
        .from(invoicePaymentOptions)
        .orderBy(desc(invoicePaymentOptions.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({ ...r, sourceId: r.invoiceSourceId })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "estimates": {
      // A client's estimates: only theirs, and only their lines.
      const owner = ownerSql(opts, {
        client: estimates.clientSourceId,
        project: estimates.projectSourceId,
      });
      const rows = db
        .select()
        .from(estimates)
        .where(owner)
        .orderBy(desc(estimates.createDate), desc(estimates.id))
        .all();
      const allLines = db
        .select()
        .from(estimateLines)
        .where(
          owner
            ? inJsonArray(
                estimateLines.estimateSourceId,
                rows.map((r) => r.sourceId),
              )
            : undefined,
        )
        .orderBy(asc(estimateLines.position), asc(estimateLines.id))
        .all();
      const linesByEst = new Map<string, Array<typeof estimateLines.$inferSelect>>();
      for (const line of allLines) {
        const arr = linesByEst.get(line.estimateSourceId) ?? [];
        arr.push(line);
        linesByEst.set(line.estimateSourceId, arr);
      }
      const formatted = rows.map((est) =>
        formatEstimateRow(est, linesByEst.get(est.sourceId) ?? [], baseCurrency),
      );
      return applyCommonFilters(formatted, query, opts);
    }

    case "estimateLines": {
      const rows = db
        .select()
        .from(estimateLines)
        .orderBy(asc(estimateLines.estimateSourceId), asc(estimateLines.position))
        .all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "payments": {
      const rows = db
        .select()
        .from(payments)
        .where(
          ownerSql(opts, { client: payments.clientSourceId, invoice: payments.invoiceSourceId }),
        )
        .orderBy(desc(payments.date), desc(payments.id))
        .all();
      return applyCommonFilters(rows, query, opts);
    }

    case "onlinePaymentOrders": {
      const rows = db
        .select()
        .from(onlinePaymentOrders)
        .orderBy(desc(onlinePaymentOrders.transactionDate), desc(onlinePaymentOrders.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.chargeId ?? r.gateway ?? r.sourceId,
          issueDate: r.transactionDate,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "checkoutLinks": {
      const rows = db
        .select()
        .from(checkoutLinks)
        .orderBy(desc(checkoutLinks.createdAt), desc(checkoutLinks.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name,
          status: r.active ? "active" : "inactive",
        })),
        query,
        opts,
      );
    }

    case "otherIncome":
    case "otherIncomes": {
      const rows = db
        .select()
        .from(otherIncomes)
        .orderBy(desc(otherIncomes.date), desc(otherIncomes.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.sourceName || r.categoryName || r.note || "Other Income",
          issueDate: r.date,
          type: r.paymentType,
        })),
        query,
        opts,
      );
    }

    case "expenses": {
      const rows = db.select().from(expenses).orderBy(desc(expenses.date), desc(expenses.id)).all();
      const cats = db.select().from(expenseCategories).all();
      const catById = new Map(cats.map((c) => [c.sourceId, c]));
      const enriched = rows.map((e) => {
        const cat = e.categorySourceId ? catById.get(e.categorySourceId) : undefined;
        return {
          ...e,
          categoryName: cat?.category ?? null,
          category_name: cat?.category ?? null,
          category: cat ?? null,
        };
      });
      return applyCommonFilters(enriched, query, opts);
    }

    case "expenseCategories": {
      const rows = db
        .select()
        .from(expenseCategories)
        .orderBy(asc(expenseCategories.category))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.category,
          name: r.category,
        })),
        query,
        opts,
      );
    }

    case "expenseTaxes": {
      const rows = db.select().from(expenseTaxes).orderBy(desc(expenseTaxes.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({ ...r, sourceId: `${r.expenseSourceId}:${r.slot}` })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "expenseAttachments": {
      const rows = db.select().from(expenseAttachments).orderBy(desc(expenseAttachments.id)).all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "files": {
      const rows = db.select().from(files).orderBy(desc(files.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.originalFilename ?? r.sourceFilename ?? r.sourceId,
          status: r.storageStatus,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "items": {
      const rows = db.select().from(items).orderBy(desc(items.updatedAt), desc(items.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          ...stockFields(r),
          title: r.name || r.description || r.sourceId,
          amount: r.unitCostAmount,
          currencyCode: r.unitCostCurrencyCode || baseCurrency,
          qty: r.quantity ?? "1",
        })),
        query,
        opts,
      );
    }

    case "taxes": {
      const rows = db.select().from(taxes).orderBy(asc(taxes.name), asc(taxes.id)).all();
      const recoverableDefault = loadReportBusinessInfo(db).expenseTaxRecoverable;
      // Deleted/archived taxes (visibilityState 1) stay hidden from pickers unless asked for (#998).
      const taxOpts = opts?.includeArchived ? { ...opts, includeDeleted: true } : opts;
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          visibilityState: r.visibilityState ?? 0,
          title: r.name,
          sourceNumber: r.number,
          rate: r.amount,
          // What a tax with no Recoverable setting of its own follows.
          recoverableDefault,
        })),
        query,
        taxOpts,
      );
    }

    case "projects": {
      const rows = db
        .select()
        .from(projects)
        // A client's projects (the client page): theirs, or an older import's raw client_id.
        .where(ownerSql(opts, { client: projects.clientSourceId, raw: projects.rawJson }))
        .orderBy(desc(projects.updatedAt), desc(projects.id))
        .all();
      const unbilled = valueUnbilledTime(db).byProject;
      const time = projectTimeTotals(db);
      const projSvcs = db.select().from(projectServices).all();
      const svcsByProj = new Map<string, Array<typeof projectServices.$inferSelect>>();
      for (const ps of projSvcs) {
        const list = svcsByProj.get(ps.projectSourceId) ?? [];
        list.push(ps);
        svcsByProj.set(ps.projectSourceId, list);
      }
      const names = projectNames(db);
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          ...names(r),
          amount: r.fixedPriceAmount ?? r.flatRate ?? r.rateAmount ?? r.billedAmount ?? "0.00",
          currencyCode: baseCurrency,
          status: r.complete
            ? "complete"
            : r.active === false
              ? "archived"
              : r.billedStatus || "active",
          type: r.projectType,
          // 1 = deleted (restorable), 2 = archived, like other records.
          visibilityState: projectVisibility(r),
          // Valued with the shared rate rule, as the dashboard and generate_invoice do.
          unbilledSeconds: unbilled.get(r.sourceId)?.seconds ?? 0,
          unbilledAmount: unbilled.get(r.sourceId)?.amount ?? 0,
          ...(time.get(r.sourceId) ?? NO_PROJECT_TIME),
          // The client column, else an older import's raw client_id (clientOrRawSql).
          clientSourceId: r.clientSourceId || rawClientId(r.rawJson),
          services: svcsByProj.get(r.sourceId) ?? [],
        })),
        query,
        opts,
      );
    }

    case "projectServices": {
      const rows = db.select().from(projectServices).orderBy(asc(projectServices.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({ ...r, sourceId: `${r.projectSourceId}:${r.serviceSourceId}` })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "services": {
      const rows = db.select().from(services).orderBy(asc(services.name), asc(services.id)).all();
      const rates = db.select().from(serviceRates).all();
      const rateBySvc = new Map(rates.map((rt) => [rt.serviceSourceId, rt]));
      return applyCommonFilters(
        rows.map((r) => {
          const rt = rateBySvc.get(r.sourceId);
          return {
            ...r,
            ...serviceExtras(r.rawJson),
            title: r.name,
            rate: rt?.amount ?? "0.00",
            amount: rt?.amount ?? "0.00",
            currencyCode: rt?.currencyCode ?? baseCurrency,
          };
        }),
        query,
        opts,
      );
    }

    case "serviceRates": {
      const rows = db.select().from(serviceRates).orderBy(asc(serviceRates.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          sourceId: r.serviceSourceId,
          rate: r.amount,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "tasks": {
      const rows = db.select().from(tasks).orderBy(asc(tasks.name), asc(tasks.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name,
          rate: r.rateAmount,
          amount: r.rateAmount,
          currencyCode: baseCurrency,
        })),
        query,
        opts,
      );
    }

    case "timeEntries": {
      const rows = db
        .select()
        .from(timeEntries)
        .where(
          ownerSql(opts, {
            client: timeEntries.clientSourceId,
            invoice: timeEntries.invoiceSourceId,
            project: timeEntries.projectSourceId,
            raw: timeEntries.rawJson,
          }),
        )
        .orderBy(desc(timeEntries.startedAt), desc(timeEntries.id))
        .all();
      const names = timeEntryNames(db);
      return applyCommonFilters(
        rows.map((r) => formatTimeEntryRow(r, names)),
        query,
        opts,
      );
    }

    case "bills": {
      const rows = db.select().from(bills).orderBy(desc(bills.issueDate), desc(bills.id)).all();
      const lines = db.select().from(billLines).all();
      const linesByBill = new Map<string, Array<typeof billLines.$inferSelect>>();
      for (const l of lines) {
        const list = linesByBill.get(l.billSourceId) ?? [];
        list.push(l);
        linesByBill.set(l.billSourceId, list);
      }
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.billNumber || r.notes || `Bill ${r.sourceId}`,
          sourceNumber: r.billNumber,
          balance: r.outstandingAmount,
          lines: linesByBill.get(r.sourceId) ?? [],
        })),
        query,
        opts,
      );
    }

    case "billLines": {
      const rows = db.select().from(billLines).orderBy(asc(billLines.id)).all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "billPayments": {
      const rows = db
        .select()
        .from(billPayments)
        .orderBy(desc(billPayments.date), desc(billPayments.id))
        .all();
      // A stored payment that pays no bill (#257) says why, until it is linked or kept as a
      // Supplier Credit: Bills → Payments to review lists these.
      const toReview = new Map(
        billPaymentsToReview(db, loadReportBusinessInfo(db).baseCurrency).map((p) => [
          p.sourceId,
          p,
        ]),
      );
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.note || r.type || "Bill Payment",
          issueDate: r.date,
          needsReview: toReview.has(r.sourceId),
          reviewProblem: toReview.get(r.sourceId)?.problem ?? null,
          reviewReason: toReview.get(r.sourceId)?.reason ?? null,
        })),
        query,
        opts,
      );
    }

    case "billVendors": {
      const rows = db
        .select()
        .from(billVendors)
        .orderBy(asc(billVendors.name), desc(billVendors.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name,
          organization: r.name,
        })),
        query,
        opts,
      );
    }

    case "creditNotes": {
      // A client's credits: only theirs, and only their lines.
      const owner = ownerSql(opts, { client: creditNotes.clientSourceId });
      const rows = db
        .select()
        .from(creditNotes)
        .where(owner)
        .orderBy(desc(creditNotes.date), desc(creditNotes.id))
        .all();
      const lines = db
        .select()
        .from(creditNoteLines)
        .where(
          owner
            ? inJsonArray(
                creditNoteLines.creditNoteSourceId,
                rows.map((r) => r.sourceId),
              )
            : undefined,
        )
        .all();
      const linesByCredit = new Map<string, Array<typeof creditNoteLines.$inferSelect>>();
      for (const l of lines) {
        const list = linesByCredit.get(l.creditNoteSourceId) ?? [];
        list.push(l);
        linesByCredit.set(l.creditNoteSourceId, list);
      }
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.description || r.creditNumber || r.sourceId,
          sourceNumber: r.creditNumber,
          issueDate: r.date,
          balance: r.remainingAmount,
          lines: linesByCredit.get(r.sourceId) ?? [],
        })),
        query,
        opts,
      );
    }

    case "creditNoteLines": {
      const rows = db.select().from(creditNoteLines).orderBy(asc(creditNoteLines.id)).all();
      return applyCommonFilters(rows, query, { ...opts, visibilityState: "all" });
    }

    case "journalEntryAccounts": {
      ensureDefaultChartOfAccounts(db, loadReportBusinessInfo(db).baseCurrency);
      const rows = db
        .select()
        .from(journalEntryAccounts)
        .orderBy(asc(journalEntryAccounts.accountNumber), asc(journalEntryAccounts.id))
        .all();
      const subs = db
        .select()
        .from(journalEntrySubAccounts)
        .orderBy(asc(journalEntrySubAccounts.subAccountNumber), asc(journalEntrySubAccounts.id))
        .all();
      const subsByParent = new Map<string, Array<typeof journalEntrySubAccounts.$inferSelect>>();
      for (const sub of subs) {
        if (!sub.parentAccountSourceId) continue;
        const list = subsByParent.get(sub.parentAccountSourceId) ?? [];
        list.push(sub);
        subsByParent.set(sub.parentAccountSourceId, list);
      }
      // Which posting roles each account is the default for, and which it also fits (when several
      // accounts fit a role the Chart of Accounts warns that the choice is ambiguous).
      const roleDefault = new Map<string, string[]>();
      const roleAlsoFits = new Map<string, string[]>();
      for (const r of accountRoleSummary(db)) {
        r.candidates.forEach((c, i) => {
          const into = i === 0 ? roleDefault : roleAlsoFits;
          into.set(c.sourceId, [...(into.get(c.sourceId) ?? []), r.label]);
        });
      }
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.accountName || r.name,
          sourceNumber: r.accountNumber,
          type: r.accountType,
          amount: r.balance,
          ...chartFlags(r.rawJson),
          subAccounts: (subsByParent.get(r.sourceId) ?? []).map((sub) => ({
            ...sub,
            ...chartFlags(sub.rawJson),
          })),
          defaultFor: roleDefault.get(r.sourceId) ?? [],
          alsoFits: roleAlsoFits.get(r.sourceId) ?? [],
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "journalEntrySubAccounts": {
      const rows = db
        .select()
        .from(journalEntrySubAccounts)
        .orderBy(asc(journalEntrySubAccounts.subAccountNumber), asc(journalEntrySubAccounts.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name,
          sourceNumber: r.subAccountNumber,
          type: r.accountType,
          amount: r.balance,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "journalEntryDetails": {
      const rows = db
        .select()
        .from(journalEntryDetails)
        .orderBy(desc(journalEntryDetails.userEnteredDate), desc(journalEntryDetails.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name || r.description || r.accountName,
          sourceNumber: r.accountNumber,
          issueDate: r.userEnteredDate,
          type: r.detailType,
          amount: r.debitAmount ?? r.creditAmount ?? r.balance,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "manualJournalEntries": {
      const rows = db
        .select()
        .from(manualJournalEntries)
        .orderBy(desc(manualJournalEntries.userEnteredDate), desc(manualJournalEntries.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.name || r.description || r.sourceId,
          issueDate: r.userEnteredDate,
          amount: r.totalDebit,
        })),
        query,
        opts,
      );
    }

    case "invoiceProfiles":
    case "recurringProfiles": {
      const rows = db
        .select()
        .from(recurringProfiles)
        .where(ownerSql(opts, { client: recurringProfiles.clientSourceId }))
        .orderBy(desc(recurringProfiles.createDate), desc(recurringProfiles.id))
        .all();
      // The date each template last issued an invoice (null before its first).
      const lastIssued = new Map(
        db
          .select({
            profile: recurringRuns.profileSourceId,
            last: sql<string>`max(${recurringRuns.issueDate})`,
          })
          .from(recurringRuns)
          .where(sql`${recurringRuns.invoiceSourceId} IS NOT NULL`)
          .groupBy(recurringRuns.profileSourceId)
          .all()
          .map((r) => [r.profile, r.last] as const),
      );
      // Invoices it issued with an AutoPay retry still to run: pausing doesn't stop those (#842).
      const pendingRetries = new Map<string, number>();
      for (const r of db
        .select({ profile: recurringRuns.profileSourceId })
        .from(recurringRuns)
        .innerJoin(
          autobillRetries,
          eq(autobillRetries.invoiceSourceId, recurringRuns.invoiceSourceId),
        )
        .where(inArray(autobillRetries.status, ["scheduled", "running"]))
        .all())
        pendingRetries.set(r.profile, (pendingRetries.get(r.profile) ?? 0) + 1);
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          title: r.description || r.profileNumber || r.sourceId,
          sourceNumber: r.profileNumber,
          issueDate: r.createDate,
          dueDate: r.nextDate,
          lastIssueDate: lastIssued.get(r.sourceId) ?? null,
          pendingAutoPayRetries: pendingRetries.get(r.sourceId) ?? 0,
        })),
        query,
        opts,
      );
    }

    case "retainers": {
      const rows = db
        .select()
        .from(retainers)
        .orderBy(desc(retainers.startDate), desc(retainers.id))
        .all();
      // Each retainer's current period and what it has drawn down (src/server/repositories/retainer-usage.ts).
      const periods = retainerPeriodsWithUsage(db, businessToday(loadReportBusinessInfo(db)));
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          issueDate: r.startDate,
          dueDate: r.nextIssueDate,
          currentPeriod: currentRetainerPeriod(periods.get(r.sourceId)),
        })),
        query,
        opts,
      );
    }

    case "bankConnections": {
      const rows = db.select().from(bankConnections).orderBy(asc(bankConnections.id)).all();
      return applyCommonFilters(
        rows.map(bankConnectionRow).map((r) => ({
          ...r,
          title: r.accountName || r.institutionName,
          amount: r.balance,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "bankTransactions": {
      const rows = db
        .select()
        .from(bankTransactions)
        .orderBy(desc(bankTransactions.date), desc(bankTransactions.id))
        .all();
      return applyCommonFilters(
        rows.map((r) => bankTransactionListRow(db, r, opts?.visibleMatch)),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "users": {
      const rows = db.select().from(users).orderBy(asc(users.id)).all();
      return applyCommonFilters(
        rows.map(withSafeRaw).map((r) => ({
          ...r,
          title: [r.firstName, r.lastName].filter(Boolean).join(" ") || r.email || r.sourceId,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "businessMemberships":
    case "memberships": {
      const rows = db.select().from(memberships).orderBy(asc(memberships.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          sourceId: String(r.id),
          title: r.role || "owner",
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "businesses": {
      const rows = db.select().from(businesses).orderBy(asc(businesses.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({ ...r, title: r.name })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "businessSettings": {
      const rows = db.select().from(businessSettings).orderBy(asc(businessSettings.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({
          ...r,
          sourceId: r.businessSourceId ?? String(r.id),
          title: r.companyName,
        })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    case "accounts": {
      const rows = db.select().from(accounts).orderBy(asc(accounts.id)).all();
      return applyCommonFilters(
        rows.map((r) => ({ ...r, title: r.name })),
        query,
        { ...opts, visibilityState: "all" },
      );
    }

    default: {
      const rows = db
        .select()
        .from(businessResources)
        .where(
          and(
            eq(businessResources.endpointId, resource),
            ownerSql(opts, {
              client: businessResources.clientSourceId,
              invoice: businessResources.invoiceSourceId,
            }),
            // One record's entries (applyCommonFilters decides; this only skips the rest).
            opts?.entitySourceId
              ? sql`(${businessResources.invoiceSourceId} = ${String(opts.entitySourceId)} or instr(${businessResources.rawJson}, ${String(opts.entitySourceId)}) > 0)`
              : undefined,
          ),
        )
        .orderBy(desc(businessResources.updatedAt))
        .all();
      return applyCommonFilters(rows, query, opts);
    }
  }
}

/** Client display names by source id (organization, else contact name, else email), loaded once. */
function clientNameLookup(db: DatabaseClient) {
  let clientNames: Map<string, string> | null = null;
  return (id: string | null | undefined): string | null => {
    if (!id) return null;
    clientNames ??= new Map(
      db
        .select({
          sourceId: clients.sourceId,
          organization: clients.organization,
          firstName: clients.firstName,
          lastName: clients.lastName,
          email: clients.email,
        })
        .from(clients)
        .all()
        .map((c) => [
          c.sourceId,
          c.organization ||
            [c.firstName, c.lastName].filter(Boolean).join(" ") ||
            c.email ||
            c.sourceId,
        ]),
    );
    return clientNames.get(id) ?? null;
  };
}

/**
 * The project, client and team member names a time entry is listed with. They travel with the entry
 * so a member still sees them when the project isn't in their own project list (an employee taken off
 * a project keeps their time on it), and so a project manager without Team Members access sees who
 * logged the time. `clientName` is the entry's client, or else its project's.
 */
function timeEntryNames(db: DatabaseClient) {
  const projectById = new Map(
    db
      .select({
        sourceId: projects.sourceId,
        title: projects.title,
        clientSourceId: projects.clientSourceId,
        internal: projects.internal,
      })
      .from(projects)
      .all()
      .map((p) => [p.sourceId, p]),
  );
  const clientName = clientNameLookup(db);
  let team: ReturnType<typeof teamNames> | null = null;
  return (entry: {
    projectSourceId: string | null;
    clientSourceId: string | null;
    identitySourceId?: string | null;
  }) => {
    const project = entry.projectSourceId ? projectById.get(entry.projectSourceId) : undefined;
    const clientId = entry.clientSourceId || project?.clientSourceId || null;
    team ??= teamNames(db);
    return {
      projectName: project?.title ?? null,
      projectClientSourceId: project?.clientSourceId ?? null,
      projectInternal: Boolean(project?.internal),
      clientName: clientName(clientId),
      memberName: team.nameOf(entry.identitySourceId),
    };
  };
}

/** Names a project is listed with: its client, its manager and its team (names only). */
function projectNames(db: DatabaseClient) {
  const clientName = clientNameLookup(db);
  const team = teamNames(db);
  return (p: {
    sourceId: string;
    clientSourceId: string | null;
    projectManagerId: string | null;
  }) => ({
    clientName: clientName(p.clientSourceId),
    projectManagerName: team.nameOf(p.projectManagerId),
    team: team.teamOf(p.sourceId, p.projectManagerId),
  });
}

/**
 * Resolves a single `client_contacts` row. Because every client's primary contact shares
 * `source_id = "primary"` (and imported contacts may share ids across clients), an ambiguous
 * `sourceId` requires an explicit `clientSourceId` so reads and writes always target one row.
 */
function findClientContact(db: DatabaseClient, sourceId: string, lookup?: ResourceLookupOptions) {
  const explicitClient = lookup?.clientSourceId?.trim() || null;
  const fallbackClient = lookup?.bodyClientSourceId?.trim() || null;
  if (sourceId === "primary") {
    const clientId = explicitClient ?? fallbackClient;
    if (!clientId) return undefined;
    return db
      .select()
      .from(clientContacts)
      .where(
        and(eq(clientContacts.clientSourceId, clientId), eq(clientContacts.sourceId, sourceId)),
      )
      .get();
  }
  const rows = db
    .select()
    .from(clientContacts)
    .where(eq(clientContacts.sourceId, sourceId))
    .limit(2)
    .all();
  if (rows.length > 1) {
    const clientId = explicitClient ?? fallbackClient;
    if (!clientId) return undefined;
    return db
      .select()
      .from(clientContacts)
      .where(
        and(eq(clientContacts.clientSourceId, clientId), eq(clientContacts.sourceId, sourceId)),
      )
      .get();
  }
  const row = rows[0];
  if (!row) return undefined;
  if (explicitClient && row.clientSourceId !== explicitClient) return undefined;
  return row;
}

export function getResource(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  lookup?: ResourceLookupOptions,
) {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  switch (resource) {
    case "clients": {
      const client = db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
      if (!client) return undefined;
      const contacts = db
        .select()
        .from(clientContacts)
        .where(eq(clientContacts.clientSourceId, sourceId))
        .all();
      return { ...client, contacts };
    }
    case "clientContacts":
      return findClientContact(db, sourceId, lookup);
    case "sentEmails":
      return db.select().from(sentEmails).where(eq(sentEmails.sourceId, sourceId)).get();
    case "invoices": {
      const inv = db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
      if (!inv) return undefined;
      const lines = db
        .select()
        .from(invoiceLines)
        .where(eq(invoiceLines.invoiceSourceId, sourceId))
        .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
        .all();
      const invPayments = db
        .select()
        .from(payments)
        .where(
          and(eq(payments.invoiceSourceId, sourceId), sql`${payments.visibilityState} IS NOT 1`),
        )
        .orderBy(desc(payments.date), desc(payments.id))
        .all();
      return formatInvoiceRow(inv, lines, invPayments, baseCurrency);
    }
    case "invoiceLines":
      return db.select().from(invoiceLines).where(eq(invoiceLines.sourceId, sourceId)).get();
    case "paymentOptions":
    case "invoicePaymentOptions": {
      const cleanId = sourceId.replace(/^invoices:/, "");
      return db
        .select()
        .from(invoicePaymentOptions)
        .where(eq(invoicePaymentOptions.invoiceSourceId, cleanId))
        .get();
    }
    case "estimates": {
      const est = db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get();
      if (!est) return undefined;
      const lines = db
        .select()
        .from(estimateLines)
        .where(eq(estimateLines.estimateSourceId, sourceId))
        .orderBy(asc(estimateLines.position), asc(estimateLines.id))
        .all();
      return formatEstimateRow(est, lines, baseCurrency);
    }
    case "estimateLines":
      return db.select().from(estimateLines).where(eq(estimateLines.sourceId, sourceId)).get();
    case "payments":
      return db.select().from(payments).where(eq(payments.sourceId, sourceId)).get();
    case "onlinePaymentOrders":
      return db
        .select()
        .from(onlinePaymentOrders)
        .where(eq(onlinePaymentOrders.sourceId, sourceId))
        .get();
    case "checkoutLinks":
      return db.select().from(checkoutLinks).where(eq(checkoutLinks.sourceId, sourceId)).get();
    case "otherIncome":
    case "otherIncomes":
      return db.select().from(otherIncomes).where(eq(otherIncomes.sourceId, sourceId)).get();
    case "expenses": {
      const exp = db.select().from(expenses).where(eq(expenses.sourceId, sourceId)).get();
      if (!exp) return undefined;
      const category = exp.categorySourceId
        ? db
            .select()
            .from(expenseCategories)
            .where(eq(expenseCategories.sourceId, exp.categorySourceId))
            .get()
        : undefined;
      const taxesRows = db
        .select()
        .from(expenseTaxes)
        .where(eq(expenseTaxes.expenseSourceId, sourceId))
        .orderBy(asc(expenseTaxes.slot))
        .all();
      const attachments = db
        .select()
        .from(expenseAttachments)
        .where(eq(expenseAttachments.expenseSourceId, sourceId))
        .all();
      // The stored amount is the total paid; the subtotal is what is left after the expense's taxes.
      const expCurrency = exp.currencyCode || loadReportBusinessInfo(db).baseCurrency;
      const taxMinor = taxesRows.reduce((s, t) => s + minorOf(t.taxAmount, expCurrency), 0);
      return {
        ...exp,
        subtotalAmount: formatCurrencyMinor(
          minorOf(exp.amount, expCurrency) - taxMinor,
          expCurrency,
        ),
        categoryName: category?.category ?? null,
        category_name: category?.category ?? null,
        category: category ?? null,
        taxes: taxesRows,
        attachments,
      };
    }
    case "expenseCategories":
      return db
        .select()
        .from(expenseCategories)
        .where(eq(expenseCategories.sourceId, sourceId))
        .get();
    case "expenseAttachments":
      return db
        .select()
        .from(expenseAttachments)
        .where(eq(expenseAttachments.sourceId, sourceId))
        .get();
    case "files":
      return db.select().from(files).where(eq(files.sourceId, sourceId)).get();
    case "items": {
      const item = db.select().from(items).where(eq(items.sourceId, sourceId)).get();
      if (!item) return undefined;
      return {
        ...item,
        ...stockFields(item),
        title: item.name || item.description || item.sourceId,
        amount: item.unitCostAmount,
        currencyCode: item.unitCostCurrencyCode || baseCurrency,
      };
    }
    case "taxes":
      return db.select().from(taxes).where(eq(taxes.sourceId, sourceId)).get();
    case "projects": {
      const proj = db.select().from(projects).where(eq(projects.sourceId, sourceId)).get();
      if (!proj) return undefined;
      const unbilled = valueUnbilledTime(db, (te) => te.projectSourceId === sourceId).byProject.get(
        sourceId,
      );
      const projServices = db
        .select()
        .from(projectServices)
        .where(eq(projectServices.projectSourceId, sourceId))
        .all();
      return {
        ...proj,
        ...projectNames(db)(proj),
        amount:
          proj.fixedPriceAmount ?? proj.flatRate ?? proj.rateAmount ?? proj.billedAmount ?? "0.00",
        status: proj.complete
          ? "complete"
          : proj.active === false
            ? "archived"
            : proj.billedStatus || "active",
        visibilityState: projectVisibility(proj),
        unbilledSeconds: unbilled?.seconds ?? 0,
        unbilledAmount: unbilled?.amount ?? 0,
        ...(projectTimeTotals(db, sourceId).get(sourceId) ?? NO_PROJECT_TIME),
        services: projServices,
        // Services & Rates: each service's unbilled and billed amounts (#609).
        serviceAmounts: projectServiceAmounts(db, sourceId),
      };
    }
    case "services": {
      const svc = db.select().from(services).where(eq(services.sourceId, sourceId)).get();
      if (!svc) return undefined;
      const rateRow = db
        .select()
        .from(serviceRates)
        .where(eq(serviceRates.serviceSourceId, sourceId))
        .get();
      return {
        ...svc,
        ...serviceExtras(svc.rawJson),
        title: svc.name,
        rate: rateRow?.amount ?? "0.00",
        amount: rateRow?.amount ?? "0.00",
        currencyCode: rateRow?.currencyCode ?? baseCurrency,
      };
    }
    case "serviceRates": {
      const cleanId = sourceId.replace(/^services:/, "");
      return db.select().from(serviceRates).where(eq(serviceRates.serviceSourceId, cleanId)).get();
    }
    case "tasks": {
      const task = db.select().from(tasks).where(eq(tasks.sourceId, sourceId)).get();
      if (!task) return undefined;
      return {
        ...task,
        title: task.name,
        rate: task.rateAmount,
        amount: task.rateAmount,
        currencyCode: baseCurrency,
      };
    }
    case "timeEntries": {
      const entry = db.select().from(timeEntries).where(eq(timeEntries.sourceId, sourceId)).get();
      return entry ? { ...entry, ...timeEntryNames(db)(entry) } : undefined;
    }
    case "bills": {
      const bill = db.select().from(bills).where(eq(bills.sourceId, sourceId)).get();
      if (!bill) return undefined;
      const lines = db.select().from(billLines).where(eq(billLines.billSourceId, sourceId)).all();
      const bPayments = db
        .select()
        .from(billPayments)
        .where(eq(billPayments.billSourceId, sourceId))
        .all();
      return { ...bill, lines, payments: bPayments };
    }
    case "billPayments":
      return db.select().from(billPayments).where(eq(billPayments.sourceId, sourceId)).get();
    case "billVendors":
      return db.select().from(billVendors).where(eq(billVendors.sourceId, sourceId)).get();
    case "creditNotes": {
      const cn = db.select().from(creditNotes).where(eq(creditNotes.sourceId, sourceId)).get();
      if (!cn) return undefined;
      const lines = db
        .select()
        .from(creditNoteLines)
        .where(eq(creditNoteLines.creditNoteSourceId, sourceId))
        .orderBy(asc(creditNoteLines.id))
        .all();
      return { ...cn, lines };
    }
    case "journalEntryAccounts": {
      const acct = db
        .select()
        .from(journalEntryAccounts)
        .where(eq(journalEntryAccounts.sourceId, sourceId))
        .get();
      if (!acct) return undefined;
      const subAccounts = db
        .select()
        .from(journalEntrySubAccounts)
        .where(eq(journalEntrySubAccounts.parentAccountSourceId, sourceId))
        .orderBy(asc(journalEntrySubAccounts.subAccountNumber))
        .all();
      return { ...acct, subAccounts };
    }
    case "journalEntrySubAccounts":
      return db
        .select()
        .from(journalEntrySubAccounts)
        .where(eq(journalEntrySubAccounts.sourceId, sourceId))
        .get();
    case "journalEntryDetails":
      return db
        .select()
        .from(journalEntryDetails)
        .where(eq(journalEntryDetails.sourceId, sourceId))
        .get();
    case "manualJournalEntries":
      return db
        .select()
        .from(manualJournalEntries)
        .where(eq(manualJournalEntries.sourceId, sourceId))
        .get();
    case "invoiceProfiles":
    case "recurringProfiles":
      return db
        .select()
        .from(recurringProfiles)
        .where(eq(recurringProfiles.sourceId, sourceId))
        .get();
    case "retainers": {
      const r = db.select().from(retainers).where(eq(retainers.sourceId, sourceId)).get();
      if (!r) return r;
      // Every period, newest first, with the time drawn down in each (no rollover between them).
      const periods =
        retainerPeriodsWithUsage(db, businessToday(loadReportBusinessInfo(db)), [sourceId]).get(
          sourceId,
        ) ?? [];
      return { ...r, periods, currentPeriod: currentRetainerPeriod(periods) };
    }
    case "bankConnections": {
      const row = db
        .select()
        .from(bankConnections)
        .where(eq(bankConnections.sourceId, sourceId))
        .get();
      return row ? bankConnectionRow(row) : undefined;
    }
    case "bankTransactions": {
      const row = db
        .select()
        .from(bankTransactions)
        .where(eq(bankTransactions.sourceId, sourceId))
        .get();
      return row ? bankTransactionListRow(db, row) : undefined;
    }
    // Never fall back to some other record when the ID is not found: callers use
    // getResource as an existence check before writing.
    case "users": {
      const row = db.select().from(users).where(eq(users.sourceId, sourceId)).get();
      return row ? withSafeRaw(row) : undefined;
    }
    case "businessMemberships":
    case "memberships": {
      const id = Number(sourceId);
      return Number.isInteger(id) && id > 0
        ? db.select().from(memberships).where(eq(memberships.id, id)).get()
        : undefined;
    }
    case "businesses":
      return db.select().from(businesses).where(eq(businesses.sourceId, sourceId)).get();
    case "businessSettings":
      return db
        .select()
        .from(businessSettings)
        .where(eq(businessSettings.businessSourceId, sourceId))
        .get();
    case "accounts":
      return db.select().from(accounts).where(eq(accounts.sourceId, sourceId)).get();
    default:
      return db
        .select()
        .from(businessResources)
        .where(
          and(eq(businessResources.endpointId, resource), eq(businessResources.sourceId, sourceId)),
        )
        .get();
  }
}

export function getRawSourceRecord(db: DatabaseClient, endpointId: string, sourceId: string) {
  const live = isTypedResource(endpointId) ? getResource(db, endpointId, sourceId) : undefined;
  if (live && isRecord(live) && "rawJson" in live && live.rawJson) {
    return {
      endpointId,
      sourceId,
      rawJson: live.rawJson,
    };
  }
  return db
    .select()
    .from(sourceRecords)
    .where(and(eq(sourceRecords.endpointId, endpointId), eq(sourceRecords.sourceId, sourceId)))
    .get();
}

// ----------------------------------------------------------------------------
// Dashboard Summary (multi-currency aggregate used by GET /api/dashboard)
// ----------------------------------------------------------------------------

export type DashboardOptions = {
  /**
   * Calendar year for the period widgets: monthly P&L (this year and the one before), spending by
   * category, the expense totals and unbilled time. Default: the current year for P&L, all time for
   * the others.
   */
  year?: number;
  /** Client Access: only records of clients this allows are counted (records with no client pass). */
  allowClient?: ((clientSourceId: string | null) => boolean) | null;
  /**
   * Which figures the member may see (the routes their permissions open); a figure left out is
   * empty. Default: all of them.
   */
  sees?: Partial<Record<DashboardSource, boolean>>;
};

export type DashboardSource =
  | "clients"
  | "invoices"
  | "estimates"
  | "payments"
  | "expenses"
  | "profitAndLoss"
  | "unbilledTime"
  | "bankConnections"
  | "resources";

/**
 * Every dashboard widget in one call, in one currency: counts and totals, outstanding/overdue with
 * aging, monthly P&L, spending by category, unbilled time and bank connections.
 */
export function summarizeDashboard(
  db: DatabaseClient,
  requestedCurrency?: string,
  options: DashboardOptions = {},
) {
  const biz = loadReportBusinessInfo(db);
  const baseCurrency = biz.baseCurrency;
  const currency = (requestedCurrency?.trim() || baseCurrency).toUpperCase();
  const today = businessToday(biz);
  const sees = (source: DashboardSource) => options.sees?.[source] !== false;
  /** The rows of a source the member may see, or none. */
  const ifSees = <T>(source: DashboardSource, rows: () => T[]): T[] => (sees(source) ? rows() : []);
  const selectedYear = options.year && Number.isInteger(options.year) ? options.year : undefined;
  // Years are fiscal years (identified by the year they start in), so the widgets follow Settings → fiscal year end.
  // The same fiscal year as the reports, its start day included (shared/fiscal-year.ts).
  const fiscal = fiscalStartOf(biz);
  const thisYear = selectedYear ?? fiscalPeriod(today, fiscal).year;
  const selectedRange = selectedYear ? fiscalYearDates(selectedYear, fiscal) : null;
  const inSelectedYear = (date: string | null | undefined) => {
    if (!selectedRange) return true;
    const d = (date ?? "").slice(0, 10);
    return d >= selectedRange.start && d <= selectedRange.end;
  };

  // Only the columns the widgets use: whole rows (their raw and settings JSON) cost seconds in
  // large books.
  const activeClients = ifSees("clients", () =>
    db
      .select({ sourceId: clients.sourceId })
      .from(clients)
      .where(sql`coalesce(${clients.visibilityState}, 0) not in (1, 2)`)
      .all()
      .filter((c) => !options.allowClient || options.allowClient(c.sourceId)),
  );

  // Every invoice that isn't deleted, read once: the active ones (not archived) for the counts, and
  // for what clients owe, and what was invoiced and paid, archived ones too
  // (src/shared/receivables.ts): archiving only tidies the list.
  const undeletedInvoices = ifSees("invoices", () =>
    db
      .select({
        sourceId: invoices.sourceId,
        clientSourceId: invoices.clientSourceId,
        visibilityState: invoices.visibilityState,
        status: invoices.status,
        v3Status: invoices.v3Status,
        displayStatus: invoices.displayStatus,
        paymentStatus: invoices.paymentStatus,
        outstanding: invoices.outstanding,
        amount: invoices.amount,
        paidAmount: invoices.paidAmount,
        currencyCode: invoices.currencyCode,
        dueDate: invoices.dueDate,
        createDate: invoices.createDate,
      })
      .from(invoices)
      .where(sql`coalesce(${invoices.visibilityState}, 0) <> 1`)
      .all()
      .filter((r) => !options.allowClient || options.allowClient(r.clientSourceId ?? null)),
  );
  const activeInvoices = undeletedInvoices.filter((r) => (r.visibilityState ?? 0) !== 2);
  const issuedInvoices = undeletedInvoices.filter((r) => isReceivableInvoice(r));
  const owedInvoices = issuedInvoices.filter((r) => receivableBalance(r) > 0);
  const receivablesIn = (curr: string) =>
    summarizeReceivables(owedInvoices, {
      currency: curr,
      asOf: today,
      defaultCurrency: baseCurrency,
    });

  const activeEstimates = ifSees("estimates", () =>
    db
      .select({
        clientSourceId: estimates.clientSourceId,
        currencyCode: estimates.currencyCode,
        amount: estimates.amount,
      })
      .from(estimates)
      .where(sql`coalesce(${estimates.visibilityState}, 0) not in (1, 2)`)
      .all()
      .filter((r) => !options.allowClient || options.allowClient(r.clientSourceId ?? null)),
  );

  const activePayments = ifSees("payments", () =>
    db
      .select({
        clientSourceId: payments.clientSourceId,
        currencyCode: payments.currencyCode,
        amount: payments.amount,
      })
      .from(payments)
      .where(sql`coalesce(${payments.visibilityState}, 0) not in (1, 2)`)
      .all()
      .filter((r) => !options.allowClient || options.allowClient(r.clientSourceId ?? null)),
  );

  // Expenses: one rule for every expense figure here (expenses.total, byCurrency.expensesTotal and
  // Spending, #660), the Spending widget's: archived ones still count, as in the Expense Report and
  // Profit and Loss (#352), deleted ones don't, in the selected period, each at its cost for profit
  // and loss (its amount less the tax on it that is recoverable), so Spending matches the Profit and
  // Loss widget's Total Expenses.
  const curOf = (c: string | null | undefined) => (c || baseCurrency).toUpperCase();
  const recoverableTaxMinor = loadRecoverableExpenseTaxMinor(db, biz.expenseTaxRecoverable);
  // Personal expenses tracked on a mixed card or account are excluded from Dashboard Spending,
  // matching FreshBooks and Profit & Loss (#1008).
  const undeletedExpenses = ifSees("expenses", () =>
    db
      .select({
        sourceId: expenses.sourceId,
        clientSourceId: expenses.clientSourceId,
        currencyCode: expenses.currencyCode,
        amount: expenses.amount,
        date: expenses.date,
        categorySourceId: expenses.categorySourceId,
        isPersonal: expenses.isPersonal,
      })
      .from(expenses)
      .where(sql`coalesce(${expenses.visibilityState}, 0) <> 1`)
      .all()
      .filter(
        (r) =>
          !r.isPersonal && (!options.allowClient || options.allowClient(r.clientSourceId ?? null)),
      ),
  );
  const periodExpensesAll = undeletedExpenses
    .filter((e) => inSelectedYear(e.date))
    .map((e) => ({
      ...e,
      cost: expenseCost(
        num(e.amount),
        recoverableTaxMinor.get(e.sourceId) ?? 0,
        curOf(e.currencyCode),
      ),
    }));

  const byCurrency: Record<
    string,
    {
      overdue: number;
      outstanding: number;
      draft: number;
      paid: number;
      invoicedTotal: number;
      expensesTotal: number;
      paymentsTotal: number;
    }
  > = {};

  const availableCurrencies = Array.from(
    new Set([
      baseCurrency,
      currency,
      ...activeInvoices.map((i) => curOf(i.currencyCode)),
      ...issuedInvoices.map((i) => curOf(i.currencyCode)),
      ...undeletedExpenses.map((e) => curOf(e.currencyCode)),
      ...activePayments.map((p) => curOf(p.currencyCode)),
    ]),
  ).sort();

  for (const curr of availableCurrencies) {
    const currInvs = activeInvoices.filter((i) => curOf(i.currencyCode) === curr);
    const currIssued = issuedInvoices.filter((i) => curOf(i.currencyCode) === curr);
    const currExps = periodExpensesAll.filter((e) => curOf(e.currencyCode) === curr);
    const currPays = activePayments.filter((p) => curOf(p.currencyCode) === curr);

    const owed = receivablesIn(curr);
    let draft = 0;
    let paid = 0;
    let invoicedTotal = 0;

    for (const inv of currInvs) {
      const isDraft =
        inv.status === "draft" || inv.v3Status === "draft" || inv.displayStatus === "draft";
      if (isDraft) draft = addMoney(draft, num(inv.outstanding) || num(inv.amount));
    }
    for (const inv of currIssued) {
      const amt = num(inv.amount);
      const out = num(inv.outstanding);
      invoicedTotal = addMoney(invoicedTotal, amt);
      paid = addMoney(paid, num(inv.paidAmount ?? Math.max(0, amt - out)));
    }

    byCurrency[curr] = {
      overdue: owed.overdue,
      outstanding: owed.total,
      draft: round2(draft, curr),
      paid: round2(paid, curr),
      invoicedTotal: round2(invoicedTotal, curr),
      expensesTotal: sumMoney(currExps.map((e) => e.cost)),
      paymentsTotal: sumMoney(currPays.map((p) => num(p.amount))),
    };
  }

  const currInvoices = activeInvoices.filter((i) => curOf(i.currencyCode) === currency);
  const currEstimates = activeEstimates.filter((e) => curOf(e.currencyCode) === currency);
  const currPayments = activePayments.filter((p) => curOf(p.currencyCode) === currency);
  const emptyTotals = {
    overdue: 0,
    outstanding: 0,
    draft: 0,
    paid: 0,
    invoicedTotal: 0,
    expensesTotal: 0,
    paymentsTotal: 0,
  };
  byCurrency[currency] ??= emptyTotals;

  // Aging buckets (days past due, against today in the business timezone) in the selected currency
  const aging = receivablesIn(currency).aging;
  const bucketTotals = {
    "0-30": aging["1-30"],
    "31-60": aging["31-60"],
    "61-90": aging["61-90"],
    "91+": aging["91+"],
  };

  const outstandingInvoices = {
    totalOutstanding: byCurrency[currency].outstanding,
    totalOverdue: byCurrency[currency].overdue,
    totalDraft: byCurrency[currency].draft,
    agingBuckets: [
      { label: "1-30 Days", key: "0-30", amount: round2(bucketTotals["0-30"], currency) },
      { label: "31-60 Days", key: "31-60", amount: round2(bucketTotals["31-60"], currency) },
      { label: "61-90 Days", key: "61-90", amount: round2(bucketTotals["61-90"], currency) },
      { label: "91+ Days", key: "91+", amount: round2(bucketTotals["91+"], currency) },
    ],
  };

  // Monthly Profit & Loss for the selected fiscal year and the one before, straight from the
  // Profit and Loss report (accrual and cash), so the dashboard chart and the report can't drift:
  // the cash side includes refunds of sales credit notes at their net (#213) and leaves out
  // overpayments. It sums the whole business's books, so it's empty for a member whose Client
  // Access hides clients (as the Profit and Loss report is refused for them).
  // Empty too for a member who can't run the Profit and Loss report.
  const showPnl = !options.allowClient && sees("profitAndLoss");
  const pnlThisYear = showPnl ? monthlyProfitLoss(db, thisYear, currency) : [];
  const pnlLastYear = showPnl ? monthlyProfitLoss(db, thisYear - 1, currency) : [];

  // Top Spending Categories in selected currency
  const categories = db.select().from(expenseCategories).all();
  const catById = new Map(categories.map((c) => [c.sourceId, c]));
  // A sub-category counts under its parent, as the Profit and Loss report and FreshBooks' Spending
  // widget group them (#566).
  const parentOf = (id: string) => {
    const c = catById.get(id);
    return c?.parentSourceId && catById.has(c.parentSourceId) ? catById.get(c.parentSourceId)! : c;
  };
  const catSums = new Map<string, { categoryId: string; categoryName: string; amount: number }>();

  // The selected period's expenses in the currency, archived ones included (see undeletedExpenses).
  const periodExpenses = periodExpensesAll.filter((e) => curOf(e.currencyCode) === currency);
  for (const exp of periodExpenses) {
    // Every uncategorized source shares one slice (#315): no category, or a category named
    // Uncategorized / Uncategorized Expenses.
    const parent = exp.categorySourceId ? parentOf(exp.categorySourceId) : undefined;
    const named = parent ? (parent.category ?? "Uncategorized") : undefined;
    const uncategorized = !named || isUncategorizedName(named);
    const catId = uncategorized ? "uncategorized" : parent!.sourceId;
    const catName = uncategorized ? UNCATEGORIZED_LABEL : (named ?? UNCATEGORIZED_LABEL);
    const entry = catSums.get(catId) ?? { categoryId: catId, categoryName: catName, amount: 0 };
    entry.amount = addMoney(entry.amount, exp.cost);
    catSums.set(catId, entry);
  }

  const totalSpending = sumMoney(periodExpenses.map((e) => e.cost));
  const spendingByCategory = Array.from(catSums.values())
    .sort((a, b) => b.amount - a.amount)
    .map((item) => ({
      categoryId: item.categoryId,
      categoryName: item.categoryName,
      amount: round2(item.amount, currency),
      percentage: totalSpending > 0 ? round2((item.amount / totalSpending) * 100) : 0,
    }));

  // Unbilled Time: the same figure (and rate rule) as the dashboard card and the reports.
  const unbilledTime = sees("unbilledTime")
    ? summarizeUnbilledTime(
        db,
        options.allowClient
          ? { year: selectedYear, currency, allowClient: options.allowClient }
          : { year: selectedYear, currency },
      )
    : emptyUnbilledTime(db, currency);

  const bankConnectionsRows = ifSees("bankConnections", () =>
    db.select().from(bankConnections).all().map(bankConnectionRow),
  );

  return {
    currency,
    /** The year of `profitAndLoss.months`; also filters spending and unbilled time when requested. */
    year: thisYear,
    availableCurrencies,
    clients: { count: activeClients.length },
    invoices: {
      count: currInvoices.length,
      total: sumMoney(currInvoices.map((i) => num(i.amount))),
    },
    estimates: {
      count: currEstimates.length,
      total: sumMoney(currEstimates.map((e) => num(e.amount))),
    },
    payments: {
      count: currPayments.length,
      total: sumMoney(currPayments.map((p) => num(p.amount))),
    },
    // The selected period's, as Spending counts them (#660).
    expenses: {
      count: periodExpenses.length,
      total: totalSpending,
    },
    byCurrency,
    outstandingInvoices,
    profitAndLoss: {
      [String(thisYear)]: pnlThisYear,
      [String(thisYear - 1)]: pnlLastYear,
      months: pnlThisYear,
    },
    spendingByCategory,
    unbilledTime,
    bankConnections: bankConnectionsRows,
    resources: ifSees("resources", () =>
      db
        .select({
          endpointId: sourceRecords.endpointId,
          count: sql<number>`count(*)`,
        })
        .from(sourceRecords)
        .groupBy(sourceRecords.endpointId)
        .all(),
    ),
  };
}

// ----------------------------------------------------------------------------
// Next Sequential ID & Document Number Generators
// ----------------------------------------------------------------------------

/** 20 random base-36 characters (about 100 bits). */
function randomSlugSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join("");
}

/** Next sequential numeric source ID for a table (max + 1, starting at 1). */
/**
 * The next id for a new record: one more than the highest id the table has ever had. Deleted rows
 * (time entries are removed, not marked deleted) don't give their id back, so an id names one
 * record for good and its audit history never mixes two records. The highest id handed out is kept
 * in app_meta (`source_id_high_water:<table>`); ids already in use are unchanged.
 */
export function nextNumericSourceId(db: DatabaseClient, table: { sourceId: unknown }): string {
  const row = db
    .select({ max: sql<number>`max(cast(${table.sourceId as never} as integer))` })
    .from(table as never)
    .get() as { max: number | null } | undefined;
  const currentMax = Number(row?.max ?? 0);
  const tableName = getTableName(table as never) as string;
  const key = `source_id_high_water:${tableName}`;
  // Made at start-up (ensureAuthTables); scripts and tests on a bare database may not have it yet.
  db.run(sql`CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)`);
  const mark = db.get<{ value: string | null }>(sql`SELECT value FROM app_meta WHERE key = ${key}`);
  // First use on an install from before the mark: the highest id the audit trail has seen, so ids
  // deleted before the upgrade aren't handed out again either.
  const resourceName = tableName.replaceAll(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
  const highWater = Number(
    mark
      ? mark.value
      : (db.get<{ max: number | null }>(
          sql`SELECT max(cast(json_extract(payload_json, '$.audit.sourceId') as integer)) AS max
              FROM app_events WHERE json_extract(payload_json, '$.audit.resource') = ${resourceName}`,
        )?.max ?? 0),
  );
  const next =
    Math.max(
      Number.isFinite(currentMax) ? currentMax : 0,
      Number.isFinite(highWater) ? highWater : 0,
      0,
    ) + 1;
  db.run(
    sql`INSERT INTO app_meta (key, value) VALUES (${key}, ${String(next)})
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  return String(next);
}

/** Default document theme colour from business settings (empty when not configured). */
/** The business's date format setting, when one is set; nothing otherwise (documents then use the locale). */
function businessDateFormat(db: DatabaseClient): { date_format?: string } {
  const business = readSettings(db).business as Record<string, unknown> | undefined;
  const format = typeof business?.dateFormat === "string" ? business.dateFormat.trim() : "";
  return format ? { date_format: format } : {};
}

const DOCUMENT_FONTS = ["sans", "serif", "classic", "mono"];
const DOCUMENT_TEMPLATES = ["modern", "classic", "simple"];

/**
 * A document's style as chosen in the editor ("Customize Invoice Style"): only the keys the body sets,
 * validated. Kept in rawJson (where the editor and views read it) and mirrored into presentation.
 */
export function documentStyleFields(body: Record<string, unknown>): {
  accentColor?: string;
  fontFamily?: string;
  templateStyle?: string;
  styleOverride?: boolean;
} {
  const out: {
    accentColor?: string;
    fontFamily?: string;
    templateStyle?: string;
    styleOverride?: boolean;
  } = {};
  // Set by the editor when the style was chosen for this document: it then wins over Settings → Brand.
  if (body.styleOverride === true) out.styleOverride = true;
  const accent = str(body.accentColor ?? body.accent_color);
  if (accent && /^#[0-9a-f]{6}$/i.test(accent)) out.accentColor = accent;
  const font = str(body.fontFamily ?? body.font_family);
  if (font && DOCUMENT_FONTS.includes(font)) out.fontFamily = font;
  const template = str(body.templateStyle ?? body.template_style);
  if (template && DOCUMENT_TEMPLATES.includes(template)) out.templateStyle = template;
  return out;
}

function presentationWithStyle(
  presentation: Record<string, unknown>,
  style: ReturnType<typeof documentStyleFields>,
): Record<string, unknown> {
  return {
    ...presentation,
    ...(style.accentColor ? { theme_primary_color: style.accentColor } : {}),
    ...(style.fontFamily ? { theme_font_name: style.fontFamily } : {}),
    ...(style.templateStyle ? { theme_layout: style.templateStyle } : {}),
  };
}

function defaultThemeColor(db: DatabaseClient): string {
  return (
    db.select({ c: businessSettings.themePrimaryColor }).from(businessSettings).limit(1).get()?.c ??
    ""
  );
}

/** The estimate's links to its invoices, without `invoiceSourceId`. */
function withoutInvoiceLink(value: unknown, invoiceSourceId: string): unknown[] {
  return (Array.isArray(value) ? value : []).filter(
    (link) => !(isRecord(link) && String(link.invoiceid ?? "") === invoiceSourceId),
  );
}

/**
 * The invoice an estimate was converted to was deleted (#509): the estimate is no longer Invoiced
 * and goes back to the status it had (accepted stays accepted), so it can be converted again.
 */
function unlinkConvertedEstimate(
  db: DatabaseClient,
  estimateSourceId: string,
  invoiceSourceId: string,
) {
  const est = db.select().from(estimates).where(eq(estimates.sourceId, estimateSourceId)).get();
  if (!est) return;
  // Still converted if another live invoice came from it.
  const other = db
    .select({ sourceId: invoices.sourceId })
    .from(invoices)
    .where(
      and(
        eq(invoices.estimateSourceId, estimateSourceId),
        ne(invoices.sourceId, invoiceSourceId),
        sql`coalesce(${invoices.visibilityState}, 0) <> 1`,
      ),
    )
    .get();
  if (other) return;
  const raw = isRecord(est.rawJson) ? { ...est.rawJson } : {};
  const before = str(raw.status_before_invoiced);
  const status = est.accepted
    ? "accepted"
    : before && !["invoiced", "deleted"].includes(before)
      ? before
      : "sent";
  const statusInt =
    { draft: 1, sent: 2, viewed: 3, declined: 4, accepted: 5 }[status as "sent"] ?? 2;
  const nowFb = fbTimestamp();
  const logs = Array.isArray(est.auditLogsJson) ? [...est.auditLogsJson] : [];
  logs.push({
    id: logs.length + 1,
    estimateid: Number(estimateSourceId) || estimateSourceId,
    event: "Invoice deleted",
    status: statusInt,
    display_status: status === "draft" ? "draft" : "sent",
    invoiced: false,
    invoiceid: Number(invoiceSourceId) || invoiceSourceId,
    created_at: nowFb,
    ...auditStamp(null, new Date().toISOString()),
  });
  const links = withoutInvoiceLink(est.invoiceIdsJson, invoiceSourceId);
  Object.assign(raw, {
    status: statusInt,
    ui_status: status,
    display_status: status === "draft" ? "draft" : "sent",
    invoiced: false,
    invoices: withoutInvoiceLink(raw.invoices, invoiceSourceId),
    audit_logs: logs,
  });
  delete raw.status_before_invoiced;
  db.update(estimates)
    .set({
      invoiced: false,
      status,
      uiStatus: status,
      v3Status: status,
      displayStatus: status === "draft" ? "draft" : "sent",
      invoiceIdsJson: links,
      auditLogsJson: logs,
      updatedAt: nowFb,
      rawJson: raw,
    })
    .where(eq(estimates.sourceId, estimateSourceId))
    .run();
}

/**
 * A deleted invoice converted from an estimate is restored: the estimate is Invoiced again. Refused
 * (409) when the estimate was converted to another invoice since, as one estimate makes one invoice.
 */
function relinkConvertedEstimate(
  db: DatabaseClient,
  estimateSourceId: string,
  invoiceSourceId: string,
) {
  const est = db.select().from(estimates).where(eq(estimates.sourceId, estimateSourceId)).get();
  if (!est) return;
  const other = db
    .select({ sourceId: invoices.sourceId, invoiceNumber: invoices.invoiceNumber })
    .from(invoices)
    .where(
      and(
        eq(invoices.estimateSourceId, estimateSourceId),
        ne(invoices.sourceId, invoiceSourceId),
        sql`coalesce(${invoices.visibilityState}, 0) <> 1`,
      ),
    )
    .get();
  if (other)
    throw httpError(
      409,
      `This invoice can't be restored: its estimate was converted again, to invoice ${other.invoiceNumber ?? other.sourceId}. Delete that invoice first.`,
    );
  if (est.invoiced) return;
  const raw = isRecord(est.rawJson) ? { ...est.rawJson } : {};
  const link = { invoiceid: Number(invoiceSourceId) || invoiceSourceId, status: 1, vis_state: 0 };
  const links = [...withoutInvoiceLink(est.invoiceIdsJson, invoiceSourceId), link];
  if (est.uiStatus && est.uiStatus !== "invoiced") raw.status_before_invoiced = est.uiStatus;
  Object.assign(raw, {
    status: 6,
    ui_status: "invoiced",
    invoiced: true,
    invoices: [...withoutInvoiceLink(raw.invoices, invoiceSourceId), link],
  });
  db.update(estimates)
    .set({
      invoiced: true,
      status: "invoiced",
      uiStatus: "invoiced",
      v3Status: "invoiced",
      invoiceIdsJson: links,
      updatedAt: fbTimestamp(),
      rawJson: raw,
    })
    .where(eq(estimates.sourceId, estimateSourceId))
    .run();
}

/** Why an accepted or converted estimate's status can't be changed by hand (#509). */
function estimateStatusLockedMessage(invoiced: boolean): string {
  return invoiced
    ? "This estimate was converted to an invoice, so its status follows the invoice. Delete the invoice first to change it."
    : "This estimate was accepted and can't be marked as sent or declined. Duplicate it to start again, or edit its lines (it returns to Sent).";
}

/** What an estimate's lines charge (names, quantities, rates, amounts and taxes), to tell a changed offer. */
function estimateLinesFingerprint(
  lines: ReadonlyArray<Record<string, unknown>> | ReadonlyArray<object>,
  currency: string,
): string {
  return JSON.stringify(
    (lines as ReadonlyArray<Record<string, unknown>>).map((l) => [
      (str(l.name) ?? "Item").toLowerCase(),
      num(l.qty ?? l.quantity),
      num(l.unitCost ?? l.unitCostAmount),
      minorOf(l.lineSubtotal ?? l.amount, currency),
      num(l.taxRate1),
      num(l.taxRate2),
    ]),
  );
}

/**
 * An estimate's Valid Until date from a request body (FreshBooks' API calls it due_date; the editor
 * sends dueDate): undefined when not sent, null to clear, else a real YYYY-MM-DD day.
 */
function estimateValidUntilFromBody(body: Body): string | null | undefined {
  const value = body.dueDate ?? body.due_date ?? body.validUntil;
  if (value === undefined) return undefined;
  const v = str(value);
  if (!v) return null;
  if (!isRealIsoDay(v.slice(0, 10))) throw httpError(400, invalidDateMessage(v));
  return v.slice(0, 10);
}

/** The next invoice number: the last one's trailing digits plus one (src/server/repositories/document-numbers.ts). */
export function nextInvoiceNumber(db: DatabaseClient): string {
  return nextDocumentNumber(db, "invoices");
}

/** The next estimate number: the last one's trailing digits plus one (EST-100 → EST-101). */
export function nextEstimateNumber(db: DatabaseClient): string {
  return nextDocumentNumber(db, "estimates");
}

/** The next credit's number: the last one's trailing digits plus one (CN-0100 → CN-0101). */
function nextCreditNumber(db: DatabaseClient): string {
  return nextDocumentNumber(db, "creditNotes");
}

// ----------------------------------------------------------------------------
// Line Item Normalization & Math (Invoices & Estimates)
// ----------------------------------------------------------------------------

type NormalizedLineItem = {
  position: number;
  lineType: string;
  name: string | null;
  description: string | null;
  qty: number;
  unitCost: number;
  lineSubtotal: number;
  taxName1: string | null;
  taxRate1: number;
  taxAmount1: number;
  taxName2: string | null;
  taxRate2: number;
  taxAmount2: number;
  compoundedTax: boolean;
  modernTimeEntries: string[];
  /** The project a line bills (lines from generate_invoice), for the project's billed amount. */
  projectSourceId: string | null;
  expenseSourceId: string | null;
  itemSourceId: string | null;
  taskSourceId: string | null;
  /** A late fee line (see isLateFeeLine): not discounted, and left out of a percentage deposit. */
  lateFee: boolean;
  /** A flat-rate project's price ("full") or the rest of it ("rest"), from generate_invoice (#660). */
  flatRate: "full" | "rest" | null;
};

/**
 * A line sent without the late fee mark (an older client, or the API) keeps it when it is still the
 * late fee line it was: same position, same name. So a translated "Frais de retard" stays a late fee.
 */
function flatRateMark(v: unknown): "full" | "rest" | null {
  return v === "full" || v === "rest" ? v : null;
}

function keepLateFeeMarks(next: unknown[], previous: unknown): unknown[] {
  const old = Array.isArray(previous) ? (previous as unknown[]) : [];
  return next.map((l, i) => {
    if (!isRecord(l) || isLateFeeLine(l)) return l;
    const was = old[i];
    return isRecord(was) && isLateFeeLine(was) && (was.name ?? null) === (l.name ?? null)
      ? { ...l, lateFee: true }
      : l;
  });
}

/** Body keys that set a document's percentage discount. */
const DISCOUNT_KEYS = [
  "discountValue",
  "discount_value",
  "discountPercent",
  "discount_percent",
] as const;

/** A flat discount in the body other than the stored one, which a record sent back whole repeats. */
function setsDiscountTotal(body: Body, existing: Record<string, unknown>, currency: string) {
  const given = body.discountTotal ?? body.discount_total;
  if (given === undefined || given === null) return false;
  if (Math.abs(num(given)) === Math.abs(num(existing.discountTotal))) return false;
  assertCentsAmount(given, currency);
  return true;
}

/**
 * An invoice or estimate with lines totals what they come to. Another amount sent without new lines
 * is refused, as a credit note's is, rather than answered ok and ignored.
 */
function assertAmountFollowsLines(
  body: Body,
  existing: Record<string, unknown>,
  totalAmount: number,
  label: "invoice" | "estimate",
) {
  if (body.amount === undefined || Array.isArray(body.lines)) return;
  if (!Array.isArray(existing.lines) || existing.lines.length === 0) return;
  const amount = num(body.amount);
  if (amount === num(existing.amount) || amount === totalAmount) return;
  throw httpError(
    400,
    `An ${label}'s amount is the total of its lines, discount and taxes. Send the lines with the new amounts instead.`,
  );
}

/**
 * The configured taxes marked Compound (by name), for working out which line taxes compound. See
 * lineCompounding in src/shared/document-math.ts.
 */
export function compoundTaxes(db: DatabaseClient): (taxName: string) => boolean {
  return compoundTaxLookup(
    uniqueTaxesByName(
      db
        .select({
          id: taxes.id,
          name: taxes.name,
          compound: taxes.compound,
          visibilityState: taxes.visibilityState,
        })
        .from(taxes)
        .all(),
    ),
  );
}

/**
 * A line's taxes in the order they are charged, and whether the second compounds. A line that says
 * (`compoundedTax`, as stored lines and FreshBooks-shaped API lines do) keeps what it says;
 * otherwise the taxes' own Compound setting decides, as in the editor.
 */
function lineTaxSlots(
  l: Record<string, unknown>,
  isCompound: ((taxName: string) => boolean) | undefined,
): {
  taxName1: string | null;
  taxRate1: number;
  taxName2: string | null;
  taxRate2: number;
  compoundedTax: boolean;
} {
  const taxName1 = str(l.taxName1 ?? l.tax_name_1);
  // The editor sends the explicit percent (taxPercent1); FreshBooks-shaped lines carry it in taxAmount1.
  const taxRate1 = num(l.taxPercent1 ?? l.taxRate1 ?? l.tax_rate_1 ?? l.taxAmount1 ?? 0);
  const taxName2 = str(l.taxName2 ?? l.tax_name_2);
  const taxRate2 = num(l.taxPercent2 ?? l.taxRate2 ?? l.tax_rate_2 ?? l.taxAmount2 ?? 0);
  const said = l.compoundedTax ?? l.compounded_tax;
  if ((said !== undefined && said !== null) || !isCompound)
    return { taxName1, taxRate1, taxName2, taxRate2, compoundedTax: Boolean(said) };
  const { swap, compounded } = lineCompounding({ taxName1, taxName2 }, isCompound);
  return swap
    ? {
        taxName1: taxName2,
        taxRate1: taxRate2,
        taxName2: taxName1,
        taxRate2: taxRate1,
        compoundedTax: compounded,
      }
    : { taxName1, taxRate1, taxName2, taxRate2, compoundedTax: compounded };
}

/** An invoice can't be due before it is issued (#269), as a bill can't (bill-form, bill create). */
function assertDueNotBeforeIssue(issue: string | null, due: string | null) {
  if (issue && due && due.slice(0, 10) < issue.slice(0, 10))
    throw httpError(400, "The due date can't be before the date of issue");
}

function computeDocumentLinesAndTotals(
  body: Body,
  fallbackAmount?: unknown,
  isCompound?: (taxName: string) => boolean,
  /** Refuse lines that add up to less than zero (new lines; stored ones are left as they are). */
  refuseNegativeTotal = false,
  /** The document's currency: JPY or UGX amounts round to whole units (src/shared/money.ts). */
  currencyCode?: string | null,
) {
  const currency = currencyCode ?? str(body.currencyCode ?? body.currency_code);
  // Minor units at the currency's scale: thousandths for KWD (#460), else cents.
  const scale = moneyScale(currency);
  const rawLines = Array.isArray(body.lines) ? (body.lines as Array<Record<string, unknown>>) : [];
  const discountRate = num(
    body.discountValue ??
      body.discount_value ??
      body.discountPercent ??
      body.discount_percent ??
      (isRecord(body.discount) ? body.discount.rate : 0),
  );

  const parsedLines = rawLines
    .map((l, idx) => {
      const qty = num(l.qty ?? l.quantity ?? 1);
      // A rate typed with more than 4 decimals is refused, not rounded (#717); stored lines aren't checked.
      if (refuseNegativeTotal)
        assertUnitCost(
          l.unitCost ?? l.unit_cost ?? l.unitCostAmount ?? l.rate,
          `Line ${idx + 1} rate`,
        );
      // Unit cost keeps up to 4 decimals; the line amount is qty × unit cost rounded once to the cent.
      const unitCost = normalizeUnitCost(
        num(l.unitCost ?? l.unit_cost ?? l.unitCostAmount ?? l.rate ?? 0),
      );
      const lineSubtotal = fromMinor(lineAmountMinor(qty, unitCost, scale), scale);
      const { taxName1, taxRate1, taxName2, taxRate2, compoundedTax } = lineTaxSlots(l, isCompound);
      // Stored lines (re-used for a discount-only update) carry the link as modernTimeEntriesJson.
      const teList = l.modernTimeEntries ?? l.modern_time_entries ?? l.modernTimeEntriesJson;
      const modernTimeEntries = lineTimeEntryIds(teList);
      const lineRaw = isRecord(l.rawJson) ? l.rawJson : {};
      return {
        position: idx + 1,
        lineType: String(l.lineType ?? l.type ?? "0"),
        name: str(l.name),
        description: str(l.description),
        qty,
        unitCost,
        lineSubtotal,
        taxName1,
        taxRate1,
        taxName2,
        taxRate2,
        compoundedTax,
        modernTimeEntries,
        projectSourceId: str(l.projectSourceId ?? l.project_id ?? lineRaw.project_id),
        expenseSourceId: str(
          l.expenseSourceId ?? (l.expenseid && Number(l.expenseid) > 0 ? l.expenseid : null),
        ),
        itemSourceId: str(l.itemSourceId ?? l.itemid),
        taskSourceId: str(
          l.taskSourceId ?? (l.taskno && Number(l.taskno) > 0 ? l.taskno : l.taskid),
        ),
        lateFee: isLateFeeLine(l),
        flatRate: flatRateMark(l.flatRate ?? l.flat_rate ?? lineRaw.flat_rate),
      };
    })
    .filter((l) => l.name || l.description || l.lineSubtotal !== 0 || l.unitCost !== 0);

  if (parsedLines.length === 0 && fallbackAmount !== undefined && num(fallbackAmount) > 0) {
    // An amount with no lines (recurring templates, API documents) is a total: like payment
    // amounts, more than 2 decimals is refused rather than rounded one way here and another there.
    assertCentsAmount(fallbackAmount, currency);
    const amt = round2(num(fallbackAmount), currency);
    parsedLines.push({
      position: 1,
      lineType: "0",
      name: str(body.description ?? body.name) ?? "Services",
      description: str(body.notes),
      qty: 1,
      unitCost: amt,
      lineSubtotal: amt,
      taxName1: null,
      taxRate1: 0,
      taxName2: null,
      taxRate2: 0,
      compoundedTax: false,
      modernTimeEntries: [],
      projectSourceId: null,
      expenseSourceId: null,
      itemSourceId: null,
      taskSourceId: null,
      lateFee: false,
      flatRate: null,
    });
  }

  // Money rules (line rounding, discount allocation, per-line tax) live in shared/document-math so the
  // editor's preview and the stored document always agree to the cent.
  // A discount amount with more decimals than the currency keeps is refused, not rounded (#717).
  if (refuseNegativeTotal) assertCentsAmount(body.discountTotal ?? body.discount_total, currency);
  const explicitDiscount =
    body.discountTotal !== undefined || body.discount_total !== undefined
      ? Math.abs(num(body.discountTotal ?? body.discount_total))
      : 0;
  const docMath = computeDocumentMath(
    parsedLines.map((l) => ({
      qty: l.qty,
      unitCost: l.unitCost,
      taxRate1: l.taxRate1,
      taxRate2: l.taxRate2,
      compoundedTax: l.compoundedTax,
      // A late fee is charged as set: the invoice discount doesn't apply to it.
      discountable: !l.lateFee,
    })),
    { discountPercent: discountRate, discountAmount: explicitDiscount, currency },
  );
  // A total (or a line) this large is a typing mistake, and past it amounts stop adding up exactly.
  if (
    Math.abs(docMath.totalMinor) > maxMoneyMinor(currency) ||
    Math.abs(docMath.subtotalMinor) > maxMoneyMinor(currency) ||
    docMath.lineMinor.some((m) => Math.abs(m) > maxMoneyMinor(currency))
  )
    throw httpError(400, `This total is too large: amounts can be at most ${MAX_MONEY_TEXT}`);
  // A document can't total less than zero (#269): it would be stored as 0.00 and no longer match its
  // lines. Negative lines are fine (a discount, a refund, a bad-debt write-off) while the total stays
  // at zero or more; money owed back to a client is a credit.
  const signedTotalMinor = docMath.subtotalMinor - docMath.discountMinor + docMath.taxMinor;
  if (refuseNegativeTotal && signedTotalMinor < 0)
    throw httpError(
      400,
      `The total can't be less than zero (the lines come to ${storedMoney(fromMinor(signedTotalMinor, scale), currency)}). To give a client money back, add a credit instead.`,
    );
  const subtotal = fromMinor(docMath.subtotalMinor, scale);
  const discountAmount = fromMinor(docMath.discountMinor, scale);
  const lines: NormalizedLineItem[] = parsedLines.map((l, i) => ({
    ...l,
    lineSubtotal: fromMinor(docMath.lineMinor[i], scale),
    taxAmount1: fromMinor(docMath.tax1Minor[i], scale),
    taxAmount2: fromMinor(docMath.tax2Minor[i], scale),
  }));
  const taxTotal = fromMinor(docMath.taxMinor, scale);
  const totalAmount = fromMinor(docMath.totalMinor, scale);
  // What a percentage deposit is worked out on: the total without late fees (a fee never raises it).
  const lateFeeMinor = lines.reduce(
    (sum, l, i) =>
      l.lateFee ? sum + docMath.lineMinor[i] + docMath.tax1Minor[i] + docMath.tax2Minor[i] : sum,
    0,
  );
  const depositBase = fromMinor(docMath.totalMinor - lateFeeMinor, scale);

  return {
    lines,
    depositBase,
    subtotal,
    discountRate,
    discountAmount,
    taxTotal,
    totalAmount,
  };
}

/**
 * The new lines and totals for a recurring template update, or null when its lines stay as they are.
 *
 * New `lines` re-price the template (keeping its discount unless the body sets one). Without lines,
 * an `amount` that differs from the stored total re-prices a simple template (one untaxed line, no
 * discount): its line keeps its quantity when the amount divides evenly, its description and item,
 * and only the price changes. A template with more lines, a tax or a discount can't be re-priced from
 * a total: the stored total and the billed lines would drift apart (#244). A new description renames
 * a one-line template's line. An unchanged amount or description (an edit form sends both back)
 * changes nothing.
 */
function recurringTemplateMath(
  db: DatabaseClient,
  existing: Record<string, unknown>,
  body: Body,
  description: string | null,
): { lines: unknown[]; amount: string; discountValue?: string; discountTotal?: string } | null {
  const templateCurrency =
    str(body.currencyCode ?? body.currency_code) ?? str(existing.currencyCode);
  const priced = (math: ReturnType<typeof computeDocumentLinesAndTotals>) => ({
    lines: math.lines,
    amount: fmt2(math.totalAmount, templateCurrency),
    discountValue: String(math.discountRate),
    discountTotal: fmt2(math.discountAmount, templateCurrency),
  });
  const keptDiscount = discountCopied(existing);
  const setsDiscount =
    DISCOUNT_KEYS.some((k) => body[k] !== undefined) ||
    body.discount !== undefined ||
    body.discountTotal !== undefined ||
    body.discount_total !== undefined;
  if (Array.isArray(body.lines)) {
    return priced(
      computeDocumentLinesAndTotals(
        setsDiscount ? body : { ...body, ...keptDiscount },
        body.amount,
        compoundTaxes(db),
        true,
        templateCurrency,
      ),
    );
  }
  const existingLines = Array.isArray(existing.linesJson)
    ? (existing.linesJson as unknown[]).filter(isRecord)
    : [];
  const line = existingLines.length === 1 ? existingLines[0] : null;
  const renamed = body.description !== undefined && description !== (existing.description ?? null);
  assertCentsAmount(body.amount, templateCurrency);
  const repriced =
    body.amount !== undefined && toMinor(num(body.amount), 3) !== toMinor(num(existing.amount), 3);

  if (repriced) {
    const taxed = existingLines.some(
      (l) => num(l.taxRate1 ?? l.taxAmount1) !== 0 || num(l.taxRate2 ?? l.taxAmount2) !== 0,
    );
    if (existingLines.length > 1 || taxed || Object.keys(keptDiscount).length > 0 || setsDiscount)
      throw httpError(
        400,
        "This template has several lines, a tax or a discount: change its lines, not its amount, to change what it bills",
      );
    const amount = round2(num(body.amount), templateCurrency);
    const name = (renamed ? description : str(line?.name)) ?? description ?? "Services";
    let qty = line ? num(line.qty ?? line.quantity ?? 1) || 1 : 1;
    let unitCost = amount;
    if (qty !== 1) {
      // Keep the quantity when the amount divides into it to the cent; otherwise bill 1 × amount.
      const scale = moneyScale(templateCurrency);
      const each = round2(amount / qty, templateCurrency);
      if (lineAmountMinor(qty, each, scale) === toMinor(amount, scale)) unitCost = each;
      else qty = 1;
    }
    return priced(
      computeDocumentLinesAndTotals(
        { lines: amount > 0 || line ? [{ ...line, name, qty, unitCost }] : [] },
        undefined,
        compoundTaxes(db),
        false,
        templateCurrency,
      ),
    );
  }
  // A new description renames the one line; its price, tax and the discount stay as they are.
  if (renamed && line && description) {
    return {
      lines: [{ ...line, name: description }],
      amount: fmt2(existing.amount ?? 0, templateCurrency),
    };
  }
  return null;
}

function recurringPricingSnapshot(math: ReturnType<typeof computeDocumentLinesAndTotals>) {
  return {
    subtotal: math.subtotal,
    discountRate: math.discountRate,
    discountAmount: math.discountAmount,
    taxTotal: math.taxTotal,
    totalAmount: math.totalAmount,
    lines: math.lines.map((l) => ({
      lineType: l.lineType,
      name: l.name,
      description: l.description,
      qty: l.qty,
      unitCost: l.unitCost,
      lineSubtotal: l.lineSubtotal,
      taxName1: l.taxName1,
      taxRate1: l.taxRate1,
      taxAmount1: l.taxAmount1,
      taxName2: l.taxName2,
      taxRate2: l.taxRate2,
      taxAmount2: l.taxAmount2,
      compoundedTax: l.compoundedTax,
      lateFee: l.lateFee,
      flatRate: l.flatRate,
    })),
  };
}

/**
 * Whether an update body changes the billed lines, taxes, discounts, or totals of a recurring
 * template, evaluated through the exact `computeDocumentLinesAndTotals` / `recurringTemplateMath`
 * pricing pipeline used when saving and issuing invoices.
 */
export function recurringTemplatePricingChanged(
  db: DatabaseClient,
  resource: ResourceName,
  existing: Record<string, unknown>,
  rawBody: Body,
): boolean {
  let body: Body;
  try {
    const { body: normalizedBody } = normalizeVisibilityFields(rawBody);
    body = linesJsonAlias(resource, unwrapBody(normalizedBody, resource));
  } catch {
    return true;
  }

  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  const existingCurrency = str(existing.currencyCode) ?? baseCurrency;
  const nextCurrency = str(body.currencyCode ?? body.currency_code) ?? existingCurrency;
  if (nextCurrency.toUpperCase() !== existingCurrency.toUpperCase()) return true;

  const existingLines = Array.isArray(existing.linesJson)
    ? (existing.linesJson as unknown[]).filter(isRecord)
    : [];
  const isCompound = compoundTaxes(db);
  const existingDiscount = discountCopied(existing);
  const beforeMath = computeDocumentLinesAndTotals(
    { lines: existingLines, ...existingDiscount },
    existingLines.length === 0 ? existing.amount : undefined,
    isCompound,
    false,
    existingCurrency,
  );

  const description =
    body.description !== undefined
      ? str(body.description)
      : (existing.description as string | null);
  let updatedMath: ReturnType<typeof recurringTemplateMath>;
  try {
    updatedMath = recurringTemplateMath(db, existing, body, description);
  } catch {
    // Any pricing/line input that fails template math validation (e.g. re-pricing a taxed or
    // multi-line template via amount, or invalid unit cost) is a pricing change attempt.
    return true;
  }

  if (updatedMath) {
    const afterDiscount =
      updatedMath.discountValue !== undefined
        ? {
            discountValue: updatedMath.discountValue,
            discountTotal: updatedMath.discountTotal,
          }
        : existingDiscount;
    let afterMath: ReturnType<typeof computeDocumentLinesAndTotals>;
    try {
      afterMath = computeDocumentLinesAndTotals(
        { lines: updatedMath.lines, ...afterDiscount },
        undefined,
        isCompound,
        false,
        nextCurrency,
      );
    } catch {
      return true;
    }
    return (
      JSON.stringify(recurringPricingSnapshot(beforeMath)) !==
      JSON.stringify(recurringPricingSnapshot(afterMath))
    );
  }

  // No lines/amount repricing ran; still check if any discount field was supplied with a new value.
  const setsDiscount =
    DISCOUNT_KEYS.some((k) => body[k] !== undefined) ||
    body.discount !== undefined ||
    body.discountTotal !== undefined ||
    body.discount_total !== undefined ||
    body.discountAmount !== undefined ||
    body.discount_amount !== undefined;
  if (setsDiscount) {
    // Handle scalar `discount` or `discountAmount`/`discount_amount` aliases as well as standard keys.
    const discountBody: Body = {
      ...body,
      lines: existingLines,
      ...(typeof body.discount === "number" || typeof body.discount === "string"
        ? { discountValue: body.discount }
        : {}),
      ...(body.discountAmount !== undefined || body.discount_amount !== undefined
        ? { discountTotal: body.discountAmount ?? body.discount_amount }
        : {}),
    };
    try {
      const afterMath = computeDocumentLinesAndTotals(
        discountBody,
        existingLines.length === 0 ? existing.amount : undefined,
        isCompound,
        false,
        nextCurrency,
      );
      if (
        JSON.stringify(recurringPricingSnapshot(beforeMath)) !==
        JSON.stringify(recurringPricingSnapshot(afterMath))
      )
        return true;
    } catch {
      return true;
    }
  }

  const existingRaw = isRecord(existing.rawJson) ? existing.rawJson : {};
  const nextDiscountType = body.discountType ?? body.discount_type;
  if (
    nextDiscountType !== undefined &&
    String(nextDiscountType ?? "").toLowerCase() !==
      String(existingRaw.discount_type ?? "percent").toLowerCase()
  )
    return true;

  return false;
}

// ----------------------------------------------------------------------------
// Balance & Status Propagation Helpers
// ----------------------------------------------------------------------------

/** rawJson flag: the invoice shows as sent only because a payment was recorded on a draft. */
const DRAFT_UNTIL_PAID = "draft_until_paid";

export function recomputeInvoiceBalances(db: DatabaseClient, invoiceSourceId: string) {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return null;

  const activePays = db
    .select()
    .from(payments)
    .where(
      and(eq(payments.invoiceSourceId, invoiceSourceId), sql`${payments.visibilityState} IS NOT 1`),
    )
    .orderBy(desc(payments.date), desc(payments.id))
    .all();

  const currency = inv.currencyCode || baseCurrency;
  const totalAmount = round2(num(inv.amount), currency);
  const paidAmount = round2(
    activePays.reduce((s, p) => s + num(p.amount), 0),
    currency,
  );
  const outstandingAmount = round2(Math.max(0, totalAmount - paidAmount), currency);
  const today = businessToday(loadReportBusinessInfo(db));
  const isOverdue = Boolean(inv.dueDate && inv.dueDate < today);

  let paymentStatus: string;
  let v3Status: string;
  let statusStr: string;
  let statusInt: number;
  let displayStatus = inv.displayStatus || "sent";
  let datePaid: string | null = inv.datePaid;
  // displayStatus is what an update sets ("Mark as Sent"); v3Status is derived here, so it can't decide.
  const prevRaw = isRecord(inv.rawJson) ? inv.rawJson : {};
  // A payment on a draft shows it as sent, but it was never sent: if the payments go away it is a
  // draft again, not Overdue, and no late reminder goes out (#360). Sending it clears the marker.
  const draftUntilPaid = prevRaw[DRAFT_UNTIL_PAID] === true;
  let keepDraftMarker = false;
  const wasDraft = inv.displayStatus
    ? inv.displayStatus === "draft" || (draftUntilPaid && inv.displayStatus === "sent")
    : inv.status === "draft" || inv.v3Status === "draft";
  // A sent invoice that comes to 0 with nothing outstanding is settled, as after FreshBooks' Mark as
  // Bad Debt (a negative "Bad Debt" line, then a $0 payment): Paid, never Sent or Overdue.
  const settledAtZero = !wasDraft && totalAmount <= 0 && outstandingAmount <= 0;

  if ((paidAmount > 0 || settledAtZero) && outstandingAmount <= 0) {
    paymentStatus = "paid";
    v3Status = "paid";
    statusStr = "paid";
    statusInt = 4;
    if (wasDraft) {
      displayStatus = "sent";
      keepDraftMarker = true;
    }
    datePaid = activePays[0]?.date ?? inv.datePaid ?? today;
  } else if (paidAmount > 0 && outstandingAmount > 0) {
    paymentStatus = "partial";
    v3Status = isOverdue ? "overdue" : "partial";
    statusStr = v3Status;
    if (wasDraft) {
      displayStatus = "sent";
      keepDraftMarker = true;
    }
    statusInt = displayStatus === "viewed" ? 3 : 2;
    datePaid = null;
  } else {
    paymentStatus = "unpaid";
    if (wasDraft) {
      displayStatus = "draft";
      v3Status = "draft";
      statusStr = "draft";
      statusInt = 1;
    } else {
      if (displayStatus !== "viewed") displayStatus = "sent";
      v3Status = isOverdue ? "overdue" : displayStatus;
      statusStr = v3Status;
      statusInt = displayStatus === "viewed" ? 3 : 2;
    }
    datePaid = null;
  }

  const raw: Record<string, unknown> = { ...prevRaw };
  if (keepDraftMarker) raw[DRAFT_UNTIL_PAID] = true;
  else delete raw[DRAFT_UNTIL_PAID];
  const updatedTs = fbTimestamp();
  raw.amount = moneyObj(totalAmount, currency);
  raw.paid = moneyObj(paidAmount, currency);
  raw.net_paid_amount = moneyObj(paidAmount, currency);
  raw.outstanding = moneyObj(outstandingAmount, currency);
  raw.payment_status = paymentStatus;
  raw.v3_status = v3Status;
  raw.display_status = displayStatus;
  raw.status = statusInt;
  raw.date_paid = datePaid;
  raw.updated = updatedTs;

  db.update(invoices)
    .set({
      paidAmount: fmt2(paidAmount, currency),
      netPaidAmount: fmt2(paidAmount, currency),
      outstanding: fmt2(outstandingAmount, currency),
      paymentStatus,
      v3Status,
      displayStatus,
      status: statusStr,
      datePaid,
      updatedAt: updatedTs,
      rawJson: raw,
    })
    .where(eq(invoices.sourceId, invoiceSourceId))
    .run();

  // Payments above the total become (or update) the client's Overpayment credit. Throws 409 when
  // the change would shrink a credit below what was already applied or refunded.
  syncOverpaymentCredit(db, inv, activePays, baseCurrency);

  if (inv.clientSourceId) {
    recomputeClientBalances(db, inv.clientSourceId);
  }

  return getResource(db, "invoices", invoiceSourceId);
}

export function recomputeCreditNoteBalance(db: DatabaseClient, creditNoteSourceId: string) {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  const cn = db
    .select()
    .from(creditNotes)
    .where(eq(creditNotes.sourceId, creditNoteSourceId))
    .get();
  if (!cn) return null;

  const creditPays = db
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.creditNoteSourceId, creditNoteSourceId),
        sql`${payments.visibilityState} IS NOT 1`,
      ),
    )
    .all();

  const currency = cn.currencyCode || baseCurrency;
  const totalCredit = round2(num(cn.amount), currency);
  const appliedAmount = round2(
    creditPays.reduce((s, p) => s + num(p.amount), 0),
    currency,
  );
  const refundedAmount = fromMinor(
    creditRefunds(cn.rawJson).reduce((s, r) => s + toMinor(num(r.amount), 3), 0),
    3,
  );
  // Used = applied to invoices + refunded to the client.
  const usedAmount = round2(appliedAmount + refundedAmount, currency);
  const remainingAmount = round2(Math.max(0, totalCredit - usedAmount), currency);

  const raw = isRecord(cn.rawJson) ? { ...cn.rawJson } : {};
  raw.amount = moneyObj(totalCredit, currency);
  raw.paid = moneyObj(remainingAmount, currency);
  raw.applied_amount = moneyObj(appliedAmount, currency);
  raw.refunded_amount = moneyObj(refundedAmount, currency);

  db.update(creditNotes)
    .set({
      paidAmount: fmt2(usedAmount, currency),
      remainingAmount: fmt2(remainingAmount, currency),
      rawJson: raw,
    })
    .where(eq(creditNotes.sourceId, creditNoteSourceId))
    .run();

  if (cn.clientSourceId) {
    recomputeClientBalances(db, cn.clientSourceId);
  }
  return getResource(db, "creditNotes", creditNoteSourceId);
}

// ----------------------------------------------------------------------------
// Overpayment credits
// ----------------------------------------------------------------------------

/** The Overpayment credit created for an invoice (deleted ones too, so one invoice keeps one credit). */
function linkedOverpaymentCredit(db: DatabaseClient, invoiceSourceId: string) {
  return db
    .select()
    .from(creditNotes)
    .where(
      sql`lower(coalesce(${creditNotes.creditType}, '')) = ${OVERPAYMENT_CREDIT_TYPE} and cast(json_extract(${creditNotes.rawJson}, '$.overpayment_invoice_source_id') as text) = ${invoiceSourceId}`,
    )
    .orderBy(asc(creditNotes.id))
    .get();
}

/** How much of a credit was applied to invoices (per invoice) and refunded, in minor units. */
export function creditUsage(db: DatabaseClient, cn: typeof creditNotes.$inferSelect) {
  const pays = db
    .select({ invoiceSourceId: payments.invoiceSourceId, amount: payments.amount })
    .from(payments)
    .where(
      and(eq(payments.creditNoteSourceId, cn.sourceId), sql`${payments.visibilityState} IS NOT 1`),
    )
    .all();
  const appliedByInvoice = new Map<string, number>();
  let appliedMinor = 0;
  for (const p of pays) {
    const m = toMinor(num(p.amount), 3);
    appliedMinor += m;
    const key = p.invoiceSourceId ?? "";
    appliedByInvoice.set(key, (appliedByInvoice.get(key) ?? 0) + m);
  }
  const refundedMinor = creditRefunds(cn.rawJson).reduce(
    (s, r) => s + toMinor(num(r.amount), 3),
    0,
  );
  const usedMinor = appliedMinor + refundedMinor;
  const remainingMinor = Math.max(0, toThousandths(cn.amount) - usedMinor);
  return { appliedMinor, refundedMinor, usedMinor, remainingMinor, appliedByInvoice };
}

/**
 * Refuses (409) a change that would leave an issued credit smaller than what was already used of
 * it: applied to invoices plus refunded, in cents (#232). Deleting is a new amount of 0. Without
 * this, the applications and refunds keep posting against a credit that no longer covers them,
 * which leaves Client Credits negative and gives the credited income back. Call it before writing.
 */
function assertCreditCoversUse(
  db: DatabaseClient,
  cn: typeof creditNotes.$inferSelect,
  nextAmountMinor: number,
  change: "delete" | "reduce",
) {
  if ((cn.visibilityState ?? 0) === 1) return;
  const usage = creditUsage(db, cn);
  if (usage.usedMinor === 0 || nextAmountMinor >= usage.usedMinor) return;
  const currency = (cn.currencyCode || loadReportBusinessInfo(db).baseCurrency).toUpperCase();
  const label = cn.creditNumber || cn.sourceId;
  const steps = [
    usage.appliedMinor > 0 ? "remove the credit payments from the invoices" : "",
    usage.refundedMinor > 0 ? "delete the refunds" : "",
  ]
    .filter(Boolean)
    .join(" and ");
  const used = `${storedMoney(fromMinor(usage.usedMinor, 3), currency)} ${currency}`;
  throw httpError(
    409,
    change === "delete"
      ? `Credit #${label} was already ${describeCreditUse(db, cn, currency)}. Reverse the applications first: ${steps}, then delete the credit.`
      : `Credit #${label} was already ${describeCreditUse(db, cn, currency)}, so it can't be less than ${used}. Reverse the applications first: ${steps}.`,
  );
}

/** "applied to invoice #0000012 (40.95 USD) and refunded 10.00 USD" */
function describeCreditUse(
  db: DatabaseClient,
  cn: typeof creditNotes.$inferSelect,
  currency: string,
): string {
  const usage = creditUsage(db, cn);
  const parts: string[] = [];
  const applied = Array.from(usage.appliedByInvoice.entries()).map(
    ([id, m]) =>
      `${id ? `invoice #${invoiceLabel(db, id)}` : "a payment"} (${storedMoney(fromMinor(m, 3), currency)} ${currency})`,
  );
  if (applied.length) parts.push(`applied to ${applied.join(", ")}`);
  if (usage.refundedMinor > 0)
    parts.push(`refunded ${storedMoney(fromMinor(usage.refundedMinor, 3), currency)} ${currency}`);
  return parts.join(" and ");
}

/**
 * Keeps an invoice's Overpayment credit equal to what its payments exceed its total by (FreshBooks:
 * the extra becomes credit on the client's account). One credit per invoice, in the invoice's
 * currency. Creates it, resizes it, or removes it when nothing is overpaid any more. Refuses (409)
 * a change that would make the overpayment smaller than what the client already used of it.
 *
 * The excess counts every payment on the invoice (credit applications too): it is what the
 * invoice was paid beyond its total, so Accounts Receivable for the invoice never goes negative.
 * The credit is dated when the payments first went past the total; the ledger moves each
 * payment's own share of the excess to Client Credits on that payment's date (#212), so a later
 * overpayment doesn't change an earlier date's receivables or credit. Nothing stored changes shape.
 */
function syncOverpaymentCredit(
  db: DatabaseClient,
  inv: typeof invoices.$inferSelect,
  activePays: Array<typeof payments.$inferSelect>,
  baseCurrency: string,
) {
  const existing = linkedOverpaymentCredit(db, inv.sourceId);
  const existingRaw = existing && isRecord(existing.rawJson) ? existing.rawJson : {};
  // A credit imported from FreshBooks mirrors FreshBooks' own figures: leave it as imported.
  if (existing && existingRaw.overpayment_source === "freshbooks") return;

  const totalMinor = toMinor(num(inv.amount), 3);
  const paidMinor = activePays.reduce((s, p) => s + toMinor(num(p.amount), 3), 0);
  const excessMinor = (inv.visibilityState ?? 0) === 1 ? 0 : Math.max(0, paidMinor - totalMinor);
  const currency = (inv.currencyCode || baseCurrency).toUpperCase();
  const invLabel = inv.invoiceNumber || inv.sourceId;

  if (!existing && excessMinor === 0) return;

  // Dated when the payments first went past the total.
  let crossDate: string | null = null;
  let running = 0;
  for (const p of [...activePays].sort(
    (a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.id - b.id,
  )) {
    running += toMinor(num(p.amount), 3);
    if (running > totalMinor) {
      crossDate = (p.date ?? "").slice(0, 10) || null;
      break;
    }
  }
  const dateVal = crossDate ?? businessToday(loadReportBusinessInfo(db));
  const amountVal = storedMoney(fromMinor(excessMinor, 3), currency);
  const description = `Overpayment on invoice #${invLabel}`;

  if (!existing) {
    const sourceId = nextNumericSourceId(db, creditNotes);
    const numId = Number(sourceId) || 0;
    const creditNumber = nextCreditNumber(db);
    const clientSourceId = inv.clientSourceId ?? null;
    const rawJson = {
      id: numId,
      creditid: numId,
      credit_number: creditNumber,
      clientid: clientSourceId ? Number(clientSourceId) || clientSourceId : 0,
      create_date: dateVal,
      credit_type: OVERPAYMENT_CREDIT_TYPE,
      currency_code: currency,
      amount: moneyObj(amountVal, currency),
      paid: moneyObj(amountVal, currency),
      status: "created",
      display_status: "created",
      description,
      notes: "",
      [OVERPAYMENT_INVOICE_KEY]: inv.sourceId,
      overpayment_invoice_number: invLabel,
      refunds: [],
      vis_state: 0,
    };
    db.insert(creditNotes)
      .values({
        sourceId,
        clientSourceId,
        creditNumber,
        creditType: OVERPAYMENT_CREDIT_TYPE,
        description,
        notes: null,
        terms: null,
        amount: amountVal,
        paidAmount: "0.00",
        remainingAmount: amountVal,
        currencyCode: currency,
        date: dateVal,
        status: "created",
        displayStatus: "created",
        v3Status: "created",
        extArchive: 0,
        linesJson: [{ name: "Overpayment", qty: 1, unitCost: amountVal, amount: amountVal }],
        visibilityState: 0,
        rawJson,
      })
      .run();
    db.insert(creditNoteLines)
      .values({
        creditNoteSourceId: sourceId,
        sourceId: "1",
        name: "Overpayment",
        description,
        quantity: "1",
        unitCostAmount: amountVal,
        amount: amountVal,
        currencyCode: currency,
        rawJson: { name: "Overpayment", qty: 1, amount: amountVal },
      })
      .run();
    if (clientSourceId) recomputeClientBalances(db, clientSourceId);
    return;
  }

  const wasActive = (existing.visibilityState ?? 0) !== 1;
  const currentMinor = wasActive ? toMinor(num(existing.amount), 3) : 0;
  const usage = creditUsage(db, existing);
  const creditLabel = existing.creditNumber || existing.sourceId;
  if (excessMinor < currentMinor && usage.usedMinor > excessMinor) {
    const leftWith =
      excessMinor > 0
        ? `${storedMoney(fromMinor(excessMinor, 3), currency)} ${currency}`
        : "nothing";
    throw httpError(
      409,
      `The overpayment on invoice #${invLabel} became credit #${creditLabel}, and ${storedMoney(fromMinor(usage.usedMinor, 3), currency)} ${currency} of it was already ${describeCreditUse(db, existing, currency)}. This change would leave the overpayment at ${leftWith}. ${[
        usage.appliedMinor > 0 ? "remove the credit payment from that invoice" : "",
        usage.refundedMinor > 0 ? "delete the refund" : "",
      ]
        .filter(Boolean)
        .join(" and ")
        .replace(/^./, (c) => c.toUpperCase())} first.`,
    );
  }

  const prevClient = existing.clientSourceId;
  if (excessMinor === 0) {
    // Nothing overpaid any more and nothing used: the credit goes away.
    const raw = { ...existingRaw, vis_state: 1 };
    db.update(creditNotes)
      .set({ visibilityState: 1, rawJson: raw })
      .where(eq(creditNotes.sourceId, existing.sourceId))
      .run();
    if (prevClient) recomputeClientBalances(db, prevClient);
    return;
  }

  // A credit nobody used yet follows the invoice to its current client.
  const clientSourceId = usage.usedMinor === 0 ? (inv.clientSourceId ?? prevClient) : prevClient;
  const raw = {
    ...existingRaw,
    amount: moneyObj(amountVal, currency),
    currency_code: currency,
    create_date: dateVal,
    description: existing.description || description,
    clientid: clientSourceId ? Number(clientSourceId) || clientSourceId : 0,
    overpayment_invoice_number: invLabel,
    vis_state: 0,
  };
  db.update(creditNotes)
    .set({
      amount: amountVal,
      currencyCode: currency,
      date: dateVal,
      clientSourceId,
      visibilityState: 0,
      linesJson: [{ name: "Overpayment", qty: 1, unitCost: amountVal, amount: amountVal }],
      rawJson: raw,
    })
    .where(eq(creditNotes.sourceId, existing.sourceId))
    .run();
  db.update(creditNoteLines)
    .set({ amount: amountVal, unitCostAmount: amountVal, currencyCode: currency })
    .where(eq(creditNoteLines.creditNoteSourceId, existing.sourceId))
    .run();
  recomputeCreditNoteBalance(db, existing.sourceId);
  if (prevClient && prevClient !== clientSourceId) recomputeClientBalances(db, prevClient);
}

export function recomputeClientBalances(db: DatabaseClient, clientSourceId: string) {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!client) return null;

  // Archived invoices count, as on the Clients page (computeClientBalances): they're still owed.
  const clientInvs = db
    .select()
    .from(invoices)
    .where(eq(invoices.clientSourceId, clientSourceId))
    .all()
    .filter((i) => i.visibilityState !== 1);

  const activeCredits = db
    .select()
    .from(creditNotes)
    .where(eq(creditNotes.clientSourceId, clientSourceId))
    .all()
    .filter((c) => (c.visibilityState ?? 0) === 0);

  const today = businessToday(loadReportBusinessInfo(db));
  const defaultCurr = client.currencyCode || baseCurrency;

  const draftByCurr = new Map<string, number>();
  const outByCurr = new Map<string, number>();
  const overdueByCurr = new Map<string, number>();
  const grandByCurr = new Map<string, number>();
  const creditByCurr = new Map<string, number>();

  for (const inv of clientInvs) {
    const curr = inv.currencyCode || defaultCurr;
    const amt = num(inv.amount);
    const out = num(inv.outstanding);
    const isDraft =
      inv.status === "draft" || inv.v3Status === "draft" || inv.displayStatus === "draft";
    if (isDraft) {
      if ((inv.visibilityState ?? 0) === 0)
        draftByCurr.set(curr, (draftByCurr.get(curr) ?? 0) + (out || amt));
    } else {
      grandByCurr.set(curr, (grandByCurr.get(curr) ?? 0) + amt);
      if (out > 0) {
        outByCurr.set(curr, (outByCurr.get(curr) ?? 0) + out);
        const isOverdue =
          inv.v3Status === "overdue" ||
          inv.status === "overdue" ||
          Boolean(inv.dueDate && inv.dueDate < today);
        if (isOverdue) {
          overdueByCurr.set(curr, (overdueByCurr.get(curr) ?? 0) + out);
        }
      }
    }
  }

  for (const cn of activeCredits) {
    const curr = cn.currencyCode || defaultCurr;
    const rem = num(cn.remainingAmount ?? cn.amount);
    if (rem > 0) {
      creditByCurr.set(curr, (creditByCurr.get(curr) ?? 0) + rem);
    }
  }

  const toBalanceArray = (map: Map<string, number>, includeZeroDefault = false) => {
    if (map.size === 0 && includeZeroDefault) {
      return [{ amount: moneyObj(0, defaultCurr) }];
    }
    return Array.from(map.entries()).map(([code, val]) => ({
      amount: moneyObj(val, code),
    }));
  };

  const outstandingBalance = toBalanceArray(outByCurr, true);
  const overdueBalance = toBalanceArray(overdueByCurr, false);
  const draftBalance = toBalanceArray(draftByCurr, false);
  const creditBalance = toBalanceArray(creditByCurr, true);
  const grandTotalBalance = toBalanceArray(grandByCurr, true);

  const raw = isRecord(client.rawJson) ? { ...client.rawJson } : {};
  raw.outstanding_balance = outstandingBalance;
  raw.overdue_balance = overdueBalance;
  raw.draft_balance = draftBalance;
  raw.credit_balance = creditBalance;
  raw.grand_total_balance = grandTotalBalance;

  db.update(clients)
    .set({
      outstandingBalanceJson: outstandingBalance,
      overdueBalanceJson: overdueBalance,
      draftBalanceJson: draftBalance,
      creditBalanceJson: creditBalance,
      grandTotalBalanceJson: grandTotalBalance,
      rawJson: raw,
    })
    .where(eq(clients.sourceId, clientSourceId))
    .run();

  return getResource(db, "clients", clientSourceId);
}

/**
 * A flat-rate project billed in full, recorded on the project (#660): the currency it was billed in,
 * the price it was billed at, and when. Set once flat-rate billing in the project's currency (its
 * client's) brings what it billed to the price; kept when the project moves or its client's
 * currency changes (the earlier billing still billed the work); cleared when the price changes and
 * it was billed in the project's current currency (then set again if that billing reaches the new
 * price), and when Bill it again bills it (then set again by that invoice). Billed in full in another
 * currency, a new price keeps it. It only counts while the invoices in its currency still add up to
 * its price (flatProjectBilling), so deleting them takes it off and restoring them puts it back. A
 * project recomputed for the first time since #660 is worked out once from what it billed
 * (flatProjectBilling's earlier rule).
 */
function billedInFullMark(
  db: DatabaseClient,
  proj: typeof projects.$inferSelect,
  raw: Record<string, unknown>,
  billedByCurrency: Map<string, number>,
): { currency: string; price: string; at: string } | null {
  const price = toThousandths(proj.fixedPriceAmount ?? proj.flatRate ?? 0);
  if (!isFlatRateProject(proj) || !(price > 0))
    return isBilledInFullMark(raw.billed_in_full) ? raw.billed_in_full : null;
  const currency = (
    (proj.clientSourceId
      ? db
          .select({ c: clients.currencyCode })
          .from(clients)
          .where(eq(clients.sourceId, proj.clientSourceId))
          .get()?.c
      : null) || loadReportBusinessInfo(db).baseCurrency
  ).toUpperCase();
  const billedIn = (code: string) => billedByCurrency.get(code.toUpperCase()) ?? 0;
  const now = new Date().toISOString();
  let mark = isBilledInFullMark(raw.billed_in_full) ? raw.billed_in_full : null;
  // Its invoices were deleted: it doesn't count (flatProjectBilling) until they're restored, unless
  // billing in the project's currency now reaches the price.
  const active = (m: { currency: string; price: string }) =>
    billedIn(m.currency) >= toThousandths(m.price);
  if (mark && !active(mark) && billedIn(currency) >= price)
    mark = { currency, price: fromThousandths(price), at: now };
  if (!mark && raw.billed_in_full === undefined) {
    // First recompute since #660: what the earlier rule said.
    const was = flatProjectBilling(
      {
        ...proj,
        rawJson: {
          ...raw,
          billed_by_currency: Object.fromEntries(
            Array.from(billedByCurrency, ([c, m]) => [c, fromThousandths(m)]),
          ),
        },
      },
      currency,
    ).billedInFull;
    if (was) mark = { currency: was.currency, price: fromThousandths(price), at: now };
  }
  if (!mark && billedIn(currency) >= price)
    mark = { currency, price: fromThousandths(price), at: now };
  return mark;
}

function isBilledInFullMark(v: unknown): v is { currency: string; price: string; at: string } {
  return isRecord(v) && typeof v.currency === "string" && v.price !== undefined;
}

export function recomputeProjectTotals(db: DatabaseClient, projectSourceId: string) {
  const proj = db.select().from(projects).where(eq(projects.sourceId, projectSourceId)).get();
  if (!proj) return null;

  const entries = db
    .select()
    .from(timeEntries)
    .where(eq(timeEntries.projectSourceId, projectSourceId))
    .all();

  const loggedDuration = entries
    .filter((e) => e.isLogged !== false)
    .reduce((s, e) => s + Number(e.duration ?? 0), 0);

  // Billed amount: what the project's lines on invoices that aren't deleted add up to. A line counts
  // when it is marked with this project (generate_invoice does that) or lists this project's time
  // (split by seconds when the line also lists other projects' time).
  const seconds = new Map(entries.map((e) => [e.sourceId, Number(e.duration ?? 0)]));
  const invoiceIds = Array.from(
    new Set(entries.map((e) => e.invoiceSourceId).filter((id): id is string => Boolean(id))),
  );
  const lineRows = db
    .select({
      amount: invoiceLines.amount,
      entries: invoiceLines.modernTimeEntriesJson,
      raw: invoiceLines.rawJson,
      currencyCode: invoices.currencyCode,
    })
    .from(invoiceLines)
    .innerJoin(invoices, eq(invoices.sourceId, invoiceLines.invoiceSourceId))
    .where(
      sql`coalesce(${invoices.visibilityState}, 0) <> 1 and (cast(json_extract(${invoiceLines.rawJson}, '$.project_id') as text) = ${projectSourceId}${
        invoiceIds.length > 0
          ? sql` or ${inJsonArray(invoiceLines.invoiceSourceId, invoiceIds)}`
          : sql``
      })`,
    )
    .all();
  // Worked in thousandths, so a three-decimal currency's fils are kept (#491). Also kept per
  // invoice currency: a flat-rate project only takes off its price what was billed in its client's
  // currency (flatProjectBilling, #660).
  let billedMinor = 0;
  const billedByCurrency = new Map<string, number>();
  const baseCode = loadReportBusinessInfo(db).baseCurrency.toUpperCase();
  const addBilled = (minor: number, currencyCode: string | null) => {
    billedMinor += minor;
    const code = (currencyCode || baseCode).toUpperCase();
    billedByCurrency.set(code, (billedByCurrency.get(code) ?? 0) + minor);
  };
  let secById: Map<string, number> | null = null;
  for (const l of lineRows) {
    const raw = isRecord(l.raw) ? l.raw : {};
    const amountMinor = toThousandths(l.amount);
    if (raw.project_id !== undefined && raw.project_id !== null && String(raw.project_id) !== "") {
      if (String(raw.project_id) === projectSourceId) {
        addBilled(amountMinor, l.currencyCode);
      }
      continue;
    }
    const ids = lineTimeEntryIds(l.entries);
    if (ids.length === 0) continue;
    const mine = ids.filter((id) => seconds.has(id));
    if (mine.length === 0) continue;
    if (mine.length === ids.length) {
      addBilled(amountMinor, l.currencyCode);
      continue;
    }
    // Every entry's seconds, read once for all the shared lines (not once per line).
    const secs = (secById ??= new Map(
      db
        .select({ id: timeEntries.sourceId, d: timeEntries.duration })
        .from(timeEntries)
        .all()
        .map((r) => [r.id, Number(r.d ?? 0)]),
    ));
    const total = ids.reduce((s, id) => s + (secs.get(id) ?? 0), 0);
    const part = mine.reduce((s, id) => s + (secs.get(id) ?? 0), 0);
    // A share of a line, rounded to what the invoice's currency can hold (a cent, or a fils for KWD).
    addBilled(
      total > 0
        ? toThousandths(roundMoney((amountMinor * part) / total / 1000, l.currencyCode))
        : 0,
      l.currencyCode,
    );
  }
  const billedAmount = fromThousandths(billedMinor);

  const billableEntries = entries.filter(
    (e) => e.billable !== false && !(e.activeTimer && e.isLogged === false),
  );
  const billedEntries = billableEntries.filter((e) => e.billed);
  const flat = isFlatRateProject(proj);
  const billedStatus = flat
    ? billedMinor > 0
      ? "billed"
      : "unbilled"
    : billableEntries.length > 0 && billedEntries.length === billableEntries.length
      ? "billed"
      : billedEntries.length > 0
        ? "partially_billed"
        : "unbilled";

  const raw = isRecord(proj.rawJson) ? { ...proj.rawJson } : {};
  raw.logged_duration = loggedDuration;
  raw.billed_status = billedStatus;
  raw.billed_amount = billedAmount;
  raw.billed_by_currency = Object.fromEntries(
    Array.from(billedByCurrency)
      .filter(([, minor]) => minor !== 0)
      .map(([code, minor]) => [code, fromThousandths(minor)]),
  );
  raw.billed_in_full = billedInFullMark(db, proj, raw, billedByCurrency);
  delete raw.billed_flat_full_by_currency;

  db.update(projects)
    .set({
      loggedDuration,
      billedStatus,
      billedAmount,
      rawJson: raw,
    })
    .where(eq(projects.sourceId, projectSourceId))
    .run();

  return getResource(db, "projects", projectSourceId);
}

/** Projects an invoice bills: from lines marked with a project and from the time entries it lists. */
function projectsOnInvoice(db: DatabaseClient, invoiceSourceId: string): Set<string> {
  const out = new Set<string>();
  for (const l of db
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceSourceId, invoiceSourceId))
    .all()) {
    const raw = isRecord(l.rawJson) ? l.rawJson : {};
    if (raw.project_id !== undefined && raw.project_id !== null && String(raw.project_id) !== "")
      out.add(String(raw.project_id));
  }
  for (const te of db
    .select()
    .from(timeEntries)
    .where(eq(timeEntries.invoiceSourceId, invoiceSourceId))
    .all()) {
    if (te.projectSourceId) out.add(te.projectSourceId);
  }
  return out;
}

function invoiceLabel(db: DatabaseClient, invoiceSourceId: string | null | undefined): string {
  if (!invoiceSourceId) return "";
  const inv = db
    .select({ n: invoices.invoiceNumber })
    .from(invoices)
    .where(eq(invoices.sourceId, invoiceSourceId))
    .get();
  return inv?.n || invoiceSourceId;
}

/**
 * Refuses (409) a timer on billed time: time billed on an invoice, marked billed by hand, or applied
 * to a retainer period whose excess hours are invoiced. Starting or stopping it would change the
 * duration and date its invoice bills (#275). Retainer time in an open period is fine.
 */
function assertTimerOnUnbilledTime(db: DatabaseClient, te: typeof timeEntries.$inferSelect): void {
  const excess = lockedRetainerExcessInvoice(db, te);
  if (excess)
    throw httpError(
      409,
      `This time's retainer period has its excess hours billed on invoice ${invoiceLabel(db, excess)}, so it can't be timed. Start a new timer instead.`,
    );
  if (!te.billed || isRetainerTime(te)) return;
  const inv = te.invoiceSourceId
    ? db
        .select({ v: invoices.visibilityState })
        .from(invoices)
        .where(eq(invoices.sourceId, te.invoiceSourceId))
        .get()
    : undefined;
  throw httpError(
    409,
    inv && Number(inv.v ?? 0) !== 1
      ? `This time is billed on invoice ${invoiceLabel(db, te.invoiceSourceId)}, so its duration can't change. Start a new timer instead.`
      : "This time is marked billed, so its duration can't change. Mark it unbilled first, or start a new timer.",
  );
}

/** The parts of a time entry an invoice bills: its duration, day and project. */
function billedAsSnapshot(te: typeof timeEntries.$inferSelect) {
  return {
    duration: te.duration ?? 0,
    date: (te.localStartedAt || te.startedAt || "").slice(0, 10),
    project: te.projectSourceId ?? null,
  };
}

/** True when time released from a deleted invoice was changed since that invoice billed it. */
function changedSinceBilled(te: typeof timeEntries.$inferSelect): boolean {
  const raw = isRecord(te.rawJson) ? te.rawJson : {};
  const was = isRecord(raw.billed_as) ? raw.billed_as : null;
  if (!was) return false;
  const now = billedAsSnapshot(te);
  return (
    Number(was.duration ?? 0) !== now.duration ||
    String(was.date ?? "") !== now.date ||
    (was.project ?? null) !== now.project
  );
}

/**
 * Marks time entries billed on an invoice. Refuses (409) an entry that is already billed, on
 * another invoice or marked billed by hand, so time is never invoiced twice.
 */
function linkTimeEntriesToInvoice(
  db: DatabaseClient,
  invoiceSourceId: string,
  ids: string[],
): Set<string> {
  const touched = new Set<string>();
  for (const id of Array.from(new Set(ids))) {
    const te = db.select().from(timeEntries).where(eq(timeEntries.sourceId, id)).get();
    if (!te) throw httpError(400, `Time entry ${id} doesn't exist`);
    if (te.invoiceSourceId === invoiceSourceId) continue;
    if (te.billed) {
      const where = te.invoiceSourceId ? ` on invoice ${invoiceLabel(db, te.invoiceSourceId)}` : "";
      throw httpError(
        409,
        `Time entry ${id} is already billed${where}. Remove it from that invoice first.`,
      );
    }
    if (te.activeTimer && !te.isLogged)
      throw httpError(409, `Time entry ${id} is a running timer. Stop it before invoicing it.`);
    const raw = isRecord(te.rawJson) ? { ...te.rawJson } : {};
    raw.billed = true;
    raw.invoice_id = Number(invoiceSourceId) || invoiceSourceId;
    // What the invoice bills: restoring a deleted invoice checks the time still says this (#275).
    raw.billed_as = billedAsSnapshot(te);
    db.update(timeEntries)
      .set({ billed: true, invoiceSourceId, rawJson: raw })
      .where(eq(timeEntries.sourceId, id))
      .run();
    if (te.projectSourceId) touched.add(te.projectSourceId);
  }
  return touched;
}

const DOCUMENT_NAMES: Partial<Record<ResourceName, string>> = {
  invoices: "Invoice",
  estimates: "Estimate",
  creditNotes: "Credit",
};

/** What a deleted document can't be: the actions it refuses. Only Restore brings it back. */
const DELETED_REFUSES: Record<string, string> = {
  send_by_email: "emailed",
  mark_sent: "marked as sent",
  mark_viewed: "marked as viewed",
  mark_draft: "marked as a draft",
  share_link: "shared",
  accept: "accepted",
  decline: "declined",
  convert_to_invoice: "converted to an invoice",
  archive: "archived",
  change_status: "given a new status",
};

/**
 * Refuses (409) an action on a deleted invoice, estimate or credit. An archived invoice counts in
 * the books, so archiving one would bring it back without restore's checks (its time, expenses and
 * estimate billed elsewhere).
 */
export function assertDocumentNotDeleted(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  action: string,
): void {
  const name = DOCUMENT_NAMES[resource];
  const refused = DELETED_REFUSES[action];
  if (!name || !refused) return;
  const doc = getResource(db, resource, sourceId) as Record<string, unknown> | undefined;
  if (Number(doc?.visibilityState ?? 0) !== 1) return;
  const number = doc?.invoiceNumber || doc?.estimateNumber || doc?.creditNumber || sourceId;
  throw httpError(
    409,
    `${name} ${String(number)} was deleted, so it can't be ${refused}. Restore it first.`,
  );
}

/**
 * Restoring a deleted invoice (#242): deleting it released its time and expenses, so they bill on
 * it again. Refuses (409) when any of them has been billed on another invoice since, or when it would
 * bill a flat-rate project more than its price, so nothing is invoiced twice. Time or expenses
 * deleted since are skipped.
 * Returns the projects it bills: recompute their totals once the invoice is live again.
 */
function relinkRestoredInvoice(db: DatabaseClient, invoiceSourceId: string): Set<string> {
  const lines = db
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceSourceId, invoiceSourceId))
    .all();
  const timeIds = new Set<string>();
  const expenseIds = new Set<string>();
  const projectIds = new Set<string>();
  for (const l of lines) {
    for (const id of lineTimeEntryIds(l.modernTimeEntriesJson)) timeIds.add(id);
    if (l.expenseSourceId) expenseIds.add(l.expenseSourceId);
    const raw = isRecord(l.rawJson) ? l.rawJson : {};
    if (raw.project_id !== undefined && raw.project_id !== null && String(raw.project_id) !== "")
      projectIds.add(String(raw.project_id));
  }

  const conflicts: string[] = [];
  const elsewhere = new Set<string>();
  const toLink: string[] = [];
  const changedTime: string[] = [];
  const timeProjects = new Map<string, string | null>();
  for (const id of timeIds) {
    const te = db.select().from(timeEntries).where(eq(timeEntries.sourceId, id)).get();
    if (te) timeProjects.set(id, te.projectSourceId);
    if (!te || te.invoiceSourceId === invoiceSourceId) continue;
    if (te.billed) {
      conflicts.push("time");
      if (te.invoiceSourceId) elsewhere.add(invoiceLabel(db, te.invoiceSourceId));
    } else if (changedSinceBilled(te)) changedTime.push(id);
    else toLink.push(id);
  }
  // Time edited after the invoice was deleted: restoring would bill the old hours while locking
  // the new ones on it. Refuse, so the invoice bills what its time says (#275).
  if (changedTime.length > 0 && conflicts.length === 0)
    throw httpError(
      409,
      `Invoice ${invoiceLabel(db, invoiceSourceId)} can't be restored: ${changedTime.length === 1 ? "a time entry it billed has" : `${changedTime.length} time entries it billed have`} changed since it was deleted (duration, date or project). Change ${changedTime.length === 1 ? "it" : "them"} back, or create a new invoice for the time.`,
    );
  const expensesToLink: string[] = [];
  for (const id of expenseIds) {
    const exp = db.select().from(expenses).where(eq(expenses.sourceId, id)).get();
    if (!exp || exp.visibilityState === 1 || exp.invoiceSourceId === invoiceSourceId) continue;
    const other = exp.invoiceSourceId
      ? db
          .select({ v: invoices.visibilityState })
          .from(invoices)
          .where(eq(invoices.sourceId, exp.invoiceSourceId))
          .get()
      : undefined;
    if (other && other.v !== 1) {
      conflicts.push("expense");
      elsewhere.add(invoiceLabel(db, exp.invoiceSourceId));
    } else expensesToLink.push(id);
  }
  if (conflicts.length > 0) {
    const what = [
      conflicts.includes("time") ? "time" : "",
      conflicts.includes("expense") ? "expenses" : "",
    ]
      .filter(Boolean)
      .join(" and ");
    const where =
      elsewhere.size > 0
        ? ` on invoice ${Array.from(elsewhere).join(", ")}`
        : " on another invoice or marked billed";
    throw httpError(
      409,
      `Invoice ${invoiceLabel(db, invoiceSourceId)} can't be restored: some of its ${what} is now billed${where}. Remove ${conflicts.length === 1 ? "it" : "them"} from that invoice (or delete it) first, so nothing is billed twice.`,
    );
  }
  const invoice = db
    .select({ client: invoices.clientSourceId, currencyCode: invoices.currencyCode })
    .from(invoices)
    .where(eq(invoices.sourceId, invoiceSourceId))
    .get();
  // A flat-rate project's price is billed once: with what other invoices billed since, this one may
  // bring it up to its price, not above it.
  for (const pid of projectIds) {
    const p = db.select().from(projects).where(eq(projects.sourceId, pid)).get();
    if (!p || !isFlatRateProject(p) || !(num(p.billedAmount) > 0)) continue;
    const billing = flatProjectBilling(
      p,
      invoice?.currencyCode || loadReportBusinessInfo(db).baseCurrency,
    );
    let billed = toThousandths(billing.billed);
    for (const l of lines) {
      const raw = isRecord(l.rawJson) ? l.rawJson : {};
      const marked = str(raw.project_id);
      if (
        marked
          ? marked === pid
          : lineTimeEntryIds(l.modernTimeEntriesJson).some((id) => timeProjects.get(id) === pid)
      )
        billed += toThousandths(l.amount);
    }
    if (billing.billedInFull || billed > toThousandths(billing.price))
      throw httpError(
        409,
        `Invoice ${invoiceLabel(db, invoiceSourceId)} can't be restored: its flat-rate project ${p.title || pid} would be billed more than its price of ${fromThousandths(toThousandths(billing.price))}. Delete another invoice for the project, or take the project off it, first.`,
      );
  }
  const touched = linkTimeEntriesToInvoice(db, invoiceSourceId, toLink);
  // Time on an invoice is the invoice's client's: deleting it gave the time to the project's new
  // client (#580), so restoring it takes the time back.
  const invoiceClient = invoice?.client ?? null;
  if (invoiceClient)
    for (const id of toLink) {
      const te = db.select().from(timeEntries).where(eq(timeEntries.sourceId, id)).get();
      if (!te || (te.clientSourceId ?? null) === invoiceClient) continue;
      const raw = isRecord(te.rawJson) ? { ...te.rawJson } : {};
      raw.client_id = Number(invoiceClient) || invoiceClient;
      db.update(timeEntries)
        .set({ clientSourceId: invoiceClient, rawJson: raw })
        .where(eq(timeEntries.sourceId, id))
        .run();
    }
  for (const id of expensesToLink) markExpenseInvoiced(db, id, invoiceSourceId, { newLine: false });
  for (const pid of projectIds) touched.add(pid);
  return touched;
}

/**
 * Makes time entries unbilled again (their invoice or invoice line is gone). Time on a project takes
 * the project's current client: it stayed with the old client only while that client's invoice
 * billed it, so a project moved to another client bills the new one for it (#343, #580).
 */
function releaseTimeEntries(db: DatabaseClient, ids: string[]): Set<string> {
  const touched = new Set<string>();
  for (const id of ids) {
    const te = db.select().from(timeEntries).where(eq(timeEntries.sourceId, id)).get();
    if (!te) continue;
    const raw = isRecord(te.rawJson) ? { ...te.rawJson } : {};
    raw.billed = false;
    raw.invoice_id = null;
    const projectClient = te.projectSourceId
      ? (db
          .select({ client: projects.clientSourceId })
          .from(projects)
          .where(eq(projects.sourceId, te.projectSourceId))
          .get()?.client ?? null)
      : null;
    const moved = projectClient !== null && projectClient !== (te.clientSourceId ?? null);
    if (moved) raw.client_id = Number(projectClient) || projectClient;
    db.update(timeEntries)
      .set({
        billed: false,
        invoiceSourceId: null,
        rawJson: raw,
        ...(moved ? { clientSourceId: projectClient } : {}),
      })
      .where(eq(timeEntries.sourceId, id))
      .run();
    // The new client's retainer, when the project applies its time to one (as moveProjectToClient).
    if (moved) syncTimeEntryRetainer(db, id);
    if (te.projectSourceId) touched.add(te.projectSourceId);
  }
  return touched;
}

// ----------------------------------------------------------------------------
// Create / Update / Delete Typed Resources (All 30+ Resources)
// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------
// Transactions
// ----------------------------------------------------------------------------

const transactionDepth = new WeakMap<object, number>();

/**
 * Runs `fn` inside one database transaction (better-sqlite3 locally, transactionSync on
 * Durable Object storage). Nested calls join the outer transaction. `fn` must be synchronous.
 */
export function inTransaction<T>(db: DatabaseClient, fn: () => T): T {
  const depth = transactionDepth.get(db) ?? 0;
  if (depth > 0) return fn();
  transactionDepth.set(db, depth + 1);
  try {
    return db.transaction(() => fn());
  } finally {
    transactionDepth.set(db, depth);
  }
}

/** What a bill's payments recorded here add up to (deleted payments left out). */
function recordedBillPaidMinor(db: DatabaseClient, billSourceId: string): number {
  // Only a payment that pays its bill counts (billPaymentProblem): one in another currency (#233)
  // or to another vendor (#257) is a Supplier Credit in the ledger, not a payment on this bill.
  const base = loadReportBusinessInfo(db).baseCurrency;
  const bill = db.select().from(bills).where(eq(bills.sourceId, billSourceId)).get();
  if (!bill) return 0;
  const currency = bill.currencyCode || base;
  return db
    .select()
    .from(billPayments)
    .where(
      and(
        eq(billPayments.billSourceId, billSourceId),
        sql`coalesce(${billPayments.visibilityState}, 0) <> 1`,
      ),
    )
    .all()
    .filter((p) => billPaymentMismatch(p, bill, base) === null)
    .reduce((s, p) => s + minorOf(p.amount, currency), 0);
}

/** The part of a bill paid with no payment recorded here (see ensureBillPaidElsewhere). */
function billPaidElsewhereMinor(rawJson: unknown, currency: string): number {
  const raw = isRecord(rawJson) ? rawJson : {};
  return present(raw.paid_elsewhere) ? Math.max(0, minorOf(raw.paid_elsewhere, currency)) : 0;
}

/** A bill's currency: its own, else the business's base currency. */
function billCurrency(db: DatabaseClient, bill: { currencyCode: string | null }): string {
  return bill.currencyCode || loadReportBusinessInfo(db).baseCurrency;
}

/**
 * A bill imported from FreshBooks keeps FreshBooks' paid amount and status, even when its payments
 * weren't imported. Before the first change made here (a payment added or deleted, or the bill
 * edited), what FreshBooks says was paid beyond the recorded payments is kept as `paid_elsewhere`,
 * so working the status out from the payments doesn't turn a paid bill unpaid. A bill made here
 * always has its paid amount equal to its payments, so it gets 0. Returns the amount, in minor units.
 */
function ensureBillPaidElsewhere(db: DatabaseClient, billSourceId: string): number {
  const bill = db.select().from(bills).where(eq(bills.sourceId, billSourceId)).get();
  if (!bill) return 0;
  const raw = isRecord(bill.rawJson) ? bill.rawJson : {};
  const currency = billCurrency(db, bill);
  if (raw.paid_elsewhere !== undefined) return billPaidElsewhereMinor(raw, currency);
  const totalMinor = minorOf(bill.amount, currency);
  let paidMinor = minorOf(bill.paidAmount, currency);
  // FreshBooks' "paid" with no paid amount: the whole bill.
  if (
    (bill.status ?? "").toLowerCase() === "paid" &&
    minorOf(bill.outstandingAmount, currency) <= 0
  )
    paidMinor = Math.max(paidMinor, totalMinor);
  const elsewhere = Math.max(0, paidMinor - recordedBillPaidMinor(db, billSourceId));
  db.update(bills)
    .set({ rawJson: { ...raw, paid_elsewhere: formatCurrencyMinor(elsewhere, currency) } })
    .where(eq(bills.sourceId, billSourceId))
    .run();
  return elsewhere;
}

/**
 * A bill's paid and outstanding amounts and status, from the payments it still has. Run after a
 * payment is added or deleted, or the bill's total changes, so deleting a payment reopens the bill.
 */
export function recomputeBillPaid(db: DatabaseClient, billSourceId: string) {
  const bill = db.select().from(bills).where(eq(bills.sourceId, billSourceId)).get();
  if (!bill) return;
  const scaleCurrency = billCurrency(db, bill);
  const paidMinor =
    recordedBillPaidMinor(db, billSourceId) + billPaidElsewhereMinor(bill.rawJson, scaleCurrency);
  const outMinor = Math.max(0, minorOf(bill.amount, scaleCurrency) - paidMinor);
  const prev = (bill.status ?? "").toLowerCase();
  const status =
    paidMinor <= 0 ? (prev === "draft" ? "draft" : "unpaid") : outMinor <= 0 ? "paid" : "partial";
  const currency = bill.currencyCode ?? "";
  const raw = isRecord(bill.rawJson) ? bill.rawJson : {};
  db.update(bills)
    .set({
      paidAmount: formatCurrencyMinor(paidMinor, scaleCurrency),
      outstandingAmount: formatCurrencyMinor(outMinor, scaleCurrency),
      status,
      rawJson: {
        ...raw,
        paid: moneyObj(majorOf(paidMinor, scaleCurrency), currency),
        outstanding: moneyObj(majorOf(outMinor, scaleCurrency), currency),
        status,
      },
    })
    .where(eq(bills.sourceId, billSourceId))
    .run();
}

/**
 * Deletes a bill's payments along with the bill. FreshBooks deletes a bill's payments with it (the
 * Delete dialog says so), so the ledger keeps no payment to Accounts Payable for a bill that is gone
 * (#159). Each payment must be deletable itself: not dated in the locked period and not in a
 * completed bank reconciliation, else nothing is deleted.
 */
function deleteBillPayments(db: DatabaseClient, billSourceId: string) {
  const paid = db
    .select({ sourceId: billPayments.sourceId, rawJson: billPayments.rawJson })
    .from(billPayments)
    .where(
      and(
        eq(billPayments.billSourceId, billSourceId),
        sql`coalesce(${billPayments.visibilityState}, 0) <> 1`,
      ),
    )
    .all();
  for (const p of paid) {
    assertTransactionUnlocked(db, "billPayments", p.sourceId);
    assertRecordDeletable(db, "billPayments", p.sourceId);
  }
  for (const p of paid) {
    // Marked, so restoring the bill brings back the payments deleted with it (#342).
    const raw = isRecord(p.rawJson) ? p.rawJson : {};
    db.update(billPayments)
      .set({ visibilityState: 1, rawJson: { ...raw, deleted_with_bill: true } })
      .where(eq(billPayments.sourceId, p.sourceId))
      .run();
    unmatchDeletedRecord(db, "bill_payment", p.sourceId);
  }
}

/**
 * Restoring a deleted bill brings back the payments that were deleted with it (#342), so a bill paid
 * in full comes back paid, not owing its whole total. Payments deleted on their own before the bill
 * stay deleted. Refused (nothing restored) when one is dated in the locked period.
 */
function restoreBillPayments(db: DatabaseClient, billSourceId: string) {
  const deleted = db
    .select({ sourceId: billPayments.sourceId, rawJson: billPayments.rawJson })
    .from(billPayments)
    .where(
      and(
        eq(billPayments.billSourceId, billSourceId),
        eq(billPayments.visibilityState, 1),
        sql`json_extract(${billPayments.rawJson}, '$.deleted_with_bill') = 1`,
      ),
    )
    .all();
  for (const p of deleted) assertTransactionUnlocked(db, "billPayments", p.sourceId);
  for (const p of deleted) {
    const raw = isRecord(p.rawJson) ? { ...p.rawJson } : {};
    delete raw.deleted_with_bill;
    db.update(billPayments)
      .set({ visibilityState: 0, rawJson: raw })
      .where(eq(billPayments.sourceId, p.sourceId))
      .run();
    rematchRestoredRecord(db, "bill_payment", p.sourceId);
  }
}

/** A bill's lines in FreshBooks' shape and its totals, in minor units. */
type BillMoney = {
  lines: Record<string, unknown>[];
  subtotalMinor: number;
  taxMinor: number;
  totalMinor: number;
  /** The first line's category: what the Bills list shows. */
  category: string | null;
};

/** Body keys of a second tax, which a bill takes on its lines only (#310). */
const SECOND_TAX_KEYS = [
  "taxName2",
  "tax_name2",
  "taxPercent2",
  "tax_percent2",
  "taxAmount2",
  "tax_amount2",
] as const;

const BILL_MONEY_KEYS = [
  "lines",
  "amount",
  "subtotal",
  "tax",
  "taxAmount",
  "tax_amount",
  "taxName",
  "tax_name",
  "taxName1",
  "tax_name1",
  "taxPercent",
  "tax_percent",
  "taxPercent1",
  "tax_percent1",
  "category",
  "categorySourceId",
  "categoryid",
  "category_id",
  ...SECOND_TAX_KEYS,
];

const present = (v: unknown) => v !== undefined && v !== null && v !== "";

/** The ledger looks up a bill category by ID first. Never recover an ID by line position:
 * an edit can add, remove or reorder lines. Older callers send only the saved name. */
function billCategories(db: DatabaseClient, previous: Record<string, unknown>[]) {
  const categories = db
    .select({
      sourceId: expenseCategories.sourceId,
      category: expenseCategories.category,
      state: expenseCategories.visibilityState,
    })
    .from(expenseCategories)
    .all();
  const byId = new Map(categories.map((c) => [c.sourceId, c]));
  const byName = new Map<string, Set<string>>();
  const saved = new Map<string, Set<string | null>>();
  for (const c of categories) {
    const key = c.category?.trim().toLowerCase();
    if (!key || c.state === 1) continue;
    const ids = byName.get(key) ?? new Set<string>();
    ids.add(c.sourceId);
    byName.set(key, ids);
  }
  for (const line of previous) {
    const { sourceId, name } = billLineCategory(line);
    const key = name?.toLowerCase() ?? "";
    const ids = saved.get(key) ?? new Set<string | null>();
    ids.add(sourceId);
    saved.set(key, ids);
  }
  return (line: Record<string, unknown>) => {
    const { sourceId, name } = billLineCategory(line);
    const key = name?.toLowerCase() ?? "";
    const prior = saved.get(key);
    if (line.categorySourceId !== undefined && str(line.categorySourceId) !== sourceId) {
      throw httpError(400, "Conflicting bill category IDs. Send only categorySourceId.");
    }
    if (sourceId) {
      const match = byId.get(sourceId);
      if (
        !prior?.has(sourceId) &&
        (!match || match.state === 1 || (name && key !== match.category?.trim().toLowerCase()))
      ) {
        throw httpError(400, "Use a valid categorySourceId and its matching category name");
      }
      return {
        category: prior?.has(sourceId) ? name : (name ?? match?.category ?? null),
        categoryid: sourceId,
      };
    }
    // A form that changed the selection sends categorySourceId: null to opt out of carry-over.
    if (!name) return { category: null };
    const ids = new Set(byName.get(key));
    if (line.categorySourceId === undefined && prior) {
      for (const id of prior) if (id) ids.add(id);
    }
    if (ids.size > 1 || (line.categorySourceId === undefined && prior && prior.size > 1)) {
      throw Object.assign(
        httpError(409, `Ambiguous category "${name}". Send categorySourceId on each line.`),
        { details: { code: "bill_category_required", category: name } },
      );
    }
    const id = ids.values().next().value;
    return id ? { category: name, categoryid: id } : { category: name };
  };
}

/**
 * The lines and totals of a new or edited bill. FreshBooks bills have lines, each with a category,
 * a description, an amount and its tax (support.freshbooks.com "How do bills work?"), so `lines`
 * takes several: `{ category, categorySourceId, description, amount, taxName, taxPercent, taxAmount }`, with an
 * optional second tax (`taxName2`, `taxPercent2`, `taxAmount2`, #310). A line's tax is its
 * `taxAmount` when sent, else its rate (sent, or the named tax's from Settings → Taxes) of the
 * amount; a tax amount with no name is matched to a configured tax (pickBillTax). A compound tax
 * beside a primary one is charged on the amount plus the primary tax (lineCompounding).
 *
 * Without `lines` the bill is one line from `amount` (the total with tax), `subtotal`, `tax` and
 * `category`, as the API has always taken them. On an edit (`prev` is the stored bill) what isn't
 * sent is kept: sending only `amount` keeps the tax and its name and changes the cost.
 */
function billMoneyFromBody(
  db: DatabaseClient,
  body: Body,
  currency: string,
  prev?: { amount: unknown; rawJson: Record<string, unknown> },
): BillMoney {
  // Minor units of the bill's currency: cents, or fils for KWD (#481).
  const billScale = moneyScale(currency);
  const toMinor = (v: number) => toMinorAt(v, billScale);
  const fromMinor = (m: number) => fromMinorAt(m, billScale);
  // Rate × Qty rounded once to what the currency keeps (whole yen for JPY), as an invoice line is.
  const lineMinor = (qty: string, rate: string) => toMinor(lineAmountIn(qty, rate, currency));
  const allConfigured = uniqueTaxesByName(
    db
      .select({
        id: taxes.id,
        name: taxes.name,
        amount: taxes.amount,
        visibilityState: taxes.visibilityState,
      })
      .from(taxes)
      .all(),
  );
  const configured = allConfigured.filter(isActiveTax);
  const taxFields = (
    subtotalMinor: number,
    taxMinor: number,
    requested: { name: string | null; percent: string | null },
  ): Record<string, unknown> => {
    if (taxMinor <= 0) return {};
    const picked = pickBillTax(
      requested.name ? allConfigured : configured,
      subtotalMinor,
      taxMinor,
      requested,
      currency,
    );
    if ("choices" in picked)
      throw Object.assign(
        httpError(400, `Choose which tax this is: ${picked.choices.join(", ")}`),
        { details: { code: "bill_tax_required", taxes: picked.choices } },
      );
    return {
      tax_name1: picked.name,
      tax_percent1: picked.percent,
      tax_amount1: moneyObj(fromMinor(taxMinor), currency),
    };
  };

  // A line's taxes (#310): up to two, as on a FreshBooks bill line and on invoice lines. Each is
  // the amount sent, else its rate (sent, or the named tax's from Settings → Taxes) of the line;
  // a compound tax beside a primary one (lineCompounding, the invoices' rule) is charged on the
  // line plus the primary tax and is stored second, with `compounded_tax`.
  const isCompound = compoundTaxes(db);
  const who = (label: string) => (label === "The" ? "The line" : label);
  const configuredRate = (name: string | null) =>
    name
      ? (allConfigured.find((t) => t.name?.trim().toLowerCase() === name.toLowerCase())?.amount ??
        null)
      : null;
  type LineTax = {
    name: string | null;
    percent: string | null;
    /** The tax as sent, or null to work it out from the rate. */
    explicitMinor: number | null;
    /** What the tax is charged on: the line, or the line plus the primary tax when compound. */
    baseMinor: number;
    minor: number;
  };
  const billLineTaxes = (
    l: Record<string, unknown>,
    label: string,
    amountMinor: number,
  ): { taxes: LineTax[]; compounded: boolean } => {
    const slot = (i: 1 | 2) => {
      const name =
        i === 1
          ? str(l.taxName ?? l.taxName1 ?? l.tax_name1 ?? l.tax_name)
          : str(l.taxName2 ?? l.tax_name2);
      const percent =
        i === 1
          ? str(l.taxPercent ?? l.taxPercent1 ?? l.taxRate1 ?? l.tax_percent1 ?? l.tax_percent)
          : str(l.taxPercent2 ?? l.taxRate2 ?? l.tax_percent2);
      const amountIn =
        i === 1
          ? (l.taxAmount ?? l.taxAmount1 ?? l.tax_amount1 ?? l.tax_amount ?? l.tax)
          : (l.taxAmount2 ?? l.tax_amount2);
      const value = isRecord(amountIn) ? amountIn.amount : amountIn;
      const explicitMinor = present(value)
        ? toMinor(
            checkedAmount(
              value,
              `${label} ${i === 1 ? "tax" : "second tax"}`,
              {
                allowZero: true,
              },
              currency,
            ),
          )
        : null;
      return { name, percent, explicitMinor, baseMinor: amountMinor, minor: 0 };
    };
    const taxes = [slot(1), slot(2)].filter((t) => t.name || t.percent || t.explicitMinor !== null);
    const [a, b] = taxes.map((t) => t.name?.toLowerCase());
    if (a && a === b) throw httpError(400, `${who(label)} has the same tax twice`);
    const { swap, compounded } = lineCompounding(
      { taxName1: taxes[0]?.name, taxName2: taxes[1]?.name },
      isCompound,
    );
    if (swap) taxes.reverse();
    for (const [i, t] of taxes.entries()) {
      if (i === 1 && compounded) t.baseMinor = amountMinor + taxes[0].minor;
      const rate = t.percent ?? configuredRate(t.name);
      t.minor =
        t.explicitMinor ??
        (rate ? roundMinorToCurrency(percentOfMinor(t.baseMinor, rate), currency) : 0);
    }
    return { taxes, compounded };
  };
  /** The stored tax slots of a line (FreshBooks' shape): taxes that come to nothing are left out. */
  const billLineTaxFields = (
    { taxes, compounded }: { taxes: LineTax[]; compounded: boolean },
    label: string,
  ): Record<string, unknown> => {
    const charged = taxes.filter((t) => t.minor > 0);
    const out: Record<string, unknown> = {};
    let first: string | null = null;
    charged.forEach((t, i) => {
      // An unnamed second tax is matched among the taxes other than the first.
      const pool = t.name ? allConfigured : configured;
      const choices = first
        ? pool.filter((c) => c.name?.trim().toLowerCase() !== first!.toLowerCase())
        : pool;
      const picked = pickBillTax(
        choices,
        t.baseMinor,
        t.minor,
        { name: t.name, percent: t.percent },
        currency,
      );
      if ("choices" in picked)
        throw Object.assign(
          httpError(
            400,
            `Choose which tax ${i === 0 ? "this is" : "the second tax is"}: ${picked.choices.join(", ")}`,
          ),
          { details: { code: "bill_tax_required", taxes: picked.choices } },
        );
      if (first && picked.name.toLowerCase() === first.toLowerCase())
        throw httpError(400, `${who(label)} has the same tax twice`);
      first ??= picked.name;
      out[`tax_name${i + 1}`] = picked.name;
      out[`tax_percent${i + 1}`] = picked.percent;
      out[`tax_amount${i + 1}`] = moneyObj(fromMinor(t.minor), currency);
    });
    if (charged.length === 2 && compounded) out.compounded_tax = true;
    return out;
  };

  const prevRaw = prev?.rawJson ?? {};
  const prevLines = Array.isArray(prevRaw.lines) ? prevRaw.lines.filter(isRecord) : [];
  const previous = prevLines.length ? prevLines : prev ? [prevRaw] : [];
  const resolveCategory = billCategories(db, previous);
  const hasCategory = (row: Record<string, unknown>) =>
    ["category", "categorySourceId", "categoryid", "category_id"].some((k) => row[k] !== undefined);
  if (Array.isArray(body.lines)) {
    const lines: Record<string, unknown>[] = [];
    let subtotalMinor = 0;
    let taxMinor = 0;
    const many = body.lines.length > 1;
    const needsSelection =
      (many || previous.length > 1) && previous.some((row) => billLineCategory(row).sourceId);
    body.lines.forEach((l: unknown, i: number) => {
      if (!isRecord(l)) throw httpError(400, `Line ${i + 1} isn't a bill line`);
      const label = many ? `Line ${i + 1}` : "The";
      // Rate × Qty, as on a FreshBooks bill line; a line with neither is its amount (qty 1).
      const qtyIn = l.quantity ?? l.qty;
      const rateIn = isRecord(l.unit_cost)
        ? l.unit_cost.amount
        : (l.unitCost ?? l.unit_cost ?? l.rate);
      const byRate = present(qtyIn) || present(rateIn);
      let quantity = "1";
      let unitCost: string;
      let amountMinor: number;
      if (byRate) {
        const q = present(qtyIn) ? Number(qtyIn) : 1;
        if (!Number.isFinite(q) || q < 0)
          throw httpError(400, `${label} quantity must be a number`);
        // The rate keeps up to UNIT_COST_DECIMALS (12.345 stays 12.345), the same rule the form and
        // invoice lines use; only the line amount is rounded.
        const r = present(rateIn) ? checkedRate(rateIn, `${label} rate`) : 0;
        quantity = String(q);
        unitCost = formatUnitCost(normalizeUnitCost(r));
        amountMinor = lineMinor(quantity, unitCost);
        if (amountMinor >= toMinor(MAX_RECORD_AMOUNT)) throw httpError(400, "Amount is too large");
      } else {
        const amountIn = l.amount ?? l.subtotal;
        amountMinor = present(amountIn)
          ? toMinor(checkedAmount(amountIn, `${label} amount`, { allowZero: true }, currency))
          : 0;
        unitCost = formatCurrencyMinor(amountMinor, currency);
      }
      const category = resolveCategory(
        !many && previous.length === 1 && !hasCategory(l) ? previous[0]! : l,
      );
      const description = str(l.description);
      const lineTaxes = billLineTaxes(l, label, amountMinor);
      const lineTaxMinor = lineTaxes.taxes.reduce((s, t) => s + t.minor, 0);
      // A blank row in the form is not a line.
      if (
        amountMinor === 0 &&
        lineTaxMinor === 0 &&
        !category.category &&
        !category.categoryid &&
        !description
      )
        return;
      if (needsSelection && !hasCategory(l)) {
        throw Object.assign(
          httpError(
            409,
            `${label} needs a category. Send categorySourceId or category: null to clear it.`,
          ),
          { details: { code: "bill_category_required", line: i + 1 } },
        );
      }
      lines.push({
        description,
        ...category,
        quantity,
        unit_cost: { amount: unitCost, code: currency },
        amount: moneyObj(fromMinor(amountMinor), currency),
        ...billLineTaxFields(lineTaxes, label),
      });
      subtotalMinor += amountMinor;
      taxMinor += lineTaxMinor;
    });
    const totalMinor = subtotalMinor + taxMinor;
    if (totalMinor <= 0) throw httpError(400, "Enter the bill amount");
    if (totalMinor >= toMinor(MAX_RECORD_AMOUNT)) throw httpError(400, "Amount is too large");
    const category = (lines.map((l) => l.category).find(Boolean) as string | undefined) ?? null;
    return { lines, subtotalMinor, taxMinor, totalMinor, category };
  }

  // One line, from the bill's amount, subtotal and tax.
  if (prev && prevLines.length > 1)
    throw httpError(400, "This bill has several lines: send them all as `lines` to change it");
  const prevLine = prevLines[0] ?? {};
  // A second tax goes on a line (#310): the bill-level fields name one tax.
  if (SECOND_TAX_KEYS.some((k) => present(body[k])))
    throw httpError(400, "Send a second tax on its line, in `lines`");
  const taxIn = body.tax ?? body.taxAmount ?? body.tax_amount;
  const hasTax = present(taxIn);
  const prevTaxMinor = prev ? billTaxMinor(prevRaw, currency) : 0;
  const taxMinor = hasTax
    ? toMinor(checkedAmount(taxIn, "Tax", { allowZero: true }, currency))
    : taxIn === undefined
      ? prevTaxMinor
      : 0;
  const subtotalIn = body.subtotal;
  const hasSubtotal = present(subtotalIn);
  const hasAmount = present(body.amount);
  let totalMinor: number;
  let subtotalMinor: number;
  if (hasAmount) {
    totalMinor = toMinor(checkedAmount(body.amount, "Amount", {}, currency));
    subtotalMinor = hasSubtotal
      ? toMinor(checkedAmount(subtotalIn, "Subtotal", { allowZero: true }, currency))
      : totalMinor - taxMinor;
  } else if (hasSubtotal) {
    subtotalMinor = toMinor(checkedAmount(subtotalIn, "Amount", {}, currency));
    totalMinor = subtotalMinor + taxMinor;
  } else if (prev) {
    subtotalMinor = toMinor(num(prev.amount)) - prevTaxMinor;
    totalMinor = subtotalMinor + taxMinor;
  } else throw httpError(400, "Enter the bill amount");
  if (subtotalMinor < 0 || subtotalMinor + taxMinor !== totalMinor)
    throw httpError(400, "The subtotal plus the tax must equal the bill amount");
  if (totalMinor >= toMinor(MAX_RECORD_AMOUNT)) throw httpError(400, "Amount is too large");
  const selection = hasCategory(body) ? body : (prevLines[0] ?? prevRaw);
  const categoryFields = resolveCategory(selection);
  const category = categoryFields.category;
  const requestedName = str(body.taxName ?? body.tax_name ?? body.taxName1 ?? body.tax_name1);
  const requestedPercent = str(
    body.taxPercent ?? body.tax_percent ?? body.taxPercent1 ?? body.tax_percent1,
  );
  // An edit that doesn't name the tax keeps the one the bill has.
  const keepPrevTax = !requestedName && !hasTax && Boolean(str(prevLine.tax_name1));
  // A line with two taxes keeps both unless the tax is changed, which needs the line itself.
  const prevHasTwoTaxes = Boolean(str(prevLine.tax_name2 ?? prevLine.taxName2));
  if (prevHasTwoTaxes && (requestedName || requestedPercent || taxIn !== undefined))
    throw httpError(400, "This bill's line has two taxes: send it in `lines` to change its tax");
  const notes = body.notes !== undefined ? str(body.notes) : str(prevRaw.notes);
  // The line's quantity and rate stay when they still make its amount; otherwise it's 1 × amount.
  const prevQty = str(prevLine.quantity ?? prevLine.qty);
  const prevRate = str(
    isRecord(prevLine.unit_cost) ? prevLine.unit_cost.amount : prevLine.unit_cost,
  );
  const keepRate =
    prevQty !== null &&
    prevRate !== null &&
    lineMinor(prevQty, prevRate) === roundMinorToCurrency(subtotalMinor, currency);
  const lines = [
    {
      description: notes ?? category,
      ...categoryFields,
      quantity: keepRate ? prevQty : "1",
      unit_cost: {
        amount: keepRate ? prevRate : formatCurrencyMinor(subtotalMinor, currency),
        code: currency,
      },
      amount: moneyObj(fromMinor(subtotalMinor), currency),
      ...(prevHasTwoTaxes
        ? Object.fromEntries(
            [
              "tax_name1",
              "tax_percent1",
              "tax_amount1",
              "tax_name2",
              "tax_percent2",
              "tax_amount2",
              "compounded_tax",
            ]
              .filter((k) => prevLine[k] !== undefined)
              .map((k) => [k, prevLine[k]]),
          )
        : taxFields(
            subtotalMinor,
            taxMinor,
            keepPrevTax
              ? { name: str(prevLine.tax_name1), percent: str(prevLine.tax_percent1) }
              : { name: requestedName, percent: requestedPercent },
          )),
    },
  ];
  return { lines, subtotalMinor, taxMinor, totalMinor, category };
}

/** A bill line's money values in another currency code (the amounts don't change). */
function recodeBillLine(line: unknown, currency: string): unknown {
  if (!isRecord(line)) return line;
  const out: Record<string, unknown> = { ...line };
  for (const k of ["amount", "unit_cost", "tax_amount1", "tax_amount2"]) {
    if (isRecord(out[k])) out[k] = { ...(out[k] as Record<string, unknown>), code: currency };
  }
  return out;
}

/**
 * A new bill payment, checked against its bill (#233), the way FreshBooks only lets a payment pay
 * what a bill still owes: the bill exists, isn't deleted and isn't a draft; the amount is more than
 * zero and no more than the bill still owes after its other payments; the vendor and currency are
 * the bill's (taken from the bill when not sent). A payment beyond the bill would otherwise lower
 * Accounts Payable for other suppliers and count as cost and tax on the cash basis.
 */
function checkedBillPayment(
  db: DatabaseClient,
  body: Body,
  baseCurrency: string,
): { billSourceId: string; vendorSourceId: string | null; currency: string; amountVal: string } {
  const billSourceId = str(body.billSourceId ?? body.billid ?? body.bill_id);
  if (!billSourceId) throw httpError(400, "Choose the bill this payment is for");
  const bill = db.select().from(bills).where(eq(bills.sourceId, billSourceId)).get();
  if (!bill) throw httpError(404, "Bill not found");
  if (bill.visibilityState === 1)
    throw httpError(409, "This bill was deleted. Restore it before recording a payment.");
  if ((bill.status ?? "").toLowerCase() === "draft" || !bill.issueDate)
    throw httpError(409, "This bill is a draft. Open it before recording a payment.");
  const billCurrency = (bill.currencyCode || baseCurrency).toUpperCase();
  const currency = (str(body.currencyCode ?? body.currency_code) ?? billCurrency).toUpperCase();
  if (currency !== billCurrency)
    throw httpError(
      400,
      `This bill is in ${billCurrency}. Record the payment in ${billCurrency}, the amount the bill was settled for.`,
    );
  const billVendor = bill.vendorSourceId ?? null;
  const vendorSourceId = str(body.vendorSourceId ?? body.vendorid ?? body.vendor_id) ?? billVendor;
  if (vendorSourceId !== billVendor)
    throw httpError(400, "A bill payment goes to the bill's own vendor");
  const amountMinor = minorOf(
    checkedAmount(body.amount, "Payment amount", {}, billCurrency),
    billCurrency,
  );
  // An imported bill's FreshBooks paid amount is settled before this payment counts.
  const paidMinor =
    recordedBillPaidMinor(db, billSourceId) + ensureBillPaidElsewhere(db, billSourceId);
  const owedMinor = Math.max(0, minorOf(bill.amount, billCurrency) - paidMinor);
  if (owedMinor <= 0) throw httpError(409, "This bill is already paid in full");
  if (amountMinor > owedMinor)
    throw httpError(
      409,
      `The payment is more than the ${formatCurrencyMinor(owedMinor, billCurrency)} ${billCurrency} this bill still owes`,
    );
  return {
    billSourceId,
    vendorSourceId,
    currency,
    amountVal: formatCurrencyMinor(amountMinor, billCurrency),
  };
}

/**
 * Bills → Payments to review (#257): link a stored payment that pays no bill to the bill it was
 * for. The person picks the bill; Freshbos never guesses it. The same checks as a new payment
 * (checkedBillPayment): a posted bill in the payment's currency that still owes at least the
 * payment. The payment takes the bill's vendor, and both bills' paid amounts and status follow.
 */
function linkBillPaymentToBill(
  db: DatabaseClient,
  sourceId: string,
  body: Body,
  baseCurrency: string,
) {
  const p = db.select().from(billPayments).where(eq(billPayments.sourceId, sourceId)).get();
  if (!p || p.visibilityState === 1) throw httpError(404, "Bill payment not found");
  assertTransactionUnlocked(db, "billPayments", sourceId);
  const previousBill = p.billSourceId;
  // Checked as if new: the payment doesn't count on any bill until it is linked.
  db.update(billPayments)
    .set({ billSourceId: null })
    .where(eq(billPayments.sourceId, sourceId))
    .run();
  const checked = checkedBillPayment(
    db,
    {
      billSourceId: body.billSourceId ?? body.billid ?? body.bill_id,
      currencyCode: p.currencyCode || baseCurrency,
      amount: p.amount,
    },
    baseCurrency,
  );
  const raw = isRecord(p.rawJson) ? { ...p.rawJson } : {};
  delete raw.review;
  db.update(billPayments)
    .set({
      billSourceId: checked.billSourceId,
      vendorSourceId: checked.vendorSourceId,
      rawJson: { ...raw, billid: checked.billSourceId, vendorid: checked.vendorSourceId },
    })
    .where(eq(billPayments.sourceId, sourceId))
    .run();
  recomputeBillPaid(db, checked.billSourceId);
  if (previousBill && previousBill !== checked.billSourceId) recomputeBillPaid(db, previousBill);
  return { ok: true, data: getResource(db, "billPayments", sourceId) };
}

/**
 * Bills → Payments to review (#257): keep a stored payment that pays no bill as a Supplier Credit
 * (money the supplier owes back, or an advance). It stays a Supplier Credit in the ledger; this only
 * takes it off the review list. Linking it to a bill later still works.
 */
function keepBillPaymentAsSupplierCredit(
  db: DatabaseClient,
  sourceId: string,
  baseCurrency: string,
) {
  const p = db.select().from(billPayments).where(eq(billPayments.sourceId, sourceId)).get();
  if (!p || p.visibilityState === 1) throw httpError(404, "Bill payment not found");
  const bill = p.billSourceId
    ? db.select().from(bills).where(eq(bills.sourceId, p.billSourceId)).get()
    : undefined;
  if (billPaymentProblem(p, bill, baseCurrency) === null)
    throw httpError(409, "This payment pays its bill, so there is nothing to review");
  const raw = isRecord(p.rawJson) ? p.rawJson : {};
  db.update(billPayments)
    .set({ rawJson: { ...raw, review: "supplier_credit" } })
    .where(eq(billPayments.sourceId, sourceId))
    .run();
  return { ok: true, data: getResource(db, "billPayments", sourceId) };
}

/** An amount from a request body (a number, text or a { amount, code } object) as MoneyInput. */
function moneyInput(value: unknown): string | number | null {
  const v = isRecord(value) ? value.amount : value;
  return typeof v === "string" || typeof v === "number" ? v : null;
}

/**
 * A payment amount from a request, as a number of whole cents: greater than 0, at most 2 decimal
 * places (150.005 is refused rather than shown as 150.01 and stored as 150.00) and at most
 * 999,999,999.99.
 */
function checkedPaymentAmount(value: unknown, currency?: string | null): number {
  const input = isRecord(value) ? value.amount : value;
  const problem =
    input === undefined || input === null || input === ""
      ? "Payment amount must be greater than 0"
      : moneyAmountProblem(input as string | number, currency);
  if (problem) throw httpError(400, problem.replace(/^Amounts/, "Payment amounts"));
  const scale = moneyScale(currency);
  const minor = parseMinor(input as string | number, scale);
  if (!(minor > 0)) throw httpError(400, "Payment amount must be greater than 0");
  return fromMinor(minor, scale);
}

/**
 * The 999,999,999.99 cap holds for what a payment adds up to, not only for the payment itself: an
 * invoice's paid total, and the client's credit balance an overpayment goes into. A payment that
 * would take either past it is refused (a typing mistake, and totals this size lose cents).
 * `excludePaymentSourceId` is the payment being edited, whose old amount no longer counts.
 */
function assertPaymentTotalsWithinCap(
  db: DatabaseClient,
  opts: {
    invoiceSourceId: string | null;
    clientSourceId: string | null;
    currency: string;
    amountMinor: number;
    excludePaymentSourceId?: string;
  },
) {
  const { invoiceSourceId, clientSourceId, currency, amountMinor } = opts;
  if (!invoiceSourceId) return;
  // Minor units at the currency's scale (thousandths for KWD, #460).
  const scale = moneyScale(currency);
  const max = maxMoneyMinor(currency);
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv) return;
  const otherPaidMinor = db
    .select({ sourceId: payments.sourceId, amount: payments.amount })
    .from(payments)
    .where(
      and(
        eq(payments.invoiceSourceId, invoiceSourceId),
        sql`coalesce(${payments.visibilityState}, 0) <> 1`,
      ),
    )
    .all()
    .filter((p) => p.sourceId !== opts.excludePaymentSourceId)
    .reduce((sum, p) => sum + parseMinor(p.amount ?? 0, scale), 0);
  const paidMinor = otherPaidMinor + amountMinor;
  const label = invoiceLabel(db, invoiceSourceId);
  if (paidMinor > max)
    throw httpError(
      400,
      `This payment would bring the amount paid on invoice ${label} to more than ${MAX_MONEY_TEXT}. Check the amount.`,
    );
  // What's paid over the invoice total becomes the client's credit (one overpayment credit per invoice).
  const overpaidMinor = Math.max(0, paidMinor - parseMinor(inv.amount ?? 0, scale));
  const client = clientSourceId ?? inv.clientSourceId;
  if (overpaidMinor === 0 || !client) return;
  const linked = linkedOverpaymentCredit(db, invoiceSourceId);
  const creditMinor = db
    .select()
    .from(creditNotes)
    .where(
      and(
        eq(creditNotes.clientSourceId, client),
        sql`coalesce(${creditNotes.visibilityState}, 0) = 0`,
      ),
    )
    .all()
    .filter(
      (c) =>
        c.sourceId !== linked?.sourceId &&
        (c.currencyCode || currency).toUpperCase() === currency.toUpperCase(),
    )
    .reduce((sum, c) => sum + parseMinor(c.remainingAmount ?? c.amount ?? 0, scale), 0);
  if (creditMinor + overpaidMinor > max)
    throw httpError(
      400,
      `This payment would bring the client's credit balance to more than ${MAX_MONEY_TEXT} ${currency.toUpperCase()}. Check the amount.`,
    );
}

/** The gateway an online payment went through (Stripe, PayPal…), or null for one recorded by hand. */
export function onlinePaymentGateway(p: {
  gateway?: unknown;
  fromCredit?: unknown;
}): string | null {
  if (p.fromCredit) return null;
  return str(p.gateway);
}

/**
 * An online (Stripe or PayPal) payment is what the gateway took: its amount, currency, method, date,
 * invoice and client can't be edited, only its notes (FreshBooks: online payments can't be edited;
 * refund them instead). Raising the amount would turn money never received into client credit.
 * A payment that shared one Stripe charge with other invoices is refunded the same way (#698), so
 * it isn't lowered by hand either. Fields sent back unchanged (an edit form sends them all) are fine.
 */
function assertOnlinePaymentEdit(
  db: DatabaseClient,
  sourceId: string,
  existing: Record<string, unknown>,
  body: Body,
) {
  const gateway = onlinePaymentGateway(existing);
  if (!gateway) return;
  const changed: string[] = [];
  if (body.amount !== undefined) {
    const raw = isRecord(body.amount) ? body.amount.amount : body.amount;
    // In thousandths: a KWD payment's fils count too (#460).
    const next = parseMinor(raw as string | number, 3);
    const prev = parseMinor(existing.amount as string, 3);
    if (next !== prev) changed.push("amount");
  }
  const currency = str(body.currencyCode ?? body.currency_code);
  if (currency && currency.toUpperCase() !== String(existing.currencyCode ?? "").toUpperCase())
    changed.push("currency");
  const type = str(body.type);
  if (type && type !== (str(existing.type) ?? type)) changed.push("payment method");
  const date = str(body.date);
  if (date && date !== str(existing.date)) changed.push("date");
  const invoice = str(body.invoiceSourceId ?? body.invoiceid);
  if (invoice && invoice !== str(existing.invoiceSourceId)) changed.push("invoice");
  const client = str(body.clientSourceId ?? body.clientid);
  if (client && client !== str(existing.clientSourceId)) changed.push("client");
  const { visibilityState: requestedVis } = normalizeVisibilityFields(body);
  if (requestedVis !== undefined && requestedVis !== Number(existing.visibilityState ?? 0))
    changed.push("visibility state");
  if (changed.length === 0) return;
  const list =
    changed.length === 1
      ? changed[0]
      : `${changed.slice(0, -1).join(", ")} and ${changed[changed.length - 1]}`;
  throw httpError(
    409,
    `This payment was made online through ${gateway}, so its ${list} can't be changed: only its notes can. To give money back, refund it.`,
  );
}

/** Largest amount an expense, bill or vendor payment can hold: anything above is a typing mistake. */
const MAX_RECORD_AMOUNT = 1_000_000_000;

/** A money amount from a request, refused when negative, too large (or zero, unless allowed). */
/** A unit rate (zero allowed), kept to UNIT_COST_DECIMALS rather than rounded to the cent. */
function checkedRate(value: unknown, label: string): number {
  assertUnitCost(value, label);
  const n = normalizeUnitCost(num(value));
  if (!Number.isFinite(n) || n < 0) throw httpError(400, `${label} can't be negative`);
  if (n >= MAX_RECORD_AMOUNT) throw httpError(400, `${label} is too large`);
  return n;
}

function checkedAmount(
  value: unknown,
  label: string,
  opts: { allowZero?: boolean } = {},
  currency?: string | null,
): number {
  // More decimals than the currency keeps are refused, not rounded away (#717).
  const raw = isRecord(value) ? value.amount : value;
  if (!writingStoredAmounts() && (typeof raw === "string" || typeof raw === "number")) {
    const problem = raw === "" ? null : moneyAmountProblem(raw, currency);
    if (problem) throw httpError(400, `${label}: ${problem}`);
  }
  // Rounded to the currency's decimals: 3 for KWD and the other three-decimal currencies (#481).
  const n = round2(num(value), currency);
  if (n < 0) throw httpError(400, `${label} can't be negative`);
  if (n >= MAX_RECORD_AMOUNT) throw httpError(400, `${label} is too large`);
  if (n === 0 && !opts.allowZero) throw httpError(400, `${label} must be greater than zero`);
  return n;
}

/** The expense category for an ID, refusing IDs that don't exist (or were deleted). */
function requireExpenseCategory(db: DatabaseClient, categorySourceId: string | null) {
  if (!categorySourceId) return undefined;
  const row = db
    .select()
    .from(expenseCategories)
    .where(eq(expenseCategories.sourceId, categorySourceId))
    .get();
  if (!row || row.visibilityState === 1) throw httpError(400, "Expense category not found");
  return row;
}

type ExpenseTaxSlot = { name: string | null; percent: string | null; amount: number };

/**
 * What an expense body would be saved as, without saving it: its total (tax added or backed out as
 * the create would), currency, date and merchant. The duplicate check before saving (#301) compares
 * this with the expenses already there. Null when the amount isn't a valid one.
 */
export function previewExpenseTotal(
  db: DatabaseClient,
  rawBody: Body,
): { total: number; currencyCode: string; date: string; vendor: string | null } | null {
  const body = unwrapBody(rawBody, "expenses");
  const biz = loadReportBusinessInfo(db);
  if (body.amount === undefined || body.amount === null || body.amount === "") return null;
  const currencyCode = (
    str(
      body.currencyCode ?? body.currency_code ?? (isRecord(body.amount) ? body.amount.code : null),
    ) ?? biz.baseCurrency
  ).toUpperCase();
  let entered: number;
  try {
    entered = checkedAmount(body.amount, "Amount", {}, currencyCode);
  } catch {
    return null;
  }
  const taxInclusive =
    body.taxInclusive !== undefined ? body.taxInclusive !== false : expenseAmountsIncludeTax(db);
  const amounts = expenseAmounts(
    entered,
    taxInclusive,
    [
      {
        name: str(body.taxName1),
        percent: str(body.taxPercent1 ?? body.taxRate1),
        amount: body.taxAmount1,
      },
      {
        name: str(body.taxName2),
        percent: str(body.taxPercent2 ?? body.taxRate2),
        amount: body.taxAmount2,
      },
    ],
    compoundTaxes(db),
    currencyCode,
  );
  return {
    total: amounts.total,
    currencyCode,
    date: str(body.date) ?? businessToday(biz),
    vendor: str(body.vendor),
  };
}

/**
 * Tax and total of an expense. `entered` is the amount typed in: the total paid when `taxInclusive`
 * (tax is backed out of it), otherwise the pre-tax subtotal (tax is added on top). An explicit tax
 * amount wins over the percent.
 *
 * Two taxes on the same amount (neither compound) are backed out of a total together: the subtotal
 * is total / (1 + r1 + r2) and each tax is its rate of that subtotal, so the subtotal plus both taxes
 * is the total (backing each out on its own, total × r / (100 + r), takes too much tax).
 *
 * A compound tax with a primary tax beside it (lineCompounding) is worked out on the amount plus
 * the primary tax, as on invoices: added on top, it is the rate of (subtotal + primary tax); backed
 * out of a total, it is the outer layer (total × rate / (100 + rate)) and the primary tax is backed
 * out of what is left, so the subtotal is total / ((1 + r1)(1 + r2)).
 */
function expenseAmounts(
  entered: number,
  taxInclusive: boolean,
  slots: Array<{ name: string | null; percent: string | null; amount: unknown }>,
  isCompound?: (taxName: string) => boolean,
  currency?: string | null,
): { total: number; subtotal: number; taxes: ExpenseTaxSlot[]; compounded: boolean } {
  const { swap, compounded } = isCompound
    ? lineCompounding({ taxName1: slots[0]?.name, taxName2: slots[1]?.name }, isCompound)
    : { swap: false, compounded: false };
  // Minor units at the currency's scale: fils for KWD (#481), else cents.
  const scale = moneyScale(currency);
  const toMinor = (v: unknown) => toMinorAt(v as number, scale);
  const fromMinor = (m: number) => fromMinorAt(m, scale);
  // Work out the primary tax first and the compound tax on top of it (inclusive: the other way).
  const compoundAt = compounded ? (swap ? 0 : 1) : -1;
  const primaryAt = 1 - compoundAt;
  const order = !compounded
    ? slots.map((_, i) => i)
    : taxInclusive
      ? [compoundAt, primaryAt]
      : [primaryAt, compoundAt];
  const taxes: ExpenseTaxSlot[] = slots.map((slot) => ({
    name: slot.name,
    percent: slot.percent,
    amount: 0,
  }));
  const explicit = (slot: (typeof slots)[number]) =>
    slot.amount !== undefined && slot.amount !== null && slot.amount !== "";
  // Taxes side by side in a total: backed out together, from what is left after any tax given as
  // an amount, at the sum of their rates.
  const together = taxInclusive && !compounded;
  const togetherBaseMinor = together
    ? toMinor(entered) -
      slots.reduce(
        (s, slot) =>
          s +
          (explicit(slot)
            ? toMinor(checkedAmount(slot.amount, "Tax amount", { allowZero: true }, currency))
            : 0),
        0,
      )
    : 0;
  const togetherRate = together
    ? slots.reduce((s, slot) => s + (!explicit(slot) && slot.percent ? num(slot.percent) : 0), 0)
    : 0;
  for (const i of order) {
    const slot = slots[i];
    let amount: number;
    if (explicit(slot)) {
      amount = checkedAmount(slot.amount, "Tax amount", { allowZero: true }, currency);
    } else if (slot.percent && together) {
      const rate = num(slot.percent);
      amount = fromMinor(Math.round((togetherBaseMinor * rate) / (100 + togetherRate)));
    } else if (slot.percent) {
      const rate = num(slot.percent);
      // The other tax, when this one is worked out with it: on top of it (a compound tax added
      // on), or out of what is left once the compound tax is backed out (the primary tax).
      const otherMinor = compounded && order[0] !== i ? toMinor(taxes[order[0]].amount) : 0;
      const baseMinor = taxInclusive
        ? toMinor(entered) - (compoundAt !== i ? otherMinor : 0)
        : toMinor(entered) + (compoundAt === i ? otherMinor : 0);
      amount = fromMinor(
        taxInclusive
          ? Math.round((baseMinor * rate) / (100 + rate))
          : percentOfMinor(baseMinor, rate),
      );
    } else {
      amount = 0;
    }
    // In the currency's own decimals: whole yen for JPY (#660), as invoice lines round.
    if (!explicit(slot)) amount = lineAmountIn(1, amount, currency);
    taxes[i] = { name: slot.name, percent: slot.percent, amount };
  }
  const taxMinor = taxes.reduce((s, t) => s + toMinor(t.amount), 0);
  const total = taxInclusive ? entered : fromMinor(toMinor(entered) + taxMinor);
  const subtotal = fromMinor(toMinor(total) - taxMinor);
  if (subtotal < 0) throw httpError(400, "Tax can't be more than the expense total");
  if (total >= MAX_RECORD_AMOUNT) throw httpError(400, "Amount is too large");
  return { total, subtotal, taxes, compounded };
}

/** Replaces an expense's tax rows (slots 1 and 2) with the given taxes. */
function writeExpenseTaxes(
  db: DatabaseClient,
  expenseSourceId: string,
  currency: string,
  taxes: ExpenseTaxSlot[],
) {
  db.delete(expenseTaxes).where(eq(expenseTaxes.expenseSourceId, expenseSourceId)).run();
  taxes.forEach((t, i) => {
    if (!t.name && !(t.amount > 0)) return;
    db.insert(expenseTaxes)
      .values({
        expenseSourceId,
        slot: i + 1,
        taxName: t.name ?? `Tax ${i + 1}`,
        taxPercent: t.percent ?? "0",
        taxAmount: fmt2(t.amount, currency),
        currencyCode: currency,
      })
      .run();
  });
}

/**
 * Marks a billable expense as billed on an invoice (FreshBooks status 2), so it isn't billed twice.
 * Refuses an expense that is already on another invoice.
 */
function markExpenseInvoiced(
  db: DatabaseClient,
  expenseSourceId: string,
  invoiceSourceId: string,
  { newLine = true }: { newLine?: boolean } = {},
) {
  const exp = db.select().from(expenses).where(eq(expenses.sourceId, expenseSourceId)).get();
  if (!exp || exp.visibilityState === 1)
    throw httpError(400, `Expense ${expenseSourceId} not found`);
  if (newLine) {
    // Only a billable expense of the invoice's client, in its currency, can be rebilled on it
    // (#276): the app's picker offers only those, and the API and MCP follow the same rule.
    const inv = db
      .select({ clientSourceId: invoices.clientSourceId, currencyCode: invoices.currencyCode })
      .from(invoices)
      .where(eq(invoices.sourceId, invoiceSourceId))
      .get();
    const label = exp.vendor ?? "expense";
    if (!exp.billable)
      throw httpError(400, `The ${label} expense isn't billable, so it can't go on an invoice`);
    if (
      inv &&
      exp.clientSourceId &&
      inv.clientSourceId &&
      exp.clientSourceId !== inv.clientSourceId
    )
      throw httpError(400, `The ${label} expense belongs to another client`);
    if (inv && exp.currencyCode && inv.currencyCode && exp.currencyCode !== inv.currencyCode)
      throw httpError(
        400,
        `The ${label} expense is in ${exp.currencyCode}, so it can't go on a ${inv.currencyCode} invoice`,
      );
  }
  if (exp.invoiceSourceId && exp.invoiceSourceId !== invoiceSourceId) {
    const other = db
      .select({ v: invoices.visibilityState })
      .from(invoices)
      .where(eq(invoices.sourceId, exp.invoiceSourceId))
      .get();
    if (other && other.v !== 1)
      throw httpError(409, `The ${exp.vendor ?? "expense"} expense is already on another invoice`);
  }
  const raw = isRecord(exp.rawJson) ? exp.rawJson : {};
  db.update(expenses)
    .set({
      status: 2,
      invoiceSourceId,
      rawJson: { ...raw, status: 2, invoiceid: Number(invoiceSourceId) || invoiceSourceId },
    })
    .where(eq(expenses.sourceId, expenseSourceId))
    .run();
}

/**
 * A deleted invoice's expenses (or those whose line was removed: `which`) are unbilled again
 * (status 1) and can go on another invoice.
 */
function releaseInvoicedExpenses(
  db: DatabaseClient,
  invoiceSourceId: string,
  which: (expenseSourceId: string) => boolean = () => true,
) {
  for (const exp of db
    .select()
    .from(expenses)
    .where(eq(expenses.invoiceSourceId, invoiceSourceId))
    .all()) {
    if (!which(exp.sourceId)) continue;
    const raw = isRecord(exp.rawJson) ? exp.rawJson : {};
    const status = exp.billable ? 1 : 0;
    db.update(expenses)
      .set({ status, invoiceSourceId: null, rawJson: { ...raw, status, invoiceid: null } })
      .where(eq(expenses.sourceId, exp.sourceId))
      .run();
  }
}

/** Markup percent for a billable expense (0 to 1000). */
/** The project's default expense markup (0 for none or no project). */
function projectDefaultMarkup(db: DatabaseClient, projectSourceId: string | null): number {
  if (!projectSourceId) return 0;
  const p = db
    .select({ rawJson: projects.rawJson })
    .from(projects)
    .where(eq(projects.sourceId, projectSourceId))
    .get();
  return p ? projectExpenseMarkup(p) : 0;
}

/**
 * A project's default expense markup and hours budget per service (#578), from a create/update
 * body: only the keys sent, as raw JSON fields (src/shared/project-settings.ts).
 */
function checkedProjectSettings(
  db: DatabaseClient,
  body: Record<string, unknown>,
): { expense_markup_percent?: number; service_budgets?: Record<string, number> } {
  const out: { expense_markup_percent?: number; service_budgets?: Record<string, number> } = {};
  const markupIn = body.expenseMarkupPercent ?? body.expense_markup_percent;
  if (markupIn !== undefined) {
    const markup = parseMarkupPercent(markupIn);
    if (typeof markup === "string") throw httpError(400, markup);
    out.expense_markup_percent = markup;
  }
  const budgetsIn = body.serviceBudgets ?? body.service_budgets;
  if (budgetsIn !== undefined) {
    const budgets = parseServiceBudgets(budgetsIn);
    if (typeof budgets === "string") throw httpError(400, budgets);
    const ids = Object.keys(budgets);
    if (ids.length) {
      const known = new Set(
        db
          .select({ id: services.sourceId })
          .from(services)
          .where(inJsonArray(services.sourceId, ids))
          .all()
          .map((r) => r.id),
      );
      if (ids.some((id) => !known.has(id)))
        throw httpError(400, "A service budget is for a service that doesn't exist");
    }
    out.service_budgets = budgets;
  }
  return out;
}

function checkedMarkup(value: unknown): string {
  const n = round2(num(value));
  if (n < 0 || n > 1000) throw httpError(400, "Markup must be between 0 and 1000%");
  return String(n);
}

/**
 * A trimmed, non-empty expense category name that no other live sibling in the same group uses
 * (case-insensitive). Same-name categories are allowed under different main categories or in
 * different top-level groups (Operating Expenses vs Cost of Goods Sold, #1179), while
 * Uncategorized Expenses stays unique across the whole business (#430, #687).
 */
function checkedCategoryName(
  db: DatabaseClient,
  value: unknown,
  selfSourceId: string | null,
  scope: { parentSourceId: string | null; isCogs: boolean; checkUncategorized?: boolean },
): string {
  const name = String(value ?? "").trim();
  if (!name) throw httpError(400, "Enter a category name");
  if (name.length > 100) throw httpError(400, "Category names can be at most 100 characters");
  const normalizedParent = scope.parentSourceId || null;
  const clash = db
    .select({
      sourceId: expenseCategories.sourceId,
      parentSourceId: expenseCategories.parentSourceId,
      isCogs: expenseCategories.isCogs,
    })
    .from(expenseCategories)
    .where(
      sql`lower(trim(${expenseCategories.category})) = ${name.toLowerCase()} and coalesce(${expenseCategories.visibilityState}, 0) <> 1`,
    )
    .all()
    .find((r) => {
      if (r.sourceId === selfSourceId) return false;
      const rowParent = r.parentSourceId || null;
      if (normalizedParent !== null) return rowParent === normalizedParent;
      return rowParent === null && Boolean(r.isCogs) === Boolean(scope.isCogs);
    });
  if (clash) throw httpError(409, `A category named "${name}" already exists`);
  // One Uncategorized Expenses category (#430, #687): "Uncategorised", "uncategorized expense"…
  // would be a second one that pickers fold away and reports merge into the first.
  if (scope.checkUncategorized !== false && isUncategorizedName(name)) {
    const other = db
      .select({
        sourceId: expenseCategories.sourceId,
        category: expenseCategories.category,
        visibilityState: expenseCategories.visibilityState,
      })
      .from(expenseCategories)
      .all()
      .filter((r) => r.sourceId !== selfSourceId);
    const existing = canonicalUncategorized(other);
    if (existing)
      throw httpError(
        409,
        `"${existing.category}" already exists: choose it instead of adding another Uncategorized category`,
      );
  }
  return name;
}

/**
 * Vendor fields kept in raw_json (FreshBooks names): contact name, website, account number and
 * default currency. Fields not in `body` keep their previous value.
 */
function vendorDetails(body: Body, prev: Record<string, unknown>) {
  const pick = (keys: string[], prevKey: string) => {
    const key = keys.find((k) => body[k] !== undefined);
    return key
      ? str(String(body[key] ?? "").trim())
      : ((prev[prevKey] as string | null | undefined) ?? null);
  };
  const currency = pick(["currencyCode", "currency_code"], "currency_code");
  if (currency && !/^[A-Za-z]{3}$/.test(currency))
    throw httpError(400, "currencyCode must be a 3-letter currency code");
  // The contact's name as one field, or as first and last names (FreshBooks' vendor fields).
  const first = str(body.primary_contact_first_name ?? body.contactFirstName);
  const last = str(body.primary_contact_last_name ?? body.contactLastName);
  const joined = [first, last].filter(Boolean).join(" ");
  return {
    primary_contact_name:
      body.contactName === undefined && body.primary_contact_name === undefined && joined
        ? joined
        : pick(["contactName", "primary_contact_name"], "primary_contact_name"),
    website: pick(["website"], "website"),
    account_number: pick(["accountNumber", "account_number"], "account_number"),
    currency_code: currency ? currency.toUpperCase() : null,
  };
}

/**
 * Validates a manual journal entry and writes it with its ledger lines: a new entry, or (when one
 * with this source ID exists) the same entry edited in place, keeping its number and created date.
 */
function writeManualJournalEntry(db: DatabaseClient, sourceId: string, body: Body, nowFb: string) {
  const existing = db
    .select()
    .from(manualJournalEntries)
    .where(eq(manualJournalEntries.sourceId, sourceId))
    .get();
  const name = str(body.name ?? body.title) ?? "Manual Journal Entry";
  const description = str(body.description ?? body.notes) ?? "";
  const userEnteredDate = str(body.userEnteredDate ?? body.user_entered_date ?? body.date);
  if (!userEnteredDate || !isRealIsoDate(userEnteredDate)) {
    throw new Error("Journal entry date is required (YYYY-MM-DD)");
  }
  const currency =
    str(body.currencyCode ?? body.currency_code) ?? loadReportBusinessInfo(db).baseCurrency;
  const rawLines = Array.isArray(body.lines ?? body.linesJson ?? body.details ?? body.entries)
    ? ((body.lines ?? body.linesJson ?? body.details ?? body.entries) as Array<
        Record<string, unknown>
      >)
    : [];

  // A debit or credit with more decimals than the currency keeps is refused, not rounded (#717).
  rawLines.forEach((l, idx) => {
    if (writingStoredAmounts()) return;
    for (const v of [
      l.debit ?? l.debitAmount ?? l.debit_amount,
      l.credit ?? l.creditAmount ?? l.credit_amount,
    ]) {
      if (typeof v !== "string" && typeof v !== "number") continue;
      const problem = v === "" ? null : moneyAmountProblem(v, currency);
      if (problem) throw httpError(400, `Line ${idx + 1}: ${problem}`);
    }
  });
  const parsedLines = rawLines.map((l) => ({
    accountSourceId: str(l.accountSourceId ?? l.account_source_id ?? l.accountid ?? l.accountId),
    subAccountSourceId: str(
      l.subAccountSourceId ?? l.sub_account_source_id ?? l.sub_accountid ?? l.subAccountId,
    ),
    // To the currency's decimals: 3 for KWD and the other three-decimal currencies (#481).
    debit: round2(num(l.debit ?? l.debitAmount ?? l.debit_amount ?? 0), currency),
    credit: round2(num(l.credit ?? l.creditAmount ?? l.credit_amount ?? 0), currency),
    description: str(l.description ?? l.note) ?? description,
  }));

  const knownAccounts = new Set(
    db
      .select({ id: journalEntryAccounts.sourceId })
      .from(journalEntryAccounts)
      .all()
      .map((a) => a.id),
  );
  const knownSubs = new Map(
    db
      .select({
        id: journalEntrySubAccounts.sourceId,
        parent: journalEntrySubAccounts.parentAccountSourceId,
      })
      .from(journalEntrySubAccounts)
      .all()
      .map((a) => [a.id, a.parent]),
  );
  for (const [idx, l] of parsedLines.entries()) {
    if (!l.accountSourceId || !knownAccounts.has(l.accountSourceId)) {
      throw new Error(`Line ${idx + 1}: choose an account from the chart of accounts`);
    }
    if (l.subAccountSourceId && knownSubs.get(l.subAccountSourceId) !== l.accountSourceId) {
      throw new Error(`Line ${idx + 1}: sub-account does not belong to the selected account`);
    }
    if (l.debit < 0 || l.credit < 0 || (l.debit > 0 && l.credit > 0)) {
      throw new Error(`Line ${idx + 1}: enter either a debit or a credit (positive amounts)`);
    }
  }

  const totalDebit = round2(
    parsedLines.reduce((s, l) => s + l.debit, 0),
    currency,
  );
  const totalCredit = round2(
    parsedLines.reduce((s, l) => s + l.credit, 0),
    currency,
  );

  if (totalDebit <= 0 || minorOf(totalDebit, currency) !== minorOf(totalCredit, currency)) {
    throw new Error(
      `Manual journal entry must be balanced with debits == credits > 0 (got debit=${fmt2(totalDebit, currency)}, credit=${fmt2(totalCredit, currency)})`,
    );
  }

  const rawJson = {
    id: sourceId,
    name,
    description,
    user_entered_date: userEnteredDate,
    currency_code: currency,
    total_debit: fmt2(totalDebit, currency),
    total_credit: fmt2(totalCredit, currency),
    lines: parsedLines,
    created_at: existing?.createdAt ?? nowFb,
    ...(existing ? { updated_at: nowFb } : {}),
    vis_state: 0,
  };

  const header = {
    name,
    description,
    userEnteredDate,
    currencyCode: currency,
    totalDebit: fmt2(totalDebit, currency),
    totalCredit: fmt2(totalCredit, currency),
    linesJson: parsedLines,
    rawJson,
  };
  if (existing) {
    // An edit keeps the entry's number and replaces its lines (FreshBooks keeps the number too).
    db.update(manualJournalEntries)
      .set(header)
      .where(eq(manualJournalEntries.sourceId, sourceId))
      .run();
    db.delete(journalEntryDetails)
      .where(
        and(
          eq(journalEntryDetails.entryId, sourceId),
          eq(journalEntryDetails.detailType, "manual"),
        ),
      )
      .run();
  } else {
    db.insert(manualJournalEntries)
      .values({ sourceId, ...header, createdAt: nowFb, visibilityState: 0 })
      .run();
  }

  const allAccts = db.select().from(journalEntryAccounts).all();
  const acctMap = new Map(allAccts.map((a) => [a.sourceId, a]));
  const allSubs = db.select().from(journalEntrySubAccounts).all();
  const subMap = new Map(allSubs.map((s) => [s.sourceId, s]));

  for (let i = 0; i < parsedLines.length; i++) {
    const line = parsedLines[i];
    const detailId = `${sourceId}-${i + 1}`;
    const acct = line.accountSourceId ? acctMap.get(line.accountSourceId) : undefined;
    const sub = line.subAccountSourceId ? subMap.get(line.subAccountSourceId) : undefined;
    const balVal = round2(line.debit - line.credit, currency);
    const detailRaw = {
      id: detailId,
      detailid: detailId,
      name,
      description: line.description,
      detail_type: "manual",
      user_entered_date: userEnteredDate,
      debit: line.debit > 0 ? moneyObj(line.debit, currency) : null,
      credit: line.credit > 0 ? moneyObj(line.credit, currency) : null,
      balance: moneyObj(balVal, currency),
      currency_code: currency,
      account: acct
        ? {
            id: Number(acct.sourceId) || acct.sourceId,
            accountid: Number(acct.sourceId) || acct.sourceId,
            account_name: acct.accountName ?? acct.name,
            account_number: acct.accountNumber,
            account_type: acct.accountType,
          }
        : null,
      sub_account: sub
        ? {
            id: Number(sub.sourceId) || sub.sourceId,
            sub_accountid: Number(sub.sourceId) || sub.sourceId,
            parentid: Number(sub.parentAccountSourceId) || sub.parentAccountSourceId,
            account_sub_name: sub.name,
            account_sub_number: sub.subAccountNumber,
          }
        : null,
      entry: {
        id: sourceId,
        entryid: sourceId,
      },
    };

    db.insert(journalEntryDetails)
      .values({
        sourceId: detailId,
        detailId,
        entryId: sourceId,
        accountSourceId: acct?.sourceId ?? line.accountSourceId,
        accountName: acct?.accountName ?? acct?.name ?? "Account",
        accountNumber: acct?.accountNumber ?? null,
        accountType: acct?.accountType ?? null,
        subAccountSourceId: sub?.sourceId ?? line.subAccountSourceId,
        subAccountName: sub?.name ?? null,
        subAccountNumber: sub?.subAccountNumber ?? null,
        userEnteredDate,
        name,
        description: line.description,
        detailType: "manual",
        debitAmount: line.debit > 0 ? fmt2(line.debit, currency) : null,
        creditAmount: line.credit > 0 ? fmt2(line.credit, currency) : null,
        balance: fmt2(balVal, currency),
        currencyCode: currency,
        entryJson: detailRaw.entry,
        rawJson: detailRaw,
      })
      .run();
  }
}

/** Transactional entry point: every statement of the write commits or rolls back together. */
/**
 * Replace a client's secondary contacts with `contacts` (the client form's list). The primary contact is
 * the client's own name and email and is left alone. Contacts keep their id when it matches a stored one.
 * Does nothing when `contacts` isn't an array, so updates that don't mention contacts keep them.
 */
function normContactEmail(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase();
}

function syncSecondaryContacts(
  db: DatabaseClient,
  clientSourceId: string,
  contacts: unknown,
  portalHolderAuthorized = true,
  canLiftPortalRestriction = false,
) {
  if (!Array.isArray(contacts)) return;
  const stored = db
    .select()
    .from(clientContacts)
    .where(
      and(
        eq(clientContacts.clientSourceId, clientSourceId),
        sql`coalesce(${clientContacts.isPrimary}, 0) = 0`,
      ),
    )
    .all();
  const storedById = new Map(stored.map((c) => [c.sourceId, c]));
  const storedIds = new Set(stored.map((c) => c.sourceId));
  const restrictedEmails = new Set(
    stored
      .filter((c) => isRecord(c.rawJson) && c.rawJson.portalRestricted === true)
      .map((c) => normContactEmail(c.email))
      .filter(Boolean),
  );
  db.delete(clientContacts)
    .where(
      and(
        eq(clientContacts.clientSourceId, clientSourceId),
        sql`coalesce(${clientContacts.isPrimary}, 0) = 0`,
      ),
    )
    .run();
  for (const c of contacts) {
    if (!isRecord(c)) continue;
    const firstName = str(c.firstName ?? c.fname);
    const lastName = str(c.lastName ?? c.lname);
    const email = str(c.email);
    if (!firstName && !lastName && !email) continue;
    const given = str(c.sourceId ?? c.id);
    const sourceId = given && storedIds.has(given) ? given : `contact-${crypto.randomUUID()}`;
    const prev = given && storedIds.has(given) ? storedById.get(given) : undefined;
    storedIds.delete(sourceId);
    const prevRaw = isRecord(prev?.rawJson) ? prev.rawJson : {};
    const normalizedEmail = normContactEmail(email);
    const emailChanged = !prev || normalizedEmail !== normContactEmail(prev.email);
    const wasRestricted =
      prevRaw.portalRestricted === true ||
      (Boolean(normalizedEmail) && restrictedEmails.has(normalizedEmail));
    const explicitLift = canLiftPortalRestriction && c.portalRestricted === false;
    const portalRestricted = explicitLift
      ? false
      : wasRestricted
        ? true
        : portalHolderAuthorized
          ? false
          : emailChanged
            ? Boolean(normalizedEmail)
            : false;
    db.insert(clientContacts)
      .values({
        clientSourceId,
        sourceId,
        firstName,
        lastName,
        email,
        phone: str(c.phone ?? c.busPhone),
        mobilePhone: str(c.mobilePhone ?? c.mobPhone),
        isPrimary: false,
        rawJson: {
          userid: sourceId,
          fname: firstName,
          lname: lastName,
          email,
          ...(portalRestricted ? { portalRestricted: true } : {}),
        },
      })
      .run();
  }
}

/**
 * A proposal's sections from a create or update body (FreshBooks: proposals have rich-text
 * sections with images). Content is sanitised (src/shared/rich-text.ts) and an image may only
 * refer to a stored file. Undefined when the body doesn't set sections or the document type.
 */
function proposalFromBody(
  db: DatabaseClient,
  body: Body,
): { isProposal: boolean; sections: ProposalSection[] } | undefined {
  const sectionsInput = proposalSectionsInput(body);
  const typeGiven =
    body.documentType !== undefined ||
    body.isProposal !== undefined ||
    body.rich_proposal !== undefined;
  if (sectionsInput === undefined && !typeGiven) return undefined;
  const fileExists = (id: string) =>
    Boolean(db.select({ id: files.id }).from(files).where(eq(files.sourceId, id)).get());
  const sections = normalizeProposalSections(sectionsInput ?? [], { allowFileId: fileExists });
  const isProposal = typeGiven
    ? body.documentType === "proposal" || Boolean(body.isProposal ?? body.rich_proposal)
    : sections.length > 0;
  return { isProposal, sections: isProposal ? sections : [] };
}

export function createTypedResource(
  db: DatabaseClient,
  resource: ResourceName,
  rawBody: Body,
  options: ResourceWriteOptions = {},
) {
  validateResourceBody(unwrapBody(rawBody, resource));
  return inTransaction(db, () => {
    const created = createTypedResourceImpl(db, resource, rawBody, options);
    const createdId = str((created as Record<string, unknown> | undefined)?.sourceId);
    afterInventoryWrite(db, resource, createdId);
    afterRecurringWrite(db, resource, createdId);
    return created;
  });
}

/** A recurring template's history (MRR by month, #635) records what the write changed. */
function afterRecurringWrite(db: DatabaseClient, resource: ResourceName, sourceId: string | null) {
  if (!sourceId || (resource !== "recurringProfiles" && resource !== "invoiceProfiles")) return;
  recordRecurringHistory(db, [sourceId], businessToday(loadReportBusinessInfo(db)));
}

/**
 * Keeps item stock in step after a write (src/server/repositories/inventory.ts): an invoice takes or
 * gives back stock; an item that starts or stops tracking inventory gets its baseline.
 */
function afterInventoryWrite(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string | null,
  trackingChanged = false,
) {
  if (!sourceId) return;
  if (resource === "invoices") syncInvoiceInventory(db, sourceId);
  else if (resource === "items" && trackingChanged) baselineItemInventory(db, sourceId);
}

function createTypedResourceImpl(
  db: DatabaseClient,
  resource: ResourceName,
  rawBody: Body,
  options: ResourceWriteOptions,
) {
  let body = linesJsonAlias(resource, unwrapBody(rawBody, resource));
  const actor = options.actor ?? null;
  const nowIso = new Date().toISOString();
  const nowFb = fbTimestamp();
  const biz = loadReportBusinessInfo(db);
  const today = businessToday(biz);
  const baseCurrency = biz.baseCurrency;
  const accountingSystemId = biz.accountingSystemId;
  const businessSourceId = biz.businessSourceId;

  switch (resource) {
    case "clients": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, clients);
      const numId = Number(sourceId) || 0;
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      // FreshBooks parity: a new client's language defaults to the business's.
      const language =
        clientLanguage(body.language) ??
        normalizeDocumentLanguage(getBusinessProfile(db).locale) ??
        "en";
      const organization = str(body.organization) ?? "";
      const firstName = str(body.firstName ?? body.fname) ?? "";
      const lastName = str(body.lastName ?? body.lname) ?? "";
      const email = str(body.email) ?? "";
      const busPhone = str(body.busPhone ?? body.bus_phone ?? body.phone) ?? "";
      const mobPhone = str(body.mobPhone ?? body.mob_phone) ?? "";
      const pStreet = str(body.pStreet ?? body.p_street ?? body.street) ?? "";
      const pStreet2 = str(body.pStreet2 ?? body.p_street2 ?? body.street2) ?? "";
      const pCity = str(body.pCity ?? body.p_city ?? body.city) ?? "";
      const pProvince = str(body.pProvince ?? body.p_province ?? body.province) ?? "";
      const pCode = str(body.pCode ?? body.p_code ?? body.postalCode) ?? "";
      const pCountry = str(body.pCountry ?? body.p_country ?? body.country) ?? "";
      if (!organization && !firstName && !lastName && !email) {
        throw httpError(400, "A client needs a name, a company name or an email address.");
      }

      const zeroBal = [{ amount: moneyObj(0, currency) }];
      const portalHolderAuthorized = options.portalHolderAuthorized !== false;
      const portalRestricted = !portalHolderAuthorized && Boolean(normContactEmail(email));
      const rawJson = {
        id: numId,
        userid: numId,
        accounting_systemid: accountingSystemId,
        organization,
        fname: firstName,
        lname: lastName,
        email,
        bus_phone: busPhone,
        mob_phone: mobPhone,
        home_phone: str(body.homePhone ?? body.home_phone),
        fax: str(body.fax) ?? "",
        p_street: pStreet,
        p_street2: pStreet2,
        p_city: pCity,
        p_province: pProvince,
        p_code: pCode,
        p_country: pCountry,
        s_street: str(body.sStreet ?? body.s_street) ?? "",
        s_street2: str(body.sStreet2 ?? body.s_street2) ?? "",
        s_city: str(body.sCity ?? body.s_city) ?? "",
        s_province: str(body.sProvince ?? body.s_province) ?? "",
        s_code: str(body.sCode ?? body.s_code) ?? "",
        s_country: str(body.sCountry ?? body.s_country) ?? "",
        currency_code: currency,
        language,
        vat_name: str(body.vatName ?? body.vat_name),
        vat_number: str(body.vatNumber ?? body.vat_number) ?? "",
        note: str(body.note ?? body.notes),
        allow_late_fees: Boolean(body.allowLateFees ?? body.allow_late_fees ?? false),
        allow_late_notifications: Boolean(
          body.allowLateNotifications ?? body.allow_late_notifications ?? false,
        ),
        role: "client",
        vis_state: 0,
        signup_date: nowFb,
        updated: nowFb,
        outstanding_balance: zeroBal,
        overdue_balance: [],
        credit_balance: zeroBal,
        draft_balance: [],
        grand_total_balance: zeroBal,
        ...clientTermsRaw(body),
        ...(portalRestricted ? { portalRestricted: true } : {}),
      };

      db.insert(clients)
        .values({
          sourceId,
          organization: str(organization),
          firstName: str(firstName),
          lastName: str(lastName),
          email: str(email),
          phone: str(busPhone || mobPhone),
          busPhone: str(busPhone),
          mobPhone: str(mobPhone),
          pStreet: str(pStreet),
          pStreet2: str(pStreet2),
          pCity: str(pCity),
          pProvince: str(pProvince),
          pCode: str(pCode),
          pCountry: str(pCountry),
          sStreet: str(rawJson.s_street),
          sStreet2: str(rawJson.s_street2),
          sCity: str(rawJson.s_city),
          sProvince: str(rawJson.s_province),
          sCode: str(rawJson.s_code),
          sCountry: str(rawJson.s_country),
          homePhone: str(rawJson.home_phone),
          fax: str(rawJson.fax),
          vatName: str(body.vatName ?? body.vat_name),
          vatNumber: str(body.vatNumber ?? body.vat_number),
          note: str(body.note ?? body.notes),
          language,
          allowLateFees: Boolean(body.allowLateFees ?? body.allow_late_fees ?? false),
          allowLateNotifications: Boolean(
            body.allowLateNotifications ?? body.allow_late_notifications ?? false,
          ),
          outstandingBalanceJson: zeroBal,
          overdueBalanceJson: [],
          creditBalanceJson: zeroBal,
          draftBalanceJson: [],
          grandTotalBalanceJson: zeroBal,
          // The client's own reminders and late fee, when set; otherwise Settings → Reminders applies.
          lateRemindersJson: remindersFromBody(body) ?? [],
          lateFeeJson: lateFeeFromBody(body, writingStoredAmounts() ? false : currency) ?? null,
          signupDate: nowFb,
          currencyCode: currency,
          visibilityState: 0,
          updatedAt: nowFb,
          rawJson,
        })
        .run();

      if (firstName || lastName || email || busPhone) {
        db.insert(clientContacts)
          .values({
            clientSourceId: sourceId,
            sourceId: "primary",
            firstName: str(firstName),
            lastName: str(lastName),
            email: str(email),
            phone: str(busPhone),
            mobilePhone: str(mobPhone),
            isPrimary: true,
            rawJson: {
              contactid: -1,
              userid: numId,
              fname: firstName,
              lname: lastName,
              email,
              ...(portalRestricted ? { portalRestricted: true } : {}),
            },
          })
          .onConflictDoNothing()
          .run();
      }
      syncSecondaryContacts(db, sourceId, body.contacts, portalHolderAuthorized);

      return getResource(db, "clients", sourceId);
    }

    case "invoices": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, invoices);
      const numId = Number(sourceId) || 0;
      const clientSourceId = str(body.clientSourceId ?? body.customerid ?? body.clientid);
      const clientRow = clientSourceId
        ? db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get()
        : undefined;
      const currency =
        str(body.currencyCode ?? body.currency_code ?? clientRow?.currencyCode) ?? baseCurrency;
      const givenInvoiceNumber = str(body.invoiceNumber ?? body.invoice_number);
      // As in FreshBooks, a number is used once, archived and deleted invoices included (#509).
      if (givenInvoiceNumber) assertDocumentNumberFree(db, "invoices", givenInvoiceNumber);
      const invoiceNumber = givenInvoiceNumber ?? nextInvoiceNumber(db);
      const createDate = str(body.createDate ?? body.create_date) ?? today;
      // No due date sent: FreshBooks' due_offset_days when given, else the client's payment terms or
      // the business's (Settings → Invoices, #735).
      const dueOffset = normalizePaymentTermsDays(body.dueOffsetDays ?? body.due_offset_days);
      const dueDate =
        str(body.dueDate ?? body.due_date) ??
        (dueOffset !== null
          ? defaultInvoiceDueDate(createDate, dueOffset)
          : termsDueDate(db, clientSourceId, createDate));
      // Checked against a date of issue that was sent: one left to default to today isn't a choice.
      if (present(body.createDate ?? body.create_date))
        assertDueNotBeforeIssue(createDate, dueDate);

      const math = computeDocumentLinesAndTotals(
        body,
        body.amount,
        compoundTaxes(db),
        true,
        currency,
      );
      const reqStatus = String(
        body.status ?? body.v3Status ?? body.displayStatus ?? "draft",
      ).toLowerCase();
      const isSent =
        reqStatus === "sent" || reqStatus === "2" || reqStatus === "viewed" || reqStatus === "3";
      const isOverdue = isSent && dueDate < today;
      const displayStatus = isSent
        ? reqStatus === "viewed" || reqStatus === "3"
          ? "viewed"
          : "sent"
        : "draft";
      const v3Status = isSent ? (isOverdue ? "overdue" : displayStatus) : "draft";
      const statusInt = displayStatus === "viewed" ? 3 : isSent ? 2 : 1;

      const rawLines = math.lines.map((l) => ({
        lineid: l.position,
        invoiceid: numId,
        taskno: l.position,
        type: Number(l.lineType) || 0,
        name: l.name ?? "",
        description: l.description ?? "",
        qty: String(l.qty),
        unit_cost: { amount: formatUnitCost(l.unitCost), code: currency },
        amount: moneyObj(l.lineSubtotal, currency),
        discount: { amount: moneyObj(0, currency), rate: "0", type: "percent" },
        taxName1: l.taxName1,
        taxAmount1: String(l.taxRate1),
        taxNumber1: null,
        taxName2: l.taxName2,
        taxAmount2: String(l.taxRate2),
        taxNumber2: null,
        compounded_tax: l.compoundedTax,
        modern_time_entries: l.modernTimeEntries,
        ...(l.projectSourceId ? { project_id: l.projectSourceId } : {}),
        expenseid: l.expenseSourceId ? Number(l.expenseSourceId) || 0 : 0,
        // The catalog item the line sells (stock moves with it: src/server/repositories/inventory.ts).
        ...(l.itemSourceId ? { itemid: l.itemSourceId } : {}),
        ...(l.lateFee ? { late_fee: true } : {}),
        ...(l.flatRate ? { flat_rate: l.flatRate } : {}),
        updated: nowFb,
      }));

      const style = documentStyleFields(body);
      const presentation = presentationWithStyle(
        isRecord(body.presentation ?? body.presentationJson)
          ? ((body.presentation ?? body.presentationJson) as Record<string, unknown>)
          : {
              invoiceid: numId,
              theme_primary_color: defaultThemeColor(db),
              theme_font_name: "modern",
              theme_layout: "simple",
              ...businessDateFormat(db),
            },
        style,
      );

      const description =
        str(body.description) ?? math.lines[0]?.description ?? math.lines[0]?.name ?? "";
      const projectSourceId = str(body.projectSourceId ?? body.project_id ?? body.projectid);
      assertInvoiceProject(db, projectSourceId, clientSourceId);

      // A payment schedule takes the place of a deposit (its first installment is the deposit).
      const schedule = paymentScheduleFromBody(
        body,
        toMinor(math.depositBase, moneyScale(currency)),
        currency,
      );
      const deposit = schedule ? undefined : depositFromBody(body, math.depositBase, {}, currency);
      // Reminders and late fee: what the request sets, else the client's own, else Settings → Reminders.
      const lateDefaults = lateSettingsForNewInvoice(db, clientSourceId);
      const givenReminders = remindersFromBody(body);
      const givenLateFee = lateFeeFromBody(body, writingStoredAmounts() ? false : currency);
      const lateReminders =
        givenReminders === undefined ? lateDefaults.lateReminders : givenReminders;
      const lateFee = givenLateFee === undefined ? lateDefaults.lateFee : givenLateFee;
      const rawJson = {
        id: numId,
        ...depositRaw(deposit),
        ...partialPaymentsRaw(body),
        ...onlinePaymentsRaw(body),
        ...(schedule ? { paymentSchedule: schedule } : {}),
        invoiceid: numId,
        projectSourceId,
        project_id: projectSourceId ? Number(projectSourceId) || projectSourceId : null,
        accountid: accountingSystemId,
        accounting_systemid: accountingSystemId,
        invoice_number: invoiceNumber,
        customerid: clientSourceId ? Number(clientSourceId) || 0 : 0,
        ownerid: 1,
        estimateid: body.estimateSourceId ? Number(body.estimateSourceId) || 0 : 0,
        sentid: isSent ? 1 : 0,
        status: statusInt,
        display_status: displayStatus,
        v3_status: v3Status,
        payment_status: "unpaid",
        create_date: createDate,
        created_at: nowFb,
        due_date: dueDate,
        date_paid: null,
        updated: nowFb,
        currency_code: currency,
        language: "en",
        amount: moneyObj(math.totalAmount, currency),
        paid: moneyObj(0, currency),
        net_paid_amount: moneyObj(0, currency),
        outstanding: moneyObj(math.totalAmount, currency),
        discount_value: String(math.discountRate),
        discount_total: moneyObj(math.discountAmount > 0 ? -math.discountAmount : 0, currency),
        po_number: str(body.poNumber ?? body.po_number),
        description,
        notes: str(body.notes) ?? "",
        terms: str(body.terms) ?? "",
        organization: str(body.organization) ?? clientRow?.organization ?? "",
        current_organization: str(body.organization) ?? clientRow?.organization ?? "",
        fname: str(body.firstName ?? body.fname) ?? clientRow?.firstName ?? "",
        lname: str(body.lastName ?? body.lname) ?? clientRow?.lastName ?? "",
        street: str(body.street) ?? clientRow?.pStreet ?? "",
        street2: str(body.street2) ?? clientRow?.pStreet2 ?? "",
        city: str(body.city) ?? clientRow?.pCity ?? "",
        province: str(body.province) ?? clientRow?.pProvince ?? "",
        code: str(body.code) ?? clientRow?.pCode ?? "",
        country: str(body.country) ?? clientRow?.pCountry ?? "",
        vat_name: str(body.vatName ?? body.vat_name) ?? clientRow?.vatName ?? null,
        vat_number: str(body.vatNumber ?? body.vat_number) ?? clientRow?.vatNumber ?? "",
        ext_archive: 0,
        vis_state: 0,
        lines: rawLines,
        presentation,
        ...style,
        late_reminders: lateReminders,
        late_fee: lateFee,
        contacts: clientRow?.email
          ? [
              {
                contactid: -1,
                email: clientRow.email,
                fname: clientRow.firstName ?? "",
                lname: clientRow.lastName ?? "",
                invoiceid: numId,
                userid: Number(clientRow.sourceId) || 0,
              },
            ]
          : [],
      };

      db.insert(invoices)
        .values({
          sourceId,
          clientSourceId,
          invoiceNumber,
          status: v3Status,
          displayStatus,
          v3Status,
          paymentStatus: "unpaid",
          description: str(description),
          notes: str(body.notes),
          terms: str(body.terms),
          poNumber: str(body.poNumber ?? body.po_number),
          discountValue: String(math.discountRate),
          discountTotal: fmt2(math.discountAmount > 0 ? -math.discountAmount : 0, currency),
          currencyCode: currency,
          amount: fmt2(math.totalAmount, currency),
          ...depositColumns(deposit, currency),
          paidAmount: "0.00",
          netPaidAmount: "0.00",
          outstanding: fmt2(math.totalAmount, currency),
          createDate,
          dueDate,
          datePaid: null,
          estimateSourceId: str(body.estimateSourceId ?? body.estimateid),
          sentId: isSent ? "1" : "0",
          organization: str(body.organization) ?? clientRow?.organization ?? null,
          firstName: str(body.firstName ?? body.fname) ?? clientRow?.firstName ?? null,
          lastName: str(body.lastName ?? body.lname) ?? clientRow?.lastName ?? null,
          street: str(body.street) ?? clientRow?.pStreet ?? null,
          street2: str(body.street2) ?? clientRow?.pStreet2 ?? null,
          city: str(body.city) ?? clientRow?.pCity ?? null,
          province: str(body.province) ?? clientRow?.pProvince ?? null,
          code: str(body.code) ?? clientRow?.pCode ?? null,
          country: str(body.country) ?? clientRow?.pCountry ?? null,
          vatName: str(body.vatName ?? body.vat_name) ?? clientRow?.vatName ?? null,
          vatNumber: str(body.vatNumber ?? body.vat_number) ?? clientRow?.vatNumber ?? null,
          presentationJson: presentation,
          lateRemindersJson: lateReminders,
          lateFeeJson: lateFee,
          contactsJson: rawJson.contacts,
          updatedAt: nowFb,
          visibilityState: 0,
          rawJson,
        })
        .run();

      for (let i = 0; i < math.lines.length; i++) {
        const l = math.lines[i];
        db.insert(invoiceLines)
          .values({
            invoiceSourceId: sourceId,
            sourceId: String(l.position),
            position: l.position,
            lineType: l.lineType,
            name: l.name,
            description: l.description,
            quantity: String(l.qty),
            unitCostAmount: formatUnitCost(l.unitCost),
            unitCostCurrencyCode: currency,
            amount: fmt2(l.lineSubtotal, currency),
            currencyCode: currency,
            taxName1: l.taxName1,
            taxRate1: String(l.taxRate1),
            taxAmount1: fmt2(l.taxAmount1, currency),
            taxName2: l.taxName2,
            taxRate2: String(l.taxRate2),
            taxAmount2: fmt2(l.taxAmount2, currency),
            compoundedTax: l.compoundedTax,
            modernTimeEntriesJson: l.modernTimeEntries,
            expenseSourceId: l.expenseSourceId,
            itemSourceId: l.itemSourceId,
            taskSourceId: l.taskSourceId,
            updatedAt: nowFb,
            rawJson: rawLines[i],
          })
          .run();

        if (l.expenseSourceId) markExpenseInvoiced(db, l.expenseSourceId, sourceId);
      }

      // Time listed on the lines is billed on this invoice (refused if it's already billed).
      linkTimeEntriesToInvoice(
        db,
        sourceId,
        math.lines.flatMap((l) => l.modernTimeEntries),
      );
      for (const pid of projectsOnInvoice(db, sourceId)) recomputeProjectTotals(db, pid);

      if (clientSourceId) {
        recomputeClientBalances(db, clientSourceId);
      }
      // A late fee set on a new invoice is the client's late fee for their future invoices, as when
      // editing one.
      if (givenLateFee && clientSourceId) saveClientLateFee(db, clientSourceId, givenLateFee);

      return getResource(db, "invoices", sourceId);
    }

    case "estimates": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, estimates);
      const numId = Number(sourceId) || 0;
      const clientSourceId = str(body.clientSourceId ?? body.customerid ?? body.clientid);
      const clientRow = clientSourceId
        ? db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get()
        : undefined;
      const currency =
        str(body.currencyCode ?? body.currency_code ?? clientRow?.currencyCode) ?? baseCurrency;
      const givenEstimateNumber = str(body.estimateNumber ?? body.estimate_number);
      // As in FreshBooks, a number is used once, archived and deleted estimates included (#509).
      if (givenEstimateNumber) assertDocumentNumberFree(db, "estimates", givenEstimateNumber);
      const estimateNumber = givenEstimateNumber ?? nextEstimateNumber(db);
      const createDate = str(body.createDate ?? body.create_date) ?? today;

      const math = computeDocumentLinesAndTotals(
        body,
        body.amount,
        compoundTaxes(db),
        true,
        currency,
      );
      const uiStatus = str(body.uiStatus ?? body.ui_status ?? body.status) ?? "draft";
      const displayStatus = uiStatus === "draft" ? "draft" : "sent";
      const statusInt =
        uiStatus === "invoiced"
          ? 6
          : uiStatus === "accepted"
            ? 5
            : uiStatus === "declined"
              ? 4
              : uiStatus === "viewed"
                ? 3
                : uiStatus === "sent"
                  ? 2
                  : 1;

      const rawLines = math.lines.map((l) => ({
        lineid: l.position,
        estimateid: numId,
        type: Number(l.lineType) || 0,
        name: l.name ?? "",
        description: l.description ?? "",
        qty: String(l.qty),
        unit_cost: { amount: formatUnitCost(l.unitCost), code: currency },
        amount: moneyObj(l.lineSubtotal, currency),
        taxName1: l.taxName1,
        taxAmount1: String(l.taxRate1),
        taxName2: l.taxName2,
        taxAmount2: String(l.taxRate2),
        compounded_tax: l.compoundedTax,
        taskid: l.taskSourceId ? Number(l.taskSourceId) || null : null,
      }));

      const style = documentStyleFields(body);
      const presentation = presentationWithStyle(
        isRecord(body.presentation ?? body.presentationJson)
          ? ((body.presentation ?? body.presentationJson) as Record<string, unknown>)
          : {
              estimateid: numId,
              theme_primary_color: defaultThemeColor(db),
              theme_font_name: "modern",
              theme_layout: "simple",
              ...businessDateFormat(db),
            },
        style,
      );

      const description =
        str(body.description) ?? math.lines[0]?.description ?? math.lines[0]?.name ?? "";

      const auditLogs = [
        {
          id: 1,
          logid: 1,
          estimateid: numId,
          event: "Created",
          status: statusInt,
          display_status: displayStatus,
          accepted: uiStatus === "accepted",
          invoiced: uiStatus === "invoiced",
          currency_code: currency,
          amount: moneyObj(math.totalAmount, currency),
          created_at: nowFb,
          ...auditStamp(actor, nowIso),
        },
      ];
      const deposit = depositFromBody(body, math.totalAmount, {}, currency);
      const proposal = proposalFromBody(db, body);
      // Valid Until (#509): kept where the editor, the PDF and the portal read it.
      const validUntil = estimateValidUntilFromBody(body);

      const rawJson = {
        ...depositRaw(deposit),
        ...(validUntil ? { dueDate: validUntil } : {}),
        id: numId,
        estimateid: numId,
        estimate_number: estimateNumber,
        accounting_systemid: accountingSystemId,
        customerid: clientSourceId ? Number(clientSourceId) || 0 : 0,
        ownerid: 1,
        sentid: statusInt > 1 ? 1 : 0,
        status: statusInt,
        display_status: displayStatus,
        ui_status: uiStatus,
        accepted: uiStatus === "accepted",
        invoiced: uiStatus === "invoiced",
        rich_proposal: proposal?.isProposal ?? false,
        ...(proposal?.isProposal
          ? { documentType: "proposal", proposalSections: proposal.sections }
          : {}),
        create_date: createDate,
        created_at: nowFb,
        updated: nowFb,
        currency_code: currency,
        language: "en",
        amount: moneyObj(math.totalAmount, currency),
        discount_total: moneyObj(math.discountAmount > 0 ? -math.discountAmount : 0, currency),
        discount_value: String(math.discountRate),
        po_number: str(body.poNumber ?? body.po_number),
        description,
        notes: str(body.notes) ?? "",
        terms: str(body.terms) ?? "",
        organization: str(body.organization) ?? clientRow?.organization ?? "",
        fname: str(body.firstName ?? body.fname) ?? clientRow?.firstName ?? "",
        lname: str(body.lastName ?? body.lname) ?? clientRow?.lastName ?? "",
        street: str(body.street) ?? clientRow?.pStreet ?? "",
        street2: str(body.street2) ?? clientRow?.pStreet2 ?? "",
        city: str(body.city) ?? clientRow?.pCity ?? "",
        province: str(body.province) ?? clientRow?.pProvince ?? "",
        code: str(body.code) ?? clientRow?.pCode ?? "",
        country: str(body.country) ?? clientRow?.pCountry ?? "",
        vat_name: str(body.vatName ?? body.vat_name) ?? clientRow?.vatName ?? null,
        vat_number: str(body.vatNumber ?? body.vat_number) ?? clientRow?.vatNumber ?? "",
        ext_archive: 0,
        vis_state: 0,
        lines: rawLines,
        presentation,
        ...style,
        invoices: [],
        audit_logs: auditLogs,
      };

      db.insert(estimates)
        .values({
          sourceId,
          clientSourceId,
          estimateNumber,
          status: uiStatus,
          uiStatus,
          displayStatus,
          v3Status: uiStatus,
          description: str(description),
          notes: str(body.notes),
          terms: str(body.terms),
          poNumber: str(body.poNumber ?? body.po_number),
          discountValue: String(math.discountRate),
          discountTotal: fmt2(math.discountAmount > 0 ? -math.discountAmount : 0, currency),
          accepted: uiStatus === "accepted",
          invoiced: uiStatus === "invoiced",
          invoiceIdsJson: [],
          isProposal: proposal?.isProposal ?? false,
          proposalSectionsJson: proposal?.isProposal ? proposal.sections : null,
          currencyCode: currency,
          amount: fmt2(math.totalAmount, currency),
          createDate,
          organization: str(body.organization) ?? clientRow?.organization ?? null,
          firstName: str(body.firstName ?? body.fname) ?? clientRow?.firstName ?? null,
          lastName: str(body.lastName ?? body.lname) ?? clientRow?.lastName ?? null,
          street: str(body.street) ?? clientRow?.pStreet ?? null,
          street2: str(body.street2) ?? clientRow?.pStreet2 ?? null,
          city: str(body.city) ?? clientRow?.pCity ?? null,
          province: str(body.province) ?? clientRow?.pProvince ?? null,
          code: str(body.code) ?? clientRow?.pCode ?? null,
          country: str(body.country) ?? clientRow?.pCountry ?? null,
          vatName: str(body.vatName ?? body.vat_name) ?? clientRow?.vatName ?? null,
          vatNumber: str(body.vatNumber ?? body.vat_number) ?? clientRow?.vatNumber ?? null,
          presentationJson: presentation,
          contactsJson: [],
          auditLogsJson: auditLogs,
          updatedAt: nowFb,
          visibilityState: 0,
          rawJson,
        })
        .run();

      for (let i = 0; i < math.lines.length; i++) {
        const l = math.lines[i];
        db.insert(estimateLines)
          .values({
            estimateSourceId: sourceId,
            sourceId: String(l.position),
            position: l.position,
            lineType: l.lineType,
            name: l.name,
            description: l.description,
            quantity: String(l.qty),
            unitCostAmount: formatUnitCost(l.unitCost),
            unitCostCurrencyCode: currency,
            amount: fmt2(l.lineSubtotal, currency),
            currencyCode: currency,
            taxName1: l.taxName1,
            taxRate1: String(l.taxRate1),
            taxAmount1: fmt2(l.taxAmount1, currency),
            taxName2: l.taxName2,
            taxRate2: String(l.taxRate2),
            taxAmount2: fmt2(l.taxAmount2, currency),
            compoundedTax: l.compoundedTax,
            itemSourceId: l.itemSourceId,
            taskSourceId: l.taskSourceId,
            rawJson: rawLines[i],
          })
          .run();
      }

      syncInlineImageLinks(
        db,
        "estimate",
        sourceId,
        proposal?.isProposal ? proposal.sections : null,
      );
      return getResource(db, "estimates", sourceId);
    }

    case "payments": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, payments);
      const numId = Number(sourceId) || 0;
      const invoiceSourceId = str(body.invoiceSourceId ?? body.invoiceid);
      const creditNoteSourceId = str(body.creditNoteSourceId ?? body.creditid);
      const fromCredit = Boolean(body.fromCredit ?? body.from_credit ?? creditNoteSourceId);
      const payType = str(body.type) ?? (fromCredit ? "Credit" : "Check");
      const invoiceCurrency = invoiceSourceId
        ? db
            .select({ currencyCode: invoices.currencyCode })
            .from(invoices)
            .where(eq(invoices.sourceId, invoiceSourceId))
            .get()?.currencyCode
        : null;
      const currency =
        str(
          body.currencyCode ??
            body.currency_code ??
            (isRecord(body.amount) ? body.amount.code : null) ??
            invoiceCurrency,
        ) ?? baseCurrency;
      // A fraction in a whole-unit currency is accepted only as the exact residue left to settle
      // (checked below, once the invoice and credit are known; #508).
      const residue = isWholeUnitResidue(moneyInput(body.amount), currency);
      // A payment funded by a credit with no amount takes Apply Credit's default (#508): the most
      // the credit and the invoice allow, cut to a whole amount when it would move a fraction.
      const rawAmount = isRecord(body.amount) ? body.amount.amount : body.amount;
      const defaultFromCredit =
        Boolean(creditNoteSourceId) &&
        (rawAmount === undefined || rawAmount === null || rawAmount === "");
      let amountVal = defaultFromCredit
        ? 0
        : checkedPaymentAmount(body.amount, residue ? null : currency);
      const dateVal = str(body.date) ?? today;
      // One active invoice, its client and a valid funding credit, or nothing is written (#231).
      const { invRow, clientSourceId, cn } = resolvePaymentLinks(
        db,
        {
          invoiceSourceId,
          clientSourceId: str(body.clientSourceId ?? body.clientid),
          creditNoteSourceId,
          fromCredit,
          currency,
        },
        baseCurrency,
      );
      const invOutstanding = invRow
        ? round2(num(formatInvoiceRow(invRow, [], undefined, baseCurrency).outstanding), currency)
        : null;
      // The balance the caller saw (bulk Mark as Paid sends the list's): if a payment landed since,
      // say so instead of recording the old figure and turning the difference into credit (#360).
      const expectedOutstanding = body.expectedOutstanding ?? body.expected_outstanding;
      if (
        invRow &&
        invOutstanding !== null &&
        expectedOutstanding !== undefined &&
        expectedOutstanding !== null &&
        parseMinor(String(expectedOutstanding), 3) !== parseMinor(invOutstanding, 3)
      ) {
        throw Object.assign(
          httpError(
            409,
            `Invoice #${invoiceLabel(db, invRow.sourceId)} now has ${fmt2(invOutstanding, currency)} ${currency} outstanding, not ${fmt2(num(expectedOutstanding), currency)}: a payment was recorded since it was loaded.`,
          ),
          { details: { code: "balance_changed", outstanding: fmt2(invOutstanding, currency) } },
        );
      }
      const creditRemaining = cn ? fromMinor(creditUsage(db, cn).remainingMinor, 3) : null;
      if (defaultFromCredit && !cn) checkedPaymentAmount(body.amount, currency);
      if (cn && creditRemaining !== null && defaultFromCredit) {
        const owed = invOutstanding ?? creditRemaining;
        const minor = applyCreditDefaultThousandths(currency, creditRemaining, owed);
        if (minor <= 0) {
          const full = Math.min(parseMinor(creditRemaining, 3), parseMinor(owed, 3));
          throw httpError(
            400,
            (full > 0 &&
              applyCreditAmountProblem(fromMinor(full, 3), currency, creditRemaining, owed)) ||
              "Payment amount must be greater than 0",
          );
        }
        amountVal = fromMinor(minor, 3);
      } else if (residue) {
        // Funded by a credit, a fraction moves money between two balances, so it must leave both
        // whole, as Apply Credit requires (#508); otherwise it must be exactly what's left to settle.
        const problem =
          cn && creditRemaining !== null && invOutstanding !== null
            ? applyCreditAmountProblem(
                moneyInput(body.amount),
                currency,
                creditRemaining,
                invOutstanding,
              )
            : settleAmountProblem(moneyInput(body.amount), currency, [
                invOutstanding,
                creditRemaining,
              ]);
        if (problem) throw httpError(400, problem);
      }
      if (cn) {
        assertCreditDatedBy(cn, dateVal, "applied");
        const remaining = creditRemaining ?? 0;
        if (amountVal > remaining)
          throw httpError(400, `The credit only has ${fmt2(remaining, currency)} remaining`);
        if (invOutstanding !== null && amountVal > invOutstanding) {
          throw httpError(
            400,
            `The invoice only has ${fmt2(invOutstanding, currency)} outstanding`,
          );
        }
      }
      if (!cn)
        assertPaymentTotalsWithinCap(db, {
          invoiceSourceId,
          clientSourceId,
          currency,
          amountMinor: parseMinor(amountVal, moneyScale(currency)),
        });
      // Overpayments of an invoice are recorded (a card may settle more than is due) but flagged.
      const overpaidBy =
        invOutstanding !== null && amountVal > invOutstanding
          ? round2(amountVal - invOutstanding, currency)
          : 0;

      const rawJson = {
        id: numId,
        logid: numId,
        ...(overpaidBy > 0 ? { overpaid_amount: fmt2(overpaidBy, currency) } : {}),
        accounting_systemid: accountingSystemId,
        invoiceid: invoiceSourceId ? Number(invoiceSourceId) || invoiceSourceId : null,
        clientid: clientSourceId ? Number(clientSourceId) || clientSourceId : 0,
        creditid: creditNoteSourceId ? Number(creditNoteSourceId) || creditNoteSourceId : null,
        amount: moneyObj(amountVal, currency),
        date: dateVal,
        type: payType,
        gateway: str(body.gateway),
        note: str(body.note ?? body.notes) ?? "",
        from_credit: fromCredit,
        send_client_notification: Boolean(
          body.sendClientNotification ?? body.send_client_notification ?? false,
        ),
        updated: nowFb,
        // When it was recorded, so an invoice's History lists it in order with its emails.
        recorded_at: new Date().toISOString(),
        // The request that recorded it (applying a credit), so a repeated request finds it.
        ...(str(body.requestId) ? { request_id: str(body.requestId) } : {}),
        vis_state: 0,
      };

      db.insert(payments)
        .values({
          sourceId,
          invoiceSourceId,
          clientSourceId,
          type: payType,
          gateway: str(body.gateway),
          note: str(body.note ?? body.notes),
          creditNoteSourceId,
          fromCredit,
          sendClientNotification: rawJson.send_client_notification,
          currencyCode: currency,
          amount: fmt2(amountVal, currency),
          date: dateVal,
          updatedAt: nowFb,
          visibilityState: 0,
          rawJson,
        })
        .run();

      if (creditNoteSourceId) {
        recomputeCreditNoteBalance(db, creditNoteSourceId);
      }
      if (invoiceSourceId) {
        recomputeInvoiceBalances(db, invoiceSourceId);
      } else if (clientSourceId) {
        recomputeClientBalances(db, clientSourceId);
      }

      return getResource(db, "payments", sourceId);
    }

    case "expenses": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, expenses);
      const numId = Number(sourceId) || 0;
      const categorySourceId = str(
        body.categorySourceId ?? body.categoryid ?? body.category_source_id,
      );
      const catRow = requireExpenseCategory(db, categorySourceId);
      const currency =
        str(
          body.currencyCode ??
            body.currency_code ??
            (isRecord(body.amount) ? body.amount.code : null),
        ) ?? baseCurrency;
      if (body.amount === undefined || body.amount === null || body.amount === "")
        throw httpError(400, "Enter the expense amount");
      const enteredAmount = checkedAmount(body.amount, "Amount", {}, currency);
      const dateVal = str(body.date) ?? today;
      const billable = Boolean(body.billable ?? false);
      const vendor = str(body.vendor);
      const notes = str(body.notes ?? body.description) ?? "";
      // Not sent: the project's default markup for its expenses (#578).
      const markupIn = body.markupPercent ?? body.markup_percent;
      const markupPercent = checkedMarkup(
        markupIn !== undefined && markupIn !== null && markupIn !== ""
          ? markupIn
          : projectDefaultMarkup(
              db,
              str(body.projectSourceId ?? body.projectid ?? body.project_id),
            ),
      );
      // A row from Import from File (CSV) shows "Imported from File" as its source.
      const fromBulkImport = Boolean(body.fromBulkImport ?? body.from_bulk_import ?? false);
      assertExpenseProjectClient(
        db,
        str(body.projectSourceId ?? body.projectid),
        str(body.clientSourceId ?? body.clientid),
      );

      // Tax entry mode: by default the entered amount already includes tax (the total
      // paid) and tax is backed out of it. Send taxInclusive: false (or set the business
      // setting expenseAmountsIncludeTax to false) to enter pre-tax amounts; the stored
      // amount is then the pre-tax amount plus tax.
      const taxPercent1 = str(body.taxPercent1 ?? body.taxRate1);
      const taxPercent2 = str(body.taxPercent2 ?? body.taxRate2);
      const taxInclusive =
        body.taxInclusive !== undefined
          ? body.taxInclusive !== false
          : expenseAmountsIncludeTax(db);
      const taxName1 = str(body.taxName1);
      const taxName2 = str(body.taxName2);
      const amounts = expenseAmounts(
        enteredAmount,
        taxInclusive,
        [
          { name: taxName1, percent: taxPercent1, amount: body.taxAmount1 },
          { name: taxName2, percent: taxPercent2, amount: body.taxAmount2 },
        ],
        compoundTaxes(db),
        currency,
      );
      const amountVal = amounts.total;
      const taxAmt1 = amounts.taxes[0].amount;
      const taxAmt2 = amounts.taxes[1].amount;

      const isPersonal = Boolean(body.isPersonal ?? body.is_personal ?? false);
      const rawJson = {
        id: numId,
        expenseid: numId,
        accounting_systemid: accountingSystemId,
        categoryid: Number(categorySourceId) || categorySourceId,
        staffid: actor?.userSourceId ?? null,
        clientid: body.clientSourceId ? Number(body.clientSourceId) || 0 : 0,
        projectid: body.projectSourceId ? Number(body.projectSourceId) || 0 : 0,
        vendor,
        date: dateVal,
        amount: moneyObj(amountVal, currency),
        subtotalAmount: fmt2(amounts.subtotal, currency),
        notes,
        status: billable ? 1 : 0,
        billable,
        is_cogs: Boolean(catRow?.isCogs),
        isduplicate: false,
        is_personal: isPersonal,
        from_bulk_import: fromBulkImport,
        has_receipt: false,
        include_receipt: false,
        markup_percent: markupPercent,
        compounded_tax: amounts.compounded,
        taxName1,
        taxPercent1,
        taxAmount1: taxAmt1 > 0 ? moneyObj(taxAmt1, currency) : null,
        taxName2,
        taxPercent2,
        taxAmount2: taxAmt2 > 0 ? moneyObj(taxAmt2, currency) : null,
        updated: nowFb,
        version: `${nowFb}.000000`,
        vis_state: 0,
        category: catRow?.rawJson ?? null,
      };

      db.insert(expenses)
        .values({
          sourceId,
          accountingSystemId,
          categorySourceId,
          clientSourceId: str(body.clientSourceId ?? body.clientid),
          projectSourceId: str(body.projectSourceId ?? body.projectid),
          invoiceSourceId: str(body.invoiceSourceId ?? body.invoiceid),
          // The member who logged it: expenses are scoped to their author for employees.
          staffSourceId: actor?.userSourceId ?? null,
          vendor,
          notes,
          currencyCode: currency,
          amount: fmt2(amountVal, currency),
          date: dateVal,
          bankName: str(body.bankName ?? body.bank_name),
          accountName: str(body.accountName ?? body.account_name),
          status: billable ? 1 : 0,
          markupPercent,
          compoundedTax: amounts.compounded,
          billable,
          // Set only when a receipt is really attached (below, or later through the files API).
          hasReceipt: false,
          isCogs: Boolean(catRow?.isCogs),
          isDuplicate: Boolean(body.isDuplicate ?? body.isduplicate ?? false),
          isPersonal,
          fromBulkImport,
          updatedAt: nowFb,
          visibilityState: 0,
          rawJson,
        })
        .run();

      writeExpenseTaxes(db, sourceId, currency, amounts.taxes);

      const receiptFileSourceId = str(body.receiptFileSourceId);
      if (receiptFileSourceId) setExpenseReceipt(db, sourceId, receiptFileSourceId);

      return getResource(db, "expenses", sourceId);
    }

    case "expenseCategories": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, expenseCategories);
      const numId = Number(sourceId) || 0;
      const parentSourceId = str(body.parentSourceId ?? body.parentid);
      const parentRow = parentSourceId
        ? db
            .select({ isCogs: expenseCategories.isCogs })
            .from(expenseCategories)
            .where(
              and(
                eq(expenseCategories.sourceId, parentSourceId),
                sql`coalesce(${expenseCategories.visibilityState}, 0) <> 1`,
              ),
            )
            .get()
        : undefined;
      const isCogs =
        (body.isCogs ?? body.is_cogs) !== undefined
          ? Boolean(body.isCogs ?? body.is_cogs)
          : Boolean(parentRow?.isCogs ?? false);
      const category = checkedCategoryName(db, body.category ?? body.name ?? body.title, null, {
        parentSourceId,
        isCogs,
      });
      const rawJson = {
        id: numId,
        categoryid: numId,
        category,
        parentid: parentSourceId ? Number(parentSourceId) || parentSourceId : null,
        is_cogs: isCogs,
        is_editable: true,
        transaction_posted: false,
        created_at: nowFb,
        updated_at: nowFb,
        vis_state: 0,
      };
      // Without a mapping, a new category maps to the expense account with exactly its name.
      const requestedAccount = mappedAccountFromBody(db, body, "expense");
      const accountSourceId =
        requestedAccount !== undefined
          ? requestedAccount
          : sameNameAccount(db, category, "expense");
      db.insert(expenseCategories)
        .values({
          sourceId,
          category,
          accountSourceId: accountSourceId ?? null,
          parentSourceId,
          createdAt: nowFb,
          updatedAt: nowFb,
          isCogs,
          isEditable: true,
          transactionPosted: false,
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "expenseCategories", sourceId);
    }

    case "items": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, items);
      const numId = Number(sourceId) || 0;
      const name = str(body.name ?? body.title);
      if (!name) throw httpError(400, "Item name is required");
      const description = str(body.description) ?? "";
      const qty = str(body.quantity ?? body.qty) ?? "1";
      const currency =
        str(body.unitCostCurrencyCode ?? body.currencyCode ?? body.currency_code) ?? baseCurrency;
      const unitCostAmt = itemRate(
        body.unitCostAmount ?? body.unit_cost ?? body.unitCost ?? body.amount ?? body.rate ?? 0,
        currency,
      );
      const tax1 = str(body.tax1SourceId ?? body.tax1) ?? "0";
      const tax2 = str(body.tax2SourceId ?? body.tax2) ?? "0";
      if (tax1 !== "0" && tax2 !== "0" && tax1 === tax2)
        throw httpError(400, "Second default tax must be different from the first");
      const inventory = itemStockFromBody(body) ?? null;
      const rawJson = {
        id: numId,
        itemid: numId,
        accounting_systemid: accountingSystemId,
        name,
        description,
        qty,
        unit_cost: { amount: unitCostAmt, code: currency },
        inventory,
        low_stock_threshold: itemThresholdFromBody(body) ?? "0",
        sku: str(body.sku),
        tax1: Number(tax1) || (tax1 === "0" ? 0 : tax1),
        tax2: Number(tax2) || (tax2 === "0" ? 0 : tax2),
        updated: nowFb,
        vis_state: 0,
      };
      db.insert(items)
        .values({
          sourceId,
          name,
          description,
          sku: str(body.sku),
          inventory,
          quantity: qty,
          unitCostAmount: unitCostAmt,
          unitCostCurrencyCode: currency,
          tax1SourceId: tax1,
          tax2SourceId: tax2,
          updatedAt: nowFb,
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "items", sourceId);
    }

    case "taxes": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, taxes);
      const numId = Number(sourceId) || 0;
      const name = str(body.name ?? body.title) ?? "Tax";
      assertUniqueTaxName(db, name);
      const amount = str(body.amount ?? body.rate ?? "0") ?? "0";
      const number = str(body.number ?? body.taxNumber);
      const compound = Boolean(body.compound ?? false);
      const rawJson = {
        id: numId,
        taxid: numId,
        accounting_systemid: accountingSystemId,
        name,
        amount,
        number,
        compound,
        vis_state: 0,
        updated: nowFb,
      };
      // Without an explicit account, map to a same-name liability account if one exists, else
      // create a liability sub-account under Sales Taxes Payable (#998).
      const requestedAccount = mappedAccountFromBody(db, body, "liability");
      const accountSourceId =
        requestedAccount !== undefined
          ? requestedAccount
          : (sameNameAccount(db, name, "liability") ?? ensureTaxSubAccount(db, name, baseCurrency));
      const recoverable = recoverableFromBody(body);
      db.insert(taxes)
        .values({
          sourceId,
          accountingSystemId,
          name,
          number,
          amount,
          compound,
          accountSourceId: accountSourceId ?? null,
          recoverable: recoverable ?? null,
          visibilityState: 0,
          updatedAt: nowFb,
          rawJson,
        })
        .run();
      return getResource(db, "taxes", sourceId);
    }

    case "projects": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, projects);
      const numId = Number(sourceId) || 0;
      const title = str(body.title ?? body.name);
      if (!title) throw httpError(400, "Project name is required");
      const internal = Boolean(body.internal ?? false);
      const clientSourceId = internal
        ? null
        : str(body.clientSourceId ?? body.client_id ?? body.clientid);
      const fixedPriceIn =
        body.fixedPriceAmount ?? body.fixed_price ?? body.fixedPrice ?? body.flatRate;
      const currency = projectCurrency(db, clientSourceId);
      const fixedPriceAmount =
        fixedPriceIn !== undefined ? checkedFmt2(fixedPriceIn, currency) : null;
      // Flat rate only when asked for (or when only a fixed price is given); otherwise hourly.
      const projectType =
        normalizeProjectType(str(body.projectType ?? body.project_type)) ??
        (fixedPriceAmount !== null &&
        num(fixedPriceAmount) > 0 &&
        body.rate === undefined &&
        body.rateAmount === undefined
          ? "fixed_price"
          : "hourly_rate");
      const billingMethod = normalizeBillingMethod(str(body.billingMethod ?? body.billing_method));
      const budget = projectBudgetSeconds(body);
      const rateAmount =
        body.rateAmount !== undefined || body.rate !== undefined
          ? checkedFmt2(body.rateAmount ?? body.rate, currency)
          : null;
      const projectSettings = checkedProjectSettings(db, body);
      const rawJson = {
        ...projectSettings,
        id: numId,
        title,
        description: str(body.description) ?? "",
        due_date: str(body.dueDate ?? body.due_date),
        client_id: clientSourceId ? Number(clientSourceId) || clientSourceId : null,
        internal,
        budget,
        fixed_price: fixedPriceAmount,
        rate: rateAmount,
        billing_method: billingMethod,
        project_type: projectType,
        active: true,
        complete: false,
        created_at: nowIso.slice(0, 19),
        updated_at: nowIso.slice(0, 19),
        logged_duration: 0,
        services: [],
        billed_amount: "0.00",
        billed_status: "unbilled",
      };
      db.insert(projects)
        .values({
          sourceId,
          businessSourceId,
          clientSourceId,
          title,
          description: str(body.description),
          projectType,
          billingMethod,
          fixedPriceAmount,
          rateAmount,
          flatRate: fixedPriceAmount,
          budget: budget !== null ? String(budget) : null,
          dueDate: str(body.dueDate ?? body.due_date),
          internal,
          projectManagerId: str(body.projectManagerId ?? body.project_manager_id),
          // Internal projects have no client to invite.
          clientAccess: !internal && Boolean(body.clientAccess ?? false),
          billedAmount: "0.00",
          billedStatus: "unbilled",
          complete: false,
          active: true,
          loggedDuration: 0,
          servicesJson: [],
          // "Apply time to retainer": this project's time draws down the retainer.
          retainerId: projectRetainerId(db, body.retainerId ?? body.retainer_id, clientSourceId),
          createdAt: nowIso.slice(0, 19),
          updatedAt: nowIso.slice(0, 19),
          rawJson,
        })
        .run();
      return getResource(db, "projects", sourceId);
    }

    case "services": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, services);
      const numId = Number(sourceId) || 0;
      const name = str(body.name ?? body.title) ?? "Service";
      const billable = Boolean(body.billable ?? true);
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      const rateVal = checkedFmt2(body.rate ?? body.amount ?? 0, currency);
      const tax1 = str(body.tax1 ?? body.tax1SourceId ?? body.taxSourceId ?? body.tax_id);
      const tax2 = str(body.tax2 ?? body.tax2SourceId ?? body.tax_2_source_id);
      if (tax1 && tax2 && tax1 !== "0" && tax2 !== "0" && tax1 === tax2)
        throw httpError(400, "Second default tax must be different from the first");
      const rawJson = {
        id: numId,
        business_id: businessSourceId,
        name,
        description: str(body.description) ?? "",
        tax1: tax1 && tax1 !== "0" ? tax1 : null,
        tax2: tax2 && tax2 !== "0" ? tax2 : null,
        billable,
        project_default: false,
        vis_state: 0,
      };
      db.insert(services)
        .values({
          sourceId,
          businessSourceId,
          name,
          billable,
          visibilityState: 0,
          rawJson,
        })
        .run();
      db.insert(serviceRates)
        .values({
          serviceSourceId: sourceId,
          amount: rateVal,
          currencyCode: currency,
          rawJson: {
            service_rate: { rate: rateVal, service_id: numId, business_id: businessSourceId },
          },
        })
        .run();
      return getResource(db, "services", sourceId);
    }

    case "serviceRates": {
      const serviceSourceId = str(body.serviceSourceId ?? body.service_id ?? body.sourceId) ?? "1";
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      const rateVal = checkedFmt2(body.rate ?? body.amount ?? 0, currency);
      db.delete(serviceRates).where(eq(serviceRates.serviceSourceId, serviceSourceId)).run();
      db.insert(serviceRates)
        .values({
          serviceSourceId,
          amount: rateVal,
          currencyCode: currency,
          rawJson: {
            service_rate: {
              rate: rateVal,
              service_id: Number(serviceSourceId) || serviceSourceId,
              business_id: businessSourceId,
            },
          },
        })
        .run();
      return getResource(db, "serviceRates", serviceSourceId);
    }

    case "tasks": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, tasks);
      const numId = Number(sourceId) || 0;
      const name = str(body.name ?? body.tname ?? body.title) ?? "Task";
      const description = str(body.description ?? body.tdesc) ?? "";
      const billable = Boolean(body.billable ?? true);
      const currency = str(body.currencyCode) ?? baseCurrency;
      const rateVal = checkedFmt2(body.rateAmount ?? body.rate ?? body.amount ?? 0, currency);
      const rawJson = {
        id: numId,
        taskid: numId,
        name,
        tname: name,
        description,
        tdesc: description,
        billable,
        project_default: false,
        rate: moneyObj(rateVal, currency),
        tax1: 0,
        tax2: 0,
        updated: nowFb,
        vis_state: 0,
      };
      db.insert(tasks)
        .values({
          sourceId,
          name,
          description,
          billable,
          rateAmount: rateVal,
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "tasks", sourceId);
    }

    case "timeEntries": {
      // Start and end times (Settings → Time Tracking → Track time as) become a start and a duration.
      body = withStartEndTimes(body, today);
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, timeEntries);
      const numId = Number(sourceId) || 0;
      const projectSourceId = str(body.projectSourceId ?? body.project_id);
      assertProjectTakesTime(db, projectSourceId);
      // Time on a project is for the project's client. A client the entry names loses to it, so a
      // timer started before the project moved to another client can't bill the old one (#682).
      const clientSourceId =
        projectClientOf(db, projectSourceId) ?? str(body.clientSourceId ?? body.client_id);
      const serviceSourceId = str(body.serviceSourceId ?? body.service_id);
      const taskSourceId = str(body.taskSourceId ?? body.task_id);
      const duration = savedDuration(
        num(body.duration ?? (body.hours ? num(body.hours) * 3600 : 0)),
      );
      const isLogged =
        body.isLogged !== undefined
          ? Boolean(body.isLogged)
          : body.is_logged !== undefined
            ? Boolean(body.is_logged)
            : true;
      const activeTimer = Boolean(body.activeTimer ?? body.active_timer ?? !isLogged);
      const startedAt = str(body.startedAt ?? body.started_at ?? body.date) ?? nowIso;
      assertEntryStart(startedAt);
      const localStartedAt = entryLocalStart(startedAt, biz.timezone);
      const billable = Boolean(body.billable ?? true);
      const billed = Boolean(body.billed ?? false);
      const note = str(body.note ?? body.notes ?? body.description) ?? "";

      const identitySourceId =
        str(body.identitySourceId ?? body.identity_id) ?? actor?.userSourceId ?? null;
      const rawJson = {
        id: numId,
        identity_id: identitySourceId,
        is_logged: isLogged,
        started_at: startedAt,
        created_at: nowIso,
        local_started_at: localStartedAt,
        local_timezone: biz.timezone,
        client_id: clientSourceId ? Number(clientSourceId) || clientSourceId : null,
        project_id: projectSourceId ? Number(projectSourceId) || projectSourceId : null,
        task_id: taskSourceId ? Number(taskSourceId) || taskSourceId : null,
        service_id: serviceSourceId ? Number(serviceSourceId) || serviceSourceId : null,
        note,
        active: true,
        billable,
        billed,
        internal: false,
        duration,
        timer: !isLogged ? { id: numId, is_running: true } : null,
        // "Apply to retainer" (on unless turned off): src/server/repositories/retainer-usage.ts.
        ...(body.applyToRetainer === false ? { apply_to_retainer: false } : {}),
      };

      db.insert(timeEntries)
        .values({
          sourceId,
          businessSourceId,
          identitySourceId,
          clientSourceId,
          projectSourceId,
          serviceSourceId,
          taskSourceId,
          invoiceSourceId: str(body.invoiceSourceId ?? body.invoice_id),
          startedAt,
          localStartedAt,
          createdAt: nowIso,
          duration,
          note,
          billable,
          billed,
          isLogged,
          activeTimer,
          rawJson,
        })
        .run();

      // Time for a client with an active retainer draws it down (and is billed by its fee).
      if (!billed) syncTimeEntryRetainer(db, sourceId);
      if (projectSourceId) {
        recomputeProjectTotals(db, projectSourceId);
      }

      return getResource(db, "timeEntries", sourceId);
    }

    case "bills": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, bills);
      // The New Bill form sends the picked vendor's ID as `vendor` (used only when no vendor ID field is sent).
      const vendorIdField = ["vendorSourceId", "vendorid", "vendor_id"].find(
        (k) => body[k] !== undefined,
      );
      const vendorSourceId = str(vendorIdField ? body[vendorIdField] : body.vendor);
      const vendorRow = vendorSourceId
        ? db.select().from(billVendors).where(eq(billVendors.sourceId, vendorSourceId)).get()
        : undefined;
      if (vendorSourceId && (!vendorRow || vendorRow.visibilityState === 1))
        throw httpError(400, "Vendor not found");
      const billNumber =
        str(body.billNumber ?? body.bill_number ?? body.number) ?? `BILL-${sourceId}`;
      const issueDate = str(body.issueDate ?? body.issue_date ?? body.date) ?? today;
      const dueDate = str(body.dueDate ?? body.due_date) ?? issueDate;
      if (dueDate < issueDate) throw httpError(400, "The due date can't be before the issue date");
      const vendorRaw = vendorRow && isRecord(vendorRow.rawJson) ? vendorRow.rawJson : {};
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        str(vendorRaw.currency_code) ??
        baseCurrency;
      // Subtotal and tax are kept apart (#160), as in FreshBooks: the bill posts its cost and its
      // recoverable tax separately, like a paid expense. `amount` is the total with tax.
      const money = billMoneyFromBody(db, body, currency);
      const { taxMinor, totalMinor } = money;
      const amountVal = formatCurrencyMinor(totalMinor, currency);
      // Duplicate protection (#159): the same vendor, bill number, date and amount is most likely a
      // retry or a double entry. Answer 409 with the bill already there unless `force: true` is sent.
      const force = body.force === true || body.force === "true";
      if (!force) {
        const dup = db
          .select({ sourceId: bills.sourceId, amount: bills.amount })
          .from(bills)
          .where(
            and(
              vendorSourceId
                ? eq(bills.vendorSourceId, vendorSourceId)
                : sql`${bills.vendorSourceId} IS NULL`,
              eq(bills.billNumber, billNumber),
              eq(bills.issueDate, issueDate),
              sql`coalesce(${bills.visibilityState}, 0) <> 1`,
            ),
          )
          .all()
          .find((b) => minorOf(b.amount, currency) === totalMinor);
        if (dup)
          throw Object.assign(
            httpError(
              409,
              `Bill ${billNumber} for this vendor, date and amount already exists. Send force: true to add it anyway.`,
            ),
            { details: { code: "duplicate_bill", existingSourceId: dup.sourceId } },
          );
      }
      const category = money.category;
      const rawJson = {
        id: Number(sourceId) || sourceId,
        vendorid: vendorSourceId,
        bill_number: billNumber,
        issue_date: issueDate,
        due_date: dueDate,
        amount: moneyObj(amountVal, currency),
        total_amount: moneyObj(amountVal, currency),
        tax_amount: moneyObj(majorOf(taxMinor, currency), currency),
        paid: moneyObj(0, currency),
        outstanding: moneyObj(amountVal, currency),
        currency_code: currency,
        status: str(body.status) ?? "unpaid",
        notes: str(body.notes),
        category,
        // FreshBooks' shape: each line's cost before tax and its tax.
        lines: money.lines,
        vis_state: 0,
      };
      db.insert(bills)
        .values({
          sourceId,
          vendorSourceId,
          billNumber,
          issueDate,
          dueDate,
          amount: amountVal,
          paidAmount: "0.00",
          outstandingAmount: amountVal,
          currencyCode: currency,
          status: str(body.status) ?? "unpaid",
          notes: str(body.notes),
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "bills", sourceId);
    }

    case "billPayments": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, billPayments);
      const { billSourceId, vendorSourceId, currency, amountVal } = checkedBillPayment(
        db,
        body,
        baseCurrency,
      );
      const dateVal = str(body.date) ?? today;
      const type = str(body.type) ?? "Bank Transfer";
      const rawJson = {
        id: Number(sourceId) || sourceId,
        billid: billSourceId,
        vendorid: vendorSourceId,
        amount: moneyObj(amountVal, currency),
        date: dateVal,
        type,
        note: str(body.note ?? body.notes),
        vis_state: 0,
      };
      db.insert(billPayments)
        .values({
          sourceId,
          billSourceId,
          vendorSourceId,
          amount: amountVal,
          currencyCode: currency,
          date: dateVal,
          type,
          note: str(body.note ?? body.notes),
          visibilityState: 0,
          rawJson,
        })
        .run();

      recomputeBillPaid(db, billSourceId);
      return getResource(db, "billPayments", sourceId);
    }

    case "billVendors": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, billVendors);
      const name = str(
        String(body.name ?? body.vendor_name ?? body.organization ?? body.title ?? "").trim(),
      );
      if (!name) throw httpError(400, "Enter the vendor name");
      const email = str(body.email ?? body.primary_contact_email);
      const phone = str(body.phone);
      const defaultTax1 = str(body.defaultTax1 ?? body.default_tax1);
      const defaultTax2 = str(body.defaultTax2 ?? body.default_tax2);
      if (
        defaultTax1 &&
        defaultTax2 &&
        defaultTax1.trim().toLowerCase() === defaultTax2.trim().toLowerCase()
      )
        throw httpError(400, "Second default tax must be different from the first");
      const rawJson = {
        id: Number(sourceId) || sourceId,
        vendorid: Number(sourceId) || sourceId,
        vendor_name: name,
        name,
        primary_contact_email: email,
        phone,
        default_tax1: defaultTax1,
        default_tax2: defaultTax2,
        ...vendorDetails(body, {}),
        vis_state: 0,
      };
      db.insert(billVendors)
        .values({
          sourceId,
          name,
          email,
          phone,
          defaultTax1,
          defaultTax2,
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "billVendors", sourceId);
    }

    case "creditNotes": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, creditNotes);
      const numId = Number(sourceId) || 0;
      const fromInvoiceId = str(
        body.invoiceSourceId ?? body.invoice_source_id ?? body.fromInvoiceSourceId,
      );
      const sourceInvoice = fromInvoiceId
        ? db.select().from(invoices).where(eq(invoices.sourceId, fromInvoiceId)).get()
        : undefined;
      if (fromInvoiceId && (!sourceInvoice || Number(sourceInvoice.visibilityState ?? 0) === 1)) {
        throw httpError(404, "Invoice not found");
      }
      const requestedClient = str(body.clientSourceId ?? body.clientid ?? body.customerid);
      if (
        sourceInvoice &&
        requestedClient &&
        sourceInvoice.clientSourceId &&
        requestedClient !== sourceInvoice.clientSourceId
      ) {
        throw httpError(400, "That invoice belongs to another client.");
      }
      const clientSourceId = requestedClient ?? sourceInvoice?.clientSourceId ?? null;
      const creditNumber = str(body.creditNumber ?? body.credit_number) ?? nextCreditNumber(db);
      const creditType = str(body.creditType ?? body.credit_type) ?? "goodwill";
      const currency =
        str(body.currencyCode ?? body.currency_code) ?? sourceInvoice?.currencyCode ?? baseCurrency;

      // Creating a credit note from an invoice defaults each line's project from the source
      // invoice line (or invoice-level project) when that project is valid for the client/currency.
      let lineInputBody: Body = body;
      if (sourceInvoice) {
        const invRaw = isRecord(sourceInvoice.rawJson) ? sourceInvoice.rawJson : {};
        const invProject = str(invRaw.project_id ?? invRaw.projectSourceId);
        const srcLines = db
          .select()
          .from(invoiceLines)
          .where(eq(invoiceLines.invoiceSourceId, sourceInvoice.sourceId))
          .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
          .all()
          .filter((l) => !isLateFeeLine(l as unknown as Record<string, unknown>));
        const defaultProjectFor = (
          invLine: (typeof srcLines)[number] | undefined,
        ): string | null => {
          const lr = invLine && isRecord(invLine.rawJson) ? invLine.rawJson : {};
          const candidate = str(lr.project_id ?? lr.projectSourceId) ?? invProject;
          return isValidProjectForCreditNote(db, candidate, clientSourceId, currency)
            ? candidate
            : null;
        };
        if (!Array.isArray(body.lines) && body.amount === undefined && srcLines.length > 0) {
          lineInputBody = {
            ...body,
            lines: srcLines.map((il) => {
              const pid = defaultProjectFor(il);
              const base = lineCopied(il as unknown as Record<string, unknown>);
              return pid ? { ...base, projectSourceId: pid, project_id: pid } : base;
            }),
          };
        } else if (Array.isArray(body.lines) && srcLines.length > 0) {
          const byId = new Map(srcLines.map((il) => [il.sourceId, il]));
          lineInputBody = {
            ...body,
            lines: (body.lines as Array<Record<string, unknown>>).map((l, idx) => {
              if (!isRecord(l)) return l;
              const explicit =
                "projectSourceId" in l ||
                "project_id" in l ||
                (isRecord(l.rawJson) &&
                  ("project_id" in l.rawJson || "projectSourceId" in l.rawJson));
              if (explicit) return l;
              const srcId = str(l.sourceLineId ?? l.invoiceLineSourceId);
              const matched = (srcId ? byId.get(srcId) : undefined) ?? srcLines[idx];
              const pid = defaultProjectFor(matched);
              return pid ? { ...l, projectSourceId: pid, project_id: pid } : l;
            }),
          };
        }
      }

      const math = computeDocumentLinesAndTotals(
        lineInputBody,
        body.amount,
        compoundTaxes(db),
        true,
        currency,
      );
      assertCreditNoteLineProjects(db, math.lines, clientSourceId, currency);
      const storedLines = math.lines.map(creditNoteLineRaw);
      const amountVal = fmt2(math.totalAmount, currency);
      const dateVal = str(body.date ?? body.create_date ?? body.createDate) ?? today;
      const description =
        str(body.description ?? body.notes) ??
        (sourceInvoice
          ? `Credit for Invoice #${sourceInvoice.invoiceNumber || sourceInvoice.sourceId}`
          : "Credit Note");

      const rawJson = {
        id: numId,
        creditid: numId,
        credit_number: creditNumber,
        accounting_systemid: accountingSystemId,
        clientid: clientSourceId ? Number(clientSourceId) || clientSourceId : 0,
        create_date: dateVal,
        credit_type: creditType,
        currency_code: currency,
        amount: moneyObj(amountVal, currency),
        paid: moneyObj(amountVal, currency),
        status: "created",
        display_status: "created",
        payment_status: "unpaid",
        description,
        notes: str(body.notes) ?? "",
        terms: str(body.terms),
        ext_archive: 0,
        vis_state: 0,
      };

      db.insert(creditNotes)
        .values({
          sourceId,
          clientSourceId,
          creditNumber,
          creditType,
          description,
          notes: str(body.notes),
          terms: str(body.terms),
          amount: amountVal,
          paidAmount: "0.00",
          remainingAmount: amountVal,
          currencyCode: currency,
          date: dateVal,
          status: "created",
          displayStatus: "created",
          v3Status: "created",
          extArchive: 0,
          linesJson: storedLines,
          visibilityState: 0,
          rawJson,
        })
        .run();

      for (let i = 0; i < math.lines.length; i++) {
        const l = math.lines[i];
        db.insert(creditNoteLines)
          .values({
            creditNoteSourceId: sourceId,
            sourceId: String(l.position),
            name: l.name ?? "Credit",
            description: l.description,
            quantity: String(l.qty),
            unitCostAmount: formatUnitCost(l.unitCost),
            amount: fmt2(l.lineSubtotal, currency),
            currencyCode: currency,
            taxName1: l.taxName1,
            taxAmount1: fmt2(l.taxAmount1, currency),
            taxName2: l.taxName2,
            taxAmount2: fmt2(l.taxAmount2, currency),
            rawJson: storedLines[i],
          })
          .run();
      }

      if (clientSourceId) {
        recomputeClientBalances(db, clientSourceId);
      }

      return getResource(db, "creditNotes", sourceId);
    }

    case "otherIncome":
    case "otherIncomes": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, otherIncomes);
      const categoryName =
        str(body.categoryName ?? body.category_name ?? body.category) ?? "Online Sales";
      const paymentType =
        str(body.paymentType ?? body.payment_type ?? body.type) ?? "Bank Transfer";
      const sourceName = str(body.sourceName ?? body.source ?? body.title) ?? "Other Income";
      const dateVal = body.date === undefined ? today : otherIncomeDateFromBody(body.date);
      const currencySent = body.currencyCode ?? body.currency_code;
      const currency =
        currencySent === undefined ? baseCurrency : otherIncomeCurrencyFromBody(currencySent);
      assertOtherIncomeAmount(body.amount, currency);
      const amountVal = fmt2(body.amount, currency);
      const note = str(body.note ?? body.notes) ?? "";
      // `taxesJson` is the stored column: Duplicate copies it, so the copy keeps its sales tax.
      const taxes = otherIncomeTaxesFromBody(body.taxes ?? body.taxesJson, currency);
      assertOtherIncomeTaxFits(amountVal, taxes, currency);
      const clientSourceId = otherIncomeClientFromBody(db, body) ?? null;
      const rawJson = {
        id: Number(sourceId) || sourceId,
        incomeid: Number(sourceId) || sourceId,
        category_name: categoryName,
        payment_type: paymentType,
        source: sourceName,
        date: dateVal,
        amount: moneyObj(amountVal, currency),
        note,
        taxes,
        clientid: clientSourceId,
        vis_state: 0,
        updated: nowFb,
      };
      db.insert(otherIncomes)
        .values({
          sourceId,
          clientSourceId,
          categoryName,
          paymentType,
          sourceName,
          date: dateVal,
          amount: amountVal,
          currencyCode: currency,
          note,
          taxesJson: taxes,
          visibilityState: 0,
          updatedAt: nowFb,
          rawJson,
        })
        .run();
      return getResource(db, "otherIncomes", sourceId);
    }

    case "checkoutLinks": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, checkoutLinks);
      const name = str(body.name ?? body.title) ?? "Checkout Link";
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      const amountVal = checkedFmt2(body.amount ?? 0, currency);
      // Default slugs carry 16+ random characters so they cannot be guessed (public lookups
      // ignore custom slugs shorter than 16 characters and use the share token instead).
      const slug =
        str(body.urlSlug ?? body.url_slug) ??
        [
          name
            .toLowerCase()
            .replaceAll(/[^a-z0-9]+/g, "-")
            .replaceAll(/^-|-$/g, "")
            .slice(0, 40),
          randomSlugSuffix(),
        ]
          .filter(Boolean)
          .join("-");
      const rawJson = {
        id: sourceId,
        name,
        description: str(body.description),
        amount: moneyObj(amountVal, currency),
        currency_code: currency,
        active: Boolean(body.active ?? true),
        url_slug: slug,
        created_at: nowIso,
        vis_state: 0,
      };
      db.insert(checkoutLinks)
        .values({
          sourceId,
          name,
          description: str(body.description),
          amount: amountVal,
          currencyCode: currency,
          taxSourceId: str(body.taxSourceId),
          active: Boolean(body.active ?? true),
          urlSlug: slug,
          paymentsCount: 0,
          totalCollected: "0.00",
          createdAt: nowIso,
          visibilityState: 0,
          rawJson,
        })
        .run();
      return getResource(db, "checkoutLinks", sourceId);
    }

    case "invoiceProfiles":
    case "recurringProfiles": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, recurringProfiles);
      const clientSourceId = str(body.clientSourceId ?? body.customerid ?? body.clientid);
      const profileNumber =
        str(body.profileNumber ?? body.profile_number) ?? String(sourceId).padStart(7, "0");
      const frequency = str(body.frequency) ?? "m";
      const createDate = str(body.createDate ?? body.create_date) ?? today;
      const nextDate = str(body.nextDate ?? body.next_date ?? body.nextIssueDate) ?? createDate;
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      assertTemplateNextDateNotPast(db, str(body.status) ?? "active", nextDate, null);
      const math = computeDocumentLinesAndTotals(
        body,
        body.amount,
        compoundTaxes(db),
        true,
        currency,
      );
      const rawJson = {
        id: Number(sourceId) || sourceId,
        profileid: Number(sourceId) || sourceId,
        customerid: clientSourceId,
        create_date: createDate,
        next_date: nextDate,
        frequency,
        amount: moneyObj(math.totalAmount, currency),
        currency_code: currency,
        description: str(body.description),
        notes: str(body.notes),
        terms: str(body.terms),
        lines: math.lines,
        vis_state: 0,
        // Without one sent, the client's payment terms or the business's (#735).
        due_offset_days:
          (body.dueOffsetDays ?? body.due_offset_days) !== undefined
            ? Math.min(
                365,
                Math.max(0, Math.round(num(body.dueOffsetDays ?? body.due_offset_days))),
              )
            : paymentTermsDaysFor(db, clientSourceId),
        ...documentStyleFields(body),
        // Invoices from this template take online payments unless this is false (recurring.ts).
        ...onlinePaymentsRaw(body),
        ...templateOptionsRaw(body),
      };
      db.insert(recurringProfiles)
        .values({
          sourceId,
          clientSourceId,
          profileNumber,
          status: str(body.status) ?? "active",
          createDate,
          nextDate,
          frequency,
          occurrences: Number(body.occurrences ?? 0),
          totalOccurrences: Number(body.totalOccurrences ?? 0),
          sendEmail: Boolean(body.sendEmail ?? true),
          includePdf: Boolean(body.includePdf ?? true),
          autoBill: Boolean(body.autoBill ?? false),
          description: str(body.description),
          notes: str(body.notes),
          terms: str(body.terms),
          poNumber: str(body.poNumber),
          discountValue: String(math.discountRate),
          discountTotal: fmt2(math.discountAmount, currency),
          amount: fmt2(math.totalAmount, currency),
          currencyCode: currency,
          presentationJson: body.presentation ?? null,
          linesJson: math.lines,
          visibilityState: 0,
          updatedAt: nowFb,
          rawJson,
        })
        .run();
      return getResource(db, "recurringProfiles", sourceId);
    }

    case "retainers": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, retainers);
      const clientSourceId = str(body.clientSourceId ?? body.clientid ?? body.customerid);
      const title = str(body.title ?? body.name ?? body.description) ?? "Monthly Retainer";
      const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
      assertCentsAmount(body.amount, currency);
      const amountVal = fmt2(body.amount ?? 0, currency);
      if (!(num(amountVal) > 0)) throw httpError(400, "Retainer fee must be greater than zero");
      const startDate = str(body.startDate ?? body.start_date) ?? today;
      const nextIssueDate = str(body.nextIssueDate ?? body.next_issue_date) ?? startDate;
      const rawJson = {
        id: sourceId,
        client_source_id: clientSourceId,
        title,
        status: str(body.status) ?? "active",
        frequency: str(body.frequency) ?? "monthly",
        start_date: startDate,
        next_issue_date: nextIssueDate,
        amount: moneyObj(amountVal, currency),
        currency_code: currency,
        vis_state: 0,
        ...retainerDeliveryRaw(body),
      };
      db.insert(retainers)
        .values({
          sourceId,
          clientSourceId,
          title,
          status: str(body.status) ?? "active",
          frequency: str(body.frequency) ?? "monthly",
          startDate,
          nextIssueDate,
          // The New Retainer form sends monthlyHours / excessRate.
          hoursBudget: str(body.hoursBudget ?? body.hours_budget ?? body.monthlyHours),
          rateAmount:
            str(body.rateAmount ?? body.rate_amount ?? body.excessRate) !== null
              ? checkedFmt2(body.rateAmount ?? body.rate_amount ?? body.excessRate, currency)
              : null,
          amount: amountVal,
          currencyCode: currency,
          description: str(body.description),
          notes: str(body.notes),
          terms: str(body.terms),
          visibilityState: 0,
          updatedAt: nowFb,
          rawJson,
        })
        .run();
      return getResource(db, "retainers", sourceId);
    }

    case "journalEntryAccounts": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, journalEntryAccounts);
      const accountName = str(body.accountName ?? body.account_name ?? body.name ?? body.title);
      const accountNumber = str(body.accountNumber ?? body.account_number);
      const accountType = normalizeAccountType(
        str(body.accountType ?? body.account_type ?? body.type),
      );
      if (!accountName) throw new Error("Account name is required");
      if (!accountNumber) throw new Error("Account number is required");
      assertAccountNumberFree(db, accountNumber);
      if (!accountType)
        throw new Error("Account type must be one of asset, liability, equity, income or expense");
      const currency =
        str(body.currencyCode ?? body.currency_code) ?? loadReportBusinessInfo(db).baseCurrency;
      const rawJson = {
        id: Number(sourceId) || sourceId,
        accountid: Number(sourceId) || sourceId,
        account_name: accountName,
        account_number: accountNumber,
        account_type: accountType,
        balance: "0",
        created_at: nowFb,
        currency_code: currency,
        sub_accounts: [],
      };
      db.insert(journalEntryAccounts)
        .values({
          sourceId,
          accountNumber,
          name: accountName,
          accountName,
          accountType,
          balance: "0.00",
          currencyCode: currency,
          custom: true,
          createdAt: nowFb,
          subAccountsJson: [],
          rawJson,
        })
        .run();
      return getResource(db, "journalEntryAccounts", sourceId);
    }

    case "journalEntrySubAccounts": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, journalEntrySubAccounts);
      const parentAccountSourceId = str(
        body.parentAccountSourceId ?? body.parentid ?? body.accountSourceId,
      );
      const parent = parentAccountSourceId
        ? db
            .select()
            .from(journalEntryAccounts)
            .where(eq(journalEntryAccounts.sourceId, parentAccountSourceId))
            .get()
        : undefined;
      if (!parent) throw new Error("Parent account not found");
      const name = str(body.name ?? body.account_sub_name ?? body.title);
      if (!name) throw new Error("Sub-account name is required");
      const siblingNumbers = db
        .select({ number: journalEntrySubAccounts.subAccountNumber })
        .from(journalEntrySubAccounts)
        .where(eq(journalEntrySubAccounts.parentAccountSourceId, parent.sourceId))
        .all()
        .map((r) => r.number);
      // Without a number of its own, the next one no sibling has: after a sub-account is removed
      // the count is lower than the highest number, and count + 1 can be taken.
      let nextNumber = siblingNumbers.length + 1;
      while (siblingNumbers.some((n) => sameAccountNumber(n, String(nextNumber)))) nextNumber++;
      const subAccountNumber =
        str(body.subAccountNumber ?? body.account_sub_number) ?? String(nextNumber);
      assertSubAccountNumberFree(db, parent.sourceId, subAccountNumber);
      const accountType =
        normalizeAccountType(parent.accountType) ??
        normalizeAccountType(str(body.accountType ?? body.account_type)) ??
        "expense";
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        parent.currencyCode ??
        loadReportBusinessInfo(db).baseCurrency;
      const rawJson = {
        id: Number(sourceId) || sourceId,
        sub_accountid: Number(sourceId) || sourceId,
        parentid: parentAccountSourceId,
        account_sub_name: name,
        account_sub_number: subAccountNumber,
        account_type: accountType,
        balance: "0",
        created_at: nowFb,
        currency_code: currency,
        custom: true,
        transaction_posted: false,
      };
      db.insert(journalEntrySubAccounts)
        .values({
          sourceId,
          parentAccountSourceId,
          subAccountNumber,
          name,
          accountType,
          balance: "0.00",
          currencyCode: currency,
          custom: true,
          transactionPosted: false,
          createdAt: nowFb,
          rawJson,
        })
        .run();
      return getResource(db, "journalEntrySubAccounts", sourceId);
    }

    case "manualJournalEntries": {
      // IDs are always generated server-side; client-supplied IDs are ignored.
      const sourceId = nextNumericSourceId(db, manualJournalEntries);
      writeManualJournalEntry(db, sourceId, body, nowFb);
      return getResource(db, "manualJournalEntries", sourceId);
    }

    case "clientContacts": {
      const clientSourceId = str(body.clientSourceId ?? body.clientid ?? body.userid);
      if (!clientSourceId) throw new Error("clientSourceId is required");
      if (!db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get())
        throw new Error("Client not found");
      const sourceId = `contact-${crypto.randomUUID()}`;
      const firstName = str(body.firstName ?? body.fname);
      const lastName = str(body.lastName ?? body.lname);
      const email = str(body.email);
      if (!firstName && !lastName && !email) throw new Error("A contact needs a name or an email");
      const portalHolderAuthorized = options.portalHolderAuthorized !== false;
      const portalRestricted = !portalHolderAuthorized && Boolean(normContactEmail(email));
      db.insert(clientContacts)
        .values({
          clientSourceId,
          sourceId,
          firstName,
          lastName,
          email,
          phone: str(body.phone ?? body.busPhone),
          mobilePhone: str(body.mobilePhone ?? body.mobPhone),
          isPrimary: Boolean(body.isPrimary),
          rawJson: {
            userid: sourceId,
            fname: firstName,
            lname: lastName,
            email,
            ...(portalRestricted ? { portalRestricted: true } : {}),
          },
        })
        .run();
      return getResource(db, "clientContacts", sourceId, { clientSourceId });
    }

    default:
      // Reject instead of silently writing an ad-hoc businessResources row that nothing reads.
      throw new Error(`Creating ${resource} through the resource API is not supported`);
  }
}

/** Transactional entry point: every statement of the write commits or rolls back together. */
/** Client fields an update keeps unless the body sets them: [column, raw JSON / form key]. */
const CLIENT_EXTRA_FIELDS = [
  ["sStreet", "s_street"],
  ["sStreet2", "s_street2"],
  ["sCity", "s_city"],
  ["sProvince", "s_province"],
  ["sCode", "s_code"],
  ["sCountry", "s_country"],
  ["vatName", "vat_name"],
  ["vatNumber", "vat_number"],
  ["homePhone", "home_phone"],
  ["fax", "fax"],
] as const;

/**
 * FreshBooks doesn't backdate a recurring template: an Active template's next issue date must be
 * today or later, or the scheduler would issue every missed date at once. The template editor checks
 * this too (pastNextDateProblem); this is the same rule for the API and MCP. Only a new or changed
 * date is checked: a template may keep a past date it already has, which is how the scheduler
 * retries an issue date that failed (rawJson.issue_error) and how a paused one is resumed (the
 * resume moves it on, resumeTemplateSchedule).
 */
function assertTemplateNextDateNotPast(
  db: DatabaseClient,
  status: string | null,
  nextDate: string | null,
  savedNextDate: string | null,
) {
  if (!nextDate || nextDate === savedNextDate) return;
  if (String(status ?? "active").toLowerCase() !== "active") return;
  if (nextDate >= businessToday(loadReportBusinessInfo(db))) return;
  throw httpError(400, "The next issue date can't be in the past. Choose today or a later date.");
}

export function updateTypedResource(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  rawBody: Body,
  lookup?: ResourceLookupOptions,
  options: ResourceWriteOptions = {},
) {
  validateResourceBody(unwrapBody(rawBody, resource));
  return inTransaction(db, () => {
    const tracked = resource === "items" ? itemTracksInventory(db, sourceId) : false;
    const updated = updateTypedResourceImpl(db, resource, sourceId, rawBody, lookup, options);
    afterInventoryWrite(
      db,
      resource,
      sourceId,
      resource === "items" && tracked !== itemTracksInventory(db, sourceId),
    );
    afterRecurringWrite(db, resource, sourceId);
    return updated;
  });
}

/**
 * The stock count of an item from a request body: undefined when the body doesn't set it, null to
 * stop tracking (`trackInventory: false`, or an empty `inventory`).
 */
function itemStockFromBody(body: Body): string | null | undefined {
  if (body.trackInventory === false || body.track_inventory === false) return null;
  const value = body.inventory ?? body.stock;
  if (value === undefined) return undefined;
  try {
    return normalizeStockInput(value);
  } catch (err) {
    throw httpError(400, (err as Error).message);
  }
}

function itemThresholdFromBody(body: Body): string | undefined {
  const value = body.lowStockThreshold ?? body.low_stock_threshold;
  if (value === undefined) return undefined;
  try {
    return normalizeThresholdInput(value);
  } catch (err) {
    throw httpError(400, (err as Error).message);
  }
}

function itemTracksInventory(db: DatabaseClient, sourceId: string): boolean {
  const row = db
    .select({ inventory: items.inventory })
    .from(items)
    .where(eq(items.sourceId, sourceId))
    .get();
  return Boolean(row) && stockOf(row!) !== null;
}

function updateTypedResourceImpl(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  rawBody: Body,
  lookup?: ResourceLookupOptions,
  options: ResourceWriteOptions = {},
) {
  const existing = getResource(db, resource, sourceId, lookup) as
    | Record<string, unknown>
    | undefined;
  if (!existing) return null;

  const { body: normalizedBody, visibilityState: requestedVis } =
    normalizeVisibilityFields(rawBody);
  let body = linesJsonAlias(resource, unwrapBody(normalizedBody, resource));
  assertRecordUpdatable(db, resource, sourceId, existing, body);
  if (requestedVis === 2) assertDocumentNotDeleted(db, resource, sourceId, "archive");
  const nowFb = fbTimestamp();
  const nowIso = new Date().toISOString();
  const prevRaw = isRecord(existing.rawJson) ? existing.rawJson : {};
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;

  switch (resource) {
    case "clients": {
      const organization =
        body.organization !== undefined
          ? str(body.organization)
          : (existing.organization as string | null);
      const firstName =
        (body.firstName ?? body.fname) !== undefined
          ? str(body.firstName ?? body.fname)
          : (existing.firstName as string | null);
      const lastName =
        (body.lastName ?? body.lname) !== undefined
          ? str(body.lastName ?? body.lname)
          : (existing.lastName as string | null);
      const email = body.email !== undefined ? str(body.email) : (existing.email as string | null);
      const busPhone =
        (body.busPhone ?? body.bus_phone ?? body.phone) !== undefined
          ? str(body.busPhone ?? body.bus_phone ?? body.phone)
          : (existing.busPhone as string | null);
      const mobPhone =
        (body.mobPhone ?? body.mob_phone) !== undefined
          ? str(body.mobPhone ?? body.mob_phone)
          : (existing.mobPhone as string | null);
      const pStreet =
        (body.pStreet ?? body.p_street ?? body.street) !== undefined
          ? str(body.pStreet ?? body.p_street ?? body.street)
          : (existing.pStreet as string | null);
      const pStreet2 =
        (body.pStreet2 ?? body.p_street2 ?? body.street2) !== undefined
          ? str(body.pStreet2 ?? body.p_street2 ?? body.street2)
          : (existing.pStreet2 as string | null);
      const pCity =
        (body.pCity ?? body.p_city ?? body.city) !== undefined
          ? str(body.pCity ?? body.p_city ?? body.city)
          : (existing.pCity as string | null);
      const pProvince =
        (body.pProvince ?? body.p_province ?? body.province) !== undefined
          ? str(body.pProvince ?? body.p_province ?? body.province)
          : (existing.pProvince as string | null);
      const pCode =
        (body.pCode ?? body.p_code ?? body.postalCode) !== undefined
          ? str(body.pCode ?? body.p_code ?? body.postalCode)
          : (existing.pCode as string | null);
      const pCountry =
        (body.pCountry ?? body.p_country ?? body.country) !== undefined
          ? str(body.pCountry ?? body.p_country ?? body.country)
          : (existing.pCountry as string | null);
      const currencyCode =
        (body.currencyCode ?? body.currency_code) !== undefined
          ? str(body.currencyCode ?? body.currency_code)
          : (existing.currencyCode as string | null);
      const note =
        (body.note ?? body.notes) !== undefined
          ? str(body.note ?? body.notes)
          : (existing.note as string | null);
      const language =
        body.language !== undefined
          ? (clientLanguage(body.language) ?? (existing.language as string | null))
          : (existing.language as string | null);
      const visibilityState =
        requestedVis !== undefined ? requestedVis : (existing.visibilityState as number | null);
      if (!organization && !firstName && !lastName && !email) {
        throw httpError(400, "A client needs a name, a company name or an email address.");
      }
      // Shipping address, tax ID, home phone and fax: kept unless the body sets them.
      const extra = Object.fromEntries(
        CLIENT_EXTRA_FIELDS.map(([column, rawKey]) => {
          const given = body[column] ?? body[rawKey];
          const value =
            given !== undefined
              ? str(given)
              : ((existing[column] as string | null) ?? str(prevRaw[rawKey]));
          return [column, value];
        }),
      ) as Record<(typeof CLIENT_EXTRA_FIELDS)[number][0], string | null>;

      // The client's own reminders and late fee (null clears them: Settings → Reminders applies).
      const clientReminders = remindersFromBody(body);
      const clientLateFee = lateFeeFromBody(
        body,
        writingStoredAmounts() ? false : (currencyCode ?? baseCurrency),
      );
      const portalHolderAuthorized = options.portalHolderAuthorized !== false;
      const canLiftPortalRestriction = options.canLiftPortalRestriction === true;
      const emailChanged = normContactEmail(email) !== normContactEmail(existing.email);
      const wasRestricted = prevRaw.portalRestricted === true;
      const explicitLift = canLiftPortalRestriction && body.portalRestricted === false;
      const portalRestricted = explicitLift
        ? false
        : wasRestricted
          ? true
          : portalHolderAuthorized
            ? false
            : emailChanged
              ? Boolean(normContactEmail(email))
              : false;
      const nextRaw: Record<string, unknown> = {
        ...prevRaw,
        ...(clientReminders !== undefined ? { late_reminders: clientReminders ?? [] } : {}),
        ...(clientLateFee !== undefined ? { late_fee: clientLateFee } : {}),
        ...clientTermsRaw(body),
        organization: organization ?? "",
        fname: firstName ?? "",
        lname: lastName ?? "",
        email: email ?? "",
        bus_phone: busPhone ?? "",
        mob_phone: mobPhone ?? "",
        p_street: pStreet ?? "",
        p_street2: pStreet2 ?? "",
        p_city: pCity ?? "",
        p_province: pProvince ?? "",
        p_code: pCode ?? "",
        p_country: pCountry ?? "",
        ...Object.fromEntries(
          CLIENT_EXTRA_FIELDS.map(([column, rawKey]) => [rawKey, extra[column] ?? ""]),
        ),
        currency_code: currencyCode ?? baseCurrency,
        language,
        note,
        vis_state: visibilityState ?? 0,
        updated: nowFb,
      };
      if (portalRestricted) nextRaw.portalRestricted = true;
      else delete nextRaw.portalRestricted;

      db.update(clients)
        .set({
          organization,
          firstName,
          lastName,
          email,
          phone: busPhone ?? mobPhone ?? (existing.phone as string | null),
          busPhone,
          mobPhone,
          pStreet,
          pStreet2,
          pCity,
          pProvince,
          pCode,
          pCountry,
          ...extra,
          currencyCode,
          language,
          note,
          visibilityState,
          ...(clientReminders !== undefined ? { lateRemindersJson: clientReminders ?? [] } : {}),
          ...(clientLateFee !== undefined ? { lateFeeJson: clientLateFee } : {}),
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(clients.sourceId, sourceId))
        .run();
      if (explicitLift) {
        const primary = db
          .select()
          .from(clientContacts)
          .where(
            and(eq(clientContacts.clientSourceId, sourceId), eq(clientContacts.isPrimary, true)),
          )
          .get();
        if (primary && isRecord(primary.rawJson) && primary.rawJson.portalRestricted === true) {
          const updatedPrimaryRaw = { ...primary.rawJson };
          delete updatedPrimaryRaw.portalRestricted;
          db.update(clientContacts)
            .set({ rawJson: updatedPrimaryRaw })
            .where(eq(clientContacts.id, primary.id))
            .run();
        }
      }
      syncSecondaryContacts(
        db,
        sourceId,
        body.contacts,
        portalHolderAuthorized,
        canLiftPortalRestriction,
      );
      // Their drafts follow the new details; sent documents keep what they were issued with.
      readdressClientDrafts(db, sourceId);
      // Turning reminders on or off for a client covers their unpaid invoices too (FreshBooks). A
      // client switched back to "Use the defaults" puts their unpaid invoices back on Settings → Reminders.
      if (clientReminders) applyClientRemindersToOpenInvoices(db, sourceId, clientReminders);
      else if (clientReminders === null && normalizeReminders(existing.lateRemindersJson))
        applyClientRemindersToOpenInvoices(db, sourceId, readRemindersSettings(db).reminders);

      return getResource(db, "clients", sourceId);
    }

    case "invoices": {
      const clientSourceId =
        str(body.clientSourceId ?? body.customerid ?? body.clientid) ??
        (existing.clientSourceId as string | null);
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        (existing.currencyCode as string | null) ??
        baseCurrency;
      const createDate =
        str(body.createDate ?? body.create_date) ?? (existing.createDate as string | null);
      const dueDate = str(body.dueDate ?? body.due_date) ?? (existing.dueDate as string | null);
      // Checked when either date is sent, so an older invoice's other edits still save.
      if ([body.createDate, body.create_date, body.dueDate, body.due_date].some(present))
        assertDueNotBeforeIssue(createDate, dueDate);
      const invoiceNumber =
        str(body.invoiceNumber ?? body.invoice_number) ?? (existing.invoiceNumber as string | null);
      // A changed number must be free, archived and deleted invoices included (#509).
      if (invoiceNumber && invoiceNumber !== existing.invoiceNumber)
        assertDocumentNumberFree(db, "invoices", invoiceNumber, sourceId);

      // Payments and applied credits stay in their own currency, so the invoice can only go back to it.
      const storedCurrency = String(existing.currencyCode);
      const invPayments = existing.payments as Array<{
        currencyCode: string | null;
        gateway?: unknown;
        fromCredit?: unknown;
      }>;
      const paidIn =
        currency.toUpperCase() === storedCurrency.toUpperCase()
          ? undefined
          : invPayments
              .map((p) => p.currencyCode || storedCurrency)
              .find((c) => c.toUpperCase() !== currency.toUpperCase());
      if (paidIn) {
        const hasOnline = invPayments.some((p) => onlinePaymentGateway(p));
        throw httpError(
          400,
          hasOnline
            ? `This invoice has payments in ${paidIn.toUpperCase()}, so its currency can't change. Online payments can't be deleted, so make a new invoice.`
            : `This invoice has payments in ${paidIn.toUpperCase()}, so its currency can't change. Delete the payments first, or make a new invoice.`,
        );
      }

      const hasLinesUpdate = Array.isArray(body.lines);
      const hasDiscountTotal = setsDiscountTotal(body, existing, currency);
      const hasDiscountUpdate =
        DISCOUNT_KEYS.some((k) => body[k] !== undefined) || hasDiscountTotal;
      // Lines or discount may be updated on their own: the other keeps its stored value.
      const linesInput = {
        ...body,
        ...(hasDiscountUpdate ||
        (hasLinesUpdate && (body.discountTotal !== undefined || body.discount_total !== undefined))
          ? {}
          : { discountValue: existing.discountValue, discountTotal: existing.discountTotal }),
        lines: hasLinesUpdate
          ? keepLateFeeMarks(body.lines as unknown[], existing.lines)
          : existing.lines,
      };

      // A move to a whole-unit currency (JPY) re-rounds the lines and totals too.
      const currencyChanged =
        currency.toUpperCase() !== String(existing.currencyCode ?? currency).toUpperCase();
      const math =
        hasLinesUpdate || hasDiscountUpdate || body.amount !== undefined || currencyChanged
          ? computeDocumentLinesAndTotals(
              linesInput,
              body.amount ?? existing.amount,
              compoundTaxes(db),
              hasLinesUpdate,
              currency,
            )
          : null;

      const totalAmount = math ? math.totalAmount : num(existing.amount);
      assertAmountFollowsLines(body, existing, totalAmount, "invoice");
      // A percentage deposit leaves the late fee out (see computeDocumentLinesAndTotals).
      const depositBase = (
        math ??
        computeDocumentLinesAndTotals(
          linesInput,
          existing.amount,
          compoundTaxes(db),
          false,
          currency,
        )
      ).depositBase;
      const discountRate = math ? math.discountRate : num(existing.discountValue);
      const discountAmount = math ? math.discountAmount : Math.abs(num(existing.discountTotal));

      const reqStatus = str(body.status ?? body.v3Status ?? body.displayStatus);
      // A deleted invoice reads "deleted" from formatInvoiceRow (#763); keep the stored status so
      // restoring a deleted draft (or viewed invoice) by update doesn't turn it into sent.
      const storedDisplayStatus =
        Number(existing.visibilityState ?? 0) === 1
          ? db
              .select({ displayStatus: invoices.displayStatus })
              .from(invoices)
              .where(eq(invoices.sourceId, sourceId))
              .get()?.displayStatus
          : (existing.displayStatus as string | null);
      // An import can leave it empty: then v3Status says whether it was a draft, as formatInvoiceRow reads it.
      let displayStatus = storedDisplayStatus || (existing.v3Status === "draft" ? "draft" : "sent");
      const visibilityState =
        requestedVis !== undefined
          ? requestedVis
          : ((existing.visibilityState as number | null) ?? 0);
      const staysDeleted = Number(existing.visibilityState ?? 0) === 1 && visibilityState === 1;
      if (staysDeleted && reqStatus) {
        const lower = reqStatus.toLowerCase();
        const target =
          lower === "draft" || lower === "1"
            ? "draft"
            : lower === "sent" || lower === "2"
              ? "sent"
              : lower === "viewed" || lower === "3"
                ? "viewed"
                : lower;
        if (target !== "deleted" && target !== displayStatus.toLowerCase()) {
          const refusedAction =
            target === "sent"
              ? "mark_sent"
              : target === "viewed"
                ? "mark_viewed"
                : target === "draft"
                  ? "mark_draft"
                  : "change_status";
          assertDocumentNotDeleted(db, "invoices", sourceId, refusedAction);
        }
      }
      if (reqStatus === "draft" || reqStatus === "1") displayStatus = "draft";
      else if (reqStatus === "sent" || reqStatus === "2") displayStatus = "sent";
      else if (reqStatus === "viewed" || reqStatus === "3") displayStatus = "viewed";

      const style = documentStyleFields(body);
      const hasStyle = Object.keys(style).length > 0;
      const presentation = presentationWithStyle(
        isRecord(existing.presentationJson)
          ? existing.presentationJson
          : isRecord(prevRaw.presentation)
            ? prevRaw.presentation
            : {},
        style,
      );

      const projectLinkUpdate =
        (body.projectSourceId ?? body.project_id ?? body.projectid) !== undefined;
      const nextProjectSourceId = projectLinkUpdate
        ? str(body.projectSourceId ?? body.project_id ?? body.projectid)
        : null;
      if (projectLinkUpdate) assertInvoiceProject(db, nextProjectSourceId, clientSourceId);
      // A payment schedule (checked against the new total) replaces a deposit; one already saved is kept
      // unless the request changes it, and must still add up when the invoice's amounts change.
      const givenSchedule = paymentScheduleFromBody(
        body,
        toMinor(depositBase, moneyScale(currency)),
        currency,
      );
      const keptSchedule = givenSchedule === undefined ? invoicePaymentSchedule(prevRaw) : null;
      if (keptSchedule && math && keptSchedule.mode === "amount") {
        const error = validatePaymentSchedule(
          keptSchedule,
          toMinor(depositBase, moneyScale(currency)),
          currency,
          // The schedule kept as stored: its amounts are checked only for adding up.
          false,
        );
        if (error) throw httpError(400, `${error} Update the payment schedule too.`);
      }
      const scheduleAfter = givenSchedule === undefined ? keptSchedule : givenSchedule;
      const deposit = scheduleAfter
        ? { percent: 0, amount: 0 }
        : (depositFromBody(body, depositBase, prevRaw, currency) ??
          depositKept(prevRaw, depositBase, currency));
      // FreshBooks: a deposit can't be requested once a payment is recorded (one already asked for stays).
      const prevDeposit = savedDeposit(prevRaw);
      if (
        deposit &&
        deposit.amount > 0 &&
        prevDeposit.percent <= 0 &&
        prevDeposit.amount <= 0 &&
        num(existing.paidAmount) > 0
      )
        throw httpError(
          400,
          "A deposit can't be requested once a payment has been recorded on this invoice.",
        );
      // This invoice's reminders and late fee ("Settings for this invoice"), when the request sets them.
      const nextReminders = remindersFromBody(body);
      const nextLateFee = lateFeeFromBody(body, writingStoredAmounts() ? false : currency);
      const nextRaw: Record<string, unknown> = {
        ...documentStyleForUpdate(prevRaw, style),
        ...depositRaw(deposit),
        ...(nextReminders !== undefined ? { late_reminders: nextReminders } : {}),
        ...(nextLateFee !== undefined ? { late_fee: nextLateFee } : {}),
        ...partialPaymentsRaw(body),
        ...onlinePaymentsRaw(body),
        ...(givenSchedule !== undefined
          ? { paymentSchedule: givenSchedule ?? undefined, payment_schedule: undefined }
          : {}),
        ...(projectLinkUpdate
          ? {
              projectSourceId: nextProjectSourceId,
              project_id: nextProjectSourceId
                ? Number(nextProjectSourceId) || nextProjectSourceId
                : null,
            }
          : {}),
        invoice_number: invoiceNumber,
        customerid: clientSourceId ? Number(clientSourceId) || clientSourceId : prevRaw.customerid,
        create_date: createDate,
        due_date: dueDate,
        currency_code: currency,
        discount_value: String(discountRate),
        discount_total: moneyObj(discountAmount > 0 ? -discountAmount : 0, currency),
        amount: moneyObj(totalAmount, currency),
        notes: body.notes !== undefined ? (str(body.notes) ?? "") : prevRaw.notes,
        terms: body.terms !== undefined ? (str(body.terms) ?? "") : prevRaw.terms,
        po_number:
          (body.poNumber ?? body.po_number) !== undefined
            ? str(body.poNumber ?? body.po_number)
            : prevRaw.po_number,
        description:
          body.description !== undefined ? (str(body.description) ?? "") : prevRaw.description,
        display_status: displayStatus,
        vis_state: visibilityState,
        updated: nowFb,
        ...(hasStyle ? { presentation } : {}),
        // When a draft is marked as sent (not emailed), so the invoice history can show it.
        ...(existing.displayStatus === "draft" && displayStatus !== "draft"
          ? { marked_sent_at: nowIso }
          : {}),
      };
      // Marked as sent (or viewed) by hand: no longer a draft that only a payment made look sent.
      if (reqStatus && displayStatus !== "draft") delete nextRaw[DRAFT_UNTIL_PAID];

      // A discount change re-spreads the discount over the lines, so each line's tax changes too, and
      // a new currency re-rounds them: rewrite the lines then as well, not only when new ones were sent.
      if ((hasLinesUpdate || hasDiscountUpdate || currencyChanged) && math) {
        const numId = Number(sourceId) || 0;
        const oldLines = Array.isArray(existing.lines)
          ? (existing.lines as Array<Record<string, unknown>>)
          : [];
        const sentLinks =
          !hasLinesUpdate ||
          (body.lines as unknown[]).some(
            (l) =>
              isRecord(l) &&
              (l.modernTimeEntries !== undefined ||
                l.modern_time_entries !== undefined ||
                l.modernTimeEntriesJson !== undefined),
          );
        if (!sentLinks) {
          // A client that doesn't know about time links (older editor, API): a line keeps the time it
          // listed when it is still at the same position with the same name.
          math.lines.forEach((l, i) => {
            const old = oldLines[i];
            if (!old || (old.name ?? null) !== (l.name ?? null)) return;
            const ids = lineTimeEntryIds(old.modernTimeEntriesJson);
            if (ids.length && l.modernTimeEntries.length === 0) l.modernTimeEntries = ids;
            const oldRaw = isRecord(old.rawJson) ? old.rawJson : {};
            if (!l.projectSourceId && oldRaw.project_id)
              l.projectSourceId = String(oldRaw.project_id);
          });
        }
        // Expense links the same way: a client that sends none keeps each line's expense when the
        // line is still at the same position with the same name.
        const sentExpenseLinks =
          hasLinesUpdate &&
          (body.lines as unknown[]).some(
            (l) =>
              isRecord(l) &&
              (l.expenseSourceId !== undefined ||
                l.expense_source_id !== undefined ||
                l.expenseid !== undefined),
          );
        if (!sentExpenseLinks) {
          math.lines.forEach((l, i) => {
            const old = oldLines[i];
            if (!old || (old.name ?? null) !== (l.name ?? null)) return;
            if (!l.expenseSourceId && old.expenseSourceId)
              l.expenseSourceId = String(old.expenseSourceId);
          });
        }
        const projectsBefore = projectsOnInvoice(db, sourceId);
        const rawLines = math.lines.map((l) => ({
          lineid: l.position,
          invoiceid: numId,
          taskno: l.position,
          type: Number(l.lineType) || 0,
          name: l.name ?? "",
          description: l.description ?? "",
          qty: String(l.qty),
          unit_cost: { amount: formatUnitCost(l.unitCost), code: currency },
          amount: moneyObj(l.lineSubtotal, currency),
          taxName1: l.taxName1,
          taxAmount1: String(l.taxRate1),
          taxName2: l.taxName2,
          taxAmount2: String(l.taxRate2),
          compounded_tax: l.compoundedTax,
          modern_time_entries: l.modernTimeEntries,
          ...(l.projectSourceId ? { project_id: l.projectSourceId } : {}),
          expenseid: l.expenseSourceId ? Number(l.expenseSourceId) || 0 : 0,
          // The catalog item the line sells (stock moves with it: src/server/repositories/inventory.ts).
          ...(l.itemSourceId ? { itemid: l.itemSourceId } : {}),
          ...(l.lateFee ? { late_fee: true } : {}),
          ...(l.flatRate ? { flat_rate: l.flatRate } : {}),
          updated: nowFb,
        }));
        nextRaw.lines = rawLines;

        db.delete(invoiceLines).where(eq(invoiceLines.invoiceSourceId, sourceId)).run();
        for (let i = 0; i < math.lines.length; i++) {
          const l = math.lines[i];
          db.insert(invoiceLines)
            .values({
              invoiceSourceId: sourceId,
              sourceId: String(l.position),
              position: l.position,
              lineType: l.lineType,
              name: l.name,
              description: l.description,
              quantity: String(l.qty),
              unitCostAmount: formatUnitCost(l.unitCost),
              unitCostCurrencyCode: currency,
              amount: fmt2(l.lineSubtotal, currency),
              currencyCode: currency,
              taxName1: l.taxName1,
              taxRate1: String(l.taxRate1),
              taxAmount1: fmt2(l.taxAmount1, currency),
              taxName2: l.taxName2,
              taxRate2: String(l.taxRate2),
              taxAmount2: fmt2(l.taxAmount2, currency),
              compoundedTax: l.compoundedTax,
              modernTimeEntriesJson: l.modernTimeEntries,
              expenseSourceId: l.expenseSourceId,
              itemSourceId: l.itemSourceId,
              taskSourceId: l.taskSourceId,
              updatedAt: nowFb,
              rawJson: rawLines[i],
            })
            .run();
        }

        // The time the lines list is what this invoice bills: time whose line was removed is unbilled
        // again, newly listed time is billed here (refused when it is billed elsewhere).
        const listed = new Set(math.lines.flatMap((l) => l.modernTimeEntries));
        const dropped = db
          .select({ id: timeEntries.sourceId })
          .from(timeEntries)
          .where(eq(timeEntries.invoiceSourceId, sourceId))
          .all()
          .map((r) => r.id)
          .filter((id) => !listed.has(id));
        const touched = new Set([...projectsBefore, ...releaseTimeEntries(db, dropped)]);
        linkTimeEntriesToInvoice(db, sourceId, Array.from(listed));
        for (const pid of projectsOnInvoice(db, sourceId)) touched.add(pid);
        for (const pid of touched) recomputeProjectTotals(db, pid);

        // Likewise the expenses: one whose line was removed is unbilled again, a newly added one is
        // billed here (refused when it is on another invoice).
        const listedExpenses = new Set(
          math.lines.map((l) => l.expenseSourceId).filter((id): id is string => Boolean(id)),
        );
        const linkedBefore = new Set(
          db
            .select({ id: expenses.sourceId })
            .from(expenses)
            .where(eq(expenses.invoiceSourceId, sourceId))
            .all()
            .map((r) => r.id),
        );
        releaseInvoicedExpenses(db, sourceId, (id) => !listedExpenses.has(id));
        for (const id of listedExpenses)
          if (!linkedBefore.has(id)) markExpenseInvoiced(db, id, sourceId);
      }

      // Un-deleting by setting visibilityState bills its estimate, time and expenses again, as
      // restore does.
      const restoringDeleted = Number(existing.visibilityState ?? 0) === 1 && visibilityState !== 1;
      if (restoringDeleted && existing.estimateSourceId)
        relinkConvertedEstimate(db, String(existing.estimateSourceId), sourceId);
      const relinked = restoringDeleted ? relinkRestoredInvoice(db, sourceId) : new Set<string>();
      db.update(invoices)
        .set({
          clientSourceId,
          invoiceNumber,
          createDate,
          dueDate,
          currencyCode: currency,
          description:
            body.description !== undefined
              ? str(body.description)
              : (existing.description as string | null),
          notes: body.notes !== undefined ? str(body.notes) : (existing.notes as string | null),
          terms: body.terms !== undefined ? str(body.terms) : (existing.terms as string | null),
          poNumber:
            (body.poNumber ?? body.po_number) !== undefined
              ? str(body.poNumber ?? body.po_number)
              : (existing.poNumber as string | null),
          discountValue: String(discountRate),
          discountTotal: fmt2(discountAmount > 0 ? -discountAmount : 0, currency),
          amount: fmt2(totalAmount, currency),
          ...depositColumns(deposit, currency),
          displayStatus,
          status: staysDeleted
            ? (existing.status as string | null)
            : (reqStatus ?? (existing.status as string | null)),
          ...(hasStyle ? { presentationJson: presentation } : {}),
          ...(nextReminders !== undefined ? { lateRemindersJson: nextReminders } : {}),
          ...(nextLateFee !== undefined ? { lateFeeJson: nextLateFee } : {}),
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(invoices.sourceId, sourceId))
        .run();
      for (const pid of relinked) recomputeProjectTotals(db, pid);
      // Moved to another client: the invoice is for them now (src/server/repositories/document-client.ts).
      if (clientSourceId !== (existing.clientSourceId ?? null))
        readdressForClient(db, "invoices", sourceId, clientSourceId);

      // As in FreshBooks, a late fee edited on an invoice becomes the client's late fee for their
      // future invoices.
      if (nextLateFee && clientSourceId) saveClientLateFee(db, clientSourceId, nextLateFee);

      // Recompute invoice paidAmount, outstanding, paymentStatus, v3Status without wiping partial payments!
      return recomputeInvoiceBalances(db, sourceId);
    }

    case "estimates": {
      const clientSourceId =
        str(body.clientSourceId ?? body.customerid ?? body.clientid) ??
        (existing.clientSourceId as string | null);
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        (existing.currencyCode as string | null) ??
        baseCurrency;
      const createDate =
        str(body.createDate ?? body.create_date) ?? (existing.createDate as string | null);
      const estimateNumber =
        str(body.estimateNumber ?? body.estimate_number) ??
        (existing.estimateNumber as string | null);
      // A changed number must be free, archived and deleted estimates included (#509).
      if (estimateNumber && estimateNumber !== existing.estimateNumber)
        assertDocumentNumberFree(db, "estimates", estimateNumber, sourceId);

      const hasLinesUpdate = Array.isArray(body.lines);
      const hasDiscountTotal = setsDiscountTotal(body, existing, currency);
      const hasDiscountUpdate =
        DISCOUNT_KEYS.some((k) => body[k] !== undefined) || hasDiscountTotal;
      // Lines or discount may be updated on their own: the other keeps its stored value.
      const linesInput = {
        ...body,
        ...(hasDiscountUpdate ||
        (hasLinesUpdate && (body.discountTotal !== undefined || body.discount_total !== undefined))
          ? {}
          : { discountValue: existing.discountValue, discountTotal: existing.discountTotal }),
        lines: hasLinesUpdate ? body.lines : existing.lines,
      };

      // A move to a whole-unit currency (JPY) re-rounds the lines and totals too.
      const currencyChanged =
        currency.toUpperCase() !== String(existing.currencyCode ?? currency).toUpperCase();
      const math =
        hasLinesUpdate || hasDiscountUpdate || body.amount !== undefined || currencyChanged
          ? computeDocumentLinesAndTotals(
              linesInput,
              body.amount ?? existing.amount,
              compoundTaxes(db),
              hasLinesUpdate,
              currency,
            )
          : null;

      const totalAmount = math ? math.totalAmount : num(existing.amount);
      assertAmountFollowsLines(body, existing, totalAmount, "estimate");
      const discountRate = math ? math.discountRate : num(existing.discountValue);
      const discountAmount = math ? math.discountAmount : Math.abs(num(existing.discountTotal));
      const currentStatus = (existing.uiStatus as string | null) ?? "draft";
      const requestedStatusRaw = str(body.uiStatus ?? body.ui_status ?? body.status);
      const visibilityState =
        requestedVis !== undefined
          ? requestedVis
          : ((existing.visibilityState as number | null) ?? 0);
      const staysDeleted = Number(existing.visibilityState ?? 0) === 1 && visibilityState === 1;
      const requestedStatus =
        staysDeleted && requestedStatusRaw?.toLowerCase() === "deleted"
          ? undefined
          : requestedStatusRaw;
      if (staysDeleted && requestedStatus) {
        const target = requestedStatus.toLowerCase();
        if (target !== currentStatus.toLowerCase()) {
          const refusedAction =
            target === "sent"
              ? "mark_sent"
              : target === "accepted"
                ? "accept"
                : target === "declined"
                  ? "decline"
                  : target === "invoiced"
                    ? "convert_to_invoice"
                    : target === "viewed"
                      ? "mark_viewed"
                      : target === "draft"
                        ? "mark_draft"
                        : "change_status";
          assertDocumentNotDeleted(db, "estimates", sourceId, refusedAction);
        }
      }
      const wasAccepted = Boolean(existing.accepted);
      const wasInvoiced = Boolean(existing.invoiced);
      // An accepted or converted estimate keeps its status (#509): FreshBooks has no unaccept, and a
      // converted one follows its invoice. Mark as Sent, Declined or Draft is refused rather than
      // leaving the app and the client portal out of step.
      if (
        (wasAccepted || wasInvoiced) &&
        requestedStatus &&
        requestedStatus.toLowerCase() !== currentStatus.toLowerCase() &&
        !(requestedStatus.toLowerCase() === "accepted" && !wasInvoiced)
      )
        throw httpError(409, estimateStatusLockedMessage(wasInvoiced));
      // A changed estimate is a new offer: an accepted one whose lines or total change goes back to
      // Sent, so the client accepts (and pays a deposit on) what they now see (#509).
      const offerChanged =
        math !== null &&
        (currencyChanged ||
          minorOf(totalAmount, currency) !== minorOf(existing.amount, currency) ||
          (hasLinesUpdate &&
            estimateLinesFingerprint(math.lines, currency) !==
              estimateLinesFingerprint(
                Array.isArray(existing.lines)
                  ? (existing.lines as Array<Record<string, unknown>>)
                  : [],
                currency,
              )));
      // A converted estimate is what its invoice billed (#509): its lines and total can't change
      // (an unchanged save, such as the editor sending the same lines back, is fine).
      if (wasInvoiced && offerChanged)
        throw httpError(
          409,
          "This estimate was converted to an invoice, so its lines and total can't be changed. Edit the invoice, or delete the invoice first.",
        );
      const reofferred = wasAccepted && !wasInvoiced && offerChanged;
      const uiStatus = reofferred ? "sent" : (requestedStatus ?? currentStatus);
      const displayStatus = uiStatus === "draft" ? "draft" : "sent";
      const validUntil = estimateValidUntilFromBody(body);
      const style = documentStyleFields(body);
      const hasStyle = Object.keys(style).length > 0;
      const presentation = presentationWithStyle(
        isRecord(existing.presentationJson)
          ? existing.presentationJson
          : isRecord(prevRaw.presentation)
            ? prevRaw.presentation
            : {},
        style,
      );

      const deposit =
        depositFromBody(body, totalAmount, prevRaw, currency) ??
        depositKept(prevRaw, totalAmount, currency);
      const nextRaw: Record<string, unknown> = {
        ...documentStyleForUpdate(prevRaw, style),
        ...depositRaw(deposit),
        estimate_number: estimateNumber,
        customerid: clientSourceId ? Number(clientSourceId) || clientSourceId : prevRaw.customerid,
        create_date: createDate,
        currency_code: currency,
        discount_value: String(discountRate),
        discount_total: moneyObj(discountAmount > 0 ? -discountAmount : 0, currency),
        amount: moneyObj(totalAmount, currency),
        ui_status: uiStatus,
        display_status: displayStatus,
        notes: body.notes !== undefined ? (str(body.notes) ?? "") : prevRaw.notes,
        terms: body.terms !== undefined ? (str(body.terms) ?? "") : prevRaw.terms,
        po_number:
          (body.poNumber ?? body.po_number) !== undefined
            ? str(body.poNumber ?? body.po_number)
            : prevRaw.po_number,
        description:
          body.description !== undefined ? (str(body.description) ?? "") : prevRaw.description,
        vis_state: visibilityState,
        updated: nowFb,
        ...(hasStyle ? { presentation } : {}),
      };
      if (validUntil !== undefined) {
        delete nextRaw.due_date;
        if (validUntil) nextRaw.dueDate = validUntil;
        else delete nextRaw.dueDate;
      }
      let auditLogs: unknown[] | undefined;
      if (reofferred) {
        nextRaw.accepted = false;
        nextRaw.status = 2;
        // The old acceptance is kept for the record, but no longer counts.
        if (nextRaw.signature || nextRaw.acceptedOnBehalfOfClient)
          nextRaw.previousAcceptance = {
            signature: nextRaw.signature ?? null,
            acceptedOnBehalfOfClient: nextRaw.acceptedOnBehalfOfClient ?? null,
            amount: existing.amount ?? null,
            replacedAt: nowIso,
          };
        delete nextRaw.signature;
        delete nextRaw.acceptedOnBehalfOfClient;
        const logs = Array.isArray(existing.auditLogsJson) ? [...existing.auditLogsJson] : [];
        logs.push({
          id: logs.length + 1,
          estimateid: Number(sourceId) || sourceId,
          event: "Edited after acceptance: returned to Sent",
          status: 2,
          display_status: "sent",
          accepted: false,
          created_at: nowFb,
          ...auditStamp(null, nowIso),
        });
        nextRaw.audit_logs = logs;
        auditLogs = logs;
      }
      const proposal = proposalFromBody(db, body);
      if (proposal) {
        nextRaw.rich_proposal = proposal.isProposal;
        nextRaw.proposalSections = proposal.sections;
        if (proposal.isProposal) nextRaw.documentType = "proposal";
        else if (nextRaw.documentType === "proposal") nextRaw.documentType = "estimate";
      }

      // A discount change re-allocates the discount over the lines, so their stored tax amounts change
      // too, and a new currency re-rounds them.
      if ((hasLinesUpdate || hasDiscountUpdate || currencyChanged) && math) {
        const numId = Number(sourceId) || 0;
        const rawLines = math.lines.map((l) => ({
          lineid: l.position,
          estimateid: numId,
          type: Number(l.lineType) || 0,
          name: l.name ?? "",
          description: l.description ?? "",
          qty: String(l.qty),
          unit_cost: { amount: formatUnitCost(l.unitCost), code: currency },
          amount: moneyObj(l.lineSubtotal, currency),
          taxName1: l.taxName1,
          taxAmount1: String(l.taxRate1),
          taxName2: l.taxName2,
          taxAmount2: String(l.taxRate2),
          compounded_tax: l.compoundedTax,
        }));
        nextRaw.lines = rawLines;

        db.delete(estimateLines).where(eq(estimateLines.estimateSourceId, sourceId)).run();
        for (let i = 0; i < math.lines.length; i++) {
          const l = math.lines[i];
          db.insert(estimateLines)
            .values({
              estimateSourceId: sourceId,
              sourceId: String(l.position),
              position: l.position,
              lineType: l.lineType,
              name: l.name,
              description: l.description,
              quantity: String(l.qty),
              unitCostAmount: formatUnitCost(l.unitCost),
              unitCostCurrencyCode: currency,
              amount: fmt2(l.lineSubtotal, currency),
              currencyCode: currency,
              taxName1: l.taxName1,
              taxRate1: String(l.taxRate1),
              taxAmount1: fmt2(l.taxAmount1, currency),
              taxName2: l.taxName2,
              taxRate2: String(l.taxRate2),
              taxAmount2: fmt2(l.taxAmount2, currency),
              compoundedTax: l.compoundedTax,
              itemSourceId: l.itemSourceId,
              taskSourceId: l.taskSourceId,
              rawJson: rawLines[i],
            })
            .run();
        }
      }

      db.update(estimates)
        .set({
          clientSourceId,
          estimateNumber,
          createDate,
          currencyCode: currency,
          status: staysDeleted ? (existing.status as string | null) : uiStatus,
          uiStatus,
          v3Status: uiStatus,
          displayStatus,
          description:
            body.description !== undefined
              ? str(body.description)
              : (existing.description as string | null),
          notes: body.notes !== undefined ? str(body.notes) : (existing.notes as string | null),
          terms: body.terms !== undefined ? str(body.terms) : (existing.terms as string | null),
          poNumber:
            (body.poNumber ?? body.po_number) !== undefined
              ? str(body.poNumber ?? body.po_number)
              : (existing.poNumber as string | null),
          discountValue: String(discountRate),
          discountTotal: fmt2(discountAmount > 0 ? -discountAmount : 0, currency),
          amount: fmt2(totalAmount, currency),
          ...(hasStyle ? { presentationJson: presentation } : {}),
          ...(proposal
            ? {
                isProposal: proposal.isProposal,
                proposalSectionsJson: proposal.isProposal ? proposal.sections : null,
              }
            : {}),
          ...(reofferred ? { accepted: false, auditLogsJson: auditLogs } : {}),
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(estimates.sourceId, sourceId))
        .run();

      // Moved to another client: the estimate is for them now (src/server/repositories/document-client.ts).
      if (clientSourceId !== (existing.clientSourceId ?? null))
        readdressForClient(db, "estimates", sourceId, clientSourceId);
      if (proposal)
        syncInlineImageLinks(
          db,
          "estimate",
          sourceId,
          proposal.isProposal ? proposal.sections : null,
        );
      return getResource(db, "estimates", sourceId);
    }

    case "payments": {
      // Stripe and PayPal payments: only the notes change (refund to give money back).
      assertOnlinePaymentEdit(db, sourceId, existing, body);
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        (existing.currencyCode as string) ??
        baseCurrency;
      // An amount sent back unchanged is kept, even a fraction in a whole-unit currency saved before
      // #459 (#508): only a new amount must be in whole units.
      const unchangedResidue =
        isWholeUnitResidue(moneyInput(body.amount), currency) &&
        settleAmountProblem(moneyInput(body.amount), currency, [existing.amount as string]) ===
          null;
      const amountVal =
        body.amount !== undefined
          ? fmt2(checkedPaymentAmount(body.amount, unchangedResidue ? null : currency), currency)
          : (existing.amount as string);
      const type = str(body.type) ?? (existing.type as string | null);
      const dateVal = str(body.date) ?? (existing.date as string | null);
      const note =
        (body.note ?? body.notes) !== undefined
          ? str(body.note ?? body.notes)
          : (existing.note as string | null);
      const invoiceSourceId =
        str(body.invoiceSourceId ?? body.invoiceid) ?? (existing.invoiceSourceId as string | null);
      const requestedClient = str(body.clientSourceId ?? body.clientid);
      const previousInvoiceSourceId = (existing.invoiceSourceId as string | null) ?? null;
      const previousClientSourceId = (existing.clientSourceId as string | null) ?? null;
      let clientSourceId = requestedClient ?? previousClientSourceId;
      const relinking =
        invoiceSourceId !== previousInvoiceSourceId ||
        (requestedClient !== null && requestedClient !== previousClientSourceId);
      if (relinking) {
        // Moving a receipt moves invoice and client together, checked like a new payment (#231).
        // The client follows the new invoice unless the request names one, which must match it.
        clientSourceId = resolvePaymentLinks(
          db,
          {
            invoiceSourceId,
            clientSourceId: requestedClient,
            creditNoteSourceId: (existing.creditNoteSourceId as string | null) ?? null,
            fromCredit: false,
            currency,
          },
          baseCurrency,
        ).clientSourceId;
        // A payment can't be moved onto a draft invoice (#1018).
        if (invoiceSourceId && invoiceSourceId !== previousInvoiceSourceId) {
          assertInvoiceTakesPayments(db, { invoiceSourceId });
        }
      } else if (invoiceSourceId) {
        const target = db
          .select()
          .from(invoices)
          .where(eq(invoices.sourceId, invoiceSourceId))
          .get();
        if (target) assertPaymentCurrency(target.currencyCode || baseCurrency, currency);
      }
      if (existing.creditNoteSourceId) {
        // A payment made from a credit note spends that credit: an edit gets the same checks as creating it.
        if (invoiceSourceId !== previousInvoiceSourceId)
          throw httpError(
            400,
            "A payment from a credit note can't be moved to another invoice. Delete it and apply the credit again.",
          );
        const cn = db
          .select()
          .from(creditNotes)
          .where(eq(creditNotes.sourceId, String(existing.creditNoteSourceId)))
          .get();
        if (cn) assertCreditDatedBy(cn, dateVal, "applied");
        const increase = toThousandths(amountVal) - toThousandths(existing.amount as string);
        if (cn && increase > 0) {
          const { remainingMinor } = creditUsage(db, cn);
          if (increase > remainingMinor)
            throw httpError(
              400,
              `The credit only has ${fmt2(fromMinor(remainingMinor, 3), currency)} remaining`,
            );
          const inv = invoiceSourceId
            ? db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get()
            : null;
          if (inv) {
            const outstanding = formatInvoiceRow(inv, [], undefined, baseCurrency).outstanding;
            if (increase > toThousandths(outstanding))
              throw httpError(
                400,
                `The invoice only has ${fmt2(outstanding, currency)} outstanding`,
              );
          }
        }
      }
      if (!existing.creditNoteSourceId && (body.amount !== undefined || relinking))
        assertPaymentTotalsWithinCap(db, {
          invoiceSourceId,
          clientSourceId,
          currency,
          amountMinor: parseMinor(amountVal, moneyScale(currency)),
          excludePaymentSourceId: sourceId,
        });
      const visibilityState =
        requestedVis !== undefined
          ? requestedVis
          : ((existing.visibilityState as number | null) ?? 0);
      if (Number(existing.visibilityState ?? 0) === 1 && visibilityState !== 1)
        assertPaymentRestorable(db, {
          sourceId,
          invoiceSourceId,
          clientSourceId,
          creditNoteSourceId: (existing.creditNoteSourceId as string | null) ?? null,
          fromCredit: Boolean(existing.fromCredit),
          currency,
          amount: amountVal,
          date: dateVal,
          baseCurrency,
        });

      const nextRaw = {
        ...prevRaw,
        ...(relinking
          ? {
              invoiceid: invoiceSourceId ? Number(invoiceSourceId) || invoiceSourceId : null,
              clientid: clientSourceId ? Number(clientSourceId) || clientSourceId : 0,
            }
          : {}),
        amount: moneyObj(amountVal, currency),
        type,
        date: dateVal,
        note: note ?? "",
        vis_state: visibilityState,
        updated: nowFb,
      };

      db.update(payments)
        .set({
          invoiceSourceId,
          clientSourceId,
          amount: amountVal,
          currencyCode: currency,
          type,
          date: dateVal,
          note,
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(payments.sourceId, sourceId))
        .run();

      if (existing.creditNoteSourceId) {
        recomputeCreditNoteBalance(db, String(existing.creditNoteSourceId));
      }
      // Moved to another invoice: the one it came from is owed again.
      if (previousInvoiceSourceId && previousInvoiceSourceId !== invoiceSourceId) {
        recomputeInvoiceBalances(db, previousInvoiceSourceId);
      }
      if (invoiceSourceId) {
        recomputeInvoiceBalances(db, invoiceSourceId);
      } else if (clientSourceId) {
        recomputeClientBalances(db, clientSourceId);
      }
      if (previousClientSourceId && previousClientSourceId !== clientSourceId)
        recomputeClientBalances(db, previousClientSourceId);
      return getResource(db, "payments", sourceId);
    }

    case "expenses": {
      const has = (...keys: string[]) => keys.some((k) => body[k] !== undefined);
      const vendor =
        body.vendor !== undefined ? str(body.vendor) : (existing.vendor as string | null);
      const notes =
        (body.notes ?? body.description) !== undefined
          ? str(body.notes ?? body.description)
          : (existing.notes as string | null);
      const categorySourceId =
        (body.categorySourceId ?? body.categoryid) !== undefined
          ? str(body.categorySourceId ?? body.categoryid)
          : (existing.categorySourceId as string | null);
      if (categorySourceId !== existing.categorySourceId)
        requireExpenseCategory(db, categorySourceId);
      // `has`, not `??`: null removes the client or project (#276).
      const clientSourceId = has("clientSourceId", "clientid")
        ? str(body.clientSourceId ?? body.clientid)
        : (existing.clientSourceId as string | null);
      const projectSourceId = has("projectSourceId", "projectid")
        ? str(body.projectSourceId ?? body.projectid)
        : (existing.projectSourceId as string | null);
      // Only when the client or project changes: an expense an earlier project move left with its
      // client (another currency) can still be edited.
      if (
        clientSourceId !== (existing.clientSourceId ?? null) ||
        projectSourceId !== (existing.projectSourceId ?? null)
      )
        assertExpenseProjectClient(db, projectSourceId, clientSourceId);
      const invoiceSourceId = has("invoiceSourceId", "invoiceid")
        ? str(body.invoiceSourceId ?? body.invoiceid)
        : (existing.invoiceSourceId as string | null);
      const currency =
        str(body.currencyCode ?? body.currency_code) ??
        (existing.currencyCode as string) ??
        baseCurrency;
      // Minor units at the currency's scale: fils for KWD (#481), else cents.
      const expenseScale = moneyScale(currency);
      const toMinor = (v: number) => toMinorAt(v, expenseScale);
      const fromMinor = (m: number) => fromMinorAt(m, expenseScale);
      const dateVal = str(body.date) ?? (existing.date as string | null);
      const billable =
        body.billable !== undefined ? Boolean(body.billable) : Boolean(existing.billable);
      const markupPercent = has("markupPercent", "markup_percent")
        ? checkedMarkup(body.markupPercent ?? body.markup_percent ?? 0)
        : ((existing.markupPercent as string | null) ?? "0");
      const isDuplicate =
        (body.isDuplicate ?? body.isduplicate) !== undefined
          ? Boolean(body.isDuplicate ?? body.isduplicate)
          : Boolean(existing.isDuplicate);
      const isPersonal =
        (body.isPersonal ?? body.is_personal) !== undefined
          ? Boolean(body.isPersonal ?? body.is_personal)
          : Boolean(existing.isPersonal);
      const visibilityState =
        requestedVis !== undefined
          ? requestedVis
          : ((existing.visibilityState as number | null) ?? 0);
      if (Number(existing.visibilityState ?? 0) === 1 && visibilityState !== 1) {
        const problem = expensePaidAsBillProblem(db, existing);
        if (problem) throw httpError(409, problem);
      }
      // FreshBooks expense status: 0 not billable, 1 billable and unbilled, 2+ already invoiced (kept).
      const oldStatus = Number(existing.status ?? 0);
      const status = billable ? (oldStatus >= 2 ? oldStatus : 1) : 0;

      // Amount and taxes. Without tax fields the amount sent is the new total and the stored taxes
      // are worked out again from their rates on it (a fixed tax amount stays).
      // With tax fields the taxes are rewritten, exactly like create: the amount is the total when
      // taxInclusive (the default), else the pre-tax subtotal.
      const oldTaxes = (Array.isArray(existing.taxes) ? existing.taxes : []) as Array<
        typeof expenseTaxes.$inferSelect
      >;
      const oldSlot = (slot: number) => oldTaxes.find((t) => t.slot === slot);
      const oldTaxMinor = oldTaxes.reduce((s, t) => s + toMinor(num(t.taxAmount)), 0);
      const oldTotal = num(existing.amount);
      const taxTouched = has(
        "taxName1",
        "taxPercent1",
        "taxRate1",
        "taxAmount1",
        "taxName2",
        "taxPercent2",
        "taxRate2",
        "taxAmount2",
      );
      let amountVal: string;
      let subtotal: number;
      let newTaxes: ExpenseTaxSlot[] | null = null;
      let compounded: boolean | undefined;
      if (taxTouched) {
        const taxInclusive =
          body.taxInclusive !== undefined
            ? body.taxInclusive !== false
            : expenseAmountsIncludeTax(db);
        const entered =
          body.amount !== undefined
            ? checkedAmount(body.amount, "Amount", { allowZero: true }, currency)
            : taxInclusive
              ? oldTotal
              : fromMinor(toMinor(oldTotal) - oldTaxMinor);
        const slot = (n: 1 | 2) => {
          const old = oldSlot(n);
          const nameKey = `taxName${n}`;
          const pctKeys = [`taxPercent${n}`, `taxRate${n}`];
          const amtKey = `taxAmount${n}`;
          const pctSent = pctKeys.some((k) => body[k] !== undefined);
          return {
            name: body[nameKey] !== undefined ? str(body[nameKey]) : (old?.taxName ?? null),
            percent: pctSent
              ? str(body[pctKeys[0]] ?? body[pctKeys[1]])
              : (old?.taxPercent ?? null),
            // A changed percent or amount recomputes the tax unless an amount is sent with it.
            amount:
              body[amtKey] !== undefined
                ? body[amtKey]
                : pctSent || body.amount !== undefined
                  ? null
                  : (old?.taxAmount ?? null),
          };
        };
        const amounts = expenseAmounts(
          entered,
          taxInclusive,
          [slot(1), slot(2)],
          compoundTaxes(db),
          currency,
        );
        amountVal = fmt2(amounts.total, currency);
        subtotal = amounts.subtotal;
        newTaxes = amounts.taxes;
        compounded = amounts.compounded;
      } else if (
        body.amount !== undefined &&
        oldTaxes.length > 0 &&
        toMinor(checkedAmount(body.amount, "Amount", { allowZero: true }, currency)) !==
          toMinor(oldTotal)
      ) {
        // Only the total changed: back the stored taxes out of the new total, as the drawer does
        // (src/shared/expense-tax.ts), so 217.00 at 8.5% stores 200.00 + 17.00, not the old tax.
        // A tax without a rate is a fixed amount and stays.
        const isCompound = compoundTaxes(db);
        const ordered = [...oldTaxes].sort((a, b) => a.slot - b.slot).slice(0, 2);
        const split = splitExpenseTotal(
          fmt2(checkedAmount(body.amount, "Amount", { allowZero: true }, currency), currency),
          ordered.map((t) => ({ name: t.taxName, percent: t.taxPercent, amount: t.taxAmount })),
          isCompound,
          currency,
        );
        if (num(split.subtotal) < 0)
          throw httpError(400, "The amount can't be less than the expense's tax");
        amountVal = split.total;
        subtotal = num(split.subtotal);
        newTaxes = split.taxes.map((t) => ({
          name: t.name ?? null,
          percent: t.percent ?? null,
          amount: num(t.amount),
        }));
        compounded = lineCompounding(
          { taxName1: ordered[0]?.taxName, taxName2: ordered[1]?.taxName },
          isCompound,
        ).compounded;
      } else {
        amountVal =
          body.amount !== undefined
            ? fmt2(checkedAmount(body.amount, "Amount", { allowZero: true }, currency), currency)
            : (existing.amount as string);
        subtotal = fromMinor(toMinor(num(amountVal)) - oldTaxMinor);
        if (subtotal < 0) throw httpError(400, "The amount can't be less than the expense's tax");
      }

      // An expense on an invoice keeps what it was billed at: the same rule one at a time as in
      // bulk (src/server/ops/domain-expenses.ts bulkUpdate). Remove it from the invoice first.
      if (existing.invoiceSourceId || oldStatus >= 2) {
        const taxKey = (list: Array<{ name: string | null; amount: number }>) =>
          list
            .filter((t) => t.name || t.amount > 0)
            .map((t) => `${t.name ?? ""}:${toMinor(t.amount)}`)
            .join("|");
        const changed: string[] = [];
        if ((clientSourceId ?? null) !== ((existing.clientSourceId as string | null) ?? null))
          changed.push("client");
        if (toMinor(num(amountVal)) !== toMinor(oldTotal)) changed.push("amount");
        if (currency !== ((existing.currencyCode as string | null) ?? currency))
          changed.push("currency");
        if (
          newTaxes &&
          taxKey(newTaxes) !==
            taxKey(
              [...oldTaxes]
                .sort((a, b) => a.slot - b.slot)
                .map((t) => ({ name: t.taxName, amount: num(t.taxAmount) })),
            )
        )
          changed.push("taxes");
        if (!billable) changed.push("billable status");
        if (num(markupPercent) !== num(existing.markupPercent ?? 0)) changed.push("markup");
        if (changed.length > 0)
          throw httpError(
            409,
            `${vendor || "This expense"} is on an invoice, so its ${changed.join(", ")} can't change. Remove it from the invoice first.`,
          );
      }

      const nextRaw: Record<string, unknown> = {
        ...prevRaw,
        vendor,
        notes: notes ?? "",
        categoryid: categorySourceId
          ? Number(categorySourceId) || categorySourceId
          : prevRaw.categoryid,
        clientid: clientSourceId ? Number(clientSourceId) || 0 : 0,
        projectid: projectSourceId ? Number(projectSourceId) || 0 : 0,
        amount: moneyObj(amountVal, currency),
        subtotalAmount: fmt2(subtotal, currency),
        date: dateVal,
        billable,
        status,
        markup_percent: markupPercent,
        isduplicate: isDuplicate,
        is_personal: isPersonal,
        vis_state: visibilityState,
        updated: nowFb,
      };
      if (newTaxes) {
        newTaxes.forEach((t, i) => {
          nextRaw[`taxName${i + 1}`] = t.name;
          nextRaw[`taxPercent${i + 1}`] = t.percent;
          nextRaw[`taxAmount${i + 1}`] = t.amount > 0 ? moneyObj(t.amount, currency) : null;
        });
        nextRaw.compounded_tax = compounded;
      }

      db.update(expenses)
        .set({
          vendor,
          notes,
          categorySourceId,
          clientSourceId,
          projectSourceId,
          invoiceSourceId,
          amount: amountVal,
          currencyCode: currency,
          date: dateVal,
          billable,
          status,
          markupPercent,
          isDuplicate,
          isPersonal,
          visibilityState,
          ...(compounded !== undefined ? { compoundedTax: compounded } : {}),
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(expenses.sourceId, sourceId))
        .run();

      if (newTaxes) writeExpenseTaxes(db, sourceId, currency, newTaxes);
      else if (currency !== existing.currencyCode) {
        db.update(expenseTaxes)
          .set({ currencyCode: currency })
          .where(eq(expenseTaxes.expenseSourceId, sourceId))
          .run();
      }

      // receiptFileSourceId: a file ID attaches it as the receipt (replacing the old one); null detaches it.
      if (body.receiptFileSourceId !== undefined)
        setExpenseReceipt(db, sourceId, str(body.receiptFileSourceId));

      return getResource(db, "expenses", sourceId);
    }

    case "expenseCategories": {
      // Rename, hide (visibilityState 2) or show again (0). Deleting goes through DELETE.
      const visibilityState =
        requestedVis !== undefined
          ? requestedVis
          : ((existing.visibilityState as number | null) ?? 0);
      if (![0, 2].includes(visibilityState))
        throw httpError(400, "visibilityState must be 0 (shown) or 2 (hidden)");
      const parentProvided = body.parentSourceId !== undefined || body.parentid !== undefined;
      const parentSourceId = parentProvided
        ? str(body.parentSourceId ?? body.parentid)
        : ((existing.parentSourceId as string | null) ?? null);
      if (parentSourceId && parentSourceId === sourceId)
        throw httpError(400, "A category cannot be its own parent");
      const isCogs =
        (body.isCogs ?? body.is_cogs) !== undefined
          ? Boolean(body.isCogs ?? body.is_cogs)
          : Boolean(existing.isCogs);
      const nameProvided = (body.category ?? body.name ?? body.title) !== undefined;
      const scopeChanged =
        parentSourceId !== ((existing.parentSourceId as string | null) ?? null) ||
        isCogs !== Boolean(existing.isCogs);
      const category =
        nameProvided || scopeChanged
          ? checkedCategoryName(
              db,
              nameProvided ? (body.category ?? body.name ?? body.title) : existing.category,
              sourceId,
              { parentSourceId, isCogs, checkUncategorized: nameProvided },
            )
          : (existing.category as string | null);
      const accountSourceId = mappedAccountFromBody(db, body, "expense");
      db.update(expenseCategories)
        .set({
          category,
          visibilityState,
          isCogs,
          ...(parentProvided ? { parentSourceId } : {}),
          ...(accountSourceId !== undefined ? { accountSourceId } : {}),
          updatedAt: nowFb,
          rawJson: {
            ...prevRaw,
            category,
            ...(parentProvided
              ? { parentid: parentSourceId ? Number(parentSourceId) || parentSourceId : null }
              : {}),
            is_cogs: isCogs,
            vis_state: visibilityState,
            updated_at: nowFb,
          },
        })
        .where(eq(expenseCategories.sourceId, sourceId))
        .run();
      return getResource(db, "expenseCategories", sourceId);
    }

    case "items": {
      const name =
        (body.name ?? body.title) !== undefined
          ? str(body.name ?? body.title)
          : (existing.name as string | null);
      if (!name) throw httpError(400, "Item name is required");
      const description =
        body.description !== undefined
          ? str(body.description)
          : (existing.description as string | null);
      const sku = body.sku !== undefined ? str(body.sku) : (existing.sku as string | null);
      // "0" / "" = no tax, like on create.
      const tax1In = body.tax1SourceId ?? body.tax1 ?? body.taxSourceId;
      const tax2In = body.tax2SourceId ?? body.tax2;
      const tax1 =
        tax1In !== undefined
          ? (str(tax1In) ?? "0")
          : ((existing.tax1SourceId as string | null) ?? "0");
      const tax2 =
        tax2In !== undefined
          ? (str(tax2In) ?? "0")
          : ((existing.tax2SourceId as string | null) ?? "0");
      if (tax1 !== "0" && tax2 !== "0" && tax1 === tax2)
        throw httpError(400, "Second default tax must be different from the first");
      const quantity =
        (body.quantity ?? body.qty) !== undefined
          ? str(body.quantity ?? body.qty)
          : (existing.quantity as string | null);
      const currency =
        str(body.unitCostCurrencyCode ?? body.currencyCode) ??
        (existing.unitCostCurrencyCode as string | null) ??
        baseCurrency;
      const unitCostAmount =
        (body.unitCostAmount ?? body.unit_cost ?? body.unitCost ?? body.amount ?? body.rate) !==
        undefined
          ? itemRate(
              body.unitCostAmount ?? body.unit_cost ?? body.unitCost ?? body.amount ?? body.rate,
              currency,
            )
          : (existing.unitCostAmount as string | null);
      const visibilityState =
        requestedVis !== undefined ? requestedVis : (existing.visibilityState as number | null);

      const stockIn = itemStockFromBody(body);
      const inventory =
        stockIn !== undefined ? stockIn : ((existing.inventory as string | null) ?? null);
      const threshold = itemThresholdFromBody(body);
      const nextRaw = {
        ...prevRaw,
        name,
        description,
        sku,
        inventory,
        ...(threshold !== undefined ? { low_stock_threshold: threshold } : {}),
        qty: quantity,
        unit_cost: moneyObj(unitCostAmount ?? 0, currency),
        tax1: Number(tax1) || (tax1 === "0" ? 0 : tax1),
        tax2: Number(tax2) || (tax2 === "0" ? 0 : tax2),
        vis_state: visibilityState ?? 0,
        updated: nowFb,
      };

      db.update(items)
        .set({
          name,
          description,
          sku,
          tax1SourceId: tax1,
          tax2SourceId: tax2,
          inventory,
          quantity,
          unitCostAmount,
          unitCostCurrencyCode: currency,
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(items.sourceId, sourceId))
        .run();
      return getResource(db, "items", sourceId);
    }

    case "taxes": {
      const name =
        (body.name ?? body.title) !== undefined
          ? str(body.name ?? body.title)
          : (existing.name as string | null);
      const prevVis = Number(existing.visibilityState ?? 0);
      const visibilityState = requestedVis !== undefined ? requestedVis : prevVis;
      const restoring = prevVis !== 0 && visibilityState === 0;
      // Only a new name (or restoring an archived tax) is checked: an install that already has two
      // taxes of one name can still edit their rates (and rename one of them to tell them apart).
      if (
        (visibilityState === 0 &&
          (name ?? "").trim().toLowerCase() !==
            String(existing.name ?? "")
              .trim()
              .toLowerCase()) ||
        restoring
      )
        assertUniqueTaxName(db, name, sourceId);
      const amount =
        (body.amount ?? body.rate) !== undefined
          ? str(body.amount ?? body.rate)
          : (existing.amount as string | null);
      const number =
        (body.number ?? body.taxNumber) !== undefined
          ? str(body.number ?? body.taxNumber)
          : (existing.number as string | null);
      const compound =
        body.compound !== undefined ? Boolean(body.compound) : Boolean(existing.compound);
      const nextRaw = {
        ...prevRaw,
        name,
        amount,
        number,
        compound,
        vis_state: visibilityState,
        updated: nowFb,
      };
      const accountSourceId = mappedAccountFromBody(db, body, "liability");
      const recoverable = recoverableFromBody(body);
      db.update(taxes)
        .set({
          name,
          amount,
          number,
          compound,
          visibilityState,
          ...(accountSourceId !== undefined ? { accountSourceId } : {}),
          ...(recoverable !== undefined ? { recoverable } : {}),
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(taxes.sourceId, sourceId))
        .run();
      return getResource(db, "taxes", sourceId);
    }

    case "projects": {
      const title =
        (body.title ?? body.name) !== undefined
          ? str(body.title ?? body.name)
          : (existing.title as string | null);
      if (!title) throw httpError(400, "Project name is required");
      const description =
        body.description !== undefined
          ? str(body.description)
          : (existing.description as string | null);
      // null (or "") makes it an internal project, so check for the key, not a value (#660).
      const clientSourceId =
        body.clientSourceId !== undefined || body.client_id !== undefined
          ? str(body.clientSourceId !== undefined ? body.clientSourceId : body.client_id)
          : (existing.clientSourceId as string | null);
      const projectType =
        (body.projectType ?? body.project_type) !== undefined
          ? (normalizeProjectType(str(body.projectType ?? body.project_type)) ??
            (existing.projectType as string | null))
          : (existing.projectType as string | null);
      const billingMethod =
        (body.billingMethod ?? body.billing_method) !== undefined
          ? normalizeBillingMethod(str(body.billingMethod ?? body.billing_method))
          : (existing.billingMethod as string | null);
      const budgetSent =
        body.budget !== undefined ||
        body.budgetHours !== undefined ||
        body.budget_hours !== undefined;
      const budget = budgetSent
        ? projectBudgetSeconds(body)
        : existing.budget != null && existing.budget !== ""
          ? Number(existing.budget)
          : null;
      const fixedPriceIn =
        body.fixedPriceAmount ?? body.fixed_price ?? body.fixedPrice ?? body.flatRate;
      const currency = projectCurrency(db, clientSourceId);
      const fixedPriceAmount =
        fixedPriceIn !== undefined
          ? checkedFmt2(fixedPriceIn, currency)
          : (existing.fixedPriceAmount as string | null);
      const rateAmount =
        (body.rateAmount ?? body.rate) !== undefined
          ? checkedFmt2(body.rateAmount ?? body.rate, currency)
          : (existing.rateAmount as string | null);
      const dueDate =
        (body.dueDate ?? body.due_date) !== undefined
          ? str(body.dueDate ?? body.due_date)
          : (existing.dueDate as string | null);
      const projectManagerId =
        (body.projectManagerId ?? body.project_manager_id) !== undefined
          ? str(body.projectManagerId ?? body.project_manager_id)
          : (existing.projectManagerId as string | null);
      const complete =
        body.complete !== undefined ? Boolean(body.complete) : Boolean(existing.complete);
      const visIn = requestedVis;
      // Archive = visibilityState 2 (or active: false); restore = visibilityState 0 (or active: true).
      const active =
        body.active !== undefined
          ? Boolean(body.active)
          : visIn !== undefined
            ? visIn === 0
            : Boolean(existing.active ?? true);

      const nextRaw = {
        ...prevRaw,
        ...checkedProjectSettings(db, body),
        vis_state:
          visIn !== undefined ? visIn : body.active === true ? 0 : (prevRaw.vis_state ?? 0),
        title,
        description,
        client_id: clientSourceId ? Number(clientSourceId) || clientSourceId : null,
        project_type: projectType,
        billing_method: billingMethod,
        fixed_price: fixedPriceAmount,
        rate: rateAmount,
        budget,
        due_date: dueDate,
        complete,
        active,
        updated_at: nowIso.slice(0, 19),
        // A new flat price, when it was billed in full in the project's currency: not billed in full
        // until billing in that currency reaches it (recomputeProjectTotals sets the mark again).
        // Billed in full in another currency, it stays billed in full (#660).
        ...(toThousandths(fixedPriceAmount ?? 0) !==
          toThousandths((existing.fixedPriceAmount as string | null) ?? 0) &&
        isBilledInFullMark(prevRaw.billed_in_full) &&
        prevRaw.billed_in_full.currency.toUpperCase() === currency.toUpperCase()
          ? { billed_in_full: null }
          : {}),
      };

      // A new client (FreshBooks: "Both billed and unbilled time entries will be reassigned to the
      // new client", while invoices already sent stay with the original client, #343).
      const prevClient = (existing.clientSourceId as string | null) ?? null;
      const clientChanged = clientSourceId !== prevClient;
      const retainerSent = body.retainerId !== undefined || body.retainer_id !== undefined;
      const prevRetainer = (existing.retainerId as string | null) ?? null;
      // "Apply time to retainer" stays only on the new client's own retainer.
      const keptRetainer =
        clientChanged && !retainerSent && prevRetainer
          ? db
              .select({ clientSourceId: retainers.clientSourceId })
              .from(retainers)
              .where(eq(retainers.sourceId, prevRetainer))
              .get()?.clientSourceId === clientSourceId && clientSourceId
            ? prevRetainer
            : null
          : undefined;
      // Client Access is for the client it was turned on for: a new client would see the old
      // client's posts and files. It turns off unless the same request turns it on (the Edit
      // Project form clears the toggle when the client is changed).
      const clientAccessSet =
        body.clientAccess !== undefined
          ? Boolean(body.clientAccess) && Boolean(clientSourceId)
          : clientChanged
            ? false
            : undefined;
      // Flat Rate -> Hourly: time logged before the switch stays non-billable; only new time bills
      // by the hour (FreshBooks: "all previously logged time entries will stay as non-billable").
      const flatToHourly =
        isFlatRateProject({ projectType: existing.projectType as string | null }) &&
        !isFlatRateProject({ projectType });

      db.update(projects)
        .set({
          title,
          description,
          clientSourceId,
          projectType,
          billingMethod,
          fixedPriceAmount,
          flatRate: fixedPriceAmount,
          rateAmount,
          budget: budget !== null ? String(budget) : null,
          dueDate,
          complete,
          active,
          projectManagerId,
          ...(clientAccessSet !== undefined ? { clientAccess: clientAccessSet } : {}),
          // null turns "Apply time to retainer" off, so check for the key rather than a value.
          ...(retainerSent
            ? {
                retainerId: projectRetainerId(
                  db,
                  body.retainerId ?? body.retainer_id,
                  clientSourceId,
                ),
              }
            : keptRetainer !== undefined
              ? { retainerId: keptRetainer }
              : {}),
          updatedAt: nowIso.slice(0, 19),
          rawJson: nextRaw,
        })
        .where(eq(projects.sourceId, sourceId))
        .run();
      if (flatToHourly) keepFlatTimeNonBillable(db, sourceId);
      const kept = clientChanged
        ? moveProjectToClient(db, sourceId, prevClient, clientSourceId)
        : { expenses: [], time: [], recurringExpenses: [] };
      // A flat price change or type change moves the billed status.
      recomputeProjectTotals(db, sourceId);
      const saved = getResource(db, "projects", sourceId);
      // What stayed with the old client (unbilled expenses in another currency than the new
      // client's; unbilled expenses and time when the project became internal) and what happened to
      // its recurring expenses: the response says so, for the Edit Project form to tell the user
      // (#660).
      return (kept.expenses.length > 0 ||
        kept.time.length > 0 ||
        kept.recurringExpenses.length > 0) &&
        saved
        ? {
            ...saved,
            expensesKeptWithPreviousClient: kept.expenses,
            timeKeptWithPreviousClient: kept.time,
            recurringExpensesOnMove: kept.recurringExpenses,
          }
        : saved;
    }

    case "services": {
      const name =
        (body.name ?? body.title) !== undefined
          ? str(body.name ?? body.title)
          : (existing.name as string | null);
      const billable =
        body.billable !== undefined ? Boolean(body.billable) : Boolean(existing.billable);
      const visibilityState =
        requestedVis !== undefined ? requestedVis : (existing.visibilityState as number | null);
      const nextRaw: Record<string, unknown> = {
        ...prevRaw,
        name,
        billable,
        vis_state: visibilityState ?? 0,
      };
      if (body.description !== undefined) nextRaw.description = str(body.description) ?? "";
      const tax1In = body.tax1 ?? body.tax1SourceId ?? body.taxSourceId ?? body.tax_id;
      const tax2In = body.tax2 ?? body.tax2SourceId ?? body.tax_2_source_id;
      if (tax1In !== undefined) {
        const v = str(tax1In);
        nextRaw.tax1 = v && v !== "0" ? v : null;
      }
      if (tax2In !== undefined) {
        const v = str(tax2In);
        nextRaw.tax2 = v && v !== "0" ? v : null;
      }
      const nextTax1 = str(nextRaw.tax1);
      const nextTax2 = str(nextRaw.tax2);
      if (nextTax1 && nextTax2 && nextTax1 === nextTax2)
        throw httpError(400, "Second default tax must be different from the first");
      db.update(services)
        .set({ name, billable, visibilityState, rawJson: nextRaw })
        .where(eq(services.sourceId, sourceId))
        .run();
      if (body.rate !== undefined || body.amount !== undefined) {
        const currency = str(body.currencyCode ?? body.currency_code) ?? baseCurrency;
        const rateVal = checkedFmt2(body.rate ?? body.amount, currency);
        db.delete(serviceRates).where(eq(serviceRates.serviceSourceId, sourceId)).run();
        db.insert(serviceRates)
          .values({
            serviceSourceId: sourceId,
            amount: rateVal,
            currencyCode: currency,
            rawJson: {
              service_rate: {
                rate: rateVal,
                service_id: Number(sourceId) || sourceId,
                business_id: loadReportBusinessInfo(db).businessSourceId,
              },
            },
          })
          .run();
      }
      return getResource(db, "services", sourceId);
    }

    case "tasks": {
      const name =
        (body.name ?? body.tname ?? body.title) !== undefined
          ? str(body.name ?? body.tname ?? body.title)
          : (existing.name as string | null);
      const description =
        (body.description ?? body.tdesc) !== undefined
          ? str(body.description ?? body.tdesc)
          : (existing.description as string | null);
      const billable =
        body.billable !== undefined ? Boolean(body.billable) : Boolean(existing.billable);
      const prevRate = isRecord(prevRaw.rate) ? prevRaw.rate : {};
      const taskCurrency = str(body.currencyCode) ?? str(prevRate.code) ?? baseCurrency;
      const rateAmount =
        (body.rateAmount ?? body.rate ?? body.amount) !== undefined
          ? checkedFmt2(body.rateAmount ?? body.rate ?? body.amount, taskCurrency)
          : (existing.rateAmount as string | null);
      const visibilityState =
        requestedVis !== undefined ? requestedVis : (existing.visibilityState as number | null);
      const nextRaw = {
        ...prevRaw,
        name,
        tname: name,
        description,
        tdesc: description,
        billable,
        rate: moneyObj(rateAmount ?? 0, taskCurrency),
        vis_state: visibilityState ?? 0,
        updated: nowFb,
      };
      db.update(tasks)
        .set({ name, description, billable, rateAmount, visibilityState, rawJson: nextRaw })
        .where(eq(tasks.sourceId, sourceId))
        .run();
      return getResource(db, "tasks", sourceId);
    }

    case "timeEntries": {
      body = withStartEndTimes(
        body,
        String(existing.localStartedAt || existing.startedAt || "").slice(0, 10),
      );
      const duration =
        body.duration !== undefined
          ? savedDuration(num(body.duration), existing.duration as number | null)
          : (existing.duration as number | null);
      if (body.duration !== undefined && (!Number.isFinite(duration) || (duration ?? 0) < 0))
        throw httpError(400, "Duration can't be negative");
      const note =
        (body.note ?? body.notes ?? body.description) !== undefined
          ? str(body.note ?? body.notes ?? body.description)
          : (existing.note as string | null);
      const billable =
        body.billable !== undefined ? Boolean(body.billable) : Boolean(existing.billable);
      const billed = body.billed !== undefined ? Boolean(body.billed) : Boolean(existing.billed);
      const isLogged =
        (body.isLogged ?? body.is_logged) !== undefined
          ? Boolean(body.isLogged ?? body.is_logged)
          : Boolean(existing.isLogged);
      const activeTimer =
        (body.activeTimer ?? body.active_timer) !== undefined
          ? Boolean(body.activeTimer ?? body.active_timer)
          : Boolean(existing.activeTimer);
      const projectSent = sentId(body, "projectSourceId", "project_id");
      const projectSourceId =
        projectSent !== undefined ? projectSent : (existing.projectSourceId as string | null);
      // Moving the entry to another project moves it to that project's client, unless the
      // change names a client too.
      const projectChanged =
        projectSent !== undefined && projectSourceId !== (existing.projectSourceId ?? null);
      if (projectChanged) assertProjectTakesTime(db, projectSourceId);
      let clientSent = sentId(body, "clientSourceId", "client_id");
      // Time on a client's project stays that client's, as when creating it: "no client" alone, from
      // a timer started while the project was internal, counts as not naming one (#682).
      if (clientSent === null && projectClientOf(db, projectSourceId)) clientSent = undefined;
      const clientSourceId =
        clientSent !== undefined
          ? clientSent
          : projectChanged && projectSourceId
            ? (projectClientOf(db, projectSourceId) ?? (existing.clientSourceId as string | null))
            : (existing.clientSourceId as string | null);
      const serviceSent = sentId(body, "serviceSourceId", "service_id");
      const serviceSourceId =
        serviceSent !== undefined ? serviceSent : (existing.serviceSourceId as string | null);
      const taskSent = sentId(body, "taskSourceId", "task_id");
      const taskSourceId =
        taskSent !== undefined ? taskSent : (existing.taskSourceId as string | null);
      const invoiceSourceId =
        (body.invoiceSourceId ?? body.invoice_id) !== undefined
          ? str(body.invoiceSourceId ?? body.invoice_id)
          : (existing.invoiceSourceId as string | null);
      // Who logged it: owners, admins and managers can move an entry to another team member
      // (src/server/ops/record-scope.ts checks who may). Never cleared.
      const identitySourceId =
        str(body.identitySourceId ?? body.identity_id) ??
        (existing.identitySourceId as string | null);

      // The date: a full timestamp, or a YYYY-MM-DD that keeps the entry's time of day.
      const timeZone = loadReportBusinessInfo(db).timezone;
      const prevStarted = (existing.startedAt as string | null) ?? null;
      const prevLocal = (existing.localStartedAt as string | null) ?? null;
      const dateIn = str(body.startedAt ?? body.started_at ?? body.date ?? body.localStartedAt);
      let startedAt = prevStarted;
      let localStartedAt = prevLocal;
      if (dateIn) {
        // The stored start sent back is no change, so an older entry with a bad one can still be edited.
        const changed = dateIn !== prevStarted && dateIn !== prevLocal;
        if (changed) assertEntryStart(dateIn);
        if (/^\d{4}-\d{2}-\d{2}$/.test(dateIn)) {
          // Saving the entry's current day keeps both timestamps as stored, so an older row
          // (or one in a fall-back hour) isn't shifted or rejected as a date change.
          if (dateIn !== (prevLocal || prevStarted || "").slice(0, 10)) {
            // A local start that is only the UTC one with its "Z" cut (older rows) isn't the local time.
            const localBase =
              prevStarted && (!prevLocal || prevLocal === prevStarted.replace(/Z$/, ""))
                ? entryLocalStart(prevStarted, timeZone)
                : prevLocal;
            const keepTime = (v: string | null) => (v && v.length > 10 ? v.slice(10) : "T12:00:00");
            localStartedAt = `${dateIn}${keepTime(localBase)}`.replace(/Z$/, "");
            // A UTC start moves with the local one: 8:30 PM Eastern is 01:30 UTC the next day.
            startedAt =
              prevStarted && isInstant(prevStarted)
                ? new Date(entryStartMs(localStartedAt, timeZone))
                    .toISOString()
                    .replace(".000Z", "Z")
                : `${dateIn}${keepTime(prevStarted)}`;
          }
        } else if (changed) {
          startedAt = dateIn;
          localStartedAt = entryLocalStart(dateIn, timeZone);
        }
      }

      // Billed time is locked: its invoice bills this duration, date and rate. Remove it from the invoice
      // (or delete the invoice) first. Time marked billed by hand is unlocked by marking it unbilled.
      // Time applied to a retainer isn't on an invoice: it stays editable, and its drawdown follows.
      const retainerTime = isRetainerTime(existing);
      // Retainer time is locked too once its period's excess hours are invoiced (#275).
      const excessInvoiceId = retainerTime ? lockedRetainerExcessInvoice(db, existing) : null;
      if (excessInvoiceId) {
        const changed: string[] = [];
        if (duration !== existing.duration) changed.push("duration");
        if (
          (startedAt ?? "").slice(0, 10) !== (prevStarted ?? "").slice(0, 10) ||
          (localStartedAt ?? "").slice(0, 10) !== (prevLocal ?? "").slice(0, 10)
        )
          changed.push("date");
        if (billable !== Boolean(existing.billable)) changed.push("billable flag");
        if (projectSourceId !== (existing.projectSourceId ?? null)) changed.push("project");
        if (clientSourceId !== (existing.clientSourceId ?? null)) changed.push("client");
        if (!billed || body.applyToRetainer === false || invoiceSourceId) changed.push("retainer");
        if (changed.length > 0)
          throw httpError(
            409,
            `This time's retainer period has its excess hours billed on invoice ${invoiceLabel(db, excessInvoiceId)}, so its ${changed.join(", ")} can't change. Delete that invoice first.`,
          );
      }
      if (billable === false && billed && !existing.billed)
        throw httpError(400, "Non-billable time can't be marked billed. Make it billable first.");
      if (existing.billed && !retainerTime) {
        const invoiceId = existing.invoiceSourceId as string | null;
        const onInvoice = invoiceId
          ? db
              .select({ v: invoices.visibilityState })
              .from(invoices)
              .where(eq(invoices.sourceId, invoiceId))
              .get()
          : undefined;
        const liveInvoice = onInvoice && Number(onInvoice.v ?? 0) !== 1;
        const changed: string[] = [];
        if (duration !== existing.duration) changed.push("duration");
        if (
          (startedAt ?? "").slice(0, 10) !== (prevStarted ?? "").slice(0, 10) ||
          (localStartedAt ?? "").slice(0, 10) !== (prevLocal ?? "").slice(0, 10)
        )
          changed.push("date");
        if (billable !== Boolean(existing.billable)) changed.push("billable flag");
        if (projectSourceId !== (existing.projectSourceId ?? null)) changed.push("project");
        if (!liveInvoice && serviceSourceId !== (existing.serviceSourceId ?? null))
          changed.push("service");
        if (taskSourceId !== (existing.taskSourceId ?? null)) changed.push("task");
        if (clientSourceId !== (existing.clientSourceId ?? null)) changed.push("client");
        if (identitySourceId !== (existing.identitySourceId ?? null)) changed.push("team member");
        if (body.rate !== undefined || body.rateAmount !== undefined) changed.push("rate");
        if (liveInvoice && (!billed || invoiceSourceId !== invoiceId))
          changed.push("billed status");
        if (changed.length > 0 && (billed || liveInvoice)) {
          const where = liveInvoice ? `invoice ${invoiceLabel(db, invoiceId)}` : "an invoice";
          throw httpError(
            409,
            liveInvoice
              ? `This time is billed on ${where}, so its ${changed.join(", ")} can't change. Remove it from the invoice (or delete the invoice) first.`
              : `This time is marked billed, so its ${changed.join(", ")} can't change. Mark it unbilled first.`,
          );
        }
      }

      const nextRaw: Record<string, unknown> = {
        ...prevRaw,
        invoice_id: invoiceSourceId ? Number(invoiceSourceId) || invoiceSourceId : null,
        duration,
        note: note ?? "",
        billable,
        billed,
        is_logged: isLogged,
        started_at: startedAt,
        local_started_at: localStartedAt,
        client_id: clientSourceId ? Number(clientSourceId) || clientSourceId : null,
        project_id: projectSourceId ? Number(projectSourceId) || projectSourceId : null,
        service_id: serviceSourceId ? Number(serviceSourceId) || serviceSourceId : null,
        task_id: taskSourceId ? Number(taskSourceId) || taskSourceId : null,
        identity_id: identitySourceId,
        ...(body.applyToRetainer !== undefined
          ? { apply_to_retainer: Boolean(body.applyToRetainer) }
          : {}),
      };
      // Drop any cached timer/import service label when the service changes so lists show the new one.
      if (serviceSourceId !== (existing.serviceSourceId ?? null)) delete nextRaw.service_name;

      db.update(timeEntries)
        .set({
          identitySourceId,
          duration,
          note,
          billable,
          billed,
          isLogged,
          activeTimer,
          startedAt,
          localStartedAt,
          clientSourceId,
          projectSourceId,
          serviceSourceId,
          taskSourceId,
          invoiceSourceId: billed ? invoiceSourceId : null,
          rawJson: nextRaw,
        })
        .where(eq(timeEntries.sourceId, sourceId))
        .run();

      // Re-apply to the retainer when something that decides it changed: a new client, project, date,
      // billable flag, duration or "Apply to retainer". Saving an entry unchanged leaves its billing
      // alone, so time logged before a retainer was created stays billable by the hour (#275).
      const prevApply = prevRaw.apply_to_retainer !== false;
      const retainerInputsChanged =
        clientSourceId !== (existing.clientSourceId ?? null) ||
        projectSourceId !== (existing.projectSourceId ?? null) ||
        (startedAt ?? "").slice(0, 10) !== (prevStarted ?? "").slice(0, 10) ||
        (localStartedAt ?? "").slice(0, 10) !== (prevLocal ?? "").slice(0, 10) ||
        billable !== Boolean(existing.billable) ||
        duration !== existing.duration ||
        activeTimer !== Boolean(existing.activeTimer) ||
        billed !== Boolean(existing.billed) ||
        (body.applyToRetainer !== undefined && Boolean(body.applyToRetainer) !== prevApply);
      if ((!billed || retainerTime) && retainerInputsChanged) syncTimeEntryRetainer(db, sourceId);
      if (projectSourceId) recomputeProjectTotals(db, projectSourceId);
      if (existing.projectSourceId && existing.projectSourceId !== projectSourceId)
        recomputeProjectTotals(db, String(existing.projectSourceId));
      return getResource(db, "timeEntries", sourceId);
    }

    case "billPayments": {
      // Only restoring (or archiving) a deleted payment: a bill payment isn't edited in place.
      const vis = requestedVis;
      const others = Object.keys(body).filter(
        (k) => !["visibilityState", "visibility_state", "vis_state", "sourceId", "id"].includes(k),
      );
      if (vis === undefined || others.length > 0)
        throw httpError(
          400,
          "A bill payment can't be edited. Delete it and record the payment again.",
        );
      const target = vis;
      if (Number(existing.visibilityState ?? 0) === target) return existing;
      if (target === 1) {
        deleteTypedResource(db, "billPayments", sourceId);
        return getResource(db, "billPayments", sourceId);
      }
      const billSourceId = str(existing.billSourceId);
      if (Number(existing.visibilityState ?? 0) === 1 && billSourceId) {
        const bill = db.select().from(bills).where(eq(bills.sourceId, billSourceId)).get();
        // Restoring the bill brings back the payments deleted with it (#342).
        if (!bill || bill.visibilityState === 1)
          throw httpError(
            409,
            "This payment's bill was deleted. Restore the bill first: its payments come back with it.",
          );
        const currency = (bill.currencyCode || "USD").toUpperCase();
        const owedMinor = Math.max(
          0,
          minorOf(bill.amount, currency) -
            recordedBillPaidMinor(db, billSourceId) -
            ensureBillPaidElsewhere(db, billSourceId),
        );
        if (minorOf(existing.amount, currency) > owedMinor)
          throw httpError(
            409,
            `This payment can't be restored: it's more than the ${formatCurrencyMinor(owedMinor, currency)} ${currency} the bill still owes.`,
          );
      }
      const raw = isRecord(existing.rawJson) ? { ...existing.rawJson } : {};
      raw.vis_state = target;
      db.update(billPayments)
        .set({ visibilityState: target, rawJson: raw })
        .where(eq(billPayments.sourceId, sourceId))
        .run();
      if (billSourceId) recomputeBillPaid(db, billSourceId);
      return getResource(db, "billPayments", sourceId);
    }

    case "bills": {
      // Editing a bill (FreshBooks: the pencil icon on a bill opens its edit screen). Everything on
      // the New Bill form can change; what isn't sent is kept. Payments stay with the bill: the new
      // total can't be less than what's been paid, and paid, outstanding and status are worked out
      // again. The Lock Date check (the bill's date before and after) is in the update op.
      const sent = (...keys: string[]) => keys.find((k) => body[k] !== undefined);
      const visibilityState =
        requestedVis !== undefined ? requestedVis : (existing.visibilityState as number | null);
      const deleting = visibilityState === 1 && existing.visibilityState !== 1;

      let vendorSourceId = (existing.vendorSourceId as string | null) ?? null;
      const vendorKey = sent("vendorSourceId", "vendorid", "vendor_id");
      if (vendorKey) {
        const next = str(body[vendorKey]);
        if (next && next !== vendorSourceId) {
          const row = db.select().from(billVendors).where(eq(billVendors.sourceId, next)).get();
          if (!row || row.visibilityState === 1) throw httpError(400, "Vendor not found");
        }
        vendorSourceId = next;
      }
      const numberKey = sent("billNumber", "bill_number", "number");
      const billNumber = numberKey
        ? (str(body[numberKey]) ?? `BILL-${sourceId}`)
        : ((existing.billNumber as string | null) ?? null);
      const isoDay = /^\d{4}-\d{2}-\d{2}$/;
      const issueKey = sent("issueDate", "issue_date", "date");
      let issueDate = (existing.issueDate as string | null) ?? null;
      if (issueKey) {
        const v = str(body[issueKey]);
        if (!v || !isoDay.test(v.slice(0, 10)) || !isRealIsoDay(v))
          throw httpError(400, "Enter the issue date as YYYY-MM-DD");
        issueDate = v.slice(0, 10);
      }
      const dueKey = sent("dueDate", "due_date");
      let dueDate = (existing.dueDate as string | null) ?? null;
      if (dueKey) {
        const v = str(body[dueKey]);
        if (v && !isoDay.test(v.slice(0, 10)))
          throw httpError(400, "Enter the due date as YYYY-MM-DD");
        dueDate = v ? v.slice(0, 10) : issueDate;
      }
      if ((issueKey || dueKey) && dueDate && issueDate && dueDate < issueDate)
        throw httpError(400, "The due date can't be before the issue date");

      // An imported bill keeps what FreshBooks says was paid (see ensureBillPaidElsewhere).
      const paidElsewhereMinor = ensureBillPaidElsewhere(db, sourceId);
      const paidMinor = recordedBillPaidMinor(db, sourceId) + paidElsewhereMinor;
      const prevCurrency = String(existing.currencyCode ?? prevRaw.currency_code ?? baseCurrency);
      const currencyKey = sent("currencyCode", "currency_code");
      let currency = prevCurrency;
      if (currencyKey) {
        const v = str(body[currencyKey])?.toUpperCase() ?? prevCurrency;
        if (!/^[A-Z]{3}$/.test(v))
          throw httpError(400, "currencyCode must be a 3-letter currency code");
        if (v !== prevCurrency && paidMinor > 0)
          throw httpError(
            400,
            `This bill has payments in ${prevCurrency}, so its currency can't change. Delete the payments first.`,
          );
        currency = v;
      }
      const notes = body.notes !== undefined ? str(body.notes) : (existing.notes as string | null);

      // New lines or amounts only when the request has them; a currency change re-labels them.
      const changesMoney = BILL_MONEY_KEYS.some((k) => body[k] !== undefined);
      const prevLines = Array.isArray(prevRaw.lines) ? prevRaw.lines : [];
      const money = changesMoney
        ? billMoneyFromBody(db, body, currency, { amount: existing.amount, rawJson: prevRaw })
        : null;
      const totalMinor = money ? money.totalMinor : minorOf(existing.amount, currency);
      if (!deleting && totalMinor < paidMinor)
        throw httpError(
          400,
          `The bill total can't be less than the ${formatCurrencyMinor(paidMinor, currency)} ${currency} already paid. Delete a payment first.`,
        );
      const amount = formatCurrencyMinor(totalMinor, currency);
      const lines = money ? money.lines : prevLines.map((l) => recodeBillLine(l, currency));
      const status =
        body.status !== undefined ? str(body.status) : (existing.status as string | null);
      if (deleting) deleteBillPayments(db, sourceId);
      if (existing.visibilityState === 1 && visibilityState !== 1)
        restoreBillPayments(db, sourceId);
      // Body keys that are form input, not the stored shape, stay out of the raw record.
      const { lines: _lines, force: _force, ...rest } = body;
      const nextRaw: Record<string, unknown> = {
        ...prevRaw,
        ...rest,
        vendorid: vendorSourceId,
        bill_number: billNumber,
        issue_date: issueDate,
        due_date: dueDate,
        currency_code: currency,
        notes,
        lines,
        amount: moneyObj(amount, currency),
        total_amount: moneyObj(amount, currency),
        vis_state: visibilityState ?? 0,
        paid_elsewhere: formatCurrencyMinor(paidElsewhereMinor, currency),
      };
      if (money) {
        nextRaw.category = money.category;
        nextRaw.tax_amount = moneyObj(majorOf(money.taxMinor, currency), currency);
      } else if (isRecord(prevRaw.tax_amount)) {
        nextRaw.tax_amount = { ...prevRaw.tax_amount, code: currency };
      }
      db.update(bills)
        .set({
          vendorSourceId,
          billNumber,
          issueDate,
          dueDate,
          amount,
          currencyCode: currency,
          status,
          notes,
          visibilityState,
          rawJson: nextRaw,
        })
        .where(eq(bills.sourceId, sourceId))
        .run();
      // The payments follow the bill to its new vendor.
      if (vendorSourceId !== (existing.vendorSourceId ?? null))
        db.update(billPayments)
          .set({ vendorSourceId })
          .where(eq(billPayments.billSourceId, sourceId))
          .run();
      // Paid, still owed and the status, from the payments and the (new) total.
      recomputeBillPaid(db, sourceId);
      return getResource(db, "bills", sourceId);
    }

    case "billVendors": {
      const name =
        (body.name ?? body.vendor_name ?? body.organization) !== undefined
          ? str(body.name ?? body.vendor_name ?? body.organization)
          : (existing.name as string | null);
      const email =
        body.email !== undefined
          ? str(body.email)
          : body.primary_contact_email !== undefined
            ? str(body.primary_contact_email)
            : (existing.email as string | null);
      const phone = body.phone !== undefined ? str(body.phone) : (existing.phone as string | null);
      if (!name || !name.trim()) throw httpError(400, "Enter the vendor name");
      const defaultTax1Key = ["defaultTax1", "default_tax1"].find((k) => body[k] !== undefined);
      const defaultTax2Key = ["defaultTax2", "default_tax2"].find((k) => body[k] !== undefined);
      const defaultTax1 = defaultTax1Key
        ? str(body[defaultTax1Key])
        : ((existing.defaultTax1 as string | null) ?? str(prevRaw.default_tax1));
      const defaultTax2 = defaultTax2Key
        ? str(body[defaultTax2Key])
        : ((existing.defaultTax2 as string | null) ?? str(prevRaw.default_tax2));
      if (
        defaultTax1 &&
        defaultTax2 &&
        defaultTax1.trim().toLowerCase() === defaultTax2.trim().toLowerCase()
      )
        throw httpError(400, "Second default tax must be different from the first");
      const visibilityState =
        requestedVis !== undefined ? requestedVis : (existing.visibilityState as number | null);
      const nextRaw = {
        ...prevRaw,
        name,
        vendor_name: name,
        email,
        primary_contact_email: email,
        phone,
        default_tax1: defaultTax1,
        default_tax2: defaultTax2,
        ...vendorDetails(body, prevRaw),
        vis_state: visibilityState ?? 0,
      };
      db.update(billVendors)
        .set({ name, email, phone, defaultTax1, defaultTax2, visibilityState, rawJson: nextRaw })
        .where(eq(billVendors.sourceId, sourceId))
        .run();
      return getResource(db, "billVendors", sourceId);
    }

    case "creditNotes": {
      const linkedInvoice = overpaymentInvoiceSourceId(
        existing as { creditType?: unknown; rawJson?: unknown },
      );
      if (linkedInvoice) {
        const creditCurrency = (existing.currencyCode as string | null) ?? baseCurrency;
        const amountChanged =
          Array.isArray(body.lines) ||
          (body.amount !== undefined &&
            minorOf(body.amount, creditCurrency) !== minorOf(existing.amount, creditCurrency));
        const visChanged =
          requestedVis !== undefined && requestedVis !== Number(existing.visibilityState ?? 0);
        if (amountChanged || visChanged) {
          throw httpError(
            409,
            `This credit is the overpayment on invoice #${invoiceLabel(db, linkedInvoice)}: it follows that invoice's payments. Edit or delete the payment there, or refund the credit.`,
          );
        }
      }
      const description =
        body.description !== undefined
          ? str(body.description)
          : (existing.description as string | null);
      const notes = body.notes !== undefined ? str(body.notes) : (existing.notes as string | null);
      // The date can be corrected (QA round 3), as in FreshBooks. The lock date is checked on the
      // old and the new date by the caller. A used credit can't move after its first use: a refund
      // or an application can't come before the credit.
      const rawDate = body.date ?? body.createDate ?? body.create_date ?? body.issueDate;
      const existingDate = ((existing.date as string | null) ?? "").slice(0, 10) || null;
      let date = existingDate;
      if (rawDate !== undefined && rawDate !== null && rawDate !== "") {
        const d = String(rawDate).slice(0, 10);
        if (!isRealIsoDate(d)) throw httpError(400, "Enter the credit note date as YYYY-MM-DD");
        if (linkedInvoice && d !== existingDate)
          throw httpError(
            409,
            `This credit is the overpayment on invoice #${invoiceLabel(db, linkedInvoice)}: it is dated by that payment.`,
          );
        date = d;
      }
      if (date && date !== existingDate) {
        const uses = [
          ...db
            .select({ date: payments.date })
            .from(payments)
            .where(
              and(
                eq(payments.creditNoteSourceId, sourceId),
                sql`${payments.visibilityState} IS NOT 1`,
              ),
            )
            .all()
            .map((p) => (p.date ?? "").slice(0, 10)),
          ...creditRefunds(existing.rawJson).map((r) => r.date.slice(0, 10)),
        ].filter(Boolean);
        const first = uses.sort()[0];
        if (first && date > first)
          throw httpError(
            409,
            `This credit was first used on ${first}: it can't be dated after that. Remove the refunds or credit payments first.`,
          );
      }
      // Who the credit is for and its currency are fixed once it exists (its uses post in them).
      const requestedClient = str(body.clientSourceId ?? body.clientid);
      if (requestedClient && requestedClient !== (existing.clientSourceId as string | null))
        throw httpError(
          400,
          "A credit note's client can't be changed. Delete it and create one for the other client.",
        );
      const requestedCurrency = str(body.currencyCode ?? body.currency_code);
      if (
        requestedCurrency &&
        requestedCurrency.toUpperCase() !==
          ((existing.currencyCode as string | null) || baseCurrency).toUpperCase()
      )
        throw httpError(
          400,
          "A credit note's currency can't be changed. Delete it and create one in the other currency.",
        );
      // Like an invoice, a credit note's total is its lines' total (taxes included), so its lines
      // and sales tax always agree with it. New lines recompute it; a bare amount that differs is
      // refused when the note has lines. A note without lines (some imports) keeps a plain amount.
      const existingLines = db
        .select({ id: creditNoteLines.id, rawJson: creditNoteLines.rawJson })
        .from(creditNoteLines)
        .where(eq(creditNoteLines.creditNoteSourceId, sourceId))
        .all();
      const lineCount = existingLines.length;
      const cnCurrency = (existing.currencyCode as string | null) || baseCurrency;
      const math = Array.isArray(body.lines)
        ? computeDocumentLinesAndTotals(
            { ...body, lines: body.lines },
            undefined,
            compoundTaxes(db),
            true,
            cnCurrency,
          )
        : null;
      if (math && math.lines.length === 0) throw httpError(400, "Add at least one line");
      if (math) {
        const existingProjectIds = new Set<string>();
        for (const el of existingLines) {
          const lr = isRecord(el.rawJson) ? el.rawJson : {};
          const pid = str(lr.project_id ?? lr.projectSourceId);
          if (pid) existingProjectIds.add(pid);
        }
        assertCreditNoteLineProjects(
          db,
          math.lines,
          (existing.clientSourceId as string | null) ?? null,
          cnCurrency,
          existingProjectIds,
        );
      }
      const storedLines = math ? math.lines.map(creditNoteLineRaw) : null;
      if (
        !math &&
        body.amount !== undefined &&
        lineCount > 0 &&
        minorOf(body.amount, cnCurrency) !== minorOf(existing.amount, cnCurrency)
      ) {
        throw httpError(
          400,
          "A credit note's amount is the total of its lines and their taxes. Send the lines with the new amounts instead.",
        );
      }
      const amount = math
        ? fmt2(
            checkedAmount(math.totalAmount, "Amount", { allowZero: true }, cnCurrency),
            cnCurrency,
          )
        : body.amount !== undefined && lineCount === 0
          ? fmt2(checkedAmount(body.amount, "Amount", { allowZero: true }, cnCurrency), cnCurrency)
          : (existing.amount as string | null);
      const visibilityState =
        requestedVis !== undefined ? requestedVis : (existing.visibilityState as number | null);
      // A used credit keeps at least what was applied and refunded (#232), checked before writing.
      const cnRow = db.select().from(creditNotes).where(eq(creditNotes.sourceId, sourceId)).get();
      if (cnRow) {
        const removing = visibilityState === 1;
        assertCreditCoversUse(
          db,
          cnRow,
          removing ? 0 : toMinor(num(amount), 3),
          removing ? "delete" : "reduce",
        );
      }
      const nextRaw = {
        ...prevRaw,
        description,
        notes,
        vis_state: visibilityState ?? 0,
        ...(date ? { create_date: date } : {}),
      };
      db.update(creditNotes)
        .set({
          description,
          notes,
          date,
          amount,
          visibilityState,
          ...(storedLines ? { linesJson: storedLines } : {}),
          rawJson: nextRaw,
        })
        .where(eq(creditNotes.sourceId, sourceId))
        .run();
      if (math && storedLines) {
        const currency = (cnRow?.currencyCode || baseCurrency).toUpperCase();
        db.delete(creditNoteLines).where(eq(creditNoteLines.creditNoteSourceId, sourceId)).run();
        for (let i = 0; i < math.lines.length; i++) {
          const l = math.lines[i];
          db.insert(creditNoteLines)
            .values({
              creditNoteSourceId: sourceId,
              sourceId: String(l.position),
              name: l.name ?? "Credit",
              description: l.description,
              quantity: String(l.qty),
              unitCostAmount: formatUnitCost(l.unitCost),
              amount: fmt2(l.lineSubtotal, currency),
              currencyCode: currency,
              taxName1: l.taxName1,
              taxAmount1: fmt2(l.taxAmount1, currency),
              taxName2: l.taxName2,
              taxAmount2: fmt2(l.taxAmount2, currency),
              rawJson: storedLines[i],
            })
            .run();
        }
      }
      recomputeCreditNoteBalance(db, sourceId);
      return getResource(db, "creditNotes", sourceId);
    }

    case "otherIncome":
    case "otherIncomes": {
      const visibilitySent = requestedVis !== undefined;
      // A deleted entry is restored first (Restore), not edited where no list shows it (#362).
      if (Number(existing.visibilityState ?? 0) === 1 && !visibilitySent)
        throw httpError(409, "This income entry was deleted. Restore it before editing it.");
      const categoryName =
        (body.categoryName ?? body.category_name) !== undefined
          ? str(body.categoryName ?? body.category_name)
          : (existing.categoryName as string | null);
      const paymentType =
        (body.paymentType ?? body.payment_type) !== undefined
          ? str(body.paymentType ?? body.payment_type)
          : (existing.paymentType as string | null);
      const sourceName =
        (body.sourceName ?? body.source) !== undefined
          ? str(body.sourceName ?? body.source)
          : (existing.sourceName as string | null);
      const amountSent = body.amount !== undefined;
      const amount = amountSent
        ? fmt2(
            body.amount,
            str(body.currencyCode ?? body.currency_code) ??
              (existing.currencyCode as string | null) ??
              baseCurrency,
          )
        : (existing.amount as string | null);
      // Every listed entry counts in the reports for its date: the date can change, not go (#362).
      const date =
        body.date !== undefined
          ? otherIncomeDateFromBody(body.date)
          : (existing.date as string | null);
      const currencySent = (body.currencyCode ?? body.currency_code) !== undefined;
      const currencyCode = currencySent
        ? otherIncomeCurrencyFromBody(body.currencyCode ?? body.currency_code)
        : (existing.currencyCode as string | null);
      if (amountSent) assertOtherIncomeAmount(body.amount, currencyCode || baseCurrency);
      else if (currencySent) {
        // A new currency must fit the amount already there (1000.50 can't become JPY).
        const problem = currencyDecimalsProblem(amount ?? "0", currencyCode || baseCurrency);
        if (problem) throw httpError(400, problem);
      }
      const taxesSent = (body.taxes ?? body.taxesJson) !== undefined;
      const incomeCurrency = currencyCode || baseCurrency;
      const previousTaxes = otherIncomeTaxes(existing.taxesJson, incomeCurrency);
      // The sales tax is part of the amount: a new amount without its tax would leave the old tax
      // on it (Other Income booked net of a tax it no longer carries). Ask for the tax with it.
      if (
        amountSent &&
        !taxesSent &&
        previousTaxes.some((t) => t.amountMinor !== 0) &&
        minorOf(amount, incomeCurrency) !== minorOf(existing.amount, incomeCurrency)
      )
        throw httpError(
          400,
          "This income has sales tax. Send its taxes with the new amount (an empty list removes the tax).",
        );
      const taxesJson = taxesSent
        ? otherIncomeTaxesFromBody(body.taxes ?? body.taxesJson, incomeCurrency)
        : (existing.taxesJson as unknown);
      assertOtherIncomeTaxFits(amount, taxesJson, incomeCurrency);
      const note =
        (body.note ?? body.notes) !== undefined
          ? str(body.note ?? body.notes)
          : (existing.note as string | null);
      const visibilityState = visibilitySent
        ? requestedVis
        : (existing.visibilityState as number | null);
      const sentClient = otherIncomeClientFromBody(db, body);
      const clientSourceId =
        sentClient === undefined
          ? ((existing.clientSourceId as string | null) ?? null)
          : sentClient;
      const code = currencyCode || baseCurrency;
      const nextRaw = {
        ...prevRaw,
        category_name: categoryName,
        payment_type: paymentType,
        source: sourceName,
        date,
        amount: moneyObj(amount ?? 0, code),
        taxes: taxesJson,
        clientid: clientSourceId,
        note,
        vis_state: visibilityState ?? 0,
        updated: nowFb,
      };
      db.update(otherIncomes)
        .set({
          categoryName,
          paymentType,
          sourceName,
          amount,
          currencyCode,
          taxesJson,
          clientSourceId,
          date,
          note,
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(otherIncomes.sourceId, sourceId))
        .run();
      return getResource(db, "otherIncomes", sourceId);
    }

    case "checkoutLinks": {
      const name =
        (body.name ?? body.title) !== undefined
          ? str(body.name ?? body.title)
          : (existing.name as string | null);
      const description =
        body.description !== undefined
          ? str(body.description)
          : (existing.description as string | null);
      const amount =
        body.amount !== undefined
          ? checkedFmt2(
              body.amount,
              str(body.currencyCode ?? body.currency_code) ??
                str(existing.currencyCode) ??
                baseCurrency,
            )
          : (existing.amount as string | null);
      const active = body.active !== undefined ? Boolean(body.active) : Boolean(existing.active);
      const visibilityState =
        requestedVis !== undefined ? requestedVis : (existing.visibilityState as number | null);
      const nextRaw = { ...prevRaw, name, description, active, vis_state: visibilityState ?? 0 };
      db.update(checkoutLinks)
        .set({ name, description, amount, active, visibilityState, rawJson: nextRaw })
        .where(eq(checkoutLinks.sourceId, sourceId))
        .run();
      return getResource(db, "checkoutLinks", sourceId);
    }

    case "invoiceProfiles":
    case "recurringProfiles": {
      const pick = (keys: string[], fallback: unknown): string | null => {
        const key = keys.find((k) => body[k] !== undefined);
        return key ? str(body[key]) : (fallback as string | null);
      };
      const description = pick(["description"], existing.description);
      const frequency = pick(["frequency"], existing.frequency);
      const status = pick(["status"], existing.status);
      const clientSourceId = pick(
        ["clientSourceId", "customerid", "clientid"],
        existing.clientSourceId,
      );
      const currencyCode =
        pick(["currencyCode", "currency_code"], existing.currencyCode) ?? baseCurrency;
      const createDate = pick(["createDate", "create_date"], existing.createDate);
      const nextDate = pick(["nextDate", "next_date", "nextIssueDate"], existing.nextDate);
      assertTemplateNextDateNotPast(db, status, nextDate, existing.nextDate as string | null);
      const notes = pick(["notes"], existing.notes);
      const terms = pick(["terms"], existing.terms);
      const poNumber = pick(["poNumber", "po_number"], existing.poNumber);
      const visibilityState =
        requestedVis !== undefined ? requestedVis : (existing.visibilityState as number | null);
      // FreshBooks template options: email each invoice automatically (or leave drafts), attach the
      // PDF, stop after N invoices (0 = until stopped) and the payment terms in days.
      const sendEmail =
        body.sendEmail !== undefined
          ? Boolean(body.sendEmail)
          : (existing.sendEmail as boolean | null);
      const includePdf =
        body.includePdf !== undefined
          ? Boolean(body.includePdf)
          : (existing.includePdf as boolean | null);
      // Charge the client's saved card when each invoice is issued (src/server/payments/saved-cards.ts).
      const autoBill =
        body.autoBill !== undefined
          ? Boolean(body.autoBill)
          : (existing.autoBill as boolean | null);
      const totalOccurrences =
        body.totalOccurrences !== undefined
          ? Math.max(0, Math.round(num(body.totalOccurrences)))
          : (existing.totalOccurrences as number | null);
      const dueOffsetDays =
        body.dueOffsetDays !== undefined
          ? Math.min(365, Math.max(0, Math.round(num(body.dueOffsetDays))))
          : prevRaw.due_offset_days;

      const math = recurringTemplateMath(db, existing, body, description);
      const amount = math ? math.amount : (existing.amount as string | null);

      const nextRaw: Record<string, unknown> = {
        ...documentStyleForUpdate(prevRaw, documentStyleFields(body)),
        customerid: clientSourceId,
        create_date: createDate,
        next_date: nextDate,
        currency_code: currencyCode,
        amount: moneyObj(amount ?? 0, currencyCode),
        description,
        frequency,
        status,
        notes,
        terms,
        ...(math ? { lines: math.lines } : {}),
        vis_state: visibilityState ?? 0,
        due_offset_days: dueOffsetDays,
        ...onlinePaymentsRaw(body),
        ...templateOptionsRaw(body),
        // A new next issue date is the new day-of-month anchor for monthly schedules.
        anchor_day: nextDate !== existing.nextDate ? undefined : prevRaw.anchor_day,
        // A saved template is tried again at once after a failed issue date (recurring.ts).
        issue_error: undefined,
        updated: nowFb,
      };
      db.update(recurringProfiles)
        .set({
          clientSourceId,
          currencyCode,
          createDate,
          nextDate,
          sendEmail,
          includePdf,
          autoBill,
          totalOccurrences,
          description,
          notes,
          terms,
          poNumber,
          frequency,
          status,
          amount,
          ...(math ? { linesJson: math.lines } : {}),
          ...(math?.discountValue !== undefined
            ? { discountValue: math.discountValue, discountTotal: math.discountTotal }
            : {}),
          visibilityState,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(recurringProfiles.sourceId, sourceId))
        .run();
      return getResource(db, "recurringProfiles", sourceId);
    }

    case "retainers": {
      const title =
        (body.title ?? body.name) !== undefined
          ? str(body.title ?? body.name)
          : (existing.title as string | null);
      const status =
        body.status !== undefined ? str(body.status) : (existing.status as string | null);
      const retainerCurrency =
        str(body.currencyCode ?? body.currency_code) ?? str(existing.currencyCode) ?? baseCurrency;
      assertCentsAmount(body.amount, retainerCurrency);
      const amount =
        body.amount !== undefined
          ? fmt2(body.amount, retainerCurrency)
          : (existing.amount as string | null);
      const visibilityState =
        requestedVis !== undefined ? requestedVis : (existing.visibilityState as number | null);
      const pick = (keys: string[], fallback: unknown) => {
        const k = keys.find((key) => body[key] !== undefined);
        return k ? str(body[k]) : ((fallback as string | null) ?? null);
      };
      const clientSourceId = pick(["clientSourceId", "clientid"], existing.clientSourceId);
      const frequency = pick(["frequency"], existing.frequency);
      const startDate = pick(["startDate", "start_date"], existing.startDate);
      const nextIssueDate = pick(["nextIssueDate", "next_issue_date"], existing.nextIssueDate);
      const hoursBudget = pick(
        ["hoursBudget", "hours_budget", "monthlyHours"],
        existing.hoursBudget,
      );
      const rateIn = pick(["rateAmount", "rate_amount", "excessRate"], existing.rateAmount);
      const rateAmount = rateIn !== null ? checkedFmt2(rateIn, retainerCurrency) : null;
      const description = pick(["description"], existing.description);
      const currencyCode = pick(["currencyCode", "currency_code"], existing.currencyCode);
      const nextRaw = {
        ...prevRaw,
        title,
        status,
        vis_state: visibilityState ?? 0,
        frequency,
        start_date: startDate,
        next_issue_date: nextIssueDate,
        ...retainerDeliveryRaw(body),
      };
      db.update(retainers)
        .set({
          title,
          status,
          amount,
          visibilityState,
          clientSourceId,
          frequency,
          startDate,
          nextIssueDate,
          hoursBudget,
          rateAmount,
          description,
          currencyCode,
          updatedAt: nowFb,
          rawJson: nextRaw,
        })
        .where(eq(retainers.sourceId, sourceId))
        .run();
      return getResource(db, "retainers", sourceId);
    }

    case "manualJournalEntries": {
      if (Number(existing.visibilityState ?? 0) === 1)
        throw httpError(404, "Journal entry not found");
      // What the body leaves out keeps its current value; lines, when sent, replace all of them.
      const sends = (...keys: string[]) => keys.some((k) => body[k] !== undefined);
      writeManualJournalEntry(
        db,
        sourceId,
        {
          ...body,
          ...(sends("name", "title") ? {} : { name: existing.name }),
          ...(sends("description", "notes") ? {} : { description: existing.description }),
          ...(sends("userEnteredDate", "user_entered_date", "date")
            ? {}
            : { userEnteredDate: existing.userEnteredDate }),
          ...(sends("currencyCode", "currency_code")
            ? {}
            : { currencyCode: existing.currencyCode }),
          ...(sends("lines", "linesJson", "details", "entries")
            ? {}
            : { lines: existing.linesJson }),
        },
        nowFb,
      );
      return getResource(db, "manualJournalEntries", sourceId);
    }

    case "journalEntryAccounts": {
      const accountName =
        (body.accountName ?? body.account_name ?? body.name ?? body.title) !== undefined
          ? str(body.accountName ?? body.account_name ?? body.name ?? body.title)
          : (existing.accountName as string | null);
      if (!accountName) throw new Error("Account name is required");
      const accountNumber =
        (body.accountNumber ?? body.account_number) !== undefined
          ? str(body.accountNumber ?? body.account_number)
          : (existing.accountNumber as string | null);
      if (!accountNumber) throw new Error("Account number is required");
      const typeIn = str(body.accountType ?? body.account_type ?? body.type);
      const accountType = typeIn
        ? normalizeAccountType(typeIn)
        : (existing.accountType as string | null);
      if (!accountType)
        throw new Error("Account type must be one of asset, liability, equity, income or expense");
      const currencyCode =
        str(body.currencyCode ?? body.currency_code) ?? (existing.currencyCode as string | null);
      const description =
        body.description !== undefined ? str(body.description) : (prevRaw.description ?? null);
      const archived =
        typeof body.archived === "boolean" ? body.archived : prevRaw.archived === true;
      // As in FreshBooks: the built-in accounts automatic postings rely on can't be edited, and an
      // account's type can't change once postings go to it.
      const changed =
        accountName !== existing.accountName ||
        accountNumber !== existing.accountNumber ||
        accountType !== existing.accountType ||
        archived !== (prevRaw.archived === true);
      if (changed && !existing.custom)
        throw httpError(409, "Built-in accounts can't be edited. Add a sub-account instead.");
      if (accountNumber !== existing.accountNumber)
        assertAccountNumberFree(db, accountNumber, sourceId);
      if (accountType !== existing.accountType || (archived && prevRaw.archived !== true)) {
        const usage = accountUsage(db, sourceId);
        if (accountType !== existing.accountType && typeLocked(usage))
          throw httpError(409, "This account's type can't change: it is already in use.");
        const blocker = archived && prevRaw.archived !== true ? archiveBlocker(usage) : null;
        if (blocker) throw httpError(409, `This account can't be archived. ${blocker}`);
      }
      db.update(journalEntryAccounts)
        .set({
          accountName,
          name: accountName,
          accountNumber,
          accountType,
          currencyCode,
          rawJson: {
            ...prevRaw,
            account_name: accountName,
            account_number: accountNumber,
            account_type: accountType,
            description,
            archived,
          },
        })
        .where(eq(journalEntryAccounts.sourceId, sourceId))
        .run();
      return getResource(db, "journalEntryAccounts", sourceId);
    }

    case "journalEntrySubAccounts": {
      const name =
        (body.name ?? body.account_sub_name ?? body.title) !== undefined
          ? str(body.name ?? body.account_sub_name ?? body.title)
          : (existing.name as string | null);
      if (!name) throw new Error("Sub-account name is required");
      const subAccountNumber =
        (body.subAccountNumber ?? body.account_sub_number) !== undefined
          ? str(body.subAccountNumber ?? body.account_sub_number)
          : (existing.subAccountNumber as string | null);
      if (subAccountNumber && subAccountNumber !== existing.subAccountNumber)
        assertSubAccountNumberFree(
          db,
          String(existing.parentAccountSourceId ?? ""),
          subAccountNumber,
          sourceId,
        );
      const description =
        body.description !== undefined ? str(body.description) : (prevRaw.description ?? null);
      const archived =
        typeof body.archived === "boolean" ? body.archived : prevRaw.archived === true;
      if (archived && prevRaw.archived !== true) {
        const blocker = archiveBlocker(accountUsage(db, sourceId, "sub"));
        if (blocker) throw httpError(409, `This sub-account can't be archived. ${blocker}`);
      }
      db.update(journalEntrySubAccounts)
        .set({
          name,
          subAccountNumber,
          rawJson: {
            ...prevRaw,
            account_sub_name: name,
            account_sub_number: subAccountNumber,
            description,
            archived,
          },
        })
        .where(eq(journalEntrySubAccounts.sourceId, sourceId))
        .run();
      return getResource(db, "journalEntrySubAccounts", sourceId);
    }

    case "serviceRates":
      // A service has a single rate row; updating replaces it.
      return createTypedResource(db, "serviceRates", {
        ...body,
        serviceSourceId:
          str(body.serviceSourceId ?? body.service_id) ?? sourceId.replace(/^services:/, ""),
      });

    case "bankConnections": {
      const pick = (camel: string, snake: string) =>
        body[camel] !== undefined || body[snake] !== undefined
          ? str(body[camel] ?? body[snake])
          : (existing[camel] as string | null);
      const nextRaw = { ...prevRaw, ...body };
      db.update(bankConnections)
        .set({
          institutionName: pick("institutionName", "institution_name"),
          accountName: pick("accountName", "account_name"),
          accountMask: pick("accountMask", "account_mask"),
          accountType: pick("accountType", "account_type"),
          currencyCode: pick("currencyCode", "currency_code"),
          balance:
            body.balance !== undefined
              ? fmt2(body.balance, pick("currencyCode", "currency_code"))
              : (existing.balance as string | null),
          status: body.status !== undefined ? str(body.status) : (existing.status as string | null),
          rawJson: nextRaw,
        })
        .where(eq(bankConnections.sourceId, sourceId))
        .run();
      return getResource(db, "bankConnections", sourceId);
    }

    case "clientContacts": {
      // A contact's client and primary flag stay as they are: the primary contact is the client itself.
      const rowId = Number(existing.id);
      const pick = (keys: string[], current: unknown) => {
        const key = keys.find((k) => body[k] !== undefined);
        return key ? str(body[key]) : ((current as string | null) ?? null);
      };
      const firstName = pick(["firstName", "fname"], existing.firstName);
      const lastName = pick(["lastName", "lname"], existing.lastName);
      const email = pick(["email"], existing.email);
      if (!firstName && !lastName && !email) throw new Error("A contact needs a name or an email");
      const portalHolderAuthorized = options.portalHolderAuthorized !== false;
      const canLiftPortalRestriction = options.canLiftPortalRestriction === true;
      const emailChanged = normContactEmail(email) !== normContactEmail(existing.email);
      const wasRestricted = prevRaw.portalRestricted === true;
      const explicitLift = canLiftPortalRestriction && body.portalRestricted === false;
      const portalRestricted = explicitLift
        ? false
        : wasRestricted
          ? true
          : portalHolderAuthorized
            ? false
            : emailChanged
              ? Boolean(normContactEmail(email))
              : false;
      const nextRaw: Record<string, unknown> = {
        ...prevRaw,
        fname: firstName,
        lname: lastName,
        email,
      };
      if (portalRestricted) nextRaw.portalRestricted = true;
      else delete nextRaw.portalRestricted;
      db.update(clientContacts)
        .set({
          firstName,
          lastName,
          email,
          phone: pick(["phone", "busPhone"], existing.phone),
          mobilePhone: pick(["mobilePhone", "mobPhone"], existing.mobilePhone),
          rawJson: nextRaw,
        })
        .where(and(eq(clientContacts.id, rowId), eq(clientContacts.sourceId, sourceId)))
        .run();
      return db.select().from(clientContacts).where(eq(clientContacts.id, rowId)).get();
    }

    default:
      // Reject instead of silently writing an ad-hoc businessResources row that nothing reads.
      throw new Error(`Updating ${resource} through the resource API is not supported`);
  }
}

/**
 * A deleted expense no longer accounts for its bank transaction: the transaction goes back to
 * unmatched, so Banking offers "Create expense" again and Reconcile asks for a match. The deleted
 * expense's id is kept on the transaction so a statement re-sync doesn't book it again on its own,
 * and so restoring the expense matches it back.
 */
function unmatchDeletedExpense(db: DatabaseClient, expenseSourceId: string) {
  unmatchFromOthers(db, "expense", expenseSourceId);
  const txs = db
    .select()
    .from(bankTransactions)
    .where(eq(bankTransactions.matchedExpenseSourceId, expenseSourceId))
    .all();
  for (const tx of txs) {
    assertBankMatchUnlocked(db, tx);
    const raw = isRecord(tx.rawJson) ? tx.rawJson : {};
    db.update(bankTransactions)
      .set({
        matchedExpenseSourceId: null,
        status: "unmatched",
        rawJson: { ...raw, deletedExpenseSourceId: expenseSourceId },
      })
      .where(eq(bankTransactions.sourceId, tx.sourceId))
      .run();
  }
}

/**
 * A deleted payment, other income or bill payment no longer accounts for the bank line matched to it: the line
 * goes back to unmatched, so Banking offers "Add as income" or a new match again (#362). (A line in
 * a finished reconciliation refuses the delete before this, in assertRecordDeletable.)
 */
function unmatchDeletedRecord(db: DatabaseClient, matchType: string, sourceId: string) {
  unmatchFromOthers(db, matchType, sourceId);
  const matched = db
    .select({ id: bankTransactionMatches.bankTransactionSourceId })
    .from(bankTransactionMatches)
    .where(
      and(
        eq(bankTransactionMatches.matchType, matchType),
        eq(bankTransactionMatches.matchSourceId, sourceId),
      ),
    )
    .all();
  for (const m of matched) {
    assertTransactionUnlocked(db, "bankTransactions", m.id);
    db.delete(bankTransactionMatches)
      .where(eq(bankTransactionMatches.bankTransactionSourceId, m.id))
      .run();
    const tx = db
      .select({ rawJson: bankTransactions.rawJson })
      .from(bankTransactions)
      .where(eq(bankTransactions.sourceId, m.id))
      .get();
    // Remember what the line was matched to, so restoring the record can match it back (#437).
    const raw = isRecord(tx?.rawJson) ? tx.rawJson : {};
    db.update(bankTransactions)
      .set({
        status: "unmatched",
        rawJson: { ...raw, deletedMatch: { matchType, matchSourceId: sourceId } },
      })
      .where(eq(bankTransactions.sourceId, m.id))
      .run();
  }
}

/**
 * Restoring a deleted payment, other income or bill payment matches it back to the bank line it was matched to
 * when it was deleted, as restoring an expense does, if that line is still unmatched (#437).
 */
function rematchRestoredRecord(db: DatabaseClient, matchType: string, sourceId: string) {
  const txs = db
    .select()
    .from(bankTransactions)
    .where(
      and(
        isNull(bankTransactions.matchedExpenseSourceId),
        sql`json_extract(${bankTransactions.rawJson}, '$.deletedMatch.matchType') = ${matchType}`,
        sql`json_extract(${bankTransactions.rawJson}, '$.deletedMatch.matchSourceId') = ${sourceId}`,
      ),
    )
    .all();
  for (const tx of txs) {
    const raw = isRecord(tx.rawJson) ? { ...tx.rawJson } : {};
    delete raw.deletedMatch;
    // A dead one-way transfer link isn't a match to leave alone.
    dropOneWayTransfer(db, tx.sourceId);
    const other = db
      .select({ id: bankTransactionMatches.bankTransactionSourceId })
      .from(bankTransactionMatches)
      .where(eq(bankTransactionMatches.bankTransactionSourceId, tx.sourceId))
      .get();
    // Matched to something else since: leave it alone.
    if (other) continue;
    assertBankMatchUnlocked(db, tx);
    db.insert(bankTransactionMatches)
      .values({
        bankTransactionSourceId: tx.sourceId,
        matchType,
        matchSourceId: sourceId,
        createdAt: new Date().toISOString(),
      })
      .run();
    db.update(bankTransactions)
      .set({ status: "matched", rawJson: raw })
      .where(eq(bankTransactions.sourceId, tx.sourceId))
      .run();
  }
}

/**
 * Why a deleted expense can't come back: it was marked as a bill payment (#303) whose payment is
 * still recorded, so restoring it would count the purchase twice. Null when it can.
 */
function expensePaidAsBillProblem(
  db: DatabaseClient,
  existing: Record<string, unknown>,
): string | null {
  const paidAs = isRecord(existing.rawJson) ? str(existing.rawJson.bill_payment_source_id) : null;
  if (!paidAs) return null;
  const payment = db.select().from(billPayments).where(eq(billPayments.sourceId, paidAs)).get();
  if (!payment || payment.visibilityState === 1) return null;
  return "This expense was marked as a bill payment. Delete that payment on the bill to bring the expense back.";
}

/** Restoring a deleted expense matches it back to the bank transaction it came from, if still free. */
function rematchRestoredExpense(db: DatabaseClient, expenseSourceId: string) {
  const txs = db
    .select()
    .from(bankTransactions)
    .where(
      and(
        isNull(bankTransactions.matchedExpenseSourceId),
        sql`json_extract(${bankTransactions.rawJson}, '$.deletedExpenseSourceId') = ${expenseSourceId}`,
      ),
    )
    .all();
  for (const tx of txs) {
    dropOneWayTransfer(db, tx.sourceId);
    const other = db
      .select({ id: bankTransactionMatches.bankTransactionSourceId })
      .from(bankTransactionMatches)
      .where(eq(bankTransactionMatches.bankTransactionSourceId, tx.sourceId))
      .get();
    if (other) continue;
    assertBankMatchUnlocked(db, tx);
    const raw = isRecord(tx.rawJson) ? { ...tx.rawJson } : {};
    delete raw.deletedExpenseSourceId;
    db.update(bankTransactions)
      .set({ matchedExpenseSourceId: expenseSourceId, status: "imported", rawJson: raw })
      .where(eq(bankTransactions.sourceId, tx.sourceId))
      .run();
  }
}

/** Transactional entry point: every statement of the write commits or rolls back together. */
export function deleteTypedResource(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  lookup?: ResourceLookupOptions,
) {
  return inTransaction(db, () => {
    const res = deleteTypedResourceImpl(db, resource, sourceId, lookup);
    afterInventoryWrite(db, resource, sourceId);
    afterRecurringWrite(db, resource, sourceId);
    return res;
  });
}

function deleteTypedResourceImpl(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  lookup?: ResourceLookupOptions,
) {
  const existing = getResource(db, resource, sourceId, lookup) as
    | Record<string, unknown>
    | undefined;
  assertRecordDeletable(db, resource, sourceId);
  const nowFb = fbTimestamp();

  switch (resource) {
    case "clients":
      return db
        .update(clients)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(clients.sourceId, sourceId))
        .run();
    case "invoices": {
      const paid = db
        .select({ gateway: payments.gateway, fromCredit: payments.fromCredit })
        .from(payments)
        .where(
          and(
            eq(payments.invoiceSourceId, sourceId),
            sql`coalesce(${payments.visibilityState}, 0) <> 1`,
          ),
        )
        .all();
      if (paid.some((p) => onlinePaymentGateway(p)))
        throw httpError(
          409,
          "This invoice was paid online, and online payments can't be deleted. Archive the invoice instead, or refund the payment.",
        );
      if (paid.length > 0)
        throw httpError(
          409,
          "This invoice has payments recorded. Delete the payments first, or archive the invoice instead.",
        );
      const billedProjects = projectsOnInvoice(db, sourceId);
      const res = db
        .update(invoices)
        .set({ visibilityState: 1, status: "deleted", updatedAt: nowFb })
        .where(eq(invoices.sourceId, sourceId))
        .run();
      if (existing?.clientSourceId) recomputeClientBalances(db, String(existing.clientSourceId));
      // The time this invoice billed is unbilled again, so it can go on another invoice.
      const released = db
        .select({ id: timeEntries.sourceId })
        .from(timeEntries)
        .where(eq(timeEntries.invoiceSourceId, sourceId))
        .all();
      releaseTimeEntries(
        db,
        released.map((r) => r.id),
      );
      // Billed amounts (flat-rate lines too) drop this invoice.
      for (const pid of billedProjects) recomputeProjectTotals(db, pid);
      releaseInvoicedExpenses(db, sourceId);
      // The estimate it was converted from can be converted again (FreshBooks: "delete the converted
      // invoice first and then re-convert the estimate").
      if (existing?.estimateSourceId)
        unlinkConvertedEstimate(db, String(existing.estimateSourceId), sourceId);
      return res;
    }
    case "estimates":
      return db
        .update(estimates)
        .set({ visibilityState: 1, status: "deleted", updatedAt: nowFb })
        .where(eq(estimates.sourceId, sourceId))
        .run();
    case "payments": {
      // An online (Stripe or PayPal) payment is money the gateway took: deleting it would reopen the
      // invoice for payment again while the money stays with the business. FreshBooks only lets
      // online payments be refunded, never deleted.
      const gateway = existing ? onlinePaymentGateway(existing) : null;
      if (gateway)
        throw httpError(
          409,
          `This payment was made online through ${gateway}, so it can't be deleted. To give money back, refund it.`,
        );
      const res = db
        .update(payments)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(payments.sourceId, sourceId))
        .run();
      unmatchDeletedRecord(db, "payment", sourceId);
      if (existing?.creditNoteSourceId)
        recomputeCreditNoteBalance(db, String(existing.creditNoteSourceId));
      if (existing?.invoiceSourceId) recomputeInvoiceBalances(db, String(existing.invoiceSourceId));
      else if (existing?.clientSourceId)
        recomputeClientBalances(db, String(existing.clientSourceId));
      return res;
    }
    case "expenses": {
      const res = db
        .update(expenses)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(expenses.sourceId, sourceId))
        .run();
      unmatchDeletedExpense(db, sourceId);
      return res;
    }
    case "expenseCategories": {
      // A category still used by expenses can't be deleted (their reports would lose it): hide it
      // or move the expenses to another category first.
      const used = db
        .select({ n: sql<number>`count(*)` })
        .from(expenses)
        .where(
          and(
            eq(expenses.categorySourceId, sourceId),
            sql`coalesce(${expenses.visibilityState}, 0) <> 1`,
          ),
        )
        .get();
      const count = Number(used?.n ?? 0);
      if (count > 0) {
        throw httpError(
          409,
          `${count} expense${count === 1 ? " uses" : "s use"} this category. Move ${count === 1 ? "it" : "them"} to another category first, or hide the category instead.`,
        );
      }
      return db
        .update(expenseCategories)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(expenseCategories.sourceId, sourceId))
        .run();
    }
    case "items":
      return db
        .update(items)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(items.sourceId, sourceId))
        .run();
    case "taxes": {
      // Soft-archive so Sales Tax Summary and account mapping keep the tax's registration number
      // and rate for historical transactions (#998).
      const row = db.select().from(taxes).where(eq(taxes.sourceId, sourceId)).get();
      if (!row) return { changes: 0 };
      const raw = isRecord(row.rawJson)
        ? { ...row.rawJson, vis_state: 1, updated: nowFb }
        : { vis_state: 1, updated: nowFb };
      return db
        .update(taxes)
        .set({ visibilityState: 1, updatedAt: nowFb, rawJson: raw })
        .where(eq(taxes.sourceId, sourceId))
        .run();
    }
    case "projects": {
      // Soft delete: it shows in the deleted view and can be restored (visibilityState 0).
      const row = db.select().from(projects).where(eq(projects.sourceId, sourceId)).get();
      const raw = isRecord(row?.rawJson) ? { ...row!.rawJson, vis_state: 1 } : { vis_state: 1 };
      return db
        .update(projects)
        .set({ active: false, updatedAt: nowFb, rawJson: raw })
        .where(eq(projects.sourceId, sourceId))
        .run();
    }
    case "services":
      return db
        .update(services)
        .set({ visibilityState: 1 })
        .where(eq(services.sourceId, sourceId))
        .run();
    case "tasks":
      return db.update(tasks).set({ visibilityState: 1 }).where(eq(tasks.sourceId, sourceId)).run();
    case "timeEntries": {
      // Retainer time can be deleted: it only gives its hours back to the period. Not once the
      // period's excess hours are invoiced: that invoice bills this time (#275).
      const excessInvoiceId = existing ? lockedRetainerExcessInvoice(db, existing) : null;
      if (excessInvoiceId)
        throw httpError(
          409,
          `This time's retainer period has its excess hours billed on invoice ${invoiceLabel(db, excessInvoiceId)}. Delete that invoice before deleting it.`,
        );
      if (existing?.billed && !isRetainerTime(existing)) {
        const invoiceId = existing.invoiceSourceId as string | null;
        const inv = invoiceId
          ? db
              .select({ v: invoices.visibilityState })
              .from(invoices)
              .where(eq(invoices.sourceId, invoiceId))
              .get()
          : undefined;
        throw httpError(
          409,
          inv && Number(inv.v ?? 0) !== 1
            ? `This time is billed on invoice ${invoiceLabel(db, invoiceId)}. Remove it from the invoice (or delete the invoice) before deleting it.`
            : "This time is marked billed. Mark it unbilled before deleting it.",
        );
      }
      const res = db.delete(timeEntries).where(eq(timeEntries.sourceId, sourceId)).run();
      if (existing?.projectSourceId) recomputeProjectTotals(db, String(existing.projectSourceId));
      return res;
    }
    case "bills": {
      deleteBillPayments(db, sourceId);
      return db.update(bills).set({ visibilityState: 1 }).where(eq(bills.sourceId, sourceId)).run();
    }
    case "billPayments": {
      if (existing?.billSourceId) ensureBillPaidElsewhere(db, String(existing.billSourceId));
      const res = db
        .update(billPayments)
        .set({ visibilityState: 1 })
        .where(eq(billPayments.sourceId, sourceId))
        .run();
      unmatchDeletedRecord(db, "bill_payment", sourceId);
      // The bill is owed again: paid, outstanding and status follow the payments it has left.
      if (existing?.billSourceId) recomputeBillPaid(db, String(existing.billSourceId));
      return res;
    }
    case "billVendors":
      return db
        .update(billVendors)
        .set({ visibilityState: 1 })
        .where(eq(billVendors.sourceId, sourceId))
        .run();
    case "creditNotes": {
      const cnRow = db.select().from(creditNotes).where(eq(creditNotes.sourceId, sourceId)).get();
      const linkedInvoice = cnRow ? overpaymentInvoiceSourceId(cnRow) : null;
      if (
        cnRow &&
        linkedInvoice &&
        (cnRow.visibilityState ?? 0) !== 1 &&
        !(isRecord(cnRow.rawJson) && cnRow.rawJson.overpayment_source === "freshbooks")
      ) {
        throw httpError(
          409,
          `This credit is the overpayment on invoice #${invoiceLabel(db, linkedInvoice)}. Delete or edit the payment on that invoice instead, or refund the credit.`,
        );
      }
      // Applied or refunded credit can't disappear from under its payments (#232).
      if (cnRow) assertCreditCoversUse(db, cnRow, 0, "delete");
      const res = db
        .update(creditNotes)
        .set({ visibilityState: 1 })
        .where(eq(creditNotes.sourceId, sourceId))
        .run();
      if (existing?.clientSourceId) recomputeClientBalances(db, String(existing.clientSourceId));
      return res;
    }
    case "otherIncome":
    case "otherIncomes": {
      const res = db
        .update(otherIncomes)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(otherIncomes.sourceId, sourceId))
        .run();
      unmatchDeletedRecord(db, "other_income", sourceId);
      return res;
    }
    case "checkoutLinks":
      return db
        .update(checkoutLinks)
        .set({ visibilityState: 1, active: false })
        .where(eq(checkoutLinks.sourceId, sourceId))
        .run();
    case "invoiceProfiles":
    case "recurringProfiles":
      return db
        .update(recurringProfiles)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(recurringProfiles.sourceId, sourceId))
        .run();
    case "retainers":
      return db
        .update(retainers)
        .set({ visibilityState: 1, updatedAt: nowFb })
        .where(eq(retainers.sourceId, sourceId))
        .run();
    case "manualJournalEntries": {
      // The entry's ledger lines go too, so it stops affecting every report.
      db.delete(journalEntryDetails)
        .where(
          and(
            eq(journalEntryDetails.entryId, sourceId),
            eq(journalEntryDetails.detailType, "manual"),
          ),
        )
        .run();
      return db
        .update(manualJournalEntries)
        .set({ visibilityState: 1 })
        .where(eq(manualJournalEntries.sourceId, sourceId))
        .run();
    }
    case "journalEntryAccounts":
    case "journalEntrySubAccounts": {
      // Only an account nothing uses can go; one with transactions is archived instead.
      const isSub = resource === "journalEntrySubAccounts";
      if (!isSub && existing && !existing.custom)
        throw httpError(409, "Built-in accounts can't be deleted.");
      const blocker = deleteBlocker(accountUsage(db, sourceId, isSub ? "sub" : "account"));
      if (blocker)
        throw httpError(
          409,
          `This ${isSub ? "sub-account" : "account"} can't be deleted. ${blocker}`,
        );
      return isSub
        ? db
            .delete(journalEntrySubAccounts)
            .where(eq(journalEntrySubAccounts.sourceId, sourceId))
            .run()
        : db.delete(journalEntryAccounts).where(eq(journalEntryAccounts.sourceId, sourceId)).run();
    }
    case "clientContacts": {
      // Contacts have no archive state: deleting one removes only that resolved row, as in FreshBooks.
      if (!existing) return { changes: 0 };
      return db
        .delete(clientContacts)
        .where(eq(clientContacts.id, Number(existing.id)))
        .run();
    }
    default:
      return db
        .update(businessResources)
        .set({ status: "deleted", visibilityState: 1, updatedAt: nowFb })
        .where(
          and(eq(businessResources.endpointId, resource), eq(businessResources.sourceId, sourceId)),
        )
        .run();
  }
}

/**
 * A time entry typed as a start and end time (`startTime`, `endTime`, optional `date`): the same
 * entry as a start timestamp (`startedAt`, local time) and a `duration` in seconds. Other bodies are
 * returned unchanged.
 */
function withStartEndTimes(body: Body, fallbackDate: string): Body {
  const start = body.startTime ?? body.start_time;
  const end = body.endTime ?? body.end_time;
  if (start === undefined && end === undefined) return body;
  const dateIn = str(body.date ?? body.startedAt ?? body.started_at) ?? fallbackDate;
  const out = startEndToEntry(dateIn.slice(0, 10), start, end);
  if ("error" in out) throw httpError(400, out.error);
  const {
    startTime: _s,
    start_time: _s2,
    endTime: _e,
    end_time: _e2,
    date: _d,
    started_at: _sa,
    hours: _h,
    ...rest
  } = body;
  return { ...rest, startedAt: out.startedAt, duration: out.duration };
}

/** Refuses a time entry's new start that isn't a date: no day, month or date range would list the entry. */
function assertEntryStart(value: string): void {
  if (isEntryStart(value)) return;
  throw httpError(
    400,
    /^\d{4}-\d{2}-\d{2}/.test(value) && !isRealIsoDay(value)
      ? invalidDateMessage(value)
      : "Date must be YYYY-MM-DD or an ISO timestamp",
  );
}

/**
 * A time entry's seconds as they're saved: whole minutes, so entries add up to their totals and
 * invoices. Seconds already stored (an import, or older time) stay until the time changes.
 */
function savedDuration(seconds: number, stored: number | null = null): number {
  const s = Math.round(seconds);
  return s > 0 && s !== stored ? timerMinuteSeconds(s) : s;
}

// ----------------------------------------------------------------------------
// Invoicing time and retainers
// ----------------------------------------------------------------------------

type ActionResult = { ok: boolean; error?: string; [key: string]: unknown };

/**
 * generate_invoice on time entries or a project: bills unbilled, billable, logged time with the shared
 * rate rule (src/shared/time-rates.ts), one line per entry (hours to 6 decimals x rate), and each
 * flat-rate project once at its fixed price (the line lists that project's time). `preview: true`
 * returns the lines without creating anything.
 * Body: timeEntryIds | clientSourceId | projectSourceId, rate (overrides hourly rates), rebill (bill a
 * flat-rate project that was already billed again), currencyCode, preview, extraLines (more invoice
 * lines for the same invoice, e.g. the project's billable expenses; they can't list time).
 */
function generateInvoiceFromTime(
  db: DatabaseClient,
  resource: string,
  sourceId: string,
  body: Body,
  today: string,
  canSeeClient?: ((clientSourceId: string | null) => boolean) | null,
): ActionResult {
  const format = timeInvoiceFormat(body.format);
  if (!format)
    return {
      ok: false,
      error: "Invoice format must be detailed, grouped or simple",
    };
  const rawIds = body.timeEntryIds ?? body.sourceIds;
  const targetIds = Array.isArray(rawIds)
    ? (rawIds as unknown[]).map(String)
    : resource === "timeEntries" && sourceId && sourceId !== "all" && sourceId !== "new"
      ? [sourceId]
      : [];
  const projectFilter = resource === "projects" ? sourceId : str(body.projectSourceId);
  const clientFilter = str(body.clientSourceId);
  // Time Tracking → Generate Invoice's review step (FreshBooks: Review Unbilled Time): a date range
  // and the projects to include ("" = time with no project). Ignored for time picked by id.
  const range = timeInvoiceRange(body);
  if (typeof range === "string") return { ok: false, error: range };
  const projectSet = Array.isArray(body.projectSourceIds)
    ? new Set((body.projectSourceIds as unknown[]).map((v) => (v == null ? "" : String(v).trim())))
    : null;
  const rates = timeRateResolver(db);
  const clientOf = (te: { clientSourceId: string | null; projectSourceId: string | null }) =>
    te.clientSourceId ?? rates.project(te.projectSourceId)?.clientSourceId ?? null;

  const allTe = db
    .select()
    .from(timeEntries)
    .orderBy(asc(timeEntries.startedAt), asc(timeEntries.id))
    .all();
  // Only time that can be billed: not billed already (never twice), billable, logged (not a running
  // timer). This applies to explicit ids too.
  const billable = (t: (typeof allTe)[number]) =>
    !t.billed && t.billable !== false && !t.activeTimer && num(t.duration) > 0;
  const selected =
    targetIds.length > 0
      ? allTe.filter((t) => targetIds.includes(t.sourceId) && billable(t))
      : allTe.filter(
          (t) =>
            billable(t) &&
            (!canSeeClient || canSeeClient(clientOf(t))) &&
            (!clientFilter || clientOf(t) === clientFilter) &&
            (!projectFilter || t.projectSourceId === projectFilter) &&
            (!projectSet || projectSet.has(t.projectSourceId ?? "")) &&
            inTimeInvoiceRange(entryDate(t), range),
        );
  if (targetIds.length > 0 && selected.length < targetIds.length) {
    const skipped = targetIds.length - selected.length;
    if (selected.length === 0) {
      return {
        ok: false,
        error:
          "None of the selected time can be invoiced: it is already billed, non-billable or still running.",
      };
    }
    if (!body.preview && body.skipUnbillable !== true) {
      return {
        ok: false,
        error: `${skipped} of the selected time ${skipped === 1 ? "entry is" : "entries are"} already billed, non-billable or still running. Deselect ${skipped === 1 ? "it" : "them"} and try again.`,
      };
    }
  }

  // Flat-rate projects bill their fixed price once; hourly time bills per entry.
  const flatIds = new Set<string>();
  for (const te of selected)
    if (te.projectSourceId && rates.rateFor(te).source === "flat") flatIds.add(te.projectSourceId);
  const filterProject = projectFilter ? rates.project(projectFilter) : undefined;
  if (projectFilter && !filterProject) return { ok: false, error: "Project not found" };
  if (filterProject && isFlatRateProject(filterProject) && targetIds.length === 0)
    flatIds.add(filterProject.sourceId);
  // A recurring template's unbilled time and expenses line (unbilledTimeLinesForClient) only pulls
  // what is there to bill without review: logged time, never a flat price with no time (#313), and
  // a project it can't price is left out rather than stopping all of the client's time.
  const unbilledLine = body.preview === true && body.unbilledLine === true;
  // A client's flat-rate projects with no unbilled time (or the ones picked in projectSourceIds) bill
  // their price too, as one invoiced from its own page does (#242).
  if (targetIds.length === 0 && !projectFilter && (clientFilter || projectSet) && !unbilledLine) {
    for (const p of flatProjectsWithoutTime(db)) {
      if (canSeeClient && !canSeeClient(p.clientSourceId)) continue;
      if (clientFilter && p.clientSourceId !== clientFilter) continue;
      if (projectSet && !projectSet.has(p.sourceId)) continue;
      flatIds.add(p.sourceId);
    }
  }

  const extraLines = (Array.isArray(body.extraLines) ? (body.extraLines as unknown[]) : [])
    .filter(isRecord)
    .map(
      ({ modernTimeEntries: _t, modern_time_entries: _u, modernTimeEntriesJson: _v, ...l }) => l,
    );
  if (selected.length === 0 && flatIds.size === 0 && extraLines.length === 0) {
    return { ok: false, error: "No unbilled time entries selected to generate invoice" };
  }

  const clientIds = new Set<string>();
  for (const te of selected) {
    const c = clientOf(te);
    if (c) clientIds.add(c);
  }
  for (const pid of flatIds) {
    const c = rates.project(pid)?.clientSourceId;
    if (c) clientIds.add(c);
  }
  if (clientFilter) clientIds.add(clientFilter);
  // A project's invoice is for the project's client, also when it bills only expenses (#343).
  if (clientIds.size === 0 && filterProject?.clientSourceId)
    clientIds.add(filterProject.clientSourceId);
  if (clientIds.size > 1) {
    return {
      ok: false,
      error: "The selected time belongs to more than one client. Invoice one client at a time.",
    };
  }
  const clientSourceId = Array.from(clientIds)[0] ?? null;
  if (clientSourceId && canSeeClient && !canSeeClient(clientSourceId))
    throw httpError(404, "Client not found");
  const client = clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get()
    : undefined;
  // The invoice's currency: its lines round as it does (whole yen, fils for KWD, #616).
  const currencyCode =
    str(body.currencyCode) ?? client?.currencyCode ?? loadReportBusinessInfo(db).baseCurrency;

  // An override rate is an hourly rate: whole cents, like every hourly rate (HOURLY_RATE_DECIMALS).
  const explicitRate = normalizeHourlyRate(num(body.rate)) || null;
  const hourlyAll = selected.filter(
    (te) => !(te.projectSourceId && flatIds.has(te.projectSourceId)),
  );
  const unrated = hourlyAll.filter((te) => rates.rateFor(te, explicitRate).rate <= 0);
  // A preview with skipUnrated (the invoice editor's list of unbilled time) leaves time without a
  // rate out and counts it, so the rest can still be picked.
  const skipUnrated = body.preview === true && body.skipUnrated === true;
  const hourly = skipUnrated ? hourlyAll.filter((te) => !unrated.includes(te)) : hourlyAll;
  if (unrated.length > 0 && !skipUnrated) {
    return {
      ok: false,
      error: `No hourly rate is set for ${unrated.length} time ${unrated.length === 1 ? "entry" : "entries"}. ${noRateAdvice(
        unrated.map((te) => rates.currencyOf(te)),
        rates.baseCurrency,
      )}`,
    };
  }

  const svcNames = new Map(
    db
      .select()
      .from(services)
      .all()
      .map((sv) => [sv.sourceId, sv.name ?? ""]),
  );
  const taskNames = new Map(
    format === "grouped"
      ? db
          .select({ sourceId: tasks.sourceId, name: tasks.name })
          .from(tasks)
          .all()
          .map((t) => [t.sourceId, t.name ?? ""])
      : [],
  );
  type GenLine = {
    name: string;
    description: string;
    qty: number;
    unitCost: number;
    amount: number;
    modernTimeEntries: string[];
    projectSourceId: string | null;
    rateSource: string;
    flatRate?: "full" | "rest";
  };
  const lines: GenLine[] = [];
  const alreadyBilled: Array<{
    projectSourceId: string;
    title: string;
    billedAmount: string;
    /** The currency it was billed in (another one than the invoice's after a currency change). */
    currencyCode: string;
  }> = [];
  const unpriced: Array<{ projectSourceId: string; title: string }> = [];
  for (const pid of flatIds) {
    const p = rates.project(pid)!;
    const price = num(p.fixedPriceAmount ?? p.flatRate);
    if (!(price > 0) && unbilledLine) {
      unpriced.push({ projectSourceId: pid, title: p.title ?? "" });
      continue;
    }
    if (!(price > 0))
      return {
        ok: false,
        error: `Set a flat-rate price on "${p.title ?? "the project"}" before invoicing it.`,
      };
    // Billed before: the rest of the price when its invoices bill less than it (the price was
    // raised, or the project was hourly before), else only on "Bill it again" (rebill) (#343).
    // Only invoices in this invoice's currency count: billing in another currency (the project
    // moved to a client in another currency) isn't taken off the price, and is noted (#660).
    const billing = flatProjectBilling(p, currencyCode);
    const balance = billing.balance;
    const partly = !billing.billedInFull && billing.billed > 0 && body.rebill !== true;
    if (billing.billedInFull && body.rebill !== true) {
      alreadyBilled.push({
        projectSourceId: pid,
        title: p.title ?? "",
        billedAmount: fromThousandths(toThousandths(billing.billedInFull.amount)),
        currencyCode: billing.billedInFull.currency,
      });
      continue;
    }
    const lineAmount = partly ? balance : price;
    // Partial billing in another currency, noted (not on Bill it again, which bills it in full).
    const elsewhere = (billing.billedInFull ? [] : billing.billedElsewhere)
      .map(
        (b) =>
          `${fromThousandths(toThousandths(b.amount))} ${b.currency} billed before in another currency, not subtracted`,
      )
      .join("; ");
    const description = partly
      ? `Flat-rate project: the rest of ${fromThousandths(toThousandths(price))} (${fromThousandths(toThousandths(billing.billed))} billed before)`
      : "Flat-rate project";
    lines.push({
      name: p.title || "Flat-rate project",
      description: elsewhere ? `${description} (${elsewhere})` : description,
      qty: 1,
      unitCost: lineAmount,
      amount: lineAmountIn(1, lineAmount, currencyCode),
      // The fixed price covers all of the project's unbilled time, whatever the date range: link it
      // so it is billed too and isn't offered again at $0 (#242).
      modernTimeEntries: allTe
        .filter((te) => te.projectSourceId === pid && billable(te))
        .map((te) => te.sourceId),
      projectSourceId: pid,
      rateSource: "flat",
      flatRate: partly ? "rest" : "full",
    });
  }
  // Detailed: a line per entry. Grouped: a line per project and service (or task). Simple: a line per
  // project (src/shared/time-invoice-lines.ts).
  const dayFormat = getBusinessProfile(db);
  const genLines: GenLine[] = [
    ...lines,
    ...timeInvoiceLines(
      format,
      hourly.map((te) => {
        const { rate, source } = rates.rateFor(te, explicitRate);
        const svc =
          (te.serviceSourceId ? svcNames.get(te.serviceSourceId) : "") ||
          (format === "grouped" && te.taskSourceId ? taskNames.get(te.taskSourceId) : "") ||
          "";
        // Settings → Time Tracking → Round time: each entry is billed rounded up.
        const dur = rates.billedSeconds(Number(te.duration ?? 0));
        return {
          sourceId: te.sourceId,
          projectSourceId: te.projectSourceId ?? null,
          projectTitle: rates.project(te.projectSourceId)?.title ?? "",
          groupKey: te.serviceSourceId ?? `task:${te.taskSourceId ?? ""}`,
          serviceName: svc,
          rate,
          rateSource: source,
          hours: entryHours(dur),
          date: entryDate(te),
          note: te.note ?? "",
        };
      }),
      currencyCode,
      // Dates in the line text in the business's date format (#692).
      (iso) => formatBusinessDate(iso, dayFormat.locale || "en-US", dayFormat.dateFormat),
    ).map(({ hours: _h, ...l }) => l),
  ];

  // In thousandths: exact for cents, fils and whole yen.
  const total = fromMinor(
    genLines.reduce((sum, l) => sum + toMinor(l.amount, 3), 0),
    3,
  );

  if (body.preview === true) {
    return {
      ok: true,
      preview: {
        clientSourceId,
        currencyCode,
        format,
        lines: genLines,
        total,
        entriesCount: genLines.reduce((n, l) => n + l.modernTimeEntries.length, 0),
        alreadyBilled,
        // The other lines the invoice would get (a project's or client's billable expenses).
        extraLines,
        unratedCount: skipUnrated ? unrated.length : 0,
        ...(skipUnrated && unrated.length
          ? {
              unratedAdvice: noRateAdvice(
                unrated.map((te) => rates.currencyOf(te)),
                rates.baseCurrency,
              ),
            }
          : {}),
        // Flat-rate projects with no price, left out of an unbilled line with their time.
        unpricedProjects: unpriced,
      },
    };
  }
  // Create sends the time and expenses the preview showed (expectTimeEntryIds / expectExpenseIds):
  // when they changed since (time logged, billed elsewhere or edited), refuse rather than bill
  // something else than what was reviewed (#242).
  const sameIds = (expected: unknown, actual: string[]) =>
    !Array.isArray(expected) ||
    [...new Set(expected.map(String))].sort().join("\u0000") ===
      [...new Set(actual)].sort().join("\u0000");
  if (
    !sameIds(
      body.expectTimeEntryIds,
      genLines.flatMap((l) => l.modernTimeEntries),
    ) ||
    !sameIds(
      body.expectExpenseIds,
      extraLines.map((l) => str(l.expenseSourceId)).filter((id): id is string => Boolean(id)),
    )
  )
    throw httpError(
      409,
      "The unbilled time or expenses changed since the preview. Check the preview again, then create the invoice.",
    );
  if (alreadyBilled.length > 0) {
    const a = alreadyBilled[0];
    return {
      ok: false,
      code: "already_billed",
      alreadyBilled,
      error: `"${a.title}" is a flat-rate project that was already billed ${a.billedAmount} ${a.currencyCode}. Send rebill: true to bill the full flat rate again.`,
    };
  }
  if (genLines.length === 0 && extraLines.length === 0)
    return { ok: false, error: "No unbilled time entries selected to generate invoice" };

  // The invoice belongs to the project when everything on it is one project's (Generate Invoice from
  // a project page, or one project picked), and is described by the projects it bills rather than
  // by its first line.
  const lineProjects = new Set(genLines.map((l) => l.projectSourceId ?? ""));
  const candidateProject =
    projectFilter ??
    (lineProjects.size === 1 && !lineProjects.has("") && projectSet?.size === 1
      ? [...lineProjects][0]
      : null);
  const projectClient = candidateProject ? rates.project(candidateProject)?.clientSourceId : null;
  const onlyProject =
    candidateProject && (!projectClient || projectClient === clientSourceId)
      ? candidateProject
      : null;
  const projectTitles = [...lineProjects]
    .filter(Boolean)
    .map((pid) => rates.project(pid)?.title ?? "")
    .filter(Boolean);
  // Bill it again: the project's billed-in-full mark is cleared, and this invoice sets it again in
  // its currency (recomputeProjectTotals, #660).
  if (body.rebill === true)
    for (const l of genLines) {
      if (l.rateSource !== "flat" || !l.projectSourceId) continue;
      const proj = rates.project(l.projectSourceId);
      const raw = proj && isRecord(proj.rawJson) ? proj.rawJson : null;
      if (raw && raw.billed_in_full)
        db.update(projects)
          .set({ rawJson: { ...raw, billed_in_full: null } })
          .where(eq(projects.sourceId, l.projectSourceId))
          .run();
    }
  const newInvoice = createTypedResource(db, "invoices", {
    clientSourceId,
    currencyCode,
    ...(onlyProject ? { projectSourceId: onlyProject } : {}),
    description:
      str(body.description) ??
      (projectTitles.length ? projectTitles.join(", ") : "Billable time and expenses"),
    createDate: today,
    // The client's payment terms, else the business's (#735), unless the request sets a due date.
    dueDate: str(body.dueDate ?? body.due_date) ?? termsDueDate(db, clientSourceId, today),
    status: "draft",
    lines: [...genLines.map(({ amount: _a, rateSource: _r, ...l }) => l), ...extraLines],
  }) as Record<string, unknown>;

  return { ok: true, data: newInvoice, invoiceSourceId: String(newInvoice.sourceId) };
}

/**
 * A client's unbilled billable time through `through` (YYYY-MM-DD), as invoice lines: what
 * generate_invoice would bill (the shared rate rule, flat-rate projects once, the chosen format).
 * For a recurring template's "unbilled time and expenses" line (src/server/recurring/recurring.ts),
 * which pulls them onto each invoice it makes, so only logged time is billed (FreshBooks: "any
 * available unbilled time entries"): a flat-rate project with no time isn't billed its price (#313).
 * Time that can't be priced (no hourly rate, or a flat-rate project without a price) is left out,
 * and `skipped` says why, so the owner can fix it; the rest of the client's time is still billed.
 */
export function unbilledTimeLinesForClient(
  db: DatabaseClient,
  opts: { clientSourceId: string; currencyCode: string; format: string; through: string },
): { lines: Array<Record<string, unknown>>; skipped: string[] } {
  const res = generateInvoiceFromTime(
    db,
    "timeEntries",
    "all",
    {
      clientSourceId: opts.clientSourceId,
      currencyCode: opts.currencyCode,
      format: opts.format,
      dateTo: opts.through,
      preview: true,
      skipUnrated: true,
      unbilledLine: true,
    },
    opts.through,
  );
  const preview = isRecord(res.preview) ? res.preview : null;
  if (!res.ok || !preview || !Array.isArray(preview.lines)) {
    // "No unbilled time entries" is the normal empty case; anything else is worth telling.
    const error = typeof res.error === "string" ? res.error : "";
    return { lines: [], skipped: error && !/^No unbilled time/.test(error) ? [error] : [] };
  }
  const skipped: string[] = [];
  for (const p of (preview.unpricedProjects ?? []) as Array<{ title: string }>)
    skipped.push(
      `Time on "${p.title || "a flat-rate project"}" was left off: set a flat-rate price on the project to bill it.`,
    );
  const unrated = Number(preview.unratedCount ?? 0);
  if (unrated > 0)
    skipped.push(
      `${unrated} time ${unrated === 1 ? "entry was" : "entries were"} left off: no hourly rate is set. ${
        typeof preview.unratedAdvice === "string"
          ? preview.unratedAdvice
          : "Set a rate on the project, service or team member, or a default hourly rate in Settings."
      }`,
    );
  return {
    lines: (preview.lines as Array<Record<string, unknown>>).map(
      ({ amount: _a, rateSource: _r, ...line }) => line,
    ),
    skipped,
  };
}

/**
 * A project moved to another client takes its time and unbilled expenses with it (#343). FreshBooks:
 * "Both billed and unbilled time entries will be reassigned to the new client", while invoices
 * already sent stay with the original client, so time on an invoice stays too. Retainer time is
 * applied again (to the new client's retainer when the project applies its time to one, else it
 * bills by the hour), except time in a period whose excess hours are already invoiced, which is
 * locked. Expenses that are still unbilled and were the old client's move with the project, except
 * ones in another currency than the new client's: the new client's invoices can't bill them, so
 * they stay with the old client, who can still invoice them (#660). A project made internal (no
 * client) bills nobody, so its unbilled expenses and unbilled billable time stay with the old client
 * too (#660). Returns what stayed.
 */
function moveProjectToClient(
  db: DatabaseClient,
  projectSourceId: string,
  fromClient: string | null,
  toClient: string | null,
): KeptWithPreviousClient {
  const toInternal = Boolean(fromClient) && !toClient;
  const keptTime: KeptWithPreviousClient["time"] = [];
  const entries = db
    .select()
    .from(timeEntries)
    .where(eq(timeEntries.projectSourceId, projectSourceId))
    .all();
  for (const te of entries) {
    if (te.invoiceSourceId) continue;
    if (lockedRetainerExcessInvoice(db, te)) continue;
    if ((te.clientSourceId ?? null) === toClient) continue;
    if (
      toInternal &&
      (te.clientSourceId ?? null) === fromClient &&
      !te.billed &&
      te.billable !== false &&
      !(te.activeTimer && te.isLogged === false)
    ) {
      keptTime.push({ sourceId: te.sourceId, seconds: Number(te.duration ?? 0) });
      continue;
    }
    const raw = isRecord(te.rawJson) ? { ...te.rawJson } : {};
    raw.client_id = toClient ? Number(toClient) || toClient : null;
    db.update(timeEntries)
      .set({ clientSourceId: toClient, rawJson: raw })
      .where(eq(timeEntries.sourceId, te.sourceId))
      .run();
    syncTimeEntryRetainer(db, te.sourceId);
  }
  const unbilledExpenses = db
    .select()
    .from(expenses)
    .where(eq(expenses.projectSourceId, projectSourceId))
    .all()
    // The project's unbilled expenses, also ones an earlier move left with an earlier client (marked
    // `left_on_project_move`): one in the new client's currency comes along (#660). An expense
    // recorded for another client than the project's stays with that client.
    .filter(
      (e) =>
        !e.invoiceSourceId &&
        Number(e.status ?? 0) < 2 &&
        (e.clientSourceId ?? null) !== toClient &&
        fromClient !== toClient,
    );
  // From an internal project there is no old client to bill them, so they move as before.
  const base = loadReportBusinessInfo(db).baseCurrency.toUpperCase();
  const currencyOfClient = (id: string | null) =>
    id
      ? (
          db.select({ c: clients.currencyCode }).from(clients).where(eq(clients.sourceId, id)).get()
            ?.c || base
        ).toUpperCase()
      : null;
  const toCurrency = currencyOfClient(toClient);
  const kept: KeptWithPreviousClient["expenses"] = [];
  for (const e of unbilledExpenses) {
    const code = (e.currencyCode || base).toUpperCase();
    const raw = isRecord(e.rawJson) ? { ...e.rawJson } : {};
    const fromOld = (e.clientSourceId ?? null) === fromClient;
    const leftBefore = raw.left_on_project_move === true;
    // Recorded for another client, or left with an earlier client in another currency than the
    // new client's: it stays where it is.
    if (!fromOld && (!leftBefore || !toCurrency || code !== toCurrency)) continue;
    if (toInternal || (fromClient && toCurrency && code !== toCurrency)) {
      kept.push({
        sourceId: e.sourceId,
        amount: String(e.amount ?? "0"),
        currencyCode: code,
        reason: toInternal ? "internal" : "currency",
      });
      if (!leftBefore)
        db.update(expenses)
          .set({ rawJson: { ...raw, left_on_project_move: true } })
          .where(eq(expenses.sourceId, e.sourceId))
          .run();
      continue;
    }
    delete raw.left_on_project_move;
    raw.clientid = toClient ? Number(toClient) || 0 : 0;
    db.update(expenses)
      .set({ clientSourceId: toClient, rawJson: raw })
      .where(eq(expenses.sourceId, e.sourceId))
      .run();
    // A mileage trip follows its expense, or saving the trip would put it back (#660).
    db.update(mileageTrips)
      .set({ clientSourceId: toClient, updatedAt: new Date().toISOString() })
      .where(eq(mileageTrips.expenseSourceId, e.sourceId))
      .run();
  }

  // Recurring expenses for the project (#660): the next ones are for the new client when they're in
  // its currency; otherwise the template keeps billing the old client, without the project (an
  // expense for one client can't be on another client's project).
  const templates: KeptWithPreviousClient["recurringExpenses"] = [];
  if (fromClient !== toClient)
    for (const r of db.select().from(recurringExpenses).all()) {
      const t = isRecord(r.templateJson) ? { ...r.templateJson } : null;
      if (!t || str(t.projectSourceId ?? t.projectid) !== projectSourceId) continue;
      if ((str(t.clientSourceId ?? t.clientid) ?? null) !== fromClient) continue;
      const code = (str(t.currencyCode) ?? r.currencyCode ?? base).toUpperCase();
      const follows = toClient !== null && code === toCurrency;
      const next: Record<string, unknown> = follows
        ? { ...t, clientSourceId: toClient }
        : { ...t, projectSourceId: null };
      delete next.clientid;
      delete next.projectid;
      db.update(recurringExpenses)
        .set({ templateJson: next, updatedAt: new Date().toISOString() })
        .where(eq(recurringExpenses.sourceId, r.sourceId))
        .run();
      templates.push({
        sourceId: r.sourceId,
        vendor: r.vendor ?? "",
        action: follows ? "moved" : "detached",
      });
    }
  return { expenses: kept, time: keptTime, recurringExpenses: templates };
}

/** What stayed with the old client when a project moved (moveProjectToClient, #660). */
type KeptWithPreviousClient = {
  expenses: Array<{
    sourceId: string;
    amount: string;
    currencyCode: string;
    /** "currency": another currency than the new client's; "internal": the project has no client now. */
    reason: "currency" | "internal";
  }>;
  /** Unbilled billable time, kept when the project became internal. */
  time: Array<{ sourceId: string; seconds: number }>;
  /**
   * Recurring expenses for the project: "moved" to the new client, or "detached" from the project
   * (another currency, or the project became internal) and still for the old client.
   */
  recurringExpenses: Array<{ sourceId: string; vendor: string; action: "moved" | "detached" }>;
};

/**
 * A flat-rate project switched to hourly: its time not yet billed stays non-billable, so only time
 * logged from now on bills by the hour (FreshBooks: "only new time entries logged moving forward will
 * be billable, all previously logged time entries will stay as non-billable", #343).
 */
function keepFlatTimeNonBillable(db: DatabaseClient, projectSourceId: string): void {
  const entries = db
    .select()
    .from(timeEntries)
    .where(eq(timeEntries.projectSourceId, projectSourceId))
    .all()
    .filter((te) => !te.billed && !te.invoiceSourceId && te.billable !== false);
  for (const te of entries) {
    const raw = isRecord(te.rawJson) ? { ...te.rawJson, billable: false } : { billable: false };
    db.update(timeEntries)
      .set({ billable: false, rawJson: raw })
      .where(eq(timeEntries.sourceId, te.sourceId))
      .run();
  }
}

/**
 * "Apply time to retainer" on a project: the retainer it applies its time to, which must be one of
 * the project's client's retainers. Empty/null turns it off.
 */
function projectRetainerId(
  db: DatabaseClient,
  value: unknown,
  clientSourceId: string | null,
): string | null {
  const id = str(value);
  if (!id) return null;
  const r = db.select().from(retainers).where(eq(retainers.sourceId, id)).get();
  if (!r || (r.visibilityState ?? 0) === 1) throw httpError(400, "Retainer not found");
  if (!clientSourceId || r.clientSourceId !== clientSourceId)
    throw httpError(400, "A project can only apply its time to its own client's retainer");
  return id;
}

/**
 * A retainer's invoice delivery options, kept in its raw JSON: "Send invoices automatically"
 * (sendEmail), include the PDF (includePdf) and the number of invoices (numberOfInvoices; 0 = no end).
 */
function retainerDeliveryRaw(body: Body): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const send = body.sendEmail ?? body.send_email;
  if (send !== undefined) out.send_email = send === true || send === "true";
  const pdf = body.includePdf ?? body.include_pdf;
  if (pdf !== undefined) out.include_pdf = pdf !== false && pdf !== "false";
  const total = body.numberOfInvoices ?? body.totalOccurrences ?? body.total_occurrences;
  if (total !== undefined) {
    const n = Math.floor(num(total));
    if (n < 0 || n > 1000) throw httpError(400, "Number of invoices must be between 0 and 1000");
    out.total_occurrences = n;
  }
  return out;
}

// ----------------------------------------------------------------------------
// Real Workflow Actions (executeResourceAction)
// ----------------------------------------------------------------------------

/**
 * Runs a resource action. Every action except the ones that send email runs in a
 * single database transaction, so a failure part-way leaves nothing half-written.
 */
/**
 * Actions an archived invoice refuses (#242): sending it, marking it sent and sharing its link all
 * change it, and an archived invoice is read-only until unarchived (the same 409 as an edit).
 * Payments and applying credit still work: money can arrive for an archived invoice.
 */
const ARCHIVED_REFUSES = new Set(["send_by_email", "mark_sent", "share_link"]);

export function assertInvoiceNotArchived(db: DatabaseClient, sourceId: string): void {
  const inv = db
    .select({ v: invoices.visibilityState, n: invoices.invoiceNumber })
    .from(invoices)
    .where(eq(invoices.sourceId, sourceId))
    .get();
  if (inv && Number(inv.v ?? 0) === 2)
    throw httpError(
      409,
      `Invoice ${inv.n || sourceId} is archived, so it can't be edited. Unarchive it first.`,
    );
}

/** Actions that read and write one table whatever the URL's resource: only that resource runs them. */
const ACTION_TABLES: Record<string, ResourceName> = {
  start_timer: "timeEntries",
  stop_timer: "timeEntries",
  mark_billed: "timeEntries",
  mark_unbilled: "timeEntries",
  resolve_duplicate: "expenses",
  link_bill: "billPayments",
  keep_supplier_credit: "billPayments",
};

export async function executeResourceAction(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  action: string,
  body: Body = {},
  options: ResourceWriteOptions = {},
) {
  // These look the id up in their own table: never through another resource's record.
  const ownTable = ACTION_TABLES[action];
  if (ownTable && ownTable !== resource)
    throw httpError(400, `The ${action} action isn't available for ${resource}`);
  if (resource === "invoices" && ARCHIVED_REFUSES.has(action))
    assertInvoiceNotArchived(db, sourceId);
  assertDocumentNotDeleted(db, resource, sourceId, action);
  if (action === "send_by_email" || action === "share_link") {
    const result = await executeAsyncResourceAction(db, resource, sourceId, action, body, options);
    if (resource === "invoices") inTransaction(db, () => syncInvoiceInventory(db, sourceId));
    return result;
  }
  return inTransaction(db, () => {
    const result = executeSyncResourceAction(db, resource, sourceId, action, body, options);
    if (resource === "invoices") syncInvoiceInventory(db, sourceId);
    afterRecurringWrite(db, resource, sourceId);
    assertCreatedRecordsUnlocked(db, resource, action, result);
    return result;
  });
}

const sameAccountNumber = (a: string | null | undefined, b: string) =>
  (a ?? "").trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Account numbers are unique in the Chart of Accounts, as in FreshBooks: reports label accounts by
 * number, so two accounts numbered 1000 can't be told apart. Archived accounts keep their number.
 */
function assertAccountNumberFree(
  db: DatabaseClient,
  accountNumber: string,
  exceptSourceId?: string,
) {
  const taken = db
    .select({
      sourceId: journalEntryAccounts.sourceId,
      accountNumber: journalEntryAccounts.accountNumber,
      accountName: journalEntryAccounts.accountName,
    })
    .from(journalEntryAccounts)
    .all()
    .find(
      (a) => a.sourceId !== exceptSourceId && sameAccountNumber(a.accountNumber, accountNumber),
    );
  if (taken)
    throw httpError(
      409,
      `Account number ${accountNumber} is already used by ${taken.accountName || "another account"}. Choose a different number.`,
    );
}

/** A sub-account's number is unique under its parent account ("6000-6250"). */
function assertSubAccountNumberFree(
  db: DatabaseClient,
  parentAccountSourceId: string,
  subAccountNumber: string,
  exceptSourceId?: string,
) {
  const taken = db
    .select({
      sourceId: journalEntrySubAccounts.sourceId,
      subAccountNumber: journalEntrySubAccounts.subAccountNumber,
      name: journalEntrySubAccounts.name,
    })
    .from(journalEntrySubAccounts)
    .where(eq(journalEntrySubAccounts.parentAccountSourceId, parentAccountSourceId))
    .all()
    .find(
      (a) =>
        a.sourceId !== exceptSourceId && sameAccountNumber(a.subAccountNumber, subAccountNumber),
    );
  if (taken)
    throw httpError(
      409,
      `Sub-account number ${subAccountNumber} is already used by ${taken.name || "another sub-account"} under this account. Choose a different number.`,
    );
}

/**
 * Lock Date (#211): a record an action makes is a new posting, so it must not land in the locked
 * period (a duplicate keeps the original's date; an applied credit is a payment dated today). The
 * action runs in a transaction, so throwing here rolls the new record back.
 */
function assertCreatedRecordsUnlocked(
  db: DatabaseClient,
  resource: ResourceName,
  action: string,
  result: unknown,
): void {
  if (!isRecord(result) || result.ok === false) return;
  if (action === "duplicate" && result.sourceId)
    assertTransactionUnlocked(db, resource, String(result.sourceId));
  if (isRecord(result.payment) && result.payment.sourceId)
    assertTransactionUnlocked(db, "payments", String(result.payment.sourceId));
  if (result.invoiceSourceId)
    assertTransactionUnlocked(db, "invoices", String(result.invoiceSourceId));
}

async function executeAsyncResourceAction(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  action: string,
  body: Body = {},
  options: ResourceWriteOptions = {},
) {
  const actor = options.actor ?? null;
  const nowFb = fbTimestamp();
  const nowIso = new Date().toISOString();
  const bizInfoForAction = loadReportBusinessInfo(db);
  const today = businessToday(bizInfoForAction);
  const baseCurrency = bizInfoForAction.baseCurrency;

  switch (action) {
    case "send_by_email": {
      const entityType =
        resource === "invoices"
          ? "invoice"
          : resource === "estimates"
            ? "estimate"
            : resource === "creditNotes"
              ? "credit_note"
              : "general";
      const sentRecord = await sendEmail(db, {
        entityType,
        entitySourceId: sourceId,
        clientSourceId: str(body.clientSourceId),
        toEmail: str(body.toEmail ?? body.to ?? body.email),
        ccEmail: str(body.ccEmail ?? body.cc),
        subject: str(body.subject),
        body: str(body.body ?? body.message),
        attachPdf: body.attachPdf != null ? Boolean(body.attachPdf) : resource !== "creditNotes",
        fileAttachments: options.emailAttachments?.map((a) => ({
          filename: a.filename,
          mediaType: a.mediaType,
          buffer: Buffer.from(a.bytes),
        })),
      });

      if (resource === "invoices") {
        const inv = db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
        if (inv) {
          const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
          // Emailed: it really was sent now, even if a payment had already marked a draft sent.
          if (raw[DRAFT_UNTIL_PAID] === true && inv.status !== "draft") {
            delete raw[DRAFT_UNTIL_PAID];
            db.update(invoices).set({ rawJson: raw }).where(eq(invoices.sourceId, sourceId)).run();
          }
          if (inv.status === "draft" || inv.v3Status === "draft" || Number(raw.status) === 1) {
            raw.status = 2;
            raw.display_status = "sent";
            raw.sentid = 1;
            db.update(invoices)
              .set({
                displayStatus: "sent",
                sentId: "1",
                status: "sent",
                v3Status: "sent",
                rawJson: raw,
              })
              .where(eq(invoices.sourceId, sourceId))
              .run();
          }
          const updated = recomputeInvoiceBalances(db, sourceId);
          return { ok: true, data: updated, email: sentRecord };
        }
      } else if (resource === "estimates") {
        const est = db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get();
        if (est) {
          const raw = isRecord(est.rawJson) ? { ...est.rawJson } : {};
          const logs = Array.isArray(est.auditLogsJson) ? [...est.auditLogsJson] : [];
          // Accepted or converted (#509): the send is logged, but the status stays (it follows the
          // client's acceptance or the invoice; Mark as Sent is refused there too).
          if (est.accepted || est.invoiced) {
            logs.push({
              id: logs.length + 1,
              estimateid: Number(sourceId) || sourceId,
              event: "Sent",
              created_at: nowFb,
              ...auditStamp(actor, nowIso),
            });
            raw.audit_logs = logs;
            db.update(estimates)
              .set({ auditLogsJson: logs, updatedAt: nowFb, rawJson: raw })
              .where(eq(estimates.sourceId, sourceId))
              .run();
            return { ok: true, data: getResource(db, "estimates", sourceId), email: sentRecord };
          }
          logs.push({
            id: logs.length + 1,
            estimateid: Number(sourceId) || sourceId,
            event: "Sent",
            status: 2,
            display_status: "sent",
            created_at: nowFb,
            ...auditStamp(actor, nowIso),
          });
          raw.status = 2;
          raw.display_status = "sent";
          raw.ui_status = "sent";
          raw.audit_logs = logs;
          db.update(estimates)
            .set({
              status: "sent",
              displayStatus: "sent",
              uiStatus: "sent",
              v3Status: "sent",
              auditLogsJson: logs,
              updatedAt: nowFb,
              rawJson: raw,
            })
            .where(eq(estimates.sourceId, sourceId))
            .run();
          return { ok: true, data: getResource(db, "estimates", sourceId), email: sentRecord };
        }
      }

      return { ok: true, data: getResource(db, resource, sourceId), email: sentRecord };
    }

    case "share_link": {
      if (resource === "invoices") {
        const inv = db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
        if (inv && (inv.status === "draft" || inv.v3Status === "draft")) {
          await executeResourceAction(db, "invoices", sourceId, "mark_sent", body, options);
        }
      }
      return {
        ok: true,
        share_url: `#/${resource === "invoices" ? "invoices" : resource}/${sourceId}`,
        data: getResource(db, resource, sourceId),
      };
    }

    default:
      return { ok: false, error: `Unknown action ${action}` };
  }
}

/**
 * A credit can't be used before it exists (QA round 3): a refund or an application dated before
 * the credit's own date would leave the client with negative credit on the balance sheet for the
 * days between.
 */
function assertCreditDatedBy(
  cn: { date: string | null; creditNumber?: string | null; sourceId: string },
  date: string | null | undefined,
  use: "refunded" | "applied",
) {
  const cnDate = (cn.date ?? "").slice(0, 10);
  const day = (date ?? "").slice(0, 10);
  if (cnDate && day && day < cnDate)
    throw httpError(
      400,
      `Credit #${cn.creditNumber || cn.sourceId} is dated ${cnDate}: it can't be ${use} on an earlier date (${day}).`,
    );
}

/** Payments are in the invoice's currency: balances add them up without converting. */
/**
 * What a payment settles and what funds it, decided in one place for creating a payment, the
 * apply-credit action and editing one (#231). The invoice must exist and not be deleted. The
 * payment belongs to the invoice's client: another client is refused, and no client means the
 * invoice's. A payment from credit names its credit note, which must be active, the same client's
 * and in the payment's currency. Refusals are 4xx and come before anything is written.
 */
/**
 * A draft invoice takes no payments (#1018): FreshBooks' draft has no Add a Payment, Mark as Paid or
 * Apply Credit, and a payment on a draft was usually a mistake (#360). Deposits are requested on
 * sent invoices. Checked for payments recorded by hand (the app, the API and MCP); money that
 * really came in through Stripe or PayPal is still recorded whatever the invoice's state.
 */
export function assertInvoiceTakesPayments(db: DatabaseClient, rawBody: Body): void {
  const body = unwrapBody(rawBody, "payments");
  const invoiceSourceId = str(body.invoiceSourceId ?? body.invoiceid);
  if (!invoiceSourceId) return;
  const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
  if (!inv || (inv.visibilityState ?? 0) === 1) return;
  if (isDraftInvoice(inv))
    throw Object.assign(
      httpError(
        409,
        `Invoice #${invoiceLabel(db, inv.sourceId)} is a draft. Send or mark the invoice as sent first, then record the payment.`,
      ),
      { details: { code: "invoice_draft" } },
    );
}

/** Still a draft: never sent, and not shown as sent by a payment recorded on it before #1018. */
export function isDraftInvoice(inv: {
  displayStatus: string | null;
  status: string | null;
  v3Status: string | null;
}): boolean {
  const is = (v: string | null) => (v ?? "").toLowerCase() === "draft";
  return inv.displayStatus ? is(inv.displayStatus) : is(inv.status) || is(inv.v3Status);
}

function resolvePaymentLinks(
  db: DatabaseClient,
  input: {
    invoiceSourceId: string | null;
    /** The client the request named, if it named one. */
    clientSourceId: string | null;
    creditNoteSourceId: string | null;
    fromCredit: boolean;
    currency: string;
  },
  baseCurrency: string,
) {
  const invRow = input.invoiceSourceId
    ? db.select().from(invoices).where(eq(invoices.sourceId, input.invoiceSourceId)).get()
    : undefined;
  if (input.invoiceSourceId && (!invRow || (invRow.visibilityState ?? 0) === 1))
    throw httpError(404, "Invoice not found");
  if (invRow) assertPaymentCurrency(invRow.currencyCode || baseCurrency, input.currency);

  let clientSourceId = input.clientSourceId;
  if (invRow?.clientSourceId) {
    if (clientSourceId && clientSourceId !== invRow.clientSourceId)
      throw httpError(
        409,
        `Invoice #${invoiceLabel(db, invRow.sourceId)} belongs to another client. Record the payment for that invoice's client.`,
      );
    clientSourceId = invRow.clientSourceId;
  } else if (clientSourceId) {
    const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
    if (!client || (client.visibilityState ?? 0) === 1) throw httpError(404, "Client not found");
  }

  if (input.fromCredit && !input.creditNoteSourceId)
    throw httpError(400, "Choose the credit note this payment is applied from");
  const cn = input.creditNoteSourceId
    ? db.select().from(creditNotes).where(eq(creditNotes.sourceId, input.creditNoteSourceId)).get()
    : undefined;
  if (input.creditNoteSourceId && (!cn || (cn.visibilityState ?? 0) === 1))
    throw httpError(404, "Credit note not found");
  if (cn) {
    if (invRow && (cn.clientSourceId ?? null) !== (invRow.clientSourceId ?? null))
      throw httpError(409, "That credit belongs to another client");
    if (cn.clientSourceId && clientSourceId && cn.clientSourceId !== clientSourceId)
      throw httpError(409, "That credit belongs to another client");
    const cnCurrency = (cn.currencyCode || baseCurrency).toUpperCase();
    if (cnCurrency !== input.currency.toUpperCase())
      throw httpError(400, `The credit is in ${cnCurrency}, not ${input.currency.toUpperCase()}`);
  }
  return { invRow, clientSourceId: clientSourceId ?? cn?.clientSourceId ?? null, cn };
}

/**
 * Restoring a deleted payment records it again, so it gets the checks a new payment gets (#360):
 * its invoice and client must still be there, a credit it was applied from must still have the
 * amount left (another invoice may have used it meanwhile), and the invoice must still owe it. A
 * payment that can't come back is refused with why, and nothing changes.
 */
function assertPaymentRestorable(
  db: DatabaseClient,
  p: {
    sourceId: string;
    invoiceSourceId: string | null;
    clientSourceId: string | null;
    creditNoteSourceId: string | null;
    fromCredit: boolean;
    currency: string;
    amount: string;
    date: string | null;
    baseCurrency: string;
  },
) {
  const refuse = (why: string) => httpError(409, `This payment can't be restored: ${why}`);
  let links: ReturnType<typeof resolvePaymentLinks>;
  try {
    links = resolvePaymentLinks(
      db,
      {
        invoiceSourceId: p.invoiceSourceId,
        clientSourceId: p.clientSourceId,
        creditNoteSourceId: p.creditNoteSourceId,
        fromCredit: p.fromCredit,
        currency: p.currency,
      },
      p.baseCurrency,
    );
  } catch (err) {
    const status = Number((err as { status?: unknown }).status);
    if (status === 404 && p.invoiceSourceId && /invoice/i.test((err as Error).message))
      throw refuse("its invoice was deleted. Restore the invoice first.");
    if (status === 404 && /credit/i.test((err as Error).message))
      throw refuse("the credit note it was applied from was deleted.");
    if (status === 404) throw refuse("its client was deleted. Restore the client first.");
    throw err;
  }
  const amount = round2(num(p.amount), p.currency);
  const { invRow, cn } = links;
  if (cn) {
    if (p.date) assertCreditDatedBy(cn, p.date, "applied");
    // The payment is deleted, so the credit's remaining amount doesn't count it.
    const remaining = fromMinor(creditUsage(db, cn).remainingMinor, 3);
    if (amount > remaining)
      throw refuse(
        `the credit it was applied from only has ${fmt2(remaining, p.currency)} left. It may have been applied to another invoice.`,
      );
    if (invRow) {
      const outstanding = round2(
        num(formatInvoiceRow(invRow, [], undefined, p.baseCurrency).outstanding),
        p.currency,
      );
      if (amount > outstanding)
        throw refuse(`the invoice only has ${fmt2(outstanding, p.currency)} outstanding.`);
    }
    return;
  }
  assertPaymentTotalsWithinCap(db, {
    invoiceSourceId: p.invoiceSourceId,
    clientSourceId: links.clientSourceId,
    currency: p.currency,
    amountMinor: parseMinor(amount, moneyScale(p.currency)),
    excludePaymentSourceId: p.sourceId,
  });
}

/**
 * Why a payment of this invoice would be refused (deleted invoice, wrong currency), or null. Runs
 * the same checks as recording it and writes nothing. Gateways use it to keep money that arrived
 * for an invoice that can't take it as the client's credit instead (recordGatewayInvoicePayment).
 */
export function paymentLinkProblem(
  db: DatabaseClient,
  input: { invoiceSourceId: string; clientSourceId: string | null; currency: string },
): string | null {
  try {
    resolvePaymentLinks(
      db,
      { ...input, creditNoteSourceId: null, fromCredit: false },
      loadReportBusinessInfo(db).baseCurrency,
    );
    return null;
  } catch (err) {
    const status = Number((err as { status?: unknown }).status);
    if (status >= 400 && status < 500) return (err as Error).message;
    throw err;
  }
}

/**
 * Money received from a client that pays no invoice: an Overpayment credit with no invoice behind
 * it, which the ledger posts as Dr Cash / Cr Client Credits. The client can apply it to an invoice
 * or have it refunded, like any overpayment.
 */
export function recordClientCreditOnAccount(
  db: DatabaseClient,
  input: {
    clientSourceId: string | null;
    currency: string;
    amountMinor: number;
    date: string;
    description: string;
    extra?: Record<string, unknown>;
  },
) {
  const sourceId = nextNumericSourceId(db, creditNotes);
  const numId = Number(sourceId) || 0;
  const creditNumber = nextCreditNumber(db);
  const currency = input.currency.toUpperCase();
  /** `amountMinor` is at the currency's scale (moneyScale: thousandths for KWD). */
  const amountVal = storedMoney(fromMinor(input.amountMinor, moneyScale(currency)), currency);
  const { clientSourceId, description } = input;
  db.insert(creditNotes)
    .values({
      sourceId,
      clientSourceId,
      creditNumber,
      creditType: OVERPAYMENT_CREDIT_TYPE,
      description,
      notes: null,
      terms: null,
      amount: amountVal,
      paidAmount: "0.00",
      remainingAmount: amountVal,
      currencyCode: currency,
      date: input.date,
      status: "created",
      displayStatus: "created",
      v3Status: "created",
      extArchive: 0,
      linesJson: [{ name: "Payment on account", qty: 1, unitCost: amountVal, amount: amountVal }],
      visibilityState: 0,
      rawJson: {
        ...input.extra,
        id: numId,
        creditid: numId,
        credit_number: creditNumber,
        clientid: clientSourceId ? Number(clientSourceId) || clientSourceId : 0,
        create_date: input.date,
        credit_type: OVERPAYMENT_CREDIT_TYPE,
        currency_code: currency,
        amount: moneyObj(amountVal, currency),
        paid: moneyObj(amountVal, currency),
        status: "created",
        display_status: "created",
        description,
        notes: "",
        refunds: [],
        vis_state: 0,
      },
    })
    .run();
  db.insert(creditNoteLines)
    .values({
      creditNoteSourceId: sourceId,
      sourceId: "1",
      name: "Payment on account",
      description,
      quantity: "1",
      unitCostAmount: amountVal,
      amount: amountVal,
      currencyCode: currency,
      rawJson: { name: "Payment on account", qty: 1, amount: amountVal },
    })
    .run();
  return recomputeCreditNoteBalance(db, sourceId) as Record<string, unknown>;
}

function assertPaymentCurrency(invoiceCurrency: string, paymentCurrency: string) {
  if (invoiceCurrency.toUpperCase() !== paymentCurrency.toUpperCase()) {
    throw httpError(
      400,
      `The invoice is in ${invoiceCurrency.toUpperCase()}: record the payment in ${invoiceCurrency.toUpperCase()}, not ${paymentCurrency.toUpperCase()}`,
    );
  }
}

function executeSyncResourceAction(
  db: DatabaseClient,
  resource: ResourceName,
  sourceId: string,
  action: string,
  body: Body = {},
  options: ResourceWriteOptions = {},
) {
  const actor = options.actor ?? null;
  const nowFb = fbTimestamp();
  const nowIso = new Date().toISOString();
  const bizInfoForAction = loadReportBusinessInfo(db);
  const today = businessToday(bizInfoForAction);
  const baseCurrency = bizInfoForAction.baseCurrency;

  switch (action) {
    case "mark_sent": {
      if (resource === "invoices") {
        const inv = db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get();
        if (!inv) return { ok: false, error: "Invoice not found" };
        const raw = isRecord(inv.rawJson) ? { ...inv.rawJson } : {};
        raw.status = 2;
        raw.display_status = "sent";
        raw.sentid = 1;
        delete raw[DRAFT_UNTIL_PAID];
        db.update(invoices)
          .set({
            displayStatus: "sent",
            sentId: "1",
            status: "sent",
            v3Status: "sent",
            updatedAt: nowFb,
            rawJson: raw,
          })
          .where(eq(invoices.sourceId, sourceId))
          .run();
        const updated = recomputeInvoiceBalances(db, sourceId);
        return { ok: true, data: updated };
      }
      if (resource === "estimates") {
        const est = db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get();
        if (!est) return { ok: false, error: "Estimate not found" };
        // Accepted or converted estimates keep their status (#509).
        if (est.accepted || est.invoiced)
          throw httpError(409, estimateStatusLockedMessage(Boolean(est.invoiced)));
        const raw = isRecord(est.rawJson) ? { ...est.rawJson } : {};
        const logs = Array.isArray(est.auditLogsJson) ? [...est.auditLogsJson] : [];
        logs.push({
          id: logs.length + 1,
          estimateid: Number(sourceId) || sourceId,
          event: "Sent",
          status: 2,
          display_status: "sent",
          created_at: nowFb,
          ...auditStamp(actor, nowIso),
        });
        raw.status = 2;
        raw.display_status = "sent";
        raw.ui_status = "sent";
        raw.audit_logs = logs;
        db.update(estimates)
          .set({
            status: "sent",
            displayStatus: "sent",
            uiStatus: "sent",
            v3Status: "sent",
            auditLogsJson: logs,
            updatedAt: nowFb,
            rawJson: raw,
          })
          .where(eq(estimates.sourceId, sourceId))
          .run();
        return { ok: true, data: getResource(db, "estimates", sourceId) };
      }
      return { ok: true, data: getResource(db, resource, sourceId) };
    }

    case "accept":
    case "decline": {
      const est = db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get();
      if (!est) return { ok: false, error: "Estimate not found" };
      const isAccept = action === "accept";
      // Declining an accepted or converted estimate is refused (#509): FreshBooks has no unaccept,
      // and a converted estimate's status follows its invoice.
      if (!isAccept && (est.accepted || est.invoiced))
        throw httpError(409, estimateStatusLockedMessage(Boolean(est.invoiced)));
      // A converted estimate is Invoiced: accepting it now would hide that (#690).
      if (isAccept && est.invoiced) throw httpError(409, estimateStatusLockedMessage(true));
      const nextUiStatus = isAccept ? "accepted" : "declined";
      const nextStatusInt = isAccept ? 5 : 4;
      const raw = isRecord(est.rawJson) ? { ...est.rawJson } : {};
      // Staff accepting in the app records a staff action on the client's behalf, never a client signature.
      const onBehalfOfClient = isAccept && body.onBehalfOfClient === true;
      if (onBehalfOfClient) {
        raw.acceptedOnBehalfOfClient = {
          actorUserId: actor?.userSourceId ?? null,
          actorName: actor?.name ?? str(body.actorName),
          acceptedAt: nowIso,
        };
      }
      const logs = Array.isArray(est.auditLogsJson) ? [...est.auditLogsJson] : [];
      logs.push({
        id: logs.length + 1,
        estimateid: Number(sourceId) || sourceId,
        event: isAccept
          ? onBehalfOfClient
            ? "Accepted on behalf of client"
            : "Accepted"
          : "Declined",
        status: nextStatusInt,
        display_status: isAccept ? "sent" : "declined",
        accepted: isAccept,
        onBehalfOfClient,
        created_at: nowFb,
        ...auditStamp(actor, nowIso),
      });
      raw.status = nextStatusInt;
      raw.ui_status = nextUiStatus;
      raw.accepted = isAccept;
      raw.audit_logs = logs;

      db.update(estimates)
        .set({
          accepted: isAccept,
          uiStatus: nextUiStatus,
          v3Status: nextUiStatus,
          status: nextUiStatus,
          displayStatus: isAccept ? "sent" : "declined",
          auditLogsJson: logs,
          updatedAt: nowFb,
          rawJson: raw,
        })
        .where(eq(estimates.sourceId, sourceId))
        .run();

      return { ok: true, data: getResource(db, "estimates", sourceId) };
    }

    case "convert_to_invoice": {
      const est = getResource(db, "estimates", sourceId) as
        | ReturnType<typeof formatEstimateRow>
        | undefined;
      if (!est) return { ok: false, error: "Estimate not found" };
      // One estimate converts to one invoice. Converting again is allowed only once that invoice is deleted.
      const converted = db
        .select({ sourceId: invoices.sourceId, invoiceNumber: invoices.invoiceNumber })
        .from(invoices)
        .where(
          and(
            eq(invoices.estimateSourceId, sourceId),
            sql`coalesce(${invoices.visibilityState}, 0) <> 1`,
          ),
        )
        .get();
      if (converted) {
        throw httpError(
          409,
          `This estimate has already been converted to invoice ${converted.invoiceNumber ?? converted.sourceId}.`,
        );
      }

      const newInvoice = createTypedResource(
        db,
        "invoices",
        {
          clientSourceId: est.clientSourceId,
          currencyCode: est.currencyCode,
          description: est.description,
          notes: est.notes,
          terms: est.terms,
          poNumber: est.poNumber,
          ...discountCopied(est),
          ...depositCopied(est.rawJson),
          estimateSourceId: est.sourceId,
          // The client's payment terms, else the business's (#690, #735).
          createDate: today,
          dueDate: termsDueDate(db, est.clientSourceId, today),
          presentation: est.presentationJson,
          ...documentStyleFields(isRecord(est.rawJson) ? est.rawJson : {}),
          lines: linesCopied(est.lines),
        },
        options,
      ) as Record<string, unknown>;

      const raw = isRecord(est.rawJson) ? { ...est.rawJson } : {};
      const existingInvLinks = Array.isArray(est.invoiceIdsJson) ? [...est.invoiceIdsJson] : [];
      existingInvLinks.push({
        invoiceid: Number(newInvoice.sourceId) || newInvoice.sourceId,
        status: 1,
        vis_state: 0,
      });
      const logs = Array.isArray(est.auditLogsJson) ? [...est.auditLogsJson] : [];
      logs.push({
        id: logs.length + 1,
        estimateid: Number(sourceId) || sourceId,
        event: "Invoiced",
        status: 6,
        display_status: "sent",
        accepted: Boolean(est.accepted),
        invoiced: true,
        created_at: nowFb,
        ...auditStamp(actor, nowIso),
      });

      // The status it goes back to if the invoice is deleted (#509).
      if (est.uiStatus && est.uiStatus !== "invoiced") raw.status_before_invoiced = est.uiStatus;
      raw.status = 6;
      raw.ui_status = "invoiced";
      raw.invoiced = true;
      raw.invoices = existingInvLinks;
      raw.audit_logs = logs;

      db.update(estimates)
        .set({
          invoiced: true,
          uiStatus: "invoiced",
          v3Status: "invoiced",
          // One readable status, like the other estimate statuses (#690). displayStatus stays as it
          // was (a never-sent draft stays hidden from the client); the API shows it as invoiced.
          status: "invoiced",
          invoiceIdsJson: existingInvLinks,
          auditLogsJson: logs,
          updatedAt: nowFb,
          rawJson: raw,
        })
        .where(eq(estimates.sourceId, sourceId))
        .run();

      return {
        ok: true,
        data: newInvoice,
        invoiceSourceId: String(newInvoice.sourceId),
        estimate: getResource(db, "estimates", sourceId),
      };
    }

    case "duplicate": {
      // A payment is money received once: a copy would be a second receipt (an overpayment credit
      // on a paid invoice), and a copy of an online payment would claim to be from the gateway
      // (#427). FreshBooks has no Duplicate for payments either: record a new one instead.
      if (resource === "payments")
        return { ok: false, error: "Payments can't be duplicated. Record a new payment instead." };
      const orig = getResource(db, resource, sourceId) as Record<string, unknown> | undefined;
      if (!orig) return { ok: false, error: `${resource} not found` };
      // An overpayment credit is the part of a payment above its invoice's total, kept in step with
      // that invoice's payments: a copy would be a second, spendable credit for money received once
      // (#508). FreshBooks makes overpayments only from payments, so record a new payment instead.
      // A prepayment is money received on account the same way (Dr Cash / Cr Client Credits), so a
      // copy would be a second receipt too.
      if (resource === "creditNotes" && isMoneyOnAccountCreditType(orig.creditType))
        return {
          ok: false,
          error: isOverpaymentCreditType(orig.creditType)
            ? "Overpayment credits can't be duplicated: they follow the payment they came from. Record a new payment instead."
            : "Prepayments can't be duplicated: each one is money received once. Record a new prepayment instead.",
        };

      if (resource === "invoices") {
        const dup = createTypedResource(db, "invoices", {
          clientSourceId: orig.clientSourceId,
          currencyCode: orig.currencyCode,
          description: orig.description,
          notes: orig.notes,
          terms: orig.terms,
          poNumber: orig.poNumber,
          ...discountCopied(orig),
          ...depositCopied(orig.rawJson),
          ...documentStyleFields(isRecord(orig.rawJson) ? orig.rawJson : {}),
          // The payment schedule, its dates moved as far as the issue date moved.
          ...scheduleCopied(orig.rawJson, orig.createDate, today),
          createDate: today,
          // Due on the client's payment terms from today, like a new invoice (#735).
          dueDate: termsDueDate(db, str(orig.clientSourceId), today),
          status: "draft",
          lines: linesCopied(orig.lines),
        }) as Record<string, unknown>;
        return { ok: true, data: dup, sourceId: String(dup.sourceId) };
      }

      if (resource === "estimates") {
        const dup = createTypedResource(db, "estimates", {
          clientSourceId: orig.clientSourceId,
          currencyCode: orig.currencyCode,
          description: orig.description,
          notes: orig.notes,
          terms: orig.terms,
          poNumber: orig.poNumber,
          ...discountCopied(orig),
          ...depositCopied(orig.rawJson),
          ...documentStyleFields(isRecord(orig.rawJson) ? orig.rawJson : {}),
          createDate: today,
          status: "draft",
          uiStatus: "draft",
          lines: linesCopied(orig.lines),
        }) as Record<string, unknown>;
        return { ok: true, data: dup, sourceId: String(dup.sourceId) };
      }

      if (resource === "creditNotes") {
        const origLines = linesCopied(orig.lines, { keepProject: true });
        const dup = createTypedResource(db, "creditNotes", {
          clientSourceId: orig.clientSourceId,
          creditType: orig.creditType,
          currencyCode: orig.currencyCode,
          description: orig.description,
          notes: orig.notes,
          terms: orig.terms,
          date: today,
          ...(origLines.length > 0 ? { lines: origLines } : { amount: orig.amount }),
        }) as Record<string, unknown>;
        return { ok: true, data: dup, sourceId: String(dup.sourceId) };
      }

      if (resource === "expenses") {
        const dup = createTypedResource(
          db,
          "expenses",
          {
            vendor: orig.vendor,
            notes: orig.notes,
            categorySourceId: orig.categorySourceId,
            clientSourceId: orig.clientSourceId,
            projectSourceId: orig.projectSourceId,
            currencyCode: orig.currencyCode,
            amount: orig.amount,
            date: today,
            billable: orig.billable,
          },
          options,
        ) as Record<string, unknown>;
        return { ok: true, data: dup, sourceId: String(dup.sourceId) };
      }

      const copyBody = { ...orig };
      delete copyBody.id;
      delete copyBody.sourceId;
      const dup = createTypedResource(db, resource, copyBody, options) as Record<string, unknown>;
      return { ok: true, data: dup, sourceId: String(dup?.sourceId ?? "") };
    }

    case "archive":
    case "restore":
    case "undelete": {
      const targetVis = action === "archive" ? 2 : 0;
      const existing = getResource(db, resource, sourceId) as Record<string, unknown> | undefined;
      if (!existing) return { ok: false, error: "Record not found" };

      if (resource === "expenses" && Number(existing.visibilityState ?? 0) === 1) {
        const problem = expensePaidAsBillProblem(db, existing);
        if (problem) return { ok: false, error: problem };
      }

      if (resource === "projects") {
        updateTypedResource(db, "projects", sourceId, { active: targetVis === 0 });
      } else {
        const raw = isRecord(existing.rawJson) ? { ...existing.rawJson } : {};
        raw.vis_state = targetVis;
        raw.ext_archive = targetVis === 2 ? 1 : 0;

        if (resource === "invoices") {
          // Restoring a deleted invoice bills its time and expenses again, or is refused (#242).
          const restoringDeleted = targetVis === 0 && Number(existing.visibilityState ?? 0) === 1;
          // Its estimate is converted again, unless it has been converted to another invoice since.
          if (restoringDeleted && existing.estimateSourceId)
            relinkConvertedEstimate(db, String(existing.estimateSourceId), sourceId);
          const relinked = restoringDeleted
            ? relinkRestoredInvoice(db, sourceId)
            : new Set<string>();
          const restoredStatus =
            targetVis === 0 && existing.status === "deleted"
              ? (existing.v3Status as string) || "sent"
              : (existing.status as string);
          db.update(invoices)
            .set({
              visibilityState: targetVis,
              status: restoredStatus,
              updatedAt: nowFb,
              rawJson: raw,
            })
            .where(eq(invoices.sourceId, sourceId))
            .run();
          for (const pid of relinked) recomputeProjectTotals(db, pid);
          if (existing.clientSourceId) recomputeClientBalances(db, String(existing.clientSourceId));
        } else if (resource === "estimates") {
          const restoredStatus =
            targetVis === 0 && existing.status === "deleted"
              ? (existing.uiStatus as string) || "draft"
              : (existing.status as string);
          db.update(estimates)
            .set({
              visibilityState: targetVis,
              status: restoredStatus,
              updatedAt: nowFb,
              rawJson: raw,
            })
            .where(eq(estimates.sourceId, sourceId))
            .run();
        } else {
          updateTypedResource(db, resource, sourceId, { visibilityState: targetVis });
          // Journal entries, accounts, contacts and the like have no archive: nothing was stored.
          const stored = getResource(db, resource, sourceId) as Record<string, unknown> | undefined;
          if (action === "archive" && Number(stored?.visibilityState ?? 0) !== 2)
            throw httpError(400, `The archive action isn't available for ${resource}`);
          if (
            resource === "expenses" &&
            targetVis === 0 &&
            Number(existing.visibilityState ?? 0) === 1
          )
            rematchRestoredExpense(db, sourceId);
          if (targetVis === 0 && Number(existing.visibilityState ?? 0) === 1) {
            if (resource === "payments") rematchRestoredRecord(db, "payment", sourceId);
            if (resource === "billPayments") rematchRestoredRecord(db, "bill_payment", sourceId);
            if (resource === "otherIncome" || resource === "otherIncomes")
              rematchRestoredRecord(db, "other_income", sourceId);
          }
        }
      }

      return { ok: true, data: getResource(db, resource, sourceId) };
    }

    case "apply_credit": {
      const invoiceSourceId =
        resource === "invoices" ? sourceId : str(body.invoiceSourceId ?? body.invoiceid);
      if (!invoiceSourceId)
        return { ok: false, error: "invoiceSourceId is required to apply credit" };

      const inv = db.select().from(invoices).where(eq(invoices.sourceId, invoiceSourceId)).get();
      if (!inv || (inv.visibilityState ?? 0) === 1)
        return { ok: false, error: "Invoice not found" };
      // A draft takes no payments or credit applications (#1018), except internal recurring delivery
      // right before the invoice is emailed and marked sent.
      if (!options.allowDraftInvoice) assertInvoiceTakesPayments(db, { invoiceSourceId });

      // A request id makes a double click (or a retried request) apply the credit once: a request
      // whose id is already on a credit payment gets that payment back, flagged as a replay.
      const requestId = str(body.requestId);
      if (requestId && !/^[A-Za-z0-9_-]{8,64}$/.test(requestId))
        throw httpError(400, "requestId must be 8 to 64 letters, digits, - or _");
      if (requestId) {
        const prior = db
          .select()
          .from(payments)
          .where(
            and(
              eq(payments.invoiceSourceId, inv.sourceId),
              sql`json_extract(${payments.rawJson}, '$.request_id') = ${requestId}`,
            ),
          )
          .get();
        if (prior)
          return {
            ok: true,
            data: getResource(db, "invoices", inv.sourceId),
            creditNote: prior.creditNoteSourceId
              ? getResource(db, "creditNotes", prior.creditNoteSourceId)
              : null,
            payment: getResource(db, "payments", prior.sourceId),
            replayed: true,
          };
      }
      // A fraction in a whole-unit currency is checked below: only the exact residue of the credit
      // or the invoice may be applied (#508).
      const applyResidue = isWholeUnitResidue(moneyInput(body.amount), inv.currencyCode);
      if (body.amount !== undefined && body.amount !== null && body.amount !== "") {
        const problem = moneyAmountProblem(
          body.amount as string | number,
          applyResidue ? null : inv.currencyCode,
        );
        if (problem) throw httpError(400, problem);
      }

      let creditNoteSourceId =
        resource === "creditNotes" ? sourceId : str(body.creditNoteSourceId ?? body.creditid);

      if (!creditNoteSourceId && inv.clientSourceId) {
        const availableCredit = db
          .select()
          .from(creditNotes)
          .where(
            and(
              eq(creditNotes.clientSourceId, inv.clientSourceId),
              sql`${creditNotes.visibilityState} IS NOT 1`,
            ),
          )
          .orderBy(asc(creditNotes.date), asc(creditNotes.id))
          .all()
          .find(
            (cn) =>
              num(cn.remainingAmount ?? cn.amount) > 0 &&
              (cn.currencyCode || baseCurrency).toUpperCase() ===
                (inv.currencyCode || baseCurrency).toUpperCase(),
          );
        creditNoteSourceId = availableCredit?.sourceId ?? null;
      }

      if (!creditNoteSourceId) return { ok: false, error: "No available credit note found" };
      const cn = db
        .select()
        .from(creditNotes)
        .where(eq(creditNotes.sourceId, creditNoteSourceId))
        .get();
      if (!cn || (cn.visibilityState ?? 0) === 1)
        return { ok: false, error: "Credit note not found" };
      if (!inv.clientSourceId || !cn.clientSourceId || inv.clientSourceId !== cn.clientSourceId)
        throw httpError(409, "That credit belongs to another client");
      // The same checks as recording the payment directly (#231): the invoice's client, their credit.
      const links = resolvePaymentLinks(
        db,
        {
          invoiceSourceId: inv.sourceId,
          clientSourceId: null,
          creditNoteSourceId: cn.sourceId,
          fromCredit: true,
          currency: inv.currencyCode || cn.currencyCode || baseCurrency,
        },
        baseCurrency,
      );

      // What's left of the credit, from what was really used of it (applied and refunded), and
      // what's still owed: in cents, read inside this transaction, so applying twice in a row can
      // never use more than the credit has.
      const applyCurrency = inv.currencyCode || cn.currencyCode || baseCurrency;
      const maxCreditMinor = creditUsage(db, cn).remainingMinor;
      const maxInvoiceMinor = Math.max(0, toMinor(num(inv.outstanding), 3));
      const requested = body.amount !== undefined && body.amount !== null && body.amount !== "";
      // A pre-#459 fraction in a whole-unit currency must close, not move to the other side (#508):
      // a fraction is applied only when it leaves both balances whole, and the default amount is cut
      // to a whole one when the full amount would move it.
      const creditLeft = fromMinor(maxCreditMinor, 3);
      const invoiceLeft = fromMinor(maxInvoiceMinor, 3);
      const requestedMinor = requested
        ? parseMinor(body.amount as string | number, 3)
        : applyCreditDefaultThousandths(inv.currencyCode, creditLeft, invoiceLeft);
      if (applyResidue) {
        const problem = applyCreditAmountProblem(
          moneyInput(body.amount),
          inv.currencyCode,
          creditLeft,
          invoiceLeft,
        );
        if (problem) throw httpError(400, problem);
      }
      const fullMinor = Math.min(maxCreditMinor, maxInvoiceMinor);
      if (!requested && requestedMinor <= 0 && fullMinor > 0) {
        const problem = applyCreditAmountProblem(
          fromMinor(fullMinor, 3),
          inv.currencyCode,
          creditLeft,
          invoiceLeft,
        );
        if (problem) throw httpError(400, problem);
      }
      // An amount asked for is applied as asked or refused, never quietly cut down (as the form does).
      if (requested && requestedMinor > maxCreditMinor && maxCreditMinor > 0)
        throw httpError(
          400,
          `The credit only has ${storedMoney(fromMinor(maxCreditMinor, 3), applyCurrency)} remaining`,
        );
      if (requested && requestedMinor > maxInvoiceMinor && maxInvoiceMinor > 0)
        throw httpError(
          400,
          `The invoice only has ${storedMoney(fromMinor(maxInvoiceMinor, 3), applyCurrency)} outstanding`,
        );
      const applyAmount = fromMinor(Math.min(requestedMinor, maxCreditMinor, maxInvoiceMinor), 3);

      if (applyAmount <= 0) {
        return { ok: false, error: "No remaining credit or invoice balance to apply" };
      }
      // FreshBooks lets you date a credit application like any payment; it defaults to today. The
      // payment it makes is checked against the lock date (assertCreatedRecordsUnlocked).
      const applyDate = str(body.date) ?? today;
      if (!isRealIsoDate(applyDate))
        throw httpError(400, "Enter the date the credit is applied as YYYY-MM-DD");

      const payment = createTypedResource(db, "payments", {
        invoiceSourceId: inv.sourceId,
        clientSourceId: links.clientSourceId,
        creditNoteSourceId: cn.sourceId,
        fromCredit: true,
        type: "Credit",
        amount: fmt2(applyAmount, applyCurrency),
        currencyCode: inv.currencyCode || cn.currencyCode || baseCurrency,
        date: applyDate,
        note: isOverpaymentCreditType(cn.creditType)
          ? `Applied overpayment credit #${cn.creditNumber || cn.sourceId}`
          : isPrepaymentCreditType(cn.creditType)
            ? `Applied prepayment #${cn.creditNumber || cn.sourceId}`
            : `Applied Credit Note #${cn.creditNumber || cn.sourceId}`,
        ...(requestId ? { requestId } : {}),
      });

      return {
        ok: true,
        data: getResource(db, "invoices", inv.sourceId),
        creditNote: getResource(db, "creditNotes", cn.sourceId),
        payment,
      };
    }

    case "refund_credit": {
      // FreshBooks: refund a client's credit. Reduces the credit and pays the money back out of cash.
      if (resource !== "creditNotes")
        return { ok: false, error: "Refunds are recorded on a credit" };
      const cn = db.select().from(creditNotes).where(eq(creditNotes.sourceId, sourceId)).get();
      if (!cn || (cn.visibilityState ?? 0) === 1) throw httpError(404, "Credit not found");
      const currency = (cn.currencyCode || baseCurrency).toUpperCase();
      const remainingMinor = creditUsage(db, cn).remainingMinor;
      const requested = body.amount !== undefined ? num(body.amount) : fromMinor(remainingMinor, 3);
      // The exact remaining residue of a whole-unit credit saved before #459 can be refunded (#508).
      if (body.amount !== undefined) {
        const problem = settleAmountProblem(requested, currency, [fromMinor(remainingMinor, 3)]);
        if (problem) throw httpError(400, problem);
      }
      const amountMinor = toMinor(requested, 3);
      if (!(amountMinor > 0)) throw httpError(400, "Refund amount must be greater than 0");
      if (amountMinor > remainingMinor) {
        throw httpError(
          400,
          `The credit only has ${storedMoney(fromMinor(remainingMinor, 3), currency)} ${currency} remaining`,
        );
      }
      const dateVal = str(body.date) ?? today;
      if (!isRealIsoDate(dateVal)) throw httpError(400, "Enter the refund date as YYYY-MM-DD");
      // Lock Date (#211): the refund posts on its own date, so that's the date that must be open.
      // A December refund of a November credit is fine once November is locked.
      assertDateUnlocked(db, dateVal, "refund");
      assertCreditDatedBy(cn, dateVal, "refunded");
      const refunds = creditRefunds(cn.rawJson);
      const nextId = String(refunds.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1);
      const refund = {
        id: nextId,
        amount: storedMoney(fromMinor(amountMinor, 3), currency),
        date: dateVal,
        method: str(body.method ?? body.type),
        note: str(body.note ?? body.notes),
        createdAt: nowIso,
      };
      const raw = isRecord(cn.rawJson) ? { ...cn.rawJson } : {};
      raw.refunds = [...refunds, refund];
      db.update(creditNotes).set({ rawJson: raw }).where(eq(creditNotes.sourceId, sourceId)).run();
      return { ok: true, data: recomputeCreditNoteBalance(db, sourceId), refund };
    }

    case "delete_refund": {
      if (resource !== "creditNotes")
        return { ok: false, error: "Refunds are recorded on a credit" };
      const cn = db.select().from(creditNotes).where(eq(creditNotes.sourceId, sourceId)).get();
      if (!cn) throw httpError(404, "Credit not found");
      const refundId = str(body.refundId ?? body.id);
      const refunds = creditRefunds(cn.rawJson);
      const target = refundId ? refunds.find((r) => r.id === refundId) : undefined;
      if (!target) throw httpError(404, "Refund not found");
      // Lock Date: deleting a refund removes its posting, on the refund's date (not the credit's).
      assertDateUnlocked(db, target.date, "refund");
      // A refund matched to a bank line in a finished reconciliation stays until that is undone.
      assertRecordDeletable(db, "creditRefunds", `${cn.sourceId}:${target.id}`);
      const raw = isRecord(cn.rawJson) ? { ...cn.rawJson } : {};
      raw.refunds = refunds.filter((r) => r.id !== refundId);
      db.update(creditNotes).set({ rawJson: raw }).where(eq(creditNotes.sourceId, sourceId)).run();
      // A bank line matched to this refund (Reconcile) is unmatched again, to be accounted for anew.
      unmatchFromOthers(db, "credit_refund", `${cn.sourceId}:${target.id}`);
      const matchedTx = transactionsMatchedTo(db, "credit_refund", `${cn.sourceId}:${target.id}`);
      for (const id of matchedTx) {
        assertTransactionUnlocked(db, "bankTransactions", id);
        db.delete(bankTransactionMatches)
          .where(eq(bankTransactionMatches.bankTransactionSourceId, id))
          .run();
        db.update(bankTransactions)
          .set({ status: "unmatched" })
          .where(eq(bankTransactions.sourceId, id))
          .run();
      }
      return { ok: true, data: recomputeCreditNoteBalance(db, sourceId) };
    }

    case "start_timer": {
      const existing =
        sourceId !== "new"
          ? db.select().from(timeEntries).where(eq(timeEntries.sourceId, sourceId)).get()
          : undefined;
      // A new timer is started with the id "new". An id that isn't found is an error, as for
      // stop_timer, not a blank timer started in its place.
      if (sourceId !== "new" && !existing) return { ok: false, error: "Time entry not found" };
      if (existing) {
        // Billed time is locked: a timer on it would change its duration (#275).
        assertTimerOnUnbilledTime(db, existing);
        assertProjectTakesTime(db, existing.projectSourceId);
        const raw = isRecord(existing.rawJson) ? { ...existing.rawJson } : {};
        raw.is_logged = false;
        // The entry stays on its day, as the Timer's resume keeps it; stop_timer counts from here.
        raw.timer = { id: Number(sourceId) || 1, is_running: true, started_at: nowIso };
        db.update(timeEntries)
          .set({
            isLogged: false,
            activeTimer: true,
            rawJson: raw,
          })
          .where(eq(timeEntries.sourceId, sourceId))
          .run();
        return { ok: true, data: getResource(db, "timeEntries", sourceId) };
      }
      const created = createTypedResource(
        db,
        "timeEntries",
        {
          ...body,
          duration: 0,
          isLogged: false,
          activeTimer: true,
          startedAt: nowIso,
        },
        options,
      );
      if (created && isRecord(created)) {
        const createdId = String((created as Record<string, unknown>).sourceId ?? "");
        const row = createdId
          ? db.select().from(timeEntries).where(eq(timeEntries.sourceId, createdId)).get()
          : undefined;
        if (row) {
          const raw = isRecord(row.rawJson) ? { ...row.rawJson } : {};
          const timer: Record<string, unknown> = isRecord(raw.timer)
            ? { ...raw.timer }
            : { id: Number(createdId) || 1 };
          timer.is_running = true;
          timer.started_at = nowIso;
          raw.timer = timer;
          db.update(timeEntries)
            .set({ rawJson: raw })
            .where(eq(timeEntries.sourceId, createdId))
            .run();
          return { ok: true, data: getResource(db, "timeEntries", createdId) };
        }
      }
      return { ok: true, data: created };
    }

    case "stop_timer": {
      // An id that isn't found is a 404, not "stop whichever timer is running" (that could be a
      // teammate's). Without an id ("new"), stop this user's running timer.
      let te =
        sourceId && sourceId !== "new"
          ? db.select().from(timeEntries).where(eq(timeEntries.sourceId, sourceId)).get()
          : undefined;
      if (!te && (!sourceId || sourceId === "new")) {
        const mine = actor?.userSourceId ?? null;
        te = db
          .select()
          .from(timeEntries)
          .where(and(eq(timeEntries.activeTimer, true), eq(timeEntries.isLogged, false)))
          .all()
          .find((t) => !mine || !t.identitySourceId || t.identitySourceId === mine);
      }
      if (!te) return { ok: false, error: "Active timer not found" };
      assertTimerOnUnbilledTime(db, te);

      const raw = isRecord(te.rawJson) ? { ...te.rawJson } : {};
      const syncTimer = isRecord(raw.timer) && raw.timer.sync === true ? raw.timer : null;
      if (syncTimer) {
        const baseElapsed = Math.max(0, Math.floor(num(syncTimer.elapsed_sec)));
        const isRunning = Boolean(syncTimer.is_running);
        const timerStart = str(syncTimer.started_at) || te.startedAt;
        const startedMs = isRunning
          ? typeof syncTimer.started_at_ms === "number"
            ? syncTimer.started_at_ms
            : timerStart
              ? entryStartMs(timerStart, loadReportBusinessInfo(db).timezone)
              : Date.now()
          : null;
        const runningElapsed = startedMs
          ? Math.max(0, Math.round((Date.now() - startedMs) / 1000))
          : 0;
        const tracked =
          body.duration !== undefined
            ? Math.round(num(body.duration))
            : Math.max(60, baseElapsed + runningElapsed);
        const resumeId = str(syncTimer.resume_entry_id);
        const target = resumeId
          ? db.select().from(timeEntries).where(eq(timeEntries.sourceId, resumeId)).get()
          : undefined;
        if (target) {
          assertTimerOnUnbilledTime(db, target);
          const nextDuration = savedDuration(
            body.duration !== undefined
              ? (target.duration && target.duration > 0 ? target.duration : 0) + tracked
              : tracked,
            target.duration,
          );
          const targetRaw = isRecord(target.rawJson) ? { ...target.rawJson } : {};
          targetRaw.is_logged = true;
          targetRaw.duration = nextDuration;
          targetRaw.timer = null;
          db.update(timeEntries)
            .set({
              duration: nextDuration,
              isLogged: true,
              activeTimer: false,
              note: body.note !== undefined ? str(body.note) : target.note,
              rawJson: targetRaw,
            })
            .where(eq(timeEntries.sourceId, target.sourceId))
            .run();
          db.delete(timeEntries).where(eq(timeEntries.sourceId, te.sourceId)).run();
          syncTimeEntryRetainer(db, target.sourceId);
          if (target.projectSourceId) recomputeProjectTotals(db, target.projectSourceId);
          return { ok: true, data: getResource(db, "timeEntries", target.sourceId) };
        }
        const nextDuration = savedDuration(tracked, te.duration);
        raw.is_logged = true;
        raw.duration = nextDuration;
        raw.timer = null;
        db.update(timeEntries)
          .set({
            duration: nextDuration,
            isLogged: true,
            activeTimer: false,
            note: body.note !== undefined ? str(body.note) : te.note,
            rawJson: raw,
          })
          .where(eq(timeEntries.sourceId, te.sourceId))
          .run();
        syncTimeEntryRetainer(db, te.sourceId);
        if (te.projectSourceId) recomputeProjectTotals(db, te.projectSourceId);
        return { ok: true, data: getResource(db, "timeEntries", te.sourceId) };
      }

      // A timer resumed on an entry started at raw.timer.started_at; a new one at the entry's start,
      // which a local time gives in the business timezone.
      const timerStart = (isRecord(raw.timer) && str(raw.timer.started_at)) || te.startedAt;
      const startedMs = timerStart
        ? entryStartMs(timerStart, loadReportBusinessInfo(db).timezone)
        : Date.now() - 60_000;
      const elapsed =
        body.duration !== undefined
          ? Math.round(num(body.duration))
          : Math.max(60, Math.round((Date.now() - startedMs) / 1000));
      const nextDuration = savedDuration(
        (te.duration && te.duration > 0 ? te.duration : 0) + elapsed,
        te.duration,
      );

      raw.is_logged = true;
      raw.duration = nextDuration;
      raw.timer = null;

      db.update(timeEntries)
        .set({
          duration: nextDuration,
          isLogged: true,
          activeTimer: false,
          note: body.note !== undefined ? str(body.note) : te.note,
          rawJson: raw,
        })
        .where(eq(timeEntries.sourceId, te.sourceId))
        .run();

      syncTimeEntryRetainer(db, te.sourceId);
      if (te.projectSourceId) recomputeProjectTotals(db, te.projectSourceId);
      return { ok: true, data: getResource(db, "timeEntries", te.sourceId) };
    }

    case "mark_billed": {
      const targetIds = Array.isArray(body.timeEntryIds ?? body.sourceIds)
        ? ((body.timeEntryIds ?? body.sourceIds) as unknown[]).map(String)
        : [sourceId];
      const touchedProjects = new Set<string>();
      const found = targetIds
        .map((id) => db.select().from(timeEntries).where(eq(timeEntries.sourceId, id)).get())
        .filter((te): te is NonNullable<typeof te> => Boolean(te));
      // FreshBooks: Non-Billable time can't be marked billed. Checked for every entry first, so the
      // selection is marked all or none.
      const nonBillable = found.filter((te) => te.billable === false && !te.billed);
      if (nonBillable.length)
        return {
          ok: false,
          error: `${nonBillable.length} of the selected time ${nonBillable.length === 1 ? "entry is" : "entries are"} non-billable and can't be marked billed. Deselect ${nonBillable.length === 1 ? "it" : "them"} and try again.`,
        };

      for (const te of found) {
        const id = te.sourceId;
        const raw = isRecord(te.rawJson) ? { ...te.rawJson, billed: true } : { billed: true };
        db.update(timeEntries)
          .set({ billed: true, rawJson: raw })
          .where(eq(timeEntries.sourceId, id))
          .run();
        if (te.projectSourceId) touchedProjects.add(te.projectSourceId);
      }
      for (const pid of touchedProjects) recomputeProjectTotals(db, pid);
      return { ok: true, data: getResource(db, "timeEntries", sourceId) };
    }

    case "mark_unbilled": {
      // Undo "Mark as Billed". Time billed on an invoice is released by removing it from the invoice.
      const ids = Array.isArray(body.timeEntryIds ?? body.sourceIds)
        ? ((body.timeEntryIds ?? body.sourceIds) as unknown[]).map(String)
        : [sourceId];
      const touched = new Set<string>();
      const billedEntries = ids
        .map((id) => db.select().from(timeEntries).where(eq(timeEntries.sourceId, id)).get())
        .filter((te): te is NonNullable<typeof te> => Boolean(te?.billed));
      // Every entry is checked before any changes, so the selection is unbilled all or none (#275).
      for (const te of billedEntries) {
        const inv = te.invoiceSourceId
          ? db
              .select({ v: invoices.visibilityState })
              .from(invoices)
              .where(eq(invoices.sourceId, te.invoiceSourceId))
              .get()
          : undefined;
        if (inv && Number(inv.v ?? 0) !== 1) {
          return {
            ok: false,
            error: `Time entry ${te.sourceId} is billed on invoice ${invoiceLabel(db, te.invoiceSourceId)}. Remove it from the invoice (or delete the invoice) instead.`,
          };
        }
        const excess = lockedRetainerExcessInvoice(db, te);
        if (excess)
          return {
            ok: false,
            error: `Time entry ${te.sourceId} is in a retainer period whose excess hours are billed on invoice ${invoiceLabel(db, excess)}. Delete that invoice first.`,
          };
      }
      for (const te of billedEntries) {
        const id = te.sourceId;
        // Unbilling retainer time takes it off the retainer ("Apply to retainer" off).
        if (isRetainerTime(te)) detachTimeEntryFromRetainer(db, id);
        for (const pid of releaseTimeEntries(db, [id])) touched.add(pid);
      }
      for (const pid of touched) recomputeProjectTotals(db, pid);
      return { ok: true, data: getResource(db, "timeEntries", sourceId) };
    }

    case "generate_invoice": {
      // Retainers are invoiced by src/server/recurring/retainers.ts (the action op routes them there).
      if (resource === "retainers")
        return { ok: false, error: "Retainers are invoiced through the retainer action." };
      return generateInvoiceFromTime(db, resource, sourceId, body, today, options.canSeeClient);
    }

    case "link_bill":
      return linkBillPaymentToBill(db, sourceId, body, baseCurrency);
    case "keep_supplier_credit":
      return keepBillPaymentAsSupplierCredit(db, sourceId, baseCurrency);

    case "resolve_duplicate": {
      const exp = db.select().from(expenses).where(eq(expenses.sourceId, sourceId)).get();
      if (!exp) return { ok: false, error: "Expense not found" };
      const shouldArchive = Boolean(body.archive ?? body.resolution === "archive");
      // Archiving a deleted expense brings it back into the books, as archive does above.
      if (shouldArchive && Number(exp.visibilityState ?? 0) === 1) {
        const problem = expensePaidAsBillProblem(db, exp as unknown as Record<string, unknown>);
        if (problem) return { ok: false, error: problem };
      }
      const raw: Record<string, unknown> = isRecord(exp.rawJson)
        ? { ...exp.rawJson, isduplicate: false }
        : { isduplicate: false };
      if (shouldArchive) {
        raw.vis_state = 2;
      }
      db.update(expenses)
        .set({
          isDuplicate: false,
          visibilityState: shouldArchive ? 2 : (exp.visibilityState ?? 0),
          updatedAt: nowFb,
          rawJson: raw,
        })
        .where(eq(expenses.sourceId, sourceId))
        .run();

      return { ok: true, data: getResource(db, "expenses", sourceId) };
    }

    default:
      return {
        ok: true,
        data: getResource(db, resource, sourceId),
        message: `Executed ${resource}.${action}`,
      };
  }
}
