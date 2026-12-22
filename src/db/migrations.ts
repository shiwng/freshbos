import { storedEmailBody } from "../shared/account-emails";
import { formatMinor, moneyDecimals, parseScaled } from "../shared/money";
import { proposalSectionFileIds, richTextFileIds } from "../shared/rich-text";
import { simplefinConnectionId, simplefinTransactionId } from "../shared/simplefin-ids";
import { mergeUncategorizedCategories } from "./merge-uncategorized";
import { INVOICE_REMINDERS_WHERE_SQL } from "./invoice-reminders-index";
import { SECURITY_ADVISORY_WHERE_SQL } from "./security-advisory-index";
import { ACTIVE_RECURRING_SQL } from "./recurring-active";
import { BASELINE_SCHEMA_SQL } from "./schema-sql";

/** A line quantity as exact units of 1/10000 (migration 28). */
function scaledQuantity(value: string | null): bigint {
  return parseScaled(value ?? "0", 4) ?? 0n;
}

function formatScaledQuantity(value: bigint): string {
  return formatMinor(value, 4).replace(/\.?0+$/, "");
}

/**
 * The decimals the runtime's Intl reports for a currency (JPY 0, KWD 3, HUF and IQD 0): how tax
 * payments and bank reconciliations kept integer amounts before migration 58.
 */
export function intlCurrencyDecimals(currencyCode?: string | null): number {
  if (!currencyCode) return 2;
  try {
    const digits = new Intl.NumberFormat("en", {
      style: "currency",
      currency: currencyCode,
    }).resolvedOptions().maximumFractionDigits;
    return typeof digits === "number" ? digits : 2;
  } catch {
    return 2;
  }
}

/**
 * Minimal database surface shared by better-sqlite3 and the Durable Object
 * adapter (`SqliteStorageAdapter`), so one migrator runs on both runtimes.
 */
export interface MigratableDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): unknown;
  };
  transaction<F extends (...args: any[]) => any>(fn: F): any;
}

export type Migration = {
  id: number;
  name: string;
  up(db: MigratableDatabase): void;
};

/**
 * Versioned schema history. Applied in order, each in its own transaction, and
 * recorded in `schema_migrations`. Never edit or reorder an entry once released:
 * append a new one.
 */
export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: "baseline",
    // Safe on an empty database and on databases created by the old
    // hand-written migrate.ts / WORKER_SCHEMA_DDL: creates missing tables and
    // indexes and adds any columns older installs are missing.
    up(db) {
      // Indexes go last: on an old install an index may cover a column that
      // addMissingColumns has yet to add.
      const lines = BASELINE_SCHEMA_SQL.split("\n");
      const isIndex = (line: string) => /^\s*CREATE\s+(UNIQUE\s+)?INDEX\b/i.test(line);
      db.exec(lines.filter((line) => !isIndex(line)).join("\n"));
      addMissingColumns(db, BASELINE_SCHEMA_SQL);
      db.exec(lines.filter(isIndex).join("\n"));
    },
  },
  {
    id: 2,
    name: "bank_connection_credentials",
    // Bank credentials (Plaid access tokens, SimpleFIN access URLs) move out of
    // bank_connections.raw_json, which is returned by the API, into their own
    // table. Plaid client id/secret are env-only and are dropped.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bank_connection_credentials (
          connection_source_id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          encryption TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      const rows = db.prepare("SELECT source_id, raw_json FROM bank_connections").all() as Array<{
        source_id: string;
        raw_json: string | null;
      }>;
      const now = new Date().toISOString();
      const insert = db.prepare(
        `INSERT INTO bank_connection_credentials (
          connection_source_id, provider, encryption, payload, created_at, updated_at
        ) VALUES (?, ?, 'legacy-plaintext', ?, ?, ?)
        ON CONFLICT(connection_source_id) DO NOTHING`,
      );
      const update = db.prepare("UPDATE bank_connections SET raw_json = ? WHERE source_id = ?");
      for (const row of rows) {
        let raw: Record<string, unknown>;
        try {
          const parsed = JSON.parse(row.raw_json ?? "{}") as unknown;
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
          raw = parsed as Record<string, unknown>;
        } catch {
          continue;
        }
        const secret: Record<string, string> = {};
        if (typeof raw.accessToken === "string" && raw.accessToken)
          secret.accessToken = raw.accessToken;
        if (typeof raw.accessUrl === "string" && raw.accessUrl) secret.accessUrl = raw.accessUrl;
        const hadSecrets = ["accessToken", "accessUrl", "secret", "clientId"].some(
          (key) => key in raw,
        );
        if (!hadSecrets) continue;
        if (Object.keys(secret).length > 0) {
          insert.run(
            row.source_id,
            String(raw.provider ?? "unknown"),
            JSON.stringify(secret),
            now,
            now,
          );
        }
        const { accessToken: _a, accessUrl: _u, secret: _s, clientId: _c, ...rest } = raw;
        update.run(JSON.stringify(rest), row.source_id);
      }
    },
  },
  {
    id: 3,
    name: "rename_expense_categorizer_app_id",
    // The built-in expense categorizer used an author-prefixed app id
    // ("<name>-expense-categorizer"). Rename it to "expense-categorizer" wherever
    // older installs stored it: the connected
    // apps list in business_settings, and the autoCategorizedBy marker on
    // expenses and bank transactions.
    up(db) {
      for (const table of ["business_settings", "expenses", "bank_transactions"]) {
        const columns = (
          db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>
        ).map((c) => c.name);
        if (!columns.includes("raw_json")) continue;
        const rows = db
          .prepare(`SELECT rowid AS id, raw_json FROM "${table}" WHERE raw_json LIKE ?`)
          .all("%-expense-categorizer%") as Array<{ id: number; raw_json: string | null }>;
        const update = db.prepare(`UPDATE "${table}" SET raw_json = ? WHERE rowid = ?`);
        for (const row of rows) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(row.raw_json ?? "null");
          } catch {
            continue;
          }
          update.run(JSON.stringify(renameCategorizerId(parsed)), row.id);
        }
      }
    },
  },
  {
    id: 4,
    name: "scrub_secrets_from_app_events",
    // Older versions recorded whole request bodies in the activity log, e.g.
    // "settings.profile.update" with the new password, or settings updates with
    // SMTP passwords and API keys. Remove password and secret-looking keys from
    // every stored app_events payload.
    up(db) {
      const columns = (
        db.prepare(`PRAGMA table_info("app_events")`).all() as Array<{ name: string }>
      ).map((c) => c.name);
      if (!columns.includes("payload_json")) return;
      const rows = db.prepare(`SELECT rowid AS id, payload_json FROM app_events`).all() as Array<{
        id: number;
        payload_json: string | null;
      }>;
      const update = db.prepare(`UPDATE app_events SET payload_json = ? WHERE rowid = ?`);
      for (const row of rows) {
        if (!row.payload_json) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.payload_json);
        } catch {
          continue;
        }
        const scrubbed = scrubSecrets(parsed);
        const next = JSON.stringify(scrubbed);
        if (next !== row.payload_json) update.run(next, row.id);
      }
    },
  },
  {
    id: 5,
    name: "freshbooks_in_app_import",
    // Import from FreshBooks inside the app (src/server/freshbooks): the connection to the user's
    // own FreshBooks app (client secret and tokens sealed with SETTINGS_ENCRYPTION_KEY), single-use
    // OAuth states bound to a session, and the resumable import job driven by Durable Object alarms.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS freshbooks_connections (
          id INTEGER PRIMARY KEY,
          client_id TEXT NOT NULL,
          client_secret TEXT NOT NULL,
          redirect_uri TEXT NOT NULL,
          access_token TEXT,
          refresh_token TEXT,
          token_expires_at INTEGER,
          scope TEXT,
          identity_id TEXT,
          businesses_json TEXT NOT NULL DEFAULT '[]',
          selected_business_id TEXT,
          connected_by TEXT,
          connected_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS freshbooks_oauth_states (
          state_hash TEXT PRIMARY KEY,
          user_source_id TEXT NOT NULL,
          session_hash TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS freshbooks_import_jobs (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          mode TEXT NOT NULL,
          business_id TEXT NOT NULL,
          business_name TEXT,
          account_id TEXT,
          business_uuid TEXT,
          identity_json TEXT,
          step_index INTEGER NOT NULL DEFAULT 0,
          page INTEGER NOT NULL DEFAULT 1,
          cursor TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_run_at INTEGER,
          progress_json TEXT NOT NULL,
          errors_json TEXT NOT NULL DEFAULT '[]',
          last_error TEXT,
          started_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS freshbooks_import_jobs_created_idx ON freshbooks_import_jobs (created_at);
      `);
    },
  },
  {
    id: 6,
    name: "ai_category_suggestions",
    // AI categorization (src/server/ai): one row per expense a decision model looked at, so it is
    // never asked twice, and below-threshold results wait for review.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS ai_category_suggestions (
          expense_source_id TEXT PRIMARY KEY,
          category_source_id TEXT,
          probability REAL NOT NULL DEFAULT 0,
          provider TEXT NOT NULL,
          model TEXT,
          status TEXT NOT NULL,
          error TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT
        );
        CREATE INDEX IF NOT EXISTS ai_category_suggestions_status_idx ON ai_category_suggestions (status);
      `);
    },
  },
  {
    id: 7,
    name: "child_record_indexes",
    // Re-importing a record deletes its child rows (invoice lines, expense taxes, ...) by parent id.
    // Without an index each delete scans the whole child table, so an import reads rows quadratically
    // and a Durable Object on the Workers Free plan hits its daily rows-read limit mid-import.
    up(db) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS invoice_lines_invoice_idx ON invoice_lines (invoice_source_id);
        CREATE INDEX IF NOT EXISTS invoice_payment_options_invoice_idx ON invoice_payment_options (invoice_source_id);
        CREATE INDEX IF NOT EXISTS estimate_lines_estimate_idx ON estimate_lines (estimate_source_id);
        CREATE INDEX IF NOT EXISTS expense_taxes_expense_idx ON expense_taxes (expense_source_id, slot);
        CREATE INDEX IF NOT EXISTS file_links_entity_idx ON file_links (entity_type, entity_source_id);
        CREATE INDEX IF NOT EXISTS file_links_file_idx ON file_links (file_source_id);
        CREATE INDEX IF NOT EXISTS project_services_project_idx ON project_services (project_source_id);
        CREATE INDEX IF NOT EXISTS service_rates_service_idx ON service_rates (service_source_id);
        CREATE INDEX IF NOT EXISTS credit_note_lines_credit_note_idx ON credit_note_lines (credit_note_source_id);
        CREATE INDEX IF NOT EXISTS report_rows_run_idx ON report_rows (report_run_source_id);
      `);
    },
  },
  {
    id: 8,
    name: "recurring_runs",
    // Recurring invoices (src/server/recurring): one row per template and issue date, written before
    // the invoice is created or emailed, so a retried alarm never issues or sends twice.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS recurring_runs (
          profile_source_id TEXT NOT NULL,
          issue_date TEXT NOT NULL,
          invoice_source_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (profile_source_id, issue_date)
        );
      `);
    },
  },
  {
    id: 9,
    name: "file_blobs",
    // Uploaded files stored in the database when the Worker has no FILES R2 bucket
    // (src/server/storage/sqlite-file-storage.ts), in 1 MB chunks.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS file_blobs (
          key TEXT NOT NULL,
          chunk INTEGER NOT NULL,
          data BLOB NOT NULL,
          content_type TEXT,
          size INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (key, chunk)
        );
      `);
    },
  },
  {
    id: 10,
    name: "client_payment_methods",
    // Saved cards for auto-bill (src/server/payments/saved-cards.ts): one per client. The card itself
    // stays in Stripe; only Stripe's customer and card IDs, brand, last 4 and expiry are kept here.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS client_payment_methods (
          client_source_id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          payment_method_id TEXT NOT NULL,
          brand TEXT,
          last4 TEXT,
          exp_month INTEGER,
          exp_year INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS client_payment_methods_pm_idx ON client_payment_methods (payment_method_id);
      `);
    },
  },
  {
    id: 11,
    name: "notification_emails",
    // Notification emails (src/server/notifications): an outbox of owner notifications and client
    // receipts, queued with the event that causes them and sent by the Durable Object alarm. The
    // dedupe key makes each one go out once, however often a webhook or alarm is retried.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS notification_emails (
          dedupe_key TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          recipient TEXT NOT NULL,
          to_email TEXT NOT NULL,
          client_source_id TEXT,
          entity_type TEXT,
          entity_source_id TEXT,
          subject TEXT NOT NULL,
          body TEXT NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT,
          last_error TEXT,
          sent_email_source_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS notification_emails_status_idx ON notification_emails (status, next_attempt_at);
      `);
    },
  },
  {
    id: 12,
    name: "recurring_expenses",
    // Recurring expenses (src/server/recurring/recurring-expenses.ts), like FreshBooks expense
    // profiles: a template creates an expense on each date of its schedule. Each run is recorded in
    // recurring_expense_runs before the expense is created, so a retried alarm never creates two.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS recurring_expenses (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'active',
          frequency TEXT NOT NULL,
          start_date TEXT,
          next_date TEXT,
          end_date TEXT,
          anchor_day INTEGER,
          occurrences INTEGER NOT NULL DEFAULT 0,
          total_occurrences INTEGER NOT NULL DEFAULT 0,
          staff_source_id TEXT,
          vendor TEXT,
          category_source_id TEXT,
          amount TEXT,
          currency_code TEXT,
          template_json TEXT NOT NULL,
          imported INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          raw_json TEXT
        );
        CREATE INDEX IF NOT EXISTS recurring_expenses_staff_idx ON recurring_expenses (staff_source_id);
        CREATE TABLE IF NOT EXISTS recurring_expense_runs (
          profile_source_id TEXT NOT NULL,
          issue_date TEXT NOT NULL,
          expense_source_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (profile_source_id, issue_date)
        );
        CREATE INDEX IF NOT EXISTS expenses_profile_idx ON expenses (profile_source_id);
      `);
    },
  },
  {
    id: 13,
    name: "invoice_automation_runs",
    // Late-payment reminders and late fees (src/server/reminders): one row per invoice, kind
    // ("reminder" or "late_fee"), step and due date, written before an email is sent or a fee is
    // added, so a retried alarm never sends the same reminder or charges the same fee twice.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS invoice_automation_runs (
          invoice_source_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          step INTEGER NOT NULL,
          due_date TEXT NOT NULL,
          scheduled_for TEXT NOT NULL,
          status TEXT NOT NULL,
          detail TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (invoice_source_id, kind, step, due_date)
        );
      `);
    },
  },
  {
    id: 14,
    name: "retainer_periods",
    // Retainer periods (src/server/recurring/retainers.ts): one row per retainer and period start,
    // written before the period's invoice is created, so a retried alarm never issues twice. The
    // period's terms are kept as they were when it started; time drawn down is counted from
    // time_entries.retainer_id.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS retainer_periods (
          retainer_source_id TEXT NOT NULL,
          period_start TEXT NOT NULL,
          period_end TEXT NOT NULL,
          fee TEXT,
          hours_budget TEXT,
          excess_rate TEXT,
          currency_code TEXT,
          invoice_source_id TEXT,
          excess_invoice_source_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (retainer_source_id, period_start)
        );
      `);
    },
  },
  {
    id: 15,
    name: "bank_reconciliation",
    // Bank reconciliation (src/server/services/reconciliation-service.ts). A bank transaction can be
    // matched to a payment, other income or bill payment, or marked as a transfer, owner's equity or
    // a loan (expense matches stay in bank_transactions.matched_expense_source_id). A reconciliation
    // is one statement period of one bank account; its items are the transactions ticked off as
    // cleared, and a completed reconciliation locks them.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bank_transaction_matches (
          bank_transaction_source_id TEXT PRIMARY KEY,
          match_type TEXT NOT NULL,
          match_source_id TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS bank_transaction_matches_record_idx ON bank_transaction_matches (match_type, match_source_id);
        CREATE TABLE IF NOT EXISTS bank_reconciliations (
          source_id TEXT PRIMARY KEY,
          bank_connection_source_id TEXT NOT NULL,
          statement_start_date TEXT,
          statement_end_date TEXT NOT NULL,
          opening_balance_minor INTEGER NOT NULL,
          ending_balance_minor INTEGER NOT NULL,
          currency_code TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          created_by TEXT,
          completed_at TEXT,
          completed_by TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS bank_reconciliations_connection_idx ON bank_reconciliations (bank_connection_source_id, status);
        CREATE TABLE IF NOT EXISTS bank_reconciliation_items (
          reconciliation_source_id TEXT NOT NULL,
          bank_transaction_source_id TEXT NOT NULL,
          amount_minor INTEGER NOT NULL,
          PRIMARY KEY (reconciliation_source_id, bank_transaction_source_id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS bank_reconciliation_items_tx_idx ON bank_reconciliation_items (bank_transaction_source_id);
      `);
    },
  },
  {
    id: 16,
    name: "document_comments",
    // Comment threads on invoices and estimates (src/server/ops/document-comments.ts): the client
    // writes from the share page or the client portal, the team replies from the document page.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS document_comments (
          source_id TEXT PRIMARY KEY,
          entity_type TEXT NOT NULL,
          entity_source_id TEXT NOT NULL,
          client_source_id TEXT,
          author_type TEXT NOT NULL,
          author_name TEXT NOT NULL,
          author_email TEXT,
          user_source_id TEXT,
          body TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS document_comments_entity_idx
          ON document_comments(entity_type, entity_source_id, created_at);
      `);
    },
  },
  {
    id: 17,
    name: "better_auth",
    // Better Auth (src/server/auth/better-auth.ts): users, sessions, credentials and verification
    // values, the JWT signing keys, two-factor secrets, and the OAuth 2.1 provider behind the MCP
    // endpoint (clients, resources, consents, access and refresh tokens). Number 16 is used by
    // another change. Lists are JSON text and dates epoch milliseconds.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS auth_user (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          email_verified INTEGER NOT NULL DEFAULT 0,
          image TEXT,
          two_factor_enabled INTEGER DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS auth_session (
          id TEXT PRIMARY KEY,
          token TEXT NOT NULL UNIQUE,
          user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
          expires_at INTEGER NOT NULL,
          ip_address TEXT,
          user_agent TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS auth_session_user_idx ON auth_session (user_id);
        CREATE TABLE IF NOT EXISTS auth_account (
          id TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
          access_token TEXT,
          refresh_token TEXT,
          id_token TEXT,
          access_token_expires_at INTEGER,
          refresh_token_expires_at INTEGER,
          scope TEXT,
          password TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS auth_account_user_idx ON auth_account (user_id);
        CREATE TABLE IF NOT EXISTS auth_verification (
          id TEXT PRIMARY KEY,
          identifier TEXT NOT NULL,
          value TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS auth_verification_identifier_idx ON auth_verification (identifier);
        CREATE TABLE IF NOT EXISTS auth_jwks (
          id TEXT PRIMARY KEY,
          public_key TEXT NOT NULL,
          private_key TEXT NOT NULL,
          alg TEXT,
          crv TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS auth_two_factor (
          id TEXT PRIMARY KEY,
          secret TEXT NOT NULL,
          backup_codes TEXT NOT NULL,
          user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
          verified INTEGER DEFAULT 1,
          failed_verification_count INTEGER DEFAULT 0,
          locked_until INTEGER
        );
        CREATE INDEX IF NOT EXISTS auth_two_factor_user_idx ON auth_two_factor (user_id);
        CREATE INDEX IF NOT EXISTS auth_two_factor_secret_idx ON auth_two_factor (secret);
        CREATE TABLE IF NOT EXISTS oauth_client (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL UNIQUE,
          client_secret TEXT,
          client_discovery_id TEXT,
          disabled INTEGER DEFAULT 0,
          skip_consent INTEGER,
          enable_end_session INTEGER,
          subject_type TEXT,
          scopes TEXT,
          client_credentials_scopes TEXT,
          user_id TEXT REFERENCES auth_user(id),
          created_at INTEGER,
          updated_at INTEGER,
          name TEXT,
          uri TEXT,
          icon TEXT,
          contacts TEXT,
          tos TEXT,
          policy TEXT,
          software_id TEXT,
          software_version TEXT,
          software_statement TEXT,
          redirect_uris TEXT NOT NULL,
          post_logout_redirect_uris TEXT,
          backchannel_logout_uri TEXT,
          backchannel_logout_session_required INTEGER,
          token_endpoint_auth_method TEXT,
          application_type TEXT,
          jwks TEXT,
          jwks_uri TEXT,
          grant_types TEXT,
          response_types TEXT,
          require_pkce INTEGER,
          dpop_bound_access_tokens INTEGER DEFAULT 0,
          reference_id TEXT,
          metadata TEXT
        );
        CREATE INDEX IF NOT EXISTS oauth_client_user_idx ON oauth_client (user_id);
        CREATE TABLE IF NOT EXISTS oauth_resource (
          id TEXT PRIMARY KEY,
          identifier TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          access_token_ttl INTEGER,
          refresh_token_ttl INTEGER,
          signing_algorithm TEXT,
          signing_key_id TEXT,
          allowed_scopes TEXT,
          custom_claims TEXT,
          dpop_bound_access_tokens_required INTEGER DEFAULT 0,
          disabled INTEGER DEFAULT 0,
          created_at INTEGER,
          updated_at INTEGER,
          policy_version INTEGER DEFAULT 1,
          metadata TEXT
        );
        CREATE TABLE IF NOT EXISTS oauth_client_resource (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL REFERENCES oauth_client(client_id) ON DELETE CASCADE,
          resource_id TEXT NOT NULL REFERENCES oauth_resource(identifier) ON DELETE CASCADE,
          metadata TEXT,
          created_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS oauth_client_resource_client_idx ON oauth_client_resource (client_id);
        CREATE INDEX IF NOT EXISTS oauth_client_resource_resource_idx ON oauth_client_resource (resource_id);
        CREATE TABLE IF NOT EXISTS oauth_refresh_token (
          id TEXT PRIMARY KEY,
          token TEXT NOT NULL UNIQUE,
          client_id TEXT NOT NULL REFERENCES oauth_client(client_id),
          session_id TEXT REFERENCES auth_session(id) ON DELETE SET NULL,
          user_id TEXT NOT NULL REFERENCES auth_user(id),
          reference_id TEXT,
          authorization_code_id TEXT,
          resources TEXT,
          requested_user_info_claims TEXT,
          expires_at INTEGER,
          created_at INTEGER,
          revoked INTEGER,
          rotated_at INTEGER,
          rotation_replay_response TEXT,
          rotation_replay_expires_at INTEGER,
          auth_time INTEGER,
          confirmation TEXT,
          scopes TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS oauth_refresh_token_client_idx ON oauth_refresh_token (client_id);
        CREATE INDEX IF NOT EXISTS oauth_refresh_token_session_idx ON oauth_refresh_token (session_id);
        CREATE INDEX IF NOT EXISTS oauth_refresh_token_user_idx ON oauth_refresh_token (user_id);
        CREATE INDEX IF NOT EXISTS oauth_refresh_token_code_idx ON oauth_refresh_token (authorization_code_id);
        CREATE TABLE IF NOT EXISTS oauth_access_token (
          id TEXT PRIMARY KEY,
          token TEXT UNIQUE,
          client_id TEXT NOT NULL REFERENCES oauth_client(client_id),
          session_id TEXT REFERENCES auth_session(id) ON DELETE SET NULL,
          user_id TEXT REFERENCES auth_user(id),
          reference_id TEXT,
          authorization_code_id TEXT,
          resources TEXT,
          requested_user_info_claims TEXT,
          refresh_id TEXT REFERENCES oauth_refresh_token(id),
          expires_at INTEGER,
          created_at INTEGER,
          revoked INTEGER,
          confirmation TEXT,
          scopes TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS oauth_access_token_client_idx ON oauth_access_token (client_id);
        CREATE INDEX IF NOT EXISTS oauth_access_token_session_idx ON oauth_access_token (session_id);
        CREATE INDEX IF NOT EXISTS oauth_access_token_user_idx ON oauth_access_token (user_id);
        CREATE INDEX IF NOT EXISTS oauth_access_token_code_idx ON oauth_access_token (authorization_code_id);
        CREATE INDEX IF NOT EXISTS oauth_access_token_refresh_idx ON oauth_access_token (refresh_id);
        CREATE TABLE IF NOT EXISTS oauth_consent (
          id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL REFERENCES oauth_client(client_id),
          user_id TEXT REFERENCES auth_user(id),
          reference_id TEXT,
          resources TEXT,
          requested_user_info_claims TEXT,
          scopes TEXT NOT NULL,
          created_at INTEGER,
          updated_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS oauth_consent_client_idx ON oauth_consent (client_id);
        CREATE INDEX IF NOT EXISTS oauth_consent_user_idx ON oauth_consent (user_id);
        CREATE TABLE IF NOT EXISTS oauth_client_assertion (
          id TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    id: 19,
    name: "project_client_access",
    // Projects (src/server/ops/projects.ts): `estimates.project_source_id` is the project an
    // estimate was converted to or assigned to (FreshBooks: Estimates → More Actions → Convert to
    // Project / Assign to Project), and `projects.client_access` is whether the client was invited
    // to the project, to see its discussion and files in their client account. Number 18 is used
    // by another change.
    up(db) {
      const addColumn = (table: string, column: string, definition: string) => {
        const columns = new Set(
          (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        );
        if (!columns.has(column))
          db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
      };
      addColumn("estimates", "project_source_id", "TEXT");
      addColumn("projects", "client_access", "INTEGER");
      db.exec(`CREATE INDEX IF NOT EXISTS estimates_project_idx ON estimates(project_source_id)`);
    },
  },
  {
    id: 21,
    name: "client_portal_members",
    // A client's own team in the client portal (src/server/ops/client-portal-team.ts): people the
    // client invited to see and pay their invoices and estimates, each with their own sign-in.
    // Numbers 18 to 20 are used by other changes.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS client_portal_members (
          source_id TEXT PRIMARY KEY,
          client_source_id TEXT NOT NULL,
          email TEXT NOT NULL,
          name TEXT,
          invited_by TEXT,
          created_at TEXT NOT NULL,
          last_sign_in_at TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS client_portal_members_client_email_idx
          ON client_portal_members(client_source_id, email);
        CREATE INDEX IF NOT EXISTS client_portal_members_email_idx ON client_portal_members(email);
      `);
    },
  },
  {
    id: 22,
    name: "webhooks",
    // Outbound webhooks (src/server/webhooks): subscriptions managed in Settings → Webhooks, and an
    // outbox of deliveries queued with the event that causes them and sent by the Durable Object
    // alarm, with retries. The deliveries double as the delivery log.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS webhook_subscriptions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id TEXT NOT NULL UNIQUE,
          url TEXT NOT NULL,
          description TEXT,
          events TEXT NOT NULL,
          secret TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_by_user_source_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS webhook_deliveries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id TEXT NOT NULL UNIQUE,
          webhook_source_id TEXT NOT NULL,
          event_id TEXT NOT NULL,
          event_name TEXT NOT NULL,
          object_id TEXT,
          payload TEXT NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT,
          last_attempt_at TEXT,
          response_status INTEGER,
          response_body TEXT,
          last_error TEXT,
          duration_ms INTEGER,
          redelivery_of TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS webhook_deliveries_status_idx ON webhook_deliveries (status, next_attempt_at);
        CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook_idx ON webhook_deliveries (webhook_source_id, id);
      `);
    },
  },
  {
    id: 23,
    name: "web_push",
    // Web Push (src/server/notifications/push.ts): the VAPID key pair, made once on first use (the
    // private key sealed with SETTINGS_ENCRYPTION_KEY when it is set), each signed-in user's push
    // subscriptions (one per browser or phone), and an outbox of push messages that the Durable
    // Object alarm sends, like notification_emails. Numbers 18 to 21 are held by other changes.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS web_push_keys (
          id INTEGER PRIMARY KEY,
          public_key TEXT NOT NULL,
          private_key TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          id TEXT PRIMARY KEY,
          user_source_id TEXT NOT NULL,
          endpoint TEXT NOT NULL UNIQUE,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          device_label TEXT,
          app_origin TEXT,
          created_at TEXT NOT NULL,
          last_success_at TEXT,
          last_error TEXT
        );
        CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions (user_source_id);
        CREATE TABLE IF NOT EXISTS notification_pushes (
          dedupe_key TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          subscription_id TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          url TEXT,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS notification_pushes_status_idx ON notification_pushes (status, next_attempt_at);
      `);
    },
  },
  {
    id: 24,
    name: "mileage_trips",
    // Mileage tracking (Expenses → Mileage, src/server/ops/domain-mileage.ts): business trips with
    // their distance and the rate they were valued at (a CRA, HMRC or IRS table from Settings, or a
    // custom rate). Each trip keeps the expense it created in `expense_source_id`. The rates in effect
    // are frozen on the trip, so editing the rate tables never changes trips already recorded.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS mileage_trips (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id TEXT NOT NULL UNIQUE,
          date TEXT NOT NULL,
          distance TEXT NOT NULL,
          unit TEXT NOT NULL,
          rate_id TEXT NOT NULL,
          rate TEXT NOT NULL,
          rate_breakdown TEXT,
          amount TEXT NOT NULL,
          currency_code TEXT NOT NULL,
          purpose TEXT,
          start_location TEXT,
          end_location TEXT,
          vehicle TEXT,
          client_source_id TEXT,
          project_source_id TEXT,
          category_source_id TEXT,
          billable INTEGER NOT NULL DEFAULT 0,
          expense_source_id TEXT,
          staff_source_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS mileage_trips_date_idx ON mileage_trips (date);
        CREATE INDEX IF NOT EXISTS mileage_trips_staff_idx ON mileage_trips (staff_source_id, date);
      `);
    },
  },
  {
    id: 25,
    name: "tax_payments",
    // Sales tax payments (remittances) and refunds (src/server/repositories/tax-payments.ts). Amounts
    // are integer minor units; a refund from the tax agency is negative. Number 24 is held by another
    // change.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS tax_payments (
          source_id TEXT PRIMARY KEY,
          tax_name TEXT NOT NULL,
          date TEXT NOT NULL,
          amount_minor INTEGER NOT NULL,
          currency_code TEXT NOT NULL,
          period_start TEXT,
          period_end TEXT,
          reference TEXT,
          notes TEXT,
          created_at TEXT NOT NULL,
          created_by TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS tax_payments_date_idx ON tax_payments (date);
      `);
    },
  },
  {
    id: 26,
    name: "autopay_bank_accounts_and_retries",
    // AutoPay (src/server/payments/saved-cards.ts) saves bank accounts too: ACH (us_bank_account),
    // PAD (acss_debit) and SEPA (sepa_debit), with the Stripe mandate they're debited under.
    // autobill_retries (src/server/payments/autobill-retries.ts) holds the scheduled retries of failed
    // automatic charges; each attempt is claimed here before it charges, so none runs twice.
    up(db) {
      const existing = new Set(
        (
          db.prepare(`PRAGMA table_info("client_payment_methods")`).all() as Array<{
            name: string;
          }>
        ).map((row) => row.name),
      );
      if (!existing.has("method_type"))
        db.exec(
          `ALTER TABLE client_payment_methods ADD COLUMN method_type TEXT NOT NULL DEFAULT 'card'`,
        );
      if (!existing.has("bank_name"))
        db.exec(`ALTER TABLE client_payment_methods ADD COLUMN bank_name TEXT`);
      if (!existing.has("mandate_id"))
        db.exec(`ALTER TABLE client_payment_methods ADD COLUMN mandate_id TEXT`);
      db.exec(`
        CREATE TABLE IF NOT EXISTS autobill_retries (
          invoice_source_id TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          due_at TEXT NOT NULL,
          status TEXT NOT NULL,
          trigger TEXT NOT NULL,
          payment_intent_id TEXT,
          detail TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (invoice_source_id, attempt)
        );
        CREATE INDEX IF NOT EXISTS autobill_retries_due_idx ON autobill_retries (status, due_at);
      `);
    },
  },
  {
    id: 28,
    name: "invoice_inventory",
    // Inventory (src/server/repositories/inventory.ts): how much of each tracked item an invoice has
    // taken out of stock. Stock is taken when the invoice is sent or marked sent, and given back
    // when it's deleted or moved back to draft; the rows make that reconcile idempotent, so a
    // re-send or a retried alarm never takes stock twice. Numbers 24 to 27 are held by other changes.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS invoice_inventory (
          invoice_source_id TEXT NOT NULL,
          item_source_id TEXT NOT NULL,
          quantity TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (invoice_source_id, item_source_id)
        );
        CREATE INDEX IF NOT EXISTS invoice_inventory_item_idx ON invoice_inventory (item_source_id);
      `);
      // Invoices issued before this change already took their stock (the counts were entered by
      // hand): record it, without changing any count, so editing an old invoice doesn't take it again.
      const rows = db
        .prepare(
          `SELECT l.invoice_source_id AS inv, l.item_source_id AS item, l.quantity AS qty
           FROM invoice_lines l
           JOIN invoices i ON i.source_id = l.invoice_source_id
           JOIN items it ON it.source_id = l.item_source_id
           WHERE trim(coalesce(it.inventory, '')) <> ''
             AND coalesce(i.visibility_state, 0) <> 1
             AND lower(coalesce(i.status, '')) NOT IN ('deleted', 'void', 'voided')
             AND CASE WHEN coalesce(i.display_status, '') <> ''
               THEN lower(i.display_status) <> 'draft'
               ELSE lower(coalesce(i.status, '')) <> 'draft' AND lower(coalesce(i.v3_status, '')) <> 'draft'
             END`,
        )
        .all() as Array<{ inv: string; item: string; qty: string | null }>;
      const totals = new Map<string, { inv: string; item: string; qty: bigint }>();
      for (const r of rows) {
        const qty = scaledQuantity(r.qty);
        const key = `${r.inv}\u0000${r.item}`;
        const entry = totals.get(key) ?? { inv: r.inv, item: r.item, qty: 0n };
        entry.qty += qty;
        totals.set(key, entry);
      }
      const insert = db.prepare(
        "INSERT OR REPLACE INTO invoice_inventory (invoice_source_id, item_source_id, quantity, updated_at) VALUES (?, ?, ?, ?)",
      );
      const now = new Date().toISOString();
      for (const { inv, item, qty } of totals.values()) {
        if (qty !== 0n) insert.run(inv, item, formatScaledQuantity(qty), now);
      }
    },
  },
  {
    id: 30,
    name: "tax_and_category_accounts",
    // Account mapping (src/server/repositories/account-mapping.ts): an expense category can post to
    // a chosen expense account, and a tax to a chosen liability account. NULL keeps the role-based
    // default, so existing books post exactly where they did. `taxes.recoverable` is the per-tax
    // "Recoverable" setting: 1 = claimed back (Sales Taxes Payable), 0 = part of the expense cost,
    // NULL = follow the business-wide setting. Number 29 is held by another change.
    up(db) {
      const columns = (table: string) =>
        new Set(
          (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
            (row) => row.name,
          ),
        );
      if (!columns("expense_categories").has("account_source_id"))
        db.exec(`ALTER TABLE expense_categories ADD COLUMN account_source_id TEXT`);
      const taxColumns = columns("taxes");
      if (!taxColumns.has("account_source_id"))
        db.exec(`ALTER TABLE taxes ADD COLUMN account_source_id TEXT`);
      if (!taxColumns.has("recoverable"))
        db.exec(`ALTER TABLE taxes ADD COLUMN recoverable INTEGER`);
    },
  },
  {
    id: 31,
    name: "expense_drafts",
    // Receipts emailed in and read by receipt scanning (src/server/receipts/inbox.ts) wait here for
    // review. A draft never touches the books: it isn't an expense, so the ledger, reports, tax
    // summary, bank matching and webhooks don't see it. Saving it (src/server/ops/
    // domain-expense-drafts.ts) creates the expense, with the lock date checked then; discarding it
    // deletes the draft and leaves the receipt in Uploads. `fields_json` holds the expense fields
    // read from the receipt, `review_json` where they came from. Numbers 29 and 30 are held by other
    // changes.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS expense_drafts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_id TEXT NOT NULL UNIQUE,
          staff_source_id TEXT NOT NULL,
          file_source_id TEXT,
          fields_json TEXT NOT NULL,
          review_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS expense_drafts_staff_idx ON expense_drafts (staff_source_id);
      `);
    },
  },
  {
    id: 32,
    name: "period_closes",
    // Locked periods keep their numbers (#170). When the books are locked (Settings → Accounting →
    // Lock Date) the settings that decide where and how a transaction posts are recorded here: the
    // taxes (Recoverable, account), the expense categories (name, parent, COGS, account), the chart
    // of accounts and the business-wide recoverable default. Transactions dated in a closed range
    // post with these settings, so a later change only affects the open period. Each row covers the
    // dates after the previous row's `through_date`, up to its own. Moving the lock date back trims
    // or removes rows (src/server/repositories/period-closes.ts); clearing it removes them all. An
    // install that is already locked records its current settings at start-up.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS period_closes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          through_date TEXT NOT NULL,
          settings_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    id: 33,
    name: "redact_account_email_links",
    // Sent Emails kept the full body of team invites and password resets, with the one-time link
    // that sets the password, and members who could read Sent Emails could use it (security fix).
    // New emails are stored without the link (storedEmailBody in src/shared/account-emails.ts);
    // this removes it from the emails stored before. The links themselves stop working as they
    // expire (7 days for invites, 30 minutes for resets).
    up(db) {
      const rows = db
        .prepare("SELECT id, entity_type, body, raw_json FROM sent_emails")
        .all() as Array<{
        id: number;
        entity_type: string | null;
        body: string | null;
        raw_json: string | null;
      }>;
      const update = db.prepare("UPDATE sent_emails SET body = ?, raw_json = ? WHERE id = ?");
      for (const row of rows) {
        const body = row.body === null ? null : storedEmailBody(row.entity_type, row.body);
        const raw = row.raw_json === null ? null : storedEmailBody(row.entity_type, row.raw_json);
        if (body !== row.body || raw !== row.raw_json) update.run(body, raw, row.id);
      }
    },
  },
  {
    id: 34,
    name: "backfill_recurring_expense_links",
    // Some recurring expenses made before v0.5.1 lost the link to the template that created them,
    // so the template showed "None created yet". Each run is recorded in recurring_expense_runs
    // with the expense it created: link those expenses back to their template. A run with no
    // expense recorded links the one unlinked expense with the template's vendor, currency and
    // category on that date, when there is exactly one. Nothing else changes; safe to re-run.
    up(db) {
      db.exec(`
        UPDATE expenses SET profile_source_id = (
          SELECT r.profile_source_id FROM recurring_expense_runs r
          WHERE r.expense_source_id = expenses.source_id
        )
        WHERE profile_source_id IS NULL
          AND source_id IN (
            SELECT expense_source_id FROM recurring_expense_runs WHERE expense_source_id IS NOT NULL
          );
      `);
      const runs = db
        .prepare(
          `SELECT r.profile_source_id AS profile, r.issue_date AS date, t.vendor, t.currency_code AS currency,
             t.category_source_id AS category
           FROM recurring_expense_runs r JOIN recurring_expenses t ON t.source_id = r.profile_source_id
           WHERE r.expense_source_id IS NULL`,
        )
        .all() as Array<{
        profile: string;
        date: string;
        vendor: string | null;
        currency: string | null;
        category: string | null;
      }>;
      const candidates = db.prepare(
        `SELECT source_id FROM expenses
         WHERE profile_source_id IS NULL AND date = ? AND COALESCE(vendor, '') = COALESCE(?, '')
           AND (? IS NULL OR currency_code = ?) AND (? IS NULL OR category_source_id = ?)
         LIMIT 2`,
      );
      const link = db.prepare("UPDATE expenses SET profile_source_id = ? WHERE source_id = ?");
      const record = db.prepare(
        "UPDATE recurring_expense_runs SET expense_source_id = ? WHERE profile_source_id = ? AND issue_date = ?",
      );
      for (const run of runs) {
        const found = candidates.all(
          run.date,
          run.vendor,
          run.currency,
          run.currency,
          run.category,
          run.category,
        ) as Array<{ source_id: string }>;
        if (found.length !== 1) continue;
        link.run(run.profile, found[0].source_id);
        record.run(found[0].source_id, run.profile, run.date);
      }
    },
  },
  {
    id: 35,
    name: "bill_paid_without_other_vendor_payments",
    // Before v0.5.1 a bill payment could name one vendor's bill and another vendor, and the bill's
    // paid amount and status counted it. Such a payment pays no bill now (#257): it is a Supplier
    // Credit, listed under Bills → Payments to review. This works out again the paid and
    // outstanding amounts and status of each bill such a payment named, from the payments that do
    // pay it plus what FreshBooks says was paid elsewhere (as recomputeBillPaid does), so the Bills
    // list, vendor balances and Accounts Payable Aging agree with the ledger. Nothing else changes.
    up(db) {
      const rows = db
        .prepare(
          `SELECT b.source_id AS id, b.amount, b.paid_amount AS paid, b.status, b.raw_json AS raw,
             b.currency_code AS currency,
             SUM(CASE WHEN p.vendor_source_id IS NOT NULL AND p.vendor_source_id <> ''
                   AND b.vendor_source_id IS NOT NULL AND b.vendor_source_id <> ''
                   AND p.vendor_source_id <> b.vendor_source_id
                 THEN CAST(p.amount AS REAL) * 100 ELSE 0 END) AS other,
             SUM(CASE WHEN p.vendor_source_id IS NOT NULL AND p.vendor_source_id <> ''
                   AND b.vendor_source_id IS NOT NULL AND b.vendor_source_id <> ''
                   AND p.vendor_source_id <> b.vendor_source_id
                 THEN 0 ELSE CAST(p.amount AS REAL) * 100 END) AS own
           FROM bills b JOIN bill_payments p ON p.bill_source_id = b.source_id
           WHERE COALESCE(p.visibility_state, 0) <> 1
             AND UPPER(COALESCE(p.currency_code, b.currency_code, '')) =
                 UPPER(COALESCE(b.currency_code, p.currency_code, ''))
           GROUP BY b.source_id`,
        )
        .all() as Array<{
        id: string;
        amount: string | null;
        paid: string | null;
        status: string | null;
        raw: string | null;
        currency: string | null;
        other: number;
        own: number;
      }>;
      const update = db.prepare(
        "UPDATE bills SET paid_amount = ?, outstanding_amount = ?, status = ?, raw_json = ? WHERE source_id = ?",
      );
      const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100) || 0;
      for (const row of rows) {
        const other = Math.round(row.other);
        if (other <= 0) continue;
        const own = Math.round(row.own);
        let raw: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(row.raw ?? "{}") as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            raw = parsed as Record<string, unknown>;
        } catch {
          // Keep an unreadable raw_json as an empty object, like the app reads it.
        }
        // What was paid with no payment recorded here: kept, or what the stored paid amount has
        // beyond the recorded payments (all of them, as it was worked out before).
        const elsewhere =
          raw.paid_elsewhere !== undefined && raw.paid_elsewhere !== null
            ? Math.max(0, cents(raw.paid_elsewhere))
            : Math.max(0, cents(row.paid) - own - other);
        const paid = own + elsewhere;
        const owed = Math.max(0, cents(row.amount) - paid);
        const prev = (row.status ?? "").toLowerCase();
        const status =
          paid <= 0 ? (prev === "draft" ? "draft" : "unpaid") : owed <= 0 ? "paid" : "partial";
        const money = (minor: number) => ({
          amount: (minor / 100).toFixed(2),
          code: row.currency ?? "",
        });
        const next = { ...raw, paid: money(paid), outstanding: money(owed), status };
        update.run(
          (paid / 100).toFixed(2),
          (owed / 100).toFixed(2),
          status,
          JSON.stringify(next),
          row.id,
        );
      }
    },
  },
  {
    id: 36,
    name: "stripe_card_setups",
    // Saving a client's card or bank account without charging it (src/server/payments/card-setup.ts):
    // one row per setup-mode Stripe Checkout, so a setup whose webhook never arrived is read from
    // Stripe by the alarm, and the Stripe customer made for the client is used again.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS stripe_card_setups (
          session_id TEXT PRIMARY KEY,
          client_source_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          status TEXT NOT NULL,
          setup_intent_id TEXT,
          check_at INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS stripe_card_setups_client_idx ON stripe_card_setups (client_source_id);
        CREATE INDEX IF NOT EXISTS stripe_card_setups_check_idx ON stripe_card_setups (status, check_at);
      `);
    },
  },
  {
    id: 37,
    name: "backfill_recategorised_recurring_expense_links",
    // Migration 34 matched a run with no expense recorded by the template's vendor, currency and
    // category, so an expense recategorised after it was made (QA round 3: category 14 where the
    // template says 10) stayed unlinked. This matches by the template's vendor, currency and
    // amount on the run's date, whatever the category, still only when exactly one unlinked,
    // undeleted expense fits. Nothing else changes; safe to re-run.
    up(db) {
      const runs = db
        .prepare(
          `SELECT r.profile_source_id AS profile, r.issue_date AS date, t.vendor, t.currency_code AS currency,
             t.amount
           FROM recurring_expense_runs r JOIN recurring_expenses t ON t.source_id = r.profile_source_id
           WHERE r.expense_source_id IS NULL AND t.amount IS NOT NULL AND TRIM(t.amount) <> ''`,
        )
        .all() as Array<{
        profile: string;
        date: string;
        vendor: string | null;
        currency: string | null;
        amount: string;
      }>;
      const candidates = db.prepare(
        `SELECT source_id, amount FROM expenses
         WHERE profile_source_id IS NULL AND COALESCE(visibility_state, 0) <> 1 AND date = ?
           AND COALESCE(vendor, '') = COALESCE(?, '')
           AND (? IS NULL OR UPPER(currency_code) = UPPER(?))`,
      );
      const link = db.prepare("UPDATE expenses SET profile_source_id = ? WHERE source_id = ?");
      const record = db.prepare(
        "UPDATE recurring_expense_runs SET expense_source_id = ? WHERE profile_source_id = ? AND issue_date = ?",
      );
      const cents = (v: unknown) => {
        const n = Number(String(v ?? "").replaceAll(",", ""));
        return Number.isFinite(n) ? Math.round(n * 100) : Number.NaN;
      };
      for (const run of runs) {
        const want = cents(run.amount);
        if (!Number.isFinite(want)) continue;
        const found = (
          candidates.all(run.date, run.vendor, run.currency, run.currency) as Array<{
            source_id: string;
            amount: string | null;
          }>
        ).filter((e) => cents(e.amount) === want);
        if (found.length !== 1) continue;
        link.run(run.profile, found[0].source_id);
        record.run(found[0].source_id, run.profile, run.date);
      }
    },
  },
  {
    id: 38,
    name: "url_safe_simplefin_ids",
    // SimpleFIN connection and transaction ids held the bridge's ids as they were
    // (`simplefin-Demo Checking`, `sfin-Demo Checking-t1`). They now use URL-safe ids
    // (src/shared/simplefin-ids.ts, #309). This renames every older id that changes, and every
    // reference to it: credentials, transactions, reconciliations and their items, matches and the
    // expenses made from a transaction (column and raw_json). An id whose new form is already taken
    // is left as it is (sync still finds it by raw_json.simplefinAccountId or its old id), so
    // nothing is merged or duplicated. Ids that are already URL-safe don't change; safe to re-run.
    up(db) {
      const parse = (text: string | null): Record<string, any> => {
        try {
          const v = JSON.parse(text ?? "{}") as unknown;
          return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {};
        } catch {
          return {};
        }
      };
      const exists = (table: string, column: string, id: string) =>
        db.prepare(`SELECT 1 AS found FROM ${table} WHERE ${column} = ? LIMIT 1`).all(id).length >
        0;
      const setJson = (column: string, path: string) =>
        `CASE WHEN json_valid(${column}) THEN json_set(${column}, '${path}', ?) ELSE ${column} END`;

      // Connections: the SimpleFIN account id is in raw_json (or after the `simplefin-` prefix).
      const connections = db
        .prepare("SELECT source_id, raw_json FROM bank_connections")
        .all() as Array<{ source_id: string; raw_json: string | null }>;
      const accountOf = new Map<string, string>();
      for (const conn of connections) {
        const raw = parse(conn.raw_json);
        if (raw.provider !== "simplefin") continue;
        const accountId =
          typeof raw.simplefinAccountId === "string" && raw.simplefinAccountId
            ? raw.simplefinAccountId
            : conn.source_id.startsWith("simplefin-")
              ? conn.source_id.slice("simplefin-".length)
              : null;
        if (!accountId) continue;
        const next = simplefinConnectionId(accountId);
        accountOf.set(conn.source_id, accountId);
        if (next === conn.source_id || exists("bank_connections", "source_id", next)) continue;
        db.prepare(
          `UPDATE bank_connections SET source_id = ?, raw_json = ${setJson("raw_json", "$.source_id")} WHERE source_id = ?`,
        ).run(next, next, conn.source_id);
        db.prepare(
          "UPDATE bank_connection_credentials SET connection_source_id = ? WHERE connection_source_id = ?",
        ).run(next, conn.source_id);
        db.prepare(
          "UPDATE bank_transactions SET bank_connection_source_id = ? WHERE bank_connection_source_id = ?",
        ).run(next, conn.source_id);
        db.prepare(
          "UPDATE bank_reconciliations SET bank_connection_source_id = ? WHERE bank_connection_source_id = ?",
        ).run(next, conn.source_id);
        accountOf.set(next, accountId);
      }

      // Transactions: `sfin-<account id>-<transaction id>`, the transaction id kept in raw_json.raw.id.
      const txs = db
        .prepare(
          "SELECT source_id, bank_connection_source_id AS conn, raw_json FROM bank_transactions WHERE source_id LIKE 'sfin-%'",
        )
        .all() as Array<{ source_id: string; conn: string | null; raw_json: string | null }>;
      for (const tx of txs) {
        const raw = parse(tx.raw_json);
        const txId = raw.raw && typeof raw.raw === "object" ? raw.raw.id : null;
        if (typeof txId !== "string" || !txId) continue;
        const suffix = `-${txId}`;
        if (!tx.source_id.endsWith(suffix)) continue;
        const accountId =
          (tx.conn ? accountOf.get(tx.conn) : undefined) ??
          tx.source_id.slice("sfin-".length, -suffix.length);
        if (`sfin-${accountId}${suffix}` !== tx.source_id) continue;
        const next = simplefinTransactionId(accountId, txId);
        if (next === tx.source_id || exists("bank_transactions", "source_id", next)) continue;
        const old = tx.source_id;
        db.prepare(
          `UPDATE bank_transactions SET source_id = ?, raw_json = ${setJson("raw_json", "$.id")} WHERE source_id = ?`,
        ).run(next, next, old);
        db.prepare(
          "UPDATE bank_transaction_matches SET bank_transaction_source_id = ? WHERE bank_transaction_source_id = ?",
        ).run(next, old);
        db.prepare(
          "UPDATE bank_reconciliation_items SET bank_transaction_source_id = ? WHERE bank_transaction_source_id = ?",
        ).run(next, old);
        db.prepare(
          `UPDATE expenses SET transaction_source_id = ?, raw_json = ${setJson("raw_json", "$.transactionid")}
           WHERE transaction_source_id = ?
              OR (json_valid(raw_json) AND json_extract(raw_json, '$.transactionid') = ?)`,
        ).run(next, next, old, old);
      }
    },
  },
  {
    id: 39,
    name: "agreements",
    // Agreements clients e-sign (#361, src/server/agreements): reusable templates, the agreements,
    // their signers (each signs through their own link, a public_tokens row of type
    // "agreement_signer") and an append-only trail of what happened, for the signed PDF's audit page.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS agreement_templates (
          source_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          title TEXT NOT NULL,
          body_html TEXT NOT NULL,
          created_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT
        );
        CREATE TABLE IF NOT EXISTS agreements (
          source_id TEXT PRIMARY KEY,
          agreement_number TEXT NOT NULL,
          title TEXT NOT NULL,
          body_html TEXT NOT NULL,
          content_html TEXT,
          content_hash TEXT,
          status TEXT NOT NULL,
          language TEXT,
          template_source_id TEXT,
          client_source_id TEXT,
          project_source_id TEXT,
          estimate_source_id TEXT,
          recurring_profile_source_id TEXT,
          invoice_source_id TEXT,
          on_signed_send_invoice INTEGER NOT NULL DEFAULT 0,
          on_signed_activate_recurring INTEGER NOT NULL DEFAULT 0,
          amount TEXT,
          currency_code TEXT,
          effective_date TEXT,
          expires_on TEXT,
          signing_order INTEGER NOT NULL DEFAULT 0,
          requires_countersign INTEGER NOT NULL DEFAULT 0,
          reminder_days INTEGER,
          countersign_json TEXT,
          sent_at TEXT,
          completed_at TEXT,
          declined_at TEXT,
          voided_at TEXT,
          void_reason TEXT,
          expired_at TEXT,
          signed_pdf_key TEXT,
          signed_pdf_hash TEXT,
          on_signed_result TEXT,
          created_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT
        );
        CREATE INDEX IF NOT EXISTS agreements_client_idx ON agreements (client_source_id);
        CREATE INDEX IF NOT EXISTS agreements_status_idx ON agreements (status);
        CREATE TABLE IF NOT EXISTS agreement_signers (
          source_id TEXT PRIMARY KEY,
          agreement_source_id TEXT NOT NULL,
          position INTEGER NOT NULL,
          name TEXT NOT NULL,
          email TEXT NOT NULL,
          client_contact_source_id TEXT,
          status TEXT NOT NULL,
          signature_json TEXT,
          signed_at TEXT,
          ip TEXT,
          user_agent TEXT,
          decline_reason TEXT,
          sent_at TEXT,
          viewed_at TEXT,
          reminded_at TEXT,
          reminder_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS agreement_signers_agreement_idx ON agreement_signers (agreement_source_id);
        CREATE TABLE IF NOT EXISTS agreement_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          agreement_source_id TEXT NOT NULL,
          signer_source_id TEXT,
          action TEXT NOT NULL,
          actor TEXT,
          email TEXT,
          ip TEXT,
          user_agent TEXT,
          detail TEXT,
          content_hash TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS agreement_events_agreement_idx ON agreement_events (agreement_source_id, id);
      `);
    },
  },
  {
    id: 40,
    name: "link_proposal_images_to_estimates",
    // Images pasted into proposal sections were stored as unlinked uploads, which any member could
    // open by id. Saving an estimate now links them to it (relation `inline-image`, #379), so the
    // estimate's own permission applies. This links the images of estimates saved before that.
    // Ids of files that no longer exist are skipped; existing links are kept; safe to re-run.
    up(db) {
      const rows = db
        .prepare(
          "SELECT source_id, proposal_sections_json, raw_json FROM estimates WHERE proposal_sections_json IS NOT NULL OR raw_json LIKE '%data-file-id%'",
        )
        .all() as Array<{
        source_id: string;
        proposal_sections_json: string | null;
        raw_json: string | null;
      }>;
      const fileExists = db.prepare("SELECT 1 FROM files WHERE source_id = ?");
      const linked = db.prepare(
        "SELECT 1 FROM file_links WHERE file_source_id = ? AND entity_type = 'estimate' AND entity_source_id = ? AND relation = 'inline-image'",
      );
      const link = db.prepare(
        "INSERT INTO file_links (file_source_id, entity_type, entity_source_id, relation) VALUES (?, 'estimate', ?, 'inline-image')",
      );
      const parse = (text: string | null): unknown => {
        try {
          return text ? (JSON.parse(text) as unknown) : null;
        } catch {
          return null;
        }
      };
      for (const row of rows) {
        let sections = parse(row.proposal_sections_json);
        if (!sections) {
          const raw = parse(row.raw_json) as Record<string, unknown> | null;
          sections = raw?.proposalSections ?? raw?.proposal_sections ?? null;
        }
        for (const id of proposalSectionFileIds(sections)) {
          if (fileExists.all(id).length === 0 || linked.all(id, row.source_id).length > 0) continue;
          link.run(id, row.source_id);
        }
      }
    },
  },
  {
    id: 41,
    name: "other_income_client",
    // Other income can be assigned to a client, as in FreshBooks (#362): Revenue by Client and
    // Payments Collected then show it under that client. Existing entries have none. Safe to re-run.
    up(db) {
      const columns = new Set(
        (db.prepare(`PRAGMA table_info("other_incomes")`).all() as Array<{ name: string }>).map(
          (row) => row.name,
        ),
      );
      if (!columns.has("client_source_id"))
        db.exec(`ALTER TABLE other_incomes ADD COLUMN client_source_id TEXT`);
    },
  },
  {
    id: 42,
    name: "unlock_api_payments_without_gateway_charge",
    // Before #388, a payment created through the API or MCP with a `gateway` (e.g. "Stripe") was
    // treated as an online payment: it couldn't be edited, deleted or refunded, though no charge was
    // behind it (#421). Freshbos' Stripe and PayPal code (Checkout, the client portal, checkout
    // links, AutoPay, Charge Card, PayPal captures) and the FreshBooks import always record an
    // online_payment_orders row for an online payment, and name the charge in its note. A payment
    // with a gateway but no order row, no transaction or order id and no charge in its note or
    // raw_json becomes a manual payment; the gateway text it had is kept in its note. Real online
    // payments stay locked. Safe to re-run.
    up(db) {
      const rows = db
        .prepare(
          `SELECT p.source_id, p.gateway, p.note, p.raw_json FROM payments p
           WHERE TRIM(COALESCE(p.gateway, '')) <> ''
             AND COALESCE(p.from_credit, 0) = 0
             AND TRIM(COALESCE(p.transaction_id, '')) = ''
             AND TRIM(COALESCE(p.order_id, '')) = ''
             AND NOT EXISTS (SELECT 1 FROM online_payment_orders o WHERE o.payment_source_id = p.source_id)`,
        )
        .all() as Array<{
        source_id: string;
        gateway: string;
        note: string | null;
        raw_json: string | null;
      }>;
      // A note Freshbos wrote for a charge it took: "(Stripe pi_…)", "(PayPal 1AB…)".
      const chargeNote = /\((?:Stripe|PayPal) [^)\s]+\)/;
      const chargeKeys = [
        "transactionid",
        "transaction_id",
        "orderid",
        "order_id",
        "order",
        "payment_intent",
        "charge_id",
        "capture_id",
      ];
      const update = db.prepare(
        "UPDATE payments SET gateway = NULL, note = ?, raw_json = ? WHERE source_id = ?",
      );
      for (const row of rows) {
        if (row.note && chargeNote.test(row.note)) continue;
        let raw: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(row.raw_json ?? "{}") as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            raw = parsed as Record<string, unknown>;
        } catch {
          // Unreadable raw_json: the columns say all there is.
        }
        const hasCharge = chargeKeys.some((key) => {
          const v = raw[key];
          return v !== null && v !== undefined && v !== "" && v !== 0;
        });
        if (hasCharge) continue;
        const gateway = row.gateway.trim();
        const added = `Recorded with gateway "${gateway}" through the API, with no online charge: now a manual payment.`;
        const note = row.note && row.note.trim() ? `${row.note}\n${added}` : added;
        update.run(
          note,
          JSON.stringify({ ...raw, gateway: null, note, api_gateway: gateway }),
          row.source_id,
        );
      }
    },
  },
  {
    id: 43,
    name: "indexes_for_large_books",
    // Indexes for the lookups the app makes on every request at scale (a busy business after
    // several years, or a big FreshBooks import: tens of thousands of invoices, payments,
    // expenses and time entries). Without them each lookup by client, invoice, project, date or
    // parent row reads the whole table. `pnpm run bench:scale` measures them (CONTRIBUTING.md).
    up(db) {
      db.exec(LARGE_BOOKS_INDEXES_SQL);
    },
  },
  {
    id: 44,
    name: "merge_uncategorized_expense_categories",
    // One "Uncategorized Expenses" category (#430): bank imports made an "Uncategorized" one next to
    // FreshBooks' "Uncategorized Expenses". Merges them into one; a category that posts to another
    // account (today or in a locked period) is left alone. See src/db/merge-uncategorized.ts.
    up(db) {
      mergeUncategorizedCategories(db);
    },
  },
  {
    id: 45,
    name: "relabel_imported_other_income_categories",
    // FreshBooks' API names other-income categories by key (`online_sales`); its screens show the
    // labels (#466). Imports before #457 stored the keys. Relabels only imported rows whose category
    // is still the key FreshBooks sent: rows made or renamed in Freshbos are left alone. A label
    // only: amounts and accounts don't change, so locked periods keep their numbers.
    up(db) {
      const update = db.prepare(
        `UPDATE other_incomes SET category_name = ?
          WHERE category_name = ?
            AND EXISTS (
              SELECT 1 FROM source_records s
               WHERE s.endpoint_id IN ('otherIncomes', 'otherIncome')
                 AND s.source_id = other_incomes.source_id
                 AND json_valid(s.raw_json)
                 AND json_extract(s.raw_json, '$.category_name') = other_incomes.category_name
            )`,
      );
      for (const [key, label] of Object.entries(FRESHBOOKS_OTHER_INCOME_CATEGORY_LABELS))
        update.run(label, key);
    },
  },
  {
    id: 46,
    name: "document_number_indexes",
    // Invoice and estimate numbers are used once (#509): each create or renumber looks the number
    // up, and the next default number reads the highest of the same shape. Indexed so both stay one
    // quick lookup on large books (also in ./schema.ts).
    up(db) {
      db.exec(DOCUMENT_NUMBER_INDEXES_SQL);
    },
  },
  {
    id: 47,
    name: "clear_oauth_client_dpop_flags",
    // /api/mcp takes Bearer tokens only (#510), so tokens are never DPoP-bound. A client registered
    // before #511 with dpop_bound_access_tokens kept the flag, and Better Auth then demands a DPoP
    // proof at the token endpoint that Freshbos strips, so its refreshes failed (#522). Clears it;
    // the column now always reads false (src/db/schema.ts).
    up(db) {
      db.exec(`
        UPDATE oauth_client SET dpop_bound_access_tokens = 0 WHERE dpop_bound_access_tokens <> 0;
        UPDATE oauth_client SET metadata = json_remove(metadata, '$.dpop_bound_access_tokens')
         WHERE json_valid(metadata) AND json_type(metadata, '$.dpop_bound_access_tokens') IS NOT NULL;
      `);
    },
  },
  {
    id: 48,
    name: "invoice_reminders_index",
    // After every change the alarm is planned for reminders and late fees (remindersPendingAt,
    // #534). A partial index holding only the invoices that may have one switched on, so books
    // without reminders read none of their invoices for it (also in ./schema.ts).
    up(db) {
      db.exec(INVOICE_REMINDERS_INDEX_SQL);
    },
  },
  {
    id: 49,
    name: "client_portal_member_access",
    // A client's invited team member can be limited to the invoices and estimates they received
    // (#555, FreshBooks parity): "full" for everyone invited before, "documents" for the limited
    // level. Safe to re-run.
    up(db) {
      const columns = new Set(
        (
          db.prepare(`PRAGMA table_info("client_portal_members")`).all() as Array<{ name: string }>
        ).map((row) => row.name),
      );
      if (!columns.has("access"))
        db.exec(`ALTER TABLE client_portal_members ADD COLUMN access TEXT NOT NULL DEFAULT 'full'`);
    },
  },
  {
    id: 50,
    name: "project_member_rates",
    // Team member rates per project (#559) and per-project cost rates (#578), also in
    // ./schema.ts. Each member already on a project gets their current profile billable rate there,
    // so nothing re-prices on upgrade and a later profile rate change applies to new projects only.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS project_member_rates (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_source_id TEXT NOT NULL,
          user_source_id TEXT NOT NULL,
          billable_rate REAL,
          cost_rate REAL,
          updated_at TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS project_member_rates_project_user_unique
          ON project_member_rates (project_source_id, user_source_id);
      `);
      const rows = db
        .prepare(
          `SELECT u.source_id AS user_id, u.raw_json AS user_raw, m.raw_json AS member_raw
             FROM users u LEFT JOIN memberships m ON m.user_source_id = u.source_id`,
        )
        .all() as Array<{ user_id: string; user_raw: unknown; member_raw: unknown }>;
      const insert = db.prepare(
        `INSERT OR IGNORE INTO project_member_rates
           (project_source_id, user_source_id, billable_rate, cost_rate, updated_at)
         VALUES (?, ?, ?, NULL, ?)`,
      );
      const parse = (v: unknown): Record<string, unknown> => {
        if (typeof v !== "string") return {};
        try {
          const o = JSON.parse(v);
          return o && typeof o === "object" && !Array.isArray(o) ? o : {};
        } catch {
          return {};
        }
      };
      const now = new Date().toISOString().slice(0, 19);
      for (const r of rows) {
        const u = parse(r.user_raw);
        const m = parse(r.member_raw);
        const rate = Number(m.billableRate ?? m.rate ?? u.billableRate ?? 0);
        if (!(Number.isFinite(rate) && rate > 0)) continue;
        const projects = Array.isArray(m.assignedProjectIds)
          ? m.assignedProjectIds
          : Array.isArray(u.assignedProjectIds)
            ? u.assignedProjectIds
            : [];
        for (const pid of projects) if (String(pid)) insert.run(String(pid), r.user_id, rate, now);
      }
    },
  },
  {
    id: 51,
    name: "notification_alert_indexes",
    // The daily "not viewed after a week" and "now overdue" alerts (#570) read the emails sent one
    // to two weeks ago and the invoices due in the last few days: indexed so large books read only
    // those rows (also in ./schema.ts).
    up(db) {
      db.exec(NOTIFICATION_ALERT_INDEXES_SQL);
    },
  },
  {
    id: 52,
    name: "document_comment_replies",
    // Replies to a project discussion post (#608): the post a comment answers, also in
    // ./schema.ts. Safe to re-run.
    up(db) {
      const columns = new Set(
        (db.prepare(`PRAGMA table_info("document_comments")`).all() as Array<{ name: string }>).map(
          (row) => row.name,
        ),
      );
      if (!columns.has("parent_source_id"))
        db.exec(`ALTER TABLE document_comments ADD COLUMN parent_source_id TEXT`);
    },
  },
  {
    id: 53,
    name: "recurring_profile_events",
    // Recurring template history for Monthly Recurring Revenue by month (#635), also in
    // ./schema.ts. Backfilled in two statements (cheap on large books): each template started at
    // its create date with its current amount, and one that isn't active now stopped at its last
    // update. Only templates with no history yet, so it's safe to re-run.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS recurring_profile_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          profile_source_id TEXT NOT NULL,
          event_date TEXT NOT NULL,
          kind TEXT NOT NULL,
          active INTEGER NOT NULL,
          status TEXT,
          amount TEXT,
          frequency TEXT,
          currency_code TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS recurring_profile_events_profile_idx
          ON recurring_profile_events (profile_source_id, event_date);
      `);
      const now = new Date().toISOString();
      const today = now.slice(0, 10);
      const day = (col: string) =>
        `CASE WHEN ${col} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' THEN substr(${col}, 1, 10) END`;
      const start = `coalesce(${day("create_date")}, min(coalesce(${day("updated_at")}, '${today}'), '${today}'))`;
      const fresh = `NOT EXISTS (SELECT 1 FROM recurring_profile_events e WHERE e.profile_source_id = recurring_profiles.source_id)`;
      db.prepare(
        `INSERT INTO recurring_profile_events
           (profile_source_id, event_date, kind, active, status, amount, frequency, currency_code, created_at)
         SELECT source_id, ${start}, 'started', 1, status, amount, frequency, currency_code, ?
         FROM recurring_profiles WHERE ${fresh}`,
      ).run(now);
      // The stop of each inactive template just backfilled.
      db.prepare(
        `INSERT INTO recurring_profile_events
           (profile_source_id, event_date, kind, active, status, amount, frequency, currency_code, created_at)
         SELECT source_id,
           max(${start}, min(coalesce(${day("updated_at")}, '${today}'), '${today}')),
           CASE WHEN lower(coalesce(status, '')) LIKE '%paus%' THEN 'paused' ELSE 'stopped' END,
           0, status, amount, frequency, currency_code, ?
         FROM recurring_profiles
         WHERE NOT ${ACTIVE_RECURRING_SQL}
           AND source_id IN (SELECT profile_source_id FROM recurring_profile_events
                             WHERE created_at = ? AND kind = 'started')`,
      ).run(now, now);
    },
  },
  {
    id: 54,
    name: "bank_transaction_match_records",
    // The records of a bank transaction matched to several (also in ./schema.ts). Safe to re-run.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bank_transaction_match_records (
          match_type TEXT NOT NULL,
          match_source_id TEXT NOT NULL,
          bank_transaction_source_id TEXT NOT NULL
            REFERENCES bank_transaction_matches(bank_transaction_source_id) ON DELETE CASCADE,
          PRIMARY KEY (match_type, match_source_id)
        );
        CREATE INDEX IF NOT EXISTS bank_transaction_match_records_transaction_idx
          ON bank_transaction_match_records (bank_transaction_source_id);
      `);
    },
  },
  {
    id: 55,
    name: "project_member_rate_currency",
    // A project's team member billable rate keeps its currency (#756), so a USD rate is never billed
    // as yen after the project's client changes. Existing rows came from profile rates or Team Rates
    // in the base currency, so null (= base currency) is right for them (also in ./schema.ts).
    up(db) {
      const columns = new Set(
        (
          db.prepare(`PRAGMA table_info("project_member_rates")`).all() as Array<{ name: string }>
        ).map((row) => row.name),
      );
      if (!columns.has("currency_code"))
        db.exec(`ALTER TABLE project_member_rates ADD COLUMN currency_code TEXT`);
    },
  },
  {
    id: 56,
    name: "bank_connection_ledger_account",
    // The ledger account each bank account and credit card posts to (null: the Cash account, as
    // before, so no books change on upgrade), also in ./schema.ts. Safe to re-run.
    up(db) {
      const columns = new Set(
        (db.prepare(`PRAGMA table_info("bank_connections")`).all() as Array<{ name: string }>).map(
          (row) => row.name,
        ),
      );
      if (!columns.has("account_source_id"))
        db.exec(`ALTER TABLE bank_connections ADD COLUMN account_source_id TEXT`);
    },
  },
  {
    id: 57,
    name: "client_source_id_indexes",
    // Indexes client_source_id on linked tables that lacked one (also in ./schema.ts). Safe to re-run.
    up(db) {
      db.exec(CLIENT_SOURCE_ID_INDEXES_SQL);
    },
  },
  {
    id: 58,
    name: "minor_units_from_currency_table",
    // Tax payments and bank reconciliations kept integer amounts in the decimals the runtime's Intl
    // reports, which for HUF, IQD, COP, IDR and others (0) aren't the ones invoices keep (2, IQD 3).
    // They now use the currency table (moneyDecimals), so each stored integer is rescaled from what
    // this runtime read it as: every amount shows as it did before the upgrade.
    // Set-based: one UPDATE per table per changed currency, the code its one bound parameter, exact integer
    // arithmetic (no row is read into memory), and run once like every migration (in a transaction
    // with its schema_migrations row). Currencies whose decimals don't change are never touched.
    up(db) {
      const codes = (
        db
          .prepare(
            `SELECT currency_code AS code FROM tax_payments
             UNION SELECT currency_code AS code FROM bank_reconciliations`,
          )
          .all() as Array<{ code: string | null }>
      ).map((row) => row.code);
      for (const code of codes) {
        if (code == null) continue;
        const from = intlCurrencyDecimals(code);
        const to = moneyDecimals(code);
        if (from === to) continue;
        const factor = 10 ** Math.abs(to - from);
        // More decimals: multiply (exact). Fewer (no current currency, but in case a runtime's Intl
        // ever reports more than the table): divide, rounding half away from zero like parseScaled.
        // The factor is a power of ten this code computed (10, 100 or 1000), so it's inlined.
        const scaled = (col: string) =>
          to > from
            ? `${col} * ${factor}`
            : `(${col} + CASE WHEN ${col} < 0 THEN ${-(factor / 2)} ELSE ${factor / 2} END) / ${factor}`;
        db.prepare(
          `UPDATE tax_payments SET amount_minor = ${scaled("amount_minor")} WHERE currency_code = ?`,
        ).run(code);
        db.prepare(
          `UPDATE bank_reconciliation_items SET amount_minor = ${scaled("amount_minor")}
           WHERE reconciliation_source_id IN
             (SELECT source_id FROM bank_reconciliations WHERE currency_code = ?)`,
        ).run(code);
        db.prepare(
          `UPDATE bank_reconciliations
           SET opening_balance_minor = ${scaled("opening_balance_minor")},
               ending_balance_minor = ${scaled("ending_balance_minor")}
           WHERE currency_code = ?`,
        ).run(code);
      }
    },
  },
  {
    id: 59,
    name: "link_agreement_images",
    // Images pasted into agreements and agreement templates were left unlinked, so the unlinked
    // image purge deleted them a week later and sent agreements no longer matched their
    // fingerprint. Saving now links them (relation `inline-image`); this links the ones still
    // stored. Existing links are kept; safe to re-run.
    up(db) {
      const rows = db
        .prepare(
          `SELECT 'agreement' AS type, source_id, body_html || COALESCE(content_html, '') AS html
             FROM agreements WHERE deleted_at IS NULL AND body_html || COALESCE(content_html, '') LIKE '%data-file-id%'
           UNION ALL
           SELECT 'agreement_template', source_id, body_html
             FROM agreement_templates WHERE deleted_at IS NULL AND body_html LIKE '%data-file-id%'`,
        )
        .all() as Array<{ type: string; source_id: string; html: string }>;
      const fileExists = db.prepare("SELECT 1 FROM files WHERE source_id = ?");
      const linked = db.prepare(
        "SELECT 1 FROM file_links WHERE file_source_id = ? AND entity_type = ? AND entity_source_id = ? AND relation = 'inline-image'",
      );
      const link = db.prepare(
        "INSERT INTO file_links (file_source_id, entity_type, entity_source_id, relation) VALUES (?, ?, ?, 'inline-image')",
      );
      for (const row of rows)
        for (const id of richTextFileIds(row.html)) {
          if (fileExists.all(id).length === 0) continue;
          if (linked.all(id, row.type, row.source_id).length > 0) continue;
          link.run(id, row.type, row.source_id);
        }
    },
  },
  {
    id: 60,
    name: "security_advisory_index",
    // Partial index for GET /api/system/update's security-advisory lookup (also in ./schema.ts),
    // so it doesn't scan all of app_events once an advisory has been claimed. Safe to re-run.
    up(db) {
      db.exec(SECURITY_ADVISORY_INDEX_SQL);
    },
  },
  {
    id: 61,
    name: "tax_payment_due_date",
    // A tax payment's filing due date (#970), shown in the Tax Payments report. Optional; for
    // information only, like the period it covers.
    up(db) {
      const cols = db.prepare("PRAGMA table_info(tax_payments)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "due_date"))
        db.exec("ALTER TABLE tax_payments ADD COLUMN due_date TEXT");
    },
  },
  {
    id: 62,
    name: "tax_setup_parity",
    // Vendor default sales taxes (bill_vendors.default_tax1 / default_tax2, pre-filled on new
    // bills) and soft-archiving deleted taxes (taxes.visibility_state: 0 active, 1 deleted) so
    // Sales Tax Summary and account mapping keep a deleted tax's registration number and rate (#998).
    up(db) {
      const addColumn = (table: string, column: string, definition: string) => {
        const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
        if (!cols.some((c) => c.name === column))
          db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
      };
      addColumn("bill_vendors", "default_tax1", "TEXT");
      addColumn("bill_vendors", "default_tax2", "TEXT");
      addColumn("taxes", "visibility_state", "INTEGER DEFAULT 0");
      db.exec("UPDATE taxes SET visibility_state = 0 WHERE visibility_state IS NULL");
    },
  },
  {
    id: 63,
    name: "expense_is_personal",
    // Personal expenses tracked on a mixed card or bank account (#1008): null/0 = business
    // expense, 1 = personal (excluded from Profit & Loss and Dashboard Spending; optional filter
    // on Expense Report). Also in ./schema.ts. Safe to re-run.
    up(db) {
      const cols = db.prepare(`PRAGMA table_info("expenses")`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "is_personal"))
        db.exec(`ALTER TABLE expenses ADD COLUMN is_personal INTEGER`);
    },
  },
  {
    id: 64,
    name: "system_income_client",
    // Tips and Card Rounding income from online payments name the invoice's client and number, but
    // were stored with no client, so Client Access let every member read them. Fill in the client
    // of the invoice each came from (raw_json tip / card_rounding .invoice_source_id). Safe to re-run.
    up(db) {
      const invoiceOf = `COALESCE(
        json_extract(other_incomes.raw_json, '$.tip.invoice_source_id'),
        json_extract(other_incomes.raw_json, '$.card_rounding.invoice_source_id'))`;
      const clientOf = `(SELECT i.client_source_id FROM invoices i
        WHERE i.source_id = CAST(${invoiceOf} AS TEXT) LIMIT 1)`;
      db.exec(`
        UPDATE other_incomes
        SET client_source_id = ${clientOf},
            raw_json = json_set(raw_json, '$.clientid', ${clientOf})
        WHERE (client_source_id IS NULL OR client_source_id = '')
          AND json_valid(raw_json)
          AND ${invoiceOf} IS NOT NULL
          AND ${clientOf} IS NOT NULL
      `);
      // Tips booked before v0.7.3 kept no invoice id, only its number in the note ("Tip with
      // invoice 0042 (Stripe ch_…)"; Card Rounding: "Card rounding on invoice 0042: …"). Matched
      // on that number only when exactly one invoice has it.
      const rows = db
        .prepare(
          `SELECT id, category_name, note FROM other_incomes
           WHERE (client_source_id IS NULL OR client_source_id = '')
             AND category_name IN ('Tips', 'Card Rounding') AND note IS NOT NULL`,
        )
        .all() as Array<{ id: number; category_name: string; note: string }>;
      const find = db.prepare(
        `SELECT client_source_id FROM invoices
         WHERE invoice_number = ? OR ((invoice_number IS NULL OR invoice_number = '') AND source_id = ?)
         LIMIT 2`,
      );
      const set = db.prepare(
        `UPDATE other_incomes SET client_source_id = ?,
           raw_json = CASE WHEN json_valid(raw_json) THEN json_set(raw_json, '$.clientid', ?) ELSE raw_json END
         WHERE id = ?`,
      );
      for (const row of rows) {
        const match =
          row.category_name === "Tips"
            ? /^Tip with invoice (.+?) \(/.exec(row.note)
            : /^Card rounding on invoice (.+?): /.exec(row.note);
        const number = match?.[1]?.trim();
        if (!number) continue;
        const invoices = find.all(number, number) as Array<{ client_source_id: string | null }>;
        const client = invoices.length === 1 ? invoices[0]!.client_source_id : null;
        if (client) set.run(client, client, row.id);
      }
    },
  },
];

/** Migration 60's partial index (also in ./schema.ts). */
export const SECURITY_ADVISORY_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS app_events_security_advisory_idx ON app_events (id)
    WHERE ${SECURITY_ADVISORY_WHERE_SQL};
`;

/** Migration 57's indexes (also in ./schema.ts). */
export const CLIENT_SOURCE_ID_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS sent_emails_client_idx ON sent_emails (client_source_id);
  CREATE INDEX IF NOT EXISTS online_payment_orders_client_idx ON online_payment_orders (client_source_id);
  CREATE INDEX IF NOT EXISTS other_incomes_client_idx ON other_incomes (client_source_id);
  CREATE INDEX IF NOT EXISTS projects_client_idx ON projects (client_source_id);
  CREATE INDEX IF NOT EXISTS journal_entry_details_client_idx ON journal_entry_details (client_source_id);
  CREATE INDEX IF NOT EXISTS recurring_profiles_client_idx ON recurring_profiles (client_source_id);
  CREATE INDEX IF NOT EXISTS retainers_client_idx ON retainers (client_source_id);
  CREATE INDEX IF NOT EXISTS notification_emails_client_idx ON notification_emails (client_source_id);
  CREATE INDEX IF NOT EXISTS document_comments_client_idx ON document_comments (client_source_id);
  CREATE INDEX IF NOT EXISTS mileage_trips_client_idx ON mileage_trips (client_source_id);
`;

/** Migration 51's indexes (also in ./schema.ts). */
export const NOTIFICATION_ALERT_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS sent_emails_sent_at_idx ON sent_emails (sent_at);
  CREATE INDEX IF NOT EXISTS invoices_due_date_idx ON invoices (due_date);
`;

/** Migration 48's index (also in ./schema.ts). */
export const INVOICE_REMINDERS_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS invoices_reminders_idx ON invoices (due_date)
    WHERE ${INVOICE_REMINDERS_WHERE_SQL};
`;

/** Migration 46's indexes (also in ./schema.ts). */
export const DOCUMENT_NUMBER_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS invoices_number_idx ON invoices (invoice_number);
  CREATE INDEX IF NOT EXISTS estimates_number_idx ON estimates (estimate_number);
`;

/**
 * Migration 45: the labels FreshBooks shows for its other-income category keys.
 * https://www.freshbooks.com/api/other-income. Kept here so it stays what the migration ran.
 */
export const FRESHBOOKS_OTHER_INCOME_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  advertising: "Advertising & Affiliate Income",
  in_person_sales: "In-Person Sales",
  online_sales: "Online Sales",
  rentals: "Rental Income",
  other: "Other",
};

/** Migration 43's indexes (also in ./schema.ts). Each is `IF NOT EXISTS`, so safe to re-run. */
export const LARGE_BOOKS_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS invoices_client_idx ON invoices (client_source_id);
  CREATE INDEX IF NOT EXISTS invoices_create_date_idx ON invoices (create_date);
  CREATE INDEX IF NOT EXISTS payments_invoice_idx ON payments (invoice_source_id);
  CREATE INDEX IF NOT EXISTS payments_client_idx ON payments (client_source_id);
  CREATE INDEX IF NOT EXISTS payments_date_idx ON payments (date);
  CREATE INDEX IF NOT EXISTS estimates_client_idx ON estimates (client_source_id);
  CREATE INDEX IF NOT EXISTS expenses_date_idx ON expenses (date);
  CREATE INDEX IF NOT EXISTS expenses_client_idx ON expenses (client_source_id);
  CREATE INDEX IF NOT EXISTS expenses_category_idx ON expenses (category_source_id);
  CREATE INDEX IF NOT EXISTS expenses_project_idx ON expenses (project_source_id);
  CREATE INDEX IF NOT EXISTS expenses_invoice_idx ON expenses (invoice_source_id);
  CREATE INDEX IF NOT EXISTS expenses_transaction_idx ON expenses (transaction_source_id);
  CREATE INDEX IF NOT EXISTS expense_attachments_expense_idx ON expense_attachments (expense_source_id);
  CREATE INDEX IF NOT EXISTS time_entries_project_idx ON time_entries (project_source_id);
  CREATE INDEX IF NOT EXISTS time_entries_client_idx ON time_entries (client_source_id);
  CREATE INDEX IF NOT EXISTS time_entries_invoice_idx ON time_entries (invoice_source_id);
  CREATE INDEX IF NOT EXISTS time_entries_started_idx ON time_entries (started_at);
  CREATE INDEX IF NOT EXISTS bills_vendor_idx ON bills (vendor_source_id);
  CREATE INDEX IF NOT EXISTS bill_lines_bill_idx ON bill_lines (bill_source_id);
  CREATE INDEX IF NOT EXISTS bill_payments_bill_idx ON bill_payments (bill_source_id);
  CREATE INDEX IF NOT EXISTS credit_notes_client_idx ON credit_notes (client_source_id);
  CREATE INDEX IF NOT EXISTS recurring_runs_invoice_idx ON recurring_runs (invoice_source_id);
  CREATE INDEX IF NOT EXISTS bank_transactions_connection_idx ON bank_transactions (bank_connection_source_id, date);
  CREATE INDEX IF NOT EXISTS bank_transactions_expense_idx ON bank_transactions (matched_expense_source_id);
  CREATE INDEX IF NOT EXISTS sent_emails_entity_idx ON sent_emails (entity_type, entity_source_id);
  CREATE INDEX IF NOT EXISTS app_events_received_idx ON app_events (received_at);
`;

const CATEGORIZER_ID = "expense-categorizer";
const LEGACY_CATEGORIZER_ID = /^[a-z0-9]+-expense-categorizer$/;

const isLegacyCategorizerId = (value: unknown) =>
  typeof value === "string" && LEGACY_CATEGORIZER_ID.test(value);

/** Replaces a legacy categorizer id in any string value, and drops duplicates it creates in string lists. */
export function renameCategorizerId(value: unknown): unknown {
  if (isLegacyCategorizerId(value)) return CATEGORIZER_ID;
  if (Array.isArray(value)) {
    const mapped = value.map(renameCategorizerId);
    const hadLegacy = value.some(isLegacyCategorizerId);
    return hadLegacy
      ? mapped.filter((item, index) => typeof item !== "string" || mapped.indexOf(item) === index)
      : mapped;
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, renameCategorizerId(item)]),
    );
  }
  return value;
}

const MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);`;

/**
 * Bring a database up to the latest schema version. Idempotent and safe to call
 * on every startup. Returns the names of migrations applied by this call.
 */
export function migrateDatabase(
  db: MigratableDatabase,
  /**
   * `transaction: false` when the caller already holds a transaction (a file restore runs the
   * migrations inside its commit, so the restored data is never served un-migrated): each migration
   * then runs in the caller's transaction instead of its own.
   */
  { transaction = true }: { transaction?: boolean } = {},
): string[] {
  db.exec(MIGRATIONS_TABLE_SQL);
  const done = new Set(
    (db.prepare("SELECT id FROM schema_migrations").all() as Array<{ id: number }>).map((row) =>
      Number(row.id),
    ),
  );
  const applied: string[] = [];
  for (const migration of MIGRATIONS) {
    if (done.has(migration.id)) continue;
    const apply = () => {
      migration.up(db);
      db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)").run(
        migration.id,
        migration.name,
        new Date().toISOString(),
      );
    };
    if (transaction) db.transaction(apply)();
    else apply();
    applied.push(`${migration.id}_${migration.name}`);
  }
  return applied;
}

/**
 * The schema version this database is at (the highest applied migration; 0 for a new database)
 * and the migrations `migrateDatabase` would apply. Read-only: creates nothing.
 */
export function schemaStatus(db: MigratableDatabase): {
  current: number;
  latest: number;
  pending: number[];
} {
  const exists = db
    .prepare(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    )
    .all().length;
  const done = new Set(
    exists
      ? (db.prepare("SELECT id FROM schema_migrations").all() as Array<{ id: number }>).map((row) =>
          Number(row.id),
        )
      : [],
  );
  return {
    current: Math.max(0, ...done),
    latest: latestSchemaVersion(),
    pending: MIGRATIONS.filter((m) => !done.has(m.id)).map((m) => m.id),
  };
}

export function latestSchemaVersion(): number {
  return MIGRATIONS.reduce((max, migration) => Math.max(max, migration.id), 0);
}

// ---------------------------------------------------------------------------
// Baseline column reconciliation
// ---------------------------------------------------------------------------

type ColumnDefinition = { table: string; column: string; definition: string };

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parse `CREATE TABLE` statements of our own DDL into column definitions. */
export function parseCreateTableColumns(ddl: string): ColumnDefinition[] {
  const out: ColumnDefinition[] = [];
  const createRe = /CREATE TABLE IF NOT EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = createRe.exec(ddl))) {
    const table = match[1]!;
    let depth = 1;
    let i = createRe.lastIndex;
    const start = i;
    for (; i < ddl.length && depth > 0; i += 1) {
      if (ddl[i] === "(") depth += 1;
      else if (ddl[i] === ")") depth -= 1;
    }
    const body = ddl.slice(start, i - 1);
    const items: string[] = [];
    let current = "";
    let level = 0;
    for (const ch of body) {
      if (ch === "(") level += 1;
      if (ch === ")") level -= 1;
      if (ch === "," && level === 0) {
        items.push(current);
        current = "";
      } else {
        current += ch;
      }
    }
    items.push(current);
    for (const item of items) {
      const trimmed = item.trim();
      if (!trimmed || /^(PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|CONSTRAINT)\b/i.test(trimmed))
        continue;
      const [column, ...rest] = trimmed.split(/\s+/);
      if (!column || !IDENTIFIER.test(column)) continue;
      out.push({ table, column, definition: rest.join(" ") });
    }
  }
  return out;
}

/** Turn a CREATE TABLE column definition into one that ALTER TABLE ADD COLUMN accepts. */
function addableDefinition(definition: string): string | null {
  if (/\bPRIMARY\s+KEY\b|\bUNIQUE\b/i.test(definition)) return null;
  let def = definition;
  if (/\bNOT\s+NULL\b/i.test(def) && !/\bDEFAULT\b/i.test(def)) {
    def = def.replace(/\s*\bNOT\s+NULL\b/i, "");
  }
  return def;
}

function addMissingColumns(db: MigratableDatabase, ddl: string) {
  const byTable = new Map<string, ColumnDefinition[]>();
  for (const col of parseCreateTableColumns(ddl)) {
    const list = byTable.get(col.table) ?? [];
    list.push(col);
    byTable.set(col.table, list);
  }
  for (const [table, columns] of byTable) {
    const existing = new Set(
      (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    for (const { column, definition } of columns) {
      if (existing.has(column)) continue;
      const addable = addableDefinition(definition);
      if (addable === null) {
        throw new Error(
          `Cannot add column ${table}.${column} (${definition}) to an existing table.`,
        );
      }
      db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${addable}`);
    }
  }
}

/** Keys treated as secrets in stored payloads (same rule as settings-store isSecretKey, plus password fields). */
const SECRET_PAYLOAD_KEY =
  /(pass|password|passwd|secret|secretkey|apikey|api_key|token|accesstoken|accessurl|access_url|privatekey|webhooksecret)$/i;

/** Returns a copy of `value` without password or secret-looking keys, at any depth. */
export function scrubSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubSecrets);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (!/Set$/.test(key) && SECRET_PAYLOAD_KEY.test(key)) continue;
    out[key] = scrubSecrets(child);
  }
  return out;
}
