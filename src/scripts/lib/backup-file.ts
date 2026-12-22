/**
 * The backup file (`database.sql`) written by `pnpm run backup` and read by `pnpm run restore`.
 *
 * The file is plain SQL (`DELETE FROM` every table, then one `INSERT OR REPLACE` per row, binary
 * values as `X'..'` hex) so it is readable and loads into any SQLite. The restore does NOT run it
 * as SQL: a row holding a file chunk is megabytes long, far over the Durable Object's 100 KB
 * statement limit. It parses the file into rows (rejecting anything it doesn't understand before
 * the target is touched) and sends them to /api/admin/restore, which binds them as parameters.
 */

import { FEEDBACK_URL } from "../../shared/app-info";

/**
 * Not backed up, cleared by a restore (in this order, for foreign keys): Better Auth sessions and
 * verification values, and connected MCP apps.
 */
export const RESTORE_CLEARED_TABLES = [
  "oauth_access_token",
  "oauth_refresh_token",
  "oauth_consent",
  "oauth_client_resource",
  "oauth_client",
  "auth_session",
  "auth_verification",
];

export type Cell = string | number | null | { $hex: string };
export type Row = Record<string, Cell>;

export type BackupTable = { name: string; columns: string[]; rows: Row[] };
export type ParsedBackup = { tables: BackupTable[]; rowCount: number };

/**
 * Restore order for the tables other tables reference: source_exports before source_records,
 * Better Auth's auth_user before auth_account and auth_two_factor, and bank_transaction_matches
 * before bank_transaction_match_records.
 */
const FIRST_TABLES = ["source_exports", "auth_user", "bank_transaction_matches"];

export function sortTablesForRestore<T extends { name: string }>(tables: T[]): T[] {
  return [...tables].sort((a, b) => {
    const ai = FIRST_TABLES.indexOf(a.name);
    const bi = FIRST_TABLES.indexOf(b.name);
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || a.name.localeCompare(b.name);
  });
}

export function sqlLiteral(value: Cell | boolean | undefined): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "object" && typeof value.$hex === "string")
    return `X'${value.$hex.replaceAll(/[^0-9a-f]/gi, "")}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
}

export const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

export type ExportApi = {
  list(): Promise<{ exportedAt: string; tables: Array<{ name: string; rows: number }> }>;
  page(
    table: string,
    afterRowid: number,
  ): Promise<{
    rows: Row[];
    nextAfterRowid: number | null;
    /** On the last page: the table's row count at that moment. */
    tableRows?: number;
  }>;
};

export type BackupStats = {
  exportedAt: string;
  tables: Array<{ name: string; rows: number }>;
  rows: number;
  /** Storage keys the rows name: `files.local_path`, and agreements' signed PDFs. */
  fileKeys: string[];
  /** Keys of files stored in the database (`file_blobs`), which are inside the backup. */
  databaseFileKeys: Set<string>;
};

/**
 * A table's exported rows don't match its row count: the backup is incomplete and must not be
 * used. (It can also mean rows were added or deleted while the backup ran: run it again.)
 */
export class IncompleteBackupError extends Error {
  override name = "IncompleteBackupError";
  constructor(
    readonly table: string,
    readonly exported: number,
    readonly expected: number,
  ) {
    super(
      `The backup is incomplete: table "${table}" has ${expected} rows but ${exported} were exported. Don't use this backup. Run it again; if it fails again, report it at ${FEEDBACK_URL}.`,
    );
  }
}

/**
 * The backup file, line by line (each with its newline), paging through every table with the
 * export API. Settings → Backups streams it as the download (src/routes/api/backups/download.ts);
 * `buildBackupSql` joins it for `pnpm run backup`. `stats` is filled in as it goes.
 */
export async function* backupSqlLines(
  api: ExportApi,
  options: { source: string; onProgress?: (rows: number) => void; stats?: Partial<BackupStats> },
): AsyncGenerator<string> {
  const listing = await api.list();
  const stats = options.stats ?? {};
  stats.exportedAt = listing.exportedAt;
  stats.tables = listing.tables;
  stats.rows = 0;
  stats.fileKeys = [];
  stats.databaseFileKeys = new Set();
  const tables = sortTablesForRestore(listing.tables);
  yield `-- Freshbos backup of ${options.source} at ${listing.exportedAt}\n`;
  yield "-- Restore with: pnpm run restore --file <this file>\n";
  // Clear every table first (children before parents), then insert.
  for (const t of [...tables].reverse()) yield `DELETE FROM ${ident(t.name)};\n`;
  // Sessions and one-time links aren't backed up; a restore signs everyone out.
  yield `DELETE FROM "auth_sessions";\n`;
  yield `DELETE FROM "auth_tokens";\n`;
  // Connected MCP apps (OAuth) aren't backed up either; they connect again.
  for (const table of RESTORE_CLEARED_TABLES) yield `DELETE FROM "${table}";\n`;
  for (const t of tables) {
    let after = 0;
    let exported = 0;
    for (;;) {
      const page = await api.page(t.name, after);
      let chunk = "";
      for (const row of page.rows) {
        const cols = Object.keys(row);
        chunk += `INSERT OR REPLACE INTO ${ident(t.name)} (${cols.map(ident).join(", ")}) VALUES (${cols.map((c) => sqlLiteral(row[c])).join(", ")});\n`;
        const fileKey =
          t.name === "files" ? row.local_path : t.name === "agreements" ? row.signed_pdf_key : null;
        if (typeof fileKey === "string" && fileKey) stats.fileKeys.push(fileKey);
        if (t.name === "file_blobs" && typeof row.key === "string")
          stats.databaseFileKeys.add(row.key);
        stats.rows++;
        exported++;
      }
      if (chunk) yield chunk;
      if (page.nextAfterRowid === null) {
        // A backup missing rows would delete them on restore: never finish one (#116). The last
        // page counts the table as it is then; an older server without that count is checked
        // against the listing (rows added since then aren't missing).
        const missing =
          page.tableRows === undefined ? exported < t.rows : exported !== page.tableRows;
        if (missing) throw new IncompleteBackupError(t.name, exported, page.tableRows ?? t.rows);
        break;
      }
      after = page.nextAfterRowid;
    }
    options.onProgress?.(stats.rows);
  }
}

/**
 * Pages through every table with the export endpoint and returns the backup file's text, plus the
 * storage keys of files that live in R2 (files stored in the database are inside the backup).
 */
export async function buildBackupSql(
  api: ExportApi,
  options: { source: string; onProgress?: (rows: number) => void },
) {
  const stats: Partial<BackupStats> = {};
  let sql = "";
  for await (const chunk of backupSqlLines(api, { ...options, stats })) sql += chunk;
  const { exportedAt, tables, rows, fileKeys, databaseFileKeys } = stats as BackupStats;
  return {
    sql,
    exportedAt,
    tables,
    rows,
    /** Files to download from R2 (not stored in the database). */
    r2FileKeys: fileKeys.filter((key) => !databaseFileKeys.has(key)),
    databaseFiles: databaseFileKeys.size,
  };
}

export class BackupFormatError extends Error {
  override name = "BackupFormatError";
}

export type BackupStatement =
  | { kind: "delete"; table: string }
  | { kind: "insert"; table: string; columns: string[]; row: Row };

/** Cap for a single SQL statement while streaming (largest legit row is a 1 MB hex chunk ≈ 2 MB). */
const MAX_STREAM_STATEMENT_CHARS = 32 * 1024 * 1024;

function parseStatementsFromText(
  text: string,
  lineOffset: number,
  onStatement: (stmt: BackupStatement) => void,
): void {
  let pos = 0;
  const len = text.length;

  const fail = (message: string): never => {
    const line = lineOffset + text.slice(0, pos).split("\n").length;
    throw new BackupFormatError(`Line ${line}: ${message}`);
  };
  const skipSpace = () => {
    for (;;) {
      while (pos < len && /\s/.test(text[pos]!)) pos++;
      if (text.startsWith("--", pos)) {
        const nl = text.indexOf("\n", pos);
        pos = nl < 0 ? len : nl + 1;
      } else return;
    }
  };
  const keyword = (word: string, optional = false): boolean => {
    skipSpace();
    const next = text.slice(pos, pos + word.length);
    if (next.toUpperCase() === word && !/[A-Za-z0-9_]/.test(text[pos + word.length] ?? "")) {
      pos += word.length;
      return true;
    }
    if (!optional) fail(`expected ${word}`);
    return false;
  };
  const punct = (ch: string) => {
    skipSpace();
    if (text[pos] !== ch) fail(`expected '${ch}'`);
    pos++;
  };
  const identifier = (): string => {
    skipSpace();
    if (text[pos] === '"') {
      let out = "";
      pos++;
      for (;;) {
        const end = text.indexOf('"', pos);
        if (end < 0) fail("unterminated identifier");
        out += text.slice(pos, end);
        pos = end + 1;
        if (text[pos] === '"') {
          out += '"';
          pos++;
        } else return out;
      }
    }
    const m = /[A-Za-z_][A-Za-z0-9_]*/y;
    m.lastIndex = pos;
    const found = m.exec(text);
    if (!found) fail("expected a table or column name");
    pos = m.lastIndex;
    return found![0];
  };
  const quoted = (): string => {
    // At the opening quote.
    let out = "";
    pos++;
    for (;;) {
      const end = text.indexOf("'", pos);
      if (end < 0) fail("unterminated string");
      out += text.slice(pos, end);
      pos = end + 1;
      if (text[pos] === "'") {
        out += "'";
        pos++;
      } else return out;
    }
  };
  const literal = (): Cell => {
    skipSpace();
    const ch = text[pos];
    if (ch === "'") return quoted();
    if ((ch === "X" || ch === "x") && text[pos + 1] === "'") {
      pos++;
      const hex = quoted();
      if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) fail("invalid hex value");
      return { $hex: hex.toLowerCase() };
    }
    if (keyword("NULL", true)) return null;
    const m = /-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y;
    m.lastIndex = pos;
    const found = m.exec(text);
    if (!found) fail("expected a value (NULL, a number, 'text' or X'hex')");
    pos = m.lastIndex;
    return Number(found![0]);
  };
  const list = <T>(item: () => T): T[] => {
    punct("(");
    const out: T[] = [item()];
    for (;;) {
      skipSpace();
      if (text[pos] === ",") {
        pos++;
        out.push(item());
      } else break;
    }
    punct(")");
    return out;
  };

  for (;;) {
    skipSpace();
    if (pos >= len) break;
    if (keyword("DELETE", true)) {
      keyword("FROM");
      const table = identifier();
      punct(";");
      onStatement({ kind: "delete", table });
      continue;
    }
    keyword("INSERT");
    if (keyword("OR", true)) keyword("REPLACE");
    keyword("INTO");
    const table = identifier();
    const columns = list(identifier);
    keyword("VALUES");
    const values = list(literal);
    punct(";");
    if (columns.length !== values.length)
      fail(`${columns.length} columns but ${values.length} values`);
    if (new Set(columns).size !== columns.length) fail("a column is listed twice");
    const row: Row = {};
    columns.forEach((c, i) => {
      row[c] = values[i]!;
    });
    onStatement({ kind: "insert", table, columns, row });
  }
}

/**
 * Parses a backup file into tables and rows. Accepts exactly what `buildBackupSql` writes:
 * `--` comments, `DELETE FROM <table>;` and `INSERT [OR REPLACE] INTO <table> (<columns>) VALUES
 * (<literals>);` with NULL, numbers, 'strings' and X'hex' values. Throws BackupFormatError (with
 * the line) on anything else, so a damaged or foreign file is rejected before the restore starts.
 */
export function parseBackupSql(text: string): ParsedBackup {
  const tables = new Map<string, { columns: Set<string>; rows: Row[] }>();
  const deleted: string[] = [];
  let rowCount = 0;

  parseStatementsFromText(text, 0, (stmt) => {
    if (stmt.kind === "delete") {
      deleted.push(stmt.table);
      return;
    }
    let entry = tables.get(stmt.table);
    if (!entry) tables.set(stmt.table, (entry = { columns: new Set(), rows: [] }));
    for (const c of stmt.columns) entry.columns.add(c);
    entry.rows.push(stmt.row);
    rowCount++;
  });

  // The backup's tables: every table it clears (in restore order) and every table it fills.
  const names = [...new Set([...[...deleted].reverse(), ...tables.keys()])];
  if (!names.length)
    throw new BackupFormatError("The file has no tables: is it a Freshbos backup?");
  return {
    tables: sortTablesForRestore(
      names.map((name) => {
        const entry = tables.get(name);
        return { name, columns: entry ? [...entry.columns] : [], rows: entry?.rows ?? [] };
      }),
    ),
    rowCount,
  };
}

/**
 * Streams a backup file's UTF-8 chunks statement by statement without buffering the whole file in
 * memory, accepting the exact same grammar as `parseBackupSql`.
 */
export async function parseBackupSqlStream(
  chunks: AsyncIterable<Uint8Array>,
  onStatement: (stmt: BackupStatement) => void | Promise<void>,
): Promise<void> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  type LexState =
    | "normal"
    | "single"
    | "single_end"
    | "double"
    | "double_end"
    | "minus"
    | "comment";
  let state: LexState = "normal";
  let buf = "";
  let currentLine = 1;
  let stmtStartLine = 1;

  const emitBuffer = async (text: string, lineOffset: number) => {
    const parsed: BackupStatement[] = [];
    parseStatementsFromText(text, lineOffset, (stmt) => parsed.push(stmt));
    for (const stmt of parsed) await onStatement(stmt);
  };

  const feed = async (text: string) => {
    let sliceStart = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      let reprocess = true;
      while (reprocess) {
        reprocess = false;
        if (state === "normal") {
          if (ch === "'") state = "single";
          else if (ch === '"') state = "double";
          else if (ch === "-") state = "minus";
          else if (ch === ";") {
            const piece = text.slice(sliceStart, i + 1);
            if (buf.length + piece.length > MAX_STREAM_STATEMENT_CHARS)
              throw new BackupFormatError(`Line ${stmtStartLine}: SQL statement is too large`);
            const full = buf + piece;
            buf = "";
            sliceStart = i + 1;
            const startLine = stmtStartLine;
            stmtStartLine = currentLine;
            await emitBuffer(full, startLine - 1);
          }
        } else if (state === "minus") {
          if (ch === "-") {
            state = "comment";
          } else {
            state = "normal";
            reprocess = true;
          }
        } else if (state === "comment") {
          if (ch === "\n") state = "normal";
        } else if (state === "single") {
          if (ch === "'") state = "single_end";
        } else if (state === "single_end") {
          if (ch === "'") {
            state = "single";
          } else {
            state = "normal";
            reprocess = true;
          }
        } else if (state === "double") {
          if (ch === '"') state = "double_end";
        } else if (state === "double_end") {
          if (ch === '"') {
            state = "double";
          } else {
            state = "normal";
            reprocess = true;
          }
        }
      }
      if (ch === "\n") currentLine++;
    }
    if (sliceStart < text.length) {
      const rest = text.slice(sliceStart);
      if (buf.length + rest.length > MAX_STREAM_STATEMENT_CHARS)
        throw new BackupFormatError(`Line ${stmtStartLine}: SQL statement is too large`);
      buf += rest;
    }
  };

  try {
    for await (const chunk of chunks) {
      const decoded = decoder.decode(chunk, { stream: true });
      if (decoded) await feed(decoded);
    }
    const tail = decoder.decode();
    if (tail) await feed(tail);
  } catch (err) {
    if (err instanceof BackupFormatError) throw err;
    // A chunk that couldn't be decrypted (offsite/encryption.ts) says why itself.
    if (err instanceof Error && err.name === "BackupDecryptError") throw err;
    throw new BackupFormatError("This backup file isn't valid UTF-8 text.");
  }

  const finalState = state as LexState;
  if (finalState === "single")
    throw new BackupFormatError(`Line ${stmtStartLine}: unterminated string`);
  if (finalState === "double")
    throw new BackupFormatError(`Line ${stmtStartLine}: unterminated identifier`);
  if (buf) await emitBuffer(buf, stmtStartLine - 1);
}

/** Rows per /api/admin/restore request: stays well under the 25 MB body limit. */
const BATCH_BYTES = 8 * 1024 * 1024;
const BATCH_ROWS = 1000;

function rowBytes(row: Row): number {
  let n = 16;
  for (const [k, v] of Object.entries(row)) {
    n += k.length + 8;
    if (typeof v === "string") n += v.length * 2;
    else if (v && typeof v === "object") n += v.$hex.length;
    else n += 24;
  }
  return n;
}

/**
 * Loads a parsed backup through /api/admin/restore: start (the target checks every table and
 * column), the rows in batches, then commit, which swaps the data in one transaction. Any failure
 * before commit aborts the restore and leaves the target unchanged.
 */
export async function restoreBackup(
  backup: ParsedBackup,
  post: (body: unknown) => Promise<any>,
  onProgress?: (rows: number, total: number) => void,
): Promise<{ rows: number; tables: number }> {
  const start = await post({
    step: "start",
    tables: backup.tables.map((t) => ({ name: t.name, columns: t.columns, rows: t.rows.length })),
  });
  const restoreId = start.restoreId as string;
  let sent = 0;
  try {
    for (const t of backup.tables) {
      let batch: Row[] = [];
      let size = 0;
      const flush = async () => {
        if (!batch.length) return;
        await post({ step: "rows", restoreId, table: t.name, rows: batch });
        sent += batch.length;
        onProgress?.(sent, backup.rowCount);
        batch = [];
        size = 0;
      };
      for (const row of t.rows) {
        const bytes = rowBytes(row);
        if (batch.length && (batch.length >= BATCH_ROWS || size + bytes > BATCH_BYTES))
          await flush();
        batch.push(row);
        size += bytes;
      }
      await flush();
    }
    await post({ step: "commit", restoreId });
  } catch (err) {
    await post({ step: "abort" }).catch(() => {});
    throw err;
  }
  return { rows: sent, tables: backup.tables.length };
}
