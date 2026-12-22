/**
 * Restoring a business's backup file never changes the sign-in data of someone who also belongs to
 * another business: their password, two-factor, sessions and access tokens stay as they are. Only
 * logins that belong to this business alone get the backup's.
 */
import { afterEach, expect, it } from "vite-plus/test";
import { buildBackupSql, parseBackupSql, restoreBackup } from "../scripts/lib/backup-file";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

const TOKEN = "a-very-long-admin-seed-token";
const auth = { Authorization: `Bearer ${TOKEN}` };
type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.close();
});

let ipCounter = 0;
const ip = () => ({ "cf-connecting-ip": `198.51.100.${(ipCounter++ % 250) + 1}` });

async function backUp(t: App) {
  const call = async (method: string, body?: unknown) => {
    const res = await t.request(method, "/api/admin/export", body, auth);
    expect(res.status).toBe(200);
    return res.json;
  };
  return buildBackupSql(
    {
      list: () => call("GET"),
      page: (table, afterRowid) => call("POST", { table, afterRowid, limit: 50 }),
    },
    { source: "https://books.example.com" },
  );
}

async function restore(t: App, sql: string) {
  await restoreBackup(parseBackupSql(sql), async (body) => {
    const res = await t.request("POST", "/api/admin/restore", body, auth);
    if (res.status !== 200) throw new Error(`${res.status}: ${res.json.error}`);
    return res.json;
  });
}

const signIn = (t: App, identifier: string, password: string) => {
  t.setCookie("");
  return t.request("POST", "/api/auth/login", { identifier, password }, ip());
};

it("restores sign-in data only for logins that belong to this business alone", async () => {
  const acme = createTestApp({}, { adminToken: TOKEN });
  apps.push(acme);
  expect(
    (await acme.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
  acme.verifySignInEmail(TEST_OWNER.email);
  const { businessId, doName } = acme.world.directory.service.createBusiness("Globex Ltd.");
  const globex = createTestApp({}, { world: acme.world, doName, businessId, adminToken: TOKEN });
  apps.push(globex);
  expect(
    (
      await globex.request("POST", "/api/setup", {
        business: { ...TEST_BUSINESS, name: "Globex Ltd." },
        owner: { ...TEST_OWNER, firstName: "Sam", email: "sam@globex.example.com" },
      })
    ).status,
  ).toBe(200);
  const sam = globex.getCookie();
  // Jane (Acme's owner) joins Globex; Lee signs in to Globex only.
  await globex.request("POST", "/api/team-members", {
    firstName: "Jane",
    email: TEST_OWNER.email,
    role: "admin",
  });
  expect((await acme.request("POST", `/api/businesses/${businessId}/accept`, {})).status).toBe(200);
  const janeCookie = acme.getCookie();
  const lee = await globex.request("POST", "/api/team-members", {
    firstName: "Lee",
    email: "lee@example.com",
    role: "admin",
  });
  const leeToken = new URL(lee.json.inviteUrl as string).searchParams.get("reset")!;
  globex.setCookie("");
  expect(
    (
      await globex.request("POST", "/api/auth/reset-password", {
        token: leeToken,
        password: "Lees-first-password-1",
      })
    ).status,
  ).toBe(200);

  globex.setCookie(sam);
  const backup = await backUp(globex);

  // After the backup: Jane changes her password and makes a token for Globex; Lee changes his.
  acme.setCookie(janeCookie);
  expect(
    (
      await acme.request("POST", "/api/auth/change-password", {
        currentPassword: TEST_OWNER.password,
        newPassword: "Janes-newer-password-1",
      })
    ).status,
  ).toBe(200);
  const janeNow = acme.getCookie();
  const pat = (
    await acme.request(
      "POST",
      "/api/auth/tokens",
      { name: "Script" },
      {
        "x-freshbos-business": businessId,
      },
    )
  ).json.token as string;
  expect(pat).toBeTruthy();
  expect((await signIn(globex, "lee@example.com", "Lees-first-password-1")).status).toBe(200);
  expect(
    (
      await globex.request("POST", "/api/auth/change-password", {
        currentPassword: "Lees-first-password-1",
        newPassword: "Lees-second-password-2",
      })
    ).status,
  ).toBe(200);

  globex.setCookie(sam);
  await restore(globex, backup.sql);

  // Jane belongs to Acme too: nothing about her login changed.
  expect((await signIn(acme, TEST_OWNER.email, "Janes-newer-password-1")).status).toBe(200);
  expect((await signIn(acme, TEST_OWNER.email, TEST_OWNER.password)).status).toBe(401);
  acme.setCookie(janeNow);
  expect((await acme.request("GET", "/api/auth/session")).json.authenticated).toBe(true);
  expect(
    (
      await globex.request("GET", "/api/resources/clients", undefined, {
        Authorization: `Bearer ${pat}`,
        Cookie: "",
      })
    ).status,
  ).toBe(200);
  // Lee signs in to Globex alone: he gets the backup's password back.
  expect((await signIn(globex, "lee@example.com", "Lees-first-password-1")).status).toBe(200);
  expect((await signIn(globex, "lee@example.com", "Lees-second-password-2")).status).toBe(401);
}, 60_000);

it("a restore that sets a login's password drops its earlier email confirmations", async () => {
  const acme = createTestApp({}, { adminToken: TOKEN });
  apps.push(acme);
  expect(
    (await acme.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
      .status,
  ).toBe(200);
  const acmeId = acme.world.directory.service.registerBusiness("primary", "").businessId;
  const { businessId, doName } = acme.world.directory.service.createBusiness("Globex Ltd.");
  const globex = createTestApp({}, { world: acme.world, doName, businessId, adminToken: TOKEN });
  apps.push(globex);
  expect(
    (
      await globex.request("POST", "/api/setup", {
        business: { ...TEST_BUSINESS, name: "Globex Ltd." },
        owner: { ...TEST_OWNER, firstName: "Sam", email: "sam@globex.example.com" },
      })
    ).status,
  ).toBe(200);
  // Lee belongs to Globex only, and the install confirmed her address.
  const lee = await globex.request("POST", "/api/team-members", {
    firstName: "Lee",
    email: "lee@example.com",
    role: "admin",
  });
  const sam = globex.getCookie();
  globex.setCookie("");
  expect(
    (
      await globex.request("POST", "/api/auth/reset-password", {
        token: new URL(lee.json.inviteUrl).searchParams.get("reset"),
        password: "lees-own-password-1",
      })
    ).status,
  ).toBe(200);
  globex.verifySignInEmail("lee@example.com");
  const dir = globex.world.directory.service;
  const leeId = dir.findUserByEmail("lee@example.com")!.userId;
  expect(dir.isEmailVerified(leeId, acmeId)).toBe(true);
  // Globex's owner restores a backup, which sets Lee's password to the backup's.
  globex.setCookie(sam);
  await restore(globex, (await backUp(globex)).sql);
  expect((await signIn(globex, "lee@example.com", "lees-own-password-1")).status).toBe(200);
  // The install's confirmation no longer vouches for whoever knows that password.
  expect(dir.isEmailVerified(leeId, acmeId)).toBe(false);
  expect(dir.isEmailVerified(leeId)).toBe(false);
});
