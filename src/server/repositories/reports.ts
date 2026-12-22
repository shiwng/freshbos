import { and, desc, eq, sql } from "drizzle-orm";
import { inJsonArray } from "../../db/sql-lists";
import { formatBusinessDate } from "../../shared/field-date-format";
import { lineTimeEntryIds } from "../../shared/line-time-entries";
import type { DatabaseClient } from "../../db/client";
import { allocateBillCash, billsOutstandingAsOf, billsWithLaterPayments } from "./bill-tax";
import {
  isCreditAccount,
  reconciliationMath,
  transactionMatch,
} from "../services/reconciliation-service";
import { validBankMatch } from "./lock-date";
import { MULTIPLE_MATCH } from "./bank-match-records";
import { isUncategorizedName, UNCATEGORIZED_LABEL } from "../../shared/uncategorized";
import { splitEncodedValues } from "../../shared/report-multi-value";
import {
  appEvents,
  bankConnections,
  bankReconciliationItems,
  bankReconciliations,
  bankTransactionMatches,
  bankTransactions,
  billPayments,
  billLines,
  bills,
  billVendors,
  clients,
  creditNoteLines,
  creditNotes,
  estimateLines,
  estimates,
  expenses,
  expenseTaxes,
  invoiceLines,
  invoices,
  journalEntryAccounts,
  journalEntryDetails,
  journalEntrySubAccounts,
  manualJournalEntries,
  mileageTrips,
  onlinePaymentOrders,
  otherIncomes,
  payments,
  projects,
  recurringProfiles,
  recurringRuns,
  retainerPeriods,
  retainers,
  serviceRates,
  services,
  tasks,
  taxes,
  taxPayments,
  timeEntries,
  users,
} from "../../db/schema";
import { businessToday, loadReportBusinessInfo } from "./business-info";
import {
  fromMinor as minorToAmount,
  localDateTimeISO,
  toMinor as amountToMinor,
} from "../../shared/business";
import {
  CASH_MOVE,
  isBalanceSheetType,
  isCashLine,
  isCogsLine,
  loadLedgerLines,
  shownSides,
} from "./ledger";
import {
  activeFirstTaxes,
  createAccountMapper,
  isActiveTax,
  loadCategoriesAt,
  loadPrepaymentRule,
  loadTaxRules,
} from "./account-mapping";
import type { CategorySetting } from "./account-mapping";
import { invoiceLineBasesMinor, isSalesCreditNote, loadTaxLines } from "./tax-lines";
import type { TaxLine } from "./tax-lines";
import type { LedgerLine, LedgerScope, ScopedLedgerLines } from "./ledger";
import {
  allocateInvoiceCash,
  loadSalesCreditCash,
  expenseCost,
  invoiceIncome,
  loadRecoverableExpenseTaxMinor,
  receiptIncome,
} from "./income";
import { docShareMinor, stepSignedPartsMinor, stepTaxPartsMinor } from "./cash-allocation";
import type { CashDocument, CashStep } from "./cash-allocation";
import { getBusinessProfile } from "../settings-store";
import { describeAudit, describeEventPayload, readAudit } from "../../shared/audit-changes";
import { isRecord } from "../app-helpers";
import { loadReportRefunds } from "./report-refunds";
import {
  creditRefunds,
  isOverpaymentCreditType,
  isPrepaymentCreditType,
  overpaymentInvoiceSourceId,
} from "../../shared/credits";
import {
  flatProjectBalance,
  flatProjectsWithoutTime,
  invoicedValueByEntry,
  noRateAdvice,
  projectCurrencyResolver,
  timeRateResolver,
  timeEntryValue,
  valueUnbilledTime,
} from "./time-rates";
import { memberRateBook } from "./project-member-rates";
import { isFlatRateProject } from "../../shared/time-rates";
import { expenseBilledAmount, isUnbilledBillableExpense } from "../../shared/project-expenses";
import { listTeamMembers } from "../services/auth-service";
import type { UnbilledValue } from "./time-rates";
import {
  fiscalStartOf,
  fiscalYearDates,
  fiscalPeriod,
  fiscalYearRange,
  fiscalYearStartOf,
  periodMonths,
} from "../../shared/fiscal-year";
import type { FiscalStart, MonthBucket as SharedMonthBucket } from "../../shared/fiscal-year";
import {
  moneyDecimals,
  formatMinor,
  lineAmountIn,
  moneyScale,
  storedMoney,
  toThousandths,
} from "../../shared/money";
import { stripeConvertedFeeNote } from "../../shared/gateway-amounts";
import { spreadDiscountMinor } from "../../shared/document-math";
import { comparisonPeriod, mergeComparisonRows, parseCompareMode } from "./report-compare";
import {
  breakdownBuckets,
  percentOf,
  pickChangeColumns,
  withPercentOfIncome,
} from "./report-breakdown";
import { taxPaymentReportDate } from "./tax-payments";
import { daysOverdue, isReceivableInvoice } from "../../shared/receivables";
import { invoiceListStatus } from "../../shared/invoice-list";
import type { DepositSettings } from "../../shared/invoice-list";
import { booksCached, memoOn, requestCached } from "./request-cache";
import { IMPORT_ADJUSTMENT_KEY } from "../../shared/late-payments";
import {
  isRecurringActive,
  loadRecurringEvents,
  minDay,
  monthEnds,
  monthLabel,
  recurringTimeline,
  statesAt,
} from "../recurring/mrr-history";
import {
  deletedClientIds,
  nextIssueDate,
  parseFrequency,
  scheduleAnchorDay,
} from "../recurring/recurring";
import {
  currentRetainerPeriod,
  entryDate,
  retainerPeriodEntries,
  retainerPeriodsWithUsage,
} from "./retainer-usage";
import { weekRange } from "../../shared/report-presets";
import { occurrencesPerYear, recurringNetShare } from "../../shared/recurring-revenue";
import { entryHours } from "../../shared/time-rates";
import {
  AUDIT_CHANGE_LABELS,
  AUDIT_CHANGE_TYPES,
  AUDIT_ENTRY_LABELS,
  AUDIT_ENTRY_TYPES,
  auditChangeType,
  auditEntryOptions,
  auditEntryType,
  auditPrefixesOf,
  auditVisibleEntryTypes,
} from "../../shared/audit-filters";
import type { AuditChangeType, AuditEntryType } from "../../shared/audit-filters";
import type { ModuleKey } from "../../shared/roles";
import { sentEmailModuleAllows } from "../../shared/account-emails";

export type ReportColumn = {
  key: string;
  label: string;
  num?: boolean;
  /** A number of hours: shown as "1.50h", exported as the number (#975). */
  hours?: boolean;
  /** Each cell shows as a coloured pill (the Audit Log's Change Type, #976). */
  pill?: boolean;
  align?: "left" | "right" | "center";
  /** "sign": the cell shows green when positive and red when negative (a margin, #971). */
  tone?: "sign";
};

export type ReportRow = {
  label: string;
  cells: Array<string | number>;
  kind?: "section" | "subtotal" | "total" | "line";
  indent?: boolean;
  indentLevel?: 0 | 1 | 2;
  clickable?: boolean;
  badgeCells?: boolean;
  icon?: "cogs" | "none";
  currencySuffix?: boolean;
  href?: string;
  /**
   * Where each cell opens, by cell index, when they differ (an aging bucket opens its own invoices,
   * #967): a cell without one opens nothing. Without this, every amount opens `href`. On a row
   * that isn't `clickable`, a link on the cell's text (a client, an invoice number, #969; a time entry's client and project, #975).
   */
  cellHrefs?: Array<string | null>;
  /** Stays where it is when the page sorts by a column: a summary or notice row (#962). */
  pinned?: boolean;
  /** A link on the row's label (a client's name), #969. */
  labelHref?: string;
  /** The row's money is in this currency, not the report's (All Currencies, #969). */
  currency?: string;
  /** A second, quieter line under the label: Revenue by Client's primary contact (#964). */
  sublabel?: string;
  /** Tells apart rows with the same label when two periods are compared (a client's id). */
  key?: string;
  /** Stable identifier for a collapsible section or parent row (#1003). */
  rowKey?: string;
  /** The `rowKey` of the parent row that folds this row when collapsed (#1003). */
  parentKey?: string;
};

export type Report = {
  type: string;
  title: string;
  companyName?: string;
  subtitle?: string;
  dateRangeLabel?: string;
  accountingMethod?: "accrual" | "cash";
  currency: string;
  availableCurrencies?: string[];
  period: { start: string; end: string };
  /** Profit and Loss compared with an earlier period: that period. */
  comparePeriod?: { start: string; end: string; mode: string };
  columns: ReportColumn[];
  rows: ReportRow[];
  footnotes?: string[];
  summaryCards?: Array<{
    label: string;
    value: string | number;
    isMoney?: boolean;
    /** A money figure in another currency than the report's (All Currencies, #969). */
    currency?: string;
  }>;
  /** Payments Collected: the payment methods it can be filtered to (#969). */
  paymentMethods?: Array<{ value: string; label: string }>;
  /** Audit Log: the next (older) page's cursor, when the period has more events than shown. */
  nextCursor?: string;
  /** Time Entry Details and Team Utilization: the team members they can be filtered to, and the one applied (#588, #974). */
  teamMembers?: Array<{ value: string; label: string; status: string }>;
  teamMember?: string;
  /** Tax Payments: the taxes it can be filtered to (#970). */
  taxes?: Array<{ value: string; label: string }>;
  /** Time Entry Details and Profitability reports: the projects their Project filter offers (#971, #975). */
  projects?: Array<{ value: string; label: string }>;
  /** Time Entry Details: whether Customize Report offers the rate and cost columns (#975). */
  rateColumns?: boolean;
  /** Audit Log: the Entry Types its filter offers, those the member may see (#976). */
  auditEntryTypes?: Array<{ value: string; label: string }>;
  generatedAt: string;
  /**
   * Retainer Summary (#973): the clients with a retainer and every period of their retainers (the
   * Client and Period filters' choices), and the client and period shown.
   */
  retainerClients?: Array<{ value: string; label: string }>;
  retainerPeriods?: Array<{ value: string; label: string; client: string }>;
  retainerClient?: string;
  retainerPeriod?: string;
  /** Choices for a report's own filters, by URL param, when they come from its data (#966). */
  filterOptions?: Record<string, Array<{ value: string; label: string }>>;
  /** Recurring Revenue: MRR at each month end of the period (#635). */
  mrrByMonth?: Array<{ month: string; end: string; label: string; mrr: number }>;
};

export type Params = {
  start?: string;
  end?: string;
  currency?: string;
  method?: string;
  /** Point-in-time reports: balances as of this date (same as `end`). */
  asOf?: string;
  /** Profit and Loss: compare with "previous-period" or "previous-year", side by side. */
  compare?: string;
  /** General Ledger: only this account (its source id), or a sub-account as "sub:<id>". */
  account?: string;
  /** Audit Log: only one record's changes, as "<resource>:<sourceId>" (an invoice's View Audit Log). */
  record?: string;
  /**
   * Payments Collected: "invoice", "credit", "other-income" or "checkout-links" only (FreshBooks'
   * Payment For); all of them when unset.
   */
  paymentFor?: string;
  /** Payments Collected: one or more payment methods, comma-separated, any case (#969, #996). */
  paymentMethod?: string;
  /** Payments Collected: "1" for every currency, each with its own total (#969). */
  allCurrencies?: string;
  /** Audit Log: a page's `nextCursor`, for the events older than that page. */
  cursor?: string;
  /** Time Entry Details and Team Utilization: one team member's time (their user id), deleted members included (#588, #974). */
  teamMember?: string;
  /** Time Entry Details and Project Profitability: one project only (a project's Reports tab). */
  project?: string;
  /** Reports with a Clients filter (#962): the chosen clients' ids, comma-separated. */
  clients?: string;
  /** Reports with a Group By select (#962): the grouping chosen. */
  groupBy?: string;
  /** Retainer Summary (#973): the retainer client shown. */
  client?: string;
  /** Retainer Summary (#973): one retainer period, as "<retainerSourceId>:<periodStart>". */
  period?: string;
  /** Tax Payments: one tax's payments only, by name (case doesn't matter, #970). */
  tax?: string;
  /** Profit and Loss and Revenue by Client: "show" adds FreshBooks' % of Income column (#964). */
  percentOfIncome?: string;
  /** Compared reports: which change columns to keep, "amount", "percent" or "none" (both when unset). */
  changes?: string;
  /** Revenue by Client: "outstanding" for FreshBooks' Total Outstanding instead of revenue (#964). */
  revenueType?: string;
  /** Item Sales: one item, by the name its rows show (single-item alias for `items`, #966). */
  item?: string;
  /** Item Sales: one or more item names (or itemSourceIds), comma-separated with `,` and `%` percent-encoded (#1002). */
  items?: string;
  /** Invoice Details (comma-separated multi-select) and Item Sales: invoice statuses, e.g. "paid,overdue" (#966, #1002). */
  invoiceStatus?: string;
  /** Invoice Details: the date the range applies to, "issue" (default) or "paid" (#966). */
  dateField?: string;
  /** Reports with a Detail view: "details" lists the records behind each summary row (#966). */
  view?: string;
  /** Expense Report's Limit To (#965): "internal" (no client) or "clients" (any client). */
  limitTo?: string;
  /** Expense Report: "1" (or "true") omits personal expenses (#1008). */
  excludePersonal?: string;
  /** Journal Entry: "1" (or "true") includes automatic ledger postings (default: manual entries only, #1085). */
  includeAutomatic?: string;
  /** Time Entry Details: Hours / Statuses, "billed", "unbilled" or "non-billable" (#975). */
  timeStatus?: string;
  /** Customize Report: extra columns to show, comma-separated (Time Entry Details: rate, cost-rate, cost). */
  columns?: string;
  /** Audit Log: one team member's changes (their user id), or "me" for Your Changes (#976). */
  user?: string;
  /** Audit Log: create, delete, edit, settings, status or undelete (#976). */
  changeType?: string;
  /** Audit Log: one entry type (invoice, expense, bank-account, setting…, #976). */
  entryType?: string;
  /** Audit Log: one record, by its number (an invoice's number) or id (#976). */
  entryNumber?: string;
  /** Profitability Details: "yes" adds a per-team-member labour breakdown under each project (#1007). */
  showTeamMembers?: string;
  /** Profit and Loss: "transactionType" groups rows by source document type (#1003). */
  breakdown?: string;
};

/**
 * An Audit Log page cursor: where the previous page ended (the last event's time and key, in the
 * log's newest-first order) and how many events came before it, so the next page carries on there
 * and can say "events 1,001–2,000 of 2,376".
 */
type AuditCursor = { n: number; at: number; key: string };

export function encodeAuditCursor(c: AuditCursor): string {
  return btoa(JSON.stringify([c.n, c.at, c.key]))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function decodeAuditCursor(value: string | undefined): AuditCursor | null {
  if (!value) return null;
  try {
    const [n, at, key] = JSON.parse(atob(value.replaceAll("-", "+").replaceAll("_", "/")));
    if (!Number.isSafeInteger(n) || n < 0 || !Number.isFinite(at) || typeof key !== "string")
      return null;
    return { n, at, key };
  } catch {
    return null;
  }
}

/** An Audit Log record filter ("invoices:12") split into its resource and id, or null. */
export function auditRecordFilter(
  record: string | undefined,
): { resource: string; sourceId: string } | null {
  const m = /^([A-Za-z]+):([\w.-]+)$/.exec(record?.trim() ?? "");
  return m ? { resource: m[1], sourceId: m[2] } : null;
}

/** Base currency plus every currency that appears in the business's own data. */
function listCurrenciesInUse(db: DatabaseClient, baseCurrency: string, selected: string): string[] {
  const set = new Set<string>([
    baseCurrency.toUpperCase(),
    selected.toUpperCase(),
    ...requestCached(db, "report-currencies", () => storedCurrencies(db)),
  ]);
  return Array.from(set).filter(Boolean).sort();
}

/** Every currency the books use (each read is a whole-table scan: once per request). */
function storedCurrencies(db: DatabaseClient): string[] {
  const set = new Set<string>();
  const add = (rows: Array<{ currencyCode: string | null }>) => {
    for (const r of rows) if (r.currencyCode) set.add(r.currencyCode.toUpperCase());
  };
  add(db.selectDistinct({ currencyCode: invoices.currencyCode }).from(invoices).all());
  add(db.selectDistinct({ currencyCode: expenses.currencyCode }).from(expenses).all());
  add(db.selectDistinct({ currencyCode: payments.currencyCode }).from(payments).all());
  add(db.selectDistinct({ currencyCode: bills.currencyCode }).from(bills).all());
  // A currency used only on a retainer or a recurring template is offered too (#962).
  add(db.selectDistinct({ currencyCode: retainers.currencyCode }).from(retainers).all());
  add(
    db
      .selectDistinct({ currencyCode: recurringProfiles.currencyCode })
      .from(recurringProfiles)
      .all(),
  );
  // Other income and credits (a prepayment in another currency): Payments Collected's All
  // Currencies lists them (#969).
  add(db.selectDistinct({ currencyCode: otherIncomes.currencyCode }).from(otherIncomes).all());
  add(db.selectDistinct({ currencyCode: creditNotes.currencyCode }).from(creditNotes).all());
  add(
    db
      .selectDistinct({ currencyCode: journalEntryDetails.currencyCode })
      .from(journalEntryDetails)
      .all(),
  );
  return Array.from(set).filter(Boolean).sort();
}

const n = (v: unknown): number => {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const cleaned = v.replaceAll(",", "").trim();
    const x = Number(cleaned);
    return Number.isFinite(x) ? x : 0;
  }
  if (v && typeof v === "object" && "amount" in (v as Record<string, unknown>)) {
    return n((v as Record<string, unknown>).amount);
  }
  return 0;
};

/** Memoize a loader so it runs at most once, and only if something asks for it. */
const lazy = <T>(load: () => T): (() => T) => {
  let loaded = false;
  let value: T;
  return () => {
    if (!loaded) {
      value = load();
      loaded = true;
    }
    return value;
  };
};

/** Hours and quantities to 2 decimals (not money: money is rounded with roundAmount). */
const round2 = (v: number): number => Math.round((v + Number.EPSILON) * 100) / 100;
const round4 = (v: number): number => Math.round((v + Number.EPSILON) * 10000) / 10000;

/**
 * Money in a report (#481). Every report is in one currency, and its "minor units" are that
 * currency's (moneyScale: cents, or fils for KWD and the other three-decimal currencies), so its
 * sums, splits and rounding keep what the documents keep. runReport sets the scale for the report
 * it builds (synchronously) and puts the previous one back. Values from the books' shared helpers
 * (tax lines, bill and invoice cash allocation) are in the same units for the report's currency.
 *
 * Adding amounts (addMoney, sumMoney) is done in thousandths instead, whatever the report: exact
 * for every stored amount, 2 or 3 decimals, so totals never drift by a cent or a fils, even for
 * data shared between reports of different currencies.
 */
let reportScale = 2;
const toMinor = (v: number | string | null | undefined): number => amountToMinor(v, reportScale);
const fromMinor = (minor: number): number => minorToAmount(minor, reportScale);
/** Money rounded, half away from zero, to the report currency's decimals. */
const roundAmount = (v: number): number => fromMinor(Math.round(v * 10 ** reportScale));
const mills = (v: number | string | null | undefined): number => amountToMinor(v, 3);
const addMoney = (...amounts: Array<number | string | null | undefined>): number =>
  minorToAmount(
    amounts.reduce<number>((sum, a) => sum + mills(a), 0),
    3,
  );

/** Sum money values in integer thousandths so totals never drift by a cent (or a fils). */
const sumMoney = (values: Iterable<number>): number => {
  let minor = 0;
  for (const v of values) minor += mills(v);
  return minorToAmount(minor, 3);
};

type CategoryTreeChild = { id: string; name: string; monthly: number[]; total: number };
type CategoryTreeNode = {
  id: string;
  name: string;
  monthly: number[];
  total: number;
  children: Map<string, CategoryTreeChild>;
};

/**
 * Accumulates monthly and total amounts by parent expense category and sub-category (or by
 * ledger account for lines without a category). Shared by Profit and Loss and Expense Report
 * (#964, #1009) so both roll sub-categories under their parent and merge Uncategorized rows.
 */
function createCategoryTree(colCount: number) {
  const makeSeries = (): number[] => new Array(colCount).fill(0);
  const groups = new Map<string, CategoryTreeNode>();
  const nodeFor = (id: string, name: string): CategoryTreeNode => {
    let group = groups.get(id);
    if (!group) {
      group = { id, name, monthly: makeSeries(), total: 0, children: new Map() };
      groups.set(id, group);
    }
    return group;
  };
  const addTo = (node: { monthly: number[]; total: number }, amt: number, idx: number): void => {
    node.total = addMoney(node.total, amt);
    if (idx >= 0) node.monthly[idx] = addMoney(node.monthly[idx], amt);
  };
  const childOf = (group: CategoryTreeNode, id: string, name: string): CategoryTreeChild => {
    let child = group.children.get(id);
    if (!child) {
      child = { id, name, monthly: makeSeries(), total: 0 };
      group.children.set(id, child);
    }
    return child;
  };
  /** Adds an amount to an expense category's row (under its parent category). */
  const addCategory = (
    cat: CategorySetting | undefined,
    catById: Map<string, CategorySetting>,
    amt: number,
    idx: number,
  ) => {
    const parentCat =
      cat?.parentSourceId && catById.has(cat.parentSourceId)
        ? catById.get(cat.parentSourceId)!
        : cat;
    // An expense with no category and one in a category named "Uncategorized Expenses"
    // (FreshBooks has one, so imports bring it in) share one row (#315). The "Uncategorized"
    // category bank imports create and a Reconcile expense refund with no category join it too.
    const uncategorized = !parentCat || isUncategorizedName(parentCat.category);
    const group = uncategorized
      ? nodeFor("uncategorized", UNCATEGORIZED_LABEL)
      : nodeFor(parentCat.sourceId, parentCat.category ?? UNCATEGORIZED_LABEL);
    addTo(group, amt, idx);
    if (cat && parentCat && cat.sourceId !== parentCat.sourceId)
      addTo(childOf(group, cat.sourceId, cat.category ?? "Subcategory"), amt, idx);
  };
  /** A ledger line with no category: its account's row (and sub-account's). */
  const addAccount = (name: string, child: string | undefined, amt: number, idx: number) => {
    const group = nodeFor(`ledger:${name}`, name);
    addTo(group, amt, idx);
    if (child) addTo(childOf(group, child, child), amt, idx);
  };
  return { groups, addCategory, addAccount };
}

/**
 * Cash basis (#859): one payment's share of the taxable sales on a document's taxed lines, per line.
 * The cumulative taxable amount at each position (the taxed lines' share of what is paid, rounded
 * once, as the P&L's net) is apportioned over the lines by apportionMinor, so a receipt's taxable
 * sales never exceed its income and don't depend on line order. `mag` turns stored amounts into
 * sizes (-1 for a credit note's negative lines); the shares keep the payment's sign.
 */
function stepTaxableMinor(
  doc: CashDocument,
  step: CashStep,
  lines: Array<{ lineKey: string; taxableMinor: number | null }>,
  mag: 1 | -1,
  keyOf: (lineKey: string) => string,
): Map<string, number> {
  const bases = new Map<string, number>();
  for (const tl of lines)
    if (!bases.has(tl.lineKey)) bases.set(tl.lineKey, mag * (tl.taxableMinor ?? 0));
  const keys = [...bases.keys()];
  const parts = keys.map((k) => ({ minor: bases.get(k)!, key: keyOf(k) }));
  // Signed: an exchange's taxed return line takes its base back (#872), split with the sales.
  const total = parts.reduce((s, p) => s + p.minor, 0);
  const shares = stepSignedPartsMinor(doc, parts, (pos) => docShareMinor(doc, total, pos), step);
  return new Map(keys.map((k, i) => [k, shares[i]]));
}

/**
 * Splits an amount (minor units) over weights in proportion, in whole units (largest remainder),
 * so the parts add up exactly. With no positive weight it all goes to the last part.
 */
function splitMinor(totalMinor: number, weights: number[]): number[] {
  const w = weights.map((x) => Math.max(0, x));
  const sum = w.reduce((a, b) => a + b, 0);
  const parts = weights.map(() => 0);
  if (parts.length === 0) return parts;
  if (sum <= 0) {
    parts[parts.length - 1] = totalMinor;
    return parts;
  }
  const sign = totalMinor < 0 ? -1 : 1;
  const abs = Math.abs(totalMinor);
  const shares = spreadDiscountMinor(w, abs);
  return shares.map((x) => x * sign);
}

/** Revenue by Client's row for income that isn't billed to a client (other income). */
const OTHER_INCOME_ROW = "Other Income (not billed to a client)";

/** Transactions listed per account on the Bank Reconciliation Summary. */
const BANK_REC_ROW_LIMIT = 100;
/**
 * Invoice Details and Item Sales' Invoice Status filter (#966), as FreshBooks names the statuses:
 * the status an invoice has today, as the invoice list shows it (src/shared/invoice-list.ts).
 */
const INVOICE_STATUS_LABELS = {
  draft: "Draft",
  sent: "Sent",
  viewed: "Viewed",
  partial: "Partially Paid",
  overdue: "Overdue",
  paid: "Paid",
  "auto-paid": "Auto-Paid",
} as const;
type InvoiceStatusFilter = keyof typeof INVOICE_STATUS_LABELS;
const invoiceStatusFiltersOf = (value: string | undefined): InvoiceStatusFilter[] => {
  if (!value) return [];
  const out: InvoiceStatusFilter[] = [];
  for (const part of value.split(",")) {
    const s = part.trim();
    if (Object.hasOwn(INVOICE_STATUS_LABELS, s) && !out.includes(s as InvoiceStatusFilter)) {
      out.push(s as InvoiceStatusFilter);
    }
  }
  return out;
};
function invoiceStatusMatches(
  i: EnrichedInvoice,
  status: InvoiceStatusFilter,
  today: string,
): boolean {
  if (i.visibilityState === 1) return false;
  if (!isReceivableInvoice(i)) return status === "draft";
  if (status === "draft") return false;
  const shown = invoiceListStatus(i, today, i.deposit).toLowerCase();
  if (status === "auto-paid") return shown === "paid" && i.autoPaid;
  if (status === "partial") return shown === "partially paid" || shown === "deposit paid";
  return shown === status;
}

/** Items listed on the Item Sales report; its totals cover every item. */
const ITEM_SALES_ROW_LIMIT = 200;

/**
 * Accounts Aging and Accounts Payable Aging's Group By (#967), as in FreshBooks: "overdue" (our
 * default) ages what is owed by days past its due date, with a Current column for what isn't due
 * yet; "outstanding" ages it by days since its issue date, 0–30 to 91+.
 */
type AgingMode = "overdue" | "outstanding";
const agingModeOf = (groupBy: string | undefined): AgingMode =>
  groupBy === "outstanding" ? "outstanding" : "overdue";
const AGING_BUCKETS: Record<AgingMode, Array<{ key: string; label: string }>> = {
  overdue: [
    { key: "cur", label: "Current" },
    { key: "1", label: "1–30" },
    { key: "2", label: "31–60" },
    { key: "3", label: "61–90" },
    { key: "4", label: "91+" },
  ],
  // Keys of their own, so a sort by an Overdue column doesn't silently sort another (#992 review).
  outstanding: [
    { key: "o0", label: "0–30" },
    { key: "o1", label: "31–60" },
    { key: "o2", label: "61–90" },
    { key: "o3", label: "91+" },
  ],
};
/** The column (index into AGING_BUCKETS[mode]) an amount `days` past its due or issue date goes in. */
function agingBucketIndex(mode: AgingMode, days: number): number {
  const ranged = days <= 30 ? 0 : days <= 60 ? 1 : days <= 90 ? 2 : 3;
  return mode === "outstanding" ? ranged : days <= 0 ? 0 : ranged + 1;
}
/** The summary cards of an aging report: the total, then its ranges (`totals` ends with the total). */
function agingSummaryCards(mode: AgingMode, totals: number[]) {
  const total = totals[totals.length - 1];
  const first = mode === "outstanding" ? 0 : 1;
  return [
    { label: "Total Outstanding", value: total, isMoney: true },
    {
      label: mode === "outstanding" ? "0–30 Days" : "1–30 Days",
      value: totals[first],
      isMoney: true,
    },
    {
      label: "31–90 Days",
      value: addMoney(totals[first + 1], totals[first + 2]),
      isMoney: true,
    },
    {
      label: mode === "outstanding" ? "91+ Days" : "91+ Days Overdue",
      value: totals[first + 3],
      isMoney: true,
    },
  ];
}
/** A calendar date `days` before `iso` (YYYY-MM-DD). */
function daysBefore(iso: string, days: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}
const txCount = (count: number): string =>
  `${count} ${count === 1 ? "transaction" : "transactions"}`;
/** The project a document line is marked with (its raw `project_id`), or null. */
function rawProjectId(raw: unknown): string | null {
  const r = isRecord(raw) ? raw : {};
  return r.project_id !== undefined && r.project_id !== null && String(r.project_id) !== ""
    ? String(r.project_id)
    : null;
}

const inRange = (date: string | null | undefined, start: string, end: string): boolean => {
  if (!date) return false;
  const d = date.slice(0, 10);
  return d >= start && d <= end;
};

/** Every report type runReport knows (a ":cash" / "--cash" suffix is also accepted). */
export const KNOWN_REPORT_TYPES: ReadonlySet<string> = new Set([
  "account-balances",
  "accounts-aging",
  "accounts-payable-aging",
  "audit-log",
  "balance-sheet",
  "bank-reconciliation",
  "bank-reconciliation-summary",
  "cash-flow",
  "credit-balance",
  "expense-report",
  "general-ledger",
  "invoice-details",
  "item-sales",
  "journal-entry",
  "manual-journal-entry",
  "mileage",
  "online-payments",
  "payments-collected",
  "profit-loss",
  "profitability-details",
  "profitability-summary",
  "project-profitability",
  "recurring-revenue",
  "recurring-revenue-details",
  "retainer-summary",
  "revenue-by-client",
  "tax-payments",
  "tax-summary",
  "team-utilization",
  "time-entry",
  "time-entry-details",
  "trial-balance",
]);

/** The report type without a trailing accounting-method suffix (":cash", "--accrual", ...). */
export function baseReportType(rawType: string): string {
  return rawType.replace(/(:|--)(cash|accrual)$/, "");
}

/** True for a real calendar date written as YYYY-MM-DD (2026-02-30 is not). */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Default report period: the current fiscal year (in the business timezone).
 * Point-in-time reports default to today instead of the end of the fiscal year.
 */
function defaultPeriod(
  params: Params,
  today: string,
  fiscalStart: FiscalStart = { month: 1, day: 1 },
  asOfToday = false,
): { start: string; end: string } {
  // The same fiscal year as the dashboard (shared/fiscal-year.ts).
  const { start: fyStart, end: fyEnd } = fiscalPeriod(today, fiscalStart);
  const start = params.start && params.start.trim() ? params.start.slice(0, 10) : fyStart;
  const end = params.end && params.end.trim() ? params.end.slice(0, 10) : asOfToday ? today : fyEnd;
  return { start, end };
}

/** Team members by user id, for naming who did something: their name, else their email. */
export function userNames(db: DatabaseClient): Map<string, string> {
  const names = new Map<string, string>();
  for (const u of db.select().from(users).all()) {
    const name = [u.firstName, u.lastName].filter(Boolean).join(" ").trim();
    names.set(u.sourceId, name || u.email || `User ${u.sourceId}`);
  }
  return names;
}

/**
 * Who performed an app event, taken from the event payload. Never a hardcoded person. A signed-in
 * member's id is looked up in `names`; an event without one was done by Freshbos itself (a webhook,
 * the scheduler, an import).
 */
export function eventActor(payload: unknown, names: Map<string, string> = new Map()): string {
  const p = (payload ?? {}) as Record<string, unknown>;
  const who = eventActorName(p, names);
  // Changes made through an API token or an AI assistant (MCP) say so (src/server/ops/execute.ts).
  return typeof p.via === "string" && p.via ? `${who} (via ${p.via})` : who;
}

function eventActorName(p: Record<string, unknown>, names: Map<string, string>): string {
  const userId = typeof p.userSourceId === "string" ? p.userSourceId : null;
  if (userId) return names.get(userId) ?? `User ${userId}`;
  const user = (p.user ?? p.actor ?? null) as Record<string, unknown> | string | null;
  if (typeof user === "string" && user.trim()) return user.trim();
  if (user && typeof user === "object") {
    const name = [user.firstName, user.lastName]
      .filter((x) => typeof x === "string" && x)
      .join(" ");
    if (name) return name;
    if (typeof user.email === "string" && user.email) return user.email;
  }
  for (const k of ["actorName", "userName", "userEmail", "actorEmail"]) {
    if (typeof p[k] === "string" && (p[k] as string).trim()) return (p[k] as string).trim();
  }
  return "System";
}

/** First day of the fiscal year containing `date` (YYYY-MM-DD), honouring the year end's day. */
function fiscalYearStart(date: string, startMonth: number, startDay = 1): string {
  return fiscalYearStartOf(date, startMonth, startDay);
}

/**
 * Ledger lines for a point-in-time statement (balance sheet, trial balance) as of `asOf`.
 * Balance-sheet accounts are cumulative from inception. Income and expense accounts
 * only include the current fiscal year; everything earlier is closed into a single
 * "Retained Earnings" equity line so the statement still balances.
 */
function pointInTimeLines(
  details: EnrichedJournalDetail[],
  asOf: string,
  fyStart: string,
  currency: string,
): EnrichedJournalDetail[] {
  const out: EnrichedJournalDetail[] = [];
  let priorEarningsMinor = 0;
  for (const d of details) {
    if (d.currencyCode !== currency || !d.userEnteredDate || d.userEnteredDate > asOf) continue;
    if (isBalanceSheetType(d.accountType)) {
      out.push(d);
    } else if (d.userEnteredDate >= fyStart) {
      out.push(d);
    } else {
      priorEarningsMinor += mills(d.creditAmount) - mills(d.debitAmount);
    }
  }
  if (priorEarningsMinor !== 0) {
    const amt = minorToAmount(Math.abs(priorEarningsMinor), 3);
    out.push({
      sourceId: "retained-earnings",
      entryId: "retained-earnings",
      accountSourceId: null,
      accountName: "Retained Earnings",
      accountNumber: "3900",
      accountType: "equity",
      subAccountSourceId: null,
      subAccountName: "Retained Earnings",
      subAccountNumber: "",
      userEnteredDate: fyStart,
      description: "Net income from prior fiscal years",
      detailType: "closing",
      debitAmount: priorEarningsMinor < 0 ? amt : 0,
      creditAmount: priorEarningsMinor > 0 ? amt : 0,
      currencyCode: currency,
      clientSourceId: null,
      invoiceSourceId: null,
      paymentSourceId: null,
      expenseSourceId: null,
    });
  }
  return out;
}

/** How many times a year a recurring frequency occurs ("m", "2w", "monthly", "quarterly", "y", ...). */
/** A retainer's invoices made so far and in total (0 = no end), from its raw JSON. */
function retainerOccurrences(raw: unknown): { occurrences: number; totalOccurrences: number } {
  const r = isRecord(raw) ? raw : {};
  const count = (v: unknown) =>
    Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0;
  return { occurrences: count(r.occurrences), totalOccurrences: count(r.total_occurrences) };
}

function frequencyLabel(freq: string | null | undefined): string {
  const p = parseFrequency(freq);
  if (!p) return (freq ?? "").trim() || "—";
  const unit = { d: "day", w: "week", m: "month", y: "year" }[p.unit];
  return p.count === 1 ? `Every ${unit}` : `Every ${p.count} ${unit}s`;
}

function isDraftInvoice(i: { status: string | null; v3Status: string | null }): boolean {
  return /draft/i.test(i.v3Status ?? i.status ?? "");
}

/** Whole days from calendar date `a` to `b` (YYYY-MM-DD), independent of any timezone. */
function calendarDaysBetween(a: string, b: string): number {
  const utc = (d: string) =>
    Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((utc(b) - utc(a)) / 86_400_000);
}

/** The business's locale and date format (Settings → Business), for report date labels. */
type DateLabelFormat = { locale: string; dateFormat: string };

/** A date in the business's date format (#586): 12/31/2026, 31/12/2026 or 2026-12-31. */
function humanDate(iso: string, fmt: DateLabelFormat): string {
  return formatBusinessDate(iso, fmt.locale || "en-US", fmt.dateFormat);
}

/** Dates at or past these bounds mean "no limit" (the All Time preset sends 1900-01-01 to 9999-12-31). */
const OPEN_START = "1900-01-01";
const OPEN_END = "9999-12-31";

function formatRangeHuman(start: string, end: string, locale: DateLabelFormat): string {
  const openStart = start <= OPEN_START;
  const openEnd = end >= OPEN_END;
  if (openStart && openEnd) return "All Time";
  if (openStart) return `Up to ${humanDate(end, locale)}`;
  if (openEnd) return `From ${humanDate(start, locale)}`;
  return `For ${humanDate(start, locale)} - ${humanDate(end, locale)}`;
}

/** Point-in-time reports: balances as of the end date (the start date is ignored). */
export const AS_OF_REPORTS = new Set([
  // Profitability (#971): each project's whole life up to the date, as FreshBooks' As Of.
  "project-profitability",
  "profitability-summary",
  "profitability-details",
  "balance-sheet",
  "trial-balance",
  "account-balances",
  "accounts-aging",
  "accounts-payable-aging",
]);

function formatAsOfHuman(asOf: string, locale: DateLabelFormat): string {
  return `As of ${humanDate(asOf, locale)}`;
}

type MonthBucket = SharedMonthBucket;

/** A report's monthly columns (see periodMonths); "Jan 25" labels when the period spans years. */
function getMonthBuckets(start: string, end: string): MonthBucket[] | null {
  const buckets = periodMonths(start, end);
  if (!buckets) return null;
  const multiYear = buckets[0].year !== buckets.at(-1)!.year;
  return multiYear
    ? buckets.map((b) => ({ ...b, label: `${b.label} ${String(b.year).slice(2)}` }))
    : buckets;
}

type EnrichedInvoice = {
  sourceId: string;
  clientSourceId: string | null;
  clientFallbackName?: string;
  invoiceNumber: string | null;
  status: string | null;
  v3Status: string | null;
  currencyCode: string;
  amount: number;
  paidAmount: number;
  outstanding: number;
  taxTotal: number;
  netAmount: number;
  createDate: string | null;
  dueDate: string | null;
  datePaid: string | null;
  poNumber: string | null;
  description: string | null;
  visibilityState: number;
  /** "paid", "auto-paid", "partial" or "unpaid" (FreshBooks' payment_status). */
  paymentStatus: string | null;
  displayStatus: string | null;
  /** Paid by an automatic charge: FreshBooks' Auto-Paid, or Freshbos's own auto-bill (#966). */
  autoPaid: boolean;
  /** Its deposit, if it asks for one: the invoice list's Deposit Paid status needs it. */
  deposit: DepositSettings;
};

type EnrichedInvoiceLine = {
  invoiceSourceId: string;
  sourceId: string;
  itemSourceId: string | null;
  expenseSourceId: string | null;
  name: string;
  description: string;
  quantity: number;
  unitCostAmount: number;
  /** Line subtotal before the invoice discount. */
  amount: number;
  /** Line subtotal after its share of the invoice discount (what tax and income are based on). */
  discountedAmount: number;
  currencyCode: string;
  taxName1: string | null;
  taxRate1: string | null;
  taxAmount1: number;
  taxName2: string | null;
  taxRate2: string | null;
  taxAmount2: number;
};

type EnrichedPayment = {
  sourceId: string;
  invoiceSourceId: string | null;
  invoiceNumber: string | null;
  clientSourceId: string | null;
  clientFallbackName?: string;
  type: string;
  note: string | null;
  currencyCode: string;
  amount: number;
  date: string;
  fromCredit: boolean;
  /** The credit a payment from credit was taken from, when known. */
  creditNoteSourceId: string | null;
  visibilityState: number;
};

type EnrichedJournalDetail = LedgerLine;

/** Loads all invoices & invoice lines from the app's own tables. */
function loadEnrichedInvoicesAndLines(
  db: DatabaseClient,
  baseCurrency: string,
): {
  invoices: EnrichedInvoice[];
  lines: EnrichedInvoiceLine[];
} {
  // Once per request (the dashboard runs several reports), see ./request-cache.ts.
  return requestCached(db, `report-invoices:${baseCurrency}`, () =>
    loadEnrichedInvoicesAndLinesUncached(db, baseCurrency),
  );
}

function loadEnrichedInvoicesAndLinesUncached(
  db: DatabaseClient,
  baseCurrency: string,
): {
  invoices: EnrichedInvoice[];
  lines: EnrichedInvoiceLine[];
} {
  // Only the columns used below: the raw and settings JSON of every invoice is most of its size.
  const dbInvs = db
    .select({
      sourceId: invoices.sourceId,
      clientSourceId: invoices.clientSourceId,
      organization: invoices.organization,
      firstName: invoices.firstName,
      lastName: invoices.lastName,
      invoiceNumber: invoices.invoiceNumber,
      status: invoices.status,
      v3Status: invoices.v3Status,
      displayStatus: invoices.displayStatus,
      currencyCode: invoices.currencyCode,
      amount: invoices.amount,
      paidAmount: invoices.paidAmount,
      outstanding: invoices.outstanding,
      createDate: invoices.createDate,
      dueDate: invoices.dueDate,
      datePaid: invoices.datePaid,
      poNumber: invoices.poNumber,
      description: invoices.description,
      visibilityState: invoices.visibilityState,
      paymentStatus: invoices.paymentStatus,
      depositPercent: sql<unknown>`case when json_valid(${invoices.rawJson}) then coalesce(json_extract(${invoices.rawJson}, '$.depositPercent'), json_extract(${invoices.rawJson}, '$.deposit_percentage'), json_extract(${invoices.rawJson}, '$.deposit_percent')) end`,
      depositAmount: sql<unknown>`case when json_valid(${invoices.rawJson}) then coalesce(json_extract(${invoices.rawJson}, '$.depositAmount'), json_extract(${invoices.rawJson}, '$.deposit_amount')) end`,
      autoPaid: sql<number>`case when lower(coalesce(${invoices.paymentStatus}, '')) = 'auto-paid' or lower(coalesce(${invoices.autobillStatus}, '')) = 'success' or (json_valid(${invoices.rawJson}) and json_extract(${invoices.rawJson}, '$.autobill.status') = 'paid') then 1 else 0 end`,
    })
    .from(invoices)
    .all();
  // Only the columns used, and of each line's raw JSON only what marks a late fee or an import
  // adjustment (src/shared/late-payments.ts): every line's whole JSON is tens of megabytes in
  // large books.
  const dbLines = db
    .select({
      id: invoiceLines.id,
      invoiceSourceId: invoiceLines.invoiceSourceId,
      sourceId: invoiceLines.sourceId,
      itemSourceId: invoiceLines.itemSourceId,
      expenseSourceId: invoiceLines.expenseSourceId,
      rawExpenseId: sql<unknown>`case when json_valid(${invoiceLines.rawJson}) then coalesce(json_extract(${invoiceLines.rawJson}, '$.expenseSourceId'), json_extract(${invoiceLines.rawJson}, '$.expense_id'), json_extract(${invoiceLines.rawJson}, '$.expenseid')) end`,
      name: invoiceLines.name,
      description: invoiceLines.description,
      quantity: invoiceLines.quantity,
      unitCostAmount: invoiceLines.unitCostAmount,
      amount: invoiceLines.amount,
      currencyCode: invoiceLines.currencyCode,
      taxName1: invoiceLines.taxName1,
      taxRate1: invoiceLines.taxRate1,
      taxAmount1: invoiceLines.taxAmount1,
      taxName2: invoiceLines.taxName2,
      taxRate2: invoiceLines.taxRate2,
      taxAmount2: invoiceLines.taxAmount2,
      lateFee: sql<number>`case when json_valid(${invoiceLines.rawJson}) and json_type(${invoiceLines.rawJson}, '$.late_fee') = 'true' then 1 else 0 end`,
      importAdjustment: sql<number>`case when json_valid(${invoiceLines.rawJson}) and json_type(${invoiceLines.rawJson}, ${`$.${IMPORT_ADJUSTMENT_KEY}`}) = 'true' then 1 else 0 end`,
    })
    .from(invoiceLines)
    .all()
    .map(({ lateFee, importAdjustment, ...l }) => ({
      ...l,
      rawJson:
        lateFee || importAdjustment
          ? {
              ...(lateFee ? { late_fee: true } : {}),
              ...(importAdjustment ? { [IMPORT_ADJUSTMENT_KEY]: true } : {}),
            }
          : null,
    }));

  const linesByInv = new Map<string, EnrichedInvoiceLine[]>();
  const allLines: EnrichedInvoiceLine[] = [];
  /** Each line's raw JSON, which marks a late fee or an import adjustment line. */
  const rawByLine = new Map<EnrichedInvoiceLine, unknown>();

  const normalizeExpenseId = (v: unknown): string | null => {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    return s && s !== "0" ? s : null;
  };
  for (const l of dbLines) {
    const el: EnrichedInvoiceLine = {
      invoiceSourceId: l.invoiceSourceId,
      sourceId: l.sourceId ?? String(l.id),
      itemSourceId: l.itemSourceId ?? null,
      expenseSourceId: normalizeExpenseId(l.expenseSourceId) ?? normalizeExpenseId(l.rawExpenseId),
      name: l.name ?? "",
      description: l.description ?? "",
      quantity: n(l.quantity),
      unitCostAmount: n(l.unitCostAmount),
      amount: n(l.amount),
      discountedAmount: n(l.amount),
      currencyCode: (l.currencyCode || baseCurrency).toUpperCase(),
      taxName1: l.taxName1 || null,
      taxRate1: l.taxRate1 || null,
      taxAmount1: n(l.taxAmount1),
      taxName2: l.taxName2 || null,
      taxRate2: l.taxRate2 || null,
      taxAmount2: n(l.taxAmount2),
    };
    allLines.push(el);
    rawByLine.set(el, l.rawJson);
    const list = linesByInv.get(el.invoiceSourceId) ?? [];
    list.push(el);
    linesByInv.set(el.invoiceSourceId, list);
  }

  const invMap = new Map<string, EnrichedInvoice>();
  for (const i of dbInvs) {
    const invLines = linesByInv.get(i.sourceId) ?? [];
    const lineTaxSum = sumMoney(invLines.flatMap((l) => [l.taxAmount1, l.taxAmount2]));
    const amt = n(i.amount);
    // Each line's base after the invoice discount, allocated exactly as the invoice did, so line
    // figures (taxable sales, Item Sales) add up to the income on the P&L.
    // In the invoice's own currency's minor units (cents, or fils for KWD, #481).
    const invCurrency = (i.currencyCode || baseCurrency).toUpperCase();
    const bases = invoiceLineBasesMinor(
      amt,
      invLines.map((l) => ({ ...l, rawJson: rawByLine.get(l) })),
      invCurrency,
    );
    invLines.forEach(
      (l, idx) => (l.discountedAmount = minorToAmount(bases[idx], moneyScale(invCurrency))),
    );
    const out = n(i.outstanding);
    const paid =
      i.paidAmount !== null && i.paidAmount !== undefined
        ? n(i.paidAmount)
        : Math.max(0, addMoney(amt, -out));
    invMap.set(i.sourceId, {
      sourceId: i.sourceId,
      clientSourceId: i.clientSourceId,
      clientFallbackName:
        i.organization || [i.firstName, i.lastName].filter(Boolean).join(" ") || undefined,
      invoiceNumber: i.invoiceNumber,
      status: i.status,
      v3Status: i.v3Status ?? i.displayStatus ?? i.status,
      currencyCode: (i.currencyCode || baseCurrency).toUpperCase(),
      amount: amt,
      paidAmount: paid,
      outstanding: out,
      taxTotal: lineTaxSum,
      netAmount: addMoney(amt, -lineTaxSum),
      createDate: i.createDate,
      dueDate: i.dueDate,
      datePaid: i.datePaid,
      poNumber: i.poNumber,
      description: i.description,
      visibilityState: i.visibilityState ?? 0,
      paymentStatus: i.paymentStatus,
      displayStatus: i.displayStatus,
      autoPaid: Boolean(i.autoPaid),
      deposit: { percent: i.depositPercent, amount: i.depositAmount },
    });
  }

  return {
    invoices: Array.from(invMap.values()),
    lines: allLines,
  };
}

/** Loads all (non-deleted) payments from the app's own tables. */
const paymentsByInvoices = new WeakMap<EnrichedInvoice[], EnrichedPayment[]>();

function loadEnrichedPayments(
  db: DatabaseClient,
  enrichedInvoices: EnrichedInvoice[],
  baseCurrency: string,
): EnrichedPayment[] {
  return memoOn(paymentsByInvoices, enrichedInvoices, () =>
    loadEnrichedPaymentsUncached(db, enrichedInvoices, baseCurrency),
  );
}

function loadEnrichedPaymentsUncached(
  db: DatabaseClient,
  enrichedInvoices: EnrichedInvoice[],
  baseCurrency: string,
): EnrichedPayment[] {
  const dbPays = db
    .select({
      sourceId: payments.sourceId,
      invoiceSourceId: payments.invoiceSourceId,
      clientSourceId: payments.clientSourceId,
      type: payments.type,
      gateway: payments.gateway,
      note: payments.note,
      currencyCode: payments.currencyCode,
      amount: payments.amount,
      date: payments.date,
      fromCredit: payments.fromCredit,
      creditNoteSourceId: payments.creditNoteSourceId,
      visibilityState: payments.visibilityState,
    })
    .from(payments)
    .all();
  const invById = new Map(enrichedInvoices.map((i) => [i.sourceId, i]));
  const result: EnrichedPayment[] = [];

  for (const p of dbPays) {
    if (p.visibilityState === 1) continue;
    const inv = p.invoiceSourceId ? invById.get(p.invoiceSourceId) : undefined;
    const cur = (p.currencyCode || inv?.currencyCode || baseCurrency).toUpperCase();
    const amt = n(p.amount);
    const dt = (p.date ?? "").slice(0, 10);
    result.push({
      sourceId: p.sourceId,
      invoiceSourceId: p.invoiceSourceId,
      invoiceNumber: inv?.invoiceNumber ?? null,
      clientSourceId: p.clientSourceId ?? inv?.clientSourceId ?? null,
      clientFallbackName: inv?.clientFallbackName,
      type: p.type || p.gateway || "Payment",
      note: p.note,
      currencyCode: cur,
      amount: amt,
      date: dt,
      fromCredit: Boolean(p.fromCredit || p.creditNoteSourceId),
      creditNoteSourceId: p.creditNoteSourceId ?? null,
      visibilityState: p.visibilityState ?? 0,
    });
  }

  return result;
}

/** Tests turn this off to check that a scoped ledger gives the same reports as the whole one. */
export const LEDGER_SCOPING = { enabled: true };

/** Ledger lines built from the same invoice, line and payment arrays (they are only reused in one request). */
const ledgerByInputs = new WeakMap<
  EnrichedInvoice[],
  WeakMap<EnrichedPayment[], WeakMap<EnrichedInvoiceLine[], Map<string, ScopedLedgerLines>>>
>();

/**
 * All ledger lines: stored journal lines plus balanced lines derived from the app's own
 * transactions; with a `scope`, a report's view of them (src/server/repositories/ledger.ts
 * LedgerScope). Built once per set of inputs and scope: several reports (and the dashboard) read
 * it more than once. Callers must not change the lines.
 */
function loadEnrichedJournalDetails(
  db: DatabaseClient,
  enrichedInvoices: EnrichedInvoice[],
  enrichedPayments: EnrichedPayment[],
  invoiceLinesForLedger: EnrichedInvoiceLine[],
  baseCurrency: string,
  scope?: LedgerScope,
): ScopedLedgerLines {
  const byPayments = memoOn(ledgerByInputs, enrichedInvoices, () => new WeakMap());
  const byLines = memoOn(byPayments, enrichedPayments, () => new WeakMap());
  const byScope = memoOn(byLines, invoiceLinesForLedger, () => new Map());
  const key = scope ? ledgerScopeKey(scope) : "";
  const hit = byScope.get(key);
  if (hit) return hit;
  const lines = loadLedgerLines(db, {
    baseCurrency,
    expenseTaxRecoverable: loadReportBusinessInfo(db).expenseTaxRecoverable,
    invoices: enrichedInvoices,
    invoiceLines: invoiceLinesForLedger,
    payments: enrichedPayments,
    scope,
  });
  byScope.set(key, lines);
  return lines;
}

/** A name for a ledger view (everything but the `keep` function, which `keepKey` names). */
function ledgerScopeKey(scope: LedgerScope): string {
  return [
    scope.currency,
    scope.end,
    scope.foldBefore,
    (scope.breaks ?? []).join(","),
    scope.keepKey ?? "",
    scope.fold ?? "",
    scope.maxLines ?? "",
    scope.newest ?? "",
    scope.statsFrom ?? "",
    scope.byAccountOnly ? "a" : "",
  ].join("|");
}

/**
 * The closed period's books: every ledger line dated on or before `date`, in every currency, as one
 * comparable string (date, account, sub-account, currency, amounts and the documents each line
 * belongs to; names are left out, so renaming an account or category doesn't count as a change).
 * Writers that can't go through the lock-date guards, like the FreshBooks import, compare it
 * before and after a write so nothing changes a posting on or before the lock date (#211).
 */
export function lockedPostingsFingerprint(db: DatabaseClient, date: string): string {
  const baseCurrency = loadReportBusinessInfo(db).baseCurrency;
  const data = loadEnrichedInvoicesAndLines(db, baseCurrency);
  const pays = loadEnrichedPayments(db, data.invoices, baseCurrency);
  // An order-free sum of each line's hashes, read as the ledger is posted: years of lines are never
  // all held in memory (a Durable Object has 128 MB).
  let count = 0;
  let sumA = 0;
  let sumB = 0;
  loadLedgerLines(db, {
    baseCurrency,
    expenseTaxRecoverable: loadReportBusinessInfo(db).expenseTaxRecoverable,
    invoices: data.invoices,
    invoiceLines: data.lines,
    payments: pays,
    onLine: (d) => {
      if ((d.userEnteredDate ?? "").slice(0, 10) > date) return;
      const text = [
        (d.userEnteredDate ?? "").slice(0, 10),
        d.accountNumber || d.accountName,
        d.accountType,
        d.subAccountSourceId ?? "",
        d.currencyCode,
        d.debitAmount,
        d.creditAmount,
        d.invoiceSourceId ?? "",
        d.paymentSourceId ?? "",
        d.expenseSourceId ?? "",
      ].join("|");
      count += 1;
      sumA = (sumA + hash32(text, 0x811c9dc5)) % 4_294_967_296;
      sumB = (sumB + hash32(text, 0x01000193)) % 4_294_967_296;
    },
  });
  return `${count}:${sumA}:${sumB}`;
}

/** FNV-1a over a string's UTF-16 code units, from `seed`. */
function hash32(text: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Sales tax payments in a currency that count in a report period (see taxPaymentReportDate). */
function taxPaymentsForPeriod(db: DatabaseClient, currency: string, start: string, end: string) {
  return db
    .select()
    .from(taxPayments)
    .all()
    .filter(
      (tp) =>
        tp.currencyCode.toUpperCase() === currency && inRange(taxPaymentReportDate(tp), start, end),
    );
}

export type UnbilledTimeSummary = {
  /** The currency `billableAmount` is in: the one asked for, else the business's base currency. */
  currency: string;
  totalSeconds: number;
  totalHours: number;
  /** What the unbilled time in `currency` would bill (time of clients billed in other currencies isn't added in). */
  billableAmount: number;
  /** Unbilled seconds with no rate under the project's billing method; not valued in billableAmount. */
  unratedSeconds: number;
  entriesCount: number;
  /**
   * Every currency the unbilled time bills in (its client's currency, else the base currency),
   * base currency first: an invoice is in one currency, so amounts in different currencies are
   * never added together (#352). Hours, entries and unrated time cover all currencies.
   */
  /**
   * Each client's unbilled time (FreshBooks breaks Unbilled Time down by client, #565), in the
   * client's currency, with the hours of each of its projects. "" is time with no client.
   */
  byClient: Array<{
    clientSourceId: string;
    clientName: string;
    currency: string;
    seconds: number;
    amount: number;
    unratedSeconds: number;
    entries: number;
    projects: Array<{ projectSourceId: string; title: string; seconds: number }>;
  }>;
  byCurrency: Array<{
    currency: string;
    seconds: number;
    amount: number;
    unratedSeconds: number;
    entries: number;
  }>;
};

/**
 * The currency a time entry bills in: its client's (the entry's own client, else its project's),
 * else the business's base currency, as generate_invoice picks it.
 */
export function timeEntryCurrencyResolver(
  db: DatabaseClient,
): (te: { clientSourceId?: string | null; projectSourceId?: string | null }) => string {
  const base = loadReportBusinessInfo(db).baseCurrency.toUpperCase();
  const projectClient = new Map(
    db
      .select({ sourceId: projects.sourceId, clientSourceId: projects.clientSourceId })
      .from(projects)
      .all()
      .map((p) => [p.sourceId, p.clientSourceId]),
  );
  const clientCurrency = new Map(
    db
      .select({ sourceId: clients.sourceId, currencyCode: clients.currencyCode })
      .from(clients)
      .all()
      .map((c) => [c.sourceId, (c.currencyCode || "").toUpperCase()]),
  );
  return (te) => {
    const client =
      te.clientSourceId || (te.projectSourceId ? projectClient.get(te.projectSourceId) : null);
    return (client && clientCurrency.get(client)) || base;
  };
}

/** No unbilled time: what a member who can't open time entries gets. */
export function emptyUnbilledTime(db: DatabaseClient, currency?: string): UnbilledTimeSummary {
  const base = loadReportBusinessInfo(db).baseCurrency.toUpperCase();
  return {
    currency: (currency?.trim() || base).toUpperCase(),
    totalSeconds: 0,
    totalHours: 0,
    billableAmount: 0,
    unratedSeconds: 0,
    entriesCount: 0,
    byCurrency: [],
    byClient: [],
  };
}

/**
 * Unbilled, billable time (optionally in one fiscal year), valued with the shared rate rule
 * (src/shared/time-rates.ts), exactly as generate_invoice would bill it: hourly entries at
 * hours x rate, and each flat-rate project with the rest of its price still to bill, once (with or
 * without unbilled time). Amounts are kept per currency (the client's), never added across currencies.
 */
export function summarizeUnbilledTime(
  db: DatabaseClient,
  options: {
    year?: number;
    /** A date range (YYYY-MM-DD, inclusive) instead of a fiscal year (#565). */
    start?: string;
    end?: string;
    allowClient?: ((clientSourceId: string | null) => boolean) | null;
    /** The currency of `billableAmount` (default: the business's base currency). */
    currency?: string;
  } = {},
): UnbilledTimeSummary {
  const info = loadReportBusinessInfo(db);
  const base = info.baseCurrency.toUpperCase();
  const currency = (options.currency?.trim() || base).toUpperCase();
  // `year` is a fiscal year (the year it starts in).
  const range =
    options.start || options.end
      ? { start: options.start || "0000-01-01", end: options.end || "9999-12-31" }
      : options.year
        ? fiscalYearRange(options.year, info.fiscalYearStartMonth, info.fiscalYearStartDay)
        : null;
  const allow = options.allowClient;
  // Projects' clients and titles, and clients' currencies and names: two columns more than the
  // currency rule needs, for the by-client breakdown.
  const projectRows = new Map(
    db
      .select({
        sourceId: projects.sourceId,
        clientSourceId: projects.clientSourceId,
        title: projects.title,
      })
      .from(projects)
      .all()
      .map((p) => [p.sourceId, p]),
  );
  const clientRows = new Map(
    db
      .select({
        sourceId: clients.sourceId,
        currencyCode: clients.currencyCode,
        organization: clients.organization,
        firstName: clients.firstName,
        lastName: clients.lastName,
        email: clients.email,
      })
      .from(clients)
      .all()
      .map((c) => [c.sourceId, c]),
  );
  const clientOf = (te: { clientSourceId?: string | null; projectSourceId?: string | null }) =>
    te.clientSourceId ||
    (te.projectSourceId ? (projectRows.get(te.projectSourceId)?.clientSourceId ?? null) : null);
  // The client's currency, else the base currency, as generate_invoice picks it.
  const currencyOf = (client: string | null) =>
    (client && (clientRows.get(client)?.currencyCode || "").toUpperCase()) || base;
  const SEP = "\u0000";
  // Valued per currency, client and project (hourly time is rounded per entry, so the parts add
  // up to the totals), then added up into currencies and clients.
  const { total, byProject: byKey } = valueUnbilledTime(
    db,
    (te) => {
      if (allow && !allow(clientOf(te))) return false;
      if (!range) return true;
      const date = (te.localStartedAt || te.startedAt || "").slice(0, 10);
      return date >= range.start && date <= range.end;
    },
    (te) => {
      const client = clientOf(te);
      return [currencyOf(client), client ?? "", te.projectSourceId ?? ""].join(SEP);
    },
  );
  // A flat-rate project with nothing unbilled logged still has the rest of its price to bill (all
  // of it, or what earlier hourly billing left), as Generate Invoice and unbilled_summary offer it
  // (#660). Not dated, so no date range drops it; a project with no client isn't invoiced.
  for (const p of flatProjectsWithoutTime(db)) {
    const client = p.clientSourceId ?? null;
    if (!client || (allow && !allow(client))) continue;
    const code = currencyOf(client);
    const balance = flatProjectBalance(p, code);
    if (!(balance > 0)) continue;
    const key = [code, client, p.sourceId].join(SEP);
    const v = byKey.get(key) ?? { seconds: 0, amount: 0, unratedSeconds: 0, entries: 0 };
    // As Generate Invoice bills it: in the currency's decimals.
    v.amount = (Math.round(v.amount * 1000) + toThousandths(lineAmountIn(1, balance, code))) / 1000;
    byKey.set(key, v);
  }
  // In thousandths, as valueUnbilledTime values it (exact for fils and whole yen, #616).
  type Sum = { seconds: number; mills: number; unratedSeconds: number; entries: number };
  const add = (into: Sum, v: UnbilledValue) => {
    into.seconds += v.seconds;
    into.mills += Math.round(v.amount * 1000);
    into.unratedSeconds += v.unratedSeconds;
    into.entries += v.entries;
  };
  const blank = (): Sum => ({ seconds: 0, mills: 0, unratedSeconds: 0, entries: 0 });
  const currencySums = new Map<string, Sum>();
  const clientSums = new Map<string, Sum & { projects: Map<string, number> }>();
  for (const [key, v] of byKey) {
    const [code, client, project] = key.split(SEP);
    const c = currencySums.get(code) ?? blank();
    currencySums.set(code, c);
    add(c, v);
    const ck = `${client}${SEP}${code}`;
    const cl = clientSums.get(ck) ?? { ...blank(), projects: new Map<string, number>() };
    clientSums.set(ck, cl);
    add(cl, v);
    if (project) cl.projects.set(project, (cl.projects.get(project) ?? 0) + v.seconds);
  }
  const byCurrency = Array.from(currencySums, ([code, v]) => ({
    currency: code,
    seconds: v.seconds,
    amount: v.mills / 1000,
    unratedSeconds: v.unratedSeconds,
    entries: v.entries,
  })).sort((a, b) =>
    a.currency === base ? -1 : b.currency === base ? 1 : a.currency.localeCompare(b.currency),
  );
  const clientName = (id: string) => {
    const c = clientRows.get(id);
    return c
      ? c.organization || [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || id
      : "";
  };
  const byClient = Array.from(clientSums, ([key, v]) => {
    const [client, code] = key.split(SEP);
    return {
      clientSourceId: client,
      clientName: clientName(client),
      currency: code,
      seconds: v.seconds,
      amount: v.mills / 1000,
      unratedSeconds: v.unratedSeconds,
      entries: v.entries,
      projects: Array.from(v.projects, ([id, seconds]) => ({
        projectSourceId: id,
        title: projectRows.get(id)?.title ?? "",
        seconds,
      })).sort((a, b) => b.seconds - a.seconds),
    };
  }).sort((a, b) => b.amount - a.amount || b.seconds - a.seconds);
  const byCurrencyMap = new Map(byCurrency.map((c) => [c.currency, c]));
  return {
    currency,
    totalSeconds: total.seconds,
    totalHours: round2(total.seconds / 3600),
    billableAmount: byCurrencyMap.get(currency)?.amount ?? 0,
    unratedSeconds: total.unratedSeconds,
    entriesCount: total.entries,
    byCurrency,
    byClient,
  };
}

export type MonthlyProfitLoss = {
  month: string;
  label: string;
  incomeBilled: number;
  cashCollected: number;
  /** Accrual-basis expenses (including cost of goods sold). */
  expenses: number;
  /** Cash-basis expenses (bills count when paid). */
  cashExpenses: number;
  netProfit: number;
  cashNetProfit: number;
};

/** Twelve months of profit and loss for a fiscal year (the year it starts in), straight from the Profit and Loss report. */
export function monthlyProfitLoss(
  db: DatabaseClient,
  year: number,
  currency: string,
): MonthlyProfitLoss[] {
  const fiscal = fiscalStartOf(loadReportBusinessInfo(db));
  const range = { ...fiscalYearDates(year, fiscal), currency };
  const pick = (method: "accrual" | "cash") => {
    const r = runReport(db, "profit-loss", { ...range, method });
    const row = (pred: (x: ReportRow) => boolean) =>
      r.rows
        .find(pred)
        ?.cells.slice(0, 12)
        .map((c) => n(c)) ?? new Array(12).fill(0);
    const income = row((x) => x.label === "Total Income");
    const cogs = row((x) => x.label === "Cost of Goods Sold");
    const exp = row((x) => x.label === "Total Expenses");
    const net = row((x) => x.kind === "total");
    return { income, expenses: exp.map((v, i) => addMoney(v, cogs[i])), net };
  };
  const accrual = pick("accrual");
  const cash = pick("cash");
  return (periodMonths(range.start, range.end) ?? []).map(({ key, label }, i) => ({
    month: key,
    label,
    incomeBilled: accrual.income[i],
    cashCollected: cash.income[i],
    expenses: accrual.expenses[i],
    cashExpenses: cash.expenses[i],
    netProfit: accrual.net[i],
    cashNetProfit: cash.net[i],
  }));
}

/**
 * Reports that sum the whole business's books (or its team), which can't be narrowed to some
 * clients. Members whose Client Access hides clients can't run them; the client reports (revenue,
 * invoices, payments, aging, credits, items, time, profitability, retainers, recurring revenue)
 * count only the clients they see.
 */
export const BUSINESS_WIDE_REPORTS: ReadonlySet<string> = new Set([
  "account-balances",
  // Bills belong to vendors, not clients, so AP Aging cannot be narrowed to a subset of clients;
  // it stays all-or-nothing for members whose Client Access hides clients (#991).
  "accounts-payable-aging",
  "audit-log",
  "balance-sheet",
  "bank-reconciliation",
  "bank-reconciliation-summary",
  "cash-flow",
  "general-ledger",
  "journal-entry",
  "manual-journal-entry",
  "profit-loss",
  "tax-summary",
  // Its Net Tax Owing is the whole business's Sales Tax Summary (#970).
  "tax-payments",
  "team-utilization",
  "trial-balance",
]);

/**
 * Each time entry's team member by name, former and deleted members too (their records stay on the
 * books), the way Time Entry Details names them (#588).
 */
function teamMemberNamer(db: DatabaseClient): (identity: string | null) => string {
  let members: ReturnType<typeof listTeamMembers> = [];
  try {
    members = listTeamMembers(db);
  } catch {
    // No team tables yet.
  }
  const memberOf = new Map<string, (typeof members)[number]>();
  for (const m of members) if (m.userSourceId) memberOf.set(m.userSourceId, m);
  for (const m of members) if (m.sourceId && !memberOf.has(m.sourceId)) memberOf.set(m.sourceId, m);
  for (const u of db
    .select({ sourceId: users.sourceId, identityUuid: users.identityUuid })
    .from(users)
    .all()) {
    const m = memberOf.get(u.sourceId);
    if (m && u.identityUuid && !memberOf.has(u.identityUuid)) memberOf.set(u.identityUuid, m);
  }
  return (identity) => {
    const m = identity ? memberOf.get(identity) : undefined;
    if (!m) return identity ? "Former team member" : "—";
    return `${m.fullName || m.email || "Team member"}${
      m.status === "Deleted" ? " (deleted)" : m.status === "Archived" ? " (archived)" : ""
    }`;
  };
}

/** Payments Collected's Payment For choices (#969). */
const PAYMENT_FOR = ["invoice", "credit", "other-income", "checkout-links"] as const;
/** Payments Collected: the Payment Method of money received with none recorded (a prepayment). */
const UNSPECIFIED_METHOD = "Unspecified";

/**
 * A compared report's rows without a "nothing in this period" notice when the other period has
 * lines: the notice (a pinned zero row) would sit among real clients.
 */
function dropEmptyNotices<R extends ReportRow>(rows: R[]): R[] {
  const notice = (r: R) =>
    r.pinned &&
    (r.kind ?? "line") === "line" &&
    r.cells.every((c) => c === 0 || c === "—" || c === "");
  const hasLines = rows.some((r) => (r.kind ?? "line") === "line" && !notice(r));
  return hasLines ? rows.filter((r) => !notice(r)) : rows;
}

/** Reports whose Clients filter (`?clients=id1,id2`, #962) the server applies. */
export const CLIENTS_FILTER_REPORTS: ReadonlySet<string> = new Set(["revenue-by-client"]);

/**
 * The clients a report counts: with a Clients filter, only the chosen ones the member may see (rows
 * with no client drop out too); otherwise what Client Access allows.
 */
export function chosenClientsFilter(
  type: string,
  clientsParam: string | undefined,
  allow: ((clientSourceId: string | null) => boolean) | null,
): ((clientSourceId: string | null) => boolean) | null {
  if (!CLIENTS_FILTER_REPORTS.has(baseReportType(type))) return allow;
  const ids = new Set(
    (clientsParam ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
  if (!ids.size) return allow;
  return (id) => id != null && ids.has(id) && (!allow || allow(id));
}

export type ReportOptions = {
  /** Client Access: only rows of clients this allows are counted (rows with no client pass). */
  allowClient?: ((clientSourceId: string | null) => boolean) | null;
  /**
   * Members who see only their own time (record-scope.ts): their ids, and the projects whose
   * team's time they see as project manager. Time Entry Details lists only that time (#588).
   */
  ownTime?: { ownerIds: ReadonlySet<string>; managedProjectIds: ReadonlySet<string> } | null;
  /**
   * Members who see only their own expenses (record-scope.ts): their ids. The Expense Report and
   * the Mileage report count only the expenses and trips they logged.
   */
  ownExpenses?: { ownerIds: ReadonlySet<string> } | null;
  /** Members who may see the team's billable and cost rates (owners and admins, #935). */
  seesRates?: boolean;
  /**
   * Whether the member may open time entries (Time Tracking or Projects). The Retainer Summary
   * lists a period's entries (who, notes) only then; its usage overview stays. Unset: yes.
   */
  seesTime?: boolean;
  /** The member running the report (the Audit Log's Your Changes, #976). */
  currentUserSourceId?: string;
  /**
   * The member's modules: the Audit Log lists only events of records they may open (an expense's
   * events need Expenses, a bank account's Banking…, #976). Unset: every event.
   */
  modules?: Partial<Record<ModuleKey, boolean>> | null;
};

export function runReport(
  db: DatabaseClient,
  rawType: string,
  params: Params = {},
  options: ReportOptions = {},
): Report {
  // The report's money scale is set once its currency is known (buildReport); a report built
  // inside another (a comparison period) puts the outer one's back.
  const outerScale = reportScale;
  try {
    return buildReport(db, rawType, params, options);
  } finally {
    reportScale = outerScale;
  }
}

function buildReport(
  db: DatabaseClient,
  rawType: string,
  params: Params,
  options: ReportOptions,
): Report {
  // Parse optional method encoded in type or currency (so GET /api/reports/:type?currency=USD:cash works seamlessly)
  let type = rawType;
  let methodParam = params.method?.toLowerCase();
  if (type.endsWith(":cash") || type.endsWith("--cash")) {
    type = type.replace(/(:cash|--cash)$/, "");
    methodParam = "cash";
  } else if (type.endsWith(":accrual") || type.endsWith("--accrual")) {
    type = type.replace(/(:accrual|--accrual)$/, "");
    methodParam = "accrual";
  }

  const business = loadReportBusinessInfo(db);
  const baseCurrency = business.baseCurrency;
  let rawCurrency = (params.currency ?? "").trim();
  if (rawCurrency.includes(":")) {
    const [curPart, methPart] = rawCurrency.split(":");
    rawCurrency = curPart ?? "";
    if (methPart) methodParam = methPart.toLowerCase();
  }
  const currency = (rawCurrency || baseCurrency).toUpperCase();
  reportScale = moneyScale(currency);
  const accountingMethod: "accrual" | "cash" =
    methodParam === "cash" || methodParam === "collected" ? "cash" : "accrual";

  // Point-in-time reports accept `asOf` (alias for `end`) and are labelled "As of".
  if (params.asOf && !params.end) params = { ...params, end: params.asOf };
  const period = defaultPeriod(
    params,
    businessToday(business),
    { month: business.fiscalYearStartMonth, day: business.fiscalYearStartDay },
    AS_OF_REPORTS.has(type),
  );
  const profile = getBusinessProfile(db);
  const locale = { locale: profile.locale, dateFormat: profile.dateFormat };
  const dateRangeLabel = AS_OF_REPORTS.has(type)
    ? formatAsOfHuman(period.end, locale)
    : formatRangeHuman(period.start, period.end, locale);
  const base = {
    type,
    companyName: business.companyName,
    currency,
    availableCurrencies: listCurrenciesInUse(db, baseCurrency, currency),
    accountingMethod,
    period,
    dateRangeLabel,
    generatedAt: new Date().toISOString(),
  };

  // Shared data is loaded lazily, only by the reports that need it, and at most once
  // per request (a Chart of Accounts or ledger report never loads every invoice).
  const memberAllows = options.allowClient ?? null;
  if (memberAllows && BUSINESS_WIDE_REPORTS.has(baseReportType(type))) {
    throw Object.assign(
      new Error("This report covers every client, and your client access is limited"),
      { status: 403 },
    );
  }
  // The report's Clients filter narrows what the member may see, never widens it.
  const allowClient = chosenClientsFilter(type, params.clients, memberAllows);
  const ownExpenses = options.ownExpenses ?? null;
  /** Expenses and trips the member may see: their own, for members who see only those. */
  const ownedBy = <T extends { staffSourceId?: string | null }>(rows: T[]): T[] =>
    ownExpenses
      ? rows.filter((r) => r.staffSourceId != null && ownExpenses.ownerIds.has(r.staffSourceId))
      : rows;
  /** Rows of clients the member may see (all rows without Client Access). */
  const visible = <T extends { clientSourceId?: string | null }>(rows: T[]): T[] =>
    allowClient ? rows.filter((r) => allowClient(r.clientSourceId ?? null)) : rows;
  /**
   * The Clients filter (#962): the chosen clients' ids, or null for all clients. Ids the member's
   * Client Access doesn't cover are dropped, so a filter can only narrow what they see.
   */
  const chosenClients = lazy((): Set<string> | null => {
    const ids = (params.clients ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    if (ids.length === 0) return null;
    return new Set(ids.filter((id) => !allowClient || allowClient(id)));
  });
  /** Rows of the clients chosen in the Clients filter (all rows when none are chosen). */
  const ofChosenClients = <T extends { clientSourceId?: string | null }>(rows: T[]): T[] => {
    const chosen = chosenClients();
    return chosen
      ? rows.filter((r) => r.clientSourceId != null && chosen.has(r.clientSourceId))
      : rows;
  };
  /** Whether a client is one of those chosen in the Clients filter (every client when none are). */
  const inChosenClients = (id: string | null | undefined): boolean => {
    const chosen = chosenClients();
    return !chosen || (id != null && chosen.has(id));
  };
  const getClients = lazy(() =>
    db
      .select()
      .from(clients)
      .all()
      .filter((c) => !allowClient || allowClient(c.sourceId)),
  );
  const getClientById = lazy(() => new Map(getClients().map((c) => [c.sourceId, c])));
  const clientName = (id: string | null | undefined, fallback?: string): string => {
    if (id) {
      const c = getClientById().get(id);
      if (c) {
        return (
          c.organization ||
          [c.firstName, c.lastName].filter(Boolean).join(" ") ||
          c.email ||
          fallback ||
          // A client with no name or email (FreshBooks allows it): its id, rather than a dash.
          `Client ${c.sourceId}`
        );
      }
    }
    return fallback || "—";
  };

  const getInvoiceData = lazy(() => {
    const data = loadEnrichedInvoicesAndLines(db, baseCurrency);
    if (!allowClient) return data;
    const invs = visible(data.invoices);
    const ids = new Set(invs.map((i) => i.sourceId));
    return { invoices: invs, lines: data.lines.filter((l) => ids.has(l.invoiceSourceId)) };
  });
  const getPayments = lazy(() =>
    visible(loadEnrichedPayments(db, getInvoiceData().invoices, baseCurrency)),
  );
  /**
   * Cash basis (#712): refunds of online payments, as ./report-refunds.ts works them out. A refunded
   * payment counts at what was received on its own date (`receivedAmount`), and each refund of it
   * is a negative receipt on the refund's date (`paymentRefundReceipts`), so a refund never changes
   * a past (or locked) period.
   */
  const getReportRefunds = lazy(() => loadReportRefunds(db));
  const receivedAmount = (p: EnrichedPayment): number =>
    getReportRefunds().received.get(`payments:${p.sourceId}`) ?? p.amount;
  const getPaymentRefundReceipts = lazy(() => {
    const byId = new Map(getPayments().map((p) => [p.sourceId, p]));
    return getReportRefunds().lines.flatMap((l) => {
      const p = l.table === "payments" ? byId.get(l.sourceId) : undefined;
      if (!p || p.visibilityState === 1) return [];
      return [
        {
          id: `payment-refund:${p.sourceId}:${l.refundId}`,
          invoiceSourceId: p.invoiceSourceId,
          date: l.date,
          amount: -l.amount,
          currencyCode: p.currencyCode,
          clientSourceId: p.clientSourceId,
          clientFallbackName: p.clientFallbackName,
        },
      ];
    });
  });
  /**
   * The ledger as this report sees it: its currency, up to its end date, with lines before the
   * fiscal year its period starts in summed into opening lines (memory, in large books).
   */
  const endYearStart = fiscalYearStart(
    period.end,
    business.fiscalYearStartMonth,
    business.fiscalYearStartDay,
  );
  const ledgerScope: LedgerScope = {
    currency,
    end: period.end,
    // A report as of a date only sums each account (this fiscal year's income and expense apart).
    foldBefore: AS_OF_REPORTS.has(type)
      ? endYearStart
      : [
          period.start,
          fiscalYearStart(period.start, business.fiscalYearStartMonth, business.fiscalYearStartDay),
          endYearStart,
        ].sort()[0],
  };
  /**
   * The ledger as this report reads it (see LedgerScope): a `keep` filter and summing options per
   * report keep memory bounded however many years of books there are. `key` names the options, so
   * the same view is built once per request.
   */
  const getLedger = (
    view: Omit<Partial<LedgerScope>, "currency" | "end"> & { key?: string } = {},
  ): ScopedLedgerLines => {
    const scope = LEDGER_SCOPING.enabled
      ? { ...ledgerScope, ...view, keepKey: view.key ?? view.keepKey }
      : undefined;
    const load = () =>
      loadEnrichedJournalDetails(
        db,
        getInvoiceData().invoices,
        getPayments(),
        getInvoiceData().lines,
        baseCurrency,
        scope,
      );
    // Summed views are small: kept between requests while the books are unchanged (they don't
    // even read the invoices then). Not for a member who sees only some clients.
    if (!scope || !scope.fold || allowClient) return load();
    return booksCached(
      db,
      `ledger|${baseCurrency}|${ledgerScopeKey(scope)}`,
      load,
      (lines) => lines.length <= 5_000,
    );
  };
  const docLine = (d: EnrichedJournalDetail) =>
    Boolean(d.invoiceSourceId || d.paymentSourceId || d.expenseSourceId);
  const inPeriod = (d: EnrichedJournalDetail) =>
    inRange(d.userEnteredDate, period.start, period.end);
  const startYearStart = fiscalYearStart(
    period.start,
    business.fiscalYearStartMonth,
    business.fiscalYearStartDay,
  );
  /** Revenue by Client reads the period's income lines: credit notes, and those on no document. */
  const revenueView = {
    key: "revenue",
    keep: (d: EnrichedJournalDetail) =>
      d.accountType === "income" && inPeriod(d) && (d.detailType === "credit-note" || !docLine(d)),
  };
  /** Reports as of a date only total each account (this fiscal year's income and expense apart). */
  const pointInTimeView = {
    key: "point-in-time",
    fold: "period" as const,
    breaks: [],
    byAccountOnly: true,
  };
  const getCreditRows = lazy(() =>
    db
      .select()
      .from(creditNotes)
      .all()
      .filter((cn) => cn.visibilityState !== 1),
  );
  /**
   * Overpayment and prepayment credits: cash received beyond an invoice's total or before there
   * was one, held as client credit (a liability, #68, #390). That cash isn't income until the
   * credit pays an invoice.
   */
  const getOverpaymentCreditIds = lazy(
    () =>
      new Set(
        getCreditRows()
          .filter((cn) => isOverpaymentCreditType(cn.creditType))
          .map((cn) => cn.sourceId),
      ),
  );
  const getPrepaymentCreditIds = lazy(
    () =>
      new Set(
        getCreditRows()
          .filter((cn) => isPrepaymentCreditType(cn.creditType))
          .map((cn) => cn.sourceId),
      ),
  );
  const getPrepaymentRule = lazy(() => loadPrepaymentRule(db));
  /**
   * Cash basis: does this payment count as money received for its invoice? A cash payment does.
   * A payment from an overpayment or prepayment credit does too: that cash was held as a liability
   * when it came in, and becomes income when it pays this invoice. A payment from a credit note
   * isn't cash. (A prepayment applied in a period closed before #390 keeps its old treatment.)
   */
  const paidInCash = (p: EnrichedPayment): boolean =>
    !p.fromCredit ||
    (p.creditNoteSourceId !== null &&
      (getOverpaymentCreditIds().has(p.creditNoteSourceId) ||
        (getPrepaymentCreditIds().has(p.creditNoteSourceId) && getPrepaymentRule()(p.date))));
  /**
   * Cash-basis refunds of sales credit notes (negative receipts) and each credit's total and net,
   * shared with the dashboard (src/server/repositories/income.ts, #213).
   */
  const getSalesCreditCash = lazy(() =>
    requestCached(db, `report-sales-credit-cash:${baseCurrency}`, () =>
      loadSalesCreditCash(db, baseCurrency),
    ),
  );
  const getCreditRefunds = () => getSalesCreditCash().refunds;
  /**
   * A payment from a sales credit note (#871): not cash, so Payments Collected leaves it out, but
   * it settles part of the invoice and uses up part of the credit. The cash basis counts both: the
   * invoice's share of revenue and tax for the part the credit settled, and the credit's own share
   * given back (like a refund of the credit), on the date it was applied. With the same tax rates
   * the two cancel; across rates (an untaxed return exchanged for a taxed sale) each document's own
   * tax counts. Overpayment and prepayment credits keep their rules (paidInCash).
   */
  const isSalesCreditApplication = (p: EnrichedPayment): boolean =>
    p.fromCredit &&
    p.creditNoteSourceId !== null &&
    !paidInCash(p) &&
    getSalesCreditCash().totals.has(p.creditNoteSourceId) &&
    !getPrepaymentCreditIds().has(p.creditNoteSourceId);
  /** Counted in the cash basis's revenue and tax split: cash, or a sales credit applied. */
  const settlesInCash = (p: EnrichedPayment): boolean =>
    paidInCash(p) || isSalesCreditApplication(p);
  /** Each sales credit application, as the credit's side of it: a negative receipt on the credit. */
  const getCreditApplications = lazy(() =>
    getPayments()
      .filter((p) => p.visibilityState !== 1 && isSalesCreditApplication(p))
      .map((p) => ({
        id: `credit-apply:${p.sourceId}`,
        invoiceSourceId: null,
        creditNoteSourceId: p.creditNoteSourceId,
        currencyCode: p.currencyCode,
        clientSourceId: p.clientSourceId,
        date: p.date,
        amount: -p.amount,
      })),
  );
  /** A sales credit's cash-basis steps: its refunds and its applications to invoices. */
  const getCreditSettlements = () => [...getCreditRefunds(), ...getCreditApplications()];
  /**
   * An issued invoice whose total is zero (an exchange whose return line offsets the sale, #872)
   * has no payment to carry its signed net and tax: it settles on its date, without cash.
   */
  const getZeroSettlements = lazy(() =>
    getInvoiceData()
      .invoices.filter(
        (i) =>
          i.visibilityState !== 1 &&
          i.status !== "1" &&
          i.status !== "draft" &&
          toMinor(i.amount) === 0 &&
          toMinor(i.netAmount) !== 0,
      )
      .map((i) => ({
        id: `settle:${i.sourceId}`,
        invoiceSourceId: i.sourceId,
        clientSourceId: i.clientSourceId,
        clientFallbackName: i.clientFallbackName,
        currencyCode: i.currencyCode,
        date: (i.createDate ?? "").slice(0, 10),
        amount: 0,
        settles: true,
      })),
  );
  /**
   * Cash-basis split of every payment into income and sales tax (#172), allocated in whole cents
   * over each invoice's payments in date order, up to the invoice's total: anything paid beyond it
   * is an overpayment (client credit), not income or tax. Payments from credit take their place in
   * the order (they settle part of the invoice); `paidInCash` says which ones the reports count.
   */
  const getInvoiceCash = lazy(() =>
    allocateInvoiceCash(
      new Map(getInvoiceData().invoices.map((i) => [i.sourceId, i])),
      [
        ...getPayments().map((p) => ({
          id: p.sourceId,
          invoiceSourceId: p.invoiceSourceId,
          date: p.date,
          amount: receivedAmount(p),
          currencyCode: p.currencyCode,
        })),
        ...getPaymentRefundReceipts(),
        ...getCreditSettlements(),
        ...getZeroSettlements(),
      ],
      getSalesCreditCash().totals,
    ),
  );
  /** Projects the member may see, and the client of a time entry (its own, else its project's). */
  const getProjects = lazy(() => visible(db.select().from(projects).all()));
  const entryVisible = (() => {
    let projectClient: Map<string, string | null> | null = null;
    return (t: { clientSourceId: string | null; projectSourceId: string | null }): boolean => {
      if (!allowClient) return true;
      if (t.clientSourceId) return allowClient(t.clientSourceId);
      projectClient ??= new Map(
        db
          .select()
          .from(projects)
          .all()
          .map((p) => [p.sourceId, p.clientSourceId]),
      );
      return allowClient(t.projectSourceId ? (projectClient.get(t.projectSourceId) ?? null) : null);
    };
  })();

  /**
   * Profit and Loss and Revenue by Client options (#964, ./report-breakdown.ts): `% of Income`, and
   * which change columns a comparison keeps. `income` finds the row whose total is the income.
   */
  const withIncomeOptions = (
    report: Report,
    income: (r: ReportRow) => boolean,
    totalCell: "first" | "last" | number,
  ): Report => {
    let { columns, rows } = report;
    if (totalCell !== "last")
      ({ columns, rows } = pickChangeColumns(columns, rows, params.changes));
    if (params.percentOfIncome === "show") {
      const row = rows.find(income);
      const cellIdx =
        totalCell === "first" ? 0 : totalCell === "last" ? (row?.cells.length ?? 1) - 1 : totalCell;
      const v = row?.cells[cellIdx];
      ({ columns, rows } = withPercentOfIncome(
        columns,
        rows,
        typeof v === "number" ? v : 0,
        totalCell,
      ));
    }
    return { ...report, columns, rows };
  };
  /**
   * Compare Totals (FreshBooks: to the previous period or the previous year): the report for this
   * period and the earlier one side by side, with the change. When an explicit period breakdown
   * (`month`, `quarter`, or `year`) is also active (#1003), each period bucket from both periods is
   * shown side by side before the totals and change columns. Null when not comparing. `net` names
   * the summary card whose change gets its own card.
   */
  const comparedReport = (
    income: (r: ReportRow) => boolean,
    net: { card: string; label: string },
  ): Report | null => {
    const compareMode = parseCompareMode(params.compare);
    if (!compareMode) return null;
    const single = {
      ...params,
      compare: undefined,
      percentOfIncome: undefined,
      changes: undefined,
      currency,
      method: accountingMethod,
    };
    const current = runReport(db, type, { ...single, ...period }, options);
    const open = period.start <= OPEN_START || period.end >= OPEN_END;
    if (open) {
      return withIncomeOptions(
        {
          ...current,
          footnotes: [
            ...(current.footnotes ?? []),
            "A period with no start or no end date can't be compared with an earlier period.",
          ],
        },
        income,
        "last",
      );
    }
    const prevPeriod = comparisonPeriod(period.start, period.end, compareMode);
    const previous = runReport(db, type, { ...single, ...prevPeriod }, options);
    const prevLabel = formatRangeHuman(prevPeriod.start, prevPeriod.end, locale).replace(
      /^For /,
      "",
    );
    const curLabel = formatRangeHuman(period.start, period.end, locale).replace(/^For /, "");
    const netCard = (r: Report) =>
      n(r.summaryCards?.find((c) => c.label.startsWith(net.card))?.value);
    const explicitBreakdown =
      params.groupBy === "month" || params.groupBy === "quarter" || params.groupBy === "year";
    const curBuckets = explicitBreakdown ? current.columns.slice(1, -1) : [];
    const prevBuckets = explicitBreakdown ? previous.columns.slice(1, -1) : [];
    const bucketCount =
      curBuckets.length > 0 && curBuckets.length === prevBuckets.length ? curBuckets.length : 0;
    const bucketColumns: ReportColumn[] = [];
    if (bucketCount > 0) {
      const disambiguate = (col: ReportColumn) => {
        const m = /^(\d{4})-\d{2}$/.exec(col.key);
        return m ? `${col.label} ${m[1].slice(2)}` : col.label;
      };
      for (let i = 0; i < bucketCount; i++) {
        const cCol = curBuckets[i];
        const pCol = prevBuckets[i];
        const sameLabel = cCol.label === pCol.label;
        bucketColumns.push(
          { key: cCol.key, label: sameLabel ? disambiguate(cCol) : cCol.label, num: true },
          {
            key: `prev:${pCol.key}`,
            label: sameLabel ? disambiguate(pCol) : pCol.label,
            num: true,
          },
        );
      }
    }
    return withIncomeOptions(
      {
        ...current,
        comparePeriod: { ...prevPeriod, mode: compareMode },
        subtitle: `${current.subtitle} · Compared with ${compareMode === "previous-year" ? "the previous year" : "the previous period"}`,
        columns: [
          { key: "label", label: current.columns[0]?.label ?? "" },
          ...bucketColumns,
          { key: "current", label: curLabel, num: true },
          { key: "previous", label: prevLabel, num: true },
          { key: "change", label: "Change", num: true },
          { key: "changePercent", label: "% Change", align: "right" },
        ],
        rows: dropEmptyNotices(mergeComparisonRows(current.rows, previous.rows, bucketCount)),
        summaryCards: [
          ...(current.summaryCards ?? []),
          {
            label: net.label,
            value: addMoney(netCard(current), -netCard(previous)),
            isMoney: true,
          },
        ],
        footnotes: [
          ...(current.footnotes ?? []),
          `Compared with ${prevLabel}${compareMode === "previous-year" ? " (the same dates a year earlier)" : " (the period of the same length just before)"}. % Change is the change as a share of the earlier period.`,
        ],
      },
      income,
      bucketCount > 0 ? bucketCount * 2 : "first",
    );
  };
  /** Encodes non-empty URL query pairs for drill-down links (#964, #1003). */
  const linkQuery = (pairs: Array<[string, string | false]>) =>
    pairs
      .filter((p): p is [string, string] => Boolean(p[1]))
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join("&");
  /** Break Down Totals (#964): the report's period columns, and a note when there are too many. */
  const breakdown = () => {
    const { buckets, tooLong } = breakdownBuckets(period.start, period.end, params.groupBy);
    return {
      buckets,
      notes: tooLong
        ? [
            `This period is too long to break down by ${params.groupBy}, so it shows totals only. Choose a shorter period or a longer breakdown.`,
          ]
        : [],
    };
  };

  switch (type) {
    case "profit-loss": {
      const compared = comparedReport((r) => r.label === "Total Income", {
        card: "Net Profit",
        label: "Net Profit Change",
      });
      if (compared) return compared;
      const isCash = accountingMethod === "cash";
      const { buckets: monthBuckets, notes: breakdownNotes } = breakdown();
      const colCount = monthBuckets ? monthBuckets.length : 0;

      // Strictly filter by currencyCode === currency and visibilityState !== 1
      const periodInvoices = getInvoiceData().invoices.filter(
        (i) =>
          i.visibilityState !== 1 &&
          i.status !== "1" &&
          i.status !== "draft" &&
          i.currencyCode === currency &&
          inRange(i.createDate, period.start, period.end),
      );
      // A payment from a credit note is not cash received, so the cash basis leaves it out; one
      // from an overpayment credit counts (see paidInCash).
      const periodPayments = getPayments().filter(
        (p) =>
          p.visibilityState !== 1 &&
          settlesInCash(p) &&
          p.currencyCode === currency &&
          inRange(p.date, period.start, period.end),
      );

      // Categories as they were on each expense's date: a locked period keeps its settings (#170).
      const categoriesAt = loadCategoriesAt(db);
      // Personal expenses tracked on a mixed card or bank account are excluded from Profit & Loss,
      // matching FreshBooks (#1008) and the ledger (where they post to Owner's Equity).
      const periodExpenses = db
        .select({
          sourceId: expenses.sourceId,
          amount: expenses.amount,
          categorySourceId: expenses.categorySourceId,
          currencyCode: expenses.currencyCode,
          date: expenses.date,
          isCogs: expenses.isCogs,
          isPersonal: expenses.isPersonal,
          visibilityState: expenses.visibilityState,
        })
        .from(expenses)
        // The period, through the date index ("~" sorts after any time suffix on the end date).
        .where(sql`${expenses.date} >= ${period.start} and ${expenses.date} <= ${`${period.end}~`}`)
        .all()
        .filter(
          (e) =>
            e.visibilityState !== 1 &&
            !e.isPersonal &&
            (e.currencyCode || baseCurrency).toUpperCase() === currency &&
            inRange(e.date, period.start, period.end),
        );

      const expenseTaxMinor = loadRecoverableExpenseTaxMinor(db, business.expenseTaxRecoverable);
      const costOf = (e: (typeof periodExpenses)[number]): number =>
        expenseCost(n(e.amount), expenseTaxMinor.get(e.sourceId) ?? 0, currency);

      // An expense is a cost of goods sold when it posts to a COGS account, as the ledger (and so
      // the Trial Balance) has it: a category mapped to Cost of Goods Sold, a COGS category on the
      // default account, or an expense marked COGS on its own.
      const accountFor = createAccountMapper(db, loadTaxRules(db, business.expenseTaxRecoverable));
      const isExpenseCogs = (e: (typeof periodExpenses)[number]): boolean => {
        const date = (e.date ?? "").slice(0, 10);
        const cat = e.categorySourceId ? categoriesAt(date).get(e.categorySourceId) : undefined;
        return isCogsLine(accountFor.expense(cat, Boolean(e.isCogs || cat?.isCogs), date));
      };

      const cogsExpenses = periodExpenses.filter((e) => isExpenseCogs(e));
      const opExpenses = periodExpenses.filter((e) => !isExpenseCogs(e));

      const bucketIndex = (dateStr: string | null | undefined): number => {
        if (!monthBuckets || !dateStr) return -1;
        const day = dateStr.slice(0, 10);
        return monthBuckets.findIndex((b) => day >= b.start && day <= b.end);
      };

      const makeSeries = (): number[] => new Array(colCount).fill(0);
      const hasNonZero = (monthly: number[], tot: number) =>
        tot !== 0 || monthly.some((v) => v !== 0);
      const salesMonthly = makeSeries();
      const billedExpensesMonthly = makeSeries();
      const cogsMonthly = makeSeries();
      const byTransactionType =
        params.breakdown === "transactionType" || params.breakdown === "transaction-type";

      // Rebilled expense income per invoice: invoice lines linked to an expense (their discounted
      // pre-tax base), so Sales splits into Invoice (or Payments) and Billed Expenses without
      // changing Total Income or Net Profit (#1003).
      const billedExpByInvoice = new Map<string, number>();
      for (const l of getInvoiceData().lines) {
        if (!l.expenseSourceId || l.discountedAmount === 0) continue;
        billedExpByInvoice.set(
          l.invoiceSourceId,
          addMoney(billedExpByInvoice.get(l.invoiceSourceId) ?? 0, l.discountedAmount),
        );
      }

      let totalSales = 0;
      let totalBilledExpenses = 0;
      if (isCash) {
        const invById =
          billedExpByInvoice.size > 0
            ? new Map(getInvoiceData().invoices.map((i) => [i.sourceId, i]))
            : null;
        const splitCashReceipt = (
          receiptId: string,
          invoiceSourceId: string | null,
          amt: number,
        ): { regular: number; billed: number } => {
          if (!invById || !invoiceSourceId) return { regular: amt, billed: 0 };
          const billedInv = billedExpByInvoice.get(invoiceSourceId) ?? 0;
          if (billedInv === 0) return { regular: amt, billed: 0 };
          const inv = invById.get(invoiceSourceId);
          const doc = getInvoiceCash().byInvoice.get(invoiceSourceId);
          const step = getInvoiceCash().byEntry.get(receiptId);
          if (!inv || !doc || !step || doc.grossMinor <= 0) return { regular: amt, billed: 0 };
          const scale = moneyScale(currency);
          const billedMinor = amountToMinor(billedInv, scale);
          const regularMinor = doc.netMinor - billedMinor;
          const parts = stepSignedPartsMinor(
            doc,
            [
              { minor: regularMinor, key: "invoice" },
              { minor: billedMinor, key: "billed-expenses" },
            ],
            (pos) => docShareMinor(doc, doc.netMinor, pos),
            step,
          );
          const billed = minorToAmount(parts[1], scale);
          return { regular: addMoney(amt, -billed), billed };
        };
        for (const p of periodPayments) {
          const amt = receiptIncome(
            getInvoiceCash().byEntry,
            p.sourceId,
            receivedAmount(p),
            currency,
          );
          const { regular, billed } = splitCashReceipt(p.sourceId, p.invoiceSourceId, amt);
          totalSales = addMoney(totalSales, regular);
          totalBilledExpenses = addMoney(totalBilledExpenses, billed);
          const idx = bucketIndex(p.date);
          if (idx >= 0) {
            salesMonthly[idx] = addMoney(salesMonthly[idx], regular);
            if (billed !== 0)
              billedExpensesMonthly[idx] = addMoney(billedExpensesMonthly[idx], billed);
          }
        }
        // A refund of an online payment: income given back on the refund's date (#712). A
        // zero-total exchange invoice: its signed net on its date (#872).
        for (const r of [...getPaymentRefundReceipts(), ...getZeroSettlements()]) {
          if (r.currencyCode !== currency || !inRange(r.date, period.start, period.end)) continue;
          const amt = receiptIncome(getInvoiceCash().byEntry, r.id, r.amount, currency);
          const { regular, billed } = splitCashReceipt(r.id, r.invoiceSourceId, amt);
          totalSales = addMoney(totalSales, regular);
          totalBilledExpenses = addMoney(totalBilledExpenses, billed);
          const idx = bucketIndex(r.date);
          if (idx >= 0) {
            salesMonthly[idx] = addMoney(salesMonthly[idx], regular);
            if (billed !== 0)
              billedExpensesMonthly[idx] = addMoney(billedExpensesMonthly[idx], billed);
          }
        }
      } else {
        for (const inv of periodInvoices) {
          const amt = invoiceIncome(inv);
          const billed = billedExpByInvoice.get(inv.sourceId) ?? 0;
          const regular = billed !== 0 ? addMoney(amt, -billed) : amt;
          totalSales = addMoney(totalSales, regular);
          totalBilledExpenses = addMoney(totalBilledExpenses, billed);
          const idx = bucketIndex(inv.createDate);
          if (idx >= 0) {
            salesMonthly[idx] = addMoney(salesMonthly[idx], regular);
            if (billed !== 0)
              billedExpensesMonthly[idx] = addMoney(billedExpensesMonthly[idx], billed);
          }
        }
      }

      // Everything else that reaches an income or expense account in the ledger: credit
      // notes, other income, bills and manual journal entries. Invoice, payment and expense
      // lines are left out here because they are counted above from their own tables. This
      // keeps net profit equal to Current Year Earnings on the balance sheet.
      // Cash basis: bills count when paid (bill payments) and credit notes are not cash.
      type ExtraLine = {
        kind: "income" | "expense" | "cogs";
        txType: "credit-note" | "other-income" | "bill" | "expense-refund" | "journal";
        group: string;
        child?: string;
        /** A bill line's expense category: it shows with the category's expenses (#204). */
        categorySourceId?: string | null;
        /** A Reconcile "Expense refund": with its category's expenses, or Uncategorized. */
        expenseRefund?: boolean;
        date: string;
        amount: number;
      };
      const extraLines: ExtraLine[] = [];
      // Only what the P&L reads from the ledger: income and expense lines not on an invoice, payment
      // or expense in the period, and the lines of every bill (a cash-basis payment shares over them).
      const ledgerLines = getLedger({
        key: "profit-loss",
        keep: (d) =>
          (d.detailType === "bill" && d.accountType === "expense") ||
          ((d.accountType === "income" || d.accountType === "expense") &&
            !docLine(d) &&
            inPeriod(d)),
      });
      /** Where a bill's cost goes, per line (P&L kind, group and category). */
      const billLineOf = (d: (typeof ledgerLines)[number]) => ({
        kind: (isCogsLine(d) ? "cogs" : "expense") as ExtraLine["kind"],
        txType: "bill" as const,
        group: d.subAccountName || d.accountName,
        categorySourceId: d.categorySourceId ?? null,
      });
      for (const d of ledgerLines) {
        if (d.currencyCode !== currency || !inRange(d.userEnteredDate, period.start, period.end))
          continue;
        if (d.accountType !== "income" && d.accountType !== "expense") continue;
        if (d.invoiceSourceId || d.paymentSourceId || d.expenseSourceId) continue;
        if (isCash && (d.detailType === "bill" || d.detailType === "credit-note")) continue;
        if (d.accountType === "income") {
          const isCredit = d.detailType === "credit-note";
          extraLines.push({
            kind: "income",
            txType: isCredit
              ? "credit-note"
              : d.detailType === "other-income"
                ? "other-income"
                : "journal",
            group: isCredit ? "Credit Notes" : d.accountName,
            date: d.userEnteredDate,
            amount: addMoney(d.creditAmount, -d.debitAmount),
          });
        } else {
          const amount = addMoney(d.debitAmount, -d.creditAmount);
          if (d.detailType === "bill") {
            extraLines.push({ ...billLineOf(d), date: d.userEnteredDate, amount });
            continue;
          }
          if (d.detailType === "bank-transaction") {
            // A Reconcile "Expense refund" (#315): it lowers its category's expenses, or the one
            // Uncategorized Expenses row when no category was picked.
            extraLines.push({
              kind: isCogsLine(d) ? "cogs" : "expense",
              txType: "expense-refund",
              group: d.accountName,
              categorySourceId: d.categorySourceId ?? null,
              expenseRefund: true,
              date: d.userEnteredDate,
              amount,
            });
            continue;
          }
          extraLines.push({
            kind: isCogsLine(d) ? "cogs" : "expense",
            txType: "journal",
            group: d.accountName,
            child:
              d.subAccountName && d.subAccountName !== d.accountName ? d.subAccountName : undefined,
            date: d.userEnteredDate,
            amount,
          });
        }
      }
      if (isCash) {
        // A bill's recoverable tax isn't a cost (#160): each payment counts its share of the
        // bill's cost before tax, allocated in whole cents over the bill's payments (#172).
        const billCash = allocateBillCash(
          db,
          loadTaxRules(db, business.expenseTaxRecoverable),
          baseCurrency,
        );
        // Each payment's cost is shared over the bill's lines like the bill's cost (#204).
        const billCostLinesById = new Map<string, Array<(typeof ledgerLines)[number]>>();
        for (const d of ledgerLines) {
          if (d.detailType !== "bill" || d.accountType !== "expense") continue;
          const list = billCostLinesById.get(d.entryId) ?? [];
          list.push(d);
          billCostLinesById.set(d.entryId, list);
        }
        for (const bp of db.select().from(billPayments).all()) {
          if (
            bp.visibilityState === 1 ||
            (bp.currencyCode || baseCurrency).toUpperCase() !== currency
          )
            continue;
          if (!inRange(bp.date, period.start, period.end)) continue;
          const step = billCash.byPayment.get(bp.sourceId);
          const date = (bp.date ?? "").slice(0, 10);
          // A payment that pays no bill (#257) is a Supplier Credit, not a cost: its step is all excess.
          const paidMinor = step ? step.netMinor : toMinor(n(bp.amount));
          if (paidMinor === 0) continue;
          const lines = bp.billSourceId ? billCostLinesById.get(`bill-${bp.billSourceId}`) : null;
          if (!lines?.length) {
            extraLines.push({
              kind: "expense",
              txType: "bill",
              group: "Bills",
              date,
              amount: fromMinor(paidMinor),
            });
            continue;
          }
          const weights = lines.map((d) => toMinor(d.debitAmount) - toMinor(d.creditAmount));
          // Cumulative, like the payment's own share (cash-allocation.ts): each payment takes the
          // change in each line's share of the cost paid so far, so a bill paid in full puts
          // exactly each line's cost on the P&L, however many payments it took (QA round 3). The
          // share is apportioned by a divisor method keyed by the line's category, so a positive
          // payment never takes a cent back from a category and line order doesn't matter (#858).
          const doc = billCash.byBill.get(bp.billSourceId!);
          // Signed: a bill's credit line takes its share back the same way (#872).
          const parts =
            step && doc && doc.grossMinor > 0 && weights.some((w) => w !== 0)
              ? stepSignedPartsMinor(
                  doc,
                  lines.map((d, i) => ({
                    minor: weights[i],
                    key: `${d.accountName ?? ""}|${d.subAccountName ?? ""}|${d.categorySourceId ?? ""}`,
                  })),
                  (pos) => docShareMinor(doc, doc.netMinor, pos),
                  step,
                )
              : splitMinor(paidMinor, weights);
          parts.forEach((minor, i) => {
            if (minor !== 0)
              extraLines.push({ ...billLineOf(lines[i]), date, amount: fromMinor(minor) });
          });
        }
      }

      const creditNotesMonthly = makeSeries();
      let totalCreditNotes = 0;
      const otherIncomeGroups = new Map<string, { monthly: number[]; total: number }>();
      const otherIncomeTxMonthly = makeSeries();
      let totalOtherIncomeTx = 0;
      const journalIncomeMonthly = makeSeries();
      let totalJournalIncome = 0;
      for (const x of extraLines.filter((l) => l.kind === "income")) {
        const idx = bucketIndex(x.date);
        if (x.group === "Credit Notes") {
          totalCreditNotes = addMoney(totalCreditNotes, x.amount);
          if (idx >= 0) creditNotesMonthly[idx] = addMoney(creditNotesMonthly[idx], x.amount);
        } else {
          const g = otherIncomeGroups.get(x.group) ?? { monthly: makeSeries(), total: 0 };
          g.total = addMoney(g.total, x.amount);
          if (idx >= 0) g.monthly[idx] = addMoney(g.monthly[idx], x.amount);
          otherIncomeGroups.set(x.group, g);
          if (x.txType === "other-income") {
            totalOtherIncomeTx = addMoney(totalOtherIncomeTx, x.amount);
            if (idx >= 0) otherIncomeTxMonthly[idx] = addMoney(otherIncomeTxMonthly[idx], x.amount);
          } else {
            totalJournalIncome = addMoney(totalJournalIncome, x.amount);
            if (idx >= 0) journalIncomeMonthly[idx] = addMoney(journalIncomeMonthly[idx], x.amount);
          }
        }
      }
      // Cash basis: money paid back to a client from a credit note (a refund) is income given back,
      // counted when paid: its share of the credit's pre-tax amount, as the credit note already
      // reversed its sales tax (#213). A refund of an overpayment credit only settles the Client Credits
      // liability, as it does on the accrual basis, so it isn't income. A sales credit applied to
      // an invoice gives back its share the same way, on the date it was applied (#871).
      const refundsMonthly = makeSeries();
      let totalRefunds = 0;
      if (isCash) {
        for (const r of getCreditSettlements()) {
          if (r.currencyCode !== currency || !inRange(r.date, period.start, period.end)) continue;
          const amt = receiptIncome(getInvoiceCash().byEntry, r.id, r.amount, currency);
          totalRefunds = addMoney(totalRefunds, amt);
          const idx = bucketIndex(r.date);
          if (idx >= 0) refundsMonthly[idx] = addMoney(refundsMonthly[idx], amt);
        }
      }

      const invoiceTotal = totalSales;
      const hasBilledExpenses = hasNonZero(billedExpensesMonthly, totalBilledExpenses);
      const salesOnlyMonthly = salesMonthly.map((v, i) =>
        addMoney(v, billedExpensesMonthly[i], creditNotesMonthly[i], refundsMonthly[i]),
      );
      totalSales = addMoney(totalSales, totalBilledExpenses, totalCreditNotes, totalRefunds);
      const incomeMonthly = [...salesOnlyMonthly];
      let totalIncome = totalSales;
      for (const g of otherIncomeGroups.values()) {
        totalIncome = addMoney(totalIncome, g.total);
        for (let i = 0; i < colCount; i++)
          incomeMonthly[i] = addMoney(incomeMonthly[i], g.monthly[i]);
      }

      const cellsFor = (monthly: number[], tot: number): Array<string | number> =>
        monthBuckets ? [...monthly.map(roundAmount), roundAmount(tot)] : [roundAmount(tot)];

      // Rows by expense category (under its parent category), or by ledger account for lines with
      // no category. Expenses use one; Cost of Goods Sold another, for its breakdown (#964).
      const categoryTree = () => {
        const tree = createCategoryTree(colCount);
        /** A cost line: its category's row, else its account's. */
        const addLine = (x: ExtraLine, idx: number) => {
          // A bill line in an expense category shows with that category's expenses (#204).
          const catById = x.categorySourceId ? categoriesAt(x.date) : null;
          const cat = catById && x.categorySourceId ? catById.get(x.categorySourceId) : undefined;
          if (catById && cat) tree.addCategory(cat, catById, x.amount, idx);
          else if (x.expenseRefund) tree.addCategory(undefined, new Map(), x.amount, idx);
          else tree.addAccount(x.group, x.child, x.amount, idx);
        };
        /** The rows, parents at `level` sorted by name, each followed by its children (or not). */
        const rows = (level: 1 | 2, withChildren: boolean, sectionKey?: string): ReportRow[] =>
          Array.from(tree.groups.values())
            .sort((x, y) => x.name.localeCompare(y.name))
            .flatMap((g) => {
              const groupKey = sectionKey ? `${sectionKey}:${g.name}` : undefined;
              return [
                {
                  label: g.name,
                  cells: cellsFor(g.monthly, g.total),
                  kind: "line" as const,
                  indent: true,
                  indentLevel: level,
                  ...(groupKey ? { rowKey: groupKey } : {}),
                  ...(sectionKey ? { parentKey: sectionKey } : {}),
                },
                ...(withChildren
                  ? Array.from(g.children.values())
                      .sort((x, y) => x.name.localeCompare(y.name))
                      .map((ch) => ({
                        label: ch.name,
                        cells: cellsFor(ch.monthly, ch.total),
                        kind: "line" as const,
                        indent: true,
                        indentLevel: 2 as const,
                        ...(groupKey ? { parentKey: groupKey } : {}),
                      }))
                  : []),
              ];
            });
        return { groups: tree.groups, addCategory: tree.addCategory, addLine, rows };
      };

      const makeTxBucket = () => ({
        expenses: { monthly: makeSeries(), total: 0 },
        bills: { monthly: makeSeries(), total: 0 },
        refunds: { monthly: makeSeries(), total: 0 },
        journals: { monthly: makeSeries(), total: 0 },
      });
      const addToSeries = (s: { monthly: number[]; total: number }, amt: number, idx: number) => {
        s.total = addMoney(s.total, amt);
        if (idx >= 0) s.monthly[idx] = addMoney(s.monthly[idx], amt);
      };

      // Cost of Goods Sold, and its breakdown by category (or account) under it (#964).
      const cogsTree = categoryTree();
      const cogsTx = makeTxBucket();
      let totalCogs = 0;
      for (const e of cogsExpenses) {
        const amt = costOf(e);
        totalCogs = addMoney(totalCogs, amt);
        const idx = bucketIndex(e.date);
        if (idx >= 0) cogsMonthly[idx] = addMoney(cogsMonthly[idx], amt);
        addToSeries(cogsTx.expenses, amt, idx);
        const catById = categoriesAt(e.date);
        cogsTree.addCategory(
          e.categorySourceId ? catById.get(e.categorySourceId) : undefined,
          catById,
          amt,
          idx,
        );
      }
      for (const x of extraLines.filter((l) => l.kind === "cogs")) {
        totalCogs = addMoney(totalCogs, x.amount);
        const idx = bucketIndex(x.date);
        if (idx >= 0) cogsMonthly[idx] = addMoney(cogsMonthly[idx], x.amount);
        addToSeries(
          x.txType === "bill"
            ? cogsTx.bills
            : x.txType === "expense-refund"
              ? cogsTx.refunds
              : cogsTx.journals,
          x.amount,
          idx,
        );
        cogsTree.addLine(x, idx);
      }
      // Under Cost of Goods Sold: each category (or account), and each subcategory as
      // "Parent › Child". A lone parent named like the total itself shows only its subcategories.
      const cogsGroups = [...cogsTree.groups.values()].sort((x, y) => x.name.localeCompare(y.name));
      const loneCogsParent = cogsGroups.length === 1 && cogsGroups[0].name === "Cost of Goods Sold";
      const cogsAccountRows: ReportRow[] = cogsGroups.flatMap((g) => {
        const children = Array.from(g.children.values())
          .sort((x, y) => x.name.localeCompare(y.name))
          .map((ch) => ({
            label: loneCogsParent ? ch.name : `${g.name} › ${ch.name}`,
            cells: cellsFor(ch.monthly, ch.total),
            kind: "line" as const,
            indent: true,
            indentLevel: 2 as const,
            parentKey: "cogs",
          }));
        if (loneCogsParent) return children;
        return [
          {
            label: g.name,
            cells: cellsFor(g.monthly, g.total),
            kind: "line" as const,
            indent: true,
            indentLevel: 2 as const,
            parentKey: "cogs",
          },
          ...children,
        ];
      });
      const txCostRows = (
        tx: ReturnType<typeof makeTxBucket>,
        sectionKey: "cogs" | "expenses",
        level: 1 | 2,
      ): ReportRow[] => {
        const entries: Array<[string, string, { monthly: number[]; total: number }]> = [
          ["expenses", "Expenses", tx.expenses],
          ["bills", "Bills", tx.bills],
          ["expense-refunds", "Expense Refunds", tx.refunds],
          ["journal-entries", "Journal Entries", tx.journals],
        ];
        return entries
          .filter(([, , s]) => hasNonZero(s.monthly, s.total))
          .map(([slug, label, s]) => ({
            label,
            key: `${sectionKey}:${slug}`,
            parentKey: sectionKey,
            cells: cellsFor(s.monthly, s.total),
            kind: "line" as const,
            indent: true,
            indentLevel: level,
          }));
      };
      const cogsRows: ReportRow[] = byTransactionType
        ? txCostRows(cogsTx, "cogs", 2)
        : cogsAccountRows;

      const grossProfitMonthly = incomeMonthly.map((inc, i) => addMoney(inc, -cogsMonthly[i]));
      const totalGrossProfit = addMoney(totalIncome, -totalCogs);

      // Margins to a tenth of a percent; "—" with no income to take a margin of (#964).
      const grossMarginMonthly = grossProfitMonthly.map((gp, i) => percentOf(gp, incomeMonthly[i]));
      const totalGrossMargin = percentOf(totalGrossProfit, totalIncome);

      const expTree = categoryTree();
      const expTx = makeTxBucket();
      const expMonthlyTotal = makeSeries();
      let totalExpenses = 0;
      for (const e of opExpenses) {
        const amt = costOf(e);
        totalExpenses = addMoney(totalExpenses, amt);
        const idx = bucketIndex(e.date);
        if (idx >= 0) expMonthlyTotal[idx] = addMoney(expMonthlyTotal[idx], amt);
        addToSeries(expTx.expenses, amt, idx);
        const catById = categoriesAt(e.date);
        expTree.addCategory(
          e.categorySourceId ? catById.get(e.categorySourceId) : undefined,
          catById,
          amt,
          idx,
        );
      }
      for (const x of extraLines.filter((l) => l.kind === "expense")) {
        totalExpenses = addMoney(totalExpenses, x.amount);
        const idx = bucketIndex(x.date);
        if (idx >= 0) expMonthlyTotal[idx] = addMoney(expMonthlyTotal[idx], x.amount);
        addToSeries(
          x.txType === "bill"
            ? expTx.bills
            : x.txType === "expense-refund"
              ? expTx.refunds
              : expTx.journals,
          x.amount,
          idx,
        );
        expTree.addLine(x, idx);
      }

      const emptyExpenseRow: ReportRow = {
        label: "Expenses",
        ...(byTransactionType ? { key: "expenses:expenses" } : {}),
        parentKey: "expenses",
        cells: cellsFor(makeSeries(), 0),
        kind: "line",
        indent: true,
        indentLevel: 1,
      };
      const expRows: ReportRow[] = byTransactionType
        ? (() => {
            const list = txCostRows(expTx, "expenses", 1);
            return list.length > 0 ? list : [emptyExpenseRow];
          })()
        : expTree.groups.size
          ? expTree.rows(1, true, "expenses")
          : [emptyExpenseRow];

      const netProfitMonthly = grossProfitMonthly.map((gp, i) => addMoney(gp, -expMonthlyTotal[i]));
      const totalNetProfit = addMoney(totalGrossProfit, -totalExpenses);

      const columns: ReportColumn[] = [
        { key: "label", label: "" },
        ...(monthBuckets
          ? monthBuckets.map((b) => ({ key: b.key, label: b.label, num: true }))
          : []),
        { key: "total", label: "Total", num: true },
      ];

      const sectionBlankCells: Array<string | number> = new Array(columns.length - 1).fill("");
      // Invoice Details counts the invoices P&L does (no drafts or deleted ones, archived ones
      // kept), unlike the /invoices list. Payments: Payments Collected, every payment of the period.
      const salesLink = (start: string, end: string) =>
        `/reports/${isCash ? "payments-collected" : "invoice-details"}?${linkQuery([
          ["start", start],
          ["end", end],
          ["currency", currency],
        ])}`;
      const salesCellHrefs = monthBuckets
        ? [
            ...monthBuckets.map((b) => salesLink(b.start, b.end)),
            salesLink(period.start, period.end),
          ]
        : undefined;

      const incomeRows: ReportRow[] = byTransactionType
        ? [
            {
              label: isCash ? "Payments" : "Invoices",
              key: "income:invoices",
              parentKey: "income",
              cells: cellsFor(salesMonthly, invoiceTotal),
              kind: "line",
              indent: true,
              indentLevel: 1,
              clickable: true,
              href: salesLink(period.start, period.end),
              ...(salesCellHrefs ? { cellHrefs: salesCellHrefs } : {}),
            },
            ...(hasBilledExpenses
              ? [
                  {
                    label: "Billed Expenses",
                    key: "income:billed-expenses",
                    parentKey: "income",
                    cells: cellsFor(billedExpensesMonthly, totalBilledExpenses),
                    kind: "line" as const,
                    indent: true,
                    indentLevel: 1 as const,
                  },
                ]
              : []),
            ...(hasNonZero(creditNotesMonthly, totalCreditNotes)
              ? [
                  {
                    label: "Credit Notes",
                    key: "income:credit-notes",
                    parentKey: "income",
                    cells: cellsFor(creditNotesMonthly, totalCreditNotes),
                    kind: "line" as const,
                    indent: true,
                    indentLevel: 1 as const,
                  },
                ]
              : []),
            ...(hasNonZero(refundsMonthly, totalRefunds)
              ? [
                  {
                    label: "Credit Refunds",
                    key: "income:credit-refunds",
                    parentKey: "income",
                    cells: cellsFor(refundsMonthly, totalRefunds),
                    kind: "line" as const,
                    indent: true,
                    indentLevel: 1 as const,
                  },
                ]
              : []),
            ...(hasNonZero(otherIncomeTxMonthly, totalOtherIncomeTx)
              ? [
                  {
                    label: "Other Income",
                    key: "income:other-income",
                    parentKey: "income",
                    cells: cellsFor(otherIncomeTxMonthly, totalOtherIncomeTx),
                    kind: "line" as const,
                    indent: true,
                    indentLevel: 1 as const,
                  },
                ]
              : []),
            ...(hasNonZero(journalIncomeMonthly, totalJournalIncome)
              ? [
                  {
                    label: "Journal Entries",
                    key: "income:journal-entries",
                    parentKey: "income",
                    cells: cellsFor(journalIncomeMonthly, totalJournalIncome),
                    kind: "line" as const,
                    indent: true,
                    indentLevel: 1 as const,
                  },
                ]
              : []),
          ]
        : [
            {
              label: "Sales",
              rowKey: "income:sales",
              parentKey: "income",
              cells: cellsFor(salesOnlyMonthly, totalSales),
              kind: "line",
              indent: true,
              indentLevel: 1,
            },
            {
              label: isCash ? "Payments" : "Invoice",
              parentKey: "income:sales",
              cells: cellsFor(salesMonthly, invoiceTotal),
              kind: "line",
              indent: true,
              indentLevel: 2,
              clickable: true,
              // The period's invoices or payments (#964); each broken-down column opens its own dates.
              href: salesLink(period.start, period.end),
              ...(salesCellHrefs ? { cellHrefs: salesCellHrefs } : {}),
            },
            ...(hasBilledExpenses
              ? [
                  {
                    label: "Billed Expenses",
                    parentKey: "income:sales",
                    cells: cellsFor(billedExpensesMonthly, totalBilledExpenses),
                    kind: "line" as const,
                    indent: true,
                    indentLevel: 2 as const,
                  },
                ]
              : []),
            ...(hasNonZero(creditNotesMonthly, totalCreditNotes)
              ? [
                  {
                    label: "Credit Notes",
                    parentKey: "income:sales",
                    cells: cellsFor(creditNotesMonthly, totalCreditNotes),
                    kind: "line" as const,
                    indent: true,
                    indentLevel: 2 as const,
                  },
                ]
              : []),
            ...(hasNonZero(refundsMonthly, totalRefunds)
              ? [
                  {
                    label: "Credit Refunds",
                    parentKey: "income:sales",
                    cells: cellsFor(refundsMonthly, totalRefunds),
                    kind: "line" as const,
                    indent: true,
                    indentLevel: 2 as const,
                  },
                ]
              : []),
            ...Array.from(otherIncomeGroups.entries())
              .sort((a, b) => a[0].localeCompare(b[0]))
              .map(([label, g]) => ({
                label,
                parentKey: "income",
                cells: cellsFor(g.monthly, g.total),
                kind: "line" as const,
                indent: true,
                indentLevel: 1 as const,
              })),
          ];

      const rows: ReportRow[] = [
        {
          label: isCash ? "Income (Collected)*" : "Income (Billed)*",
          rowKey: "income",
          cells: sectionBlankCells,
          kind: "section",
        },
        ...incomeRows,
        {
          label: "Total Income",
          cells: cellsFor(incomeMonthly, totalIncome),
          kind: "subtotal",
        },
        {
          label: "Cost of Goods Sold",
          rowKey: "cogs",
          cells: cellsFor(cogsMonthly, totalCogs),
          kind: "line",
          indent: true,
          indentLevel: 1,
          icon: "cogs",
        },
        ...cogsRows,
        {
          label: "Gross Profit",
          cells: cellsFor(grossProfitMonthly, totalGrossProfit),
          kind: "subtotal",
        },
        {
          label: "Gross Margin",
          cells: monthBuckets ? [...grossMarginMonthly, totalGrossMargin] : [totalGrossMargin],
          kind: "subtotal",
          badgeCells: true,
        },
        {
          label: "Less Expenses",
          rowKey: "expenses",
          cells: sectionBlankCells,
          kind: "section",
        },
        ...expRows,
        {
          label: "Total Expenses",
          cells: cellsFor(expMonthlyTotal, totalExpenses),
          kind: "subtotal",
        },
        {
          label: `Net Profit (${currency})`,
          cells: cellsFor(netProfitMonthly, totalNetProfit),
          kind: "total",
          currencySuffix: true,
        },
        {
          label: "Net Profit Margin",
          cells: monthBuckets
            ? [
                ...netProfitMonthly.map((np, i) => percentOf(np, incomeMonthly[i])),
                percentOf(totalNetProfit, totalIncome),
              ]
            : [percentOf(totalNetProfit, totalIncome)],
          kind: "subtotal",
          badgeCells: true,
        },
      ];

      return withIncomeOptions(
        {
          ...base,
          title: "Profit and Loss",
          subtitle: isCash ? `Payments Collected (${currency})` : `Income Billed (${currency})`,
          columns,
          rows,
          summaryCards: [
            { label: "Total Income", value: totalIncome, isMoney: true },
            { label: "Cost of Goods Sold", value: totalCogs, isMoney: true },
            { label: "Total Expenses", value: totalExpenses, isMoney: true },
            { label: `Net Profit (${currency})`, value: totalNetProfit, isMoney: true },
          ],
          footnotes: [
            isCash
              ? "*Income is counted when a payment is received (cash basis). Amounts exclude the sales tax share of each payment."
              : "*Income is counted when an invoice is issued (accrual basis). Amounts exclude sales tax.",
            "Expenses exclude recoverable sales tax recorded on them; tax that isn't recoverable is part of their cost.",
            isCash
              ? "Also includes other income, bills when paid, and manual journal entries to income and expense accounts. Payments opens Payments Collected, which lists each payment with its sales tax; an overpayment credit counts here when it is applied to an invoice."
              : "Also includes credit notes, other income, bills, and manual journal entries to income and expense accounts, so net profit matches Current Year Earnings on the Balance Sheet.",
            ...breakdownNotes,
          ],
        },
        (r) => r.label === "Total Income",
        "last",
      );
    }

    case "tax-summary": {
      const allTaxes = activeFirstTaxes(db.select().from(taxes).all());
      // Taxes are matched by name without regard to case (#970): "gst" on a line is the GST tax.
      const taxKey = (name: string) => name.trim().toLowerCase();
      const taxByName = new Map<string, (typeof allTaxes)[number]>();
      for (const t of allTaxes) {
        const key = taxKey(t.name ?? "");
        if (!taxByName.has(key)) taxByName.set(key, t);
      }

      // Accrual: invoices issued in the period, full tax. Cash: invoices with cash received or
      // refunded in the period, each receipt carrying its allocated share of the invoice's tax
      // (#172), the same split as the cash Profit and Loss. Payments made from a credit aren't cash.
      const isCashTax = accountingMethod === "cash";
      const invoiceCash = isCashTax ? getInvoiceCash() : null;
      // A sales credit applied to an invoice settles both documents' revenue and tax (#871).
      const notCashIds = new Set(
        getPayments()
          .filter((p) => !settlesInCash(p))
          .map((p) => p.sourceId),
      );
      const cashCurrencyById = new Map<string, string>([
        ...getPayments().map((p): [string, string] => [p.sourceId, p.currencyCode]),
        ...getPaymentRefundReceipts().map((r): [string, string] => [r.id, r.currencyCode]),
        ...getCreditSettlements().map((r): [string, string] => [r.id, r.currencyCode]),
        ...getZeroSettlements().map((r): [string, string] => [r.id, r.currencyCode]),
      ]);
      /** An invoice's cash receipts in the period, with their allocation. */
      const cashStepsInPeriod = (invoiceId: string) =>
        (invoiceCash?.byInvoice.get(invoiceId)?.steps ?? []).filter(
          (st) =>
            !notCashIds.has(st.id) &&
            cashCurrencyById.get(st.id) === currency &&
            inRange(st.date, period.start, period.end),
        );
      const periodInvoices = getInvoiceData().invoices.filter(
        (i) =>
          i.visibilityState !== 1 &&
          i.status !== "1" &&
          i.status !== "draft" &&
          i.currencyCode === currency &&
          (isCashTax
            ? cashStepsInPeriod(i.sourceId).length > 0
            : inRange(i.createDate, period.start, period.end)),
      );
      const validInvIds = new Set(periodInvoices.map((i) => i.sourceId));
      const invoicedInPeriod = isCashTax
        ? fromMinor(
            periodInvoices.reduce(
              (sum, i) =>
                sum + cashStepsInPeriod(i.sourceId).reduce((s2, st) => s2 + st.allocatedMinor, 0),
              0,
            ),
          )
        : sumMoney(periodInvoices.map((i) => i.amount));
      // Total Invoiced covers the documents Taxable Invoiced does (#378): other income (cash, on its
      // date, either basis) adds, and a sales credit note takes off, on its date (accrual) or as it
      // is refunded (cash), the same as its tax.
      const otherIncomeInPeriod = sumMoney(
        visible(db.select().from(otherIncomes).all())
          .filter(
            (oi) =>
              oi.visibilityState !== 1 &&
              (oi.currencyCode || baseCurrency).toUpperCase() === currency &&
              inRange(oi.date, period.start, period.end),
          )
          .map((oi) => n(oi.amount)),
      );
      const salesCreditsInPeriod = isCashTax
        ? sumMoney(
            getCreditSettlements()
              .filter(
                (r) => r.currencyCode === currency && inRange(r.date, period.start, period.end),
              )
              .map((r) => r.amount),
          )
        : -sumMoney(
            visible(getCreditRows())
              .filter(
                (cn) =>
                  isSalesCreditNote(cn, getPrepaymentRule()) &&
                  (cn.currencyCode || baseCurrency).toUpperCase() === currency &&
                  inRange(cn.date, period.start, period.end),
              )
              .map((cn) => n(cn.amount)),
          );
      const totalInvoiced = addMoney(invoicedInPeriod, otherIncomeInPeriod, salesCreditsInPeriod);

      type TaxBucket = {
        name: string;
        number: string | null;
        rate: string;
        /** Taxable sales (less credits), tax billed (less credits) and recoverable tax paid, minor units. */
        taxableMinor: number;
        billedMinor: number;
        paidMinor: number;
        /** Tax payments (remittances) for the period, net of refunds, in minor units. */
        remittedMinor: number;
        /** The amount of expenses and bills the recoverable tax was paid on, minor units (#970). */
        purchasesMinor: number;
      };
      const buckets = new Map<string, TaxBucket>();

      const ensureBucket = (rawName: string, fallbackRate?: string | null): TaxBucket => {
        const key = taxKey(rawName);
        let b = buckets.get(key);
        if (!b) {
          const def = taxByName.get(key);
          b = {
            // The configured tax's name, else the name as first written.
            name: def?.name?.trim() || rawName.trim(),
            number: def?.number ?? null,
            rate: fallbackRate || def?.amount || "0",
            taxableMinor: 0,
            billedMinor: 0,
            paidMinor: 0,
            remittedMinor: 0,
            purchasesMinor: 0,
          };
          buckets.set(key, b);
        } else if (!b.rate && fallbackRate) {
          b.rate = fallbackRate;
        }
        return b;
      };

      // Seed every tax the business has configured (registration numbers come from each tax row)
      for (const t of allTaxes) {
        if (t.name) {
          ensureBucket(t.name, t.amount);
        }
      }

      // Tax charged, credited and recoverable tax paid: the same tax lines the ledger posts to
      // Sales Taxes Payable (src/server/repositories/tax-lines.ts), so Net Tax Owing matches it.
      // On the cash basis an invoice's tax counts in the share of it paid in the period; credit
      // notes, other income and expenses count on their date. A vendor bill's tax counts on its
      // issue date (accrual) or as its payments in the period are made (cash, #160, #172).
      const billCash = isCashTax
        ? allocateBillCash(db, loadTaxRules(db, business.expenseTaxRecoverable), baseCurrency)
        : null;
      const billPaymentIds = new Set<string>();
      if (billCash) {
        for (const bp of db.select().from(billPayments).all()) {
          if ((bp.currencyCode || baseCurrency).toUpperCase() === currency)
            billPaymentIds.add(bp.sourceId);
        }
      }
      const taxLines = loadTaxLines(db, {
        baseCurrency,
        invoices: getInvoiceData().invoices,
        invoiceLines: getInvoiceData().lines,
        rules: loadTaxRules(db, business.expenseTaxRecoverable),
      });
      // Taxable sales in total: each taxed line once, even with two taxes on it (each tax's row
      // shows the line's full amount, as FreshBooks does).
      let totalTaxableMinor = 0;
      const countedTaxable = new Set<string>();
      /**
       * Taxable Expenses in total (#970), per expense or bill (and per payment of it on the cash
       * basis): its taxed amount before tax, once, in the share of its tax that counts here.
       */
      const purchaseDocs = new Map<
        string,
        { taxedMinor: number; fullOwed: number; owed: number }
      >();
      /**
       * What an expense or bill's tax was paid on (#970): the base tax-lines.ts works out, else (an
       * amount entered by hand on part of an expense) the base that amount implies at its rate.
       */
      const purchaseBaseMinor = (tl: TaxLine): number => {
        if (tl.taxableMinor !== null) return tl.taxableMinor;
        const rate = Number(tl.rate);
        return rate > 0 ? Math.round((-tl.owedMinor * 100) / rate) : 0;
      };
      const addTaxLine = (
        tl: TaxLine,
        owedMinor: number,
        salesShare: (base: number) => number = (base) => base,
        stepId = "",
      ): void => {
        const b = ensureBucket(tl.taxName, tl.rate);
        if (tl.source === "expense" || tl.source === "bill") {
          b.paidMinor -= owedMinor;
          // On the cash basis a bill payment carries the share of the base its tax share is.
          const full = purchaseBaseMinor(tl);
          const base =
            owedMinor === tl.owedMinor || tl.owedMinor === 0
              ? full
              : Math.round((full * owedMinor) / tl.owedMinor);
          b.purchasesMinor += base;
          const key = `${tl.source}:${tl.sourceId}|${stepId}`;
          const doc = purchaseDocs.get(key) ?? {
            taxedMinor: tl.docTaxedMinor,
            fullOwed: 0,
            owed: 0,
          };
          doc.fullOwed += tl.owedMinor;
          doc.owed += owedMinor;
          purchaseDocs.set(key, doc);
        } else {
          const taxableMinor = salesShare(tl.taxableMinor);
          b.billedMinor += owedMinor;
          b.taxableMinor += taxableMinor;
          const key = `${tl.lineKey}|${stepId}`;
          if (!countedTaxable.has(key)) {
            countedTaxable.add(key);
            totalTaxableMinor += taxableMinor;
          }
        }
      };
      /** Cash basis: a document's tax lines, split over its payments in the period. */
      const cashTaxLines = new Map<string, TaxLine[]>();
      for (const tl of taxLines) {
        if (tl.currencyCode !== currency) continue;
        if (tl.source === "invoice") {
          if (!validInvIds.has(tl.sourceId)) continue;
          if (isCashTax) {
            const key = `invoice:${tl.sourceId}`;
            cashTaxLines.set(key, [...(cashTaxLines.get(key) ?? []), tl]);
            continue;
          }
        } else if (tl.source === "credit-note" && isCashTax) {
          // Cash basis: a credit note's tax is given back as it is refunded (its share of each
          // refund in the period), as the cash P&L gives back the refund's pre-tax share (#213).
          // A credit applied to an invoice isn't cash, like the payment it makes.
          const key = `credit:${tl.sourceId}`;
          cashTaxLines.set(key, [...(cashTaxLines.get(key) ?? []), tl]);
          continue;
        } else if (tl.source === "bill" && billCash) {
          const key = `bill:${tl.sourceId}`;
          cashTaxLines.set(key, [...(cashTaxLines.get(key) ?? []), tl]);
          continue;
        } else if (!inRange(tl.date, period.start, period.end)) continue;
        addTaxLine(tl, tl.owedMinor);
      }
      // Cash basis: each payment (or refund) in the period carries its allocated share of the
      // document's tax, split over its tax lines; the taxable amount follows the same shares.
      for (const [key, lines] of cashTaxLines) {
        const isBill = key.startsWith("bill:");
        const isCredit = key.startsWith("credit:");
        const id = key.slice(key.indexOf(":") + 1);
        const doc = isBill
          ? billCash?.byBill.get(id)
          : isCredit
            ? invoiceCash?.byCredit.get(id)
            : invoiceCash?.byInvoice.get(id);
        if (!doc) continue;
        const steps = isBill
          ? doc.steps.filter(
              (st) => billPaymentIds.has(st.id) && inRange(st.date, period.start, period.end),
            )
          : isCredit
            ? doc.steps.filter(
                (st) =>
                  cashCurrencyById.get(st.id) === currency &&
                  inRange(st.date, period.start, period.end),
              )
            : cashStepsInPeriod(id);
        // Keys by content, never by line position, so the split doesn't depend on line order
        // (#859): a line's taxes, and a tax line's name and rate.
        const taxesOnLine = new Map<string, string[]>();
        for (const tl of lines)
          taxesOnLine.set(tl.lineKey, [...(taxesOnLine.get(tl.lineKey) ?? []), tl.taxName]);
        const lineSignature = (lineKey: string) =>
          `${[...(taxesOnLine.get(lineKey) ?? [])].sort().join("+")}|${lineKey}`;
        const taxKeys = lines.map(
          (tl) => `${tl.taxName}|${tl.rate ?? ""}|${lineSignature(tl.lineKey)}`,
        );
        if (isCredit) {
          // Refund steps are negative; the credit's tax lines are negative too. Allocate the
          // magnitudes, so each refund gives back its share of each tax (and of the taxable sales).
          for (const [stepIndex, st] of steps.entries()) {
            const owedParts = stepTaxPartsMinor(
              doc,
              st,
              lines.map((tl) => -tl.owedMinor),
              taxKeys,
            );
            const taxable = stepTaxableMinor(doc, st, lines, -1, lineSignature);
            lines.forEach((tl, i) =>
              addTaxLine(tl, owedParts[i], () => taxable.get(tl.lineKey) ?? 0, String(stepIndex)),
            );
          }
          continue;
        }
        // Bill tax lines are negative (tax paid); allocate their magnitude.
        const sign = isBill ? -1 : 1;
        for (const [stepIndex, st] of steps.entries()) {
          const owedParts = stepTaxPartsMinor(
            doc,
            st,
            lines.map((tl) => sign * tl.owedMinor),
            taxKeys,
          );
          const taxable = isBill
            ? new Map<string, number>()
            : stepTaxableMinor(doc, st, lines, 1, lineSignature);
          lines.forEach((tl, i) =>
            addTaxLine(
              tl,
              sign * owedParts[i],
              () => taxable.get(tl.lineKey) ?? 0,
              String(stepIndex),
            ),
          );
        }
      }

      // Tax payments (remittances) and refunds dated in the period, as the ledger posts them (the
      // same rule as the Tax Payments report): a locked period's summary never changes when its tax
      // is paid later. The period a payment covers is noted below for information.
      const earlierPeriodPayments: string[] = [];
      for (const tp of taxPaymentsForPeriod(db, currency, period.start, period.end)) {
        const b = ensureBucket(tp.taxName);
        b.remittedMinor += tp.amountMinor;
        if (tp.periodEnd && tp.periodEnd < period.start)
          earlierPeriodPayments.push(
            `${tp.taxName} ${formatMinor(tp.amountMinor, moneyDecimals(currency))} on ${humanDate(tp.date, locale)} (for ${tp.periodStart ? humanDate(tp.periodStart, locale) : "…"} – ${humanDate(tp.periodEnd, locale)})`,
          );
      }
      const decimals = moneyDecimals(currency);
      const remitted = (minor: number) => Number(formatMinor(minor, decimals));

      // Taxes with nothing in the period are left out (#970): a configured tax that was never
      // charged, paid or remitted would only add a row of zeros. A named 0% tax with taxable
      // sales stays.
      const allBuckets = Array.from(buckets.values())
        .filter(
          (b) =>
            b.taxableMinor !== 0 ||
            b.billedMinor !== 0 ||
            b.paidMinor !== 0 ||
            b.remittedMinor !== 0 ||
            b.purchasesMinor !== 0,
        )
        // Taxes with tax first, then taxes with a registration number, then the rest.
        .sort((a, b) => {
          const aActive = a.billedMinor !== 0 || a.paidMinor !== 0 || a.remittedMinor !== 0 ? 1 : 0;
          const bActive = b.billedMinor !== 0 || b.paidMinor !== 0 || b.remittedMinor !== 0 ? 1 : 0;
          if (aActive !== bActive) return bActive - aActive;
          const aReg = a.number ? 1 : 0;
          const bReg = b.number ? 1 : 0;
          if (aReg !== bReg) return bReg - aReg;
          return a.name.localeCompare(b.name);
        });

      const rows: ReportRow[] = allBuckets.map((b) => {
        const netOwing = fromMinor(b.billedMinor - b.paidMinor);
        const label = b.number ? `${b.name} (#${b.number})` : b.name;
        const paid = remitted(b.remittedMinor);
        return {
          label,
          cells: [
            `${b.rate}%`,
            fromMinor(b.taxableMinor),
            fromMinor(b.billedMinor),
            fromMinor(b.purchasesMinor),
            fromMinor(b.paidMinor),
            netOwing,
            paid,
            addMoney(netOwing, -paid),
          ],
          kind: "line",
        };
      });

      const sumBuckets = (pick: (b: TaxBucket) => number) =>
        fromMinor(allBuckets.reduce((sum, b) => sum + pick(b), 0));
      const totTaxable = fromMinor(totalTaxableMinor);
      let totalPurchasesMinor = 0;
      for (const d of purchaseDocs.values())
        totalPurchasesMinor +=
          d.owed === d.fullOwed || d.fullOwed === 0
            ? d.taxedMinor
            : Math.round((d.taxedMinor * d.owed) / d.fullOwed);
      const totPurchases = fromMinor(totalPurchasesMinor);
      const totBilled = sumBuckets((b) => b.billedMinor);
      const totPaid = sumBuckets((b) => b.paidMinor);
      const totNet = addMoney(totBilled, -totPaid);
      const totRemitted = remitted(allBuckets.reduce((sum, b) => sum + b.remittedMinor, 0));
      const totBalance = addMoney(totNet, -totRemitted);

      // FreshBooks' wording follows the basis: invoiced and billed on accrual, collected on cash.
      const w = isCashTax
        ? {
            taxable: "Taxable Collected",
            sales: "Taxes Collected (Sales)",
            total: "Total Collected",
          }
        : {
            taxable: "Taxable Invoiced",
            sales: "Taxes Billed (Sales)",
            total: "Total Invoiced",
          };
      rows.push({
        label: `${w.total} (Including Tax-Exempt)`,
        cells: [
          "—",
          totalInvoiced,
          totBilled,
          totPurchases,
          totPaid,
          totNet,
          totRemitted,
          totBalance,
        ],
        kind: "subtotal",
      });
      rows.push({
        label: `Net Tax Owing (${currency})`,
        cells: ["", totTaxable, totBilled, totPurchases, totPaid, totNet, totRemitted, totBalance],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Sales Tax Summary",
        subtitle: `${accountingMethod === "cash" ? "Cash Based" : "Accrual (Invoice Based)"} (${currency})`,
        columns: [
          { key: "taxName", label: "Tax Name" },
          { key: "taxRate", label: "Tax Rate" },
          { key: "taxableInvoiced", label: w.taxable, num: true },
          { key: "taxesBilled", label: w.sales, num: true },
          { key: "taxableExpenses", label: "Taxable Expenses", num: true },
          { key: "taxesPaid", label: "Taxes Paid (Expenses)", num: true },
          { key: "netTaxOwing", label: "Net Tax Owing", num: true },
          { key: "taxPayments", label: "Tax Payments", num: true },
          { key: "balanceOwing", label: "Balance Owing", num: true },
        ],
        rows,
        summaryCards: [
          { label: w.total, value: totalInvoiced, isMoney: true },
          { label: w.sales, value: totBilled, isMoney: true },
          { label: "Taxes Paid (Expenses)", value: totPaid, isMoney: true },
          { label: "Net Tax Owing", value: totNet, isMoney: true },
          { label: "Tax Payments", value: totRemitted, isMoney: true },
          { label: "Balance Owing", value: totBalance, isMoney: true },
        ],
        footnotes: [
          "Taxable Expenses is the amount of expenses and bills the recoverable tax in Taxes Paid (Expenses) was paid on. Taxes with nothing in these dates are left out.",
          "Tax Payments are the sales tax you paid to (or got back from) the tax agency in these dates: payments recorded in Accounting → Tax Payments, counted on their payment date as in the ledger. Balance Owing is Net Tax Owing less those payments; a payment for an earlier period settles tax owed from that period.",
          ...(earlierPeriodPayments.length
            ? [`Paid in these dates for earlier periods: ${earlierPeriodPayments.join("; ")}.`]
            : []),
        ],
      };
    }

    case "tax-payments": {
      // Every sales tax payment (remittance) and refund for the period, by date, with a total per
      // tax, reconciled with the Sales Tax Summary for the same period, method and currency. The
      // Tax filter (#970) narrows it to one tax, and its Net Tax Owing to that tax's.
      const taxKeyOf = (name: string) => name.trim().toLowerCase();
      const wanted = params.tax?.trim() ? taxKeyOf(params.tax) : null;
      const inPeriod = taxPaymentsForPeriod(db, currency, period.start, period.end);
      // The taxes it can be filtered to: every configured tax, and any other a payment names.
      const taxOptions = new Map<string, string>();
      for (const t of db
        .select({ name: taxes.name, visibilityState: taxes.visibilityState })
        .from(taxes)
        .all())
        if (isActiveTax(t) && t.name?.trim() && !taxOptions.has(taxKeyOf(t.name)))
          taxOptions.set(taxKeyOf(t.name), t.name.trim());
      for (const tp of db.select({ taxName: taxPayments.taxName }).from(taxPayments).all())
        if (tp.taxName.trim() && !taxOptions.has(taxKeyOf(tp.taxName)))
          taxOptions.set(taxKeyOf(tp.taxName), tp.taxName.trim());
      const taxLabel = wanted ? (taxOptions.get(wanted) ?? params.tax!.trim()) : null;
      const list = inPeriod
        .filter((tp) => !wanted || taxKeyOf(tp.taxName) === wanted)
        .sort(
          (a, b) =>
            taxPaymentReportDate(a).localeCompare(taxPaymentReportDate(b)) ||
            a.date.localeCompare(b.date),
        );
      const decimals = moneyDecimals(currency);
      const amt = (minor: number) => Number(formatMinor(minor, decimals));
      const byTax = new Map<string, number>();
      let totalMinor = 0;
      const rows: ReportRow[] = list.map((tp) => {
        // One subtotal per tax, whatever the case its payments were written in.
        const key = taxKeyOf(tp.taxName);
        byTax.set(key, (byTax.get(key) ?? 0) + tp.amountMinor);
        totalMinor += tp.amountMinor;
        return {
          label: tp.date,
          cells: [
            tp.taxName,
            tp.periodEnd ? `${tp.periodStart ?? "…"} – ${tp.periodEnd}` : "—",
            tp.dueDate ?? "",
            tp.reference || (tp.amountMinor < 0 ? "Refund" : "—"),
            tp.notes || "",
            amt(tp.amountMinor),
          ],
          kind: "line",
        };
      });
      if (rows.length === 0) {
        rows.push({
          label: taxLabel
            ? `No ${taxLabel} payments for this period`
            : "No tax payments for this period",
          cells: ["", "", "", "", "", 0],
          kind: "line",
          pinned: true,
        });
      }
      const taxNameOf = (key: string) => taxOptions.get(key) ?? key;
      for (const [key, minor] of Array.from(byTax.entries()).sort((a, b) =>
        taxNameOf(a[0]).localeCompare(taxNameOf(b[0])),
      )) {
        rows.push({
          label: `Total ${taxNameOf(key)}`,
          cells: ["", "", "", "", "", amt(minor)],
          kind: "subtotal",
        });
      }
      rows.push({
        label: `Total Tax Payments (${currency})`,
        cells: ["", "", "", "", "", amt(totalMinor)],
        kind: "total",
        currencySuffix: true,
      });
      const summary = runReport(db, "tax-summary", {
        start: period.start,
        end: period.end,
        currency,
        method: accountingMethod,
      });
      const netCol = summary.columns.findIndex((c) => c.key === "netTaxOwing") - 1;
      // One tax: its row of the summary (none when it had no activity).
      const taxRow = wanted
        ? summary.rows.find(
            (r) =>
              r.kind === "line" &&
              (taxKeyOf(r.label) === wanted || taxKeyOf(r.label).startsWith(`${wanted} (#`)),
          )
        : undefined;
      const owing = wanted
        ? n(taxRow?.cells[netCol] ?? 0)
        : n(summary.summaryCards?.find((c) => c.label === "Net Tax Owing")?.value);
      const paid = amt(totalMinor);
      // The figures the method changes, as rows: the report page doesn't show summary cards.
      rows.push(
        {
          label: `Net Tax Owing (${accountingMethod === "cash" ? "cash" : "accrual"} basis)`,
          cells: ["", "", "", "", "", owing],
          kind: "subtotal",
        },
        {
          label: `Balance Owing (${currency})`,
          cells: ["", "", "", "", "", addMoney(owing, -paid)],
          kind: "total",
          currencySuffix: true,
        },
      );
      return {
        ...base,
        title: "Tax Payments",
        subtitle: taxLabel
          ? `${taxLabel} paid and refunded (${currency})`
          : `Sales tax paid and refunded (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "tax", label: "Tax" },
          { key: "period", label: "Period Covered" },
          { key: "dueDate", label: "Due Date" },
          { key: "reference", label: "Reference" },
          { key: "notes", label: "Notes" },
          { key: "amount", label: "Amount", num: true },
        ],
        rows,
        taxes: Array.from(taxOptions.values())
          .sort((a, b) => a.localeCompare(b))
          .map((name) => ({ value: name, label: name })),
        summaryCards: [
          { label: "Net Tax Owing", value: owing, isMoney: true },
          { label: "Tax Payments", value: paid, isMoney: true },
          { label: "Balance Owing", value: addMoney(owing, -paid), isMoney: true },
        ],
        footnotes: [
          "Payments to the tax agency are positive, refunds from it negative. A payment counts on its payment date. The period it covers is for information only, and so is its due date.",
          `Net Tax Owing is the Sales Tax Summary for the same dates (${accountingMethod === "cash" ? "cash" : "accrual"} basis)${taxLabel ? `, for ${taxLabel} only` : ""}. Balance Owing is what is left to pay for the period.`,
        ],
      };
    }

    case "trial-balance": {
      const accounts = db.select().from(journalEntryAccounts).all();
      const subAccounts = db.select().from(journalEntrySubAccounts).all();
      const acctById = new Map(accounts.map((a) => [a.sourceId, a]));
      const subById = new Map(subAccounts.map((s) => [s.sourceId, s]));

      const details = pointInTimeLines(
        getLedger(pointInTimeView),
        period.end,
        fiscalYearStart(period.end, business.fiscalYearStartMonth, business.fiscalYearStartDay),
        currency,
      );

      type SubAgg = {
        accountNumber: string;
        accountName: string;
        subAccountNumber: string;
        subAccountName: string;
        accountType: string;
        debit: number;
        credit: number;
      };
      const groups = new Map<string, SubAgg>();

      for (const d of details) {
        const acct = d.accountSourceId ? acctById.get(d.accountSourceId) : undefined;
        const sub = d.subAccountSourceId ? subById.get(d.subAccountSourceId) : undefined;
        const acctNum = d.accountNumber || acct?.accountNumber || "";
        const acctName = d.accountName || acct?.accountName || acct?.name || "Account";
        const subNum = d.subAccountNumber || sub?.subAccountNumber || "";
        const subName = d.subAccountName || sub?.name || acctName;
        const acctType = d.accountType || acct?.accountType || "asset";

        const key = `${acctNum}:${subNum}:${subName}`;
        let g = groups.get(key);
        if (!g) {
          g = {
            accountNumber: acctNum,
            accountName: acctName,
            subAccountNumber: subNum,
            subAccountName: subName,
            accountType: acctType,
            debit: 0,
            credit: 0,
          };
          groups.set(key, g);
        }
        g.debit = addMoney(g.debit, d.debitAmount);
        g.credit = addMoney(g.credit, d.creditAmount);
      }

      const sorted = Array.from(groups.values()).sort((a, b) => {
        const na = Number(a.accountNumber) || 0;
        const nb = Number(b.accountNumber) || 0;
        if (na !== nb) return na - nb;
        return (Number(a.subAccountNumber) || 0) - (Number(b.subAccountNumber) || 0);
      });

      const rows: ReportRow[] = [];
      let totalDebit = 0;
      let totalCredit = 0;
      let activeAccounts = 0;

      for (const g of sorted) {
        const net = addMoney(g.debit, -g.credit);
        if (toMinor(Math.abs(net)) === 0) continue;
        const netDebit = net > 0 ? net : 0;
        const netCredit = net < 0 ? Math.abs(net) : 0;
        totalDebit = addMoney(totalDebit, netDebit);
        totalCredit = addMoney(totalCredit, netCredit);
        activeAccounts += 1;
        // The account number belongs to the account, not to the category or tax under it.
        const acctLabel = g.accountNumber ? `${g.accountName} (${g.accountNumber})` : g.accountName;
        const label =
          g.subAccountName && g.subAccountName !== g.accountName
            ? `${acctLabel} — ${g.subAccountName}${g.subAccountNumber ? ` (${[g.accountNumber, g.subAccountNumber].filter(Boolean).join("-")})` : ""}`
            : acctLabel;
        rows.push({
          label,
          cells: [g.accountType.toUpperCase(), netDebit, netCredit],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      if (rows.length === 0) {
        rows.push({
          label: `No ledger activity in ${currency} as of ${humanDate(period.end, locale)}`,
          cells: ["—", 0, 0],
          kind: "line",
        });
      }

      rows.push({
        label: `Total (${currency})`,
        cells: ["", totalDebit, totalCredit],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Trial Balance",
        subtitle: `As of ${humanDate(period.end, locale)} (${currency})`,
        columns: [
          { key: "account", label: "Account" },
          { key: "type", label: "Type" },
          { key: "debit", label: "Debit", num: true },
          { key: "credit", label: "Credit", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Debits", value: totalDebit, isMoney: true },
          { label: "Total Credits", value: totalCredit, isMoney: true },
          // Accounts with a balance: not the "No ledger activity" note (#963).
          { label: "Active Accounts", value: activeAccounts },
        ],
      };
    }

    case "account-balances": {
      // Per-account balances as of period.end, used by the Chart of Accounts page.
      // cells: [accountSourceId, subAccountSourceId, accountNumber, accountType, balance]
      const lines = pointInTimeLines(
        getLedger(pointInTimeView),
        period.end,
        fiscalYearStart(period.end, business.fiscalYearStartMonth, business.fiscalYearStartDay),
        currency,
      );
      type Agg = {
        accountSourceId: string;
        subAccountSourceId: string;
        name: string;
        number: string;
        type: string;
        minor: number;
      };
      const byKey = new Map<string, Agg>();
      const add = (key: string, init: Omit<Agg, "minor">, minor: number) => {
        const a = byKey.get(key) ?? { ...init, minor: 0 };
        a.minor += minor;
        byKey.set(key, a);
      };
      for (const d of lines) {
        const debitNormal = d.accountType === "asset" || d.accountType === "expense";
        const minor = debitNormal
          ? toMinor(d.debitAmount) - toMinor(d.creditAmount)
          : toMinor(d.creditAmount) - toMinor(d.debitAmount);
        const acctKey = d.accountSourceId
          ? `a:${d.accountSourceId}`
          : `n:${d.accountNumber}:${d.accountName}`;
        add(
          acctKey,
          {
            accountSourceId: d.accountSourceId ?? "",
            subAccountSourceId: "",
            name: d.accountName,
            number: d.accountNumber,
            type: d.accountType,
          },
          minor,
        );
        if (d.subAccountSourceId) {
          add(
            `s:${d.subAccountSourceId}`,
            {
              accountSourceId: d.accountSourceId ?? "",
              subAccountSourceId: d.subAccountSourceId,
              name: d.subAccountName,
              number: d.subAccountNumber,
              type: d.accountType,
            },
            minor,
          );
        }
      }
      const rows: ReportRow[] = Array.from(byKey.values())
        .sort((a, b) => a.number.localeCompare(b.number))
        .map((a) => ({
          label: a.name,
          cells: [a.accountSourceId, a.subAccountSourceId, a.number, a.type, fromMinor(a.minor)],
          kind: "line" as const,
        }));
      return {
        ...base,
        title: "Account Balances",
        subtitle: `As of ${humanDate(period.end, locale)} (${currency})`,
        columns: [
          { key: "account", label: "Account" },
          { key: "accountSourceId", label: "Account ID" },
          { key: "subAccountSourceId", label: "Sub-account ID" },
          { key: "number", label: "Number" },
          { key: "type", label: "Type" },
          { key: "balance", label: "Balance", num: true },
        ],
        rows,
      };
    }

    case "general-ledger": {
      // Drill-down from the Chart of Accounts: one account (with its sub-accounts), or one
      // sub-account as "sub:<id>" (account and sub-account ids are separate sequences).
      const accountFilter = params.account?.trim() || "";
      const subFilter = accountFilter.startsWith("sub:") ? accountFilter.slice(4) : "";
      const inAccount = (d: EnrichedJournalDetail) =>
        !accountFilter ||
        (subFilter ? d.subAccountSourceId === subFilter : d.accountSourceId === accountFilter);
      // The account's lines; past the line limit, summed by account (the balances stay exact).
      const allDetails = getLedger({
        key: `general-ledger:${accountFilter}`,
        keep: inAccount,
        breaks: [startYearStart, period.start],
        maxLines: REPORT_LIMITS.maxLines,
        statsFrom: period.start,
      });
      const details = allDetails.filter(
        (d) =>
          d.currencyCode === currency &&
          inRange(d.userEnteredDate, period.start, period.end) &&
          inAccount(d),
      );
      // Starting balances, as FreshBooks shows them: each account's balance the day before the
      // range starts, the same way the Trial Balance works it out. Balance sheet accounts carry
      // everything before; income and expense accounts start the fiscal year at zero, with earlier
      // years' net income in Retained Earnings. So a range's ending balance is the account's
      // balance on the end date.
      const openingLines = pointInTimeLines(
        allDetails.filter((d) => d.userEnteredDate && d.userEnteredDate < period.start),
        period.start,
        fiscalYearStart(period.start, business.fiscalYearStartMonth, business.fiscalYearStartDay),
        currency,
      ).filter(inAccount);

      type AcctLedger = {
        accountNumber: string;
        accountName: string;
        subAccountName: string;
        accountType: string;
        openingDebit: number;
        openingCredit: number;
        entries: EnrichedJournalDetail[];
      };
      const byAcct = new Map<string, AcctLedger>();
      const groupFor = (d: EnrichedJournalDetail): AcctLedger => {
        // A real sub-account gets its own section; so does each category or tax under an account.
        const key = `${d.accountNumber}:${d.subAccountSourceId ?? ""}:${d.subAccountName}`;
        let group = byAcct.get(key);
        if (!group) {
          group = {
            accountNumber: d.accountNumber,
            accountName: d.accountName,
            subAccountName: d.subAccountName,
            accountType: d.accountType,
            openingDebit: 0,
            openingCredit: 0,
            entries: [],
          };
          byAcct.set(key, group);
        }
        return group;
      };
      for (const d of openingLines) {
        const group = groupFor(d);
        group.openingDebit = addMoney(group.openingDebit, d.debitAmount);
        group.openingCredit = addMoney(group.openingCredit, d.creditAmount);
      }
      for (const d of details) groupFor(d).entries.push(d);

      const sortedGroups = Array.from(byAcct.values())
        .filter(
          (g) =>
            g.entries.length > 0 ||
            toMinor(Math.abs(addMoney(g.openingDebit, -g.openingCredit))) !== 0,
        )
        .sort((a, b) => (Number(a.accountNumber) || 0) - (Number(b.accountNumber) || 0));
      // Too many lines to show (years of a busy business's books): each account's starting and
      // ending balance and totals; one account (from the Chart of Accounts) or a shorter period
      // shows every line.
      const summaryOnly = allDetails.stats
        ? allDetails.stats.overflowed
        : !accountFilter && details.length > REPORT_LIMITS.maxLines;
      const lineCount = allDetails.stats?.count ?? details.length;

      const rows: ReportRow[] = [];
      let grandDebit = 0;
      let grandCredit = 0;

      for (const g of sortedGroups) {
        const headerTitle =
          g.subAccountName && g.subAccountName !== g.accountName
            ? `${g.accountNumber} · ${g.accountName} — ${g.subAccountName}`
            : `${g.accountNumber} · ${g.accountName}`;
        rows.push({
          label: headerTitle,
          cells: ["", "", "", ""],
          kind: "section",
        });

        const creditNormal =
          g.accountType === "liability" || g.accountType === "equity" || g.accountType === "income";
        const net = (debit: number, credit: number) =>
          creditNormal ? addMoney(credit, -debit) : addMoney(debit, -credit);
        let running = net(g.openingDebit, g.openingCredit);
        rows.push({
          label: period.start,
          cells: ["Starting Balance", "", "", running],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });

        g.entries.sort((a, b) => a.userEnteredDate.localeCompare(b.userEnteredDate));
        let subDebit = 0;
        let subCredit = 0;

        for (const e of g.entries) {
          const shown = shownSides(e.debitAmount, e.creditAmount);
          subDebit = addMoney(subDebit, shown.debit);
          subCredit = addMoney(subCredit, shown.credit);
          running = addMoney(running, net(e.debitAmount, e.creditAmount));
          if (summaryOnly) continue;

          const clientLabel = e.clientSourceId ? clientName(e.clientSourceId) : "";
          const descParts = [
            e.description || e.detailType.toUpperCase(),
            clientLabel && clientLabel !== "—" ? `(${clientLabel})` : "",
          ].filter(Boolean);

          rows.push({
            label: e.userEnteredDate,
            cells: [
              descParts.join(" "),
              shown.debit > 0 ? shown.debit : "",
              shown.credit > 0 ? shown.credit : "",
              running,
            ],
            kind: "line",
            indent: true,
            indentLevel: 1,
          });
        }

        grandDebit = addMoney(grandDebit, subDebit);
        grandCredit = addMoney(grandCredit, subCredit);

        rows.push({
          label: `Total ${g.accountName} — ${g.subAccountName}`,
          cells: ["Ending Balance", subDebit, subCredit, running],
          kind: "subtotal",
        });
      }

      rows.push({
        label: `Total General Ledger (${currency})`,
        cells: ["", grandDebit, grandCredit, addMoney(grandDebit, -grandCredit)],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "General Ledger",
        subtitle:
          accountFilter && sortedGroups[0]
            ? `${sortedGroups[0].accountNumber} · ${
                sortedGroups[0].subAccountName &&
                sortedGroups[0].subAccountName !== sortedGroups[0].accountName &&
                sortedGroups.every((g) => g.subAccountName === sortedGroups[0].subAccountName)
                  ? `${sortedGroups[0].accountName} — ${sortedGroups[0].subAccountName}`
                  : sortedGroups[0].accountName
              } (${currency})`
            : summaryOnly
              ? `Balances by account (${currency}): ${lineCount.toLocaleString("en-US")} lines, more than ${REPORT_LIMITS.maxLines.toLocaleString("en-US")}; pick a shorter period or one account to see each line`
              : `Complete Double-Entry Transaction Record (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "desc", label: "Transaction / Description" },
          { key: "debit", label: "Debit", num: true },
          { key: "credit", label: "Credit", num: true },
          { key: "balance", label: "Net Balance", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Total Debits", value: grandDebit, isMoney: true },
          { label: "Total Credits", value: grandCredit, isMoney: true },
          { label: "Journal Lines", value: lineCount },
        ],
      };
    }

    case "balance-sheet": {
      const details = pointInTimeLines(
        getLedger(pointInTimeView),
        period.end,
        fiscalYearStart(period.end, business.fiscalYearStartMonth, business.fiscalYearStartDay),
        currency,
      );

      type SubBal = {
        accountNumber: string;
        accountName: string;
        subAccountName: string;
        accountType: string;
        debit: number;
        credit: number;
      };
      const bySub = new Map<string, SubBal>();
      for (const d of details) {
        const key = `${d.accountNumber}:${d.subAccountName}`;
        let b = bySub.get(key);
        if (!b) {
          b = {
            accountNumber: d.accountNumber,
            accountName: d.accountName,
            subAccountName: d.subAccountName,
            accountType: d.accountType,
            debit: 0,
            credit: 0,
          };
          bySub.set(key, b);
        }
        b.debit = addMoney(b.debit, d.debitAmount);
        b.credit = addMoney(b.credit, d.creditAmount);
      }

      const bsLabel = (x: SubBal): string => {
        const acctLabel = x.accountNumber ? `${x.accountName} (${x.accountNumber})` : x.accountName;
        return x.subAccountName && x.subAccountName !== x.accountName
          ? `${acctLabel} — ${x.subAccountName}`
          : acctLabel;
      };
      const allSubs = Array.from(bySub.values()).sort(
        (a, b) => (Number(a.accountNumber) || 0) - (Number(b.accountNumber) || 0),
      );

      const assetRows: ReportRow[] = [];
      let totalAssets = 0;
      for (const s of allSubs.filter((x) => x.accountType === "asset")) {
        const bal = addMoney(s.debit, -s.credit);
        if (toMinor(Math.abs(bal)) === 0) continue;
        totalAssets = addMoney(totalAssets, bal);
        assetRows.push({
          label: bsLabel(s),
          cells: [bal],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      const liabilityRows: ReportRow[] = [];
      let totalLiabilities = 0;
      for (const s of allSubs.filter((x) => x.accountType === "liability")) {
        const bal = addMoney(s.credit, -s.debit);
        if (toMinor(Math.abs(bal)) === 0) continue;
        totalLiabilities = addMoney(totalLiabilities, bal);
        liabilityRows.push({
          label: bsLabel(s),
          cells: [bal],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      const equityRows: ReportRow[] = [];
      let totalEquity = 0;
      for (const s of allSubs.filter((x) => x.accountType === "equity")) {
        const bal = addMoney(s.credit, -s.debit);
        if (toMinor(Math.abs(bal)) === 0) continue;
        totalEquity = addMoney(totalEquity, bal);
        equityRows.push({
          label: bsLabel(s),
          cells: [bal],
          kind: "line",
          indent: true,
          indentLevel: 1,
        });
      }

      const netIncome = sumMoney(
        allSubs.flatMap((x) =>
          x.accountType === "income"
            ? [x.credit, -x.debit]
            : x.accountType === "expense"
              ? [x.credit, -x.debit]
              : [],
        ),
      );
      totalEquity = addMoney(totalEquity, netIncome);
      equityRows.push({
        label: "Current Year Earnings",
        cells: [netIncome],
        kind: "line",
        indent: true,
        indentLevel: 1,
      });

      const totalLiabAndEquity = addMoney(totalLiabilities, totalEquity);

      return {
        ...base,
        title: "Balance Sheet",
        subtitle: `As of ${humanDate(period.end, locale)} (${currency})`,
        columns: [
          { key: "account", label: "Account" },
          { key: "balance", label: "Balance", num: true },
        ],
        rows: [
          { label: "Assets", cells: [""], kind: "section" },
          ...assetRows,
          { label: "Total Assets", cells: [totalAssets], kind: "subtotal" },
          { label: "Liabilities", cells: [""], kind: "section" },
          ...liabilityRows,
          { label: "Total Liabilities", cells: [totalLiabilities], kind: "subtotal" },
          { label: "Equity", cells: [""], kind: "section" },
          ...equityRows,
          { label: "Total Equity", cells: [totalEquity], kind: "subtotal" },
          {
            label: `Total Liabilities & Equity (${currency})`,
            cells: [totalLiabAndEquity],
            kind: "total",
            currencySuffix: true,
          },
        ],
        summaryCards: [
          { label: "Total Assets", value: totalAssets, isMoney: true },
          { label: "Total Liabilities", value: totalLiabilities, isMoney: true },
          { label: "Total Equity", value: totalEquity, isMoney: true },
        ],
      };
    }

    case "journal-entry":
    case "manual-journal-entry": {
      // journal_entry_details is the single source of ledger lines. Manual journal
      // entry rows only supply header metadata (name/description) for grouping.
      const manualHeaders = new Map(
        db
          .select()
          .from(manualJournalEntries)
          .all()
          .filter((m) => m.visibilityState !== 1)
          .map((m) => [m.sourceId, m]),
      );

      // By default, Journal Entry lists manual journal entries only, matching its description
      // and FreshBooks (#1085). Pass includeAutomatic=1 to include every automatic ledger posting.
      const includeAutomatic =
        type !== "manual-journal-entry" &&
        (params.includeAutomatic === "1" ||
          params.includeAutomatic === "true" ||
          params.includeAutomatic === "yes");
      const isShown = (d: EnrichedJournalDetail) =>
        includeAutomatic || d.detailType === "manual" || manualHeaders.has(d.entryId);
      // The period's lines, only about the newest REPORT_LIMITS.maxLines of them held (whole days):
      // the totals count every line.
      const view = getLedger({
        key: `journal-entry:${includeAutomatic ? "all" : "manual"}`,
        keep: (d) => inPeriod(d) && isShown(d),
        newest: REPORT_LIMITS.maxLines,
        statsFrom: period.start,
      });
      const details = view
        .filter(
          (d) =>
            d.currencyCode === currency && inRange(d.userEnteredDate, period.start, period.end),
        )
        .filter(isShown)
        .sort(
          (a, b) =>
            b.userEnteredDate.localeCompare(a.userEnteredDate) ||
            a.entryId.localeCompare(b.entryId) ||
            b.debitAmount - a.debitAmount,
        );

      const rows: ReportRow[] = [];
      let totalDebitMinor = 0;
      let totalCreditMinor = 0;
      let lastEntry: string | null = null;
      // Newest first, whole entries: past REPORT_LIMITS.maxLines only the totals count the rest.
      let shownLines = 0;
      let capped = false;

      for (const d of details) {
        if (!capped && d.entryId !== lastEntry && shownLines >= REPORT_LIMITS.maxLines)
          capped = true;
        const shown = shownSides(d.debitAmount, d.creditAmount);
        if (capped) {
          totalDebitMinor += mills(shown.debit);
          totalCreditMinor += mills(shown.credit);
          continue;
        }
        shownLines += 1;
        if (d.entryId !== lastEntry) {
          lastEntry = d.entryId;
          const header = manualHeaders.get(d.entryId);
          if (header) {
            rows.push({
              label: d.userEnteredDate,
              cells: [header.name || "Manual Journal Entry", "", header.description || "", "", ""],
              kind: "section",
            });
          }
        }
        totalDebitMinor += mills(shown.debit);
        totalCreditMinor += mills(shown.credit);
        rows.push({
          label: d.userEnteredDate,
          cells: [
            [d.accountNumber, d.subAccountNumber].filter(Boolean).join("-"),
            d.subAccountName && d.subAccountName !== d.accountName
              ? `${d.accountName}: ${d.subAccountName}`
              : d.accountName,
            d.description || d.detailType,
            shown.debit > 0 ? shown.debit : "",
            shown.credit > 0 ? shown.credit : "",
          ],
          kind: "line",
          indent: manualHeaders.has(d.entryId),
        });
      }

      // Thousandths, like the scoped ledger's stats.
      if (view.stats) {
        totalDebitMinor = view.stats.debitMinor;
        totalCreditMinor = view.stats.creditMinor;
      }
      const lineCount = view.stats?.count ?? details.length;
      rows.push({
        label: `Total (${currency})`,
        cells: ["", "", "", minorToAmount(totalDebitMinor, 3), minorToAmount(totalCreditMinor, 3)],
        kind: "total",
        currencySuffix: true,
      });

      const scopeLabel = includeAutomatic
        ? `All Ledger Postings (${currency})`
        : `Manual Journal Entries & Adjustments (${currency})`;

      return {
        ...base,
        title: type === "manual-journal-entry" ? "Manual Journal Entries" : "Journal Entry",
        subtitle:
          lineCount > shownLines
            ? `${scopeLabel}: the latest ${shownLines.toLocaleString("en-US")} of ${lineCount.toLocaleString("en-US")} lines; pick a shorter period to see the rest`
            : scopeLabel,
        columns: [
          { key: "date", label: "Date" },
          { key: "code", label: "Account #" },
          { key: "account", label: "Account" },
          { key: "desc", label: "Description" },
          { key: "debit", label: "Debit", num: true },
          { key: "credit", label: "Credit", num: true },
        ],
        rows,
      };
    }

    case "expense-report": {
      // FreshBooks' Expense report (#965): Group By, Limit To (Internal, clients, a project) and
      // a Detail view, plus the Reconcile expense refunds that Profit and Loss counts.
      const details = params.view === "details";
      const monthBuckets = details ? null : getMonthBuckets(period.start, period.end);
      const colCount = monthBuckets ? monthBuckets.length : 0;
      const groupBy = (["merchant", "source", "client", "project"] as const).find(
        (g) => g === params.groupBy,
      );
      const limitTo =
        params.limitTo === "internal" || params.limitTo === "clients" ? params.limitTo : null;
      const projectId = params.project?.trim() || null;
      const excludePersonal =
        params.excludePersonal === "1" ||
        params.excludePersonal === "true" ||
        params.excludePersonal === "yes";

      const periodExps = ownedBy(visible(db.select().from(expenses).all())).filter(
        (e) =>
          e.visibilityState !== 1 &&
          (!excludePersonal || !e.isPersonal) &&
          (e.currencyCode || baseCurrency).toUpperCase() === currency &&
          inRange(e.date, period.start, period.end) &&
          inChosenClients(e.clientSourceId) &&
          (limitTo !== "internal" || !e.clientSourceId) &&
          (limitTo !== "clients" || Boolean(e.clientSourceId)),
      );
      // Only the projects the member may see: a project of a client outside their Client Access is
      // never named, not even when its id is asked for (#1010 review).
      const projectRows = visible(
        db
          .select({
            sourceId: projects.sourceId,
            title: projects.title,
            clientSourceId: projects.clientSourceId,
            // Deleted, as Profitability reads it (vis_state 1 in its raw JSON, #378).
            visState: sql<unknown>`case when json_valid(${projects.rawJson}) then json_extract(${projects.rawJson}, '$.vis_state') end`,
          })
          .from(projects)
          .all(),
      );
      const projectInfo = new Map(
        projectRows.map((p) => {
          const deleted = Number(p.visState) === 1;
          const title = `${p.title || `Project ${p.sourceId}`}${deleted ? " (deleted)" : ""}`;
          return [p.sourceId, { title, deleted }];
        }),
      );
      // The Project filter's choices: the projects of the period's expenses, whichever is chosen.
      const projectOptions = Array.from(
        new Set(
          [...periodExps.map((e) => e.projectSourceId), projectId].filter(
            (id): id is string => Boolean(id) && projectInfo.has(id!),
          ),
        ),
      )
        .map((id) => ({ value: id, label: projectInfo.get(id)!.title }))
        .sort((x, y) => x.label.localeCompare(y.label));
      const exps = projectId
        ? periodExps.filter((e) => e.projectSourceId === projectId)
        : periodExps;
      const isCategorySummary = !groupBy && !details;
      const categoriesAt = loadCategoriesAt(db);
      const categoryOf = (sourceId: string | null | undefined, date: string | null): string => {
        const c = sourceId ? categoriesAt(date).get(sourceId) : undefined;
        return !c || isUncategorizedName(c.category)
          ? UNCATEGORIZED_LABEL
          : (c.category ?? UNCATEGORIZED_LABEL);
      };
      // Match Profit and Loss's COGS check: COGS category, expense marked COGS, or category
      // mapped to a COGS account (#1009).
      const accountFor = isCategorySummary
        ? createAccountMapper(db, loadTaxRules(db, business.expenseTaxRecoverable))
        : null;
      const isExpenseCogs = (
        e: (typeof exps)[number],
        cat: CategorySetting | undefined,
      ): boolean => {
        const date = (e.date ?? "").slice(0, 10);
        return isCogsLine(accountFor!.expense(cat, Boolean(e.isCogs || cat?.isCogs), date));
      };

      // Expense list links (src/client/lib/expense-search.ts), archived expenses included as here,
      // and the one client chosen. Parent categories omit exact=1 so the list includes their
      // sub-categories too (#1009); sub-categories and merchants match exactly (#1010 review).
      // The list has no Limit To, Project or several clients, so with those the rows don't link.
      const chosen = chosenClients();
      const oneClient = chosen?.size === 1 ? [...chosen][0] : null;
      const listLinks =
        !limitTo && !projectId && !excludePersonal && (!chosen || oneClient !== null);
      const listHref = (
        filter: Record<string, string>,
        from = period.start,
        to = period.end,
        exact = true,
      ) =>
        `/expenses?${new URLSearchParams({
          ...(oneClient ? { client: oneClient } : {}),
          ...filter,
          from,
          to,
          currency,
          archived: "include",
          ...(exact ? { exact: "1" } : {}),
        })}`;
      const attachLinks = (row: ReportRow, filter: Record<string, string>, exact = true) => {
        if (!listLinks) return;
        row.clickable = true;
        row.href = listHref(filter, period.start, period.end, exact);
        if (monthBuckets)
          row.cellHrefs = [
            ...monthBuckets.map((b) =>
              listHref(
                filter,
                b.start < period.start ? period.start : b.start,
                b.end > period.end ? period.end : b.end,
                exact,
              ),
            ),
            row.href,
          ];
      };
      type Group = { label: string; filter: Record<string, string> | null; href?: string };
      const groupOf = (e: (typeof exps)[number]): Group & { key: string } => {
        switch (groupBy) {
          case "merchant": {
            const vendor = (e.vendor ?? "").trim();
            return vendor
              ? { key: `m:${vendor.toLowerCase()}`, label: vendor, filter: { merchant: vendor } }
              : { key: "m:", label: "No Merchant", filter: null };
          }
          case "source": {
            const bank = (e.bankName ?? "").trim();
            const label = bank || (e.fromBulkImport ? "Imported from File" : "Manual Entry");
            return { key: `s:${label}`, label, filter: null };
          }
          case "client":
            return e.clientSourceId
              ? {
                  key: `c:${e.clientSourceId}`,
                  label: clientName(e.clientSourceId),
                  filter: { client: e.clientSourceId },
                }
              : { key: "c:", label: "Internal", filter: null };
          case "project": {
            const p = e.projectSourceId ? projectInfo.get(e.projectSourceId) : undefined;
            return e.projectSourceId
              ? {
                  key: `p:${e.projectSourceId}`,
                  label: p?.title ?? `Project ${e.projectSourceId}`,
                  filter: null,
                  // A deleted (or unseen) project has no page to open.
                  ...(p && !p.deleted ? { href: `/projects/${e.projectSourceId}` } : {}),
                }
              : { key: "p:", label: "No Project", filter: null };
          }
          default: {
            const label = categoryOf(e.categorySourceId, e.date);
            return { key: `k:${label}`, label, filter: { category: label } };
          }
        }
      };

      const bucketIndex = (dateStr: string | null | undefined): number => {
        if (!monthBuckets || !dateStr) return -1;
        const day = dateStr.slice(0, 10);
        return monthBuckets.findIndex((b) => day >= b.start && day <= b.end);
      };

      const taxes = new Map<string, [number, number]>();
      if (details) {
        const ids = new Set(exps.map((e) => e.sourceId));
        for (const t of db
          .select({
            expenseSourceId: expenseTaxes.expenseSourceId,
            slot: expenseTaxes.slot,
            taxAmount: expenseTaxes.taxAmount,
          })
          .from(expenseTaxes)
          .all()) {
          if (!ids.has(t.expenseSourceId) || (t.slot !== 1 && t.slot !== 2)) continue;
          const pair = taxes.get(t.expenseSourceId) ?? [0, 0];
          // In the currency's own decimals: whole yen for an older JPY row (#660, #1010 review).
          pair[t.slot - 1] = addMoney(pair[t.slot - 1], lineAmountIn(1, n(t.taxAmount), currency));
          taxes.set(t.expenseSourceId, pair);
        }
      }

      const makeSeries = (): number[] => new Array(colCount).fill(0);
      type GroupTotals = Group & {
        monthly: number[];
        total: number;
        tax1: number;
        tax2: number;
        items: typeof exps;
      };
      const groups = new Map<string, GroupTotals>();
      const cogsTree = createCategoryTree(colCount);
      const opTree = createCategoryTree(colCount);
      const cogsMonthly = makeSeries();
      const opMonthly = makeSeries();
      let cogsTotal = 0;
      let opTotal = 0;
      const monthlyTotals = makeSeries();
      let grandTotal = 0;

      for (const e of exps) {
        const amt = n(e.amount);
        grandTotal = addMoney(grandTotal, amt);
        const idx = bucketIndex(e.date);
        if (idx >= 0) monthlyTotals[idx] = addMoney(monthlyTotals[idx], amt);
        const { key, ...group } = groupOf(e);
        let entry = groups.get(key);
        if (!entry) {
          entry = { ...group, monthly: makeSeries(), total: 0, tax1: 0, tax2: 0, items: [] };
          groups.set(key, entry);
        }
        entry.total = addMoney(entry.total, amt);
        if (idx >= 0) entry.monthly[idx] = addMoney(entry.monthly[idx], amt);
        const [t1, t2] = taxes.get(e.sourceId) ?? [0, 0];
        entry.tax1 = addMoney(entry.tax1, t1);
        entry.tax2 = addMoney(entry.tax2, t2);
        entry.items.push(e);
        if (isCategorySummary) {
          const catById = categoriesAt(e.date);
          const cat = e.categorySourceId ? catById.get(e.categorySourceId) : undefined;
          if (isExpenseCogs(e, cat)) {
            cogsTotal = addMoney(cogsTotal, amt);
            if (idx >= 0) cogsMonthly[idx] = addMoney(cogsMonthly[idx], amt);
            cogsTree.addCategory(cat, catById, amt, idx);
          } else {
            opTotal = addMoney(opTotal, amt);
            if (idx >= 0) opMonthly[idx] = addMoney(opMonthly[idx], amt);
            opTree.addCategory(cat, catById, amt, idx);
          }
        }
      }

      // Money back from a vendor, marked "Expense refund" in Reconcile (#315): Profit and Loss
      // counts it against the category's expenses, so this report does too. It has no client,
      // project or owner, so a report limited to any of those leaves it out.
      type Refund = {
        id: string;
        date: string;
        merchant: string;
        categorySourceId: string | null;
        category: string;
        amount: number;
      };
      const refunds: Refund[] = [];
      if (!ownExpenses && !chosenClients() && limitTo !== "clients" && !projectId) {
        for (const { m, tx } of db
          .select({ m: bankTransactionMatches, tx: bankTransactions })
          .from(bankTransactionMatches)
          .innerJoin(
            bankTransactions,
            eq(bankTransactions.sourceId, bankTransactionMatches.bankTransactionSourceId),
          )
          .where(eq(bankTransactionMatches.matchType, "expense_refund"))
          .all()) {
          if (!tx.date || !inRange(tx.date, period.start, period.end)) continue;
          if ((tx.currencyCode || baseCurrency).toUpperCase() !== currency) continue;
          const amount = Math.abs(n(tx.amount));
          if (amount === 0) continue;
          refunds.push({
            id: tx.sourceId,
            date: tx.date.slice(0, 10),
            merchant: (tx.merchant ?? "").trim(),
            categorySourceId: m.matchSourceId || null,
            category: categoryOf(m.matchSourceId, tx.date),
            amount: -amount,
          });
        }
        refunds.sort((x, y) => x.date.localeCompare(y.date));
      }

      const cellsFor = (monthly: number[], tot: number): Array<string | number> =>
        monthBuckets ? [...monthly.map(roundAmount), roundAmount(tot)] : [roundAmount(tot)];
      const blank = (count: number) => new Array<string>(count).fill("");

      const rows: ReportRow[] = [];
      const sortTree = <T extends { name: string; total: number }>(
        nodes: Iterable<T>,
        byMagnitude = false,
      ): T[] =>
        Array.from(nodes).sort((x, y) => {
          const diff = byMagnitude ? Math.abs(y.total) - Math.abs(x.total) : y.total - x.total;
          return diff || x.name.localeCompare(y.name);
        });
      const pushCategoryRows = (
        tree: ReturnType<typeof createCategoryTree>,
        opts: { link: boolean; byMagnitude?: boolean },
      ) => {
        for (const g of sortTree(tree.groups.values(), opts.byMagnitude)) {
          const parentRow: ReportRow = {
            label: g.name,
            cells: cellsFor(g.monthly, g.total),
            kind: "line",
            indentLevel: 0,
          };
          if (opts.link) attachLinks(parentRow, { category: g.name }, false);
          rows.push(parentRow);
          for (const ch of sortTree(g.children.values(), opts.byMagnitude)) {
            const childRow: ReportRow = {
              label: ch.name,
              cells: cellsFor(ch.monthly, ch.total),
              kind: "line",
              indent: true,
              indentLevel: 1,
            };
            if (opts.link) attachLinks(childRow, { category: ch.name }, true);
            rows.push(childRow);
          }
        }
      };

      const sortedGroups = Array.from(groups.values()).sort((x, y) => y.total - x.total);
      if (isCategorySummary) {
        if (cogsTree.groups.size > 0) {
          rows.push({
            label: "Cost of Goods Sold",
            cells: blank(colCount + 1),
            kind: "section",
          });
          pushCategoryRows(cogsTree, { link: true });
          rows.push({
            label: "Total Cost of Goods Sold",
            cells: cellsFor(cogsMonthly, cogsTotal),
            kind: "subtotal",
          });
        }
        if (opTree.groups.size > 0) {
          rows.push({
            label: "Operating Expenses",
            cells: blank(colCount + 1),
            kind: "section",
          });
          pushCategoryRows(opTree, { link: true });
          rows.push({
            label: "Total Operating Expenses",
            cells: cellsFor(opMonthly, opTotal),
            kind: "subtotal",
          });
        }
      } else {
        for (const g of sortedGroups) {
          if (!details) {
            const row: ReportRow = {
              label: g.label,
              cells: cellsFor(g.monthly, g.total),
              kind: "line",
            };
            if (g.filter && listLinks) {
              attachLinks(row, g.filter, true);
            } else if (g.href) {
              row.clickable = true;
              row.href = g.href;
            }
            rows.push(row);
            continue;
          }
          // Detail: each expense in the group, then the group's total.
          rows.push({ label: g.label, cells: blank(5), kind: "section" });
          for (const e of [...g.items].sort((x, y) => (x.date ?? "").localeCompare(y.date ?? ""))) {
            const [t1, t2] = taxes.get(e.sourceId) ?? [0, 0];
            rows.push({
              label:
                (groupBy === "merchant" ? categoryOf(e.categorySourceId, e.date) : e.vendor) || "—",
              cells: [(e.date ?? "").slice(0, 10), e.notes ?? "", t1, t2, n(e.amount)],
              kind: "line",
              indent: true,
              indentLevel: 1,
              clickable: true,
              href: `/expenses/${e.sourceId}`,
            });
          }
          rows.push({
            label: `Total ${g.label}`,
            cells: [
              "",
              `${g.items.length} expense${g.items.length === 1 ? "" : "s"}`,
              g.tax1,
              g.tax2,
              g.total,
            ],
            kind: "subtotal",
          });
        }
      }

      if (rows.length === 0 && refunds.length === 0) {
        rows.push({
          label: "No expenses recorded for this currency in the selected period",
          cells: details ? blank(5) : cellsFor(makeSeries(), 0),
          kind: "line",
          pinned: true,
        });
      }

      let refundTotal = 0;
      if (refunds.length > 0) {
        rows.push({
          label: "Expense Refunds",
          cells: details ? blank(5) : blank(colCount + 1),
          kind: "section",
        });
        const refundTree = createCategoryTree(colCount);
        const refundMonthly = makeSeries();
        for (const r of refunds) {
          refundTotal = addMoney(refundTotal, r.amount);
          grandTotal = addMoney(grandTotal, r.amount);
          const idx = bucketIndex(r.date);
          if (idx >= 0) {
            monthlyTotals[idx] = addMoney(monthlyTotals[idx], r.amount);
            refundMonthly[idx] = addMoney(refundMonthly[idx], r.amount);
          }
          if (details) {
            rows.push({
              label: r.merchant || "—",
              cells: [r.date, `Expense refund — ${r.category}`, 0, 0, r.amount],
              kind: "line",
              indent: true,
              indentLevel: 1,
            });
            continue;
          }
          const catById = categoriesAt(r.date);
          const cat = r.categorySourceId ? catById.get(r.categorySourceId) : undefined;
          refundTree.addCategory(cat, catById, r.amount, idx);
        }
        if (!details) pushCategoryRows(refundTree, { link: false, byMagnitude: true });
        rows.push({
          label: "Total Expense Refunds",
          cells: details ? ["", "", 0, 0, refundTotal] : cellsFor(refundMonthly, refundTotal),
          kind: "subtotal",
        });
      }

      const tax1Total = sumMoney(sortedGroups.map((g) => g.tax1));
      const tax2Total = sumMoney(sortedGroups.map((g) => g.tax2));
      rows.push({
        label: `Total Expenses (${currency})`,
        cells: details
          ? ["", "", tax1Total, tax2Total, grandTotal]
          : cellsFor(monthlyTotals, grandTotal),
        kind: "total",
        currencySuffix: true,
        // The whole report's total, in no group (a CSV's Group column).
        pinned: true,
      });

      const groupLabel = {
        category: "Expense Category",
        merchant: "Merchant",
        source: "Source",
        client: "Client",
        project: "Project",
      }[groupBy ?? "category"];
      const columns: ReportColumn[] = details
        ? [
            {
              key: "label",
              label: `${groupLabel} / ${groupBy === "merchant" ? "Category" : "Merchant"}`,
            },
            { key: "date", label: "Date" },
            { key: "description", label: "Description" },
            { key: "tax1", label: "Tax 1", num: true },
            { key: "tax2", label: "Tax 2", num: true },
            { key: "amount", label: "Amount", num: true },
          ]
        : [
            { key: "label", label: groupLabel },
            ...(monthBuckets
              ? monthBuckets.map((b) => ({ key: b.key, label: b.label, num: true }))
              : []),
            { key: "amount", label: "Total", num: true },
          ];

      return {
        ...base,
        title: "Expense Report",
        subtitle: `Expenses by ${groupLabel === "Expense Category" ? "Category" : groupLabel} (${currency})`,
        columns,
        rows,
        footnotes: (() => {
          const taxMinor = loadRecoverableExpenseTaxMinor(db, business.expenseTaxRecoverable);
          const tax = fromMinor(exps.reduce((acc, e) => acc + (taxMinor.get(e.sourceId) ?? 0), 0));
          const notes = [
            "Amounts are the full amount paid, including any sales tax recorded on the expense.",
          ];
          if (tax !== 0) {
            // In the currency's own decimals: whole yen for JPY (#660).
            const text = (v: number) => v.toFixed(moneyDecimals(currency));
            notes.push(
              `${text(tax)} ${currency} of that is recoverable sales tax. Profit and Loss and the dashboard's Spending count these expenses without it (${text(addMoney(grandTotal, -tax))} ${currency}).`,
            );
          }
          if (refunds.length > 0)
            notes.push(
              "Expense Refunds are deposits marked as an expense refund in Reconcile. They lower the total, as on Profit and Loss.",
            );
          return notes;
        })(),
        summaryCards: [
          { label: "Total Expenses", value: grandTotal, isMoney: true },
          { label: "Expense Count", value: exps.length },
          {
            label: groupLabel === "Expense Category" ? "Categories" : `${groupLabel}s`,
            value: groups.size,
          },
        ],
        filterOptions: { project: projectOptions },
      };
    }

    case "revenue-by-client": {
      const compared = comparedReport((r) => r.kind === "total", {
        card: "Total ",
        label:
          params.revenueType === "outstanding"
            ? "Total Outstanding Change"
            : "Total Revenue Change",
      });
      if (compared) return compared;
      const isCash = accountingMethod === "cash";
      // FreshBooks' legacy Type: Total Outstanding — what is still owed on the period's invoices.
      const outstandingMode = params.revenueType === "outstanding";
      const { buckets: monthBuckets, notes: breakdownNotes } = breakdown();
      const colCount = monthBuckets ? monthBuckets.length : 0;

      const bucketIndex = (dateStr: string | null | undefined): number => {
        if (!monthBuckets || !dateStr) return -1;
        const day = dateStr.slice(0, 10);
        return monthBuckets.findIndex((b) => day >= b.start && day <= b.end);
      };
      const makeSeries = (): number[] => new Array(colCount).fill(0);

      // One row per client (by id; a deleted client's by the name its documents kept).
      const byClient = new Map<
        string,
        { name: string; clientSourceId: string | null; monthly: number[]; total: number }
      >();
      const monthlyTotals = makeSeries();
      let grandTotal = 0;
      const add = (
        clientSourceId: string | null | undefined,
        fallbackName: string | undefined,
        amt: number,
        date: string | null | undefined,
      ) => {
        const known = clientSourceId && getClientById().has(clientSourceId) ? clientSourceId : null;
        const name = clientName(clientSourceId, fallbackName);
        const key = known ? `id:${known}` : `name:${name}`;
        let entry = byClient.get(key);
        if (!entry) {
          entry = { name, clientSourceId: known, monthly: makeSeries(), total: 0 };
          byClient.set(key, entry);
        }
        entry.total = addMoney(entry.total, amt);
        grandTotal = addMoney(grandTotal, amt);
        const idx = bucketIndex(date);
        if (idx >= 0) {
          entry.monthly[idx] = addMoney(entry.monthly[idx], amt);
          monthlyTotals[idx] = addMoney(monthlyTotals[idx], amt);
        }
      };

      const otherIncome = { monthly: makeSeries(), total: 0 };
      if (outstandingMode) {
        // Each invoice issued in the period, at what is still owed on it (tax included).
        for (const inv of getInvoiceData().invoices) {
          // What Accounts Aging counts as owed: no drafts (by any status field) or deleted ones.
          if (!isReceivableInvoice(inv)) continue;
          if (inv.currencyCode !== currency || !inRange(inv.createDate, period.start, period.end))
            continue;
          if (inv.outstanding === 0) continue;
          add(inv.clientSourceId, inv.clientFallbackName, inv.outstanding, inv.createDate);
        }
      } else {
        // Credit notes reduce a client's revenue as they reduce Sales on the P&L, so the total is
        // the P&L's income from sales: accrual, a credit note's pre-tax amount on its date; cash,
        // what is refunded from it (overpayment credits aren't revenue either way).
        if (isCash) {
          for (const r of getCreditSettlements()) {
            if (r.currencyCode !== currency || !inRange(r.date, period.start, period.end)) continue;
            if (allowClient && !allowClient(r.clientSourceId)) continue;
            add(
              r.clientSourceId,
              undefined,
              receiptIncome(getInvoiceCash().byEntry, r.id, r.amount, currency),
              r.date,
            );
          }
        } else {
          for (const d of getLedger(revenueView)) {
            if (d.detailType !== "credit-note" || d.accountType !== "income") continue;
            if (
              d.currencyCode !== currency ||
              !inRange(d.userEnteredDate, period.start, period.end)
            )
              continue;
            if (allowClient && !allowClient(d.clientSourceId)) continue;
            add(
              d.clientSourceId,
              undefined,
              addMoney(d.creditAmount, -d.debitAmount),
              d.userEnteredDate,
            );
          }
        }

        if (isCash) {
          // A refund of an online payment takes the client's income back on its date (#712); a
          // zero-total exchange invoice counts its signed net on its date (#872).
          for (const r of [...getPaymentRefundReceipts(), ...getZeroSettlements()]) {
            if (r.currencyCode !== currency || !inRange(r.date, period.start, period.end)) continue;
            if (allowClient && !allowClient(r.clientSourceId)) continue;
            add(
              r.clientSourceId,
              r.clientFallbackName,
              receiptIncome(getInvoiceCash().byEntry, r.id, r.amount, currency),
              r.date,
            );
          }
          for (const p of getPayments()) {
            if (
              p.visibilityState === 1 ||
              !settlesInCash(p) ||
              p.currencyCode !== currency ||
              !inRange(p.date, period.start, period.end)
            )
              continue;
            add(
              p.clientSourceId,
              p.clientFallbackName,
              receiptIncome(getInvoiceCash().byEntry, p.sourceId, receivedAmount(p), currency),
              p.date,
            );
          }
        } else {
          for (const inv of getInvoiceData().invoices) {
            if (inv.visibilityState === 1 || inv.status === "1" || inv.status === "draft") continue;
            if (inv.currencyCode !== currency || !inRange(inv.createDate, period.start, period.end))
              continue;
            add(inv.clientSourceId, inv.clientFallbackName, invoiceIncome(inv), inv.createDate);
          }
        }

        // Other income (and income journal entries) isn't billed to a client, but it is income on
        // the P&L on both bases: one row for it, so the total equals the P&L's Total Income (QA
        // round 3). A member who sees only some clients, or a Clients filter, leaves it out.
        // Other income assigned to a client (FreshBooks' "Assign to Client") is that client's.
        for (const d of getLedger(revenueView)) {
          if (d.accountType !== "income" || d.detailType === "credit-note") continue;
          if (d.invoiceSourceId || d.paymentSourceId || d.expenseSourceId) continue;
          if (d.currencyCode !== currency || !inRange(d.userEnteredDate, period.start, period.end))
            continue;
          const amt = addMoney(d.creditAmount, -d.debitAmount);
          if (d.detailType === "other-income" && d.clientSourceId) {
            if (!allowClient || allowClient(d.clientSourceId))
              add(d.clientSourceId, undefined, amt, d.userEnteredDate);
            continue;
          }
          if (allowClient) continue;
          otherIncome.total = addMoney(otherIncome.total, amt);
          grandTotal = addMoney(grandTotal, amt);
          const idx = bucketIndex(d.userEnteredDate);
          if (idx >= 0) {
            otherIncome.monthly[idx] = addMoney(otherIncome.monthly[idx], amt);
            monthlyTotals[idx] = addMoney(monthlyTotals[idx], amt);
          }
        }
      }

      const cellsFor = (monthly: number[], tot: number): Array<string | number> =>
        monthBuckets ? [...monthly.map(roundAmount), roundAmount(tot)] : [roundAmount(tot)];

      /** A client's primary contact, under its name (FreshBooks shows it there). */
      const primaryContact = (id: string | null): string | undefined => {
        const c = id ? getClientById().get(id) : undefined;
        if (!c) return undefined;
        const person = [c.firstName, c.lastName].filter(Boolean).join(" ");
        const contact = person || c.email || "";
        return contact && contact !== clientName(id) ? contact : undefined;
      };

      const clampStart = (s: string) => (s < period.start ? period.start : s);
      const clampEnd = (e: string) => (e > period.end ? period.end : e);
      // Drill-down from each amount cell: Invoice Details (accrual / outstanding) or Payments
      // Collected (cash) filtered to that client, bucket dates, and currency (#1003).
      const clientDrillLink = (id: string, start: string, end: string) =>
        `/reports/${!outstandingMode && isCash ? "payments-collected" : "invoice-details"}?${linkQuery(
          [
            ["clients", id],
            ["start", start],
            ["end", end],
            ["currency", currency],
          ],
        )}`;

      const rows: ReportRow[] = Array.from(byClient.values())
        .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
        .map((c) => ({
          label: c.name,
          cells: cellsFor(c.monthly, c.total),
          kind: "line" as const,
          ...(c.clientSourceId
            ? {
                key: `client:${c.clientSourceId}`,
                sublabel: primaryContact(c.clientSourceId),
                labelHref: `/clients/${c.clientSourceId}`,
                clickable: true,
                href: clientDrillLink(c.clientSourceId, period.start, period.end),
                cellHrefs: monthBuckets
                  ? [
                      ...monthBuckets.map((b) =>
                        clientDrillLink(c.clientSourceId!, clampStart(b.start), clampEnd(b.end)),
                      ),
                      clientDrillLink(c.clientSourceId, period.start, period.end),
                    ]
                  : [clientDrillLink(c.clientSourceId, period.start, period.end)],
              }
            : {}),
        }));

      if (otherIncome.total !== 0)
        rows.push({
          label: OTHER_INCOME_ROW,
          cells: cellsFor(otherIncome.monthly, otherIncome.total),
          kind: "line",
        });

      if (rows.length === 0) {
        rows.push({
          label: outstandingMode
            ? "Nothing outstanding for this currency on the period's invoices"
            : "No client revenue for this currency in the selected period",
          cells: cellsFor(makeSeries(), 0),
          kind: "line",
          pinned: true,
        });
      }

      const totalLabel = outstandingMode ? "Total Outstanding" : "Total Revenue";
      rows.push({
        label: `${totalLabel} (${currency})`,
        cells: cellsFor(monthlyTotals, grandTotal),
        kind: "total",
        currencySuffix: true,
      });

      const columns: ReportColumn[] = [
        { key: "label", label: "Client" },
        ...(monthBuckets
          ? monthBuckets.map((b) => ({ key: b.key, label: b.label, num: true }))
          : []),
        { key: "amount", label: "Total", num: true },
      ];

      const footnotes = [
        ...(outstandingMode
          ? [
              "Total Outstanding is what is still owed today on the invoices issued in the period, sales tax included, by the month each was issued.",
            ]
          : []),
        ...(otherIncome.total !== 0
          ? [
              `${OTHER_INCOME_ROW} is income recorded under Other Income (or a journal entry) with no client assigned. It is included so the total equals Total Income on the Profit and Loss.`,
            ]
          : []),
        ...breakdownNotes,
      ];
      return withIncomeOptions(
        {
          ...base,
          title: "Revenue by Client",
          subtitle: `${outstandingMode ? "Total Outstanding" : isCash ? "Payments Collected" : "Revenue Billed"} (${currency})`,
          columns,
          rows,
          summaryCards: [
            { label: totalLabel, value: grandTotal, isMoney: true },
            { label: "Active Clients", value: byClient.size },
          ],
          ...(footnotes.length ? { footnotes } : {}),
        },
        (r) => r.kind === "total",
        "last",
      );
    }

    case "invoice-details": {
      // FreshBooks' filters (#966): Clients, Invoice Status (drafts only when asked for), and the
      // date the range applies to, Issue Date or Paid Date.
      const byPaidDate = params.dateField === "paid";
      const statuses = invoiceStatusFiltersOf(params.invoiceStatus);
      const today = businessToday(business);
      const dateOf = (i: EnrichedInvoice) => (byPaidDate ? i.datePaid : i.createDate);
      const invs = getInvoiceData()
        .invoices.filter(
          (i) =>
            i.visibilityState !== 1 &&
            // Archived invoices still count; drafts only when Draft is chosen (src/shared/receivables.ts).
            (statuses.length > 0
              ? statuses.some((s) => invoiceStatusMatches(i, s, today))
              : isReceivableInvoice(i)) &&
            i.currencyCode === currency &&
            inChosenClients(i.clientSourceId) &&
            inRange(dateOf(i), period.start, period.end),
        )
        .sort((a, b) => (dateOf(b) ?? "").localeCompare(dateOf(a) ?? ""));
      const details = params.view === "details";
      const linesOf = lazy(() => {
        const map = new Map<string, EnrichedInvoiceLine[]>();
        for (const l of getInvoiceData().lines) {
          const list = map.get(l.invoiceSourceId) ?? [];
          list.push(l);
          map.set(l.invoiceSourceId, list);
        }
        return map;
      });

      // Group invoices by client
      // By client, not by name: two clients can share one.
      const byClient = new Map<string, { cname: string; invs: EnrichedInvoice[] }>();
      for (const i of invs) {
        const cname = clientName(i.clientSourceId, i.clientFallbackName);
        const key = i.clientSourceId ?? `name:${cname}`;
        const group = byClient.get(key) ?? { cname, invs: [] };
        group.invs.push(i);
        byClient.set(key, group);
      }

      const rows: ReportRow[] = [];
      let totAmount = 0;
      let totPaid = 0;
      let totOut = 0;
      let totTax1 = 0;
      let totTax2 = 0;
      const statusText = (i: EnrichedInvoice) =>
        invoiceListStatus(i, today, i.deposit).toUpperCase();
      const dateText = (i: EnrichedInvoice) => (dateOf(i) ?? "").slice(0, 10);

      for (const { cname, invs: clientInvs } of byClient.values()) {
        rows.push({
          label: cname,
          cells: details ? ["", "", "", "", "", "", ""] : ["", "", "", "", "", "", ""],
          kind: "section",
        });
        let cAmt = 0;
        let cPaid = 0;
        let cOut = 0;
        let cTax1 = 0;
        let cTax2 = 0;
        for (const i of clientInvs) {
          cAmt = addMoney(cAmt, i.amount);
          cPaid = addMoney(cPaid, i.paidAmount);
          cOut = addMoney(cOut, i.outstanding);
          const label = `#${i.invoiceNumber ?? i.sourceId}`;
          const link = { clickable: true, href: `/invoices/${i.sourceId}` };
          if (!details) {
            rows.push({
              label,
              cells: [
                dateText(i),
                (i.dueDate ?? "").slice(0, 10),
                i.poNumber ?? "",
                statusText(i),
                i.amount,
                i.paidAmount,
                i.outstanding,
              ],
              kind: "line",
              indent: true,
              indentLevel: 1,
              ...link,
            });
            continue;
          }
          // Detail: the invoice, then its line items, its discount and its total.
          const lines = linesOf().get(i.sourceId) ?? [];
          const tax1 = sumMoney(lines.map((l) => l.taxAmount1));
          const tax2 = sumMoney(lines.map((l) => l.taxAmount2));
          cTax1 = addMoney(cTax1, tax1);
          cTax2 = addMoney(cTax2, tax2);
          // Short enough for the emailed PDF's Description column (20 ems).
          const facts = [
            i.dueDate ? `Due ${i.dueDate.slice(0, 10)}` : "",
            i.poNumber ? `PO# ${i.poNumber}` : "",
            statusText(i),
          ].filter(Boolean);
          rows.push({
            label,
            cells: [dateText(i), facts.join(" · "), "", "", tax1, tax2, i.amount],
            kind: "line",
            indent: true,
            indentLevel: 1,
            ...link,
          });
          for (const l of lines) {
            rows.push({
              label: l.name || l.description || "Item",
              cells: [
                "",
                l.name ? l.description : "",
                l.unitCostAmount,
                l.quantity,
                l.taxAmount1,
                l.taxAmount2,
                l.amount,
              ],
              kind: "line",
              indentLevel: 2,
            });
          }
          const discount = sumMoney(lines.map((l) => addMoney(l.amount, -l.discountedAmount)));
          if (discount !== 0) {
            rows.push({
              label: "Discount",
              cells: ["", "", "", "", "", "", -discount],
              kind: "line",
              indentLevel: 2,
            });
          }
        }
        totAmount = addMoney(totAmount, cAmt);
        totPaid = addMoney(totPaid, cPaid);
        totOut = addMoney(totOut, cOut);
        totTax1 = addMoney(totTax1, cTax1);
        totTax2 = addMoney(totTax2, cTax2);
        const count = `${clientInvs.length} invoice${clientInvs.length === 1 ? "" : "s"}`;
        rows.push({
          label: `Total ${cname}`,
          cells: details
            ? ["", count, "", "", cTax1, cTax2, cAmt]
            : ["", "", "", count, cAmt, cPaid, cOut],
          kind: "subtotal",
        });
      }

      rows.push({
        label: `Total (${currency})`,
        cells: details
          ? ["", "", "", "", totTax1, totTax2, totAmount]
          : ["", "", "", "", totAmount, totPaid, totOut],
        kind: "total",
        currencySuffix: true,
      });

      const statusLabel = statuses.map((s) => INVOICE_STATUS_LABELS[s]).join(", ");
      return {
        ...base,
        title: "Invoice Details",
        subtitle: `${statuses.length > 0 ? `${statusLabel} Invoices` : "Billed Invoices"} by ${byPaidDate ? "Paid Date" : "Issue Date"} (${currency})`,
        columns: details
          ? [
              { key: "num", label: "Invoice # / Item" },
              { key: "date", label: byPaidDate ? "Paid Date" : "Issue Date" },
              { key: "description", label: "Description" },
              { key: "rate", label: "Rate", num: true },
              // A count, not money: no currency format (#1001 review).
              { key: "qty", label: "Qty" },
              { key: "tax1", label: "Tax 1", num: true },
              { key: "tax2", label: "Tax 2", num: true },
              { key: "amount", label: "Line Total", num: true },
            ]
          : [
              { key: "num", label: "Invoice #" },
              { key: "date", label: byPaidDate ? "Paid Date" : "Issue Date" },
              { key: "due", label: "Due Date" },
              { key: "po", label: "PO #" },
              { key: "status", label: "Status" },
              { key: "amount", label: "Total", num: true },
              { key: "paid", label: "Paid", num: true },
              { key: "out", label: "Amount Due", num: true },
            ],
        rows,
        summaryCards: [
          { label: "Total Invoiced", value: totAmount, isMoney: true },
          { label: "Total Paid", value: totPaid, isMoney: true },
          { label: "Total Outstanding", value: totOut, isMoney: true },
          { label: "Clients Billed", value: byClient.size },
        ],
      };
    }

    case "payments-collected": {
      // FreshBooks' "Payment For" filter (#969): invoice payments, credit (prepayments and
      // overpayments received on account), other income, checkout links, or all of them (the
      // default). https://support.freshbooks.com/hc/en-us/articles/115006895767
      const paymentFor = (PAYMENT_FOR as readonly string[]).includes(params.paymentFor ?? "")
        ? (params.paymentFor as (typeof PAYMENT_FOR)[number])
        : "all";
      const shows = (kind: (typeof PAYMENT_FOR)[number]) =>
        paymentFor === "all" || paymentFor === kind;
      // Credit applications pay invoices from a credit: listed with invoices and with credit.
      const showsApplied = shows("invoice") || shows("credit");
      // Clients (#969): only the chosen clients the member may see.
      const clientOk = (id: string | null) => {
        const chosen = chosenClients();
        return !chosen || (id !== null && chosen.has(id));
      };
      // Payment Method (#969, #996): one or more methods (comma-separated), matched without regard to case.
      const methodFilter = new Set(
        (params.paymentMethod ?? "")
          .split(",")
          .map((m) => m.trim().toLowerCase())
          .filter(Boolean),
      );
      const methodOk = (method: string) =>
        methodFilter.size === 0 || methodFilter.has(method.toLowerCase());
      // All Currencies (#969): every currency, each with its own lines and total.
      const allCurrencies = params.allCurrencies === "1" || params.allCurrencies === "true";

      // Cash basis (#700): a refunded online payment (and the rounding or tip booked with it) shows
      // what was received on its own date, and each refund is money out on the day it was made, so
      // a refund never changes a past period's total. See ./report-refunds.ts.
      const refunds = loadReportRefunds(db);
      const received = (table: "payments" | "otherIncomes", sourceId: string, now: number) =>
        refunds.received.get(`${table}:${sourceId}`) ?? now;
      // Payments made through a checkout link (src/server/ops/stripe.ts): marked on the payment,
      // or, for ones recorded before the mark, by the note the webhook writes.
      const checkoutIds = new Set(
        db
          .select({ sourceId: payments.sourceId })
          .from(payments)
          .where(
            sql`(case when json_valid(${payments.rawJson}) then json_extract(${payments.rawJson}, '$.checkout_link_source_id') end) is not null or ${payments.note} like 'Paid online via checkout link%'`,
          )
          .all()
          .map((p) => p.sourceId),
      );
      const allVisiblePays = getPayments().filter(
        (p) => p.visibilityState !== 1 && clientOk(p.clientSourceId),
      );
      const allIncomeRows = shows("other-income")
        ? db
            .select()
            .from(otherIncomes)
            .all()
            .filter(
              (o) =>
                o.visibilityState !== 1 &&
                Boolean(o.date) &&
                (!allowClient || (o.clientSourceId !== null && allowClient(o.clientSourceId))) &&
                clientOk(o.clientSourceId),
            )
        : [];
      const incomeCurrency = (o: (typeof allIncomeRows)[number]) =>
        (o.currencyCode || baseCurrency).toUpperCase();
      const incomeNote = (o: (typeof allIncomeRows)[number]) =>
        o.note || [o.sourceName, o.categoryName].filter(Boolean).join(" — ") || "—";
      const clientHref = (id: string | null | undefined) => (id ? `/clients/${id}` : null);

      type Line = {
        date: string;
        amount: number;
        method: string;
        row: ReportRow;
        refund?: boolean;
        /** A credit applied to an invoice: listed, not totaled (no money came in). */
        applied?: boolean;
      };
      /** One currency's lines, newest first. */
      const linesIn = (cur: string): Line[] => {
        const pays = allVisiblePays.filter((p) => p.currencyCode === cur);
        const cashPays = pays.filter((p) => !p.fromCredit);
        const payKind = (p: EnrichedPayment) =>
          checkoutIds.has(p.sourceId) ? ("checkout-links" as const) : ("invoice" as const);
        const payById = new Map(cashPays.map((p) => [p.sourceId, p]));
        const incomes = allIncomeRows.filter((o) => incomeCurrency(o) === cur);
        const incomeById = new Map(incomes.map((o) => [o.sourceId, o]));
        const paymentRow = (
          p: EnrichedPayment,
          date: string,
          method: string,
          note: string,
          amount: number,
          label = date,
        ): ReportRow => ({
          label,
          cells: [
            clientName(p.clientSourceId, p.clientFallbackName),
            p.fromCredit ? "Credit" : payKind(p) === "checkout-links" ? "Checkout Link" : "Invoice",
            p.invoiceNumber ? `#${p.invoiceNumber}` : "—",
            method,
            note,
            amount,
          ],
          kind: "line",
          cellHrefs: [
            clientHref(p.clientSourceId),
            null,
            p.invoiceSourceId && p.invoiceNumber ? `/invoices/${p.invoiceSourceId}` : null,
          ],
          ...(allCurrencies ? { currency: cur } : {}),
        });
        const incomeRow = (
          o: (typeof incomes)[number],
          date: string,
          method: string,
          note: string,
          amount: number,
        ): ReportRow => ({
          label: date,
          cells: [
            o.clientSourceId ? clientName(o.clientSourceId) : o.sourceName || "Other Income",
            "Other Income",
            "—",
            method,
            note,
            amount,
          ],
          kind: "line",
          cellHrefs: [clientHref(o.clientSourceId)],
          ...(allCurrencies ? { currency: cur } : {}),
        });
        const out: Line[] = [];
        for (const p of cashPays) {
          if (!shows(payKind(p)) || !inRange(p.date, period.start, period.end)) continue;
          const amount = received("payments", p.sourceId, p.amount);
          const method = p.type || "Payment";
          out.push({
            date: p.date,
            amount,
            method,
            row: paymentRow(p, p.date, method, p.note || "—", amount),
          });
        }
        // A credit applied to an invoice (FreshBooks: Method "Credit", marked *): the invoice was
        // paid, but no money came in, so it isn't in the total.
        if (showsApplied) {
          for (const p of pays) {
            if (!p.fromCredit || !inRange(p.date, period.start, period.end)) continue;
            out.push({
              date: p.date,
              amount: p.amount,
              method: "Credit",
              applied: true,
              row: paymentRow(p, p.date, "Credit", p.note || "—", p.amount, `${p.date}*`),
            });
          }
        }
        for (const o of incomes) {
          if (!inRange(o.date, period.start, period.end)) continue;
          const date = (o.date ?? "").slice(0, 10);
          const amount = received("otherIncomes", o.sourceId, n(o.amount));
          const method = o.paymentType || "Other";
          out.push({
            date,
            amount,
            method,
            row: incomeRow(o, date, method, incomeNote(o), amount),
          });
        }
        // Credit (#969): a prepayment, or an overpayment credit with no overpaid invoice behind it,
        // is money received on account: the ledger's Cash line of that credit. (An invoice paid
        // beyond its total is already in that payment.)
        if (shows("credit")) {
          const creditLines = loadEnrichedJournalDetails(
            db,
            getInvoiceData().invoices,
            getPayments(),
            getInvoiceData().lines,
            baseCurrency,
            {
              ...ledgerScope,
              currency: cur,
              keepKey: "payments-collected-credit",
              keep: (d) =>
                (d.detailType === "prepayment" || d.detailType === "overpayment") &&
                d.debitAmount > 0 &&
                isCashLine(d),
            },
          );
          for (const d of creditLines) {
            if (d.currencyCode !== cur || !(d.debitAmount > 0) || !isCashLine(d)) continue;
            if (d.detailType !== "prepayment" && d.detailType !== "overpayment") continue;
            if (!inRange(d.userEnteredDate, period.start, period.end)) continue;
            if (allowClient && !allowClient(d.clientSourceId)) continue;
            if (!clientOk(d.clientSourceId)) continue;
            const amount = addMoney(d.debitAmount, -d.creditAmount);
            out.push({
              date: d.userEnteredDate,
              amount,
              // No method is recorded on a credit: "Unspecified" in the Payment Method filter.
              method: UNSPECIFIED_METHOD,
              row: {
                label: d.userEnteredDate,
                cells: [
                  clientName(d.clientSourceId),
                  "Credit",
                  "—",
                  "—",
                  d.description || (d.detailType === "prepayment" ? "Prepayment" : "Overpayment"),
                  amount,
                ],
                kind: "line",
                cellHrefs: [clientHref(d.clientSourceId)],
                ...(allCurrencies ? { currency: cur } : {}),
              },
            });
          }
        }
        // Each refund on its own day, as money going out.
        for (const r of refunds.lines) {
          if (!inRange(r.date, period.start, period.end)) continue;
          const amount = -r.amount;
          if (r.table === "payments") {
            const p = payById.get(r.sourceId);
            if (!p || !shows(payKind(p))) continue;
            const note = `Refund of the ${p.date ? humanDate(p.date, locale) : ""} payment`;
            out.push({
              date: r.date,
              amount,
              method: p.type || "Payment",
              refund: true,
              row: paymentRow(p, r.date, "Refund", note, amount),
            });
            continue;
          }
          const o = incomeById.get(r.sourceId);
          if (!o) continue;
          const note =
            `Refund of ${o.categoryName || "other income"} received ${o.date ? humanDate(o.date, locale) : ""}`.trim();
          out.push({
            date: r.date,
            amount,
            method: o.paymentType || "Other",
            refund: true,
            row: incomeRow(o, r.date, "Refund", note, amount),
          });
        }
        return out.sort((a, b) => b.date.localeCompare(a.date));
      };

      const currencies = allCurrencies ? (base.availableCurrencies ?? [currency]) : [currency];
      const methodSet = new Map<string, string>();
      const rows: ReportRow[] = [];
      const totals: Array<{ cur: string; total: number }> = [];
      let paymentCount = 0;
      let appliedCount = 0;
      const refundTotals: Array<{ cur: string; total: number }> = [];
      for (const cur of currencies) {
        const all = linesIn(cur);
        for (const l of all) if (l.method) methodSet.set(l.method.toLowerCase(), l.method);
        const lines = all.filter((l) => methodOk(l.method));
        if (allCurrencies && lines.length === 0) continue;
        const counted = lines.filter((l) => !l.applied);
        const total = sumMoney(counted.map((l) => l.amount));
        const refundLines = counted.filter((l) => l.refund);
        paymentCount += counted.filter((l) => !l.refund).length;
        appliedCount += lines.filter((l) => l.applied).length;
        if (refundLines.length > 0)
          refundTotals.push({ cur, total: sumMoney(refundLines.map((l) => -l.amount)) });
        totals.push({ cur, total });
        if (allCurrencies)
          rows.push({ label: cur, cells: ["", "", "", "", "", ""], kind: "section", pinned: true });
        rows.push(...lines.map((l) => l.row));
        rows.push({
          label: `Total Collected (${cur})`,
          cells: ["", "", "", "", "", total],
          kind: "total",
          currencySuffix: true,
          pinned: true,
          ...(allCurrencies ? { currency: cur } : {}),
        });
      }
      if (allCurrencies && rows.length === 0) {
        rows.push({
          label: "No payments in this period",
          cells: ["", "", "", "", "", ""],
          kind: "line",
          pinned: true,
        });
      }
      const money = (label: string, t: { cur: string; total: number }) => ({
        label: allCurrencies ? `${label} (${t.cur})` : label,
        value: t.total,
        isMoney: true,
        ...(allCurrencies ? { currency: t.cur } : {}),
      });
      const forLabel =
        paymentFor === "invoice"
          ? "Invoice Payments Received"
          : paymentFor === "other-income"
            ? "Other Income Received"
            : paymentFor === "credit"
              ? "Credit Received"
              : paymentFor === "checkout-links"
                ? "Checkout Link Payments Received"
                : "Payments Received";

      return {
        ...base,
        title: "Payments Collected",
        subtitle: `${forLabel} (${allCurrencies ? "All Currencies" : currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "client", label: "Client" },
          { key: "paymentFor", label: "Payment For" },
          { key: "invoice", label: "Invoice #" },
          { key: "method", label: "Method" },
          { key: "notes", label: "Description" },
          { key: "amount", label: "Amount", num: true },
        ],
        rows,
        summaryCards: [
          ...(totals.length ? totals : [{ cur: currency, total: 0 }]).map((t) =>
            money("Total Collected", t),
          ),
          // Payments received, not the refund lines or credit applications.
          { label: "Payment Count", value: paymentCount },
          ...refundTotals.map((t) => money("Refunded", t)),
        ],
        paymentMethods: Array.from(methodSet.values())
          .sort((a, b) => a.localeCompare(b))
          .map((m) => ({ value: m, label: m })),
        ...(appliedCount > 0
          ? {
              footnotes: [
                "*A credit applied to an invoice (Method: Credit). It paid the invoice, but no money came in, so it isn't in the total.",
              ],
            }
          : {}),
      };
    }

    case "accounts-aging": {
      // Balance as of the report date: the invoice's total less only the payments made by then
      // (#212, reported by ApicVir). What was paid beyond the total by then is client credit, not a
      // negative receivable, and a later payment (or overpayment) can't change an earlier date, so
      // a past aging report matches Accounts Receivable on the balance sheet. Any difference
      // between today's stored balance and its payments (an imported balance) carries through.
      const paidMinor = new Map<string, { all: number; byEnd: number }>();
      /** Invoices with a payment or refund dated after the report date (#992 review). */
      const changedLater = new Set<string>();
      for (const p of getPayments()) {
        if (p.visibilityState === 1 || !p.invoiceSourceId) continue;
        const m = paidMinor.get(p.invoiceSourceId) ?? { all: 0, byEnd: 0 };
        m.all += toMinor(p.amount);
        // What was received by then: a later refund doesn't change a past date (#712).
        if (!p.date || p.date.slice(0, 10) <= period.end) m.byEnd += toMinor(receivedAmount(p));
        else changedLater.add(p.invoiceSourceId);
        paidMinor.set(p.invoiceSourceId, m);
      }
      for (const r of getPaymentRefundReceipts()) {
        if (r.invoiceSourceId && r.date > period.end) changedLater.add(r.invoiceSourceId);
        if (!r.invoiceSourceId || r.date > period.end) continue;
        const m = paidMinor.get(r.invoiceSourceId);
        if (m) m.byEnd += toMinor(r.amount);
      }
      const outstandingAsOf = (i: EnrichedInvoice): number => {
        const totalMinor = toMinor(i.amount);
        const paid = paidMinor.get(i.sourceId) ?? { all: 0, byEnd: 0 };
        const adjustMinor = toMinor(i.outstanding) - Math.max(0, totalMinor - paid.all);
        return fromMinor(
          Math.max(0, Math.min(totalMinor, Math.max(0, totalMinor - paid.byEnd) + adjustMinor)),
        );
      };
      const invs = getInvoiceData()
        .invoices.filter(
          (i) =>
            // The dashboard's rule (src/shared/receivables.ts): issued, not deleted; archived counts.
            isReceivableInvoice(i) &&
            i.currencyCode === currency &&
            Boolean(i.createDate) &&
            (i.createDate ?? "").slice(0, 10) <= period.end,
        )
        .map((i) => ({ ...i, outstanding: outstandingAsOf(i) }))
        .filter((i) => i.outstanding > 0);

      const mode = agingModeOf(params.groupBy);
      const bucketCols = AGING_BUCKETS[mode];
      // Grouped by client (not by name: two clients can share one).
      const buckets = new Map<
        string,
        { label: string; clientId: string | null; b: number[]; changedLater: boolean }
      >();
      for (const i of invs) {
        const key = i.clientSourceId ?? `name:${i.clientFallbackName ?? ""}`;
        // Plain calendar-date difference as of the report date: past the due date, or since issue.
        const days =
          mode === "outstanding"
            ? calendarDaysBetween((i.createDate ?? period.end).slice(0, 10), period.end)
            : daysOverdue(i, period.end);
        const entry = buckets.get(key) ?? {
          label: clientName(i.clientSourceId, i.clientFallbackName),
          clientId: i.clientSourceId ?? null,
          b: bucketCols.map(() => 0),
          changedLater: false,
        };
        if (changedLater.has(i.sourceId)) entry.changedLater = true;
        const idx = agingBucketIndex(mode, days);
        entry.b[idx] = addMoney(entry.b[idx], i.outstanding);
        buckets.set(key, entry);
      }

      // The invoices behind a row or a cell (#967). The invoice list shows today's balances, so
      // the links are only there when the report is as of today.
      const linked = period.end === businessToday(business);
      // Issued by the report date, as the report counts them (not an invoice dated later).
      const invoicesHref = (clientId: string, extra: Record<string, string> = {}) =>
        `/invoices?${new URLSearchParams({ client: clientId, bucket: "outstanding", currency, to: period.end, ...extra })}`;
      const bucketHref = (clientId: string, idx: number): string | null => {
        if (mode === "overdue") {
          // Not yet due has no list filter of its own; the ranges are the invoice list's aging.
          const range = ["", "1-30", "31-60", "61-90", "91+"][idx];
          return range
            ? `/invoices?${new URLSearchParams({ client: clientId, aging: range, currency, to: period.end })}`
            : null;
        }
        // Issued in the range of days before the report date.
        const [newest, oldest] = [
          [0, 30],
          [31, 60],
          [61, 90],
          [91, null],
        ][idx] as [number, number | null];
        return invoicesHref(clientId, {
          ...(oldest === null ? {} : { from: daysBefore(period.end, oldest) }),
          to: daysBefore(period.end, newest),
        });
      };

      let laterPayments = false;
      const rows: ReportRow[] = Array.from(buckets.values())
        .map(({ label, clientId, b, changedLater: later }) => {
          const rowTot = sumMoney(b);
          const row: ReportRow = { label, cells: [...b, rowTot], kind: "line" as const };
          // A payment dated after today isn't taken off here yet, but the invoice list's balance
          // already has it: the two would disagree, so that client's amounts don't link.
          if (later) laterPayments = true;
          if (linked && clientId && !later) {
            row.clickable = true;
            row.href = invoicesHref(clientId);
            row.cellHrefs = [...b.map((_, idx) => bucketHref(clientId, idx)), row.href];
          }
          return row;
        })
        .sort((a, b) => n(b.cells[bucketCols.length]) - n(a.cells[bucketCols.length]));

      const totals = rows.reduce(
        (acc, r) => acc.map((x, i) => addMoney(x, n(r.cells[i]))),
        [...bucketCols.map(() => 0), 0],
      );

      rows.push({
        label: `Total Accounts Receivable (${currency})`,
        cells: totals,
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Accounts Aging",
        subtitle:
          mode === "outstanding"
            ? `Unpaid Invoices by Days Outstanding as of ${humanDate(period.end, locale)} (${currency})`
            : `Unpaid Invoices Aging as of ${humanDate(period.end, locale)} (${currency})`,
        columns: [
          { key: "client", label: "Client" },
          ...bucketCols.map((c) => ({ ...c, num: true })),
          { key: "tot", label: "Total", num: true },
        ],
        rows,
        footnotes: [
          mode === "outstanding"
            ? "Grouped by Outstanding: days since each invoice's issue date."
            : "Grouped by Overdue: days past each invoice's due date. Current is not due yet.",
          ...(linked || rows.length <= 1
            ? []
            : [
                "The amounts open the invoices behind them only when the report is as of today, because the invoice list shows today's balances.",
              ]),
          ...(laterPayments
            ? [
                "Payments and refunds dated after the report date aren't taken off yet. A client with one has no links, because the invoice list already counts it.",
              ]
            : []),
        ],
        summaryCards: agingSummaryCards(mode, totals),
      };
    }

    case "accounts-payable-aging": {
      const allVendors = db.select().from(billVendors).all();
      const vendorName = (id: string | null) =>
        allVendors.find((v) => v.sourceId === id)?.name || "Vendor";

      // As of the report date (#158): bills and payments dated after it don't count, the same way
      // Accounts Receivable Aging handles later payments, so this agrees with the trial balance.
      const mode = agingModeOf(params.groupBy);
      const bucketCols = AGING_BUCKETS[mode];
      const changedLater = billsWithLaterPayments(db, currency, baseCurrency, period.end);
      // By vendor, not by name: two vendors can share one (#992 review).
      const buckets = new Map<
        string,
        { label: string; vendorId: string | null; b: number[]; changedLater: boolean }
      >();
      for (const { bill: b, outstandingMinor } of billsOutstandingAsOf(
        db,
        currency,
        baseCurrency,
        period.end,
      )) {
        const key = b.vendorSourceId ?? `name:${vendorName(b.vendorSourceId)}`;
        // Plain calendar-date difference as of the report date: past the due date, or since issue.
        const from =
          mode === "outstanding"
            ? b.issueDate || period.end
            : b.dueDate || b.issueDate || period.end;
        const days = calendarDaysBetween(from.slice(0, 10), period.end);
        const entry = buckets.get(key) ?? {
          label: vendorName(b.vendorSourceId),
          vendorId: b.vendorSourceId ?? null,
          b: bucketCols.map(() => 0),
          changedLater: false,
        };
        if (changedLater.has(b.sourceId)) entry.changedLater = true;
        const idx = agingBucketIndex(mode, days);
        entry.b[idx] = addMoney(entry.b[idx], fromMinor(outstandingMinor));
        buckets.set(key, entry);
      }

      // The bills behind a row or a cell (#991). The Bills list shows today's balances, so the
      // links are only there when the report is as of today.
      const linked = period.end === businessToday(business);
      // Issued by the report date, as the report counts them (not a bill dated later).
      const billsHref = (vendorId: string, extra: Record<string, string> = {}) =>
        `/bills?${new URLSearchParams({ vendor: vendorId, status: "unpaid", currency, to: period.end, ...extra })}`;
      const bucketHref = (vendorId: string, idx: number): string | null => {
        if (mode === "overdue") {
          // Not yet due has no list filter of its own; the ranges are the Bills list's aging.
          const range = ["", "1-30", "31-60", "61-90", "91+"][idx];
          return range
            ? `/bills?${new URLSearchParams({ vendor: vendorId, aging: range, currency, to: period.end })}`
            : null;
        }
        // Issued in the range of days before the report date.
        const [newest, oldest] = [
          [0, 30],
          [31, 60],
          [61, 90],
          [91, null],
        ][idx] as [number, number | null];
        return billsHref(vendorId, {
          ...(oldest === null ? {} : { from: daysBefore(period.end, oldest) }),
          to: daysBefore(period.end, newest),
        });
      };

      let laterPayments = false;
      const hasVendorRows = buckets.size > 0;
      // Largest balance first, as on Accounts Aging; headers sort it by vendor (#967).
      const rows: ReportRow[] = Array.from(buckets.entries())
        .sort(
          ([ka, a], [kb, b]) =>
            sumMoney(b.b) - sumMoney(a.b) || a.label.localeCompare(b.label) || ka.localeCompare(kb),
        )
        .map(([, { label, vendorId, b, changedLater: later }]): ReportRow => {
          const row: ReportRow = {
            label,
            cells: [...b, sumMoney(b)],
            kind: "line",
          };
          // A payment dated after today isn't taken off here yet, but the bills list's balance
          // already has it: the two would disagree, so that vendor's amounts don't link.
          if (later) laterPayments = true;
          if (linked && vendorId && !later) {
            row.clickable = true;
            row.href = billsHref(vendorId);
            row.cellHrefs = [...b.map((_, idx) => bucketHref(vendorId, idx)), row.href];
          }
          return row;
        });
      const totals = rows.reduce(
        (acc, r) => acc.map((x, i) => addMoney(x, n(r.cells[i]))),
        [...bucketCols.map(() => 0), 0],
      );
      if (rows.length === 0) {
        rows.push({
          label: "No outstanding vendor bills for this currency",
          cells: totals.map(() => 0),
          kind: "line",
          pinned: true,
        });
      }
      rows.push({
        label: `Total Accounts Payable (${currency})`,
        cells: totals,
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Accounts Payable Aging",
        subtitle:
          mode === "outstanding"
            ? `Unpaid Bills by Days Outstanding as of ${humanDate(period.end, locale)} (${currency})`
            : `Unpaid Bills by Vendor as of ${humanDate(period.end, locale)} (${currency})`,
        columns: [
          { key: "vendor", label: "Vendor" },
          ...bucketCols.map((c) => ({ ...c, num: true })),
          { key: "tot", label: "Total", num: true },
        ],
        rows,
        footnotes: [
          mode === "outstanding"
            ? "Grouped by Outstanding: days since each bill's issue date."
            : "Grouped by Overdue: days past each bill's due date. Current is not due yet.",
          ...(linked || !hasVendorRows
            ? []
            : [
                "The amounts open the bills behind them only when the report is as of today, because the bills list shows today's balances.",
              ]),
          ...(laterPayments
            ? [
                "Payments dated after the report date aren't taken off yet. A vendor with one has no links, because the bills list already counts it.",
              ]
            : []),
        ],
        // The same cards as Accounts Aging (receivables).
        summaryCards: agingSummaryCards(mode, totals),
      };
    }

    case "item-sales": {
      // FreshBooks' filters (#966, #1002): Clients, Items (multi-select) and Invoice Status (Paid or Auto-Paid).
      const statuses = invoiceStatusFiltersOf(params.invoiceStatus);
      const today = businessToday(business);
      const validInvs = new Map(
        getInvoiceData()
          .invoices.filter(
            (i) =>
              // Issued, not deleted (archived counts), as on Invoice Details.
              isReceivableInvoice(i) &&
              i.currencyCode === currency &&
              inRange(i.createDate, period.start, period.end) &&
              inChosenClients(i.clientSourceId) &&
              (statuses.length === 0 || statuses.some((s) => invoiceStatusMatches(i, s, today))),
          )
          .map((i) => [i.sourceId, i]),
      );
      const itemKey = (l: EnrichedInvoiceLine) =>
        (l.name || l.description || "General Item").trim();
      const periodLines = getInvoiceData().lines.filter((l) => validInvs.has(l.invoiceSourceId));
      // The Items filter's choices: every item sold in the period, whichever is chosen.
      const itemNames = Array.from(new Set(periodLines.map(itemKey))).sort((a, b) =>
        a.localeCompare(b),
      );
      const periodItemIds = new Set(
        periodLines.map((l) => l.itemSourceId).filter((id): id is string => Boolean(id)),
      );
      // Multi-select `items` (comma-separated, `%`/`comma` encoded) plus single-item `?item=` alias.
      const selectedItems = splitEncodedValues(params.items);
      const singleItem = params.item?.trim();
      if (singleItem && !selectedItems.includes(singleItem)) selectedItems.push(singleItem);
      const selectedSet = new Set(selectedItems);
      for (const name of [...selectedItems].reverse()) {
        if (!periodItemIds.has(name) && !itemNames.includes(name)) itemNames.unshift(name);
      }

      type ItemTotals = {
        qty: number;
        unitTotal: number;
        count: number;
        tax: number;
        discount: number;
        amount: number;
        lines: EnrichedInvoiceLine[];
      };
      const byItem = new Map<string, ItemTotals>();
      for (const l of periodLines) {
        const key = itemKey(l);
        if (
          selectedSet.size > 0 &&
          !selectedSet.has(key) &&
          !(l.itemSourceId && selectedSet.has(l.itemSourceId))
        ) {
          continue;
        }
        const cur = byItem.get(key) ?? {
          qty: 0,
          unitTotal: 0,
          count: 0,
          tax: 0,
          discount: 0,
          amount: 0,
          lines: [],
        };
        cur.qty = round2(cur.qty + l.quantity);
        cur.unitTotal = addMoney(cur.unitTotal, l.unitCostAmount);
        cur.count += 1;
        cur.tax = addMoney(cur.tax, l.taxAmount1, l.taxAmount2);
        // Its share of the invoice discount, shown on its own (Total Revenue is after it).
        cur.discount = addMoney(cur.discount, l.amount, -l.discountedAmount);
        cur.amount = addMoney(cur.amount, l.discountedAmount);
        cur.lines.push(l);
        byItem.set(key, cur);
      }

      const sorted = Array.from(byItem.entries()).sort((a, b) => b[1].amount - a[1].amount);
      const details = params.view === "details";
      const rows: ReportRow[] = [];
      for (const [label, v] of sorted.slice(0, ITEM_SALES_ROW_LIMIT)) {
        const avgPrice =
          v.qty > 0
            ? roundAmount(addMoney(v.amount, v.discount) / v.qty)
            : roundAmount(v.unitTotal / v.count);
        if (!details) {
          rows.push({ label, cells: [v.qty, avgPrice, v.discount, v.tax, v.amount], kind: "line" });
          continue;
        }
        // Detail: the item, then each invoice line it was sold on.
        rows.push({ label, cells: ["", "", "", "", "", "", ""], kind: "section" });
        for (const l of v.lines) {
          const inv = validInvs.get(l.invoiceSourceId)!;
          rows.push({
            label: `#${inv.invoiceNumber ?? inv.sourceId}`,
            cells: [
              clientName(inv.clientSourceId, inv.clientFallbackName),
              (inv.createDate ?? "").slice(0, 10),
              l.quantity,
              l.unitCostAmount,
              addMoney(l.amount, -l.discountedAmount),
              addMoney(l.taxAmount1, l.taxAmount2),
              l.discountedAmount,
            ],
            kind: "line",
            indent: true,
            indentLevel: 1,
            clickable: true,
            href: `/invoices/${inv.sourceId}`,
          });
        }
        rows.push({
          label: `Total ${label}`,
          cells: ["", "", v.qty, "", v.discount, v.tax, v.amount],
          kind: "subtotal",
        });
      }

      const totQty = sumMoney(sorted.map(([, v]) => v.qty));
      const totTax = sumMoney(sorted.map(([, v]) => v.tax));
      const totDiscount = sumMoney(sorted.map(([, v]) => v.discount));
      const totAmt = sumMoney(sorted.map(([, v]) => v.amount));

      if (sorted.length > ITEM_SALES_ROW_LIMIT) {
        rows.push({
          label: `Showing the top ${ITEM_SALES_ROW_LIMIT} of ${sorted.length} items`,
          cells: details ? ["", "", "", "", "", "", ""] : ["", "", "", "", ""],
          kind: "line",
          pinned: true,
        });
      }
      rows.push({
        label: `Total Item Sales (${currency})`,
        cells: details
          ? ["", "", totQty, "", totDiscount, totTax, totAmt]
          : [totQty, "", totDiscount, totTax, totAmt],
        kind: "total",
        currencySuffix: true,
      });

      const itemOptions = itemNames.map((name) => ({ value: name, label: name }));
      return {
        ...base,
        title: "Item Sales",
        subtitle: `Sales Breakdown by Line Item (${currency})`,
        columns: details
          ? [
              { key: "item", label: "Item / Invoice" },
              { key: "client", label: "Client Name" },
              { key: "date", label: "Invoice Date" },
              // A count, not money: no currency format (#1001 review).
              { key: "qty", label: "Qty" },
              { key: "unit", label: "Unit Cost", num: true },
              { key: "discount", label: "Discount", num: true },
              { key: "tax", label: "Taxes", num: true },
              { key: "amount", label: "Total Revenue", num: true },
            ]
          : [
              { key: "item", label: "Item / Line Name" },
              { key: "qty", label: "Qty Sold" },
              { key: "avg", label: "Avg Price", num: true },
              { key: "discount", label: "Discount", num: true },
              { key: "tax", label: "Taxes", num: true },
              { key: "amount", label: "Total Revenue", num: true },
            ],
        rows,
        summaryCards: [
          { label: "Total Revenue", value: totAmt, isMoney: true },
          { label: "Total Units Sold", value: totQty },
          { label: "Distinct Items", value: byItem.size },
        ],
        filterOptions: { item: itemOptions, items: itemOptions },
      };
    }

    case "cash-flow": {
      // Built from the ledger's cash and bank accounts, so it includes manual journal
      // entries to cash and its closing balance matches Cash on the balance sheet.
      // Cash accounts only, summed per month (the report totals money in and out by month). Money
      // moved between two of them (Cash to Checking) is neither in nor out.
      const cashLines = getLedger({
        key: "cash",
        keep: (d) => isCashLine(d) && d.detailType !== CASH_MOVE,
        fold: "month",
        byAccountOnly: true,
        breaks: [period.start],
      }).filter((d) => d.currencyCode === currency && Boolean(d.userEnteredDate) && isCashLine(d));
      let openingMinor = 0;
      let inMinor = 0;
      let outMinor = 0;
      const months = new Map<string, { inMinor: number; outMinor: number }>();
      const monthBuckets = getMonthBuckets(period.start, period.end);
      if (monthBuckets) {
        for (const b of monthBuckets) months.set(b.key, { inMinor: 0, outMinor: 0 });
      }
      for (const d of cashLines) {
        const net = toMinor(d.debitAmount) - toMinor(d.creditAmount);
        if (d.userEnteredDate < period.start) {
          openingMinor += net;
          continue;
        }
        if (d.userEnteredDate > period.end) continue;
        const day = d.userEnteredDate.slice(0, 10);
        const k =
          monthBuckets?.find((bk) => day >= bk.start && day <= bk.end)?.key ?? day.slice(0, 7);
        const m = months.get(k) ?? { inMinor: 0, outMinor: 0 };
        // Money in and money out are shown separately, even within one entry.
        m.inMinor += toMinor(d.debitAmount);
        m.outMinor += toMinor(d.creditAmount);
        inMinor += toMinor(d.debitAmount);
        outMinor += toMinor(d.creditAmount);
        months.set(k, m);
      }

      const opening = fromMinor(openingMinor);
      let runningMinor = openingMinor;
      const rows: ReportRow[] = [
        { label: "Opening Cash Balance", cells: ["", "", "", opening], kind: "subtotal" },
        ...Array.from(months.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([m, v]): ReportRow => {
            const netMinor = v.inMinor - v.outMinor;
            runningMinor += netMinor;
            return {
              label: m,
              cells: [
                fromMinor(v.inMinor),
                fromMinor(v.outMinor),
                fromMinor(netMinor),
                fromMinor(runningMinor),
              ],
              kind: "line",
            };
          }),
      ];

      const tin = fromMinor(inMinor);
      const tout = fromMinor(outMinor);
      const tnet = fromMinor(inMinor - outMinor);
      const closing = fromMinor(openingMinor + inMinor - outMinor);

      rows.push({
        label: `Total Net Cash Flow (${currency})`,
        cells: [tin, tout, tnet, closing],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Cash Flow",
        subtitle: `Cash Inflows & Outflows (${currency})`,
        columns: [
          { key: "month", label: "Month" },
          { key: "in", label: "Cash In", num: true },
          { key: "out", label: "Cash Out", num: true },
          { key: "net", label: "Net Cash Flow", num: true },
          { key: "ending", label: "Cash Balance", num: true },
        ],
        rows,
        footnotes: [
          "Cash in and out of your cash and bank accounts: payments received (not credits applied), other income, expenses, bill payments, sales tax payments and manual journal entries. Transfers between them aren't counted, and a purchase on a credit card with its own account counts when the card is paid. The cash balance includes everything before the start date.",
        ],
        summaryCards: [
          { label: "Opening Cash", value: opening, isMoney: true },
          { label: "Total Cash In", value: tin, isMoney: true },
          { label: "Total Cash Out", value: tout, isMoney: true },
          { label: "Net Cash Flow", value: tnet, isMoney: true },
          { label: "Closing Cash", value: closing, isMoney: true },
        ],
      };
    }

    case "credit-balance": {
      // Per client, from the Client Credits lines of the ledger (QA round 2): the credit at the
      // start of the range, credit issued in it (credit notes, prepayments and overpayments), applied to
      // invoices and refunded in it, and what is available at its end. Available Credit is the
      // client's Client Credits balance on the end date, so the total matches the balance sheet.
      type ClientCredit = {
        clientSourceId: string | null;
        name: string;
        opening: number;
        issued: number;
        overpayments: number;
        applied: number;
        refunded: number;
        available: number;
      };
      const byClient = new Map<string, ClientCredit>();
      const start = period.start;
      const end = period.end;
      // Liability lines only, summed (the report totals by client and kind before and in the period).
      for (const d of getLedger({
        key: "liability",
        keep: (l) => l.accountType === "liability",
        fold: "period",
        breaks: [period.start],
      })) {
        if (d.currencyCode !== currency || d.accountType !== "liability") continue;
        // Client Access: a client the member can't see is neither listed nor in the total.
        if (allowClient && !allowClient(d.clientSourceId ?? null)) continue;
        const credit = toMinor(d.creditAmount);
        const debit = toMinor(d.debitAmount);
        // Which lines are Client Credits: what a credit note or an overpayment credits, what
        // a payment from a credit or a refund debits.
        const kind =
          (d.detailType === "credit-note" ||
            d.detailType === "overpayment" ||
            d.detailType === "prepayment") &&
          credit > 0
            ? d.detailType
            : d.detailType === "payment" && debit > 0
              ? "applied"
              : d.detailType === "credit-refund" && debit > 0
                ? "refunded"
                : null;
        if (!kind) continue;
        const date = d.userEnteredDate;
        if (!date || date > end) continue;
        const key = d.clientSourceId ?? "";
        const row = byClient.get(key) ?? {
          clientSourceId: d.clientSourceId ?? null,
          name: clientName(d.clientSourceId),
          opening: 0,
          issued: 0,
          overpayments: 0,
          applied: 0,
          refunded: 0,
          available: 0,
        };
        const net = credit - debit;
        row.available += net;
        if (date < start) row.opening += net;
        else if (kind === "applied") row.applied += debit;
        else if (kind === "refunded") row.refunded += debit;
        else {
          row.issued += credit;
          if (kind === "overpayment") row.overpayments += credit;
        }
        byClient.set(key, row);
      }

      const rows: ReportRow[] = [];
      const totals = [0, 0, 0, 0, 0, 0];
      const sorted = Array.from(byClient.values())
        .filter((c) =>
          [c.opening, c.issued, c.applied, c.refunded, c.available].some((v) => v !== 0),
        )
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const c of sorted) {
        const cells = [c.opening, c.issued, c.overpayments, c.applied, c.refunded, c.available];
        cells.forEach((v, i) => (totals[i] += v));
        rows.push({
          label: c.name,
          cells: cells.map((v) => fromMinor(v)),
          kind: "line",
          // The client's name opens the client (#969).
          ...(c.clientSourceId ? { labelHref: `/clients/${c.clientSourceId}` } : {}),
        });
      }

      // Only the ledger counts: a client's cached credit balance (`creditBalanceJson`) is today's
      // figure, so it can't be used for an earlier date (QA round 3). Imported credits are credit
      // notes in the ledger like any other.

      if (rows.length === 0) {
        rows.push({
          label: "No client credit in this currency",
          cells: [0, 0, 0, 0, 0, 0],
          kind: "line",
          pinned: true,
        });
      }

      rows.push({
        label: `Total Credit Balance (${currency})`,
        cells: totals.map((v) => fromMinor(v)),
        kind: "total",
        currencySuffix: true,
        pinned: true,
      });

      return {
        ...base,
        title: "Credit Balance",
        subtitle: `Client Credits (${currency})`,
        columns: [
          { key: "client", label: "Client" },
          { key: "opening", label: "Opening Credit", num: true },
          { key: "issued", label: "Credit Issued", num: true },
          { key: "overpayments", label: "From Overpayments", num: true },
          { key: "applied", label: "Applied", num: true },
          { key: "refunded", label: "Refunded", num: true },
          { key: "remaining", label: "Available Credit", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Credit Issued", value: fromMinor(totals[1]), isMoney: true },
          { label: "Applied", value: fromMinor(totals[3]), isMoney: true },
          { label: "Refunded", value: fromMinor(totals[4]), isMoney: true },
          { label: "Available Credit", value: fromMinor(totals[5]), isMoney: true },
        ],
        footnotes: [
          "Opening Credit is the client's credit at the start of the range. Credit Issued (credit notes, prepayments, and overpayments: payments above an invoice's total), Applied and Refunded are what happened in the range. Available Credit is what the client could still apply to an invoice or be refunded on the end date; it matches Client Credits on the balance sheet on that date.",
        ],
      };
    }

    case "online-payments": {
      const allOrders = visible(db.select().from(onlinePaymentOrders).all()).filter(
        (o) => (o.currencyCode || baseCurrency).toUpperCase() === currency,
      );
      const list = allOrders.filter((o) => inRange(o.transactionDate, period.start, period.end));
      // Refunds of a Stripe payment (src/server/payments/refunds.ts); the order keeps the gross.
      const refundedOf = (o: (typeof allOrders)[number]) =>
        n(isRecord(o.rawJson) ? (o.rawJson.refunded_amount as string | undefined) : 0);
      // Net after refunds (#378): the gateway's stored net (gross less its fee) is what was paid
      // out before any refund, so a refund comes off it the same as off a computed net.
      const netOf = (o: (typeof allOrders)[number]) =>
        o.netAmount
          ? addMoney(n(o.netAmount), -refundedOf(o))
          : addMoney(n(o.amount), -n(o.feeAmount), -refundedOf(o));
      const invById = new Map(getInvoiceData().invoices.map((i) => [i.sourceId, i]));

      const rows: ReportRow[] = list
        .sort((a, b) => (b.transactionDate ?? "").localeCompare(a.transactionDate ?? ""))
        .map((o) => {
          const inv = o.invoiceSourceId ? invById.get(o.invoiceSourceId) : undefined;
          const gross = n(o.amount);
          const refunded = refundedOf(o);
          const fee = n(o.feeAmount);
          const net = netOf(o);
          return {
            label: (o.transactionDate ?? "").slice(0, 10),
            cells: [
              clientName(o.clientSourceId ?? inv?.clientSourceId),
              inv?.invoiceNumber ? `#${inv.invoiceNumber}` : (o.invoiceSourceId ?? "—"),
              o.gateway || "—",
              o.chargeId ?? "—",
              (o.status || "—").toUpperCase(),
              gross,
              refunded,
              fee,
              net,
            ],
            kind: "line",
          };
        });

      const totGross = sumMoney(list.map((o) => n(o.amount)));
      const totRefunded = sumMoney(list.map(refundedOf));
      const totFee = sumMoney(list.map((o) => n(o.feeAmount)));
      const totNet = sumMoney(list.map(netOf));
      if (list.length === 0) {
        rows.push({
          label: "No online payments in this period",
          cells: ["", "", "", "", "", "", "", "", ""],
          kind: "line",
        });
      }

      rows.push({
        label: `Total Online Payments (${currency})`,
        cells: ["", "", "", "", "", totGross, totRefunded, totFee, totNet],
        kind: "total",
        currencySuffix: true,
      });

      return {
        ...base,
        title: "Online Payments",
        subtitle: `Gateway Payouts & Transactions (${currency})`,
        ...(list.some((o) => stripeConvertedFeeNote(o.rawJson, currency))
          ? {
              footnotes: [
                "Some Stripe fees are approximate: Stripe charged them in the account's settlement currency, and they are converted at Stripe's exchange rate for the payment. Stripe's own figures are shown on each payment in Payments → Online Payments.",
              ],
            }
          : {}),
        columns: [
          { key: "date", label: "Date" },
          { key: "client", label: "Client" },
          { key: "invoice", label: "Invoice #" },
          { key: "gateway", label: "Gateway" },
          { key: "charge", label: "Charge ID" },
          { key: "status", label: "Status" },
          { key: "gross", label: "Gross", num: true },
          { key: "refunded", label: "Refunded", num: true },
          { key: "fee", label: "Fee", num: true },
          { key: "net", label: "Net", num: true },
        ],
        rows,
      };
    }

    case "mileage": {
      // FreshBooks' Mileage Tracking Report: every business trip in the period with its distance and
      // the amount it's worth at its rate (deductible or reimbursable), in the report currency.
      // Client Access and, for members who see only their own expenses, only their own trips.
      const trips = ownedBy(visible(db.select().from(mileageTrips).all()))
        .filter(
          (t) =>
            inRange(t.date, period.start, period.end) &&
            (t.currencyCode || baseCurrency).toUpperCase() === currency,
        )
        .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
      const people = new Map(
        db
          .select()
          .from(users)
          .all()
          .map((u) => [
            u.sourceId,
            [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email || "—",
          ]),
      );
      const distanceByUnit = new Map<string, number>();
      let totalMinor = 0;
      const rows: ReportRow[] = trips.map((t) => {
        const distance = Number(t.distance) || 0;
        distanceByUnit.set(
          t.unit,
          Math.round(((distanceByUnit.get(t.unit) ?? 0) + distance) * 100) / 100,
        );
        totalMinor += toMinor(n(t.amount));
        const route = [t.startLocation, t.endLocation].filter(Boolean).join(" → ");
        return {
          label: t.date,
          cells: [
            (t.staffSourceId && people.get(t.staffSourceId)) || "—",
            [t.purpose, route ? `(${route})` : ""].filter(Boolean).join(" ").slice(0, 90) || "—",
            t.clientSourceId ? clientName(t.clientSourceId) : "—",
            t.vehicle || "—",
            `${distance} ${t.unit}`,
            t.rateBreakdown || `${t.rate}/${t.unit}`,
            roundAmount(n(t.amount)),
          ],
          kind: "line",
        };
      });
      if (trips.length === 0) {
        rows.push({
          label: "No trips in this currency in the selected period",
          cells: ["", "", "", "", "", "", 0],
          kind: "line",
        });
      }
      const distanceLabel =
        [...distanceByUnit].map(([unit, d]) => `${d} ${unit}`).join(" + ") || "0";
      rows.push({
        label: `Total (${currency})`,
        cells: [
          "",
          `${trips.length} trip${trips.length === 1 ? "" : "s"}`,
          "",
          "",
          distanceLabel,
          "",
          fromMinor(totalMinor),
        ],
        kind: "total",
        currencySuffix: true,
      });
      return {
        ...base,
        title: "Mileage Report",
        subtitle: `Business trips (${currency})`,
        columns: [
          { key: "date", label: "Date" },
          { key: "driver", label: "Driver" },
          { key: "purpose", label: "Purpose / Route" },
          { key: "client", label: "Client" },
          { key: "vehicle", label: "Vehicle" },
          { key: "distance", label: "Distance", num: true },
          { key: "rate", label: "Rate", num: true },
          { key: "amount", label: "Amount", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Trips", value: trips.length },
          { label: "Distance", value: distanceLabel },
          { label: "Amount", value: fromMinor(totalMinor), isMoney: true },
        ],
        footnotes: [
          "Each trip is valued at the rate in effect on its date: its rate table in Expenses → Mileage → Rates (CRA, HMRC or IRS), or a custom rate. Each trip is also recorded as an expense.",
        ],
      };
    }

    case "time-entry-details":
    case "time-entry": {
      // FreshBooks' Time Entry Details (#588, #975): Group By (Team Member, Client, Project,
      // Service, Week) with a subtotal per group; Limit To Clients (Internal too), Project, Team
      // Member and Hours / Statuses; Customize Report's rate and cost columns.
      const ownTime = options.ownTime ?? null;
      const ownEntry = (t: { identitySourceId: string | null; projectSourceId: string | null }) =>
        !ownTime ||
        (t.identitySourceId !== null && ownTime.ownerIds.has(t.identitySourceId)) ||
        (t.projectSourceId !== null && ownTime.managedProjectIds.has(t.projectSourceId));
      const { memberIdOf, memberName, options: memberOptions } = teamMemberIndex(db);
      const teamMemberOptions = memberOptions(ownTime);
      const teamMember = (params.teamMember ?? "").trim();
      const onlyProject = params.project?.trim() || null;
      const allProjects = getProjects();
      const projById = new Map(allProjects.map((p) => [p.sourceId, p]));
      // Each entry's client: its own, else its project's.
      const clientOf = (t: { clientSourceId: string | null; projectSourceId: string | null }) =>
        t.clientSourceId ||
        (t.projectSourceId ? projById.get(t.projectSourceId)?.clientSourceId : null) ||
        "";
      // Clients: the chosen ones ("internal" is time for no client). Entries of clients the
      // member can't see are already gone (entryVisible), so a hidden id matches nothing.
      const chosenClients = new Set(
        (params.clients ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      const inChosenClients = (t: {
        clientSourceId: string | null;
        projectSourceId: string | null;
      }) => {
        if (chosenClients.size === 0) return true;
        const id = clientOf(t);
        return id ? chosenClients.has(id) : chosenClients.has(INTERNAL_CLIENT);
      };
      const timeStatus = TIME_STATUSES.find((s) => s === params.timeStatus) ?? null;
      const statusOf = (t: { billed: boolean | null; billable: boolean | null }) =>
        // No billable flag means billable, as unbilled time counts it everywhere else (#1011 review).
        t.billed ? "billed" : t.billable !== false ? "unbilled" : "non-billable";
      // The time this member may see at all, before the filters: a member who sees only their own
      // time is offered, and named, only the projects and clients of that time (#1011 review).
      const scopedEntries = db
        .select()
        .from(timeEntries)
        .all()
        .filter(entryVisible)
        .filter(ownEntry)
        // A running timer isn't logged time yet.
        .filter((t) => !isRunningTimer(t));
      const seenProjects = ownTime
        ? new Set([
            ...scopedEntries.map((t) => t.projectSourceId ?? "").filter(Boolean),
            ...ownTime.managedProjectIds,
          ])
        : null;
      const seenClients = ownTime
        ? new Set([
            ...scopedEntries.map(clientOf).filter(Boolean),
            ...Array.from(seenProjects!)
              .map((pid) => projById.get(pid)?.clientSourceId ?? "")
              .filter(Boolean),
          ])
        : null;
      const allEntries = scopedEntries
        .filter((t) => !teamMember || memberIdOf(t.identitySourceId) === teamMember)
        .filter((t) => !onlyProject || t.projectSourceId === onlyProject)
        .filter(inChosenClients)
        .filter((t) => !timeStatus || statusOf(t) === timeStatus);
      const allServices = db.select().from(services).all();
      const allTasks = db.select().from(tasks).all();

      const srvById = new Map(allServices.map((s) => [s.sourceId, s]));
      const taskById = new Map(allTasks.map((t) => [t.sourceId, t]));
      const rates = timeRateResolver(db);
      const invoiced = invoicedValueByEntry(db);

      // Customize Report (FreshBooks): Billable Rate, Cost Rate and Total Cost columns. Rates are
      // for those who may see the team's rates (owners and admins, #935); Total Billable always shows.
      const seesRates = options.seesRates === true;
      const extra = new Set(
        seesRates
          ? (params.columns ?? "")
              .split(",")
              .map((s) => s.trim())
              .filter((c) => (TIME_EXTRA_COLUMNS as readonly string[]).includes(c))
          : [],
      );
      const showRate = extra.has("rate");
      const showCostRate = extra.has("cost-rate");
      const showCost = extra.has("cost");
      // Cost rates are in the base currency: in another currency's report they're left blank.
      const costRates = memberRateBook(db);
      const costsCount = currency === baseCurrency.toUpperCase();

      // Time in the report's currency only: each entry bills in its client's currency (else the
      // base currency), and amounts in different currencies are never added together (#352).
      const currencyOf = timeEntryCurrencyResolver(db);
      // An entry's day: its local start, else its start in the business's timezone (an evening's
      // time stays on its own day and week, #1011 review).
      const entryTimeZone = loadReportBusinessInfo(db).timezone || "UTC";
      const dayOf = (t: { localStartedAt: string | null; startedAt: string | null }) => {
        if (t.localStartedAt) return t.localStartedAt.slice(0, 10);
        const at = t.startedAt ? utcInstant(t.startedAt) : null;
        return at === null
          ? (t.startedAt ?? "").slice(0, 10)
          : localDateTimeISO(new Date(at), entryTimeZone).slice(0, 10);
      };
      const inPeriod = allEntries.filter((t) => inRange(dayOf(t), period.start, period.end));
      const entries = inPeriod
        .filter((t) => currencyOf(t) === currency.toUpperCase())
        .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
      const otherCurrencies = Array.from(
        new Set(inPeriod.map(currencyOf).filter((c) => c !== currency.toUpperCase())),
      ).sort();

      let unratedBillable = 0;
      type Sum = { seconds: number; valueMinor: number; costMinor: number; count: number };
      const blankSum = (): Sum => ({ seconds: 0, valueMinor: 0, costMinor: 0, count: 0 });
      const addTo = (s: Sum, secs: number, valueMinor: number, costMinor: number) => {
        s.seconds += secs;
        s.valueMinor += valueMinor;
        s.costMinor += costMinor;
        s.count += 1;
      };
      const total = blankSum();
      const byStatus = new Map<string, Sum>(TIME_STATUSES.map((s) => [s, blankSum()]));

      const clientLabel = (id: string) => (id ? clientName(id) : "Internal");
      const projectLabel = (pid: string | null) =>
        pid ? (projById.get(pid)?.title ?? "Deleted project") : "General";
      const serviceLabel = (t: (typeof entries)[number]) => {
        const srv = t.serviceSourceId ? srvById.get(t.serviceSourceId) : undefined;
        const tsk = t.taskSourceId ? taskById.get(t.taskSourceId) : undefined;
        return srv?.name || tsk?.name || "—";
      };

      /** Each entry's row (with what it adds to the totals). */
      const lines = entries.map((t) => {
        const secs = t.duration ?? 0;
        // Four decimals, as FreshBooks exports hours: a number, so a CSV export adds up (#975).
        const hrs = round4(secs / 3600);
        // Billed time is shown at what it was invoiced for; unbilled time at the shared rate rule.
        // Time on a flat-rate project has no hourly value (the fixed price covers it).
        const { rate, source } = rates.rateFor(t);
        const billedValue = t.billed ? invoiced.get(t.sourceId) : undefined;
        // Unbilled time at what an invoice would charge: its rounded time (Settings → Time
        // Tracking) as an invoice line in the currency's own decimals (#1011 review).
        const billable = t.billable !== false;
        const val: number | string = !billable
          ? 0
          : billedValue !== undefined
            ? roundAmount(billedValue)
            : source === "flat"
              ? "Flat rate"
              : rate > 0
                ? lineAmountIn(entryHours(rates.billedSeconds(secs)), rate, currency)
                : "Rate not set";
        if (val === "Rate not set") unratedBillable += 1;
        const valueMinor = typeof val === "number" ? toMinor(val) : 0;
        const costRate = costsCount ? costRates.costRate(t.projectSourceId, t.identitySourceId) : 0;
        const costMinor =
          costRate > 0 ? toMinor(lineAmountIn(entryHours(secs), costRate, baseCurrency)) : 0;
        addTo(total, secs, valueMinor, costMinor);
        addTo(byStatus.get(statusOf(t))!, secs, valueMinor, costMinor);
        const clientId = clientOf(t);
        const client = clientLabel(clientId);
        const proj = t.projectSourceId ? projById.get(t.projectSourceId) : undefined;
        const cells: Array<string | number> = [
          memberName(t.identitySourceId),
          client,
          projectLabel(t.projectSourceId),
          serviceLabel(t),
          // The whole note: it's the billing narrative, and the CSV export carries it (#975).
          t.note ?? "—",
          t.billed ? "Billed" : billable ? "Billable" : "Non-Billable",
          hrs,
        ];
        if (showRate) cells.push(billable && source !== "flat" && rate > 0 ? rate : "—");
        cells.push(val);
        if (showCostRate) cells.push(costRate > 0 ? costRate : "—");
        if (showCost) cells.push(costsCount ? fromMinor(costMinor) : "—");
        // The Client and Project cells open their pages (cells 1 and 2).
        const cellHrefs: Array<string | null> = cells.map(() => null);
        if (clientId && client !== "—") cellHrefs[1] = `/clients/${clientId}`;
        if (proj) cellHrefs[2] = `/projects/${proj.sourceId}`;
        return {
          t,
          secs,
          valueMinor,
          costMinor,
          row: {
            label: dayOf(t),
            cells,
            kind: "line" as const,
            ...(cellHrefs.some(Boolean) ? { cellHrefs } : {}),
          } satisfies ReportRow,
        };
      });

      const cellCount = 7 + 1 + (showRate ? 1 : 0) + (showCostRate ? 1 : 0) + (showCost ? 1 : 0);
      /** A subtotal or total row's cells: the count, hours, value and cost. */
      const sumCells = (s: Sum, countText: string): Array<string | number> => {
        const cells: Array<string | number> = [
          "",
          "",
          "",
          "",
          "",
          countText,
          round4(s.seconds / 3600),
        ];
        if (showRate) cells.push("");
        cells.push(fromMinor(s.valueMinor));
        if (showCostRate) cells.push("");
        if (showCost) cells.push(costsCount ? fromMinor(s.costMinor) : "—");
        return cells;
      };
      const entriesText = (k: number) => `${k} ${k === 1 ? "entry" : "entries"}`;

      // Group By: each group's entries under its name, then its subtotal.
      const groupBy = TIME_GROUPS.find((g) => g === params.groupBy) ?? null;
      const weekStart = getBusinessProfile(db).timeWeekStart ?? 0;
      const groupOf = (
        t: (typeof entries)[number],
      ): { key: string; label: string; order: string } => {
        switch (groupBy) {
          case "member": {
            const id = memberIdOf(t.identitySourceId);
            const label = id ? memberName(t.identitySourceId) : "Unassigned";
            return { key: id, label, order: label.toLowerCase() };
          }
          case "client": {
            const id = clientOf(t);
            const label = clientLabel(id);
            // Internal last.
            return { key: id, label, order: id ? label.toLowerCase() : "￿" };
          }
          case "project": {
            const id = t.projectSourceId ?? "";
            const label = projectLabel(t.projectSourceId);
            return { key: id, label, order: id ? label.toLowerCase() : "￿" };
          }
          case "service": {
            const label = serviceLabel(t);
            // Services and tasks number their ids separately: service 1 isn't task 1.
            const key = t.serviceSourceId
              ? `service:${t.serviceSourceId}`
              : t.taskSourceId
                ? `task:${t.taskSourceId}`
                : "";
            return {
              key,
              label: key ? label : "No service",
              order: key ? label.toLowerCase() : "￿",
            };
          }
          case "week": {
            const { start, end } = weekRange(dayOf(t), weekStart);
            // Newest week first, like the entries.
            return {
              key: start,
              label: `Week of ${start} – ${end}`,
              order: `~${9e8 - Number(start.replaceAll("-", ""))}`,
            };
          }
          default:
            return { key: "", label: "", order: "" };
        }
      };

      const rows: ReportRow[] = [];
      if (groupBy) {
        const groups = new Map<
          string,
          { label: string; order: string; items: typeof lines; sum: Sum }
        >();
        for (const line of lines) {
          const g = groupOf(line.t);
          const cur = groups.get(g.key) ?? {
            label: g.label,
            order: g.order,
            items: [],
            sum: blankSum(),
          };
          cur.items.push(line);
          addTo(cur.sum, line.secs, line.valueMinor, line.costMinor);
          groups.set(g.key, cur);
        }
        for (const g of Array.from(groups.values()).sort((a, b) =>
          a.order.localeCompare(b.order),
        )) {
          rows.push({ label: g.label, cells: Array(cellCount).fill(""), kind: "section" });
          rows.push(...g.items.map((l) => l.row));
          rows.push({
            label: `Total for ${g.label}`,
            cells: sumCells(g.sum, entriesText(g.sum.count)),
            kind: "subtotal",
          });
        }
      } else {
        rows.push(...lines.map((l) => l.row));
      }

      if (entries.length === 0) {
        rows.push({
          label: "No time logged in this period",
          cells: Array(cellCount).fill(""),
          kind: "line",
          pinned: true,
        });
      } else {
        // Billed, Unbilled and Non-Billable subtotals, as FreshBooks splits the hours.
        for (const [status, label] of [
          ["billed", "Billed"],
          ["unbilled", "Unbilled"],
          ["non-billable", "Non-Billable"],
        ] as const) {
          const s = byStatus.get(status)!;
          if (s.count === 0) continue;
          rows.push({
            label,
            cells: sumCells(s, entriesText(s.count)),
            kind: "subtotal",
            pinned: true,
          });
        }
      }
      rows.push({
        label: `Total Time Logged (${currency})`,
        cells: sumCells(total, `${entries.length} entries`),
        kind: "total",
        currencySuffix: true,
        // The whole report's total, in no group (a CSV's Group column).
        pinned: true,
      });

      // Rounded once, as the table's Hours are (#1011 review).
      const totalHours = total.seconds / 3600;
      const totalValue = fromMinor(total.valueMinor);
      const chosenNames = Array.from(chosenClients).map((id) =>
        id === INTERNAL_CLIENT
          ? "Internal"
          : !seenClients || seenClients.has(id)
            ? clientName(id)
            : "Another client",
      );
      const projectOptions = allProjects
        .filter((p) => !seenProjects || seenProjects.has(p.sourceId))
        // Deleted projects aren't offered (a link to one still filters).
        .filter((p) => Number((isRecord(p.rawJson) ? p.rawJson : {}).vis_state) !== 1)
        .map((p) => ({ value: p.sourceId, label: p.title || `Project ${p.sourceId}` }))
        .sort((a, b) => a.label.localeCompare(b.label));
      const columns: ReportColumn[] = [
        { key: "date", label: "Date" },
        { key: "member", label: "Team Member" },
        { key: "client", label: "Client" },
        { key: "project", label: "Project" },
        { key: "service", label: "Service / Task" },
        { key: "note", label: "Notes" },
        { key: "status", label: "Status" },
        { key: "hours", label: "Hours", num: true, hours: true },
      ];
      if (showRate) columns.push({ key: "rate", label: "Billable Rate", num: true });
      columns.push({ key: "amount", label: "Total Billable", num: true });
      if (showCostRate) columns.push({ key: "costRate", label: "Cost Rate", num: true });
      if (showCost) columns.push({ key: "cost", label: "Total Cost", num: true });

      return {
        ...base,
        title: "Time Entry Details",
        subtitle: [
          `Logged Time Entries${
            teamMember
              ? ` — ${teamMemberOptions.find((o) => o.value === teamMember)?.label ?? memberName(teamMember)}`
              : ""
          } (${currency})`,
          onlyProject
            ? `Project: ${
                !seenProjects || seenProjects.has(onlyProject)
                  ? (projById.get(onlyProject)?.title ?? onlyProject)
                  : "another project"
              }`
            : "",
          chosenNames.length ? `Clients: ${chosenNames.join(", ")}` : "",
          timeStatus ? `${TIME_STATUS_LABELS[timeStatus]} hours` : "",
        ]
          .filter(Boolean)
          .join(" · "),
        teamMembers: teamMemberOptions,
        ...(teamMember ? { teamMember } : {}),
        projects: projectOptions,
        rateColumns: seesRates,
        footnotes: [
          ...(unratedBillable > 0
            ? [
                `${unratedBillable} billable ${unratedBillable === 1 ? "entry has" : "entries have"} no hourly rate. ${noRateAdvice([currency], baseCurrency)}`,
              ]
            : []),
          ...(otherCurrencies.length > 0
            ? [
                `Time for clients billed in ${otherCurrencies.join(", ")} is in that currency's report.`,
              ]
            : []),
          ...((showCostRate || showCost) && !costsCount
            ? [
                `Cost rates are in ${baseCurrency.toUpperCase()}: see that currency's report for costs.`,
              ]
            : []),
        ],
        columns,
        rows,
        summaryCards: [
          { label: "Total Entries", value: entries.length },
          { label: "Total Hours", value: `${totalHours.toFixed(2)}h` },
          { label: "Billable Value", value: totalValue, isMoney: true },
          ...(showCost && costsCount
            ? [{ label: "Total Cost", value: fromMinor(total.costMinor), isMoney: true }]
            : []),
        ],
      };
    }

    case "project-profitability":
    case "profitability-summary":
    case "profitability-details": {
      // As Of (#971, FreshBooks): each project's whole life up to the date, not a date range.
      const asOf = period.end;
      const upTo = (date: string | null | undefined) => Boolean(date) && date!.slice(0, 10) <= asOf;
      const onlyProject = params.project?.trim() || null;
      const chosen = chosenClients();
      // Projects the member may see, for the Project picker (all of them, not only the chosen one).
      const visibleProjects = getProjects();
      const allProjects = visibleProjects.filter(
        (p) =>
          (!onlyProject || p.sourceId === onlyProject) &&
          (!chosen || (p.clientSourceId != null && chosen.has(p.clientSourceId))),
      );
      const projectById = new Map(visibleProjects.map((p) => [p.sourceId, p]));
      const isDeletedProject = (p: { rawJson: unknown }) =>
        Number((isRecord(p.rawJson) ? p.rawJson : {}).vis_state) === 1;
      const allEntries = db.select().from(timeEntries).all().filter(entryVisible);
      // Expenses at their cost (#971): less recoverable sales tax, as Profit and Loss counts them.
      const expenseTaxMinor = loadRecoverableExpenseTaxMinor(db, business.expenseTaxRecoverable);
      const expenseMinor = (e: typeof expenses.$inferSelect) =>
        toMinor(expenseCost(n(e.amount), expenseTaxMinor.get(e.sourceId) ?? 0, currency));
      const allExpenses = visible(db.select().from(expenses).all()).filter(
        (e) =>
          e.visibilityState !== 1 &&
          !e.isPersonal &&
          (e.currencyCode || baseCurrency).toUpperCase() === currency,
      );
      const periodExps = allExpenses.filter((e) => upTo(e.date));
      const periodInvs = getInvoiceData().invoices.filter(
        (i) =>
          i.visibilityState !== 1 &&
          i.currencyCode === currency &&
          !isDraftInvoice(i) &&
          upTo(i.createDate),
      );
      const categoriesAt = loadCategoriesAt(db);
      const categoryLabel = (e: { categorySourceId: string | null; date: string | null }) => {
        const c = e.categorySourceId ? categoriesAt(e.date).get(e.categorySourceId) : undefined;
        return !c || isUncategorizedName(c.category)
          ? UNCATEGORIZED_LABEL
          : (c.category ?? UNCATEGORIZED_LABEL);
      };
      const serviceNames = new Map(
        db
          .select({ sourceId: services.sourceId, name: services.name })
          .from(services)
          .all()
          .map((s) => [s.sourceId, s.name || `Service ${s.sourceId}`]),
      );

      // What each figure is broken down by in Profitability Details (#971): a service, the flat
      // rate, an expense category, credit notes, or other lines billed for the project.
      const FLAT = "flat";
      const OTHER = "other";
      const CREDIT = "credit";
      const serviceKey = (id: string | null | undefined) => `service:${id ?? ""}`;
      const categoryKey = (label: string) => `category:${label}`;
      const isFlat = (pid: string) => isFlatRateProject(projectById.get(pid));
      const partLabel = (key: string): string => {
        if (key === FLAT) return "Flat Rate";
        if (key === OTHER) return "Other items";
        if (key === CREDIT) return "Credit Notes";
        if (key.startsWith("category:")) return key.slice("category:".length);
        const id = key.slice("service:".length);
        return id ? (serviceNames.get(id) ?? `Service ${id}`) : "No service";
      };

      // Revenue attribution, line by line (#378), the way a project's billed amount is counted:
      // a line marked with a project (generate_invoice marks every line it makes) is that
      // project's; a line for a project's expense is that project's; a line that lists time
      // entries is split between their projects by seconds. Any other line (a late fee, a line
      // typed by hand) isn't a project's. Each line counts after its share of the invoice discount.
      const expenseById = new Map(
        db
          .select({
            sourceId: expenses.sourceId,
            projectSourceId: expenses.projectSourceId,
            categorySourceId: expenses.categorySourceId,
            date: expenses.date,
          })
          .from(expenses)
          .all()
          .map((e) => [e.sourceId, e]),
      );
      const entryById = new Map<
        string,
        { projectSourceId: string | null; serviceSourceId: string | null; seconds: number }
      >();
      for (const t of db
        .select({
          sourceId: timeEntries.sourceId,
          projectSourceId: timeEntries.projectSourceId,
          serviceSourceId: timeEntries.serviceSourceId,
          duration: timeEntries.duration,
        })
        .from(timeEntries)
        .all()) {
        entryById.set(t.sourceId, {
          projectSourceId: t.projectSourceId,
          serviceSourceId: t.serviceSourceId,
          seconds: Number(t.duration ?? 0),
        });
      }
      const periodInvIds = new Set(periodInvs.map((i) => i.sourceId));
      type LineSource = {
        projectId: string | null;
        expenseSourceId: string | null;
        entryIds: string[];
      };
      const lineSource = new Map<string, LineSource>();
      for (const l of db
        .select({
          id: invoiceLines.id,
          sourceId: invoiceLines.sourceId,
          invoiceSourceId: invoiceLines.invoiceSourceId,
          expenseSourceId: invoiceLines.expenseSourceId,
          entries: invoiceLines.modernTimeEntriesJson,
          raw: invoiceLines.rawJson,
        })
        .from(invoiceLines)
        .all()) {
        if (!periodInvIds.has(l.invoiceSourceId)) continue;
        lineSource.set(`${l.invoiceSourceId}:${l.sourceId ?? String(l.id)}`, {
          projectId: rawProjectId(l.raw),
          expenseSourceId: l.expenseSourceId,
          entryIds: lineTimeEntryIds(l.entries),
        });
      }
      /** `minor` split by weight, in whole minor units that add up to it. */
      const splitMinor = <K>(weights: Array<[K, number]>, minor: number): Array<[K, number]> => {
        const total = weights.reduce((s, [, w]) => s + w, 0);
        let allocated = 0;
        return weights.map(([k, w], idx) => {
          const share =
            idx === weights.length - 1
              ? minor - allocated
              : total > 0
                ? Math.round((minor * w) / total)
                : Math.round(minor / weights.length);
          allocated += share;
          return [k, share];
        });
      };
      type Part = { pid: string; key: string; minor: number };
      /** Each project's share of a line, by what it was for (empty when the line is no project's). */
      const lineParts = (src: LineSource, minor: number): Part[] => {
        const exp = src.expenseSourceId ? expenseById.get(src.expenseSourceId) : undefined;
        if (exp && (src.projectId || exp.projectSourceId)) {
          const pid = src.projectId ?? exp.projectSourceId!;
          return [{ pid, key: categoryKey(categoryLabel(exp)), minor }];
        }
        // Seconds by project and service, of the time the line lists (only the marked project's
        // when the line is marked with one).
        const secs = new Map<string, number>();
        for (const id of src.entryIds) {
          const e = entryById.get(id);
          const pid = src.projectId ?? e?.projectSourceId;
          if (!e || !pid || (src.projectId && e.projectSourceId && e.projectSourceId !== pid))
            continue;
          const k = `${pid}\u0000${isFlat(pid) ? FLAT : serviceKey(e.serviceSourceId)}`;
          secs.set(k, (secs.get(k) ?? 0) + e.seconds);
        }
        if (secs.size === 0) {
          if (!src.projectId) return [];
          return [{ pid: src.projectId, key: isFlat(src.projectId) ? FLAT : OTHER, minor }];
        }
        return splitMinor(Array.from(secs.entries()), minor).map(([k, share]) => {
          const [pid, key] = k.split("\u0000");
          return { pid, key, minor: share };
        });
      };

      type ProjectRevenue = {
        invoiceSourceId: string;
        invoiceNumber: string | null;
        date: string;
        minor: number;
      };
      const invById = new Map(periodInvs.map((i) => [i.sourceId, i]));
      const partsByInvoice = new Map<string, Part[]>();
      for (const l of getInvoiceData().lines) {
        const inv = invById.get(l.invoiceSourceId);
        if (!inv) continue;
        const src = lineSource.get(`${l.invoiceSourceId}:${l.sourceId}`);
        if (!src) continue;
        const parts = lineParts(src, toMinor(l.discountedAmount));
        if (parts.length === 0) continue;
        const list = partsByInvoice.get(inv.sourceId) ?? [];
        list.push(...parts);
        partsByInvoice.set(inv.sourceId, list);
      }
      // An invoice whose lines say nothing about projects (time linked to it some other way, as
      // in older data) splits its pre-tax amount by the hours of the time billed on it.
      const entryIdsByInvoice = new Map<string, string[]>();
      for (const t of allEntries) {
        if (!t.invoiceSourceId || !t.projectSourceId || !invById.has(t.invoiceSourceId)) continue;
        const ids = entryIdsByInvoice.get(t.invoiceSourceId) ?? [];
        ids.push(t.sourceId);
        entryIdsByInvoice.set(t.invoiceSourceId, ids);
      }
      for (const [invId, entryIds] of entryIdsByInvoice) {
        if (partsByInvoice.has(invId)) continue;
        const inv = invById.get(invId)!;
        const parts = lineParts(
          { projectId: null, expenseSourceId: null, entryIds },
          toMinor(inv.netAmount),
        );
        if (parts.length > 0) partsByInvoice.set(invId, parts);
      }
      const revenueByProject = new Map<string, ProjectRevenue[]>();
      /** Revenue by project and breakdown key, in minor units. */
      const revenueByPart = new Map<string, Map<string, number>>();
      const addPart = (pid: string, key: string, minor: number) => {
        const m = revenueByPart.get(pid) ?? new Map<string, number>();
        m.set(key, (m.get(key) ?? 0) + minor);
        revenueByPart.set(pid, m);
      };
      for (const inv of periodInvs) {
        const byProject = new Map<string, number>();
        for (const part of partsByInvoice.get(inv.sourceId) ?? []) {
          byProject.set(part.pid, (byProject.get(part.pid) ?? 0) + part.minor);
          addPart(part.pid, part.key, part.minor);
        }
        for (const [pid, minor] of byProject) {
          if (minor === 0) continue;
          const list = revenueByProject.get(pid) ?? [];
          list.push({
            invoiceSourceId: inv.sourceId,
            invoiceNumber: inv.invoiceNumber,
            date: (inv.createDate ?? "").slice(0, 10),
            minor,
          });
          revenueByProject.set(pid, list);
        }
      }
      // Credit notes (#971): a credit note line marked with a project takes its pre-tax amount off
      // that project's revenue, as FreshBooks deducts credits from a project's billed amount.
      const prepaymentAsCash = loadPrepaymentRule(db);
      const creditIds = new Set(
        getCreditRows()
          .filter(
            (cn) =>
              isSalesCreditNote(cn, prepaymentAsCash) &&
              (cn.currencyCode || baseCurrency).toUpperCase() === currency &&
              upTo(cn.date) &&
              (!allowClient || allowClient(cn.clientSourceId ?? null)),
          )
          .map((cn) => cn.sourceId),
      );
      // Each line counts after its share of the credit note's discount, as invoice lines do: the
      // note's pre-tax total (what Profit and Loss counts) spread over its lines.
      const creditByProject = new Map<string, number>();
      if (creditIds.size > 0) {
        const linesByNote = new Map<string, Array<{ pid: string | null; minor: number }>>();
        for (const l of db.select().from(creditNoteLines).all()) {
          if (!creditIds.has(l.creditNoteSourceId)) continue;
          const list = linesByNote.get(l.creditNoteSourceId) ?? [];
          list.push({ pid: rawProjectId(l.rawJson), minor: toMinor(l.amount) });
          linesByNote.set(l.creditNoteSourceId, list);
        }
        for (const [noteId, lines] of linesByNote) {
          if (!lines.some((l) => l.pid)) continue;
          const net = getSalesCreditCash().totals.get(noteId)?.netAmount;
          const sum = lines.reduce((s, l) => s + l.minor, 0);
          const discount = net === undefined ? 0 : Math.max(0, sum - toMinor(net));
          const shares = spreadDiscountMinor(
            lines.map((l) => l.minor),
            discount,
          );
          lines.forEach((l, i) => {
            if (!l.pid) return;
            const minor = l.minor - shares[i];
            creditByProject.set(l.pid, (creditByProject.get(l.pid) ?? 0) + minor);
            addPart(l.pid, CREDIT, -minor);
          });
        }
      }

      // Labour cost (#560, #578): each entry's hours at the member's cost rate on the project (the
      // project's cost rate for them, else their profile Cost Rate). Cost rates are in the base
      // currency, so labour is counted in the base-currency report only.
      const costRates = memberRateBook(db);
      // Cost rates are for owners and admins (team.ts, #935): for anyone else Labour Cost is left
      // out, since cost over hours gives the rate back, and Net Profit and Margin leave it out too.
      // Unset (internal callers): shown.
      const showLabour = options.seesRates !== false;
      const countLabour = showLabour && currency === baseCurrency.toUpperCase();
      const labourMinorOf = (t: (typeof allEntries)[number]) => {
        if (!countLabour) return 0;
        const rate = costRates.costRate(t.projectSourceId, t.identitySourceId);
        return rate > 0 ? toMinor(timeEntryValue(Number(t.duration ?? 0), rate, currency)) : 0;
      };

      // Unbilled (#971): billable time and expenses not yet invoiced on the As Of date, and what is
      // left of a flat rate, of projects billed in this report's currency. Time and expenses billed
      // on an invoice dated after the date were still unbilled then.
      const projectCurrency = projectCurrencyResolver(db);
      const inReportCurrency = (pid: string | null | undefined) => {
        const p = pid ? projectById.get(pid) : undefined;
        return Boolean(p) && projectCurrency(p!).toUpperCase() === currency;
      };
      const projectIds = new Set(allProjects.map((p) => p.sourceId));
      const invoiceDate = new Map(
        getInvoiceData().invoices.map((i) => [i.sourceId, (i.createDate ?? "").slice(0, 10)]),
      );
      /** Billed later: on an invoice dated after the As Of date. */
      const billedAfter = (invoiceSourceId: string | null | undefined) => {
        const d = invoiceSourceId ? invoiceDate.get(invoiceSourceId) : undefined;
        return Boolean(d) && d! > asOf;
      };
      const unbilledTime = valueUnbilledTime(
        db,
        (te) =>
          Boolean(te.projectSourceId && projectIds.has(te.projectSourceId)) &&
          inReportCurrency(te.projectSourceId) &&
          entryVisible(te) &&
          upTo(te.localStartedAt || te.startedAt),
        (te, rates) =>
          `${te.projectSourceId}\u0000${isFlatRateProject(rates.project(te.projectSourceId)) ? FLAT : serviceKey(te.serviceSourceId)}`,
      ).byProject;
      const unbilledByPart = new Map<string, Map<string, number>>();
      const addUnbilled = (pid: string, key: string, minor: number) => {
        if (minor === 0) return;
        const m = unbilledByPart.get(pid) ?? new Map<string, number>();
        m.set(key, (m.get(key) ?? 0) + minor);
        unbilledByPart.set(pid, m);
      };
      for (const [k, v] of unbilledTime) {
        const [pid, key] = k.split("\u0000");
        // A flat rate's remainder is worked out as of the date, below.
        if (key !== FLAT) addUnbilled(pid, key, toMinor(v.amount));
      }
      // Hourly time billed after the date, valued at its rate.
      const rates = timeRateResolver(db);
      for (const te of allEntries) {
        const pid = te.projectSourceId;
        if (!pid || !projectIds.has(pid) || isFlat(pid) || !inReportCurrency(pid)) continue;
        if (te.billable === false || te.activeTimer || !billedAfter(te.invoiceSourceId)) continue;
        if (!upTo(te.localStartedAt || te.startedAt)) continue;
        const { rate, source } = rates.rateFor(te);
        if (source === "flat" || !(rate > 0)) continue;
        const secs = rates.billedSeconds(Number(te.duration ?? 0));
        addUnbilled(
          pid,
          serviceKey(te.serviceSourceId),
          toMinor(timeEntryValue(secs, rate, currency)),
        );
      }
      // A flat-rate project: its price less what was billed for it up to the date.
      for (const p of allProjects) {
        if (!isFlatRateProject(p) || !inReportCurrency(p.sourceId)) continue;
        if (p.createdAt && p.createdAt.slice(0, 10) > asOf) continue;
        const price = toMinor(n(p.fixedPriceAmount ?? p.flatRate ?? 0));
        const billed = (revenueByProject.get(p.sourceId) ?? []).reduce((s, r) => s + r.minor, 0);
        if (price > billed) addUnbilled(p.sourceId, FLAT, price - billed);
      }
      for (const e of periodExps) {
        if (!e.projectSourceId || !projectIds.has(e.projectSourceId)) continue;
        const unbilledThen = billedAfter(e.invoiceSourceId)
          ? Boolean(e.billable)
          : isUnbilledBillableExpense({
              billable: e.billable,
              visibility_state: e.visibilityState,
              status: e.status,
              invoice_source_id: e.invoiceSourceId,
            });
        if (!unbilledThen) continue;
        const raw = isRecord(e.rawJson) ? e.rawJson : {};
        const billed = expenseBilledAmount(
          {
            amount: e.amount,
            markup_percent: raw.markup_percent as string,
            currency_code: e.currencyCode,
          },
          currency,
        );
        addUnbilled(e.projectSourceId, categoryKey(categoryLabel(e)), toMinor(billed));
      }
      const sumOf = (m: Map<string, number> | undefined) =>
        Array.from(m?.values() ?? []).reduce((s, v) => s + v, 0);

      /** Margin (#971): to two decimals, as FreshBooks shows it; "—" with nothing billed. */
      const marginOf = (profitMinor: number, billedMinor: number) =>
        billedMinor > 0 ? `${((profitMinor / billedMinor) * 100).toFixed(2)}%` : "—";
      const hoursText = (secs: number) => `${round2(secs / 3600).toFixed(1)}h`;

      type Figures = {
        secs: number;
        billedMinor: number;
        expMinor: number;
        labourMinor: number;
        unbilledMinor: number;
      };
      const zero = (): Figures => ({
        secs: 0,
        billedMinor: 0,
        expMinor: 0,
        labourMinor: 0,
        unbilledMinor: 0,
      });
      const add = (into: Figures, f: Figures) => {
        into.secs += f.secs;
        into.billedMinor += f.billedMinor;
        into.expMinor += f.expMinor;
        into.labourMinor += f.labourMinor;
        into.unbilledMinor += f.unbilledMinor;
      };
      /** Hours, Invoiced Revenue, Expenses, Labour Cost, Net Profit, Margin %, Unbilled. */
      const figureCells = (f: Figures): Array<string | number> => {
        const profit = f.billedMinor - f.expMinor - f.labourMinor;
        return [
          hoursText(f.secs),
          fromMinor(f.billedMinor),
          fromMinor(f.expMinor),
          showLabour ? fromMinor(f.labourMinor) : "—",
          fromMinor(profit),
          marginOf(profit, f.billedMinor),
          fromMinor(f.unbilledMinor),
        ];
      };

      /** A drill-down's query: the same date and currency, and the one filter it narrows to. */
      const drillQuery = (filter: Record<string, string>) =>
        new URLSearchParams({ ...filter, asOf, currency }).toString();
      const rows: ReportRow[] = [];
      const total = zero();
      const isDetails = type === "profitability-details";
      const showTeamMembers =
        isDetails &&
        (params.showTeamMembers === "yes" ||
          params.showTeamMembers === "1" ||
          params.showTeamMembers === "true");
      const team = showTeamMembers ? teamMemberIndex(db) : null;
      const byClient = !isDetails && params.groupBy === "client";
      const clientTotals = new Map<string, { figures: Figures; projects: number }>();

      // Grouped once: filtering every entry and expense per project took seconds at 200 projects.
      const entriesByProject = new Map<string, typeof allEntries>();
      for (const t of allEntries) {
        if (!t.projectSourceId || !upTo(t.localStartedAt || t.startedAt)) continue;
        const list = entriesByProject.get(t.projectSourceId);
        if (list) list.push(t);
        else entriesByProject.set(t.projectSourceId, [t]);
      }
      const expensesByProject = new Map<string, typeof periodExps>();
      for (const e of periodExps) {
        if (!e.projectSourceId) continue;
        const list = expensesByProject.get(e.projectSourceId);
        if (list) list.push(e);
        else expensesByProject.set(e.projectSourceId, [e]);
      }
      for (const p of allProjects) {
        const pEntries = entriesByProject.get(p.sourceId) ?? [];
        const pExps = expensesByProject.get(p.sourceId) ?? [];
        const revenue = revenueByProject.get(p.sourceId) ?? [];
        // A deleted project (#378): its revenue and expenses are real, so it stays while it has
        // either, marked "(deleted)" and without a link; time alone doesn't keep it, and its time
        // can't be billed any more (no Unbilled).
        const deleted = isDeletedProject(p);
        const f: Figures = {
          secs: pEntries.reduce((s, t) => s + (t.duration ?? 0), 0),
          billedMinor:
            revenue.reduce((s, r) => s + r.minor, 0) - (creditByProject.get(p.sourceId) ?? 0),
          expMinor: pExps.reduce((s, e) => s + expenseMinor(e), 0),
          labourMinor: pEntries.reduce((s, t) => s + labourMinorOf(t), 0),
          unbilledMinor: deleted ? 0 : sumOf(unbilledByPart.get(p.sourceId)),
        };
        const hasMoney = f.expMinor !== 0 || f.billedMinor !== 0 || f.unbilledMinor !== 0;
        if (deleted ? !hasMoney : f.secs === 0 && !hasMoney) continue;
        const title = `${p.title ?? p.sourceId}${deleted ? " (deleted)" : ""}`;
        add(total, f);

        if (byClient) {
          const key = p.clientSourceId ?? "";
          const c = clientTotals.get(key) ?? { figures: zero(), projects: 0 };
          add(c.figures, f);
          c.projects += 1;
          clientTotals.set(key, c);
          continue;
        }
        if (!isDetails) {
          rows.push({
            label: title,
            cells: [clientName(p.clientSourceId, "Internal"), ...figureCells(f)],
            kind: "line",
            // The project's Profitability Details (#971), as FreshBooks links each project.
            ...(deleted
              ? {}
              : {
                  clickable: true,
                  href: `/reports/profitability-details?${drillQuery({ project: p.sourceId })}`,
                }),
          });
          continue;
        }

        // Profitability Details (#971): the project's services (and flat rate), then its expense
        // categories, each with its revenue, costs and margin, as FreshBooks breaks a project down.
        rows.push({
          label: title,
          cells: [clientName(p.clientSourceId, "Internal"), "", "", "", "", "", "", ""],
          kind: "section",
        });
        const parts = new Map<string, Figures>();
        const partOf = (key: string) => {
          const v = parts.get(key) ?? zero();
          parts.set(key, v);
          return v;
        };
        for (const t of pEntries) {
          const v = partOf(isFlat(p.sourceId) ? FLAT : serviceKey(t.serviceSourceId));
          v.secs += t.duration ?? 0;
          v.labourMinor += labourMinorOf(t);
        }
        for (const e of pExps) partOf(categoryKey(categoryLabel(e))).expMinor += expenseMinor(e);
        for (const [key, minor] of revenueByPart.get(p.sourceId) ?? [])
          partOf(key).billedMinor += minor;
        for (const [key, minor] of deleted ? [] : (unbilledByPart.get(p.sourceId) ?? []))
          partOf(key).unbilledMinor += minor;
        const isCategory = (key: string) => key.startsWith("category:");
        const byName = (a: [string, Figures], b: [string, Figures]) =>
          partLabel(a[0]).localeCompare(partLabel(b[0]));
        const groups: Array<[string, Array<[string, Figures]>]> = [
          [
            "Services",
            Array.from(parts)
              .filter(([k]) => !isCategory(k) && k !== CREDIT)
              .sort(byName),
          ],
          [
            "Expense Categories",
            Array.from(parts)
              .filter(([k]) => isCategory(k))
              .sort(byName),
          ],
          ["Credits", Array.from(parts).filter(([k]) => k === CREDIT)],
        ];
        for (const [heading, list] of groups) {
          if (list.length === 0) continue;
          rows.push({
            label: heading,
            cells: ["", "", "", "", "", "", "", ""],
            kind: "line",
            indent: true,
          });
          for (const [key, v] of list) {
            rows.push({
              label: partLabel(key),
              cells: [
                key === FLAT
                  ? "Flat rate"
                  : isCategory(key)
                    ? "Expense category"
                    : key === CREDIT
                      ? "Credit"
                      : "Service",
                ...figureCells(v),
              ],
              kind: "line",
              indent: true,
              indentLevel: 2,
            });
          }
        }
        if (team && pEntries.length > 0) {
          const byMember = new Map<string, { secs: number; labourMinor: number }>();
          for (const t of pEntries) {
            const id = team.memberIdOf(t.identitySourceId);
            const cur = byMember.get(id) ?? { secs: 0, labourMinor: 0 };
            cur.secs += t.duration ?? 0;
            cur.labourMinor += labourMinorOf(t);
            byMember.set(id, cur);
          }
          const memberLabelOf = (id: string) => (id ? team.memberName(id) : "Unassigned");
          const memberList = Array.from(byMember).sort(([a], [b]) =>
            memberLabelOf(a).localeCompare(memberLabelOf(b)),
          );
          rows.push({
            label: "Team Members",
            cells: ["", "", "", "", "", "", "", ""],
            kind: "line",
            indent: true,
          });
          for (const [id, m] of memberList) {
            rows.push({
              label: memberLabelOf(id),
              cells: [
                "Team member",
                hoursText(m.secs),
                "",
                "",
                showLabour ? fromMinor(m.labourMinor) : "—",
                "",
                "",
                "",
              ],
              kind: "line",
              indent: true,
              indentLevel: 2,
            });
          }
        }
        rows.push({
          label: `Total ${title}`,
          cells: ["", ...figureCells(f)],
          kind: "subtotal",
        });
      }

      if (byClient) {
        const list = Array.from(clientTotals).sort(([a], [b]) =>
          clientName(a || null, "Internal").localeCompare(clientName(b || null, "Internal")),
        );
        for (const [id, c] of list) {
          rows.push({
            label: clientName(id || null, "Internal"),
            cells: [
              `${c.projects} ${c.projects === 1 ? "project" : "projects"}`,
              ...figureCells(c.figures),
            ],
            kind: "line",
            // The client's projects (#971).
            ...(id
              ? {
                  clickable: true,
                  href: `/reports/profitability-summary?${drillQuery({ clients: id })}`,
                }
              : {}),
          });
        }
      }

      if (rows.length === 0) {
        rows.push({
          label: "No project activity up to this date",
          cells: ["", "", "", "", "", "", "", ""],
          kind: "line",
          pinned: true,
        });
      }
      rows.push({
        label: `Total Project Profitability (${currency})`,
        cells: ["", ...figureCells(total)],
        kind: "total",
        currencySuffix: true,
        pinned: true,
      });

      const totProfitMinor = total.billedMinor - total.expMinor - total.labourMinor;
      const footnotes = [
        "Revenue is the pre-tax amount, after discounts, of the invoice lines billed for each project on invoices dated up to this date, less credit note lines marked with the project. A line that lists time from several projects is split by hours; lines for no project (a late fee, a line added by hand) are not attributed. Draft invoices are left out.",
        "Expenses are the project's expenses dated up to this date, at their cost: less any recoverable sales tax, as Profit and Loss counts them.",
        showLabour
          ? "Labour Cost is the time logged to the project at each team member's cost rate: their cost rate on the project, else the Cost Rate on their team member profile. Net Profit is revenue less expenses and labour."
          : "Labour Cost is shown only to members who may see the team's cost rates; Net Profit here is revenue less expenses.",
        "Unbilled is billable time and billable expenses that weren't on an invoice dated up to this date, valued at their billing rates, and what was left of each flat-rate project's price.",
      ];
      if (showTeamMembers) {
        footnotes.push(
          "Team Members breaks down each project's logged hours and labour cost by team member; project and report totals are unchanged.",
        );
      }
      // Cost rates are in the base currency (#971): say so rather than show a silent zero.
      if (showLabour && !countLabour && total.secs > 0) {
        footnotes.push(
          `Labour Cost is 0 in ${currency}: team member cost rates are in ${baseCurrency.toUpperCase()}, so labour is counted in the ${baseCurrency.toUpperCase()} report only.`,
        );
      }
      const chosenProject = onlyProject ? projectById.get(onlyProject) : undefined;
      return {
        ...base,
        title: isDetails ? "Profitability Details" : "Profitability Summary",
        subtitle: onlyProject
          ? `Project Hours, Revenue & Margin (${currency}) · Project: ${chosenProject?.title ?? onlyProject}`
          : `Project Hours, Revenue & Margin (${currency})`,
        columns: [
          isDetails
            ? { key: "project", label: "Project / Item" }
            : byClient
              ? { key: "client", label: "Client" }
              : { key: "project", label: "Project" },
          isDetails
            ? { key: "client", label: "Client / Type" }
            : byClient
              ? { key: "projects", label: "Projects" }
              : { key: "client", label: "Client" },
          { key: "hours", label: "Logged Hours" },
          { key: "billed", label: "Invoiced Revenue", num: true },
          { key: "expenses", label: "Expenses", num: true },
          { key: "labour", label: "Labour Cost", num: true },
          { key: "profit", label: "Net Profit", num: true },
          { key: "margin", label: "Margin %", tone: "sign" },
          { key: "unbilled", label: "Unbilled", num: true },
        ],
        rows,
        footnotes,
        summaryCards: [
          { label: "Invoiced Revenue", value: fromMinor(total.billedMinor), isMoney: true },
          {
            label: "Total Costs",
            value: fromMinor(total.expMinor + total.labourMinor),
            isMoney: true,
          },
          { label: "Net Profit", value: fromMinor(totProfitMinor), isMoney: true },
          { label: "Margin", value: marginOf(totProfitMinor, total.billedMinor) },
          { label: "Unbilled", value: fromMinor(total.unbilledMinor), isMoney: true },
        ],
        // The Project picker's choices (#971): every project the member may see. A deleted one only
        // while it has revenue or expenses up to the date (as its row), marked "(deleted)".
        projects: visibleProjects
          .filter((p) => !chosen || (p.clientSourceId != null && chosen.has(p.clientSourceId)))
          .flatMap((p) => {
            const title = p.title ?? p.sourceId;
            if (!isDeletedProject(p)) return [{ value: p.sourceId, label: title }];
            const hasMoney =
              revenueByProject.has(p.sourceId) ||
              creditByProject.has(p.sourceId) ||
              periodExps.some((e) => e.projectSourceId === p.sourceId);
            return hasMoney ? [{ value: p.sourceId, label: `${title} (deleted)` }] : [];
          })
          .sort((a, b) => a.label.localeCompare(b.label)),
      };
    }

    case "team-utilization": {
      // FreshBooks' Team Utilization (#974): each member's billable and non-billable hours against
      // their capacity, the Utilization Rate (billable hours / capacity), then where each member's
      // time went, by client and project.
      const ownTime = options.ownTime ?? null;
      const ownEntry = (t: { identitySourceId: string | null; projectSourceId: string | null }) =>
        !ownTime ||
        (t.identitySourceId !== null && ownTime.ownerIds.has(t.identitySourceId)) ||
        (t.projectSourceId !== null && ownTime.managedProjectIds.has(t.projectSourceId));
      const team = teamMemberIndex(db);
      const teamMemberOptions = team.options(ownTime);
      const teamMember = (params.teamMember ?? "").trim();
      // Capacity (#560): each member's weekly Capacity times the weeks in the period, as
      // FreshBooks measures utilization against it. An open-ended range (All Time, from the API)
      // counts from the first time logged to today; each member's window starts when they joined
      // (#1013) and a deleted member's ends when they left.
      const daysBetween = (start: string, end: string) =>
        Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000) +
        1;
      const isoDay = (value: unknown): string | undefined => {
        if (typeof value !== "string") return undefined;
        const day = value.slice(0, 10);
        return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(`${day}T00:00:00Z`))
          ? day
          : undefined;
      };
      const earlierDay = (a: string | undefined, b: string | undefined): string | undefined =>
        a && b ? (a < b ? a : b) : (a ?? b);
      const today = businessToday(business);
      const allEntries = db
        .select()
        .from(timeEntries)
        .all()
        .filter(entryVisible)
        // A running timer isn't logged time yet.
        .filter((t) => !isRunningTimer(t));
      const firstLoggedByMember = new Map<string, string>();
      for (const t of allEntries) {
        const key = team.memberIdOf(t.identitySourceId);
        const day = isoDay(t.localStartedAt || t.startedAt);
        if (!key || !day) continue;
        const prev = firstLoggedByMember.get(key);
        if (!prev || day < prev) firstLoggedByMember.set(key, day);
      }
      const deletedOn = new Map<string, string>();
      const joinedOn = new Map<string, string>();
      for (const u of db.select({ id: users.sourceId, raw: users.rawJson }).from(users).all()) {
        if (!isRecord(u.raw)) continue;
        const deleted = isoDay(u.raw.deletedAt);
        if (deleted) deletedOn.set(u.id, deleted);
        const explicitJoined = isoDay(u.raw.joinedAt);
        const created = isoDay(u.raw.createdAt ?? u.raw.created_at);
        const firstTime = firstLoggedByMember.get(u.id);
        // Prefer joinedAt; fall back to createdAt/first time entry for existing members without it.
        // Never start after the member's earliest logged time so back-dated imports keep capacity.
        const start = explicitJoined
          ? earlierDay(explicitJoined, firstTime)
          : earlierDay(created, firstTime);
        if (start) joinedOn.set(u.id, start);
      }
      const entries = allEntries
        .filter(ownEntry)
        .filter((t) => !teamMember || team.memberIdOf(t.identitySourceId) === teamMember)
        .filter((t) => inRange(t.localStartedAt || t.startedAt, period.start, period.end));
      const firstLogged = entries
        .map((t) => (t.localStartedAt || t.startedAt || "").slice(0, 10))
        .filter(Boolean)
        .sort()[0];
      const capStart = period.start <= "1900-01-01" ? (firstLogged ?? today) : period.start;
      const capEnd = period.end >= "9999-12-31" ? today : period.end;
      const weeksFor = (userSourceId: string, active: boolean) => {
        const joined = joinedOn.get(userSourceId);
        const start = joined && joined > capStart ? joined : capStart;
        const left = !active ? deletedOn.get(userSourceId) : undefined;
        const end = left && left < capEnd ? left : capEnd;
        const days = daysBetween(start, end);
        return Number.isFinite(days) && days > 0 ? days / 7 : 0;
      };
      type Hours = { total: number; billable: number; billed: number; capacity: number };
      const blank = (): Hours => ({ total: 0, billable: 0, billed: 0, capacity: 0 });
      const add = (cur: Hours, t: (typeof entries)[number]) => {
        const secs = t.duration ?? 0;
        cur.total += secs;
        if (t.billable) cur.billable += secs;
        if (t.billed) cur.billed += secs;
      };
      const byMember = new Map<string, Hours>();
      for (const t of entries) {
        const key = team.memberIdOf(t.identitySourceId);
        const cur = byMember.get(key) ?? blank();
        add(cur, t);
        byMember.set(key, cur);
      }
      for (const m of team.members) {
        if (!(m.capacityHours > 0)) continue;
        if (teamMember && m.userSourceId !== teamMember) continue;
        // A member who sees only their own time (and their managed projects' time) sees only
        // their own capacity: a teammate's hours there are a slice of their week, not a rate.
        if (ownTime && !ownTime.ownerIds.has(m.userSourceId)) continue;
        const logged = byMember.get(m.userSourceId);
        const capacity = Math.round(m.capacityHours * weeksFor(m.userSourceId, m.active) * 3600);
        // Active members are expected to work during the period; someone who hadn't joined yet or
        // had already left shows only if they logged time.
        if (!logged && (!m.active || capacity <= 0)) continue;
        const cur = logged ?? blank();
        cur.capacity = capacity;
        byMember.set(m.userSourceId, cur);
      }
      // Hours are numbers (shown "1.50h", exported to four decimals, #975).
      const h = (secs: number) => round4(secs / 3600);
      const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");
      // Utilization Rate = billable hours / capacity × 100, to two decimals, as FreshBooks shows it.
      const rate = (m: Hours) =>
        m.capacity > 0 ? `${((m.billable / m.capacity) * 100).toFixed(2)}%` : "—";
      const cellsOf = (m: Hours): Array<string | number> => [
        h(m.total),
        h(m.billable),
        h(m.total - m.billable),
        h(m.billed),
        pct(m.billable, m.total),
        m.capacity > 0 ? h(m.capacity) : "",
        rate(m),
        pct(m.total, m.capacity),
      ];
      const labelOf = (id: string) => (id ? team.memberName(id) : "Unassigned");
      const order = Array.from(byMember.entries()).sort(
        (a, b) => b[1].total - a[1].total || b[1].capacity - a[1].capacity,
      );
      const rows: ReportRow[] = order.map(([id, m]) => ({
        label: labelOf(id),
        cells: cellsOf(m),
        kind: "line" as const,
      }));
      if (rows.length === 0) {
        rows.push({
          label: "No time logged in this period",
          cells: ["", "", "", "", "", "", "", ""],
          kind: "line",
          pinned: true,
        });
      }
      const tot = Array.from(byMember.values()).reduce(
        (a, m) => ({
          total: a.total + m.total,
          billable: a.billable + m.billable,
          billed: a.billed + m.billed,
          capacity: a.capacity + m.capacity,
        }),
        blank(),
      );
      rows.push({ label: "Total", cells: cellsOf(tot), kind: "total" });

      // Each member's time by client, and by project within the client.
      const projById = new Map(getProjects().map((p) => [p.sourceId, p]));
      const blankCells = ["", "", "", "", "", "", "", ""];
      for (const [id, m] of order) {
        if (m.total <= 0) continue;
        const mine = entries.filter((t) => team.memberIdOf(t.identitySourceId) === id);
        const byClient = new Map<string, { hours: Hours; projects: Map<string, Hours> }>();
        for (const t of mine) {
          const proj = t.projectSourceId ? projById.get(t.projectSourceId) : undefined;
          const clientId = t.clientSourceId ?? proj?.clientSourceId ?? "";
          const c = byClient.get(clientId) ?? { hours: blank(), projects: new Map() };
          add(c.hours, t);
          const pid = t.projectSourceId ?? "";
          const p = c.projects.get(pid) ?? blank();
          add(p, t);
          c.projects.set(pid, p);
          byClient.set(clientId, c);
        }
        rows.push({
          label: `${labelOf(id)}: by Client and Project`,
          cells: blankCells,
          kind: "section",
        });
        const clientLabel = (cid: string) => (cid ? clientName(cid) : "Internal");
        for (const [cid, c] of Array.from(byClient.entries()).sort((a, b) =>
          clientLabel(a[0]).localeCompare(clientLabel(b[0])),
        )) {
          rows.push({
            label: clientLabel(cid),
            cells: [...cellsOf(c.hours).slice(0, 5), "", "", ""],
            kind: "line",
            indentLevel: 1,
            ...(cid && clientName(cid) !== "—" ? { clickable: true, href: `/clients/${cid}` } : {}),
          });
          for (const [pid, p] of Array.from(c.projects.entries()).sort((a, b) =>
            (projById.get(a[0])?.title ?? "").localeCompare(projById.get(b[0])?.title ?? ""),
          )) {
            const proj = pid ? projById.get(pid) : undefined;
            rows.push({
              // With its client, so an exported row still says whose project it is.
              label: `${clientLabel(cid)} / ${proj?.title ?? (pid ? "Deleted project" : "No project")}`,
              cells: [...cellsOf(p).slice(0, 5), "", "", ""],
              kind: "line",
              indentLevel: 2,
              ...(proj ? { clickable: true, href: `/projects/${pid}` } : {}),
            });
          }
        }
      }

      return {
        ...base,
        title: "Team Utilization",
        subtitle: `Logged time by team member${
          teamMember
            ? ` — ${teamMemberOptions.find((o) => o.value === teamMember)?.label ?? team.memberName(teamMember)}`
            : ""
        }`,
        teamMembers: teamMemberOptions,
        ...(teamMember ? { teamMember } : {}),
        columns: [
          { key: "member", label: "Team Member" },
          { key: "total", label: "Total Hours", num: true, hours: true },
          { key: "billable", label: "Billable Hours", num: true, hours: true },
          { key: "nonbillable", label: "Non-Billable Hours", num: true, hours: true },
          { key: "billed", label: "Billed Hours", num: true, hours: true },
          { key: "util", label: "Billable %" },
          { key: "capacity", label: "Capacity", num: true, hours: true },
          { key: "utilizationRate", label: "Utilization Rate" },
          { key: "capacityUse", label: "Logged / Capacity" },
        ],
        rows,
        summaryCards: [
          { label: "Total Hours", value: `${round2(tot.total / 3600).toFixed(2)}h` },
          { label: "Billable Hours", value: `${round2(tot.billable / 3600).toFixed(2)}h` },
          { label: "Utilization Rate", value: rate(tot) },
        ],
        footnotes: [
          "Utilization Rate is billable hours as a share of capacity, as FreshBooks measures it. Capacity is each team member's weekly Capacity (Team Members → edit) times the weeks in the period.",
          "Billable % is billable hours as a share of all hours logged; Logged / Capacity is all hours logged as a share of capacity.",
          "Below the summary, each team member's time by client and project. Time with no client is Internal. Running timers count once they're stopped.",
        ],
      };
    }

    case "retainer-summary": {
      // FreshBooks' Retainer Summary is a work drawdown report (#973): choose a retainer client
      // and one of its periods, then see the hours used against the hours in the retainer and
      // the period's time grouped by Team Member, Client, Project or Service
      // (https://support.freshbooks.com/hc/en-us/articles/360028561611). With no client chosen it
      // lists the retainers, as before (MCP callers read those columns).
      const today = businessToday(business);
      // A deleted client's retainers are stopped (#342), as Recurring Revenue counts them.
      const deletedClients = deletedClientIds(db);
      const liveRetainers = visible(db.select().from(retainers).all()).filter(
        (r) => r.visibilityState !== 1,
      );
      const periodsOf = retainerPeriodsWithUsage(
        db,
        today,
        liveRetainers.map((r) => r.sourceId),
      );
      const retainerClientIds = Array.from(
        new Set(liveRetainers.map((r) => r.clientSourceId).filter((id): id is string => !!id)),
      );
      const retainerClients = retainerClientIds
        .map((id) => ({ value: id, label: clientName(id) }))
        .sort((a, b) => a.label.localeCompare(b.label));
      const periodValue = (retainerSourceId: string, periodStart: string) =>
        `${retainerSourceId}:${periodStart}`;
      const retainerPeriodOptions = liveRetainers.flatMap((r) => {
        const several =
          liveRetainers.filter((x) => x.clientSourceId === r.clientSourceId).length > 1;
        return (periodsOf.get(r.sourceId) ?? []).map((p) => ({
          value: periodValue(r.sourceId, p.periodStart),
          label: `${formatRangeHuman(p.periodStart, p.lastDay, locale)}${
            several ? ` · ${r.title || "Retainer"}` : ""
          }${p.current ? " (current)" : ""}`,
          client: r.clientSourceId ?? "",
          start: p.periodStart,
        }));
      });
      retainerPeriodOptions.sort((a, b) => b.start.localeCompare(a.start));
      const filterData = {
        retainerClients,
        retainerPeriods: retainerPeriodOptions.map(({ start: _s, ...o }) => o),
      };
      const chosenClient = (params.client ?? "").trim();
      const client = retainerClientIds.includes(chosenClient) ? chosenClient : null;

      if (!client) {
        // Retainers that have started by the end of the range (#378), the way Recurring Revenue
        // counts a profile created by then.
        const list = liveRetainers.filter(
          (r) =>
            (r.currencyCode || baseCurrency).toUpperCase() === currency &&
            (!r.startDate || r.startDate.slice(0, 10) <= period.end),
        );
        const rows: ReportRow[] = [];
        let annualMinor = 0;
        for (const r of list) {
          const perYear = occurrencesPerYear(r.frequency);
          const amt = n(r.amount);
          const active =
            isRecurringActive(r) &&
            !/archiv/i.test(r.status ?? "") &&
            !deletedClients.has(r.clientSourceId ?? "");
          if (active) annualMinor += Math.round(toMinor(amt) * perYear);
          const current = currentRetainerPeriod(periodsOf.get(r.sourceId));
          rows.push({
            label: r.title || clientName(r.clientSourceId),
            cells: [
              clientName(r.clientSourceId),
              frequencyLabel(r.frequency),
              r.status || "—",
              // Not the start date: a retainer with no next invoice has none (#973).
              r.nextIssueDate?.slice(0, 10) || "—",
              amt,
              active ? roundAmount(amt * perYear) : 0,
              current ? current.usage.usedHours : "—",
              current?.usage.includedHours ?? "—",
            ],
            kind: "line",
            // The retainer's hours, period by period (Retainers → View Usage).
            clickable: true,
            href: `/retainers?usage=${encodeURIComponent(r.sourceId)}`,
          });
        }
        if (rows.length === 0)
          rows.push({
            label: "No retainers in this currency",
            cells: ["", "", "", "", "", "", "", ""],
            kind: "line",
            pinned: true,
          });
        rows.push({
          label: `Total Annualized (${currency})`,
          cells: ["", "", "", "", "", fromMinor(annualMinor), "", ""],
          kind: "total",
          currencySuffix: true,
          pinned: true,
        });
        return {
          ...base,
          ...filterData,
          title: "Retainer Summary",
          subtitle: `Retainers (${currency})`,
          columns: [
            { key: "title", label: "Retainer" },
            { key: "client", label: "Client" },
            { key: "freq", label: "Frequency" },
            { key: "status", label: "Status" },
            { key: "next", label: "Next Issue" },
            { key: "amount", label: "Amount", num: true },
            { key: "annual", label: "Annualized", num: true },
            { key: "used", label: "Hours Used (Current Period)", hours: true },
            { key: "included", label: "Hours in Retainer", hours: true },
          ],
          rows,
          footnotes: [
            "Choose a client in Report Settings to see one retainer period's hours, with its time grouped by team member, client, project or service.",
          ],
        };
      }

      // One client's retainer period: the one asked for, else the current one, else the latest.
      const clientPeriods = retainerPeriodOptions.filter((p) => p.client === client);
      const columns: ReportColumn[] = [
        { key: "date", label: "Date" },
        { key: "member", label: "Team Member" },
        { key: "client", label: "Client" },
        { key: "project", label: "Project" },
        { key: "service", label: "Service" },
        { key: "notes", label: "Notes" },
        { key: "hours", label: "Hours", hours: true },
      ];
      const title = "Retainer Summary";
      const subtitle = `Retainer Work Summary · ${clientName(client)}`;
      const asked = clientPeriods.find((p) => p.value === (params.period ?? "").trim());
      const chosen =
        asked ??
        clientPeriods.find((p) => p.label.endsWith(" (current)")) ??
        clientPeriods[0] ??
        null;
      if (!chosen) {
        return {
          ...base,
          ...filterData,
          retainerClient: client,
          title,
          subtitle,
          columns,
          rows: [
            {
              label:
                "No retainer periods yet: a period starts when the retainer's invoice for it is issued.",
              cells: ["", "", "", "", "", ""],
              kind: "line",
              pinned: true,
            },
          ],
        };
      }
      const sep = chosen.value.lastIndexOf(":");
      const retainerId = chosen.value.slice(0, sep);
      const view = (periodsOf.get(retainerId) ?? []).find(
        (p) => p.periodStart === chosen.value.slice(sep + 1),
      )!;
      const usage = view.usage;
      const periodCurrency = (view.currencyCode || baseCurrency).toUpperCase();

      // The period's time, as the drawdown counts it. Members who see only their own time see
      // only that listed (#588); the overview is the retainer's, all of its time.
      const ownTime = options.ownTime ?? null;
      const ownEntry = (t: { identitySourceId: string | null; projectSourceId: string | null }) =>
        !ownTime ||
        (t.identitySourceId !== null && ownTime.ownerIds.has(t.identitySourceId)) ||
        (t.projectSourceId !== null && ownTime.managedProjectIds.has(t.projectSourceId));
      const periodEntries = retainerPeriodEntries(db, retainerId, view.periodStart, view.periodEnd);
      // Client Access: only time of a client the member sees (an entry moved to another client
      // keeps its retainer link), as with every other report.
      const listed =
        options.seesTime === false ? [] : periodEntries.filter(ownEntry).filter(entryVisible);
      const hiddenCount = periodEntries.length - listed.length;

      const memberName = teamMemberNamer(db);
      const projectTitle = new Map(
        db
          .select({ sourceId: projects.sourceId, title: projects.title })
          .from(projects)
          .all()
          .map((p) => [p.sourceId, p.title]),
      );
      const projectClient = new Map(
        db
          .select({ sourceId: projects.sourceId, clientSourceId: projects.clientSourceId })
          .from(projects)
          .all()
          .map((p) => [p.sourceId, p.clientSourceId]),
      );
      const serviceName = new Map(
        db
          .select({ sourceId: services.sourceId, name: services.name })
          .from(services)
          .all()
          .map((s) => [s.sourceId, s.name]),
      );
      const taskName = new Map(
        db
          .select({ sourceId: tasks.sourceId, name: tasks.name })
          .from(tasks)
          .all()
          .map((t) => [t.sourceId, t.name]),
      );
      const describe = (t: (typeof listed)[number]) => ({
        member: memberName(t.identitySourceId),
        client: clientName(
          t.clientSourceId ?? (t.projectSourceId ? projectClient.get(t.projectSourceId) : null),
        ),
        project: (t.projectSourceId && projectTitle.get(t.projectSourceId)) || "No Project",
        service:
          (t.serviceSourceId && serviceName.get(t.serviceSourceId)) ||
          (t.taskSourceId && taskName.get(t.taskSourceId)) ||
          "No Service",
      });
      const groupBy = (["team-member", "client", "project", "service"] as const).find(
        (g) => g === params.groupBy,
      );
      const groupKey: "member" | "client" | "project" | "service" =
        groupBy === "client"
          ? "client"
          : groupBy === "project"
            ? "project"
            : groupBy === "service"
              ? "service"
              : "member";
      const groups = new Map<
        string,
        Array<{ t: (typeof listed)[number]; d: ReturnType<typeof describe> }>
      >();
      for (const t of listed) {
        const d = describe(t);
        const list = groups.get(d[groupKey]) ?? [];
        list.push({ t, d });
        groups.set(d[groupKey], list);
      }

      const hoursOf = (secs: number) => round4(secs / 3600);
      const overviewRow = (label: string, hours: number | string): ReportRow => ({
        label,
        cells: ["", "", "", "", "", hours],
        kind: "line",
        indent: true,
        pinned: true,
      });
      const rows: ReportRow[] = [
        { label: "Usage Overview", cells: ["", "", "", "", "", ""], kind: "section", pinned: true },
        overviewRow("Hours in Retainer", usage.includedHours ?? "Not set"),
        overviewRow("Hours Used", usage.usedHours),
        overviewRow("Hours Remaining", usage.remainingHours),
        overviewRow("Excess Hours", usage.excessHours),
      ];
      let listedSecs = 0;
      for (const [name, items] of Array.from(groups.entries()).sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        rows.push({ label: name, cells: ["", "", "", "", "", ""], kind: "section" });
        let secs = 0;
        for (const { t, d } of items.sort((a, b) => entryDate(a.t).localeCompare(entryDate(b.t)))) {
          secs += t.duration ?? 0;
          rows.push({
            label: entryDate(t),
            cells: [
              d.member,
              d.client,
              d.project,
              d.service,
              t.note || "—",
              hoursOf(t.duration ?? 0),
            ],
            kind: "line",
            indent: true,
          });
        }
        listedSecs += secs;
        rows.push({
          label: `Total ${name}`,
          cells: ["", "", "", "", "", hoursOf(secs)],
          kind: "subtotal",
        });
      }
      if (listed.length === 0)
        rows.push({
          label: "No time logged against this retainer period",
          cells: ["", "", "", "", "", ""],
          kind: "line",
          pinned: true,
        });
      rows.push({
        // With entries left out, the total is only of those listed: say so (the overview has all).
        label: hiddenCount ? "Total Listed Hours" : "Total Hours Used",
        cells: ["", "", "", "", "", hiddenCount ? hoursOf(listedSecs) : usage.usedHours],
        kind: "total",
        pinned: true,
      });
      const footnotes = [
        "Time counts against the retainer when it is billable and applied to it; unused hours don't roll over.",
      ];
      // An excess rate of 0 bills nothing: no amount to show.
      const excessRate = Number(view.excessRate) || 0;
      if (excessRate > 0 && usage.excessHours > 0)
        footnotes.push(
          `Excess hours are billed at ${periodCurrency} ${formatMinor(
            amountToMinor(view.excessRate, moneyDecimals(periodCurrency)),
            moneyDecimals(periodCurrency),
          )} an hour${
            view.excessInvoiceNumber
              ? ` (invoice #${view.excessInvoiceNumber})`
              : " once the period ends"
          }.`,
        );
      if (hiddenCount)
        footnotes.push(
          `${hiddenCount} ${hiddenCount === 1 ? "entry" : "entries"} ${
            hiddenCount === 1 ? "isn't" : "aren't"
          } listed (time you can't see); the overview counts all of the retainer's time.`,
        );
      return {
        ...base,
        ...filterData,
        retainerClient: client,
        retainerPeriod: chosen.value,
        // The retainer period is the report's period: its header, file names and email subject
        // name it, not the Date Range (which this view doesn't use). Amounts are in its currency.
        currency: periodCurrency,
        period: { start: view.periodStart, end: view.lastDay },
        dateRangeLabel: formatRangeHuman(view.periodStart, view.lastDay, locale),
        title,
        subtitle,
        columns,
        rows,
        summaryCards: [
          { label: "Hours in Retainer", value: usage.includedHours ?? "Not set" },
          { label: "Hours Used", value: usage.usedHours },
          { label: "Hours Remaining", value: usage.remainingHours },
          { label: "Excess Hours", value: usage.excessHours },
          ...(excessRate > 0
            ? [
                {
                  label: `Excess Amount (${periodCurrency})`,
                  value: usage.excessAmount,
                  isMoney: true,
                },
              ]
            : []),
        ],
        footnotes,
      };
    }

    case "recurring-revenue":
    case "recurring-revenue-details": {
      const today = businessToday(business);
      const isDetails = type === "recurring-revenue-details";
      const inCurrency = (code: string | null) => (code || baseCurrency).toUpperCase() === currency;
      // A deleted client's templates are stopped (#342): they leave MRR from the day the client was
      // deleted until it's restored (#691).
      const deletedClientSince = new Map(
        db
          .select({ sourceId: clients.sourceId, updatedAt: clients.updatedAt })
          .from(clients)
          .where(eq(clients.visibilityState, 1))
          .all()
          .map((c) => [c.sourceId, c.updatedAt ?? null] as const),
      );
      /**
       * A recurring template or a retainer: both bill a client on a schedule (FreshBooks' Recurring
       * Revenue Details lists templates and retainers). `netShare` is the part of an invoice that is
       * revenue: a template's total includes its sales tax, which FreshBooks leaves out (#972).
       */
      type Source = {
        sourceId: string;
        clientSourceId: string | null;
        label: string;
        status: string | null;
        createDate: string | null;
        nextDate: string | null;
        frequency: string | null;
        amount: string | null;
        currencyCode: string | null;
        visibilityState: number | null;
        updatedAt: string | null;
        active: boolean;
        netShare: number;
        /** Template events (recurring_profile_events) are keyed by the template's id. */
        eventsKey: string | null;
        /** Invoices made so far and in total (0 = until stopped): templates only (#972). */
        occurrences: number;
        totalOccurrences: number;
        /** Where its row links to. */
        href: string;
      };
      /** A template's amount before tax over its total: shared with Recurring Templates (#1084). */
      const netShareOf = (p: typeof recurringProfiles.$inferSelect): number =>
        recurringNetShare(p, baseCurrency);
      const deletedClients = new Set(deletedClientSince.keys());
      // Every template the member may see, deleted ones too: they count in the months they billed.
      const sources: Source[] = [
        ...visible(db.select().from(recurringProfiles).all()).map((p): Source => ({
          sourceId: p.sourceId,
          clientSourceId: p.clientSourceId,
          label: p.profileNumber || p.description || "—",
          status: p.status,
          createDate: p.createDate,
          nextDate: p.nextDate,
          frequency: p.frequency,
          amount: p.amount,
          currencyCode: p.currencyCode,
          visibilityState: p.visibilityState,
          updatedAt: p.updatedAt,
          active: isRecurringActive(p) && !deletedClients.has(p.clientSourceId ?? ""),
          netShare: netShareOf(p),
          eventsKey: p.sourceId,
          occurrences: Number(p.occurrences ?? 0),
          totalOccurrences: Number(p.totalOccurrences ?? 0),
          href: `/recurring-templates/${p.sourceId}/edit`,
        })),
        // Retainers count as the Retainer Summary does: active, not archived, client not deleted.
        // Their fee carries no tax.
        ...visible(db.select().from(retainers).all()).map((r): Source => ({
          sourceId: `retainer:${r.sourceId}`,
          clientSourceId: r.clientSourceId,
          label: r.title || "Retainer",
          status: r.status,
          createDate: r.startDate,
          nextDate: r.nextIssueDate,
          frequency: r.frequency,
          amount: r.amount,
          currencyCode: r.currencyCode,
          visibilityState: r.visibilityState,
          updatedAt: r.updatedAt,
          active:
            isRecurringActive(r) &&
            !/archiv/i.test(r.status ?? "") &&
            !deletedClients.has(r.clientSourceId ?? ""),
          netShare: 1,
          eventsKey: null,
          // A retainer's "Number of invoices" lives in its raw JSON, as the retainer engine reads
          // it (src/server/recurring/retainers.ts).
          ...retainerOccurrences(r.rawJson),
          href: "/retainers",
        })),
      ];
      // The Clients filter (FreshBooks: All Clients, or the clients chosen).
      const all = ofChosenClients(sources);
      const shareOf = new Map(all.map((p) => [p.sourceId, p.netShare]));
      const annualOf = (sourceId: string, s: { amount: string | null; frequency: string | null }) =>
        Math.round(
          toMinor(n(s.amount)) * (shareOf.get(sourceId) ?? 1) * occurrencesPerYear(s.frequency),
        );
      const profiles = all.filter(
        (p) =>
          p.active &&
          inCurrency(p.currencyCode) &&
          // A profile counts when it was created on or before the end of the period.
          (!p.createDate || p.createDate.slice(0, 10) <= period.end),
      );
      const current = new Set(profiles.map((p) => p.sourceId));
      /**
       * Each running source's upcoming issue dates up to `until`, from its next issue date, ending
       * when a template's remaining invoices run out (#972: a template set to stop after 12 invoices
       * that has made 10 has two to go).
       */
      const upcomingDates = (p: Source, until: string): string[] => {
        if (!current.has(p.sourceId) || !p.nextDate) return [];
        const remaining =
          p.totalOccurrences > 0 ? Math.max(0, p.totalOccurrences - p.occurrences) : Infinity;
        const anchorDay = scheduleAnchorDay({ nextDate: p.nextDate, frequency: p.frequency });
        const out: string[] = [];
        let next: string | null = p.nextDate.slice(0, 10);
        while (next && next <= until && out.length < remaining && out.length < 1000) {
          out.push(next);
          next = nextIssueDate(next, p.frequency, anchorDay);
        }
        return out;
      };
      /**
       * When a template with a set number of invoices stops counting as recurring revenue: one
       * interval after its last invoice (the period that invoice pays for). Null when it has no end.
       */
      const projectionEnd = (p: Source): string | null => {
        if (!current.has(p.sourceId) || p.totalOccurrences <= 0 || !p.nextDate) return null;
        const remaining = p.totalOccurrences - p.occurrences;
        // None left: it stops at its next issue date, with no further interval to count.
        if (remaining <= 0) return p.nextDate.slice(0, 10);
        const anchorDay = scheduleAnchorDay({ nextDate: p.nextDate, frequency: p.frequency });
        let last: string | null = p.nextDate.slice(0, 10);
        for (let i = 1; i < remaining && last; i++)
          last = nextIssueDate(last, p.frequency, anchorDay);
        return last ? nextIssueDate(last, p.frequency, anchorDay) : null;
      };
      // MRR at each month end of the period (#635), from each template's history. Months after
      // today are projected from the templates and retainers running today (#972), until a
      // template's last invoice has run its course.
      const months = monthEnds(period.start, period.end);
      const events = months.length ? loadRecurringEvents(db) : new Map();
      const monthlyByProfile = new Map<string, number[]>();
      let projectionStops = false;
      for (const p of all) {
        const deletedAt = deletedClientSince.get(p.clientSourceId ?? "");
        const timeline = recurringTimeline(
          {
            ...p,
            // Stopped when its client was deleted, not at the template's own last edit.
            ...(deletedAt && isRecurringActive(p)
              ? { updatedAt: deletedAt > (p.updatedAt ?? "") ? deletedAt : p.updatedAt }
              : {}),
          },
          (p.eventsKey && events.get(p.eventsKey)) || [],
          today,
        );
        const ends = projectionEnd(p);
        const annual = statesAt(timeline, months).map((st, i) => {
          if (!st || !st.active || !inCurrency(st.currencyCode)) return 0;
          if (ends && months[i] > today && months[i] >= ends) {
            projectionStops = true;
            return 0;
          }
          return annualOf(p.sourceId, st);
        });
        if (annual.some((a) => a !== 0)) monthlyByProfile.set(p.sourceId, annual);
      }
      const monthTotals = months.map(() => 0);
      for (const annual of monthlyByProfile.values())
        annual.forEach((a, i) => (monthTotals[i] += a));
      // Details looks ahead (FreshBooks' Recurring Revenue Details): from this month on, each month
      // column is what the templates and retainers are scheduled to invoice in it, before tax.
      // Earlier months keep their MRR history.
      const thisMonth = today.slice(0, 7);
      const scheduledMonth = (m: string) => isDetails && m.slice(0, 7) >= thisMonth;
      // Non-recurring ("Other") revenue (#994): pre-tax amount of issued (non-draft) invoices
      // dated in elapsed/current months of the period that didn't come from a recurring template
      // or retainer. Future projected months include no Other revenue.
      const otherMonthTotals = months.map(() => 0);
      const otherByClient = new Map<
        string,
        {
          clientId: string | null;
          fallbackName?: string;
          count: number;
          totalMinor: number;
          months: number[];
        }
      >();
      if (!isDetails && months.some((m) => m.slice(0, 7) <= thisMonth)) {
        const monthIdx = new Map(months.map((m, i) => [m.slice(0, 7), i]));
        const candidates = ofChosenClients(getInvoiceData().invoices).filter(
          (inv) =>
            isReceivableInvoice(inv) &&
            inv.currencyCode === currency &&
            inRange(inv.createDate, period.start, period.end) &&
            inv.createDate!.slice(0, 7) <= thisMonth &&
            monthIdx.has(inv.createDate!.slice(0, 7)),
        );
        if (candidates.length > 0) {
          const recurringInvoiceIds = new Set<string>();
          for (const r of db
            .select({ invoiceSourceId: recurringRuns.invoiceSourceId })
            .from(recurringRuns)
            .where(sql`${recurringRuns.invoiceSourceId} IS NOT NULL`)
            .all()) {
            if (r.invoiceSourceId) recurringInvoiceIds.add(r.invoiceSourceId);
          }
          for (const r of db
            .select({ invoiceSourceId: retainerPeriods.invoiceSourceId })
            .from(retainerPeriods)
            .where(sql`${retainerPeriods.invoiceSourceId} IS NOT NULL`)
            .all()) {
            if (r.invoiceSourceId) recurringInvoiceIds.add(r.invoiceSourceId);
          }
          const rawLink = (path: string) =>
            sql`(coalesce(trim(cast(json_extract(${invoices.rawJson}, ${path}) as text)), '') NOT IN ('', '0'))`;
          for (const r of db
            .select({ sourceId: invoices.sourceId })
            .from(invoices)
            .where(
              sql`(${invoices.parentId} IS NOT NULL AND trim(${invoices.parentId}) NOT IN ('', '0'))
                OR (json_valid(${invoices.rawJson}) AND (
                  ${rawLink("$.recurring_profile_source_id")}
                  OR ${rawLink("$.retainer_id")}
                  OR ${rawLink("$.retainer_source_id")}
                ))`,
            )
            .all()) {
            recurringInvoiceIds.add(r.sourceId);
          }
          for (const inv of candidates) {
            if (recurringInvoiceIds.has(inv.sourceId)) continue;
            const netMinor = toMinor(invoiceIncome(inv));
            if (netMinor === 0) continue;
            const idx = monthIdx.get(inv.createDate!.slice(0, 7))!;
            const key =
              inv.clientSourceId ??
              `name:${clientName(inv.clientSourceId, inv.clientFallbackName)}`;
            const cur = otherByClient.get(key) ?? {
              clientId: inv.clientSourceId,
              fallbackName: inv.clientFallbackName,
              count: 0,
              totalMinor: 0,
              months: months.map(() => 0),
            };
            cur.count += 1;
            cur.totalMinor += netMinor;
            cur.months[idx] += netMinor;
            otherByClient.set(key, cur);
            otherMonthTotals[idx] += netMinor;
          }
        }
      }
      const otherClients = Array.from(otherByClient.values())
        .filter((c) => c.months.some((v) => v !== 0))
        .sort(
          (a, b) =>
            b.totalMinor - a.totalMinor ||
            clientName(a.clientId, a.fallbackName).localeCompare(
              clientName(b.clientId, b.fallbackName),
            ),
        );
      const hasOther = otherClients.length > 0;
      // Details shows its month even for one month from today (This Month (From Today)).
      // Annual shows its month column when there are multiple months or Other revenue in the month.
      const showMonths =
        months.length > 1 || months.some(scheduledMonth) || (!isDetails && hasOther);
      const showOtherSection = !isDetails && showMonths;
      const scheduleFrom = period.start > today ? period.start : today;
      const scheduledByProfile = new Map<string, Map<string, number>>();
      if (showMonths && months.some(scheduledMonth))
        for (const p of profiles) {
          const perInvoice = Math.round(toMinor(n(p.amount)) * p.netShare);
          const byMonth = new Map<string, number>();
          for (const d of upcomingDates(p, period.end)) {
            if (d < scheduleFrom) continue;
            byMonth.set(d.slice(0, 7), (byMonth.get(d.slice(0, 7)) ?? 0) + perInvoice);
          }
          scheduledByProfile.set(p.sourceId, byMonth);
        }
      const scheduledTotals = new Map<string, number>();
      for (const byMonth of scheduledByProfile.values())
        for (const [m, v] of byMonth) scheduledTotals.set(m, (scheduledTotals.get(m) ?? 0) + v);
      const monthCells = (annual: number[] | undefined, scheduled?: Map<string, number>) =>
        showMonths
          ? months.map((m, i) =>
              scheduledMonth(m)
                ? fromMinor(scheduled?.get(m.slice(0, 7)) ?? 0)
                : fromMinor(Math.round((annual?.[i] ?? 0) / 12)),
            )
          : [];
      const otherMonthCells = (vals: number[]) => (showMonths ? vals.map(fromMinor) : []);
      const emptyMonths = showMonths ? months.map(() => "") : [];
      const blanks = (count: number) => Array.from({ length: count }, () => "");

      const rows: ReportRow[] = [];
      let annualMinor = 0;
      // Templates that billed in the period's months but don't now (stopped, paused, deleted).
      const past = all.filter((p) => !current.has(p.sourceId) && monthlyByProfile.has(p.sourceId));
      if (isDetails) {
        for (const p of [...profiles, ...(showMonths ? past : [])]) {
          const active = current.has(p.sourceId);
          const perYear = active ? occurrencesPerYear(p.frequency) : 0;
          const amt = roundAmount(n(p.amount) * p.netShare);
          annualMinor += active ? annualOf(p.sourceId, p) : 0;
          const remaining =
            p.totalOccurrences > 0 ? Math.max(0, p.totalOccurrences - p.occurrences) : null;
          const status =
            p.visibilityState === 1
              ? "Deleted"
              : deletedClients.has(p.clientSourceId ?? "")
                ? "Client deleted"
                : active && remaining !== null && remaining > 0
                  ? `${p.status || "active"} (${remaining} left)`
                  : p.status || (active ? "active" : "—");
          rows.push({
            label: clientName(p.clientSourceId),
            cells: [
              p.label,
              frequencyLabel(p.frequency),
              active ? p.nextDate || "—" : "—",
              amt,
              roundAmount((amt * perYear) / 12),
              roundAmount(amt * perYear),
              status,
              ...monthCells(monthlyByProfile.get(p.sourceId), scheduledByProfile.get(p.sourceId)),
            ],
            kind: "line",
            ...(p.visibilityState === 1 ? {} : { clickable: true, href: p.href }),
          });
        }
      } else {
        if (showOtherSection) {
          rows.push({
            label: "Recurring Revenue",
            cells: [...blanks(3), ...emptyMonths],
            kind: "section",
          });
        }
        // Annual: one row per client, its templates' and retainers' revenue.
        const byClient = new Map<
          string,
          { clientId: string | null; count: number; annualMinor: number; months: number[] }
        >();
        const entry = (p: Source) => {
          const key = p.clientSourceId ?? `name:${clientName(p.clientSourceId)}`;
          const cur = byClient.get(key) ?? {
            clientId: p.clientSourceId,
            count: 0,
            annualMinor: 0,
            months: months.map(() => 0),
          };
          byClient.set(key, cur);
          return cur;
        };
        for (const p of profiles) {
          const cur = entry(p);
          cur.count += 1;
          cur.annualMinor += annualOf(p.sourceId, p);
        }
        if (showMonths)
          for (const p of all) {
            const annual = monthlyByProfile.get(p.sourceId);
            if (!annual) continue;
            const cur = entry(p);
            annual.forEach((a, i) => (cur.months[i] += a));
          }
        for (const c of Array.from(byClient.values()).sort(
          (a, b) =>
            b.annualMinor - a.annualMinor || (b.months.at(-1) ?? 0) - (a.months.at(-1) ?? 0),
        )) {
          annualMinor += c.annualMinor;
          const deleted = c.clientId ? deletedClients.has(c.clientId) : true;
          rows.push({
            label: clientName(c.clientId),
            cells: [
              `${c.count} profile${c.count === 1 ? "" : "s"}`,
              fromMinor(Math.round(c.annualMinor / 12)),
              fromMinor(c.annualMinor),
              ...monthCells(c.months),
            ],
            kind: "line",
            ...(deleted ? {} : { clickable: true, href: `/clients/${c.clientId}` }),
          });
        }
      }
      // Details: Client, Profile, Frequency, Next Issue, Amount per Invoice, Monthly, Annualized,
      // Status. Annual: Client, Profiles, Monthly, Annualized. Then the months.
      const hasRecurringRows = rows.some((r) => r.kind === "line");
      if (!hasRecurringRows)
        rows.push({
          label: "No active recurring invoice profiles in this currency",
          cells: [...blanks(isDetails ? 7 : 3), ...emptyMonths],
          kind: "line",
          pinned: true,
        });
      const totals = [fromMinor(Math.round(annualMinor / 12)), fromMinor(annualMinor)];
      if (showOtherSection) {
        rows.push({
          label: "Total Recurring Revenue",
          cells: ["", ...totals, ...monthCells(monthTotals)],
          kind: "subtotal",
        });
        rows.push({
          label: "Other",
          cells: [...blanks(3), ...emptyMonths],
          kind: "section",
        });
        for (const c of otherClients) {
          const deleted = c.clientId ? deletedClients.has(c.clientId) : true;
          rows.push({
            label: clientName(c.clientId, c.fallbackName),
            cells: [
              `${c.count} invoice${c.count === 1 ? "" : "s"}`,
              "",
              "",
              ...otherMonthCells(c.months),
            ],
            kind: "line",
            ...(deleted ? {} : { clickable: true, href: `/clients/${c.clientId}` }),
          });
        }
        rows.push({
          label: "Total Other",
          cells: ["", "", "", ...otherMonthCells(otherMonthTotals)],
          kind: "subtotal",
        });
        rows.push({
          label: `Total Revenue (${currency})`,
          cells: [
            "",
            ...totals,
            ...months.map((_, i) =>
              fromMinor(Math.round((monthTotals[i] ?? 0) / 12) + otherMonthTotals[i]),
            ),
          ],
          kind: "total",
          currencySuffix: true,
          pinned: true,
        });
      } else {
        rows.push({
          label: `Total Recurring Revenue (${currency})`,
          cells: isDetails
            ? [...blanks(4), ...totals, "", ...monthCells(monthTotals, scheduledTotals)]
            : ["", ...totals, ...monthCells(monthTotals)],
          kind: "total",
          currencySuffix: true,
          pinned: true,
        });
      }
      const monthColumns: ReportColumn[] = showMonths
        ? months.map((m) =>
            scheduledMonth(m)
              ? { key: `due-${m.slice(0, 7)}`, label: monthLabel(m), num: true }
              : { key: `mrr-${m.slice(0, 7)}`, label: `MRR ${monthLabel(m)}`, num: true },
          )
        : [];
      return {
        ...base,
        title: isDetails ? "Recurring Revenue Details" : "Recurring Revenue Annual",
        subtitle: `Active recurring invoice profiles as of ${humanDate(period.end, locale)} (${currency})`,
        columns: isDetails
          ? [
              { key: "client", label: "Client" },
              { key: "profile", label: "Profile" },
              { key: "freq", label: "Frequency" },
              { key: "next", label: "Next Issue" },
              { key: "amount", label: "Amount per Invoice", num: true },
              { key: "mrr", label: "Monthly", num: true },
              { key: "arr", label: "Annualized", num: true },
              { key: "status", label: "Status" },
              ...monthColumns,
            ]
          : [
              { key: "client", label: "Client" },
              { key: "profile", label: "Profiles" },
              { key: "mrr", label: "Monthly", num: true },
              { key: "arr", label: "Annualized", num: true },
              ...monthColumns,
            ],
        rows,
        // MRR at each month end (the dashboard's chart), in the report's currency.
        mrrByMonth: months.map((end, i) => ({
          month: end.slice(0, 7),
          end,
          label: monthLabel(end),
          mrr: fromMinor(Math.round(monthTotals[i] / 12)),
        })),
        footnotes: [
          "Annualized revenue is each active template's and retainer's invoice amount before sales tax, multiplied by how often it is issued in a year.",
          ...(showMonths && months.some((m) => !scheduledMonth(m))
            ? [
                "MRR columns are MRR at each month end, from when each template started, changed, paused or stopped. Templates from before this history was kept count from their create date at their current amount.",
                ...(months.some((m) => !scheduledMonth(m) && m.slice(0, 7) > thisMonth)
                  ? [
                      "Months after this one are projected from the templates and retainers running today, at their current amounts.",
                    ]
                  : []),
              ]
            : []),
          ...(showOtherSection
            ? [
                "Other revenue is issued (non-draft) invoices before sales tax that were not created by a recurring template or retainer, grouped by issue month through the current month. Future projected months include no other revenue.",
              ]
            : []),
          ...(isDetails && showMonths && months.some(scheduledMonth)
            ? [
                `From ${humanDate(scheduleFrom, locale)}, each month shows the invoices the templates and retainers are scheduled to issue in it, before sales tax.`,
              ]
            : []),
          ...(projectionStops || (isDetails && profiles.some((p) => p.totalOccurrences > 0))
            ? [
                "A template set to stop after a number of invoices stops counting once its last one has been issued and its period has passed.",
              ]
            : []),
        ],
      };
    }

    case "bank-reconciliation":
    case "bank-reconciliation-summary": {
      // One section per bank account (QA round 2): each account's transactions under its own
      // name. Bank transactions store money out as positive (as bank feeds send it), so amounts
      // are shown the other way round: deposits positive, withdrawals negative.
      const conns = db.select().from(bankConnections).all();
      const txs = db.select().from(bankTransactions).all();
      const activeTxs = txs.filter(
        (t) =>
          (t.currencyCode || baseCurrency).toUpperCase() === currency &&
          inRange(t.date, period.start, period.end),
      );
      const shown = (t: (typeof activeTxs)[number]) => -n(t.amount);

      // Matched to an expense, or to a payment / other income / bill payment, or marked as a
      // transfer, owner's equity or loan (bank_transaction_matches).
      const otherMatches = new Map(
        db
          .select({
            bankTransactionSourceId: bankTransactionMatches.bankTransactionSourceId,
            matchType: bankTransactionMatches.matchType,
          })
          .from(bankTransactionMatches)
          .where(validBankMatch(db))
          .all()
          .map((m) => [m.bankTransactionSourceId, m.matchType]),
      );
      const expenseById = new Map(
        db
          .select({
            sourceId: expenses.sourceId,
            vendor: expenses.vendor,
            date: expenses.date,
            amount: expenses.amount,
          })
          .from(expenses)
          .all()
          .map((e) => [e.sourceId, e]),
      );
      const isMatched = (t: (typeof activeTxs)[number]) =>
        Boolean(t.matchedExpenseSourceId) || otherMatches.has(t.sourceId);
      const matchLabel = (t: (typeof activeTxs)[number]) => {
        if (t.matchedExpenseSourceId) {
          const e = expenseById.get(t.matchedExpenseSourceId);
          const what = e ? [e.vendor, (e.date ?? "").slice(0, 10)].filter(Boolean).join(", ") : "";
          return what ? `Matched (expense: ${what})` : "Matched (expense)";
        }
        if (!otherMatches.has(t.sourceId)) return "Unmatched";
        // The record it matches, by name (QA round 3): "Matched (bill payment: Example Landlord,
        // Bill #RENT-01)", "Matched (payment: Acme Inc., Invoice #12)", "Matched (transfer)".
        const kind = (otherMatches.get(t.sourceId) ?? "").replaceAll("_", " ");
        const label = transactionMatch(db, t, baseCurrency)?.label ?? "";
        if (otherMatches.get(t.sourceId) === MULTIPLE_MATCH) return `Matched (${label})`;
        // A transfer recorded with both sides names the other account: "Transfer to Savings".
        if (/^Transfer (to|from) /.test(label))
          return `Matched (${label.toLowerCase().slice(0, 1)}${label.slice(1)})`;
        const at = label.indexOf(" — ");
        return at > 0 ? `Matched (${kind}: ${label.slice(at + 3)})` : `Matched (${kind})`;
      };
      const connName = (c: (typeof conns)[number]) =>
        [c.institutionName, c.accountName, c.accountMask ? `•••• ${c.accountMask}` : ""]
          .filter(Boolean)
          .join(" · ") || "Bank account";

      // The accounts with transactions in this currency in the range, in the order they were
      // added: an account with no activity (a disconnected or unused one) is left out (QA round 3).
      const connById = new Map(conns.map((c) => [c.sourceId, c]));
      // Finished statement reconciliations (#963), of this currency's accounts, whose statement
      // ends in the period: each with its ending balance, cleared balance and difference. The
      // transactions they cleared are marked "Cleared".
      const finished = db
        .select()
        .from(bankReconciliations)
        .all()
        .filter(
          (r) =>
            r.status === "completed" &&
            r.currencyCode.toUpperCase() === currency &&
            inRange(r.statementEndDate, period.start, period.end),
        )
        .sort((a, b) => a.statementEndDate.localeCompare(b.statementEndDate));
      const clearedBy = new Map<string, number[]>();
      const clearedTx = new Set<string>();
      // Only a finished reconciliation clears a transaction: one still in progress hasn't yet.
      const completedIds = new Set(
        db
          .select({ sourceId: bankReconciliations.sourceId, status: bankReconciliations.status })
          .from(bankReconciliations)
          .all()
          .filter((r) => r.status === "completed")
          .map((r) => r.sourceId),
      );
      for (const item of db.select().from(bankReconciliationItems).all()) {
        if (!completedIds.has(item.reconciliationSourceId)) continue;
        clearedTx.add(item.bankTransactionSourceId);
        const list = clearedBy.get(item.reconciliationSourceId);
        if (list) list.push(item.amountMinor);
        else clearedBy.set(item.reconciliationSourceId, [item.amountMinor]);
      }
      const recDecimals = moneyDecimals(currency);
      const recMoney = (minor: number) => `${formatMinor(minor, recDecimals)} ${currency}`;
      const reconciliationRows = (connId: string): ReportRow[] =>
        finished
          .filter((r) => r.bankConnectionSourceId === connId)
          .map((r) => {
            const conn = connById.get(connId);
            const cleared = clearedBy.get(r.sourceId) ?? [];
            const m = reconciliationMath({
              openingMinor: r.openingBalanceMinor,
              endingMinor: r.endingBalanceMinor,
              clearedAmountsMinor: cleared,
              creditAccount: conn ? isCreditAccount(conn.accountType, conn.rawJson) : false,
            });
            return {
              label: `Reconciled: statement ending ${humanDate(r.statementEndDate, locale)}`,
              cells: [
                `Statement ending balance ${recMoney(r.endingBalanceMinor)} · cleared balance ${recMoney(m.clearedBalanceMinor)} · ${txCount(cleared.length)} cleared`,
                m.differenceMinor === 0
                  ? "Reconciled"
                  : `Reconciled (difference ${recMoney(m.differenceMinor)})`,
                "",
                "",
              ],
              kind: "line" as const,
              indent: true,
              indentLevel: 1 as const,
              pinned: true,
            };
          });
      const groups = new Map<string, { label: string; txs: typeof activeTxs }>();
      const active = new Set([
        ...activeTxs.map((t) => t.bankConnectionSourceId ?? ""),
        ...finished.map((r) => r.bankConnectionSourceId),
      ]);
      for (const c of conns)
        if (active.has(c.sourceId)) groups.set(c.sourceId, { label: connName(c), txs: [] });
      for (const t of activeTxs) {
        const key = t.bankConnectionSourceId ?? "";
        let g = groups.get(key);
        if (!g) {
          const c = connById.get(key);
          g = { label: c ? connName(c) : "Other bank transactions", txs: [] };
          groups.set(key, g);
        }
        g.txs.push(t);
      }

      const rows: ReportRow[] = [];
      const totals = { matched: 0, unmatched: 0, moneyIn: 0, moneyOut: 0, count: 0 };
      for (const [groupId, g] of groups) {
        const matched = g.txs.filter(isMatched);
        const unmatched = g.txs.filter((t) => !isMatched(t));
        const matchedSum = sumMoney(matched.map(shown));
        const unmatchedSum = sumMoney(unmatched.map(shown));
        totals.matched = addMoney(totals.matched, matchedSum);
        totals.unmatched = addMoney(totals.unmatched, unmatchedSum);
        totals.count += g.txs.length;
        for (const t of g.txs) {
          const v = shown(t);
          if (v >= 0) totals.moneyIn = addMoney(totals.moneyIn, v);
          else totals.moneyOut = addMoney(totals.moneyOut, v);
        }
        rows.push(
          { label: g.label, cells: ["", "", "", ""], kind: "section" },
          {
            label: "Matched in the Books",
            cells: [txCount(matched.length), "Matched", matchedSum, 0],
            kind: "line",
            indent: true,
            indentLevel: 1,
            pinned: true,
          },
          {
            label: "Unmatched / Needs Review",
            cells: [txCount(unmatched.length), "Unmatched", 0, unmatchedSum],
            kind: "line",
            indent: true,
            indentLevel: 1,
            pinned: true,
          },
          ...reconciliationRows(groupId),
          ...[...g.txs]
            .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
            .slice(0, BANK_REC_ROW_LIMIT)
            .map((t) => ({
              label: t.date ?? "",
              cells: [
                t.merchant || t.description || "Bank Transaction",
                clearedTx.has(t.sourceId) ? `${matchLabel(t)} · Cleared` : matchLabel(t),
                isMatched(t) ? shown(t) : 0,
                isMatched(t) ? 0 : shown(t),
              ],
              kind: "line" as const,
              indent: true,
              indentLevel: 2 as const,
            })),
          // Say so when an account's list is cut short (#378); the totals cover every transaction.
          ...(g.txs.length > BANK_REC_ROW_LIMIT
            ? [
                {
                  label: `Showing the latest ${BANK_REC_ROW_LIMIT} of ${g.txs.length} transactions`,
                  cells: ["", "", "", ""],
                  kind: "line" as const,
                  indent: true,
                  indentLevel: 2 as const,
                  pinned: true,
                },
              ]
            : []),
          {
            label: `Total ${g.label} (${currency})`,
            cells: [`${g.txs.length} total`, "", matchedSum, unmatchedSum],
            kind: "subtotal",
          },
        );
      }
      rows.push({
        label: `Total Bank Transactions (${currency})`,
        cells: [`${totals.count} total`, "", totals.matched, totals.unmatched],
        kind: "total",
        currencySuffix: true,
      });

      const accountsLabel =
        groups.size === 0
          ? conns.length
            ? "Bank accounts"
            : "No bank accounts connected"
          : groups.size === 1
            ? [...groups.values()][0].label
            : `${groups.size} bank accounts`;

      return {
        ...base,
        title: "Bank Reconciliation Summary",
        subtitle: `${accountsLabel} — ${currency}${activeTxs.length === 0 ? " · No bank transactions in this period" : ""}`,
        columns: [
          { key: "date", label: "Date / Category" },
          { key: "merchant", label: "Merchant / Description" },
          { key: "status", label: "Status" },
          { key: "matched", label: "Matched Amount", num: true },
          { key: "unmatched", label: "Unmatched Amount", num: true },
        ],
        rows,
        summaryCards: [
          { label: "Money In", value: totals.moneyIn, isMoney: true },
          { label: "Money Out", value: totals.moneyOut, isMoney: true },
          { label: "Matched in Books", value: totals.matched, isMoney: true },
          { label: "Unmatched Balance", value: totals.unmatched, isMoney: true },
          { label: "Reconciliations Finished", value: finished.length },
          ...(finished.length
            ? [{ label: "Reconciled Through", value: finished.at(-1)!.statementEndDate }]
            : []),
        ],
        footnotes: [
          "Deposits are positive and withdrawals negative. Each bank account is listed on its own; accounts with no transactions in these dates are left out.",
          "Reconciled rows are the statement reconciliations finished for statements ending in these dates (Bank Connections → Reconcile). Cleared marks a transaction a finished reconciliation ticked off.",
        ],
      };
    }

    case "audit-log": {
      // Only the period's events (the audit trail is kept for years): a day either side for the
      // timezone, then each one is placed exactly below. "~" sorts after any time on the last day.
      // Read newest first, a page at a time: only the events shown are parsed (years of a busy
      // business's audit trail is tens of thousands of events); the rest are only counted.
      const recordFilterEarly = auditRecordFilter(params.record);
      // FreshBooks' filters (#976): User (or Your Changes), Client, Change Type, Entry Type and
      // Entry Number. Events of an entry type whose module the member lacks are never listed.
      const auditTeam = teamMemberIndex(db);
      const userParam = (params.user ?? "").trim();
      const onlyUser =
        userParam === "me" ? (options.currentUserSourceId ?? "\u0000") : userParam || null;
      const onlyClients = new Set(
        (params.clients ?? "")
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      );
      const onlyChange =
        AUDIT_CHANGE_TYPES.find((c) => c.value === params.changeType)?.value ?? null;
      const onlyEntry = AUDIT_ENTRY_TYPES.find((e) => e.value === params.entryType)?.value ?? null;
      const entryNumber = (params.entryNumber ?? "").trim().toLowerCase();
      // The entry types the member may see (their modules); an unmapped event is hidden from a
      // limited role (#1012 review). Left out in SQL below, so paging stays fast.
      const visibleTypes = options.modules ? auditVisibleEntryTypes(options.modules) : null;
      const limitedTypes =
        visibleTypes && visibleTypes.size < AUDIT_ENTRY_TYPES.length ? visibleTypes : null;
      const filtered = Boolean(
        onlyUser || onlyClients.size || onlyChange || onlyEntry || entryNumber,
      );
      const records = auditRecordLookup(db);
      // A later page (cursor paging): only events older than where the last page ended.
      const cursor = decodeAuditCursor(params.cursor);
      const afterCursor = (at: number, key: string) =>
        !cursor || at < cursor.at || (at === cursor.at && key < cursor.key);
      const cursorDay = cursor ? new Date(cursor.at).toISOString().slice(0, 10) : "";
      const eventsWhere = and(
        sql`${appEvents.receivedAt} >= ${shiftIsoDate(period.start, -1)} and ${appEvents.receivedAt} <= ${`${shiftIsoDate(period.end, 1)}~`}`,
        cursorDay ? sql`${appEvents.receivedAt} <= ${`${shiftIsoDate(cursorDay, 1)}~`}` : undefined,
        // One record: its own changes and actions on it (a superset; matched exactly below).
        recordFilterEarly
          ? sql`(cast(json_extract(${appEvents.payloadJson}, '$.audit.sourceId') as text) = ${recordFilterEarly.sourceId} or cast(json_extract(${appEvents.payloadJson}, '$.sourceId') as text) = ${recordFilterEarly.sourceId})`
          : undefined,
        // Only the event types of entry types the member may see: the first part of the type,
        // after an automatic audit's "audit." (each is matched exactly again below).
        limitedTypes
          ? inJsonArray(
              sql`substr(lower(case when ${appEvents.type} like 'audit.%' then substr(${appEvents.type}, 7) else ${appEvents.type} end), 1, instr(lower(case when ${appEvents.type} like 'audit.%' then substr(${appEvents.type}, 7) else ${appEvents.type} end) || '.', '.') - 1)`,
              auditPrefixesOf(limitedTypes),
            )
          : undefined,
      );
      /** Events from `offset` on in the period (by the business's calendar), without parsing them. */
      const countAuditEventsFrom = (offset: number): number => {
        const from = localMidnightUtc(period.start, auditTimeZone);
        const to = localMidnightUtc(shiftIsoDate(period.end, 1), auditTimeZone);
        let n = 0;
        for (const r of db
          .select({ id: appEvents.id, receivedAt: appEvents.receivedAt })
          .from(appEvents)
          .where(eventsWhere)
          .orderBy(desc(appEvents.receivedAt), desc(appEvents.id))
          .limit(1_000_000_000)
          .offset(offset)
          .all()) {
          const at = utcInstant(r.receivedAt ?? "");
          if (at !== null && at >= from && at < to && afterCursor(at, eventKey(r.id))) n += 1;
        }
        return n;
      };
      const eventPage = (offset: number) =>
        db
          .select()
          .from(appEvents)
          .where(eventsWhere)
          .orderBy(desc(appEvents.receivedAt), desc(appEvents.id))
          .limit(AUDIT_EVENT_PAGE)
          .offset(offset)
          .all();
      const ests = db
        .select({
          sourceId: estimates.sourceId,
          auditLogsJson: estimates.auditLogsJson,
          currencyCode: estimates.currencyCode,
          estimateNumber: estimates.estimateNumber,
          organization: estimates.organization,
          status: estimates.status,
          updatedAt: estimates.updatedAt,
        })
        .from(estimates)
        .all();
      const names = userNames(db);
      const auditTimeZone = loadReportBusinessInfo(db).timezone || "UTC";

      type AuditItem = {
        /** The moment it happened (ms), for sorting: every row's time is shown in one timezone. */
        at: number;
        /** Orders items of the same moment (newest first), and marks where a page ends. */
        key: string;
        action: string;
        changeType: AuditChangeType;
        entryType: AuditEntryType;
        /** The record's number (an invoice's number), else its id; "" for no record. */
        entryNumber: string;
        href?: string;
        actor: string;
        details: string;
      };
      /** The record an event is about, and whether the filters keep it. */
      const describeEntry = (
        entryType: AuditEntryType,
        sourceId: string,
        changes: Array<{ field: string; from: unknown; to: unknown }> = [],
        resource = "",
      ) => records.find(entryType, sourceId, changes, resource);
      const keep = (item: {
        entryType: AuditEntryType;
        changeType: AuditChangeType;
        entryNumber: string;
        clientId: string;
        userId: string | null;
      }) => {
        if (visibleTypes && !visibleTypes.has(item.entryType)) return false;
        if (onlyEntry && item.entryType !== onlyEntry) return false;
        if (onlyChange && item.changeType !== onlyChange) return false;
        if (onlyClients.size && !onlyClients.has(item.clientId)) return false;
        // The number shown: a document's own number, else the record's id.
        if (entryNumber && item.entryNumber.toLowerCase() !== entryNumber) return false;
        if (onlyUser && auditTeam.memberIdOf(item.userId) !== auditTeam.memberIdOf(onlyUser))
          return false;
        return true;
      };
      const items: AuditItem[] = [];
      // In the business's timezone, like the record history (#171), and only the chosen period.
      const inAuditPeriod = (when: string) => {
        const at = utcInstant(when);
        if (at === null) return false;
        const day = localDateTimeISO(new Date(at), auditTimeZone).slice(0, 10);
        return day >= period.start && day <= period.end;
      };
      const push = (when: string, key: string, item: Omit<AuditItem, "at" | "key">) => {
        if (!inAuditPeriod(when)) return;
        const at = utcInstant(when)!;
        if (!afterCursor(at, key)) return;
        items.push({ at, key, ...item });
      };

      // One record only (FreshBooks: an invoice's More Actions → View Audit Log).
      const recordFilter = recordFilterEarly;
      const forRecord = (resource: string, sourceId: unknown) =>
        !recordFilter ||
        (resource === recordFilter.resource && String(sourceId) === recordFilter.sourceId);

      // Newest first, so events in the same second keep their order after the (stable) sort below.
      let eventItems = 0;
      let uncounted = 0;
      for (let offset = 0; ; offset += AUDIT_EVENT_PAGE) {
        const page = eventPage(offset);
        if (page.length === 0) break;
        if (eventItems >= AUDIT_LOG_MAX_ROWS && !recordFilter && !filtered) {
          // The rest are older than every event shown: only counted, by their time.
          uncounted += countAuditEventsFrom(offset);
          break;
        }
        for (const ev of page) {
          const actor = eventActor(ev.payloadJson, names);
          // A change to a financial record (#171): what kind, and each field's old and new value.
          const audit = readAudit(ev.payloadJson);
          if (recordFilter) {
            // Its own changes, and actions on it (say a reminder sent: "invoices.send_reminder").
            const p = isRecord(ev.payloadJson) ? ev.payloadJson : {};
            const matches = audit
              ? forRecord(audit.resource, audit.sourceId)
              : ev.type.startsWith(`${recordFilter.resource}.`) &&
                forRecord(recordFilter.resource, p.sourceId);
            if (!matches) continue;
          }
          const payload = isRecord(ev.payloadJson) ? ev.payloadJson : {};
          const userId = typeof payload.userSourceId === "string" ? payload.userSourceId : null;
          if (audit) {
            const entryType = auditEntryType(audit.resource);
            const changeType = auditChangeType(ev.type, audit);
            const entry = describeEntry(
              entryType,
              String(audit.sourceId),
              audit.changes,
              audit.resource,
            );
            if (!keep({ entryType, changeType, ...entry, userId })) continue;
            push(ev.receivedAt ?? "", eventKey(ev.id), {
              action: ev.type,
              changeType,
              entryType,
              entryNumber: entry.entryNumber,
              href: entry.href,
              actor,
              details: describeAudit(audit),
            });
            continue;
          }
          const entryType = auditEntryType(ev.type);
          const changeType = auditChangeType(ev.type);
          // The record's id under its own key (invoice.paid's invoiceSourceId…), else `sourceId`;
          // a bank transaction event's `sourceId` is the matched record's, not a bank account's.
          const idText = (v: unknown) =>
            typeof v === "string" || typeof v === "number" ? String(v) : "";
          const ownKey = AUDIT_ID_KEYS[entryType];
          const sourceId =
            (ownKey ? idText(payload[ownKey]) : "") ||
            (ev.type.startsWith("banking.transaction.") ? "" : idText(payload.sourceId));
          const entry = describeEntry(entryType, sourceId);
          // An event about a client's record says which client: the record's, else the client,
          // invoice, estimate or project it names (#1012 review).
          const clientId =
            entry.clientId ||
            idText(payload.clientSourceId) ||
            records.find("invoice", idText(payload.invoiceSourceId)).clientId ||
            records.find("estimate", idText(payload.estimateSourceId)).clientId ||
            records.find("project", idText(payload.projectSourceId)).clientId;
          // An email event needs the module of the email's document, as Sent Emails does (an
          // estimate's email needs Estimates, not just Invoices).
          if (
            entryType === "email" &&
            limitedTypes &&
            !sentEmailModuleAllows(idText(payload.entityType) || "custom", options.modules ?? {})
          )
            continue;
          // A merge is the deleted duplicate's event too.
          const mergedId = idText(payload.mergedClientSourceId);
          if (
            !keep({ entryType, changeType, ...entry, clientId, userId }) &&
            !(mergedId && keep({ entryType, changeType, ...entry, clientId: mergedId, userId }))
          )
            continue;
          // Readable "Field: before → after" (or "Label: value") instead of the raw payload.
          const details = describeEventPayload(ev.payloadJson);
          push(ev.receivedAt ?? "", eventKey(ev.id), {
            action: ev.type,
            changeType,
            entryType,
            entryNumber: entry.entryNumber,
            href: entry.href,
            actor,
            details,
          });
        }
        eventItems = items.length;
        if (page.length < AUDIT_EVENT_PAGE) break;
      }

      // An estimate's own history, as imported from FreshBooks. Entries Freshbos wrote itself (they
      // carry `createdAt`, or `via` for a client accepting in the portal) are already app events
      // above, so they'd show twice.
      for (const est of ests) {
        if (!forRecord("estimates", est.sourceId)) continue;
        const logs = Array.isArray(est.auditLogsJson)
          ? (est.auditLogsJson as Array<Record<string, unknown>>)
          : [];
        for (const [index, l] of logs.entries()) {
          if (l.createdAt !== undefined || l.via !== undefined) continue;
          const amtObj = (l.amount ?? {}) as Record<string, unknown>;
          const code = String(amtObj.code ?? l.currency_code ?? est.currencyCode ?? baseCurrency);
          const amt = n(amtObj.amount);
          const fbUser = l.acting_userid != null ? String(l.acting_userid) : "";
          const event = String(l.event ?? "Updated");
          const changeType: AuditChangeType = /creat/i.test(event)
            ? "create"
            : /delet/i.test(event)
              ? "delete"
              : /restor|undelet/i.test(event)
                ? "undelete"
                : /edit|updat/i.test(event)
                  ? "edit"
                  : "status";
          const entry = describeEntry("estimate", est.sourceId);
          // FreshBooks' own users aren't team members here: only "All" shows their changes.
          if (
            !keep({
              entryType: "estimate",
              changeType,
              ...entry,
              userId: onlyUser ? "\u0000" : null,
            })
          )
            continue;
          push(String(l.created_at ?? est.updatedAt ?? ""), `s:${est.sourceId}:${index}`, {
            action: `Estimate ${event}`,
            changeType,
            entryType: "estimate",
            entryNumber: entry.entryNumber,
            href: entry.href,
            actor: fbUser ? (names.get(fbUser) ?? `FreshBooks user #${fbUser}`) : "System",
            details: `Status: ${String(l.display_status ?? est.status)} · ${storedMoney(amt, code)} ${code}`,
          });
        }
      }

      items.sort((a, b) => b.at - a.at || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));

      const shown = items.slice(0, AUDIT_LOG_MAX_ROWS);
      const rows: ReportRow[] = shown.map((it) => ({
        label: localDateTimeISO(new Date(it.at), auditTimeZone),
        cells: [
          AUDIT_CHANGE_LABELS[it.changeType],
          AUDIT_ENTRY_LABELS[it.entryType],
          it.entryNumber || "—",
          it.actor,
          it.details,
          it.action,
        ],
        kind: "line",
        // The Entry Number opens the record (cell 2).
        ...(it.href ? { cellHrefs: [null, null, it.href, null, null, null] } : {}),
      }));
      // Events before this page (earlier pages), on it, and after it.
      const before = cursor?.n ?? 0;
      const total = before + items.length + uncounted;
      const fmt = (v: number) => v.toLocaleString("en-US");
      const last = shown.at(-1);
      const nextCursor =
        last && before + shown.length < total
          ? encodeAuditCursor({ n: before + shown.length, at: last.at, key: last.key })
          : undefined;
      const count =
        shown.length < total
          ? `events ${fmt(shown.length ? before + 1 : before)}–${fmt(before + shown.length)} of ${fmt(total)}, newest first`
          : `${fmt(total)} events recorded`;

      return {
        ...base,
        title: "Audit Log",
        subtitle: `System & Accounting Activity Log (${count}) · Times in ${auditTimeZone}`,
        ...(nextCursor ? { nextCursor } : {}),
        columns: [
          { key: "time", label: "Timestamp" },
          { key: "changeType", label: "Change Type", pill: true },
          { key: "entryType", label: "Entry Type" },
          { key: "entryNumber", label: "Entry Number" },
          { key: "actor", label: "User" },
          { key: "details", label: "Details" },
          { key: "action", label: "Event" },
        ],
        rows,
        // The User filter: Your Changes, or one team member.
        teamMembers: auditTeam.options(null),
        auditEntryTypes: auditEntryOptions(options.modules ?? null),
      };
    }

    default:
      return {
        ...base,
        title: titleFromType(type),
        subtitle: "This report has no data for the selected period.",
        columns: [{ key: "label", label: "" }],
        rows: [],
      };
  }
}

/** Time Entry Details' Group By choices (#975); none groups nothing. */
export const TIME_GROUPS = ["member", "client", "project", "service", "week"] as const;
/** Time Entry Details' Hours / Statuses choices (#975). */
export const TIME_STATUSES = ["billed", "unbilled", "non-billable"] as const;
const TIME_STATUS_LABELS: Record<(typeof TIME_STATUSES)[number], string> = {
  billed: "Billed",
  unbilled: "Unbilled",
  "non-billable": "Non-Billable",
};
/** Time Entry Details' Customize Report columns (#975), besides Total Billable. */
export const TIME_EXTRA_COLUMNS = ["rate", "cost-rate", "cost"] as const;
/** The Clients filter's id for time with no client (FreshBooks' Limit To → Internal). */
export const INTERNAL_CLIENT = "internal";

/**
 * A timer still running: not logged time yet (its duration grows until it's stopped). As the
 * rest of the app counts it (retainer usage, copy last week): `activeTimer` alone, logged or not.
 */
const isRunningTimer = (t: { activeTimer: boolean | null }): boolean => Boolean(t.activeTimer);

/**
 * The team as the time reports name it (#588, #974): each member by any id their time carries
 * (user id, membership id, identity uuid), former and deleted members too (their time stays on
 * the books), labelled "(deleted)" or "(archived)" as Team Members lists them.
 */
function teamMemberIndex(db: DatabaseClient) {
  let members: ReturnType<typeof listTeamMembers> = [];
  try {
    members = listTeamMembers(db);
  } catch {
    // No team tables yet.
  }
  type Member = (typeof members)[number];
  const memberOf = new Map<string, Member>();
  for (const m of members) if (m.userSourceId) memberOf.set(m.userSourceId, m);
  for (const m of members) if (m.sourceId && !memberOf.has(m.sourceId)) memberOf.set(m.sourceId, m);
  for (const u of db
    .select({ sourceId: users.sourceId, identityUuid: users.identityUuid })
    .from(users)
    .all()) {
    const m = memberOf.get(u.sourceId);
    if (m && u.identityUuid && !memberOf.has(u.identityUuid)) memberOf.set(u.identityUuid, m);
  }
  /** The member's user id for any id their time carries (the id itself when unknown). */
  const memberIdOf = (identity: string | null) =>
    identity ? (memberOf.get(identity)?.userSourceId ?? identity) : "";
  const memberLabel = (m: Member) =>
    `${m.fullName || m.email || "Team member"}${
      m.status === "Deleted" ? " (deleted)" : m.status === "Archived" ? " (archived)" : ""
    }`;
  const memberName = (identity: string | null) => {
    const m = identity ? memberOf.get(identity) : undefined;
    return m ? memberLabel(m) : identity ? "Former team member" : "—";
  };
  /** The Team Member filter's choices: only the caller when they see only their own time. */
  const options = (ownTime: ReportOptions["ownTime"]) =>
    members
      .filter((m) => !ownTime || ownTime.ownerIds.has(m.userSourceId))
      .map((m) => ({ value: m.userSourceId, label: memberLabel(m), status: m.status }))
      .sort((a, b) => a.label.localeCompare(b.label));
  return { members, memberOf, memberIdOf, memberLabel, memberName, options };
}

/**
 * The Audit Log's view of the record an event is about (#976): its number (an invoice's number,
 * else its id), its client (for the Client filter) and its page. A line's events are its
 * document's. Each table is read once, the first time it's asked for.
 */
function auditRecordLookup(db: DatabaseClient) {
  type Info = { number: string; clientId: string };
  const cache = new Map<string, Map<string, Info>>();
  const projectClient = lazyValue(
    () =>
      new Map(
        db
          .select({ id: projects.sourceId, c: projects.clientSourceId })
          .from(projects)
          .all()
          .map((p) => [p.id, p.c ?? ""]),
      ),
  );
  const load = (entryType: AuditEntryType): Map<string, Info> => {
    const hit = cache.get(entryType);
    if (hit) return hit;
    const rows: Array<[string, Info]> = (() => {
      switch (entryType) {
        case "invoice":
          return db
            .select({
              id: invoices.sourceId,
              n: invoices.invoiceNumber,
              c: invoices.clientSourceId,
            })
            .from(invoices)
            .all()
            .map((r) => [r.id, { number: r.n ?? "", clientId: r.c ?? "" }]);
        case "estimate":
          return db
            .select({
              id: estimates.sourceId,
              n: estimates.estimateNumber,
              c: estimates.clientSourceId,
            })
            .from(estimates)
            .all()
            .map((r) => [r.id, { number: r.n ?? "", clientId: r.c ?? "" }]);
        case "credit":
          return db
            .select({
              id: creditNotes.sourceId,
              n: creditNotes.creditNumber,
              c: creditNotes.clientSourceId,
            })
            .from(creditNotes)
            .all()
            .map((r) => [r.id, { number: r.n ?? "", clientId: r.c ?? "" }]);
        case "bill":
          return db
            .select({ id: bills.sourceId, n: bills.billNumber })
            .from(bills)
            .all()
            .map((r) => [r.id, { number: r.n ?? "", clientId: "" }]);
        case "payment":
          return db
            .select({ id: payments.sourceId, c: payments.clientSourceId })
            .from(payments)
            .all()
            .map((r) => [r.id, { number: "", clientId: r.c ?? "" }]);
        case "expense":
          return db
            .select({ id: expenses.sourceId, c: expenses.clientSourceId })
            .from(expenses)
            .all()
            .map((r) => [r.id, { number: "", clientId: r.c ?? "" }]);
        case "recurring":
          return db
            .select({ id: recurringProfiles.sourceId, c: recurringProfiles.clientSourceId })
            .from(recurringProfiles)
            .all()
            .map((r) => [r.id, { number: "", clientId: r.c ?? "" }]);
        case "retainer":
          return db
            .select({ id: retainers.sourceId, c: retainers.clientSourceId })
            .from(retainers)
            .all()
            .map((r) => [r.id, { number: "", clientId: r.c ?? "" }]);
        case "other-income":
          return db
            .select({ id: otherIncomes.sourceId, c: otherIncomes.clientSourceId })
            .from(otherIncomes)
            .all()
            .map((r) => [r.id, { number: "", clientId: r.c ?? "" }]);
        case "time-entry":
          return db
            .select({
              id: timeEntries.sourceId,
              c: timeEntries.clientSourceId,
              p: timeEntries.projectSourceId,
            })
            .from(timeEntries)
            .all()
            .map((r) => [
              r.id,
              { number: "", clientId: r.c || (r.p ? (projectClient().get(r.p) ?? "") : "") },
            ]);
        case "project":
          return Array.from(projectClient().entries()).map(([id, c]) => [
            id,
            { number: "", clientId: c },
          ]);
        case "client":
          return db
            .select({ id: clients.sourceId })
            .from(clients)
            .all()
            .map((r) => [r.id, { number: "", clientId: r.id }]);
        default:
          return [];
      }
    })();
    const map = new Map(rows);
    cache.set(entryType, map);
    return map;
  };
  /** Each line's document, by the line's id and source id, read once per line table. */
  const lineParents = new Map<string, Map<string, string>>();
  const lineParent = (resource: string): Map<string, string> => {
    const hit = lineParents.get(resource);
    if (hit) return hit;
    const rows: Array<{ id: number; sourceId: string | null; parent: string | null }> = (() => {
      switch (resource) {
        case "invoiceLines":
          return db
            .select({
              id: invoiceLines.id,
              sourceId: invoiceLines.sourceId,
              parent: invoiceLines.invoiceSourceId,
            })
            .from(invoiceLines)
            .all();
        case "estimateLines":
          return db
            .select({
              id: estimateLines.id,
              sourceId: estimateLines.sourceId,
              parent: estimateLines.estimateSourceId,
            })
            .from(estimateLines)
            .all();
        case "creditNoteLines":
          return db
            .select({
              id: creditNoteLines.id,
              sourceId: creditNoteLines.sourceId,
              parent: creditNoteLines.creditNoteSourceId,
            })
            .from(creditNoteLines)
            .all();
        case "billLines":
          return db
            .select({
              id: billLines.id,
              sourceId: billLines.sourceId,
              parent: billLines.billSourceId,
            })
            .from(billLines)
            .all();
        case "expenseTaxes":
          return db
            .select({
              id: expenseTaxes.id,
              sourceId: sql<null>`null`,
              parent: expenseTaxes.expenseSourceId,
            })
            .from(expenseTaxes)
            .all();
        default:
          return [];
      }
    })();
    const map = new Map<string, string>();
    for (const r of rows) {
      if (!r.parent) continue;
      map.set(String(r.id), r.parent);
      if (r.sourceId) map.set(r.sourceId, r.parent);
    }
    lineParents.set(resource, map);
    return map;
  };
  /** A line's document: the parent id field its audit carries. */
  const LINE_PARENT: Record<string, string> = {
    invoiceLines: "invoiceSourceId",
    estimateLines: "estimateSourceId",
    creditNoteLines: "creditNoteSourceId",
    billLines: "billSourceId",
    expenseTaxes: "expenseSourceId",
  };
  const PAGES: Partial<Record<AuditEntryType, string>> = {
    invoice: "/invoices/",
    estimate: "/estimates/",
    expense: "/expenses/",
    project: "/projects/",
    client: "/clients/",
  };
  return {
    find(
      entryType: AuditEntryType,
      rawId: string,
      changes: Array<{ field: string; from: unknown; to: unknown }> = [],
      resource = "",
    ): { entryNumber: string; clientId: string; sourceId: string; href?: string } {
      let sourceId = rawId;
      const parentField = LINE_PARENT[resource];
      if (parentField) {
        const c = changes.find((x) => x.field === parentField);
        const parent = c ? (c.to ?? c.from) : null;
        if (parent !== null && parent !== undefined && parent !== "") sourceId = String(parent);
        // An edit that didn't change the parent doesn't name it: ask the line (#1012 review).
        else sourceId = lineParent(resource).get(rawId) ?? rawId;
      }
      if (!sourceId) return { entryNumber: "", clientId: "", sourceId: "" };
      const info = load(entryType).get(sourceId);
      const page = PAGES[entryType];
      return {
        entryNumber: info?.number || sourceId,
        clientId: info?.clientId ?? "",
        sourceId,
        ...(info && page ? { href: `${page}${sourceId}` } : {}),
      };
    },
  };
}

/** Where an event names its record when it isn't `sourceId` (#1012 review). */
const AUDIT_ID_KEYS: Partial<Record<AuditEntryType, string>> = {
  invoice: "invoiceSourceId",
  estimate: "estimateSourceId",
  payment: "paymentSourceId",
  "bank-account": "connectionSourceId",
  project: "projectSourceId",
  "team-member": "memberSourceId",
  client: "clientSourceId",
};

/** A value worked out the first time it's asked for. */
function lazyValue<T>(make: () => T): () => T {
  let value: { v: T } | null = null;
  return () => (value ??= { v: make() }).v;
}

/** Most rows the audit log shows at once; the subtitle says when a period holds more. */
export const AUDIT_LOG_MAX_ROWS = 1000;
/** Audit Log events read per statement. */
const AUDIT_EVENT_PAGE = 1000;
/** An app event's key in the Audit Log's order (by id, newest first, among events of one moment). */
const eventKey = (id: number): string => `e:${String(id).padStart(15, "0")}`;

/**
 * Ledger lines the General Ledger and Journal Entry reports list one by one (a response, and the
 * browser table, of every line of years of busy books is tens of megabytes). Past it the General
 * Ledger shows balances by account and the Journal Entry the latest lines; totals count every line.
 */
export const REPORT_LIMITS = { maxLines: 20_000 };

/**
 * A stored time as an instant. App events use ISO strings; FreshBooks-style "YYYY-MM-DD HH:MM:SS"
 * values (imported estimate history, `updatedAt` columns) have no zone and are UTC.
 */
/** The moment (ms) a calendar date starts in `timeZone`. */
function localMidnightUtc(date: string, timeZone: string): number {
  const guess = Date.parse(`${date}T00:00:00Z`);
  const offsetAt = (t: number) => {
    const local = localDateTimeISO(new Date(t), timeZone);
    return Date.parse(`${local.slice(0, 19).replace(" ", "T")}Z`) - t;
  };
  let t = guess - offsetAt(guess);
  t = guess - offsetAt(t);
  return t;
}

/** `iso` (YYYY-MM-DD) moved by `days`. */
function shiftIsoDate(iso: string, days: number): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function utcInstant(value: string): number | null {
  const v = value.trim();
  if (!v) return null;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(v);
  const iso = v.includes("T") ? v : v.replace(" ", "T");
  const ms = Date.parse(hasZone || iso.length <= 10 ? iso : `${iso}Z`);
  return Number.isNaN(ms) ? null : ms;
}

function titleFromType(type: string): string {
  return type.replaceAll("-", " ").replaceAll(/\b\w/g, (c) => c.toUpperCase());
}
