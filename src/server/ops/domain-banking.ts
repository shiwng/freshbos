/**
 * Banking (/api/banking/*) and the expense categorizer app (/api/apps/expense-categorizer/*).
 * Business logic lives in services/banking-service.ts.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { bankConnections } from "../../db/schema";
import { AMOUNT_SIGNS } from "../services/bank-statement-csv";
import { ROLE_DEFINITIONS } from "../services/auth-service";
import {
  categorizeTransaction,
  configureBankingEnv,
  connectPlaidSandbox,
  connectSimpleFin,
  createPlaidLinkToken,
  exchangePlaidPublicToken,
  addPlaidItemAccounts,
  listPlaidItemAccounts,
  refreshPlaidItemAccounts,
  getExpenseCategorizerStats,
  parseAndImportBankStatement,
  parseStatementRaw,
  relinkPlaidConnection,
  runExpenseCategorizer,
} from "../services/banking-service";
import {
  brokenConnections,
  recordRestoredConnections,
  syncAndTrackHealth,
} from "../banking/bank-refresh";
import { createBankLedgerAccount } from "../banking/ledger-account";
import {
  disconnectBankConnection,
  isFeedConnection,
  planBankConnectionRemoval,
  removeBankConnection,
} from "../banking/connection-removal";
import {
  asClientError,
  isoDateField,
  PathId,
  requirePermission,
  sessionOf,
  stringOrNull,
} from "./domain-shared";
import { requireAllExpenses } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** Banking integrations read their secrets from the Worker vars of this request's runtime. */
function bankingEnv(ctx: OpContext) {
  configureBankingEnv(ctx.env.vars);
}

/** Live bank-feed connections (SimpleFIN, Plaid) and syncing them are limited to owners and admins. */
function requireLiveBankingAccess(ctx: OpContext) {
  if (sessionOf(ctx).member.level < ROLE_DEFINITIONS.admin.level) {
    throw new OpError(403, "Only owners and admins can manage live bank connections");
  }
  bankingEnv(ctx);
}

/** "Start importing from" (#286): a YYYY-MM-DD date, or null for everything the bank sends. */
const ImportFrom = isoDateField("Use a YYYY-MM-DD date").nullable().optional();

/**
 * The start date chosen for an import or connection, for its Audit Log entry (#976): a date, or
 * "All available history" for none. Omitted (the account's own start date) adds nothing.
 */
const importFromField = (importFrom: string | null | undefined) =>
  importFrom === undefined
    ? {}
    : {
        importFrom: importFrom === null || importFrom === "" ? "All available history" : importFrom,
      };

/** A new Plaid Link or SimpleFIN connect that fixed broken connections: in the Audit Log (#976). */
function recordRestored(ctx: OpContext, brokenBefore: ReturnType<typeof brokenConnections>) {
  recordRestoredConnections(
    { db: ctx.db, recordEvent: ctx.services.recordEvent },
    brokenBefore,
    "banking-service",
  );
}

export const SyncBody = z.object({
  /** After Plaid Link update mode: put a Disconnected account back on its login first. */
  reconnect: z.boolean().optional(),
  /** With `reconnect`: the start date chosen on Reconnect, for every account on the login. */
  importFrom: ImportFrom,
});
export const SyncInput = SyncBody.extend({ sourceId: PathId });

export const sync = defineOp({
  access: "session",
  input: SyncInput,
  run: async (ctx, { sourceId, reconnect, importFrom }) => {
    requireLiveBankingAccess(ctx);
    // Taken before Reconnect, which can clear a connection's error itself.
    const brokenBefore = brokenConnections(ctx.db);
    if (reconnect)
      await asClientError(() => relinkPlaidConnection(ctx.db, sourceId, { importFrom }));
    // A connection that needs reconnecting is marked Disconnected and the owner is told once.
    const result = await asClientError(() =>
      syncAndTrackHealth(
        { db: ctx.db, recordEvent: ctx.services.recordEvent },
        sourceId,
        "banking-service",
        brokenBefore,
      ),
    );
    ctx.services.recordEvent("banking.sync", "banking-service", {
      sourceId,
      syncedTransactions: (result as Record<string, unknown>).syncedTransactions ?? null,
      ...(reconnect ? { reconnected: true, ...importFromField(importFrom) } : {}),
    });
    return result;
  },
});

export const ConnectionInput = z.object({ sourceId: PathId });

/** Disconnect a Plaid or SimpleFIN feed: it stops syncing and its credentials are revoked; history stays. */
export const disconnect = defineOp({
  access: "session",
  input: ConnectionInput,
  run: async (ctx, { sourceId }) => {
    requireLiveBankingAccess(ctx);
    const result = await asClientError(() => disconnectBankConnection(ctx.db, sourceId));
    ctx.services.recordEvent("banking.disconnect", "banking-service", {
      sourceId,
      userSourceId: ctx.session?.userSourceId ?? null,
      providerRevoked: result.revocation.providerRevoked,
    });
    return { ok: true as const, data: result.connection, ...result.revocation };
  },
});

/** Adds an account for a bank account or credit card to the chart of accounts, and posts it there. */
export const createLedgerAccount = defineOp({
  access: "session",
  input: ConnectionInput,
  run: async (ctx, { sourceId }) => {
    requirePermission(ctx, "POST", "/api/resources/journalEntryAccounts");
    const connection = await asClientError(() => createBankLedgerAccount(ctx.db, sourceId));
    ctx.services.recordEvent("banking.create_ledger_account", "banking-service", {
      sourceId,
      userSourceId: ctx.session?.userSourceId ?? null,
    });
    return { ok: true as const, data: connection };
  },
});

/** What removing a bank account would delete and keep (for the confirmation). */
export const removalPreview = defineOp({
  access: "session",
  input: ConnectionInput,
  run: async (ctx, { sourceId }) => {
    const plan = await asClientError(() => planBankConnectionRemoval(ctx.db, sourceId));
    return { ok: true as const, data: plan, ...plan };
  },
});

/**
 * Removes a bank account, its imported transactions and the expenses created from them that were
 * never changed (src/server/banking/connection-removal.ts). Feeds: owners and admins only.
 */
export async function removeConnectionFor(ctx: OpContext, sourceId: string) {
  const conn = ctx.db
    .select()
    .from(bankConnections)
    .where(eq(bankConnections.sourceId, sourceId))
    .get();
  if (!conn) throw new OpError(404, "Bank account not found");
  if (isFeedConnection(conn)) requireLiveBankingAccess(ctx);
  else bankingEnv(ctx);
  const result = await asClientError(() => removeBankConnection(ctx.db, sourceId));
  ctx.services.recordEvent("banking.remove_connection", "banking-service", {
    sourceId,
    userSourceId: ctx.session?.userSourceId ?? null,
    institutionName: conn.institutionName,
    accountName: conn.accountName,
    transactions: result.transactions,
    expensesDeleted: result.expensesDeleted,
    expensesKept: result.expensesKept,
  });
  return result;
}

export const removeConnection = defineOp({
  access: "session",
  input: ConnectionInput,
  run: async (ctx, { sourceId }) => {
    const result = await removeConnectionFor(ctx, sourceId);
    return { ok: true as const, data: result, ...result };
  },
});

/** A bank statement, already read from the multipart form or the JSON body by the route. */
export const StatementInput = z.object({
  content: z.string(),
  filename: z.string().max(500).optional(),
  format: z.string().max(20).optional(),
  bankConnectionSourceId: z.string().max(300).optional(),
  institutionName: z.string().max(200).optional(),
  accountName: z.string().max(200).optional(),
  defaultCurrency: z.string().max(10).optional(),
  autoConvertExpenses: z.boolean().optional(),
  /** How to read a CSV's single signed Amount column; "auto" detects it. */
  amountSign: z.enum(AMOUNT_SIGNS).optional(),
  /** Skip rows before this date; null imports all; omitted uses the account's start date. */
  importFrom: ImportFrom,
  /**
   * Import possible duplicates too: rows the account has with day and month swapped
   * (`possibleDuplicateOf` in the preview). Omitted leaves them out; the answer's
   * `skippedPossibleDuplicatesCount` and `warning` say how many.
   */
  importPossibleDuplicates: z.boolean().optional(),
});
export type StatementInput = z.infer<typeof StatementInput>;

function requireContent(payload: StatementInput) {
  if (!payload.content.trim()) throw new OpError(400, "Statement content is empty");
}

export const parsePreview = defineOp({
  access: "session",
  input: StatementInput,
  run: async (ctx, payload) => {
    requireContent(payload);
    bankingEnv(ctx);
    const parsed = await asClientError(() => parseStatementRaw(ctx.db, payload));
    return { ok: true as const, data: parsed, ...parsed };
  },
});

export const importStatement = defineOp({
  access: "session",
  input: StatementInput,
  run: async (ctx, payload) => {
    requireContent(payload);
    bankingEnv(ctx);
    const result = await asClientError(() =>
      parseAndImportBankStatement(ctx.db, {
        ...payload,
        autoConvertExpenses: payload.autoConvertExpenses ?? true,
      }),
    );
    ctx.services.recordEvent("banking.import_statement", "banking-service", {
      bankConnectionSourceId: result.bankConnectionSourceId,
      formatDetected: result.formatDetected,
      importedTransactionsCount: result.importedTransactionsCount,
      createdExpensesCount: result.createdExpensesCount,
      ...importFromField(payload.importFrom),
    });
    return result;
  },
});

export const SimpleFinConnectInput = z.object({
  setupToken: z.string().max(4000).optional(),
  accessUrl: z.string().max(4000).optional(),
  importFrom: ImportFrom,
});

export const simplefinConnect = defineOp({
  access: "session",
  input: SimpleFinConnectInput,
  run: async (ctx, body) => {
    requireLiveBankingAccess(ctx);
    const brokenBefore = brokenConnections(ctx.db);
    const result = await asClientError(() => connectSimpleFin(ctx.db, body));
    ctx.services.recordEvent("banking.simplefin.connect", "banking-service", {
      connectionsCount: result.connectionsCount,
      newTransactions: result.newTransactions,
      ...importFromField(body.importFrom),
    });
    recordRestored(ctx, brokenBefore);
    return result;
  },
});

/**
 * Plaid credentials come only from the server (PLAID_* vars or the write-only Settings fields, read
 * by the banking service). Credentials in request bodies are ignored and never returned.
 */
export const PlaidLinkTokenInput = z.object({
  /** Reconnect this account's login (Plaid Link update mode) instead of connecting a new one. */
  connectionSourceId: z.string().max(300).optional(),
  /** A new login asks Plaid for enough history to reach this date. */
  importFrom: ImportFrom,
  /** Update mode with account selection, to share new accounts (#340). */
  accountSelection: z.boolean().optional(),
});

export const plaidLinkToken = defineOp({
  access: "session",
  input: PlaidLinkTokenInput,
  run: async (ctx, body) => {
    requireLiveBankingAccess(ctx);
    return asClientError(() =>
      createPlaidLinkToken(ctx.db, {
        connectionSourceId: body?.connectionSourceId,
        importFrom: body?.importFrom,
        accountSelection: body?.accountSelection,
      }),
    );
  },
});

/** The accounts on a Plaid connection's login, and which are imported ("Choose accounts"). */
export const plaidItemAccounts = defineOp({
  access: "session",
  input: ConnectionInput,
  run: async (ctx, { sourceId }) => {
    requireLiveBankingAccess(ctx);
    const data = await asClientError(() => listPlaidItemAccounts(ctx.db, sourceId));
    return { ok: true as const, data, ...data };
  },
});

export const NewPlaidAccountsBody = z.object({
  /** Only hide the notice, without fetching the accounts. */
  dismiss: z.boolean().optional(),
});

/**
 * After Plaid's NEW_ACCOUNTS_AVAILABLE (#340): fetches the login's accounts again (after Link
 * update mode with account selection) and clears "New accounts available", or only dismisses it.
 */
export const newPlaidAccounts = defineOp({
  access: "session",
  input: z.object({ sourceId: PathId, body: NewPlaidAccountsBody }),
  run: async (ctx, { sourceId, body }) => {
    requireLiveBankingAccess(ctx);
    const data = await asClientError(() =>
      refreshPlaidItemAccounts(ctx.db, sourceId, { dismiss: body.dismiss }),
    );
    return { ok: true as const, data, ...data };
  },
});

export const AddPlaidAccountsInput = z.object({
  sourceId: PathId,
  accountIds: z.array(z.string().max(300)).max(100),
});

/** Imports more accounts of a Plaid login (ones left out when it was connected). */
export const addPlaidAccounts = defineOp({
  access: "session",
  input: AddPlaidAccountsInput,
  run: async (ctx, { sourceId, accountIds }) => {
    requireLiveBankingAccess(ctx);
    const result = await asClientError(() => addPlaidItemAccounts(ctx.db, sourceId, accountIds));
    ctx.services.recordEvent("banking.plaid.add_accounts", "banking-service", {
      sourceId,
      added: result.added,
    });
    return result;
  },
});

export const PlaidExchangeInput = z.object({
  publicToken: z.unknown().optional(),
  public_token: z.unknown().optional(),
  institutionName: z.unknown().optional(),
  /** Plaid account ids to import (default: bank and credit card accounts). */
  accountIds: z.array(z.string().max(300)).max(100).optional(),
  importFrom: ImportFrom,
});

export const plaidExchange = defineOp({
  access: "session",
  input: PlaidExchangeInput,
  run: async (ctx, body) => {
    requireLiveBankingAccess(ctx);
    const publicToken = stringOrNull(body.publicToken ?? body.public_token);
    if (!publicToken) throw new OpError(400, "publicToken is required");
    const brokenBefore = brokenConnections(ctx.db);
    const result = await asClientError(() =>
      exchangePlaidPublicToken(ctx.db, {
        publicToken,
        institutionName: stringOrNull(body.institutionName) ?? undefined,
        accountIds: body.accountIds,
        importFrom: body.importFrom,
      }),
    );
    ctx.services.recordEvent("banking.plaid.exchange", "banking-service", {
      itemId: result.itemId,
      ...importFromField(body.importFrom),
    });
    recordRestored(ctx, brokenBefore);
    return result;
  },
});

export const PlaidSandboxInput = z.object({
  institutionId: z.unknown().optional(),
  institutionName: z.unknown().optional(),
  importFrom: ImportFrom,
});

export const plaidSandboxConnect = defineOp({
  access: "session",
  input: PlaidSandboxInput,
  run: async (ctx, body) => {
    requireLiveBankingAccess(ctx);
    const result = await asClientError(() =>
      connectPlaidSandbox(ctx.db, {
        institutionId: stringOrNull(body.institutionId) ?? undefined,
        institutionName: stringOrNull(body.institutionName) ?? undefined,
        importFrom: body.importFrom,
      }),
    );
    ctx.services.recordEvent("banking.plaid.sandbox_connect", "banking-service", {
      itemId: result.itemId,
      ...importFromField(body.importFrom),
    });
    return result;
  },
});

// ---------------------------------------------------------------------------
// Expense categorizer app
// ---------------------------------------------------------------------------

export const categorizerStats = defineOp({
  access: "session",
  run: (ctx) => {
    bankingEnv(ctx);
    // It reads (and a run changes) every expense, hidden clients' and teammates' included.
    requireAllExpenses(ctx);
    const stats = getExpenseCategorizerStats(ctx.db);
    return { ok: true as const, data: stats, ...stats };
  },
});

export const CategorizerRunInput = z.object({
  dryRun: z.boolean().optional(),
  backfillTaxes: z.boolean().optional(),
});

export const categorizerRun = defineOp({
  access: "session",
  input: CategorizerRunInput,
  run: (ctx, body) => {
    bankingEnv(ctx);
    // It reads (and a run changes) every expense, hidden clients' and teammates' included.
    requireAllExpenses(ctx);
    const result = runExpenseCategorizer(ctx.db, body);
    ctx.services.recordEvent("apps.expense_categorizer.run", "banking-service", {
      categorizedCount: result.categorizedCount,
      taxBackfilledCount: result.taxBackfilledCount,
      dryRun: result.dryRun,
    });
    return { data: result, ...result };
  },
});

export const CategorizerTestInput = z.object({
  merchant: z.string().max(500).nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  amount: z
    .union([z.number(), z.string().max(32)])
    .nullable()
    .optional(),
  currencyCode: z.string().max(10).nullable().optional(),
});

export const categorizerTest = defineOp({
  access: "session",
  input: CategorizerTestInput,
  run: (ctx, body) => {
    bankingEnv(ctx);
    // It reads (and a run changes) every expense, hidden clients' and teammates' included.
    requireAllExpenses(ctx);
    const result = categorizeTransaction(ctx.db, body);
    return { ok: true as const, data: result, ...result };
  },
});
