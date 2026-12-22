/**
 * Catch-up dates skipped because the books are locked (Settings → Accounting).
 *
 * Recurring invoices, recurring expenses and retainers catch up on missed dates by back-dating into
 * them. A missed date on or before the lock date is skipped instead (FreshBooks: nothing can be
 * added on or before the lock date). The alarm collects what each of the three skipped and records
 * one `automation.locked_dates_skipped` event, so the owner gets a single notification listing it.
 */
export type LockedSkipKind = "recurring_invoice" | "recurring_expense" | "retainer";

export type LockedSkip = {
  kind: LockedSkipKind;
  sourceId: string;
  /** What the owner recognises it by: the client, the vendor, the retainer's title. */
  label: string;
  dates: string[];
};

export const LOCKED_SKIP_EVENT = "automation.locked_dates_skipped";

type RecordEvent = (type: string, source: string, payload: Record<string, unknown>) => void;

/** Adds one skipped date to the collector, grouped by the template it belongs to. */
export function addLockedSkip(
  into: LockedSkip[] | undefined,
  item: Omit<LockedSkip, "dates">,
  date: string,
): void {
  if (!into) return;
  const existing = into.find((s) => s.kind === item.kind && s.sourceId === item.sourceId);
  if (existing) existing.dates.push(date);
  else into.push({ ...item, dates: [date] });
}

/** Records one event for everything skipped in this alarm run (nothing when nothing was). */
export function recordLockedSkips(recordEvent: RecordEvent, skips: LockedSkip[]): void {
  if (!skips.length) return;
  recordEvent(LOCKED_SKIP_EVENT, "recurring", {
    items: skips,
    dates: skips.reduce((n, s) => n + s.dates.length, 0),
  });
}

const KIND_LABEL: Record<LockedSkipKind, string> = {
  recurring_invoice: "Recurring invoice",
  recurring_expense: "Recurring expense",
  retainer: "Retainer",
};

/** The notification's text: a title and one line per template with its skipped dates. */
export function lockedSkipsNotification(
  payload: Record<string, unknown>,
  /** Which templates the reader may see (Client Access): the others are left out. */
  visible: (skip: LockedSkip) => boolean = () => true,
): {
  title: string;
  message: string;
} {
  const items = (Array.isArray(payload.items) ? (payload.items as LockedSkip[]) : []).filter(
    visible,
  );
  if (!items.length) return { title: "", message: "" };
  const count = items.reduce((n, s) => n + (Array.isArray(s.dates) ? s.dates.length : 0), 0);
  const title = `${count} missed ${count === 1 ? "date was" : "dates were"} skipped: the books are locked`;
  const lines = items.map(
    (s) =>
      `${KIND_LABEL[s.kind] ?? "Template"} "${s.label || "Untitled"}": ${(s.dates ?? []).join(", ")}`,
  );
  return {
    title,
    message: `Nothing was created on or before the lock date (Settings → Accounting). ${lines.join("; ")}.`,
  };
}
