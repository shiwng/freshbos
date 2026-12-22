/**
 * Worker configuration. Everything comes from the Worker `env` (cloudflare.config.ts text bindings,
 * secrets set with `cf workers secrets update`, and `.dev.vars` locally). Nothing here reads files or `process`.
 *
 * `loadRuntimeConfig(env)` validates the values with zod the first time it is called (the first
 * request) and throws one error that lists every problem, so a misconfigured deploy fails loudly
 * instead of misbehaving later.
 */
import { z } from "zod";
import { SENTRY_DSN_PATTERN } from "../../shared/error-tracking";
import { STRIPE_API_BASE } from "../stripe";
import { demoConfig, demoVars } from "../demo/config";
import type { RuntimeEnv } from "../app-context";

/** Optional vars and secrets. Bindings (FILES, EMAIL, AI) come from .cloudflare/types (`cf workers types`). */
export type FreshbosVars = {
  APP_URL?: string;
  ALLOWED_ORIGINS?: string;
  /** "development" for local dev. Anything else (or unset) is treated as production. */
  ENVIRONMENT?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** Stripe publishable key (pk_live_… / pk_test_…) for Charge card. Not secret. Overrides Settings → Payments. */
  STRIPE_PUBLISHABLE_KEY?: string;
  ADMIN_SEED_TOKEN?: string;
  BACKUP_TOKEN?: string;
  SETTINGS_ENCRYPTION_KEY?: string;
  /** Optional secret the first-run setup wizard asks for. Without it, production setup needs the code printed to the log. */
  SETUP_TOKEN?: string;
  APP_EVENTS_RETENTION_DAYS?: string;
  EMAIL_PROVIDER?: string;
  EMAIL_API_KEY?: string;
  RESEND_API_KEY?: string;
  POSTMARK_SERVER_TOKEN?: string;
  EMAIL_FROM?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_SECURE?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  SMTP_FROM?: string;
  SMTP_ALLOW_INSECURE?: string;
  /** Older, separate key for bank credentials. Defaults to SETTINGS_ENCRYPTION_KEY. */
  FRESHBOS_ENCRYPTION_KEY?: string;
  PLAID_CLIENT_ID?: string;
  PLAID_SECRET?: string;
  /** sandbox (default) or production. */
  PLAID_ENV?: string;
  /** Comma-separated ISO country codes for Plaid Link. Defaults to the business country. */
  PLAID_COUNTRY_CODES?: string;
  /** Comma-separated hosts SimpleFIN access URLs may point at. Default simplefin.org,*.simplefin.org. */
  SIMPLEFIN_ALLOWED_HOSTS?: string;
  /** The address receipts are emailed to (docs/receipts.md). When set, mail to other addresses is refused. */
  RECEIPTS_EMAIL?: string;
  /**
   * Development only: send every FreshBooks request (OAuth, API, files) to this origin instead, e.g.
   * a local mock FreshBooks for end-to-end tests. Ignored unless ENVIRONMENT is "development".
   */
  FRESHBOOKS_API_BASE_URL?: string;
  /**
   * Development only: send every Stripe API request to this origin instead of https://api.stripe.com,
   * e.g. scripts/mock-stripe.mjs for end-to-end tests. Refused unless ENVIRONMENT is "development"
   * (or it is https://api.stripe.com itself).
   */
  STRIPE_API_BASE_URL?: string;
  /** Google Cloud OAuth 2.0 Client ID for Google Drive off-site backups (docs/offsite-backups.md). */
  GOOGLE_CLIENT_ID?: string;
  /** Google Cloud OAuth 2.0 Client Secret for Google Drive off-site backups (docs/offsite-backups.md). */
  GOOGLE_CLIENT_SECRET?: string;
  /**
   * Development only: override Google OAuth origin (authorize + token endpoints) for tests.
   * Refused unless ENVIRONMENT is "development".
   */
  GOOGLE_OAUTH_BASE_URL?: string;
  /**
   * Development only: override Google Drive API origin (v3 API + resumable uploads) for tests.
   * Refused unless ENVIRONMENT is "development".
   */
  GOOGLE_DRIVE_API_BASE_URL?: string;
  /**
   * Development only: allow http://localhost / 127.0.0.1 OIDC issuers and endpoints for local testing.
   * Refused unless ENVIRONMENT is "development".
   */
  OIDC_ALLOW_LOCALHOST?: string;
  /** This copy's GitHub repository ("owner/name") for the update banner's links (docs/updating.md). */
  FRESHBOS_REPOSITORY?: string;
  /** "off" stops the check for newer releases (docs/updating.md). */
  UPDATE_CHECK?: string;
  /** Optional Sentry error tracking: your own project's DSN. Off when unset (docs/configuration.md). */
  SENTRY_DSN?: string;
  /** Share of errors sent to Sentry, 0 to 1 (default 1). */
  SENTRY_SAMPLE_RATE?: string;
  /** Share of requests traced, 0 to 1 (default 0: tracing off). */
  SENTRY_TRACES_SAMPLE_RATE?: string;
  /** "1" makes this Worker the public demo (docs/demo.md). Never set it on an install with real books. */
  DEMO_MODE?: string;
  /** Demo mode: hours until a visitor's demo deletes itself (default 4). */
  DEMO_TTL_HOURS?: string;
  /** Demo mode: most demos at once (default 200). */
  DEMO_MAX_ACTIVE?: string;
  /** Demo mode: most demos one IP address may start in a day (default 5). */
  DEMO_MAX_PER_IP_PER_DAY?: string;
  /** Demo mode: Cloudflare Turnstile's keys. Without both, no demo can be started. */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
};

declare global {
  namespace Cloudflare {
    // Vars and secrets are optional and not listed in cloudflare.config.ts, so `cf workers types` can't see them.
    interface Env extends Omit<FreshbosVars, keyof __Env> {}
  }
}

export type WorkerEnv = Cloudflare.Env;

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const numeric = (name: string, max = 5) =>
  optionalString.refine(
    (v) => v === undefined || new RegExp(`^\\d{1,${max}}$`).test(v),
    `${name} must be a whole number`,
  );

const sampleRate = (name: string) =>
  optionalString.refine(
    (v) => v === undefined || (/^\d*\.?\d+$/.test(v) && Number(v) >= 0 && Number(v) <= 1),
    `${name} must be a number from 0 to 1, e.g. 0.1`,
  );

const VarsSchema = z
  .object({
    APP_URL: optionalString.refine(
      (v) => v === undefined || /^https?:\/\/[^/]+/.test(v),
      "APP_URL must be an absolute http(s) URL, e.g. https://books.example.com",
    ),
    ALLOWED_ORIGINS: optionalString,
    ENVIRONMENT: optionalString,
    STRIPE_SECRET_KEY: optionalString,
    STRIPE_WEBHOOK_SECRET: optionalString,
    STRIPE_PUBLISHABLE_KEY: optionalString.refine(
      (v) => v === undefined || /^pk_(live|test)_[A-Za-z0-9]+$/.test(v),
      "STRIPE_PUBLISHABLE_KEY must be a Stripe publishable key that starts with pk_live_ or pk_test_ (Stripe Dashboard → Developers → API keys)",
    ),
    ADMIN_SEED_TOKEN: optionalString.refine(
      (v) => v === undefined || v.length >= 16,
      "ADMIN_SEED_TOKEN must be at least 16 characters (e.g. `openssl rand -hex 32`)",
    ),
    BACKUP_TOKEN: optionalString.refine(
      (v) => v === undefined || v.length >= 16,
      "BACKUP_TOKEN must be at least 16 characters (e.g. `openssl rand -hex 32`)",
    ),
    SETTINGS_ENCRYPTION_KEY: optionalString.refine(
      (v) => v === undefined || v.length >= 32,
      "SETTINGS_ENCRYPTION_KEY must be at least 32 characters (e.g. `openssl rand -base64 32`)",
    ),
    SETUP_TOKEN: optionalString.refine(
      (v) => v === undefined || v.length >= 12,
      "SETUP_TOKEN must be at least 12 characters (e.g. `openssl rand -hex 16`)",
    ),
    APP_EVENTS_RETENTION_DAYS: numeric("APP_EVENTS_RETENTION_DAYS"),
    EMAIL_PROVIDER: optionalString.refine(
      (v) =>
        v === undefined || ["smtp", "cloudflare", "resend", "postmark"].includes(v.toLowerCase()),
      "EMAIL_PROVIDER must be smtp, cloudflare, resend or postmark",
    ),
    SMTP_PORT: numeric("SMTP_PORT"),
    FRESHBOS_ENCRYPTION_KEY: optionalString.refine(
      (v) => v === undefined || v.length >= 32,
      "FRESHBOS_ENCRYPTION_KEY must be at least 32 characters. Leave it unset to use SETTINGS_ENCRYPTION_KEY",
    ),
    PLAID_CLIENT_ID: optionalString,
    PLAID_SECRET: optionalString,
    PLAID_ENV: optionalString.refine(
      (v) => v === undefined || ["sandbox", "production"].includes(v.toLowerCase()),
      "PLAID_ENV must be sandbox or production",
    ),
    PLAID_COUNTRY_CODES: optionalString.refine(
      (v) => v === undefined || /^[A-Za-z]{2}(\s*,\s*[A-Za-z]{2})*$/.test(v),
      "PLAID_COUNTRY_CODES must be comma-separated two-letter country codes, e.g. US,CA",
    ),
    SIMPLEFIN_ALLOWED_HOSTS: optionalString,
    RECEIPTS_EMAIL: optionalString.refine(
      (v) => v === undefined || /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v),
      "RECEIPTS_EMAIL must be an email address, e.g. receipts@books.example.com",
    ),
    SENTRY_DSN: optionalString.refine(
      (v) => v === undefined || SENTRY_DSN_PATTERN.test(v),
      "SENTRY_DSN must be a Sentry DSN like https://<key>@o123.ingest.sentry.io/456 (Sentry → Project Settings → Client Keys)",
    ),
    SENTRY_SAMPLE_RATE: sampleRate("SENTRY_SAMPLE_RATE"),
    SENTRY_TRACES_SAMPLE_RATE: sampleRate("SENTRY_TRACES_SAMPLE_RATE"),
    STRIPE_API_BASE_URL: optionalString.refine(
      (v) => v === undefined || httpOrigin(v) !== null,
      "STRIPE_API_BASE_URL must be an absolute http(s) URL, e.g. http://localhost:4392",
    ),
    GOOGLE_CLIENT_ID: optionalString,
    GOOGLE_CLIENT_SECRET: optionalString,
    GOOGLE_OAUTH_BASE_URL: optionalString.refine(
      (v) => v === undefined || httpOrigin(v) !== null,
      "GOOGLE_OAUTH_BASE_URL must be an absolute http(s) URL, e.g. http://localhost:4393",
    ),
    GOOGLE_DRIVE_API_BASE_URL: optionalString.refine(
      (v) => v === undefined || httpOrigin(v) !== null,
      "GOOGLE_DRIVE_API_BASE_URL must be an absolute http(s) URL, e.g. http://localhost:4394",
    ),
    OIDC_ALLOW_LOCALHOST: optionalString,
    DEMO_MODE: optionalString,
    DEMO_TTL_HOURS: optionalString.refine(
      (v) => v === undefined || (/^\d{1,3}(\.\d+)?$/.test(v) && Number(v) > 0 && Number(v) <= 168),
      "DEMO_TTL_HOURS must be a number of hours above 0, up to 168",
    ),
    DEMO_MAX_ACTIVE: numeric("DEMO_MAX_ACTIVE"),
    DEMO_MAX_PER_IP_PER_DAY: numeric("DEMO_MAX_PER_IP_PER_DAY"),
    TURNSTILE_SITE_KEY: optionalString,
    TURNSTILE_SECRET_KEY: optionalString,
  })
  .superRefine((v, ctx) => {
    // A fake Stripe is for development and tests only: a production Worker must talk to Stripe.
    const origin = v.STRIPE_API_BASE_URL ? httpOrigin(v.STRIPE_API_BASE_URL) : null;
    if (origin && origin !== STRIPE_API_BASE && v.ENVIRONMENT !== "development") {
      ctx.addIssue({
        code: "custom",
        path: ["STRIPE_API_BASE_URL"],
        message: `STRIPE_API_BASE_URL is for development only (ENVIRONMENT=development). Remove it, or set it to ${STRIPE_API_BASE}`,
      });
    }
    if (v.GOOGLE_OAUTH_BASE_URL && v.ENVIRONMENT !== "development") {
      ctx.addIssue({
        code: "custom",
        path: ["GOOGLE_OAUTH_BASE_URL"],
        message:
          "GOOGLE_OAUTH_BASE_URL is for development only (ENVIRONMENT=development). Remove it in production.",
      });
    }
    if (v.GOOGLE_DRIVE_API_BASE_URL && v.ENVIRONMENT !== "development") {
      ctx.addIssue({
        code: "custom",
        path: ["GOOGLE_DRIVE_API_BASE_URL"],
        message:
          "GOOGLE_DRIVE_API_BASE_URL is for development only (ENVIRONMENT=development). Remove it in production.",
      });
    }
    if (v.OIDC_ALLOW_LOCALHOST && v.ENVIRONMENT !== "development") {
      ctx.addIssue({
        code: "custom",
        path: ["OIDC_ALLOW_LOCALHOST"],
        message:
          "OIDC_ALLOW_LOCALHOST is for development only (ENVIRONMENT=development). Remove it in production.",
      });
    }
  });

/** The origin of an absolute http(s) URL, or null. */
function httpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

export type RuntimeConfig = {
  /** Runtime settings the ops read (ctx.env). */
  runtimeEnv: RuntimeEnv;
  adminSeedToken: string | null;
  /** BACKUP_TOKEN: only /api/admin/export and /api/admin/export-file accept it. */
  backupToken: string | null;
  settingsEncryptionKey: string | null;
  /** String vars/secrets for optional integrations (email). Never sent to the browser. */
  vars: Record<string, string>;
};

const cache = new WeakMap<object, RuntimeConfig>();

/** Validates the Worker env once per env object and returns the parsed config. */
export function loadRuntimeConfig(env: WorkerEnv): RuntimeConfig {
  const cached = cache.get(env);
  if (cached) return cached;

  const vars: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") vars[key] = value;
    else if (key === "UPDATE_CHECK" && (typeof value === "boolean" || typeof value === "number"))
      vars[key] = String(value);
  }

  const parsed = VarsSchema.safeParse(vars);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(
      `Invalid Freshbos configuration (check cloudflare.config.ts env, secrets and .dev.vars):\n${problems}`,
    );
  }
  const v = parsed.data;
  const demo = demoConfig(v, v.ENVIRONMENT !== "development");
  const config: RuntimeConfig = {
    runtimeEnv: {
      runtime: "worker",
      // Freshbos is served at the root of its address: a pasted page address would break every link.
      appUrl: v.APP_URL ? httpOrigin(v.APP_URL) : null,
      production: v.ENVIRONMENT !== "development",
      allowedOrigins: (v.ALLOWED_ORIGINS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      stripeSecretKey: v.STRIPE_SECRET_KEY ?? null,
      stripeWebhookSecret: v.STRIPE_WEBHOOK_SECRET ?? null,
      stripePublishableKey: v.STRIPE_PUBLISHABLE_KEY ?? null,
      stripeApiBase: v.STRIPE_API_BASE_URL ? httpOrigin(v.STRIPE_API_BASE_URL) : null,
      vars,
      eventRetentionDays:
        v.APP_EVENTS_RETENTION_DAYS !== undefined ? Number(v.APP_EVENTS_RETENTION_DAYS) : undefined,
      setupProtection: v.SETUP_TOKEN ? "token" : v.ENVIRONMENT !== "development" ? "code" : "off",
      setupToken: v.SETUP_TOKEN ?? null,
    },
    adminSeedToken: v.ADMIN_SEED_TOKEN ?? null,
    backupToken: v.BACKUP_TOKEN ?? null,
    settingsEncryptionKey: v.SETTINGS_ENCRYPTION_KEY ?? null,
    vars,
  };
  if (demo) {
    // The public demo: no install-wide keys, tokens or setup, whatever the Worker was given.
    config.vars = demoVars(vars);
    config.adminSeedToken = null;
    config.backupToken = null;
    config.runtimeEnv = {
      ...config.runtimeEnv,
      stripeSecretKey: null,
      stripeWebhookSecret: null,
      stripePublishableKey: null,
      vars: config.vars,
      setupToken: null,
      demo,
    };
  }
  cache.set(env, config);
  return config;
}
