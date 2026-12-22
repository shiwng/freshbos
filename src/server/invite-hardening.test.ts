/**
 * Invites and member edits never touch someone else's login (#290): a business can invite an
 * existing login, but never get a link that sets its password, never change its sign-in email,
 * and never rewrite it in the directory.
 */
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { CANT_CONFIRM_EMAIL } from "./ops/auth";
import { getTeamMemberByUserId } from "./services/auth-service";
import { configureEmailBinding } from "./services/email-service";
import type { EmailBinding } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
  configureEmailBinding(null);
});

/** Sets up email (Cloudflare Email Service) for a business; returns what it sends. */
function setUpEmail(app: App) {
  const sent: Array<{ to: string[]; text: string }> = [];
  const binding: EmailBinding = {
    send: vi.fn(async (m) => {
      sent.push({ to: m.to, text: String(m.text ?? "") });
      return { messageId: `<m${sent.length}@example.com>` };
    }),
  };
  configureEmailBinding(binding);
  writeSettingsSection(app.db, "emails", { provider: "cloudflare", smtpFrom: "books@example.com" });
  return sent;
}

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

async function install({ verified = true } = {}) {
  const acme = createTestApp();
  apps.push(acme);
  await setUp(acme, TEST_OWNER, "Acme Inc.");
  if (verified) acme.verifySignInEmail(TEST_OWNER.email);
  const globex = createSecondBusiness(acme);
  apps.push(globex);
  await setUp(globex, { ...TEST_OWNER, email: "sam@globex.example.com" }, "Globex Ltd.");
  const janeId = (
    acme.sqlite.prepare("SELECT source_id FROM users WHERE email = ?").get(TEST_OWNER.email) as {
      source_id: string;
    }
  ).source_id;
  return { acme, globex, globexId: globex.businessId!, janeId };
}

/** Globex invites Jane (who signs in to Acme). Returns her member id there. */
async function inviteJane(globex: App): Promise<string> {
  return (await inviteJaneResponse(globex)).data.sourceId as string;
}

async function inviteJaneResponse(globex: App) {
  const res = await globex.request("POST", "/api/team-members", {
    firstName: "Jane",
    email: TEST_OWNER.email,
    role: "contractor",
  });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json;
}

/**
 * The copy-link fallback has the same `/login?reset=<token>&invite=1` shape for new and existing
 * logins (#954), so the link itself never reveals whether the address has an account — and must
 * never be able to set or overwrite an existing login's password.
 */
async function assertCannotSetPassword(app: App, res: { json: { inviteUrl?: string } }) {
  expect(res.json.inviteUrl).toMatch(/\/login\?reset=[^&]+&invite=1/);
  const token = new URL(res.json.inviteUrl!).searchParams.get("reset")!;
  const prevCookie = app.getCookie();
  app.setCookie("");
  try {
    const attempt = await app.request("POST", "/api/auth/reset-password", {
      token,
      password: "An-attackers-password-1",
    });
    expect(attempt.status).toBe(400);
  } finally {
    app.setCookie(prevCookie);
  }
}

const janeCanSignIn = async (acme: App) => {
  acme.setCookie("");
  const res = await acme.request(
    "POST",
    "/api/auth/login",
    { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
    { ...ip(), ...ORIGIN },
  );
  expect(res.status).toBe(200);
};

describe("a business can't take over someone's login", { timeout: 60_000 }, () => {
  it("never lets an invite link set the password of an existing login (invite, resend, re-invite)", async () => {
    const { acme, globex, globexId } = await install();
    const first = await inviteJaneResponse(globex);
    await assertCannotSetPassword(globex, { json: first });
    const memberId = first.data.sourceId as string;
    await assertCannotSetPassword(
      globex,
      await globex.request("POST", `/api/team-members/${memberId}/invite`, {}),
    );
    // Declined, then invited again: still only the invitation, never sets the password.
    expect((await acme.request("POST", `/api/businesses/${globexId}/decline`, {})).status).toBe(
      200,
    );
    await assertCannotSetPassword(globex, { json: await inviteJaneResponse(globex) });
    // Accepted, left, invited again.
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    expect((await acme.request("POST", `/api/businesses/${globexId}/leave`, {})).status).toBe(200);
    const again = await globex.request("POST", "/api/team-members", {
      firstName: "Jane",
      email: TEST_OWNER.email,
      role: "contractor",
    });
    expect(again.status).toBe(201);
    await assertCannotSetPassword(globex, again);
    await assertCannotSetPassword(
      globex,
      await globex.request("POST", `/api/team-members/${again.json.data.sourceId}/invite`, {}),
    );
    await janeCanSignIn(acme);
  });

  it("refuses an invite link for a login that has a password", async () => {
    const { acme, janeId } = await install();
    const { token } = await acme.world.directory.client.createUserToken(janeId, "invite");
    acme.setCookie("");
    const res = await acme.request("POST", "/api/auth/reset-password", {
      token,
      password: "An-attackers-password-1",
    });
    expect(res.status).toBe(400);
    await janeCanSignIn(acme);
  });

  it("never lets a business change someone's sign-in email", async () => {
    const { acme, globex, globexId, janeId } = await install();
    const pendingId = await inviteJane(globex);
    // Invited (pending): correcting the address moves the invite to it, and leaves her login alone.
    const moved = await globex.request("PUT", `/api/team-members/${pendingId}`, {
      email: "sam+jane@example.com",
    });
    expect(moved.status, JSON.stringify(moved.json)).toBe(200);
    expect(moved.json.member.userSourceId).not.toBe(janeId);
    expect(acme.world.directory.service.loginEmailOf(janeId)).toBe(TEST_OWNER.email);
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(404);
    // After joining, a business can't change it.
    const memberId = await inviteJane(globex);
    const edit = () =>
      globex.request("PUT", `/api/team-members/${memberId}`, { email: "sam+jane2@example.com" });
    expect((await acme.request("POST", `/api/businesses/${globexId}/accept`, {})).status).toBe(200);
    expect((await edit()).status).toBe(400);
    // Signing in through Globex doesn't copy Globex's record of her over her login.
    acme.world.directory.service.ensureMember(globexId, janeId, {
      name: "Someone Else",
      email: "sam+jane@example.com",
    });
    expect(acme.world.directory.service.loginEmailOf(janeId)).toBe(TEST_OWNER.email);
    await janeCanSignIn(acme);
  });

  it("needs a confirmed sign-in email to join another business with a login", async () => {
    const { acme, globex, globexId, janeId } = await install({ verified: false });
    const sent = setUpEmail(globex);
    await inviteJane(globex);
    const accept = () => acme.request("POST", `/api/businesses/${globexId}/accept`, {});
    const first = await accept();
    expect(first.status).toBe(403);
    expect(first.json.code).toBe("verify_email");
    // Globex (the business she's joining) emails the link to her sign-in address.
    const link = sent.find((m) => m.text.includes("/account?verify="))!;
    expect(link.to).toEqual([TEST_OWNER.email]);
    const token = decodeURIComponent(/verify=([^\s]+)/.exec(link.text)![1]);
    acme.setCookie("");
    expect((await acme.request("POST", "/api/auth/verify-email", { token })).status).toBe(200);
    expect((await acme.request("POST", "/api/auth/verify-email", { token })).status).toBe(400);
    await janeCanSignIn(acme);
    expect((await accept()).status).toBe(200);
    expect(acme.world.directory.service.isEmailVerified(janeId)).toBe(true);
  });

  it("signing in at the inviting business doesn't join it without a confirmed email", async () => {
    const { acme, globex, globexId, janeId } = await install({ verified: false });
    await inviteJane(globex);
    globex.setCookie("");
    const res = await globex.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: TEST_OWNER.password },
      { ...ip(), ...ORIGIN },
    );
    expect(res.status).toBe(200);
    expect(res.json.switchBusiness).not.toBe(globexId);
    expect(getTeamMemberByUserId(globex.db, janeId)?.status).toBe("Invited");
    const mine = await acme.request("GET", "/api/businesses");
    expect(JSON.stringify(mine.json)).toContain('"status":"invited"');
  });

  it("a token in a restored backup signs in only someone the restore made a member", async () => {
    const { acme, globex, globexId, janeId } = await install();
    const { sha256Hex } = await import("./security/passwords");
    // A token the directory has never seen, shaped like a real one.
    const real = (await globex.request("POST", "/api/auth/tokens", { name: "Script" })).json
      .token as string;
    const token = real.slice(0, 8) + "Z".repeat(real.length - 8);
    await globex.services.identity.mirrorForBackup();
    // An edited (or old) backup that lists Jane as an Active member, with a token of hers.
    const owner = globex.sqlite.prepare("SELECT * FROM users LIMIT 1").get() as Record<
      string,
      unknown
    >;
    const raw = { ...JSON.parse(String(owner.raw_json)), status: "Active", sourceId: janeId };
    const row = {
      ...owner,
      source_id: janeId,
      email: TEST_OWNER.email,
      raw_json: JSON.stringify(raw),
    };
    delete (row as { id?: unknown }).id;
    const cols = Object.keys(row);
    globex.sqlite
      .prepare(`INSERT INTO users (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
      .run(...cols.map((c) => row[c as keyof typeof row] as never));
    globex.sqlite
      .prepare(
        "INSERT INTO auth_api_tokens (id, token_hash, token_prefix, user_source_id, name, created_at) VALUES ('old', ?, ?, ?, 'Script', ?)",
      )
      .run(sha256Hex(token), token.slice(0, 8), janeId, new Date().toISOString());
    await globex.services.identity.afterRestore();

    const signedIn = async (bearer: string) =>
      (
        await globex.request("GET", "/api/auth/session", undefined, {
          Authorization: `Bearer ${bearer}`,
          Cookie: "",
        })
      ).json.authenticated;
    // The owner's own token, restored with the backup, still works; Jane's doesn't.
    expect(await signedIn(real)).toBe(true);
    expect(await signedIn(token)).toBe(false);
    expect(
      acme.world.directory.sqlite
        .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
        .get(janeId, globexId),
    ).toBeUndefined();
  });

  it("a wrong password at the inviting business doesn't join it", async () => {
    const { acme, globex, globexId, janeId } = await install();
    await inviteJane(globex);
    globex.setCookie("");
    const res = await globex.request(
      "POST",
      "/api/auth/login",
      { identifier: TEST_OWNER.email, password: "not-her-password" },
      { ...ip(), ...ORIGIN },
    );
    expect(res.status).toBe(401);
    expect(
      acme.world.directory.sqlite
        .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
        .get(janeId, globexId),
    ).toEqual({ status: "invited" });
  });

  it("an invited login's password stays out of the business's backup, and a restore doesn't join it", async () => {
    const { acme, globex, globexId, janeId } = await install();
    await inviteJane(globex);
    const directory = acme.world.directory;
    const exported = directory.service.exportMembers(globexId);
    expect(exported.auth_user!.map((r) => r.id)).not.toContain(janeId);
    expect(exported.auth_account!.map((r) => r.user_id)).not.toContain(janeId);
    // A backup that lists her as a member (an old or edited file) leaves the invitation pending.
    const members = (
      directory.sqlite
        .prepare("SELECT user_id FROM business_memberships WHERE business_id = ?")
        .all(globexId) as Array<{ user_id: string }>
    ).map((r) => r.user_id);
    const status = () =>
      directory.sqlite
        .prepare("SELECT status FROM business_memberships WHERE user_id = ? AND business_id = ?")
        .get(janeId, globexId);
    directory.service.replaceMembers(globexId, {}, members);
    expect(status()).toEqual({ status: "invited" });
    // Also once her other business removed her: she keeps her password and her invitation.
    directory.sqlite
      .prepare("DELETE FROM business_memberships WHERE user_id = ? AND business_id != ?")
      .run(janeId, globexId);
    directory.service.replaceMembers(globexId, exported, members);
    expect(status()).toEqual({ status: "invited" });
    expect(
      directory.sqlite.prepare("SELECT 1 AS x FROM auth_account WHERE user_id = ?").get(janeId),
    ).toEqual({ x: 1 });
  });

  it("says email must be set up when the address can't be confirmed", async () => {
    const { acme, globex, globexId, janeId } = await install({ verified: false });
    // The inviting owner isn't told the address has a login (the answer is a new invite's).
    const invite = await inviteJaneResponse(globex);
    expect(invite.existingAccount).toBeUndefined();
    expect(invite.emailSetupNeeded).toBeUndefined();
    // Jane's Accept says why, and she isn't let in.
    const res = await acme.request("POST", `/api/businesses/${globexId}/accept`, {});
    expect(res.json.code).toBe("email_not_configured");
    expect(res.json.error).toBe(CANT_CONFIRM_EMAIL);
    expect(CANT_CONFIRM_EMAIL).toContain(
      "This install can't send email yet, so your address can't be confirmed — ask the owner to set up email",
    );
    const mine = await acme.request("GET", "/api/businesses");
    expect(
      mine.json.data.find((b: { businessId: string }) => b.businessId === globexId),
    ).toMatchObject({ status: "invited" });
    expect(acme.world.directory.service.isEmailVerified(janeId)).toBe(false);
  });

  it("only confirms the address the link was sent to", async () => {
    const { acme, janeId } = await install({ verified: false });
    const started = acme.world.directory.service.startEmailVerification(janeId, "install")!;
    // The sign-in email changed (My Account, confirmed by its own link) before the link was used.
    const change = acme.world.directory.service.startEmailChange(
      janeId,
      "jane.doe@example.com",
      "install",
    )!;
    expect(acme.world.directory.service.confirmEmailChange(change.token)).not.toBeNull();
    expect(acme.world.directory.service.confirmEmailVerification(started.token)).toBeNull();
    const confirmed = acme.world.directory.sqlite
      .prepare("SELECT email FROM email_verifications WHERE user_id = ?")
      .all(janeId);
    expect(confirmed).toEqual([{ email: "jane.doe@example.com" }]);
  });
});
