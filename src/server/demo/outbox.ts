/**
 * The demo outbox: in demo mode nothing is emailed. Every message the app would send is kept here
 * whole (links included, unlike Sent Emails) and shown on the Demo outbox page.
 */
import type { DatabaseClient, SqliteDatabase } from "../../db/client";
import { perDatabase } from "../runtime/per-database";

/** The newest messages kept. */
const OUTBOX_LIMIT = 200;
const BODY_LIMIT = 50_000;

export type CapturedEmail = {
  from: string;
  fromName: string;
  replyTo?: string | null;
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  attachments: string[];
};

export type OutboxEmail = {
  id: number;
  sentAt: string;
  from: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  attachments: string[];
};

const outboxOf = perDatabase<{ capture: ((email: CapturedEmail) => void) | null }>(() => ({
  capture: null,
}));

function ensureTable(sqlite: SqliteDatabase): void {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS demo_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sent_at TEXT NOT NULL,
    sender TEXT NOT NULL,
    recipients TEXT NOT NULL,
    cc TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    attachments TEXT NOT NULL
  )`);
}

/** Sends this database's email to its outbox from now on (createServices, demo mode only). */
export function captureDemoEmail(db: DatabaseClient, sqlite: SqliteDatabase): void {
  ensureTable(sqlite);
  outboxOf(db).capture = (email) => {
    sqlite
      .prepare(
        "INSERT INTO demo_outbox (sent_at, sender, recipients, cc, subject, body, attachments) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        new Date().toISOString(),
        `${email.fromName} <${email.from}>`,
        email.to.join(", "),
        email.cc.join(", "),
        email.subject,
        email.body.slice(0, BODY_LIMIT),
        JSON.stringify(email.attachments),
      );
    sqlite
      .prepare("DELETE FROM demo_outbox WHERE id <= (SELECT MAX(id) FROM demo_outbox) - ?")
      .run(OUTBOX_LIMIT);
  };
}

/** Where this database's email goes instead of out, or null (a normal install). */
export function demoCapture(db: DatabaseClient): ((email: CapturedEmail) => void) | null {
  return outboxOf(db).capture;
}

/** Whether `db` is a visitor's demo (demo mode), for code that has only the database. */
export function isDemoDatabase(db: DatabaseClient): boolean {
  return outboxOf(db).capture !== null;
}

/** The captured emails, newest first. */
export function listDemoOutbox(sqlite: SqliteDatabase): OutboxEmail[] {
  const rows = sqlite.prepare("SELECT * FROM demo_outbox ORDER BY id DESC").all() as Array<
    Record<string, unknown>
  >;
  return rows.map((r) => ({
    id: Number(r.id),
    sentAt: String(r.sent_at),
    from: String(r.sender),
    to: String(r.recipients),
    cc: String(r.cc),
    subject: String(r.subject),
    body: String(r.body),
    attachments: JSON.parse(String(r.attachments)) as string[],
  }));
}
