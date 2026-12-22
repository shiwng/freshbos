import { afterEach, describe, expect, it } from "vite-plus/test";
import { businessSettings, users } from "../db/schema";
import { configureSecretKey } from "./security/secret-box";
import { pruneAppEvents } from "./services/auth-store";
import { resolveSmtpConfig } from "./services/email-service";
import { readSettings, sealStoredSecrets } from "./settings-store";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setupOwner(overrides: Parameters<typeof createTestApp>[0] = {}) {
  t = createTestApp(overrides);
  const res = await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  expect(res.status).toBe(200);
  return t;
}

describe("first-run setup and sessions", () => {
  it("reports needsSetup on an empty database and refuses API access without a session", async () => {
    t = createTestApp();
    const status = await t.request("GET", "/api/setup/status");
    expect(status.json).toMatchObject({ needsSetup: true, appName: "Freshbos" });
    const session = await t.request("GET", "/api/auth/session");
    expect(session.json).toMatchObject({ authenticated: false, user: null, needsSetup: true });
    for (const path of [
      "/api/resources/clients",
      "/api/settings",
      "/api/team-members",
      "/api/emails",
      "/api/files",
      "/api/dashboard",
      "/api/notifications",
    ]) {
      const res = await t.request("GET", path);
      expect(res.status, path).toBe(401);
      expect(res.json.error).toBe("unauthorized");
    }
    expect((await t.request("POST", "/api/auth/register", { email: "x@example.com" })).status).toBe(
      401,
    );
    expect((await t.request("POST", "/api/auth/switch-user", { userId: "1" })).status).toBe(401);
  });

  it("creates the owner and business, logs in with an HttpOnly secure cookie, and locks setup", async () => {
    await setupOwner();
    const setCookie = t!.getCookie();
    expect(setCookie).toMatch(/^freshbos_session=/);
    const session = await t!.request("GET", "/api/auth/session");
    expect(session.json.authenticated).toBe(true);
    expect(session.json.user.email).toBe(TEST_OWNER.email);
    expect(session.json.business.name).toBe("Acme Inc.");
    expect(JSON.stringify(session.json)).not.toMatch(/password|scrypt|magicToken/i);

    const again = await t!.request("POST", "/api/setup", {
      business: TEST_BUSINESS,
      owner: { ...TEST_OWNER, email: "evil@example.com" },
    });
    expect(again.status).toBe(409);

    const profile = await t!.request("GET", "/api/business-profile");
    expect(profile.json).toMatchObject({
      name: "Acme Inc.",
      currency: "USD",
      timezone: "America/New_York",
    });
  });

  it("requires a correct password, never accepts a missing one, and rate limits", async () => {
    await setupOwner();
    t!.setCookie("");
    expect(
      (await t!.request("POST", "/api/auth/login", { identifier: TEST_OWNER.email })).status,
    ).toBe(400);
    expect(
      (
        await t!.request("POST", "/api/auth/login", {
          identifier: TEST_OWNER.email,
          password: "••••••••••••",
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await t!.request("POST", "/api/auth/login", {
          identifier: "Jane Doe",
          password: TEST_OWNER.password,
        })
      ).status,
    ).toBe(401);
    const ok = await t!.request("POST", "/api/auth/login", {
      identifier: "JANE@example.com",
      password: TEST_OWNER.password,
    });
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect(ok.json.sessionToken).toBeUndefined();

    // Logout revokes the server-side session: the old cookie stops working.
    const cookie = t!.getCookie();
    await t!.request("POST", "/api/auth/logout");
    t!.setCookie(cookie);
    expect((await t!.request("GET", "/api/settings")).status).toBe(401);

    t!.setCookie("");
    let limited = false;
    for (let i = 0; i < 15; i++) {
      const r = await t!.request("POST", "/api/auth/login", {
        identifier: TEST_OWNER.email,
        password: `wrong-password-${i}`,
      });
      if (r.status === 429) limited = true;
    }
    expect(limited).toBe(true);
  });

  it("rejects forged tokens and cross-origin cookie mutations", async () => {
    await setupOwner();
    const forged = Buffer.from(JSON.stringify({ sub: "anything", role: "owner" })).toString(
      "base64url",
    );
    const res = await t!.request("GET", "/api/settings", undefined, {
      Cookie: `freshbos_session=${forged}.sig`,
    });
    expect(res.status).toBe(401);
    const csrf = await t!.request(
      "PUT",
      "/api/settings/business",
      { name: "Hacked" },
      { Origin: "https://evil.example" },
    );
    expect(csrf.status).toBe(403);
    const noOrigin = await t!.request(
      "PUT",
      "/api/settings/business",
      { name: "Hacked" },
      { "Sec-Fetch-Site": "cross-site" },
    );
    expect(noOrigin.status).toBe(403);
    const sameSite = await t!.request(
      "PUT",
      "/api/business-profile",
      { name: "Acme Two" },
      { "Sec-Fetch-Site": "same-origin" },
    );
    expect(sameSite.status).toBe(200);
    // Behind a TLS-terminating proxy the server sees http:// while the browser sends https:// for the same host.
    const proxied = await t!.request(
      "PUT",
      "/api/business-profile",
      { name: "Acme Three" },
      { Origin: "http://books.example.com" },
    );
    expect(proxied.status).toBe(200);
    const otherHost = await t!.request(
      "PUT",
      "/api/business-profile",
      { name: "Hacked" },
      { Origin: "https://books.example.com.evil.example" },
    );
    expect(otherHost.status).toBe(403);
  });

  it("only lets the signed-in user change their own password, with the current password", async () => {
    await setupOwner();
    const bad = await t!.request("POST", "/api/auth/change-password", {
      currentPassword: "nope",
      newPassword: "another-long-pass",
    });
    expect(bad.status).toBe(400);
    const weak = await t!.request("POST", "/api/auth/change-password", {
      currentPassword: TEST_OWNER.password,
      newPassword: "1234",
    });
    expect(weak.status).toBe(400);
    const good = await t!.request("POST", "/api/auth/change-password", {
      currentPassword: TEST_OWNER.password,
      newPassword: "another-long-pass",
    });
    expect(good.status).toBe(200);
  });

  it("forgot-password responds generically and never leaks a link or token", async () => {
    await setupOwner();
    t!.setCookie("");
    // Without email configured, every address gets the same 503.
    const noSmtpKnown = await t!.request("POST", "/api/auth/forgot-password", {
      email: TEST_OWNER.email,
    });
    const noSmtpUnknown = await t!.request("POST", "/api/auth/forgot-password", {
      email: "nobody@example.com",
    });
    expect(noSmtpKnown.status).toBe(503);
    expect(noSmtpKnown.json).toEqual(noSmtpUnknown.json);
    expect(noSmtpKnown.json.error).toMatch(/Email is not configured/);

    t!.db
      .update(businessSettings)
      .set({ smtpHost: "127.0.0.1", smtpPort: 9, smtpFrom: "books@example.com" })
      .run();
    const known = await t!.request("POST", "/api/auth/forgot-password", {
      email: TEST_OWNER.email,
    });
    const unknown = await t!.request("POST", "/api/auth/forgot-password", {
      email: "nobody@example.com",
    });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.json).toEqual(unknown.json);
    expect(JSON.stringify(known.json)).not.toMatch(/token|http/i);
  });
});

describe("settings secrets", () => {
  it("drops the SMTP password when the server or user changes without a new one", async () => {
    await setupOwner();
    const put = (body: Record<string, unknown>) =>
      t!.request("PUT", "/api/settings/emails", { ...body, password: TEST_OWNER.password });
    expect(
      (
        await put({
          smtpHost: "smtp.example.com",
          smtpPort: 587,
          smtpUser: "mailer",
          smtpPass: "s3cret",
        })
      ).status,
    ).toBe(200);
    const passSet = async () =>
      (await t!.request("GET", "/api/settings/emails")).json.smtpPassSet as boolean;
    // Saving the same server keeps it.
    await put({ smtpHost: "smtp.example.com", smtpPort: 587, smtpUser: "mailer", smtpPass: "" });
    expect(await passSet()).toBe(true);
    // A different host, port or user without a password: dropped, never sent to that server.
    await put({ smtpHost: "smtp.elsewhere.example.com", smtpPass: "" });
    expect(await passSet()).toBe(false);
    await put({ smtpHost: "smtp.example.com", smtpPass: "s3cret" });
    await put({ smtpPort: 2525 });
    expect(await passSet()).toBe(false);
    await put({ smtpPass: "s3cret" });
    await put({ smtpUser: "someone-else" });
    expect(await passSet()).toBe(false);
    // With a new password, it's kept.
    await put({ smtpHost: "smtp.elsewhere.example.com", smtpPass: "n3w" });
    expect(await passSet()).toBe(true);
  });

  it("never returns secrets, keeps them on empty writes and clears them on null", async () => {
    await setupOwner();
    await t!.request("PUT", "/api/settings/emails", {
      smtpHost: "smtp.example.com",
      smtpPass: "s3cret",
      password: TEST_OWNER.password,
    });
    let emails = await t!.request("GET", "/api/settings/emails");
    expect(emails.json.smtpPass).toBe("");
    expect(emails.json.smtpPassSet).toBe(true);
    const all = await t!.request("GET", "/api/settings");
    expect(JSON.stringify(all.json)).not.toContain("s3cret");

    await t!.request("PUT", "/api/settings/emails", { smtpPass: "" });
    emails = await t!.request("GET", "/api/settings/emails");
    expect(emails.json.smtpPassSet).toBe(true);

    await t!.request("PUT", "/api/settings/emails", {
      smtpPass: null,
      password: TEST_OWNER.password,
    });
    emails = await t!.request("GET", "/api/settings/emails");
    expect(emails.json.smtpPassSet).toBe(false);

    expect(
      (await t!.request("PUT", "/api/settings/auth", { activeUserSourceId: "x" })).status,
    ).toBe(400);
    const events = t!.sqlite.prepare("SELECT payload_json FROM app_events").all() as Array<{
      payload_json: string;
    }>;
    expect(events.map((e) => e.payload_json).join("\n")).not.toContain("s3cret");
  });

  it("encrypts secrets at rest when SETTINGS_ENCRYPTION_KEY is set", async () => {
    await setupOwner();
    configureSecretKey(null);
    await t!.request("PUT", "/api/settings/emails", {
      smtpHost: "smtp.example.com",
      smtpPass: "plain-before-key",
      password: TEST_OWNER.password,
    });
    const rawBefore = (t!.db.select().from(businessSettings).get()!.rawJson as any).settings.emails
      .smtpPass;
    expect(rawBefore).toBe("plain-before-key");
    try {
      configureSecretKey("test-encryption-key-that-is-long-enough");
      expect(sealStoredSecrets(t!.db)).toBe(1);
      const sealed = (t!.db.select().from(businessSettings).get()!.rawJson as any).settings.emails
        .smtpPass;
      expect(sealed).toMatch(/^enc:v1:/);
      expect(resolveSmtpConfig(t!.db).pass).toBe("plain-before-key");

      await t!.request("PUT", "/api/settings/emails", {
        smtpFrom: "books@example.com",
        apiKey: "re_new",
        password: TEST_OWNER.password,
      });
      const stored = (t!.db.select().from(businessSettings).get()!.rawJson as any).settings.emails;
      expect(stored.smtpPass).toMatch(/^enc:v1:/);
      expect(stored.apiKey).toMatch(/^enc:v1:/);
      expect((readSettings(t!.db) as any).emails.apiKey).toBe("re_new");

      configureSecretKey("a-different-key-that-is-also-long");
      expect((readSettings(t!.db) as any).emails.smtpPass).toBe("");
    } finally {
      configureSecretKey(undefined);
    }
  });
});

describe("team members", () => {
  it("invites members without passwords and enforces role rules", async () => {
    await setupOwner();
    const invite = await t!.request("POST", "/api/team-members", {
      firstName: "Sam",
      email: "sam@example.com",
      role: "employee",
      password: "ignored-password",
    });
    expect(invite.status).toBe(201);
    expect(invite.json.member.status).toBe("Invited");
    expect(invite.json.member.hasPassword).toBe(false);
    expect(invite.json.inviteUrl).toMatch(
      /^https:\/\/books\.example\.com\/login\?reset=[^&]+&invite=1$/,
    );
    expect(invite.json.emailSent).toBe(false);

    // The invited member can't log in with the password the admin tried to set.
    const ownerCookie = t!.getCookie();
    t!.setCookie("");
    expect(
      (
        await t!.request("POST", "/api/auth/login", {
          identifier: "sam@example.com",
          password: "ignored-password",
        })
      ).status,
    ).toBe(401);

    // Accept the invite: set a password and get signed in.
    const token = new URL(invite.json.inviteUrl).searchParams.get("reset");
    const accept = await t!.request("POST", "/api/auth/reset-password", {
      token,
      password: "sams-own-password",
    });
    expect(accept.status).toBe(200);
    expect(accept.json.user.status).toBe("Active");
    // Employees can't see the team list or settings changes.
    expect((await t!.request("GET", "/api/team-members")).status).toBe(403);
    expect((await t!.request("PUT", "/api/settings/business", { name: "x" })).status).toBe(403);
    // Single-use token
    expect(
      (
        await t!.request("POST", "/api/auth/reset-password", {
          token,
          password: "sams-own-password-2",
        })
      ).status,
    ).toBe(400);

    // Suspending revokes access immediately.
    const samCookie = t!.getCookie();
    t!.setCookie(ownerCookie);
    const sam = invite.json.member;
    expect(
      (await t!.request("PUT", `/api/team-members/${sam.userSourceId}`, { status: "Suspended" }))
        .status,
    ).toBe(200);
    t!.setCookie(samCookie);
    expect((await t!.request("GET", "/api/auth/session")).json.authenticated).toBe(false);
  });
});

describe("team invites respect rank", () => {
  it("does not let an admin mint an invite link for a pending owner", async () => {
    await setupOwner();
    const ownerCookie = t!.getCookie();
    const admin = await t!.request("POST", "/api/team-members", {
      firstName: "Ada",
      email: "ada@example.com",
      role: "admin",
    });
    expect(admin.status).toBe(201);
    const coOwner = await t!.request("POST", "/api/team-members", {
      firstName: "Olive",
      email: "olive@example.com",
      role: "owner",
      password: TEST_OWNER.password,
    });
    expect(coOwner.status).toBe(201);

    t!.setCookie("");
    const token = new URL(admin.json.inviteUrl).searchParams.get("reset");
    expect(
      (
        await t!.request("POST", "/api/auth/reset-password", {
          token,
          password: "adas-own-password",
        })
      ).status,
    ).toBe(200);

    const takeover = await t!.request(
      "POST",
      `/api/team-members/${coOwner.json.member.userSourceId}/invite`,
    );
    expect(takeover.status).toBe(403);
    expect(takeover.json.inviteUrl).toBeUndefined();

    t!.setCookie(ownerCookie);
    const resend = await t!.request(
      "POST",
      `/api/team-members/${coOwner.json.member.userSourceId}/invite`,
      { password: TEST_OWNER.password },
    );
    expect(resend.status).toBe(200);
    expect(resend.json.inviteUrl).toMatch(/invite=1$/);
  });
});

describe("no seeded or author data", () => {
  it("does not create any users, businesses or checkout links on startup", async () => {
    t = createTestApp();
    expect(t.db.select().from(users).all()).toHaveLength(0);
    expect(t.db.select().from(businessSettings).all()).toHaveLength(0);
    expect(
      (t.sqlite.prepare("SELECT COUNT(*) AS n FROM checkout_links").get() as { n: number }).n,
    ).toBe(0);
  });
});

describe("no FreshBooks-compatible API", () => {
  it("answers unknown and removed /api paths with a JSON 404", async () => {
    await setupOwner();
    expect(
      (await t!.request("GET", "/api/freshbooks/accounting/account/x/users/clients")).status,
    ).toBe(404);
    expect((await t!.request("GET", "/api/validation")).status).toBe(404);
    expect((await t!.request("POST", "/api/webhooks/freshbooks", {})).status).toBe(404);
  });
});

describe("input validation and housekeeping", () => {
  it("rejects malformed JSON and oversized bodies with JSON errors", async () => {
    await setupOwner();
    const bad = await t!.app.request("https://books.example.com/api/business-profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: t!.getCookie() },
      body: "{not json",
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ ok: false, error: "Request body must be valid JSON" });

    const big = await t!.request("PUT", "/api/business-profile", {
      name: "x".repeat(1024 * 1024 + 10),
    });
    expect(big.status).toBe(413);

    const invalid = await t!.request("PUT", "/api/business-profile", { name: 42 });
    expect(invalid.status).toBe(400);
    expect(invalid.json.error).toMatch(/^name:/);

    const missing = await t!.request("GET", "/api/nope");
    expect(missing.status).toBe(404);
    expect(missing.json).toMatchObject({ ok: false, error: "Not found" });
  });

  it("keeps changes to financial records at least 7 years, outside the row cap (#171)", async () => {
    t = createTestApp();
    t.sqlite.prepare("DELETE FROM app_events").run();
    const insert = t.sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES (?, 'test', ?, ?)",
    );
    const audit = JSON.stringify({
      audit: { action: "update", resource: "expenses", sourceId: "1", changes: [] },
    });
    const now = new Date("2030-06-01T00:00:00.000Z");
    const yearsAgo = (y: number) =>
      new Date(now.getTime() - y * 365.25 * 24 * 60 * 60 * 1000).toISOString();
    insert.run("expenses.update", audit, yearsAgo(6.9)); // kept: under 7 years
    insert.run("expenses.update", audit, yearsAgo(7.1)); // pruned: past 7 years
    insert.run("auth.login", "{}", yearsAgo(2)); // routine: pruned after 365 days
    insert.run("auth.login", "not json", yearsAgo(2)); // a malformed payload is routine too
    insert.run("auth.login", "{}", now.toISOString());
    insert.run("auth.login", "{}", now.toISOString());
    const types = () =>
      (
        t!.sqlite.prepare("SELECT type, received_at FROM app_events ORDER BY id").all() as Array<{
          type: string;
          received_at: string;
        }>
      ).map((r) => `${r.type}@${r.received_at.slice(0, 4)}`);

    expect(pruneAppEvents(t.sqlite, { now })).toBe(3);
    expect(types()).toEqual(["expenses.update@2023", "auth.login@2030", "auth.login@2030"]);
    // The row cap counts and removes routine events only.
    expect(pruneAppEvents(t.sqlite, { now, maxRows: 1 })).toBe(1);
    expect(types()).toEqual(["expenses.update@2023", "auth.login@2030"]);
    // A longer retention keeps them longer; 0 keeps everything.
    insert.run("expenses.update", audit, yearsAgo(9));
    expect(pruneAppEvents(t.sqlite, { now, retentionDays: 10 * 366 })).toBe(0);
    expect(pruneAppEvents(t.sqlite, { now, retentionDays: 0 })).toBe(0);
    expect(pruneAppEvents(t.sqlite, { now, retentionDays: 30 })).toBe(1);
  });

  it("keeps settings, banking and team changes as long as financial records (#976)", async () => {
    t = createTestApp();
    t.sqlite.prepare("DELETE FROM app_events").run();
    const insert = t.sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES (?, 'test', '{}', ?)",
    );
    const now = new Date("2030-06-01T00:00:00.000Z");
    const yearsAgo = (y: number) =>
      new Date(now.getTime() - y * 365.25 * 24 * 60 * 60 * 1000).toISOString();
    const kept = [
      "settings.accounting.update", // a lock date change
      "settings.mileage.update",
      "banking.disconnect",
      "banking.connection_restored",
      "banking.import_statement",
      "team_members.permissions.update",
    ];
    for (const type of kept) insert.run(type, yearsAgo(6.9));
    insert.run("settings.invoices.update", yearsAgo(7.1)); // past 7 years: pruned
    // The daily automatic sync is routine: pruned after 365 days.
    t.sqlite
      .prepare(
        "INSERT INTO app_events (type, source, payload_json, received_at) VALUES ('banking.sync', 'bank-refresh', '{\"automatic\":true}', ?)",
      )
      .run(yearsAgo(2));
    insert.run("auth.login", yearsAgo(2)); // routine
    const types = () =>
      (
        t!.sqlite.prepare("SELECT type FROM app_events ORDER BY id").all() as Array<{
          type: string;
        }>
      ).map((r) => r.type);
    expect(pruneAppEvents(t.sqlite, { now })).toBe(3);
    expect(types()).toEqual(kept);
    // The row cap leaves them alone too.
    insert.run("auth.login", now.toISOString());
    insert.run("auth.login", now.toISOString());
    expect(pruneAppEvents(t.sqlite, { now, maxRows: 1 })).toBe(1);
    expect(types()).toEqual([...kept, "auth.login"]);
  });

  it("keeps manual and reconnect syncs, profile and manual bank changes 7 years; automatic syncs follow 365 days", async () => {
    t = createTestApp();
    t.sqlite.prepare("DELETE FROM app_events").run();
    const insert = t.sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES (?, 'test', ?, ?)",
    );
    const now = new Date("2030-06-01T00:00:00.000Z");
    const twoYearsAgo = new Date(now.getTime() - 2 * 365.25 * 24 * 60 * 60 * 1000).toISOString();
    const kept: Array<[string, string]> = [
      ["banking.sync", JSON.stringify({ sourceId: "plaid-acc1", syncedTransactions: 3 })],
      [
        "banking.sync",
        JSON.stringify({ sourceId: "plaid-acc1", reconnected: true, importFrom: "2026-01-15" }),
      ],
      ["business_profile.update", "{}"],
      ["bankConnections.create", "{}"],
      ["bankTransactions.update", "{}"],
    ];
    for (const [type, payload] of kept) insert.run(type, payload, twoYearsAgo);
    insert.run(
      "banking.sync",
      JSON.stringify({ sourceId: "plaid-acc1", automatic: true }),
      twoYearsAgo,
    );
    insert.run("banking.sync", "not json", twoYearsAgo); // malformed: still kept, never an error
    const rows = () =>
      t!.sqlite
        .prepare("SELECT type, payload_json AS p FROM app_events ORDER BY id")
        .all() as Array<{
        type: string;
        p: string;
      }>;
    expect(pruneAppEvents(t.sqlite, { now })).toBe(1);
    expect(rows().map((r) => r.type)).toEqual([...kept.map(([type]) => type), "banking.sync"]);
    // The row cap evicts a fresh automatic sync, never a fresh manual one.
    insert.run("banking.sync", JSON.stringify({ automatic: true, n: 1 }), now.toISOString());
    insert.run("banking.sync", JSON.stringify({ reconnected: true }), now.toISOString());
    insert.run("banking.sync", JSON.stringify({ automatic: true, n: 2 }), now.toISOString());
    expect(pruneAppEvents(t.sqlite, { now, maxRows: 1 })).toBe(1);
    expect(
      rows()
        .slice(-2)
        .map((r) => JSON.parse(r.p)),
    ).toEqual([{ reconnected: true }, { automatic: true, n: 2 }]);
  });

  it("keeps security advisory events past retention and the row cap", async () => {
    t = createTestApp();
    t.sqlite.prepare("DELETE FROM app_events").run();
    const insert = t.sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES (?, 'updates', ?, ?)",
    );
    const now = new Date("2030-06-01T00:00:00.000Z");
    const old = new Date(now.getTime() - 400 * 24 * 60 * 60 * 1000).toISOString();
    insert.run(
      "security.advisory_published",
      JSON.stringify({ advisories: [{ ghsaId: "GHSA-aaaa-bbbb-cccc", fixedVersion: "999.0.0" }] }),
      old,
    );
    insert.run("auth.login", "{}", now.toISOString());
    insert.run("auth.login", "{}", now.toISOString());

    expect(pruneAppEvents(t.sqlite, { now, retentionDays: 30, maxRows: 1 })).toBe(1);
    const types = (
      t.sqlite.prepare("SELECT type FROM app_events ORDER BY id").all() as Array<{ type: string }>
    ).map((r) => r.type);
    expect(types).toEqual(["security.advisory_published", "auth.login"]);
  });

  it("prunes old activity events and their read markers", async () => {
    t = createTestApp();
    const insert = t.sqlite.prepare(
      "INSERT INTO app_events (type, source, payload_json, received_at) VALUES ('x', 'test', '{}', ?)",
    );
    insert.run("2020-01-01T00:00:00.000Z");
    insert.run(new Date().toISOString());
    insert.run(new Date().toISOString());
    t.sqlite
      .prepare(
        "INSERT INTO notification_reads (user_source_id, event_id, read_at) VALUES ('u', 1, 'now')",
      )
      .run();
    expect(pruneAppEvents(t.sqlite, { retentionDays: 30 })).toBe(1);
    expect(pruneAppEvents(t.sqlite, { retentionDays: 0, maxRows: 1 })).toBe(1);
    expect(
      (t.sqlite.prepare("SELECT COUNT(*) AS n FROM app_events").get() as { n: number }).n,
    ).toBe(1);
    expect(
      (t.sqlite.prepare("SELECT COUNT(*) AS n FROM notification_reads").get() as { n: number }).n,
    ).toBe(0);
  });
});
