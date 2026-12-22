/**
 * A business's backup and restore stay inside that business on an install with several:
 *
 * - A restore never makes a login for someone another business has invited (an open invite link),
 *   nor touches that business's link.
 * - A login made by one business's restore never takes over a seat another business's team list
 *   shows with the same id (an invited member who never joined): signing in there doesn't join.
 * - The backup file leaves out the login of people only invited, and the password and two-factor
 *   of a login that also opens another business.
 * - The business's own copy of the sign-in tables (written for the backup file) only keeps what
 *   the directory exports now: a member who left takes their password with them.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTeamMemberRecord, getTeamMemberByUserId } from "./services/auth-service";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });
const ORIGIN = { Origin: "https://books.example.com" };
const SAM = { ...TEST_OWNER, firstName: "Sam", email: "sam@globex.example.com" };

async function setUp(app: App, owner: typeof TEST_OWNER, name: string) {
  const res = await app.request(
    "POST",
    "/api/setup",
    { business: { ...TEST_BUSINESS, name }, owner },
    ip(),
  );
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

/** Acme (Jane, its owner) and Globex (Sam, its owner) on one install. */
async function install() {
  const acme = createTestApp();
  apps.push(acme);
  await setUp(acme, TEST_OWNER, "Acme Inc.");
  acme.verifySignInEmail(TEST_OWNER.email);
  const globex = createSecondBusiness(acme);
  apps.push(globex);
  await setUp(globex, SAM, "Globex Ltd.");
  const idOf = (app: App, email: string) =>
    (
      app.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(email) as {
        source_id: string;
      }
    ).source_id;
  await acme.services.identity.registration();
  const acmeId = (await acme.services.identity.registration()).businessId;
  return {
    acme,
    globex,
    acmeId,
    globexId: globex.businessId!,
    janeId: idOf(acme, TEST_OWNER.email),
    samId: idOf(globex, SAM.email),
    directory: acme.world.directory,
  };
}

/** A login row and password row a hand-edited backup could carry for `id`. */
function forgedRows(id: string, email: string) {
  const now = Date.now();
  return {
    auth_user: [
      {
        id,
        name: "Sam Other",
        email,
        email_verified: 1,
        image: null,
        created_at: now,
        updated_at: now,
        two_factor_enabled: 0,
      },
    ],
    auth_account: [] as Array<Record<string, unknown>>,
  };
}

describe("restoring a business on an install with several", { timeout: 60_000 }, () => {
  it("makes no login for someone another business has invited, and keeps their link", async () => {
    const { acme, globexId, samId, directory } = await install();
    const invited = await acme.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "new.admin@example.com",
      role: "admin",
    });
    expect(invited.status, JSON.stringify(invited.json)).toBe(201);
    const leeId = invited.json.data.userSourceId as string;
    const link = new URL(invited.json.inviteUrl as string).searchParams.get("reset")!;

    // Globex restores a file that lists Lee's id as its own member, with a login of its choosing.
    directory.service.replaceMembers(globexId, forgedRows(leeId, "sam.other@example.com"), [
      samId,
      leeId,
    ]);

    expect(directory.service.loginEmailOf(leeId)).toBeNull();
    expect(
      directory.sqlite
        .prepare("SELECT 1 AS x FROM business_memberships WHERE user_id = ?")
        .get(leeId),
    ).toBeUndefined();
    // Acme's invite link still works for Lee.
    expect((await acme.request("GET", `/api/auth/reset-password?token=${link}`)).json.valid).toBe(
      true,
    );
  });

  it("a login another business's restore made doesn't join a seat with the same id", async () => {
    const { acme, globexId, samId, directory } = await install();
    // Acme lists someone who never joined and has no invite link (a FreshBooks import does this).
    const member = createTeamMemberRecord(
      acme.db,
      { firstName: "Lee", email: "lee@example.com", role: "admin" },
      { status: "Invited" },
    );
    const leeId = member.userSourceId;

    // Globex restores a file that makes a login with Lee's id, an address and password Sam knows.
    directory.service.replaceMembers(globexId, forgedRows(leeId, "sam.other@example.com"), [
      samId,
      leeId,
    ]);
    directory.service.setPassword(
      globexId,
      leeId,
      { name: "Sam Other", email: "sam.other@example.com", roleLabel: null },
      "Sams-known-password-1",
      { revokeSessions: false },
    );
    acme.verifySignInEmail("sam.other@example.com");

    acme.setCookie("");
    const res = await acme.request(
      "POST",
      "/api/auth/login",
      { identifier: "lee@example.com", password: "Sams-known-password-1" },
      { ...ip(), ...ORIGIN },
    );
    expect(res.status).not.toBe(200);
    expect(getTeamMemberByUserId(acme.db, leeId)?.status).toBe("Invited");
    expect(
      directory.sqlite
        .prepare("SELECT 1 AS x FROM business_memberships WHERE user_id = ? AND business_id != ?")
        .get(leeId, globexId),
    ).toBeUndefined();
  });

  it("an existing login invited the usual way still joins by signing in", async () => {
    const { acme, globex, acmeId, directory, janeId } = await install();
    // Sam (Globex) is invited to Acme; his address is confirmed.
    acme.verifySignInEmail(SAM.email);
    const res = await acme.request("POST", "/api/team-members", {
      firstName: "Sam",
      email: SAM.email,
      role: "contractor",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    acme.setCookie("");
    const login = await acme.request(
      "POST",
      "/api/auth/login",
      { identifier: SAM.email, password: SAM.password },
      { ...ip(), ...ORIGIN },
    );
    expect(login.status, JSON.stringify(login.json)).toBe(200);
    const samId = directory.service.findUserByEmail(SAM.email)!.userId;
    expect(
      directory.sqlite
        .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
        .get(samId, acmeId),
    ).toEqual({ status: "active" });
    expect(janeId).toBeTruthy();
    expect(globex.businessId).toBeTruthy();
  });
});

describe("a business's backup file", { timeout: 60_000 }, () => {
  it("leaves out an invited person's login, and a shared login's password and two-factor", async () => {
    const { acme, globex, globexId, janeId, samId, directory } = await install();
    // Globex invites Jane (Acme's owner) as a contractor: not joined yet.
    const invite = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    expect(invite.status).toBe(201);
    let exported = directory.service.exportMembers(globexId);
    expect(exported.auth_user!.map((r) => r.id)).not.toContain(janeId);
    expect(exported.auth_account!.map((r) => r.user_id)).not.toContain(janeId);

    // She accepts: a member of both. Globex's file has her name, never her password.
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    exported = directory.service.exportMembers(globexId);
    expect(exported.auth_user!.map((r) => r.id)).toContain(janeId);
    expect(exported.auth_account!.map((r) => r.user_id)).not.toContain(janeId);
    expect(exported.auth_two_factor!.map((r) => r.user_id)).not.toContain(janeId);
    // Sam signs in to Globex alone: his password is in its file.
    expect(exported.auth_account!.map((r) => r.user_id)).toContain(samId);
  });

  it("drops a removed member's password from the business's own sign-in tables", async () => {
    const { globex, directory } = await install();
    // Lee joins Globex with a password, then is removed from its team.
    const lee = await globex.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "admin",
    });
    const leeId = lee.json.data.userSourceId as string;
    const sam = globex.getCookie();
    const token = new URL(lee.json.inviteUrl as string).searchParams.get("reset")!;
    globex.setCookie("");
    expect(
      (
        await globex.request("POST", "/api/auth/reset-password", {
          token,
          password: "Lees-first-password-1",
        })
      ).status,
    ).toBe(200);
    globex.setCookie(sam);
    await globex.services.identity.mirrorForBackup();
    const stored = () =>
      globex.sqlite.prepare("SELECT 1 AS x FROM auth_account WHERE user_id = ?").get(leeId);
    expect(stored()).toBeTruthy();

    expect((await globex.request("DELETE", `/api/team-members/${leeId}`)).status).toBeLessThan(300);
    expect(directory.service.loginEmailOf(leeId)).toBeNull();
    await globex.services.identity.mirrorForBackup();
    expect(stored()).toBeUndefined();
  });
});

describe("the operator's password reset", { timeout: 60_000 }, () => {
  it("refuses when the business pairs the address with another person's login", async () => {
    const TOKEN = "a-very-long-admin-seed-token";
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER, "Acme Inc.");
    const { businessId, doName } = acme.world.directory.service.createBusiness("Globex Ltd.");
    const globex = createTestApp({}, { world: acme.world, doName, businessId, adminToken: TOKEN });
    apps.push(globex);
    await setUp(globex, SAM, "Globex Ltd.");
    const directory = acme.world.directory;
    const janeId = directory.service.findUserByEmail(TEST_OWNER.email)!.userId;
    // A restored team list in Globex pairs Jane's id (Acme's owner) with another address.
    createTeamMemberRecord(
      globex.db,
      { firstName: "Lee", email: "lee@example.com", role: "employee" },
      { status: "Invited", userSourceId: janeId },
    );
    const res = await globex.request(
      "POST",
      "/api/admin/set-password",
      { identifier: "lee@example.com", password: "Operator-set-password-1" },
      { Authorization: `Bearer ${TOKEN}` },
    );
    expect(res.status).toBe(409);
    expect(res.json.error).toContain(TEST_OWNER.email);
    // Jane's password is unchanged.
    expect(directory.service.verifyPassword(janeId, TEST_OWNER.password)).toBe(true);
    expect(directory.service.verifyPassword(janeId, "Operator-set-password-1")).toBe(false);

    // The address that is the login's own works, and the answer names it.
    const samId = directory.service.findUserByEmail(SAM.email)!.userId;
    const ok = await globex.request(
      "POST",
      "/api/admin/set-password",
      { identifier: SAM.email, password: "Operator-set-password-2" },
      { Authorization: `Bearer ${TOKEN}` },
    );
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.email).toBe(SAM.email);
    expect(directory.service.verifyPassword(samId, "Operator-set-password-2")).toBe(true);
  });
});
