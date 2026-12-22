/**
 * Demo mode's upload limits: 2 MB a file and 20 MB a demo, counted in the demo's own database.
 * Every file the app stores goes through `FileStorage.put`, except project files, which the Worker
 * streams into R2 itself: startProjectUpload reserves their room first (reserveDemoUpload).
 */
import type { SqliteDatabase } from "../../db/client";
import type { FileStorage } from "../file-storage";
import { OpError } from "../ops/types";

export const DEMO_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const DEMO_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
/** A demo's database stops taking changes at this size (the seeded one is about 1 MB). */
export const DEMO_MAX_DATABASE_BYTES = 50 * 1024 * 1024;

function ensureTable(sqlite: SqliteDatabase): void {
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS demo_files (key TEXT PRIMARY KEY, size INTEGER NOT NULL)",
  );
}

/** Counts a file against the demo's limits, or throws 413. */
export function reserveDemoUpload(sqlite: SqliteDatabase, key: string, size: number): void {
  if (size > DEMO_MAX_FILE_BYTES)
    throw new OpError(413, "Files in the demo can be up to 2 MB.", { demo: "limit" });
  ensureTable(sqlite);
  const { used } = sqlite
    .prepare("SELECT COALESCE(SUM(size), 0) AS used FROM demo_files WHERE key != ?")
    .get(key) as { used: number };
  if (Number(used) + size > DEMO_MAX_TOTAL_BYTES)
    throw new OpError(413, "This demo is full: files can add up to 20 MB. Delete one first.", {
      demo: "limit",
    });
  sqlite
    .prepare(
      "INSERT INTO demo_files (key, size) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET size = excluded.size",
    )
    .run(key, size);
}

function releaseDemoUpload(sqlite: SqliteDatabase, key: string): void {
  ensureTable(sqlite);
  sqlite.prepare("DELETE FROM demo_files WHERE key = ?").run(key);
}

/** `storage` with the demo's limits. */
export function demoFileStorage(storage: FileStorage, sqlite: SqliteDatabase): FileStorage {
  return {
    ...storage,
    async put(key, bytes, contentType) {
      reserveDemoUpload(sqlite, key, bytes.byteLength);
      try {
        await storage.put(key, bytes, contentType);
      } catch (err) {
        releaseDemoUpload(sqlite, key);
        throw err;
      }
    },
    async delete(key) {
      await storage.delete?.(key);
      releaseDemoUpload(sqlite, key);
    },
  };
}
