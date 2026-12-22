/**
 * One login across businesses (#290 stage 4, FreshBooks: one account, a business switcher, and a
 * role in each business): creating a business, inviting someone who already signs in (no second
 * login), accepting, a different role in each business, signing in to the business used last, and
 * leaving.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getTeamMemberByUserId } from "./services/auth-service";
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
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });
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

const GLOBEX_OWNER = { ...TEST_OWNER, firstName: "Sam", email: "sam@globex.example.com" };

/** Jane owns Acme; Sam owns Globex, a second business on the same install. */
async function install() {
  const acme = createTestApp();
  apps.push(acme);
  await setUp(acme, TEST_OWNER, "Acme Inc.");
  // Jane confirmed her sign-in email (needed to join another business).
  acme.verifySignInEmail(TEST_OWNER.email);
  const globex = createSecondBusiness(acme);
  apps.push(globex);
  await setUp(globex, GLOBEX_OWNER, "Globex Ltd.");
  return { acme, globex, globexId: globex.businessId! };
}

describe("one login across businesses", { timeout: 60_000 }, () => {
  it("invites someone who already signs in without a second login, as a contractor", async () => {
    const { acme, globex, globexId } = await install();
    const janeCookie = acme.getCookie();
    // Sam invites Jane (Acme's owner) to Globex as a contractor.
    const invited = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      lastName: "Doe",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    expect(invited.status, JSON.stringify(invited.json)).toBe(201);
    expect(invited.json.existingAccount).toBeUndefined();
    // One login: the same id in both businesses, one person in the directory.
    const janeId = (
      acme.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(TEST_OWNER.email) as {
        source_id: string;
      }
    ).source_id;
    expect(
      globex.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(TEST_OWNER.email),
    ).toEqual({ source_id: janeId });
    expect(
      acme.world.directory.sqlite
        .prepare("SELECT COUNT(*) AS n FROM auth_user WHERE email = ?")
        .get(TEST_OWNER.email),
    ).toEqual({ n: 1 });

    // Pending until accepted: Globex stays closed, the switcher shows the invitation.
    const asJane = (method: string, path: string, business?: string) =>
      acme.request(method, path, method === "GET" ? undefined : {}, {
        Cookie: janeCookie,
        ...(business ? { "x-freshbos-business": business } : {}),
      });
    expect((await asJane("GET", "/api/resources/projects", globexId)).status).toBe(403);
    const before = (await asJane("GET", "/api/businesses")).json;
    expect(before.data.map((b: any) => [b.name, b.status])).toEqual([
      ["Acme Inc.", "active"],
      ["Globex Ltd.", "invited"],
    ]);
    const accepted = await asJane("POST", `/api/businesses/${globexId}/accept`);
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);

    // Owner in Acme, contractor in Globex: each business's role applies there.
    expect((await asJane("GET", "/api/settings")).status).toBe(200);
    expect((await asJane("GET", "/api/settings", globexId)).status).toBe(403);
    expect((await asJane("GET", "/api/resources/projects", globexId)).status).toBe(200);
    const session = (await asJane("GET", "/api/auth/session", globexId)).json;
    expect(session).toMatchObject({ role: "contractor", businessId: globexId });
    expect((await asJane("GET", "/api/auth/session")).json.role).toBe("owner");
    const after = (await asJane("GET", "/api/businesses")).json.data;
    expect(after.map((b: any) => [b.name, b.status, b.roleLabel])).toEqual([
      ["Acme Inc.", "active", "Owner"],
      ["Globex Ltd.", "active", "Contractor"],
    ]);

    // Leaving Globex closes it again; Acme is untouched.
    expect((await asJane("POST", `/api/businesses/${globexId}/leave`)).status).toBe(200);
    expect((await asJane("GET", "/api/resources/projects", globexId)).status).toBe(403);
    expect((await asJane("GET", "/api/settings")).status).toBe(200);
  });

  it("lets an invitation be declined", async () => {
    const { acme, globex, globexId } = await install();
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "employee",
    });
    expect((await acme.request("POST", `/api/businesses/${globexId}/decline`, {})).status).toBe(
      200,
    );
    const list = (await acme.request("GET", "/api/businesses")).json.data;
    expect(list.map((b: any) => b.name)).toEqual(["Acme Inc."]);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(404);
  });

  it("lets an owner create a business they then own, and nobody else", async () => {
    const { acme, globex } = await install();
    const created = await acme.request("POST", "/api/businesses", {
      name: "Initech LLC",
      country: "US",
      currency: "USD",
      timezone: "America/New_York",
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const initech = created.json.businessId as string;
    const there = { "x-freshbos-business": initech };
    const session = (await acme.request("GET", "/api/auth/session", undefined, there)).json;
    expect(session).toMatchObject({ authenticated: true, role: "owner", needsSetup: false });
    expect(session.business.name).toBe("Initech LLC");
    expect(
      (await acme.request("GET", "/api/resources/clients", undefined, there)).json.data,
    ).toEqual([]);
    expect(
      (await acme.request("GET", "/api/businesses")).json.data.map((b: any) => b.name),
    ).toEqual(["Acme Inc.", "Initech LLC"]);
    // Sam (Globex's owner) isn't a member of Initech.
    expect((await globex.request("GET", "/api/resources/clients", undefined, there)).status).toBe(
      403,
    );
  });

  it("names every business in the menu of the others, after a rename too (#861)", async () => {
    const { acme } = await install();
    const created = await acme.request("POST", "/api/businesses", {
      name: "Initech LLC",
      country: "US",
      currency: "USD",
      timezone: "UTC",
    });
    const there = { "x-freshbos-business": created.json.businessId as string };
    const names = async () =>
      (await acme.request("GET", "/api/businesses", undefined, there)).json.data.map(
        (b: any) => b.name,
      );
    expect(await names()).toEqual(["Acme Inc.", "Initech LLC"]);
    const renamed = await acme.request("PUT", "/api/business-profile", { name: "Acme Holdings" });
    expect(renamed.status, JSON.stringify(renamed.json)).toBe(200);
    expect(await names()).toEqual(["Acme Holdings", "Initech LLC"]);
    const renamedThere = await acme.request(
      "PUT",
      "/api/business-profile",
      { name: "Initech Group" },
      there,
    );
    expect(renamedThere.status).toBe(200);
    expect(
      (await acme.request("GET", "/api/businesses")).json.data.map((b: any) => b.name),
    ).toEqual(["Acme Holdings", "Initech Group"]);
  });

  it("lets a contractor create a business once their business gives them Create New Business Entities", async () => {
    const { acme, globex, globexId } = await install();
    // Jane owns Acme and joins Globex as a contractor.
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    await globex.request("PUT", "/api/settings/emails", {
      smtpHost: "smtp.globex.example.com",
      smtpPass: "globex-secret",
    });
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    const inGlobex = { "x-freshbos-business": globexId };
    // Owning Acme doesn't count in Globex, where she's a contractor: Globex's owner decides.
    expect((await acme.request("GET", "/api/businesses", undefined, inGlobex)).json.canCreate).toBe(
      false,
    );
    const janeInGlobex = (
      globex.sqlite
        .prepare("SELECT source_id FROM users WHERE email = ?")
        .get(TEST_OWNER.email) as {
        source_id: string;
      }
    ).source_id;
    expect(
      (
        await globex.request("PUT", `/api/team-members/${janeInGlobex}/permissions`, {
          customPermissions: { capabilities: { canCreateBusiness: true } },
        })
      ).status,
    ).toBe(200);
    expect((await acme.request("GET", "/api/businesses", undefined, inGlobex)).json.canCreate).toBe(
      true,
    );
    const created = await acme.request(
      "POST",
      "/api/businesses",
      { name: "Jane's Studio", country: "US", currency: "USD", timezone: "America/Chicago" },
      inGlobex,
    );
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const session = (
      await acme.request("GET", "/api/auth/session", undefined, {
        "x-freshbos-business": created.json.businessId,
      })
    ).json;
    expect(session).toMatchObject({ authenticated: true, role: "owner" });
    // A contractor doesn't take Globex's mail server along (#752).
    const emails = (
      await acme.request("GET", "/api/settings/emails", undefined, {
        "x-freshbos-business": created.json.businessId,
      })
    ).json;
    expect(emails.smtpHost).toBe("");
    // Globex is untouched: Jane is still its contractor.
    expect((await acme.request("GET", "/api/auth/session", undefined, inGlobex)).json.role).toBe(
      "contractor",
    );
  });

  it("doesn't let an admin take the business's mail password into a business they create", async () => {
    const { acme, globex, globexId } = await install();
    // Jane owns Acme and joins Globex as an admin, who can't read or change Globex's mail server.
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    const saved = await globex.request("PUT", "/api/settings/emails", {
      provider: "smtp",
      smtpHost: "smtp.globex.example.com",
      smtpUser: "globex-mailer",
      smtpPass: "globex-secret",
      password: GLOBEX_OWNER.password,
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    const inGlobex = { "x-freshbos-business": globexId };
    const janeInGlobex = (
      globex.sqlite
        .prepare("SELECT source_id FROM users WHERE email = ?")
        .get(TEST_OWNER.email) as {
        source_id: string;
      }
    ).source_id;
    expect(
      (
        await globex.request("PUT", `/api/team-members/${janeInGlobex}/permissions`, {
          customPermissions: { capabilities: { canCreateBusiness: true } },
        })
      ).status,
    ).toBe(200);
    const created = await acme.request(
      "POST",
      "/api/businesses",
      { name: "Jane's Studio", country: "US", currency: "USD", timezone: "America/Chicago" },
      inGlobex,
    );
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const emails = (
      await acme.request("GET", "/api/settings/emails", undefined, {
        "x-freshbos-business": created.json.businessId,
      })
    ).json;
    // Only an owner of Globex takes its mail server, and its password, along.
    expect(emails.smtpPassSet).toBe(false);
    expect(emails.smtpHost).toBe("");
  });

  it("doesn't let someone who owns no business create one (#290)", async () => {
    const { acme, globex, globexId } = await install();
    const invited = await globex.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "contractor",
    });
    const token = new URL(invited.json.inviteUrl as string).searchParams.get("reset")!;
    acme.setCookie("");
    const there = { ...ip(), "x-freshbos-business": globexId };
    const set = await acme.request(
      "POST",
      "/api/auth/reset-password",
      { token, password: "A-good-new-password-1" },
      there,
    );
    expect(set.status, JSON.stringify(set.json)).toBe(200);
    // Lee is signed in, a contractor in Globex only: no Create a business, and the server says no.
    expect((await acme.request("GET", "/api/businesses", undefined, there)).json.canCreate).toBe(
      false,
    );
    const refused = await acme.request(
      "POST",
      "/api/businesses",
      { name: "Lee's Shop", country: "US", currency: "USD", timezone: "America/Chicago" },
      there,
    );
    expect(refused.status).toBe(403);
    expect(
      (await acme.request("GET", "/api/businesses", undefined, there)).json.data.map(
        (b: any) => b.name,
      ),
    ).toEqual(["Globex Ltd."]);
  });

  it("checks Create New Business Entities in the business they're in, following role changes there", async () => {
    const { acme, globex, globexId } = await install();
    // Lee: a contractor in Acme, and an admin in Globex.
    const lee = await globex.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "admin",
    });
    const leeId = lee.json.data.userSourceId as string;
    const token = new URL(lee.json.inviteUrl as string).searchParams.get("reset")!;
    const acmeId = (await acme.request("GET", "/api/businesses")).json.current as string;
    const janeCookie = acme.getCookie();
    acme.setCookie("");
    const inGlobex = { ...ip(), "x-freshbos-business": globexId };
    const inAcme = { ...ip(), "x-freshbos-business": acmeId };
    expect(
      (
        await acme.request(
          "POST",
          "/api/auth/reset-password",
          { token, password: "A-good-new-password-1" },
          inGlobex,
        )
      ).status,
    ).toBe(200);
    const leeCookie = acme.getCookie();
    // Jane adds Lee (who now has a login) to Acme as a contractor; Lee (email confirmed) accepts.
    acme.verifySignInEmail("lee@example.com");
    acme.setCookie(janeCookie);
    expect(
      (
        await acme.request("POST", "/api/team-members", {
          firstName: "Lee",
          email: "lee@example.com",
          role: "contractor",
        })
      ).status,
    ).toBe(201);
    acme.setCookie(leeCookie);
    // Lee's login was made through Globex's invite: the email is confirmed before joining Acme.
    acme.verifySignInEmail("lee@example.com");
    expect(
      (await acme.request("POST", `/api/businesses/${acmeId}/accept`, {}, inAcme)).status,
    ).toBe(200);
    const canCreate = async () =>
      (await acme.request("GET", "/api/businesses", undefined, inAcme)).json.canCreate;
    const create = () =>
      acme.request(
        "POST",
        "/api/businesses",
        { name: "Lee's Shop", country: "US", currency: "USD", timezone: "America/Chicago" },
        inAcme,
      );
    const setInGlobex = (body: Record<string, unknown>) =>
      globex.request("PUT", `/api/team-members/${leeId}`, body);
    const canCreateInGlobex = async () =>
      (await acme.request("GET", "/api/businesses", undefined, inGlobex)).json.canCreate;
    expect(await canCreate()).toBe(false);
    expect(await canCreateInGlobex()).toBe(false);
    // Promoted to Owner in Globex: may create from Globex, but not from Acme, where they're a contractor.
    expect((await setInGlobex({ role: "owner", password: TEST_OWNER.password })).status).toBe(200);
    expect(await canCreateInGlobex()).toBe(true);
    expect(await canCreate()).toBe(false);
    expect((await create()).status).toBe(403);
    // Demoted: no longer, at once.
    expect((await setInGlobex({ role: "employee" })).status).toBe(200);
    expect(await canCreateInGlobex()).toBe(false);
    expect(
      (
        await acme.request(
          "POST",
          "/api/businesses",
          { name: "Lee's Shop", country: "US", currency: "USD", timezone: "America/Chicago" },
          inGlobex,
        )
      ).status,
    ).toBe(403);
  });

  it("suspending someone in one business leaves their other businesses signed in (#814)", async () => {
    const { acme, globex, globexId } = await install();
    // Lee: an admin in Globex (sets a password), then a contractor in Acme.
    const lee = await globex.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "admin",
    });
    const leeId = lee.json.data.userSourceId as string;
    const token = new URL(lee.json.inviteUrl as string).searchParams.get("reset")!;
    const acmeId = (await acme.request("GET", "/api/businesses")).json.current as string;
    const janeCookie = acme.getCookie();
    acme.setCookie("");
    const inGlobex = { ...ip(), "x-freshbos-business": globexId };
    const inAcme = { ...ip(), "x-freshbos-business": acmeId };
    expect(
      (
        await acme.request(
          "POST",
          "/api/auth/reset-password",
          { token, password: "A-good-new-password-1" },
          inGlobex,
        )
      ).status,
    ).toBe(200);
    const leeCookie = acme.getCookie();
    acme.setCookie(janeCookie);
    expect(
      (
        await acme.request("POST", "/api/team-members", {
          firstName: "Lee",
          email: "lee@example.com",
          role: "contractor",
        })
      ).status,
    ).toBe(201);
    acme.setCookie(leeCookie);
    // Lee's login was made through Globex's invite: the email is confirmed before joining Acme.
    acme.verifySignInEmail("lee@example.com");
    expect(
      (await acme.request("POST", `/api/businesses/${acmeId}/accept`, {}, inAcme)).status,
    ).toBe(200);
    // A personal access token in each business.
    const patIn = async (headers: Record<string, string>) =>
      (await acme.request("POST", "/api/auth/tokens", { name: "Script" }, headers)).json
        .token as string;
    const acmePat = await patIn(inAcme);
    const globexPat = await patIn(inGlobex);
    const withPat = (pat: string, headers: Record<string, string>) =>
      acme.request("GET", "/api/auth/session", undefined, {
        ...headers,
        Authorization: `Bearer ${pat}`,
        Cookie: "",
      });

    // Jane suspends Lee in Acme.
    acme.setCookie(janeCookie);
    expect(
      (await acme.request("PUT", `/api/team-members/${leeId}`, { status: "Suspended" })).status,
    ).toBe(200);

    // Same session, no new sign-in: Globex works, Acme refuses.
    acme.setCookie(leeCookie);
    const globexSession = (await acme.request("GET", "/api/auth/session", undefined, inGlobex))
      .json;
    expect(globexSession).toMatchObject({ authenticated: true });
    expect((await acme.request("GET", "/api/team-members", undefined, inGlobex)).status).toBe(200);
    expect((await acme.request("GET", "/api/resources/clients", undefined, inAcme)).status).toBe(
      403,
    );
    // Acme's token is gone; Globex's still works.
    expect((await withPat(acmePat, inAcme)).json.authenticated).toBeFalsy();
    expect((await withPat(globexPat, inGlobex)).json.authenticated).toBe(true);
  });

  it("starts a new business with the creator's email setup, never sending it to the browser (#752)", async () => {
    const { acme } = await install();
    const put = await acme.request("PUT", "/api/settings/emails", {
      provider: "smtp",
      smtpHost: "smtp.example.com",
      smtpPort: 2525,
      smtpUser: "mailer",
      smtpPass: "s3cret-pass",
      smtpFrom: "billing@acme.example.com",
      defaultSubject: "Acme's own subject",
      password: TEST_OWNER.password,
    });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    const created = await acme.request("POST", "/api/businesses", {
      name: "Initech LLC",
      country: "CA",
      currency: "CAD",
      timezone: "America/Toronto",
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    expect(JSON.stringify(created.json)).not.toContain("s3cret-pass");
    const there = { "x-freshbos-business": created.json.businessId as string };
    const emails = (await acme.request("GET", "/api/settings/emails", undefined, there)).json;
    expect(emails).toMatchObject({
      provider: "smtp",
      smtpHost: "smtp.example.com",
      smtpPort: 2525,
      smtpUser: "mailer",
      smtpPassSet: true,
      smtpFrom: "billing@acme.example.com",
      // Replies go to the new business, and its templates are its own.
      replyToEmail: TEST_OWNER.email,
      defaultSubject: "",
      transportChangedByRole: "owner",
      transportNeedsOwnerReview: false,
    });
    const profile = (await acme.request("GET", "/api/business-profile", undefined, there)).json;
    expect(profile).toMatchObject({ country: "CA", currency: "CAD", timezone: "America/Toronto" });
  });

  it("lets a new person invited to a second business set their password there (#749)", async () => {
    const { acme, globex, globexId } = await install();
    const invited = await globex.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "employee",
    });
    expect(invited.status, JSON.stringify(invited.json)).toBe(201);
    const link = new URL(invited.json.inviteUrl as string);
    expect(link.searchParams.get("business")).toBe(globexId);
    const token = link.searchParams.get("reset")!;
    acme.setCookie("");
    // Without its business (business #1): refused, and the link still works.
    const lost = await acme.request(
      "POST",
      "/api/auth/reset-password",
      { token, password: "A-good-new-password-1" },
      ip(),
    );
    expect(lost.status).toBe(404);
    const there = { ...ip(), "x-freshbos-business": globexId };
    const check = await acme.request(
      "GET",
      `/api/auth/reset-password?token=${encodeURIComponent(token)}`,
      undefined,
      there,
    );
    expect(check.json).toMatchObject({ valid: true, business: "Globex Ltd." });
    const set = await acme.request(
      "POST",
      "/api/auth/reset-password",
      { token, password: "A-good-new-password-1" },
      there,
    );
    expect(set.status, JSON.stringify(set.json)).toBe(200);
  });

  it("shows a repeat invitation in the switcher after a decline or leaving (#750)", async () => {
    const { acme, globex, globexId } = await install();
    const invite = () =>
      globex.request("POST", "/api/team-members", {
        firstName: "Jane",
        email: TEST_OWNER.email,
        role: "contractor",
      });
    const pending = async () =>
      (await acme.request("GET", "/api/businesses")).json.data.find(
        (b: any) => b.businessId === globexId,
      )?.status;
    expect((await invite()).status).toBe(201);
    expect(await pending()).toBe("invited");
    expect((await acme.request("POST", `/api/businesses/${globexId}/decline`, {})).status).toBe(
      200,
    );
    expect(await pending()).toBeUndefined();
    const again = await invite();
    expect(again.status, JSON.stringify(again.json)).toBe(201);
    expect(again.json.existingAccount).toBeUndefined();
    expect(await pending()).toBe("invited");
    // Accepted, left, invited once more.
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    expect((await acme.request("POST", `/api/businesses/${globexId}/leave`, {})).status).toBe(200);
    expect((await invite()).status).toBe(201);
    expect(await pending()).toBe("invited");
  });

  it("signs someone in to the business they used last", async () => {
    const { acme, globexId } = await install();
    // Sam belongs only to Globex, and signs in at the plain address (business #1).
    acme.setCookie("");
    const res = await acme.request(
      "POST",
      "/api/auth/login",
      { identifier: GLOBEX_OWNER.email, password: GLOBEX_OWNER.password },
      { ...ip(), ...ORIGIN },
    );
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.switchBusiness).toBe(globexId);
    expect(acme.getCookie()).toContain(`freshbos_business=${globexId}`);
    // The business cookie opens Globex for the browser.
    expect((await acme.request("GET", "/api/auth/session")).json.business.name).toBe("Globex Ltd.");
    // A wrong password still fails the same way.
    acme.setCookie("");
    expect(
      (
        await acme.request(
          "POST",
          "/api/auth/login",
          { identifier: GLOBEX_OWNER.email, password: "not-the-password" },
          { ...ip(), ...ORIGIN },
        )
      ).status,
    ).toBe(401);
  });
});

describe("one profile across businesses (#729)", { timeout: 60_000 }, () => {
  async function janeInBoth() {
    const { acme, globex, globexId } = await install();
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      lastName: "Doe",
      email: TEST_OWNER.email,
      role: "employee",
    });
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    const janeId = (
      acme.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(TEST_OWNER.email) as {
        source_id: string;
      }
    ).source_id;
    const inGlobex = () => {
      const m = getTeamMemberByUserId(globex.db, janeId)!;
      return { first_name: m.firstName, last_name: m.lastName, email: m.email, phone: m.phone };
    };
    return { acme, globex, globexId, janeId, inGlobex };
  }

  it("counts wrong passwords for one login across every business", async () => {
    const { acme, globexId } = await janeInBoth();
    const attempt = (password: string, business?: string) => {
      acme.setCookie("");
      return acme.request(
        "POST",
        "/api/auth/login",
        { identifier: TEST_OWNER.email, password },
        { ...ip(), ...ORIGIN, ...(business ? { "x-freshbos-business": business } : {}) },
      );
    };
    for (let i = 0; i < 5; i++) expect((await attempt("wrong-password-123")).status).toBe(401);
    for (let i = 0; i < 5; i++)
      expect((await attempt("wrong-password-123", globexId)).status).toBe(401);
    // 10 in all: locked in both businesses, even with the right password.
    expect((await attempt(TEST_OWNER.password)).status).toBe(429);
    expect((await attempt(TEST_OWNER.password, globexId)).status).toBe(429);
  });

  it("brings name, phone and time zone changes to every business", async () => {
    const { acme, globexId, inGlobex } = await janeInBoth();
    const saved = await acme.request("PUT", "/api/auth/profile", {
      firstName: "Janet",
      lastName: "Smith",
      phone: "555-0100",
      timezone: "America/Toronto",
      language: "fr",
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(inGlobex()).toMatchObject({
      first_name: "Janet",
      last_name: "Smith",
      phone: "555-0100",
    });
    const there = (
      await acme.request("GET", "/api/auth/session", undefined, { "x-freshbos-business": globexId })
    ).json.user;
    expect(there).toMatchObject({
      firstName: "Janet",
      timezone: "America/Toronto",
      language: "fr",
    });
  });

  it("changes the sign-in email everywhere, with the current password, and never to someone else's", async () => {
    const { acme, globexId, inGlobex } = await janeInBoth();
    const sent: Array<{ to: string[]; subject: string; text: string }> = [];
    configureEmailBinding({
      send: vi.fn(async (m) => {
        sent.push({ to: m.to, subject: m.subject, text: String(m.text ?? "") });
        return { messageId: `<m${sent.length}@example.com>` };
      }),
    });
    writeSettingsSection(acme.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "books@example.com",
    });
    expect(
      (await acme.request("PUT", "/api/auth/profile", { email: "janet@example.com" })).status,
    ).toBe(400);
    // Someone else's sign-in email: answered like any other (so it can't tell an address has a
    // login), but nothing changes and no link goes to it.
    const taken = await acme.request("PUT", "/api/auth/profile", {
      email: GLOBEX_OWNER.email,
      currentPassword: TEST_OWNER.password,
    });
    expect(taken.status).toBe(200);
    expect(taken.json.user.email).toBe(TEST_OWNER.email);
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.some((m) => m.to.includes(GLOBEX_OWNER.email))).toBe(false);
    const asked = await acme.request("PUT", "/api/auth/profile", {
      email: "janet@example.com",
      currentPassword: TEST_OWNER.password,
    });
    expect(asked.status).toBe(200);
    expect(asked.json.pendingEmail).toBe("janet@example.com");
    // Nothing changes until the new address opens its link; the old address is told.
    expect(asked.json.user.email).toBe(TEST_OWNER.email);
    expect(inGlobex().email).toBe(TEST_OWNER.email);
    await new Promise((r) => setTimeout(r, 0));
    const link = sent.find((m) => m.to.includes("janet@example.com"))!;
    expect(sent.some((m) => m.to.includes(TEST_OWNER.email) && /requested/.test(m.subject))).toBe(
      true,
    );
    const login = (identifier: string) =>
      acme.request(
        "POST",
        "/api/auth/login",
        { identifier, password: TEST_OWNER.password },
        { ...ip(), ...ORIGIN },
      );
    const jane = acme.getCookie();
    acme.setCookie("");
    expect((await login(TEST_OWNER.email)).status).toBe(200);
    acme.setCookie("");
    expect((await login("janet@example.com")).status).toBe(401);

    const token = decodeURIComponent(/verify=(\S+)/.exec(link.text)![1]!);
    acme.setCookie("");
    const confirmed = await acme.request("POST", "/api/auth/verify-email", { token });
    expect(confirmed.json).toMatchObject({ emailChanged: true, email: "janet@example.com" });
    // Signs in with it (one login), and not with the old one, from either business.
    expect((await login("janet@example.com")).status).toBe(200);
    acme.setCookie("");
    expect((await login(TEST_OWNER.email)).status).toBe(401);
    acme.setCookie("");
    expect(
      (
        await acme.request(
          "POST",
          "/api/auth/login",
          { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
          { ...ip(), ...ORIGIN, "x-freshbos-business": globexId },
        )
      ).status,
    ).toBe(401);
    expect(inGlobex().email).toBe("janet@example.com");
    acme.setCookie(jane);
  });

  it("brings a My Account change to a business once they accept its invitation (#753)", async () => {
    const { acme, globex, globexId } = await install();
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      lastName: "Doe",
      email: TEST_OWNER.email,
      role: "employee",
    });
    const saved = await acme.request("PUT", "/api/auth/profile", {
      firstName: "Janet",
      lastName: "Doe",
      phone: "555-0199",
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const janeId = (
      globex.sqlite
        .prepare("SELECT source_id FROM users WHERE email = ?")
        .get(TEST_OWNER.email) as {
        source_id: string;
      }
    ).source_id;
    // Until she accepts, Globex keeps what it typed: it learns nothing about her login.
    const invited = getTeamMemberByUserId(globex.db, janeId)!;
    expect(invited).toMatchObject({ status: "Invited", firstName: "Jane" });
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    // Opening Globex brings her profile there.
    await acme.request("GET", "/api/auth/session", undefined, { "x-freshbos-business": globexId });
    expect(getTeamMemberByUserId(globex.db, janeId)!).toMatchObject({
      status: "Active",
      firstName: "Janet",
      phone: "555-0199",
    });
    // The switcher names their role in every business, however they joined.
    const list = (await acme.request("GET", "/api/businesses")).json.data;
    expect(list.find((b: any) => b.businessId === globexId)?.roleLabel).toBeTruthy();
    expect(list.find((b: any) => b.current)?.roleLabel).toBeTruthy();
  });

  it("keeps a set-up login's name, email and phone to My Account, not a team edit (#753)", async () => {
    const { globex, janeId, inGlobex } = await janeInBoth();
    const before = inGlobex();
    const edit = await globex.request("PUT", `/api/team-members/${janeId}`, {
      firstName: "Someone",
      role: "employee",
    });
    expect(edit.status, JSON.stringify(edit.json)).toBe(400);
    expect(edit.json.error).toMatch(/My Account/);
    expect(inGlobex()).toEqual(before);
    // The same values (a form saved as it was) and other fields still save.
    const same = await globex.request("PUT", `/api/team-members/${janeId}`, {
      firstName: before.first_name,
      lastName: before.last_name,
      email: before.email.toUpperCase(),
      jobTitle: "Designer",
    });
    expect(same.status, JSON.stringify(same.json)).toBe(200);
    // Signing in through Globex never rewrites the person's sign-in name.
    const name = () =>
      (
        globex.world.directory.sqlite
          .prepare("SELECT name FROM auth_user WHERE id = ?")
          .get(janeId) as { name: string }
      ).name;
    const was = name();
    globex.sqlite
      .prepare("UPDATE users SET first_name = 'Drifted' WHERE source_id = ?")
      .run(janeId);
    await globex.world.directory.client.ensureMember(globex.businessId!, janeId, {
      name: "Drifted Doe",
      email: TEST_OWNER.email,
    });
    expect(name()).toBe(was);
  });

  it("catches a business up on the next page load when it missed the change", async () => {
    const { acme, globexId, janeId, inGlobex } = await janeInBoth();
    await acme.world.directory.client.updateProfile(janeId, {
      firstName: "Jo",
      lastName: "Doe",
      email: TEST_OWNER.email,
      phone: "",
      timezone: "",
      language: "",
    });
    const session = (
      await acme.request("GET", "/api/auth/session", undefined, { "x-freshbos-business": globexId })
    ).json;
    expect(session.user.firstName).toBe("Jo");
    expect(inGlobex().first_name).toBe("Jo");
  });
});

describe("a tab on a business that's gone or was left (#748)", { timeout: 60_000 }, () => {
  it("moves to a business the person belongs to, and signs in there", async () => {
    const { acme, globex, globexId } = await install();
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "employee",
    });
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    expect((await acme.request("POST", `/api/businesses/${globexId}/leave`, {})).status).toBe(200);
    const tab = { "x-freshbos-business": globexId };
    const session = await acme.request("GET", "/api/auth/session", undefined, tab);
    expect(session.json).toMatchObject({ authenticated: true, role: "owner" });
    expect(session.headers.get("x-freshbos-business-switched")).toBe("");
    // Signing in from that tab opens Acme instead of "This account is disabled".
    acme.setCookie("");
    const login = await acme.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
      { ...ip(), ...ORIGIN, ...tab },
    );
    expect(login.status, JSON.stringify(login.json)).toBe(200);
    expect(login.json.switchBusiness).toMatch(/^biz_/);
  });

  it("takes someone who isn't in business #1 to their own business", async () => {
    const { acme, globexId } = await install();
    acme.setCookie("");
    const login = await acme.request(
      "POST",
      "/api/auth/login",
      { identifier: GLOBEX_OWNER.email, password: GLOBEX_OWNER.password },
      { ...ip(), ...ORIGIN },
    );
    expect(login.status).toBe(200);
    const signedIn = acme
      .getCookie()
      .replace(/freshbos_business=[^;]+/, "freshbos_business=biz_0000000000");
    const session = await acme.request("GET", "/api/auth/session", undefined, { Cookie: signedIn });
    expect(session.json).toMatchObject({ authenticated: true, businessId: globexId });
    expect(session.headers.get("x-freshbos-business-switched")).toBe(globexId);
    // The business list answers without a business named, too.
    const bare = signedIn.replace(/;?\s*freshbos_business=[^;]+/, "");
    const list = await acme.request("GET", "/api/businesses", undefined, { Cookie: bare });
    expect(list.status).toBe(200);
    expect(list.json.data.map((b: any) => b.name)).toEqual(["Globex Ltd."]);
  });
});
