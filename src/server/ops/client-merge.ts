/**
 * POST /api/clients/:sourceId/merge { duplicateSourceId }: merges a duplicate client into this one.
 *
 * FreshBooks has no merge button: its help tells you to move every invoice, recurring template,
 * retainer, credit, expense, estimate, time entry and project from the duplicate to the original one
 * by one, then delete the duplicate ("How do I merge two duplicate client profiles?",
 * https://support.freshbooks.com/hc/en-us/articles/217181797). This does the same in one step:
 *
 * - Every record of the duplicate moves to the client you keep: invoices, estimates, payments,
 *   credits, expenses, mileage trips, time, projects, retainers, recurring templates, checkout
 *   orders, comments, sent emails, journal lines and other linked records. Their stored FreshBooks
 *   client id moves too.
 * - Team members' Client Access (and the team default) that names the duplicate names the kept
 *   client instead.
 * - Contacts move (an address the kept client already has is not added twice). The duplicate's own
 *   email becomes a contact, so the people who used it still get documents and can still sign in.
 * - Client portal access moves: the client's invited team, open sessions and sign-in links.
 * - The saved card moves when the kept client has none. When both have one, the kept client's card
 *   stays and the duplicate's is removed (and detached in Stripe afterwards).
 * - The duplicate's draft invoices and estimates take the kept client's name, address, tax number
 *   and email, as if they had been written for it. Sent documents keep what they were issued with.
 * - The duplicate is deleted (it stays in Deleted, marked as merged, and can't be merged again),
 *   balances are worked out again, and the merge is written to the activity log.
 *
 * All in one database transaction: either everything moves or nothing does. Owners and admins only.
 * The kept client's profile (name, address, currency, language) is left as it is.
 */
import { readdressDocuments } from "../repositories/document-client";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { clientContacts, clients, estimates, invoices } from "../../db/schema";
import {
  defaultClientAccess,
  normalizeClientAccess,
  remapClientAccess,
} from "../../shared/client-access";
import { isRecord } from "../app-helpers";
import { cardLabel, getSavedCard } from "../payments/saved-cards";
import { inTransaction, recomputeClientBalances } from "../repositories/resources";
import { moveClientPortalRows } from "../services/client-portal-store";
import { readSettings, writeSettingsSection } from "../settings-store";
import { detachStripePaymentMethod } from "../stripe";
import { clientDisplayName } from "./client-portal";
import { sessionOf } from "./domain-shared";
import { getStripeConfig } from "./public-shared";
import { assertVisible } from "./record-scope";
import { POSSIBLE_DUPLICATES } from "./stripe";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

export const MergeClientsBody = z.object({ duplicateSourceId: z.string().min(1).max(200) });
export const MergeClientsInput = MergeClientsBody.extend({ sourceId: z.string().min(1).max(200) });
export const DismissDuplicatesInput = z.object({ sourceId: z.string().min(1).max(200) });

/**
 * Tables whose rows belong to a client through `client_source_id`, with what each is called in the
 * result. Contacts, the saved card and the portal team are handled on their own.
 */
export const CLIENT_LINKED_TABLES = [
  ["invoices", "invoices"],
  ["estimates", "estimates"],
  ["payments", "payments"],
  ["credit_notes", "credits"],
  ["expenses", "expenses"],
  ["time_entries", "timeEntries"],
  ["projects", "projects"],
  ["retainers", "retainers"],
  ["recurring_profiles", "recurringTemplates"],
  ["online_payment_orders", "paymentOrders"],
  ["document_comments", "comments"],
  ["sent_emails", "emails"],
  ["notification_emails", "notificationEmails"],
  ["journal_entry_details", "journalLines"],
  ["business_resources", "otherRecords"],
  ["mileage_trips", "mileageTrips"],
  ["other_incomes", "otherIncome"],
] as const;

/** Keys FreshBooks-shaped raw records use for the client id. */
const RAW_CLIENT_KEYS = ["customerid", "clientid", "client_id"] as const;

type ClientRow = typeof clients.$inferSelect;
type Counts = Record<string, number>;

const lc = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase();

function changes(result: unknown): number {
  return Number((result as { changes?: number } | undefined)?.changes ?? 0);
}

function hasColumn(ctx: OpContext, table: string, column: string): boolean {
  const cols = ctx.sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

function requireClient(ctx: OpContext, sourceId: string, what: string): ClientRow {
  const client = ctx.db.select().from(clients).where(eq(clients.sourceId, sourceId)).get();
  if (!client || client.visibilityState === 1) throw new OpError(404, `${what} not found`);
  assertVisible(ctx, "clients", client);
  return client;
}

/** The kept client's stored id the way FreshBooks-shaped records hold it (a number when it is one). */
function rawIdJson(sourceId: string): string {
  return /^\d+$/.test(sourceId) && Number.isSafeInteger(Number(sourceId))
    ? sourceId
    : JSON.stringify(sourceId);
}

/**
 * Team members' Client Access (and the team default) that names the duplicate names the kept
 * client instead (src/shared/client-access.ts remapClientAccess), so a member limited to the
 * duplicate keeps seeing its records once they're on the kept client. Returns the members changed.
 */
function moveClientAccess(ctx: OpContext, keep: ClientRow, dup: ClientRow): number {
  const changed = new Set<string>();
  // A pending invite's cap (clientAccessCap: what its inviter could see) is remapped the same way,
  // or an invite capped at "all except the duplicate" would see it once it's merged.
  for (const key of ["clientAccess", "clientAccessCap"] as const) {
    for (const table of ["users", "memberships"] as const) {
      const rows = ctx.sqlite
        .prepare(
          `SELECT id, raw_json FROM "${table}"
           WHERE json_valid(raw_json) AND json_type(raw_json, '$.${key}') = 'object'`,
        )
        .all() as Array<{ id: number; raw_json: string }>;
      for (const row of rows) {
        const raw = JSON.parse(row.raw_json) as Record<string, unknown>;
        const next = remapClientAccess(
          normalizeClientAccess(raw[key]),
          dup.sourceId,
          keep.sourceId,
        );
        if (!next) continue;
        ctx.sqlite
          .prepare(
            `UPDATE "${table}" SET raw_json = json_set(raw_json, '$.${key}', json(?)) WHERE id = ?`,
          )
          .run(JSON.stringify(next), row.id);
        changed.add(String(raw.email ?? `${table}:${row.id}`).toLowerCase());
      }
    }
  }
  const teamDefault = remapClientAccess(
    defaultClientAccess(readSettings(ctx.db)),
    dup.sourceId,
    keep.sourceId,
  );
  if (teamDefault) writeSettingsSection(ctx.db, "team", { defaultClientAccess: teamDefault });
  return changed.size;
}

function moveContacts(ctx: OpContext, keep: ClientRow, dup: ClientRow): number {
  const existing = ctx.db
    .select()
    .from(clientContacts)
    .where(eq(clientContacts.clientSourceId, keep.sourceId))
    .all();
  const emails = new Set([lc(keep.email), ...existing.map((c) => lc(c.email))].filter(Boolean));
  const ids = new Set(existing.map((c) => c.sourceId).filter(Boolean));
  const dupRestricted = isRecord(dup.rawJson) && dup.rawJson.portalRestricted === true;
  const dupEmail = lc(dup.email);
  let moved = 0;
  for (const contact of ctx.db
    .select()
    .from(clientContacts)
    .where(eq(clientContacts.clientSourceId, dup.sourceId))
    .all()) {
    const email = lc(contact.email);
    if (email && emails.has(email)) continue; // already on the kept client
    let sourceId = contact.sourceId;
    if (sourceId && ids.has(sourceId))
      sourceId = `${sourceId}-merged-${crypto.randomUUID().slice(0, 8)}`;
    const contactRaw = isRecord(contact.rawJson) ? contact.rawJson : {};
    const keepRestricted =
      contactRaw.portalRestricted === true ||
      (dupRestricted && Boolean(email) && email === dupEmail);
    ctx.db
      .update(clientContacts)
      .set({
        clientSourceId: keep.sourceId,
        sourceId,
        isPrimary: false,
        ...(keepRestricted && contactRaw.portalRestricted !== true
          ? { rawJson: { ...contactRaw, portalRestricted: true } }
          : {}),
      })
      .where(eq(clientContacts.id, contact.id))
      .run();
    if (email) emails.add(email);
    if (sourceId) ids.add(sourceId);
    moved += 1;
  }
  // Whatever stayed behind was already on the kept client.
  ctx.db.delete(clientContacts).where(eq(clientContacts.clientSourceId, dup.sourceId)).run();

  // The duplicate's own address carries on as a contact.
  if (dupEmail && !emails.has(dupEmail)) {
    const sourceId = `contact-${crypto.randomUUID()}`;
    ctx.db
      .insert(clientContacts)
      .values({
        clientSourceId: keep.sourceId,
        sourceId,
        firstName: dup.firstName,
        lastName: dup.lastName,
        email: dup.email?.trim() ?? null,
        phone: dup.phone ?? dup.busPhone ?? null,
        mobilePhone: dup.mobPhone ?? null,
        isPrimary: false,
        rawJson: {
          id: sourceId,
          fname: dup.firstName ?? "",
          lname: dup.lastName ?? "",
          email: dup.email?.trim() ?? "",
          merged_from_client: dup.sourceId,
          ...(dupRestricted ? { portalRestricted: true } : {}),
        },
      })
      .run();
    moved += 1;
  }
  return moved;
}

const isDraft = (...values: Array<string | null | undefined>) =>
  values.some((v) => lc(v) === "draft");

type Merged = {
  counts: Counts;
  droppedCard: { paymentMethodId: string; label: string } | null;
};

/** Moves everything of `dup` onto `keep` and deletes `dup`. Runs inside one transaction. */
export function mergeClientRecords(ctx: OpContext, keep: ClientRow, dup: ClientRow): Merged {
  const { sqlite } = ctx;
  const counts: Counts = {};
  // Found before anything moves: only the duplicate's drafts are readdressed.
  const draftInvoiceIds = ctx.db
    .select()
    .from(invoices)
    .where(eq(invoices.clientSourceId, dup.sourceId))
    .all()
    .filter((d) => isDraft(d.status, d.v3Status, d.displayStatus))
    .map((d) => d.sourceId);
  const draftEstimateIds = ctx.db
    .select()
    .from(estimates)
    .where(eq(estimates.clientSourceId, dup.sourceId))
    .all()
    .filter((d) => isDraft(d.status, d.uiStatus, d.v3Status, d.displayStatus))
    .map((d) => d.sourceId);
  const rawId = rawIdJson(keep.sourceId);
  for (const [table, label] of CLIENT_LINKED_TABLES) {
    if (!hasColumn(ctx, table, "client_source_id")) continue;
    counts[label] = changes(
      sqlite
        .prepare(`UPDATE "${table}" SET client_source_id = ? WHERE client_source_id = ?`)
        .run(keep.sourceId, dup.sourceId),
    );
    if (!counts[label] || !hasColumn(ctx, table, "raw_json")) continue;
    // The FreshBooks client id inside the stored record, on the rows that just moved.
    for (const key of RAW_CLIENT_KEYS) {
      sqlite
        .prepare(
          `UPDATE "${table}" SET raw_json = json_set(raw_json, '$.${key}', json(?))
           WHERE client_source_id = ? AND json_valid(raw_json)
             AND CAST(json_extract(raw_json, '$.${key}') AS TEXT) = ?`,
        )
        .run(rawId, keep.sourceId, dup.sourceId);
    }
  }

  // As if they had been written for the kept client: name, address, tax number and email.
  counts.draftsReaddressed = readdressDocuments(
    ctx.db,
    keep,
    { invoiceIds: draftInvoiceIds, estimateIds: draftEstimateIds },
    { contacts: true },
  );
  counts.contacts = moveContacts(ctx, keep, dup);
  counts.clientAccess = moveClientAccess(ctx, keep, dup);

  // Client portal: the invited team (an address the kept client already has stays once), then the
  // open sessions and sign-in links, which stay valid because the addresses moved with them.
  counts.portalTeam = changes(
    sqlite
      .prepare(
        "UPDATE OR IGNORE client_portal_members SET client_source_id = ? WHERE client_source_id = ?",
      )
      .run(keep.sourceId, dup.sourceId),
  );
  sqlite.prepare("DELETE FROM client_portal_members WHERE client_source_id = ?").run(dup.sourceId);
  moveClientPortalRows(sqlite, dup.sourceId, keep.sourceId);

  // Saved card: one per client.
  let droppedCard: Merged["droppedCard"] = null;
  const dupCard = getSavedCard(ctx.db, dup.sourceId);
  if (dupCard) {
    if (getSavedCard(ctx.db, keep.sourceId)) {
      droppedCard = { paymentMethodId: dupCard.paymentMethodId, label: cardLabel(dupCard) };
      sqlite
        .prepare("DELETE FROM client_payment_methods WHERE client_source_id = ?")
        .run(dup.sourceId);
      counts.savedCard = 0;
    } else {
      sqlite
        .prepare(
          "UPDATE client_payment_methods SET client_source_id = ? WHERE client_source_id = ?",
        )
        .run(keep.sourceId, dup.sourceId);
      counts.savedCard = 1;
    }
  }
  // Cards being saved without a payment (card-setup.ts) are recorded on the client that's kept.
  sqlite
    .prepare("UPDATE stripe_card_setups SET client_source_id = ? WHERE client_source_id = ?")
    .run(keep.sourceId, dup.sourceId);
  // Agreements (#361) move to the client that's kept.
  sqlite
    .prepare("UPDATE agreements SET client_source_id = ? WHERE client_source_id = ?")
    .run(keep.sourceId, dup.sourceId);

  // Delete the duplicate (FreshBooks: "delete the duplicate client profile"), noting where it went.
  const raw = isRecord(dup.rawJson) ? dup.rawJson : {};
  const now = new Date().toISOString();
  ctx.db
    .update(clients)
    .set({
      visibilityState: 1,
      updatedAt: now,
      rawJson: { ...raw, vis_state: 1, merged_into: keep.sourceId, merged_at: now },
    })
    .where(eq(clients.sourceId, dup.sourceId))
    .run();

  recomputeClientBalances(ctx.db, keep.sourceId);
  recomputeClientBalances(ctx.db, dup.sourceId);
  return { counts, droppedCard };
}

export const mergeClients = defineOp({
  access: "session",
  input: MergeClientsInput,
  run: async (ctx, { sourceId, duplicateSourceId }) => {
    const auth = sessionOf(ctx);
    if (auth.member.role !== "owner" && auth.member.role !== "admin")
      throw new OpError(403, "Only owners and admins can merge clients");
    if (sourceId === duplicateSourceId)
      throw new OpError(400, "Choose two different clients to merge.");

    const result = inTransaction(ctx.db, () => {
      // Read inside the transaction, so nothing changes between the check and the move.
      const keep = requireClient(ctx, sourceId, "Client");
      const dup = requireClient(ctx, duplicateSourceId, "Duplicate client");
      const merged = mergeClientRecords(ctx, keep, dup);
      // The activity log entry is written in the same transaction as the merge.
      ctx.services.recordEvent("clients.merged", "domain-api", {
        userSourceId: auth.userSourceId,
        clientSourceId: keep.sourceId,
        clientName: clientDisplayName(keep),
        mergedClientSourceId: dup.sourceId,
        mergedClientName: clientDisplayName(dup),
        moved: merged.counts,
        removedCard: merged.droppedCard?.label ?? null,
      });
      return { ...merged, keepName: clientDisplayName(keep), dupName: clientDisplayName(dup) };
    });

    // Detach the card that was dropped (the kept client's card stays). After the commit, best
    // effort: the merge has happened either way.
    let cardDetached: boolean | null = null;
    if (result.droppedCard) {
      const stripe = getStripeConfig(ctx);
      cardDetached = false;
      if (stripe) {
        try {
          await detachStripePaymentMethod(stripe, result.droppedCard.paymentMethodId);
          cardDetached = true;
        } catch (err) {
          ctx.services.recordEvent("stripe.card_remove_failed", "domain-api", {
            clientSourceId: duplicateSourceId,
            message: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          });
        }
      }
    }

    return {
      ok: true as const,
      data: {
        sourceId,
        name: result.keepName,
        mergedSourceId: duplicateSourceId,
        mergedName: result.dupName,
        moved: result.counts,
        removedCard: result.droppedCard?.label ?? null,
        cardDetached,
      },
    };
  },
});

/**
 * POST /api/clients/:sourceId/dismiss-duplicates: clears `possible_duplicates` from a client made
 * by a checkout-link sale when staff confirm it's a different person (#949). A later checkout-link
 * sale with the same email flags it again (src/server/ops/stripe.ts). Owners and admins only.
 */
export const dismissClientDuplicates = defineOp({
  access: "session",
  input: DismissDuplicatesInput,
  run: (ctx, { sourceId }) => {
    const auth = sessionOf(ctx);
    if (auth.member.role !== "owner" && auth.member.role !== "admin")
      throw new OpError(403, "Only owners and admins can dismiss duplicate client notices");
    if (!auth.member.permissions.modules.clients)
      throw new OpError(403, "Your role doesn't have access to Clients");

    return inTransaction(ctx.db, () => {
      const client = requireClient(ctx, sourceId, "Client");
      const raw = isRecord(client.rawJson) ? client.rawJson : {};
      const dismissed = Array.isArray(raw[POSSIBLE_DUPLICATES])
        ? (raw[POSSIBLE_DUPLICATES] as unknown[]).map(String)
        : [];
      if (POSSIBLE_DUPLICATES in raw) {
        const nextRaw = { ...raw };
        delete nextRaw[POSSIBLE_DUPLICATES];
        const now = new Date().toISOString();
        ctx.db
          .update(clients)
          .set({ updatedAt: now, rawJson: nextRaw })
          .where(eq(clients.sourceId, client.sourceId))
          .run();
        if (dismissed.length > 0) {
          ctx.services.recordEvent("clients.duplicates_dismissed", "domain-api", {
            userSourceId: auth.userSourceId,
            clientSourceId: client.sourceId,
            clientName: clientDisplayName(client),
            dismissedSourceIds: dismissed,
          });
        }
      }
      return {
        ok: true as const,
        data: {
          sourceId: client.sourceId,
          dismissed,
        },
      };
    });
  },
});

export const clientMergeOps = {
  "clients.merge": mergeClients,
  "clients.dismissDuplicates": dismissClientDuplicates,
} as const;
