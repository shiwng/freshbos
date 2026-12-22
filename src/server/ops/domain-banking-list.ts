/**
 * Banking's transactions, a page at a time (large books, #492): GET /api/banking/transactions/list
 * sends each account's transaction count, or with `connection` one page of that account's
 * transactions (newest first, searched on the server), never every bank line.
 */
import { and, desc, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { z } from "zod";
import { bankTransactions } from "../../db/schema";
import { bankTransactionListRow } from "../services/reconciliation-service";
import { likePattern } from "./domain-pickers";
import { visibleTransactionMatch, withoutHiddenSuggestion } from "./domain-reconciliation";
import { defineOp } from "./types";

export const BankTransactionsPageInput = z.object({
  /** One account's transactions (its bank connection id). Omit for every account's count. */
  connection: z.string().trim().max(200).optional(),
  q: z.string().trim().max(200).optional(),
  offset: z.number().int().min(0).max(10_000_000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

const raw = (path: string) =>
  sql`case when json_valid(${bankTransactions.rawJson}) then json_extract(${bankTransactions.rawJson}, ${path}) end`;
/** The account a line belongs to: its column, else the imported record's. */
const connectionOf = sql<string>`coalesce(${bankTransactions.bankConnectionSourceId}, cast(${raw("$.bank_connection_source_id")} as text))`;

export const bankTransactionsPage = defineOp({
  access: "session",
  input: BankTransactionsPageInput,
  run: (ctx, input) => {
    const { db } = ctx;
    if (!input.connection) {
      const counts = db
        .select({ connection: connectionOf, n: sql<number>`count(*)` })
        .from(bankTransactions)
        .groupBy(connectionOf)
        .all();
      return {
        data: { counts: Object.fromEntries(counts.map((c) => [c.connection ?? "", Number(c.n)])) },
      };
    }
    const parts: SQL[] = [sql`${connectionOf} = ${input.connection}`];
    if (input.q) {
      const pattern = likePattern(input.q);
      parts.push(
        sql`lower(coalesce(${bankTransactions.merchant}, '') || ' ' || coalesce(${bankTransactions.description}, '') || ' ' || coalesce(${raw("$.predictedCategoryName")}, ${raw("$.categoryName")}, ${raw("$.category_name")}, '') || ' ' || coalesce(${bankTransactions.date}, '') || ' ' || coalesce(${bankTransactions.amount}, '')) like ${pattern} escape '\\'`,
      );
    }
    const where = and(...parts);
    const total = Number(
      db
        .select({ n: sql<number>`count(*)` })
        .from(bankTransactions)
        .where(where)
        .get()?.n ?? 0,
    );
    const rows = db
      .select()
      .from(bankTransactions)
      .where(where)
      .orderBy(desc(bankTransactions.date), desc(bankTransactions.id))
      .limit(input.limit ?? 25)
      .offset(input.offset ?? 0)
      .all()
      .map((r) =>
        withoutHiddenSuggestion(
          ctx,
          bankTransactionListRow(db, r, (m) => visibleTransactionMatch(ctx, m)),
        ),
      );
    return { data: { rows, total } };
  },
});
