/**
 * Runs Better Auth requests inside the directory Durable Object (src/server/directory). The Worker
 * route (src/routes/api/auth/$.ts) serialises the request, the business Durable Object's `auth()`
 * passes it to the directory, which calls `handleAuthRequest`, and the response comes back as plain
 * data with the audit events to record. Runtime-agnostic, so tests run it against in-memory SQLite.
 */
import type { DatabaseClient, SqliteDatabase } from "../../db/d1-adapter";
import { randomToken } from "../security/passwords";
import {
  durableRateLimit,
  durableRateLimitReached,
  getMeta,
  resetDurableRateLimit,
  setMeta,
  verifyPassword,
} from "../services/auth-store";
import { originOf } from "../auth/mcp-http";
import { createFreshbosAuth } from "./better-auth";

/** The identity database Better Auth runs on (the directory's), and outbound fetch for CIMD. */
export type AuthStoreDeps = {
  db: DatabaseClient;
  sqlite: SqliteDatabase;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
};

/** Records an audit event (the business records it: Reports → Audit Log). */
export type AuthEventSink = (
  type: string,
  source: string,
  payload: Record<string, unknown>,
) => void;

type AuthRequestDeps = AuthStoreDeps & {
  recordEvent: AuthEventSink;
  /** Reconciles stored consent resources against active per-business grants before authorize. */
  onBeforeAuthorize?: (userId: string, clientId: string) => void;
  /** Whether `userId` is an active member of the business for `resource` (when it is an MCP endpoint). */
  canConsentResource?: (userId: string, resource: string) => boolean;
  /** The member approved connecting `clientId` to the MCP endpoint `resource`. */
  onConsent?: (userId: string, clientId: string, resource: string, origin: string) => void;
  /** Whether `userId` has an active consented grant for `clientId` on the MCP endpoint `resource`. */
  hasConsentedGrant?: (userId: string, clientId: string, resource: string) => boolean;
  /** Revokes tokens returned by a token response that failed consented-business verification. */
  onRefusedToken?: (refreshToken: string | null, accessToken: string | null) => void;
};

/** The claims of a JWT this server just issued (no need to verify it again). */
function jwtClaims(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    return JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/"))) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

const MCP_RESOURCE_PATTERN = /\/api\/mcp(\/|$)/;

/**
 * Verifies that every MCP audience in an issued access token matches an existing consented
 * business grant. Never creates new grants from token audiences.
 */
async function verifyTokenGrants(services: AuthRequestDeps, response: Response): Promise<Response> {
  if (!services.hasConsentedGrant || !response.ok) return response;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { access_token?: unknown; refresh_token?: unknown } | null;
  const claims = jwtClaims(body?.access_token);
  if (!claims) return response;
  const userId = typeof claims.sub === "string" ? claims.sub : null;
  const clientId =
    typeof claims.azp === "string"
      ? claims.azp
      : typeof claims.client_id === "string"
        ? claims.client_id
        : null;
  const audiences = (Array.isArray(claims.aud) ? claims.aud : [claims.aud]).filter(
    (aud): aud is string => typeof aud === "string" && MCP_RESOURCE_PATTERN.test(aud),
  );
  if (!audiences.length) return response;
  const allowed =
    Boolean(userId && clientId) &&
    audiences.every((aud) => services.hasConsentedGrant!(userId!, clientId!, aud));
  if (allowed) return response;
  services.onRefusedToken?.(
    typeof body?.refresh_token === "string" ? body.refresh_token : null,
    typeof body?.access_token === "string" ? body.access_token : null,
  );
  return new Response(
    JSON.stringify({
      error: "invalid_target",
      error_description: "requested resource not authorized",
    }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

export type SerializedRequest = {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body: string | null;
};

export type SerializedResponse = {
  status: number;
  headers: Array<[string, string]>;
  body: string;
};

const SECRET_KEY = "better_auth_secret";

/** Better Auth's signing/encryption secret: generated once and kept in the database. */
export function authSecret(services: Pick<AuthStoreDeps, "sqlite">): string {
  const existing = getMeta(services.sqlite, SECRET_KEY);
  if (existing) return existing;
  const secret = randomToken(32);
  setMeta(services.sqlite, SECRET_KEY, secret);
  return secret;
}

type FreshbosAuth = ReturnType<typeof createFreshbosAuth>;
/** Keyed by the database handle: ops may get a copy of the services object (see executeOp). */
const instances = new WeakMap<object, Map<string, FreshbosAuth>>();

/** One Better Auth instance per identity database and public origin. */
export function authFor(services: AuthStoreDeps, origin: string): FreshbosAuth {
  let byOrigin = instances.get(services.sqlite);
  if (!byOrigin) {
    byOrigin = new Map();
    instances.set(services.sqlite, byOrigin);
  }
  let auth = byOrigin.get(origin);
  if (!auth) {
    auth = createFreshbosAuth({
      db: services.db,
      sqlite: services.sqlite,
      origin,
      secret: authSecret(services),
      fetch: services.fetch,
      businessMcpResources: otherBusinessIds(services).map((id) => `${origin}/api/mcp/${id}`),
    });
    byOrigin.set(origin, auth);
  }
  return auth;
}

/** The directory's businesses other than #1 (their MCP endpoints are protected resources). */
function otherBusinessIds(services: Pick<AuthStoreDeps, "sqlite">): string[] {
  try {
    return (
      services.sqlite
        .prepare("SELECT id FROM businesses WHERE do_name != 'primary' AND status = 'active'")
        .all() as Array<{ id: string }>
    ).map((r) => r.id);
  } catch {
    // Not the directory's database (no businesses table).
    return [];
  }
}

/**
 * Drops the cached Better Auth instances, which hold the `better_auth_secret` they were made with.
 * Called after a restore replaces the database (and with it the secret): otherwise sign-in signs
 * with the old secret and every later request is 401 until the object restarts (#116).
 */
export function forgetAuthInstances(services: Pick<AuthStoreDeps, "sqlite">): void {
  instances.delete(services.sqlite);
}

export function deserializeRequest(req: SerializedRequest): Request {
  const hasBody = req.body !== null && req.method !== "GET" && req.method !== "HEAD";
  return new Request(req.url, {
    method: req.method,
    headers: new Headers(req.headers),
    body: hasBody ? req.body : undefined,
  });
}

export async function serializeResponse(res: Response): Promise<SerializedResponse> {
  const headers: Array<[string, string]> = [];
  res.headers.forEach((value, key) => {
    if (key !== "set-cookie") headers.push([key, value]);
  });
  for (const cookie of res.headers.getSetCookie()) headers.push(["set-cookie", cookie]);
  return { status: res.status, headers, body: await res.text() };
}

/**
 * Discovery documents live at the site root. RFC 8414 puts the metadata of the issuer
 * `<origin>/api/auth` at `/.well-known/oauth-authorization-server/api/auth`; Better Auth serves it
 * under its base path, so those requests are rewritten. Protected resource metadata
 * (`/.well-known/oauth-protected-resource[/api/mcp]`) is answered by the MCP plugin as-is.
 */
function rewriteWellKnown(url: string): string {
  const parsed = new URL(url);
  const match =
    /^\/\.well-known\/(oauth-authorization-server|openid-configuration)(\/api\/auth)?\/?$/.exec(
      parsed.pathname,
    );
  if (match) parsed.pathname = `/api/auth/.well-known/${match[1]}`;
  return parsed.toString();
}

/** Better Auth endpoints that change a member's sign-in security, recorded in the audit log. */
const AUDITED_AUTH_PATHS = new Set([
  "/api/auth/two-factor/verify-totp",
  "/api/auth/two-factor/disable",
  "/api/auth/two-factor/generate-backup-codes",
  "/api/auth/oauth2/consent",
]);

/** Two-factor management endpoints that require a current TOTP or backup code when 2FA is on. */
const TWO_FACTOR_CONFIRM_PATHS = new Set([
  "/api/auth/two-factor/disable",
  "/api/auth/two-factor/generate-backup-codes",
]);

/** The second step of a two-factor sign-in: a code from the authenticator app, or a backup code. */
const SIGN_IN_CODE_PATHS = new Set([
  "/api/auth/two-factor/verify-totp",
  "/api/auth/two-factor/verify-backup-code",
]);

/**
 * Wrong two-factor codes per member, across sign-ins. Better Auth limits the tries on one sign-in
 * (its `two_factor` cookie) and per IP address, but someone who has the password can sign in again
 * for a fresh set of tries, from many addresses. After this many wrong codes in the window, every
 * code is refused until the window ends, whichever sign-in or address it comes from.
 */
export const TWO_FACTOR_MAX_FAILURES = 10;
export const TWO_FACTOR_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const twoFactorFailureKey = (userId: string) => `2fa-fail:${userId}`;

/**
 * The member a two-factor sign-in is for: Better Auth's `two_factor` cookie names a verification
 * row whose value is the user id. Only used to say who the audit log entry is about.
 */
function pendingTwoFactorUser(services: AuthRequestDeps, request: Request): string | null {
  const cookie = request.headers.get("cookie") ?? "";
  const match = /(?:^|;\s*)freshbos\.two_factor=([^;]+)/.exec(cookie);
  if (!match) return null;
  let value: string;
  try {
    value = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  const dot = value.lastIndexOf(".");
  if (dot < 1) return null;
  const row = services.sqlite
    .prepare("SELECT value FROM auth_verification WHERE identifier = ?")
    .get(value.slice(0, dot)) as { value?: string } | undefined;
  return row?.value ?? null;
}

/**
 * Runs a code check and records it: a two-factor sign-in (`auth.login`, with the method), a wrong
 * code (`auth.two_factor.failed`) and a lockout after too many tries (`auth.two_factor.locked`).
 * A signed-in member confirming their first code (turning two-factor on) goes through runAudited.
 */
async function runTwoFactorSignIn(
  services: AuthRequestDeps,
  auth: FreshbosAuth,
  request: Request,
  path: string,
): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  if (session?.user?.id) return runSignedInCode(services, auth, request, session.user.id, path);
  const method = path.endsWith("/verify-backup-code") ? "backup_code" : "totp";
  const pending = pendingTwoFactorUser(services, request);
  if (
    pending &&
    !durableRateLimitReached(services.sqlite, twoFactorFailureKey(pending), TWO_FACTOR_MAX_FAILURES)
      .allowed
  ) {
    services.recordEvent("auth.two_factor.locked", "auth-api", { userSourceId: pending, method });
    return new Response(
      JSON.stringify({
        code: "TOO_MANY_ATTEMPTS",
        error: "Too many wrong codes. Wait 15 minutes, then sign in again.",
        message: "Too many wrong codes. Wait 15 minutes, then sign in again.",
      }),
      { status: 429, headers: { "content-type": "application/json" } },
    );
  }
  const response = await auth.handler(request);
  if (response.ok) {
    const body = (await response
      .clone()
      .json()
      .catch(() => ({}))) as { user?: { id?: unknown } };
    const userId = typeof body.user?.id === "string" ? body.user.id : pending;
    if (userId) services.recordEvent("auth.login", "auth-api", { userSourceId: userId, method });
    if (userId) resetDurableRateLimit(services.sqlite, twoFactorFailureKey(userId));
    return response;
  }
  if (!pending) return response;
  durableRateLimit(
    services.sqlite,
    twoFactorFailureKey(pending),
    TWO_FACTOR_MAX_FAILURES,
    TWO_FACTOR_FAILURE_WINDOW_MS,
  );
  const text = await response
    .clone()
    .text()
    .catch(() => "");
  const locked = response.status === 429 || /TOO_MANY_ATTEMPTS/i.test(text);
  services.recordEvent(locked ? "auth.two_factor.locked" : "auth.two_factor.failed", "auth-api", {
    userSourceId: pending,
    method,
  });
  return response;
}

/** A signed-in member's code (turning two-factor on): the audit of runAudited. */
async function runSignedInCode(
  services: AuthRequestDeps,
  auth: FreshbosAuth,
  request: Request,
  userId: string,
  path: string,
): Promise<Response> {
  const wasOn = twoFactorOn(services, userId);
  const response = await auth.handler(request);
  if (response.ok && path.endsWith("/verify-totp") && !wasOn && twoFactorOn(services, userId))
    services.recordEvent("auth.two_factor.enable", "auth-api", { userSourceId: userId });
  return response;
}

function twoFactorOn(services: AuthRequestDeps, userId: string): boolean {
  const row = services.sqlite
    .prepare("SELECT two_factor_enabled AS on_ FROM auth_user WHERE id = ?")
    .get(userId) as { on_?: unknown } | undefined;
  return Boolean(row?.on_);
}

/**
 * Runs a Better Auth request, and records the security changes it makes in the audit log (Reports
 * → Audit Log), like the rest of the account's changes: turning two-factor sign-in on or off, new
 * backup codes, and connecting an app (OAuth consent; disconnecting is `auth.oauth.revoke`).
 */
async function runAudited(
  services: AuthRequestDeps,
  auth: FreshbosAuth,
  request: Request,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.method === "POST" && SIGN_IN_CODE_PATHS.has(path))
    return runTwoFactorSignIn(services, auth, request, path);
  if (request.method !== "POST" || !AUDITED_AUTH_PATHS.has(path)) return auth.handler(request);
  const body = (await request
    .clone()
    .json()
    .catch(() => ({}))) as Record<string, unknown>;
  // Signing in with a code has no session yet: only a signed-in member's changes are recorded.
  const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
  const userId = session?.user?.id;
  const wasOn = userId ? twoFactorOn(services, userId) : false;
  let forwardRequest = request;
  if (userId && wasOn && TWO_FACTOR_CONFIRM_PATHS.has(path)) {
    const jsonError = (status: number, payload: Record<string, unknown>) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (
      !durableRateLimitReached(
        services.sqlite,
        twoFactorFailureKey(userId),
        TWO_FACTOR_MAX_FAILURES,
      ).allowed
    ) {
      services.recordEvent("auth.two_factor.locked", "auth-api", { userSourceId: userId });
      return jsonError(429, {
        code: "TOO_MANY_ATTEMPTS",
        error: "Too many wrong codes. Wait 15 minutes, then try again.",
        message: "Too many wrong codes. Wait 15 minutes, then try again.",
      });
    }
    const rawCode = typeof body.code === "string" ? body.code.replaceAll(/\s/g, "").trim() : "";
    if (!rawCode) {
      return jsonError(403, {
        error: "Enter the code from your authenticator app, or a backup code",
        message: "Enter the code from your authenticator app, or a backup code",
        reauth: "twoFactor",
        twoFactorRequired: true,
      });
    }
    const password = typeof body.password === "string" ? body.password : "";
    if (!password || !verifyPassword(services.sqlite, userId, password)) {
      // A wrong password counts like a wrong code (and is logged), so a stolen session can't
      // use this check to guess the password without limit.
      durableRateLimit(
        services.sqlite,
        twoFactorFailureKey(userId),
        TWO_FACTOR_MAX_FAILURES,
        TWO_FACTOR_FAILURE_WINDOW_MS,
      );
      services.recordEvent("auth.password_check_failed", "auth-api", { userSourceId: userId });
      return jsonError(400, {
        code: "INVALID_PASSWORD",
        error: "Invalid password",
        message: "Invalid password",
      });
    }
    const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
    const origin = originOf(request.url, forwarded);
    const isTotp = /^\d{6}$/.test(rawCode);
    const verifyHeaders = new Headers({ "content-type": "application/json" });
    for (const h of [
      "origin",
      "referer",
      "user-agent",
      "cf-connecting-ip",
      "cookie",
      "authorization",
    ] as const) {
      const value = request.headers.get(h);
      if (value) verifyHeaders.set(h, value);
    }
    const verifyRes = await auth.handler(
      new Request(
        `${origin}/api/auth/two-factor/${isTotp ? "verify-totp" : "verify-backup-code"}`,
        {
          method: "POST",
          headers: verifyHeaders,
          body: JSON.stringify(
            isTotp ? { code: rawCode } : { code: rawCode, disableSession: true },
          ),
        },
      ),
    );
    if (!verifyRes.ok) {
      if (verifyRes.status === 403) {
        const text = await verifyRes
          .clone()
          .text()
          .catch(() => "");
        if (text.includes("MISSING_OR_NULL_ORIGIN")) return verifyRes;
      }
      durableRateLimit(
        services.sqlite,
        twoFactorFailureKey(userId),
        TWO_FACTOR_MAX_FAILURES,
        TWO_FACTOR_FAILURE_WINDOW_MS,
      );
      services.recordEvent("auth.two_factor.failed", "auth-api", {
        userSourceId: userId,
        method: isTotp ? "totp" : "backup_code",
      });
      return jsonError(403, {
        error: "That two-factor code isn't right",
        message: "That two-factor code isn't right",
        reauth: "twoFactor",
        twoFactorRequired: true,
      });
    }
    resetDurableRateLimit(services.sqlite, twoFactorFailureKey(userId));
    const { code: _code, ...restBody } = body;
    const forwardHeaders = new Headers(request.headers);
    forwardHeaders.delete("content-length");
    forwardRequest = new Request(request.url, {
      method: request.method,
      headers: forwardHeaders,
      body: JSON.stringify(restBody),
    });
  }
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const origin = originOf(request.url, forwarded);
  let consentQuery: URLSearchParams | null = null;
  let consentResource: string | null = null;
  if (path === "/api/auth/oauth2/consent" && body.accept === true) {
    consentQuery = new URLSearchParams(
      typeof body.oauth_query === "string" ? body.oauth_query : "",
    );
    const rawResources = consentQuery.getAll("resource");
    const resources = rawResources.filter((r) => r.length > 0);
    if (rawResources.length > 1 || resources.length !== 1) {
      return new Response(
        JSON.stringify({
          error: "invalid_request",
          error_description:
            rawResources.length > 1
              ? "Only one resource may be approved per consent"
              : "A single target resource is required for consent",
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    consentResource = resources[0]!;
    if (
      userId &&
      services.canConsentResource &&
      !services.canConsentResource(userId, consentResource)
    ) {
      return new Response(
        JSON.stringify({
          error: "access_denied",
          error_description: "You are not an active member of the requested business",
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    }
  }
  const response = await auth.handler(forwardRequest);
  if (!userId || !response.ok) return response;
  const record = (type: string, extra: Record<string, unknown> = {}) =>
    services.recordEvent(type, "auth-api", { userSourceId: userId, ...extra });
  if (path.endsWith("/verify-totp")) {
    if (!wasOn && twoFactorOn(services, userId)) record("auth.two_factor.enable");
  } else if (path.endsWith("/disable")) {
    record("auth.two_factor.disable");
  } else if (path.endsWith("/generate-backup-codes")) {
    record("auth.two_factor.backup_codes");
  } else if (body.accept === true && consentQuery && consentResource) {
    const resBody = (await response
      .clone()
      .json()
      .catch(() => null)) as { url?: unknown } | null;
    const issuedCode =
      typeof resBody?.url === "string"
        ? new URL(resBody.url, origin).searchParams.has("code")
        : false;
    const clientId = consentQuery.get("client_id");
    if (issuedCode && clientId) {
      services.onConsent?.(userId, clientId, consentResource, origin);
      record("auth.oauth.consent", {
        clientId,
        scope: typeof body.scope === "string" ? body.scope : consentQuery.get("scope"),
      });
    }
  }
  return response;
}

export async function handleAuthRequest(
  services: AuthRequestDeps,
  req: SerializedRequest,
): Promise<SerializedResponse> {
  // Another business's MCP endpoint (#290): the plugin serves the metadata of /api/mcp, which is
  // the same document but for its `resource`.
  const businessResource =
    /^\/\.well-known\/oauth-protected-resource(\/api\/mcp\/biz_[a-f0-9]{10})\/?$/.exec(
      new URL(req.url).pathname,
    )?.[1];
  const url = businessResource
    ? new URL("/.well-known/oauth-protected-resource/api/mcp", req.url).toString()
    : rewriteWellKnown(req.url);
  const forwarded = req.headers
    .find(([name]) => name.toLowerCase() === "x-forwarded-proto")?.[1]
    ?.split(",")[0]
    ?.trim();
  const origin = originOf(url, forwarded);
  const normalized = normalizeAuthorizeResource(withoutDpop({ ...req, url }), origin);
  if ("error" in normalized) return normalized.error;
  const request = deserializeRequest(normalized.req);
  const auth = authFor(services, origin);
  if (pathname0(request) === "/api/auth/oauth2/authorize" && services.onBeforeAuthorize) {
    const clientId = extractAuthorizeClientId(normalized.req);
    if (clientId) {
      const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
      if (session?.user?.id) services.onBeforeAuthorize(session.user.id, clientId);
    }
  }
  let response = await runAudited(services, auth, request);
  if (pathname0(request) === "/api/auth/oauth2/token")
    response = await verifyTokenGrants(services, response);
  if (businessResource && response.ok)
    response = await withResource(response, `${origin}${businessResource}`);
  const pathname = new URL(request.url).pathname;
  const served = pathname.includes("/.well-known/") ? await servedMetadataOnly(response) : response;
  return serializeResponse(await explainOriginError(served, new URL(request.url).origin));
}

/**
 * Ensures every `/api/auth/oauth2/authorize` request targets a single business resource:
 * - Multiple `resource` values are rejected with 400 `invalid_request`.
 * - An omitted `resource` defaults to business #1 (`<origin>/api/mcp`) so issued authorization
 *   codes always carry a bound resource list.
 */
function normalizeAuthorizeResource(
  req: SerializedRequest,
  origin: string,
): { req: SerializedRequest } | { error: SerializedResponse } {
  const url = new URL(req.url);
  if (url.pathname !== "/api/auth/oauth2/authorize") return { req };
  const defaultResource = `${origin}/api/mcp`;
  const multipleError = (): { error: SerializedResponse } => ({
    error: {
      status: 400,
      headers: [["content-type", "application/json"]],
      body: JSON.stringify({
        error: "invalid_request",
        error_description: "Only one resource may be requested per authorization",
      }),
    },
  });
  const queryResources = url.searchParams.getAll("resource");
  if (req.method === "POST" && req.body !== null) {
    const type = (
      req.headers.find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? ""
    ).toLowerCase();
    const headers = req.headers.filter(([name]) => name.toLowerCase() !== "content-length");
    if (type.includes("application/x-www-form-urlencoded")) {
      const form = new URLSearchParams(req.body);
      const bodyResources = form.getAll("resource");
      if (queryResources.length + bodyResources.length > 1) return multipleError();
      if (bodyResources.length === 0) {
        form.set("resource", queryResources[0] ?? defaultResource);
        return { req: { ...req, headers, body: form.toString() } };
      }
      return { req };
    }
    try {
      const body = JSON.parse(req.body) as unknown;
      if (body && typeof body === "object" && !Array.isArray(body)) {
        const record = body as Record<string, unknown>;
        const raw = record.resource;
        const bodyResources = Array.isArray(raw)
          ? raw
          : raw !== undefined && raw !== null
            ? [raw]
            : [];
        if (queryResources.length + bodyResources.length > 1) return multipleError();
        if (bodyResources.length === 0) {
          record.resource = queryResources[0] ?? defaultResource;
          return { req: { ...req, headers, body: JSON.stringify(record) } };
        }
        return { req };
      }
    } catch {
      // Malformed body: fall through to query check and let Better Auth respond.
    }
  }
  if (queryResources.length > 1) return multipleError();
  if (queryResources.length === 0) {
    url.searchParams.set("resource", defaultResource);
    return { req: { ...req, url: url.toString() } };
  }
  return { req };
}

const pathname0 = (request: Request) => new URL(request.url).pathname;

/** Extracts `client_id` from a serialized `/api/auth/oauth2/authorize` GET or POST request. */
function extractAuthorizeClientId(req: SerializedRequest): string | null {
  const url = new URL(req.url);
  if (req.method === "POST" && req.body) {
    const type = (
      req.headers.find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? ""
    ).toLowerCase();
    if (type.includes("application/x-www-form-urlencoded")) {
      const id = new URLSearchParams(req.body).get("client_id");
      if (id) return id;
    } else {
      try {
        const parsed = JSON.parse(req.body) as { client_id?: unknown };
        if (typeof parsed?.client_id === "string" && parsed.client_id) return parsed.client_id;
      } catch {
        // fall through to query string
      }
    }
  }
  return url.searchParams.get("client_id") || null;
}

/** Protected resource metadata with `resource` set to another business's MCP endpoint. */
async function withResource(response: Response, resource: string): Promise<Response> {
  const doc = (await response
    .clone()
    .json()
    .catch(() => null)) as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object") return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify({ ...doc, resource }), { status: response.status, headers });
}

/**
 * Discovery metadata fields Better Auth fills in for endpoints and features Freshbos doesn't serve:
 * introspection, userinfo and end-session aren't routed (src/server/auth/forward.ts), there's no
 * back-channel logout, and /api/mcp takes Bearer tokens only, so DPoP isn't offered. RFC 8414 and
 * RFC 9728 make these documents claims about what the server supports, and MCP clients follow
 * them, so they list only what works (#510).
 */
const UNSERVED_METADATA = [
  "introspection_endpoint",
  "introspection_endpoint_auth_methods_supported",
  "introspection_endpoint_auth_signing_alg_values_supported",
  "userinfo_endpoint",
  "end_session_endpoint",
  "backchannel_logout_supported",
  "backchannel_logout_session_supported",
  "dpop_signing_alg_values_supported",
];
const SERVED_GRANT_TYPES = ["authorization_code", "refresh_token"];

async function servedMetadataOnly(response: Response): Promise<Response> {
  if (!response.ok || !response.headers.get("content-type")?.includes("json")) return response;
  let doc: Record<string, unknown>;
  try {
    doc = (await response.clone().json()) as Record<string, unknown>;
  } catch {
    return response;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return response;
  for (const key of UNSERVED_METADATA) delete doc[key];
  if (Array.isArray(doc.grant_types_supported))
    doc.grant_types_supported = doc.grant_types_supported.filter((g) =>
      SERVED_GRANT_TYPES.includes(g as string),
    );
  // A public client (Claude registers as one) revokes its refresh token with only its client_id.
  if (
    Array.isArray(doc.revocation_endpoint_auth_methods_supported) &&
    Array.isArray(doc.token_endpoint_auth_methods_supported) &&
    doc.token_endpoint_auth_methods_supported.includes("none") &&
    !doc.revocation_endpoint_auth_methods_supported.includes("none")
  )
    doc.revocation_endpoint_auth_methods_supported = [
      "none",
      ...doc.revocation_endpoint_auth_methods_supported,
    ];
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(doc), { status: response.status, headers });
}

/**
 * /api/mcp accepts Bearer tokens only, so tokens are never sender-constrained with DPoP: the token
 * endpoint doesn't see a client's `DPoP` proof (RFC 9449 §5 lets a server that doesn't do DPoP
 * ignore it and answer with `token_type: "Bearer"`), the authorization endpoint doesn't bind codes
 * to a `dpop_jkt` (in the query string or a POST body), and registration doesn't record
 * `dpop_bound_access_tokens` (#510). A flag stored or fetched anyway is ignored (#522: see
 * `dpopBoundAccessTokens` in src/db/schema.ts and guardedMetadataFetch).
 */
function withoutDpop(req: SerializedRequest): SerializedRequest {
  const url = new URL(req.url);
  if (url.pathname === "/api/auth/oauth2/token") {
    return { ...req, headers: req.headers.filter(([name]) => name.toLowerCase() !== "dpop") };
  }
  if (url.pathname === "/api/auth/oauth2/authorize") {
    // A GET carries the request in the query string; a POST (RFC 6749 §3.1) in a form or JSON body.
    let next = req;
    if (url.searchParams.has("dpop_jkt")) {
      url.searchParams.delete("dpop_jkt");
      next = { ...next, url: url.toString() };
    }
    const body = withoutBodyField(next, "dpop_jkt");
    return body ?? next;
  }
  if (url.pathname === "/api/auth/oauth2/register")
    return withoutBodyField(req, "dpop_bound_access_tokens") ?? req;
  return req;
}

/** The request without `field` in its form or JSON body, or null when the body doesn't have it. */
function withoutBodyField(req: SerializedRequest, field: string): SerializedRequest | null {
  if (!req.body) return null;
  const type = req.headers.find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
  const headers = req.headers.filter(([name]) => name.toLowerCase() !== "content-length");
  if (type.toLowerCase().includes("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(req.body);
    if (!form.has(field)) return null;
    form.delete(field);
    return { ...req, headers, body: form.toString() };
  }
  try {
    const body = JSON.parse(req.body) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body) || !(field in body)) return null;
    delete (body as Record<string, unknown>)[field];
    return { ...req, headers, body: JSON.stringify(body) };
  } catch {
    // Not JSON: Better Auth answers a malformed body.
    return null;
  }
}

/**
 * Better Auth refuses a cookie-authenticated POST without an Origin header (CSRF protection) with a
 * bare `MISSING_OR_NULL_ORIGIN`. Say what to send: scripts calling these endpoints (two-factor
 * sign-in, backup codes) must send `Origin: <this site>`, the way a browser does.
 */
async function explainOriginError(response: Response, origin: string): Promise<Response> {
  if (response.status !== 403) return response;
  const text = await response
    .clone()
    .text()
    .catch(() => "");
  if (!text.includes("MISSING_OR_NULL_ORIGIN")) return response;
  const headers = new Headers(response.headers);
  headers.set("content-type", "application/json");
  headers.delete("content-length");
  return new Response(
    JSON.stringify({
      code: "MISSING_OR_NULL_ORIGIN",
      message: `This endpoint checks where the request comes from, like a browser does: send the header "Origin: ${origin}". Scripts and integrations should use a personal access token (Settings → AI Assistants) with the REST API instead of a signed-in session.`,
    }),
    { status: 403, statusText: response.statusText, headers },
  );
}
