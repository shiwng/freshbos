/**
 * Helpers for TanStack Start server routes (src/routes/api/**). A route handler:
 *   1. is wrapped in `apiHandlers({...})` (security headers, CSRF and CORS checks, error safety net),
 *   2. reads its input (`readJson(request, Schema)`, params, search params),
 *   3. makes ONE call into the database Durable Object: `return callDb(request, "domain.op", input)`.
 *
 * See docs/api-architecture.md.
 */
import { env, exports } from "cloudflare:workers";
import type { ZodType } from "zod";
import { businessBucketKey, MAX_UPLOAD_BYTES } from "./file-storage";
import { LIST_PAGE_ROWS } from "./list-paging";
import type { OpInput, OpName, OpOutput } from "./ops";
import type { OpResult, RequestMeta } from "./ops/types";
import type { StreamedOpResult } from "./streamed-result";
import type { RestoreCarry } from "./backups/restore-points";
import type { FreshbosDatabaseDO } from "./runtime/database-do";
import { loadRuntimeConfig } from "./runtime/env";
import { safeEqual } from "./security/passwords";
import { routePattern } from "../shared/error-scrub";
import { tagErrors } from "./observability/sentry";
import { BodyTooLargeError, readLimitedText } from "./request-body";
import { businessTarget, personsBusiness } from "./business-routing";
import type { BusinessTarget } from "./business-routing";
import { BUSINESS_COOKIE, CLEAR_BUSINESS_COOKIE, NOT_MEMBER_HEADER } from "./business-id";
import { PRIMARY_DO_NAME } from "./directory/identity";

/** Default JSON body limit; uploads use `UPLOAD_BODY_LIMIT`. */
export const JSON_BODY_LIMIT = 1024 * 1024;
export const UPLOAD_BODY_LIMIT = Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 64 * 1024;

/** Throw from a route handler to answer with a JSON error. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * A business's database Durable Object, by name: "primary" (business #1) unless the request named
 * another business (src/server/business-routing.ts).
 */
export function databaseStub(doName = PRIMARY_DO_NAME): DurableObjectStub<FreshbosDatabaseDO> {
  const namespace = exports.FreshbosDatabaseDO;
  return namespace.get(namespace.idFromName(doName));
}

/** The request's business object and id, or null (answer 404) when it names no such business. */
export async function requestStub(request: Request): Promise<{
  stub: DurableObjectStub<FreshbosDatabaseDO>;
  businessId: string | null;
  doName: string;
} | null> {
  const target = await businessTarget(request);
  return target
    ? { stub: databaseStub(target.doName), businessId: target.businessId, doName: target.doName }
    : null;
}

/** Ops that must answer whatever business a tab names (#693). */
const ALWAYS_REACHABLE = new Set<string>([
  "auth.session",
  "auth.logout",
  "auth.login",
  "auth.oidc.status",
  "auth.oidc.start",
  "business.list",
]);

/** Tells the tab which business it was moved to ("" for business #1), see tab-business.ts. */
export const BUSINESS_SWITCHED_HEADER = "X-Freshbos-Business-Switched";

const primaryTarget = (): BusinessTarget => ({ businessId: null, doName: PRIMARY_DO_NAME });

/** How to call the object: `call` (one result) or `callStreamed` (a list as a stream, #898). */
type CallMethod = "call" | "callStreamed";

async function callAt<K extends OpName>(
  request: Request,
  target: BusinessTarget,
  op: K,
  input?: OpInput<K>,
  method: CallMethod = "call",
): Promise<StreamedOpResult<OpOutput<K>>> {
  const meta = { ...requestMeta(request), businessId: target.businessId, doName: target.doName };
  const stub = databaseStub(target.doName);
  const result =
    method === "callStreamed"
      ? await stub.callStreamed(op, input, meta)
      : await stub.call(op, input, meta);
  return result as StreamedOpResult<OpOutput<K>>;
}

/**
 * Runs the op in a business the signed-in person belongs to (the one they used last, else
 * business #1), remembering it in the cookie and telling the tab (BUSINESS_SWITCHED_HEADER).
 */
async function fallBack<K extends OpName>(
  request: Request,
  exclude: string | null,
  op: K,
  input?: OpInput<K>,
  method: CallMethod = "call",
): Promise<StreamedOpResult<OpOutput<K>>> {
  const target = (await personsBusiness(request, exclude).catch(() => null)) ?? primaryTarget();
  const result = await callAt(request, target, op, input, method);
  const id = target.doName === PRIMARY_DO_NAME ? null : target.businessId;
  return ranIn(target, {
    ...result,
    headers: [
      ...result.headers,
      [
        "Set-Cookie",
        id
          ? `${BUSINESS_COOKIE}=${id}; Path=/; SameSite=Lax; Max-Age=31536000`
          : CLEAR_BUSINESS_COOKIE,
      ],
      [BUSINESS_SWITCHED_HEADER, id ?? ""],
    ],
  });
}

/**
 * The business each op result was produced in (callOp may run an op somewhere other than the
 * business the request names: fallBack). Whatever a route does next for that op (reading its
 * files from R2, restarting its object) must happen in that same business, never one worked
 * out from the request again.
 */
const resultBusiness = new WeakMap<object, BusinessTarget>();

function ranIn<T extends object>(target: BusinessTarget, result: T): T {
  resultBusiness.set(result, target);
  return result;
}

/** The business an op result from callOp came from, or null for one that ran nowhere (404). */
export function businessOfResult(result: object): BusinessTarget | null {
  return resultBusiness.get(result) ?? null;
}

/**
 * The R2 key of `key` in the business `result` (from callOp) ran in, as the object itself keys it
 * (src/server/file-storage.ts businessBucketKey). Throws when the result ran in no business.
 */
export function resultBucketKey(result: object, key: string): string {
  const target = businessOfResult(result);
  if (!target) throw new Error("Unknown business");
  return businessBucketKey(target.doName === PRIMARY_DO_NAME ? null : target.businessId, key);
}

/** The result, with the stale remembered business (`freshbos_business` cookie) cleared. */
function withClearedCookie<T>(result: OpResult<T>): OpResult<T> {
  return { ...result, headers: [...result.headers, ["Set-Cookie", CLEAR_BUSINESS_COOKIE]] };
}

const UNKNOWN_BUSINESS: OpResult<never> = {
  ok: false,
  status: 404,
  error: "Unknown business",
  headers: [],
};

export function requestMeta(request: Request): RequestMeta {
  return {
    method: request.method,
    url: request.url,
    cookie: request.headers.get("cookie"),
    authorization: request.headers.get("authorization"),
    userAgent: request.headers.get("user-agent"),
    forwardedProto: request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? null,
    clientIp: request.headers.get("cf-connecting-ip") ?? "unknown",
  };
}

/** Runs an op in the Durable Object and returns the raw result (for handlers that build their own Response). */
export async function callOp<K extends OpName>(
  request: Request,
  op: K,
  input?: OpInput<K>,
): Promise<OpResult<OpOutput<K>>> {
  return (await routedCall(request, op, input, "call")) as OpResult<OpOutput<K>>;
}

async function routedCall<K extends OpName>(
  request: Request,
  op: K,
  input: OpInput<K> | undefined,
  method: CallMethod,
): Promise<StreamedOpResult<OpOutput<K>>> {
  const target = await businessTarget(request);
  const reachable = ALWAYS_REACHABLE.has(op);
  // Signing in, checking the session, signing out and the business list always work (#693, #748):
  // a tab or cookie naming a business that's gone moves to one the person belongs to.
  if (!target) return reachable ? fallBack(request, null, op, input, method) : UNKNOWN_BUSINESS;
  if (target.staleCookie) return fallBack(request, null, op, input, method);
  const result = await callAt(request, target, op, input, method);
  // A business the person no longer belongs to: forget it and use one they do.
  const denied =
    (!result.ok && result.status === 403 && result.details?.business === "denied") ||
    result.headers.some(([name]) => name === NOT_MEMBER_HEADER);
  if (denied && (target.source === "cookie" || reachable)) {
    await result.body?.cancel();
    return fallBack(request, target.businessId, op, input, method);
  }
  return ranIn(target, result);
}

/**
 * Restarts the database object, which applies a restore set with `onNextSessionRestoreBookmark`,
 * then hands the restarted object what the restore rolled back (the restore points list) and the
 * activity log entry. Never throws: the restore happens whatever the follow-up does.
 */
export async function restartWithRestore(
  target: Pick<BusinessTarget, "doName"> | null,
  carry: RestoreCarry | null,
): Promise<void> {
  // The object whose op scheduled the restore (businessOfResult), never one worked out again from
  // the request: that may name another business than the one the op ran in.
  if (!target) return;
  const stub = databaseStub(target.doName);
  try {
    await stub.restart(carry?.doName ?? target.doName);
  } catch {
    // Expected: ctx.abort() ends the call.
  }
  if (!carry) return;
  try {
    await stub.afterRestore(carry);
  } catch (err) {
    console.error("Recording the restore on the restarted database failed", err);
  }
}

/** Turns an op result into an HTTP response: JSON data, or `{ ok: false, error, ...details }` with the op's status. */
export function opResponse(result: StreamedOpResult): Response {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  for (const [name, value] of result.headers) headers.append(name, value);
  if (result.body) return new Response(result.body, { status: result.status, headers });
  const body = result.ok
    ? result.data
    : { ...(result.details ?? {}), ok: false, error: result.error };
  return new Response(JSON.stringify(body ?? null), { status: result.status, headers });
}

/**
 * Runs an op in the database Durable Object (one RPC, which also validates the session cookie or
 * bearer token and checks permissions) and returns its JSON response.
 */
export async function callDb<K extends OpName>(
  request: Request,
  op: K,
  input?: OpInput<K>,
): Promise<Response> {
  return opResponse(await callOp(request, op, input));
}

/**
 * A list page op (`{ rows, total, ... }`): with `all` (every matching row: "Select all N matching",
 * CSV exports), the Durable Object runs it once and streams the answer (#898), so it can pass the
 * 32 MiB one call may return; otherwise one call.
 */
export async function callDbPage<K extends OpName>(
  request: Request,
  op: K,
  input: OpInput<K> & { all?: boolean },
): Promise<Response> {
  if (!input.all) return callDb(request, op, input);
  return opResponse(await routedCall(request, op, input, "callStreamed"));
}

/**
 * A list op (`{ data: rows }`, with `limit`/`offset`) as one JSON response. With a `limit` the op
 * answers in one call. Without one the whole list is read a page at a time and streamed: a large
 * list (tens of thousands of invoices) is more than one Durable Object call may return (32 MiB) or
 * hold. Rows that move between pages while it streams (a record added meanwhile) aren't repeated.
 * An op whose pages can be short (rows it filters out after paging) answers `nextOffset` (null on
 * the last page); otherwise a short page is the last. `rowKey` names a row (its `sourceId` by
 * default) for that check: a list whose rows share source ids (client contacts: every imported
 * primary contact is `primary`, #898) passes its own.
 */
export async function callDbList<K extends OpName>(
  request: Request,
  op: K,
  input: OpInput<K> & { limit?: number; offset?: number },
  pageRows = LIST_PAGE_ROWS,
  rowKey: (row: Record<string, unknown>) => unknown = defaultRowKey,
): Promise<Response> {
  if (input.limit !== undefined) return callDb(request, op, input);
  const startOffset = input.offset ?? 0;
  const nextAfter = (data: unknown, rows: unknown[], from: number): number | null => {
    if (data && typeof data === "object" && "nextOffset" in data) {
      const next = (data as { nextOffset?: unknown }).nextOffset;
      return typeof next === "number" && next > from ? next : null;
    }
    return rows.length < pageRows ? null : from + rows.length;
  };
  const firstResult = await callOp(request, op, { ...input, limit: pageRows, offset: startOffset });
  const firstRows = firstResult.ok ? (firstResult.data as { data?: unknown } | null)?.data : null;
  if (!firstResult.ok || !Array.isArray(firstRows)) return opResponse(firstResult);
  let nextOffset = nextAfter(firstResult.ok ? firstResult.data : null, firstRows, startOffset);
  if (nextOffset === null) return opResponse(firstResult);

  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  for (const [name, value] of firstResult.headers) headers.append(name, value);
  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const keyOf = (row: unknown): string | null => {
    if (!row || typeof row !== "object") return null;
    const key = rowKey(row as Record<string, unknown>);
    return key === undefined || key === null ? null : String(key);
  };
  let page: unknown[] | null = firstRows;
  let opened = false;
  let wroteRow = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!page) {
        const from = nextOffset!;
        const next = await callOp(request, op, { ...input, limit: pageRows, offset: from });
        const rows = next.ok ? (next.data as { data?: unknown } | null)?.data : null;
        if (!Array.isArray(rows)) {
          controller.error(new Error(next.ok ? "List page has no rows" : next.error));
          return;
        }
        page = rows;
        nextOffset = nextAfter(next.ok ? next.data : null, rows, from);
      }
      let text = opened ? "" : '{"data":[';
      opened = true;
      for (const row of page) {
        const key = keyOf(row);
        if (key !== null) {
          if (seen.has(key)) continue;
          seen.add(key);
        }
        text += (wroteRow ? "," : "") + JSON.stringify(row);
        wroteRow = true;
      }
      const last = nextOffset === null;
      page = null;
      if (last) text += "]}";
      controller.enqueue(encoder.encode(text));
      if (last) controller.close();
    },
  });
  return new Response(body, { status: firstResult.status, headers });
}

/** A streamed row's identity: its source id (an expense is listed once per attachment). */
function defaultRowKey(r: Record<string, unknown>): string | null {
  const id = r.sourceId ?? r.source_id ?? r.id;
  if (id === undefined || id === null) return null;
  return `${String(id)}\u0000${String(r.attachment_source_id ?? "")}`;
}

/**
 * A client contact's identity in a streamed list: its row id. Source ids repeat across clients
 * (an imported primary contact is `primary` on every client), so they can't tell contacts apart.
 */
export function clientContactRowKey(r: Record<string, unknown>): string | null {
  if (r.id !== undefined && r.id !== null) return `id\u0000${String(r.id)}`;
  const id = r.sourceId ?? r.source_id;
  if (id === undefined || id === null) return null;
  return `${String(r.clientSourceId ?? r.client_source_id ?? "")}\u0000${String(id)}`;
}

export function jsonResponse(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}

export function errorResponse(status: number, error: string): Response {
  return jsonResponse({ ok: false, error }, { status });
}

/**
 * Reads a JSON body (an empty body reads as `{}`), enforcing a size limit, and validates it with
 * `schema` when given. Throws ApiError(413) / ApiError(400); `apiHandlers` turns those into responses.
 */
export async function readJson<T = unknown>(
  request: Request,
  schema?: ZodType<T, any>,
  maxBytes = JSON_BODY_LIMIT,
): Promise<T> {
  // Bounded while reading, so a chunked body without Content-Length can't be buffered whole.
  const text = await readLimitedText(request, maxBytes);
  let body: unknown = {};
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(400, "Request body must be valid JSON");
    }
  }
  if (!schema) return body as T;
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ApiError(
      400,
      issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid input",
    );
  }
  return parsed.data;
}

/**
 * Checks `Authorization: Bearer <ADMIN_SEED_TOKEN>` in the route, before it reads the body. Null when
 * it's right. A wrong token gets an admin op's own answer, which counts it: 401, or 429 after too
 * many from one address (src/server/ops/execute.ts).
 */
export async function refuseWrongAdminToken(request: Request): Promise<Response | null> {
  const token = loadRuntimeConfig(env).adminSeedToken;
  if (!token) throw new ApiError(404, "Not found");
  if (safeEqual(request.headers.get("authorization") ?? "", `Bearer ${token}`)) return null;
  const result = await callOp(request, "admin.status");
  return result.ok ? errorResponse(401, "Unauthorized") : opResponse(result);
}

// ---------------------------------------------------------------------------
// apiHandlers: the wrapper every API route uses
// ---------------------------------------------------------------------------

type HandlerCtx = { request: Request; params: Record<string, string> };
type Handler = (ctx: HandlerCtx) => Response | Promise<Response>;
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
type Method = (typeof METHODS)[number];

function isLocalOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

function originPolicy() {
  const { runtimeEnv } = loadRuntimeConfig(env);
  const allowed = new Set(
    [runtimeEnv.appUrl, ...runtimeEnv.allowedOrigins]
      .filter((o): o is string => Boolean(o))
      .map((o) => {
        try {
          return new URL(o).origin;
        } catch {
          return o;
        }
      }),
  );
  return {
    allowed,
    corsEnabled: runtimeEnv.allowedOrigins.length > 0,
    production: runtimeEnv.production,
  };
}

/**
 * The OAuth endpoints MCP clients call directly (token, registration, revocation). They never read
 * the session cookie, so they skip the CSRF check and allow any origin (browser-based MCP clients).
 */
const OPEN_OAUTH_PATHS = new Set([
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/revoke",
]);

function isOpenOAuthPath(request: Request): boolean {
  return OPEN_OAUTH_PATHS.has(new URL(request.url).pathname);
}

/**
 * CSRF: reject cookie-authenticated mutations from other origins. Same host (any scheme, for TLS
 * proxies), APP_URL, ALLOWED_ORIGINS and, outside production, localhost count as same-origin.
 * Webhooks and bearer-token requests are exempt. Without an Origin header, Fetch Metadata decides.
 */
function csrfBlocked(request: Request, policy: ReturnType<typeof originPolicy>): boolean {
  const method = request.method;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  if (new URL(request.url).pathname.startsWith("/api/webhooks/")) return false;
  if (isOpenOAuthPath(request)) return false;
  if ((request.headers.get("authorization") ?? "").toLowerCase().startsWith("bearer "))
    return false;
  const origin = request.headers.get("origin");
  if (origin === "null") return true;
  if (origin) {
    let sameHost = false;
    try {
      sameHost = new URL(origin).host === new URL(request.url).host;
    } catch {
      sameHost = false;
    }
    return !(
      sameHost ||
      policy.allowed.has(origin) ||
      (!policy.production && isLocalOrigin(origin))
    );
  }
  return request.headers.get("sec-fetch-site") === "cross-site";
}

function finalize(
  response: Response,
  request: Request,
  policy: ReturnType<typeof originPolicy>,
): Response {
  // Responses from fetch()/RPC can have immutable headers; copy before changing them.
  const res = new Response(response.body, response);
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "same-origin");
  if (!res.headers.has("Cache-Control")) res.headers.set("Cache-Control", "no-store");
  const origin = request.headers.get("origin");
  if (isOpenOAuthPath(request)) {
    res.headers.set("Access-Control-Allow-Origin", "*");
    if (request.method === "OPTIONS") {
      res.headers.set("Access-Control-Allow-Methods", "POST");
      res.headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }
  } else if (policy.corsEnabled && origin && policy.allowed.has(origin)) {
    res.headers.set("Access-Control-Allow-Origin", origin);
    res.headers.set("Access-Control-Allow-Credentials", "true");
    if (request.method === "OPTIONS") {
      res.headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE");
      res.headers.set(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Freshbos-Business",
      );
    }
    res.headers.append("Vary", "Origin");
  }
  return res;
}

/**
 * Wraps a route's method handlers with the API's cross-cutting rules: security headers, no-store,
 * CSRF origin check for mutations, CORS for ALLOWED_ORIGINS (including preflight), and a safety
 * net that turns a thrown ApiError (or anything else) into a JSON error instead of an HTML page.
 *
 *   server: { handlers: apiHandlers({ GET: ({ request }) => callDb(request, "x.get") }) }
 */
export function apiHandlers(handlers: Partial<Record<Method, Handler>>) {
  const wrap =
    (handler: Handler): Handler =>
    async (ctx) => {
      const { request } = ctx;
      let policy: ReturnType<typeof originPolicy>;
      try {
        policy = originPolicy();
      } catch (err) {
        console.error(err);
        return errorResponse(500, "Server configuration error. Check the Worker logs.");
      }
      if (csrfBlocked(request, policy))
        return finalize(errorResponse(403, "Cross-origin request blocked"), request, policy);
      try {
        // Errors reported from this request carry the route pattern, never the full URL.
        tagErrors({
          route: `${request.method} ${routePattern(new URL(request.url).pathname, ctx.params)}`,
        });
        return finalize(await handler(ctx), request, policy);
      } catch (err) {
        if (err instanceof ApiError || err instanceof BodyTooLargeError)
          return finalize(errorResponse(err.status, err.message), request, policy);
        console.error(err);
        return finalize(
          errorResponse(
            500,
            policy.production ? "Internal server error" : String((err as Error)?.message ?? err),
          ),
          request,
          policy,
        );
      }
    };

  const out: Partial<Record<Method | "OPTIONS", Handler>> = {};
  const allowed = METHODS.filter((m) => handlers[m] || (m === "HEAD" && handlers.GET));
  const notAllowed: Handler = () =>
    jsonResponse(
      { ok: false, error: "Method not allowed" },
      { status: 405, headers: { Allow: [...allowed, "OPTIONS"].join(", ") } },
    );
  for (const method of METHODS) {
    const h = handlers[method] ?? (method === "HEAD" ? handlers.GET : undefined);
    // Unhandled methods get a JSON 405 instead of falling through to the HTML app shell.
    out[method] = wrap(h ?? notAllowed);
  }
  out.OPTIONS = wrap(
    () =>
      new Response(null, { status: 204, headers: { Allow: [...allowed, "OPTIONS"].join(", ") } }),
  );
  return out;
}
