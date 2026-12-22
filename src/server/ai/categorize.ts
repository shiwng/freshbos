/**
 * AI categorization of expenses with a decision model (see ./decider.ts).
 *
 * The rule-based categorizer (services/banking-service.ts) still runs first and synchronously on
 * every import. This only looks at expenses it left Uncategorized:
 *
 *   uncategorized expense ──▶ decide(): one Choice question over the business's own categories
 *     probability ≥ threshold ──▶ category applied (status "applied")
 *     below the threshold      ──▶ stored as a suggestion for review (status "suggested")
 *     "none of these"          ──▶ left uncategorized (status "none")
 *
 * Every expense the AI categorizes becomes training data for the rule-based merchant model, so the
 * next transaction from the same merchant is categorized locally without another model call.
 *
 * Only the merchant, a scrubbed description, the amount, currency and date are sent to the model.
 */
import { JSON_LIST_SQL, jsonListParam } from "../../db/sql-lists";
import { choice, decide } from "@tanstack/ai";
import { eq } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { expenseCategories, expenses } from "../../db/schema";
import { readSettings } from "../settings-store";
import { assertDateUnlocked, financialLockDate, isDateLocked } from "../repositories/lock-date";
import { buildMerchantModel, categorizeTransaction } from "../services/banking-service";
import { AI_PROVIDERS, createDecider, deciderConfigProblem, isAiProviderId } from "./decider";
import type { AiProviderId, DeciderConfig } from "./decider";

export type AiCategorizationConfig = DeciderConfig & {
  /** 0..1. Results at or above it are applied; below it they wait for review. */
  threshold: number;
  /** Categorize new uncategorized expenses in the background. */
  auto: boolean;
};

export type SuggestionStatus =
  | "applied"
  | "suggested"
  | "accepted"
  | "rejected"
  | "none"
  | "failed";

export type CategoryDecision = {
  expenseSourceId: string;
  vendor: string | null;
  amount: string | null;
  date: string | null;
  categorySourceId: string | null;
  categoryName: string | null;
  probability: number;
  model: string;
  status: SuggestionStatus;
  error?: string;
};

type Deps = { db: DatabaseClient; sqlite: SqliteDatabase };

const NONE = "none";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** The AI settings, or null when AI categorization is off. */
export function resolveAiConfig(db: DatabaseClient): AiCategorizationConfig | null {
  const settings = readSettings(db) as Record<string, unknown>;
  const ai = isRecord(settings.ai) ? settings.ai : {};
  const provider = str(ai.provider);
  if (!isAiProviderId(provider)) return null;
  const thresholdPct = Number(ai.autoApplyThreshold);
  return {
    provider,
    model: str(ai.model) || AI_PROVIDERS[provider].defaultModel,
    apiKey: str(ai.apiKey) || null,
    threshold:
      Number.isFinite(thresholdPct) && thresholdPct > 0 && thresholdPct <= 100
        ? thresholdPct / 100
        : 0.85,
    // Opt-in: only an explicit true sends expenses to the provider in the background.
    auto: ai.autoCategorize === true,
  };
}

/** Why AI categorization can't run, or null when it can. */
export function aiConfigProblem(cfg: AiCategorizationConfig | null): string | null {
  if (!cfg) return "AI categorization is off. Choose a provider in Settings → AI.";
  return deciderConfigProblem(cfg);
}

// ---------------------------------------------------------------------------
// Categories and expenses
// ---------------------------------------------------------------------------

export type CategoryOption = { key: string; sourceId: string; name: string; label: string };

export function loadCategoryOptions(db: DatabaseClient) {
  const rows = db.select().from(expenseCategories).all();
  const nameById = new Map<string, string>();
  for (const c of rows) if (c.sourceId && c.category) nameById.set(c.sourceId, c.category.trim());
  const topLevelCounts = new Map<string, number>();
  for (const c of rows) {
    if (!c.sourceId || !c.category || !isActiveCategory(c) || c.parentSourceId) continue;
    const key = c.category.trim().toLowerCase();
    topLevelCounts.set(key, (topLevelCounts.get(key) ?? 0) + 1);
  }
  const uncategorizedIds = new Set<string>();
  const options: CategoryOption[] = [];
  for (const c of rows) {
    if (!c.sourceId || !c.category || c.visibilityState === 1) continue;
    const name = c.category.trim();
    if (/^uncategori[sz]ed\b/i.test(name)) {
      uncategorizedIds.add(c.sourceId);
      continue;
    }
    // Hidden (archived) categories aren't offered for new expenses, so the model never picks one.
    if (!isActiveCategory(c)) continue;
    const parent = c.parentSourceId ? nameById.get(c.parentSourceId) : undefined;
    const dupTopLevel = !parent && (topLevelCounts.get(name.toLowerCase()) ?? 0) > 1;
    options.push({
      key: `c${options.length + 1}`,
      sourceId: c.sourceId,
      name,
      label: parent ? `${parent} › ${name}` : dupTopLevel && c.isCogs ? `${name} (COGS)` : name,
    });
  }
  return { options, uncategorizedIds, nameById };
}

/** A category that's offered for new expenses: not deleted (1) or hidden / archived (2). */
export function isActiveCategory(c: { visibilityState: number | null }): boolean {
  return (c.visibilityState ?? 0) === 0;
}

function isUncategorized(
  categorySourceId: string | null | undefined,
  uncategorizedIds: Set<string>,
): boolean {
  return !categorySourceId || !categorySourceId.trim() || uncategorizedIds.has(categorySourceId);
}

type ExpenseRow = {
  source_id: string;
  vendor: string | null;
  notes: string | null;
  amount: string | null;
  currency_code: string | null;
  date: string | null;
  category_source_id: string | null;
};

/** Long digit runs are card and account references: never send them. */
export function scrubDescription(text: string | null | undefined): string {
  return (text ?? "")
    .replaceAll(/\d[\d\s-]{4,}\d/g, "#")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/**
 * Uncategorized expenses that have no AI result yet (newest first). Expenses dated in the locked
 * period (Settings → Accounting → Lock Date) are left alone, as an edit of them would be refused.
 */
function pendingExpenses(
  db: DatabaseClient,
  sqlite: SqliteDatabase,
  uncategorizedIds: Set<string>,
  limit: number,
  only?: string[],
): ExpenseRow[] {
  const ids = [...uncategorizedIds];
  const filters = [
    "COALESCE(e.visibility_state, 0) != 1",
    `(e.category_source_id IS NULL OR TRIM(e.category_source_id) = ''${ids.length ? ` OR e.category_source_id IN ${JSON_LIST_SQL}` : ""})`,
    "NOT EXISTS (SELECT 1 FROM ai_category_suggestions s WHERE s.expense_source_id = e.source_id)",
  ];
  // Lists are one JSON parameter each: Durable Object SQLite allows 100 bound parameters.
  const params: unknown[] = ids.length ? [jsonListParam(ids)] : [];
  const lockDate = financialLockDate(db);
  if (lockDate) {
    filters.push("(e.date IS NULL OR substr(e.date, 1, 10) > ?)");
    params.push(lockDate);
  }
  if (only?.length) {
    filters.push(`e.source_id IN ${JSON_LIST_SQL}`);
    params.push(jsonListParam(only));
  }
  return sqlite
    .prepare(
      `SELECT e.source_id, e.vendor, e.notes, e.amount, e.currency_code, e.date, e.category_source_id
       FROM expenses e WHERE ${filters.join(" AND ")} ORDER BY e.date DESC, e.id DESC LIMIT ?`,
    )
    .all(...params, limit) as ExpenseRow[];
}

export function countPendingExpenses(deps: Deps): number {
  const { uncategorizedIds } = loadCategoryOptions(deps.db);
  return pendingExpenses(deps.db, deps.sqlite, uncategorizedIds, 100_000).length;
}

// ---------------------------------------------------------------------------
// Deciding
// ---------------------------------------------------------------------------

export function businessContext(db: DatabaseClient) {
  const settings = readSettings(db) as Record<string, unknown>;
  const business = isRecord(settings.business) ? settings.business : {};
  return {
    industry: str(business.industry) || undefined,
    country: str(business.country) || undefined,
  };
}

/** One decision: which of the business's categories fits this transaction. */
export async function decideCategory(
  adapter: Awaited<ReturnType<typeof createDecider>>,
  input: {
    merchant: string | null;
    description: string | null;
    amount: string | null;
    currency: string | null;
    date: string | null;
  },
  categories: CategoryOption[],
  business: { industry?: string; country?: string },
): Promise<{
  key: string;
  probability: number;
  model: string;
  /** Every option's probability, by key (when the provider gives them). */
  probabilities: Record<string, number>;
}> {
  const amount = Number(input.amount);
  const criteria: Record<string, string> = {};
  for (const c of categories) criteria[c.key] = c.label;
  criteria[NONE] = "None of these categories fits";
  const result = await decide({
    adapter,
    state: {
      business,
      transaction: {
        merchant: scrubDescription(input.merchant) || undefined,
        description: scrubDescription(input.description) || undefined,
        amount: Number.isFinite(amount) ? Math.abs(amount) : undefined,
        currency: input.currency || undefined,
        date: input.date || undefined,
        kind: "expense",
      },
    },
    questions: {
      category: choice({
        instructions:
          "This is an expense paid by a small business. Which of the business's expense categories does it belong to? Pick 'none' only if no category reasonably fits.",
        options: criteria,
      }),
    },
  });
  return {
    key: result.category.value,
    probability: result.category.probability,
    model: result.meta.model,
    probabilities: { ...(result.category.probabilities as Record<string, number> | undefined) },
  };
}

function nowIso() {
  return new Date().toISOString();
}

function saveSuggestion(sqlite: SqliteDatabase, d: CategoryDecision, provider: AiProviderId) {
  sqlite
    .prepare(
      `INSERT INTO ai_category_suggestions (expense_source_id, category_source_id, probability, provider, model, status, error, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(expense_source_id) DO UPDATE SET category_source_id = excluded.category_source_id, probability = excluded.probability,
         provider = excluded.provider, model = excluded.model, status = excluded.status, error = excluded.error,
         created_at = excluded.created_at, decided_at = excluded.decided_at`,
    )
    .run(
      d.expenseSourceId,
      d.categorySourceId,
      d.probability,
      provider,
      d.model,
      d.status,
      d.error ?? null,
      nowIso(),
      d.status === "applied" ? nowIso() : null,
    );
}

/** Sets an expense's category the way the rule-based categorizer does, recording where it came from. */
export function applyExpenseCategory(
  db: DatabaseClient,
  expenseSourceId: string,
  categorySourceId: string,
  provenance: Record<string, unknown>,
): boolean {
  const exp = db.select().from(expenses).where(eq(expenses.sourceId, expenseSourceId)).get();
  if (!exp) return false;
  // An expense in the locked period keeps its category, as when it's edited by hand.
  assertDateUnlocked(db, exp.date, "expense");
  const category = db
    .select()
    .from(expenseCategories)
    .where(eq(expenseCategories.sourceId, categorySourceId))
    .get();
  if (!category) return false;
  const rawObj = isRecord(exp.rawJson) ? exp.rawJson : {};
  db.update(expenses)
    .set({
      categorySourceId,
      updatedAt: nowIso().replace("T", " ").slice(0, 19),
      rawJson: {
        ...rawObj,
        categoryid: Number(categorySourceId) || categorySourceId,
        category_name: category.category,
        ...provenance,
      },
    })
    .where(eq(expenses.sourceId, expenseSourceId))
    .run();
  return true;
}

/** Errors that mean "stop and tell the owner" rather than "try this expense again later". */
export function isConfigError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(401|403)\b|unauthori[sz]ed|forbidden|invalid api key|api key|no ai binding|not enabled|run remotely|credits|configure ai gateway/i.test(
    msg,
  );
}

const CONCURRENCY = 4;

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

/**
 * Categorizes uncategorized expenses that have no AI result yet. With `dryRun`, decides but writes
 * nothing. Throws on configuration errors (bad key, no binding) before touching anything.
 */
export async function categorizeExpenses(
  deps: Deps,
  opts: { limit?: number; dryRun?: boolean; expenseSourceIds?: string[] } = {},
): Promise<{ decisions: CategoryDecision[]; remaining: number }> {
  const cfg = resolveAiConfig(deps.db);
  const problem = aiConfigProblem(cfg);
  if (problem) throw new Error(problem);
  const config = cfg!;
  const { options, uncategorizedIds, nameById } = loadCategoryOptions(deps.db);
  if (!options.length) throw new Error("There are no expense categories to choose from.");
  const byKey = new Map(options.map((o) => [o.key, o]));
  const rows = pendingExpenses(
    deps.db,
    deps.sqlite,
    uncategorizedIds,
    Math.min(Math.max(opts.limit ?? 25, 1), 200),
    opts.expenseSourceIds,
  );
  if (!rows.length) return { decisions: [], remaining: 0 };

  const adapter = await createDecider(config);
  const business = businessContext(deps.db);
  let configError: unknown = null;

  const decisions = await mapLimit(rows, CONCURRENCY, async (row): Promise<CategoryDecision> => {
    const base = {
      expenseSourceId: row.source_id,
      vendor: row.vendor,
      amount: row.amount,
      date: row.date,
    };
    if (configError)
      return {
        ...base,
        categorySourceId: null,
        categoryName: null,
        probability: 0,
        model: config.model,
        status: "failed",
        error: "skipped",
      };
    try {
      const { key, probability, model } = await decideCategory(
        adapter,
        {
          merchant: row.vendor,
          description: row.notes,
          amount: row.amount,
          currency: row.currency_code,
          date: row.date,
        },
        options,
        business,
      );
      const option = byKey.get(key);
      if (!option)
        return {
          ...base,
          categorySourceId: null,
          categoryName: null,
          probability,
          model,
          status: "none",
        };
      return {
        ...base,
        categorySourceId: option.sourceId,
        categoryName: nameById.get(option.sourceId) ?? option.name,
        probability,
        model,
        status: probability >= config.threshold ? "applied" : "suggested",
      };
    } catch (err) {
      if (isConfigError(err)) configError = err;
      const message = err instanceof Error ? err.message : String(err);
      return {
        ...base,
        categorySourceId: null,
        categoryName: null,
        probability: 0,
        model: config.model,
        status: "failed",
        error: message.slice(0, 500),
      };
    }
  });

  if (configError)
    throw configError instanceof Error ? configError : new Error(String(configError));

  if (!opts.dryRun) {
    let applied = 0;
    for (const d of decisions) {
      // The Lock Date may have moved while the model was answering.
      if (isDateLocked(deps.db, d.date)) continue;
      if (d.status === "applied" && d.categorySourceId) {
        const ok = applyExpenseCategory(deps.db, d.expenseSourceId, d.categorySourceId, {
          autoCategorizedBy: `ai:${config.provider}`,
          aiModel: d.model,
          aiProbability: Math.round(d.probability * 1000) / 1000,
        });
        if (ok) applied++;
      }
      saveSuggestion(deps.sqlite, d, config.provider);
    }
    if (applied) buildMerchantModel(deps.db, true);
  }
  return { decisions, remaining: opts.dryRun ? rows.length : countPendingExpenses(deps) };
}

// ---------------------------------------------------------------------------
// Reviewing
// ---------------------------------------------------------------------------

export type SuggestionRow = {
  expenseSourceId: string;
  vendor: string | null;
  notes: string | null;
  amount: string | null;
  currencyCode: string | null;
  date: string | null;
  categorySourceId: string | null;
  categoryName: string | null;
  probability: number;
  provider: string;
  model: string | null;
  status: SuggestionStatus;
  error: string | null;
  createdAt: string;
};

export function listSuggestions(
  sqlite: SqliteDatabase,
  status: SuggestionStatus | "review" = "review",
  limit = 200,
): SuggestionRow[] {
  const where = status === "review" ? "s.status IN ('suggested', 'none')" : "s.status = ?";
  const params: unknown[] = status === "review" ? [] : [status];
  const rows = sqlite
    .prepare(
      // A suggestion whose category was hidden since is shown without it: hidden categories are never suggested.
      `SELECT s.expense_source_id, e.vendor, e.notes, e.amount, e.currency_code, e.date,
              CASE WHEN COALESCE(c.visibility_state, 0) = 0 THEN s.category_source_id END AS category_source_id,
              CASE WHEN COALESCE(c.visibility_state, 0) = 0 THEN c.category END AS category_name,
              s.probability, s.provider, s.model, s.status, s.error, s.created_at
       FROM ai_category_suggestions s
       JOIN expenses e ON e.source_id = s.expense_source_id
       LEFT JOIN expense_categories c ON c.source_id = s.category_source_id
       WHERE ${where} AND COALESCE(e.visibility_state, 0) != 1
       ORDER BY e.date DESC LIMIT ?`,
    )
    .all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    expenseSourceId: String(r.expense_source_id),
    vendor: (r.vendor as string | null) ?? null,
    notes: (r.notes as string | null) ?? null,
    amount: (r.amount as string | null) ?? null,
    currencyCode: (r.currency_code as string | null) ?? null,
    date: (r.date as string | null) ?? null,
    categorySourceId: (r.category_source_id as string | null) ?? null,
    categoryName: (r.category_name as string | null) ?? null,
    probability: Number(r.probability) || 0,
    provider: String(r.provider),
    model: (r.model as string | null) ?? null,
    status: r.status as SuggestionStatus,
    error: (r.error as string | null) ?? null,
    createdAt: String(r.created_at),
  }));
}

export function suggestionCounts(sqlite: SqliteDatabase): Record<SuggestionStatus, number> {
  const counts: Record<SuggestionStatus, number> = {
    applied: 0,
    suggested: 0,
    accepted: 0,
    rejected: 0,
    none: 0,
    failed: 0,
  };
  for (const r of sqlite
    .prepare("SELECT status, COUNT(*) AS n FROM ai_category_suggestions GROUP BY status")
    .all() as Array<{ status: string; n: number }>) {
    if (r.status in counts) counts[r.status as SuggestionStatus] = Number(r.n);
  }
  return counts;
}

/** Accepts a suggestion (optionally with a different category the owner picked). */
export function acceptSuggestion(
  deps: Deps,
  expenseSourceId: string,
  categorySourceId?: string | null,
): boolean {
  const row = deps.sqlite
    .prepare(
      "SELECT category_source_id, provider, model, probability FROM ai_category_suggestions WHERE expense_source_id = ?",
    )
    .all(expenseSourceId)[0] as
    | {
        category_source_id: string | null;
        provider: string;
        model: string | null;
        probability: number;
      }
    | undefined;
  if (!row) return false;
  const chosen = categorySourceId || row.category_source_id;
  if (!chosen) return false;
  // The review page can send an explicit ID for a category hidden since the page loaded.
  const category = deps.db
    .select({ visibilityState: expenseCategories.visibilityState })
    .from(expenseCategories)
    .where(eq(expenseCategories.sourceId, chosen))
    .get();
  if (!category || !isActiveCategory(category)) return false;
  const changed = chosen !== row.category_source_id;
  const ok = applyExpenseCategory(
    deps.db,
    expenseSourceId,
    chosen,
    changed
      ? {}
      : {
          autoCategorizedBy: `ai:${row.provider}`,
          aiModel: row.model,
          aiProbability: row.probability,
        },
  );
  if (!ok) return false;
  deps.sqlite
    .prepare(
      "UPDATE ai_category_suggestions SET status = ?, category_source_id = ?, decided_at = ? WHERE expense_source_id = ?",
    )
    .run(
      changed ? "rejected" : "accepted",
      changed ? row.category_source_id : chosen,
      nowIso(),
      expenseSourceId,
    );
  buildMerchantModel(deps.db, true);
  return true;
}

export function rejectSuggestion(deps: Deps, expenseSourceId: string): boolean {
  const res = deps.sqlite
    .prepare(
      "UPDATE ai_category_suggestions SET status = 'rejected', decided_at = ? WHERE expense_source_id = ?",
    )
    .run(nowIso(), expenseSourceId) as { changes?: number };
  return (res.changes ?? 1) > 0;
}

/** Lets failed attempts be tried again (after fixing a key, say). */
export function clearFailedSuggestions(sqlite: SqliteDatabase): void {
  sqlite.prepare("DELETE FROM ai_category_suggestions WHERE status = 'failed'").run();
}

// ---------------------------------------------------------------------------
// Testing on the owner's own data
// ---------------------------------------------------------------------------

export type AccuracyReport = {
  provider: AiProviderId;
  model: string;
  sampled: number;
  correct: number;
  accuracy: number;
  averageProbability: number;
  wouldAutoApply: number;
  correctWhenAutoApplied: number;
  averageMs: number;
  items: Array<{
    vendor: string | null;
    actual: string;
    predicted: string;
    probability: number;
    correct: boolean;
  }>;
};

/**
 * Asks the model about recent expenses the owner already categorized and compares. Nothing is
 * written. This is how to pick a provider and a threshold on real data.
 */
export async function testAiCategorizer(deps: Deps, sampleSize = 20): Promise<AccuracyReport> {
  const cfg = resolveAiConfig(deps.db);
  const problem = aiConfigProblem(cfg);
  if (problem) throw new Error(problem);
  const config = cfg!;
  const { options, uncategorizedIds, nameById } = loadCategoryOptions(deps.db);
  if (!options.length) throw new Error("There are no expense categories to choose from.");
  const bySourceId = new Map(options.map((o) => [o.sourceId, o]));
  const byKey = new Map(options.map((o) => [o.key, o]));

  // Recent categorized expenses, one per merchant, so a single busy vendor can't dominate.
  const candidates = deps.sqlite
    .prepare(
      `SELECT source_id, vendor, notes, amount, currency_code, date, category_source_id FROM expenses
       WHERE COALESCE(visibility_state, 0) != 1 AND category_source_id IS NOT NULL AND TRIM(category_source_id) != ''
         -- Only categories the owner chose: grading the model on its own answers proves nothing.
         AND NOT EXISTS (SELECT 1 FROM ai_category_suggestions s WHERE s.expense_source_id = expenses.source_id AND s.status IN ('applied', 'accepted'))
       ORDER BY date DESC, id DESC LIMIT 2000`,
    )
    .all() as ExpenseRow[];
  const seen = new Set<string>();
  const sample: ExpenseRow[] = [];
  for (const row of candidates) {
    if (
      isUncategorized(row.category_source_id, uncategorizedIds) ||
      !bySourceId.has(row.category_source_id!)
    )
      continue;
    const merchant = (row.vendor ?? "").trim().toLowerCase();
    if (!merchant || seen.has(merchant)) continue;
    seen.add(merchant);
    sample.push(row);
    if (sample.length >= Math.min(Math.max(sampleSize, 1), 50)) break;
  }
  if (!sample.length)
    throw new Error(
      "Categorize a few expenses first: the test compares the model with your own choices.",
    );

  const adapter = await createDecider(config);
  const business = businessContext(deps.db);
  const items = await mapLimit(sample, CONCURRENCY, async (row) => {
    const started = Date.now();
    const { key, probability } = await decideCategory(
      adapter,
      {
        merchant: row.vendor,
        description: row.notes,
        amount: row.amount,
        currency: row.currency_code,
        date: row.date,
      },
      options,
      business,
    );
    const predicted = byKey.get(key);
    return {
      vendor: row.vendor,
      actual: nameById.get(row.category_source_id!) ?? "",
      predicted: predicted ? (nameById.get(predicted.sourceId) ?? predicted.name) : "None of these",
      probability,
      correct: predicted?.sourceId === row.category_source_id,
      ms: Date.now() - started,
    };
  });
  const correct = items.filter((i) => i.correct).length;
  const auto = items.filter((i) => i.probability >= config.threshold);
  return {
    provider: config.provider,
    model: config.model,
    sampled: items.length,
    correct,
    accuracy: correct / items.length,
    averageProbability: items.reduce((s, i) => s + i.probability, 0) / items.length,
    wouldAutoApply: auto.length,
    correctWhenAutoApplied: auto.filter((i) => i.correct).length,
    averageMs: Math.round(items.reduce((s, i) => s + i.ms, 0) / items.length),
    items: items.map(({ ms: _ms, ...rest }) => rest),
  };
}

// ---------------------------------------------------------------------------
// Background work (Durable Object alarm)
// ---------------------------------------------------------------------------

const BATCH = 10;

/** When the alarm should next run AI categorization, or null when there's nothing to do. */
export function aiCategorizationPendingAt(deps: Deps): number | null {
  const cfg = resolveAiConfig(deps.db);
  if (!cfg?.auto || aiConfigProblem(cfg)) return null;
  const { uncategorizedIds } = loadCategoryOptions(deps.db);
  return pendingExpenses(deps.db, deps.sqlite, uncategorizedIds, 1).length
    ? Date.now() + 2_000
    : null;
}

/**
 * One alarm step: categorizes a small batch. Returns when to run again, or null when done. A bad
 * key or missing binding stops background work (the status shows why) instead of retrying forever.
 */
export async function runAiCategorizationStep(
  deps: Deps & {
    recordEvent: (type: string, source: string, payload: Record<string, unknown>) => void;
  },
): Promise<number | null> {
  const cfg = resolveAiConfig(deps.db);
  if (!cfg?.auto || aiConfigProblem(cfg)) return null;
  try {
    const { decisions, remaining } = await categorizeExpenses(deps, { limit: BATCH });
    if (decisions.length) {
      deps.recordEvent("ai.categorize", "ai-categorizer", {
        provider: cfg.provider,
        model: cfg.model,
        decided: decisions.length,
        applied: decisions.filter((d) => d.status === "applied").length,
        suggested: decisions.filter((d) => d.status === "suggested").length,
        failed: decisions.filter((d) => d.status === "failed").length,
      });
    }
    return remaining > 0 ? Date.now() + 1_000 : null;
  } catch (err) {
    deps.recordEvent("ai.categorize.error", "ai-categorizer", {
      provider: cfg.provider,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });
    // Configuration errors wait for the owner; anything else retries in a few minutes.
    return isConfigError(err) ? null : Date.now() + 5 * 60_000;
  }
}

/** The latest background error, if it's newer than the latest successful run and the latest AI settings change. */
export function lastAiError(sqlite: SqliteDatabase): { message: string; at: string } | null {
  const row = sqlite
    // A settings change (new provider, model or key) clears an older error: it was about the old setup.
    .prepare(
      "SELECT type, payload_json, received_at FROM app_events WHERE type IN ('ai.categorize', 'ai.categorize.error', 'settings.ai.update') ORDER BY id DESC LIMIT 1",
    )
    .all()[0] as { type: string; payload_json: string; received_at: string } | undefined;
  if (!row || row.type !== "ai.categorize.error") return null;
  try {
    const payload = JSON.parse(row.payload_json) as { message?: string };
    return { message: payload.message ?? "Unknown error", at: row.received_at };
  } catch {
    return { message: "Unknown error", at: row.received_at };
  }
}

// ---------------------------------------------------------------------------
// One-off suggestions (receipt scanning)
// ---------------------------------------------------------------------------

/**
 * The category for a single new expense (a scanned receipt): the rule-based categorizer first,
 * then, when AI categorization is set up, the decision model if it is at least as sure as the
 * owner's threshold. Null when neither is confident. Never throws.
 */
export async function suggestExpenseCategory(
  db: DatabaseClient,
  input: {
    merchant: string | null;
    amount: string | null;
    currency: string | null;
    date: string | null;
  },
): Promise<{ categorySourceId: string; categoryName: string; source: "rules" | "ai" } | null> {
  if (!input.merchant) return null;
  try {
    const rules = categorizeTransaction(db, {
      merchant: input.merchant,
      amount: input.amount,
      currencyCode: input.currency,
    });
    if (rules.categorySourceId && rules.matchedRule !== "none")
      return {
        categorySourceId: rules.categorySourceId,
        categoryName: rules.categoryName,
        source: "rules",
      };
  } catch {
    // fall through to the model
  }
  const cfg = resolveAiConfig(db);
  if (!cfg || aiConfigProblem(cfg)) return null;
  try {
    const { options, nameById } = loadCategoryOptions(db);
    if (!options.length) return null;
    const adapter = await createDecider(cfg);
    const { key, probability } = await decideCategory(
      adapter,
      { ...input, description: null },
      options,
      businessContext(db),
    );
    const option = options.find((o) => o.key === key);
    if (!option || probability < cfg.threshold) return null;
    return {
      categorySourceId: option.sourceId,
      categoryName: nameById.get(option.sourceId) ?? option.name,
      source: "ai",
    };
  } catch {
    return null;
  }
}
