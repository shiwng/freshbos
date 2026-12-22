/**
 * What leaves the app when the operator turned on Sentry error tracking (docs/configuration.md,
 * "Error tracking (Sentry)"): `scrubEvent()` and `scrubBreadcrumb()` run on every event, transaction
 * and breadcrumb in the Worker, the Durable Object and the browser, after the SDKs' own data
 * collection is turned down to the minimum. Plain code, no Sentry import.
 */

/** Request headers that are kept. Every other header (cookies, auth, IP, referer…) is dropped. */
export const SAFE_HEADERS = ["accept", "content-type", "content-length", "cf-ray"];

/**
 * Bounded quantifiers: with `+` a long run of letters and no "@" makes the engine scan to the end
 * from every start position (quadratic). These bounds keep each attempt short; they're the limits
 * of a real address (64-character local part, 255-character domain).
 */
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}/g;
const CURRENCY_CODES =
  "USD|CAD|EUR|GBP|AUD|NZD|JPY|CHF|INR|MXN|BRL|ZAR|SEK|NOK|DKK|SGD|HKD|CNY|PLN|CZK|ILS|AED";
/** Money: a currency symbol or code with a number ("$1,200", "CAD 45.5"), or any number with cents. */
const MONEY = new RegExp(
  [
    `(?:[$€£¥₹]|\\b(?:${CURRENCY_CODES})\\s?)-?\\d[\\d,. ]*\\d|(?:[$€£¥₹])\\d`,
    `\\b-?\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?\\b`,
    // Not version numbers (1.15.0).
    `(?<![\\w.])-?\\d+\\.\\d{2}(?!\\w|\\.\\d)`,
  ].join("|"),
  "g",
);
/** Card-like or account-like digit runs (9+ digits, spaces or dashes allowed). */
const LONG_NUMBER = /\b\d(?:[ -]?\d){8,}\b/g;

/** Removes emails, money amounts and long account-like numbers from free text. */
export function scrubText(text: string): string {
  return text
    .replaceAll(EMAIL, "[email]")
    .replaceAll(LONG_NUMBER, "[number]")
    .replaceAll(MONEY, "[amount]");
}

/**
 * A URL with no query string or fragment, and with path segments that look like ids or tokens
 * (portal links carry their access token in the path) replaced by ":id". Relative paths stay relative.
 */
export function scrubUrl(url: string): string {
  const cut = url.split(/[?#]/, 1)[0] ?? "";
  const match = /^([a-z][a-z0-9+.-]*:\/\/[^/]+)?(.*)$/i.exec(cut);
  const origin = match?.[1] ?? "";
  const path = (match?.[2] ?? "")
    .split("/")
    .map((seg) => (looksLikeId(seg) ? ":id" : scrubText(seg)))
    .join("/");
  return origin + path;
}

/** Path segments longer than this are never route words: they're replaced without being scanned. */
const MAX_ROUTE_SEGMENT = 64;

function looksLikeId(segment: string): boolean {
  if (!segment) return false;
  if (segment.length > MAX_ROUTE_SEGMENT) return true;
  if (/^\d+$/.test(segment)) return true;
  if (segment.includes("@")) return true;
  // Long tokens, uuids and hashes: with digits, or long mixed-case runs. Not route words like
  // "error-tracking-test" or "expenseCategories".
  if (segment.length < 16 || !/^[A-Za-z0-9_~.%-]+$/.test(segment)) return false;
  if (/\d/.test(segment)) return true;
  return (
    segment.length >= 24 && /^\w+$/.test(segment) && /[a-z]/.test(segment) && /[A-Z]/.test(segment)
  );
}

/** Scrubs every string in a value (objects and arrays, a few levels deep); URL-like keys via scrubUrl. */
export function scrubDeep(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return scrubText(value);
  if (depth > 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    out[key] =
      /url|href|uri/i.test(key) && typeof v === "string" ? scrubUrl(v) : scrubDeep(v, depth + 1);
  }
  return out;
}

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Breadcrumb data keys that are kept (everything else, e.g. console arguments, is dropped). */
const SAFE_BREADCRUMB_DATA = ["method", "status_code", "url", "from", "to"];
const URL_KEYS = new Set(["url", "from", "to"]);

/** Strips a breadcrumb down to its category, level, a scrubbed message and safe data. */
export function scrubBreadcrumb<T extends object>(crumb: T): T {
  const out: Fields = { ...(crumb as Fields) };
  if (typeof out.message === "string") out.message = scrubText(out.message);
  if (isFields(out.data)) {
    const data: Fields = {};
    for (const key of SAFE_BREADCRUMB_DATA) {
      const v = out.data[key];
      if (v === undefined) continue;
      data[key] = typeof v !== "string" ? v : URL_KEYS.has(key) ? scrubUrl(v) : scrubText(v);
    }
    out.data = data;
  }
  return out as T;
}

function scrubException(value: unknown): unknown {
  if (!isFields(value)) return value;
  const out: Fields = { ...value };
  if (typeof out.value === "string") out.value = scrubText(out.value);
  // Stack frames keep file, function and line; local variables are dropped.
  if (isFields(out.stacktrace) && Array.isArray(out.stacktrace.frames)) {
    out.stacktrace = {
      ...out.stacktrace,
      frames: out.stacktrace.frames.map((frame: unknown) => {
        if (!isFields(frame)) return frame;
        const { vars: _vars, ...rest } = frame;
        return rest;
      }),
    };
  }
  return out;
}

/**
 * Tells Sentry's ingestion (Relay) not to fill in the user's IP address, and the geo location it
 * derives from it, from the connection the event arrived on. Without it, an event with no
 * `user.ip_address` from a JavaScript SDK falls under the "legacy" rule and gets the sender's IP
 * inferred: https://develop.sentry.dev/sdk/data-model/event-payloads/sdk/ (`settings.infer_ip`), and
 * https://docs.sentry.io/platforms/javascript/guides/cloudflare/data-management/data-collected/
 * ("If you set `ip_address: null`, the IP address won't be inferred").
 */
export const NO_IP_INFERENCE = { infer_ip: "never" } as const;

/**
 * The user sent with every event: no id, email, name or IP address, and an empty `geo`.
 *
 * `infer_ip: "never"` stops Relay from storing the connection's IP as `user.ip_address`, but it
 * still looks the connection's IP up in its City database and fills in `user.geo` (country, city,
 * region). Relay skips that lookup only when the event already has a `user.geo`: "SDK `infer_ip:
 * "never"` disables user IP backfill but still permits connection IP lookups" and "Skip City lookup
 * when `user.geo` is supplied" (getsentry/relay, relay-event-normalization/src/client_ip.rs). An
 * empty object counts as supplied and is dropped before storage, so the stored event has no user
 * and no location. Sentry's own docs say the project's "Prevent Storing of IP Addresses" setting
 * doesn't stop this: https://docs.sentry.io/security-legal-pii/scrubbing/server-side-scrubbing/#geographic-information
 */
export const ANONYMOUS_USER = { ip_address: null, geo: {} } as const;

/**
 * Removes personal and financial data from an event (error or transaction) before it's sent:
 * request bodies, cookies, query strings and headers outside SAFE_HEADERS, the user (email, IP, id),
 * the server name, stack-frame variables, and emails, money amounts and long numbers in messages,
 * exception values, extra data, contexts, tags, spans and breadcrumbs. URLs lose their query string
 * and id-like path segments.
 */
export function scrubEvent<T extends object>(event: T): T {
  const out: Fields = { ...(event as Fields) };
  // No id, email or name, an explicit null IP plus infer_ip "never" so Sentry doesn't add one from
  // the connection, and an empty geo so it doesn't look up a location from it (ANONYMOUS_USER).
  out.user = { ip_address: null, geo: {} };
  const sdk = isFields(out.sdk) ? out.sdk : {};
  out.sdk = {
    ...sdk,
    settings: { ...(isFields(sdk.settings) ? sdk.settings : {}), ...NO_IP_INFERENCE },
  };
  delete out.server_name;
  if (isFields(out.request)) {
    const req = out.request;
    const headers: Record<string, string> = {};
    if (isFields(req.headers)) {
      for (const [name, value] of Object.entries(req.headers))
        if (SAFE_HEADERS.includes(name.toLowerCase()) && typeof value === "string")
          headers[name] = value;
    }
    out.request = {
      ...(typeof req.method === "string" ? { method: req.method } : {}),
      ...(typeof req.url === "string" ? { url: scrubUrl(req.url) } : {}),
      headers,
    };
  }
  if (typeof out.message === "string") out.message = scrubText(out.message);
  if (isFields(out.logentry)) {
    const message = out.logentry.message;
    out.logentry = typeof message === "string" ? { message: scrubText(message) } : {};
  }
  // A route ("GET /api/…") or an op name ("invoices.list").
  if (typeof out.transaction === "string")
    out.transaction = out.transaction.includes("/")
      ? scrubUrl(out.transaction)
      : scrubText(out.transaction);
  if (isFields(out.exception) && Array.isArray(out.exception.values)) {
    out.exception = { ...out.exception, values: out.exception.values.map(scrubException) };
  }
  if (Array.isArray(out.breadcrumbs))
    out.breadcrumbs = out.breadcrumbs.map((b: unknown) => (isFields(b) ? scrubBreadcrumb(b) : b));
  if (out.extra !== undefined) out.extra = scrubDeep(out.extra);
  if (isFields(out.contexts)) {
    // `response` can carry response headers (Set-Cookie); the rest is runtime and trace metadata.
    const { response: _response, ...contexts } = out.contexts;
    out.contexts = scrubDeep(contexts);
  }
  if (out.tags !== undefined) out.tags = scrubDeep(out.tags);
  if (Array.isArray(out.spans)) {
    out.spans = out.spans.map((span: unknown) => {
      if (!isFields(span)) return span;
      const next: Fields = { ...span };
      if (typeof next.description === "string")
        next.description = scrubUrl(scrubText(next.description));
      if (next.data !== undefined) next.data = scrubDeep(next.data);
      return next;
    });
  }
  return out as T;
}

/** Span attributes that can hold personal data: dropped. */
const UNSAFE_ATTRIBUTE =
  /^(user\.|client\.address|http\.request\.header|http\.response\.header|http\.request\.body|http\.response\.body|url\.query|http\.query|db\.query\.parameter|cookie)/i;

/**
 * A span before it's sent (tracing is off unless the operator sets SENTRY_TRACES_SAMPLE_RATE): the
 * name keeps no ids, emails or amounts, user, header, body and query attributes are dropped, and
 * the rest is scrubbed like an event.
 */
export function scrubSpan<T extends object>(span: T): T {
  const out: Fields = { ...(span as Fields) };
  if (typeof out.name === "string") out.name = scrubUrl(scrubText(out.name));
  if (typeof out.description === "string") out.description = scrubUrl(scrubText(out.description));
  for (const key of ["attributes", "data"]) {
    const attrs = out[key];
    if (!isFields(attrs)) continue;
    const kept: Fields = {};
    for (const [name, value] of Object.entries(attrs))
      if (!UNSAFE_ATTRIBUTE.test(name)) kept[name] = value;
    out[key] = scrubDeep(kept);
  }
  return out as T;
}

/**
 * The route pattern of a request, for grouping (never the full URL): each path segment that holds a
 * route param becomes `$name`, e.g. /api/invoices/123 with { invoiceId: "123" } → /api/invoices/$invoiceId.
 */
export function routePattern(pathname: string, params: Record<string, string> = {}): string {
  let path = pathname;
  const splat = params._splat;
  if (splat && path.endsWith(`/${splat}`)) path = `${path.slice(0, -splat.length)}$`;
  const byValue = new Map<string, string>();
  for (const [name, value] of Object.entries(params))
    if (name !== "_splat" && value) byValue.set(value, name);
  return path
    .split("/")
    .map((seg) => {
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        decoded = seg;
      }
      const name = byValue.get(decoded);
      return name ? `$${name}` : seg;
    })
    .join("/");
}
