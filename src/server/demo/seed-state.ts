/** When a demo business ends, as its own database knows it (for the banner's time left). */
import type { SqliteDatabase } from "../../db/client";
import { getMeta, setMeta } from "../services/auth-store";

const EXPIRES_KEY = "demo_expires_at";

export function setDemoExpiry(sqlite: SqliteDatabase, expiresAt: number): void {
  setMeta(sqlite, EXPIRES_KEY, String(expiresAt));
}

export function demoExpiry(sqlite: SqliteDatabase): number | null {
  return Number(getMeta(sqlite, EXPIRES_KEY)) || null;
}
