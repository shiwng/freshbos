/**
 * Moving sign-in data to the directory (#290 stage 2): an install made by the previous version
 * (identity in the business database) starts this version with a new, empty directory.
 *
 * - Nothing is lost: every identity row arrives with its ids and values, and the business's
 *   members become members.
 * - Nobody notices: the old session cookie, the personal access token and the connected app's MCP
 *   token keep working, passwords and two-factor too, and an unused reset link still works.
 * - A second start changes nothing.
 * - A session the previous version made during the deploy is picked up for 30 days.
 * - Rollback: the business's own identity tables are left exactly as they were, so the previous
 *   version, started again on them, signs the same people in.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createSession, getApiToken, getSession, verifyPassword } from "../services/auth-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { IDENTITY_TABLES } from "./schema";
import { createTestDirectory } from "./test-directory";
import type { TestDirectory } from "./test-directory";

type App = ReturnType<typeof createTestApp>;
const ORIGIN = "https://books.example.com";
const RESOURCE = `${ORIGIN}/api/mcp`;
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const EMPLOYEE = { email: "sam@example.com", password: "Employee-password-42" };

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `203.0.113.${(ipCounter++ % 250) + 1}` });

function totp(base32: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of base32.replaceAll("=", "").toUpperCase())
    bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => Number.parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1]! & 0xf;
  return String((hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

async function raw(app: App, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", ip()["cf-connecting-ip"]);
  const res = await app.app.request(`${ORIGIN}${path}`, { ...init, headers });
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: res.status, json };
}

/** Connects an MCP client (Claude) for the signed-in member and returns its access token. */
async function connectApp(app: App): Promise<string> {
  const registered = await raw(app, "/api/auth/oauth2/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Claude",
      redirect_uris: [CALLBACK],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(registered.status).toBe(201);
  const clientId = registered.json.client_id as string;
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s",
    scope: "mcp:read mcp:write offline_access",
    resource: RESOURCE,
  });
  const az = await app.request("GET", `/api/auth/oauth2/authorize?${query}`);
  const location = new URL(az.headers.get("location")!, ORIGIN);
  const approved = await app.request("POST", "/api/auth/oauth2/consent", {
    accept: true,
    oauth_query: location.search.slice(1),
  });
  expect(approved.status).toBe(200);
  const code = new URL(approved.json.url).searchParams.get("code")!;
  const tokens = await raw(app, "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
      client_id: clientId,
      resource: RESOURCE,
    }).toString(),
  });
  expect(tokens.status).toBe(200);
  return tokens.json.access_token as string;
}

const mcpToolsList = (app: App, token: string) =>
  raw(app, "/api/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

type Rows = Record<string, Array<Record<string, unknown>>>;

/** Every identity row of a database, by table, in rowid order. */
function dump(sqlite: App["sqlite"], opts: { dropBusinessId?: boolean } = {}): Rows {
  const out: Rows = {};
  for (const table of IDENTITY_TABLES)
    out[table] = (
      sqlite.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all() as Array<
        Record<string, unknown>
      >
    ).map((row) => {
      if (!opts.dropBusinessId) return row;
      const { business_id: _b, ...rest } = row;
      return rest;
    });
  return out;
}

/** Everything in a database's tables (to show a start changes nothing). */
function everything(sqlite: App["sqlite"]): Rows {
  const tables = (
    sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((t) => t.name);
  return Object.fromEntries(
    tables.map((t) => [
      t,
      sqlite.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all() as Array<Record<string, unknown>>,
    ]),
  );
}

/**
 * An install of the previous version, in use: an owner with two-factor, a personal access token
 * and a connected MCP app, an employee who accepted their invite, a pending reset link, sessions.
 * Made with this version's flows, then written into the business database the way the previous
 * version kept it (its own identity tables and Better Auth's secret in app_meta).
 */
async function previousVersionInstall() {
  const built = createTestApp();
  const res = await built.request(
    "POST",
    "/api/setup",
    { business: TEST_BUSINESS, owner: TEST_OWNER },
    ip(),
  );
  expect(res.status).toBe(200);
  const invited = await built.request("POST", "/api/team-members", {
    firstName: "Sam",
    lastName: "Lee",
    email: EMPLOYEE.email,
    role: "employee",
  });
  expect(invited.status).toBe(201);
  const pat = (await built.request("POST", "/api/auth/tokens", { name: "Script" })).json
    .token as string;
  const mcpToken = await connectApp(built);
  const enabled = await built.request(
    "POST",
    "/api/auth/two-factor/enable",
    { password: TEST_OWNER.password },
    ip(),
  );
  const secret = new URL(enabled.json.totpURI).searchParams.get("secret")!;
  expect(
    (await built.request("POST", "/api/auth/two-factor/verify-totp", { code: totp(secret) }, ip()))
      .status,
  ).toBe(200);
  // Turning two-factor on starts a new session.
  const ownerCookie = built.getCookie();
  const inviteToken = new URL(invited.json.inviteUrl).searchParams.get("reset")!;
  built.setCookie("");
  expect(
    (
      await built.request("POST", "/api/auth/reset-password", {
        token: inviteToken,
        password: EMPLOYEE.password,
      })
    ).status,
  ).toBe(200);
  const employeeCookie = built.getCookie();
  const employeeId = (
    built.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(EMPLOYEE.email) as {
      source_id: string;
    }
  ).source_id;
  const resetToken = (await built.services.identity.createUserToken(employeeId, "reset")).token;

  // The previous version's storage: identity in the business's own tables.
  const { sqlite } = built;
  const source = dump(built.directory.sqlite, { dropBusinessId: true });
  sqlite.transaction(() => {
    for (const table of [...IDENTITY_TABLES].reverse())
      sqlite.prepare(`DELETE FROM "${table}"`).run();
    for (const table of IDENTITY_TABLES)
      for (const row of source[table]!) {
        const cols = Object.keys(row);
        sqlite
          .prepare(
            `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          )
          .run(...cols.map((c) => row[c] as never));
      }
    sqlite
      .prepare("INSERT OR REPLACE INTO app_meta (key, value) VALUES ('better_auth_secret', ?)")
      .run(built.directory.service.meta("better_auth_secret"));
  })();
  built.directory.sqlite.close();
  closers.push(() => sqlite.close());
  return {
    database: { db: built.db, sqlite },
    ownerCookie,
    employeeCookie,
    employeeId,
    pat,
    mcpToken,
    secret,
    resetToken,
    legacy: dump(sqlite),
  };
}

/** This version's start on the database, with `directory` (a new one: the first start). */
function upgrade(database: { db: App["db"]; sqlite: App["sqlite"] }, directory?: TestDirectory) {
  const dir = directory ?? createTestDirectory();
  if (!directory) closers.push(() => dir.sqlite.close());
  return { app: createTestApp({}, { database, directory: dir }), directory: dir };
}

describe("copying sign-in data to the directory", { timeout: 30_000 }, () => {
  it("keeps every row and id, and nobody notices", async () => {
    const before = await previousVersionInstall();
    const { app, directory } = upgrade(before.database);
    const registration = await app.services.identity.registration();
    expect(registration.imported).toMatchObject({ skipped: 0 });
    expect(registration.imported!.added).toBeGreaterThan(10);

    // Every row, every value, every id.
    expect(dump(directory.sqlite, { dropBusinessId: true })).toEqual(before.legacy);
    expect(before.legacy.auth_user).toHaveLength(2);
    expect(before.legacy.auth_two_factor).toHaveLength(1);
    expect(before.legacy.auth_jwks!.length).toBeGreaterThan(0);
    expect(before.legacy.oauth_consent).toHaveLength(1);
    // Better Auth's secret came along, and both members are members.
    expect(directory.service.meta("better_auth_secret")).toBe(
      (
        before.database.sqlite
          .prepare("SELECT value FROM app_meta WHERE key = 'better_auth_secret'")
          .get() as { value: string }
      ).value,
    );
    expect(
      directory.sqlite.prepare("SELECT COUNT(*) AS n FROM business_memberships").get(),
    ).toEqual({ n: 2 });

    // Signed-in browsers stay signed in.
    app.setCookie(before.ownerCookie);
    expect((await app.request("GET", "/api/auth/session")).json.authenticated).toBe(true);
    app.setCookie(before.employeeCookie);
    expect((await app.request("GET", "/api/auth/session")).json.user.email).toBe(EMPLOYEE.email);
    // The personal access token and the connected app's MCP token work.
    app.setCookie("");
    expect(
      (
        await app.request("GET", "/api/resources/clients", undefined, {
          Authorization: `Bearer ${before.pat}`,
        })
      ).status,
    ).toBe(200);
    expect((await mcpToolsList(app, before.mcpToken)).status).toBe(200);
    // Passwords and two-factor.
    const login = (identifier: string, password: string) =>
      app.request("POST", "/api/auth/login", { identifier, password }, { ...ip(), Origin: ORIGIN });
    expect((await login(TEST_OWNER.email, TEST_OWNER.password)).json).toMatchObject({
      twoFactorRequired: true,
    });
    expect(
      (
        await app.request(
          "POST",
          "/api/auth/two-factor/verify-totp",
          { code: totp(before.secret) },
          { ...ip(), Origin: ORIGIN },
        )
      ).status,
    ).toBe(200);
    app.setCookie("");
    expect((await login(EMPLOYEE.email, EMPLOYEE.password)).status).toBe(200);
    expect((await login(EMPLOYEE.email, "not-the-password")).status).toBe(401);
    // An unused reset link still works.
    expect(
      (await app.request("GET", `/api/auth/reset-password?token=${before.resetToken}`)).json.valid,
    ).toBe(true);
    app.close();
  });

  it("changes nothing on a second start", async () => {
    const before = await previousVersionInstall();
    const first = upgrade(before.database);
    await first.app.services.identity.registration();
    const businessDb = everything(before.database.sqlite);
    const directoryDb = everything(first.directory.sqlite);
    const second = upgrade(before.database, first.directory);
    const again = await second.app.services.identity.registration();
    expect(again.imported).toBeNull();
    expect(everything(first.directory.sqlite)).toEqual(directoryDb);
    expect(everything(before.database.sqlite)).toEqual(businessDb);
  });

  it("picks up a session the previous version made during the deploy, for 30 days", async () => {
    const before = await previousVersionInstall();
    const { app, directory } = upgrade(before.database);
    await app.services.identity.registration();
    // The previous version, still serving a request, signs the employee in.
    const { sqlite } = before.database;
    const late = createSession(sqlite, before.employeeId, "old version").token;
    const cookieFor = (token: string) => {
      const secret = directory.service.meta("better_auth_secret")!;
      const signed = `${token}.${createHmac("sha256", secret).update(token).digest("base64")}`;
      return `freshbos_session=${encodeURIComponent(signed)}`;
    };
    app.setCookie(cookieFor(late));
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(200);
    expect(
      directory.sqlite.prepare("SELECT 1 AS x FROM auth_session WHERE token = ?").get(late),
    ).toBeTruthy();

    // After 30 days the old tables are no longer read.
    directory.sqlite
      .prepare("UPDATE businesses SET identity_imported_at = ?")
      .run(new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString());
    const later = upgrade(before.database, directory).app;
    const tooLate = createSession(sqlite, before.employeeId, "old version").token;
    later.setCookie(cookieFor(tooLate));
    expect((await later.request("GET", "/api/resources/clients")).status).toBe(401);
  });

  it("doesn't bring back a session from before the copy once it was ended", async () => {
    const before = await previousVersionInstall();
    const { app } = upgrade(before.database);
    await app.services.identity.registration();
    app.setCookie(before.employeeCookie);
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(200);
    // Signing out ends the session in the directory; the old table still has its row.
    expect((await app.request("POST", "/api/auth/logout", {}, { Origin: ORIGIN })).status).toBe(
      200,
    );
    app.setCookie(before.employeeCookie);
    expect((await app.request("GET", "/api/resources/clients")).status).toBe(401);
    app.close();
  });

  it("leaves the old tables as they were, so rolling back signs the same people in", async () => {
    const before = await previousVersionInstall();
    const { app } = upgrade(before.database);
    // This version in use: sign-ins, a password change, a new token.
    const login = await app.request(
      "POST",
      "/api/auth/login",
      { identifier: EMPLOYEE.email, password: EMPLOYEE.password },
      { ...ip(), Origin: ORIGIN },
    );
    expect(login.status).toBe(200);
    expect(
      (
        await app.request("POST", "/api/auth/change-password", {
          currentPassword: EMPLOYEE.password,
          newPassword: "A-new-password-for-sam-9",
        })
      ).status,
    ).toBe(200);
    expect((await app.request("POST", "/api/auth/tokens", { name: "New" })).status).toBe(201);

    // The business's own identity tables are untouched.
    const { sqlite } = before.database;
    expect(dump(sqlite)).toEqual(before.legacy);
    // The previous version reads them: the same sessions, tokens and passwords work there.
    const sessionToken = (cookie: string) =>
      decodeURIComponent(/freshbos_session=([^;]+)/.exec(cookie)![1]!).split(".")[0]!;
    expect(getSession(sqlite, sessionToken(before.ownerCookie))?.userSourceId).toBeTruthy();
    expect(getApiToken(sqlite, before.pat)).toBeTruthy();
    expect(verifyPassword(sqlite, before.employeeId, EMPLOYEE.password)).toBe(true);
  });

  it("binds personal access tokens to their business", async () => {
    const before = await previousVersionInstall();
    const { app, directory } = upgrade(before.database);
    const { businessId } = await app.services.identity.registration();
    const meta = {
      url: `${ORIGIN}/api/resources/clients`,
      forwardedProto: null,
      cookie: null,
      authorization: `Bearer ${before.pat}`,
    };
    expect((await directory.client.authenticate(businessId, meta)).principal).toBeTruthy();
    const other = directory.service.registerBusiness("another", "Globex Ltd.").businessId;
    expect((await directory.client.authenticate(other, meta)).principal).toBeNull();
    // Nor does a session open a business its member doesn't belong to.
    expect(
      (
        await directory.client.authenticate(other, {
          ...meta,
          authorization: null,
          cookie: before.ownerCookie,
        })
      ).principal,
    ).toBeNull();
  });
});
