/**
 * Projects, the parts beyond the generic resources API (FreshBooks parity,
 * https://support.freshbooks.com/hc/en-us/articles/227401948):
 *
 * - Project manager: one team member per project. Owners, admins and managers choose them; the
 *   project manager sees the project and all of its team's time, as in FreshBooks
 *   (https://support.freshbooks.com/hc/en-us/articles/360004026291). See record-scope.ts.
 * - Convert an estimate to a project (Estimates → More Actions → Convert to Project), or assign it
 *   to an existing project of the same client. The estimate's services carry over to the project.
 * - Client access: the client is invited to the project and sees its discussion and files in their
 *   client account. Discussions live in document-comments.ts, files in document-attachments.ts.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { clients, estimates, projects, projectServices, services } from "../../db/schema";
import { createTypedResource, getResource, inTransaction } from "../repositories/resources";
import { listTeamMembers } from "../services/auth-service";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { JSON_LIST_SQL, jsonListParam } from "../../db/sql-lists";
import {
  billableExpenseLines,
  expenseBilledAmount,
  isUnbilledBillableExpense,
  unbilledExpenseLines,
} from "../../shared/project-expenses";
import type { ProjectExpenseRow } from "../../shared/project-expenses";
import { seesAllProjects } from "../../shared/roles";
import { getBusinessProfile, readSettings } from "../settings-store";
import { currencyMinor, formatCurrencyMinor } from "../../shared/money";
import { quoteWording, usesQuotes } from "../../shared/document-i18n";
import { asClientError, isRecord, mayRead, stringOrNull } from "./domain-shared";
import {
  assertVisible,
  clientFilterOf,
  ownExpensesSql,
  scopeOf,
  scopeWriteBody,
} from "./record-scope";
import {
  flatProjectBalance,
  flatProjectsWithoutTime,
  inTimeInvoiceRange,
  timeInvoiceRange,
  valueUnbilledTime,
} from "../repositories/time-rates";
import { entryDate } from "../repositories/retainer-usage";
import { timeInvoiceFormat } from "../../shared/time-entry-times";
import { addMoney } from "../../shared/business";
import { OpError } from "./types";
import type { OpContext } from "./types";

type ProjectRow = typeof projects.$inferSelect;

/** A project that isn't deleted (vis_state 1). Archived and completed projects still count. */
export function projectIsDeleted(p: Pick<ProjectRow, "rawJson">): boolean {
  const raw = isRecord(p.rawJson) ? p.rawJson : {};
  return Number(raw.vis_state ?? raw.visibilityState ?? 0) === 1;
}

/** The projects a client was invited to and can see in their client account. */
export function clientProjects(ctx: Pick<OpContext, "db">, clientSourceId: string): ProjectRow[] {
  return ctx.db
    .select()
    .from(projects)
    .where(and(eq(projects.clientSourceId, clientSourceId), eq(projects.clientAccess, true)))
    .orderBy(asc(projects.title), asc(projects.id))
    .all()
    .filter((p) => !p.internal && !projectIsDeleted(p));
}

/** The client's own project, invited and not deleted, or null. */
export function clientProject(
  ctx: Pick<OpContext, "db">,
  clientSourceId: string,
  projectSourceId: string,
): ProjectRow | null {
  const p = ctx.db.select().from(projects).where(eq(projects.sourceId, projectSourceId)).get();
  if (!p || p.clientSourceId !== clientSourceId || !p.clientAccess || p.internal) return null;
  return projectIsDeleted(p) ? null : p;
}

/**
 * Checks the project manager in a project create or update body. Only owners, admins and managers
 * (roles that see every project) choose one, and it must be an active team member; the body is
 * rewritten to the member's user id. A new project's manager defaults to whoever creates it.
 */
export function checkProjectManager(
  ctx: OpContext,
  body: Record<string, unknown>,
  existing?: Record<string, unknown>,
): void {
  const sent = body.projectManagerId !== undefined || body.project_manager_id !== undefined;
  const value = stringOrNull(body.projectManagerId ?? body.project_manager_id);
  delete body.project_manager_id;
  if (!sent) {
    if (!existing && ctx.session) body.projectManagerId = ctx.session.userSourceId;
    return;
  }
  const current = existing ? stringOrNull(existing.projectManagerId) : null;
  if (value === current) {
    body.projectManagerId = value;
    return;
  }
  const perms = ctx.session?.member.permissions;
  if (!perms || !seesAllProjects(perms))
    throw new OpError(403, "Only owners, admins and managers choose a project's manager");
  if (value === null) {
    body.projectManagerId = null;
    return;
  }
  const member = listTeamMembers(ctx.db).find(
    (m) => m.active && (m.userSourceId === value || m.sourceId === value),
  );
  if (!member) throw new OpError(400, "Choose an active team member as the project manager");
  body.projectManagerId = member.userSourceId;
}

type EstimateWithLines = typeof estimates.$inferSelect & {
  lines?: Array<{ name?: string | null; amount?: string | null }>;
  discountTotal?: string | null;
};

/**
 * The estimate's amount before taxes (lines less discount): what a flat-rate project is billed.
 * `discountTotal` is stored as a negative amount (-100.00), so take its absolute value off.
 */
function estimateSubtotal(est: EstimateWithLines): string {
  const lines = Array.isArray(est.lines) ? est.lines : [];
  const minor =
    lines.reduce((sum, l) => sum + currencyMinor(l.amount ?? 0, est.currencyCode), 0) -
    Math.abs(currencyMinor(est.discountTotal, est.currencyCode));
  // In the estimate's currency's minor units: a KWD estimate keeps its fils (#460).
  return formatCurrencyMinor(Math.max(0, minor), est.currencyCode);
}

/** The business's services named on the estimate's lines (case and spacing ignored). */
function estimateServices(ctx: OpContext, est: EstimateWithLines) {
  const names = new Set(
    (est.lines ?? [])
      .map((l) =>
        String(l.name ?? "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  );
  if (!names.size) return [];
  return ctx.db
    .select()
    .from(services)
    .where(sql`coalesce(${services.visibilityState}, 0) <> 1`)
    .orderBy(asc(services.id))
    .all()
    .filter((s) =>
      names.has(
        String(s.name ?? "")
          .trim()
          .toLowerCase(),
      ),
    );
}

/** Adds services to a project (the rows the project's Services tab and time tracking read). */
function addProjectServices(
  ctx: Pick<OpContext, "db">,
  projectSourceId: string,
  found: Array<typeof services.$inferSelect>,
): void {
  if (!found.length) return;
  const project = ctx.db
    .select()
    .from(projects)
    .where(eq(projects.sourceId, projectSourceId))
    .get();
  if (!project) return;
  const raw = isRecord(project.rawJson) ? project.rawJson : {};
  const list = Array.isArray(raw.services)
    ? [...(raw.services as Array<Record<string, unknown>>)]
    : [];
  const have = new Set(list.map((s) => String(s.id)));
  const existingRows = new Set(
    ctx.db
      .select({ id: projectServices.serviceSourceId })
      .from(projectServices)
      .where(eq(projectServices.projectSourceId, projectSourceId))
      .all()
      .map((r) => r.id),
  );
  for (const s of found) {
    const entry = {
      id: Number(s.sourceId) || s.sourceId,
      name: s.name ?? "",
      billable: s.billable ?? true,
    };
    if (!have.has(String(entry.id))) {
      list.push(entry);
      have.add(String(entry.id));
    }
    if (!existingRows.has(s.sourceId)) {
      ctx.db
        .insert(projectServices)
        .values({
          projectSourceId,
          serviceSourceId: s.sourceId,
          name: s.name,
          billable: s.billable ?? true,
          visState: 0,
          rawJson: { project_id: projectSourceId, service_id: s.sourceId, name: s.name },
        })
        .run();
    }
  }
  ctx.db
    .update(projects)
    .set({ servicesJson: list, rawJson: { ...raw, services: list } })
    .where(eq(projects.sourceId, projectSourceId))
    .run();
}

/**
 * The services a project uses (FreshBooks: Projects → project → Services, add or remove services;
 * Settings → Time Tracking → default services that new projects start with). `serviceIds` in a
 * project create or update body replaces the project's services. Each must be a service that exists
 * and isn't deleted. Returns null when the body doesn't send `serviceIds`, else the checked ids.
 */
export function takeProjectServiceIds(
  ctx: Pick<OpContext, "db">,
  body: Record<string, unknown>,
): Array<typeof services.$inferSelect> | null {
  const sent = body.serviceIds ?? body.service_ids;
  delete body.serviceIds;
  delete body.service_ids;
  if (sent === undefined) return null;
  if (sent !== null && !Array.isArray(sent))
    throw new OpError(400, "serviceIds must be a list of service ids");
  const ids = [...new Set((sent ?? []).map((v) => String(v ?? "").trim()).filter(Boolean))];
  if (ids.length > 500) throw new OpError(400, "A project can have up to 500 services");
  return ids.map((id) => {
    const svc = liveService(ctx, id);
    if (!svc) throw new OpError(400, `Service ${id} doesn't exist or was deleted`);
    return svc;
  });
}

function liveService(ctx: Pick<OpContext, "db">, id: string) {
  const svc = ctx.db.select().from(services).where(eq(services.sourceId, id)).get();
  return svc && Number(svc.visibilityState ?? 0) !== 1 ? svc : null;
}

/** Settings → Time Tracking → Default services for new projects (existing, not deleted). */
export function defaultProjectServices(
  ctx: Pick<OpContext, "db">,
): Array<typeof services.$inferSelect> {
  const tt = (readSettings(ctx.db) as Record<string, unknown>)["time-tracking"];
  const ids =
    isRecord(tt) && Array.isArray(tt.defaultProjectServiceIds) ? tt.defaultProjectServiceIds : [];
  return [...new Set(ids.map(String))]
    .map((id) => liveService(ctx, id))
    .filter((s): s is typeof services.$inferSelect => Boolean(s));
}

/**
 * Makes `found` the project's services: rows for services no longer picked are removed, new ones
 * added, and the project's services list (rawJson.services, services_json) follows.
 */
export function setProjectServices(
  ctx: Pick<OpContext, "db">,
  projectSourceId: string,
  found: Array<typeof services.$inferSelect>,
): void {
  const project = ctx.db
    .select()
    .from(projects)
    .where(eq(projects.sourceId, projectSourceId))
    .get();
  if (!project) return;
  const keep = new Set(found.map((s) => s.sourceId));
  const rows = ctx.db
    .select()
    .from(projectServices)
    .where(eq(projectServices.projectSourceId, projectSourceId))
    .all();
  for (const row of rows) {
    if (!keep.has(row.serviceSourceId))
      ctx.db.delete(projectServices).where(eq(projectServices.id, row.id)).run();
  }
  const raw = isRecord(project.rawJson) ? project.rawJson : {};
  const list = (
    Array.isArray(raw.services) ? (raw.services as Array<Record<string, unknown>>) : []
  ).filter((s) => keep.has(String(s.id)));
  ctx.db
    .update(projects)
    .set({ servicesJson: list, rawJson: { ...raw, services: list } })
    .where(eq(projects.sourceId, projectSourceId))
    .run();
  addProjectServices(ctx, projectSourceId, found);
}

/**
 * Estimates → More Actions → Convert to Project (FreshBooks: choose hourly or flat rate, then
 * Create Project; the estimate's services are assigned to the project), or Assign to Project when
 * `projectSourceId` names an existing project of the estimate's client. The estimate is linked to
 * the project either way.
 */
export async function convertEstimateToProject(
  ctx: OpContext,
  estimateSourceId: string,
  body: Record<string, unknown>,
) {
  const est = getResource(ctx.db, "estimates", estimateSourceId) as EstimateWithLines | undefined;
  // An English (UK) account says Quote for Estimate (#514, #583).
  const w = usesQuotes(getBusinessProfile(ctx.db).locale) ? quoteWording : (text: string) => text;
  if (!est || (est.visibilityState ?? 0) === 1) throw new OpError(404, w("Estimate not found"));
  const clientSourceId = est.clientSourceId;
  if (!clientSourceId)
    throw new OpError(400, w("Add a client to the estimate before converting it to a project"));
  const number = est.estimateNumber || est.sourceId;
  const targetId = stringOrNull(body.projectSourceId);

  if (!targetId && est.projectSourceId) {
    const linked = ctx.db
      .select()
      .from(projects)
      .where(eq(projects.sourceId, est.projectSourceId))
      .get();
    if (linked && !projectIsDeleted(linked))
      throw new OpError(
        409,
        `${w("Estimate")} ${number} is already part of project ${linked.title ?? ""}`.trim(),
        {
          code: "already_converted",
          projectSourceId: linked.sourceId,
        },
      );
  }

  const found = estimateServices(ctx, est);
  const projectSourceId = await asClientError(() =>
    inTransaction(ctx.db, () => {
      let id: string;
      if (targetId) {
        const existing = getResource(ctx.db, "projects", targetId) as
          | Record<string, unknown>
          | undefined;
        if (!existing || existing.visibilityState === 1)
          throw new OpError(404, "Project not found");
        assertVisible(ctx, "projects", existing);
        scopeWriteBody(ctx, "projects", {}, existing);
        if (existing.clientSourceId !== clientSourceId)
          throw new OpError(400, w("Choose a project for the estimate's client"));
        id = targetId;
      } else {
        const flat = ["flat_rate", "fixed_price", "flat"].includes(
          String(body.projectType ?? "").toLowerCase(),
        );
        const firstLine = String(est.description ?? "")
          .split("\n")[0]
          ?.trim()
          .slice(0, 200);
        const createBody: Record<string, unknown> = {
          title:
            stringOrNull(body.title)?.slice(0, 200) || firstLine || `${w("Estimate")} ${number}`,
          description: est.description ?? "",
          clientSourceId,
          projectType: flat ? "fixed_price" : "hourly_rate",
          ...(flat ? { fixedPriceAmount: estimateSubtotal(est) } : {}),
          // Hourly projects bill the services' rates when the estimate named services.
          ...(!flat && found.length ? { billingMethod: "service_rate" } : {}),
        };
        checkProjectManager(ctx, createBody);
        const created = createTypedResource(ctx.db, "projects", createBody) as
          | { sourceId?: string }
          | undefined;
        if (!created?.sourceId) throw new OpError(500, "The project couldn't be created");
        id = created.sourceId;
      }
      addProjectServices(ctx, id, found);
      ctx.db
        .update(estimates)
        .set({ projectSourceId: id })
        .where(eq(estimates.sourceId, estimateSourceId))
        .run();
      return id;
    }),
  );

  ctx.services.recordEvent("estimates.convert_to_project", "local-action", {
    userSourceId: ctx.session?.userSourceId ?? null,
    sourceId: estimateSourceId,
    projectSourceId,
    assigned: Boolean(targetId),
  });
  ctx.setStatus(targetId ? 200 : 201);
  return {
    ok: true as const,
    projectSourceId,
    data: getResource(ctx.db, "projects", projectSourceId),
  };
}

/**
 * Whether the member invoices this project as its project manager only: they manage it, and their
 * role can't create invoices otherwise (FreshBooks: a project manager can generate invoices for
 * their project, https://support.freshbooks.com/hc/en-us/articles/360004026291).
 */
export function invoicesAsProjectManager(ctx: OpContext, projectSourceId: string): boolean {
  const perms = ctx.session?.member.permissions;
  if (!perms) return false;
  if (checkApiEndpointPermission("POST", "/api/resources/invoices", perms).allowed) return false;
  return scopeOf(ctx).managedProjectIds.has(projectSourceId);
}

/**
 * The body for generate_invoice on a project. With `includeExpenses`, the project's unbilled
 * billable expenses in the invoice currency go on the same invoice, worked out here from every
 * expense on the project (not only the member's own). A project manager invoicing without the
 * Invoices permission can only choose the currency, the format and whether to bill a flat rate again:
 * the invoice holds exactly the project's unbilled time and expenses.
 */
export function projectInvoiceBody(
  ctx: OpContext,
  projectSourceId: string,
  body: Record<string, unknown>,
  managerOnly: boolean,
): { body: Record<string, unknown>; expensesAdded: number; expensesOtherCurrency: number } {
  const out: Record<string, unknown> = managerOnly
    ? {
        currencyCode: body.currencyCode,
        format: body.format,
        rebill: body.rebill === true,
        preview: body.preview === true,
        includeExpenses: true,
      }
    : { ...body };
  // The project's expenses (vendor, date, notes) only for members whose modules open expenses, as
  // clientInvoiceBody does. A project manager invoicing without Invoices sees only the totals.
  if (!managerOnly && !mayRead(ctx, "/api/expenses")) out.includeExpenses = false;
  if (!out.includeExpenses) {
    delete out.includeExpenses;
    return { body: out, expensesAdded: 0, expensesOtherCurrency: 0 };
  }
  delete out.includeExpenses;
  // A member who sees only their own expenses bills only those (clientInvoiceBody does the same).
  const own = managerOnly ? null : ownExpensesSql(ctx, "e");
  const project = ctx.db
    .select()
    .from(projects)
    .where(eq(projects.sourceId, projectSourceId))
    .get();
  const clientCurrency = project?.clientSourceId
    ? ctx.db
        .select({ currencyCode: clients.currencyCode })
        .from(clients)
        .where(eq(clients.sourceId, project.clientSourceId))
        .get()?.currencyCode
    : null;
  const currency =
    stringOrNull(out.currencyCode) ||
    clientCurrency ||
    getBusinessProfile(ctx.db).currency ||
    "USD";
  out.currencyCode = currency;
  const rows = ctx.sqlite
    .prepare(
      `SELECT e.*, c.category AS category_name
       FROM expenses e
       LEFT JOIN expense_categories c ON c.source_id = e.category_source_id
       WHERE e.project_source_id = ?${
         // Not an expense left with another client (a project moved between currencies, #660):
         // that client bills it, and this invoice couldn't.
         project?.clientSourceId
           ? " AND (e.client_source_id IS NULL OR e.client_source_id = ?)"
           : ""
       }${own ? ` AND ${own.clause}` : ""}
       ORDER BY e.date, e.id`,
    )
    .all(
      ...(project?.clientSourceId ? [projectSourceId, project.clientSourceId] : [projectSourceId]),
      ...(own?.params ?? []),
    ) as ProjectExpenseRow[];
  const { lines, otherCurrency } = billableExpenseLines(rows, projectSourceId, currency);
  out.extraLines = lines;
  return { body: out, expensesAdded: lines.length, expensesOtherCurrency: otherCurrency };
}

/**
 * generate_invoice on time picked by client (Time Tracking → Generate Invoice, and the invoice
 * editor's "Add Unbilled Time & Expenses"): with `includeExpenses`, the client's unbilled billable
 * expenses in the invoice currency go on the same invoice, with or without a project, as FreshBooks'
 * "Import Unbilled Time, Expenses and Projects" does
 * (https://support.freshbooks.com/hc/en-us/articles/231963968). An expense counts as the client's
 * when it is assigned to the client or to one of the client's projects. A member who only sees their
 * own expenses only bills those. `dateFrom` / `dateTo` pick the expenses by their date, as they pick
 * the time.
 */
export function clientInvoiceBody(
  ctx: OpContext,
  body: Record<string, unknown>,
): { body: Record<string, unknown>; expensesAdded: number; expensesOtherCurrency: number } {
  const out: Record<string, unknown> = { ...body };
  // The client's expenses (vendor, date, notes) only for members whose modules open expenses.
  const mode = mayRead(ctx, "/api/expenses") ? clientExpenseMode(out) : "none";
  delete out.includeExpenses;
  const clientSourceId = stringOrNull(out.clientSourceId);
  if (mode === "none" || !clientSourceId)
    return { body: out, expensesAdded: 0, expensesOtherCurrency: 0 };
  const clientCurrency = ctx.db
    .select({ currencyCode: clients.currencyCode })
    .from(clients)
    .where(eq(clients.sourceId, clientSourceId))
    .get()?.currencyCode;
  const currency =
    stringOrNull(out.currencyCode) ||
    clientCurrency ||
    getBusinessProfile(ctx.db).currency ||
    "USD";
  out.currencyCode = currency;
  // "projects": only the expenses assigned to the picked project(s), or to any project when no
  // projects are named (every project picked).
  const picked = mode === "projects" ? pickedProjectIds(out) : null;
  if (picked && picked.length === 0)
    return { body: out, expensesAdded: 0, expensesOtherCurrency: 0 };
  const projectIds = picked ?? [];
  const anyProject = mode === "projects" && !picked;
  const own = ownExpensesSql(ctx, "e");
  const rows = ctx.sqlite
    .prepare(
      `SELECT e.*, c.category AS category_name
       FROM expenses e
       LEFT JOIN expense_categories c ON c.source_id = e.category_source_id
       LEFT JOIN projects p ON p.source_id = e.project_source_id
       WHERE COALESCE(e.client_source_id, p.client_source_id) = ?${projectIds.length ? ` AND e.project_source_id IN ${JSON_LIST_SQL}` : ""}${anyProject ? " AND e.project_source_id IS NOT NULL AND e.project_source_id <> ''" : ""}${own ? ` AND ${own.clause}` : ""}
       ORDER BY e.date, e.id`,
    )
    .all(
      clientSourceId,
      ...(projectIds.length ? [jsonListParam(projectIds)] : []),
      ...(own?.params ?? []),
    ) as ProjectExpenseRow[];
  // The review's date range applies to expenses too, by the expense's date (#242).
  const range = timeInvoiceRange(out);
  const inRange =
    typeof range === "string" ? rows : rows.filter((e) => inTimeInvoiceRange(e.date, range));
  const { lines, otherCurrency } = unbilledExpenseLines(inRange, currency);
  const given = Array.isArray(out.extraLines) ? (out.extraLines as unknown[]) : [];
  out.extraLines = [...given, ...lines];
  return { body: out, expensesAdded: lines.length, expensesOtherCurrency: otherCurrency };
}

/**
 * Which of the client's unbilled expenses go on the invoice, as FreshBooks' review step offers:
 * "all" (every unbilled billable expense of the client), "projects" (only those assigned to the
 * picked projects) or "none". `includeExpenses: true` is "projects" when time is picked for one
 * project, else "all".
 */
export type ClientExpenseMode = "all" | "projects" | "none";

function clientExpenseMode(body: Record<string, unknown>): ClientExpenseMode {
  const v = body.includeExpenses;
  if (v === "all" || v === "projects" || v === "none") return v;
  if (v === true) return stringOrNull(body.projectSourceId) ? "projects" : "all";
  return "none";
}

/**
 * The projects picked for the invoice: `projectSourceIds` (review step) or `projectSourceId`; null
 * when neither is given (every project).
 */
function pickedProjectIds(body: Record<string, unknown>): string[] | null {
  if (Array.isArray(body.projectSourceIds))
    return [...new Set((body.projectSourceIds as unknown[]).map(String).filter(Boolean))];
  const one = stringOrNull(body.projectSourceId);
  return one ? [one] : null;
}

/** One project's (or, with projectSourceId null, no project's) unbilled time and expenses. */
export type UnbilledProjectSummary = {
  projectSourceId: string | null;
  title: string;
  seconds: number;
  amount: number;
  entries: number;
  unratedSeconds: number;
  expenseCount: number;
  expenseAmount: number;
};

/** A client's unbilled billable time and expenses, valued as generate_invoice would bill them. */
export type UnbilledClientSummary = {
  clientSourceId: string;
  /** The client's name, for clients the list doesn't show (archived). */
  clientName: string;
  /** Archived (or deleted): not in the active client list, but its time can still be billed. */
  archived: boolean;
  currencyCode: string;
  seconds: number;
  amount: number;
  entries: number;
  unratedSeconds: number;
  expenseCount: number;
  expenseAmount: number;
  /** Unbilled billable expenses in another currency than the client's (can't go on the invoice). */
  expensesOtherCurrency: number;
  projects: UnbilledProjectSummary[];
};

/**
 * Time Tracking → Generate Invoice, the client step: each client with unbilled billable time or
 * expenses, the time valued with the same rate rule as generate_invoice (project, service or team
 * member rate, flat-rate projects once) and the expenses with their markup in the client's currency.
 * FreshBooks: "Select your Client, any unbilled hours will show up next to their name"
 * (https://support.freshbooks.com/hc/en-us/articles/227602308). Only clients the member's Client
 * Access lets them see, and only their own expenses for members who see only their own.
 * `dateFrom` / `dateTo` narrow the time and expenses to the review's date range (a flat-rate project
 * with no time isn't dated, so it stays), and `format` values the time as that invoice format rounds
 * it (detailed per entry; grouped and simple per line).
 */
export function unbilledByClient(
  ctx: OpContext,
  opts: Record<string, unknown> = {},
): UnbilledClientSummary[] {
  const allow = clientFilterOf(ctx) ?? (() => true);
  const base = getBusinessProfile(ctx.db).currency || "USD";
  const range = timeInvoiceRange(opts);
  if (typeof range === "string") throw new OpError(400, range);
  const format = opts.format === undefined ? "detailed" : timeInvoiceFormat(opts.format);
  if (!format) throw new OpError(400, "Invoice format must be detailed, grouped or simple");
  const clientRows = ctx.db
    .select({
      sourceId: clients.sourceId,
      currencyCode: clients.currencyCode,
      organization: clients.organization,
      firstName: clients.firstName,
      lastName: clients.lastName,
      email: clients.email,
      visibilityState: clients.visibilityState,
    })
    .from(clients)
    .all();
  const currencyOf = new Map(clientRows.map((c) => [c.sourceId, c.currencyCode || base]));
  const clientById = new Map(clientRows.map((c) => [c.sourceId, c]));
  const projectRows = ctx.db
    .select({
      sourceId: projects.sourceId,
      title: projects.title,
      clientSourceId: projects.clientSourceId,
    })
    .from(projects)
    .all();
  const projectById = new Map(projectRows.map((p) => [p.sourceId, p]));

  const out = new Map<string, UnbilledClientSummary>();
  const clientEntry = (clientSourceId: string) => {
    let c = out.get(clientSourceId);
    if (!c) {
      const row = clientById.get(clientSourceId);
      c = {
        clientSourceId,
        clientName:
          row?.organization ||
          [row?.firstName, row?.lastName].filter(Boolean).join(" ") ||
          row?.email ||
          "",
        archived: Number(row?.visibilityState ?? 0) !== 0,
        currencyCode: currencyOf.get(clientSourceId) ?? base,
        seconds: 0,
        amount: 0,
        entries: 0,
        unratedSeconds: 0,
        expenseCount: 0,
        expenseAmount: 0,
        expensesOtherCurrency: 0,
        projects: [],
      };
      out.set(clientSourceId, c);
    }
    return c;
  };
  const projectEntry = (c: UnbilledClientSummary, projectSourceId: string | null) => {
    let p = c.projects.find((x) => x.projectSourceId === projectSourceId);
    if (!p) {
      p = {
        projectSourceId,
        title: projectSourceId ? (projectById.get(projectSourceId)?.title ?? "") : "",
        seconds: 0,
        amount: 0,
        entries: 0,
        unratedSeconds: 0,
        expenseCount: 0,
        expenseAmount: 0,
      };
      c.projects.push(p);
    }
    return p;
  };

  // Time, keyed by client and project (the client is the entry's, else its project's).
  const SEP = "\u0000";
  const { byProject } = valueUnbilledTime(
    ctx.db,
    (te) => inTimeInvoiceRange(entryDate(te), range),
    (te, rates) =>
      `${te.clientSourceId ?? rates.project(te.projectSourceId)?.clientSourceId ?? ""}${SEP}${te.projectSourceId ?? ""}`,
    format,
  );
  for (const [key, v] of byProject) {
    const [clientSourceId, projectSourceId] = key.split(SEP);
    if (!clientSourceId || !allow(clientSourceId)) continue;
    const c = clientEntry(clientSourceId);
    const p = projectEntry(c, projectSourceId || null);
    p.seconds += v.seconds;
    p.amount = addMoney(p.amount, v.amount);
    p.entries += v.entries;
    p.unratedSeconds += v.unratedSeconds;
    c.seconds += v.seconds;
    c.amount = addMoney(c.amount, v.amount);
    c.entries += v.entries;
    c.unratedSeconds += v.unratedSeconds;
  }

  // Flat-rate projects with a price and no unbilled time still bill their price once (#242).
  for (const proj of flatProjectsWithoutTime(ctx.db)) {
    if (!proj.clientSourceId || !allow(proj.clientSourceId)) continue;
    const c = clientEntry(proj.clientSourceId);
    const amount = flatProjectBalance(proj, c.currencyCode);
    const p = projectEntry(c, proj.sourceId);
    p.amount = addMoney(p.amount, amount);
    c.amount = addMoney(c.amount, amount);
  }

  // Expenses assigned to the client or to one of the client's projects, as clientInvoiceBody bills.
  const own = ownExpensesSql(ctx, "e");
  const rows = ctx.sqlite
    .prepare(
      `SELECT e.*, COALESCE(e.client_source_id, p.client_source_id) AS bill_client_id
       FROM expenses e
       LEFT JOIN projects p ON p.source_id = e.project_source_id
       WHERE COALESCE(e.client_source_id, p.client_source_id) IS NOT NULL
         AND e.billable = 1${own ? ` AND ${own.clause}` : ""}
       ORDER BY e.date, e.id`,
    )
    .all(...(own?.params ?? [])) as Array<ProjectExpenseRow & { bill_client_id: string }>;
  for (const e of rows) {
    if (!isUnbilledBillableExpense(e) || !allow(e.bill_client_id)) continue;
    if (!inTimeInvoiceRange(e.date, range)) continue;
    const c = clientEntry(e.bill_client_id);
    if (String(e.currency_code ?? c.currencyCode).toUpperCase() !== c.currencyCode.toUpperCase()) {
      c.expensesOtherCurrency += 1;
      continue;
    }
    const amount = expenseBilledAmount(e, c.currencyCode);
    const p = projectEntry(c, e.project_source_id ? String(e.project_source_id) : null);
    p.expenseCount += 1;
    p.expenseAmount = addMoney(p.expenseAmount, amount);
    c.expenseCount += 1;
    c.expenseAmount = addMoney(c.expenseAmount, amount);
  }

  for (const c of out.values())
    c.projects.sort(
      (a, b) =>
        Number(a.projectSourceId === null) - Number(b.projectSourceId === null) ||
        a.title.localeCompare(b.title),
    );
  return [...out.values()].filter((c) => c.entries > 0 || c.expenseCount > 0 || c.amount > 0);
}
