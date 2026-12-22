/**
 * Scheduled off-site backups (#911), run by the business Durable Object's alarm.
 *
 * Each backup is a folder `<prefix>backups/freshbos-<time>/` with `database.sql.enc` (the same
 * database.sql as Settings → Backups → Download and `pnpm run backup`) and `manifest.json.enc`.
 * Files stored in R2 are copied once to `<prefix>files/<key>.enc` and copied again only when their
 * size or fingerprint changes. Everything is encrypted with the owner's backup passphrase
 * (./encryption.ts) before it leaves the Worker.
 *
 * Memory stays small whatever the size of the books: the database is written as it is read, one
 * export page at a time, and uploaded in 8 MiB multipart parts; each file is streamed the same way.
 * A run copies files for at most RUN_BUDGET_MS, then carries on at the next alarm. Copies beyond
 * the number to keep are deleted, and copied files no kept backup needs any more are pruned in
 * batches within the same budget. A failure is retried with backoff and emails the owner once per
 * run of failures (`backups.offsite_failed`).
 */
import type { SqliteDatabase } from "../../db/d1-adapter";
import { backupSqlLines } from "../../scripts/lib/backup-file";
import type { BackupStats, ExportApi } from "../../scripts/lib/backup-file";
import type { RuntimeEnv } from "../app-context";
import { exportTablePage, listExportTables } from "../ops/admin";
import type { FileStorage } from "../file-storage";
import { STORED_FILES_SQL } from "../storage/stored-files";
import { isNotFoundError, OffsiteStorageError } from "./destination";
import type { OffsiteDestination } from "./destination";
import {
  BackupEncryptor,
  backupFileLabel,
  backupFolderName,
  decryptBytes,
  encryptBytes,
  newBackupKey,
} from "./encryption";
import type { BackupKey } from "./encryption";
import { createGoogleDriveClient, googleHosts, googleOAuthApp } from "./google-drive";
import { createS3Client, PART_BYTES } from "./s3-client";
import type { Fetch, S3Client } from "./s3-client";
import type { HostResolver } from "../webhooks/destination";
import {
  alreadyCopied,
  forgetCopied,
  listCopiedKeys,
  markCopied,
  patchOffsiteState,
  readOffsiteConfig,
  readOffsiteRestoreStatus,
  readOffsiteState,
  SCHEDULE_MS,
  updateGoogleRefreshToken,
} from "./store";
import type { OffsiteConfig } from "./store";

/** File copying and pruning stop after this long and carry on at the next alarm. */
export const RUN_BUDGET_MS = 5 * 60 * 1000;
/** Maximum orphaned files deleted in one alarm run (stays well under Worker subrequest limits). */
export const PRUNE_BATCH_SIZE = 100;
/** Waits before trying again after 1, 2, 3, ... failures in a row. */
const RETRY_AFTER_MS = [1, 3, 6, 12, 24].map((h) => h * 60 * 60 * 1000);

export const BACKUPS_FOLDER = "backups/";
export const FILES_FOLDER = "files/";

export type OffsiteRunDeps = {
  sqlite: SqliteDatabase;
  storage: FileStorage;
  fetch?: Fetch;
  /** Resolves the endpoint's host, so one pointed at a private address is refused (DNS over HTTPS in the Worker). */
  resolve?: HostResolver;
  /** Runtime env vars (needed for Google Drive OAuth client credentials & dev overrides). */
  env?: Pick<RuntimeEnv, "production" | "vars">;
  recordEvent: (type: string, source: string, payload: Record<string, unknown>) => void;
  /** Brings the members' sign-in data into the database before it's exported. */
  mirrorForBackup: () => Promise<void>;
  /** The app's address, written in the backup's header. */
  source: string;
  appVersion: string;
  now?: () => number;
  budgetMs?: number;
  partBytes?: number;
  pruneBatchSize?: number;
};

/** Whether everything needed to back up is set (the secrets may still be unreadable). */
export function isConfigured(config: OffsiteConfig | null): config is OffsiteConfig {
  if (!config || !config.passphraseSet) return false;
  if (config.provider === "google_drive") {
    return Boolean(config.googleRefreshTokenSet && config.googleFolderId);
  }
  return Boolean(
    config.endpoint && config.bucket && config.accessKeyId && config.secretAccessKeySet,
  );
}

/** An http://localhost endpoint: only saved in development (src/server/ops/offsite-backups.ts). */
export function isLocalEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

export function s3ClientFor(
  config: OffsiteConfig,
  fetchImpl?: Fetch,
  resolve?: HostResolver,
): S3Client {
  if (!config.secretAccessKey)
    throw new Error(
      "The saved secret access key can't be read (was SETTINGS_ENCRYPTION_KEY changed?). Enter it again in Settings → Backups.",
    );
  return createS3Client(
    {
      endpoint: config.endpoint,
      region: config.region,
      bucket: config.bucket,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    fetchImpl,
    { resolve, allowLocal: isLocalEndpoint(config.endpoint) },
  );
}

export function destinationFor(
  config: OffsiteConfig,
  options: {
    fetch?: Fetch;
    resolve?: HostResolver;
    env?: Pick<RuntimeEnv, "production" | "vars">;
    now?: () => number;
    onRefreshToken?: (token: string) => void;
  } = {},
): OffsiteDestination {
  if (config.provider === "google_drive") {
    const app = googleOAuthApp(options.env);
    if (!app) {
      throw new Error(
        "Google Drive OAuth isn't configured on this install (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET).",
      );
    }
    if (!config.googleRefreshToken) {
      throw new Error(
        "The saved Google Drive connection can't be read (was SETTINGS_ENCRYPTION_KEY changed?). Reconnect Google Drive in Settings → Backups.",
      );
    }
    if (!config.googleFolderId) {
      throw new Error("Reconnect Google Drive in Settings → Backups to choose a backup folder.");
    }
    return createGoogleDriveClient(
      {
        clientId: app.clientId,
        clientSecret: app.clientSecret,
        refreshToken: config.googleRefreshToken,
        rootFolderId: config.googleFolderId,
      },
      options.fetch,
      {
        hosts: googleHosts(options.env),
        resolve: options.resolve,
        now: options.now,
        onRefreshToken: options.onRefreshToken,
      },
    );
  }
  return s3ClientFor(config, options.fetch, options.resolve);
}
/** When the next off-site backup (or the rest of one) is due, or null when they're off. */
export function offsiteBackupPendingAt(sqlite: SqliteDatabase, now = Date.now()): number | null {
  // Never start or continue a scheduled backup while an off-site file restore is writing files back.
  if (readOffsiteRestoreStatus(sqlite)?.status === "running") return null;
  const config = readOffsiteConfig(sqlite);
  if (!config?.enabled || !isConfigured(config)) return null;
  const state = readOffsiteState(sqlite);
  if (state.runFolder) return now;
  const at = (iso: string | null) => {
    const t = Date.parse(iso ?? "");
    return Number.isFinite(t) ? t : null;
  };
  const candidates: number[] = [];
  const retry = at(state.retryAt);
  if (retry !== null) candidates.push(retry);
  const failedAt = at(state.lastFailureAt);
  const succeededAt = at(state.lastSuccessAt);
  if (state.consecutiveFailures > 0 && failedAt !== null) {
    const wait = RETRY_AFTER_MS[Math.min(state.consecutiveFailures, RETRY_AFTER_MS.length) - 1]!;
    candidates.push(failedAt + wait);
  } else {
    candidates.push(succeededAt === null ? now : succeededAt + SCHEDULE_MS[config.schedule]);
  }
  return Math.min(...candidates);
}

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unbase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export async function* streamOf(body: Uint8Array | ReadableStream): AsyncGenerator<Uint8Array> {
  if (body instanceof Uint8Array) {
    yield body;
    return;
  }
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
    }
  } finally {
    reader.releaseLock();
  }
}

/** Encrypts `chunks` into one object at `key`, holding one part and one chunk at a time. */
async function uploadEncrypted(
  client: OffsiteDestination,
  key: string,
  backupKey: BackupKey,
  chunks: AsyncIterable<Uint8Array>,
  partBytes: number,
  label: string,
): Promise<number> {
  const writer = client.putStream(key, partBytes);
  const encryptor = new BackupEncryptor(backupKey, undefined, label);
  try {
    for await (const chunk of chunks) {
      const sealed = await encryptor.write(chunk);
      if (sealed.byteLength) await writer.write(sealed);
    }
    await writer.write(await encryptor.finish());
    await writer.close();
    return writer.bytes;
  } catch (err) {
    await writer.abort();
    throw err;
  }
}

/** Stored files kept in R2 (not in the database, which is already in database.sql). */
function bucketFiles(sqlite: SqliteDatabase) {
  return sqlite
    .prepare(
      `SELECT key, MAX(size) AS size, MAX(sha256) AS sha256 FROM (${STORED_FILES_SQL})
       WHERE key NOT IN (SELECT key FROM file_blobs)
       GROUP BY key ORDER BY key`,
    )
    .all() as Array<{ key: string; size: number | null; sha256: string | null }>;
}

/** Every stored file key a live record names (safety net for pruning). */
function liveFileKeys(sqlite: SqliteDatabase): Set<string> {
  const rows = sqlite.prepare(`SELECT DISTINCT key FROM (${STORED_FILES_SQL})`).all() as Array<{
    key: string;
  }>;
  return new Set(rows.map((r) => r.key));
}

async function listBackupFolders(client: OffsiteDestination, prefix: string): Promise<string[]> {
  const root = `${prefix}${BACKUPS_FOLDER}`;
  return (await client.list(root, "/")).filter((f) => f.startsWith(`${root}freshbos-`)).sort();
}

async function retainBackupFolders(
  client: OffsiteDestination,
  prefix: string,
  keep: number,
): Promise<{ deleted: number; kept: string[] }> {
  const folders = await listBackupFolders(client, prefix);
  const dropCount = Math.max(0, folders.length - Math.max(1, keep));
  const old = folders.slice(0, dropCount);
  const kept = folders.slice(dropCount);
  for (const folder of old) await client.deleteFolder(folder);
  return { deleted: old.length, kept };
}

/** Deletes the oldest backup folders beyond `keep`. Returns how many were deleted. */
export async function applyRetention(
  client: OffsiteDestination,
  prefix: string,
  keep: number,
): Promise<number> {
  return (await retainBackupFolders(client, prefix, keep)).deleted;
}

export function parseManifestFileKeys(bytes: Uint8Array): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const keys = (parsed as Record<string, unknown>).fileKeys;
  if (!Array.isArray(keys) || !keys.every((k): k is string => typeof k === "string")) return null;
  return keys;
}

export type PruneResult = {
  deleted: number;
  /** False when the time budget or per-run delete cap stopped pruning early (resume at next alarm). */
  done: boolean;
  /** Set when pruning was skipped conservatively (e.g. a kept backup has a legacy or unreadable manifest). */
  skipped?: "no-kept-backups" | "manifest-unreadable" | "legacy-manifest" | "delete-failed";
};

export type PruneUnusedFilesOptions = {
  sqlite: SqliteDatabase;
  client: OffsiteDestination;
  prefix: string;
  passphrase: string;
  /** Kept backup folders (listed from storage if omitted). */
  keptFolders?: string[];
  now?: () => number;
  started?: number;
  budgetMs?: number;
  maxDeletes?: number;
};

/**
 * Deletes `<prefix>files/<key>.enc` objects (and their `offsite_backup_files` rows) that neither
 * any kept backup's manifest nor a live record references any more (#940).
 *
 * Skips pruning conservatively if ANY kept backup has a legacy manifest without `fileKeys` or a
 * manifest that can't be read or decrypted (e.g. after a passphrase change or with a write-only
 * key), so files still needed by an older kept backup are never deleted.
 */
export async function pruneUnusedFiles(options: PruneUnusedFilesOptions): Promise<PruneResult> {
  const now = options.now ?? Date.now;
  const started = options.started ?? now();
  const budget = options.budgetMs ?? RUN_BUDGET_MS;
  const maxDeletes = Math.max(1, options.maxDeletes ?? PRUNE_BATCH_SIZE);

  const live = liveFileKeys(options.sqlite);
  const candidates = listCopiedKeys(options.sqlite).filter((key) => !live.has(key));
  if (candidates.length === 0) return { deleted: 0, done: true };

  let keptFolders = options.keptFolders;
  if (!keptFolders) {
    if (now() - started > budget) return { deleted: 0, done: false };
    try {
      keptFolders = await listBackupFolders(options.client, options.prefix);
    } catch {
      return { deleted: 0, done: true, skipped: "manifest-unreadable" };
    }
  }
  if (keptFolders.length === 0) return { deleted: 0, done: true, skipped: "no-kept-backups" };

  const needed = new Set<string>(live);
  for (const folder of keptFolders) {
    if (now() - started > budget) return { deleted: 0, done: false };
    let plain: Uint8Array;
    try {
      const encrypted = await options.client.getObject(`${folder}manifest.json.enc`);
      plain = await decryptBytes(options.passphrase, encrypted, {
        expect: backupFileLabel({ kind: "manifest", folder: backupFolderName(folder) }),
      });
    } catch {
      return { deleted: 0, done: true, skipped: "manifest-unreadable" };
    }
    const fileKeys = parseManifestFileKeys(plain);
    if (fileKeys === null) return { deleted: 0, done: true, skipped: "legacy-manifest" };
    for (const key of fileKeys) needed.add(key);
  }

  const orphaned = candidates.filter((key) => !needed.has(key));
  let deleted = 0;
  for (const key of orphaned) {
    if (deleted >= maxDeletes || now() - started > budget) {
      return { deleted, done: false };
    }
    try {
      await options.client.delete(`${options.prefix}${FILES_FOLDER}${key}.enc`);
    } catch (err) {
      // Already gone from storage: still remove the tracking row.
      if (!isNotFoundError(err)) {
        return { deleted, done: true, skipped: "delete-failed" };
      }
    }
    forgetCopied(options.sqlite, key);
    deleted++;
  }
  return { deleted, done: true };
}

/**
 * One alarm's worth of off-site backup: start a backup when one is due, or carry on with the one
 * under way. Never throws. Returns when it's next due.
 */
export async function runOffsiteBackupStep(deps: OffsiteRunDeps): Promise<number | null> {
  const now = deps.now ?? Date.now;
  const due = offsiteBackupPendingAt(deps.sqlite, now());
  if (due === null || due > now()) return due;
  const config = readOffsiteConfig(deps.sqlite)!;
  const started = now();
  try {
    if (!config.passphrase)
      throw new Error(
        "The saved backup passphrase can't be read (was SETTINGS_ENCRYPTION_KEY changed?). Enter it again in Settings → Backups.",
      );
    const client = destinationFor(config, {
      fetch: deps.fetch,
      resolve: deps.resolve,
      env: deps.env,
      now,
      onRefreshToken: (token) => updateGoogleRefreshToken(deps.sqlite, token, new Date(now())),
    });
    const partBytes = deps.partBytes ?? PART_BYTES;
    let state = readOffsiteState(deps.sqlite);
    if (!state.runFolder) {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const backupKey = await newBackupKey(config.passphrase, salt);
      const stamp = new Date(started).toISOString().replaceAll(/[:.]/g, "-");
      const folderName = `freshbos-${stamp}`;
      const folder = `${config.pathPrefix}${BACKUPS_FOLDER}${folderName}/`;
      patchOffsiteState(deps.sqlite, { retry_at: null });
      await deps.mirrorForBackup();
      const stats: Partial<BackupStats> = {};
      const encoder = new TextEncoder();
      async function* sqlBytes() {
        for await (const text of backupSqlLines(
          {
            list: async () => listExportTables(deps.sqlite),
            // Binary values come back as { $hex }, as the backup file wants them.
            page: async (table, afterRowid) =>
              exportTablePage(deps.sqlite, { table, afterRowid, limit: 1000 }) as Awaited<
                ReturnType<ExportApi["page"]>
              >,
          },
          { source: deps.source, stats },
        ))
          yield encoder.encode(text);
      }
      const bytes = await uploadEncrypted(
        client,
        `${folder}database.sql.enc`,
        backupKey,
        sqlBytes(),
        partBytes,
        backupFileLabel({ kind: "database", folder: folderName }),
      );
      const fileKeys = [
        ...new Set((stats.fileKeys ?? []).filter((key) => !stats.databaseFileKeys?.has(key))),
      ].sort();
      const manifest = {
        source: deps.source,
        appVersion: deps.appVersion,
        exportedAt: stats.exportedAt,
        tables: stats.tables,
        rows: stats.rows,
        databaseFiles: stats.databaseFileKeys?.size ?? 0,
        filesFolder: `${config.pathPrefix}${FILES_FOLDER}`,
        fileKeys,
        encryption: "FBOSENC2 (decrypt with pnpm run decrypt-backup)",
      };
      await client.putBytes(
        `${folder}manifest.json.enc`,
        await encryptBytes(
          backupKey,
          encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`),
          backupFileLabel({ kind: "manifest", folder: folderName }),
        ),
      );
      patchOffsiteState(deps.sqlite, {
        run_folder: folder,
        run_started_at: new Date(started).toISOString(),
        run_salt: base64(salt),
        run_bytes: bytes,
        run_files: 0,
      });
      state = readOffsiteState(deps.sqlite);
    }

    // The files, as many as fit in this run; the next alarm carries on.
    const backupKey = await newBackupKey(config.passphrase, unbase64(state.runSalt ?? ""));
    const budget = deps.budgetMs ?? RUN_BUDGET_MS;
    let copied = state.runFiles ?? 0;
    let bytes = state.runBytes ?? 0;
    for (const file of bucketFiles(deps.sqlite)) {
      let size = file.size === null ? null : Number(file.size);
      let etag = file.sha256;
      // Known size or SHA-256 (a signed PDF has no size on record): no need to ask R2.
      if (
        (size !== null || etag !== null) &&
        alreadyCopied(deps.sqlite, file.key, size, etag ?? undefined)
      )
        continue;
      if (now() - started > budget) {
        patchOffsiteState(deps.sqlite, { run_files: copied, run_bytes: bytes });
        return now();
      }
      if (size === null || etag === null) {
        const head = await deps.storage.head?.(file.key);
        if (!head) continue;
        size ??= head.size;
        etag ??= head.etag ?? null;
        if (alreadyCopied(deps.sqlite, file.key, size, etag)) continue;
      }
      const object = await deps.storage.get(file.key);
      // A file record whose object is gone: nothing to copy (the backup can't fix that).
      if (!object) continue;
      bytes += await uploadEncrypted(
        client,
        `${config.pathPrefix}${FILES_FOLDER}${file.key}.enc`,
        backupKey,
        streamOf(object.body),
        partBytes,
        backupFileLabel({ kind: "file", key: file.key }),
      );
      markCopied(deps.sqlite, file.key, size, etag, new Date(now()).toISOString());
      copied++;
    }

    const { kept } = await retainBackupFolders(client, config.pathPrefix, config.keepCopies);
    const pruned = await pruneUnusedFiles({
      sqlite: deps.sqlite,
      client,
      prefix: config.pathPrefix,
      passphrase: config.passphrase,
      keptFolders: kept,
      now,
      started,
      budgetMs: budget,
      maxDeletes: deps.pruneBatchSize,
    });
    if (!pruned.done) {
      patchOffsiteState(deps.sqlite, { run_files: copied, run_bytes: bytes });
      return now();
    }
    const recovered = state.consecutiveFailures > 0;
    patchOffsiteState(deps.sqlite, {
      last_success_at: new Date(now()).toISOString(),
      last_success_folder: state.runFolder,
      last_success_bytes: bytes,
      last_success_files: copied,
      last_failure_code: null,
      consecutive_failures: 0,
      run_folder: null,
      run_started_at: null,
      run_salt: null,
      run_bytes: null,
      run_files: null,
    });
    if (recovered)
      deps.recordEvent("backups.offsite_recovered", "backups", { folder: state.runFolder });
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    const reconnectRequired = err instanceof OffsiteStorageError && err.reconnectRequired;
    const failureCode = err instanceof OffsiteStorageError ? err.code : null;
    const failures = readOffsiteState(deps.sqlite).consecutiveFailures + 1;
    const at = new Date(now()).toISOString();
    patchOffsiteState(deps.sqlite, {
      last_failure_at: at,
      last_failure_message: message,
      last_failure_code: reconnectRequired ? failureCode || "invalid_grant" : null,
      consecutive_failures: failures,
      retry_at: null,
      // The next try starts again (files already copied aren't copied twice).
      run_folder: null,
      run_started_at: null,
      run_salt: null,
      run_bytes: null,
      run_files: null,
    });
    // The owner hears once per run of failures, not at every retry.
    if (failures === 1)
      deps.recordEvent("backups.offsite_failed", "backups", {
        message,
        failedAt: at,
        provider: config.provider,
        bucket: config.provider === "s3" ? config.bucket : "",
        folderName: config.provider === "google_drive" ? config.googleFolderName : "",
        reconnectRequired,
      });
  }
  return offsiteBackupPendingAt(deps.sqlite, now());
}

/**
 * "Test connection": writes, lists and deletes a small object at the destination. Returns null
 * when it all worked, or what went wrong.
 */
export async function testOffsiteConnection(
  config: OffsiteConfig,
  fetchImpl?: Fetch,
  resolve?: HostResolver,
  env?: Pick<RuntimeEnv, "production" | "vars">,
): Promise<string | null> {
  try {
    const client = destinationFor(config, { fetch: fetchImpl, resolve, env });
    await client.testConnection(config.pathPrefix);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
