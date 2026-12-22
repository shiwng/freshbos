/**
 * Demo mode (docs/demo.md, #1219): a public copy of Freshbos where every visitor gets a business of
 * their own, filled with fictional data, that deletes itself a few hours later. On only when the
 * Worker has DEMO_MODE=1 (`pnpm run deploy:demo`); `demoConfig` is null everywhere else, and every
 * demo rule in the code starts from that.
 */

/** Cloudflare's documented keys that always pass, for testing. https://developers.cloudflare.com/turnstile/troubleshooting/testing/ */
export const TURNSTILE_TEST_SITE_KEY = "1x00000000000000000000AA";
export const TURNSTILE_TEST_SECRET_KEY = "1x0000000000000000000000000000000AA";

export type DemoConfig = {
  /** How long a demo lives (DEMO_TTL_HOURS). */
  ttlMs: number;
  /** Most demos at once (DEMO_MAX_ACTIVE). */
  maxActive: number;
  /** Most demos one address may start in a day (DEMO_MAX_PER_IP_PER_DAY). */
  maxPerIpPerDay: number;
  /** Null: demos can't be started (never the test keys outside local development). */
  turnstile: { siteKey: string; secretKey: string } | null;
};

export const DEMO_DEFAULTS = { ttlHours: 4, maxActive: 200, maxPerIpPerDay: 5 };

/** DEMO_MODE as the Worker reads it: only "1" or "true" turns it on. */
export function isDemoMode(value: unknown): boolean {
  return value === "1" || value === "true";
}

/** Turnstile's testing keys: 1x… always passes, 2x… always fails, 3x… asks (or "already spent"). */
const isTurnstileTestKey = (key: string) => /^[123]x0{10,}/.test(key);

export function demoConfig(
  vars: {
    DEMO_MODE?: string;
    DEMO_TTL_HOURS?: string;
    DEMO_MAX_ACTIVE?: string;
    DEMO_MAX_PER_IP_PER_DAY?: string;
    TURNSTILE_SITE_KEY?: string;
    TURNSTILE_SECRET_KEY?: string;
  },
  production: boolean,
): DemoConfig | null {
  if (!isDemoMode(vars.DEMO_MODE)) return null;
  let siteKey = vars.TURNSTILE_SITE_KEY;
  let secretKey = vars.TURNSTILE_SECRET_KEY;
  if (production) {
    // A test key would let any script start demos.
    if (siteKey && isTurnstileTestKey(siteKey)) siteKey = undefined;
    if (secretKey && isTurnstileTestKey(secretKey)) secretKey = undefined;
  } else if (!siteKey && !secretKey) {
    siteKey = TURNSTILE_TEST_SITE_KEY;
    secretKey = TURNSTILE_TEST_SECRET_KEY;
  }
  const number = (value: string | undefined, fallback: number) =>
    value === undefined ? fallback : Number(value);
  return {
    ttlMs: number(vars.DEMO_TTL_HOURS, DEMO_DEFAULTS.ttlHours) * 60 * 60 * 1000,
    maxActive: number(vars.DEMO_MAX_ACTIVE, DEMO_DEFAULTS.maxActive),
    maxPerIpPerDay: number(vars.DEMO_MAX_PER_IP_PER_DAY, DEMO_DEFAULTS.maxPerIpPerDay),
    turnstile: siteKey && secretKey ? { siteKey, secretKey } : null,
  };
}

/**
 * The Worker's variables without anything that reaches outside or opens an admin door: a demo
 * Worker given the settings of a real one (a copied secrets file) still can't use them.
 */
const DEMO_DROPPED_VARS =
  /^(?:STRIPE_(?!API_BASE_URL$)|SMTP_|EMAIL_|RESEND_|POSTMARK_|PLAID_|SIMPLEFIN_|GOOGLE_|FRESHBOOKS_|OIDC_|RECEIPTS_EMAIL$|ADMIN_SEED_TOKEN$|BACKUP_TOKEN$|TURNSTILE_SECRET_KEY$)/;

export function demoVars(vars: Record<string, string>): Record<string, string> {
  const kept = Object.entries(vars).filter(([name]) => !DEMO_DROPPED_VARS.test(name));
  // The operator updates the demo; its visitors can't.
  return { ...Object.fromEntries(kept), UPDATE_CHECK: "off" };
}
