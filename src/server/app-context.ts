/**
 * Runtime services shared by every op: the database handles, file storage, configuration and the
 * event recorder. Built once per Durable Object (src/server/runtime/database-do.ts) and once per test
 * database (src/server/test-utils.ts).
 */
import { syncPeriodCloses } from "./repositories/period-closes";
import { reroundOpenWholeUnitInvoices } from "./repositories/whole-unit-reround";
import type { DatabaseClient, SqliteDatabase } from "../db/d1-adapter";
import { eq } from "drizzle-orm";
import { appEvents, invoices } from "../db/schema";
import { APP_NAME } from "../shared/app-info";
import type { DemoConfig } from "./demo/config";
import { captureDemoEmail } from "./demo/outbox";
import { demoFileStorage } from "./demo/uploads";
import type { FileStorage } from "./file-storage";
import { queueNotificationEmails } from "./notifications/notification-emails";
import { queueWebhookEvents } from "./webhooks/webhooks";
import { isEncryptionEnabled } from "./security/secret-box";
import type { TeamMemberRecord } from "./services/auth-service";
import { ensureAuthTables, pruneAppEvents, purgeExpiredAuthRows } from "./services/auth-store";
import { sealStoredSecrets } from "./settings-store";
import { configureDocumentAssets } from "./services/document-assets";
import { createIdentity } from "./directory/identity";
import type { Identity } from "./directory/identity";
import type { DirectoryClient } from "./directory/service";

/** Prune `app_events` and expired auth rows every this many event inserts (and once at startup). */
const PRUNE_EVERY_INSERTS = 500;

export type RuntimeEnv = {
  runtime: "node" | "worker";
  /** Public base URL of this install (APP_URL), used for links in emails and Stripe redirects. */
  appUrl: string | null;
  production: boolean;
  /** Extra origins allowed to call the API with credentials (ALLOWED_ORIGINS). */
  allowedOrigins: string[];
  stripeSecretKey: string | null;
  stripeWebhookSecret: string | null;
  /** STRIPE_PUBLISHABLE_KEY (validated pk_live_/pk_test_), preferred over Settings → Payments. */
  stripePublishableKey: string | null;
  /**
   * STRIPE_API_BASE_URL's origin (development only: a fake Stripe for end-to-end tests). Null uses
   * https://api.stripe.com, which production always does (stripe.ts stripeApiBase).
   */
  stripeApiBase?: string | null;
  /**
   * Raw env vars/secrets for runtimes without `process.env` (the Worker passes its bindings here).
   * Used for optional integrations such as email (SMTP_*, EMAIL_PROVIDER, EMAIL_API_KEY).
   */
  vars?: Record<string, unknown>;
  /** Days to keep `app_events` (APP_EVENTS_RETENTION_DAYS). 0 keeps them forever. Default 365. */
  eventRetentionDays?: number;
  /**
   * How first-run setup proves the person runs this deployment (see ops/setup.ts). The Worker always
   * sets it (runtime/env.ts): "token" when SETUP_TOKEN is set, "code" in production (a one-time code
   * printed to the Worker log), "off" in development. Unset (in-process tests) means "off".
   */
  setupProtection?: "token" | "code" | "off";
  /** SETUP_TOKEN, when set. */
  setupToken?: string | null;
  /** The public demo's settings (DEMO_MODE=1, docs/demo.md). Unset on every normal install. */
  demo?: DemoConfig | null;
};

/**
 * The runtime settings of one business. Stripe keys from the environment (STRIPE_SECRET_KEY,
 * STRIPE_WEBHOOK_SECRET, STRIPE_PUBLISHABLE_KEY) are business #1's only: another business connects
 * its own Stripe account in Settings → Payments (#290).
 */
export function businessRuntimeEnv(env: RuntimeEnv, primary: boolean): RuntimeEnv {
  if (primary) return env;
  return { ...env, stripeSecretKey: null, stripeWebhookSecret: null, stripePublishableKey: null };
}

export type AuthInfo = {
  userSourceId: string;
  member: TeamMemberRecord;
  token: string;
  /** When this browser session was created (ISO string; omitted for API tokens and OAuth apps). */
  sessionCreatedAt?: string;
  /** True when authenticated with a read-only personal access token (`fbos_...`). */
  readOnly?: boolean;
  /** ID of the personal access token, when authenticated via one. */
  apiTokenId?: string;
  /** ID of the OAuth grant (connected app), when authenticated with an OAuth access token. */
  oauthGrantId?: string;
};

export type AppDeps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  storage: FileStorage;
  env: RuntimeEnv;
  /** Outbound HTTP for integrations that run inside the Durable Object (FreshBooks import). Defaults to the global fetch; tests pass a fake. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  /**
   * Asks the Durable Object to run background work (`alarm()`) at `atMs` (epoch ms). The Durable
   * Object sets `ctx.storage.setAlarm`; tests record the request and drive the work themselves.
   */
  scheduleAlarm?: (atMs: number) => void | Promise<void>;
  /**
   * Keeps work started by an op running after its response is sent. The Durable Object passes
   * `ctx.waitUntil`; tests may collect the promises. See `runAfterResponse`.
   */
  defer?: (task: Promise<unknown>) => void;
  /**
   * The directory (src/server/directory): sign-in identity and memberships, in its own Durable
   * Object. Tests pass an in-process one (src/server/directory/test-directory.ts).
   */
  directory: DirectoryClient;
  /** This business's Durable Object name, as the directory knows it (default "primary"). */
  businessDoName?: string;
  /** stopPush (./notifications/push.ts) in another business, by its Durable Object's name. */
  stopPushIn?: (doName: string, userSourceId: string, endpoint: string | null) => Promise<void>;
};

export type AppServices = AppDeps & {
  recordEvent: (type: string, source: string, payload: Record<string, unknown>) => void;
  /** This business's sign-in calls to the directory (src/server/directory/identity.ts). */
  identity: Identity;
};

/**
 * Startup housekeeping for a database: auth tables, expired sessions/tokens, old `app_events`, and
 * sealing any plaintext secrets once SETTINGS_ENCRYPTION_KEY is configured.
 */
export function prepareDatabase(deps: Pick<AppDeps, "db" | "sqlite" | "env">): void {
  ensureAuthTables(deps.sqlite);
  purgeExpiredAuthRows(deps.sqlite);
  pruneAppEvents(deps.sqlite, { retentionDays: deps.env.eventRetentionDays });
  if (isEncryptionEnabled()) sealStoredSecrets(deps.db);
  // Books locked before period closes existed (#170): record today's settings for the locked dates.
  syncPeriodCloses(deps.db, { atStartup: true });
  // Open JPY/UGX invoices made before whole-unit rounding (#459) are re-rounded, so Checkout can
  // charge them exactly. Never blocks startup.
  try {
    reroundOpenWholeUnitInvoices(deps.db);
  } catch (err) {
    console.warn(
      `[${APP_NAME}] Whole-unit re-rounding failed:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Runs `task` after the current op has returned, without the response waiting for it (e.g. sending
 * a sign-in email, so a request for a real account takes as long as one for an unknown address).
 * Errors are logged, never thrown.
 */
export function runAfterResponse(
  services: Pick<AppDeps, "defer">,
  label: string,
  task: () => Promise<unknown>,
): void {
  const promise = Promise.resolve()
    .then(task)
    .catch((err) => {
      console.warn(`[${APP_NAME}] ${label} failed:`, err instanceof Error ? err.message : err);
    });
  services.defer?.(promise);
}

/**
 * A payment's event keeps the invoice's balance right after it, so the bell can say "Partial payment
 * received" or "paid in full" later, when the balance has moved on (#353).
 */
function withInvoiceBalance(
  db: DatabaseClient,
  type: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (type !== "invoice.paid" || payload.invoiceOutstanding !== undefined) return payload;
  const id = typeof payload.invoiceSourceId === "string" ? payload.invoiceSourceId : null;
  if (!id) return payload;
  try {
    const inv = db
      .select({ outstanding: invoices.outstanding })
      .from(invoices)
      .where(eq(invoices.sourceId, id))
      .get();
    return inv ? { ...payload, invoiceOutstanding: inv.outstanding ?? "0" } : payload;
  } catch {
    return payload;
  }
}

export function createServices(given: AppDeps): AppServices {
  let insertsSincePrune = 0;
  let deps = given;
  if (deps.env.demo) {
    // The public demo: mail goes to the in-app outbox, and uploads are capped.
    captureDemoEmail(deps.db, deps.sqlite);
    deps = { ...deps, storage: demoFileStorage(deps.storage, deps.sqlite) };
  }
  // Logo bytes for PDFs and portal links in document emails.
  configureDocumentAssets(deps.db, {
    storage: deps.storage,
    sqlite: deps.sqlite,
    appUrl: deps.env.appUrl,
    env: deps.env,
  });
  return {
    ...deps,
    identity: createIdentity({
      db: deps.db,
      sqlite: deps.sqlite,
      directory: deps.directory,
      doName: deps.businessDoName,
    }),
    recordEvent(type, source, payload) {
      deps.db
        .insert(appEvents)
        .values({
          type,
          source,
          payloadJson: withInvoiceBalance(deps.db, type, payload),
          receivedAt: new Date().toISOString(),
        })
        .run();
      // Notification emails go into an outbox with the event (same transaction); the Durable Object
      // alarm sends them. Never throws.
      queueNotificationEmails(
        { db: deps.db, sqlite: deps.sqlite, appUrl: deps.env.appUrl },
        type,
        payload,
      );
      // Outbound webhooks (Settings → Webhooks) go into their own outbox the same way. Never throws.
      queueWebhookEvents({ db: deps.db, sqlite: deps.sqlite }, type, payload);
      insertsSincePrune += 1;
      if (insertsSincePrune >= PRUNE_EVERY_INSERTS) {
        insertsSincePrune = 0;
        pruneAppEvents(deps.sqlite, { retentionDays: deps.env.eventRetentionDays });
        purgeExpiredAuthRows(deps.sqlite);
      }
    },
  };
}
