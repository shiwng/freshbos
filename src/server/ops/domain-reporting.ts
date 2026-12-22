/**
 * Read-only views: dashboard aggregate, reports, document PDFs/HTML and the migration check.
 */
import { withRequestCache } from "../repositories/request-cache";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { clients, estimates, invoices } from "../../db/schema";
import {
  AS_OF_REPORTS,
  baseReportType,
  BUSINESS_WIDE_REPORTS,
  isIsoDate,
  KNOWN_REPORT_TYPES,
  emptyUnbilledTime,
  runReport,
  summarizeUnbilledTime,
} from "../repositories/reports";
import { summarizeDashboard } from "../repositories/resources";
import {
  DOCUMENT_CSP,
  generateClientStatementPdfBuffer,
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
  generateReportPdfBuffer,
  pdfWithFonts,
  loadClientStatements,
  loadStatementCurrencies,
  statementCurrencyProblem,
  renderClientStatementHtml,
  renderEstimatePdfHtml,
  renderInvoicePdfHtml,
  renderInvoicesPrintHtml,
} from "../services/pdf-service";
import { mayRead, PathId, sessionOf } from "./domain-shared";
import { rateLimit } from "../services/auth-store";
import { sendEmail } from "../services/email-service";
import { reportCsvText, reportFileName, sortReportRows } from "../../shared/report-export";
import { assertVisible, canSeeClient, clientFilterOf, scopeOf } from "./record-scope";
import { statementPeriodProblem } from "../../shared/client-statement";
import { getBusinessProfile } from "../settings-store";
import { usesQuotes } from "../../shared/document-i18n";
import { loadDocumentLogo } from "../services/document-assets";
import { loadProposalImages } from "../services/proposal-images";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

/**
 * Members who see only their own time or expenses (employees, contractors) or only their assigned
 * projects: the dashboard's business-wide totals of that work aren't theirs to see.
 */
function ownWorkOnly(ctx: OpContext, what: "time" | "expenses"): boolean {
  if (!ctx.session) return false;
  const scope = scopeOf(ctx);
  return what === "time"
    ? scope.timeEntries === "own" || scope.projects === "assigned"
    : scope.expenses === "own";
}

export const DashboardInput = z.object({
  /** ISO currency code; default: the business base currency. */
  currency: z.string().trim().max(10).optional(),
  /** Calendar year for the period widgets (P&L by month, spending by category, unbilled time). */
  year: z.number().int().min(1900).max(9999).optional(),
});

/** GET /api/dashboard?year=&currency=: every dashboard widget in one aggregate. */
export const dashboard = defineOp({
  access: "session",
  input: DashboardInput,
  run: (ctx, { currency, year }) => {
    const { db } = ctx;
    // Client Access: the widgets count only the clients the member sees. Profit and loss covers
    // the whole business, so it's left empty for them (as the Profit and Loss report is refused).
    const allowClient = clientFilterOf(ctx);
    // One cache for every report the widgets run (src/server/repositories/request-cache.ts).
    // Profit and loss comes from the report engine (in summarizeDashboard), and unbilled time
    // too, so the dashboard matches the Profit and Loss and Time Entry Details reports.
    // Each figure only when the member could open its source themselves (Team Members → their
    // modules and View All Financial Reports): the aggregate never shows what those routes refuse.
    const sees = {
      clients: mayRead(ctx, "/api/resources/clients"),
      invoices: mayRead(ctx, "/api/resources/invoices"),
      estimates: mayRead(ctx, "/api/resources/estimates"),
      payments: mayRead(ctx, "/api/resources/payments"),
      expenses: mayRead(ctx, "/api/expenses") && !ownWorkOnly(ctx, "expenses"),
      profitAndLoss: mayRead(ctx, "/api/reports/profit-loss"),
      // Totals of everyone's time and expenses: not for members who see only their own.
      unbilledTime: mayRead(ctx, "/api/resources/timeEntries") && !ownWorkOnly(ctx, "time"),
      bankConnections: mayRead(ctx, "/api/resources/bankConnections"),
      resources: mayRead(ctx, "/api/import/freshbooks"),
    };
    return withRequestCache(db, () =>
      summarizeDashboard(db, currency || undefined, { year, allowClient, sees }),
    );
  },
});

export const UnbilledTimeInput = z.object({
  /** Fiscal year (by the year it starts in); omit for all time. */
  year: z.number().int().min(1900).max(9999).optional(),
  /** The currency of `billableAmount` (default: the business's base currency). */
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{0,10}$/)
    .optional(),
  /** A date range (YYYY-MM-DD, inclusive) instead of a fiscal year (#565). */
  start: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  end: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});

/**
 * GET /api/dashboard/unbilled-time?year=: the dashboard's Unbilled Time card alone. The same figure
 * as `unbilledTime` in GET /api/dashboard, without the rest of that aggregate (its profit and loss
 * months cost about a second in large books, #530).
 */
export const dashboardUnbilledTime = defineOp({
  access: "session",
  input: UnbilledTimeInput,
  run: (ctx, { year, currency, start, end }) => {
    const { db } = ctx;
    const allowClient = clientFilterOf(ctx);
    const options = { year, start, end, currency: currency || undefined };
    // Only for members who can open time entries (Team Members → Time Tracking or Projects).
    const sees = mayRead(ctx, "/api/resources/timeEntries") && !ownWorkOnly(ctx, "time");
    return withRequestCache(db, () => ({
      unbilledTime: sees
        ? summarizeUnbilledTime(db, allowClient ? { ...options, allowClient } : options)
        : emptyUnbilledTime(db, options.currency),
    }));
  },
});

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

const reportParam = z.string().max(40).optional();

export const ReportInput = z.object({
  type: z.string().min(1).max(100),
  start: reportParam,
  end: reportParam,
  currency: reportParam,
  /** "accrual" (default) or "cash". */
  method: reportParam,
  asOf: reportParam,
  /** Profit and Loss: "previous-period" or "previous-year". */
  compare: reportParam,
  /** General Ledger: only this account (its source id), or a sub-account as "sub:<id>". */
  account: z.string().max(300).optional(),
  /** Audit Log: one record's changes, as "<resource>:<sourceId>". */
  record: z.string().max(120).optional(),
  /** Payments Collected: "invoice", "credit", "other-income" or "checkout-links" (Payment For). */
  paymentFor: reportParam,
  /** Payments Collected: one or more payment methods, comma-separated (#969, #996). */
  paymentMethod: z.string().max(1000).optional(),
  /** Payments Collected: "1" for every currency (#969). */
  allCurrencies: reportParam,
  /** Time Entry Details and Team Utilization: one team member's time (their user id, #588, #974). */
  teamMember: z.string().max(200).optional(),
  /** Time Entry Details and Project Profitability: one project's source id. */
  project: z.string().max(100).optional(),
  /** Reports with a Clients filter (#962): client ids, comma-separated. */
  clients: z.string().max(4000).optional(),
  /** Reports with a Group By select (#962). */
  groupBy: reportParam,
  /** Retainer Summary (#973): the retainer client shown. */
  client: z.string().max(100).optional(),
  /** Retainer Summary (#973): one period, as "<retainerSourceId>:<periodStart>". */
  period: z.string().max(120).optional(),
  /** Tax Payments: one tax's payments, by name (#970). */
  tax: z.string().max(100).optional(),
  /** Profit and Loss and Revenue by Client: "show" adds the % of Income column (#964). */
  percentOfIncome: reportParam,
  /** Compared reports: "amount", "percent" or "none" change columns (#964; both when unset). */
  changes: reportParam,
  /** Revenue by Client: "outstanding" for Total Outstanding (#964). */
  revenueType: reportParam,
  /** Item Sales: one item, by its name (single-item alias for `items`, #966). */
  item: z.string().max(200).optional(),
  /** Item Sales: one or more items, comma-separated with `,` and `%` percent-encoded (#1002). */
  items: z.string().max(4000).optional(),
  /** Invoice Details (comma-separated multi-select) and Item Sales: invoice statuses (#966, #1002). */
  invoiceStatus: z.string().max(100).optional(),
  /** Invoice Details: "paid" to apply the range to the paid date (#966). */
  dateField: reportParam,
  /** Reports with a Detail view: "details" (#966). */
  view: reportParam,
  /** Expense Report: "internal" or "clients" (#965). */
  limitTo: reportParam,
  /** Expense Report: "1" (or "true") omits personal expenses (#1008). */
  excludePersonal: reportParam,
  /** Journal Entry: "1" (or "true") includes automatic ledger postings (default: manual entries only, #1085). */
  includeAutomatic: reportParam,
  /** Time Entry Details: Hours / Statuses, "billed", "unbilled" or "non-billable" (#975). */
  timeStatus: reportParam,
  /** Customize Report: extra columns, comma-separated (Time Entry Details: rate, cost-rate, cost). */
  columns: z.string().max(400).optional(),
  /** Audit Log: one team member's changes (their user id), or "me" (Your Changes, #976). */
  user: z.string().max(200).optional(),
  /** Audit Log: create, delete, edit, settings, status or undelete (#976). */
  changeType: reportParam,
  /** Audit Log: one entry type (invoice, expense, bank-account, setting…, #976). */
  entryType: reportParam,
  /** Audit Log: one record, by its number or id (#976). */
  entryNumber: z.string().max(100).optional(),
  /** Profitability Details: "yes" adds a per-team-member labour breakdown under each project (#1007). */
  showTeamMembers: reportParam,
  /** Profit and Loss: "transactionType" groups rows by source document type (#1003). */
  breakdown: reportParam,
  /** Audit Log: the previous page's `nextCursor`, for older events. */
  cursor: z.string().max(300).optional(),
});

const PROFITABILITY_REPORTS: ReadonlySet<string> = new Set([
  "project-profitability",
  "profitability-summary",
  "profitability-details",
]);

/** Runs one report for the caller: the checks GET /api/reports/:type and Send… share. */
function runReportFor(
  ctx: OpContext,
  type: string,
  params: Omit<z.infer<typeof ReportInput>, "type">,
) {
  const { db } = ctx;
  if (!KNOWN_REPORT_TYPES.has(baseReportType(type)))
    throw new OpError(404, `Unknown report type: ${type}`);
  const allowClient = clientFilterOf(ctx);
  if (allowClient && BUSINESS_WIDE_REPORTS.has(baseReportType(type)))
    throw new OpError(403, "This report covers every client, and your client access is limited");
  for (const key of ["start", "end", "asOf"] as const) {
    const value = params[key]?.trim();
    if (value && !isIsoDate(value)) throw new OpError(400, `${key} must be a date (YYYY-MM-DD)`);
  }
  const start = params.start?.trim();
  const end = (params.end || params.asOf)?.trim();
  // Point-in-time reports ignore the start date.
  if (start && end && start > end && !AS_OF_REPORTS.has(baseReportType(type)))
    throw new OpError(400, "The start date must be on or before the end date");
  // Members who see only their own time see only that in Time Entry Details (#588).
  const scope = scopeOf(ctx);
  const baseType = baseReportType(type);
  // These read every project's time and expenses (profitability) or every change in the books
  // (the Audit Log), with no way to narrow them to one member's own work: members limited to
  // their own time, expenses or assigned projects can't run them.
  const memberModules = sessionOf(ctx).member.permissions.modules;
  const ownOnly = PROFITABILITY_REPORTS.has(baseType)
    ? scope.timeEntries === "own" || scope.expenses === "own" || scope.projects === "assigned"
    : baseType === "audit-log" &&
      // The Audit Log already leaves out the events of modules the member doesn't have.
      ((scope.expenses === "own" && memberModules.expenses) ||
        (scope.timeEntries === "own" && (memberModules.timeTracking || memberModules.projects)) ||
        (scope.projects === "assigned" && (memberModules.projects || memberModules.clients)));
  if (ownOnly)
    throw new OpError(403, "This report covers the whole team's work, and you see only your own");
  // Profitability shows each project's invoiced revenue and its expenses: only for members whose
  // modules open those records too.
  if (
    PROFITABILITY_REPORTS.has(baseType) &&
    (!mayRead(ctx, "/api/resources/invoices") || !mayRead(ctx, "/api/expenses"))
  )
    throw new OpError(403, "This report shows invoices and expenses, which your role can't open");
  const ownTime =
    scope.timeEntries === "own"
      ? { ownerIds: scope.ownerIds, managedProjectIds: scope.managedProjectIds }
      : null;
  // Members who see only their own expenses see only those (and their own trips).
  const ownExpenses = scope.expenses === "own" ? { ownerIds: scope.ownerIds } : null;
  // Team rates (Time Entry Details' Billable Rate and Cost columns) are for owners and admins, as
  // Team Members shows them (#935).
  const { member } = sessionOf(ctx);
  const seesRates = member.permissions.capabilities.canEditTeamRoles === true;
  // The Audit Log lists only the events of records the member's modules open (#976).
  const modules = member.permissions.modules;
  return withRequestCache(db, () =>
    runReport(db, type, params, {
      allowClient,
      ownTime,
      ownExpenses,
      seesRates,
      // The Retainer Summary lists the period's time entries only to members who open time.
      seesTime: mayRead(ctx, "/api/resources/timeEntries"),
      currentUserSourceId: member.userSourceId,
      modules,
    }),
  );
}

export const report = defineOp({
  access: "session",
  input: ReportInput,
  run: (ctx, { type, ...params }) => runReportFor(ctx, type, params),
});

export const ReportSendInput = ReportInput.omit({ cursor: true }).extend({
  /** Who it goes to: one address or several, comma-separated. */
  to: z.string().trim().min(1).max(5000),
  cc: z.string().max(5000).optional(),
  subject: z.string().max(1000).optional(),
  message: z.string().max(20_000).optional(),
  /** The attachment: the report as a PDF, or as the CSV Export for Excel downloads. */
  format: z.enum(["pdf", "csv"]),
  /** The sorted column (a column key) and direction, as on screen. */
  sort: z.string().max(60).optional(),
  order: z.enum(["asc", "desc"]).optional(),
});

/** Audit Log pages read for one emailed report (its CSV export reads them all too). */
const MAX_SEND_PAGES = 200;

/**
 * POST /api/reports/:type/send (#962): More Actions → Send…, emailing the report (its period,
 * filters and sort) as a PDF or CSV attachment through Settings → Email. FreshBooks: "Send…" on
 * every report (https://support.freshbooks.com/hc/en-us/articles/227478548). Anyone who may view
 * the report may send it (the route has the report's permission, src/shared/api-permissions.ts),
 * within the hourly email limit every send shares.
 */
export const sendReport = defineOp({
  access: "session",
  input: ReportSendInput,
  run: async (ctx, { type, to, cc, subject, message, format, sort, order, ...params }) => {
    const auth = sessionOf(ctx);
    if (!rateLimit(ctx.sqlite, `email-send:${auth.userSourceId}`, 60, 60 * 60 * 1000))
      throw new OpError(429, "Too many emails sent. Try again later.");
    const first = runReportFor(ctx, type, params);
    let rows = first.rows;
    // The Audit Log comes a page at a time: the email has every event of the period.
    let cursor = first.nextCursor;
    for (let page = 0; cursor && page < MAX_SEND_PAGES; page++) {
      const next = runReportFor(ctx, type, { ...params, cursor });
      rows = rows.concat(next.rows);
      cursor = next.nextCursor;
    }
    const sortIndex = sort ? first.columns.findIndex((c) => c.key === sort) : -1;
    if (sortIndex >= 0) rows = sortReportRows(rows, sortIndex, order ?? "asc");
    // Past the limit, the email says what was left out rather than stopping quietly (#976).
    const footnotes = cursor
      ? [
          ...(first.footnotes ?? []),
          `Only the newest ${rows.length.toLocaleString("en-US")} events are included. Send a shorter date range for the older ones.`,
        ]
      : first.footnotes;
    const shown = { ...first, rows, footnotes, nextCursor: undefined };
    const asOf = AS_OF_REPORTS.has(baseReportType(type));
    const filename = reportFileName(shown, format, { asOf });
    const bytes =
      format === "csv"
        ? new TextEncoder().encode(reportCsvText(shown))
        : await pdfWithFonts(() => generateReportPdfBuffer(ctx.db, shown));
    if (!bytes) throw new OpError(500, "Couldn't create the report PDF. Nothing was sent.");
    const periodText = shown.dateRangeLabel ?? `${shown.period.start} – ${shown.period.end}`;
    // sendEmail throws EmailNotConfiguredError (503), EmailValidationError (400) or
    // EmailDeliveryError (502); executeOp keeps those statuses.
    const sent = await sendEmail(ctx.db, {
      entityType: "report",
      entitySourceId: baseReportType(type),
      toEmail: to,
      ccEmail: cc?.trim() || null,
      subject:
        subject?.trim() ||
        [shown.companyName, `${shown.title} ${periodText}`].filter(Boolean).join(" - "),
      body: message ?? "",
      attachPdf: false,
      fileAttachments: [
        {
          filename,
          mediaType: format === "csv" ? "text/csv" : "application/pdf",
          buffer: Buffer.from(bytes),
        },
      ],
    });
    ctx.services.recordEvent("reports.send", "domain-api", {
      userSourceId: auth.userSourceId,
      reportType: baseReportType(type),
      title: shown.title,
      format,
      subject: sent.subject,
    });
    return { ok: true as const, data: sent };
  },
});

// ---------------------------------------------------------------------------
// Documents: printable HTML (with a strict CSP) or a PDF download
// ---------------------------------------------------------------------------

export type DocumentResult =
  | { kind: "pdf"; bytes: Uint8Array; filename: string }
  | { kind: "html"; html: string; csp: string }
  | { kind: "json"; data: unknown };

export const DocumentInput = z.object({
  sourceId: PathId,
  /** true for a PDF (?format=pdf, ?download=1 or Accept: application/pdf), else printable HTML. */
  binary: z.boolean(),
  /** Auto-open the print dialog in the HTML view (?print=1). */
  print: z.boolean().optional(),
});

/** A plain Uint8Array copy (not a Node Buffer view into a shared pool) so it crosses Workers RPC cleanly. */
const toBytes = (buf: Uint8Array) => new Uint8Array(buf);

/** Client Access: a document of a client the member can't see answers 404. */
function assertDocumentClientVisible(ctx: OpContext, kind: "invoice" | "estimate", id: string) {
  const row =
    kind === "invoice"
      ? (ctx.db.select().from(invoices).where(eq(invoices.sourceId, id)).get() ??
        ctx.db.select().from(invoices).where(eq(invoices.invoiceNumber, id)).get())
      : (ctx.db.select().from(estimates).where(eq(estimates.sourceId, id)).get() ??
        ctx.db.select().from(estimates).where(eq(estimates.estimateNumber, id)).get());
  if (row && !canSeeClient(ctx, row.clientSourceId))
    throw new OpError(404, kind === "invoice" ? "Invoice not found" : "Estimate not found");
}

export const invoiceDocument = defineOp({
  access: "session",
  input: DocumentInput,
  run: async (ctx, { sourceId, binary, print }): Promise<DocumentResult> => {
    const { db, storage } = ctx;
    assertDocumentClientVisible(ctx, "invoice", sourceId);
    if (binary) {
      const logo = await loadDocumentLogo(db, storage);
      const pdf = await pdfWithFonts(() => generateInvoicePdfBuffer(db, sourceId, { logo }));
      if (!pdf) throw new OpError(404, "Invoice not found");
      const inv =
        db.select().from(invoices).where(eq(invoices.sourceId, sourceId)).get() ??
        db.select().from(invoices).where(eq(invoices.invoiceNumber, sourceId)).get();
      return {
        kind: "pdf",
        bytes: toBytes(pdf),
        filename: `Invoice-${inv?.invoiceNumber || sourceId}.pdf`,
      };
    }
    const html = renderInvoicePdfHtml(db, sourceId, { print: Boolean(print) });
    if (!html) throw new OpError(404, "Invoice not found");
    return { kind: "html", html, csp: DOCUMENT_CSP };
  },
});

/** Up to 50 invoices on one printable page (Invoices → Bulk Actions → Print, as in FreshBooks). */
export const InvoicesPrintInput = z.object({
  sourceIds: z.array(PathId).min(1).max(50),
  print: z.boolean().optional(),
});

export const invoicesPrintDocument = defineOp({
  access: "session",
  input: InvoicesPrintInput,
  run: async (ctx, { sourceIds, print }): Promise<DocumentResult> => {
    for (const id of sourceIds) assertDocumentClientVisible(ctx, "invoice", id);
    const html = renderInvoicesPrintHtml(ctx.db, sourceIds, { print: Boolean(print) });
    if (!html) throw new OpError(404, "Invoice not found");
    return { kind: "html", html, csp: DOCUMENT_CSP };
  },
});

export const estimateDocument = defineOp({
  access: "session",
  input: DocumentInput,
  run: async (ctx, { sourceId, binary, print }): Promise<DocumentResult> => {
    const { db, storage } = ctx;
    assertDocumentClientVisible(ctx, "estimate", sourceId);
    if (binary) {
      const est =
        db.select().from(estimates).where(eq(estimates.sourceId, sourceId)).get() ??
        db.select().from(estimates).where(eq(estimates.estimateNumber, sourceId)).get();
      const options = {
        logo: await loadDocumentLogo(db, storage),
        proposalImages: est ? await loadProposalImages(db, storage, est.sourceId) : null,
      };
      const pdf = await pdfWithFonts(() => generateEstimatePdfBuffer(db, sourceId, options));
      if (!pdf) throw new OpError(404, "Estimate not found");
      return {
        kind: "pdf",
        bytes: toBytes(pdf),
        // "Quote-…" for an English (UK) account (#514).
        filename: `${usesQuotes(getBusinessProfile(db).locale) ? "Quote" : "Estimate"}-${est?.estimateNumber || sourceId}.pdf`,
      };
    }
    const html = renderEstimatePdfHtml(db, sourceId, { print: Boolean(print) });
    if (!html) throw new OpError(404, "Estimate not found");
    return { kind: "html", html, csp: DOCUMENT_CSP };
  },
});

export const StatementInput = DocumentInput.extend({
  start: z.string().max(40).optional(),
  end: z.string().max(40).optional(),
  /** The Currency filter (#968): one of the client's currencies; all of them when left out. */
  currency: z.string().max(40).optional(),
  /** ?format=json: the statement's figures and rows, as the app's Statement modal shows them. */
  json: z.boolean().optional(),
});

export const clientStatement = defineOp({
  access: "session",
  input: StatementInput,
  run: async (
    ctx,
    { sourceId, binary, print, start, end, currency: rawCurrency, json },
  ): Promise<DocumentResult> => {
    const { db, storage } = ctx;
    // A statement lists the client's invoices and payments: it needs those modules, not just
    // Clients (an employee sees clients they work with, never their billing). Invoices is the one
    // that matters: it already opens payments for reading (an invoice shows its payments, see
    // RESOURCE_MODULES in api-permissions.ts), while Payments alone never opens invoices. So a
    // Payments-only member can't use a statement to list invoices they can't see (#968).
    const { modules } = sessionOf(ctx).member.permissions;
    if (!modules.invoices) {
      throw new OpError(403, "Statements list invoices and payments, which your role can't view");
    }
    const periodProblem = statementPeriodProblem(start, end);
    if (periodProblem) throw new OpError(400, periodProblem);
    const found = db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
    assertVisible(ctx, "clients", found);
    const currencyProblem = statementCurrencyProblem(db, found, rawCurrency);
    if (currencyProblem) throw new OpError(400, currencyProblem);
    const opts = { start, end, currency: rawCurrency?.trim().toUpperCase() || null };
    if (json) {
      const client = found;
      if (!client) throw new OpError(404, "Client not found");
      const currency = (
        client.currencyCode ||
        getBusinessProfile(db).currency ||
        "USD"
      ).toUpperCase();
      // The client's currency, plus a statement for each other currency they were billed in; or
      // only the currency the Currency filter chose (#968). `currencies` lists the choices.
      const [main, ...otherCurrencies] = loadClientStatements(db, client.sourceId, currency, opts);
      const currencies = loadStatementCurrencies(db, client.sourceId, currency);
      return { kind: "json", data: { ...main, otherCurrencies, currencies } };
    }
    if (binary) {
      const logo = await loadDocumentLogo(db, storage);
      const pdf = await pdfWithFonts(() =>
        generateClientStatementPdfBuffer(db, sourceId, opts, { logo }),
      );
      if (!pdf) throw new OpError(404, "Client not found");
      return { kind: "pdf", bytes: toBytes(pdf), filename: `Statement-${sourceId}.pdf` };
    }
    const html = renderClientStatementHtml(db, sourceId, { ...opts, print: Boolean(print) });
    if (!html) throw new OpError(404, "Client not found");
    return { kind: "html", html, csp: DOCUMENT_CSP };
  },
});
