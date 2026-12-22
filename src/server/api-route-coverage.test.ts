/**
 * Every API route file gets a deliberate access decision:
 *
 * - routes that reach a signed-in op must be named by a rule in src/shared/api-permissions.ts, not
 *   left to its deny-by-default fallback (a new endpoint can't silently become "admins only", or
 *   worse, inherit a looser rule by accident);
 * - routes that only reach public or admin-token ops are listed in PUBLIC_ROUTES below, each with
 *   the reason it needs no session;
 * - every route goes through apiHandlers (CSRF origin check, security headers, error safety net);
 * - the permission check sees the path the way the router matches it (case-insensitive, trailing
 *   slash ignored), so `/api/clients/x/MERGE/` is refused like `/api/clients/x/merge`.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import {
  BLOCKED_GENERIC_RESOURCES,
  checkApiEndpointPermission,
  normalizeApiPath,
} from "../shared/api-permissions";
import type { EndpointPermissions } from "../shared/api-permissions";
import { allFreshBooksEndpoints } from "../shared/freshbooks-endpoints";
import { ALL_RESOURCE_NAMES } from "./repositories/resources";
import {
  ALL_CAPABILITY_KEYS,
  ALL_MODULE_KEYS,
  resolveMemberPermissions,
} from "./services/auth-service";
import { ops } from "./ops/index";
import { createTestApp } from "./test-utils";

const API_DIR = fileURLToPath(new URL("../routes/api", import.meta.url));

/** Routes that never read a staff session, and why. */
const PUBLIC_ROUTES: Record<string, string> = {
  "admin/export": "ADMIN_SEED_TOKEN or BACKUP_TOKEN bearer only",
  "admin/export-file": "ADMIN_SEED_TOKEN or BACKUP_TOKEN bearer only",
  "admin/restore": "ADMIN_SEED_TOKEN bearer only",
  "admin/seed-r2/$": "ADMIN_SEED_TOKEN bearer only",
  "admin/seed-sql": "ADMIN_SEED_TOKEN bearer only",
  "admin/set-password": "ADMIN_SEED_TOKEN bearer only",
  "admin/status": "ADMIN_SEED_TOKEN bearer only",
  "auth/forgot-password": "signed-out password reset request (rate limited)",
  "auth/login": "sign-in",
  "auth/logout": "ends whatever session the cookie names; signed out is a no-op",
  "auth/session": "reads the session itself; signed out answers with no user",
  "auth/magic-link": "signed-out sign-in link",
  "auth/reset-password": "reset token is the credential",
  "auth/verify-token": "sign-in link token is the credential",
  "auth/verify-email": "the emailed confirmation link's token is the credential",
  "auth/oidc/status": "public OIDC sign-in button state (enabled and provider name only)",
  "auth/oidc/start": "initiates OIDC sign-in (or account linking when signed in)",
  "auth/oidc/callback": "completes OIDC authorization code + PKCE callback",
  "demo/start": "public demo: Turnstile and the demo limits (404 on other installs)",
  "demo/end": "public demo: ends the demo the session cookie names",
  "demo/status": "public demo: what the landing page shows",
  health: "liveness probe",
  "portal/agreements": "client portal session (its own auth)",
  "portal/agreements/$sourceId": "client portal session (its own auth)",
  "portal/agreements/$sourceId/decline": "client portal session (its own auth)",
  "portal/agreements/$sourceId/images/$fileSourceId": "client portal session (its own auth)",
  "portal/agreements/$sourceId/pdf": "client portal session (its own auth)",
  "portal/agreements/$sourceId/sign": "client portal session (its own auth)",
  "portal/agreements/$sourceId/viewed": "client portal session (its own auth)",
  "portal/card-setup": "client portal session (its own auth)",
  "portal/checkout": "client portal session (its own auth)",
  "portal/comments": "client portal session (its own auth)",
  "portal/documents": "client portal session (its own auth)",
  "portal/download": "client portal session (its own auth)",
  "portal/logout": "client portal session (its own auth)",
  "portal/projects/$projectSourceId/comments": "client portal session (its own auth)",
  "portal/projects/$projectSourceId/files": "client portal session (its own auth)",
  "portal/projects/$projectSourceId/files/$fileSourceId": "client portal session (its own auth)",
  "portal/request-link": "signed-out portal sign-in link request (rate limited)",
  "portal/saved-card": "client portal session (its own auth)",
  "portal/pay-saved": "client portal session (its own auth); GET answers null without one",
  "portal/session": "client portal session (its own auth)",
  "portal/team": "client portal session (its own auth)",
  "portal/team/$id": "client portal session (its own auth)",
  "portal/verify": "portal sign-in token is the credential",
  "public/checkout-links/$slug": "unguessable checkout link slug",
  "public/checkout-links/$slug/checkout": "unguessable checkout link slug",
  "public/agreements/$token": "unguessable signer link (agreement_signer token)",
  "public/agreements/$token/decline": "unguessable signer link (agreement_signer token)",
  "public/agreements/$token/images/$fileSourceId":
    "unguessable signer link (agreement_signer token)",
  "public/agreements/$token/pdf": "unguessable signer link (agreement_signer token)",
  "public/agreements/$token/sign": "unguessable signer link (agreement_signer token)",
  "public/agreements/$token/viewed": "unguessable signer link (agreement_signer token)",
  "public/estimates/$token": "unguessable share token",
  "public/estimates/$token/accept": "unguessable share token",
  "public/estimates/$token/attachments/$fileSourceId": "unguessable share token",
  "public/estimates/$token/checkout": "unguessable share token",
  "public/estimates/$token/comments": "unguessable share token",
  "public/estimates/$token/images/$fileSourceId": "unguessable share token",
  "public/estimates/$token/pdf": "unguessable share token",
  "public/estimates/$token/viewed": "unguessable share token",
  "public/invoices/$token": "unguessable share token",
  "public/invoices/$token/attachments/$fileSourceId": "unguessable share token",
  "public/invoices/$token/checkout": "unguessable share token",
  "public/invoices/$token/comments": "unguessable share token",
  "public/invoices/$token/pay": "unguessable share token",
  "public/invoices/$token/paypal-capture": "unguessable share token",
  "public/invoices/$token/paypal": "unguessable share token",
  "public/invoices/$token/pdf": "unguessable share token",
  "public/invoices/$token/viewed": "unguessable share token",
  "public/logo": "the business logo shown on public documents",
  recovery: "recovery mode; SETUP_TOKEN is the credential",
  setup: "first-run setup; SETUP_TOKEN or one-time code",
  "businesses/$businessId/accept":
    "your own invitation: the directory says who you are, the business has your invited member record",
  "businesses/$businessId/decline":
    "your own invitation: the directory says who you are, the business has your invited member record",
  "setup/offsite/list": "first-run setup off-site backup listing; SETUP_TOKEN or one-time code",
  "setup/offsite/restore": "first-run setup off-site restore; SETUP_TOKEN or one-time code",
  "setup/status": "first-run setup state",
  "webhooks/paypal": "signature-verified webhook",
  "webhooks/plaid": "signature-verified webhook",
  "webhooks/stripe": "signature-verified webhook",
  "webhooks/paypal/$businessId": "signature-verified webhook of a business other than #1",
  "webhooks/plaid/$businessId": "signature-verified webhook of a business other than #1",
  "webhooks/stripe/$businessId": "signature-verified webhook of a business other than #1",
};

type RouteInfo = { id: string; path: string; methods: string[]; ops: string[]; source: string };

function listRouteFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return listRouteFiles(full);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [full] : [];
  });
}

const routes: RouteInfo[] = listRouteFiles(API_DIR).map((file) => {
  const source = readFileSync(file, "utf-8");
  const id = relative(API_DIR, file).replace(/\.ts$/, "").split(sep).join("/");
  const path = `/api/${id
    .split("/")
    // A resource name has to be a real one: any other name is refused.
    .map((segment) =>
      segment === "$resource" ? "invoices" : segment.startsWith("$") ? "x1" : segment,
    )
    .join("/")}`;
  const methods = [
    ...new Set([...source.matchAll(/\b(GET|POST|PUT|PATCH|DELETE):/g)].map((m) => m[1]!)),
  ];
  const opNames = [...source.matchAll(/call(?:DbList|DbPage|Db|Op)\(\s*request,\s*"([^"]+)"/g)].map(
    (m) => m[1]!,
  );
  return { id, path, methods, ops: opNames, source };
});

const opAccess = (name: string) => (ops as Record<string, { access: string }>)[name]?.access;
const signedIn = (route: RouteInfo) => route.ops.some((name) => opAccess(name) === "session");

/** A member with nothing turned on, and an admin with everything. */
const nobody: EndpointPermissions = {
  role: "custom",
  level: 0,
  modules: Object.fromEntries(
    ALL_MODULE_KEYS.map((k) => [k, false]),
  ) as EndpointPermissions["modules"],
  capabilities: Object.fromEntries(
    ALL_CAPABILITY_KEYS.map((k) => [k, false]),
  ) as EndpointPermissions["capabilities"],
};
const admin = { ...resolveMemberPermissions("admin"), role: "admin" };

describe("browser preflight", () => {
  const origin = "https://client.example.com";
  const headers = {
    Origin: origin,
    "Access-Control-Request-Method": "POST",
    "Access-Control-Request-Headers": "content-type, x-freshbos-business",
  };

  it.for(["/api/expenses", "/api/auth/two-factor/verify-totp"])(
    "allows business selection only from configured origins on %s",
    async (path, { onTestFinished }) => {
      const app = createTestApp({ allowedOrigins: [origin] });
      onTestFinished(() => app.close());
      const res = await app.request("OPTIONS", path, undefined, headers);
      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
      expect(res.headers.get("Access-Control-Allow-Headers")).toMatch(/x-freshbos-business/i);
      expect(res.headers.get("Vary")).toContain("Origin");

      const other = await app.request("OPTIONS", path, undefined, {
        ...headers,
        Origin: "https://other.example.com",
      });
      expect(other.headers.has("Access-Control-Allow-Origin")).toBe(false);
    },
  );

  it("allows OAuth POSTs without cookies or business selection", async ({ onTestFinished }) => {
    const app = createTestApp({ allowedOrigins: [origin] });
    onTestFinished(() => app.close());
    const res = await app.request("OPTIONS", "/api/auth/oauth2/token", undefined, headers);
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Methods")).toBe("POST");
    expect(res.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type, Authorization");
    expect(res.headers.has("Access-Control-Allow-Credentials")).toBe(false);
  });

  it("returns a JSON error for invalid configuration", async ({ onTestFinished }) => {
    const app = createTestApp({ appUrl: "invalid" });
    onTestFinished(() => app.close());
    const res = await app.request("OPTIONS", "/api/expenses", undefined, headers);
    expect(res.status).toBe(500);
    expect(res.json.error).toMatch(/server configuration error/i);
  });
});

describe("API route access coverage", () => {
  it("finds the route files", () => {
    expect(routes.length).toBeGreaterThan(150);
  });

  it("wraps every route in apiHandlers (CSRF, headers, error safety net)", () => {
    const unwrapped = routes.filter((r) => !r.source.includes("apiHandlers(")).map((r) => r.id);
    expect(unwrapped).toEqual([]);
  });

  it("calls only ops that exist", () => {
    const missing = routes.flatMap((r) => r.ops.filter((name) => !opAccess(name)));
    expect(missing).toEqual([]);
  });

  it("names every signed-in route in api-permissions.ts (no deny-by-default fallthrough)", () => {
    const uncovered: string[] = [];
    for (const route of routes) {
      if (route.id === "$" || route.id === "auth/$") continue; // catch-alls: 404 for anyone
      if (!signedIn(route)) continue;
      for (const method of route.methods) {
        for (const perms of [nobody, admin]) {
          if (checkApiEndpointPermission(method, route.path, perms).fallback)
            uncovered.push(`${method} ${route.path} (${perms.role})`);
        }
      }
    }
    expect([...new Set(uncovered)]).toEqual([]);
  });

  it("names every generic resource in api-permissions.ts, and refuses any other name", () => {
    const names = new Set([
      ...ALL_RESOURCE_NAMES,
      "auditLogs",
      // An import keeps FreshBooks records under these names, with or without a table of their own.
      ...allFreshBooksEndpoints.map((e) => e.id),
    ]);
    for (const name of names) {
      for (const path of [`/api/resources/${name}`, `/api/resources/${name}/x1`]) {
        const check = checkApiEndpointPermission("GET", path, admin);
        expect(check.fallback, path).toBeUndefined();
        expect(check.allowed, path).toBe(!BLOCKED_GENERIC_RESOURCES.has(name));
      }
    }
    for (const name of ["notAThing", "%2569nvoices", "clients%2Fx"])
      expect(checkApiEndpointPermission("GET", `/api/resources/${name}`, admin)).toMatchObject({
        allowed: false,
        fallback: true,
      });
  });

  it("lists every route without a staff session in PUBLIC_ROUTES, with a reason", () => {
    const unlisted = routes
      .filter((r) => r.id !== "$" && r.id !== "auth/$" && !signedIn(r) && !PUBLIC_ROUTES[r.id])
      .map((r) => r.id);
    expect(unlisted).toEqual([]);
    const stale = Object.keys(PUBLIC_ROUTES).filter(
      (id) => !routes.some((r) => r.id === id && !signedIn(r)),
    );
    expect(stale).toEqual([]);
  });
});

describe("permission paths match the router's matching", () => {
  const employee = { ...resolveMemberPermissions("employee"), role: "employee" };
  const manager = { ...resolveMemberPermissions("manager"), role: "manager" };

  it("normalizes case, repeated slashes and a trailing slash", () => {
    expect(normalizeApiPath("/API//Clients/x/MERGE/")).toBe("/api/clients/x/merge");
    expect(normalizeApiPath("/api/resources/timeEntries?limit=5")).toBe(
      "/api/resources/timeentries",
    );
    expect(normalizeApiPath("/")).toBe("/");
  });

  it.each([
    ["POST", "/api/clients/x/MERGE"],
    ["POST", "/api/clients/x/merge/"],
    ["POST", "/api/clients/x/Dismiss-Duplicates/"],
    ["POST", "/api/clients/x/Portal-Invite"],
    ["POST", "/api/clients/x/CARD-REQUEST"],
    ["DELETE", "/api/clients/x/PORTAL-TEAM/y"],
    ["POST", "/api/invoices/x/CHARGE"],
    ["POST", "/api/invoices/x/AutoPay"],
    ["PUT", "/api/expenses/mileage/RATES"],
    ["POST", "/api/payments/x/REFUND/"],
  ])("refuses %s %s to a manager, as the lowercase path is", (method, path) => {
    expect(checkApiEndpointPermission(method, path, manager).allowed).toBe(false);
    expect(checkApiEndpointPermission(method, path.toLowerCase(), manager).allowed).toBe(false);
  });

  it("refuses an employee creating a project through a trailing slash", () => {
    expect(checkApiEndpointPermission("POST", "/api/resources/projects/", employee).allowed).toBe(
      false,
    );
    expect(checkApiEndpointPermission("POST", "/api/clients/x/merge/", employee).allowed).toBe(
      false,
    );
  });

  it("keeps owner-only areas owner-only whatever the case", () => {
    for (const path of ["/API/backups", "/api/BACKUPS/download", "/api/System/Error-Tracking-Test"])
      expect(checkApiEndpointPermission("GET", path, admin).allowed).toBe(false);
  });

  it("blocks identity tables whatever the case", () => {
    const owner = { ...resolveMemberPermissions("owner"), role: "owner" };
    expect(checkApiEndpointPermission("GET", "/api/resources/USERS", owner).allowed).toBe(false);
    expect(
      checkApiEndpointPermission("GET", "/api/resources/BusinessSettings/1", owner).allowed,
    ).toBe(false);
  });

  it("still allows camelCase resource paths in any case to the module's members", () => {
    for (const path of ["/api/resources/timeEntries", "/api/resources/TIMEENTRIES"])
      expect(checkApiEndpointPermission("GET", path, employee).allowed).toBe(true);
  });
});
