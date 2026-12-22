/**
 * The op registry: every operation the Durable Object can run, by name. Route handlers call them
 * with `callDb(request, "<name>", input)`. Add new ops here (one module per domain).
 */
import * as admin from "./admin";
import * as offsiteBackups from "./offsite-backups";
import { agreementOps } from "./agreements";
import * as adminRestore from "./admin-restore";
import { authOps } from "./auth-registry";
import * as backups from "./backups";
import * as business from "./business";
import { cardSetupOps } from "./card-setup";
import { clientPortalOps } from "./client-portal";
import { clientPortalAgreementOps } from "./client-portal-agreements";
import { clientMergeOps } from "./client-merge";
import { clientPortalDownloadOps } from "./client-portal-download";
import { clientPortalPayOps } from "./client-portal-pay";
import { clientPortalSavedPayOps } from "./client-portal-saved-pay";
import { clientPortalTeamOps } from "./client-portal-team";
import * as demo from "./demo";
import { documentCommentOps } from "./document-comments";
import { domainOps } from "./domain";
import { freshbooksImportOps } from "./freshbooks-import";
import * as mcp from "./mcp";
import * as accessReview from "./access-review";
import * as connectedApps from "./connected-apps";
import { projectTeamRateOps } from "./project-team-rates";
import { publicOps } from "./public-registry";
import { retainerSetupOps } from "./retainer-setup";
import * as setup from "./setup";
import { feeExpensesPreview } from "./fee-expenses-preview";
import { stripeCardLinkOps } from "./stripe-card-link";
import * as system from "./system";
import { webhookOps } from "./webhooks";
import type { OpDefinition } from "./types";

export const ops = {
  "system.health": system.health,
  "system.updateCheck": system.updateCheck,
  "system.notFound": system.notFound,
  "system.errorTrackingTest": system.errorTrackingTest,
  "system.runAlarm": system.runAlarm,
  "demo.outbox": demo.outbox,
  "setup.status": setup.setupStatus,
  "setup.complete": setup.completeSetup,
  "setup.offsiteList": setup.offsiteList,
  "setup.offsiteRestore": setup.offsiteRestore,
  "business.getProfile": business.getProfile,
  "admin.status": admin.status,
  "admin.seedSql": admin.seedSql,
  "admin.seedFile": admin.seedFile,
  "admin.exportTables": admin.exportTables,
  "admin.exportTable": admin.exportTable,
  "admin.exportFile": admin.exportFile,
  "admin.restore": adminRestore.restore,
  "backups.status": backups.status,
  "backups.authorize": backups.authorize,
  "backups.downloadStart": backups.downloadStart,
  "backups.downloadPage": backups.downloadPage,
  "backups.restore": backups.restore,
  "backups.restorePoint": backups.restorePoint,
  "backups.restoreMoment": backups.restoreMoment,
  "backups.offsite.get": offsiteBackups.get,
  "backups.offsite.save": offsiteBackups.save,
  "backups.offsite.test": offsiteBackups.test,
  "backups.offsite.runNow": offsiteBackups.runNow,
  "backups.offsite.health": offsiteBackups.health,
  "backups.offsite.list": offsiteBackups.list,
  "backups.offsite.restore": offsiteBackups.restore,
  "backups.offsite.google.connect": offsiteBackups.googleConnect,
  "backups.offsite.google.callback": offsiteBackups.googleCallback,
  "backups.offsite.google.disconnect": offsiteBackups.googleDisconnect,
  "mcp.handle": mcp.handle,
  ...publicOps,
  ...clientPortalOps,
  ...clientPortalPayOps,
  ...clientPortalSavedPayOps,
  ...cardSetupOps,
  ...clientPortalTeamOps,
  ...clientPortalDownloadOps,
  ...clientPortalAgreementOps,
  ...clientMergeOps,
  ...retainerSetupOps,
  ...documentCommentOps,
  ...agreementOps,
  ...authOps,
  "auth.accessReview.get": accessReview.get,
  "auth.accessReview.resolve": accessReview.resolve,
  "oauth.apps.list": connectedApps.list,
  "oauth.apps.revoke": connectedApps.revoke,
  ...domainOps,
  ...freshbooksImportOps,
  ...webhookOps,
  ...projectTeamRateOps,
  ...stripeCardLinkOps,
  "settings.feeExpensesPreview": feeExpensesPreview,
} satisfies Record<string, OpDefinition<any, any>>;

export type Ops = typeof ops;
export type OpName = keyof Ops;
/** The op's input (as parsed by its schema; route handlers validate with the same schema). */
export type OpInput<K extends OpName> = Ops[K] extends OpDefinition<infer I, any> ? I : never;
export type OpOutput<K extends OpName> =
  Ops[K] extends OpDefinition<any, infer O> ? Awaited<O> : never;
