/**
 * Test-only: serves requests through the real TanStack Start API route handlers (src/routes/api/**)
 * in Node, the way the Worker does, without workerd:
 *
 *   Request → route file matched by path → apiHandlers (CSRF, headers) → callDb
 *           → fake FreshbosDatabaseDO namespace → executeOp (in-process, in-memory SQLite)
 *
 * `cloudflare:workers` is mocked with `exports.FreshbosDatabaseDO` running ops in-process. Route files are
 * matched with the router's precedence (static, then `$param`, then the `$` splat), so unknown /api
 * paths reach the JSON 404 catch-all (src/routes/api/$.ts) as in production. Used by createTestApp()
 * in ./test-utils.ts.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { serialize } from "node:v8";
import { vi } from "vite-plus/test";
import { APP_COMMIT, APP_VERSION } from "../shared/version";
import type { AppServices } from "./app-context";
import { forwardAuthRequest } from "./directory/identity";
import { handleRecovery, recoveryOpResult } from "./backups/recovery";
import type { HoldStore, RecoveryInput, RecoveryState } from "./backups/recovery";
import { applyRestoreCarry } from "./backups/restore-points";
import type { RestoreCarry } from "./backups/restore-points";
import type { SerializedRequest } from "./auth/handler";
import { executeOp } from "./ops/execute";
import { invokeDirectory } from "./directory/service";
import type { DirectoryMethod } from "./directory/service";
import type { TestDirectory } from "./directory/test-directory";
import { seedDemo } from "./demo/seed";
import type { DemoSeedInput } from "./demo/seed";
import { ingestReceiptEmail } from "./receipts/inbox";
import type { InboundReceiptEmail } from "./receipts/types";
import type { RequestMeta } from "./ops/types";
import { streamListResult } from "./streamed-result";

type Handler = (ctx: {
  request: Request;
  params: Record<string, string>;
}) => Response | Promise<Response>;
type RouteEntry = { segments: string[]; file: string };

export type StartBackend = {
  services: AppServices;
  adminToken?: string | null;
  backupToken?: string | null;
  /** Worker vars as strings (APP_URL, ENVIRONMENT, ALLOWED_ORIGINS, ...), read by the route helpers. */
  vars: Record<string, string>;
  /** Worker bindings the routes read from `env` (e.g. a fake FILES R2 bucket). */
  bindings?: Record<string, unknown>;
  /** Recovery mode, as the Durable Object enters it when start-up fails. */
  recovery?: RecoveryState | null;
  /** The migration hold store (the R2 bucket). */
  hold?: HoldStore | null;
  /** Counts `restart()` calls (the Durable Object's ctx.abort()). */
  restarts?: number;
  /** Counts `callStreamed()` calls (a list sent as a stream, #898). */
  streamedCalls?: number;
  /**
   * The most bytes one RPC argument or result may take, serialized (workerd: 32 MiB). Tests lower
   * it to show a download stays under the limit without making 32 MiB of files.
   */
  rpcLimitBytes?: number;
  /** The businesses (objects by name) and the directory this app shares with others in its test. */
  world?: TestWorld;
};

/** One install in a test: its directory, and its businesses' objects by name. */
export type TestWorld = {
  directory: TestDirectory;
  backends: Map<string, StartBackend>;
  /** Starts the object of a business created during the test. */
  spawn?: (doName: string) => StartBackend;
};

/** Workers RPC: "Serialized RPC arguments or return values are limited to 32MiB". */
export const RPC_LIMIT_BYTES = 32 * 1024 * 1024;

/** Throws like workerd when a value crosses the RPC size limit. */
function checkRpcSize(value: unknown): void {
  if (value === undefined) return;
  const limit = currentBackend()?.rpcLimitBytes ?? RPC_LIMIT_BYTES;
  const size = serialize(value).byteLength;
  if (size > limit)
    throw new Error(
      `Serialized RPC arguments or return values are limited to ${limit} bytes, but the size of this value was: ${size} bytes.`,
    );
}

// The backend the mocked `cloudflare:workers` talks to: the one of the request being served, so
// requests to two test apps (two businesses) can run at the same time. Outside a request, the last.
const requestBackend = new AsyncLocalStorage<{
  backend: StartBackend;
  env: Record<string, unknown>;
}>();
let last: { backend: StartBackend; env: Record<string, unknown> } | null = null;
const currentBackend = () => (requestBackend.getStore() ?? last)?.backend ?? null;

/**
 * The Durable Object named `name` in the requesting app's world (its businesses, src/server/test-utils.ts):
 * "primary", or another business's `business:<id>`.
 */
function backendNamed(name: string): StartBackend {
  const requester = currentBackend()!;
  const found =
    requester.world?.backends.get(name) ??
    (name === "primary" ? requester : undefined) ??
    // A business created during the test (POST /api/businesses): its object starts now.
    (name.startsWith("business:") ? requester.world?.spawn?.(name) : undefined);
  if (!found) throw new Error(`No Durable Object named ${name} in this test`);
  return found;
}

const databaseNamespace = {
  idFromName: (name: string) => name,
  get: (name: string) => {
    const backend = () => backendNamed(name);
    const run = async (op: string, input: unknown, meta: RequestMeta) => {
      const recovery = backend().recovery;
      if (recovery) return recoveryOpResult(recovery);
      checkRpcSize(input);
      return executeOp(
        {
          services: backend().services,
          adminToken: backend().adminToken ?? null,
          backupToken: backend().backupToken ?? null,
        },
        op,
        rpcCopy(input),
        rpcCopy(meta),
      );
    };
    return {
      call: async (op: string, input: unknown, meta: RequestMeta) => {
        const result = await run(op, input, meta);
        checkRpcSize(result);
        return rpcCopy(result);
      },
      // A returned stream isn't part of the serialized result (workerd streams it with flow control).
      callStreamed: async (op: string, input: unknown, meta: RequestMeta) => {
        const { body, ...rest } = streamListResult(await run(op, input, meta));
        checkRpcSize(rest);
        backend().streamedCalls = (backend().streamedCalls ?? 0) + 1;
        return body ? { ...rpcCopy(rest), body } : rpcCopy(rest);
      },
      auth: async (request: SerializedRequest) =>
        rpcCopy(await forwardAuthRequest(backend().services, rpcCopy(request))),
      recoveryRequest: async (input: RecoveryInput | null, meta: { clientIp: string }) =>
        rpcCopy(
          await handleRecovery(backend().recovery ?? null, rpcCopy(input), {
            sqlite: backend().services.sqlite,
            clientIp: meta.clientIp,
            setupToken: backend().services.env.setupToken,
            hold: backend().hold ?? null,
            current: { appVersion: APP_VERSION, commit: APP_COMMIT },
          }),
        ),
      restart: async () => {
        backend().restarts = (backend().restarts ?? 0) + 1;
        throw new Error("Durable Object reset because its code was updated");
      },
      afterRestore: async (carry: RestoreCarry) =>
        applyRestoreCarry(
          backend().services.sqlite,
          rpcCopy(carry),
          backend().services.recordEvent,
        ),
      // The public demo (src/server/demo): the object's own lifecycle is in lifecycle.test.ts.
      startDemo: async ({ doName: _doName, ...input }: DemoSeedInput & { doName: string }) =>
        seedDemo(backend().services, rpcCopy(input)),
      endDemo: async () => {
        const world = currentBackend()!.world!;
        world.directory.service.endDemo(name.replace(/^business:/, ""));
        world.backends.delete(name);
      },
      receiveReceiptEmail: async (email: InboundReceiptEmail) =>
        rpcCopy(await ingestReceiptEmail(backend().services, rpcCopy(email))),
    };
  },
};

/** The directory the Worker asks which object a business lives in (src/server/business-routing.ts). */
const directoryNamespace = {
  idFromName: (name: string) => name,
  get: () => ({
    invoke: async (method: DirectoryMethod, args: unknown[]) => {
      const world = currentBackend()?.world;
      if (!world) throw new Error("This test app has no directory");
      return rpcCopy(await invokeDirectory(world.directory.service, method, rpcCopy(args)));
    },
  }),
};

vi.doMock("cloudflare:workers", () => ({
  get env() {
    return (requestBackend.getStore() ?? last)?.env ?? {};
  },
  exports: { FreshbosDatabaseDO: databaseNamespace, FreshbosDirectoryDO: directoryNamespace },
}));

const API_DIR = fileURLToPath(new URL("../routes/api", import.meta.url));

function listRouteFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listRouteFiles(full));
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts"))
      out.push(full);
  }
  return out;
}

/** Same precedence as the router: static segments beat `$param`, which beats the `$` splat. */
function rank(segment: string): number {
  if (segment === "$") return 2;
  if (segment.startsWith("$")) return 1;
  return 0;
}

let routes: RouteEntry[] | null = null;
function routeTable(): RouteEntry[] {
  if (routes) return routes;
  routes = listRouteFiles(API_DIR)
    .map((file) => ({ file, segments: relative(API_DIR, file).replace(/\.ts$/, "").split(sep) }))
    .sort((a, b) => {
      const n = Math.max(a.segments.length, b.segments.length);
      for (let i = 0; i < n; i++) {
        const ra = a.segments[i] === undefined ? -1 : rank(a.segments[i]!);
        const rb = b.segments[i] === undefined ? -1 : rank(b.segments[i]!);
        if (ra !== rb) return ra - rb;
      }
      return b.segments.length - a.segments.length;
    });
  return routes;
}

/**
 * Like the router: static segments match case-insensitively and a trailing slash is ignored
 * (`/api/Clients/x/MERGE/` reaches the merge route), so tests see what production serves.
 */
function matchRoute(pathname: string): { file: string; params: Record<string, string> } | null {
  let decodedParts: string[];
  try {
    decodedParts = pathname
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .split("/")
      .map((p) => decodeURIComponent(p));
  } catch {
    return null;
  }
  if (decodedParts[0]?.toLowerCase() !== "api" || decodedParts.length < 2) return null;
  const parts = decodedParts.slice(1);
  for (const route of routeTable()) {
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < route.segments.length; i++) {
      const seg = route.segments[i]!;
      if (seg === "$") {
        params._splat = parts.slice(i).join("/");
        return { file: route.file, params };
      }
      const part = parts[i];
      if (part === undefined || part === "") {
        ok = false;
        break;
      }
      if (seg.startsWith("$")) params[seg.slice(1)] = part;
      else if (seg.toLowerCase() !== part.toLowerCase()) {
        ok = false;
        break;
      }
    }
    if (ok && parts.length === route.segments.length) return { file: route.file, params };
  }
  return null;
}

/** Workers RPC copies values with structured clone; do the same so nothing leaks by reference. */
const rpcCopy = <T>(value: T): T => (value === undefined ? value : structuredClone(value));

/** Serves one request through the Start API routes against `backend`. */
export async function startFetch(backend: StartBackend, request: Request): Promise<Response> {
  last = { backend, env: { ...backend.vars, ...backend.bindings } };
  return requestBackend.run(last, () => serve(request));
}

async function serve(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const matched = matchRoute(url.pathname);
  if (!matched)
    return new Response(JSON.stringify({ ok: false, error: "Not found" }), { status: 404 });
  const mod = (await import(/* @vite-ignore */ matched.file)) as {
    Route: { options: { server?: { handlers?: Record<string, Handler> } } };
  };
  const handler = mod.Route.options.server?.handlers?.[request.method.toUpperCase()];
  if (!handler)
    return new Response(JSON.stringify({ ok: false, error: "Method not allowed" }), {
      status: 405,
    });
  return handler({ request, params: matched.params });
}
