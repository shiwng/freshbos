/**
 * FreshbosDatabaseDO: the single SQLite-backed Durable Object that holds the Freshbos database.
 *
 * - `call(op, input, meta)` is the Workers RPC entry point used by every Start server route
 *   (through `callDb()` in src/server/rpc.ts). Session checks, RBAC and the operation all run here,
 *   in one round trip, against the synchronous SQLite API.
 * - The object has no `fetch` handler: HTTP is only ever served by the Start routes in the Worker.
 * - `alarm()` runs background work: the in-app FreshBooks import advances one bounded step per alarm
 *   (src/server/freshbooks/import-job.ts), and AI categorization works through new uncategorized
 *   expenses in small batches (src/server/ai/categorize.ts). The alarm re-arms for whichever needs
 *   to run next. Recurring invoices and recurring expenses (src/server/recurring) run here too, and
 *   late-payment reminders and late fees (src/server/reminders), and outbound webhook deliveries
 *   (src/server/webhooks).
 * - Start-up saves a restore point (a point-in-time recovery bookmark) before it runs pending
 *   migrations (src/server/backups/restore-points.ts). If start-up throws, the object serves only
 *   recovery mode (src/server/backups/recovery.ts): every op answers 503 and /recovery can restore
 *   the database to before the update.
 */
import { booksChanged, enableBooksCache } from "../repositories/request-cache";
import { baselineAllInventory } from "../repositories/inventory";
import { refreshAfterFreshBooksDeletions } from "../freshbooks/deleted-records";
import { connect } from "cloudflare:sockets";
import { DurableObject, exports } from "cloudflare:workers";
import { createWorkerSqliteDatabase, ensureWorkerSchema } from "../../db/d1-adapter";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { schemaStatus } from "../../db/migrations";
import { APP_NAME } from "../../shared/app-info";
import { APP_COMMIT, APP_VERSION } from "../../shared/version";
import { aiCategorizationPendingAt, runAiCategorizationStep } from "../ai/categorize";
import { configureAiBinding } from "../ai/decider";
import type { WorkersAiBinding } from "../ai/decider";
import {
  deliverNotificationEmails,
  notificationsPendingAt,
} from "../notifications/notification-emails";
import { deliverPushNotifications, pushesPendingAt, stopPush } from "../notifications/push";
import { documentAlertsPendingAt, runDocumentAlertsStep } from "../notifications/document-alerts";
import { recurringPendingAt, runRecurringStep } from "../recurring/recurring";
import { dohResolver } from "../webhooks/destination";
import { deliverWebhooks, webhooksPendingAt } from "../webhooks/webhooks";
import { offsiteBackupPendingAt, runOffsiteBackupStep } from "../offsite/run";
import { offsiteRestorePendingAt, runOffsiteRestoreStep } from "../offsite/restore";
import { runSecurityAlertsStep, securityAlertsPendingAt } from "../notifications/security-alerts";
import { retainersPendingAt, runRetainersStep } from "../recurring/retainers";
import { recordLockedSkips } from "../recurring/locked-skips";
import type { LockedSkip } from "../recurring/locked-skips";
import { remindersPendingAt, runRemindersStep } from "../reminders/reminders";
import { autoBillRetriesPendingAt, runAutoBillRetriesStep } from "../payments/autobill-retries";
import {
  checkoutReconcilePendingAt,
  runCheckoutReconcileStep,
} from "../payments/checkout-reconcile";
import { cardSetupPendingAt, runCardSetupReconcileStep } from "../payments/card-setup";
import { runStripeFeeStep, stripeFeesPendingAt } from "../payments/stripe-fees";
import { bankRefreshPendingAt, runBankRefreshStep } from "../banking/bank-refresh";
import { agreementsPendingAt, runAgreementsStep } from "../agreements/agreements";
import {
  orphanInlineImagesPendingAt,
  purgeOrphanInlineImages,
} from "../repositories/inline-image-purge";
import {
  recurringExpensesPendingAt,
  runRecurringExpensesStep,
} from "../recurring/recurring-expenses";
import { businessRuntimeEnv, createServices, prepareDatabase } from "../app-context";
import type { AppServices } from "../app-context";
import { freshbooksHosts } from "../freshbooks/client";
import { pendingAlarmAt, runImportStep } from "../freshbooks/import-job";
import { directoryStub } from "../directory/directory-do";
import { forwardAuthRequest, PRIMARY_DO_NAME } from "../directory/identity";
import type { DirectoryClient } from "../directory/service";
import {
  enterRecovery,
  handleRecovery,
  holdApplies,
  holdBusinessForDoName,
  r2HoldStore,
  recoveryMessage,
  recoveryOpResult,
} from "../backups/recovery";
import type {
  HoldStore,
  RecoveryInput,
  RecoveryResponse,
  RecoveryState,
} from "../backups/recovery";
import {
  applyRestoreCarry,
  configurePitr,
  createUpdateRestorePoint,
  ensureRestorePointsTable,
  markUpdateCompleted,
} from "../backups/restore-points";
import type { PitrStorage, RestoreCarry } from "../backups/restore-points";
import type { SerializedRequest, SerializedResponse } from "../auth/handler";
import { executeOp } from "../ops/execute";
import { getPayPalConfig, getStripeCheckoutConfig, getStripeConfig } from "../ops/public-shared";
import { runFeeExpensesStep } from "../payments/fee-expenses";
import { runStripeCurrenciesStep, stripeCurrenciesPendingAt } from "../payments/stripe-currencies";
import { paypalReconcilePendingAt, runPayPalReconcileStep } from "../ops/paypal";
import {
  runSavedChargeReconcileStep,
  savedChargesPendingAt,
} from "../payments/saved-charge-reconcile";
import { prepareSetupCode } from "../ops/setup";
import { ingestReceiptEmail } from "../receipts/inbox";
import type { InboundReceiptEmail, IngestResult } from "../receipts/types";
import type { OpResult, RequestMeta } from "../ops/types";
import { configureSecretKey, isEncryptionEnabled } from "../security/secret-box";
import {
  configureEmailBinding,
  configureEmailRuntime,
  configureSmtpConnector,
} from "../services/email-service";
import type { EmailBinding, SmtpConnector } from "../services/email-service";
import { createFileStorage } from "../storage/sqlite-file-storage";
import { scrubUrl } from "../../shared/error-scrub";
import { tagErrors } from "../observability/sentry";
import { configurePdfFontAssets } from "../services/pdf-font";
import { configurePdfShaper } from "../services/pdf-shaper";
import { loadRuntimeConfig } from "./env";
import type { RuntimeConfig, WorkerEnv } from "./env";
import { DEMO_MAX_DATABASE_BYTES } from "../demo/uploads";
import { demoOff } from "../demo/policy";
import { seedDemo } from "../demo/seed";
import type { DemoSeedInput } from "../demo/seed";
import { deleteDemoFiles, demoBusinessId, demoEndedResult } from "../demo/lifecycle";
import { streamListResult } from "../streamed-result";
import type { StreamedOpResult } from "../streamed-result";

/** Key in the object's own storage (not its SQL tables, so a backup never carries it). */
const STORED_DO_NAME_KEY = "freshbos:doName";
/** Demo mode: when this business deletes itself (epoch ms), beside its name. */
const DEMO_EXPIRES_KEY = "freshbos:demoExpiresAt";
/** Demo mode: how soon a wipe that failed is tried again. */
const DEMO_WIPE_RETRY_MS = 60_000;

export class FreshbosDatabaseDO extends DurableObject<WorkerEnv> {
  private db!: DatabaseClient;
  private sqlite: SqliteDatabase | null = null;
  private readonly config: RuntimeConfig;
  private services!: AppServices;
  /** Set when start-up failed (or a restore holds this version back): recovery mode only. */
  private recovery: RecoveryState | null = null;
  private readonly hold: HoldStore | null;
  /** Demo mode (docs/demo.md), a visitor's business: when it ends. "ended": nothing is served any more. */
  private demoEnds: number | "ended" | null = null;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.config = loadRuntimeConfig(env);

    // Install-wide runtime settings, the same for every object of this Worker (several can share an
    // isolate and its module globals). Anything of this object's own goes with its database
    // (src/server/runtime/per-database.ts), set up in start().
    configureSecretKey(this.config.settingsEncryptionKey);
    configureEmailRuntime({ runtime: "worker", env: this.config.vars });
    // The public demo sends nothing and asks no AI, even if its Worker were given the bindings.
    const demo = Boolean(this.config.runtimeEnv.demo);
    configureSmtpConnector(demo ? null : (connect as unknown as SmtpConnector));
    configureEmailBinding(
      demo ? null : ((env as { EMAIL?: unknown }).EMAIL as EmailBinding | undefined),
    );
    configureAiBinding(
      demo ? undefined : ((env as { AI?: unknown }).AI as WorkersAiBinding | undefined),
    );
    // The PDF writer's fallback fonts are static assets (public/pdf-fonts). The shaper for Arabic,
    // Hebrew, Devanagari and Thai has to be in the bundle: Workers can't compile WASM at runtime.
    configurePdfFontAssets((env as { ASSETS?: Fetcher }).ASSETS);
    configurePdfShaper(async () => (await import("harfbuzzjs/dist/harfbuzz.wasm")).default);
    // Each business has its own hold, so restoring one never holds back another (#290).
    this.hold = r2HoldStore((env as { FILES?: R2Bucket }).FILES, () =>
      holdBusinessForDoName(this.doName, PRIMARY_DO_NAME),
    );

    // No request is delivered until start-up has finished (it awaits the restore point bookmark).
    void ctx.blockConcurrencyWhile(() => this.start());
  }

  /** Opens the database, saves a restore point and migrates, then starts the services. Never throws. */
  private async start(): Promise<void> {
    try {
      // Which business this object is, as the Worker first named it (see checkRoute).
      this.storedDoName =
        ((await this.ctx.storage.get(STORED_DO_NAME_KEY)) as string | undefined) ?? null;
      if (this.config.runtimeEnv.demo && !(await this.openDemo())) return;
      const database = createWorkerSqliteDatabase(this.ctx.storage);
      this.db = database.db;
      this.sqlite = database.sqlite;
      // Local development (workerd) hands out bookmarks but can't restore them: no restore points there.
      configurePitr(
        this.sqlite,
        this.config.runtimeEnv.production && this.demoEnds === null
          ? (this.ctx.storage as unknown as Partial<PitrStorage>)
          : null,
      );
      // Report summaries kept between requests (src/server/repositories/request-cache.ts); a fresh
      // start (a deploy, a restore) begins with none.
      enableBooksCache(this.db);
      ensureRestorePointsTable(this.sqlite);
      if (schemaStatus(this.sqlite).pending.length) {
        // A restore from /recovery holds this version back from migrating the restored data again.
        const hold = await this.hold?.get().catch(() => null);
        if (holdApplies(hold ?? null, { appVersion: APP_VERSION, commit: APP_COMMIT })) {
          this.recovery = enterRecovery(this.sqlite, null, {
            appVersion: APP_VERSION,
            setupToken: this.config.runtimeEnv.setupToken,
            held: true,
          });
          return;
        }
        await createUpdateRestorePoint(this.sqlite, APP_VERSION);
      }
      ensureWorkerSchema(this.sqlite);
      // Every migration ran: the update is done. Recovery never offers its restore point for a
      // later start-up failure, which isn't the update's.
      markUpdateCompleted(this.sqlite);
      this.startServices();
      // Register with the directory and, the first time, copy sign-in data there, before any
      // request is let in. If the directory can't be reached, the first request tries again.
      try {
        await this.services.identity.registration();
      } catch (err) {
        console.error(`[${APP_NAME}] Couldn't reach the directory at start-up`, err);
      }
      await prepareSetupCode(this.services).catch((err) =>
        console.warn(`[${APP_NAME}] Setup code check failed`, err),
      );
    } catch (err) {
      this.recovery = enterRecovery(this.sqlite, err, {
        appVersion: APP_VERSION,
        setupToken: this.config.runtimeEnv.setupToken,
      });
    }
  }

  /**
   * Recovery mode's state, or null. At Cloudflare's free daily limit nothing is broken, so a request
   * a minute or more after the last try, or the first one after the reset at 00:00 UTC, starts the
   * object again (#1178).
   */
  private async inRecovery(): Promise<RecoveryState | null> {
    const last = this.recovery?.dailyLimit ? this.recovery.at : null;
    const now = new Date();
    if (
      last &&
      (now.getTime() - Date.parse(last) >= 60_000 ||
        now.toISOString().slice(0, 10) !== last.slice(0, 10))
    )
      await this.ctx.blockConcurrencyWhile(() => {
        this.recovery = null;
        return this.start();
      });
    return this.recovery;
  }

  private startServices(): void {
    const sqlite = this.sqlite!;
    prepareDatabase({ db: this.db, sqlite, env: this.config.runtimeEnv });
    if (!isEncryptionEnabled() && this.config.runtimeEnv.production) {
      console.warn(
        `[${APP_NAME}] SETTINGS_ENCRYPTION_KEY is not set: secrets saved in Settings (SMTP password, API keys) are stored unencrypted.`,
      );
    }
    if (this.config.runtimeEnv.production && !this.config.runtimeEnv.appUrl) {
      console.warn(
        `[${APP_NAME}] APP_URL is not set. Password-reset and invite emails, share links and Stripe redirects need it.`,
      );
    }

    this.services = createServices({
      db: this.db,
      sqlite,
      // A business other than #1 keeps its R2 objects under b/<its id>/ (src/server/file-storage.ts).
      storage: createFileStorage((this.env as { FILES?: R2Bucket }).FILES, sqlite, async () =>
        this.doName === PRIMARY_DO_NAME
          ? null
          : (await this.services.identity.registration()).businessId,
      ),
      env: businessRuntimeEnv(this.config.runtimeEnv, this.doName === PRIMARY_DO_NAME),
      scheduleAlarm: (atMs) => this.scheduleAlarm(atMs),
      defer: (task) => this.ctx.waitUntil(task),
      directory: this.directory(),
      businessDoName: this.doName,
      stopPushIn: async (doName, userSourceId, endpoint) => {
        const businesses = exports.FreshbosDatabaseDO;
        await businesses.get(businesses.idFromName(doName)).stopPush(userSourceId, endpoint);
      },
    });

    // The demo's own alarm (openDemo) does its background work.
    if (this.config.runtimeEnv.demo) return;
    // Resume background work after a restart or deploy: re-arm the alarm if a job is still active.
    let pending = earliest(
      earliest(pendingAlarmAt(sqlite), this.aiPendingAt()),
      earliest(this.recurringAt(), earliest(this.notificationsAt(), this.remindersAt())),
    );
    pending = earliest(earliest(pending, this.webhooksAt()), this.bankRefreshAt());
    pending = earliest(earliest(pending, this.autoBillRetriesAt()), this.checkoutsAt());
    pending = earliest(earliest(pending, this.agreementsAt()), this.stripeFeesAt());
    pending = earliest(pending, this.stripeCurrenciesAt());
    pending = earliest(pending, documentAlertsPendingAt({ db: this.db, sqlite }));
    pending = earliest(pending, this.offsiteRestoreAt());
    pending = earliest(pending, this.offsiteBackupAt());
    pending = earliest(
      pending,
      securityAlertsPendingAt({ db: this.db, sqlite }, this.config.runtimeEnv.vars),
    );
    if (pending !== null) this.ctx.waitUntil(this.scheduleAlarm(pending));
  }

  /** The object name the Worker first routed to this object, kept in its own storage. */
  private storedDoName: string | null = null;

  /**
   * This object's name: "primary" for business #1, `business:<id>` for another (the directory knows
   * which business it is). The name the Worker routed by is the source of truth, kept in the
   * object's storage on its first routed request (checkRoute); before that, `ctx.id.name`, which
   * Cloudflare gives objects reached with idFromName (but not alarms set before 2026-03-15); else
   * business #1, the only business older versions ran.
   */
  private get doName(): string {
    return this.storedDoName ?? this.ctx.id.name ?? PRIMARY_DO_NAME;
  }

  /**
   * The Worker says which object it meant (`meta.doName`). The first time, that name is kept in the
   * object's storage; after that a request meant for another object is refused. If this object
   * started as another name than the Worker's (no name was known yet), it restarts with the right one.
   */
  private async checkRoute(doName: string | null | undefined): Promise<OpResult | null> {
    // Before anything is written: an ended demo's storage stays empty.
    if (this.demoOver()) return demoEndedResult();
    if (!doName) return null;
    if (this.storedDoName === doName) return null;
    const refuse: OpResult = {
      ok: false,
      status: 503,
      error: "This request reached the wrong business. Try again.",
      headers: [],
    };
    if (this.storedDoName) {
      console.error(`[${APP_NAME}] A request for ${doName} reached ${this.storedDoName}: refused.`);
      return refuse;
    }
    if (this.ctx.id.name && this.ctx.id.name !== doName) {
      console.error(`[${APP_NAME}] A request for ${doName} reached ${this.ctx.id.name}: refused.`);
      return refuse;
    }
    const startedAs = this.doName;
    await this.ctx.storage.put(STORED_DO_NAME_KEY, doName);
    this.storedDoName = doName;
    if (startedAs !== doName) {
      // Started with a guessed name: start again as the business the Worker named.
      this.ctx.abort("Restarting as the business the Worker named");
      return refuse;
    }
    return null;
  }

  /** The directory Durable Object (sign-in identity). Overridable for tests. */
  protected directory(): DirectoryClient {
    return directoryStub();
  }

  // -------------------------------------------------------------------------
  // The public demo (docs/demo.md)
  // -------------------------------------------------------------------------

  /**
   * Demo mode's start-up: when this visitor's business ends, with the alarm that wipes it set before
   * anything else is stored. False when it has ended (or never was a demo), so nothing is opened:
   * an object woken after its wipe must not make itself a new, empty business.
   */
  private async openDemo(): Promise<boolean> {
    const id = demoBusinessId(this.doName);
    if (!id) return true;
    const { storage } = this.ctx;
    let expiresAt = (await storage.get(DEMO_EXPIRES_KEY)) as number | undefined;
    if (expiresAt === undefined) {
      const demo = await this.directory().demoOf(id);
      if (!demo) {
        this.demoEnds = "ended";
        return false;
      }
      expiresAt = demo.expiresAt;
      await storage.put(DEMO_EXPIRES_KEY, expiresAt);
    }
    this.demoEnds = expiresAt;
    if (expiresAt <= Date.now()) {
      // Overdue: its alarm wipes it.
      this.demoEnds = "ended";
      await storage.setAlarm(Date.now());
      return false;
    }
    if ((await storage.getAlarm()) === null) await storage.setAlarm(expiresAt);
    return true;
  }

  /** Whether this is a demo whose time is up, wiped yet or not. */
  private demoOver(): boolean {
    return this.demoEnds === "ended" || (this.demoEnds !== null && this.demoEnds <= Date.now());
  }

  /** Workers RPC from POST /api/demo/start: fills a new demo, in one call. Throws when it can't. */
  async startDemo(input: DemoSeedInput & { doName: string }): Promise<void> {
    if (!this.config.runtimeEnv.demo) throw new Error("This isn't the demo");
    if (this.recovery) throw new Error(recoveryMessage(this.recovery));
    const misrouted = await this.checkRoute(input.doName);
    if (misrouted) throw new Error(misrouted.ok ? "" : misrouted.error);
    seedDemo(this.services, input);
    booksChanged(this.db);
  }

  /** Workers RPC from POST /api/demo/end ("Start over") and a start that failed: wipes it now. */
  async endDemo(): Promise<void> {
    if (demoBusinessId(this.doName)) await this.wipeDemo();
  }

  /**
   * Deletes everything of a visitor's demo: its files, its directory entries (login, session,
   * membership), then its database. The directory only ends what it has as a demo, and the expiry
   * stays stored until the last step, so a wipe that stops half way runs again.
   */
  private async wipeDemo(): Promise<void> {
    const id = this.config.runtimeEnv.demo ? demoBusinessId(this.doName) : null;
    if (!id) return;
    const { storage } = this.ctx;
    this.demoEnds = "ended";
    try {
      // Woken for this after a wipe that finished: nothing is left to delete.
      if ((await storage.get(DEMO_EXPIRES_KEY)) === undefined) return;
      await storage.put(DEMO_EXPIRES_KEY, 0);
      await storage.setAlarm(Date.now() + DEMO_WIPE_RETRY_MS);
      await deleteDemoFiles((this.env as { FILES?: R2Bucket }).FILES, id);
      await this.directory().endDemo(id);
      await storage.deleteAlarm();
      await storage.deleteAll();
    } catch (err) {
      console.error(`[${APP_NAME}] A demo couldn't be deleted; trying again in a minute`, err);
      await storage.setAlarm(Date.now() + DEMO_WIPE_RETRY_MS);
    }
  }

  /** A demo's alarm: wipes it when its time is up; until then, only work that stays inside it. */
  private async runDemoAlarm(): Promise<void> {
    if (demoBusinessId(this.doName) === null) return;
    if (this.demoOver()) return this.wipeDemo();
    // First, so nothing below can leave the demo without its end.
    await this.ctx.storage.setAlarm(this.demoEnds as number);
    if (await this.inRecovery()) return;
    const { recordEvent } = this.services;
    const deps = { db: this.db, sqlite: this.sqlite!, recordEvent };
    const stripe = getStripeCheckoutConfig(this.services);
    const steps: Array<() => Promise<number | null>> = [
      () => runRecurringStep({ ...deps, stripe }),
      () => runRetainersStep({ ...deps, stripe }),
      () => runRecurringExpensesStep(deps),
      () => runRemindersStep({ ...deps, appUrl: this.config.runtimeEnv.appUrl }),
      () => deliverNotificationEmails(deps),
    ];
    for (const step of steps) {
      try {
        const next = await step();
        if (next !== null) await this.scheduleAlarm(Math.max(next, Date.now() + 1000));
      } catch (err) {
        console.error(`[${APP_NAME}] Demo background work failed`, err);
      }
    }
  }

  /** Sets the alarm to `atMs` unless one is already set to fire sooner. */
  private async scheduleAlarm(atMs: number): Promise<void> {
    // The demo's front door has no work of its own, and an ended demo only its wipe.
    if (this.config.runtimeEnv.demo && (this.demoEnds === null || this.demoOver())) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > atMs) await this.ctx.storage.setAlarm(atMs);
  }

  /** When background AI categorization should run, or null. Never throws. */
  private aiPendingAt(): number | null {
    try {
      return aiCategorizationPendingAt({ db: this.db, sqlite: this.sqlite! });
    } catch {
      return null;
    }
  }

  /** When recurring invoices, recurring expenses or retainer periods are next due, or null. Never throws. */
  private recurringAt(): number | null {
    let invoicesAt: number | null = null;
    let expensesAt: number | null = null;
    try {
      invoicesAt = recurringPendingAt(this.db);
    } catch {
      invoicesAt = null;
    }
    try {
      expensesAt = recurringExpensesPendingAt(this.db);
    } catch {
      expensesAt = null;
    }
    let retainersAt: number | null = null;
    try {
      retainersAt = retainersPendingAt(this.db);
    } catch {
      retainersAt = null;
    }
    return earliest(earliest(invoicesAt, expensesAt), retainersAt);
  }

  /** When a late-payment reminder or late fee is next due, or null. Never throws. */
  private remindersAt(): number | null {
    try {
      return remindersPendingAt(this.db, this.sqlite!);
    } catch {
      return null;
    }
  }

  /** When queued notification emails or push notifications are next due, or null. Never throws. */
  private notificationsAt(): number | null {
    let emailsAt: number | null = null;
    let pushesAt: number | null = null;
    try {
      emailsAt = notificationsPendingAt(this.db);
    } catch {
      emailsAt = null;
    }
    try {
      pushesAt = pushesPendingAt(this.db);
    } catch {
      pushesAt = null;
    }
    return earliest(emailsAt, pushesAt);
  }

  /** When the next retry of a failed automatic charge is due, or null. Never throws. */
  private autoBillRetriesAt(): number | null {
    try {
      return autoBillRetriesPendingAt(this.db);
    } catch {
      return null;
    }
  }

  /** When a Stripe Checkout whose payment wasn't recorded is next due a look, or null. Never throws. */
  private checkoutsAt(): number | null {
    try {
      return earliest(
        getStripeCheckoutConfig(this.services)
          ? earliest(
              earliest(checkoutReconcilePendingAt(this.db), cardSetupPendingAt(this.db)),
              savedChargesPendingAt(this.db),
            )
          : null,
        getPayPalConfig(this.services) ? paypalReconcilePendingAt(this.db) : null,
      );
    } catch {
      return null;
    }
  }

  /** When a recent Stripe payment without its processing fee is next due a look, or null. Never throws. */
  private stripeFeesAt(): number | null {
    try {
      return getStripeCheckoutConfig(this.services) ? stripeFeesPendingAt(this.db) : null;
    } catch {
      return null;
    }
  }

  /** When a live bank connection's daily refresh is next due, or null. Never throws. */
  private bankRefreshAt(): number | null {
    try {
      return bankRefreshPendingAt(this.db);
    } catch {
      return null;
    }
  }

  /** When an agreement next expires or a signer is next reminded, or null. Never throws. */
  private agreementsAt(): number | null {
    try {
      return agreementsPendingAt(this.db);
    } catch {
      return null;
    }
  }

  /** When the Stripe account's currency list is next due a refresh (#461), or null. Never throws. */
  private stripeCurrenciesAt(): number | null {
    try {
      return stripeCurrenciesPendingAt(this.db, getStripeConfig(this.services));
    } catch {
      return null;
    }
  }

  /** When the next unlinked pasted image passes its grace period, or null. Never throws. */
  private orphanImagesAt(): number | null {
    try {
      return orphanInlineImagesPendingAt(this.sqlite!);
    } catch {
      return null;
    }
  }

  /** When the next off-site file restore batch is due (#941), or null. Never throws. */
  private offsiteRestoreAt(): number | null {
    try {
      return offsiteRestorePendingAt(this.sqlite!);
    } catch {
      return null;
    }
  }

  /** When the next off-site backup (or the rest of one) is due (#911), or null. Never throws. */
  private offsiteBackupAt(): number | null {
    try {
      return offsiteBackupPendingAt(this.sqlite!);
    } catch {
      return null;
    }
  }

  /** When the next outbound webhook delivery is due, or null. Never throws. */
  private webhooksAt(): number | null {
    try {
      return webhooksPendingAt(this.sqlite!);
    } catch {
      return null;
    }
  }

  /** Durable Object alarm: one step of the in-app FreshBooks import, one AI batch, any due recurring invoices and expenses, reminders and late fees, and queued notification emails, then the next alarm. */
  async alarm(): Promise<void> {
    if (this.config.runtimeEnv.demo) return this.runDemoAlarm();
    if (await this.inRecovery()) return;
    tagErrors({ op: "alarm" });
    // Background work may change the books (recurring invoices, late fees, an import step).
    booksChanged(this.db);
    try {
      await this.runAlarmSteps();
    } finally {
      booksChanged(this.db);
    }
  }

  private async runAlarmSteps(): Promise<void> {
    const { nextRunAt: importAt } = await runImportStep({
      sqlite: this.sqlite!,
      storage: this.services.storage,
      fetch: this.services.fetch,
      hosts: freshbooksHosts(this.config.runtimeEnv),
      // Imported invoices already took their stock in FreshBooks: record it without changing counts.
      onCompleted: () => baselineAllInventory(this.db),
      onRecordsDeleted: (endpointId, records) =>
        refreshAfterFreshBooksDeletions(this.db, endpointId, records),
      db: this.db,
    });
    let aiAt: number | null = null;
    try {
      aiAt = await runAiCategorizationStep({
        db: this.db,
        sqlite: this.sqlite!,
        recordEvent: this.services.recordEvent,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] AI categorization step failed`, err);
    }
    // Catch-up dates skipped because the books are locked: one notification for all three steps.
    const lockedSkips: LockedSkip[] = [];
    let recurringAt: number | null = null;
    try {
      recurringAt = await runRecurringStep({
        db: this.db,
        sqlite: this.sqlite!,
        stripe: getStripeCheckoutConfig(this.services),
        recordEvent: this.services.recordEvent,
        lockedSkips,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] Recurring invoices step failed`, err);
    }
    try {
      recurringAt = earliest(
        recurringAt,
        await runRetainersStep({
          db: this.db,
          sqlite: this.sqlite!,
          stripe: getStripeCheckoutConfig(this.services),
          recordEvent: this.services.recordEvent,
          lockedSkips,
        }),
      );
    } catch (err) {
      console.error(`[${APP_NAME}] Retainer periods step failed`, err);
    }
    let recurringExpensesAt: number | null = null;
    try {
      recurringExpensesAt = await runRecurringExpensesStep({
        db: this.db,
        sqlite: this.sqlite!,
        recordEvent: this.services.recordEvent,
        lockedSkips,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] Recurring expenses step failed`, err);
    }
    try {
      recordLockedSkips(this.services.recordEvent, lockedSkips);
    } catch (err) {
      console.error(`[${APP_NAME}] Recording skipped locked dates failed`, err);
    }
    // After recurring invoices, so an invoice issued today is looked at too.
    let remindersAt: number | null = null;
    try {
      remindersAt = await runRemindersStep({
        db: this.db,
        sqlite: this.sqlite!,
        appUrl: this.config.runtimeEnv.appUrl,
        recordEvent: this.services.recordEvent,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] Reminders and late fees step failed`, err);
    }
    // Retries of failed automatic charges (FreshBooks: once, 24 hours later). Never throws.
    const retriesAt = await runAutoBillRetriesStep({
      db: this.db,
      sqlite: this.sqlite!,
      stripe: getStripeCheckoutConfig(this.services),
      recordEvent: this.services.recordEvent,
    });
    // Checkouts paid while their webhook was missed are recorded; expired ones are forgotten. Never throws.
    const checkoutsAt = await runCheckoutReconcileStep({
      db: this.db,
      sqlite: this.sqlite!,
      services: this.services,
      stripe: getStripeCheckoutConfig(this.services),
    });
    // Cards and bank accounts saved without a payment whose webhook was missed. Never throws.
    const cardSetupsAt = await runCardSetupReconcileStep({
      db: this.db,
      sqlite: this.sqlite!,
      recordEvent: this.services.recordEvent,
      stripe: getStripeCheckoutConfig(this.services),
    });
    // PayPal orders the client approved without coming back (a missed CHECKOUT.ORDER.APPROVED
    // webhook) are captured; finished ones are forgotten. Never throws.
    const paypalAt = await runPayPalReconcileStep({
      db: this.db,
      sqlite: this.sqlite!,
      services: this.services,
      paypal: getPayPalConfig(this.services),
    });
    // Saved-method charges whose answer was lost and whose webhook never came (#659). Never throws.
    const savedChargesAt = await runSavedChargeReconcileStep({
      db: this.db,
      sqlite: this.sqlite!,
      services: this.services,
      stripe: getStripeCheckoutConfig(this.services),
    });
    // Stripe's processing fee on recent payments recorded without one (#447). Never throws.
    const stripeFeesAt = await runStripeFeeStep({
      db: this.db,
      stripe: getStripeCheckoutConfig(this.services),
    });
    // Those fees as expenses, when the business wants them in its books. Never throws.
    const feeExpensesAt = runFeeExpensesStep(this.db, this.services.recordEvent);
    // Live bank connections: the daily refresh. A connection that broke queues the owner's email.
    const bankAt = await runBankRefreshStep({
      db: this.db,
      recordEvent: this.services.recordEvent,
      vars: this.config.runtimeEnv.vars,
    });
    // Agreements (#361): expire past their sign-by date, and remind signers. Never throws.
    const agreementsAt = await runAgreementsStep({
      db: this.db,
      sqlite: this.sqlite!,
      storage: this.services.storage,
      recordEvent: this.services.recordEvent,
      linkBase: this.config.runtimeEnv.appUrl?.replace(/\/$/, "") ?? null,
    });
    // The currencies the Stripe account can charge: read daily (#461). Never throws.
    const stripeCurrenciesAt = await runStripeCurrenciesStep(
      this.db,
      getStripeConfig(this.services),
    );
    // Images pasted into proposals whose estimate was never saved, past their grace period.
    let orphanImagesAt: number | null = null;
    try {
      orphanImagesAt = await purgeOrphanInlineImages({
        db: this.db,
        sqlite: this.sqlite!,
        storage: this.services.storage,
      });
    } catch {
      orphanImagesAt = null;
    }
    // Once a day: documents not viewed a week after they were sent, invoices now overdue (#570).
    const alertsAt = runDocumentAlertsStep({
      db: this.db,
      sqlite: this.sqlite!,
      recordEvent: this.services.recordEvent,
    });
    // Off-site restore (#941): copy backed-up files back into R2 in batches before any new backup runs.
    let offsiteRestoreAt: number | null = null;
    try {
      offsiteRestoreAt = await runOffsiteRestoreStep({
        sqlite: this.sqlite!,
        storage: this.services.storage,
        fetch: this.services.fetch,
        resolve: dohResolver(this.services.fetch ?? ((input, init) => fetch(input, init))),
        env: this.config.runtimeEnv,
        recordEvent: this.services.recordEvent,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] Off-site restore step failed`, err);
    }
    // Off-site backups (#911): a due backup, or the rest of one under way. Never throws; a failure
    // queues the owner's email, sent just below.
    let offsiteAt: number | null = null;
    try {
      offsiteAt = await runOffsiteBackupStep({
        sqlite: this.sqlite!,
        storage: this.services.storage,
        fetch: this.services.fetch,
        resolve: dohResolver(this.services.fetch ?? ((input, init) => fetch(input, init))),
        env: this.config.runtimeEnv,
        recordEvent: this.services.recordEvent,
        mirrorForBackup: () => this.services.identity.mirrorForBackup(),
        source: this.config.runtimeEnv.appUrl ?? "Freshbos",
        appVersion: APP_VERSION,
      });
    } catch (err) {
      console.error(`[${APP_NAME}] Off-site backup step failed`, err);
    }
    // Once a day: a security fix or an announced security release newer than this version queues
    // the owners' and admins' email, sent just below. Never throws.
    const securityAt = await runSecurityAlertsStep({
      db: this.db,
      sqlite: this.sqlite!,
      fetch: this.services.fetch,
      recordEvent: this.services.recordEvent,
      vars: this.config.runtimeEnv.vars,
      sharedCache: {
        get: () => this.services.directory.getSecurityAlertsCache(),
        set: (value) => this.services.directory.setSecurityAlertsCache(value),
      },
    });
    // Last, so emails queued by the steps above (a recurring invoice sent) go out in this run.
    const emailsAt = await deliverNotificationEmails({ db: this.db, sqlite: this.sqlite! });
    const pushesAt = await deliverPushNotifications({
      db: this.db,
      sqlite: this.sqlite!,
      appUrl: this.config.runtimeEnv.appUrl,
      fetch: this.services.fetch,
    });
    const notifyAt = earliest(emailsAt, pushesAt);
    // Webhooks for every change above (and the ops since the last run).
    const webhooksAt = await deliverWebhooks({ db: this.db, sqlite: this.sqlite! });
    const next = earliest(
      earliest(
        earliest(importAt, aiAt),
        earliest(
          earliest(earliest(webhooksAt, bankAt), agreementsAt),
          earliest(orphanImagesAt, stripeCurrenciesAt),
        ),
      ),
      earliest(
        earliest(earliest(recurringAt, recurringExpensesAt), earliest(remindersAt, notifyAt)),
        earliest(
          earliest(retriesAt, savedChargesAt),
          earliest(earliest(checkoutsAt, cardSetupsAt), paypalAt),
        ),
      ),
    );
    const nextWithFees = earliest(
      earliest(earliest(next, earliest(stripeFeesAt, feeExpensesAt)), alertsAt),
      earliest(earliest(offsiteRestoreAt, offsiteAt), securityAt),
    );
    if (nextWithFees !== null) await this.scheduleAlarm(nextWithFees);
  }

  /** Workers RPC: run one registered op. Never throws; errors come back as `{ ok: false, status }`. */
  async call(op: string, input: unknown, meta: RequestMeta): Promise<OpResult> {
    if (this.demoOver()) return demoEndedResult();
    const recovery = await this.inRecovery();
    if (recovery) return recoveryOpResult(recovery);
    const misrouted = await this.checkRoute(meta.doName);
    if (misrouted) return misrouted;
    if (
      this.demoEnds !== null &&
      meta.method !== "GET" &&
      op !== "auth.logout" &&
      this.ctx.storage.sql.databaseSize > DEMO_MAX_DATABASE_BYTES
    )
      return {
        ok: false,
        status: 413,
        error: "This demo is full. Start over to get a fresh one.",
        details: { demo: "limit" },
        headers: [],
      };
    tagErrors({ op, route: `${meta.method} ${routeOf(meta.url)}` });
    const result = await executeOp(
      {
        services: this.services,
        adminToken: this.config.adminSeedToken,
        backupToken: this.config.backupToken,
        databaseSize: () => this.ctx.storage.sql.databaseSize,
      },
      op,
      input,
      meta,
    );
    // A change may have added uncategorized expenses (an import, a bank sync, a new expense) or
    // turned AI categorization on: wake the background categorizer if it has work.
    // A template (invoice or expense) created, edited or resumed may move the next recurring date.
    // An invoice sent, paid or given a new due date (or new reminder settings) moves its reminders.
    if (result.ok && meta.method !== "GET") {
      // A failed automatic charge (a Stripe webhook) schedules its retry.
      const next = earliest(
        earliest(earliest(this.aiPendingAt(), this.recurringAt()), this.autoBillRetriesAt()),
        earliest(
          earliest(earliest(this.remindersAt(), this.bankRefreshAt()), this.agreementsAt()),
          this.orphanImagesAt(),
        ),
      );
      // A Stripe payment just recorded (a webhook, Charge card): its fee is read from Stripe next.
      const withFees = earliest(next, this.stripeFeesAt());
      if (withFees !== null) await this.scheduleAlarm(withFees);
    }
    // Any call can queue a notification email (a webhook, a client opening an invoice): send it soon.
    // Any change can queue a webhook delivery too.
    const notifyAt = earliest(this.notificationsAt(), this.webhooksAt());
    if (notifyAt !== null) await this.scheduleAlarm(notifyAt);
    return result;
  }

  /**
   * Workers RPC: run one list op and send its `{ rows, ... }` answer as a JSON byte stream (`body`)
   * instead of `data`, so "Select all" and exports can pass the 32 MiB an RPC result may hold
   * (#898, src/server/streamed-result.ts). Any other answer comes back as `call` gives it.
   */
  async callStreamed(op: string, input: unknown, meta: RequestMeta): Promise<StreamedOpResult> {
    return streamListResult(await this.call(op, input, meta));
  }

  /** Better Auth (/api/auth/*, OAuth discovery): runs against this object's database. */
  async auth(request: SerializedRequest, route?: { doName: string }): Promise<SerializedResponse> {
    const misrouted = await this.checkRoute(route?.doName);
    if (misrouted)
      return {
        status: misrouted.status,
        headers: [["content-type", "application/json; charset=utf-8"]],
        body: JSON.stringify({ ok: false, error: misrouted.ok ? "" : misrouted.error }),
      };
    const recovery = await this.inRecovery();
    if (recovery)
      return {
        status: 503,
        headers: [["content-type", "application/json; charset=utf-8"]],
        body: JSON.stringify({ ok: false, recovery: true, error: recoveryMessage(recovery) }),
      };
    // The demo has no passwords, two-factor or connected apps: only "who am I" is answered.
    if (this.config.runtimeEnv.demo && new URL(request.url).pathname !== "/api/auth/get-session")
      return {
        status: 403,
        headers: [["content-type", "application/json; charset=utf-8"]],
        body: JSON.stringify({ ok: false, demo: "off", error: demoOff("This").message }),
      };
    return forwardAuthRequest(this.services, request);
  }

  /**
   * Workers RPC from the Worker's `email()` handler (src/server/receipts/email-handler.ts): a receipt
   * emailed in by a team member becomes an expense draft to review, or an upload.
   */
  async receiveReceiptEmail(email: InboundReceiptEmail): Promise<IngestResult> {
    if (this.config.runtimeEnv.demo)
      return { ok: false, reason: "The demo doesn't receive email." };
    const recovery = await this.inRecovery();
    if (recovery) return { ok: false, reason: recoveryMessage(recovery) };
    return ingestReceiptEmail(this.services, email);
  }

  /**
   * Workers RPC from another business's object: the person signed out there (`endpoint` is that
   * browser's push subscription) or their password changed (null: all of theirs).
   */
  async stopPush(userSourceId: string, endpoint: string | null): Promise<void> {
    if (this.demoOver() || (await this.inRecovery())) return;
    stopPush(this.db, userSourceId, endpoint);
  }

  /** Workers RPC for /api/recovery (src/routes/api/recovery.ts): GET with no input, POST with input. */
  async recoveryRequest(
    input: RecoveryInput | null,
    meta: Pick<RequestMeta, "clientIp">,
  ): Promise<RecoveryResponse> {
    if (this.config.runtimeEnv.demo)
      return { status: 404, body: { ok: false, error: "Not found" } };
    return handleRecovery(await this.inRecovery(), input, {
      sqlite: this.sqlite,
      clientIp: meta.clientIp,
      setupToken: this.config.runtimeEnv.setupToken,
      hold: this.hold,
      current: { appVersion: APP_VERSION, commit: APP_COMMIT },
    });
  }

  /**
   * Workers RPC: restarts the object, which applies a restore set with
   * `onNextSessionRestoreBookmark`. Only called by routes after an op allowed it. The call itself
   * rejects (the object is gone); the caller ignores that.
   */
  async restart(): Promise<void> {
    this.ctx.abort("Restarting to restore the database");
  }

  /** Workers RPC, on the restarted object: puts back the restore points list and logs the restore. */
  async afterRestore(carry: RestoreCarry): Promise<void> {
    if (!this.sqlite) return;
    applyRestoreCarry(this.sqlite, carry, this.recovery ? undefined : this.services.recordEvent);
  }
}

/** The request's path with ids and tokens replaced (for error reports): /api/invoices/:id. */
function routeOf(url: string): string {
  try {
    return scrubUrl(new URL(url).pathname);
  } catch {
    return "unknown";
  }
}

function earliest(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}
