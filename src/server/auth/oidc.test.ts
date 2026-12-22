/**
 * Comprehensive unit & integration tests for OIDC Single Sign-On (#1114):
 * - Owner-only + fresh-auth config gating, non-owner defaultRole enforcement, secret sealing
 * - SSRF rejection on issuer, authorization, token, JWKS, and userinfo URLs + redirects
 * - Full Authorization Code + PKCE (S256) flow with real ephemeral RS256, ES256 & EdDSA keys
 * - State mismatch, missing/wrong binding cookie, replay, nonce, issuer, audience, exp, bad sig
 * - Auto-provisioning OFF: refusal, My Account linking, (issuer, sub) recognition after email change
 * - Auto-provisioning ON: creates active non-owner member (including in second business),
 *   UserInfo fallback, and strictly refuses to hijack an existing user by email
 * - Suspended / Archived / Deleted member refused; unlink refused without local password
 */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";
import { loadRuntimeConfig } from "../runtime/env";
import { isEncryptedValue } from "../security/secret-box";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";
import { base64UrlEncode, checkOidcUrl, normalizeIssuerUrl, verifyIdToken } from "./oidc";

const ISSUER = "https://id.example.com";
const CLIENT_ID = "freshbos-oidc-client";
const CLIENT_SECRET = "super-secret-oidc-value-1234";
const ENCRYPTION_KEY = "test-settings-encryption-key-32-chars-minimum!!";

type MockKeyMaterial = {
  alg: "RS256" | "ES256" | "EdDSA";
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid?: string };
};

async function createMockKey(
  alg: "RS256" | "ES256" | "EdDSA",
  kid: string,
): Promise<MockKeyMaterial> {
  let pair: CryptoKeyPair;
  if (alg === "RS256") {
    pair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
  } else if (alg === "ES256") {
    pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
  } else {
    pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  }
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    alg,
    kid,
    privateKey: pair.privateKey,
    publicJwk: { ...exported, kid, use: "sig", alg },
  };
}

async function signJwt(
  key: MockKeyMaterial,
  payload: Record<string, unknown>,
  headerOverride: Record<string, unknown> = {},
): Promise<string> {
  const enc = new TextEncoder();
  const headerB64 = base64UrlEncode(
    enc.encode(JSON.stringify({ alg: key.alg, typ: "JWT", kid: key.kid, ...headerOverride })),
  );
  const payloadB64 = base64UrlEncode(enc.encode(JSON.stringify(payload)));
  const signingInput = enc.encode(`${headerB64}.${payloadB64}`);
  const algo =
    key.alg === "RS256"
      ? "RSASSA-PKCS1-v1_5"
      : key.alg === "ES256"
        ? { name: "ECDSA", hash: "SHA-256" }
        : "Ed25519";
  const sig = await crypto.subtle.sign(algo, key.privateKey, signingInput);
  return `${headerB64}.${payloadB64}.${base64UrlEncode(new Uint8Array(sig))}`;
}

type MockIdpState = {
  issuer: string;
  keys: MockKeyMaterial[];
  discoveryOverride?: Record<string, unknown>;
  nextIdToken?: () => Promise<string>;
  nextAccessToken?: string;
  userinfo?: Record<string, unknown>;
  lastTokenRequest?: { body: URLSearchParams; authorization: string | null };
  redirectStatus?: number;
};

function createMockIdpFetch(state: MockIdpState) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    if (state.redirectStatus) {
      return new Response(null, {
        status: state.redirectStatus,
        headers: { location: "https://evil.example.com" },
      });
    }
    const url = new URL(input);
    if (url.pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer: state.issuer,
        authorization_endpoint: `${state.issuer}/authorize`,
        token_endpoint: `${state.issuer}/token`,
        jwks_uri: `${state.issuer}/jwks`,
        userinfo_endpoint: `${state.issuer}/userinfo`,
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        ...state.discoveryOverride,
      });
    }
    if (url.pathname === "/jwks") {
      return Response.json({ keys: state.keys.map((k) => k.publicJwk) });
    }
    if (url.pathname === "/token") {
      const headers = new Headers(init?.headers);
      const body = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      state.lastTokenRequest = { body, authorization: headers.get("authorization") };
      const idToken = state.nextIdToken ? await state.nextIdToken() : "";
      return Response.json({
        id_token: idToken,
        access_token: state.nextAccessToken ?? "mock-access-token",
        token_type: "Bearer",
      });
    }
    if (url.pathname === "/userinfo") {
      return Response.json(state.userinfo ?? {});
    }
    return new Response("Not found", { status: 404 });
  };
}

function extractCookie(headers: Headers, name: string): string {
  for (const h of headers.getSetCookie()) {
    const pair = h.split(";", 1)[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq > 0 && pair.slice(0, eq).trim() === name) return pair;
  }
  return "";
}

/** The sign-in error the callback handed to /login or /account (a cookie, never the URL). */
function oidcError(res: Response): string {
  const pair = extractCookie(res.headers, "freshbos_oidc_error");
  return pair ? decodeURIComponent(pair.slice(pair.indexOf("=") + 1)) : "";
}

async function setupOwnerApp(idpState: MockIdpState) {
  const app = createTestApp(
    { vars: { SETTINGS_ENCRYPTION_KEY: ENCRYPTION_KEY } },
    { fetch: createMockIdpFetch(idpState) },
  );
  const setup = await app.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: TEST_OWNER,
  });
  expect(setup.status).toBe(200);
  return app;
}

async function configureOidc(
  app: ReturnType<typeof createTestApp>,
  overrides: Record<string, unknown> = {},
) {
  return app.request("PUT", "/api/settings/oidc", {
    enabled: true,
    providerName: "Pocket ID",
    issuerUrl: `${ISSUER}/`, // trailing slash tests normalization
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    autoProvision: false,
    defaultRole: "employee",
    password: TEST_OWNER.password,
    ...overrides,
  });
}

describe("OIDC URL & SSRF validation", () => {
  it("rejects non-HTTPS, loopback, RFC1918, link-local, internal, credentials, and self-origin URLs", () => {
    const bad = [
      "http://id.example.com",
      "https://localhost/oidc",
      "https://127.0.0.1/oidc",
      "https://10.0.0.5/oidc",
      "https://169.254.169.254/latest",
      "https://172.16.0.1/oidc",
      "https://192.168.1.10/oidc",
      "https://[::1]/oidc",
      "https://[fc00::1]/oidc",
      "https://idp.internal/oidc",
      "https://idp.local/oidc",
      "https://barehost/oidc",
      "https://user:pass@id.example.com",
      "https://books.example.com",
      "https://id.example.com?foo=bar",
    ];
    for (const url of bad) {
      expect(normalizeIssuerUrl(url, { ownOrigin: "https://books.example.com" }).ok, url).toBe(
        false,
      );
    }
    expect(
      normalizeIssuerUrl("https://id.example.com/tenant/", {
        ownOrigin: "https://books.example.com",
      }),
    ).toEqual({ ok: true, issuer: "https://id.example.com/tenant" });
  });

  it("allows http://localhost only when allowLocalhost is enabled, and refuses OIDC_ALLOW_LOCALHOST in production", () => {
    expect(checkOidcUrl("http://localhost:4100/oidc", { allowLocalhost: false }).ok).toBe(false);
    expect(checkOidcUrl("http://localhost:4100/oidc", { allowLocalhost: true }).ok).toBe(true);
    expect(() => loadRuntimeConfig({ OIDC_ALLOW_LOCALHOST: "1" } as never)).toThrow(
      /development only/i,
    );
    expect(() =>
      loadRuntimeConfig({ ENVIRONMENT: "development", OIDC_ALLOW_LOCALHOST: "1" } as never),
    ).not.toThrow();
  });

  it("rejects discovery endpoints pointing to private/internal hosts or returning 3xx redirects", async ({
    onTestFinished,
  }) => {
    const key = await createMockKey("RS256", "k1");
    const idp: MockIdpState = {
      issuer: ISSUER,
      keys: [key],
      discoveryOverride: { token_endpoint: "https://169.254.169.254/token" },
    };
    const app = await setupOwnerApp(idp);
    onTestFinished(() => app.close());

    const privateEp = await app.request("POST", "/api/settings/oidc/test", { issuerUrl: ISSUER });
    expect(privateEp.status).toBe(400);
    expect(privateEp.json.error).toMatch(/private or reserved/i);

    idp.discoveryOverride = undefined;
    idp.redirectStatus = 302;
    const redirected = await app.request("POST", "/api/settings/oidc/test", { issuerUrl: ISSUER });
    expect(redirected.status).toBe(400);
    expect(redirected.json.error).toMatch(/redirect/i);
  });
});

describe("OIDC settings: owner-only, fresh auth, non-owner role, and secret sealing", () => {
  it("enforces owner-only, fresh password, non-owner defaultRole, and seals clientSecret at rest", async ({
    onTestFinished,
  }) => {
    const key = await createMockKey("RS256", "k1");
    const idp: MockIdpState = { issuer: ISSUER, keys: [key] };
    const app = await setupOwnerApp(idp);
    onTestFinished(() => app.close());

    // Public status before configuration leaks nothing.
    const statusBefore = await app.request("GET", "/api/auth/oidc/status");
    expect(statusBefore.status).toBe(200);
    expect(statusBefore.json).toEqual({ enabled: false, providerName: null });

    // Wrong password rejected with 403 + reauth hint.
    const badPw = await configureOidc(app, { password: "wrong-password" });
    expect(badPw.status).toBe(403);
    expect(badPw.json.reauth).toBe("password");

    // Owner role strictly refused for defaultRole.
    const ownerRole = await configureOidc(app, { defaultRole: "owner" });
    expect(ownerRole.status).toBe(400);
    expect(ownerRole.json.error).toMatch(/non-owner/i);

    // Valid save by owner.
    const saved = await configureOidc(app);
    expect(saved.status).toBe(200);
    expect(saved.json.data).toMatchObject({
      enabled: true,
      providerName: "Pocket ID",
      issuerUrl: ISSUER,
      clientId: CLIENT_ID,
      hasClientSecret: true,
      autoProvision: false,
      defaultRole: "employee",
      callbackUrl: "https://books.example.com/api/auth/oidc/callback",
    });
    expect(saved.json.data.clientSecret).toBeUndefined();

    // Verify secret is sealed (AES-256-GCM) in Directory SQLite, not plaintext!
    const rawRow = app.directory.sqlite
      .prepare("SELECT client_secret FROM oidc_config WHERE id = 1")
      .get() as { client_secret: string };
    expect(isEncryptedValue(rawRow.client_secret)).toBe(true);
    expect(rawRow.client_secret).not.toContain(CLIENT_SECRET);

    // Editing another field without re-entering clientSecret preserves it.
    const updated = await app.request("PUT", "/api/settings/oidc", {
      enabled: true,
      providerName: "Acme SSO",
      issuerUrl: ISSUER,
      clientId: CLIENT_ID,
      autoProvision: false,
      defaultRole: "manager",
      password: TEST_OWNER.password,
    });
    expect(updated.status).toBe(200);
    expect(updated.json.data.hasClientSecret).toBe(true);
    expect(updated.json.data.defaultRole).toBe("manager");

    // GET /api/settings/oidc returns callbackUrl and never exposes clientSecret.
    const fetched = await app.request("GET", "/api/settings/oidc");
    expect(fetched.status).toBe(200);
    expect(fetched.json.data.hasClientSecret).toBe(true);
    expect(fetched.json.data.clientSecret).toBeUndefined();

    // Test connection succeeds and reports signing key count.
    const tested = await app.request("POST", "/api/settings/oidc/test", { issuerUrl: ISSUER });
    expect(tested.status).toBe(200);
    expect(tested.json).toMatchObject({ ok: true, issuer: ISSUER, keyCount: 1 });

    // Public status now returns only enabled + providerName.
    const statusAfter = await app.request("GET", "/api/auth/oidc/status");
    expect(statusAfter.status).toBe(200);
    expect(statusAfter.json).toEqual({ enabled: true, providerName: "Acme SSO" });

    // Non-owner (admin) is refused 403 on GET/PUT/test.
    const adminCreate = await app.request("POST", "/api/team-members", {
      firstName: "Alex",
      lastName: "Admin",
      email: "alex@example.com",
      role: "admin",
    });
    expect(adminCreate.status).toBe(201);
    const adminCookie = app.sessionCookie(adminCreate.json.data.userSourceId);
    app.setCookie(adminCookie);
    expect((await app.request("GET", "/api/settings/oidc")).status).toBe(403);
    expect((await configureOidc(app)).status).toBe(403);
    expect(
      (await app.request("POST", "/api/settings/oidc/test", { issuerUrl: ISSUER })).status,
    ).toBe(403);
  });
});

describe("OIDC settings on an install with several businesses", () => {
  it("are managed from the first business only, whoever owns another", async ({
    onTestFinished,
  }) => {
    const app = await setupOwnerApp({ issuer: ISSUER, keys: [await createMockKey("ES256", "k")] });
    onTestFinished(() => app.close());
    const globex = createSecondBusiness(app, "Globex Ltd.");
    onTestFinished(() => globex.close());
    const setup = await globex.request("POST", "/api/setup", {
      business: { ...TEST_BUSINESS, name: "Globex Ltd." },
      owner: { ...TEST_OWNER, email: "sam@globex.example.com" },
    });
    expect(setup.status).toBe(200);

    const acmeId = (await app.request("GET", "/api/settings/oidc")).json.data.defaultBusinessId;
    const read = await globex.request("GET", "/api/settings/oidc");
    expect(read.status).toBe(403);
    expect(JSON.stringify(read.json)).not.toContain(TEST_BUSINESS.name);
    const saved = await configureOidc(globex, {
      autoProvision: true,
      defaultRole: "admin",
      defaultBusinessId: acmeId,
    });
    expect(saved.status).toBe(403);
    expect(
      (await globex.request("POST", "/api/settings/oidc/test", { issuerUrl: ISSUER })).status,
    ).toBe(403);
    const kept = await app.request("GET", "/api/settings/oidc");
    expect(kept.json.data).toMatchObject({ enabled: false, issuerUrl: "", autoProvision: false });
  });
});

describe("OIDC Authorization Code + PKCE, JWT verification, linking & auto-provisioning", () => {
  it("runs full PKCE S256 flow for RS256, ES256 & EdDSA and rejects invalid states/cookies/tokens", async ({
    onTestFinished,
  }) => {
    const rsa = await createMockKey("RS256", "rsa-1");
    const ec = await createMockKey("ES256", "ec-1");
    const ed = await createMockKey("EdDSA", "ed-1");
    const attacker = await createMockKey("RS256", "rsa-1");
    const idp: MockIdpState = { issuer: ISSUER, keys: [rsa, ec, ed] };
    const app = await setupOwnerApp(idp);
    onTestFinished(() => app.close());
    expect((await configureOidc(app)).status).toBe(200);

    // Owner links their account via POST /api/auth/oidc/link (using RS256).
    const linkStart = await app.app.request("https://books.example.com/api/auth/oidc/link", {
      method: "POST",
      headers: {
        Cookie: app.getCookie(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: TEST_OWNER.password }),
    });
    expect(linkStart.status).toBe(200);
    const linkStartJson = (await linkStart.json()) as { authorizeUrl: string };
    const authUrl = new URL(linkStartJson.authorizeUrl);
    expect(authUrl.origin).toBe(ISSUER);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const challenge = authUrl.searchParams.get("code_challenge")!;
    const state = authUrl.searchParams.get("state")!;
    const nonce = authUrl.searchParams.get("nonce")!;
    const stateCookie = extractCookie(linkStart.headers, "freshbos_oidc_state");
    expect(stateCookie).toMatch(/^freshbos_oidc_state=/);

    const now = Math.floor(Date.now() / 1000);
    idp.nextIdToken = () =>
      signJwt(rsa, {
        iss: ISSUER,
        sub: "idp-owner-sub-1",
        aud: CLIENT_ID,
        exp: now + 300,
        nonce,
        email: TEST_OWNER.email,
      });

    const linkCb = await app.app.request(
      `https://books.example.com/api/auth/oidc/callback?code=code-link&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: `${app.getCookie()}; ${stateCookie}` } },
    );
    expect(linkCb.status).toBe(303);
    expect(linkCb.headers.get("location")).toBe("/account?oidc=linked");

    // Verify PKCE S256 verifier sent to token endpoint matches code_challenge!
    const verifier = idp.lastTokenRequest!.body.get("code_verifier")!;
    const expectedChallenge = base64UrlEncode(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
    );
    expect(expectedChallenge).toBe(challenge);
    expect(idp.lastTokenRequest!.authorization).toMatch(/^Basic /);

    // Replay of the exact same state is rejected!
    const replay = await app.app.request(
      `https://books.example.com/api/auth/oidc/callback?code=code-link&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: `${app.getCookie()}; ${stateCookie}` } },
    );
    expect(replay.status).toBe(303);
    expect(replay.headers.get("location")).toMatch(/^\/login\?oidcError=/);

    // Helper to run a signed-out login callback with custom token builder / cookie override.
    async function runLogin(opts: {
      buildToken: (nonce: string) => Promise<string>;
      overrideCookie?: string;
      overrideState?: string;
    }) {
      const startRes = await app.app.request("https://books.example.com/api/auth/oidc/start");
      expect(startRes.status).toBe(303);
      const u = new URL(startRes.headers.get("location")!);
      const s = opts.overrideState ?? u.searchParams.get("state")!;
      const n = u.searchParams.get("nonce")!;
      const c = opts.overrideCookie ?? extractCookie(startRes.headers, "freshbos_oidc_state");
      idp.nextIdToken = () => opts.buildToken(n);
      return app.app.request(
        `https://books.example.com/api/auth/oidc/callback?code=c1&state=${encodeURIComponent(s)}`,
        { headers: c ? { Cookie: c } : {} },
      );
    }

    // Security rejections:
    // 1. Missing binding cookie
    const noCookie = await runLogin({
      overrideCookie: "",
      buildToken: (n) =>
        signJwt(rsa, {
          iss: ISSUER,
          sub: "idp-owner-sub-1",
          aud: CLIENT_ID,
          exp: now + 300,
          nonce: n,
        }),
    });
    expect(noCookie.headers.get("location")).toMatch(/^\/login\?oidcError=/);

    // 2. Wrong state
    const badState = await runLogin({
      overrideState: "tampered-state",
      buildToken: (n) =>
        signJwt(rsa, {
          iss: ISSUER,
          sub: "idp-owner-sub-1",
          aud: CLIENT_ID,
          exp: now + 300,
          nonce: n,
        }),
    });
    expect(badState.headers.get("location")).toMatch(/^\/login\?oidcError=/);

    // 3. Wrong nonce
    const badNonce = await runLogin({
      buildToken: () =>
        signJwt(rsa, {
          iss: ISSUER,
          sub: "idp-owner-sub-1",
          aud: CLIENT_ID,
          exp: now + 300,
          nonce: "wrong",
        }),
    });
    expect(oidcError(badNonce)).toMatch(/nonce/i);

    // 4. Wrong issuer
    const badIss = await runLogin({
      buildToken: (n) =>
        signJwt(rsa, {
          iss: "https://other.example.com",
          sub: "idp-owner-sub-1",
          aud: CLIENT_ID,
          exp: now + 300,
          nonce: n,
        }),
    });
    expect(oidcError(badIss)).toMatch(/issuer/i);

    // 5. Wrong audience & multi-audience without matching azp
    const badAud = await runLogin({
      buildToken: (n) =>
        signJwt(rsa, {
          iss: ISSUER,
          sub: "idp-owner-sub-1",
          aud: "other-client",
          exp: now + 300,
          nonce: n,
        }),
    });
    expect(oidcError(badAud)).toMatch(/audience/i);

    const badAzp = await runLogin({
      buildToken: (n) =>
        signJwt(rsa, {
          iss: ISSUER,
          sub: "idp-owner-sub-1",
          aud: [CLIENT_ID, "other-client"],
          azp: "other-client",
          exp: now + 300,
          nonce: n,
        }),
    });
    expect(oidcError(badAzp)).toMatch(/azp/i);

    // 6. Expired token
    const expired = await runLogin({
      buildToken: (n) =>
        signJwt(rsa, {
          iss: ISSUER,
          sub: "idp-owner-sub-1",
          aud: CLIENT_ID,
          exp: now - 300,
          nonce: n,
        }),
    });
    expect(oidcError(expired)).toMatch(/expired/i);

    // 7. Bad signature (signed with untrusted attacker key)
    const badSig = await runLogin({
      buildToken: (n) =>
        signJwt(attacker, {
          iss: ISSUER,
          sub: "idp-owner-sub-1",
          aud: CLIENT_ID,
          exp: now + 300,
          nonce: n,
        }),
    });
    expect(oidcError(badSig)).toMatch(/signature/i);

    // 8. Provider error callback
    const providerErr = await app.app.request(
      "https://books.example.com/api/auth/oidc/callback?error=access_denied",
    );
    expect(providerErr.status).toBe(303);
    expect(oidcError(providerErr)).toMatch(/cancelled/i);

    // 9. Returning user recognized strictly by (issuer, sub) EVEN AFTER IdP email changes — tested with ES256 & EdDSA!
    for (const signingKey of [ec, ed]) {
      const okLogin = await runLogin({
        buildToken: (n) =>
          signJwt(signingKey, {
            iss: ISSUER,
            sub: "idp-owner-sub-1",
            aud: CLIENT_ID,
            exp: now + 300,
            nonce: n,
            email: "changed-at-idp@example.com",
          }),
      });
      expect(okLogin.status).toBe(303);
      expect(okLogin.headers.get("location")).toBe("/");
      const sessionCookie = extractCookie(okLogin.headers, "freshbos_session");
      expect(sessionCookie).toMatch(/^freshbos_session=/);
      app.setCookie(sessionCookie);
      const sess = await app.request("GET", "/api/auth/session");
      expect(sess.json.authenticated).toBe(true);
      expect(sess.json.user.email).toBe(TEST_OWNER.email);
    }

    // 10. Auto-provisioning OFF refuses unknown (issuer, sub).
    const unknownOff = await runLogin({
      buildToken: (n) =>
        signJwt(ec, {
          iss: ISSUER,
          sub: "brand-new-sub",
          aud: CLIENT_ID,
          exp: now + 300,
          nonce: n,
          email: "newbie@example.com",
        }),
    });
    expect(unknownOff.status).toBe(303);
    expect(oidcError(unknownOff)).toMatch(/isn't linked/i);
  });

  it("auto-provisions non-owner members, never hijacks existing accounts, enforces status & safe unlinking", async ({
    onTestFinished,
  }) => {
    const ec = await createMockKey("ES256", "ec-1");
    const idp: MockIdpState = { issuer: ISSUER, keys: [ec] };
    const app = await setupOwnerApp(idp);
    onTestFinished(() => app.close());

    // Create a second business and configure auto-provisioning into it as "accountant".
    const biz2 = createSecondBusiness(app, "Globex Ltd.");
    onTestFinished(() => biz2.close());
    const ownerCookie = app.getCookie();

    // Initialize second business so its settings/business row exist.
    const biz2List = await app.request("GET", "/api/settings/oidc");
    expect(biz2List.status).toBe(200);
    const biz2Entry = biz2List.json.data.businesses.find((b: { name: string }) =>
      b.name.includes("Globex"),
    );
    expect(biz2Entry).toBeTruthy();

    const saveRes = await configureOidc(app, {
      autoProvision: true,
      defaultRole: "accountant",
      defaultBusinessId: biz2Entry.id,
    });
    expect(saveRes.status).toBe(200);
    expect(saveRes.json.data.defaultBusinessId).toBe(biz2Entry.id);

    const now = Math.floor(Date.now() / 1000);
    async function oidcLoginWith(
      claims: Record<string, unknown>,
      userinfo?: Record<string, unknown>,
    ) {
      const startRes = await app.app.request("https://books.example.com/api/auth/oidc/start");
      const u = new URL(startRes.headers.get("location")!);
      const state = u.searchParams.get("state")!;
      const nonce = u.searchParams.get("nonce")!;
      const stateCookie = extractCookie(startRes.headers, "freshbos_oidc_state");
      idp.userinfo = userinfo;
      idp.nextIdToken = () =>
        signJwt(ec, { iss: ISSUER, aud: CLIENT_ID, exp: now + 300, nonce, ...claims });
      return app.app.request(
        `https://books.example.com/api/auth/oidc/callback?code=c2&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: stateCookie } },
      );
    }

    // 1. CRITICAL ANTI-HIJACK: an unknown sub claiming the Owner's email MUST be refused!
    const hijackAttempt = await oidcLoginWith({
      sub: "attacker-sub-same-email",
      email: TEST_OWNER.email,
      email_verified: true,
      name: "Impostor Owner",
    });
    expect(hijackAttempt.status).toBe(303);
    expect(oidcError(hijackAttempt)).toMatch(/already exists/i);
    expect(extractCookie(hijackAttempt.headers, "freshbos_session")).toBe("");

    // 2. First sign-in of a brand new user with email/name via UserInfo fallback auto-provisions them in biz2!
    const provisioned = await oidcLoginWith(
      { sub: "oidc-new-user-42" },
      {
        sub: "oidc-new-user-42",
        email: "sam@example.com",
        email_verified: true,
        given_name: "Sam",
        family_name: "Lee",
      },
    );
    expect(provisioned.status).toBe(303);
    expect(provisioned.headers.get("location")).toBe("/");
    const newSession = extractCookie(provisioned.headers, "freshbos_session");
    const bizCookie = extractCookie(provisioned.headers, "freshbos_business");
    expect(newSession).toMatch(/^freshbos_session=/);
    expect(bizCookie).toBe(`freshbos_business=${biz2Entry.id}`);

    // Verify new member's session & role in biz2.
    biz2.setCookie(newSession);
    const sess = await biz2.request("GET", "/api/auth/session");
    expect(sess.json.authenticated).toBe(true);
    expect(sess.json.user).toMatchObject({
      email: "sam@example.com",
      firstName: "Sam",
      lastName: "Lee",
      role: "accountant",
    });
    const newUserId = sess.json.user.sourceId as string;

    // 3. Unlinking OIDC is refused while user has no local password!
    const linkInfo = await biz2.request("GET", "/api/auth/oidc/link");
    expect(linkInfo.status).toBe(200);
    expect(linkInfo.json).toMatchObject({
      enabled: true,
      hasPassword: false,
      link: { issuer: ISSUER, subject: "oidc-new-user-42" },
    });
    const unlinkDenied = await biz2.request("DELETE", "/api/auth/oidc/link");
    expect(unlinkDenied.status).toBe(400);
    expect(unlinkDenied.json.error).toMatch(/password/i);

    // 4. Suspending the member cuts access and refuses future OIDC sign-in!
    await app.directory.service.cutAccess(biz2Entry.id, newUserId);
    const suspendedLogin = await oidcLoginWith({
      sub: "oidc-new-user-42",
      email: "sam@example.com",
    });
    expect(suspendedLogin.status).toBe(303);
    expect(oidcError(suspendedLogin)).toMatch(/disabled/i);
    expect(extractCookie(suspendedLogin.headers, "freshbos_session")).toBe("");

    // 5. Owner (who HAS a local password) can link and then unlink cleanly.
    app.setCookie(ownerCookie);
    const ownerLinkStart = await app.app.request("https://books.example.com/api/auth/oidc/link", {
      method: "POST",
      headers: { Cookie: ownerCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ password: TEST_OWNER.password }),
    });
    expect(ownerLinkStart.status).toBe(200);
    const ou = new URL(((await ownerLinkStart.json()) as { authorizeUrl: string }).authorizeUrl);
    const os = ou.searchParams.get("state")!;
    const on = ou.searchParams.get("nonce")!;
    const oc = extractCookie(ownerLinkStart.headers, "freshbos_oidc_state");
    idp.nextIdToken = () =>
      signJwt(ec, { iss: ISSUER, sub: "owner-sub-99", aud: CLIENT_ID, exp: now + 300, nonce: on });
    const ownerLinkDone = await app.app.request(
      `https://books.example.com/api/auth/oidc/callback?code=c3&state=${encodeURIComponent(os)}`,
      { headers: { Cookie: `${ownerCookie}; ${oc}` } },
    );
    expect(ownerLinkDone.headers.get("location")).toBe("/account?oidc=linked");
    const unlinkOk = await app.request("DELETE", "/api/auth/oidc/link");
    expect(unlinkOk.status).toBe(200);
    const afterUnlink = await app.request("GET", "/api/auth/oidc/link");
    expect(afterUnlink.json.link).toBeNull();
  });
});

/** RFC 6238 TOTP, as an authenticator app computes it. */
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

describe("OIDC hardening", () => {
  it("refuses an azp naming another client and unknown critical headers", async () => {
    const rsa = await createMockKey("RS256", "rsa-1");
    const fetch = createMockIdpFetch({ issuer: ISSUER, keys: [rsa] });
    const now = Math.floor(Date.now() / 1000);
    const expected = {
      issuer: ISSUER,
      clientId: CLIENT_ID,
      nonce: "n1",
      jwksUri: `${ISSUER}/jwks`,
    };
    const claims = { iss: ISSUER, sub: "s1", aud: CLIENT_ID, exp: now + 300, nonce: "n1" };

    await expect(
      verifyIdToken(await signJwt(rsa, claims), expected, { fetch }),
    ).resolves.toMatchObject({ sub: "s1" });
    await expect(
      verifyIdToken(await signJwt(rsa, { ...claims, azp: CLIENT_ID }), expected, { fetch }),
    ).resolves.toMatchObject({ sub: "s1" });
    await expect(
      verifyIdToken(await signJwt(rsa, { ...claims, azp: "other-client" }), expected, { fetch }),
    ).rejects.toThrow(/azp/);
    await expect(
      verifyIdToken(await signJwt(rsa, claims, { crit: ["b64"], b64: false }), expected, { fetch }),
    ).rejects.toThrow(/critical/);
    await expect(
      verifyIdToken(await signJwt(rsa, claims, { alg: "none" }), expected, { fetch }),
    ).rejects.toThrow(/Unsupported/);
    await expect(
      verifyIdToken(await signJwt(rsa, claims, { alg: "HS256" }), expected, { fetch }),
    ).rejects.toThrow(/Unsupported/);
  });

  it("asks a member with two-factor authentication for their code after SSO", async ({
    onTestFinished,
  }) => {
    const ec = await createMockKey("ES256", "ec-1");
    const idp: MockIdpState = { issuer: ISSUER, keys: [ec] };
    const app = await setupOwnerApp(idp);
    onTestFinished(() => app.close());
    expect((await configureOidc(app)).status).toBe(200);
    const ip = { "cf-connecting-ip": "203.0.113.7" };

    const enabled = await app.request(
      "POST",
      "/api/auth/two-factor/enable",
      { password: TEST_OWNER.password },
      ip,
    );
    expect(enabled.status, JSON.stringify(enabled.json)).toBe(200);
    const secret = new URL(enabled.json.totpURI).searchParams.get("secret")!;
    const confirmed = await app.request(
      "POST",
      "/api/auth/two-factor/verify-totp",
      { code: totp(secret) },
      ip,
    );
    expect(confirmed.status).toBe(200);

    const now = Math.floor(Date.now() / 1000);
    const ownerCookie = app.getCookie();
    async function flow(mode: "login" | "link", cookie = "") {
      let u: URL;
      let stateCookie: string;
      if (mode === "link") {
        const startRes = await app.app.request("https://books.example.com/api/auth/oidc/link", {
          method: "POST",
          headers: {
            ...(cookie ? { Cookie: cookie } : {}),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ password: TEST_OWNER.password, code: totp(secret) }),
        });
        expect(startRes.status).toBe(200);
        u = new URL(((await startRes.json()) as { authorizeUrl: string }).authorizeUrl);
        stateCookie = extractCookie(startRes.headers, "freshbos_oidc_state");
      } else {
        const startRes = await app.app.request("https://books.example.com/api/auth/oidc/start", {
          headers: cookie ? { Cookie: cookie } : {},
        });
        u = new URL(startRes.headers.get("location")!);
        stateCookie = extractCookie(startRes.headers, "freshbos_oidc_state");
      }
      const nonce = u.searchParams.get("nonce")!;
      idp.nextIdToken = () =>
        signJwt(ec, { iss: ISSUER, sub: "owner-2fa-sub", aud: CLIENT_ID, exp: now + 300, nonce });
      return app.app.request(
        `https://books.example.com/api/auth/oidc/callback?code=c&state=${encodeURIComponent(u.searchParams.get("state")!)}`,
        { headers: { Cookie: cookie ? `${cookie}; ${stateCookie}` : stateCookie } },
      );
    }
    expect((await flow("link", ownerCookie)).headers.get("location")).toBe("/account?oidc=linked");

    // Signed out, SSO alone doesn't sign in: the code step comes next.
    const login = await flow("login");
    expect(login.headers.get("location")).toBe("/login?twoFactor=1");
    expect(extractCookie(login.headers, "freshbos_session")).toBe("");
    const pending = extractCookie(login.headers, "freshbos.two_factor");
    expect(pending).toMatch(/^freshbos\.two_factor=.+/);

    app.setCookie("");
    const wrong = await app.request("GET", "/api/auth/session");
    expect(wrong.json.authenticated).toBeFalsy();
    app.setCookie(pending);
    const verified = await app.request(
      "POST",
      "/api/auth/two-factor/verify-totp",
      { code: totp(secret) },
      { "cf-connecting-ip": "203.0.113.8" },
    );
    expect(verified.status, JSON.stringify(verified.json)).toBe(200);
    const sess = await app.request("GET", "/api/auth/session");
    expect(sess.json.authenticated).toBe(true);
    expect(sess.json.user.email).toBe(TEST_OWNER.email);
  });

  it("provisions only a confirmed email, keeps provider text off the page, and guards linking", async ({
    onTestFinished,
  }) => {
    const ec = await createMockKey("ES256", "ec-1");
    const idp: MockIdpState = { issuer: ISSUER, keys: [ec] };
    const app = await setupOwnerApp(idp);
    onTestFinished(() => app.close());
    expect((await configureOidc(app, { autoProvision: true })).status).toBe(200);
    const now = Math.floor(Date.now() / 1000);

    async function login(claims: Record<string, unknown>) {
      const startRes = await app.app.request("https://books.example.com/api/auth/oidc/start");
      const u = new URL(startRes.headers.get("location")!);
      const nonce = u.searchParams.get("nonce")!;
      idp.nextIdToken = () =>
        signJwt(ec, { iss: ISSUER, aud: CLIENT_ID, exp: now + 300, nonce, ...claims });
      return app.app.request(
        `https://books.example.com/api/auth/oidc/callback?code=c&state=${encodeURIComponent(u.searchParams.get("state")!)}`,
        { headers: { Cookie: extractCookie(startRes.headers, "freshbos_oidc_state") } },
      );
    }

    // An address the provider didn't confirm never becomes a new member's sign-in email.
    const unverified = await login({ sub: "unverified-sub", email: "pat@example.com" });
    expect(unverified.headers.get("location")).toBe("/login?oidcError=1");
    expect(oidcError(unverified)).toMatch(/email_verified/);
    expect(extractCookie(unverified.headers, "freshbos_session")).toBe("");
    const ok = await login({ sub: "verified-sub", email: "pat@example.com", email_verified: true });
    expect(oidcError(ok)).toBe("");
    expect(ok.headers.get("location")).toBe("/");
    expect(extractCookie(ok.headers, "freshbos_session")).toMatch(/^freshbos_session=/);

    // A crafted callback URL can't put its own words on the sign-in page.
    const crafted = await app.app.request(
      "https://books.example.com/api/auth/oidc/callback?error=server_error&error_description=Call%20555-0100%20now",
    );
    expect(crafted.headers.get("location")).toBe("/login?oidcError=1");
    expect(oidcError(crafted)).not.toMatch(/555/);

    // Linking starts only via confirmed POST /api/auth/oidc/link, never via GET ?mode=link.
    const getLink = await app.app.request(
      "https://books.example.com/api/auth/oidc/start?mode=link",
      { headers: { Cookie: app.getCookie(), "Sec-Fetch-Site": "same-origin" } },
    );
    expect(getLink.headers.get("location")).toBe("/account?oidcError=1");
    expect(extractCookie(getLink.headers, "freshbos_oidc_state")).toBe("");
    const confirmedLink = await app.app.request("https://books.example.com/api/auth/oidc/link", {
      method: "POST",
      headers: { Cookie: app.getCookie(), "Content-Type": "application/json" },
      body: JSON.stringify({ password: TEST_OWNER.password }),
    });
    expect(confirmedLink.status).toBe(200);
    expect(
      new URL(((await confirmedLink.json()) as { authorizeUrl: string }).authorizeUrl).origin,
    ).toBe(ISSUER);

    // Starts are limited per address.
    let allowed = 0;
    let refused: Response | null = null;
    for (let i = 0; i < 70 && !refused; i++) {
      const res = await app.app.request("https://books.example.com/api/auth/oidc/start", {
        headers: { "cf-connecting-ip": "198.51.100.23" },
      });
      if (res.headers.get("location")?.startsWith("/login")) refused = res;
      else allowed++;
    }
    expect(allowed).toBe(60);
    expect(oidcError(refused!)).toMatch(/too many/i);
  });

  it("confirms SSO linking, notifies the user, lists links in access review, and clears them on revoke all", async ({
    onTestFinished,
  }) => {
    const ec = await createMockKey("ES256", "ec-1");
    const idp: MockIdpState = { issuer: ISSUER, keys: [ec] };
    const sent: Array<{ to: string[]; subject: string; text: string }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === "https://api.resend.com/emails") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        sent.push({ to: body.to, subject: body.subject, text: body.text });
        return new Response(JSON.stringify({ id: `m${sent.length}` }), { status: 200 });
      }
      return origFetch(url as never, init);
    }) as typeof fetch;
    onTestFinished(() => {
      globalThis.fetch = origFetch;
    });

    const app = createTestApp(
      {
        vars: {
          SETTINGS_ENCRYPTION_KEY: ENCRYPTION_KEY,
          EMAIL_PROVIDER: "resend",
          EMAIL_API_KEY: "re_install",
          EMAIL_FROM: "books@example.com",
        },
      },
      { fetch: createMockIdpFetch(idp) },
    );
    onTestFinished(() => app.close());
    expect(
      (await app.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER }))
        .status,
    ).toBe(200);
    expect((await configureOidc(app, { autoProvision: true })).status).toBe(200);

    // 1. POST /api/auth/oidc/link refuses API tokens, missing password, and wrong password.
    const pat = (await app.request("POST", "/api/auth/tokens", { name: "CLI" })).json
      .token as string;
    const tokenAttempt = await app.request(
      "POST",
      "/api/auth/oidc/link",
      { password: TEST_OWNER.password },
      { Authorization: `Bearer ${pat}`, Cookie: "" },
    );
    expect(tokenAttempt.status).toBe(403);

    const noPass = await app.request("POST", "/api/auth/oidc/link", {});
    expect(noPass.status).toBe(403);
    expect(noPass.json.reauth).toBe("password");

    const wrongPass = await app.request("POST", "/api/auth/oidc/link", {
      password: "wrong-password-1",
    });
    expect(wrongPass.status).toBe(403);

    // 2. Enabling 2FA also requires a 2FA code to start linking.
    const twoFa = await app.request(
      "POST",
      "/api/auth/two-factor/enable",
      { password: TEST_OWNER.password },
      { "cf-connecting-ip": "203.0.113.41" },
    );
    expect(twoFa.status).toBe(200);
    const secret = new URL(twoFa.json.totpURI).searchParams.get("secret")!;
    expect(
      (
        await app.request(
          "POST",
          "/api/auth/two-factor/verify-totp",
          { code: totp(secret) },
          { "cf-connecting-ip": "203.0.113.41" },
        )
      ).status,
    ).toBe(200);

    const missing2fa = await app.request(
      "POST",
      "/api/auth/oidc/link",
      { password: TEST_OWNER.password },
      { "cf-connecting-ip": "203.0.113.42" },
    );
    expect(missing2fa.status).toBe(403);
    expect(missing2fa.json.reauth).toBe("twoFactor");
    expect(missing2fa.json.twoFactorRequired).toBe(true);

    // Confirmed link succeeds and sends a notification email upon completion.
    const startRes = await app.app.request("https://books.example.com/api/auth/oidc/link", {
      method: "POST",
      headers: {
        Cookie: app.getCookie(),
        "Content-Type": "application/json",
        "cf-connecting-ip": "203.0.113.43",
      },
      body: JSON.stringify({ password: TEST_OWNER.password, code: totp(secret) }),
    });
    expect(startRes.status).toBe(200);
    const authUrl = new URL(((await startRes.json()) as { authorizeUrl: string }).authorizeUrl);
    const stateCookie = extractCookie(startRes.headers, "freshbos_oidc_state");
    const now = Math.floor(Date.now() / 1000);
    idp.nextIdToken = () =>
      signJwt(ec, {
        iss: ISSUER,
        sub: "owner-reviewed-sub",
        aud: CLIENT_ID,
        exp: now + 300,
        nonce: authUrl.searchParams.get("nonce")!,
        email: TEST_OWNER.email,
      });
    const cbRes = await app.app.request(
      `https://books.example.com/api/auth/oidc/callback?code=c-link&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`,
      { headers: { Cookie: `${app.getCookie()}; ${stateCookie}` } },
    );
    expect(cbRes.status).toBe(303);
    expect(cbRes.headers.get("location")).toBe("/account?oidc=linked");
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 10));
    expect(
      sent.some((m) => m.to.includes(TEST_OWNER.email) && /single sign-on|linked/i.test(m.subject)),
    ).toBe(true);

    // 3. Changing password triggers access review listing the linked SSO identity.
    sent.length = 0;
    const changed = await app.request(
      "POST",
      "/api/auth/change-password",
      { currentPassword: TEST_OWNER.password, newPassword: "updated-owner-pass-2" },
      { "cf-connecting-ip": "203.0.113.44" },
    );
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 10));

    const review = await app.request("GET", "/api/auth/access-review");
    expect(review.status).toBe(200);
    expect(review.json.pending).toBe(true);
    expect(review.json.oidcLinks).toHaveLength(1);
    expect(review.json.oidcLinks[0]).toMatchObject({
      issuer: ISSUER,
      subject: "owner-reviewed-sub",
    });
    const pwMail = sent.find((m) => m.to.includes(TEST_OWNER.email) && /password/i.test(m.subject));
    expect(pwMail?.text).toMatch(/single sign-on/i);

    // 4. Revoke all unlinks SSO when the user has a password.
    const revoked = await app.request("POST", "/api/auth/access-review", { revokeAll: true });
    expect(revoked.status).toBe(200);
    expect(revoked.json.revokedOidcLinks).toBe(1);
    const linkAfter = await app.request("GET", "/api/auth/oidc/link");
    expect(linkAfter.json.link).toBeNull();

    // 5. Passwordless SSO user: kept linked on revokeAccessEverywhere, and can only set a first
    //    password within the recent sign-in window.
    const ssoStart = await app.app.request("https://books.example.com/api/auth/oidc/start");
    const su = new URL(ssoStart.headers.get("location")!);
    idp.nextIdToken = () =>
      signJwt(ec, {
        iss: ISSUER,
        sub: "sso-only-sub-7",
        aud: CLIENT_ID,
        exp: now + 300,
        nonce: su.searchParams.get("nonce")!,
        email: "riley@example.com",
        email_verified: true,
        given_name: "Riley",
        family_name: "Worker",
      });
    const ssoCb = await app.app.request(
      `https://books.example.com/api/auth/oidc/callback?code=c-sso&state=${encodeURIComponent(su.searchParams.get("state")!)}`,
      { headers: { Cookie: extractCookie(ssoStart.headers, "freshbos_oidc_state") } },
    );
    expect(ssoCb.status).toBe(303);
    expect(ssoCb.headers.get("location")).toBe("/");
    const rileyCookie = extractCookie(ssoCb.headers, "freshbos_session");
    app.setCookie(rileyCookie);

    const rileyRow = app.directory.sqlite
      .prepare("SELECT id FROM auth_user WHERE email = ?")
      .get("riley@example.com") as { id: string };

    // Revoking access for a passwordless user keeps their SSO link so they are not locked out.
    const keptRevoke = app.directory.service.revokeAccessEverywhere(rileyRow.id);
    expect(keptRevoke.oidcLinks).toBe(0);
    expect((await app.request("GET", "/api/auth/oidc/link")).json.link).not.toBeNull();

    // Backdate Riley's session past 10 minutes: setting a first password is refused.
    app.directory.sqlite
      .prepare("UPDATE auth_session SET created_at = ? WHERE user_id = ?")
      .run(Date.now() - 12 * 60 * 1000, rileyRow.id);
    const tooOld = await app.request(
      "POST",
      "/api/auth/change-password",
      { newPassword: "riley-first-password-1" },
      { "cf-connecting-ip": "203.0.113.45" },
    );
    expect(tooOld.status).toBe(403);
    expect(tooOld.json.reauth).toBe("recentSignIn");

    // Recent session (within 10 minutes) can set the first password.
    app.directory.sqlite
      .prepare("UPDATE auth_session SET created_at = ? WHERE user_id = ?")
      .run(Date.now() - 30 * 1000, rileyRow.id);
    const freshSet = await app.request(
      "POST",
      "/api/auth/change-password",
      { newPassword: "riley-first-password-1" },
      { "cf-connecting-ip": "203.0.113.46" },
    );
    expect(freshSet.status, JSON.stringify(freshSet.json)).toBe(200);
  });
});

describe("OIDC automatic provisioning limits", () => {
  async function provisioningApp(issuer: string, onTestFinished: (fn: () => void) => void) {
    const key = await createMockKey("ES256", "ec-limits");
    const idp: MockIdpState = { issuer, keys: [key] };
    const app = await setupOwnerApp(idp);
    onTestFinished(() => app.close());
    const now = Math.floor(Date.now() / 1000);
    const login = async (claims: Record<string, unknown>) => {
      app.setCookie("");
      const startRes = await app.app.request("https://books.example.com/api/auth/oidc/start");
      const u = new URL(startRes.headers.get("location")!);
      const state = u.searchParams.get("state")!;
      const nonce = u.searchParams.get("nonce")!;
      const stateCookie = extractCookie(startRes.headers, "freshbos_oidc_state");
      idp.nextIdToken = () =>
        signJwt(key, { iss: issuer, aud: CLIENT_ID, exp: now + 300, nonce, ...claims });
      return app.app.request(
        `https://books.example.com/api/auth/oidc/callback?code=c9&state=${encodeURIComponent(state)}`,
        { headers: { Cookie: stateCookie } },
      );
    };
    return { app, login };
  }

  it("gives a provisioned member the team's Default Client Access", async ({ onTestFinished }) => {
    const { app, login } = await provisioningApp(ISSUER, onTestFinished);
    const ownerCookie = app.getCookie();
    expect((await configureOidc(app, { autoProvision: true, defaultRole: "manager" })).status).toBe(
      200,
    );
    const team = await app.request("PUT", "/api/settings/team", {
      defaultClientAccess: { mode: "specific", clientIds: ["c-acme"] },
    });
    expect(team.status, JSON.stringify(team.json)).toBe(200);
    const res = await login({
      sub: "new-manager-1",
      email: "pat@example.com",
      email_verified: true,
      name: "Pat Example",
    });
    expect(extractCookie(res.headers, "freshbos_session")).toMatch(/^freshbos_session=/);
    app.setCookie(ownerCookie);
    const row = app.sqlite
      .prepare("SELECT raw_json FROM users WHERE email = ?")
      .get("pat@example.com") as { raw_json: string };
    expect(JSON.parse(row.raw_json).clientAccess).toEqual({
      mode: "specific",
      clientIds: ["c-acme"],
    });
  });

  it("doesn't bring back a deleted member, whatever email the provider now gives", async ({
    onTestFinished,
  }) => {
    const { app, login } = await provisioningApp(ISSUER, onTestFinished);
    const ownerCookie = app.getCookie();
    expect((await configureOidc(app, { autoProvision: true })).status).toBe(200);
    const first = await login({
      sub: "leaver-7",
      email: "leaver@example.com",
      email_verified: true,
      name: "Lee Leaver",
    });
    expect(extractCookie(first.headers, "freshbos_session")).toMatch(/^freshbos_session=/);
    app.setCookie(ownerCookie);
    const member = (await app.request("GET", "/api/team-members")).json.data.find(
      (m: { email: string }) => m.email === "leaver@example.com",
    );
    expect(member).toBeTruthy();
    expect(
      (
        await app.request("DELETE", `/api/team-members/${member.sourceId}`, {
          password: TEST_OWNER.password,
        })
      ).status,
    ).toBe(200);
    // Same provider identity, another email: refused.
    const back = await login({
      sub: "leaver-7",
      email: "leaver.new@example.com",
      email_verified: true,
      name: "Lee Leaver",
    });
    expect(oidcError(back)).toMatch(/removed/i);
    expect(extractCookie(back.headers, "freshbos_session")).toBe("");
    // Same email, a new provider identity: refused too.
    const again = await login({
      sub: "leaver-8",
      email: "leaver@example.com",
      email_verified: true,
      name: "Lee Leaver",
    });
    expect(extractCookie(again.headers, "freshbos_session")).toBe("");
  });

  it("lets in only the allowed email domains, and needs them for a shared issuer like Google", async ({
    onTestFinished,
  }) => {
    const google = "https://accounts.google.com";
    const { app, login } = await provisioningApp(google, onTestFinished);
    const refused = await configureOidc(app, { issuerUrl: google, autoProvision: true });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/allowed email domain/i);
    const saved = await configureOidc(app, {
      issuerUrl: google,
      autoProvision: true,
      allowedDomains: ["@Example.com"],
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.data.allowedDomains).toEqual(["example.com"]);
    // Another domain: refused.
    const outsider = await login({
      sub: "g-1",
      email: "someone@elsewhere.example.org",
      email_verified: true,
      hd: "elsewhere.example.org",
    });
    expect(oidcError(outsider)).toMatch(/domain/i);
    // The allowed domain on the email, but not a Workspace account of it (no `hd`): refused.
    const personal = await login({ sub: "g-2", email: "pat@example.com", email_verified: true });
    expect(oidcError(personal)).toMatch(/domain/i);
    expect(extractCookie(personal.headers, "freshbos_session")).toBe("");
    // A Workspace account of the allowed domain: provisioned.
    const member = await login({
      sub: "g-3",
      email: "lee@example.com",
      email_verified: true,
      hd: "example.com",
      name: "Lee Example",
    });
    expect(oidcError(member)).toBe("");
    expect(extractCookie(member.headers, "freshbos_session")).toMatch(/^freshbos_session=/);
  });
});
