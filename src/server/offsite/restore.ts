/**
 * Restoring an off-site backup (#941):
 *
 * - `listOffsiteBackups`: lists `<prefix>backups/freshbos-.../` newest first.
 * - `restoreOffsiteDatabase`: stream-decrypts `database.sql.enc` into `_restore_*` staging tables
 *   (never touching live data until every encrypted chunk's auth tag and every SQL statement is
 *   verified), saves a restore point, and commits atomically via `runRestore`.
 * - `runOffsiteRestoreStep`: Durable Object alarm step that copies referenced `files/<key>.enc`
 *   objects back into this install's R2 bucket (under this business's prefix) in batches within
 *   the alarm's time budget, tracking progress in `offsite_restore_state` / `offsite_restore_files`.
 */
import type { SqliteDatabase } from "../../db/d1-adapter";
import { BackupFormatError, parseBackupSqlStream } from "../../scripts/lib/backup-file";
import type { RuntimeEnv } from "../app-context";
import type { RestorePoint } from "../backups/restore-points";
import type { FileStorage } from "../file-storage";
import { createStreamingRestore, runRestore } from "../ops/admin-restore";
import { OpError } from "../ops/types";
import { STORED_FILES_SQL } from "../storage/stored-files";
import type { HostResolver } from "../webhooks/destination";
import { isNotFoundError, OffsiteStorageError } from "./destination";
import type { OffsiteDestination } from "./destination";
import {
  BackupDecryptError,
  backupFileLabel,
  decryptBytes,
  decryptChunks,
  deriveBackupKey,
} from "./encryption";
import { createGoogleDriveClient, googleHosts, googleOAuthApp } from "./google-drive";
import {
  BACKUPS_FOLDER,
  FILES_FOLDER,
  isLocalEndpoint,
  parseManifestFileKeys,
  RUN_BUDGET_MS,
  streamOf,
} from "./run";
import { createS3Client } from "./s3-client";
import type { Fetch } from "./s3-client";
import {
  countPendingRestoreFiles,
  countRestoreFileAttempt,
  finishOffsiteFileRestore,
  listPendingRestoreFiles,
  normalizePrefix,
  readOffsiteRestoreJob,
  readOffsiteRestoreStatus,
  recordRestoreFileOutcome,
} from "./store";

/** Safe folder name under `<prefix>backups/`: single path segment starting with `freshbos-`. */
export const VALID_BACKUP_FOLDER = /^freshbos-[A-Za-z0-9._-]+$/;

/** Max files restored in a single alarm run (keeps Worker subrequests well within limits). */
export const RESTORE_BATCH_SIZE = 20;

/** Max decrypted file size accepted when copying a file back into R2 (project files max 50 MB). */
const MAX_RESTORE_FILE_BYTES = 64 * 1024 * 1024;

/** Transient failures per file before marking that file permanently failed. */
const MAX_FILE_ATTEMPTS = 3;

/** Delay before retrying after a transient S3/network error during file restore. */
const FILE_RETRY_DELAY_MS = 30_000;

export type OffsiteBackupSummary = {
  /** Folder name under `<prefix>backups/`, e.g. `freshbos-2026-12-20T02-00-00-000Z`. */
  folder: string;
  /** Parsed ISO-8601 timestamp from the folder name, or null if non-standard. */
  createdAt: string | null;
};

/** Parses `freshbos-2026-12-20T02-00-00-000Z` → `2026-12-20T02:00:00.000Z`, or null. */
export function parseFolderTimestamp(folder: string): string | null {
  const m = /^freshbos-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?Z$/.exec(folder);
  if (!m) return null;
  const iso = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5] ?? "000"}Z`;
  return Number.isFinite(Date.parse(iso)) ? iso : null;
}

/** Lists backup folders under `<pathPrefix>backups/freshbos-.../`, newest first. */
export async function listOffsiteBackups(
  client: OffsiteDestination,
  pathPrefix: string,
): Promise<OffsiteBackupSummary[]> {
  const prefix = normalizePrefix(pathPrefix);
  const root = `${prefix}${BACKUPS_FOLDER}`;
  const raw = await client.list(root, "/");
  const out: OffsiteBackupSummary[] = [];
  for (const full of raw) {
    if (!full.startsWith(root)) continue;
    const folder = full.slice(root.length).replace(/\/+$/, "");
    if (!VALID_BACKUP_FOLDER.test(folder)) continue;
    out.push({ folder, createdAt: parseFolderTimestamp(folder) });
  }
  out.sort((a, b) => b.folder.localeCompare(a.folder));
  return out;
}

/** Caches derived PBKDF2 AES-GCM keys by `(salt, iterations)` for one restore operation. */
function makeKeyCache(passphrase: string) {
  const cache = new Map<string, Promise<CryptoKey>>();
  return (salt: Uint8Array, iterations: number): Promise<CryptoKey> => {
    let hex = "";
    for (const b of salt) hex += b.toString(16).padStart(2, "0");
    const id = `${hex}:${iterations}`;
    let pending = cache.get(id);
    if (!pending) {
      pending = deriveBackupKey(passphrase, salt, iterations);
      cache.set(id, pending);
    }
    return pending;
  };
}

function isSafeStorageKey(key: string): boolean {
  if (!key || key.length > 500) return false;
  if (key.startsWith("/") || key.includes("\\") || key.startsWith("b/")) return false;
  return !key.split("/").includes("..");
}

export type RestoreOffsiteDatabaseResult = {
  tables: number;
  rows: number;
  migrated: string[];
  restorePointId: number | null;
  /** File keys recorded in `manifest.json.enc`, or null if no manifest / legacy manifest. */
  manifestFileKeys: string[] | null;
};

/**
 * Downloads and stream-decrypts `<pathPrefix>backups/<folder>/database.sql.enc` (and optional
 * `manifest.json.enc`), stages rows into `_restore_*` tables, saves a restore point if provided,
 * and commits atomically via `runRestore`.
 *
 * A wrong passphrase, corrupt/truncated archive, or incompatible backup throws `OpError(400, ...)`
 * and drops staging tables without modifying live data.
 */
export async function restoreOffsiteDatabase(deps: {
  sqlite: SqliteDatabase;
  client: OffsiteDestination;
  pathPrefix: string;
  folder: string;
  passphrase: string;
  createRestorePoint?: () => Promise<RestorePoint | null>;
}): Promise<RestoreOffsiteDatabaseResult> {
  const folder = deps.folder.trim().replaceAll(/^\/+|\/+$/g, "");
  if (!VALID_BACKUP_FOLDER.test(folder)) {
    throw new OpError(400, "Choose a valid backup folder.");
  }
  const prefix = normalizePrefix(deps.pathPrefix);
  const folderKey = `${prefix}${BACKUPS_FOLDER}${folder}/`;
  const keyFor = makeKeyCache(deps.passphrase);

  // Check optional manifest first: fast-fails a wrong passphrase before downloading a large SQL file
  // and gives us the backup's R2 file key list.
  // Each file must be the one written for its place (encryption.ts): a manifest or database copied
  // over from another folder, or a stored file put in their place, doesn't decrypt. A backup whose
  // manifest carries its label was written with labels throughout, so its database must too.
  let manifestFileKeys: string[] | null = null;
  let labelled = false;
  let legacy = false;
  try {
    const encryptedManifest = await deps.client.getObject(`${folderKey}manifest.json.enc`);
    const plainManifest = await decryptBytes(deps.passphrase, encryptedManifest, {
      expect: backupFileLabel({ kind: "manifest", folder }),
      onLabel: () => {
        labelled = true;
      },
      onLegacy: () => {
        legacy = true;
      },
    });
    manifestFileKeys = parseManifestFileKeys(plainManifest);
  } catch (err) {
    if (err instanceof BackupDecryptError) {
      throw new OpError(400, err.message);
    }
    if (!isNotFoundError(err)) {
      if (err instanceof OffsiteStorageError) {
        throw new OpError(502, `Couldn't read the backup from storage: ${err.message}`);
      }
      throw err;
    }
  }

  let encryptedStream: ReadableStream<Uint8Array>;
  try {
    encryptedStream = await deps.client.getObjectStream(`${folderKey}database.sql.enc`);
  } catch (err) {
    if (isNotFoundError(err)) {
      throw new OpError(404, "That backup wasn't found in storage.");
    }
    if (err instanceof OffsiteStorageError) {
      throw new OpError(502, `Couldn't download the backup from storage: ${err.message}`);
    }
    throw err;
  }

  const staging = createStreamingRestore(deps.sqlite);
  try {
    const decryptedChunks = decryptChunks(streamOf(encryptedStream), keyFor, {
      expect: backupFileLabel({ kind: "database", folder }),
      current: labelled,
      onLegacy: () => {
        legacy = true;
      },
    });
    await parseBackupSqlStream(decryptedChunks, (stmt) => {
      staging.apply(stmt);
    });
    const restoreId = staging.finalize();
    if (legacy)
      console.warn(
        `Off-site restore: ${folder} was written by an older version, whose files don't say where they belong; restore it only from storage you trust.`,
      );
    const point = deps.createRestorePoint ? await deps.createRestorePoint() : null;
    const committed = runRestore(deps.sqlite, { step: "commit", restoreId });
    if (committed.step !== "commit") throw new OpError(500, "Restore did not commit.");
    return {
      tables: committed.tables,
      rows: committed.rows,
      migrated: committed.migrated,
      restorePointId: point?.id ?? null,
      manifestFileKeys,
    };
  } catch (err) {
    staging.abort();
    await encryptedStream.cancel().catch(() => undefined);
    if (err instanceof OpError) throw err;
    if (err instanceof BackupDecryptError || err instanceof BackupFormatError) {
      throw new OpError(400, err.message);
    }
    if (err instanceof OffsiteStorageError) {
      throw new OpError(502, `Couldn't download the backup from storage: ${err.message}`);
    }
    throw err;
  }
}

/**
 * Resolves the R2 file keys to copy back after a database restore, paired with each file's
 * media type (excluding files stored inline in `file_blobs`): what the backup's manifest lists and
 * what the restored records name. A backup from before signed PDFs were copied doesn't list them,
 * but a later one may have copied them.
 */
export function collectFilesToRestore(
  sqlite: SqliteDatabase,
  manifestFileKeys: string[] | null,
): Array<{ key: string; contentType: string }> {
  const dbRows = sqlite
    .prepare(
      `SELECT key, MAX(media_type) AS media_type FROM (${STORED_FILES_SQL})
       WHERE key NOT IN (SELECT key FROM file_blobs)
       GROUP BY key ORDER BY key`,
    )
    .all() as Array<{ key: string; media_type: string | null }>;
  const mediaTypes = new Map<string, string>();
  for (const r of dbRows) {
    if (isSafeStorageKey(r.key)) {
      mediaTypes.set(r.key, r.media_type || "application/octet-stream");
    }
  }
  const inlineKeys = new Set(
    (sqlite.prepare("SELECT key FROM file_blobs").all() as Array<{ key: string }>).map(
      (r) => r.key,
    ),
  );
  const unique = [...new Set([...(manifestFileKeys ?? []), ...dbRows.map((r) => r.key)])]
    .filter((k) => isSafeStorageKey(k) && !inlineKeys.has(k))
    .sort();
  return unique.map((key) => ({
    key,
    contentType: mediaTypes.get(key) ?? "application/octet-stream",
  }));
}

/** When the next off-site file restore batch should run, or null when idle/finished. */
export function offsiteRestorePendingAt(sqlite: SqliteDatabase, now = Date.now()): number | null {
  const status = readOffsiteRestoreStatus(sqlite);
  return status?.status === "running" ? now : null;
}

export type OffsiteRestoreStepDeps = {
  sqlite: SqliteDatabase;
  storage: FileStorage;
  fetch?: Fetch;
  resolve?: HostResolver;
  env?: Pick<RuntimeEnv, "production" | "vars">;
  recordEvent: (type: string, source: string, payload: Record<string, unknown>) => void;
  now?: () => number;
  budgetMs?: number;
  batchSize?: number;
};

/**
 * The file's bytes, written as they are decrypted into one buffer of `size` bytes (what the restored
 * database says the file has): a 50 MB file held twice is most of a Worker's 128 MB. A size that is
 * missing or wrong only costs the buffer a bigger copy.
 */
async function decryptStreamToBytes(
  stream: ReadableStream<Uint8Array>,
  keyFor: (salt: Uint8Array, iterations: number) => Promise<CryptoKey>,
  size: number,
  label: string,
): Promise<Uint8Array> {
  let out = new Uint8Array(Math.min(Math.max(size, 0), MAX_RESTORE_FILE_BYTES));
  let total = 0;
  try {
    for await (const part of decryptChunks(streamOf(stream), keyFor, { expect: label })) {
      const end = total + part.byteLength;
      if (end > MAX_RESTORE_FILE_BYTES) {
        throw new BackupDecryptError("A backed-up file exceeds the maximum allowed file size.");
      }
      if (end > out.byteLength) {
        const bigger = new Uint8Array(Math.min(end * 2, MAX_RESTORE_FILE_BYTES));
        bigger.set(out.subarray(0, total));
        out = bigger;
      }
      out.set(part, total);
      total = end;
    }
  } catch (err) {
    await stream.cancel().catch(() => undefined);
    throw err;
  }
  return out.subarray(0, total);
}

/**
 * The restored records' SHA-256 for a stored file, where they have one: the copied-back bytes must
 * match it (files written before labels, version 1, are only checked this way).
 */
async function checkRecordedHash(sqlite: SqliteDatabase, key: string, bytes: Uint8Array) {
  const recorded = new Set(
    (
      sqlite
        .prepare(`SELECT DISTINCT sha256 FROM (${STORED_FILES_SQL}) WHERE key = ?`)
        .all(key) as Array<{ sha256: string | null }>
    )
      .map((r) => (r.sha256 ?? "").toLowerCase())
      .filter((hash) => /^[0-9a-f]{64}$/.test(hash)),
  );
  if (recorded.size === 0) return;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
  );
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  if (!recorded.has(hex))
    throw new BackupDecryptError(
      `${key} in the backup doesn't match the file its record describes, so it wasn't copied back.`,
    );
}

/**
 * One alarm's worth of off-site file restore: downloads, decrypts, and writes a batch of pending
 * files back into `storage` (under this business's R2 prefix). Never throws. Returns when the
 * next batch should run, or null when finished.
 */
export async function runOffsiteRestoreStep(deps: OffsiteRestoreStepDeps): Promise<number | null> {
  const now = deps.now ?? Date.now;
  if (offsiteRestorePendingAt(deps.sqlite, now()) === null) return null;
  const job = readOffsiteRestoreJob(deps.sqlite);
  if (!job || job.status !== "running") return null;

  if (!job.passphrase) {
    finishOffsiteFileRestore(
      deps.sqlite,
      "failed",
      "The restore credentials couldn't be read (was SETTINGS_ENCRYPTION_KEY changed?). Start the restore again.",
      new Date(now()),
    );
    return null;
  }

  let client: OffsiteDestination;
  if (job.provider === "google_drive") {
    const app = googleOAuthApp(deps.env);
    if (!app) {
      finishOffsiteFileRestore(
        deps.sqlite,
        "failed",
        "Google Drive OAuth isn't configured on this install (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET).",
        new Date(now()),
      );
      return null;
    }
    if (!job.googleRefreshToken || !job.googleFolderId) {
      finishOffsiteFileRestore(
        deps.sqlite,
        "failed",
        "The restore credentials couldn't be read (was SETTINGS_ENCRYPTION_KEY changed?). Start the restore again.",
        new Date(now()),
      );
      return null;
    }
    client = createGoogleDriveClient(
      {
        clientId: app.clientId,
        clientSecret: app.clientSecret,
        refreshToken: job.googleRefreshToken,
        rootFolderId: job.googleFolderId,
      },
      deps.fetch,
      { hosts: googleHosts(deps.env), resolve: deps.resolve, now },
    );
  } else {
    if (!job.secretAccessKey) {
      finishOffsiteFileRestore(
        deps.sqlite,
        "failed",
        "The restore credentials couldn't be read (was SETTINGS_ENCRYPTION_KEY changed?). Start the restore again.",
        new Date(now()),
      );
      return null;
    }
    client = createS3Client(
      {
        endpoint: job.endpoint,
        region: job.region,
        bucket: job.bucket,
        accessKeyId: job.accessKeyId,
        secretAccessKey: job.secretAccessKey,
      },
      deps.fetch,
      { resolve: deps.resolve, allowLocal: isLocalEndpoint(job.endpoint) },
    );
  }

  const started = now();
  const budget = deps.budgetMs ?? RUN_BUDGET_MS;
  const batchSize = Math.max(1, deps.batchSize ?? RESTORE_BATCH_SIZE);
  const keyFor = makeKeyCache(job.passphrase);
  const pending = listPendingRestoreFiles(deps.sqlite, batchSize);
  let sawTransientError = false;

  for (const file of pending) {
    if (now() - started > budget) {
      return now();
    }
    // Still pending after the last try: the Worker stopped during each one (out of memory, say).
    // Without this the restore would start on the same file for ever and never reach the rest.
    if (file.attempts >= MAX_FILE_ATTEMPTS) {
      const error = `${file.key} couldn't be copied back: the copy stopped partway ${MAX_FILE_ATTEMPTS} times.`;
      recordRestoreFileOutcome(deps.sqlite, file.key, { status: "failed", error }, new Date(now()));
      continue;
    }
    countRestoreFileAttempt(deps.sqlite, file.key);
    const objectKey = `${job.pathPrefix}${FILES_FOLDER}${file.key}.enc`;
    try {
      const stream = await client.getObjectStream(objectKey);
      const bytes = await decryptStreamToBytes(
        stream,
        keyFor,
        file.size,
        backupFileLabel({ kind: "file", key: file.key }),
      );
      await checkRecordedHash(deps.sqlite, file.key, bytes);
      await deps.storage.put(file.key, bytes, file.contentType);
      recordRestoreFileOutcome(
        deps.sqlite,
        file.key,
        { status: "done", bytes: bytes.byteLength },
        new Date(now()),
      );
    } catch (err) {
      if (isNotFoundError(err)) {
        recordRestoreFileOutcome(deps.sqlite, file.key, { status: "missing" }, new Date(now()));
        continue;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof BackupDecryptError || file.attempts + 1 >= MAX_FILE_ATTEMPTS) {
        recordRestoreFileOutcome(
          deps.sqlite,
          file.key,
          { status: "failed", error: message },
          new Date(now()),
        );
      } else {
        recordRestoreFileOutcome(
          deps.sqlite,
          file.key,
          { status: "retry", error: message },
          new Date(now()),
        );
        sawTransientError = true;
        break;
      }
    }
  }

  const remaining = countPendingRestoreFiles(deps.sqlite);
  if (remaining > 0) {
    return sawTransientError ? now() + FILE_RETRY_DELAY_MS : now();
  }

  const finalStatus = readOffsiteRestoreStatus(deps.sqlite);
  const allFailed =
    finalStatus !== null && finalStatus.failedFiles > 0 && finalStatus.restoredFiles === 0;
  finishOffsiteFileRestore(deps.sqlite, allFailed ? "failed" : "completed", null, new Date(now()));
  const done = readOffsiteRestoreStatus(deps.sqlite);
  deps.recordEvent("backups.offsite_files_restored", "backups", {
    folder: done?.folder ?? null,
    totalFiles: done?.totalFiles ?? 0,
    restoredFiles: done?.restoredFiles ?? 0,
    missingFiles: done?.missingFiles ?? 0,
    failedFiles: done?.failedFiles ?? 0,
    bytesRestored: done?.bytesRestored ?? 0,
  });
  return null;
}
