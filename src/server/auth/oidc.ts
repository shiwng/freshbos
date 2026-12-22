/**
 * OpenID Connect (OIDC) Relying Party implementation using Web Crypto API (`crypto.subtle`).
 * Zero external dependencies to stay within the Cloudflare Worker bundle size budget.
 *
 * Covers SSRF-guarded discovery/token/JWKS/userinfo fetches, Authorization Code + PKCE (S256),
 * and JWT signature + claim verification (RS256/384/512, PS256/384/512, ES256/384/512, EdDSA).
 */
import { publicHostProblem } from "../webhooks/destination";

export const OIDC_NON_OWNER_ROLES = [
  "employee",
  "contractor",
  "accountant",
  "manager",
  "admin",
] as const;
export type OidcDefaultRole = (typeof OIDC_NON_OWNER_ROLES)[number];

export function isOidcDefaultRole(value: unknown): value is OidcDefaultRole {
  return typeof value === "string" && (OIDC_NON_OWNER_ROLES as readonly string[]).includes(value);
}

/**
 * Issuers anyone can get an account from (Google, Microsoft's multi-tenant endpoints, Apple,
 * GitLab.com): automatic provisioning with one of them must name the email domains it lets in, or
 * any account there would become a member.
 */
const SHARED_ISSUERS = new Set([
  "https://accounts.google.com",
  "https://appleid.apple.com",
  "https://gitlab.com",
  "https://login.microsoftonline.com/common/v2.0",
  "https://login.microsoftonline.com/organizations/v2.0",
  "https://login.microsoftonline.com/consumers/v2.0",
  "https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0",
]);

export function isSharedOidcIssuer(issuer: string): boolean {
  return SHARED_ISSUERS.has(stripTrailingSlash(issuer.trim()).toLowerCase());
}

/** Google's issuer, whose ID tokens carry `hd` (the Workspace domain) for Workspace accounts. */
export function isGoogleIssuer(issuer: string): boolean {
  return stripTrailingSlash(issuer.trim()).toLowerCase() === "https://accounts.google.com";
}

const MAX_ALLOWED_DOMAINS = 20;
const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Allowed email domains for automatic provisioning, from a list or a comma/space-separated string:
 * lowercased, without a leading `@`, deduplicated. Returns an error for anything that isn't a domain.
 */
export function normalizeAllowedDomains(
  input: unknown,
): { ok: true; domains: string[] } | { ok: false; error: string } {
  const parts = (Array.isArray(input) ? input.map(String) : String(input ?? "").split(/[\s,;]+/))
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
  const domains = [...new Set(parts)];
  if (domains.length > MAX_ALLOWED_DOMAINS)
    return { ok: false, error: `List at most ${MAX_ALLOWED_DOMAINS} allowed email domains.` };
  const bad = domains.find((d) => !DOMAIN.test(d));
  if (bad) return { ok: false, error: `"${bad.slice(0, 80)}" isn't an email domain.` };
  return { ok: true, domains };
}

/** Whether `email`'s domain is exactly one of `domains`. */
export function emailDomainAllowed(email: string, domains: readonly string[]): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  return domains.includes(
    email
      .slice(at + 1)
      .trim()
      .toLowerCase(),
  );
}

export type OidcFetcher = (input: string, init?: RequestInit) => Promise<Response>;

export type OidcNetOpts = {
  fetch?: OidcFetcher;
  /** Development-only escape hatch (`ENVIRONMENT=development` + `OIDC_ALLOW_LOCALHOST=1`). */
  allowLocalhost?: boolean;
  /** Freshbos's own public origin (never allowed as an IdP target). */
  ownOrigin?: string;
};

export type OidcDiscovery = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | null;
  tokenAuthMethods: string[];
};

export type VerifiedIdToken = {
  iss: string;
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  givenName: string | null;
  familyName: string | null;
  /** Google's `hd` claim: the Google Workspace domain of the account, absent for personal accounts. */
  hostedDomain?: string | null;
};

const OIDC_FETCH_TIMEOUT_MS = 8_000;
const OIDC_MAX_RESPONSE_BYTES = 128 * 1024;
const CLOCK_SKEW_SECONDS = 60;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/** Strips trailing slashes so `https://id.example.com/` and `https://id.example.com` match cleanly. */
export function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/**
 * Validates any OIDC URL (issuer, authorization, token, JWKS, userinfo) against SSRF:
 * - https only (http loopback allowed only when `allowLocalhost` is explicitly enabled in dev)
 * - no embedded credentials
 * - not Freshbos's own origin
 * - public hostname / IP only (`publicHostProblem` blocks loopback, RFC1918, link-local, internal)
 */
export function checkOidcUrl(
  raw: string,
  opts: { allowLocalhost?: boolean; ownOrigin?: string; requireNoQuery?: boolean } = {},
): { ok: true; url: URL } | { ok: false; error: string } {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { ok: false, error: "URL is required." };
  if (trimmed.length > 2000) return { ok: false, error: "URL is too long." };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, error: "Enter a valid URL starting with https://." };
  }
  if (url.username || url.password) {
    return { ok: false, error: "URL cannot contain a username or password." };
  }
  if (opts.requireNoQuery && (url.search || url.hash)) {
    return { ok: false, error: "Issuer URL cannot contain query parameters or a fragment." };
  }
  if (opts.ownOrigin && url.origin === opts.ownOrigin) {
    return { ok: false, error: "OIDC URL cannot point to this Freshbos server." };
  }
  const loopbackAllowed = Boolean(opts.allowLocalhost) && isLoopbackHost(url.hostname);
  if (loopbackAllowed) {
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return { ok: false, error: "URL must use https:// (or http:// on localhost in dev)." };
    }
    return { ok: true, url };
  }
  if (url.protocol !== "https:") {
    return { ok: false, error: "OIDC URL must use https://." };
  }
  const problem = publicHostProblem(url.hostname);
  if (problem) return { ok: false, error: problem };
  return { ok: true, url };
}

/** Normalizes and SSRF-validates an OIDC Issuer URL. */
export function normalizeIssuerUrl(
  raw: string,
  opts: { allowLocalhost?: boolean; ownOrigin?: string } = {},
): { ok: true; issuer: string } | { ok: false; error: string } {
  const checked = checkOidcUrl(raw, { ...opts, requireNoQuery: true });
  if (!checked.ok) return checked;
  return { ok: true, issuer: stripTrailingSlash(checked.url.toString()) };
}

/** Outbound SSRF-guarded fetch: checks URL, disables redirects, enforces timeout and byte limit. */
async function guardedOidcJson<T>(
  rawUrl: string,
  init: RequestInit,
  opts: OidcNetOpts,
): Promise<T> {
  const checked = checkOidcUrl(rawUrl, {
    allowLocalhost: opts.allowLocalhost,
    ownOrigin: opts.ownOrigin,
  });
  if (!checked.ok) throw new Error(checked.error);
  const fetcher: OidcFetcher = opts.fetch ?? ((input, i) => fetch(input, i));
  const res = await fetcher(checked.url.toString(), {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("Identity provider returned an unexpected redirect.");
  }
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > OIDC_MAX_RESPONSE_BYTES) {
    throw new Error("Identity provider response is too large.");
  }
  let text: string;
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > OIDC_MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error("Identity provider response is too large.");
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    text = new TextDecoder().decode(merged);
  } else {
    text = await res.text();
    if (text.length > OIDC_MAX_RESPONSE_BYTES) {
      throw new Error("Identity provider response is too large.");
    }
  }
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`Identity provider returned invalid JSON (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    const errObj = json && typeof json === "object" ? (json as Record<string, unknown>) : null;
    const detail =
      typeof errObj?.error_description === "string"
        ? errObj.error_description
        : typeof errObj?.error === "string"
          ? errObj.error
          : `HTTP ${res.status}`;
    throw new Error(`Identity provider request failed: ${detail.slice(0, 200)}`);
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new Error("Identity provider returned an unexpected response shape.");
  }
  return json as T;
}

/** Fetches and validates `<issuer>/.well-known/openid-configuration`. */
export async function fetchOidcDiscovery(
  issuerUrl: string,
  opts: OidcNetOpts = {},
): Promise<OidcDiscovery> {
  const norm = normalizeIssuerUrl(issuerUrl, opts);
  if (!norm.ok) throw new Error(norm.error);
  const discoveryUrl = `${norm.issuer}/.well-known/openid-configuration`;
  const doc = await guardedOidcJson<Record<string, unknown>>(
    discoveryUrl,
    { method: "GET", headers: { accept: "application/json" } },
    opts,
  );
  const issuer = typeof doc.issuer === "string" ? doc.issuer.trim() : "";
  if (!issuer || stripTrailingSlash(issuer) !== norm.issuer) {
    throw new Error("Discovery document issuer does not match the configured Issuer URL.");
  }
  const authorizationEndpoint =
    typeof doc.authorization_endpoint === "string" ? doc.authorization_endpoint.trim() : "";
  const tokenEndpoint = typeof doc.token_endpoint === "string" ? doc.token_endpoint.trim() : "";
  const jwksUri = typeof doc.jwks_uri === "string" ? doc.jwks_uri.trim() : "";
  const userinfoEndpoint =
    typeof doc.userinfo_endpoint === "string" && doc.userinfo_endpoint.trim()
      ? doc.userinfo_endpoint.trim()
      : null;

  for (const [label, value] of [
    ["authorization_endpoint", authorizationEndpoint],
    ["token_endpoint", tokenEndpoint],
    ["jwks_uri", jwksUri],
  ] as const) {
    if (!value) throw new Error(`Discovery document is missing ${label}.`);
    const check = checkOidcUrl(value, opts);
    if (!check.ok) throw new Error(`Invalid ${label}: ${check.error}`);
  }
  if (userinfoEndpoint) {
    const check = checkOidcUrl(userinfoEndpoint, opts);
    if (!check.ok) throw new Error(`Invalid userinfo_endpoint: ${check.error}`);
  }
  const tokenAuthMethods = Array.isArray(doc.token_endpoint_auth_methods_supported)
    ? doc.token_endpoint_auth_methods_supported.filter((v): v is string => typeof v === "string")
    : [];
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    jwksUri,
    userinfoEndpoint,
    tokenAuthMethods,
  };
}

// ---------------------------------------------------------------------------
// Base64url & PKCE (S256)
// ---------------------------------------------------------------------------

export function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function base64UrlDecode(str: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) throw new Error("Invalid base64url encoding.");
  const padded =
    str.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Generates a random PKCE S256 verifier and challenge. */
export async function generatePkceS256(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const codeVerifier = base64UrlEncode(bytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const codeChallenge = base64UrlEncode(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

// ---------------------------------------------------------------------------
// Token exchange & optional UserInfo
// ---------------------------------------------------------------------------

export async function exchangeOidcCode(
  discovery: OidcDiscovery,
  params: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    clientId: string;
    clientSecret: string | null;
  },
  opts: OidcNetOpts = {},
): Promise<{ idToken: string; accessToken: string | null }> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
    client_id: params.clientId,
  });
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (params.clientSecret) {
    // Prefer client_secret_basic unless the discovery doc explicitly supports only client_secret_post.
    const postOnly =
      discovery.tokenAuthMethods.includes("client_secret_post") &&
      !discovery.tokenAuthMethods.includes("client_secret_basic");
    if (postOnly) {
      form.set("client_secret", params.clientSecret);
    } else {
      const creds = `${encodeURIComponent(params.clientId)}:${encodeURIComponent(params.clientSecret)}`;
      headers.authorization = `Basic ${btoa(creds)}`;
    }
  }
  const body = await guardedOidcJson<Record<string, unknown>>(
    discovery.tokenEndpoint,
    { method: "POST", headers, body: form.toString() },
    opts,
  );
  const idToken = typeof body.id_token === "string" ? body.id_token.trim() : "";
  if (!idToken) throw new Error("Identity provider did not return an ID token.");
  const accessToken =
    typeof body.access_token === "string" && body.access_token.trim()
      ? body.access_token.trim()
      : null;
  return { idToken, accessToken };
}

export async function fetchOidcUserinfo(
  userinfoEndpoint: string,
  accessToken: string,
  expectedSub: string,
  opts: OidcNetOpts = {},
): Promise<{
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  givenName: string | null;
  familyName: string | null;
}> {
  const doc = await guardedOidcJson<Record<string, unknown>>(
    userinfoEndpoint,
    {
      method: "GET",
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
      },
    },
    opts,
  );
  // OIDC Core §5.3.4: sub returned by UserInfo MUST exactly match the ID token's sub.
  if (doc.sub !== expectedSub) {
    throw new Error("UserInfo subject does not match the ID token.");
  }
  return extractProfileClaims(doc);
}

// ---------------------------------------------------------------------------
// JWKS & JWT signature verification (Web Crypto)
// ---------------------------------------------------------------------------

type AlgSpec = {
  kty: "RSA" | "EC" | "OKP";
  crv?: string;
  importAlgo: RsaHashedImportParams | EcKeyImportParams | Algorithm;
  verifyAlgo: AlgorithmIdentifier | RsaPssParams | EcdsaParams;
};

const ALG_SPECS: Record<string, AlgSpec> = {
  RS256: {
    kty: "RSA",
    importAlgo: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    verifyAlgo: "RSASSA-PKCS1-v1_5",
  },
  RS384: {
    kty: "RSA",
    importAlgo: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" },
    verifyAlgo: "RSASSA-PKCS1-v1_5",
  },
  RS512: {
    kty: "RSA",
    importAlgo: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" },
    verifyAlgo: "RSASSA-PKCS1-v1_5",
  },
  PS256: {
    kty: "RSA",
    importAlgo: { name: "RSA-PSS", hash: "SHA-256" },
    verifyAlgo: { name: "RSA-PSS", saltLength: 32 },
  },
  PS384: {
    kty: "RSA",
    importAlgo: { name: "RSA-PSS", hash: "SHA-384" },
    verifyAlgo: { name: "RSA-PSS", saltLength: 48 },
  },
  PS512: {
    kty: "RSA",
    importAlgo: { name: "RSA-PSS", hash: "SHA-512" },
    verifyAlgo: { name: "RSA-PSS", saltLength: 64 },
  },
  ES256: {
    kty: "EC",
    crv: "P-256",
    importAlgo: { name: "ECDSA", namedCurve: "P-256" },
    verifyAlgo: { name: "ECDSA", hash: "SHA-256" },
  },
  ES384: {
    kty: "EC",
    crv: "P-384",
    importAlgo: { name: "ECDSA", namedCurve: "P-384" },
    verifyAlgo: { name: "ECDSA", hash: "SHA-384" },
  },
  ES512: {
    kty: "EC",
    crv: "P-521",
    importAlgo: { name: "ECDSA", namedCurve: "P-521" },
    verifyAlgo: { name: "ECDSA", hash: "SHA-512" },
  },
  EdDSA: {
    kty: "OKP",
    crv: "Ed25519",
    importAlgo: { name: "Ed25519" },
    verifyAlgo: "Ed25519",
  },
};

export async function fetchJwks(jwksUri: string, opts: OidcNetOpts = {}): Promise<JsonWebKey[]> {
  const doc = await guardedOidcJson<{ keys?: unknown }>(
    jwksUri,
    { method: "GET", headers: { accept: "application/json" } },
    opts,
  );
  if (!Array.isArray(doc.keys) || doc.keys.length === 0) {
    throw new Error("JWKS endpoint returned no signing keys.");
  }
  return doc.keys.filter(
    (k): k is JsonWebKey => Boolean(k) && typeof k === "object" && !Array.isArray(k),
  );
}

/** Verifies an OIDC ID token's signature (against JWKS) and validates all required claims. */
export async function verifyIdToken(
  idToken: string,
  expected: {
    issuer: string;
    clientId: string;
    nonce: string;
    jwksUri: string;
    nowSec?: number;
  },
  opts: OidcNetOpts = {},
): Promise<VerifiedIdToken> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("ID token is not a valid JWT.");
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlDecode(headerB64))) as Record<
      string,
      unknown
    >;
    payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64))) as Record<
      string,
      unknown
    >;
    signature = base64UrlDecode(sigB64);
  } catch {
    throw new Error("ID token could not be decoded.");
  }

  // No extension Freshbos understands is ever critical (RFC 7515 §4.1.11): refuse any.
  if (header.crit !== undefined) throw new Error("ID token uses unsupported critical headers.");
  const alg = typeof header.alg === "string" ? header.alg : "";
  const spec = Object.hasOwn(ALG_SPECS, alg) ? ALG_SPECS[alg] : undefined;
  if (!spec) throw new Error(`Unsupported ID token signing algorithm: ${alg || "none"}.`);

  const kid = typeof header.kid === "string" ? header.kid : null;
  const keys = await fetchJwks(expected.jwksUri, opts);
  const candidates = keys.filter((k) => {
    const rec = k as Record<string, unknown>;
    if (rec.kty !== spec.kty) return false;
    if (spec.crv && rec.crv !== spec.crv) return false;
    if (rec.use && rec.use !== "sig") return false;
    if (rec.alg && rec.alg !== alg) return false;
    if (kid && rec.kid !== kid) return false;
    return true;
  });
  if (candidates.length === 0) {
    throw new Error("No matching signing key found in the identity provider's JWKS.");
  }

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  let verified = false;
  for (const jwk of candidates) {
    try {
      const publicJwk: JsonWebKey = { ...jwk };
      delete publicJwk.d;
      delete publicJwk.p;
      delete publicJwk.q;
      delete publicJwk.dp;
      delete publicJwk.dq;
      delete publicJwk.qi;
      const key = await crypto.subtle.importKey("jwk", publicJwk, spec.importAlgo, false, [
        "verify",
      ]);
      if (await crypto.subtle.verify(spec.verifyAlgo, key, signature, signingInput)) {
        verified = true;
        break;
      }
    } catch {
      // Try next candidate key.
    }
  }
  if (!verified) throw new Error("ID token signature verification failed.");

  // Validate standard OIDC claims (OIDC Core §3.1.3.7).
  const iss = typeof payload.iss === "string" ? payload.iss.trim() : "";
  if (!iss || stripTrailingSlash(iss) !== stripTrailingSlash(expected.issuer)) {
    throw new Error("ID token issuer mismatch.");
  }
  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  if (!sub || sub.length > 255) throw new Error("ID token is missing a valid subject (sub).");

  const aud = payload.aud;
  const audList = typeof aud === "string" ? [aud] : Array.isArray(aud) ? aud : [];
  if (!audList.includes(expected.clientId)) {
    throw new Error("ID token audience does not match Client ID.");
  }
  if ((audList.length > 1 || payload.azp !== undefined) && payload.azp !== expected.clientId) {
    throw new Error("ID token authorized party (azp) does not match Client ID.");
  }

  const now = expected.nowSec ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    throw new Error("ID token is missing expiration (exp).");
  }
  if (now > payload.exp + CLOCK_SKEW_SECONDS) {
    throw new Error("ID token has expired.");
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== "number" ||
      !Number.isFinite(payload.nbf) ||
      now + CLOCK_SKEW_SECONDS < payload.nbf)
  ) {
    throw new Error("ID token is not yet valid.");
  }
  if (typeof payload.nonce !== "string" || payload.nonce !== expected.nonce) {
    throw new Error("ID token nonce mismatch.");
  }

  return {
    iss: stripTrailingSlash(iss),
    sub,
    ...extractProfileClaims(payload),
    hostedDomain:
      typeof payload.hd === "string" && payload.hd.trim() ? payload.hd.trim().toLowerCase() : null,
  };
}

function extractProfileClaims(claims: Record<string, unknown>) {
  const email =
    typeof claims.email === "string" && claims.email.trim()
      ? claims.email.trim().toLowerCase()
      : null;
  const name =
    typeof claims.name === "string" && claims.name.trim() ? claims.name.trim().slice(0, 200) : null;
  const givenName =
    typeof claims.given_name === "string" && claims.given_name.trim()
      ? claims.given_name.trim().slice(0, 100)
      : null;
  const familyName =
    typeof claims.family_name === "string" && claims.family_name.trim()
      ? claims.family_name.trim().slice(0, 100)
      : null;
  return {
    email,
    emailVerified: claims.email_verified === true,
    name,
    givenName,
    familyName,
  };
}

/** Derives first/last name for a newly provisioned member from OIDC profile claims. */
export function splitOidcName(claims: {
  givenName: string | null;
  familyName: string | null;
  name: string | null;
  email: string;
}): { firstName: string; lastName: string } {
  if (claims.givenName) {
    return { firstName: claims.givenName, lastName: claims.familyName ?? "" };
  }
  if (claims.name) {
    const space = claims.name.indexOf(" ");
    if (space < 0) return { firstName: claims.name, lastName: claims.familyName ?? "" };
    return {
      firstName: claims.name.slice(0, space).trim(),
      lastName: claims.name.slice(space + 1).trim(),
    };
  }
  const local =
    claims.email
      .split("@")[0]
      ?.replaceAll(/[._-]+/g, " ")
      .trim() || "Member";
  return { firstName: local.slice(0, 100), lastName: "" };
}
