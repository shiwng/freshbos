/**
 * Agreements clients e-sign (#361). FreshBooks has no standalone contracts (it e-signs proposals
 * only); this builds on the proposal e-signature (signer name, IP address and browser) and adds
 * templates, several signers, a signing order, drawn signatures, a countersignature, reminders,
 * expiry, voiding and a signed PDF with an audit trail.
 *
 * Life of an agreement:
 * - draft: the text (rich text with merge fields such as {{client.name}}) and signers can change.
 * - Send: the merge fields are filled in and the result is frozen (`contentHtml`) with its SHA-256
 *   (`contentHash`, over agreementHashInput). Each signer gets a private link (a public_tokens row
 *   of type "agreement_signer"). With a signing order, only the first signer is emailed; each next
 *   one is emailed when the one before signs.
 * - Signing checks the frozen text still matches its fingerprint, and that the signer signs the
 *   text they were shown (the page posts the fingerprint it displayed): a changed agreement can't be
 *   signed. The signature (typed, or drawn plus the typed name), time, IP address and browser are
 *   kept, and every step is written to `agreement_events`, the audit trail.
 * - When everyone has signed: awaiting_countersign (when the business countersigns), then
 *   completed. Completing renders the signed PDF (text, signatures, audit trail page), stores it in
 *   R2 with its SHA-256, emails it to every signer, and runs the "when signed" action: send the
 *   linked invoice, or activate the linked recurring template.
 * - A signer can decline (with a reason); the business can void it; it expires on its sign-by date.
 *   The DO alarm (runAgreementsStep) expires agreements and emails reminders.
 *
 * Signer emails carry the signing link, so they go straight through the transport; the copy kept
 * in the client's email history has the link left out.
 */
import { and, asc, desc, eq, isNotNull, isNull, or } from "drizzle-orm";
import type { DatabaseClient } from "../../db/client";
import type { SqliteDatabase } from "../../db/d1-adapter";
import {
  agreementEvents,
  agreementSigners,
  agreementTemplates,
  agreements,
  clientContacts,
  clients,
  estimates,
  invoices,
  projects,
  recurringProfiles,
  sentEmails,
} from "../../db/schema";
import { inJsonArray } from "../../db/sql-lists";
import { addressLines, clientAddress } from "../../shared/address";
import { agreementTranslator } from "../../shared/agreement-i18n";
import type { AgreementTranslate } from "../../shared/agreement-i18n";
import {
  agreementHashInput,
  checkSignature,
  cleanSignerText,
  fillMergeFields,
  sha256Hex,
  signatureImageBytes,
  unknownMergeFields,
} from "../../shared/agreements";
import type {
  AgreementMergeKey,
  AgreementStatus,
  SignerStatus,
  StoredSignature,
} from "../../shared/agreements";
import { APP_NAME } from "../../shared/app-info";
import { normalizeDocumentLanguage, resolveDocumentLocale } from "../../shared/document-i18n";
import { frequencyInWords } from "../../shared/frequency-i18n";
import { invalidDateMessage, isRealIsoDate } from "../../shared/iso-date";
import {
  formatMinor,
  fromThousandths,
  moneyAmountProblem,
  moneyFractionDigits,
  parseMinor,
  storedMoney,
} from "../../shared/money";
import { richTextBlocks, sanitizeRichText } from "../../shared/rich-text";
import { isRecord } from "../app-helpers";
import type { FileStorage } from "../file-storage";
import { addDays, resumeTemplateSchedule, zonedTime } from "../recurring/recurring";
import { businessToday, loadReportBusinessInfo } from "../repositories/business-info";
import { syncInlineImageLinks } from "../repositories/files";
import { assertTransactionUnlocked } from "../repositories/lock-date";
import {
  assertInvoiceNotArchived,
  executeResourceAction,
  inTransaction,
  updateTypedResource,
} from "../repositories/resources";
import {
  getOrCreatePublicToken,
  resolvePublicToken,
  revokePublicToken,
} from "../services/auth-store";
import { loadDocumentLogo } from "../services/document-assets";
import {
  createEmailTransport,
  isEmailConfigured,
  resolveEmailTransportConfig,
  sendEmail,
} from "../services/email-service";
import { decodePngRgb, pdfImageFrom } from "../services/pdf-image";
import { perDatabase } from "../runtime/per-database";
import { generateAgreementPdfBuffer, pdfWithFonts } from "../services/pdf-service";
import {
  agreementImageDigests,
  loadAgreementPdfImages,
  storedFileExists,
  undrawableAgreementImages,
} from "./agreement-images";
import type { AgreementPdfSignature } from "../services/pdf-service";
import { getBusinessProfile } from "../settings-store";

export type AgreementRow = typeof agreements.$inferSelect;
export type SignerRow = typeof agreementSigners.$inferSelect;
export type AgreementEventRow = typeof agreementEvents.$inferSelect;
type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

export type AgreementDeps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  storage: FileStorage;
  recordEvent: RecordEvent;
  /** The app's address for signing links (APP_URL), or null when it isn't known. */
  linkBase: string | null;
};

/** Who did something: a team member, or a signer through their link. */
export type Actor = { userSourceId?: string | null; name: string; email?: string | null };
/** Where a signer's request came from, for the audit trail. */
export type RequestInfo = {
  ip: string | null;
  userAgent: string | null;
  /** Signed in the client portal rather than through the emailed link (shown in the audit trail). */
  via?: "portal";
};

/** The event detail that marks an action taken in the client portal. */
const VIA_PORTAL = "portal";

/** An error the API returns with this status. */
export class AgreementError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

const MAX_SIGNERS = 10;
const MAX_TITLE = 200;
/** Automatic reminders per signer, at most. Reminders sent by hand don't count. */
export const MAX_AUTO_REMINDERS = 5;
/** A signer is reminded by hand at most once in this time (since their invite or last reminder). */
export const MANUAL_REMINDER_COOLDOWN_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const nowIso = () => new Date().toISOString();
const newId = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export function loadAgreement(
  db: DatabaseClient,
  sourceId: string,
  opts: { includeDeleted?: boolean } = {},
): AgreementRow | undefined {
  return db
    .select()
    .from(agreements)
    .where(
      opts.includeDeleted
        ? eq(agreements.sourceId, sourceId)
        : and(eq(agreements.sourceId, sourceId), isNull(agreements.deletedAt)),
    )
    .get();
}

export function requireAgreement(db: DatabaseClient, sourceId: string): AgreementRow {
  const row = loadAgreement(db, sourceId);
  if (!row) throw new AgreementError(404, "Agreement not found");
  return row;
}

export function loadSigners(db: DatabaseClient, agreementSourceId: string): SignerRow[] {
  return db
    .select()
    .from(agreementSigners)
    .where(eq(agreementSigners.agreementSourceId, agreementSourceId))
    .orderBy(asc(agreementSigners.position))
    .all();
}

export function loadEvents(db: DatabaseClient, agreementSourceId: string): AgreementEventRow[] {
  return db
    .select()
    .from(agreementEvents)
    .where(eq(agreementEvents.agreementSourceId, agreementSourceId))
    .orderBy(asc(agreementEvents.id))
    .all();
}

function addEvent(
  db: DatabaseClient,
  ev: {
    agreementSourceId: string;
    signerSourceId?: string | null;
    action: string;
    actor?: string | null;
    email?: string | null;
    ip?: string | null;
    userAgent?: string | null;
    detail?: string | null;
    contentHash?: string | null;
  },
) {
  db.insert(agreementEvents)
    .values({
      agreementSourceId: ev.agreementSourceId,
      signerSourceId: ev.signerSourceId ?? null,
      action: ev.action,
      actor: ev.actor ?? null,
      email: ev.email ?? null,
      ip: ev.ip ?? null,
      userAgent: ev.userAgent ? ev.userAgent.slice(0, 300) : null,
      detail: ev.detail ? ev.detail.slice(0, 2000) : null,
      contentHash: ev.contentHash ?? null,
      createdAt: nowIso(),
    })
    .run();
}

function setAgreement(db: DatabaseClient, sourceId: string, values: Partial<AgreementRow>) {
  db.update(agreements)
    .set({ ...values, updatedAt: nowIso() })
    .where(eq(agreements.sourceId, sourceId))
    .run();
}

function setSigner(db: DatabaseClient, sourceId: string, values: Partial<SignerRow>) {
  db.update(agreementSigners).set(values).where(eq(agreementSigners.sourceId, sourceId)).run();
}

/** The agreement's language: its own, else the client's (as documents), else the business's. */
export function agreementLanguage(db: DatabaseClient, row: AgreementRow): string {
  const own = normalizeDocumentLanguage(row.language);
  if (own) return own;
  const client = row.clientSourceId
    ? db
        .select({ language: clients.language, pCountry: clients.pCountry })
        .from(clients)
        .where(eq(clients.sourceId, row.clientSourceId))
        .get()
    : undefined;
  return resolveDocumentLocale({
    clientLanguage: client?.language,
    clientCountry: client?.pCountry,
    businessLocale: getBusinessProfile(db).locale,
  }).language;
}

function localeFor(db: DatabaseClient, row: AgreementRow): string {
  const client = row.clientSourceId
    ? db
        .select({ language: clients.language, pCountry: clients.pCountry })
        .from(clients)
        .where(eq(clients.sourceId, row.clientSourceId))
        .get()
    : undefined;
  return resolveDocumentLocale({
    clientLanguage: row.language || client?.language,
    clientCountry: client?.pCountry,
    businessLocale: getBusinessProfile(db).locale,
  }).locale;
}

export function formatAgreementDate(locale: string, iso: string | null | undefined): string {
  if (!iso) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))));
  } catch {
    return iso.slice(0, 10);
  }
}

function formatMoney(locale: string, amount: string | null | undefined, currency: string) {
  if (amount === null || amount === undefined || String(amount).trim() === "") return "";
  // In thousandths: a KWD amount keeps its fils (#460).
  const minor = parseMinor(String(amount), 3);
  if (minor === null) return "";
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      ...moneyFractionDigits(currency),
    }).format(Number(formatMinor(minor, 3)));
  } catch {
    return `${storedMoney(formatMinor(minor, 3), currency)} ${currency}`;
  }
}

export function clientName(row: typeof clients.$inferSelect | undefined | null): string {
  if (!row) return "";
  return (
    row.organization?.trim() ||
    [row.firstName, row.lastName].filter(Boolean).join(" ").trim() ||
    row.email ||
    ""
  );
}

// ---------------------------------------------------------------------------
// Merge fields
// ---------------------------------------------------------------------------

/** The values of the merge fields for an agreement, formatted in its client's locale. */
export function mergeValues(
  db: DatabaseClient,
  row: AgreementRow,
  today: string,
): Partial<Record<AgreementMergeKey, string>> {
  const locale = localeFor(db, row);
  const profile = getBusinessProfile(db);
  const client = row.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, row.clientSourceId)).get()
    : undefined;
  const project = row.projectSourceId
    ? db.select().from(projects).where(eq(projects.sourceId, row.projectSourceId)).get()
    : undefined;
  const estimate = row.estimateSourceId
    ? db.select().from(estimates).where(eq(estimates.sourceId, row.estimateSourceId)).get()
    : undefined;
  const recurring = row.recurringProfileSourceId
    ? db
        .select()
        .from(recurringProfiles)
        .where(eq(recurringProfiles.sourceId, row.recurringProfileSourceId))
        .get()
    : undefined;
  const currency = row.currencyCode || client?.currencyCode || profile.currency || "USD";
  const businessAddress = [
    profile.address1,
    profile.address2,
    [profile.city, profile.province, profile.postalCode].filter(Boolean).join(" "),
    profile.country,
  ]
    .filter(Boolean)
    .join(", ");
  return {
    "client.name": clientName(client),
    "client.contact": [client?.firstName, client?.lastName].filter(Boolean).join(" "),
    "client.email": client?.email ?? "",
    "client.address": client ? addressLines(clientAddress(client), locale).join(", ") : "",
    "business.name": profile.name,
    "business.email": profile.email,
    "business.address": businessAddress,
    "agreement.number": row.agreementNumber,
    "agreement.title": row.title,
    "agreement.amount": formatMoney(locale, row.amount, currency),
    "agreement.effective_date": formatAgreementDate(locale, row.effectiveDate),
    "agreement.expiry_date": formatAgreementDate(locale, row.expiresOn),
    "project.name": project?.title ?? "",
    "estimate.number": estimate?.estimateNumber ?? "",
    "estimate.total": estimate
      ? formatMoney(locale, estimate.amount, estimate.currencyCode || currency)
      : "",
    "recurring.amount": recurring
      ? formatMoney(locale, recurring.amount, recurring.currencyCode || currency)
      : "",
    "recurring.frequency": frequencyInWords(
      recurring?.frequency,
      agreementLanguage(db, row),
      locale,
    ),
    today: formatAgreementDate(locale, today),
  };
}

/** The agreement as signers will see it: title and sanitised HTML with the merge fields filled. */
export function renderAgreement(db: DatabaseClient, row: AgreementRow, today?: string) {
  const day = today ?? businessToday(loadReportBusinessInfo(db));
  const values = mergeValues(db, row, day);
  // The title first, so {{agreement.title}} in the text is the filled-in title (it can't refer to
  // itself in the title).
  const title = fillMergeFields(row.title, { ...values, "agreement.title": "" }, { plain: true });
  values["agreement.title"] = title.text.trim() || row.agreementNumber;
  const body = fillMergeFields(
    sanitizeRichText(row.bodyHtml, { allowFileId: (id) => storedFileExists(db, id) }),
    values,
  );
  return {
    title: title.text.trim() || row.agreementNumber,
    html: body.text,
    empty: [...new Set([...title.empty, ...body.empty])],
    unknown: [...new Set([...title.unknown, ...body.unknown])],
  };
}

/** SHA-256 of the content: the title, the HTML and the bytes of the images it shows (#409). */
export async function computeContentHash(
  deps: Pick<AgreementDeps, "db" | "storage">,
  row: Pick<AgreementRow, "title" | "contentHtml">,
) {
  const html = row.contentHtml ?? "";
  const images = await agreementImageDigests(deps.db, deps.storage, html);
  return sha256Hex(agreementHashInput(row.title, html, images));
}

/** Whether the frozen content (and its images) still matches the fingerprint taken when sent. */
export async function contentIntact(
  deps: Pick<AgreementDeps, "db" | "storage">,
  row: AgreementRow,
): Promise<boolean> {
  if (!row.contentHash || row.contentHtml === null) return true;
  return (await computeContentHash(deps, row)) === row.contentHash;
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export type TemplateInput = { name?: unknown; title?: unknown; bodyHtml?: unknown };

function cleanTitle(value: unknown): string {
  return String(value ?? "")
    .replaceAll(/[\u0000-\u001f]/g, " ")
    .trim()
    .slice(0, MAX_TITLE);
}

export function listTemplates(db: DatabaseClient, opts: { deleted?: boolean } = {}) {
  return db
    .select()
    .from(agreementTemplates)
    .where(
      opts.deleted ? isNotNull(agreementTemplates.deletedAt) : isNull(agreementTemplates.deletedAt),
    )
    .orderBy(opts.deleted ? desc(agreementTemplates.deletedAt) : asc(agreementTemplates.name))
    .all();
}

export function saveTemplate(
  db: DatabaseClient,
  sourceId: string | null,
  input: TemplateInput,
  actor: Actor,
) {
  const now = nowIso();
  const name = cleanTitle(input.name);
  if (!name) throw new AgreementError(400, "Enter a template name.");
  const title = cleanTitle(input.title) || name;
  const bodyHtml = sanitizeRichText(input.bodyHtml ?? "", {
    allowFileId: (id) => storedFileExists(db, id),
  });
  if (sourceId) {
    const existing = db
      .select()
      .from(agreementTemplates)
      .where(and(eq(agreementTemplates.sourceId, sourceId), isNull(agreementTemplates.deletedAt)))
      .get();
    if (!existing) throw new AgreementError(404, "Template not found");
    db.update(agreementTemplates)
      .set({ name, title, bodyHtml, updatedAt: now })
      .where(eq(agreementTemplates.sourceId, sourceId))
      .run();
    syncInlineImageLinks(db, "agreement_template", sourceId, bodyHtml);
    return { ...existing, name, title, bodyHtml, updatedAt: now };
  }
  const row = {
    sourceId: newId("agt"),
    name,
    title,
    bodyHtml,
    createdBy: actor.userSourceId ?? null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  db.insert(agreementTemplates).values(row).run();
  syncInlineImageLinks(db, "agreement_template", row.sourceId, bodyHtml);
  return row;
}

export function deleteTemplate(db: DatabaseClient, sourceId: string) {
  const res = db
    .update(agreementTemplates)
    .set({ deletedAt: nowIso() })
    .where(and(eq(agreementTemplates.sourceId, sourceId), isNull(agreementTemplates.deletedAt)))
    .run() as { changes?: number; rowsAffected?: number };
  return res;
}

export function restoreTemplate(db: DatabaseClient, sourceId: string) {
  const existing = db
    .select()
    .from(agreementTemplates)
    .where(eq(agreementTemplates.sourceId, sourceId))
    .get();
  if (!existing) throw new AgreementError(404, "Template not found");
  if (existing.deletedAt === null) return existing;
  const now = nowIso();
  db.update(agreementTemplates)
    .set({ deletedAt: null, updatedAt: now })
    .where(eq(agreementTemplates.sourceId, sourceId))
    .run();
  return { ...existing, deletedAt: null, updatedAt: now };
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

export type SignerInput = {
  name?: unknown;
  email?: unknown;
  clientContactSourceId?: unknown;
};

export type AgreementInput = {
  title?: unknown;
  bodyHtml?: unknown;
  templateSourceId?: unknown;
  clientSourceId?: unknown;
  projectSourceId?: unknown;
  estimateSourceId?: unknown;
  recurringProfileSourceId?: unknown;
  invoiceSourceId?: unknown;
  onSignedSendInvoice?: unknown;
  onSignedActivateRecurring?: unknown;
  amount?: unknown;
  currencyCode?: unknown;
  effectiveDate?: unknown;
  expiresOn?: unknown;
  signingOrder?: unknown;
  requiresCountersign?: unknown;
  reminderDays?: unknown;
  language?: unknown;
  signers?: SignerInput[];
};

const optId = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null);
/** A YYYY-MM-DD date, or null when blank. A date that doesn't exist (2027-02-30) is refused. */
function optDate(v: unknown, label: string): string | null {
  if (v === null || v === undefined) return null;
  const text = String(v).trim();
  if (!text) return null;
  if (!isRealIsoDate(text))
    throw new AgreementError(
      400,
      /^\d{4}-\d{2}-\d{2}$/.test(text)
        ? `${label}: ${invalidDateMessage(text)}`
        : `${label} must be a date (YYYY-MM-DD)`,
    );
  return text;
}

type LinkTable = "clients" | "projects" | "estimates" | "invoices" | "recurringProfiles";

function exists(db: DatabaseClient, table: LinkTable, id: string) {
  const t = { clients, projects, estimates, invoices, recurringProfiles }[table];
  return Boolean(db.select({ s: t.sourceId }).from(t).where(eq(t.sourceId, id)).get());
}

/** The client a linked record belongs to (null when it has none). */
function linkedClient(
  db: DatabaseClient,
  table: Exclude<LinkTable, "clients">,
  id: string,
): string | null {
  const t = { projects, estimates, invoices, recurringProfiles }[table];
  const row = db
    .select({ clientSourceId: t.clientSourceId })
    .from(t)
    .where(eq(t.sourceId, id))
    .get();
  return row?.clientSourceId ?? null;
}

const LINKS = [
  ["projectSourceId", "projects", "project"],
  ["estimateSourceId", "estimates", "estimate"],
  ["invoiceSourceId", "invoices", "invoice"],
  ["recurringProfileSourceId", "recurringProfiles", "recurring template"],
] as const;

/**
 * Refuses links to another client's records: signing sends the linked invoice and activates the
 * linked recurring template, so they must be this client's (or have no client, as a draft invoice
 * can). An agreement with no client can't link a record that has one.
 */
function assertLinksMatchClient(
  db: DatabaseClient,
  row: Pick<
    AgreementRow,
    | "clientSourceId"
    | "projectSourceId"
    | "estimateSourceId"
    | "invoiceSourceId"
    | "recurringProfileSourceId"
  >,
) {
  for (const [key, table, label] of LINKS) {
    const id = row[key];
    if (!id) continue;
    const owner = linkedClient(db, table, id);
    if (!owner || owner === row.clientSourceId) continue;
    throw new AgreementError(
      400,
      row.clientSourceId
        ? `The linked ${label} belongs to another client. Link one of this client's.`
        : `The linked ${label} belongs to a client. Pick that client for the agreement first.`,
    );
  }
}

function nextAgreementNumber(db: DatabaseClient): string {
  const rows = db.select({ n: agreements.agreementNumber }).from(agreements).all();
  let max = 0;
  for (const r of rows) {
    const m = /(\d+)$/.exec(r.n ?? "");
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `AGR-${String(max + 1).padStart(4, "0")}`;
}

/** The fields of a draft from the request, checked. Only the keys given change. */
function draftValues(db: DatabaseClient, input: AgreementInput): Partial<AgreementRow> {
  const out: Partial<AgreementRow> = {};
  if ("title" in input) {
    const title = cleanTitle(input.title);
    if (!title) throw new AgreementError(400, "Enter an agreement title.");
    out.title = title;
  }
  if ("bodyHtml" in input)
    out.bodyHtml = sanitizeRichText(input.bodyHtml ?? "", {
      allowFileId: (id) => storedFileExists(db, id),
    });
  const links = [
    ["clientSourceId", "clients", "Client"],
    ["projectSourceId", "projects", "Project"],
    ["estimateSourceId", "estimates", "Estimate"],
    ["invoiceSourceId", "invoices", "Invoice"],
    ["recurringProfileSourceId", "recurringProfiles", "Recurring template"],
  ] as const;
  for (const [key, table, label] of links) {
    if (!(key in input)) continue;
    const id = optId(input[key]);
    if (id && !exists(db, table, id)) throw new AgreementError(400, `${label} not found`);
    out[key] = id;
  }
  if ("templateSourceId" in input) out.templateSourceId = optId(input.templateSourceId);
  if ("onSignedSendInvoice" in input) out.onSignedSendInvoice = input.onSignedSendInvoice === true;
  if ("onSignedActivateRecurring" in input)
    out.onSignedActivateRecurring = input.onSignedActivateRecurring === true;
  if ("amount" in input) {
    const raw = input.amount === null || input.amount === undefined ? "" : String(input.amount);
    if (raw.trim()) {
      const problem = moneyAmountProblem(
        raw.trim(),
        typeof input.currencyCode === "string" ? input.currencyCode : null,
      );
      if (problem) throw new AgreementError(400, `Amount: ${problem}`);
      // Checked above for the currency's decimals; kept to the fils for KWD (#460).
      const minor = parseMinor(raw.trim(), 3);
      if (minor < 0) throw new AgreementError(400, "Amount can't be negative");
      out.amount = fromThousandths(minor);
    } else out.amount = null;
  }
  if ("currencyCode" in input)
    out.currencyCode =
      typeof input.currencyCode === "string" && /^[A-Za-z]{3}$/.test(input.currencyCode.trim())
        ? input.currencyCode.trim().toUpperCase()
        : null;
  if ("effectiveDate" in input) out.effectiveDate = optDate(input.effectiveDate, "Effective date");
  if ("expiresOn" in input) out.expiresOn = optDate(input.expiresOn, "Sign-by date");
  if ("signingOrder" in input) out.signingOrder = input.signingOrder === true;
  if ("requiresCountersign" in input) out.requiresCountersign = input.requiresCountersign === true;
  if ("reminderDays" in input) {
    const n = Number(input.reminderDays);
    out.reminderDays =
      input.reminderDays === null || input.reminderDays === "" || !Number.isFinite(n) || n <= 0
        ? null
        : Math.min(30, Math.max(1, Math.round(n)));
  }
  if ("language" in input) out.language = normalizeDocumentLanguage(input.language);
  return out;
}

function replaceSigners(db: DatabaseClient, agreementSourceId: string, input: SignerInput[]) {
  if (input.length > MAX_SIGNERS)
    throw new AgreementError(400, `An agreement can have up to ${MAX_SIGNERS} signers.`);
  const rows = input.map((s, i) => {
    const email = String(s.email ?? "")
      .trim()
      .toLowerCase()
      .slice(0, 254);
    const name = cleanSignerText(s.name);
    if (!name) throw new AgreementError(400, `Signer ${i + 1} needs a name.`);
    if (!EMAIL_RE.test(email))
      throw new AgreementError(400, `Signer ${i + 1} needs a valid email address.`);
    const contact = optId(s.clientContactSourceId);
    return {
      sourceId: newId("ags"),
      agreementSourceId,
      position: i + 1,
      name,
      email,
      clientContactSourceId: contact,
      status: "pending" as SignerStatus,
    };
  });
  const emails = rows.map((r) => r.email);
  if (new Set(emails).size !== emails.length)
    throw new AgreementError(400, "Each signer needs a different email address.");
  db.delete(agreementSigners)
    .where(eq(agreementSigners.agreementSourceId, agreementSourceId))
    .run();
  for (const row of rows) db.insert(agreementSigners).values(row).run();
}

/** The client's contacts and main email as suggested signers. */
export function suggestedSigners(db: DatabaseClient, clientSourceId: string) {
  const client = db.select().from(clients).where(eq(clients.sourceId, clientSourceId)).get();
  if (!client) return [];
  const out: Array<{ name: string; email: string; clientContactSourceId: string | null }> = [];
  if (client.email)
    out.push({
      name: [client.firstName, client.lastName].filter(Boolean).join(" ") || clientName(client),
      email: client.email.toLowerCase(),
      clientContactSourceId: null,
    });
  for (const c of db
    .select()
    .from(clientContacts)
    .where(eq(clientContacts.clientSourceId, clientSourceId))
    .all()) {
    if (!c.email || out.some((o) => o.email === c.email!.toLowerCase())) continue;
    out.push({
      name: [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email,
      email: c.email.toLowerCase(),
      clientContactSourceId: c.sourceId,
    });
  }
  return out;
}

export function createAgreement(db: DatabaseClient, input: AgreementInput, actor: Actor) {
  const template = optId(input.templateSourceId)
    ? db
        .select()
        .from(agreementTemplates)
        .where(
          and(
            eq(agreementTemplates.sourceId, optId(input.templateSourceId)!),
            isNull(agreementTemplates.deletedAt),
          ),
        )
        .get()
    : undefined;
  if (optId(input.templateSourceId) && !template)
    throw new AgreementError(400, "Template not found");
  const values = draftValues(db, {
    ...input,
    title: input.title !== undefined ? input.title : template?.title,
    bodyHtml: input.bodyHtml ?? template?.bodyHtml ?? "",
  });
  if (!values.title) throw new AgreementError(400, "Enter an agreement title.");
  const title = values.title;
  assertLinksMatchClient(db, {
    clientSourceId: values.clientSourceId ?? null,
    projectSourceId: values.projectSourceId ?? null,
    estimateSourceId: values.estimateSourceId ?? null,
    invoiceSourceId: values.invoiceSourceId ?? null,
    recurringProfileSourceId: values.recurringProfileSourceId ?? null,
  });
  const now = nowIso();
  const sourceId = newId("agr");
  // One transaction: a request that fails (a bad signer) saves nothing and takes no number.
  return inTransaction(db, () => {
    db.insert(agreements)
      .values({
        ...values,
        sourceId,
        agreementNumber: nextAgreementNumber(db),
        title,
        bodyHtml: values.bodyHtml ?? "",
        status: "draft",
        createdBy: actor.userSourceId ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    if (input.signers) replaceSigners(db, sourceId, input.signers);
    syncInlineImageLinks(db, "agreement", sourceId, values.bodyHtml);
    addEvent(db, { agreementSourceId: sourceId, action: "created", actor: actor.name });
    return requireAgreement(db, sourceId);
  });
}

export function updateAgreement(
  db: DatabaseClient,
  sourceId: string,
  input: AgreementInput,
): AgreementRow {
  const row = requireAgreement(db, sourceId);
  if (row.status !== "draft")
    throw new AgreementError(
      409,
      "A sent agreement can't be changed. Void it and send a new one instead.",
    );
  const values = draftValues(db, input);
  assertLinksMatchClient(db, { ...row, ...values });
  return inTransaction(db, () => {
    setAgreement(db, sourceId, values);
    if (input.signers) replaceSigners(db, sourceId, input.signers);
    const saved = requireAgreement(db, sourceId);
    syncInlineImageLinks(db, "agreement", sourceId, saved.bodyHtml);
    return saved;
  });
}

/** Deletes a draft, or an agreement that's over (voided, declined, expired). Signed ones stay. */
export function deleteAgreement(
  { db, sqlite }: Pick<AgreementDeps, "db" | "sqlite">,
  sourceId: string,
) {
  const row = requireAgreement(db, sourceId);
  if (row.status === "sent" || row.status === "awaiting_countersign" || row.status === "completed")
    throw new AgreementError(
      409,
      row.status === "completed"
        ? "A signed agreement can't be deleted."
        : "Void the agreement before deleting it.",
    );
  setAgreement(db, sourceId, { deletedAt: nowIso() });
  for (const s of loadSigners(db, sourceId))
    revokePublicToken(sqlite, "agreement_signer", s.sourceId);
}

/**
 * Restores a soft-deleted agreement. Deleting only allows draft, voided, declined or expired
 * agreements and revokes their signers' public tokens; restoring clears `deletedAt` without
 * re-enabling revoked links (a restored draft generates fresh signing links when sent).
 */
export function restoreAgreement(db: DatabaseClient, sourceId: string): AgreementRow {
  const row = loadAgreement(db, sourceId, { includeDeleted: true });
  if (!row) throw new AgreementError(404, "Agreement not found");
  if (row.deletedAt !== null) setAgreement(db, sourceId, { deletedAt: null });
  return requireAgreement(db, sourceId);
}

/** A new draft with the same text, links and signers (for one that was voided, declined or expired). */
export function duplicateAgreement(db: DatabaseClient, sourceId: string, actor: Actor) {
  const row = requireAgreement(db, sourceId);
  // Sending fills in the title's merge fields; the title as written is kept on the "frozen" event.
  const frozen = loadEvents(db, sourceId).find((e) => e.action === "frozen");
  return createAgreement(
    db,
    {
      title: frozen?.detail ?? row.title,
      bodyHtml: row.bodyHtml,
      templateSourceId: null,
      clientSourceId: row.clientSourceId,
      projectSourceId: row.projectSourceId,
      estimateSourceId: row.estimateSourceId,
      recurringProfileSourceId: row.recurringProfileSourceId,
      invoiceSourceId: row.invoiceSourceId,
      onSignedSendInvoice: row.onSignedSendInvoice,
      onSignedActivateRecurring: row.onSignedActivateRecurring,
      amount: row.amount,
      currencyCode: row.currencyCode,
      effectiveDate: row.effectiveDate,
      signingOrder: row.signingOrder,
      requiresCountersign: row.requiresCountersign,
      reminderDays: row.reminderDays,
      language: row.language,
      signers: loadSigners(db, sourceId).map((s) => ({
        name: s.name,
        email: s.email,
        clientContactSourceId: s.clientContactSourceId,
      })),
    },
    actor,
  );
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

function businessName(db: DatabaseClient) {
  return getBusinessProfile(db).name || APP_NAME;
}

function requireEmail(deps: AgreementDeps) {
  if (!isEmailConfigured(deps.db))
    throw new AgreementError(
      400,
      "Set up email first (Settings → Email): signers get their signing link by email.",
    );
  if (!deps.linkBase)
    throw new AgreementError(
      503,
      "Set APP_URL first: the email links to your Freshbos address, and it isn't known yet.",
    );
}

export function signerLink(deps: AgreementDeps, signer: SignerRow): string {
  const token = getOrCreatePublicToken(deps.sqlite, "agreement_signer", signer.sourceId);
  return `${deps.linkBase ?? ""}/sign/${encodeURIComponent(token)}`;
}

type SignerEmailKind = "invite" | "reminder" | "completed" | "voided";

const INTERRUPTED_COMPLETION_DETAIL =
  "Error: interrupted while sending; not resent in case it went out";

/** Deterministic sent_emails source_id for the automatic at-most-once completion email (#928). */
export function completionEmailSourceId(agreementSourceId: string, signerSourceId: string) {
  return `email-agreement-completed-${agreementSourceId}-${signerSourceId}`;
}

export type CompletionEmailInfo = {
  status: "sent" | "failed" | "sending";
  sentAt: string | null;
  detail: string | null;
};

/** Manual completion-email resends in flight, per database handle (`${agreement}:${signer}`). */
const resendingCompletion = perDatabase(() => new Set<string>());

function isCompletionInFlight(
  db: DatabaseClient,
  agreementSourceId: string,
  signerSourceId: string,
): boolean {
  return (
    finishingByDb.get(db)?.has(agreementSourceId) === true ||
    resendingCompletion(db).has(`${agreementSourceId}:${signerSourceId}`)
  );
}

function loadCompletionEmailRows(db: DatabaseClient, agreementSourceId: string) {
  return db
    .select({
      id: sentEmails.id,
      sourceId: sentEmails.sourceId,
      toEmail: sentEmails.toEmail,
      status: sentEmails.status,
      sentAt: sentEmails.sentAt,
      rawJson: sentEmails.rawJson,
    })
    .from(sentEmails)
    .where(
      and(eq(sentEmails.entityType, "agreement"), eq(sentEmails.entitySourceId, agreementSourceId)),
    )
    .orderBy(asc(sentEmails.id))
    .all()
    .filter((r) => isRecord(r.rawJson) && r.rawJson.kind === "completed");
}

function matchesCompletionRow(
  row: { sourceId: string | null; toEmail: string | null; rawJson: unknown },
  agreementSourceId: string,
  signer: Pick<SignerRow, "sourceId" | "email">,
): boolean {
  if (row.sourceId === completionEmailSourceId(agreementSourceId, signer.sourceId)) return true;
  const raw = isRecord(row.rawJson) ? row.rawJson : null;
  if (raw && typeof raw.signer_source_id === "string")
    return raw.signer_source_id === signer.sourceId;
  return (row.toEmail ?? "").toLowerCase() === signer.email.toLowerCase();
}

/**
 * Latest completion-email status per signer for an agreement (#934). A row left in "sending" when
 * no send is in flight was cut off mid-send and is reported as failed so staff can choose to resend.
 */
export function completionEmailStatuses(
  db: DatabaseClient,
  agreementSourceId: string,
  signers: Array<Pick<SignerRow, "sourceId" | "email">>,
): Map<string, CompletionEmailInfo> {
  const rows = loadCompletionEmailRows(db, agreementSourceId);
  const out = new Map<string, CompletionEmailInfo>();
  if (rows.length === 0) return out;
  for (const signer of signers) {
    let latest: (typeof rows)[number] | undefined;
    for (const r of rows) {
      if (matchesCompletionRow(r, agreementSourceId, signer)) latest = r;
    }
    if (!latest) continue;
    const rawDetail =
      isRecord(latest.rawJson) && typeof latest.rawJson.delivery_detail === "string"
        ? latest.rawJson.delivery_detail
        : null;
    if (latest.status === "sending") {
      out.set(
        signer.sourceId,
        isCompletionInFlight(db, agreementSourceId, signer.sourceId)
          ? { status: "sending", sentAt: latest.sentAt ?? null, detail: rawDetail }
          : {
              status: "failed",
              sentAt: latest.sentAt ?? null,
              detail: INTERRUPTED_COMPLETION_DETAIL,
            },
      );
    } else if (latest.status === "sent") {
      out.set(signer.sourceId, {
        status: "sent",
        sentAt: latest.sentAt ?? null,
        detail: rawDetail,
      });
    } else {
      out.set(signer.sourceId, {
        status: "failed",
        sentAt: latest.sentAt ?? null,
        detail: rawDetail,
      });
    }
  }
  return out;
}

/**
 * Emails one signer. Invites and reminders carry their signing link, so they go straight through
 * the transport and the stored copy leaves the link out. Returns whether it was delivered and any
 * delivery error message.
 */
async function emailSigner(
  deps: AgreementDeps,
  row: AgreementRow,
  signer: SignerRow,
  kind: SignerEmailKind,
  attachment?: { filename: string; bytes: Uint8Array },
  opts: { manualResend?: boolean } = {},
): Promise<{ delivered: boolean; error: string | null }> {
  const config = resolveEmailTransportConfig(deps.db);
  const transport = createEmailTransport(config);
  if (!transport || !config.from) return { delivered: false, error: "Email is not configured" };
  const language = agreementLanguage(deps.db, row);
  const t = agreementTranslator(language);
  const locale = localeFor(deps.db, row);
  const business = businessName(deps.db);
  const title = row.title;
  const first = signer.name.split(/\s+/)[0] ?? "";
  const subjectKey = {
    invite: "emailInviteSubject",
    reminder: "emailReminderSubject",
    completed: "emailCompletedSubject",
    voided: "emailVoidedSubject",
  } as const;
  const introKey = {
    invite: "emailInviteIntro",
    reminder: "emailReminderIntro",
    completed: "emailCompletedIntro",
    voided: "emailVoidedIntro",
  } as const;
  const withLink = kind === "invite" || kind === "reminder";
  const compose = (link: string) =>
    [
      first ? t("emailGreeting", { name: first }) : t("emailGreetingNoName"),
      t(introKey[kind], { business, title }),
      ...(withLink ? [`${t("emailLink")}\n${link}`] : []),
      ...(withLink && row.expiresOn
        ? [t("emailSignBy", { date: formatAgreementDate(locale, row.expiresOn) })]
        : []),
      ...(withLink ? [t("emailLinkPrivate")] : []),
      business,
    ].join("\n\n");
  const subject = t(subjectKey[kind], { title, business }).replaceAll(/\s+/g, " ").slice(0, 300);
  // The automatic completion email goes out at most once per signer (#910, #928): finishing a
  // signed agreement is retried from the alarm, so its copy in the email history is written, as
  // "sending", before the send, under a deterministic key for this agreement and signer. A retry
  // that finds it sends nothing; one left "sending" was cut off mid-send and may have gone out, so
  // it is marked failed, not resent. A staff-initiated manual resend (#934) writes its own new
  // history row and leaves the automatic idempotency row intact.
  const autoOnce = kind === "completed" && !opts.manualResend;
  const preRecord = kind === "completed";
  const emailSourceId = autoOnce
    ? completionEmailSourceId(row.sourceId, signer.sourceId)
    : `email-${crypto.randomUUID()}`;
  const record = (status: "sending" | "sent" | "failed", detail: string) => {
    const sentAt = nowIso();
    return {
      status,
      sentAt,
      rawJson: {
        id: emailSourceId,
        entity_type: "agreement",
        kind,
        ...(kind === "completed" ? { signer_source_id: signer.sourceId } : {}),
        ...(opts.manualResend ? { manual_resend: true } : {}),
        status,
        sent_at: sentAt,
        provider: transport.provider,
        delivery_detail: detail,
      },
    };
  };
  const values = {
    sourceId: emailSourceId,
    clientSourceId: row.clientSourceId,
    entityType: "agreement",
    entitySourceId: row.sourceId,
    toEmail: signer.email,
    ccEmail: null,
    subject,
    body: compose("[private signing link, not stored]"),
  };
  if (autoOnce) {
    const earlier = deps.db
      .select({ status: sentEmails.status })
      .from(sentEmails)
      .where(eq(sentEmails.sourceId, emailSourceId))
      .get();
    if (earlier) {
      if (earlier.status === "sending")
        deps.db
          .update(sentEmails)
          .set(record("failed", INTERRUPTED_COMPLETION_DETAIL))
          .where(eq(sentEmails.sourceId, emailSourceId))
          .run();
      return { delivered: earlier.status === "sent", error: null };
    }
  }
  if (preRecord) {
    deps.db
      .insert(sentEmails)
      .values({ ...values, ...record("sending", `Sending via ${transport.label}`) })
      .run();
  }
  let status: "sent" | "failed" = "sent";
  let errorMessage: string | null = null;
  try {
    await transport.send({
      from: config.from,
      fromName: config.fromName,
      replyTo: config.replyTo,
      to: [signer.email],
      cc: [],
      subject,
      body: compose(withLink ? signerLink(deps, signer) : ""),
      ...(attachment
        ? {
            fileAttachments: [
              {
                filename: attachment.filename,
                mediaType: "application/pdf",
                buffer: Buffer.from(attachment.bytes),
              },
            ],
          }
        : {}),
    });
  } catch (err) {
    status = "failed";
    errorMessage = err instanceof Error ? err.message : String(err);
  }
  const result = record(
    status,
    status === "sent" ? `Delivered via ${transport.label}` : `Error: ${errorMessage}`,
  );
  if (preRecord)
    deps.db.update(sentEmails).set(result).where(eq(sentEmails.sourceId, emailSourceId)).run();
  else
    deps.db
      .insert(sentEmails)
      .values({ ...values, ...result })
      .run();
  return { delivered: status === "sent", error: errorMessage };
}

/** Emails a signer their link and marks them sent (also used for the next signer in order). */
async function inviteSigner(deps: AgreementDeps, row: AgreementRow, signer: SignerRow) {
  const at = nowIso();
  setSigner(deps.db, signer.sourceId, { status: "sent", sentAt: at });
  const { delivered } = await emailSigner(deps, row, { ...signer, status: "sent" }, "invite");
  addEvent(deps.db, {
    agreementSourceId: row.sourceId,
    signerSourceId: signer.sourceId,
    action: delivered ? "sent" : "send_failed",
    actor: signer.name,
    email: signer.email,
  });
  return delivered;
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/** Sends a draft: fills the merge fields, freezes the text with its SHA-256 and emails the signers. */
export async function sendAgreement(deps: AgreementDeps, sourceId: string, actor: Actor) {
  const { db } = deps;
  const row = requireAgreement(db, sourceId);
  if (row.status !== "draft") throw new AgreementError(409, "This agreement was already sent.");
  if (!cleanTitle(row.title)) throw new AgreementError(400, "Enter an agreement title.");
  const signers = loadSigners(db, sourceId);
  if (signers.length === 0) throw new AgreementError(400, "Add at least one signer first.");
  const today = businessToday(loadReportBusinessInfo(db));
  if (row.expiresOn && row.expiresOn < today)
    throw new AgreementError(400, "The sign-by date has passed. Pick a later date.");
  if (row.onSignedSendInvoice && !row.invoiceSourceId)
    throw new AgreementError(400, "Pick the invoice to send when the agreement is signed.");
  if (row.onSignedActivateRecurring && !row.recurringProfileSourceId)
    throw new AgreementError(400, "Pick the recurring template to activate when it's signed.");
  assertLinksMatchClient(db, row);
  const rendered = renderAgreement(db, row, today);
  if (rendered.unknown.length)
    throw new AgreementError(
      400,
      `Unknown merge field${rendered.unknown.length === 1 ? "" : "s"}: ${rendered.unknown.map((k) => `{{${k}}}`).join(", ")}`,
    );
  if (richTextBlocks(rendered.html).length === 0)
    throw new AgreementError(400, "Write the agreement first.");
  const undrawable = await undrawableAgreementImages(db, deps.storage, rendered.html);
  if (undrawable.length)
    throw new AgreementError(
      400,
      `The signed PDF can only show PNG and JPEG images. Replace ${undrawable.map((n) => `"${n}"`).join(", ")} with a PNG or JPEG.`,
      "unsupported_image",
    );
  requireEmail(deps);

  const contentHash = await computeContentHash(deps, {
    title: rendered.title,
    contentHtml: rendered.html,
  });
  const sentAt = nowIso();
  setAgreement(db, sourceId, {
    status: "sent",
    title: rendered.title,
    contentHtml: rendered.html,
    contentHash,
    sentAt,
    language: agreementLanguage(db, row),
  });
  addEvent(db, {
    agreementSourceId: sourceId,
    action: "frozen",
    actor: actor.name,
    // The title as written, merge fields and all, so Duplicate starts from it again.
    detail: row.title,
    contentHash,
  });
  for (const s of signers)
    setSigner(db, s.sourceId, { status: row.signingOrder ? "waiting" : "pending" });
  const sent = requireAgreement(db, sourceId);
  const first = row.signingOrder ? signers.slice(0, 1) : signers;
  let delivered = 0;
  for (const s of first) if (await inviteSigner(deps, sent, s)) delivered++;
  deps.recordEvent("agreements.sent", "agreements", {
    userSourceId: actor.userSourceId ?? null,
    sourceId,
    agreementNumber: row.agreementNumber,
    clientSourceId: row.clientSourceId,
    signers: signers.length,
    contentHash,
  });
  return { agreement: requireAgreement(db, sourceId), delivered, emailed: first.length };
}

/** The signers whose turn it is (all unsigned ones, or the next in order). */
function currentSigners(row: AgreementRow, signers: SignerRow[]): SignerRow[] {
  const open = signers.filter((s) => s.status !== "signed");
  if (!row.signingOrder) return open;
  return open.slice(0, 1);
}

/** Emails a reminder to the signers whose turn it is (by hand from the app, or the alarm). */
export async function remindSigners(
  deps: AgreementDeps,
  sourceId: string,
  actor: Actor | null,
  opts: { signerSourceId?: string | null; automatic?: boolean; now?: Date } = {},
) {
  const row = requireAgreement(deps.db, sourceId);
  if (row.status !== "sent")
    throw new AgreementError(409, "Only a sent agreement can be reminded.");
  if (!opts.automatic) requireEmail(deps);
  const due = currentSigners(row, loadSigners(deps.db, sourceId)).filter(
    (s) =>
      (s.status === "sent" || s.status === "viewed") &&
      (!opts.signerSourceId || s.sourceId === opts.signerSourceId),
  );
  const now = opts.now ?? new Date();
  // By hand: not again within the cooldown of the invite or the last reminder, so a double click
  // (or a script) doesn't email the signer over and over.
  const recent = (s: SignerRow) => {
    const last = Math.max(Date.parse(s.remindedAt ?? "") || 0, Date.parse(s.sentAt ?? "") || 0);
    return now.getTime() - last < MANUAL_REMINDER_COOLDOWN_MS;
  };
  const toRemind = opts.automatic ? due : due.filter((s) => !recent(s));
  if (!opts.automatic && due.length > 0 && toRemind.length === 0)
    throw new AgreementError(
      429,
      "A reminder or the invite went out less than an hour ago. Try again later.",
      "reminder_too_soon",
    );
  let reminded = 0;
  for (const s of toRemind) {
    const { delivered: ok } = await emailSigner(deps, row, s, "reminder");
    setSigner(deps.db, s.sourceId, {
      remindedAt: now.toISOString(),
      // Only automatic reminders count towards MAX_AUTO_REMINDERS.
      reminderCount: opts.automatic ? s.reminderCount + 1 : s.reminderCount,
    });
    addEvent(deps.db, {
      agreementSourceId: sourceId,
      signerSourceId: s.sourceId,
      action: ok ? "reminded" : "remind_failed",
      actor: actor?.name ?? "System",
      email: s.email,
    });
    if (ok) reminded++;
  }
  deps.recordEvent("agreements.reminded", "agreements", {
    userSourceId: actor?.userSourceId ?? null,
    sourceId,
    reminded,
    automatic: Boolean(opts.automatic),
  });
  return { reminded };
}

export async function voidAgreement(
  deps: AgreementDeps,
  sourceId: string,
  actor: Actor,
  reason: string | null,
) {
  const row = requireAgreement(deps.db, sourceId);
  if (row.status !== "sent" && row.status !== "awaiting_countersign")
    throw new AgreementError(409, "Only an agreement out for signature can be voided.");
  const cleanReason = reason
    ? reason
        .replaceAll(/[\u0000-\u001f]/g, " ")
        .trim()
        .slice(0, 500)
    : null;
  setAgreement(deps.db, sourceId, {
    status: "voided",
    voidedAt: nowIso(),
    voidReason: cleanReason,
  });
  addEvent(deps.db, {
    agreementSourceId: sourceId,
    action: "voided",
    actor: actor.name,
    detail: cleanReason,
  });
  const voided = requireAgreement(deps.db, sourceId);
  for (const s of loadSigners(deps.db, sourceId)) {
    if (s.status === "pending" || s.status === "waiting") continue;
    await emailSigner(deps, voided, s, "voided");
  }
  deps.recordEvent("agreements.voided", "agreements", {
    userSourceId: actor.userSourceId ?? null,
    sourceId,
    reason: cleanReason,
  });
  return voided;
}

// ---------------------------------------------------------------------------
// Signers (public, through their link)
// ---------------------------------------------------------------------------

export function signerForToken(deps: AgreementDeps, token: string) {
  const signerId = resolvePublicToken(deps.sqlite, "agreement_signer", token);
  if (!signerId) throw new AgreementError(404, "Agreement not found");
  const signer = deps.db
    .select()
    .from(agreementSigners)
    .where(eq(agreementSigners.sourceId, signerId))
    .get();
  const row = signer ? loadAgreement(deps.db, signer.agreementSourceId) : undefined;
  if (!signer || !row || row.status === "draft")
    throw new AgreementError(404, "Agreement not found");
  return { signer, row };
}

/** Expires an agreement whose sign-by date passed (also done by the alarm). Returns the row. */
function expireIfDue(deps: AgreementDeps, row: AgreementRow): AgreementRow {
  if (row.status !== "sent" || !row.expiresOn) return row;
  const today = businessToday(loadReportBusinessInfo(deps.db));
  if (row.expiresOn >= today) return row;
  setAgreement(deps.db, row.sourceId, { status: "expired", expiredAt: nowIso() });
  addEvent(deps.db, { agreementSourceId: row.sourceId, action: "expired", actor: "System" });
  deps.recordEvent("agreements.expired", "agreements", { sourceId: row.sourceId });
  return requireAgreement(deps.db, row.sourceId);
}

/** Whether it's this signer's turn: unsigned, and with a signing order, everyone before signed. */
function isTurn(row: AgreementRow, signers: SignerRow[], signer: SignerRow) {
  if (signer.status === "signed" || signer.status === "declined") return false;
  if (!row.signingOrder) return true;
  return signers.filter((s) => s.position < signer.position).every((s) => s.status === "signed");
}

/** What the signing page shows. */
export async function publicAgreement(deps: AgreementDeps, token: string) {
  const found = signerForToken(deps, token);
  const row = expireIfDue(deps, found.row);
  const signers = loadSigners(deps.db, row.sourceId);
  const me = signers.find((s) => s.sourceId === found.signer.sourceId)!;
  const profile = getBusinessProfile(deps.db);
  const client = row.clientSourceId
    ? deps.db.select().from(clients).where(eq(clients.sourceId, row.clientSourceId)).get()
    : undefined;
  const intact = await contentIntact(deps, row);
  const countersign = isRecord(row.countersignJson) ? row.countersignJson : null;
  return {
    agreement: {
      number: row.agreementNumber,
      title: row.title,
      contentHtml: row.contentHtml ?? "",
      contentHash: row.contentHash,
      status: row.status as AgreementStatus,
      effectiveDate: row.effectiveDate,
      expiresOn: row.expiresOn,
      completedAt: row.completedAt,
      signingOrder: row.signingOrder,
      requiresCountersign: row.requiresCountersign,
      language: agreementLanguage(deps.db, row),
      locale: localeFor(deps.db, row),
      clientName: clientName(client) || null,
      intact,
      hasSignedPdf: Boolean(row.signedPdfKey),
      countersignedBy: countersign ? String(countersign.name ?? "") : null,
    },
    business: {
      name: profile.name,
      email: profile.email,
      phone: profile.phone,
      address: [profile.address1, profile.city, profile.country].filter(Boolean).join(", "),
    },
    signers: signers.map((s) => ({
      position: s.position,
      name: s.name,
      status: s.status as SignerStatus,
      signedAt: s.signedAt,
      isYou: s.sourceId === me.sourceId,
    })),
    you: {
      name: me.name,
      status: me.status as SignerStatus,
      signedAt: me.signedAt,
      canSign: row.status === "sent" && intact && isTurn(row, signers, me),
      yourTurn: isTurn(row, signers, me),
    },
  };
}

/** The signer opened their link: noted once in the audit trail. */
export function markViewed(deps: AgreementDeps, token: string, req: RequestInfo) {
  const { signer, row } = signerForToken(deps, token);
  if (signer.viewedAt || row.status !== "sent") return;
  setSigner(deps.db, signer.sourceId, {
    viewedAt: nowIso(),
    status: signer.status === "sent" ? "viewed" : signer.status,
  });
  addEvent(deps.db, {
    agreementSourceId: row.sourceId,
    signerSourceId: signer.sourceId,
    action: "viewed",
    actor: signer.name,
    email: signer.email,
    ip: req.ip,
    userAgent: req.userAgent,
    detail: req.via === "portal" ? VIA_PORTAL : null,
  });
  deps.recordEvent("agreements.viewed", "public-portal", {
    sourceId: row.sourceId,
    signer: signer.name,
  });
}

/** Fewest dark pixels, and the smallest width or height of the inked area, of a drawn signature. */
const MIN_INK_PIXELS = 40;
/**
 * Largest drawn signature accepted: the signature pad (src/client/components/signature-pad.tsx)
 * always sends 600×160, and these leave room for that to grow.
 */
const MAX_SIGNATURE_WIDTH = 1200;
const MAX_SIGNATURE_HEIGHT = 400;

/** Width and height from a PNG's IHDR, which must be its first chunk; null when it isn't a PNG. */
function pngHeaderSize(bytes: Uint8Array): { width: number; height: number } | null {
  const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || SIG.some((v, i) => bytes[i] !== v)) return null;
  if (String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]) !== "IHDR") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}
const MIN_INK_EXTENT = 20;

/**
 * Whether a drawn signature's PNG has a real mark on it: a blank, near-blank or tiny image (a 1×1
 * PNG sent straight to the API) is refused. The signature pad checks this too, but only in the
 * browser.
 */
export async function drawnSignatureHasInk(image: string | undefined | null): Promise<boolean> {
  const bytes = signatureImageBytes(image);
  if (!bytes) return false;
  // Read from the header, before anything is inflated: a few kilobytes of PNG can claim millions of
  // pixels, and decoding one holds tens of megabytes.
  const size = pngHeaderSize(bytes);
  if (!size || size.width > MAX_SIGNATURE_WIDTH || size.height > MAX_SIGNATURE_HEIGHT) return false;
  const decoded = await decodePngRgb(bytes).catch(() => null);
  if (!decoded) return false;
  const { width, height, rgb } = decoded;
  let ink = 0;
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      // Dark enough to be ink on the white page (luma below about 60%).
      if (rgb[o] * 0.299 + rgb[o + 1] * 0.587 + rgb[o + 2] * 0.114 >= 160) continue;
      ink++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (ink < MIN_INK_PIXELS) return false;
  return Math.max(maxX - minX + 1, maxY - minY + 1) >= MIN_INK_EXTENT;
}

/** checkSignature, plus a drawn signature must have ink on it. Throws a 400 otherwise. */
async function checkSignatureWithInk(signature: unknown): Promise<{ signature: StoredSignature }> {
  const checked = checkSignature(signature);
  if (!checked.ok) throw new AgreementError(400, checked.error, "signature_invalid");
  if (checked.signature.type === "drawn" && !(await drawnSignatureHasInk(checked.signature.image)))
    throw new AgreementError(
      400,
      "The drawn signature is blank or too small. Draw your signature, or type your name instead.",
      "signature_invalid",
    );
  return checked;
}

/** Refuses to sign a changed agreement, or one signed as other text than what was shown. */
async function assertSignable(deps: AgreementDeps, row: AgreementRow, shownHash: unknown) {
  if (!(await contentIntact(deps, row)))
    throw new AgreementError(
      409,
      "This agreement changed after it was sent, so it can't be signed.",
      "content_changed",
    );
  if (typeof shownHash === "string" && shownHash && shownHash !== row.contentHash)
    throw new AgreementError(
      409,
      "This agreement changed after it was sent, so it can't be signed.",
      "content_changed",
    );
}

export async function signAsSigner(
  deps: AgreementDeps,
  token: string,
  input: { signature: unknown; consent?: unknown; contentHash?: unknown },
  req: RequestInfo,
) {
  const found = signerForToken(deps, token);
  const row = expireIfDue(deps, found.row);
  if (row.status !== "sent")
    throw new AgreementError(409, "This agreement can no longer be signed.", row.status);
  const signers = loadSigners(deps.db, row.sourceId);
  const signer = signers.find((s) => s.sourceId === found.signer.sourceId)!;
  if (signer.status === "signed") throw new AgreementError(409, "You already signed it.", "signed");
  if (!isTurn(row, signers, signer))
    throw new AgreementError(409, "Another signer signs first.", "not_your_turn");
  if (input.consent !== true)
    throw new AgreementError(400, "Agree to sign electronically first.", "consent_required");
  const checked = await checkSignatureWithInk(input.signature);
  await assertSignable(deps, row, input.contentHash);

  // The checks above wait (decoding the drawing, hashing the images), so another submission may
  // have signed meanwhile. Checked again and written with no wait in between, in one transaction:
  // two submissions at once record one signature.
  const signedAt = nowIso();
  inTransaction(deps.db, () => {
    const current = requireAgreement(deps.db, row.sourceId);
    const latest = loadSigners(deps.db, row.sourceId);
    const me = latest.find((s) => s.sourceId === signer.sourceId);
    if (current.status !== "sent" || !me)
      throw new AgreementError(409, "This agreement can no longer be signed.", current.status);
    if (me.status === "signed") throw new AgreementError(409, "You already signed it.", "signed");
    if (!isTurn(current, latest, me))
      throw new AgreementError(409, "Another signer signs first.", "not_your_turn");
    setSigner(deps.db, signer.sourceId, {
      status: "signed",
      signatureJson: checked.signature,
      signedAt,
      ip: req.ip,
      userAgent: req.userAgent ? req.userAgent.slice(0, 300) : null,
      viewedAt: me.viewedAt ?? signedAt,
    });
    addEvent(deps.db, {
      agreementSourceId: row.sourceId,
      signerSourceId: signer.sourceId,
      action: "signed",
      actor: checked.signature.text,
      email: signer.email,
      ip: req.ip,
      userAgent: req.userAgent,
      // "typed" or "drawn", then "portal" when signed in the client portal.
      detail:
        req.via === "portal" ? `${checked.signature.type} ${VIA_PORTAL}` : checked.signature.type,
      contentHash: row.contentHash,
    });
  });
  deps.recordEvent("agreements.signed", "public-portal", {
    sourceId: row.sourceId,
    agreementNumber: row.agreementNumber,
    clientSourceId: row.clientSourceId,
    signerSourceId: signer.sourceId,
    signer: checked.signature.text,
    signatureType: checked.signature.type,
  });
  await advance(deps, row.sourceId);
  return { signedAt };
}

/** After a signature: emails the next signer in order, or moves on when everyone signed. */
async function advance(deps: AgreementDeps, sourceId: string) {
  const row = requireAgreement(deps.db, sourceId);
  const signers = loadSigners(deps.db, sourceId);
  const open = signers.filter((s) => s.status !== "signed");
  if (open.length > 0) {
    const next = open[0];
    if (row.signingOrder && next.status === "waiting") await inviteSigner(deps, row, next);
    return;
  }
  if (row.requiresCountersign) {
    setAgreement(deps.db, sourceId, { status: "awaiting_countersign" });
    addEvent(deps.db, { agreementSourceId: sourceId, action: "awaiting_countersign" });
    deps.recordEvent("agreements.awaiting_countersign", "agreements", {
      sourceId,
      agreementNumber: row.agreementNumber,
      clientSourceId: row.clientSourceId,
    });
    return;
  }
  await completeAgreement(deps, sourceId);
}

export async function declineAsSigner(
  deps: AgreementDeps,
  token: string,
  reason: unknown,
  req: RequestInfo,
) {
  const found = signerForToken(deps, token);
  const row = expireIfDue(deps, found.row);
  if (row.status !== "sent")
    throw new AgreementError(409, "This agreement can no longer be declined.");
  if (found.signer.status === "signed") throw new AgreementError(409, "You already signed it.");
  // Signing order: a later signer can't decline (and so end the agreement for everyone) before
  // their turn, the same rule as signing.
  const signers = loadSigners(deps.db, row.sourceId);
  const signer = signers.find((s) => s.sourceId === found.signer.sourceId) ?? found.signer;
  if (!isTurn(row, signers, signer))
    throw new AgreementError(409, "Another signer signs first.", "not_your_turn");
  const why =
    typeof reason === "string"
      ? reason
          .replaceAll(/[\u0000-\u0008\u000b-\u001f]/g, " ")
          .trim()
          .slice(0, 1000)
      : "";
  const at = nowIso();
  setSigner(deps.db, found.signer.sourceId, {
    status: "declined",
    declineReason: why || null,
    ip: req.ip,
    userAgent: req.userAgent ? req.userAgent.slice(0, 300) : null,
  });
  setAgreement(deps.db, row.sourceId, { status: "declined", declinedAt: at });
  addEvent(deps.db, {
    agreementSourceId: row.sourceId,
    signerSourceId: found.signer.sourceId,
    action: "declined",
    actor: found.signer.name,
    email: found.signer.email,
    ip: req.ip,
    userAgent: req.userAgent,
    detail: why || null,
  });
  deps.recordEvent("agreements.declined", "public-portal", {
    sourceId: row.sourceId,
    agreementNumber: row.agreementNumber,
    clientSourceId: row.clientSourceId,
    signerSourceId: found.signer.sourceId,
    signer: found.signer.name,
    reason: why || null,
  });
}

// ---------------------------------------------------------------------------
// Countersigning and completing
// ---------------------------------------------------------------------------

export async function countersign(
  deps: AgreementDeps,
  sourceId: string,
  actor: Actor,
  input: { signature: unknown; consent?: unknown; contentHash?: unknown },
  req: RequestInfo,
) {
  const row = requireAgreement(deps.db, sourceId);
  if (row.status !== "awaiting_countersign")
    throw new AgreementError(409, "This agreement isn't waiting for a countersignature.");
  if (input.consent !== true)
    throw new AgreementError(400, "Agree to sign electronically first.", "consent_required");
  const checked = await checkSignatureWithInk(input.signature);
  await assertSignable(deps, row, input.contentHash);
  // Checked again after the waits above, with no wait before the write: one countersignature.
  const current = requireAgreement(deps.db, sourceId);
  if (current.status !== "awaiting_countersign")
    throw new AgreementError(409, "This agreement isn't waiting for a countersignature.");
  const signedAt = nowIso();
  setAgreement(deps.db, sourceId, {
    countersignJson: {
      name: checked.signature.text,
      signature: checked.signature,
      userSourceId: actor.userSourceId ?? null,
      email: actor.email ?? null,
      signedAt,
      ip: req.ip,
      userAgent: req.userAgent ? req.userAgent.slice(0, 300) : null,
    },
  });
  addEvent(deps.db, {
    agreementSourceId: sourceId,
    action: "countersigned",
    actor: checked.signature.text,
    email: actor.email ?? null,
    ip: req.ip,
    userAgent: req.userAgent,
    detail: checked.signature.type,
    contentHash: row.contentHash,
  });
  deps.recordEvent("agreements.countersigned", "agreements", {
    userSourceId: actor.userSourceId ?? null,
    sourceId,
  });
  await completeAgreement(deps, sourceId, { countersignerEmail: actor.email ?? null });
  return requireAgreement(deps.db, sourceId);
}

export function signedPdfKey(sourceId: string) {
  return `agreements/${sourceId}/signed.pdf`;
}

/** The audit trail as lines for the PDF and the app, in the agreement's language. */
export function auditTrail(
  db: DatabaseClient,
  row: AgreementRow,
  t: AgreementTranslate = agreementTranslator(agreementLanguage(db, row)),
) {
  const method = (d: string | null) =>
    d?.split(" ")[0] === "drawn" ? t("methodDrawn") : t("methodTyped");
  // Signed or opened in the client portal rather than through the emailed link.
  const inPortal = (ev: { action: string; detail: string | null }) =>
    (ev.action === "signed" || ev.action === "viewed") &&
    (ev.detail ?? "").split(" ").includes(VIA_PORTAL);
  const lines: Array<{ at: string; text: string; details: string }> = [];
  for (const ev of loadEvents(db, row.sourceId)) {
    const name = ev.actor ?? "";
    const email = ev.email ?? "";
    let text: string | null = null;
    switch (ev.action) {
      case "created":
        text = t("eventCreated", { name });
        break;
      case "sent":
        text = t("eventSent", { name, email });
        break;
      case "viewed":
        text = t("eventViewed", { name });
        break;
      case "signed":
        text = t("eventSigned", { name, method: method(ev.detail) });
        break;
      case "declined":
        text = t("eventDeclined", { name });
        break;
      case "reminded":
        text = t("eventReminded", { email });
        break;
      case "awaiting_countersign":
        text = t("eventAwaitingCountersign");
        break;
      case "countersigned":
        text = t("eventCountersigned", { name, method: method(ev.detail) });
        break;
      case "completed":
        text = t("eventCompleted");
        break;
      case "voided":
        text = t("eventVoided", { name });
        break;
      case "expired":
        text = t("eventExpired");
        break;
      default:
        text = null;
    }
    if (!text) continue;
    const details = [
      inPortal(ev) ? t("viaPortal") : "",
      ev.ip ? `IP ${ev.ip}` : "",
      ev.userAgent ?? "",
    ]
      .filter(Boolean)
      .join(" · ");
    lines.push({ at: ev.createdAt, text, details });
  }
  return lines;
}

async function pdfSignature(
  s: { name: string; email?: string | null; signedAt: string | null },
  signature: StoredSignature | null,
): Promise<AgreementPdfSignature> {
  const bytes = signature?.type === "drawn" ? signatureImageBytes(signature.image) : null;
  return {
    name: s.name,
    email: s.email ?? null,
    signedAt: s.signedAt,
    type: signature?.type ?? null,
    text: signature?.text ?? null,
    image: bytes ? await pdfImageFrom(bytes).catch(() => null) : null,
  };
}

function storedSignature(v: unknown): StoredSignature | null {
  if (!isRecord(v)) return null;
  const type = v.type === "drawn" ? "drawn" : v.type === "typed" ? "typed" : null;
  if (!type) return null;
  return {
    type,
    text: String(v.text ?? ""),
    ...(typeof v.image === "string" ? { image: v.image } : {}),
  };
}

/** The agreement as a PDF (signed or not yet): text, signatures so far, audit trail. */
/**
 * The agreement as a PDF: its text, each signature and the audit trail. `forSigner` is the PDF one
 * signer downloads from their link before the agreement is completed: like the signing page, it
 * shows the other signers' names and when they signed, not their emails or signatures, and no audit
 * trail (emails, IP addresses, browsers). The completed PDF goes to every signer whole.
 */
export async function renderAgreementPdf(
  deps: Pick<AgreementDeps, "db" | "storage">,
  row: AgreementRow,
  opts: { forSigner?: string } = {},
) {
  const { db } = deps;
  const redact = opts.forSigner !== undefined;
  const signers = loadSigners(db, row.sourceId);
  const client = row.clientSourceId
    ? db.select().from(clients).where(eq(clients.sourceId, row.clientSourceId)).get()
    : undefined;
  const cs = isRecord(row.countersignJson) ? row.countersignJson : null;
  const rendered =
    row.contentHtml !== null
      ? { title: row.title, html: row.contentHtml }
      : renderAgreement(db, row);
  const input: Parameters<typeof generateAgreementPdfBuffer>[1] = {
    sourceId: row.sourceId,
    number: row.agreementNumber,
    title: rendered.title,
    contentHtml: rendered.html,
    contentHash: row.contentHash,
    language: agreementLanguage(db, row),
    clientName: clientName(client) || null,
    effectiveDate: row.effectiveDate,
    signers: await Promise.all(
      signers.map((s) =>
        redact && s.sourceId !== opts.forSigner
          ? pdfSignature({ name: s.name, email: null, signedAt: s.signedAt }, null)
          : pdfSignature(s, storedSignature(s.signatureJson)),
      ),
    ),
    countersign: cs
      ? await pdfSignature(
          {
            name: String(cs.name ?? ""),
            email: !redact && typeof cs.email === "string" ? cs.email : null,
            signedAt: String(cs.signedAt ?? ""),
          },
          redact ? null : storedSignature(cs.signature),
        )
      : null,
    events: redact ? [] : auditTrail(db, row),
    images: await loadAgreementPdfImages(db, deps.storage, rendered.html, row.sourceId),
  };
  const logo = await loadDocumentLogo(db, deps.storage).catch(() => null);
  const bytes = await pdfWithFonts(() => generateAgreementPdfBuffer(db, input, { logo }));
  if (!bytes) throw new AgreementError(500, "The PDF couldn't be made.");
  return new Uint8Array(bytes);
}

/**
 * The PDF's file name in the agreement's language ("Contrat-AGR-0042-signe.pdf"), as plain ASCII
 * (accents dropped); a language without Latin letters falls back to English.
 */
export function pdfFilename(row: AgreementRow, signed: boolean) {
  const at = agreementTranslator(row.language);
  const ascii = (text: string) =>
    text
      .normalize("NFD")
      .replaceAll(/[^A-Za-z0-9-]/g, "")
      .replaceAll(/^-+|-+$/g, "");
  const word = ascii(at("agreement")) || "Agreement";
  const suffix = ascii(at("fileSigned")) || "signed";
  const number = ascii(row.agreementNumber ?? "");
  return `${word}-${number}${signed ? `-${suffix}` : ""}.pdf`;
}

/**
 * Everyone signed: marks the agreement completed, then finishes it (finishAgreement): renders and
 * stores the signed PDF with its SHA-256, emails it to every signer, and runs the "when signed"
 * action. The signatures are already saved, so a failure while finishing (a storage error, the
 * Worker stopping mid-render) never loses them or fails the signer's request: the agreement stays
 * completed with that work pending, and the DO alarm (runAgreementsStep) tries again (#897).
 */
export async function completeAgreement(
  deps: AgreementDeps,
  sourceId: string,
  opts: { countersignerEmail?: string | null } = {},
) {
  const { db } = deps;
  const completedAt = nowIso();
  setAgreement(db, sourceId, { status: "completed", completedAt });
  addEvent(db, { agreementSourceId: sourceId, action: "completed", actor: "System" });
  try {
    await finishAgreement(deps, sourceId, opts);
  } catch (err) {
    console.error(`[${APP_NAME}] Finishing a signed agreement failed; it will be retried`, err);
  }
}

/**
 * A completed agreement whose signed PDF, emails or "when signed" action haven't all happened:
 * no stored PDF yet, or no result recorded for the action (set last, once everything ran).
 */
export function finishPending(
  row: Pick<AgreementRow, "status" | "signedPdfKey" | "signedPdfHash" | "onSignedResult">,
) {
  return (
    row.status === "completed" &&
    (!row.signedPdfKey || !row.signedPdfHash || row.onSignedResult === null)
  );
}

/**
 * Agreements being finished right now, by database handle (one business's), so the alarm and a
 * request don't overlap.
 */
const finishingByDb = new WeakMap<DatabaseClient, Set<string>>();

/**
 * Runs what's left of completing an agreement, each part once: the signed PDF (skipped when it's
 * already stored), then the completion emails and the "when signed" action, whose result is
 * recorded last. Throws when the PDF can't be made or stored, leaving the agreement pending.
 * Returns false when there was nothing to do (or another call is already doing it).
 */
export async function finishAgreement(
  deps: AgreementDeps,
  sourceId: string,
  opts: { countersignerEmail?: string | null } = {},
): Promise<boolean> {
  const { db } = deps;
  let finishing = finishingByDb.get(db);
  if (!finishing) finishingByDb.set(db, (finishing = new Set()));
  if (finishing.has(sourceId)) return false;
  const row = loadAgreement(db, sourceId);
  if (!row || row.deletedAt || !finishPending(row)) return false;
  finishing.add(sourceId);
  try {
    let bytes: Uint8Array;
    let pdfHash: string;
    if (row.signedPdfKey && row.signedPdfHash) {
      bytes = await signedPdf(deps, row);
      pdfHash = row.signedPdfHash;
    } else {
      bytes = await renderAgreementPdf(deps, row);
      const key = signedPdfKey(sourceId);
      await deps.storage.put(key, bytes, "application/pdf");
      pdfHash = await sha256Hex(bytes);
      setAgreement(db, sourceId, { signedPdfKey: key, signedPdfHash: pdfHash });
    }
    const done = requireAgreement(db, sourceId);
    if (done.onSignedResult !== null) return true;
    for (const s of loadSigners(db, sourceId))
      await emailSigner(deps, done, s, "completed", {
        filename: pdfFilename(done, true),
        bytes,
      });
    const result = await runOnSignedActions(deps, done);
    setAgreement(db, sourceId, { onSignedResult: result });
    deps.recordEvent("agreements.completed", "agreements", {
      sourceId,
      agreementNumber: done.agreementNumber,
      clientSourceId: done.clientSourceId,
      signedPdfHash: pdfHash,
      onSigned: result,
      // The owner who countersigned, last, knows: they aren't emailed that it's signed.
      countersignerEmail: opts.countersignerEmail ?? null,
    });
    return true;
  } finally {
    finishing.delete(sourceId);
  }
}

/** "When signed": send the linked invoice, or activate the linked recurring template. */
async function runOnSignedActions(deps: AgreementDeps, row: AgreementRow) {
  const out: Record<string, unknown> = {};
  if (row.onSignedSendInvoice && row.invoiceSourceId) {
    const inv = deps.db
      .select()
      .from(invoices)
      .where(eq(invoices.sourceId, row.invoiceSourceId))
      .get();
    const draft = inv
      ? [inv.status, inv.v3Status, inv.displayStatus].some(
          (s) => String(s ?? "").toLowerCase() === "draft",
        )
      : false;
    if (!inv || Number(inv.visibilityState ?? 0) === 1)
      out.invoice = { ok: false, error: "The invoice no longer exists." };
    else if (inv.clientSourceId && inv.clientSourceId !== row.clientSourceId)
      out.invoice = { ok: false, error: "The invoice belongs to another client." };
    else if (!draft) out.invoice = { ok: false, error: "The invoice was already sent." };
    else {
      try {
        assertTransactionUnlocked(deps.db, "invoices", inv.sourceId);
        assertInvoiceNotArchived(deps.db, inv.sourceId);
        await sendEmail(deps.db, {
          entityType: "invoice",
          entitySourceId: inv.sourceId,
          clientSourceId: inv.clientSourceId,
          attachPdf: true,
        });
        await executeResourceAction(deps.db, "invoices", inv.sourceId, "mark_sent", {});
        out.invoice = { ok: true, invoiceSourceId: inv.sourceId };
        deps.recordEvent("agreements.invoice_sent", "agreements", {
          sourceId: row.sourceId,
          invoiceSourceId: inv.sourceId,
        });
      } catch (err) {
        out.invoice = {
          ok: false,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        };
      }
    }
  }
  if (row.onSignedActivateRecurring && row.recurringProfileSourceId) {
    const before = deps.db
      .select()
      .from(recurringProfiles)
      .where(eq(recurringProfiles.sourceId, row.recurringProfileSourceId))
      .get();
    if (!before || Number(before.visibilityState ?? 0) === 1)
      out.recurring = { ok: false, error: "The recurring template no longer exists." };
    else if (before.clientSourceId && before.clientSourceId !== row.clientSourceId)
      out.recurring = { ok: false, error: "The recurring template belongs to another client." };
    else {
      try {
        updateTypedResource(deps.db, "recurringProfiles", before.sourceId, { status: "active" });
        resumeTemplateSchedule(deps.db, before.sourceId, before);
        out.recurring = { ok: true, recurringProfileSourceId: before.sourceId };
        deps.recordEvent("agreements.recurring_activated", "agreements", {
          sourceId: row.sourceId,
          recurringProfileSourceId: before.sourceId,
        });
      } catch (err) {
        out.recurring = {
          ok: false,
          error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        };
      }
    }
  }
  return out;
}

/**
 * The signed PDF from storage, checked against the SHA-256 taken when it was made: a stored file
 * that changed is refused. A missing one is made again, but only stored and served when it's the
 * same file: the SHA-256 proves what was signed, so it's never replaced.
 */
export async function signedPdf(deps: AgreementDeps, row: AgreementRow): Promise<Uint8Array> {
  if (row.status === "completed" && (!row.signedPdfKey || !row.signedPdfHash)) {
    // Signed by everyone, but the PDF wasn't stored (#897): finish the agreement now.
    await finishAgreement(deps, row.sourceId).catch((err) =>
      console.error(`[${APP_NAME}] Finishing a signed agreement failed`, err),
    );
    row = requireAgreement(deps.db, row.sourceId);
    if (!row.signedPdfKey || !row.signedPdfHash)
      throw new AgreementError(
        503,
        "The signed PDF is still being made. Try again in a few minutes.",
        "pdf_pending",
      );
  }
  if (row.status !== "completed" || !row.signedPdfKey || !row.signedPdfHash)
    throw new AgreementError(404, "This agreement hasn't been signed by everyone yet.");
  const stored = await deps.storage.get(row.signedPdfKey);
  if (!stored) {
    const bytes = await renderAgreementPdf(deps, row);
    if ((await sha256Hex(bytes)) !== row.signedPdfHash)
      throw new AgreementError(
        409,
        "The signed PDF is missing from file storage, and a new one wouldn't be the same file. It can be put back from a backup. The copy emailed to the signers is the signed one, and the agreement's page still shows what was signed, by whom and when.",
        "pdf_missing",
      );
    await deps.storage.put(row.signedPdfKey, bytes, "application/pdf");
    return bytes;
  }
  const bytes =
    stored.body instanceof Uint8Array
      ? stored.body
      : new Uint8Array(await new Response(stored.body).arrayBuffer());
  if ((await sha256Hex(bytes)) !== row.signedPdfHash)
    throw new AgreementError(
      409,
      "The stored signed PDF doesn't match its fingerprint, so it isn't served.",
      "pdf_changed",
    );
  return bytes;
}

/**
 * Resends the signed-agreement email to one signer whose completion email failed or was
 * interrupted (#934). Staff trigger this by hand; the automatic alarm never retries a failed
 * completion email (#928).
 */
export async function resendCompletionEmail(
  deps: AgreementDeps,
  sourceId: string,
  signerSourceId: string,
  actor: Actor,
) {
  const { db } = deps;
  const row = requireAgreement(db, sourceId);
  if (row.status !== "completed")
    throw new AgreementError(
      409,
      "Only a completed agreement's signed copy can be resent.",
      "not_completed",
    );
  const signer = loadSigners(db, sourceId).find((s) => s.sourceId === signerSourceId);
  if (!signer) throw new AgreementError(404, "Signer not found on this agreement.");
  if (isCompletionInFlight(db, sourceId, signer.sourceId))
    throw new AgreementError(
      409,
      "A signed copy is already being sent to this signer.",
      "completion_sending",
    );
  const matching = loadCompletionEmailRows(db, sourceId).filter((r) =>
    matchesCompletionRow(r, sourceId, signer),
  );
  const latest = matching[matching.length - 1];
  if (!latest)
    throw new AgreementError(
      409,
      "The signed copy email hasn't been sent for this signer yet.",
      "completion_not_attempted",
    );
  if (latest.status === "sent")
    throw new AgreementError(
      409,
      "This signer already received the signed copy email.",
      "completion_already_sent",
    );
  if (!isEmailConfigured(db))
    throw new AgreementError(
      400,
      "Set up email first (Settings → Email) before resending the signed copy.",
    );

  const key = `${sourceId}:${signer.sourceId}`;
  const inflight = resendingCompletion(db);
  if (inflight.has(key))
    throw new AgreementError(
      409,
      "A signed copy is already being sent to this signer.",
      "completion_sending",
    );
  inflight.add(key);
  try {
    const bytes = await signedPdf(deps, row);
    const current = requireAgreement(db, sourceId);
    // An attempt left in "sending" was interrupted before the alarm ran: mark it failed now so the
    // history stays chronological and the alarm won't overwrite it later.
    if (latest.status === "sending" && latest.sourceId) {
      const existingRaw = isRecord(latest.rawJson) ? latest.rawJson : {};
      const failedAt = nowIso();
      db.update(sentEmails)
        .set({
          status: "failed",
          sentAt: failedAt,
          rawJson: {
            ...existingRaw,
            status: "failed",
            sent_at: failedAt,
            delivery_detail: INTERRUPTED_COMPLETION_DETAIL,
          },
        })
        .where(eq(sentEmails.sourceId, latest.sourceId))
        .run();
    }
    const result = await emailSigner(
      deps,
      current,
      signer,
      "completed",
      { filename: pdfFilename(current, true), bytes },
      { manualResend: true },
    );
    addEvent(db, {
      agreementSourceId: sourceId,
      signerSourceId: signer.sourceId,
      action: result.delivered ? "completion_resent" : "completion_resend_failed",
      actor: actor.name,
      email: signer.email,
      detail: result.error,
    });
    deps.recordEvent(
      result.delivered ? "agreements.completion_resent" : "agreements.completion_resend_failed",
      "agreements",
      {
        userSourceId: actor.userSourceId ?? null,
        sourceId,
        agreementNumber: current.agreementNumber,
        clientSourceId: current.clientSourceId,
        signerSourceId: signer.sourceId,
        signer: signer.name,
        email: signer.email,
        delivered: result.delivered,
      },
    );
    if (!result.delivered)
      throw new AgreementError(
        502,
        result.error
          ? `Signed copy email failed: ${result.error}`
          : "Signed copy email could not be sent.",
        "email_delivery_failed",
      );
    return { agreement: current, signer, delivered: true as const };
  } finally {
    inflight.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Background: expiry and reminders (the Durable Object alarm)
// ---------------------------------------------------------------------------

function reminderDueAt(row: AgreementRow, s: SignerRow): number | null {
  if (!row.reminderDays || s.reminderCount >= MAX_AUTO_REMINDERS) return null;
  const last = Date.parse(s.remindedAt ?? s.sentAt ?? "");
  return Number.isFinite(last) ? last + row.reminderDays * DAY_MS : null;
}

/**
 * When an agreement expires: midnight at the start of the day after its sign-by date, in the
 * business's timezone (the same day expireIfDue goes by).
 */
export function expiryAt(row: Pick<AgreementRow, "expiresOn">, timeZone: string): number | null {
  if (!row.expiresOn || !isRealIsoDate(row.expiresOn)) return null;
  return zonedTime(addDays(row.expiresOn, 1), timeZone, 0);
}

/**
 * A due time that has already passed when the step ran is tried again this much later, never at
 * once: the alarm must not fire again immediately and spin.
 */
export const AGREEMENTS_RETRY_MS = 5 * 60 * 1000;

/**
 * When the next expiry or reminder is due (epoch ms), or null. Never before `now`: something
 * already due is `now`, or `now + retryMs` (the step passes AGREEMENTS_RETRY_MS for what it
 * couldn't do, so the alarm doesn't fire again straight away).
 */
export function agreementsPendingAt(
  db: DatabaseClient,
  now: number = Date.now(),
  retryMs = 0,
): number | null {
  // A completed agreement still missing its signed PDF, emails or action is due now (#897).
  if (unfinishedAgreements(db).length > 0) return now + retryMs;
  const timeZone = loadReportBusinessInfo(db).timezone;
  const open = db
    .select()
    .from(agreements)
    .where(and(eq(agreements.status, "sent"), isNull(agreements.deletedAt)))
    .all();
  if (open.length === 0) return null;
  let next: number | null = null;
  const consider = (t: number | null) => {
    if (t !== null && (next === null || t < next)) next = t;
  };
  const signers = db
    .select()
    .from(agreementSigners)
    .where(
      inJsonArray(
        agreementSigners.agreementSourceId,
        open.map((r) => r.sourceId),
      ),
    )
    .all();
  for (const row of open) {
    consider(expiryAt(row, timeZone));
    for (const s of currentSigners(
      row,
      signers
        .filter((x) => x.agreementSourceId === row.sourceId)
        .sort((a, b) => a.position - b.position),
    ))
      if (s.status === "sent" || s.status === "viewed") consider(reminderDueAt(row, s));
  }
  if (next === null) return null;
  return next > now ? next : now + retryMs;
}

/** Completed agreements whose finishing (signed PDF, emails, "when signed" action) is pending. */
function unfinishedAgreements(db: DatabaseClient): AgreementRow[] {
  return db
    .select()
    .from(agreements)
    .where(
      and(
        eq(agreements.status, "completed"),
        isNull(agreements.deletedAt),
        or(
          isNull(agreements.signedPdfKey),
          isNull(agreements.signedPdfHash),
          isNull(agreements.onSignedResult),
        ),
      ),
    )
    .all();
}

/**
 * Finishes completed agreements whose signed PDF, emails or action failed (#897), expires
 * agreements past their sign-by date and emails due reminders. Never throws.
 */
export async function runAgreementsStep(
  deps: AgreementDeps,
  now: Date = new Date(),
): Promise<number | null> {
  try {
    for (const row of unfinishedAgreements(deps.db))
      await finishAgreement(deps, row.sourceId).catch((err) =>
        console.warn(`[${APP_NAME}] Finishing a signed agreement failed; will retry`, err),
      );
  } catch (err) {
    console.error(`[${APP_NAME}] Finishing signed agreements failed`, err);
  }
  try {
    const open = deps.db
      .select()
      .from(agreements)
      .where(and(eq(agreements.status, "sent"), isNull(agreements.deletedAt)))
      .all();
    for (const row of open) {
      const current = expireIfDue(deps, row);
      if (current.status !== "sent" || !current.reminderDays) continue;
      const due = currentSigners(current, loadSigners(deps.db, current.sourceId)).filter((s) => {
        const at = reminderDueAt(current, s);
        return (s.status === "sent" || s.status === "viewed") && at !== null && at <= now.getTime();
      });
      for (const s of due)
        await remindSigners(deps, current.sourceId, null, {
          signerSourceId: s.sourceId,
          automatic: true,
          now,
        }).catch((err) => console.warn(`[${APP_NAME}] Agreement reminder failed`, err));
    }
  } catch (err) {
    console.error(`[${APP_NAME}] Agreements step failed`, err);
  }
  try {
    // After the step, anything still due waits AGREEMENTS_RETRY_MS rather than firing again now.
    return agreementsPendingAt(deps.db, Math.max(now.getTime(), Date.now()), AGREEMENTS_RETRY_MS);
  } catch {
    return null;
  }
}
