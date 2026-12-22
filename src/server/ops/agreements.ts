/**
 * Agreements (#361): the app's API (/api/agreements, Estimates module; see api-permissions.ts) and
 * the signing page's public API (/api/public/agreements/:token, by each signer's private link,
 * rate limited per IP). The work is in src/server/agreements/agreements.ts.
 */
import { desc, eq, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { agreementSigners, agreements, clients, recurringProfiles } from "../../db/schema";
import { isRecord } from "../app-helpers";
import {
  AgreementError,
  auditTrail,
  completionEmailStatuses,
  contentIntact,
  countersign,
  createAgreement,
  declineAsSigner,
  deleteAgreement,
  deleteTemplate,
  duplicateAgreement,
  listTemplates,
  loadAgreement,
  loadEvents,
  loadSigners,
  markViewed,
  pdfFilename,
  publicAgreement,
  remindSigners,
  renderAgreement,
  renderAgreementPdf,
  requireAgreement,
  resendCompletionEmail,
  restoreAgreement,
  restoreTemplate,
  saveTemplate,
  sendAgreement,
  signAsSigner,
  signedPdf,
  signerForToken,
  suggestedSigners,
  updateAgreement,
  voidAgreement,
} from "../agreements/agreements";
import type { Actor, AgreementDeps, AgreementInput, AgreementRow } from "../agreements/agreements";
import { readAgreementImage } from "../agreements/agreement-images";
import { richTextFileIds } from "../../shared/rich-text";
import { assertInlineImagesAllowed } from "./inline-images";
import { publicRateLimit } from "./public-shared";
import type { BinaryResult } from "./public";
import { assertClientRefsVisible, canSeeClient } from "./record-scope";
import { emailLinkBase } from "./session";
import { mayRead, requirePermission, sessionOf, stringOrNull } from "./domain-shared";
import { assertEmailHourlyLimit } from "./domain-activity";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

function deps(ctx: OpContext): AgreementDeps {
  return {
    db: ctx.db,
    sqlite: ctx.sqlite,
    storage: ctx.storage,
    recordEvent: ctx.services.recordEvent,
    linkBase: emailLinkBase(ctx.env, ctx.request, false),
  };
}

function actor(ctx: OpContext): Actor {
  const auth = sessionOf(ctx);
  return {
    userSourceId: auth.userSourceId,
    name: auth.member.fullName || auth.member.email,
    email: auth.member.email,
  };
}

function req(ctx: OpContext) {
  return { ip: ctx.request.clientIp || null, userAgent: ctx.request.userAgent };
}

/** Runs agreement work, turning its errors into API errors. */
async function run<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AgreementError)
      throw new OpError(err.status, err.message, err.code ? { code: err.code } : undefined);
    throw err;
  }
}

/** An agreement the member may see (members who see only some clients see only theirs). */
function visible(ctx: OpContext, sourceId: string): AgreementRow {
  const row = (() => {
    try {
      return requireAgreement(ctx.db, sourceId);
    } catch {
      throw new OpError(404, "Agreement not found");
    }
  })();
  if (row.clientSourceId && !canSeeClient(ctx, row.clientSourceId))
    throw new OpError(404, "Agreement not found");
  return row;
}

const Id = z.string().min(1).max(200);
const SignerSchema = z.object({
  name: z.unknown().optional(),
  email: z.unknown().optional(),
  clientContactSourceId: z.unknown().optional(),
});
export const AgreementBody = z
  .object({
    title: z.unknown().optional(),
    bodyHtml: z.unknown().optional(),
    templateSourceId: z.unknown().optional(),
    clientSourceId: z.unknown().optional(),
    projectSourceId: z.unknown().optional(),
    estimateSourceId: z.unknown().optional(),
    recurringProfileSourceId: z.unknown().optional(),
    invoiceSourceId: z.unknown().optional(),
    onSignedSendInvoice: z.unknown().optional(),
    onSignedActivateRecurring: z.unknown().optional(),
    amount: z.unknown().optional(),
    currencyCode: z.unknown().optional(),
    effectiveDate: z.unknown().optional(),
    expiresOn: z.unknown().optional(),
    signingOrder: z.unknown().optional(),
    requiresCountersign: z.unknown().optional(),
    reminderDays: z.unknown().optional(),
    language: z.unknown().optional(),
    signers: z.array(SignerSchema).max(10).optional(),
  })
  .strip();

/** The body as the service reads it: only the keys that were sent. */
function input(body: z.infer<typeof AgreementBody>): AgreementInput {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) if (v !== undefined) out[k] = v;
  return out as AgreementInput;
}

/** An agreement for the app: its fields, signers (no links), and whether its text is intact. */
async function detail(ctx: OpContext, row: AgreementRow) {
  const rawSigners = loadSigners(ctx.db, row.sourceId);
  const completionEmails = completionEmailStatuses(ctx.db, row.sourceId, rawSigners);
  const signers = rawSigners.map((s) => ({
    sourceId: s.sourceId,
    position: s.position,
    name: s.name,
    email: s.email,
    clientContactSourceId: s.clientContactSourceId,
    status: s.status,
    signedAt: s.signedAt,
    viewedAt: s.viewedAt,
    sentAt: s.sentAt,
    remindedAt: s.remindedAt,
    reminderCount: s.reminderCount,
    declineReason: s.declineReason,
    signature: isRecord(s.signatureJson)
      ? {
          type: s.signatureJson.type,
          text: s.signatureJson.text,
          image: s.signatureJson.image ?? null,
        }
      : null,
    ip: s.ip,
    userAgent: s.userAgent,
    completionEmail: completionEmails.get(s.sourceId) ?? null,
  }));
  // The preview fills in the linked records' details: not for a member who can't open them.
  const preview =
    row.status === "draft" && !linkedRecordsReadable(ctx, row as unknown as Record<string, unknown>)
      ? renderAgreement(ctx.db, row)
      : null;
  const client = row.clientSourceId
    ? ctx.db.select().from(clients).where(eq(clients.sourceId, row.clientSourceId)).get()
    : undefined;
  return {
    ...row,
    clientName: client
      ? client.organization ||
        [client.firstName, client.lastName].filter(Boolean).join(" ") ||
        client.email
      : null,
    signers,
    intact: await contentIntact(ctx, row),
    preview: preview
      ? { title: preview.title, html: preview.html, empty: preview.empty, unknown: preview.unknown }
      : null,
    events: loadEvents(ctx.db, row.sourceId),
    trail: auditTrail(ctx.db, row),
  };
}

// ---------------------------------------------------------------------------
// The app
// ---------------------------------------------------------------------------

export const ListInput = z.object({
  status: z.string().max(40).optional(),
  clientSourceId: z.string().max(200).optional(),
  deleted: z.boolean().optional(),
  // The agreements linked to a record, for the links back from its page.
  estimateSourceId: z.string().max(200).optional(),
  invoiceSourceId: z.string().max(200).optional(),
  recurringProfileSourceId: z.string().max(200).optional(),
  projectSourceId: z.string().max(200).optional(),
});

/**
 * GET /api/agreements: every agreement, newest first, with its signers' progress. Filters:
 * ?status=, ?clientSourceId=, ?deleted=1, and the linked record (?estimateSourceId=,
 * ?invoiceSourceId=, ?recurringProfileSourceId=, ?projectSourceId=).
 */
export const list = defineOp({
  access: "session",
  input: ListInput,
  run: (ctx, filters) => {
    const { status, clientSourceId, deleted } = filters;
    const linkKeys = [
      "estimateSourceId",
      "invoiceSourceId",
      "recurringProfileSourceId",
      "projectSourceId",
    ] as const;
    const rows = ctx.db
      .select()
      .from(agreements)
      .where(deleted ? isNotNull(agreements.deletedAt) : isNull(agreements.deletedAt))
      .orderBy(deleted ? desc(agreements.deletedAt) : desc(agreements.createdAt))
      .all()
      .filter(
        (r) =>
          (!status || r.status === status) &&
          (!clientSourceId || r.clientSourceId === clientSourceId) &&
          linkKeys.every((k) => !filters[k] || r[k] === filters[k]) &&
          (!r.clientSourceId || canSeeClient(ctx, r.clientSourceId)),
      );
    const names = new Map(
      ctx.db
        .select()
        .from(clients)
        .all()
        .map((c) => [
          c.sourceId,
          c.organization || [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email || "",
        ]),
    );
    const signers = ctx.db.select().from(agreementSigners).all();
    return {
      ok: true as const,
      data: rows.map((r) => {
        const own = signers.filter((s) => s.agreementSourceId === r.sourceId);
        return {
          sourceId: r.sourceId,
          agreementNumber: r.agreementNumber,
          title: r.title,
          status: r.status,
          clientSourceId: r.clientSourceId,
          clientName: r.clientSourceId ? (names.get(r.clientSourceId) ?? null) : null,
          signersTotal: own.length,
          signersSigned: own.filter((s) => s.status === "signed").length,
          sentAt: r.sentAt,
          completedAt: r.completedAt,
          expiresOn: r.expiresOn,
          createdAt: r.createdAt,
          deletedAt: r.deletedAt,
          projectSourceId: r.projectSourceId,
          estimateSourceId: r.estimateSourceId,
          recurringProfileSourceId: r.recurringProfileSourceId,
          invoiceSourceId: r.invoiceSourceId,
          onSignedSendInvoice: r.onSignedSendInvoice,
          onSignedActivateRecurring: r.onSignedActivateRecurring,
        };
      }),
    };
  },
});

/**
 * Images in the text are shown to every signer through their link, so a member can only show
 * files they could open themselves (as with proposal images).
 */
function assertImagesReadable(ctx: OpContext, bodyHtml: unknown, existingHtml?: string | null) {
  assertInlineImagesAllowed(ctx, richTextFileIds(bodyHtml), richTextFileIds(existingHtml));
}

/** A saved template's text, for the images it already shows. */
function templateBodyHtml(ctx: OpContext, sourceId: string): string | null {
  const row = ctx.sqlite
    .prepare("SELECT body_html FROM agreement_templates WHERE source_id = ? AND deleted_at IS NULL")
    .get(sourceId) as { body_html?: string | null } | undefined;
  return row?.body_html ?? null;
}

export const GetInput = z.object({ sourceId: Id });

/** GET /api/agreements/:id */
export const get = defineOp({
  access: "session",
  input: GetInput,
  run: async (ctx, { sourceId }) => ({
    ok: true as const,
    data: await detail(ctx, visible(ctx, sourceId)),
  }),
});

/**
 * The routes whose module opens each record an agreement can link. Its merge fields fill in the
 * client's email and address, the project's name and the template's amount, so a member links
 * (and previews) only records their modules let them open.
 */
const AGREEMENT_LINK_ROUTES = [
  ["clientSourceId", "/api/resources/clients", "Client not found"],
  ["projectSourceId", "/api/resources/projects", "Project not found"],
  ["recurringProfileSourceId", "/api/resources/recurringProfiles", "Recurring template not found"],
  ["invoiceSourceId", "/api/resources/invoices", "Invoice not found"],
] as const;

function linkedRecordsReadable(ctx: OpContext, data: Record<string, unknown>): string | null {
  for (const [key, route, error] of AGREEMENT_LINK_ROUTES) {
    const id = stringOrNull(data[key])?.trim();
    if (id && !mayRead(ctx, route)) return error;
  }
  return null;
}

/** Checks every client and linked-record reference in an agreement create or update body. */
function assertAgreementRefsVisible(ctx: OpContext, data: AgreementInput): void {
  const unreadable = linkedRecordsReadable(ctx, data as Record<string, unknown>);
  if (unreadable) throw new OpError(404, unreadable);
  const clientId = stringOrNull(data.clientSourceId)?.trim() || null;
  if (clientId && !canSeeClient(ctx, clientId)) throw new OpError(404, "Client not found");
  assertClientRefsVisible(ctx, data as Record<string, unknown>);
  const recurringId = stringOrNull(data.recurringProfileSourceId)?.trim() || null;
  if (recurringId) {
    const profile = ctx.db
      .select({ clientSourceId: recurringProfiles.clientSourceId })
      .from(recurringProfiles)
      .where(eq(recurringProfiles.sourceId, recurringId))
      .get();
    if (profile?.clientSourceId && !canSeeClient(ctx, profile.clientSourceId))
      throw new OpError(404, "Recurring template not found");
  }
}

const INVOICE_WRITE = ["PUT", "/api/resources/invoices/_"] as const;
const RECURRING_WRITE = ["PUT", "/api/resources/recurringProfiles/_"] as const;

/**
 * An agreement's "when signed" actions email its invoice and restart its recurring template, with
 * no further check, so they need the member to be able to do that themselves: Invoices with Create
 * Invoices. Linking one needs reading it. `data` is a create or update body, or a stored agreement.
 */
function assertAgreementActionsAllowed(
  ctx: OpContext,
  data: {
    invoiceSourceId?: unknown;
    recurringProfileSourceId?: unknown;
    onSignedSendInvoice?: unknown;
    onSignedActivateRecurring?: unknown;
  },
): void {
  if (data.onSignedSendInvoice === true) requirePermission(ctx, ...INVOICE_WRITE);
  else if (stringOrNull(data.invoiceSourceId)?.trim())
    requirePermission(ctx, "GET", "/api/resources/invoices");
  if (data.onSignedActivateRecurring === true) requirePermission(ctx, ...RECURRING_WRITE);
  else if (stringOrNull(data.recurringProfileSourceId)?.trim())
    requirePermission(ctx, "GET", "/api/resources/recurringProfiles");
}

/** POST /api/agreements: a new draft (optionally from a template). */
export const create = defineOp({
  access: "session",
  input: AgreementBody,
  run: async (ctx, body) => {
    const data = input(body);
    assertImagesReadable(ctx, data.bodyHtml);
    assertAgreementRefsVisible(ctx, data);
    assertAgreementActionsAllowed(ctx, data);
    const row = await run(() => createAgreement(ctx.db, data, actor(ctx)));
    ctx.services.recordEvent("agreements.create", "agreements", {
      userSourceId: actor(ctx).userSourceId,
      sourceId: row.sourceId,
      agreementNumber: row.agreementNumber,
    });
    ctx.setStatus(201);
    return { ok: true as const, data: await detail(ctx, row) };
  },
});

export const UpdateInput = z.object({ sourceId: Id, body: AgreementBody });

/** PUT /api/agreements/:id: changes a draft. */
export const update = defineOp({
  access: "session",
  input: UpdateInput,
  run: async (ctx, { sourceId, body }) => {
    const existing = visible(ctx, sourceId);
    const data = input(body);
    assertImagesReadable(ctx, data.bodyHtml, existing.bodyHtml);
    assertAgreementRefsVisible(ctx, data);
    assertAgreementActionsAllowed(ctx, data);
    const row = await run(() => updateAgreement(ctx.db, sourceId, data));
    ctx.services.recordEvent("agreements.update", "agreements", {
      userSourceId: actor(ctx).userSourceId,
      sourceId,
      fields: Object.keys(data),
    });
    return { ok: true as const, data: await detail(ctx, row) };
  },
});

/** DELETE /api/agreements/:id: a draft, or one that's over. */
export const remove = defineOp({
  access: "session",
  input: GetInput,
  run: async (ctx, { sourceId }) => {
    visible(ctx, sourceId);
    await run(() => deleteAgreement(ctx, sourceId));
    ctx.services.recordEvent("agreements.delete", "agreements", {
      userSourceId: actor(ctx).userSourceId,
      sourceId,
    });
    return { ok: true as const };
  },
});

/** POST /api/agreements/:id/restore: brings back a soft-deleted agreement. */
export const restore = defineOp({
  access: "session",
  input: GetInput,
  run: async (ctx, { sourceId }) => {
    const existing = loadAgreement(ctx.db, sourceId, { includeDeleted: true });
    if (!existing || (existing.clientSourceId && !canSeeClient(ctx, existing.clientSourceId)))
      throw new OpError(404, "Agreement not found");
    const row = await run(() => restoreAgreement(ctx.db, sourceId));
    ctx.services.recordEvent("agreements.restore", "agreements", {
      userSourceId: actor(ctx).userSourceId,
      sourceId,
    });
    return { ok: true as const, data: await detail(ctx, row) };
  },
});

/** POST /api/agreements/:id/send */
export const send = defineOp({
  access: "session",
  input: GetInput,
  run: async (ctx, { sourceId }) => {
    // Checked on the stored agreement too: someone else may have linked the invoice.
    assertAgreementActionsAllowed(ctx, visible(ctx, sourceId));
    // Emails the signers: counted in the member's hourly email limit.
    assertEmailHourlyLimit(ctx);
    const result = await run(() => sendAgreement(deps(ctx), sourceId, actor(ctx)));
    return {
      ok: true as const,
      data: await detail(ctx, result.agreement),
      emailed: result.emailed,
      delivered: result.delivered,
    };
  },
});

export const RemindInput = z.object({
  sourceId: Id,
  signerSourceId: z.string().max(200).optional(),
});

/** POST /api/agreements/:id/remind { signerSourceId? }: emails the signers whose turn it is. */
export const remind = defineOp({
  access: "session",
  input: RemindInput,
  run: async (ctx, { sourceId, signerSourceId }) => {
    visible(ctx, sourceId);
    // Emails the signers: counted in the member's hourly email limit.
    assertEmailHourlyLimit(ctx);
    const result = await run(() =>
      remindSigners(deps(ctx), sourceId, actor(ctx), { signerSourceId: signerSourceId ?? null }),
    );
    return { ok: true as const, ...result };
  },
});

export const ResendCompletionInput = z.object({
  sourceId: Id,
  signerSourceId: Id,
});

/** POST /api/agreements/:id/resend-completion { signerSourceId }: resends a failed signed copy email (#934). */
export const resendCompletion = defineOp({
  access: "session",
  input: ResendCompletionInput,
  run: async (ctx, { sourceId, signerSourceId }) => {
    visible(ctx, sourceId);
    // Emails the signers: counted in the member's hourly email limit.
    assertEmailHourlyLimit(ctx);
    const result = await run(() =>
      resendCompletionEmail(deps(ctx), sourceId, signerSourceId, actor(ctx)),
    );
    return {
      ok: true as const,
      data: await detail(ctx, result.agreement),
      delivered: result.delivered,
    };
  },
});

export const VoidInput = z.object({ sourceId: Id, reason: z.string().max(500).optional() });

/** POST /api/agreements/:id/void { reason? } */
export const voidOp = defineOp({
  access: "session",
  input: VoidInput,
  run: async (ctx, { sourceId, reason }) => {
    visible(ctx, sourceId);
    // Emails the signers: counted in the member's hourly email limit.
    assertEmailHourlyLimit(ctx);
    const row = await run(() => voidAgreement(deps(ctx), sourceId, actor(ctx), reason ?? null));
    return { ok: true as const, data: await detail(ctx, row) };
  },
});

export const SignBody = z.object({
  signature: z.unknown(),
  consent: z.unknown().optional(),
  contentHash: z.unknown().optional(),
});
export const CountersignInput = SignBody.extend({ sourceId: Id });

/** POST /api/agreements/:id/countersign (owners and admins): signs for the business. */
export const countersignOp = defineOp({
  access: "session",
  input: CountersignInput,
  run: async (ctx, { sourceId, ...body }) => {
    const { role } = sessionOf(ctx).member;
    if (role !== "owner" && role !== "admin")
      throw new OpError(403, "Only owners and admins can countersign agreements");
    visible(ctx, sourceId);
    const row = await run(() => countersign(deps(ctx), sourceId, actor(ctx), body, req(ctx)));
    return { ok: true as const, data: await detail(ctx, row) };
  },
});

/** POST /api/agreements/:id/duplicate: a new draft with the same text, links and signers. */
export const duplicate = defineOp({
  access: "session",
  input: GetInput,
  run: async (ctx, { sourceId }) => {
    assertAgreementActionsAllowed(ctx, visible(ctx, sourceId));
    const row = await run(() => duplicateAgreement(ctx.db, sourceId, actor(ctx)));
    ctx.setStatus(201);
    return { ok: true as const, data: await detail(ctx, row) };
  },
});

/** GET /api/agreements/:id/pdf: the signed PDF once completed (checked), else the PDF so far. */
export const pdf = defineOp({
  access: "session",
  input: GetInput,
  run: async (ctx, { sourceId }): Promise<BinaryResult> => {
    const row = visible(ctx, sourceId);
    const signed = row.status === "completed";
    const bytes = await run(() =>
      signed ? signedPdf(deps(ctx), row) : renderAgreementPdf(deps(ctx), row),
    );
    return { bytes, filename: pdfFilename(row, signed), mediaType: "application/pdf" };
  },
});

export const SuggestInput = z.object({ clientSourceId: Id });

/** GET /api/agreements/signers?clientSourceId=: the client's email and contacts as signers. */
export const signers = defineOp({
  access: "session",
  input: SuggestInput,
  run: (ctx, { clientSourceId }) => {
    const trimmed = clientSourceId.trim();
    // The client's contacts (names and emails): only for members who may open the client.
    if (!canSeeClient(ctx, trimmed) || !mayRead(ctx, "/api/resources/clients"))
      throw new OpError(404, "Client not found");
    return { ok: true as const, data: suggestedSigners(ctx.db, trimmed) };
  },
});

// Templates

export const TemplatesListInput = z.object({ deleted: z.boolean().optional() }).optional();

/** GET /api/agreements/templates (?deleted=1) */
export const templates = defineOp({
  access: "session",
  input: TemplatesListInput,
  run: (ctx, filters) => ({
    ok: true as const,
    data: listTemplates(ctx.db, { deleted: filters?.deleted }),
  }),
});

export const TemplateBody = z.object({
  name: z.unknown().optional(),
  title: z.unknown().optional(),
  bodyHtml: z.unknown().optional(),
});
export const TemplateInput = z.object({
  sourceId: z.string().max(200).optional(),
  body: TemplateBody,
});

/** POST /api/agreements/templates, PUT /api/agreements/templates/:id */
export const saveTemplateOp = defineOp({
  access: "session",
  input: TemplateInput,
  run: async (ctx, { sourceId, body }) => {
    assertImagesReadable(ctx, body.bodyHtml, sourceId ? templateBodyHtml(ctx, sourceId) : null);
    const row = await run(() => saveTemplate(ctx.db, sourceId ?? null, body, actor(ctx)));
    ctx.services.recordEvent(
      sourceId ? "agreement_templates.update" : "agreement_templates.create",
      "agreements",
      { userSourceId: actor(ctx).userSourceId, sourceId: row.sourceId, name: row.name },
    );
    if (!sourceId) ctx.setStatus(201);
    return { ok: true as const, data: row };
  },
});

/** DELETE /api/agreements/templates/:id */
export const deleteTemplateOp = defineOp({
  access: "session",
  input: GetInput,
  run: (ctx, { sourceId }) => {
    const res = deleteTemplate(ctx.db, sourceId);
    if (!(res.changes ?? res.rowsAffected ?? 1)) throw new OpError(404, "Template not found");
    ctx.services.recordEvent("agreement_templates.delete", "agreements", {
      userSourceId: actor(ctx).userSourceId,
      sourceId,
    });
    return { ok: true as const };
  },
});

/** POST /api/agreements/templates/:id/restore */
export const restoreTemplateOp = defineOp({
  access: "session",
  input: GetInput,
  run: async (ctx, { sourceId }) => {
    const row = await run(() => restoreTemplate(ctx.db, sourceId));
    ctx.services.recordEvent("agreement_templates.restore", "agreements", {
      userSourceId: actor(ctx).userSourceId,
      sourceId,
    });
    return { ok: true as const, data: row };
  },
});

// ---------------------------------------------------------------------------
// The signing page (public, by each signer's link)
// ---------------------------------------------------------------------------

const Token = z.string().min(1).max(200);
export const TokenInput = z.object({ token: Token });

/** GET /api/public/agreements/:token */
export const publicGet = defineOp({
  access: "public",
  input: TokenInput,
  run: async (ctx, { token }) => {
    publicRateLimit(ctx, "agreement", 60);
    return { ok: true as const, data: await run(() => publicAgreement(deps(ctx), token)) };
  },
});

/** POST /api/public/agreements/:token/viewed: the signer opened it (in the audit trail once). */
export const publicViewed = defineOp({
  access: "public",
  input: TokenInput,
  run: async (ctx, { token }) => {
    publicRateLimit(ctx, "agreement-viewed", 30);
    // A signed-in team member opening a signer's link isn't the signer viewing it (#762).
    if (!ctx.session) await run(() => markViewed(deps(ctx), token, req(ctx)));
    return { ok: true as const };
  },
});

export const PublicSignInput = SignBody.extend({ token: Token });

/** POST /api/public/agreements/:token/sign { signature, consent: true, contentHash } */
export const publicSign = defineOp({
  access: "public",
  input: PublicSignInput,
  run: async (ctx, { token, ...body }) => {
    publicRateLimit(ctx, "agreement-sign", 10);
    const result = await run(() => signAsSigner(deps(ctx), token, body, req(ctx)));
    return { ok: true as const, data: result };
  },
});

export const PublicDeclineInput = z.object({ token: Token, reason: z.unknown().optional() });

/** POST /api/public/agreements/:token/decline { reason? } */
export const publicDecline = defineOp({
  access: "public",
  input: PublicDeclineInput,
  run: async (ctx, { token, reason }) => {
    publicRateLimit(ctx, "agreement-sign", 10);
    await run(() => declineAsSigner(deps(ctx), token, reason, req(ctx)));
    return { ok: true as const };
  },
});

export const PublicImageInput = z.object({ token: Token, fileSourceId: Id });

/**
 * GET /api/public/agreements/:token/images/:fileSourceId: an image the agreement's text shows
 * (#409). Only reachable with a signer's link, and only for files the sent text refers to.
 */
export const publicImage = defineOp({
  access: "public",
  input: PublicImageInput,
  run: async (ctx, { token, fileSourceId }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "attachment", 120);
    const { row } = await run(() => signerForToken(deps(ctx), token));
    const found = await readAgreementImage(
      ctx.db,
      ctx.storage,
      row.contentHtml,
      fileSourceId,
      row.sourceId,
    );
    if (!found) throw new OpError(404, "Image not found");
    return found;
  },
});

/** GET /api/public/agreements/:token/pdf: the signed PDF once completed (checked), else the text. */
export const publicPdf = defineOp({
  access: "public",
  input: TokenInput,
  run: async (ctx, { token }): Promise<BinaryResult> => {
    publicRateLimit(ctx, "pdf", 30);
    const { row } = await run(() => signerForToken(deps(ctx), token));
    const signed = row.status === "completed";
    const bytes = await run(() =>
      signed ? signedPdf(deps(ctx), row) : renderAgreementPdf(deps(ctx), row),
    );
    return { bytes, filename: pdfFilename(row, signed), mediaType: "application/pdf" };
  },
});

export const agreementOps = {
  "agreements.list": list,
  "agreements.get": get,
  "agreements.create": create,
  "agreements.update": update,
  "agreements.delete": remove,
  "agreements.restore": restore,
  "agreements.send": send,
  "agreements.remind": remind,
  "agreements.resendCompletion": resendCompletion,
  "agreements.void": voidOp,
  "agreements.countersign": countersignOp,
  "agreements.duplicate": duplicate,
  "agreements.pdf": pdf,
  "agreements.signers": signers,
  "agreements.templates": templates,
  "agreements.saveTemplate": saveTemplateOp,
  "agreements.deleteTemplate": deleteTemplateOp,
  "agreements.restoreTemplate": restoreTemplateOp,
  "public.agreement": publicGet,
  "public.agreementViewed": publicViewed,
  "public.agreementSign": publicSign,
  "public.agreementDecline": publicDecline,
  "public.agreementPdf": publicPdf,
  "public.agreementImage": publicImage,
};
