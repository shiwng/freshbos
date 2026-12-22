/**
 * Which business a request is for, and the Durable Object that holds its books (#290).
 *
 * Business #1 lives in the object named "primary": a request that names no business goes there,
 * so every link, webhook URL and token made before businesses existed keeps working. Another
 * business is named by its opaque id (`biz_` + 10 hex characters), which the directory maps to its
 * object (`business:<id>`). The business object checks the id again (executeOp), and the directory
 * checks the person is its member, so a wrong or forged id finds nothing.
 *
 * Where the id comes from, most specific first:
 * - Public links carry it in the token: `<businessId>.<random>` (no prefix: business #1). A staff
 *   member's choice of business never moves a client's link.
 * - Checkout links and the client portal carry `?business=` (or the header), not the staff cookie.
 * - Webhooks and the MCP endpoint carry it in the path: `/api/webhooks/stripe/<id>`, `/api/mcp/<id>`.
 * - Everything else: the `X-Freshbos-Business` header (each tab sends the business it shows), then
 *   `?business=`, then the `freshbos_business` cookie (the business switched to last).
 */
import { exports } from "cloudflare:workers";
import { requestedBusinessWithSource } from "./business-id";
import type { BusinessSource } from "./business-id";
import { businessBucketKey } from "./file-storage";
import { DIRECTORY_DO_NAME, PRIMARY_DO_NAME } from "./directory/identity";
import { directoryClient } from "./directory/service";
import type { DirectoryClient, DirectoryMethod } from "./directory/service";

/** The directory, from the Worker. */
export function workerDirectory(): DirectoryClient {
  const namespace = (exports as unknown as { FreshbosDirectoryDO: DurableObjectNamespace })
    .FreshbosDirectoryDO;
  const stub = namespace.get(namespace.idFromName(DIRECTORY_DO_NAME)) as unknown as {
    invoke(method: DirectoryMethod, args: unknown[]): Promise<unknown>;
  };
  return directoryClient((method, args) => stub.invoke(method, args));
}
const directory = workerDirectory;

/**
 * A business the signed-in person (browser session) belongs to, other than `exclude`: the one they
 * used last. Null when nobody is signed in or they belong to none.
 */
export async function personsBusiness(
  request: Request,
  exclude: string | null,
): Promise<BusinessTarget | null> {
  const dir = directory();
  const who = await dir.whoIs({
    url: request.url,
    forwardedProto: request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? null,
    authorization: request.headers.get("authorization"),
    cookie: request.headers.get("cookie"),
  });
  if (!who) return null;
  const list = (await dir.listBusinessesOf(who.userId))
    .filter((b) => b.status === "active" && b.businessId !== exclude)
    .sort((a, b) => String(b.lastUsedAt ?? "").localeCompare(String(a.lastUsedAt ?? "")));
  for (const b of list) {
    const target = await targetOf(b.businessId);
    if (target) return target;
  }
  return null;
}

/** Durable Object names by business id, kept briefly (the same for every request of the install). */
const doNames = new Map<string, { doName: string | null; at: number }>();
const DO_NAME_TTL_MS = 60_000;
const DO_NAME_MAX_ENTRIES = 1_000;

function trimDoNames(now: number): void {
  if (doNames.size < DO_NAME_MAX_ENTRIES) return;
  for (const [id, entry] of doNames) {
    if (now - entry.at >= DO_NAME_TTL_MS) doNames.delete(id);
  }
  if (doNames.size < DO_NAME_MAX_ENTRIES) return;
  // Drop cached misses before active businesses so random unknown ids don't thrash real ones.
  for (const [id, entry] of doNames) {
    if (entry.doName === null) {
      doNames.delete(id);
      if (doNames.size < DO_NAME_MAX_ENTRIES) return;
    }
  }
  while (doNames.size >= DO_NAME_MAX_ENTRIES) {
    const oldest = doNames.keys().next().value;
    if (oldest === undefined) break;
    doNames.delete(oldest);
  }
}

export type BusinessTarget = {
  businessId: string | null;
  doName: string;
  /** Where the business came from; "cookie" may be stale (see callOp). */
  source?: BusinessSource;
  /** The cookie named a business that doesn't exist (any more): ignored, and to be cleared. */
  staleCookie?: boolean;
};

/** Where a request goes, or null when it names a business that doesn't exist. */
export async function businessTarget(request: Request): Promise<BusinessTarget | null> {
  const { id: requested, source } = requestedBusinessWithSource(request);
  const primary: BusinessTarget = { businessId: null, doName: PRIMARY_DO_NAME, source: null };
  // A remembered business that is gone never locks anyone out (#693): back to business #1.
  if (requested === "invalid")
    return source === "cookie" ? { ...primary, staleCookie: true } : null;
  if (requested === null) return primary;
  const target = await targetOf(requested);
  if (!target) return source === "cookie" ? { ...primary, staleCookie: true } : null;
  return { ...target, source };
}

/** The Durable Object of a business id, or null when there's no such (active) business. */
export async function targetOf(businessId: string): Promise<BusinessTarget | null> {
  const now = Date.now();
  const cached = doNames.get(businessId);
  let doName: string | null;
  if (cached && now - cached.at < DO_NAME_TTL_MS) {
    doName = cached.doName;
    doNames.delete(businessId);
    doNames.set(businessId, cached);
  } else {
    if (cached) doNames.delete(businessId);
    doName = (await directory().resolveBusiness(businessId))?.doName ?? null;
    trimDoNames(now);
    doNames.set(businessId, { doName, at: now });
  }
  return doName ? { businessId, doName } : null;
}

/** Forgets where a business lives (a demo that was just deleted). */
export function forgetTarget(businessId: string): void {
  doNames.delete(businessId);
}

/** The R2 key of `key` for the request's business (src/server/file-storage.ts businessBucketKey). */
export async function requestBucketKey(request: Request, key: string): Promise<string> {
  const target = await businessTarget(request);
  if (!target) throw new Error("Unknown business");
  return businessBucketKey(target.businessId, key);
}

/**
 * Whether `/api/mcp/<businessId>` is an MCP endpoint (#755): a business other than #1 that exists.
 * Business #1's endpoint is `/api/mcp` only.
 */
export async function isBusinessMcpEndpoint(businessId: string): Promise<boolean> {
  const target = await targetOf(businessId);
  return Boolean(target && target.doName !== PRIMARY_DO_NAME);
}
