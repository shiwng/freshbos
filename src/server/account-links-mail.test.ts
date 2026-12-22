/**
 * Account emails (password reset, invite and set-password links, sign-in email confirmation and
 * change) act on a login across the whole install, so they only go through mail that a business
 * can't read when the login isn't that business's alone. See docs/multiple-businesses.md.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { configureEmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
type Sent = { key: string; to: string[]; subject: string; text: string };
let sent: Sent[] = [];

afterEach(() => {
  while (apps.length) apps.pop()!.close();
  configureEmailBinding(null);
  vi.unstubAllGlobals();
  sent = [];
});

/** Resend's API, faked: every email, with the API key it was sent with (whose account sees it). */
function fakeResend() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) !== "https://api.resend.com/emails") throw new Error(`Unexpected ${url}`);
      const body = JSON.parse(String(init?.body ?? "{}"));
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      sent.push({
        key: auth.replace(/^Bearer /, ""),
        to: body.to,
        subject: body.subject,
        text: body.text,
      });
      return new Response(JSON.stringify({ id: `m${sent.length}` }), { status: 200 });
    }),
  );
}

/**
 * The business's own Resend account, saved by its owner `ownerEmail`: whoever set it up reads
 * everything sent through it.
 */
const ownMail = (app: App, key: string, from: string, ownerEmail: string) =>
  writeSettingsSection(app.db, "emails", {
    provider: "resend",
    apiKey: key,
    smtpFrom: from,
    transportChangedByRole: "owner",
    transportChangedByUserId: app.world.directory.service.findUserByEmail(ownerEmail)!.userId,
  });

const INSTALL_MAIL = {
  vars: {
    EMAIL_PROVIDER: "resend",
    EMAIL_API_KEY: "re_install",
    EMAIL_FROM: "books@example.com",
  },
};

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });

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

/** Jane owns Acme; Sam owns Globex. Each business has its own Resend account. */
async function install(env: Parameters<typeof createTestApp>[0] = {}) {
  const deferred: Promise<unknown>[] = [];
  const acme = createTestApp(env, { defer: (p) => void deferred.push(p) });
  apps.push(acme);
  await setUp(acme, TEST_OWNER, "Acme Inc.");
  const globex = createSecondBusiness(acme, "Globex Ltd.", env);
  apps.push(globex);
  await setUp(globex, SAM, "Globex Ltd.");
  fakeResend();
  ownMail(acme, "re_acme", "books@acme.example.com", TEST_OWNER.email);
  ownMail(globex, "re_globex", "books@globex.example.com", SAM.email);
  const settle = async () => {
    await Promise.all(deferred.splice(0));
    await new Promise((r) => setTimeout(r, 20));
  };
  return { acme, globex, globexId: globex.businessId!, settle };
}

const linkIn = (mail: Sent | undefined, param: string) =>
  mail ? decodeURIComponent(new RegExp(`${param}=([^&\\s]+)`).exec(mail.text)?.[1] ?? "") : "";

describe("account links and a business's own mail", { timeout: 60_000 }, () => {
  it("a single business's owner resets their password through its own mail, as before", async () => {
    const deferred: Promise<unknown>[] = [];
    const acme = createTestApp({}, { defer: (p) => void deferred.push(p) });
    apps.push(acme);
    await setUp(acme, TEST_OWNER, "Acme Inc.");
    fakeResend();
    ownMail(acme, "re_acme", "books@acme.example.com", TEST_OWNER.email);
    acme.setCookie("");
    const res = await acme.request(
      "POST",
      "/api/auth/forgot-password",
      { email: TEST_OWNER.email },
      ip(),
    );
    expect(res.status).toBe(200);
    await Promise.all(deferred.splice(0));
    const mail = sent.find((m) => m.text.includes("reset="));
    expect(mail?.key).toBe("re_acme");
    expect(mail?.to).toEqual([TEST_OWNER.email]);
  });

  it("never sends a reset for someone only invited here through this business's mail", async () => {
    const { acme, globex, settle } = await install();
    // Globex invites Jane, who owns Acme. She hasn't accepted.
    const invited = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    expect(invited.status).toBe(201);
    sent = [];
    globex.setCookie("");
    const res = await globex.request(
      "POST",
      "/api/auth/forgot-password",
      { email: TEST_OWNER.email },
      ip(),
    );
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      ok: true,
      message: "If an account exists for that address, a reset link has been emailed.",
    });
    await settle();
    // Nothing through Globex's account; the link went through Acme's, where Jane is the owner.
    expect(sent.filter((m) => m.key === "re_globex")).toEqual([]);
    const mail = sent.find((m) => m.text.includes("reset="));
    expect(mail?.key).toBe("re_acme");
    // That link signs her in to Acme.
    acme.setCookie("");
    const reset = await acme.request("POST", "/api/auth/reset-password", {
      token: linkIn(mail, "reset"),
      password: "a-brand-new-password-42",
    });
    expect(reset.status, JSON.stringify(reset.json)).toBe(200);
    expect(reset.json.user.role).toBe("owner");
  });

  it("a reset link used in a business the person is only invited to doesn't join it", async () => {
    const { acme, globex, globexId } = await install();
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    const jane = acme.world.directory.service.findUserByEmail(TEST_OWNER.email)!.userId;
    const { token } = acme.world.directory.service.createUserToken(jane, "reset");
    globex.setCookie("");
    const res = await globex.request("POST", "/api/auth/reset-password", {
      token,
      password: "a-brand-new-password-42",
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.authenticated).toBe(false);
    expect(globex.getCookie()).not.toContain("freshbos_session");
    const status = acme.world.directory.service
      .listBusinessesOf(jane)
      .find((b) => b.businessId === globexId)?.status;
    expect(status).toBe("invited");
  });

  it("uses the install's own email for a login shared by businesses", async () => {
    const { globex, settle } = await install(INSTALL_MAIL);
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    sent = [];
    globex.setCookie("");
    await globex.request("POST", "/api/auth/forgot-password", { email: TEST_OWNER.email }, ip());
    await settle();
    const resets = sent.filter((m) => m.text.includes("reset="));
    expect(resets.map((m) => m.key)).toEqual(["re_install"]);
  });

  it("sends nothing when no mail may carry the link, answering the same", async () => {
    const { acme, globex, globexId, settle } = await install();
    // Bob: a contractor in both businesses, owner of neither.
    const added = await acme.request("POST", "/api/team-members", {
      firstName: "Bob",
      email: "bob@example.com",
      role: "contractor",
    });
    expect(added.status, JSON.stringify(added.json)).toBe(201);
    await settle();
    // A new login: its invite goes through Acme's mail, as before.
    const invite = sent.find((m) => m.to.includes("bob@example.com") && m.text.includes("reset="));
    expect(invite?.key).toBe("re_acme");
    acme.setCookie("");
    const joined = await acme.request("POST", "/api/auth/reset-password", {
      token: linkIn(invite, "reset"),
      password: "bobs-own-password-1",
    });
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    expect(
      (
        await globex.request("POST", "/api/team-members", {
          firstName: "Bob",
          email: "bob@example.com",
          role: "contractor",
        })
      ).status,
    ).toBe(201);
    acme.verifySignInEmail("bob@example.com");
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    sent = [];
    acme.setCookie("");
    const res = await acme.request(
      "POST",
      "/api/auth/forgot-password",
      { email: "bob@example.com" },
      ip(),
    );
    expect(res.status).toBe(200);
    expect(res.json.message).toBe(
      "If an account exists for that address, a reset link has been emailed.",
    );
    await settle();
    expect(sent.filter((m) => m.text.includes("reset="))).toEqual([]);
  });

  it("a team reset for a shared login is refused, one for a login that's only here is sent", async () => {
    const { globex, settle } = await install();
    await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "admin",
    });
    const jane = await globex.request("GET", `/api/team-members/${TEST_OWNER.email}`);
    const refused = await globex.request(
      "POST",
      `/api/team-members/${jane.json.data.sourceId}/reset-password`,
      {},
    );
    expect(refused.status).toBe(400);
    // Lee joins Globex only, from an emailed invite.
    const lee = await globex.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "contractor",
    });
    await settle();
    const invite = sent.find((m) => m.to.includes("lee@example.com"));
    expect(invite?.key).toBe("re_globex");
    const sam = globex.getCookie();
    globex.setCookie("");
    expect(
      (
        await globex.request("POST", "/api/auth/reset-password", {
          token: linkIn(invite, "reset"),
          password: "lees-own-password-1",
        })
      ).status,
    ).toBe(200);
    globex.setCookie(sam);
    sent = [];
    const reset = await globex.request(
      "POST",
      `/api/team-members/${lee.json.data.sourceId}/reset-password`,
      {},
    );
    expect(reset.status, JSON.stringify(reset.json)).toBe(200);
    expect(sent.filter((m) => m.text.includes("reset=")).map((m) => m.key)).toEqual(["re_globex"]);
  });
});

describe("a shared login's links and the mail of one business", { timeout: 60_000 }, () => {
  /** Jane (Acme's owner) joins Globex as a contractor: her login now opens both. */
  async function janeInGlobex(env: Parameters<typeof createTestApp>[0] = {}) {
    const world = await install(env);
    const { acme, globex, globexId } = world;
    const invited = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    expect(invited.status, JSON.stringify(invited.json)).toBe(201);
    acme.verifySignInEmail(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    const jane = acme.world.directory.service.findUserByEmail(TEST_OWNER.email)!.userId;
    return { ...world, jane };
  }

  async function forgot(app: App, email: string) {
    app.setCookie("");
    const res = await app.request("POST", "/api/auth/forgot-password", { email }, ip());
    expect(res.status).toBe(200);
  }

  it("a co-owner made by another owner gets no reset link through that business's mail", async () => {
    const { acme, globex, jane, settle } = await janeInGlobex();
    // Sam makes Jane an Owner of Globex too. Globex's mail is Sam's.
    const made = await globex.request("PUT", `/api/team-members/${jane}`, {
      role: "owner",
      password: SAM.password,
    });
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    sent = [];
    await forgot(globex, TEST_OWNER.email);
    await settle();
    expect(sent.filter((m) => m.key === "re_globex")).toEqual([]);
    // Her link goes through the mail of Acme, which she owns alone and set up herself.
    const resets = sent.filter((m) => m.text.includes("reset="));
    expect(resets.map((m) => m.key)).toEqual(["re_acme"]);
    // Once Acme has a second owner, its mail stops carrying it as well.
    const lee = await acme.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "owner",
      password: TEST_OWNER.password,
    });
    expect(lee.status, JSON.stringify(lee.json)).toBe(201);
    await settle();
    const leeInvite = sent.find((m) => m.to.includes("lee@example.com"));
    acme.setCookie("");
    expect(
      (
        await acme.request("POST", "/api/auth/reset-password", {
          token: linkIn(leeInvite, "reset"),
          password: "lees-own-password-1",
        })
      ).status,
    ).toBe(200);
    sent = [];
    await forgot(globex, TEST_OWNER.email);
    await settle();
    expect(sent.filter((m) => m.text.includes("reset="))).toEqual([]);
  });

  it("an owner's reset goes through a business's mail only if they saved its setup", async () => {
    const { acme, globex, jane, settle } = await janeInGlobex();
    expect(
      (
        await globex.request("PUT", `/api/team-members/${jane}`, {
          role: "owner",
          password: SAM.password,
        })
      ).status,
    ).toBe(200);
    // Jane makes Sam an Admin: she is Globex's only owner, but its mail setup is still Sam's.
    const sam = globex.world.directory.service.findUserByEmail(SAM.email)!.userId;
    globex.setCookie(acme.getCookie());
    const demoted = await globex.request("PUT", `/api/team-members/${sam}`, {
      role: "admin",
      password: TEST_OWNER.password,
    });
    expect(demoted.status, JSON.stringify(demoted.json)).toBe(200);
    sent = [];
    await forgot(globex, TEST_OWNER.email);
    await settle();
    expect(sent.filter((m) => m.key === "re_globex")).toEqual([]);
  });

  it("a membership suspended in another business still makes the login shared", async () => {
    const { acme, globex, globexId, settle } = await install();
    // Bob: a manager in Acme (a new login, from Acme's invite), then a contractor in Globex.
    const added = await acme.request("POST", "/api/team-members", {
      firstName: "Bob",
      email: "bob@example.com",
      role: "manager",
    });
    expect(added.status, JSON.stringify(added.json)).toBe(201);
    await settle();
    const invite = sent.find((m) => m.to.includes("bob@example.com") && m.text.includes("reset="));
    const owner = acme.getCookie();
    acme.setCookie("");
    expect(
      (
        await acme.request("POST", "/api/auth/reset-password", {
          token: linkIn(invite, "reset"),
          password: "bobs-own-password-1",
        })
      ).status,
    ).toBe(200);
    const bob = await globex.request("POST", "/api/team-members", {
      firstName: "Bob",
      email: "bob@example.com",
      role: "contractor",
    });
    expect(bob.status).toBe(201);
    acme.verifySignInEmail("bob@example.com");
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    // Acme suspends Bob; he could be brought back with his role there.
    acme.setCookie(owner);
    expect(
      (
        await acme.request("PUT", `/api/team-members/${added.json.data.sourceId}`, {
          status: "Suspended",
        })
      ).status,
    ).toBe(200);
    // Globex's "Send password reset" may not go through Globex's own mail.
    sent = [];
    const reset = await globex.request(
      "POST",
      `/api/team-members/${bob.json.data.sourceId}/reset-password`,
      {},
    );
    expect(reset.status).toBe(400);
    await settle();
    expect(sent.filter((m) => m.key === "re_globex")).toEqual([]);
  });
});

describe("what using a reset link confirms", { timeout: 60_000 }, () => {
  const ACME_ID = (app: App) =>
    app.world.directory.service.registerBusiness("primary", "").businessId;

  it("a reset link confirms the address it was sent to, not a newer one", async () => {
    const { acme, globex } = await install(INSTALL_MAIL);
    const dir = acme.world.directory.service;
    const sam = dir.findUserByEmail(SAM.email)!.userId;
    // A reset link emailed by the install to Sam's address of now...
    const { token } = dir.createUserToken(sam, "reset", "install");
    // ...then a sign-in email change, confirmed through Globex's own mail.
    const change = dir.startEmailChange(sam, "new.hire@example.com", globex.businessId!);
    expect(change).toBeTruthy();
    expect(dir.confirmEmailChange(change!.token)?.newEmail).toBe("new.hire@example.com");
    // The old link no longer works, and never vouches for the new address to the install.
    expect(dir.consumeUserToken(token)).toBeNull();
    expect(dir.isEmailVerified(sam, ACME_ID(acme))).toBe(false);
    // Even when it is used before the change lands, it confirms only the address it went to.
    const second = dir.createUserToken(sam, "reset", "install");
    const again = dir.startEmailChange(sam, "other.hire@example.com", globex.businessId!);
    dir.consumeUserToken(second.token);
    expect(dir.confirmEmailChange(again!.token)?.newEmail).toBe("other.hire@example.com");
    expect(dir.isEmailVerified(sam, ACME_ID(acme))).toBe(false);
  });

  it("a password set through one business's own mail drops earlier confirmations", async () => {
    const { acme, globex, settle } = await install();
    // Lee: only in Globex, with an address the install confirmed.
    const lee = await globex.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "contractor",
    });
    expect(lee.status).toBe(201);
    await settle();
    const invite = sent.find((m) => m.to.includes("lee@example.com"));
    const sam = globex.getCookie();
    globex.setCookie("");
    expect(
      (
        await globex.request("POST", "/api/auth/reset-password", {
          token: linkIn(invite, "reset"),
          password: "lees-own-password-1",
        })
      ).status,
    ).toBe(200);
    globex.verifySignInEmail("lee@example.com");
    const dir = globex.world.directory.service;
    const leeId = dir.findUserByEmail("lee@example.com")!.userId;
    expect(dir.isEmailVerified(leeId, ACME_ID(acme))).toBe(true);
    // Sam sends Lee a reset through Globex's own mail, which he reads, and sets the password.
    globex.setCookie(sam);
    sent = [];
    expect(
      (
        await globex.request(
          "POST",
          `/api/team-members/${lee.json.data.sourceId}/reset-password`,
          {},
        )
      ).status,
    ).toBe(200);
    await settle();
    const reset = sent.find((m) => m.text.includes("reset="));
    expect(reset?.key).toBe("re_globex");
    globex.setCookie("");
    expect(
      (
        await globex.request("POST", "/api/auth/reset-password", {
          token: linkIn(reset, "reset"),
          password: "known-to-globex-1",
        })
      ).status,
    ).toBe(200);
    // That no longer counts as the install's proof: Acme's invite to Lee can't be accepted on it.
    expect(dir.isEmailVerified(leeId, ACME_ID(acme))).toBe(false);
    expect(dir.isEmailVerified(leeId, globex.businessId!)).toBe(true);
  });
});

describe("only owners change where a business's email goes", { timeout: 60_000 }, () => {
  it("an admin can't change the mail transport, but can edit the rest", async () => {
    const t = createTestApp();
    apps.push(t);
    await setUp(t, TEST_OWNER, "Acme Inc.");
    const added = await t.request("POST", "/api/team-members", {
      firstName: "Ada",
      email: "ada@example.com",
      role: "admin",
    });
    expect(added.status, JSON.stringify(added.json)).toBe(201);
    const invite = new URL(added.json.inviteUrl).searchParams.get("reset")!;
    t.setCookie("");
    const accepted = await t.request("POST", "/api/auth/reset-password", {
      token: invite,
      password: "Admin-Pw-123456!",
    });
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
    for (const change of [
      { provider: "resend", apiKey: "re_admins_own" },
      { apiKey: "re_admins_own" },
      { smtpHost: "smtp.example.net" },
      { smtpUser: "ada" },
      { smtpPass: "secret" },
      { smtpPort: "2525" },
      { smtpFrom: "books@example.net" },
    ]) {
      const res = await t.request("PUT", "/api/settings/emails", change);
      expect(res.status, JSON.stringify(change)).toBe(403);
    }
    // The page saves the whole section: unchanged transport fields, new templates and sender text.
    const current = await t.request("GET", "/api/settings");
    const em = current.json.emails;
    const ok = await t.request("PUT", "/api/settings/emails", {
      provider: em.provider ?? "smtp",
      smtpHost: em.smtpHost ?? "",
      smtpPort: em.smtpPort ?? "",
      smtpUser: em.smtpUser ?? "",
      smtpPass: "",
      apiKey: "",
      smtpFrom: em.smtpFrom ?? "",
      replyToEmail: "help@example.com",
      emailSignature: "The Acme team",
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
  });
});

describe("email transport saver tracking (#953)", { timeout: 60_000 }, () => {
  it("records role and user id when an owner saves sending fields, and preserves the first owner on non-transport edits", async () => {
    const t = createTestApp();
    apps.push(t);
    await setUp(t, TEST_OWNER, "Acme Inc.");
    const ownerA = (await t.request("GET", "/api/auth/session")).json.user.sourceId as string;

    // Fresh install with no email configured: nothing to review.
    const initial = await t.request("GET", "/api/settings");
    expect(initial.json.emails.transportNeedsOwnerReview).toBe(false);

    // Saving non-transport fields before email is configured doesn't prematurely stamp a saver.
    const sigOnly = await t.request("PUT", "/api/settings/emails", { emailSignature: "Thanks" });
    expect(sigOnly.status).toBe(200);
    expect(sigOnly.json.data.transportChangedByRole).toBeUndefined();

    // Saving sending fields records owner + user id.
    const saved = await t.request("PUT", "/api/settings/emails", {
      provider: "resend",
      apiKey: "re_acme_owner",
      smtpFrom: "books@acme.example.com",
      password: TEST_OWNER.password,
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.data.transportChangedByRole).toBe("owner");
    expect(saved.json.data.transportChangedByUserId).toBe(ownerA);
    expect(saved.json.data.transportNeedsOwnerReview).toBe(false);

    // Invite a second owner: non-transport edits keep Owner A as the last transport saver.
    fakeResend();
    const coOwner = await t.request("POST", "/api/team-members", {
      firstName: "Morgan",
      email: "morgan@acme.example.com",
      role: "owner",
      password: TEST_OWNER.password,
    });
    expect(coOwner.status, JSON.stringify(coOwner.json)).toBe(201);
    const ownerB = coOwner.json.data.userSourceId as string;
    const invite = sent.find((m) => m.to.includes("morgan@acme.example.com"));
    expect(invite?.key).toBe("re_acme_owner");
    t.setCookie("");
    const accepted = await t.request("POST", "/api/auth/reset-password", {
      token: linkIn(invite, "reset"),
      password: "CoOwner-Pw-123456!",
    });
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);

    const sigEdit = await t.request("PUT", "/api/settings/emails", { emailSignature: "Regards" });
    expect(sigEdit.status).toBe(200);
    expect(sigEdit.json.data.transportChangedByUserId).toBe(ownerA);

    // Changing a sending field updates transportChangedByUserId to Owner B.
    const fromEdit = await t.request("PUT", "/api/settings/emails", {
      smtpFrom: "billing@acme.example.com",
      password: "CoOwner-Pw-123456!",
    });
    expect(fromEdit.status).toBe(200);
    expect(fromEdit.json.data.transportChangedByRole).toBe("owner");
    expect(fromEdit.json.data.transportChangedByUserId).toBe(ownerB);
  });

  it("treats pre-existing setups as unknown, skips business mail for owners until confirmed, and still emails non-owners", async () => {
    const deferred: Promise<unknown>[] = [];
    const acme = createTestApp({}, { defer: (p) => void deferred.push(p) });
    apps.push(acme);
    await setUp(acme, TEST_OWNER, "Acme Inc.");
    const ownerCookie = acme.getCookie();
    const ownerId = (await acme.request("GET", "/api/auth/session")).json.user.sourceId as string;
    fakeResend();

    // Legacy setup saved before #953: no transportChangedByRole recorded.
    writeSettingsSection(acme.db, "emails", {
      provider: "resend",
      apiKey: "re_legacy",
      smtpFrom: "books@acme.example.com",
    });

    const before = await acme.request("GET", "/api/settings");
    expect(before.json.emails.transportNeedsOwnerReview).toBe(true);
    const sectionBefore = await acme.request("GET", "/api/settings/emails");
    expect(sectionBefore.json.transportNeedsOwnerReview).toBe(true);

    // A non-owner (only in this business) still gets invites / resets through the business's mail.
    const emp = await acme.request("POST", "/api/team-members", {
      firstName: "Pat",
      email: "pat@acme.example.com",
      role: "employee",
    });
    expect(emp.status, JSON.stringify(emp.json)).toBe(201);
    const empInvite = sent.find((m) => m.to.includes("pat@acme.example.com"));
    expect(empInvite?.key).toBe("re_legacy");
    acme.setCookie("");
    expect(
      (
        await acme.request("POST", "/api/auth/reset-password", {
          token: linkIn(empInvite, "reset"),
          password: "Emp-Pw-123456!",
        })
      ).status,
    ).toBe(200);

    // Owner password reset skips the unconfirmed business mail and sends nothing.
    sent = [];
    acme.setCookie("");
    const skipped = await acme.request(
      "POST",
      "/api/auth/forgot-password",
      { email: TEST_OWNER.email },
      ip(),
    );
    expect(skipped.status).toBe(200);
    await Promise.all(deferred.splice(0));
    expect(sent.filter((m) => m.text.includes("reset="))).toEqual([]);

    // Non-owner password reset still works through business mail.
    const empReset = await acme.request(
      "POST",
      "/api/auth/forgot-password",
      { email: "pat@acme.example.com" },
      ip(),
    );
    expect(empReset.status).toBe(200);
    await Promise.all(deferred.splice(0));
    expect(sent.filter((m) => m.text.includes("reset=")).map((m) => m.key)).toEqual(["re_legacy"]);

    // Owner saves Settings → Email with unchanged transport fields to confirm the legacy setup.
    acme.setCookie(ownerCookie);
    const confirmed = await acme.request("PUT", "/api/settings/emails", {
      provider: "resend",
      smtpFrom: "books@acme.example.com",
      apiKey: "",
    });
    expect(confirmed.status, JSON.stringify(confirmed.json)).toBe(200);
    expect(confirmed.json.data.transportChangedByRole).toBe("owner");
    expect(confirmed.json.data.transportChangedByUserId).toBe(ownerId);
    expect(confirmed.json.data.transportNeedsOwnerReview).toBe(false);

    const after = await acme.request("GET", "/api/settings");
    expect(after.json.emails.transportNeedsOwnerReview).toBe(false);

    // Owner password reset now goes through the confirmed business mail.
    sent = [];
    acme.setCookie("");
    const allowed = await acme.request(
      "POST",
      "/api/auth/forgot-password",
      { email: TEST_OWNER.email },
      ip(),
    );
    expect(allowed.status).toBe(200);
    await Promise.all(deferred.splice(0));
    expect(sent.filter((m) => m.text.includes("reset=")).map((m) => m.key)).toEqual(["re_legacy"]);
  });

  it("skips admin-changed business mail for owners, falls through to install mail, and refuses spoofing", async () => {
    fakeResend();

    // Env has RESEND_API_KEY (install fallback), while the business uses Postmark last changed by an admin.
    const deferred: Promise<unknown>[] = [];
    const beta = createTestApp(
      { vars: { RESEND_API_KEY: "re_install_fallback", EMAIL_FROM: "books@example.com" } },
      { defer: (p) => void deferred.push(p) },
    );
    apps.push(beta);
    await setUp(beta, TEST_OWNER, "Beta Inc.");
    const ownerId = (await beta.request("GET", "/api/auth/session")).json.user.sourceId as string;
    writeSettingsSection(beta.db, "emails", {
      provider: "postmark",
      apiKey: "pm_admin_own",
      smtpFrom: "books@beta.example.com",
      transportChangedByRole: "admin",
      transportChangedByUserId: "u-admin",
    });
    expect((await beta.request("GET", "/api/settings")).json.emails.transportNeedsOwnerReview).toBe(
      true,
    );

    // Owner forgot-password skips Beta's admin-changed Postmark and falls through to install Resend.
    sent = [];
    beta.setCookie("");
    const res = await beta.request(
      "POST",
      "/api/auth/forgot-password",
      { email: TEST_OWNER.email },
      ip(),
    );
    expect(res.status).toBe(200);
    await Promise.all(deferred.splice(0));
    expect(sent.filter((m) => m.text.includes("reset=")).map((m) => m.key)).toEqual([
      "re_install_fallback",
    ]);

    // An Admin saving non-transport fields cannot spoof transportChangedByRole: "owner".
    const gamma = createTestApp({}, { defer: (p) => void deferred.push(p) });
    apps.push(gamma);
    await setUp(gamma, TEST_OWNER, "Gamma Inc.");
    const added = await gamma.request("POST", "/api/team-members", {
      firstName: "Ada",
      email: "ada@gamma.example.com",
      role: "admin",
    });
    expect(added.status).toBe(201);
    const invite = new URL(added.json.inviteUrl).searchParams.get("reset")!;
    gamma.setCookie("");
    expect(
      (
        await gamma.request("POST", "/api/auth/reset-password", {
          token: invite,
          password: "Admin-Pw-123456!",
        })
      ).status,
    ).toBe(200);
    writeSettingsSection(gamma.db, "emails", {
      provider: "resend",
      apiKey: "re_admin_gamma",
      smtpFrom: "books@gamma.example.com",
      transportChangedByRole: "admin",
      transportChangedByUserId: "u-admin",
    });
    const spoof = await gamma.request("PUT", "/api/settings/emails", {
      provider: "resend",
      smtpFrom: "books@gamma.example.com",
      replyToEmail: "help@gamma.example.com",
      transportChangedByRole: "owner",
      transportChangedByUserId: ownerId,
    });
    expect(spoof.status, JSON.stringify(spoof.json)).toBe(200);
    expect(spoof.json.data.transportChangedByRole).toBe("admin");
    expect(spoof.json.data.transportNeedsOwnerReview).toBe(true);
  });

  it("skips relayed business mail in multi-business setups when the owned business wasn't saved by an owner", async () => {
    const { acme, globex, settle } = await install();
    // Globex invites Jane (owner of Acme).
    expect(
      (
        await globex.request("POST", "/api/team-members", {
          firstName: "Jane",
          email: TEST_OWNER.email,
          role: "contractor",
        })
      ).status,
    ).toBe(201);
    // Acme's sending setup was last changed by an admin.
    writeSettingsSection(acme.db, "emails", {
      provider: "resend",
      apiKey: "re_acme_admin",
      smtpFrom: "books@acme.example.com",
      transportChangedByRole: "admin",
    });
    sent = [];
    globex.setCookie("");
    const res = await globex.request(
      "POST",
      "/api/auth/forgot-password",
      { email: TEST_OWNER.email },
      ip(),
    );
    expect(res.status).toBe(200);
    await settle();
    expect(sent.filter((m) => m.text.includes("reset="))).toEqual([]);
  });

  it("does not ask for owner review when mail goes through Cloudflare Email Service", async () => {
    const t = createTestApp();
    apps.push(t);
    await setUp(t, TEST_OWNER, "Acme Inc.");
    configureEmailBinding({
      send: vi.fn(async () => ({ messageId: "<m1@example.com>" })),
    });
    writeSettingsSection(t.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "books@acme.example.com",
    });
    const settings = await t.request("GET", "/api/settings");
    expect(settings.json.emails.configured).toBe(true);
    expect(settings.json.emails.transportNeedsOwnerReview).toBe(false);
  });
});

describe("where a sign-in email was confirmed", { timeout: 60_000 }, () => {
  it("an address confirmed through one business's mail doesn't join another", async () => {
    const { acme, globex, settle } = await install();
    const PW = SAM.password;
    // Sam changes his sign-in email; the link goes through Globex's mail, which he reads.
    const changed = await globex.request("PUT", "/api/auth/profile", {
      email: "accountant@example.com",
      currentPassword: PW,
    });
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    const mail = sent.find((m) => m.text.includes("verify="));
    expect(mail?.key).toBe("re_globex");
    const verified = await globex.request("POST", "/api/auth/verify-email", {
      token: linkIn(mail, "verify"),
    });
    expect(verified.json.emailChanged).toBe(true);
    // Acme invites its accountant by that address.
    const invited = await acme.request("POST", "/api/team-members", {
      firstName: "Acct",
      email: "accountant@example.com",
      role: "admin",
    });
    expect(invited.status, JSON.stringify(invited.json)).toBe(201);
    // Sam, signed in on Globex, tries to accept: he must confirm through Acme's mail first.
    const acmeId = acme.world.directory.service.registerBusiness("primary", "").businessId;
    acme.setCookie(globex.getCookie());
    sent = [];
    const accept = await acme.request("POST", `/api/businesses/${acmeId}/accept`, {});
    expect(accept.status, JSON.stringify(accept.json)).toBe(403);
    expect(accept.json.code).toBe("verify_email");
    await settle();
    const confirm = sent.find((m) => m.text.includes("verify="));
    expect(confirm?.key).toBe("re_acme");
    expect(confirm?.to).toEqual(["accountant@example.com"]);
    // Once confirmed through Acme's mail (the real inbox), accepting works.
    expect(
      (await acme.request("POST", "/api/auth/verify-email", { token: linkIn(confirm, "verify") }))
        .status,
    ).toBe(200);
    const again = await acme.request("POST", `/api/businesses/${acmeId}/accept`, {});
    expect(again.status, JSON.stringify(again.json)).toBe(200);
  });
});

describe("invites don't tell whether someone already has a login", { timeout: 60_000 }, () => {
  it("answers the same for a new and an existing login, with the name typed", async () => {
    const { acme } = await install();
    const fresh = await acme.request("POST", "/api/team-members", {
      firstName: "New",
      lastName: "Person",
      email: "new@example.com",
      role: "contractor",
    });
    const existing = await acme.request("POST", "/api/team-members", {
      firstName: "Typed",
      lastName: "Name",
      email: SAM.email,
      role: "contractor",
    });
    expect(fresh.status).toBe(201);
    expect(existing.status).toBe(201);
    expect(Object.keys(existing.json).sort()).toEqual(Object.keys(fresh.json).sort());
    expect(existing.json.existingAccount).toBeUndefined();
    expect(existing.json.data.firstName).toBe("Typed");
    expect(existing.json.data.lastName).toBe("Name");
  });

  it("returns the exact same copyable invite link shape and neutral token check for new and existing logins (#954)", async () => {
    // Email unconfigured: both invites return the copy-link fallback.
    const acme = createTestApp({ production: true });
    apps.push(acme);
    await setUp(acme, TEST_OWNER, "Acme Inc.");
    const globex = createSecondBusiness(acme, "Globex Ltd.", { production: true });
    apps.push(globex);
    await setUp(globex, SAM, "Globex Ltd.");
    const globexId = globex.businessId!;

    const fresh = await globex.request("POST", "/api/team-members", {
      firstName: "Typed",
      lastName: "Person",
      email: "new@example.com",
      role: "contractor",
    });
    const existing = await globex.request("POST", "/api/team-members", {
      firstName: "Typed",
      lastName: "Person",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    expect(fresh.status).toBe(201);
    expect(existing.status).toBe(201);
    expect(Object.keys(existing.json).sort()).toEqual(Object.keys(fresh.json).sort());
    expect(existing.json.emailSent).toBe(false);
    expect(fresh.json.emailSent).toBe(false);
    expect(existing.json.emailError).toBe(fresh.json.emailError);

    const freshUrl = new URL(fresh.json.inviteUrl as string);
    const existingUrl = new URL(existing.json.inviteUrl as string);
    expect(existingUrl.pathname).toBe("/login");
    expect(freshUrl.pathname).toBe("/login");
    expect([...existingUrl.searchParams.keys()].sort()).toEqual(
      [...freshUrl.searchParams.keys()].sort(),
    );
    expect(existingUrl.searchParams.get("invite")).toBe("1");
    expect(freshUrl.searchParams.get("invite")).toBe("1");
    expect(existingUrl.searchParams.get("business")).toBe(globexId);
    expect(freshUrl.searchParams.get("business")).toBe(globexId);

    const freshToken = freshUrl.searchParams.get("reset")!;
    const existingToken = existingUrl.searchParams.get("reset")!;
    expect(existingToken.length).toBe(freshToken.length);

    // checkResetToken returns the exact same neutral shape for both (no account-existence oracle).
    const there = { "x-freshbos-business": globexId };
    acme.setCookie("");
    const checkFresh = await acme.request(
      "GET",
      `/api/auth/reset-password?token=${encodeURIComponent(freshToken)}`,
      undefined,
      there,
    );
    const checkExisting = await acme.request(
      "GET",
      `/api/auth/reset-password?token=${encodeURIComponent(existingToken)}`,
      undefined,
      there,
    );
    expect(checkFresh.status).toBe(200);
    expect(checkExisting.status).toBe(200);
    expect(Object.keys(checkExisting.json).sort()).toEqual(Object.keys(checkFresh.json).sort());
    expect(checkFresh.json).toEqual({
      ok: true,
      valid: true,
      purpose: "invite",
      email: "new@example.com",
      firstName: "Typed",
      business: "Globex Ltd.",
    });
    expect(checkExisting.json).toEqual({
      ok: true,
      valid: true,
      purpose: "invite",
      email: TEST_OWNER.email,
      firstName: "Typed",
      business: "Globex Ltd.",
    });

    // Probing from another business (Acme, where Jane IS an owner) also answers identically and
    // never reveals Jane's membership in Acme.
    const probeFresh = await acme.request(
      "GET",
      `/api/auth/reset-password?token=${encodeURIComponent(freshToken)}`,
    );
    const probeExisting = await acme.request(
      "GET",
      `/api/auth/reset-password?token=${encodeURIComponent(existingToken)}`,
    );
    expect(probeFresh.status).toBe(200);
    expect(probeExisting.status).toBe(200);
    expect(probeExisting.json).toEqual(probeFresh.json);
    expect(probeExisting.json).toMatchObject({
      purpose: "invite",
      email: "",
      firstName: "",
      business: "",
    });
  });

  it("returns the same copyable invite link shape when email sending fails (#954)", async () => {
    const acme = createTestApp({ production: true });
    apps.push(acme);
    await setUp(acme, TEST_OWNER, "Acme Inc.");
    const globex = createSecondBusiness(acme, "Globex Ltd.", { production: true });
    apps.push(globex);
    await setUp(globex, SAM, "Globex Ltd.");
    configureEmailBinding({
      send: vi.fn(async () => {
        throw new Error("SMTP timeout");
      }),
    });
    writeSettingsSection(globex.db, "emails", {
      provider: "cloudflare",
      smtpFrom: "books@globex.example.com",
    });

    const fresh = await globex.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "contractor",
    });
    const existing = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    expect(fresh.status).toBe(201);
    expect(existing.status).toBe(201);
    expect(fresh.json.emailSent).toBe(false);
    expect(existing.json.emailSent).toBe(false);
    expect(existing.json.emailError).toBe(fresh.json.emailError);
    expect(existing.json.inviteUrl).toMatch(/\/login\?reset=[^&]+&invite=1&business=biz_/);
    expect(fresh.json.inviteUrl).toMatch(/\/login\?reset=[^&]+&invite=1&business=biz_/);
  });

  it("completes the unified invite link for both a brand-new login and an existing login, preserving password and email-confirmation rules (#954)", async () => {
    const acme = createTestApp({ production: true });
    apps.push(acme);
    await setUp(acme, TEST_OWNER, "Acme Inc.");
    const globex = createSecondBusiness(acme, "Globex Ltd.", { production: true });
    apps.push(globex);
    await setUp(globex, SAM, "Globex Ltd.");
    const globexId = globex.businessId!;
    const inGlobex = { "x-freshbos-business": globexId, Origin: "https://books.example.com" };

    // 1. Brand-new user sets password and joins.
    const freshInvite = await globex.request("POST", "/api/team-members", {
      firstName: "Lee",
      email: "lee@example.com",
      role: "contractor",
    });
    const freshToken = new URL(freshInvite.json.inviteUrl as string).searchParams.get("reset")!;
    acme.setCookie("");
    const freshJoined = await acme.request(
      "POST",
      "/api/auth/reset-password",
      { token: freshToken, password: "Lees-new-password-1!" },
      { ...ip(), ...inGlobex },
    );
    expect(freshJoined.status, JSON.stringify(freshJoined.json)).toBe(200);
    expect(freshJoined.json.authenticated).toBe(true);
    expect(freshJoined.json.user.status).toBe("Active");
    // Token is consumed: checking or reusing fails cleanly.
    expect(
      (
        await acme.request(
          "GET",
          `/api/auth/reset-password?token=${encodeURIComponent(freshToken)}`,
          undefined,
          inGlobex,
        )
      ).status,
    ).toBe(400);

    // 2. Existing user (Jane, unconfirmed email) invited via copy-link fallback:
    const existingInvite = await globex.request("POST", "/api/team-members", {
      firstName: "WrongName",
      lastName: "Typed",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    const existingToken = new URL(existingInvite.json.inviteUrl as string).searchParams.get(
      "reset",
    )!;

    // 2a. Trying to set a password via the invite link fails (400) and does NOT consume the token
    // or change Jane's password.
    acme.setCookie("");
    const pwAttempt = await acme.request(
      "POST",
      "/api/auth/reset-password",
      { token: existingToken, password: "Attacker-password-1!" },
      { ...ip(), ...inGlobex },
    );
    expect(pwAttempt.status).toBe(400);
    // Token is still valid for checkResetToken.
    expect(
      (
        await acme.request(
          "GET",
          `/api/auth/reset-password?token=${encodeURIComponent(existingToken)}`,
          undefined,
          inGlobex,
        )
      ).status,
    ).toBe(200);

    // 2b. Copy-link fallback never bypasses #951 email confirmation: signing in while unconfirmed
    // opens Jane's existing business (Acme) and leaves Globex invited.
    acme.setCookie("");
    const unconfirmedLogin = await acme.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password, inviteToken: existingToken },
      { ...ip(), ...inGlobex },
    );
    expect(unconfirmedLogin.status, JSON.stringify(unconfirmedLogin.json)).toBe(200);
    expect(unconfirmedLogin.json.switchBusiness).not.toBe(globexId);
    expect((await acme.request("GET", "/api/resources/projects", undefined, inGlobex)).status).toBe(
      403,
    );

    // 2c. Once Jane's email IS confirmed, signing in with the link accepts the invite cleanly
    // without changing her password, adopts her own name, and consumes the token.
    acme.verifySignInEmail(TEST_OWNER.email);
    acme.setCookie("");
    const confirmedLogin = await acme.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password, inviteToken: existingToken },
      { ...ip(), ...inGlobex },
    );
    expect(confirmedLogin.status, JSON.stringify(confirmedLogin.json)).toBe(200);
    expect(confirmedLogin.json.authenticated).toBe(true);
    expect(confirmedLogin.json.user).toMatchObject({
      email: TEST_OWNER.email,
      firstName: TEST_OWNER.firstName,
      lastName: TEST_OWNER.lastName,
      role: "contractor",
      status: "Active",
    });
    // Token is now revoked/consumed.
    expect(
      (
        await acme.request(
          "GET",
          `/api/auth/reset-password?token=${encodeURIComponent(existingToken)}`,
          undefined,
          inGlobex,
        )
      ).status,
    ).toBe(400);
    // Existing password still works in Acme too.
    acme.setCookie("");
    const stillWorks = await acme.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
      { ...ip(), Origin: "https://books.example.com" },
    );
    expect(stillWorks.status).toBe(200);
  });

  it("confirms an existing login's email when signing in via an emailed invite link from the inviting business (#954)", async () => {
    const { acme, globex, globexId } = await install();
    const inGlobex = { "x-freshbos-business": globexId, Origin: "https://books.example.com" };
    sent = [];
    const invited = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    expect(invited.status).toBe(201);
    const mail = sent.find((m) => m.to.includes(TEST_OWNER.email));
    expect(mail?.key).toBe("re_globex");
    const token = linkIn(mail, "reset");
    expect(token).toBeTruthy();

    // Wrong password never confirms email or consumes the token.
    acme.setCookie("");
    expect(
      (
        await acme.request(
          "POST",
          "/api/auth/login",
          { identifier: TEST_OWNER.email, password: "wrong-password-1", inviteToken: token },
          { ...ip(), ...inGlobex },
        )
      ).status,
    ).toBe(401);

    // Right password + emailed invite token confirms email for Globex and joins immediately.
    acme.setCookie("");
    const joined = await acme.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password, inviteToken: token },
      { ...ip(), ...inGlobex },
    );
    expect(joined.status, JSON.stringify(joined.json)).toBe(200);
    expect(joined.json.authenticated).toBe(true);
    expect(joined.json.user.role).toBe("contractor");
    // Token is consumed.
    expect(
      (
        await acme.request(
          "GET",
          `/api/auth/reset-password?token=${encodeURIComponent(token)}`,
          undefined,
          inGlobex,
        )
      ).status,
    ).toBe(400);
  });

  it("invalidates invite tokens when expired, declined, deleted, suspended, or replaced, without clobbering other businesses (#954)", async () => {
    const acme = createTestApp();
    apps.push(acme);
    await setUp(acme, TEST_OWNER, "Acme Inc.");
    const globex = createSecondBusiness(acme, "Globex Ltd.");
    apps.push(globex);
    await setUp(globex, SAM, "Globex Ltd.");
    const initech = createSecondBusiness(acme, "Initech LLC");
    apps.push(initech);
    await setUp(
      initech,
      { ...TEST_OWNER, firstName: "Pat", email: "pat@initech.example.com" },
      "Initech LLC",
    );
    const globexId = globex.businessId!;
    const initechId = initech.businessId!;
    const janeCookie = acme.getCookie();

    // Both Globex and Initech invite Jane: both tokens stay valid independently.
    const gInv = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    const iInv = await initech.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "employee",
    });
    const gToken = new URL(gInv.json.inviteUrl as string).searchParams.get("reset")!;
    const iToken = new URL(iInv.json.inviteUrl as string).searchParams.get("reset")!;
    acme.setCookie("");
    expect(
      (
        await acme.request(
          "GET",
          `/api/auth/reset-password?token=${encodeURIComponent(gToken)}`,
          undefined,
          {
            "x-freshbos-business": globexId,
          },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await acme.request(
          "GET",
          `/api/auth/reset-password?token=${encodeURIComponent(iToken)}`,
          undefined,
          {
            "x-freshbos-business": initechId,
          },
        )
      ).status,
    ).toBe(200);

    // Declining Globex invalidates Globex's token only; Initech's stays valid.
    acme.setCookie(janeCookie);
    expect((await acme.request("POST", `/api/businesses/${globexId}/decline`, {})).status).toBe(
      200,
    );
    acme.setCookie("");
    expect(
      (
        await acme.request(
          "GET",
          `/api/auth/reset-password?token=${encodeURIComponent(gToken)}`,
          undefined,
          {
            "x-freshbos-business": globexId,
          },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await acme.request(
          "GET",
          `/api/auth/reset-password?token=${encodeURIComponent(iToken)}`,
          undefined,
          {
            "x-freshbos-business": initechId,
          },
        )
      ).status,
    ).toBe(200);

    // Suspending or deleting an invited member in Initech invalidates Initech's token.
    expect(
      (
        await initech.request("PUT", `/api/team-members/${iInv.json.data.sourceId}`, {
          status: "Suspended",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await acme.request(
          "GET",
          `/api/auth/reset-password?token=${encodeURIComponent(iToken)}`,
          undefined,
          {
            "x-freshbos-business": initechId,
          },
        )
      ).status,
    ).toBe(400);

    // Expired invite token fails cleanly.
    const freshInv = await globex.request("POST", "/api/team-members", {
      firstName: "Expired",
      email: "expired@example.com",
      role: "contractor",
    });
    const expToken = new URL(freshInv.json.inviteUrl as string).searchParams.get("reset")!;
    acme.world.directory.sqlite
      .prepare("UPDATE auth_tokens SET expires_at = ? WHERE purpose = 'invite'")
      .run(new Date(Date.now() - 60_000).toISOString());
    expect(
      (
        await acme.request(
          "GET",
          `/api/auth/reset-password?token=${encodeURIComponent(expToken)}`,
          undefined,
          {
            "x-freshbos-business": globexId,
          },
        )
      ).status,
    ).toBe(400);
  });
});

describe(
  "after a password change, access in every business is reviewed",
  { timeout: 60_000 },
  () => {
    it("lists and revokes tokens from the person's other businesses", async () => {
      const { acme, globex, globexId, settle } = await install();
      await globex.request("POST", "/api/team-members", {
        firstName: "Jane",
        email: TEST_OWNER.email,
        role: "admin",
      });
      acme.verifySignInEmail(TEST_OWNER.email);
      expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(
        200,
      );
      const inG = { "x-freshbos-business": globexId };
      const tok = await acme.request("POST", "/api/auth/tokens", { name: "in globex" }, inG);
      expect(tok.status).toBe(201);
      const bearer = { authorization: `Bearer ${tok.json.token}`, ...inG };
      expect((await acme.request("GET", "/api/dashboard", undefined, bearer)).status).toBe(200);
      // Jane resets her password from Acme.
      sent = [];
      acme.setCookie("");
      await acme.request("POST", "/api/auth/forgot-password", { email: TEST_OWNER.email }, ip());
      await settle();
      const link = linkIn(
        sent.find((m) => m.text.includes("reset=")),
        "reset",
      );
      const reset = await acme.request("POST", "/api/auth/reset-password", {
        token: link,
        password: "a-brand-new-password-42",
      });
      expect(reset.status, JSON.stringify(reset.json)).toBe(200);
      await settle();
      const notice = sent.find((m) => m.subject.includes("password was changed"));
      expect(notice?.text).toContain("in globex");
      const review = await acme.request("GET", "/api/auth/access-review");
      expect(review.json.pending).toBe(true);
      expect(review.json.tokens.map((t: { name: string }) => t.name)).toEqual(["in globex"]);
      const reviewThere = await acme.request("GET", "/api/auth/access-review", undefined, inG);
      expect(reviewThere.json.pending).toBe(true);
      const revoked = await acme.request("POST", "/api/auth/access-review", { revokeAll: true });
      expect(revoked.json.revokedTokens).toBe(1);
      expect((await acme.request("GET", "/api/dashboard", undefined, bearer)).status).toBe(401);
    });

    it("a changed password asks for the review too", async () => {
      const { acme } = await install();
      const tok = await acme.request("POST", "/api/auth/tokens", { name: "script" });
      expect(tok.status).toBe(201);
      const changed = await acme.request("POST", "/api/auth/change-password", {
        currentPassword: TEST_OWNER.password,
        newPassword: "another-new-password-7",
      });
      expect(changed.status, JSON.stringify(changed.json)).toBe(200);
      const review = await acme.request("GET", "/api/auth/access-review");
      expect(review.json.pending).toBe(true);
      expect(review.json.tokens).toHaveLength(1);
    });
  },
);

describe("sign-in events go to the person's own businesses", { timeout: 60_000 }, () => {
  it("a Better Auth request naming another business records nothing there", async () => {
    const { acme, globex, globexId } = await install();
    const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
    const registered = await acme.app.request(
      "https://books.example.com/api/auth/oauth2/register",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...ip() },
        body: JSON.stringify({
          client_name: "Claude",
          redirect_uris: [CALLBACK],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      },
    );
    expect(registered.status).toBe(201);
    const clientId = ((await registered.json()) as { client_id: string }).client_id;
    const verifier = "v".repeat(43);
    const challenge = Buffer.from(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    ).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
      scope: "mcp:read mcp:write offline_access",
      resource: "https://books.example.com/api/mcp",
    });
    const authorize = await acme.request("GET", `/api/auth/oauth2/authorize?${query}`);
    const location = new URL(authorize.headers.get("location")!, "https://books.example.com");
    const before = globex.sqlite
      .prepare("SELECT COUNT(*) AS n FROM app_events WHERE type LIKE 'auth.%'")
      .get() as { n: number };
    // Jane (Acme only) consents while naming Globex.
    const consent = await acme.request(
      "POST",
      "/api/auth/oauth2/consent",
      { accept: true, oauth_query: location.search.slice(1) },
      { "x-freshbos-business": globexId },
    );
    expect(consent.status).toBe(200);
    const after = globex.sqlite
      .prepare("SELECT COUNT(*) AS n FROM app_events WHERE type LIKE 'auth.%'")
      .get() as { n: number };
    expect(after.n).toBe(before.n);
  });
});
