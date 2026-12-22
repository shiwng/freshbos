/**
 * Pickers for large books (#492): a dropdown never reads every client. GET /api/clients/pick?q=
 * searches clients by name or email in SQL and sends one short page; ?ids= sends the named clients
 * (a picker's chosen value, the names of the rows on screen).
 */
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { z } from "zod";
import { clients } from "../../db/schema";
import { inJsonArray } from "../../db/sql-lists";
import { isUnscoped, SCOPED_RESOURCES } from "../services/record-scope";
import { scopeClientBalances } from "./client-balance-visibility";
import { filterVisible, scopeOf } from "./record-scope";
import { defineOp } from "./types";
import type { OpContext } from "./types";

/** Rows a picker sends at most (the first page of matches). */
export const PICK_LIMIT_MAX = 100;

/** Comma-separated ids (at most 500), without blanks or repeats. */
export function parseIds(text: string | undefined): string[] | undefined {
  if (!text) return undefined;
  const ids = text
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  return Array.from(new Set(ids)).slice(0, 500);
}

/** A JSON array of names (at most 1,000). */
function parseNames(text: string | undefined): string[] | undefined {
  if (!text) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  return parsed
    .filter((n): n is string => typeof n === "string")
    .map((n) => n.slice(0, 300))
    .slice(0, 1000);
}

const idList = z.string().max(20_000).optional();

export const ClientPickInput = z.object({
  q: z.string().trim().max(200).optional(),
  /** Comma-separated client ids: just these clients (any status). */
  ids: idList,
  /**
   * A JSON array of names: the clients whose company, first and last name, or email is one of them
   * (any case), e.g. the clients a CSV import names.
   */
  names: z.string().max(100_000).optional(),
  limit: z.number().int().min(1).max(PICK_LIMIT_MAX).optional(),
  /** Archived clients too (vis_state 2), e.g. a filter over past records. */
  includeArchived: z.boolean().optional(),
  /** Deleted clients too (vis_state 1): the Audit Log's Client filter. */
  includeDeleted: z.boolean().optional(),
});

/** The clients a search may find: active, plus archived and deleted ones when asked. */
function visibleStates(includeArchived?: boolean, includeDeleted?: boolean): SQL {
  const states = [0, ...(includeArchived ? [2] : []), ...(includeDeleted ? [1] : [])];
  return or(inArray(clients.visibilityState, states), sql`${clients.visibilityState} is null`)!;
}

/** LIKE pattern for `q`, with %, _ and \ matched literally. */
export function likePattern(q: string): string {
  return `%${q.toLowerCase().replaceAll(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** A client's display name in SQL (clientListName in src/shared/client-list.ts). */
const clientNameSql = sql<string>`coalesce(nullif(trim(${clients.organization}), ''), nullif(trim(coalesce(${clients.firstName}, '') || ' ' || coalesce(${clients.lastName}, '')), ''), ${clients.email}, ${clients.sourceId})`;

function withName<T extends typeof clients.$inferSelect>(c: T) {
  const person = [c.firstName, c.lastName].filter((v) => v?.trim()).join(" ");
  return { ...c, name: (c.organization ?? "").trim() || person || c.email || c.sourceId };
}

/**
 * Client rows as the member may read them, named: without their balances for members without
 * Invoices (#681), as /api/resources/clients sends them.
 */
function shown(ctx: OpContext, rows: Array<typeof clients.$inferSelect>) {
  return scopeClientBalances(ctx, "clients", rows.map(withName));
}

/** True when the member sees every client (no Client Access limits). */
function seesEveryClient(ctx: OpContext): boolean {
  return !SCOPED_RESOURCES.has("clients") || isUnscoped(scopeOf(ctx));
}

export const pickClients = defineOp({
  access: "session",
  input: ClientPickInput,
  run: (ctx, { q, ids: idText, names: nameText, limit, includeArchived, includeDeleted }) => {
    const { db } = ctx;
    const ids = parseIds(idText);
    const names = parseNames(nameText);
    if (names) {
      const lower = names.map((n) => n.trim().toLowerCase()).filter(Boolean);
      const rows = db
        .select()
        .from(clients)
        .where(
          and(
            includeArchived
              ? inArray(clients.visibilityState, [0, 2])
              : or(eq(clients.visibilityState, 0), sql`${clients.visibilityState} is null`),
            or(
              inJsonArray(sql`lower(trim(coalesce(${clients.organization}, '')))`, lower),
              inJsonArray(
                sql`lower(trim(coalesce(${clients.firstName}, '') || ' ' || coalesce(${clients.lastName}, '')))`,
                lower,
              ),
              inJsonArray(sql`lower(trim(coalesce(${clients.email}, '')))`, lower),
            ),
          ),
        )
        .all();
      return { data: shown(ctx, filterVisible(ctx, "clients", rows)) };
    }
    if (ids) {
      const rows = db.select().from(clients).where(inJsonArray(clients.sourceId, ids)).all();
      return { data: shown(ctx, filterVisible(ctx, "clients", rows)) };
    }
    const max = limit ?? 20;
    const parts: SQL[] = [visibleStates(includeArchived, includeDeleted)];
    if (q) {
      const pattern = likePattern(q);
      parts.push(
        sql`(lower(coalesce(${clients.organization}, '') || ' ' || coalesce(${clients.firstName}, '') || ' ' || coalesce(${clients.lastName}, '') || ' ' || coalesce(${clients.email}, '')) like ${pattern} escape '\\')`,
      );
    }
    const query = db
      .select()
      .from(clients)
      .where(and(...parts))
      .orderBy(asc(sql`lower(${clientNameSql})`), asc(clients.id));
    // A member limited to some clients: scope every match, then page (a page holds only theirs).
    const rows = seesEveryClient(ctx)
      ? query.limit(max).all()
      : filterVisible(ctx, "clients", query.all()).slice(0, max);
    return { data: shown(ctx, rows) };
  },
});
