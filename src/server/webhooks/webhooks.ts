/**
 * Outbound webhooks, like FreshBooks' webhook callbacks: a webhook subscribes to create, update and
 * delete events per record type (`invoice.create`, `client.delete`, ...). Managed in
 * Settings → Webhooks by owners and admins (src/server/ops/webhooks.ts).
 *
 * Reliable delivery, the same way as notification emails (src/server/notifications):
 * - `queueWebhookEvents` runs inside `recordEvent` (src/server/app-context.ts), in the same
 *   transaction as the change. It turns the app event into webhook events, snapshots the record and
 *   writes one `webhook_deliveries` row per subscribed webhook. It never throws.
 * - `deliverWebhooks` runs from the Durable Object alarm. Each delivery is signed (HMAC-SHA256 over
 *   the timestamp and the body), sent with a 10 second timeout, and retried with backoff for about
 *   two days when the receiver doesn't answer 2xx. Delivery is at least once: receivers should
 *   ignore an event id they've already handled.
 * - The rows are the delivery log. A redelivery is a new row with the same event id.
 *
 * What a payload holds: the record as the API returns it, minus FreshBooks' raw import data and any
 * credential-like field, and only when the team member who set up the webhook could open that record
 * themselves (their role's permissions and record scope). If they no longer can, or are no longer an
 * active owner or admin, nothing is sent. The delivery log shows each member only such records too.
 *
 * Destinations must be public https URLs; redirects aren't followed (./destination.ts).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { agreementSigners, agreements } from "../../db/schema";
import { checkApiEndpointPermission } from "../../shared/api-permissions";
import { APP_NAME } from "../../shared/app-info";
import { ROLE_DEFINITIONS } from "../../shared/roles";
import {
  WEBHOOK_TEST_EVENT,
  webhookResourceFor,
  webhookResourceForNoun,
} from "../../shared/webhook-events";
import type { WebhookAction } from "../../shared/webhook-events";
import { withoutClientBalances } from "../ops/client-balance-visibility";
import { assertVisible, canSeeClient } from "../ops/record-scope";
import type { OpContext } from "../ops/types";
import { getResource, stripCredentialKeys } from "../repositories/resources";
import type { ResourceName } from "../repositories/resources";
import { readBodyPrefix } from "../request-body";
import { openSecret, sealSecret } from "../security/secret-box";
import { getTeamMemberByUserId } from "../services/auth-service";
import type { TeamMemberRecord } from "../services/auth-service";
import { checkDestination, dohResolver } from "./destination";
import type { HostResolver } from "./destination";

export const SIGNATURE_HEADER = "Freshbos-Signature";
/** Retry delays after each failed attempt. The last failure (attempt 8) marks the delivery failed. */
export const RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  30 * 60_000,
  2 * 3_600_000,
  5 * 3_600_000,
  10 * 3_600_000,
  24 * 3_600_000,
];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
const TIMEOUT_MS = 10_000;
/** A delivery still "sending" after this long was cut off (the alarm died): it is sent again. */
const STUCK_SENDING_MS = 5 * 60_000;
/** Deliveries per alarm run, and how many are in flight at once. */
const BATCH = 25;
const PARALLEL = 5;
/** Finished deliveries are kept in the log this long. */
export const LOG_RETENTION_DAYS = 30;
const RESPONSE_SNIPPET = 1000;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
type Deps = { db: DatabaseClient; sqlite: SqliteDatabase };

export type WebhookRow = {
  id: number;
  source_id: string;
  url: string;
  description: string | null;
  events: string;
  secret: string;
  active: number;
  created_by_user_source_id: string;
  created_at: string;
  updated_at: string;
};

export type DeliveryRow = {
  id: number;
  source_id: string;
  webhook_source_id: string;
  event_id: string;
  event_name: string;
  object_id: string | null;
  payload: string;
  status: "pending" | "sending" | "succeeded" | "failed";
  attempts: number;
  next_attempt_at: string | null;
  last_attempt_at: string | null;
  response_status: number | null;
  response_body: string | null;
  last_error: string | null;
  duration_ms: number | null;
  redelivery_of: string | null;
  created_at: string;
  updated_at: string;
};

// ---------------------------------------------------------------------------
// Secrets and signatures
// ---------------------------------------------------------------------------

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

/** Hex HMAC-SHA256 of `<timestamp>.<body>` with the webhook's secret. */
export function signWebhookPayload(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

/** The `Freshbos-Signature` header value: `t=<unix seconds>,v1=<hex signature>`. */
export function signatureHeader(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${signWebhookPayload(secret, timestamp, body)}`;
}

/**
 * Checks a `Freshbos-Signature` header the way a receiver should: the signature matches and the
 * timestamp is within `toleranceSeconds` of now (default five minutes), so an old request can't be
 * replayed. Exported for tests and as the reference for docs/webhooks.md.
 */
export function verifyWebhookSignature(
  secret: string,
  header: string,
  body: string,
  opts: { toleranceSeconds?: number; now?: number } = {},
): boolean {
  const parts = Object.fromEntries(
    header.split(",").map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1) return false;
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  if (Math.abs(now - t) > (opts.toleranceSeconds ?? 300)) return false;
  const expected = Buffer.from(signWebhookPayload(secret, t, body), "hex");
  const given = Buffer.from(String(parts.v1), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The secret in plain text, or null when it's sealed and SETTINGS_ENCRYPTION_KEY is missing or wrong. */
export function webhookSecret(row: Pick<WebhookRow, "secret">): string | null {
  return openSecret(row.secret);
}

export function sealWebhookSecret(secret: string): string {
  return sealSecret(secret);
}

// ---------------------------------------------------------------------------
// App events → webhook events
// ---------------------------------------------------------------------------

export type WebhookEvent = {
  /** A resource, or "agreements" (not a resource: its own API and payload). */
  resource: ResourceName | "agreements";
  noun: string;
  /** create, update or delete; for agreements, the signing step (signed, declined, completed). */
  action: WebhookAction | "signed" | "declined" | "completed";
  objectId: string;
};

const text = (v: unknown): string => (v === undefined || v === null ? "" : String(v).trim());
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.map(text).filter(Boolean) : []);

function agreementEvent(action: "signed" | "declined" | "completed", objectId: unknown) {
  const id = text(objectId);
  return id
    ? [{ resource: "agreements" as const, noun: "agreement", action, objectId: id }]
    : ([] as WebhookEvent[]);
}

function event(resource: string, action: WebhookAction, objectId: unknown): WebhookEvent[] {
  const r = webhookResourceFor(resource);
  const id = text(objectId);
  if (!r || !id) return [];
  return [{ resource: r.resource as ResourceName, noun: r.noun, action, objectId: id }];
}

/** Actions that change nothing about the record, so they send no update. */
const NON_CHANGING_ACTIONS = new Set(["share_link", "send_reminder", "duplicate"]);

/**
 * The webhook events an app event (as given to `recordEvent`) stands for. Most changes are recorded
 * as `<resource>.create|update|delete`; payments, actions and the background jobs have their own.
 */
export function webhookEventsFor(type: string, p: Record<string, unknown>): WebhookEvent[] {
  switch (type) {
    case "invoice.paid":
    case "checkout_link.paid":
      // An online payment: a new payment, and the invoice's balance changed.
      return [
        ...event("payments", "create", p.paymentSourceId),
        ...event("invoices", "update", p.invoiceSourceId),
      ];
    case "payments.refunded":
      return [
        ...event("payments", "update", p.paymentSourceId),
        ...event("invoices", "update", p.invoiceSourceId),
      ];
    case "estimate.accepted":
      return event("estimates", "update", p.estimateSourceId);
    // Agreements (#361): the signing steps, not every edit.
    case "agreements.signed":
      return agreementEvent("signed", p.sourceId);
    case "agreements.declined":
      return agreementEvent("declined", p.sourceId);
    case "agreements.completed":
      return agreementEvent("completed", p.sourceId);
    case "estimates.convert_to_project":
      // The estimate now points at its project; the project is new, or gained the estimate's services.
      return [
        ...event("estimates", "update", p.sourceId),
        ...event("projects", p.assigned ? "update" : "create", p.projectSourceId),
      ];
    case "recurringProfiles.generate_now":
    case "retainers.generate_invoice":
    case "retainers.invoice_excess":
      return event("invoices", "create", p.invoiceSourceId);
    case "recurring.issued":
    case "retainer.issued":
      return ids(p.invoiceSourceIds).flatMap((id) => event("invoices", "create", id));
    case "clients.merged":
      // Merging clients (src/server/ops/client-merge.ts): the kept client changed, the duplicate
      // was deleted.
      return [
        ...event("clients", "update", p.clientSourceId),
        ...event("clients", "delete", p.mergedClientSourceId),
      ];
    case "recurring_expense.created":
      return ids(p.expenseSourceIds).flatMap((id) => event("expenses", "create", id));
  }
  const m = type.match(/^([A-Za-z]+)\.([a-z_]+)$/);
  if (!m) return [];
  const [, resource, verb] = m as unknown as [string, string, string];
  if (verb === "create" || verb === "update" || verb === "delete")
    return event(resource, verb, p.sourceId);
  // A record action (POST /api/resources/:resource/:id/actions/:action) that went through.
  if (p.action === verb && p.ok === true) {
    const out = NON_CHANGING_ACTIONS.has(verb) ? [] : event(resource, "update", p.sourceId);
    if (text(p.createdSourceId)) out.push(...event(resource, "create", p.createdSourceId));
    if (text(p.invoiceSourceId) && resource !== "invoices")
      out.push(...event("invoices", "create", p.invoiceSourceId));
    return out;
  }
  return [];
}

// ---------------------------------------------------------------------------
// Access: what the webhook's creator may see
// ---------------------------------------------------------------------------

/** The member a webhook acts for, while they're an active owner or admin; null otherwise. */
export function webhookOwner(db: DatabaseClient, userSourceId: string): TeamMemberRecord | null {
  const member = getTeamMemberByUserId(db, userSourceId);
  if (!member || member.status !== "Active") return null;
  if (member.permissions.level < ROLE_DEFINITIONS.admin.level) return null;
  return member;
}

/** Whether `member` could open this record through the API (role permissions and record scope). */
export function memberCanSee(
  deps: Deps,
  member: TeamMemberRecord,
  resource: string,
  objectId: string,
  row: unknown,
): boolean {
  const path =
    resource === "agreements"
      ? `/api/agreements/${encodeURIComponent(objectId)}`
      : `/api/resources/${resource}/${encodeURIComponent(objectId)}`;
  const check = checkApiEndpointPermission("GET", path, member.permissions);
  if (!check.allowed) return false;
  if (!row) return true;
  const ctx = {
    db: deps.db,
    sqlite: deps.sqlite,
    session: { userSourceId: member.userSourceId, member, token: "" },
  } as unknown as OpContext;
  if (resource === "agreements") {
    const clientId = (row as { clientSourceId?: string | null }).clientSourceId;
    return !clientId || canSeeClient(ctx, clientId);
  }
  try {
    assertVisible(ctx, resource, row);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `member` could open the record a queued or logged event holds: the check made when it was
 * queued, made again for whoever reads the log, redelivers it or has saved the webhook since.
 */
export function memberCanSeeDelivery(
  deps: Deps,
  member: TeamMemberRecord,
  row: Pick<DeliveryRow, "event_name" | "object_id" | "payload">,
): boolean {
  if (row.event_name === WEBHOOK_TEST_EVENT) return true;
  const noun = row.event_name.split(".")[0]!;
  const resource = noun === "agreement" ? "agreements" : webhookResourceForNoun(noun)?.resource;
  if (!resource) return false;
  try {
    const { data } = JSON.parse(row.payload) as { data?: unknown };
    return memberCanSee(deps, member, resource, row.object_id ?? "", data);
  } catch {
    return false;
  }
}

/**
 * An agreement as sent in a payload: the agreement (without its text, which can be long: fetch it
 * from the API) and its signers' names, emails, statuses and decline reasons. No signature images,
 * IP addresses or signing links.
 */
export function agreementPayload(db: DatabaseClient, sourceId: string) {
  const row = db.select().from(agreements).where(eq(agreements.sourceId, sourceId)).get();
  if (!row || row.deletedAt) return null;
  const { bodyHtml: _body, contentHtml: _content, countersignJson, ...rest } = row;
  const countersign =
    countersignJson && typeof countersignJson === "object"
      ? (countersignJson as Record<string, unknown>)
      : null;
  const signers = db
    .select()
    .from(agreementSigners)
    .where(eq(agreementSigners.agreementSourceId, sourceId))
    .orderBy(asc(agreementSigners.position))
    .all()
    .map((s) => ({
      sourceId: s.sourceId,
      position: s.position,
      name: s.name,
      email: s.email,
      status: s.status,
      sentAt: s.sentAt,
      viewedAt: s.viewedAt,
      signedAt: s.signedAt,
      declineReason: s.declineReason,
    }));
  return {
    ...rest,
    countersignedAt: countersign ? (countersign.signedAt ?? null) : null,
    countersignedBy: countersign ? (countersign.name ?? null) : null,
    signers,
  };
}

/** The record as sent in a payload: no raw import data, no credential-like fields. */
export function payloadData(row: unknown): unknown {
  if (!row || typeof row !== "object") return null;
  return stripCredentialKeys(dropRawJson(row));
}

function dropRawJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropRawJson);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "rawJson" || k === "raw_json" || k === "raw") continue;
    out[k] = dropRawJson(v);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Queueing (inside recordEvent)
// ---------------------------------------------------------------------------

export function parseEvents(row: Pick<WebhookRow, "events">): string[] {
  try {
    const list = JSON.parse(row.events);
    return Array.isArray(list) ? list.map(String) : [];
  } catch {
    return [];
  }
}

function activeWebhooks(sqlite: SqliteDatabase): WebhookRow[] {
  return sqlite
    .prepare("SELECT * FROM webhook_subscriptions WHERE active = 1 ORDER BY id")
    .all() as WebhookRow[];
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

function insertDelivery(
  sqlite: SqliteDatabase,
  d: {
    webhookSourceId: string;
    eventId: string;
    eventName: string;
    objectId: string | null;
    payload: string;
    redeliveryOf?: string | null;
  },
): string {
  const now = new Date().toISOString();
  const sourceId = newId("whd");
  sqlite
    .prepare(
      `INSERT INTO webhook_deliveries
        (source_id, webhook_source_id, event_id, event_name, object_id, payload, status, attempts,
         next_attempt_at, redelivery_of, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
    )
    .run(
      sourceId,
      d.webhookSourceId,
      d.eventId,
      d.eventName,
      d.objectId,
      d.payload,
      now,
      d.redeliveryOf ?? null,
      now,
      now,
    );
  return sourceId;
}

/**
 * Queues a delivery to every subscribed webhook for each webhook event the app event stands for.
 * Called by `recordEvent` for every event; never throws, so a problem here can't undo or fail the
 * change that recorded the event. Returns how many deliveries were queued.
 */
export function queueWebhookEvents(
  deps: Deps,
  type: string,
  payload: Record<string, unknown>,
): number {
  try {
    const events = webhookEventsFor(type, payload);
    if (!events.length) return 0;
    const hooks = activeWebhooks(deps.sqlite);
    if (!hooks.length) return 0;
    const owners = new Map<string, TeamMemberRecord | null>();
    let queued = 0;
    for (const ev of events) {
      const name = `${ev.noun}.${ev.action}`;
      const subscribed = hooks.filter((h) => parseEvents(h).includes(name));
      if (!subscribed.length) continue;
      const row =
        ev.resource === "agreements"
          ? agreementPayload(deps.db, ev.objectId)
          : (getResource(deps.db, ev.resource, ev.objectId) ?? null);
      const eventId = newId("evt");
      const createdAt = new Date().toISOString();
      const bodyOf = (data: unknown) =>
        JSON.stringify({
          id: eventId,
          name,
          object: ev.noun,
          action: ev.action,
          object_id: ev.objectId,
          user_id: text(payload.userSourceId) || null,
          created_at: createdAt,
          data: payloadData(data),
        });
      const body = bodyOf(row);
      for (const hook of subscribed) {
        const userId = hook.created_by_user_source_id;
        if (!owners.has(userId)) owners.set(userId, webhookOwner(deps.db, userId));
        const owner = owners.get(userId);
        if (!owner || !memberCanSee(deps, owner, ev.resource, ev.objectId, row)) continue;
        // A client's balances are for members with Invoices (#681): a webhook made by an admin
        // whose Invoices module is off gets the client without them, as the API would send it.
        const hidesBalances =
          ev.resource === "clients" && owner.permissions.modules.invoices !== true;
        insertDelivery(deps.sqlite, {
          webhookSourceId: hook.source_id,
          eventId,
          eventName: name,
          objectId: ev.objectId,
          payload: hidesBalances ? bodyOf(withoutClientBalances(row)) : body,
        });
        queued += 1;
      }
    }
    return queued;
  } catch (err) {
    console.error(`[${APP_NAME}] Couldn't queue webhooks for ${type}`, err);
    return 0;
  }
}

/** Queues a `webhook.test` event to one webhook (Send test event). */
export function queueTestDelivery(sqlite: SqliteDatabase, webhookSourceId: string): string {
  const eventId = newId("evt");
  return insertDelivery(sqlite, {
    webhookSourceId,
    eventId,
    eventName: WEBHOOK_TEST_EVENT,
    objectId: null,
    payload: JSON.stringify({
      id: eventId,
      name: WEBHOOK_TEST_EVENT,
      object: "webhook",
      action: "test",
      object_id: webhookSourceId,
      user_id: null,
      created_at: new Date().toISOString(),
      data: { message: `A test event from ${APP_NAME}.` },
    }),
  });
}

/** Queues the same event again, as a new delivery (Redeliver). */
export function queueRedelivery(sqlite: SqliteDatabase, original: DeliveryRow): string {
  return insertDelivery(sqlite, {
    webhookSourceId: original.webhook_source_id,
    eventId: original.event_id,
    eventName: original.event_name,
    objectId: original.object_id,
    payload: original.payload,
    redeliveryOf: original.source_id,
  });
}

// ---------------------------------------------------------------------------
// Delivery (Durable Object alarm)
// ---------------------------------------------------------------------------

/** When the next queued delivery is due (epoch ms), or null when nothing is queued. */
export function webhooksPendingAt(sqlite: SqliteDatabase): number | null {
  const row = sqlite
    .prepare(
      "SELECT next_attempt_at AS at FROM webhook_deliveries WHERE status = 'pending' ORDER BY next_attempt_at LIMIT 1",
    )
    .get() as { at: string | null } | undefined;
  if (!row) return null;
  const at = Date.parse(row.at ?? "");
  return Number.isFinite(at) ? at : Date.now();
}

export type WebhookDeliveryResult = { succeeded: number; retrying: number; failed: number };

type Outcome = {
  ok: boolean;
  /** False when trying again can't help (a refused URL, a redirect, a removed webhook). */
  retry: boolean;
  status?: number | null;
  body?: string | null;
  error?: string | null;
  durationMs?: number | null;
};

async function attempt(
  deps: Deps,
  row: DeliveryRow,
  opts: { fetch: Fetch; resolve: HostResolver },
): Promise<Outcome> {
  const hook = deps.sqlite
    .prepare("SELECT * FROM webhook_subscriptions WHERE source_id = ?")
    .get(row.webhook_source_id) as WebhookRow | undefined;
  if (!hook) return { ok: false, retry: false, error: "The webhook was deleted." };
  if (!hook.active) return { ok: false, retry: false, error: "The webhook is turned off." };
  const owner = webhookOwner(deps.db, hook.created_by_user_source_id);
  if (!owner)
    return {
      ok: false,
      retry: false,
      error:
        "The team member who set up this webhook is no longer an active owner or admin. Delete it and set it up again.",
    };
  if (!memberCanSeeDelivery(deps, owner, row))
    return {
      ok: false,
      retry: false,
      error: "The team member this webhook acts for can't open this record, so it wasn't sent.",
    };
  const secret = webhookSecret(hook);
  if (!secret)
    return {
      ok: false,
      retry: false,
      error: "The signing secret can't be read (SETTINGS_ENCRYPTION_KEY changed). Roll the secret.",
    };

  let destination;
  try {
    destination = await checkDestination(hook.url, opts.resolve);
  } catch (err) {
    return { ok: false, retry: true, error: `Couldn't look up the host: ${message(err)}` };
  }
  if (!destination.ok)
    return { ok: false, retry: destination.retry ?? false, error: destination.error };

  const timestamp = Math.floor(Date.now() / 1000);
  const started = Date.now();
  try {
    const res = await opts.fetch(destination.url.toString(), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "user-agent": `${APP_NAME}-Webhooks/1.0`,
        [SIGNATURE_HEADER]: signatureHeader(secret, timestamp, row.payload),
        "Freshbos-Event": row.event_name,
        "Freshbos-Event-Id": row.event_id,
        "Freshbos-Delivery": row.source_id,
      },
      body: row.payload,
    });
    const durationMs = Date.now() - started;
    // Only the start of the answer is kept: the rest is never read (a huge answer stays out of memory).
    const body = (await readBodyPrefix(res, RESPONSE_SNIPPET * 4)).slice(0, RESPONSE_SNIPPET);
    if (res.status >= 200 && res.status < 300)
      return { ok: true, retry: false, status: res.status, body, durationMs };
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect")
      return {
        ok: false,
        retry: false,
        status: res.status || null,
        body,
        durationMs,
        error: "The URL answered with a redirect. Redirects aren't followed: use the final URL.",
      };
    return {
      ok: false,
      retry: true,
      status: res.status,
      body,
      durationMs,
      error: `The URL answered HTTP ${res.status}.`,
    };
  } catch (err) {
    return {
      ok: false,
      retry: true,
      durationMs: Date.now() - started,
      error:
        err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
          ? `No answer within ${TIMEOUT_MS / 1000} seconds.`
          : `Couldn't connect: ${message(err)}`,
    };
  }
}

function message(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/**
 * Sends the deliveries that are due. Returns when to run next (epoch ms) or null. Never throws.
 */
export async function deliverWebhooks(
  deps: Deps,
  opts: {
    fetch?: Fetch;
    resolve?: HostResolver;
    now?: Date;
    onResult?: (r: WebhookDeliveryResult) => void;
  } = {},
): Promise<number | null> {
  const fetchImpl: Fetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const resolve = opts.resolve ?? cachedResolver(dohResolver(fetchImpl));
  const now = opts.now ?? new Date();
  const result: WebhookDeliveryResult = { succeeded: 0, retrying: 0, failed: 0 };
  try {
    // Cut off mid-send (the alarm died): send it again. Receivers dedupe on the event id.
    deps.sqlite
      .prepare(
        "UPDATE webhook_deliveries SET status = 'pending', updated_at = ? WHERE status = 'sending' AND updated_at <= ?",
      )
      .run(now.toISOString(), new Date(now.getTime() - STUCK_SENDING_MS).toISOString());
    pruneDeliveryLog(deps.sqlite, now);

    const due = deps.sqlite
      .prepare(
        "SELECT * FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT ?",
      )
      .all(now.toISOString(), BATCH) as DeliveryRow[];

    const claimed = due.filter((row) => {
      const res = deps.sqlite
        .prepare(
          "UPDATE webhook_deliveries SET status = 'sending', attempts = attempts + 1, last_attempt_at = ?, updated_at = ? WHERE source_id = ? AND status = 'pending'",
        )
        .run(now.toISOString(), now.toISOString(), row.source_id) as { changes?: number };
      return Boolean(res.changes);
    });

    for (let i = 0; i < claimed.length; i += PARALLEL) {
      await Promise.all(
        claimed.slice(i, i + PARALLEL).map(async (row) => {
          const attempts = row.attempts + 1;
          let outcome: Outcome;
          try {
            outcome = await attempt(deps, row, { fetch: fetchImpl, resolve });
          } catch (err) {
            outcome = { ok: false, retry: true, error: message(err) };
          }
          const finishedAt = new Date();
          let status: DeliveryRow["status"];
          let nextAt: string | null = null;
          if (outcome.ok) {
            status = "succeeded";
            result.succeeded++;
          } else if (outcome.retry && attempts < MAX_ATTEMPTS) {
            status = "pending";
            nextAt = new Date(finishedAt.getTime() + RETRY_DELAYS_MS[attempts - 1]!).toISOString();
            result.retrying++;
          } else {
            status = "failed";
            result.failed++;
          }
          deps.sqlite
            .prepare(
              `UPDATE webhook_deliveries SET status = ?, next_attempt_at = ?, response_status = ?,
                 response_body = ?, last_error = ?, duration_ms = ?, updated_at = ?
               WHERE source_id = ?`,
            )
            .run(
              status,
              nextAt,
              outcome.status ?? null,
              outcome.body ?? null,
              outcome.ok ? null : (outcome.error ?? "Delivery failed."),
              outcome.durationMs ?? null,
              finishedAt.toISOString(),
              row.source_id,
            );
        }),
      );
    }
  } catch (err) {
    console.error(`[${APP_NAME}] Sending webhooks failed`, err);
  }
  opts.onResult?.(result);
  try {
    return webhooksPendingAt(deps.sqlite);
  } catch {
    return null;
  }
}

/** One DNS lookup per host per alarm run. */
function cachedResolver(resolve: HostResolver): HostResolver {
  const cache = new Map<string, Promise<string[]>>();
  return (host) => {
    let hit = cache.get(host);
    if (!hit) {
      hit = resolve(host);
      cache.set(host, hit);
    }
    return hit;
  };
}

/** Drops finished deliveries older than LOG_RETENTION_DAYS. */
export function pruneDeliveryLog(sqlite: SqliteDatabase, now = new Date()): void {
  const cutoff = new Date(now.getTime() - LOG_RETENTION_DAYS * 86_400_000).toISOString();
  sqlite
    .prepare(
      "DELETE FROM webhook_deliveries WHERE status IN ('succeeded', 'failed') AND updated_at < ?",
    )
    .run(cutoff);
}
