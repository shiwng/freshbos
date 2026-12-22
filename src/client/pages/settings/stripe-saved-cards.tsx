/**
 * Settings → Payments → "Link saved cards from Stripe" (#648).
 *
 * After Stripe copied customers and their saved cards into this Stripe account (for example from
 * the account FreshBooks Payments used: docs/moving-saved-cards-from-freshbooks.md), this finds them,
 * matches each to a client, and saves its card as the client's saved payment method. A dry run is
 * shown first; nothing is saved until "Link". Nothing is ever charged.
 *
 * API: /api/settings/stripe-saved-cards/preview and /apply (src/server/ops/stripe-card-link.ts).
 */
import { useRef, useState } from "react";
import { apiGet, apiSend, errorMessage } from "../../lib/api";
import { useCanRequest } from "../../lib/can";
import { MOVING_CARDS_GUIDE_URL } from "../../lib/docs-links";
import { ClientPicker } from "../../components/client-picker";
import { useToast } from "../../components/toast";

type LinkClient = { sourceId: string; name: string; currency: string | null };
type LinkRow = {
  customerId: string;
  name: string | null;
  email: string | null;
  currency: string | null;
  method: { paymentMethodId: string; label: string; expired: boolean; methodType: string } | null;
  otherMethods: number;
  matchedBy: "metadata" | "email" | null;
  candidates: LinkClient[];
  status:
    | "ready"
    | "ambiguous"
    | "no_client"
    | "no_method"
    | "expired"
    | "linked"
    | "linked_elsewhere";
  currentMethod: string | null;
  /** The client this card is already saved on (any match), when it is (#702). */
  savedOn?: LinkClient | null;
};
type PreviewPage = { data: LinkRow[]; nextCursor: string | null };
type ApplyResult = {
  customerId: string;
  clientSourceId: string;
  status: "linked" | "skipped";
  reason?: string;
};

/** Links per apply request (the server's APPLY_MAX). */
const APPLY_BATCH = 20;

const STATUS_TEXT: Record<LinkRow["status"], string> = {
  ready: "Ready to link",
  ambiguous: "Several clients have this email: choose one",
  no_client: "No client with this email: choose one",
  no_method: "No card or bank account saved",
  expired: "Card expired",
  linked: "Already linked",
  linked_elsewhere: "Already saved for another client",
};

/** Rows that can be linked, and which are ticked at first: one Stripe customer per client. */
function initialChoices(rows: LinkRow[]) {
  const picked = new Map<string, string>();
  const checked = new Set<string>();
  const taken = new Set<string>();
  for (const r of rows) {
    if (r.candidates.length === 1) picked.set(r.customerId, r.candidates[0].sourceId);
    if (r.status !== "ready" || r.currentMethod) continue;
    const client = r.candidates[0]?.sourceId;
    // Stripe lists newest customers first: a client's newest customer wins, the rest wait.
    if (!client || taken.has(client)) continue;
    taken.add(client);
    checked.add(r.customerId);
  }
  return { picked, checked };
}

/**
 * A row that can be ticked: it has a card, and a matched client or (no match) one the owner can pick
 * by hand (#657).
 */
/**
 * What a hand-picked client (the picker, or the menu of an ambiguous row) already has saved, as
 * looked up after the pick (#664). `label` is undefined while it loads.
 */
export type HandPick = { clientSourceId: string; label?: string | null };

/**
 * The saved method linking this row would replace: for a client picked by hand, the one looked up
 * for that client (null while it loads or when it has none); else the matched client's, from the
 * preview.
 */
export function replacedMethodOf(r: LinkRow, hand: HandPick | undefined): string | null {
  if (hand) return hand.label ?? null;
  return r.currentMethod;
}

/**
 * The Status column before Link: the preview's status, except that a client picked by hand answers
 * "choose one" (#702), and a card already saved on a client names that client.
 */
export function statusText(r: LinkRow, hand: HandPick | undefined): string {
  if (r.status === "linked_elsewhere" && r.savedOn) return `Already saved for ${r.savedOn.name}`;
  if (r.status === "linked" && r.savedOn && r.candidates.length > 1)
    return `Already saved for ${r.savedOn.name}`;
  if (hand && (r.status === "no_client" || r.status === "ambiguous"))
    return r.method?.expired ? STATUS_TEXT.expired : STATUS_TEXT.ready;
  return STATUS_TEXT[r.status];
}

export function linkable(r: LinkRow): boolean {
  return Boolean(r.method) && r.status !== "linked_elsewhere" && r.status !== "linked";
}

export function StripeSavedCardsLink() {
  const can = useCanRequest();
  const toast = useToast();
  const [rows, setRows] = useState<LinkRow[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<Map<string, string>>(new Map());
  const [results, setResults] = useState<Map<string, ApplyResult>>(new Map());
  const [hand, setHand] = useState<Map<string, HandPick>>(new Map());
  const stop = useRef(false);
  /** The client last picked by hand per Stripe customer, so a slow lookup can't win over a newer pick. */
  const latestPick = useRef(new Map<string, string>());

  /**
   * A client picked by hand: ticked when it has no saved card; when it has one, left unticked with
   * "Replaces …", like a matched client with a card, so replacing it is a deliberate tick (#664).
   */
  async function chooseClient(customerId: string, clientSourceId: string) {
    latestPick.current.set(customerId, clientSourceId);
    setPicked((prev) => {
      const next = new Map(prev);
      if (clientSourceId) next.set(customerId, clientSourceId);
      else next.delete(customerId);
      return next;
    });
    toggle(customerId, false);
    setHand((prev) => {
      const next = new Map(prev);
      if (clientSourceId) next.set(customerId, { clientSourceId });
      else next.delete(customerId);
      return next;
    });
    if (!clientSourceId) return;
    let label: string | null = null;
    try {
      const res = await apiGet<{ data: { label: string } | null }>(
        `/api/clients/${encodeURIComponent(clientSourceId)}/saved-card`,
      );
      label = res.data?.label ?? null;
    } catch {
      // Unknown: leave it unticked, as for a client with a card; Link reports what it finds.
      label = "saved card (couldn't be checked)";
    }
    // Another client was picked meanwhile: its own lookup decides.
    if (latestPick.current.get(customerId) !== clientSourceId) return;
    setHand((prev) => new Map(prev).set(customerId, { clientSourceId, label }));
    if (!label) toggle(customerId, true);
  }

  async function findCards() {
    setLoading(true);
    setError(null);
    setResults(new Map());
    setHand(new Map());
    latestPick.current = new Map();
    stop.current = false;
    const all: LinkRow[] = [];
    try {
      let cursor: string | null = null;
      do {
        const page: PreviewPage = await apiSend<PreviewPage>(
          "/api/settings/stripe-saved-cards/preview",
          "POST",
          { startingAfter: cursor },
        );
        all.push(...page.data);
        setRows([...all]);
        cursor = page.nextCursor;
      } while (cursor && !stop.current);
    } catch (err) {
      setError(errorMessage(err, "Stripe couldn't be read"));
    } finally {
      const init = initialChoices(all);
      setChecked(init.checked);
      setPicked(init.picked);
      setRows(all);
      setLoading(false);
    }
  }

  async function link() {
    if (!rows) return;
    const chosen = rows.filter((r) => checked.has(r.customerId) && picked.get(r.customerId));
    if (!chosen.length) return;
    setApplying(true);
    const done = new Map(results);
    let linked = 0;
    try {
      for (let i = 0; i < chosen.length; i += APPLY_BATCH) {
        const batch = chosen.slice(i, i + APPLY_BATCH);
        const res = await apiSend<{ data: ApplyResult[] }>(
          "/api/settings/stripe-saved-cards/apply",
          "POST",
          {
            links: batch.map((r) => ({
              customerId: r.customerId,
              paymentMethodId: r.method!.paymentMethodId,
              clientSourceId: picked.get(r.customerId)!,
              replace: Boolean(replacedMethodOf(r, hand.get(r.customerId))),
            })),
          },
        );
        for (const result of res.data) {
          done.set(result.customerId, result);
          if (result.status === "linked") linked++;
        }
        setResults(new Map(done));
      }
      toast(`${linked} saved ${linked === 1 ? "card" : "cards"} linked`, "success");
      setChecked(new Set());
    } catch (err) {
      toast(errorMessage(err, "The cards couldn't be linked"), "error");
    } finally {
      setApplying(false);
    }
  }

  const toggle = (id: string, on: boolean) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const chosenCount = rows
    ? rows.filter((r) => checked.has(r.customerId) && picked.get(r.customerId)).length
    : 0;
  const ready = rows?.filter((r) => r.status === "ready").length ?? 0;

  if (!can("POST", "/api/settings/stripe-saved-cards/preview")) return null;

  return (
    <div
      style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 20 }}
      data-testid="stripe-saved-cards-link"
    >
      <div style={{ fontSize: 15, fontWeight: 700, color: "var(--text)" }}>
        Link saved cards from Stripe
      </div>
      <div
        style={{
          fontSize: 13,
          color: "var(--text-muted)",
          marginTop: 4,
          lineHeight: 1.5,
          maxWidth: 680,
        }}
      >
        Moving from FreshBooks Payments or another Stripe account? Once Stripe has copied your
        customers and their saved cards into this Stripe account, this finds them and saves each
        card on the matching client (by the client id in the customer's metadata, else by email), so
        Charge card, AutoPay and the client portal can use it. You see the matches first. Nothing is
        charged.{" "}
        <a className="text-link" href={MOVING_CARDS_GUIDE_URL} target="_blank" rel="noreferrer">
          How to copy the cards
        </a>
      </div>
      <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={findCards}
          disabled={loading || applying}
        >
          {loading ? "Reading Stripe…" : rows ? "Look again" : "Find saved cards in Stripe"}
        </button>
        {loading ? (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              stop.current = true;
            }}
          >
            Stop
          </button>
        ) : null}
        {rows && !loading ? (
          <button
            type="button"
            className="btn btn-primary"
            onClick={link}
            disabled={applying || chosenCount === 0}
          >
            {applying
              ? "Linking…"
              : `Link ${chosenCount} saved ${chosenCount === 1 ? "card" : "cards"}`}
          </button>
        ) : null}
      </div>
      {error ? (
        <div role="alert" style={{ fontSize: 12.5, color: "var(--danger-text)", marginTop: 8 }}>
          {error}
        </div>
      ) : null}
      {rows ? (
        <div style={{ fontSize: 12.5, color: "var(--text-secondary)", marginTop: 10 }}>
          {loading ? "Read" : "Found"} {rows.length} Stripe{" "}
          {rows.length === 1 ? "customer" : "customers"}: {ready} ready to link.
        </div>
      ) : null}
      {rows && rows.length ? (
        <div className="table-wrap" style={{ marginTop: 10 }}>
          <table className="tbl" style={{ fontSize: 13 }}>
            <thead>
              <tr>
                <th />
                <th style={{ textAlign: "left" }}>Stripe customer</th>
                <th style={{ textAlign: "left" }}>Card</th>
                <th style={{ textAlign: "left" }}>Client</th>
                <th style={{ textAlign: "left" }}>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const result = results.get(r.customerId);
                const can = linkable(r) && result?.status !== "linked";
                const client = picked.get(r.customerId);
                const clientInfo = r.candidates.find((c) => c.sourceId === client);
                const handPick = hand.get(r.customerId);
                const replaces = replacedMethodOf(r, handPick);
                const currencyNote =
                  r.currency && clientInfo?.currency && r.currency !== clientInfo.currency
                    ? `Stripe customer is in ${r.currency}, client in ${clientInfo.currency}`
                    : null;
                return (
                  <tr key={r.customerId}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Link ${r.name || r.email || r.customerId}`}
                        checked={checked.has(r.customerId)}
                        disabled={!can || applying}
                        onChange={(e) => toggle(r.customerId, e.target.checked)}
                      />
                    </td>
                    <td>
                      <div>{r.name || r.email || "(no name)"}</div>
                      <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                        {r.name && r.email ? `${r.email} · ` : ""}
                        <code>{r.customerId}</code>
                      </div>
                    </td>
                    <td>
                      {r.method ? r.method.label : "—"}
                      {r.method?.expired ? (
                        <span style={{ color: "var(--amber)" }}> (expired)</span>
                      ) : null}
                      {r.otherMethods ? (
                        <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                          +{r.otherMethods} more in Stripe
                        </div>
                      ) : null}
                    </td>
                    <td>
                      {r.candidates.length > 1 && linkable(r) ? (
                        <select
                          className="input"
                          aria-label={`Client for ${r.email || r.customerId}`}
                          value={client ?? ""}
                          disabled={applying}
                          onChange={(e) => void chooseClient(r.customerId, e.target.value)}
                        >
                          <option value="">Choose a client…</option>
                          {r.candidates.map((c) => (
                            <option key={c.sourceId} value={c.sourceId}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      ) : r.candidates.length === 1 ? (
                        <>
                          {r.candidates[0].name}
                          <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                            {r.matchedBy === "metadata" ? "by client id" : "by email"}
                          </div>
                        </>
                      ) : r.method && linkable(r) ? (
                        <ClientPicker
                          value={client ?? ""}
                          ariaLabel={`Client for ${r.email || r.name || r.customerId}`}
                          placeholder="Choose a client…"
                          disabled={applying}
                          onChange={(v) => void chooseClient(r.customerId, v)}
                        />
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {result ? (
                        result.status === "linked" ? (
                          <span style={{ color: "var(--success)" }}>Linked</span>
                        ) : (
                          <span style={{ color: "var(--amber)" }}>Skipped: {result.reason}</span>
                        )
                      ) : (
                        <>
                          {statusText(r, handPick)}
                          {handPick && handPick.label === undefined ? (
                            <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                              Checking the client's saved card…
                            </div>
                          ) : replaces ? (
                            <div style={{ color: "var(--amber)", fontSize: 12 }}>
                              Replaces the client's {replaces}
                              {checked.has(r.customerId) ? "" : ". Tick to replace it."}
                            </div>
                          ) : null}
                          {currencyNote ? (
                            <div style={{ color: "var(--text-muted)", fontSize: 12 }}>
                              {currencyNote}
                            </div>
                          ) : null}
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
