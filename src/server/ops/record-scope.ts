/**
 * Applies the row-level rules of src/server/services/record-scope.ts to op input and output.
 * Used by the generic resources ops, the expense ops and the AI ops; the MCP tools run those same
 * ops, so REST, actions and MCP all get one behaviour.
 *
 * Records outside a member's scope answer 404 (not 403), so IDs of other people's records leak nothing.
 */
import { eq } from "drizzle-orm";
import { JSON_LIST_SQL, inJsonArray, jsonListParam } from "../../db/sql-lists";
import { estimates, invoices, projects, users } from "../../db/schema";
import {
  canSeeProject,
  canSeeRow,
  clientAllowed,
  clientLinkOf,
  CLIENT_LINKED_RESOURCES,
  isOwnTimeEntry,
  isUnscoped,
  pickedClient,
  ownsExpense,
  READ_ONLY_CLIENT_RESOURCES,
  recordScopeFor,
  SCOPED_RESOURCES,
} from "../services/record-scope";
import type { ClientParentTable, RecordScope } from "../services/record-scope";
import {
  isAccountEmailType,
  redactDocumentLinks,
  notificationEmailAccess,
  sentEmailModuleAllows,
} from "../../shared/account-emails";
import { unwrapBody } from "../repositories/resources";
import { lineTimeEntryIds } from "../../shared/line-time-entries";
import { listTeamMembers } from "../services/auth-service";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { sessionOf } from "./domain-shared";
import { OpError } from "./types";
import type { OpContext } from "./types";

export function scopeOf(ctx: OpContext): RecordScope {
  const { member } = sessionOf(ctx);
  const user = ctx.db
    .select({ identityUuid: users.identityUuid })
    .from(users)
    .where(eq(users.sourceId, member.userSourceId))
    .get();
  const ownerIds = [member.userSourceId, user?.identityUuid].filter((v): v is string => Boolean(v));
  // The projects this member manages (Projects → Edit → Project manager).
  const managed = ownerIds.length
    ? ctx.db
        .select({ sourceId: projects.sourceId })
        .from(projects)
        .where(inJsonArray(projects.projectManagerId, ownerIds))
        .all()
        .map((p) => p.sourceId)
    : [];
  return recordScopeFor(member, [user?.identityUuid], managed);
}

function expenseOwnedLookup(ctx: OpContext, scope: RecordScope) {
  const cache = new Map<string, boolean>();
  return (expenseSourceId: string) => {
    let owned = cache.get(expenseSourceId);
    if (owned === undefined) {
      const row = ctx.sqlite
        .prepare("SELECT staff_source_id FROM expenses WHERE source_id = ?")
        .get(expenseSourceId) as Record<string, unknown> | undefined;
      owned = Boolean(row) && ownsExpense(scope, row!);
      cache.set(expenseSourceId, owned);
    }
    return owned;
  };
}

/**
 * The clients tied to a member's work: clients of the projects they're assigned to, and of the
 * time entries and expenses they logged (directly, or through the entry's project).
 */
export function relatedClientIds(ctx: OpContext, scope: RecordScope): Set<string> {
  const owners = [...scope.ownerIds];
  const projects = [...scope.assignedProjectIds, ...scope.managedProjectIds];
  // Each list is one JSON parameter: Durable Object SQLite allows 100 bound parameters per statement.
  const rows = ctx.sqlite
    .prepare(
      `SELECT client_source_id AS id FROM projects WHERE source_id IN ${JSON_LIST_SQL}
       UNION SELECT client_source_id FROM time_entries
         WHERE identity_source_id IN ${JSON_LIST_SQL}
           AND NOT (COALESCE(active_timer, 0) = 1 AND COALESCE(is_logged, 0) = 0)
       UNION SELECT p.client_source_id FROM time_entries t JOIN projects p ON p.source_id = t.project_source_id
         WHERE t.identity_source_id IN ${JSON_LIST_SQL}
           AND NOT (COALESCE(t.active_timer, 0) = 1 AND COALESCE(t.is_logged, 0) = 0)
       UNION SELECT client_source_id FROM expenses WHERE staff_source_id IN ${JSON_LIST_SQL}`,
    )
    .all(
      jsonListParam(projects),
      jsonListParam(owners),
      jsonListParam(owners),
      jsonListParam(owners),
    ) as Array<{ id: string | null }>;
  return new Set(rows.map((r) => r.id).filter((id): id is string => Boolean(id)));
}

function clientRelatedLookup(ctx: OpContext, scope: RecordScope) {
  let ids: Set<string> | null = null;
  return (clientSourceId: string) => {
    const id = clientSourceId.trim();
    if (!id || scope.clients === "all") return true;
    ids ??= relatedClientIds(ctx, scope);
    return ids.has(id) || pickedClient(scope, id);
  };
}

const PARENT_TABLES: Record<ClientParentTable, true> = {
  invoices: true,
  estimates: true,
  credit_notes: true,
  projects: true,
  expenses: true,
};

/** The client of a parent record (an invoice of a line, the project of a time entry, ...), cached. */
function parentClientLookup(ctx: OpContext) {
  const cache = new Map<string, string | null>();
  return (table: ClientParentTable, sourceId: string): string | null => {
    if (!PARENT_TABLES[table]) return null;
    const key = `${table}:${sourceId}`;
    if (!cache.has(key)) {
      const row =
        table === "expenses"
          ? (ctx.sqlite
              .prepare(
                `SELECT COALESCE(NULLIF(e.client_source_id, ''), p.client_source_id) AS id
                 FROM expenses e
                 LEFT JOIN projects p ON p.source_id = e.project_source_id
                 WHERE e.source_id = ?`,
              )
              .get(sourceId) as { id: string | null } | undefined)
          : (ctx.sqlite
              .prepare(`SELECT client_source_id AS id FROM ${table} WHERE source_id = ?`)
              .get(sourceId) as { id: string | null } | undefined);
      cache.set(key, row?.id ?? null);
    }
    return cache.get(key) ?? null;
  };
}

/**
 * Client Access check for rows of `resource`: true when the row's client (its own, or its parent's)
 * is one the member may see, or it has none.
 */
function clientAccessLookup(ctx: OpContext, scope: RecordScope) {
  const parentClient = parentClientLookup(ctx);
  return (resource: string, row: Record<string, unknown>): boolean => {
    if (!scope.clientAccess || !CLIENT_LINKED_RESOURCES.has(resource)) return true;
    const link = clientLinkOf(resource, row);
    if (link.kind === "client") return clientAllowed(scope, link.clientSourceId);
    if (link.kind === "parent")
      return clientAllowed(scope, link.sourceId ? parentClient(link.table, link.sourceId) : null);
    return true;
  };
}

/**
 * Whether Client Access lets the member see a client's records (always true for members who see
 * every client). For ops that work on one client or a record they've already loaded.
 */
export function canSeeClient(ctx: OpContext, clientSourceId: string | null | undefined): boolean {
  if (!ctx.session) return true;
  const id = clientSourceId == null ? null : String(clientSourceId).trim() || null;
  return clientAllowed(scopeOf(ctx), id);
}

/**
 * A predicate for reports and the dashboard: whether rows of this client may be counted, or null
 * when the member sees every client (no filtering needed).
 */
export function clientFilterOf(
  ctx: OpContext,
): ((clientSourceId: string | null) => boolean) | null {
  if (!ctx.session) return null;
  const scope = scopeOf(ctx);
  if (!scope.clientAccess) return null;
  return (clientSourceId) => clientAllowed(scope, clientSourceId);
}

/**
 * Invite, password reset and sign-in emails (src/shared/account-emails.ts) are shown only to
 * owners: they're about who can get into the account, whatever module the member can see.
 * Agreement emails (#361) need the module agreements sit in (Estimates), as /api/agreements does:
 * they carry the agreement's title, its signers and its text.
 */
export function canSeeSentEmail(ctx: OpContext, row: unknown): boolean {
  if (!ctx.session || ctx.session.member.role === "owner") return true;
  if (!isRecord(row)) return false;
  const type = String(row.entityType ?? row.entity_type ?? "") || null;
  if (isAccountEmailType(type)) return false;
  // An emailed report (More Actions → Send…, #962): only for members who may view that report,
  // and never for members whose Client Access is limited (a report isn't one client's).
  if (type?.toLowerCase() === "report") {
    if (scopeOf(ctx).clientAccess) return false;
    const reportType = String(row.entitySourceId ?? row.entity_source_id ?? "");
    if (!/^[\w:-]+$/.test(reportType)) return false;
    return checkApiEndpointPermission(
      "GET",
      `/api/reports/${reportType}`,
      ctx.session.member.permissions,
    ).allowed;
  }
  // Notification emails go by the event they are about, as the bell does: an off-site backup
  // failure is the owner's, a security notice the owners' and admins', a client's comment needs
  // the module of the document it was left on.
  if (type?.toLowerCase() === "notification") return canSeeNotificationEmail(ctx, row);
  // Every other email needs the module of the document it belongs to (sentEmailModuleAllows):
  // invoice emails need Invoices, whichever page lists them (Clients → Sent Emails included).
  return sentEmailModuleAllows(type, ctx.session.member.permissions.modules);
}

function canSeeNotificationEmail(ctx: OpContext, row: Record<string, unknown>): boolean {
  const { role, modules } = ctx.session!.member.permissions;
  const raw = isRecord(row.rawJson) ? row.rawJson : isRecord(row.raw_json) ? row.raw_json : {};
  const access = notificationEmailAccess(typeof raw.type === "string" ? raw.type : null);
  if (!access) return false;
  if ("only" in access) return access.only === "admin" && role === "admin";
  const allows = (module: string) =>
    (modules as Record<string, boolean | undefined>)[module] === true;
  if ("module" in access)
    return allows(access.module) || (access.orModule ? allows(access.orModule) : false);
  // A client's comment: on a project, an estimate or an invoice.
  const docId = String(row.entitySourceId ?? row.entity_source_id ?? "");
  if (!docId) return false;
  const on = (table: typeof projects | typeof estimates | typeof invoices) =>
    Boolean(
      ctx.db
        .select({ sourceId: table.sourceId })
        .from(table)
        .where(eq(table.sourceId, docId))
        .get(),
    );
  if (on(projects)) return allows("projects");
  if (on(estimates)) return allows("estimates");
  if (on(invoices)) return allows("invoices");
  return false;
}

/**
 * A sent email as this member may read it: links in its body that open a document they can't see
 * without signing in are removed (redactDocumentLinks). Owners see it as stored.
 */
export function visibleSentEmail<T>(ctx: OpContext, row: T): T {
  if (!ctx.session || ctx.session.member.role === "owner" || !isRecord(row)) return row;
  const modules = ctx.session.member.permissions.modules;
  const out: Record<string, unknown> = { ...row };
  for (const k of ["body", "bodyHtml", "body_html", "message", "previewUrl", "preview_url"])
    if (typeof out[k] === "string") out[k] = redactDocumentLinks(out[k] as string, modules);
  if (isRecord(out.rawJson)) {
    const raw: Record<string, unknown> = { ...out.rawJson };
    for (const k of ["body", "message", "body_html", "bodyHtml"])
      if (typeof raw[k] === "string") raw[k] = redactDocumentLinks(raw[k] as string, modules);
    out.rawJson = raw;
  }
  return out as T;
}

/**
 * History notes (auditLogs: the team's internal comments on an invoice or an estimate, and history
 * imported from FreshBooks) need the module of the document they are on: the route opens with
 * Invoices or Estimates, so each row is checked. A row that names no document needs both.
 */
export function canSeeAuditLog(ctx: OpContext, row: unknown): boolean {
  if (!ctx.session || ctx.session.member.role === "owner") return true;
  if (!isRecord(row)) return false;
  const { modules } = ctx.session.member.permissions;
  const raw = isRecord(row.rawJson) ? row.rawJson : {};
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = row[k] ?? raw[k];
      if (v !== undefined && v !== null && String(v) !== "") return String(v);
    }
    return "";
  };
  const type = pick("entityType", "entity_type").toLowerCase();
  const onInvoice =
    type === "invoice" ||
    (!type && Boolean(pick("invoiceSourceId", "invoice_source_id", "invoiceid")));
  const onEstimate =
    type === "estimate" ||
    (!type && Boolean(pick("estimateSourceId", "estimate_source_id", "estimateid")));
  if (onInvoice && !onEstimate) return modules.invoices === true;
  if (onEstimate && !onInvoice) return modules.estimates === true;
  return modules.invoices === true && modules.estimates === true;
}

/** Drops the rows of `resource` the member may not see. */
export function filterVisible<T>(ctx: OpContext, resource: string, rows: T): T {
  if (resource === "sentEmails" && Array.isArray(rows))
    rows = rows.filter((row) => canSeeSentEmail(ctx, row)) as T;
  if (resource === "auditLogs" && Array.isArray(rows))
    rows = rows.filter((row) => canSeeAuditLog(ctx, row)) as T;
  if (!SCOPED_RESOURCES.has(resource) || !Array.isArray(rows)) return rows;
  const scope = scopeOf(ctx);
  if (isUnscoped(scope)) return rows;
  const owned = expenseOwnedLookup(ctx, scope);
  const related = clientRelatedLookup(ctx, scope);
  const access = clientAccessLookup(ctx, scope);
  return rows.filter(
    (row) =>
      canSeeRow(scope, resource, row as Record<string, unknown>, owned, related) &&
      access(resource, row as Record<string, unknown>),
  ) as T;
}

/**
 * A delete by a member without Delete Records: allowed only for their own time entry, or their own
 * expense that isn't on an invoice (FreshBooks: employees manage only their own time and expenses). Every
 * other delete needs the capability. The API check lets these requests through to here
 * (OWN_WORK_DELETE in src/shared/api-permissions.ts).
 */
export function assertMayDelete(ctx: OpContext, resource: string, row: unknown): void {
  const perms = ctx.session?.member.permissions;
  if (!perms || perms.capabilities.canDeleteRecords) return;
  const denied = new OpError(
    403,
    `Role '${perms.role}' does not have permission to delete records`,
  );
  if (!isRecord(row)) throw denied;
  const scope = scopeOf(ctx);
  if (resource === "timeEntries") {
    // Billed time is refused by the delete itself (409), for every role.
    if (!isOwnTimeEntry(scope, row)) throw denied;
    return;
  }
  if (resource === "expenses") {
    const staff = row.staffSourceId ?? row.staff_source_id;
    if (staff === null || staff === undefined || !scope.ownerIds.has(String(staff))) throw denied;
    if (Number(row.status) === 2 || row.invoiceSourceId || row.invoice_source_id)
      throw new OpError(409, "This expense is on an invoice, so it can't be deleted");
    return;
  }
  throw denied;
}

/** 404 when the record exists but is outside the member's scope. */
export function assertVisible(ctx: OpContext, resource: string, row: unknown): void {
  if (resource === "sentEmails" && !canSeeSentEmail(ctx, row)) throw new OpError(404, "Not found");
  if (resource === "auditLogs" && !canSeeAuditLog(ctx, row)) throw new OpError(404, "Not found");
  if (!SCOPED_RESOURCES.has(resource) || !row || typeof row !== "object") return;
  const scope = scopeOf(ctx);
  if (isUnscoped(scope)) return;
  if (
    !canSeeRow(
      scope,
      resource,
      row as Record<string, unknown>,
      expenseOwnedLookup(ctx, scope),
      clientRelatedLookup(ctx, scope),
    ) ||
    !clientAccessLookup(ctx, scope)(resource, row as Record<string, unknown>)
  ) {
    throw new OpError(404, "Not found");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bodyValue(body: Record<string, unknown>, ...keys: string[]): string | null | undefined {
  let sawNull = false;
  for (const k of keys) {
    // Skip undefined, null and blank strings so an empty alias never masks a populated one (matching ?? writes).
    if (body[k] === undefined) continue;
    if (body[k] === null) {
      sawNull = true;
      continue;
    }
    const trimmed = String(body[k]).trim();
    if (trimmed) return trimmed;
    sawNull = true;
  }
  return sawNull ? null : undefined;
}

/** Every distinct non-empty trimmed value present under any of `keys`. */
function bodyValues(body: Record<string, unknown>, ...keys: string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const value = body[k];
    if (value === undefined || value === null) continue;
    const trimmed = String(value).trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/**
 * Members who see only their assigned projects put expenses and mileage trips only on those, as
 * they log time only on those: a project they aren't on (even one with no client, or a client they
 * work with) is refused. An expense already on such a project may keep it (`current`).
 */
export function assertExpenseProjectAssigned(
  ctx: OpContext,
  body: Record<string, unknown>,
  current?: string | null,
): void {
  if (!ctx.session) return;
  const scope = scopeOf(ctx);
  if (scope.projects !== "assigned") return;
  for (const projectId of bodyValues(
    body,
    "projectSourceId",
    "project_source_id",
    "project_id",
    "projectid",
  )) {
    if (projectId !== (current ?? undefined) && !canSeeProject(scope, projectId))
      throw new OpError(403, "You can only add expenses to projects you're assigned to");
  }
}

/**
 * Checks (and where needed rewrites) the body of a create or update on a scoped resource:
 * - members limited to their own time see only their own entries, so they can't log time for
 *   someone else: the entry is always theirs.
 * - members who see only their assigned projects can only log time on those (an entry already on a
 *   project they've since been taken off may keep it), and can't add projects or change their
 *   settings unless they manage the project (#681). A manager who sees only the clients they work
 *   with can move the project only to one of those.
 * - child rows of an expense (taxes, attachments) need the expense to be in scope.
 * `existing` is the record being changed (omitted for a create). Returns the body to use.
 */
export function scopeWriteBody(
  ctx: OpContext,
  resource: string,
  body: Record<string, unknown>,
  existing?: unknown,
): Record<string, unknown> {
  if (!SCOPED_RESOURCES.has(resource)) return body;
  const scope = scopeOf(ctx);
  if (resource === "timeEntries") assertTimeEntryMember(ctx, scope, body, existing);
  if (isUnscoped(scope)) return body;
  // The repository also accepts the body wrapped as { time_entry: {...} }: check what it will use.
  const wrapped = resource === "timeEntries" && isRecord(body.time_entry);
  const out: Record<string, unknown> = wrapped
    ? { ...(body.time_entry as Record<string, unknown>) }
    : { ...body };

  // A contractor only views their projects, unless they're the project's manager (FreshBooks: the
  // project manager can edit the project).
  const managedTarget =
    resource === "projects"
      ? isRecord(existing)
        ? bodyValue(existing, "sourceId", "source_id")
        : undefined
      : bodyValue(out, "projectSourceId", "project_source_id", "project_id");
  const manages = Boolean(managedTarget && scope.managedProjectIds.has(managedTarget));
  if (resource === "projects" && scope.projects === "assigned" && !existing) {
    throw new OpError(
      403,
      "Your role works on the projects it's assigned to; an owner, admin or manager adds new ones",
    );
  }
  if (resource === "projectServices" && scope.projects === "assigned") {
    for (const projectId of bodyValues(
      out,
      "projectSourceId",
      "project_source_id",
      "project_id",
      "projectid",
    )) {
      if (!canSeeProject(scope, projectId)) throw new OpError(404, "Project not found");
    }
  }
  // Members who see only their assigned projects (employees, contractors) view them and track time
  // on them; the project's rate, billing method, client, services and archiving are for owners,
  // admins and managers, or the project's own manager (FreshBooks; #681). Comments and files have
  // their own endpoints.
  if (
    (resource === "projects" || resource === "projectServices") &&
    (scope.projectsReadOnly || scope.projects === "assigned") &&
    !manages
  ) {
    throw new OpError(
      403,
      scope.projectsReadOnly
        ? "Your role can view its assigned projects but not change them"
        : "Your role can view its projects and track time on them; an owner, admin or manager changes their settings",
    );
  }

  // A project manager who sees only the clients they work with picks the project's client from
  // those, as in FreshBooks, where Edit Project offers only the clients the member can see. Every
  // key the repository reads is checked: a project's client makes that client theirs to read.
  if (resource === "projects" && scope.clients === "related") {
    const current = isRecord(existing)
      ? bodyValue(existing, "clientSourceId", "client_source_id")
      : undefined;
    const related = clientRelatedLookup(ctx, scope);
    for (const key of PROJECT_CLIENT_KEYS) {
      const next = bodyValue(out, key);
      if (next && next !== current && !related(next)) throw new OpError(404, "Client not found");
    }
  }

  if (READ_ONLY_CLIENT_RESOURCES.has(resource) && scope.clients === "related") {
    throw new OpError(403, "Your role can view the clients you work with but not change them");
  }

  if (resource === "timeEntries") {
    if (scope.timeEntries === "own") {
      // assertTimeEntryMember refused anyone else's id: their own entry stays theirs, and a
      // project manager changing a team member's entry leaves it that member's.
      delete out.identity_id;
      if (isRecord(existing)) {
        delete out.identitySourceId;
      } else {
        out.identitySourceId = scope.userSourceId;
      }
    }
    const current = isRecord(existing)
      ? bodyValue(existing, "projectSourceId", "project_source_id")
      : undefined;
    for (const projectId of bodyValues(
      out,
      "projectSourceId",
      "project_source_id",
      "project_id",
      "projectid",
    )) {
      if (projectId !== current && !canSeeProject(scope, projectId)) {
        throw new OpError(403, "You can only log time on projects you're assigned to");
      }
    }
  }

  if (resource === "expenses")
    assertExpenseProjectAssigned(
      ctx,
      out,
      isRecord(existing) ? bodyValue(existing, "projectSourceId", "project_source_id") : undefined,
    );

  if (resource === "expenseTaxes" || resource === "expenseAttachments") {
    const owned = expenseOwnedLookup(ctx, scope);
    for (const expenseId of bodyValues(
      out,
      "expenseSourceId",
      "expense_source_id",
      "expenseid",
      "expense_id",
    )) {
      if (!owned(expenseId)) throw new OpError(404, "Expense not found");
    }
  }

  if (resource === "creditNotes" && scope.projects === "assigned" && Array.isArray(out.lines)) {
    const kept = new Set(
      isRecord(existing) ? lineProjectIds(existing.lines ?? existing.linesJson) : [],
    );
    for (const pid of lineProjectIds(out.lines)) {
      if (!kept.has(pid) && !canSeeProject(scope, pid)) {
        throw new OpError(404, "Project not found");
      }
    }
  }

  if (resource === "invoices" || resource === "invoiceLines") {
    assertLineRefsVisible(
      ctx,
      resource === "invoiceLines"
        ? [out]
        : parseLines(out.lines ?? out.linesJson ?? out.lines_json),
    );
  }

  if (CLIENT_LINKED_RESOURCES.has(resource))
    assertClientRefsVisible(ctx, out, { scope, resource, skipClient: resource === "clients" });

  return out;
}

/**
 * Who a time entry is logged for (FreshBooks: owners, admins and managers log and edit time for
 * their team, https://support.freshbooks.com/hc/en-us/articles/360004025971, "except contractors,
 * who can only edit their own time", https://support.freshbooks.com/hc/en-us/articles/115002137288):
 * - members limited to their own time can only name themselves: anyone else is a 403;
 * - everyone else can name an active (or invited) member of the team who isn't a contractor.
 * An update that keeps the entry's member is fine (a member who has since left, or a project
 * manager editing a teammate's entry). Exported for copy_previous_week.
 */
export function assertTimeEntryMember(
  ctx: OpContext,
  scope: RecordScope,
  body: Record<string, unknown>,
  existing?: unknown,
): void {
  const fields = isRecord(body.time_entry) ? body.time_entry : body;
  const askedIds = bodyValues(fields, "identitySourceId", "identity_source_id", "identity_id");
  const existingId = isRecord(existing)
    ? bodyValue(existing, "identitySourceId", "identity_source_id")
    : undefined;
  const unchecked = askedIds.filter((id) => !scope.ownerIds.has(id) && id !== existingId);
  if (unchecked.length === 0) return;
  if (scope.timeEntries === "own") throw new OpError(403, "You can only log your own time");
  const active = listTeamMembers(ctx.db).filter((m) => m.active);
  const identityUuid = new Map<string, string>();
  const userIds = active.map((m) => m.userSourceId).filter(Boolean);
  if (userIds.length) {
    for (const u of ctx.db
      .select({ sourceId: users.sourceId, identityUuid: users.identityUuid })
      .from(users)
      .where(inJsonArray(users.sourceId, userIds))
      .all())
      if (u.identityUuid) identityUuid.set(u.sourceId, u.identityUuid);
  }
  for (const asked of unchecked) {
    const member = active.find(
      (m) =>
        m.userSourceId === asked ||
        m.sourceId === asked ||
        identityUuid.get(m.userSourceId) === asked,
    );
    if (!member)
      throw new OpError(400, "Time can only be logged for an active member of your team");
    if (member.role === "contractor")
      throw new OpError(403, "Contractors log their own time, so time can't be logged for them");
  }
}

/**
 * A record can't be put on (or moved to) a client the member can't see, nor added under or linked
 * to a record (an invoice, a project, an expense, ...) of such a client. That covers Client Access,
 * and members who see only the clients they work with (employees, contractors): a client they name
 * on their own expense or time would otherwise become one they work with, and so readable. As in
 * FreshBooks, where the client pickers offer only the clients the member can see. 404s, so ids of
 * hidden clients' records leak nothing. Every key a write reads is checked, not only the first.
 */
export function assertClientRefsVisible(
  ctx: OpContext,
  sentBody: Record<string, unknown>,
  opts: { scope?: RecordScope; resource?: string; skipClient?: boolean } = {},
): void {
  if (!ctx.session) return;
  const body = unwrapBody(sentBody, opts.resource);
  const scope = opts.scope ?? scopeOf(ctx);
  const related = scope.clients === "related" ? clientRelatedLookup(ctx, scope) : null;
  if (!scope.clientAccess && !related) return;
  const sees = (clientSourceId: string | null) =>
    !clientSourceId ||
    (clientAllowed(scope, clientSourceId) && (!related || related(clientSourceId)));
  if (!opts.skipClient) {
    for (const key of CLIENT_KEYS) {
      const clientId = bodyValue(body, key);
      if (clientId && !sees(clientId)) throw new OpError(404, "Client not found");
    }
  }
  const parentClient = parentClientLookup(ctx);
  for (const [table, keys] of PARENT_KEYS) {
    for (const key of keys) {
      const id = bodyValue(body, key);
      if (id && !sees(parentClient(table, id)))
        throw new OpError(404, `${PARENT_LABELS[table]} not found`);
    }
  }
  for (const key of ["projectSourceIds", "project_source_ids"]) {
    const raw = body[key];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      const pid = item === null || item === undefined ? "" : String(item).trim();
      if (pid && !sees(parentClient("projects", pid))) throw new OpError(404, "Project not found");
    }
  }
  // A recurring template's lines may come as `linesJson`, a list or its JSON text.
  const lineSources = [
    ...parseLines(body.lines ?? body.linesJson ?? body.lines_json),
    ...parseLines(body.extraLines),
  ];
  for (const pid of lineProjectIds(lineSources)) {
    if (!sees(parentClient("projects", pid))) throw new OpError(404, "Project not found");
  }
  for (const expId of lineExpenseIds(lineSources)) {
    const row = ctx.sqlite.prepare("SELECT * FROM expenses WHERE source_id = ?").get(expId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new OpError(404, "Expense not found");
    try {
      assertVisible(ctx, "expenses", row);
    } catch {
      throw new OpError(404, "Expense not found");
    }
  }
}

/** Checks time entry and expense references inside invoice lines against the caller's scope. */
function assertLineRefsVisible(ctx: OpContext, lines: Record<string, unknown>[]): void {
  if (!ctx.session || lines.length === 0) return;
  for (const teId of lineTimeEntryRefs(lines)) {
    const row = ctx.sqlite.prepare("SELECT * FROM time_entries WHERE source_id = ?").get(teId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new OpError(404, "Time entry not found");
    try {
      assertVisible(ctx, "timeEntries", row);
    } catch {
      throw new OpError(404, "Time entry not found");
    }
  }
  for (const expId of lineExpenseIds(lines)) {
    const row = ctx.sqlite.prepare("SELECT * FROM expenses WHERE source_id = ?").get(expId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new OpError(404, "Expense not found");
    try {
      assertVisible(ctx, "expenses", row);
    } catch {
      throw new OpError(404, "Expense not found");
    }
  }
}

function parseLines(sent: unknown): Record<string, unknown>[] {
  let lines = sent;
  if (typeof sent === "string") {
    try {
      lines = JSON.parse(sent);
    } catch {
      return []; // The write refuses a list it can't read.
    }
  }
  if (!Array.isArray(lines)) return [];
  return lines.filter(isRecord);
}

function lineProjectIds(sent: unknown): string[] {
  const lines = parseLines(sent);
  const out: string[] = [];
  for (const line of lines) {
    for (const key of LINE_PROJECT_KEYS) {
      const id = bodyValue(line, key);
      if (id) out.push(id);
    }
    if (isRecord(line.rawJson)) {
      for (const key of LINE_PROJECT_KEYS) {
        const id = bodyValue(line.rawJson, key);
        if (id) out.push(id);
      }
    }
  }
  return out;
}

function lineExpenseIds(lines: Record<string, unknown>[]): string[] {
  const out: string[] = [];
  const collect = (obj: Record<string, unknown>) => {
    for (const key of LINE_EXPENSE_KEYS) {
      const id = bodyValue(obj, key);
      if (!id) continue;
      // FreshBooks payloads send expenseid: 0 when a line is not linked to an expense.
      if (key === "expenseid" && Number(id) <= 0) continue;
      if (!out.includes(id)) out.push(id);
    }
  };
  for (const line of lines) {
    collect(line);
    if (isRecord(line.rawJson)) collect(line.rawJson);
  }
  return out;
}

function lineTimeEntryRefs(lines: Record<string, unknown>[]): string[] {
  const out: string[] = [];
  const collect = (obj: Record<string, unknown>) => {
    for (const key of LINE_TIME_ENTRY_KEYS) {
      for (const id of lineTimeEntryIds(obj[key])) {
        if (!out.includes(id)) out.push(id);
      }
    }
  };
  for (const line of lines) {
    collect(line);
    if (isRecord(line.rawJson)) collect(line.rawJson);
  }
  return out;
}

const LINE_PROJECT_KEYS = ["projectSourceId", "project_source_id", "projectid", "project_id"];
const LINE_EXPENSE_KEYS = ["expenseSourceId", "expense_source_id", "expenseid", "expense_id"];
const LINE_TIME_ENTRY_KEYS = [
  "modernTimeEntries",
  "modern_time_entries",
  "modernTimeEntriesJson",
  "modern_time_entries_json",
];

const PARENT_LABELS: Record<ClientParentTable, string> = {
  invoices: "Invoice",
  estimates: "Estimate",
  credit_notes: "Credit note",
  projects: "Project",
  expenses: "Expense",
};

const CLIENT_KEYS = [
  "clientSourceId",
  "client_source_id",
  "customerid",
  "clientid",
  "client_id",
  // A client contact's client, as the FreshBooks API names it.
  "userid",
];

/** The body keys a project create or update takes its client from. */
export const PROJECT_CLIENT_KEYS = ["clientSourceId", "client_id", "clientid"] as const;

/** Body keys that point at a record carrying a client, and that record's table. */
const PARENT_KEYS: Array<[ClientParentTable, string[]]> = [
  [
    "invoices",
    // The last one: the invoice a credit note is made from.
    ["invoiceSourceId", "invoice_source_id", "invoiceid", "invoice_id", "fromInvoiceSourceId"],
  ],
  ["estimates", ["estimateSourceId", "estimate_source_id", "estimateid", "estimate_id"]],
  ["credit_notes", ["creditNoteSourceId", "credit_note_source_id", "creditid", "credit_id"]],
  ["projects", ["projectSourceId", "project_source_id", "projectid", "project_id"]],
  [
    "expenses",
    [
      "expenseSourceId",
      "expense_source_id",
      "expenseid",
      "expense_id",
      "matchedExpenseSourceId",
      "matched_expense_source_id",
    ],
  ],
];

/** For ops that work across every expense (AI categorization): only members who see all expenses. */
export function requireAllExpenses(ctx: OpContext): void {
  const scope = scopeOf(ctx);
  // Client Access: expenses of hidden clients are part of "every expense" too.
  if (scope.expenses !== "all" || scope.clientAccess) {
    throw new OpError(
      403,
      "This works on every expense in the business, so it's limited to roles that can see them all",
    );
  }
}

/** SQL fragment + params limiting `alias`.staff_source_id to the member's own expenses, or null for everyone. */
export function ownExpensesSql(
  ctx: OpContext,
  alias: string,
): { clause: string; params: string[] } | null {
  const scope = scopeOf(ctx);
  if (scope.expenses === "all") return null;
  const ids = [...scope.ownerIds];
  return { clause: `${alias}.staff_source_id IN ${JSON_LIST_SQL}`, params: [jsonListParam(ids)] };
}

/**
 * SQL fragment + params limiting a client column to the clients the member's Client Access lets
 * them see (rows with no client pass), or null when they see every client.
 */
export function clientAccessSql(
  ctx: OpContext,
  column: string,
): { clause: string; params: string[] } | null {
  if (!ctx.session) return null;
  const access = scopeOf(ctx).clientAccess;
  if (!access) return null;
  // The list is one JSON parameter: Durable Object SQLite allows 100 bound parameters per statement.
  const ids = access.clientIds;
  if (access.mode === "specific") {
    return ids.length
      ? {
          clause: `(${column} IS NULL OR ${column} = '' OR ${column} IN ${JSON_LIST_SQL})`,
          params: [jsonListParam(ids)],
        }
      : { clause: `(${column} IS NULL OR ${column} = '')`, params: [] };
  }
  return {
    clause: `(${column} IS NULL OR ${column} NOT IN ${JSON_LIST_SQL})`,
    params: [jsonListParam(ids)],
  };
}

/**
 * Expenses (or mileage trips) the member may see, or null for all: their own (alias.staff_source_id)
 * for members limited to their own, and Client Access on the row's client, or its project's client
 * when it has none, as a single expense is checked (services/record-scope.ts).
 */
export function scopedExpensesSql(
  ctx: OpContext,
  alias: string,
): { clause: string; params: string[] } | null {
  const clientOf = `COALESCE(NULLIF(${alias}.client_source_id, ''),
    (SELECT sp.client_source_id FROM projects sp WHERE sp.source_id = ${alias}.project_source_id))`;
  const parts = [ownExpensesSql(ctx, alias), clientAccessSql(ctx, `(${clientOf})`)].filter(
    (p): p is { clause: string; params: string[] } => p !== null,
  );
  if (!parts.length) return null;
  return {
    clause: parts.map((p) => p.clause).join(" AND "),
    params: parts.flatMap((p) => p.params),
  };
}
