/**
 * Invites on an install with several businesses tell an inviter nothing about whether the address
 * already has a login:
 *
 * - Every business that invites an address gives it the same id: the login's when it has one, else
 *   one the directory keeps for the address until a login is set up for it.
 * - A person invited by two businesses before having a login sets it up through one invitation and
 *   then accepts the other, as someone with a login would.
 * - Correcting a pending invite's address answers the same whether either address has a login: the
 *   invite moves to the new address's id and the old address's link and invitation end.
 * - A restore makes no login for an id another business keeps for an address it invited.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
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
const PASSWORD = "A-good-new-password-1";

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
  const acmeId = (await acme.services.identity.registration()).businessId;
  const janeId = (
    acme.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(TEST_OWNER.email) as {
      source_id: string;
    }
  ).source_id;
  return { acme, globex, acmeId, globexId: globex.businessId!, janeId };
}

async function invite(app: App, email: string, firstName = "Lee") {
  const res = await app.request("POST", "/api/team-members", {
    firstName,
    email,
    role: "employee",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json as { data: { sourceId: string; userSourceId: string }; inviteUrl?: string };
}

const tokenOf = (inviteUrl: string | undefined) =>
  new URL(inviteUrl as string).searchParams.get("reset")!;

describe("invited addresses on an install with several businesses", { timeout: 60_000 }, () => {
  it("gives an address the same id in every business that invites it, login or not", async () => {
    const { acme, globex, janeId } = await install();
    // No login yet: the second business gets the id the first one's invite has.
    const fromGlobex = await invite(globex, "lee@example.com");
    const fromAcme = await invite(acme, "lee@example.com");
    expect(fromAcme.data.userSourceId).toBe(fromGlobex.data.userSourceId);
    // With a login: the login's id, as in the business it already belongs to.
    const jane = await invite(globex, TEST_OWNER.email, "Jane");
    expect(jane.data.userSourceId).toBe(janeId);
  });

  it("lets someone invited by two businesses before having a login accept both", async () => {
    const { acme, globex, acmeId, globexId } = await install();
    const fromGlobex = await invite(globex, "lee@example.com");
    await invite(acme, "lee@example.com");

    // Lee sets up their login through Globex's invitation.
    globex.setCookie("");
    const set = await globex.request(
      "POST",
      "/api/auth/reset-password",
      { token: tokenOf(fromGlobex.inviteUrl), password: PASSWORD },
      { ...ip(), "x-freshbos-business": globexId },
    );
    expect(set.status, JSON.stringify(set.json)).toBe(200);

    // Acme's invitation now waits for them as for anyone with a login: signing in there, with a
    // confirmed address, accepts it.
    acme.verifySignInEmail("lee@example.com");
    acme.setCookie("");
    const login = await acme.request(
      "POST",
      "/api/auth/login",
      { identifier: "lee@example.com", password: PASSWORD },
      { ...ip(), ...ORIGIN },
    );
    expect(login.status, JSON.stringify(login.json)).toBe(200);
    const after = (await acme.request("GET", "/api/businesses")).json.data as Array<{
      businessId: string;
      status: string;
    }>;
    expect(Object.fromEntries(after.map((b) => [b.businessId, b.status]))).toEqual({
      [acmeId]: "active",
      [globexId]: "active",
    });
  });

  it("moves a pending invite to a corrected address the same way, login or not", async () => {
    const { acme, globex, globexId } = await install();
    // Acme already invited the address Globex will correct its second invite to.
    const kim = await invite(acme, "kim@example.com", "Kim");

    // Globex corrects two pending invites: one to an address without a login, one (Jane's) with.
    const lee = await invite(globex, "lee@example.com");
    const jane = await invite(globex, TEST_OWNER.email, "Jane");
    const fixLee = await globex.request("PUT", `/api/team-members/${lee.data.sourceId}`, {
      email: "lee.b@example.com",
    });
    const fixJane = await globex.request("PUT", `/api/team-members/${jane.data.sourceId}`, {
      email: "kim@example.com",
    });
    expect([fixLee.status, fixJane.status]).toEqual([200, 200]);
    expect(Object.keys(fixJane.json).sort()).toEqual(Object.keys(fixLee.json).sort());
    expect(Object.keys(fixJane.json.member).sort()).toEqual(Object.keys(fixLee.json.member).sort());

    // The member now carries the new address's id: the one every business gives it.
    expect(fixJane.json.member.userSourceId).toBe(kim.data.userSourceId);
    expect(fixJane.json.member.email).toBe("kim@example.com");

    // The old addresses' link and invitation end.
    globex.setCookie("");
    const check = await globex.request(
      "GET",
      `/api/auth/reset-password?token=${encodeURIComponent(tokenOf(lee.inviteUrl))}`,
      undefined,
      { ...ip(), "x-freshbos-business": globexId },
    );
    expect(check.status).toBe(400);
    const janeList = (await acme.request("GET", "/api/businesses")).json.data as Array<{
      businessId: string;
    }>;
    expect(janeList.map((b) => b.businessId)).not.toContain(globexId);
  });

  it("makes no login in a restore for an id another business keeps for an invited address", async () => {
    const { acme, globexId } = await install();
    const lee = await invite(acme, "new.admin@example.com");
    const leeId = lee.data.userSourceId;
    const directory = acme.world.directory;
    // Acme's link has run out; the id it keeps for the address hasn't.
    directory.sqlite.prepare("DELETE FROM app_meta WHERE key LIKE 'invite-token:%'").run();
    const samId = (
      directory.sqlite.prepare("SELECT id FROM auth_user WHERE email = ?").get(SAM.email) as {
        id: string;
      }
    ).id;
    const now = Date.now();
    directory.service.replaceMembers(
      globexId,
      {
        auth_user: [
          {
            id: leeId,
            name: "Sam Other",
            email: "sam.other@example.com",
            email_verified: 1,
            image: null,
            created_at: now,
            updated_at: now,
            two_factor_enabled: 0,
          },
        ],
        auth_account: [],
      },
      [samId, leeId],
    );
    expect(directory.service.loginEmailOf(leeId)).toBeNull();
  });
});
