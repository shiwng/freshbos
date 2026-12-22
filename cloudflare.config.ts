// Cloudflare config for Freshbos, read by the `cf` CLI and the Cloudflare Vite plugin.
// See README.md and docs/deploy-cloudflare.md.
//
// One Worker serves everything: the web app (TanStack Start) and the API (Start server routes
// under src/routes/api). The books live in a SQLite-backed Durable Object (FreshbosDatabaseDO), sign-in
// identity in another (FreshbosDirectoryDO). Each business has its own FreshbosDatabaseDO (business #1's is
// named "primary"; see docs/multiple-businesses.md). Uploaded files (receipts, logos, attachments) go to the R2
// bucket below. `cf deploy` creates it when it doesn't exist yet.
//
// Plain settings are `bindings.text()` entries in `env`. Secrets never go in this file: set them
// with `pnpm exec cf workers secrets update NAME --type secret_text` (and in .dev.vars for local dev, see
// .dev.vars.example). They aren't declared with `bindings.secret()`, which marks a secret the
// Worker requires, because every one is optional.
// Every variable is optional and validated on the first request (src/server/runtime/env.ts):
//   APP_URL                   public URL, e.g. https://books.example.com (links in emails, Stripe redirects,
//                             the FreshBooks import's redirect URI)
//   ALLOWED_ORIGINS           extra origins allowed to call the API with credentials (comma separated)
//   ENVIRONMENT               "development" locally (relaxes origin checks, shows error details). `cf dev`
//                             sets it; builds use "production"
//   EMAIL_PROVIDER            smtp | cloudflare | resend | postmark (default smtp; SMTP uses cloudflare:sockets,
//                             cloudflare uses the EMAIL binding below)
//   EMAIL_FROM                sender address (defaults to the business email in Settings)
//   APP_EVENTS_RETENTION_DAYS days to keep the activity log (default 365, 0 = forever; financial
//                             audit entries are kept at least 7 years)
// Secrets:
//   SETTINGS_ENCRYPTION_KEY   32+ chars; encrypts secrets saved in Settings, bank credentials and the
//                             FreshBooks import's secret and tokens (required to connect FreshBooks)
//   EMAIL_API_KEY             Resend API key or Postmark server token
//   SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM  (or set SMTP in Settings → Email)
//   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET   online payments (webhook: /api/webhooks/stripe). Both are
//                             required, then switch Stripe on in Settings → Payments
//   PLAID_CLIENT_ID, PLAID_SECRET   Plaid bank feeds (or set them in Settings → Payments)
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET   Google Drive off-site backups (docs/offsite-backups.md)
//   FRESHBOS_ENCRYPTION_KEY   optional, 32+ chars; older separate key for bank credentials. Bank credentials
//                             use SETTINGS_ENCRYPTION_KEY when it is unset; one of the two is required for
//                             live bank connections
// More vars:
//   PLAID_ENV                 sandbox (default) or production
//   PLAID_COUNTRY_CODES       Plaid Link countries, e.g. US,CA (default: the business country)
//   SIMPLEFIN_ALLOWED_HOSTS   hosts SimpleFIN access URLs may use (default simplefin.org,*.simplefin.org)
//   STRIPE_PUBLISHABLE_KEY    pk_live_… or pk_test_…, for Charge card on invoices (not secret; overrides
//                             the key in Settings → Payments). Use the same mode as STRIPE_SECRET_KEY
//   RECEIPTS_EMAIL            the address receipts are emailed to through Email Routing, e.g.
//                             receipts@books.example.com; mail to other addresses is refused (docs/receipts.md)
//   SETUP_TOKEN               12+ chars; the setup wizard and the /recovery page ask for it (otherwise for a
//                             one-time code in the log)
//   FRESHBOS_REPOSITORY       your copy's GitHub repository, e.g. jane/freshbos, so the update banner links to its
//                             Update Freshbos pull request (found from the build when unset)
//   ADMIN_SEED_TOKEN          16+ chars; enables /api/admin/* (seeding a FreshBooks import). 404 when unset.
//   BACKUP_TOKEN              16+ chars; works only for /api/admin/export (`pnpm run backup`), for scheduled
//                             backups that shouldn't hold ADMIN_SEED_TOKEN. See docs/deploy-cloudflare.md
//   DEMO_MODE, DEMO_TTL_HOURS, DEMO_MAX_ACTIVE, DEMO_MAX_PER_IP_PER_DAY, TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY
//                             the public demo only (`pnpm run deploy:demo`, docs/demo.md). Never on a real install
//   SENTRY_DSN                optional error tracking with your own Sentry project (off when unset; no default).
//                             SENTRY_SAMPLE_RATE (default 1) and SENTRY_TRACES_SAMPLE_RATE (default 0) tune it.
//                             See docs/configuration.md, "Error tracking (Sentry)"
//
// Receipts emailed in: the Worker's `email()` handler (src/server.ts) needs no binding. Route an
// address to this Worker in Email Routing (dashboard → Email → Email Routing → Routing rules →
// "Send to a Worker"); see docs/receipts.md.
//
// Worker source maps (Wrangler's `upload_source_maps`) are enabled in vite.config.ts: `cf deploy`
// uploads the maps that are in the build output.
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/server" with { type: "cf-worker" };

// Under `cf dev` / `vp dev` the Cloudflare Vite plugin only passes declared `bindings.secret()` values
// from .dev.vars to the Worker (Wrangler passed every key). Declaring each key the file sets keeps
// .dev.vars working as documented, including overriding ENVIRONMENT. Typed as `{}` so these
// development-only keys stay out of the generated types (src/server/runtime/env.ts types them).
function localDevVars(mode: string | undefined): {} {
  if (mode !== "development") return {};
  const file = [`.dev.vars.${mode}`, ".dev.vars"].find((name) => existsSync(name));
  if (!file) return {};
  return Object.fromEntries(
    Object.keys(parseEnv(readFileSync(file, "utf-8"))).map((name) => [name, bindings.secret()]),
  );
}

// End-to-end tests only (e2e/playwright.config.ts): a fake Stripe for the online payment specs.
const e2eStripe = process.env.FRESHBOS_E2E_STRIPE_API_BASE_URL
  ? {
      apiBase: process.env.FRESHBOS_E2E_STRIPE_API_BASE_URL,
      secretKey: process.env.FRESHBOS_E2E_STRIPE_SECRET_KEY || "sk_test_e2e_mock_stripe",
      webhookSecret: process.env.FRESHBOS_E2E_STRIPE_WEBHOOK_SECRET || "whsec_e2e_mock_stripe",
    }
  : null;

/**
 * The public demo (docs/demo.md): `pnpm run deploy:demo` (scripts/deploy-demo.mjs) sets
 * FRESHBOS_DEMO=1. It is another Worker, with its own Durable Objects and its own bucket, so it can't
 * reach a real install's books or files. It gets no email or AI binding at all.
 */
const demo = process.env.FRESHBOS_DEMO === "1";
const demoLimits = ["DEMO_TTL_HOURS", "DEMO_MAX_ACTIVE", "DEMO_MAX_PER_IP_PER_DAY"] as const;
const demoVars = () => ({
  DEMO_MODE: bindings.text("1"),
  ...Object.fromEntries(
    demoLimits.flatMap((name) => {
      const value = process.env[name];
      return value ? [[name, bindings.text(value)]] : [];
    }),
  ),
  ...(process.env.DEMO_APP_URL ? { APP_URL: bindings.text(process.env.DEMO_APP_URL) } : {}),
});

export default defineConfig((ctx) => ({
  worker: {
    name: demo ? "freshbos-demo" : "freshbos",
    // Custom TanStack Start server entry: it also exports the Durable Object class.
    entrypoint,
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat"],
    observability: {
      enabled: true,
    },
    env: {
      // `cf dev` runs in development mode without needing a .dev.vars. So does the end-to-end tests'
      // build when they point Stripe at their fake one (below): STRIPE_API_BASE_URL is development only.
      ENVIRONMENT: bindings.text(
        ctx.mode === "development" || e2eStripe || process.env.FRESHBOS_E2E_DEMO === "1"
          ? "development"
          : "production",
      ),
      // Static assets (the client build and public/), read by the PDF writer for its fallback
      // fonts (public/pdf-fonts, see src/server/services/pdf-font.ts).
      ASSETS: bindings.assets(),
      FILES: bindings.r2({
        name: demo ? "freshbos-demo-files" : "freshbos-receipts",
      }),
      // Cloudflare Email Service (Settings → Email → "Cloudflare Email Service", or EMAIL_PROVIDER=cloudflare).
      // Unused unless that provider is chosen. Sending to any recipient needs the Workers Paid plan and a
      // From domain onboarded under Email Service → Email Sending. `pnpm run dev` simulates it (logs only).
      ...(demo ? {} : { EMAIL: bindings.sendEmail() }),
      // Workers AI (Settings → AI → "Cloudflare Workers AI"): decision models such as Cloudflare's Clef
      // categorize expenses, and a vision model reads receipts, with no API key. Unused unless that
      // provider is chosen.
      // FRESHBOS_REMOTE_BINDINGS=1 sends it to the real Workers AI during `pnpm run dev` (Workers AI
      // has no local simulator); without it, AI calls fail locally with "needs to be run remotely".
      ...(demo
        ? {}
        : { AI: bindings.ai({ dev: { remote: process.env.FRESHBOS_REMOTE_BINDINGS === "1" } }) }),
      ...(demo ? demoVars() : {}),
      ...localDevVars(ctx.mode),
      // End-to-end tests only (e2e/playwright.config.ts): the throwaway test server's address, so
      // links in emails (client sign-in) work in the production build they run against.
      ...(process.env.FRESHBOS_E2E_APP_URL
        ? { APP_URL: bindings.text(process.env.FRESHBOS_E2E_APP_URL) }
        : {}),
      // End-to-end tests only: a test-only BACKUP_TOKEN, for the backup export spec (businesses.spec.ts).
      ...(process.env.FRESHBOS_E2E_BACKUP_TOKEN
        ? { BACKUP_TOKEN: bindings.text(process.env.FRESHBOS_E2E_BACKUP_TOKEN) }
        : {}),
      // End-to-end tests only: Stripe goes to scripts/mock-stripe.mjs, with test-only keys.
      ...(e2eStripe
        ? {
            STRIPE_API_BASE_URL: bindings.text(e2eStripe.apiBase),
            STRIPE_SECRET_KEY: bindings.text(e2eStripe.secretKey),
            STRIPE_WEBHOOK_SECRET: bindings.text(e2eStripe.webhookSecret),
            // Charge Card needs one; the card field itself (Stripe.js) isn't used by the tests.
            STRIPE_PUBLISHABLE_KEY: bindings.text("pk_test_e2emockstripe"),
          }
        : {}),
    },
    exports: {
      // Replaces Wrangler's `migrations: [{ tag: "v1", new_sqlite_classes: ["FreshbosDatabaseDO"] }]`.
      // src/server/rpc.ts reaches it through `exports` rather than a binding: a binding has to name its
      // Worker, and Workers Builds deploys under the name chosen in the Deploy to Cloudflare setup page.
      FreshbosDatabaseDO: exports.durableObject({
        storage: "sqlite",
      }),
      // Sign-in identity (users, passwords, two-factor, sessions, access tokens, connected apps) and
      // the businesses people belong to: one per install, reached only from FreshbosDatabaseDO
      // (src/server/directory). Its data was copied from the database object on the first start.
      FreshbosDirectoryDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
  },
}));
