/**
 * Sign-in on an install with several businesses: a business learns nothing of a person it only
 * invited (their own profile, whether their address has a login), the password alone never accepts
 * an invitation when two-factor is on, and every way of naming a login shares one count of failed
 * tries. Fictional data only.
 */
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resetRateLimit } from "./services/auth-store";
import { configureEmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  configureEmailBinding(null);
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `203.0.113.${(ipCounter++ % 250) + 1}` });
const ORIGIN = { Origin: "https://books.example.com" };

async function setUp(app: App, owner: typeof TEST_OWNER, name: string) {
  const res = await app.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name }, owner },
    ip(),
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

const SAM = { ...TEST_OWNER, firstName: "Sam", email: "sam@globex.example.com" };

/** Jane owns Acme; Sam owns Globex, a second business on the same install. */
async function install() {
  const acme = createTestApp();
  apps.push(acme);
  await setUp(acme, TEST_OWNER, "Acme Inc.");
  acme.verifySignInEmail(TEST_OWNER.email);
  const globex = createSecondBusiness(acme);
  apps.push(globex);
  await setUp(globex, SAM, "Globex Ltd.");
  return { acme, globex, globexId: globex.businessId! };
}

/** Sign-in to `app` as someone else, keeping the app's own cookie (its owner's) afterwards. */
async function signInAs(app: App, identifier: string, password: string) {
  const own = app.getCookie();
  app.setCookie("");
  const res = await app.request(
    "POST",
    "/api/auth/login",
    { identifier, password },
    { ...ip(), ...ORIGIN },
  );
  const cookie = app.getCookie();
  app.setCookie(own);
  return { ...res, cookie };
}

const memberIn = async (app: App, email: string) =>
  (await app.request("GET", "/api/team-members")).json.data.find(
    (m: { email: string }) => m.email === email,
  );

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 seconds). */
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
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, "0");
}

async function enableTwoFactor(app: App) {
  const enabled = await app.request(
    "POST",
    "/api/auth/two-factor/enable",
    { password: TEST_OWNER.password },
    ip(),
  );
  expect(enabled.status, JSON.stringify(enabled.json)).toBe(200);
  const secret = new URL(enabled.json.totpURI).searchParams.get("secret")!;
  const confirmed = await app.request(
    "POST",
    "/api/auth/two-factor/verify-totp",
    { code: totp(secret) },
    ip(),
  );
  expect(confirmed.status, JSON.stringify(confirmed.json)).toBe(200);
  return secret;
}

const eventsOf = (app: App, type: string) =>
  (
    app.sqlite.prepare("SELECT COUNT(*) AS n FROM app_events WHERE type = ?").get(type) as {
      n: number;
    }
  ).n;

describe("what a business learns of someone it only invited", { timeout: 60_000 }, () => {
  it("doesn't copy their own profile on a failed sign-in", async () => {
    const { acme, globex } = await install();
    const saved = await acme.request("PUT", "/api/auth/profile", {
      firstName: "Janet",
      phone: "555-0100",
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    await globex.request("POST", "/api/team-members", {
      firstName: "J",
      lastName: "Invited",
      email: TEST_OWNER.email,
      role: "employee",
    });
    const wrong = await signInAs(globex, TEST_OWNER.email, "not-the-password-1");
    expect(wrong.status).toBe(401);
    const member = await memberIn(globex, TEST_OWNER.email);
    expect(member.firstName).toBe("J");
    expect(member.phone ?? "").not.toBe("555-0100");
  });

  it("doesn't copy their profile into an invitation marked Active by the business", async () => {
    const { acme, globex } = await install();
    await globex.request("POST", "/api/team-members", {
      firstName: "J",
      lastName: "Invited",
      email: TEST_OWNER.email,
      role: "employee",
    });
    const invited = await memberIn(globex, TEST_OWNER.email);
    const marked = await globex.request("PUT", `/api/team-members/${invited.sourceId}`, {
      status: "Active",
    });
    expect(marked.status, JSON.stringify(marked.json)).toBe(200);
    // Jane saves My Account in Acme: her businesses take the profile, but not Globex.
    const saved = await acme.request("PUT", "/api/auth/profile", {
      firstName: "Janet",
      phone: "555-0101",
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const member = await memberIn(globex, TEST_OWNER.email);
    expect(member.firstName).toBe("J");
    expect(member.phone ?? "").not.toBe("555-0101");
  });

  it("answers a pending invite's edits and reset the same whether or not the address has a login", async () => {
    const { globex } = await install();
    for (const email of [TEST_OWNER.email, "lee@example.com"])
      expect(
        (
          await globex.request("POST", "/api/team-members", {
            firstName: "Pat",
            email,
            role: "employee",
          })
        ).status,
      ).toBe(201);
    const withLogin = await memberIn(globex, TEST_OWNER.email);
    const without = await memberIn(globex, "lee@example.com");
    const rename = (m: { sourceId: string }) =>
      globex.request("PUT", `/api/team-members/${m.sourceId}`, { firstName: "Patricia" });
    const renamed = [await rename(withLogin), await rename(without)];
    expect(renamed.map((r) => r.status)).toEqual([200, 200]);
    const reset = (m: { sourceId: string }) =>
      globex.request("POST", `/api/team-members/${m.sourceId}/reset-password`, {});
    const resets = [await reset(withLogin), await reset(without)];
    expect(resets[0].status).toBe(resets[1].status);
    expect(resets[0].json.error).toBe(resets[1].json.error);
  });

  it("answers My Account's email change the same for an address that has a login", async () => {
    const { acme } = await install();
    configureEmailBinding({ send: vi.fn(async () => ({ messageId: "<m1@example.com>" })) });
    writeSettingsSection(acme.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "books@acme.example.com",
      transportChangedByRole: "owner",
    });
    const change = (email: string) =>
      acme.request("PUT", "/api/auth/profile", {
        email,
        currentPassword: TEST_OWNER.password,
      });
    const free = await change("new.address@example.com");
    const taken = await change(SAM.email);
    expect(free.status, JSON.stringify(free.json)).toBe(200);
    expect(taken.status, JSON.stringify(taken.json)).toBe(200);
    expect(taken.json.pendingEmail).toBe(SAM.email);
  });
});

describe("two-factor and invitations", { timeout: 60_000 }, () => {
  it("doesn't accept an invitation with the password alone", async () => {
    const { acme, globex, globexId } = await install();
    const secret = await enableTwoFactor(acme);
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "manager",
    });
    const jane = acme.world.directory.service.findUserByEmail(TEST_OWNER.email)!.userId;
    const membership = () =>
      (
        acme.world.directory.sqlite
          .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
          .get(jane, globexId) as { status: string } | undefined
      )?.status;
    const own = globex.getCookie();
    globex.setCookie("");
    const first = await globex.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
      { ...ip(), ...ORIGIN },
    );
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.twoFactorRequired).toBe(true);
    expect(membership()).toBe("invited");
    const pendingCookie = globex.getCookie();
    globex.setCookie(own);
    expect((await memberIn(globex, TEST_OWNER.email)).status).toBe("Invited");
    // The code: now she joins.
    globex.setCookie(pendingCookie);
    const verified = await globex.request(
      "POST",
      "/api/auth/two-factor/verify-totp",
      { code: totp(secret) },
      ip(),
    );
    expect(verified.status, JSON.stringify(verified.json)).toBe(200);
    expect(membership()).toBe("active");
    globex.setCookie(own);
    expect((await memberIn(globex, TEST_OWNER.email)).status).toBe("Active");
  });
});

describe("one count of failed sign-ins per login", { timeout: 60_000 }, () => {
  it("counts tries by a username a business chose against the person's login", async () => {
    const { acme, globex } = await install();
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      username: "j1",
      role: "employee",
    });
    for (let i = 0; i < 10; i++)
      expect((await signInAs(globex, "j1", `wrong-password-${i}`)).status).toBe(401);
    // Her email, in Acme: the same login, so the same count.
    const locked = await signInAs(acme, TEST_OWNER.email, TEST_OWNER.password);
    expect(locked.status).toBe(429);
  });

  it("counts tries sent together before checking any of them, and logs a lockout once", async () => {
    const t = createTestApp();
    apps.push(t);
    await setUp(t, TEST_OWNER, "Acme Inc.");
    t.setCookie("");
    const tries = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        t.request(
          "POST",
          "/api/auth/login",
          { identifier: TEST_OWNER.email, password: `wrong-password-${i}` },
          { ...ip(), ...ORIGIN },
        ),
      ),
    );
    const statuses = tries.map((r) => r.status);
    expect(statuses.filter((s) => s === 401).length).toBeLessThanOrEqual(10);
    for (let i = 0; i < 3; i++)
      expect(
        (
          await t.request(
            "POST",
            "/api/auth/login",
            { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
            { ...ip(), ...ORIGIN },
          )
        ).status,
      ).toBe(429);
    expect(eventsOf(t, "auth.login.locked")).toBe(1);
  });

  it("keeps the fresh password check's count when the business's object restarts", async () => {
    const t = createTestApp();
    apps.push(t);
    await setUp(t, TEST_OWNER, "Acme Inc.");
    const owner = (
      t.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(TEST_OWNER.email) as {
        source_id: string;
      }
    ).source_id;
    const save = (password: string) =>
      t.request(
        "PUT",
        "/api/settings/oidc",
        { enabled: false, clientId: "", issuerUrl: "", password },
        ip(),
      );
    for (let i = 0; i < 10; i++) expect((await save(`wrong-password-${i}`)).status).toBe(403);
    // An evicted object loses what it kept in memory.
    resetRateLimit(t.sqlite, `backup-auth:${owner}`);
    expect((await save(TEST_OWNER.password)).status).toBe(429);
  });

  it("counts wrong passwords on the two-factor settings like wrong codes", async () => {
    const t = createTestApp();
    apps.push(t);
    await setUp(t, TEST_OWNER, "Acme Inc.");
    const secret = await enableTwoFactor(t);
    for (let i = 0; i < 10; i++) {
      const res = await t.request(
        "POST",
        "/api/auth/two-factor/generate-backup-codes",
        { password: `wrong-password-${i}`, code: "123456" },
        ip(),
      );
      expect(res.status).toBe(400);
    }
    expect(eventsOf(t, "auth.password_check_failed")).toBe(10);
    const right = await t.request(
      "POST",
      "/api/auth/two-factor/generate-backup-codes",
      { password: TEST_OWNER.password, code: totp(secret) },
      ip(),
    );
    expect(right.status).toBe(429);
  });
});

describe("the audit log", { timeout: 60_000 }, () => {
  it("records a two-factor change in the person's business when the request names another", async () => {
    const { acme, globexId } = await install();
    const secret = await enableTwoFactor(acme);
    const before = eventsOf(acme, "auth.two_factor.backup_codes");
    const res = await acme.request(
      "POST",
      "/api/auth/two-factor/generate-backup-codes",
      { password: TEST_OWNER.password, code: totp(secret) },
      { ...ip(), "x-freshbos-business": globexId },
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(eventsOf(acme, "auth.two_factor.backup_codes")).toBe(before + 1);
  });
});
