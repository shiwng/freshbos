/**
 * Runs one op inside the Durable Object: resolves the session, enforces access/RBAC, validates the
 * input, runs the op and turns the outcome (or any thrown error) into a plain `OpResult` that can be
 * returned over Workers RPC. Runtime-agnostic, so it is unit-tested against in-memory SQLite.
 */
import { booksChanged } from "../repositories/request-cache";
import { ZodError } from "zod";
import type { AppServices, AuthInfo } from "../app-context";
import { safeEqual } from "../security/passwords";
import {
  checkApiEndpointPermission,
  getTeamMemberByUserId,
  parseSessionTokenFromHeaders,
  touchLastLogin,
} from "../services/auth-service";
import { SESSION_COOKIE_NAME, SESSION_TTL_MS, durableRateLimit } from "../services/auth-store";
import { rememberRequestOrigin } from "../services/document-assets";
import type { Principal } from "../directory/service";
import { isMcpPath } from "../auth/mcp-http";
import { normalizeApiPath } from "../../shared/api-permissions";
import { NOT_MEMBER_HEADER } from "../business-id";
import { assertDemoAllows } from "../demo/policy";
import { ops } from "./index";
import type { OpName } from "./index";
import { OpError } from "./types";
import type { OpContext, OpResult, RequestMeta } from "./types";
import { rateLimitIp } from "../client-ip";

const INACTIVE_STATUSES = new Set(["Suspended", "Archived", "Deleted"]);

/**
 * Requests to /api/mcp with no token or a bad one, per IP address per window. Only failed sign-ins
 * count, so a member's own traffic (limited per member in ops/mcp.ts) never uses this up, and a
 * valid token still works from an address that is over it. Past it, a failed request gets 429 with
 * `Retry-After` instead of 401. Kept in the database, so restarting the Durable Object doesn't
 * reset it.
 */
export const MCP_UNAUTHENTICATED_LIMIT = 30;
export const MCP_UNAUTHENTICATED_WINDOW_MS = 60 * 1000;

export type ExecuteDeps = {
  services: AppServices;
  /** ADMIN_SEED_TOKEN, if configured. */
  adminToken: string | null;
  /** BACKUP_TOKEN, if configured: only accepted by admin ops marked `backupToken: true`. */
  backupToken?: string | null;
  databaseSize?: () => number;
};

function isHttps(meta: RequestMeta, appUrl: string | null): boolean {
  if (appUrl?.startsWith("https://")) return true;
  try {
    if (new URL(meta.url).protocol === "https:") return true;
  } catch {
    // ignore
  }
  return meta.forwardedProto === "https";
}

function zodMessage(err: ZodError): string {
  const issue = err.issues[0];
  if (!issue) return "Invalid input";
  return issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message;
}

/** Maps any thrown error to a status + message (internal details hidden in production). */
export function errorToResult(
  err: unknown,
  production: boolean,
): { status: number; error: string; details?: Record<string, unknown> } {
  if (err instanceof OpError)
    return { status: err.status, error: err.message, details: err.details };
  if (err instanceof ZodError) return { status: 400, error: zodMessage(err) };
  if (err instanceof SyntaxError) return { status: 400, error: err.message || "Invalid input" };
  const status =
    typeof (err as { status?: unknown })?.status === "number"
      ? Number((err as { status: number }).status)
      : 500;
  const expected = status < 500 || status === 501 || status === 502 || status === 503;
  if (!expected) console.error(err);
  const message = err instanceof Error ? err.message : String(err);
  if (status === 401) return { status, error: "unauthorized" };
  // A client error may say more (e.g. the 413 attachments_too_large's code and limits).
  const details = (err as { details?: unknown })?.details;
  if (status < 500 && details && typeof details === "object" && !Array.isArray(details))
    return { status, error: message || "Error", details: details as Record<string, unknown> };
  return { status, error: !expected && production ? "Internal server error" : message || "Error" };
}

/**
 * How a request was authenticated, for the audit log: an API token (by name), an AI assistant
 * over MCP (the connected app's name, or the token's), or null for the browser session.
 */
function viaLabel(principal: Principal | null, pathname: string): string | null {
  if (!principal) return null;
  const mcp = isMcpPath(pathname);
  if (principal.oauthClientId) return `MCP: ${principal.oauthClientName || "connected app"}`;
  if (principal.apiTokenId) {
    const name = principal.apiTokenName ? ` "${principal.apiTokenName}"` : "";
    return mcp ? `MCP, API token${name}` : `API token${name}`;
  }
  return mcp ? "MCP" : null;
}

export async function executeOp(
  deps: ExecuteDeps,
  name: string,
  rawInput: unknown,
  meta: RequestMeta,
): Promise<OpResult> {
  const { services } = deps;
  const headers: Array<[string, string]> = [];
  const fail = (status: number, error: string, details?: Record<string, unknown>): OpResult => {
    if (
      status === 429 &&
      typeof details?.retryAfterSeconds === "number" &&
      !headers.some(([h]) => h.toLowerCase() === "retry-after")
    ) {
      headers.push(["Retry-After", String(details.retryAfterSeconds)]);
    }
    return {
      ok: false,
      status,
      error,
      details,
      headers,
    };
  };

  const found = Object.hasOwn(ops, name) ? ops[name as OpName] : undefined;
  if (!found) return fail(404, "Not found");
  const op = found;
  // A change may be on its way: reports kept between requests are dropped before and after it.
  const writes = meta.method !== "GET" && meta.method !== "HEAD";
  if (writes) booksChanged(services.db);
  try {
    return await runOp();
  } finally {
    if (writes) booksChanged(services.db);
  }

  async function runOp(): Promise<OpResult> {
    try {
      const pathname = new URL(meta.url).pathname;
      const normalizedPath = normalizeApiPath(pathname);
      // A guard against a routing mistake: this object only serves its own business.
      if (meta.businessId && meta.businessId !== (await services.identity.businessId()))
        return fail(404, "Unknown business");
      const cookieFor = (value: string, maxAgeSeconds: number) =>
        `${SESSION_COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${isHttps(meta, services.env.appUrl) ? "; Secure" : ""}`;
      // Better Auth's session cookie: the token signed with its secret (the directory signs it).
      const setSessionCookie = (signed: string) =>
        headers.push([
          "Set-Cookie",
          cookieFor(encodeURIComponent(signed), Math.floor(SESSION_TTL_MS / 1000)),
        ]);
      const rawAuth = (meta.authorization ?? "").trim();
      const viaBearer = rawAuth.toLowerCase().startsWith("bearer ");

      // Count failed Bearer tokens across every /api/* route that needs one in one shared per-IP
      // (/64 for IPv6) bucket, so invalid tokens anywhere under /api are rate-limited consistently.
      // Requests without an Authorization header (such as token-less MCP OAuth discovery probes)
      // are not counted here, so OAuth discovery keeps returning 401 + WWW-Authenticate.
      const failedBearerLimit = (): OpResult | null => {
        if (!viaBearer || (normalizedPath !== null && !normalizedPath.startsWith("/api/")))
          return null;
        const limit = durableRateLimit(
          services.sqlite,
          `api-failed-bearer-ip:${rateLimitIp(meta.clientIp)}`,
          MCP_UNAUTHENTICATED_LIMIT,
          MCP_UNAUTHENTICATED_WINDOW_MS,
        );
        if (limit.allowed) return null;
        const retryAfterSeconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
        return fail(
          429,
          `Too many unauthorized API requests. Try again in ${retryAfterSeconds} seconds.`,
          // For the MCP endpoint only, which adds its sign-in challenge and leaves this out.
          {
            retryAfterSeconds,
            ...(normalizedPath !== null && isMcpPath(normalizedPath) ? { authFailed: true } : {}),
          },
        );
      };

      // Admin ops authenticate with the seed token only; they never look at sessions.
      let session: AuthInfo | null = null;
      let principal: Principal | null = null;
      if (op.access === "admin") {
        // Each token is compared in constant time, and neither is ever logged.
        const presented = meta.authorization ?? "";
        const backupToken = op.backupToken ? (deps.backupToken ?? null) : null;
        if (!deps.adminToken && !backupToken) return fail(404, "Not found");
        const asAdmin = deps.adminToken ? safeEqual(presented, `Bearer ${deps.adminToken}`) : false;
        const asBackup = backupToken ? safeEqual(presented, `Bearer ${backupToken}`) : false;
        if (!asAdmin && !asBackup) return failedBearerLimit() ?? fail(401, "Unauthorized");
      } else {
        // A Better Auth session (cookie or bearer), a personal access token (`fbos_...`), or on
        // /api/mcp an OAuth access token of a connected app: the directory says who it is, if they
        // are a member of this business, and this business says what its member may do. Sliding
        // expiry re-sends the cookie.
        const presented = parseSessionTokenFromHeaders({
          authorization: meta.authorization ?? undefined,
          cookie: meta.cookie ?? undefined,
        });
        let authenticated: Awaited<ReturnType<typeof services.identity.authenticate>> | null = null;
        if (presented) {
          try {
            authenticated = await services.identity.authenticate({
              url: meta.url,
              forwardedProto: meta.forwardedProto,
              authorization: meta.authorization,
              cookie: meta.cookie,
            });
          } catch (err) {
            // The directory couldn't be reached: a 401 would sign the browser out.
            console.error("Sign-in check failed", err);
            if (op.access === "session")
              return fail(503, "Signing in is unavailable for a moment. Try again shortly.");
          }
        }
        principal = authenticated?.principal ?? null;
        const member = principal ? getTeamMemberByUserId(services.db, principal.userId) : null;
        const active = member && !INACTIVE_STATUSES.has(member.status) ? member : null;
        session =
          active && principal
            ? {
                userSourceId: active.userSourceId,
                member: active,
                token: principal.token,
                ...(principal.sessionCreatedAt
                  ? { sessionCreatedAt: principal.sessionCreatedAt }
                  : {}),
                ...(principal.apiTokenId
                  ? { readOnly: principal.readOnly, apiTokenId: principal.apiTokenId }
                  : {}),
                ...(principal.oauthClientId
                  ? { readOnly: principal.readOnly, oauthGrantId: principal.oauthClientId }
                  : {}),
              }
            : null;
        // Signed in, but not to this business (#748): the Worker may answer from one they're in.
        if (authenticated?.notMember || (principal && !member))
          headers.push([NOT_MEMBER_HEADER, "1"]);
        if (authenticated?.refreshedCookie && session && !viaBearer)
          setSessionCookie(authenticated.refreshedCookie);

        if (op.access === "session") {
          // Public ops (signing in among them) work without a token, so an old one never blocks them.
          if (!authenticated?.notMember && (!principal || !member)) {
            const limited = failedBearerLimit();
            if (limited) return limited;
          }
          // A valid sign-in of someone who isn't in this business (the directory says so, or this
          // business has no member record for them): 403, not 401, which would sign them out.
          if (authenticated?.notMember || (principal && !member))
            return fail(403, "You don't have access to this business.", { business: "denied" });
          if (!principal || !member) {
            return fail(401, "unauthorized");
          }
          if (!active)
            return fail(403, `This account is ${member.status.toLowerCase()}.`, {
              status: member.status,
            });
          // Read-only API tokens cannot call mutating REST endpoints.
          // (/api/mcp uses POST for JSON-RPC and enforces readOnly per tool inside the MCP handler.)
          if (
            principal.apiTokenId &&
            principal.readOnly &&
            !(normalizedPath !== null && isMcpPath(normalizedPath)) &&
            (meta.method === "POST" ||
              meta.method === "PUT" ||
              meta.method === "PATCH" ||
              meta.method === "DELETE")
          ) {
            return fail(403, "This API token is read-only");
          }
          const perm = checkApiEndpointPermission(meta.method, pathname, active.permissions);
          if (!perm.allowed) {
            return fail(403, perm.reason || "Access denied for your role", {
              role: active.role,
              requiredModule: perm.requiredModule ?? null,
              requiredCapability: perm.requiredCapability ?? null,
            });
          }
        }
      }

      // The public demo: what costs money or reaches outside is off (src/server/demo/policy.ts).
      if (services.env.demo) assertDemoAllows(name, rawInput, session);

      let status = 200;
      // Portal links in document emails need a base URL when APP_URL isn't configured.
      rememberRequestOrigin(services.db, meta.url);
      // Changes made through an API token or an AI assistant (MCP) are marked as such in the audit
      // log: "Jane Doe (via MCP: Claude)".
      const via = session ? viaLabel(principal, normalizedPath ?? pathname) : null;
      // Every event a signed-in member causes names them, so they aren't notified about their own
      // action (an upload, a "Generate now"; #696). An event that names someone already keeps it.
      // Public ops (webhooks, the client portal) are not the member's doing, even with their cookie.
      const actor = op.access === "public" ? null : (session?.userSourceId ?? null);
      const opServices: AppServices =
        via || actor
          ? {
              ...services,
              recordEvent: (type, source, payload) =>
                services.recordEvent(type, source, {
                  ...(actor && !("userSourceId" in payload) ? { userSourceId: actor } : {}),
                  ...payload,
                  ...(via ? { via } : {}),
                }),
            }
          : services;
      const ctx: OpContext = {
        principalUserId: principal?.userId ?? null,
        db: services.db,
        sqlite: services.sqlite,
        storage: services.storage,
        env: services.env,
        services: opServices,
        session,
        request: meta,
        databaseSize: () => deps.databaseSize?.() ?? 0,
        setStatus: (s) => {
          status = s;
        },
        appendHeader: (n, v) => headers.push([n, v]),
        startSession: async (member) => {
          const { token, signed } = await services.identity.startSession(
            member.userSourceId,
            meta.userAgent,
          );
          touchLastLogin(services.db, member.userSourceId);
          setSessionCookie(signed);
          return token;
        },
        setSessionCookie,
        clearSessionCookie: () => headers.push(["Set-Cookie", cookieFor("", 0)]),
      };

      const input = op.input ? op.input.parse(rawInput ?? {}) : undefined;
      const data = await (op.run as (c: OpContext, i: unknown) => unknown)(ctx, input);
      return { ok: true, status, data, headers };
    } catch (err) {
      const mapped = errorToResult(err, services.env.production);
      return fail(mapped.status, mapped.error, mapped.details);
    }
  }
}
