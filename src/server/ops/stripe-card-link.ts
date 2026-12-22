/**
 * Settings → Payments → "Link saved cards from Stripe" (#648).
 *
 * After Stripe copies a business's customers and their saved cards from another Stripe account (for
 * example the one FreshBooks Payments kept) into the account Freshbos uses (docs/moving-saved-cards-
 * from-freshbooks.md), this matches those Stripe customers to Freshbos clients and saves each one's
 * card as the client's saved payment method, so Charge card, AutoPay and the client portal's "Pay
 * with saved card" can use it. Nothing is charged, and nothing in Stripe is changed.
 *
 * - POST /api/settings/stripe-saved-cards/preview: one page of the Stripe account's customers (a
 *   dry run; nothing is saved), each with the card it would link and the client it matched: by a
 *   client id in the customer's metadata first (the FreshBooks client id that imported clients keep
 *   as their id, or Freshbos's own `freshbos_client_source_id`), else by exact email. A customer
 *   whose email belongs to several clients is "ambiguous": the owner picks one. A customer that
 *   another business sharing the Stripe account made (its `freshbos_business` names that business)
 *   is left out, and Freshbos's own client id is trusted only on customers this business made. The browser asks
 *   for page after page (`nextCursor`), so a large account never runs past a Worker's subrequest
 *   limit in one call: PAGE_SIZE customers, plus one payment-method list per customer that has no
 *   default card.
 * - POST /api/settings/stripe-saved-cards/apply: links up to APPLY_MAX chosen customers. Each is
 *   read from Stripe again first (the payment method must still be attached to that customer), and
 *   a client's existing saved card is only replaced when the owner said so. The replaced card stays
 *   in Stripe (unlike replacing a card from the client portal) so the link is easy to undo.
 *
 * Owners and admins only.
 */
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { clientContacts, clientPaymentMethods, clients } from "../../db/schema";
import { inJsonArray } from "../../db/sql-lists";
import { cardLabel, getSavedCard, storeSavedCard } from "../payments/saved-cards";
import { inTransaction } from "../repositories/resources";
import { clientDisplayName } from "../repositories/record-labels";
import {
  businessTagOfStripeObject,
  getStripeCustomer,
  getStripeCustomerPaymentMethod,
  listStripeCustomerPaymentMethods,
  listStripeCustomersPage,
  savedMethodFromPaymentMethod,
  stripeObjectOfOtherBusiness,
} from "../stripe";
import type { SavedCardDetails, StripeConfig } from "../stripe";
import { sessionOf } from "./domain-shared";
import { businessTagOf, getStripeConfig } from "./public-shared";
import { assertVisible, canSeeClient, filterVisible } from "./record-scope";
import { defineOp, OpError } from "./types";
import type { OpContext } from "./types";

/** Customers per preview call: with one payment-method list each, well under 50 subrequests. */
export const PAGE_SIZE = 25;
/** Links per apply call (two Stripe reads each: the customer, then its method): under 50 subrequests. */
export const APPLY_MAX = 20;

type ClientRow = typeof clients.$inferSelect;

export type LinkMethod = {
  paymentMethodId: string;
  methodType: string;
  label: string;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
  /** A card whose expiry month has passed: Stripe would decline it. */
  expired: boolean;
};

export type LinkClient = { sourceId: string; name: string; currency: string | null };

export type LinkRow = {
  customerId: string;
  name: string | null;
  email: string | null;
  /** The Stripe customer's currency, when Stripe has one for it. */
  currency: string | null;
  /** The card or bank account it would link (the customer's default, else the newest). */
  method: LinkMethod | null;
  /** How many other savable methods the customer has (only the one above is linked). */
  otherMethods: number;
  /** "metadata" (a client id in the customer's metadata) or "email". */
  matchedBy: "metadata" | "email" | null;
  /** The matched client, or the clients to choose between when the email is ambiguous. */
  candidates: LinkClient[];
  status:
    | "ready"
    | "ambiguous"
    | "no_client"
    | "no_method"
    | "expired"
    /** The client's saved method is already this one. */
    | "linked"
    /** This method is already some other client's saved method. */
    | "linked_elsewhere";
  /** The matched client's current saved method, when it has a different one. */
  currentMethod: string | null;
  /**
   * The client this method is already saved on, whatever the match: the preview says "Already saved
   * for <client>" and the row can't be linked to anyone else (#702).
   */
  savedOn: LinkClient | null;
};

function requireOwnerOrAdmin(ctx: OpContext) {
  const { member } = sessionOf(ctx);
  if (member.role === "owner") return;
  if (member.role !== "admin")
    throw new OpError(403, "Only owners and admins can link saved cards");
  if (!member.permissions.modules.settings)
    throw new OpError(403, "Role 'admin' does not have access to Business Settings");
  if (!member.permissions.modules.clients)
    throw new OpError(403, "Role 'admin' does not have access to Clients");
  if (!member.permissions.modules.payments)
    throw new OpError(403, "Role 'admin' does not have access to Payments");
}

function requireStripe(ctx: OpContext): StripeConfig {
  const stripe = getStripeConfig(ctx);
  if (!stripe) throw new OpError(409, "Add your Stripe secret key in Settings → Payments first.");
  return stripe;
}

function stripeFailure(err: unknown): OpError {
  return new OpError(502, err instanceof Error ? err.message : "Stripe couldn't be reached");
}

/** Whether a card's expiry month is before `now`'s. */
export function isExpired(
  m: { expMonth: number | null; expYear: number | null },
  now = new Date(),
): boolean {
  if (!m.expMonth || !m.expYear) return false;
  const y = now.getUTCFullYear();
  return m.expYear < y || (m.expYear === y && m.expMonth < now.getUTCMonth() + 1);
}

function toLinkMethod(m: SavedCardDetails): LinkMethod {
  return {
    paymentMethodId: m.paymentMethodId,
    methodType: m.methodType ?? "card",
    label: cardLabel({ ...m, methodType: m.methodType ?? "card" }),
    brand: m.brand,
    last4: m.last4,
    expMonth: m.expMonth,
    expYear: m.expYear,
    expired: isExpired(m),
  };
}

const idOf = (v: unknown): string | null =>
  typeof v === "string" ? v : v && typeof v === "object" && "id" in v ? String(v.id) : null;

/** The customer's default card or payment method, when it's one AutoPay can charge. */
function defaultMethodOf(customer: Record<string, any>): SavedCardDetails | null {
  const pm = customer.invoice_settings?.default_payment_method;
  if (pm && typeof pm === "object") {
    const m = savedMethodFromPaymentMethod(customer.id, pm);
    if (m) return m;
  }
  const source = customer.default_source;
  if (source && typeof source === "object" && source.object === "card")
    return savedMethodFromPaymentMethod(customer.id, source);
  return null;
}

/** Picks the method to link from a customer's list: the newest card that hasn't expired, else the newest. */
function pickMethod(methods: SavedCardDetails[]): SavedCardDetails | null {
  return methods.find((m) => !isExpired(m)) ?? methods[0] ?? null;
}

/**
 * Normalized metadata keys that name a client: `client_id`, `freshbooks_client_id`, `customerid`,
 * `userid`, `freshbos_client_source_id`, …
 */
function isClientIdKey(key: string): boolean {
  const k = key.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
  return /(client|customer|user)(source)?id$/.test(k);
}

/** Freshbos's own client id key (`freshbos_client_source_id`), which names a client of the business that wrote it. */
function isFreshbosClientIdKey(key: string): boolean {
  return key.toLowerCase().replaceAll(/[^a-z0-9]/g, "") === "freshbosclientsourceid";
}

/**
 * The metadata client ids of a customer this business may match on. Freshbos's own client id is
 * another business's when another business made the customer, and unknown when it carries no tag
 * (a customer copied from elsewhere), so it counts only on customers tagged with this business.
 */
function clientIdsOf(customer: Record<string, any>, business: string): string[] {
  const ownTag = businessTagOfStripeObject(customer) === business;
  const ids: string[] = [];
  for (const [k, v] of Object.entries((customer.metadata ?? {}) as Record<string, unknown>)) {
    if (!isClientIdKey(k) || typeof v !== "string" || !v.trim()) continue;
    if (isFreshbosClientIdKey(k) && !ownTag) continue;
    ids.push(v.trim());
  }
  return ids;
}

function linkClient(c: ClientRow): LinkClient {
  return {
    sourceId: c.sourceId,
    name: clientDisplayName(c) ?? c.sourceId,
    currency: c.currencyCode ?? null,
  };
}

const notDeleted = sql`coalesce(${clients.visibilityState}, 0) <> 1`;

/** The clients a page of customers could match, by metadata id and by email. */
function loadCandidates(ctx: OpContext, customers: Record<string, any>[]) {
  const business = businessTagOf(ctx);
  const ids = new Set<string>();
  const emails = new Set<string>();
  for (const c of customers) {
    for (const id of clientIdsOf(c, business)) ids.add(id);
    const email = typeof c.email === "string" ? c.email.trim().toLowerCase() : "";
    if (email) emails.add(email);
  }
  const byId = new Map<string, ClientRow>();
  if (ids.size)
    for (const row of ctx.db
      .select()
      .from(clients)
      .where(and(inJsonArray(clients.sourceId, [...ids]), notDeleted))
      .all())
      byId.set(row.sourceId, row);
  const byEmail = new Map<string, Map<string, ClientRow>>();
  const add = (email: string | null, row: ClientRow) => {
    const key = (email ?? "").trim().toLowerCase();
    if (!key) return;
    const m = byEmail.get(key) ?? new Map<string, ClientRow>();
    m.set(row.sourceId, row);
    byEmail.set(key, m);
  };
  if (emails.size) {
    const list = [...emails];
    for (const row of ctx.db
      .select()
      .from(clients)
      .where(and(inJsonArray(sql`lower(trim(${clients.email}))`, list), notDeleted))
      .all())
      add(row.email, row);
    const contacts = ctx.db
      .select({ clientSourceId: clientContacts.clientSourceId, email: clientContacts.email })
      .from(clientContacts)
      .where(inJsonArray(sql`lower(trim(${clientContacts.email}))`, list))
      .all();
    const missing = [...new Set(contacts.map((c) => c.clientSourceId))];
    const owners = new Map(
      missing.length
        ? ctx.db
            .select()
            .from(clients)
            .where(and(inJsonArray(clients.sourceId, missing), notDeleted))
            .all()
            .map((r) => [r.sourceId, r] as const)
        : [],
    );
    for (const c of contacts) {
      const row = owners.get(c.clientSourceId);
      if (row) add(c.email, row);
    }
  }
  return { byId, byEmail };
}

function matchCustomer(
  customer: Record<string, any>,
  cands: ReturnType<typeof loadCandidates>,
  business: string,
): { by: "metadata" | "email" | null; clients: ClientRow[] } {
  const email = typeof customer.email === "string" ? customer.email.trim().toLowerCase() : "";
  const found = email ? cands.byEmail.get(email) : undefined;
  for (const id of clientIdsOf(customer, business)) {
    const row = cands.byId.get(id);
    if (!row) continue;
    // The id names one client and the email others only: the id may be some other system's, so the
    // owner chooses.
    if (found?.size && !found.has(row.sourceId))
      return { by: "metadata", clients: [row, ...found.values()] };
    return { by: "metadata", clients: [row] };
  }
  if (found?.size) return { by: "email", clients: [...found.values()] };
  return { by: null, clients: [] };
}

/** The (not deleted) client row a Stripe payment method is saved on, or null. */
function savedOnClientRow(ctx: OpContext, paymentMethodId: string): ClientRow | null {
  const row = ctx.db
    .select()
    .from(clientPaymentMethods)
    .innerJoin(clients, eq(clients.sourceId, clientPaymentMethods.clientSourceId))
    .where(and(eq(clientPaymentMethods.paymentMethodId, paymentMethodId), notDeleted))
    .get();
  return row ? row.clients : null;
}

export const PreviewInput = z.object({
  startingAfter: z
    .string()
    .regex(/^cus_[A-Za-z0-9]+$/)
    .nullish(),
});

export const preview = defineOp({
  access: "session",
  input: PreviewInput,
  run: async (ctx, { startingAfter }) => {
    requireOwnerOrAdmin(ctx);
    const stripe = requireStripe(ctx);
    let page: Awaited<ReturnType<typeof listStripeCustomersPage>>;
    try {
      page = await listStripeCustomersPage(stripe, { limit: PAGE_SIZE, startingAfter });
    } catch (err) {
      throw stripeFailure(err);
    }
    const business = businessTagOf(ctx);
    // Another business sharing the Stripe account made these customers: theirs, never listed here.
    const customers = page.data.filter(
      (c) => typeof c.id === "string" && !c.deleted && !stripeObjectOfOtherBusiness(c, business),
    );
    const cands = loadCandidates(ctx, customers);
    const rows: LinkRow[] = [];
    for (const customer of customers) {
      const customerId = String(customer.id);
      const match = matchCustomer(customer, cands, business);
      const visibleClients = filterVisible(ctx, "clients", match.clients);
      // Omit Stripe customers matched exclusively to clients outside the caller's Client Access.
      if (match.clients.length > 0 && visibleClients.length === 0) continue;
      let method = defaultMethodOf(customer);
      let otherMethods = 0;
      // No default card: list the customer's payment methods (the copy may not keep the default).
      let listed: SavedCardDetails[] | null = null;
      if (!method) {
        try {
          listed = (await listStripeCustomerPaymentMethods(stripe, customerId))
            .map((pm) => savedMethodFromPaymentMethod(customerId, pm))
            .filter((m): m is SavedCardDetails => Boolean(m));
        } catch (err) {
          throw stripeFailure(err);
        }
        method = pickMethod(listed);
        otherMethods = Math.max(0, listed.length - 1);
      }
      const linkMethod = method ? toLinkMethod(method) : null;
      // Already some client's saved method, matched or not (a bank account saved by hand, #702).
      const savedOnRow = linkMethod ? savedOnClientRow(ctx, linkMethod.paymentMethodId) : null;
      // Omit rows whose saved method belongs to a client outside the caller's Client Access.
      if (savedOnRow && filterVisible(ctx, "clients", [savedOnRow]).length === 0) continue;
      const savedOn = savedOnRow ? linkClient(savedOnRow) : null;
      const candidates = visibleClients.map(linkClient);
      const matchedBy =
        candidates.length === 0
          ? null
          : match.by === "metadata" &&
              visibleClients.some((c) => c.sourceId === match.clients[0]?.sourceId)
            ? "metadata"
            : "email";
      let status: LinkRow["status"];
      let currentMethod: string | null = null;
      if (!linkMethod) status = "no_method";
      else if (savedOn)
        status = candidates.some((c) => c.sourceId === savedOn.sourceId)
          ? "linked"
          : "linked_elsewhere";
      else if (!candidates.length) status = "no_client";
      else if (candidates.length > 1) status = "ambiguous";
      else {
        const current = getSavedCard(ctx.db, candidates[0].sourceId);
        status = linkMethod.expired ? "expired" : "ready";
        if (current && current.paymentMethodId !== linkMethod.paymentMethodId)
          currentMethod = cardLabel(current);
      }
      rows.push({
        customerId,
        name: typeof customer.name === "string" ? customer.name : null,
        email: typeof customer.email === "string" ? customer.email : null,
        currency: typeof customer.currency === "string" ? customer.currency.toUpperCase() : null,
        method: linkMethod,
        otherMethods,
        matchedBy,
        candidates,
        status,
        currentMethod,
        savedOn,
      });
    }
    const last = idOf(customers.at(-1)) ?? idOf(page.data.at(-1));
    return {
      ok: true as const,
      data: rows,
      nextCursor: page.hasMore && last ? last : null,
    };
  },
});

export const ApplyInput = z.object({
  links: z
    .array(
      z.object({
        customerId: z.string().regex(/^cus_[A-Za-z0-9]+$/),
        paymentMethodId: z.string().regex(/^(pm|card|src)_[A-Za-z0-9]+$/),
        clientSourceId: z.string().min(1).max(200),
        /** Replace the client's current saved method (off by default). */
        replace: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(APPLY_MAX),
});

export type ApplyResult = {
  customerId: string;
  clientSourceId: string;
  status: "linked" | "skipped";
  reason?: string;
  method?: string;
};

export const apply = defineOp({
  access: "session",
  input: ApplyInput,
  run: async (ctx, { links }) => {
    requireOwnerOrAdmin(ctx);
    const stripe = requireStripe(ctx);
    const business = businessTagOf(ctx);
    const actor = sessionOf(ctx).userSourceId;
    for (const link of links) {
      const client = ctx.db
        .select()
        .from(clients)
        .where(eq(clients.sourceId, link.clientSourceId))
        .get();
      if (client) assertVisible(ctx, "clients", client);
      else if (!canSeeClient(ctx, link.clientSourceId)) throw new OpError(404, "Client not found");
    }
    const results: ApplyResult[] = [];
    const seenClients = new Set<string>();
    for (const link of links) {
      const skip = (reason: string) =>
        results.push({
          customerId: link.customerId,
          clientSourceId: link.clientSourceId,
          status: "skipped",
          reason,
        });
      if (seenClients.has(link.clientSourceId)) {
        skip("Another customer in this batch is already being linked to this client.");
        continue;
      }
      const client = ctx.db
        .select()
        .from(clients)
        .where(eq(clients.sourceId, link.clientSourceId))
        .get();
      if (!client || (client.visibilityState ?? 0) === 1) {
        skip("Client not found");
        continue;
      }
      let pm: Record<string, any> | null;
      try {
        // A customer, or card, that another business sharing the Stripe account made is theirs:
        // never saved here, where Charge Card could charge it and removing it would detach it.
        const customer = await getStripeCustomer(stripe, link.customerId);
        if (!customer || stripeObjectOfOtherBusiness(customer, business)) {
          skip("Stripe has no customer with that id for this business");
          continue;
        }
        pm = await getStripeCustomerPaymentMethod(stripe, link.customerId, link.paymentMethodId);
        if (pm && stripeObjectOfOtherBusiness(pm, business)) pm = null;
      } catch (err) {
        skip(err instanceof Error ? err.message : "Stripe couldn't be reached");
        continue;
      }
      const attachedTo = idOf(pm?.customer);
      const method =
        pm && (attachedTo === null || attachedTo === link.customerId)
          ? savedMethodFromPaymentMethod(link.customerId, pm)
          : null;
      if (!method) {
        skip("Stripe has no card or bank account with that id on this customer");
        continue;
      }
      const outcome = inTransaction(ctx.db, () => {
        const current = getSavedCard(ctx.db, link.clientSourceId);
        if (current?.paymentMethodId === method.paymentMethodId) return "already" as const;
        if (current && !link.replace) return "has_card" as const;
        const elsewhere = ctx.db
          .select({ clientSourceId: clientPaymentMethods.clientSourceId })
          .from(clientPaymentMethods)
          .where(eq(clientPaymentMethods.paymentMethodId, method.paymentMethodId))
          .get();
        if (elsewhere) return { elsewhere: elsewhere.clientSourceId };
        const replaced = storeSavedCard(ctx.db, link.clientSourceId, method);
        ctx.services.recordEvent("clients.card_saved", "domain-api", {
          userSourceId: actor,
          clientSourceId: link.clientSourceId,
          card: cardLabel(method),
          linkedFromStripe: link.customerId,
          ...(replaced ? { replaced: cardLabel(replaced) } : {}),
        });
        return "linked" as const;
      });
      seenClients.add(link.clientSourceId);
      if (outcome === "has_card") skip("The client already has a saved card");
      else if (typeof outcome === "object") {
        // Says which client, so the owner can find it (#702) — only when the caller may see it.
        const owner = ctx.db
          .select()
          .from(clients)
          .where(eq(clients.sourceId, outcome.elsewhere))
          .get();
        const visibleOwner =
          owner && filterVisible(ctx, "clients", [owner]).length > 0 ? owner : null;
        const what = (method.methodType ?? "card") === "card" ? "card" : "payment method";
        skip(
          visibleOwner
            ? `That ${what} is already saved for ${clientDisplayName(visibleOwner) ?? visibleOwner.sourceId}`
            : `That ${what} is already saved for another client`,
        );
      } else
        results.push({
          customerId: link.customerId,
          clientSourceId: link.clientSourceId,
          status: "linked",
          method: cardLabel(method),
        });
    }
    return { ok: true as const, data: results };
  },
});

export const stripeCardLinkOps = {
  "payments.stripeCardLink.preview": preview,
  "payments.stripeCardLink.apply": apply,
};
