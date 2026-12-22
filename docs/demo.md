# The public demo

Demo mode is a public copy of Freshbos that anyone can try without signing up. Every visitor gets a
business of their own, filled with made-up clients, invoices and expenses, and it deletes itself a few
hours later. You don't need any of this to run Freshbos for yourself.

**Never turn on `DEMO_MODE` on an install with real books.** It runs as a second Worker, named
`freshbos-demo`, with its own Durable Objects and its own R2 bucket (`freshbos-demo-files`), so it has no
way to reach the `freshbos` Worker or its data.

## Deploy it

1. In the Cloudflare dashboard, open **Turnstile**, add a widget for the demo's hostname (for example
   `freshbos-demo.<your-subdomain>.workers.dev`), and copy its site key and secret key.
2. Write the secrets to a JSON file **outside the repository**:

   ```json
   {
     "SETTINGS_ENCRYPTION_KEY": "<openssl rand -base64 32>",
     "TURNSTILE_SITE_KEY": "<site key>",
     "TURNSTILE_SECRET_KEY": "<secret key>",
     "APP_URL": "https://freshbos-demo.<your-subdomain>.workers.dev"
   }
   ```

3. Deploy, then delete the file:

   ```sh
   pnpm run deploy:demo --secrets-file ../freshbos-demo-secrets.json
   ```

`deploy:demo` builds with `FRESHBOS_DEMO=1`, checks that the build is the `freshbos-demo` Worker with the
`freshbos-demo-files` bucket, and only then uploads that build. Add `--dry-run` to see what it would
deploy. Later deploys don't need the secrets file: `pnpm run deploy:demo`.

`pnpm run deploy` is unchanged and always deploys the normal `freshbos` Worker.

## Variables

| Variable                  | Default | What it does                                                                |
| ------------------------- | ------- | --------------------------------------------------------------------------- |
| `DEMO_MODE`               | off     | `1` turns demo mode on. `deploy:demo` sets it                               |
| `DEMO_TTL_HOURS`          | `4`     | Hours until a demo deletes itself (up to 168)                               |
| `DEMO_MAX_ACTIVE`         | `200`   | Most demos running at once                                                  |
| `DEMO_MAX_PER_IP_PER_DAY` | `5`     | Most demos one IP address can start in a day                                |
| `TURNSTILE_SITE_KEY`      |         | Turnstile's site key. Without both keys, no demo can be started             |
| `TURNSTILE_SECRET_KEY`    |         | Turnstile's secret key                                                      |
| `APP_URL`                 |         | The demo's address, used for links in its emails (which stay in the outbox) |

To change a limit, set it in the shell when you deploy: `DEMO_MAX_ACTIVE=50 pnpm run deploy:demo`. Set it
on every deploy, or it goes back to the default.

Other settings a real install uses (Stripe, SMTP, Plaid, admin tokens and so on) are ignored in demo mode,
even if the Worker has them.

## What happens to a demo

- **Start.** The visitor passes Turnstile, which the Worker checks with Cloudflare. The directory Durable
  Object checks both limits and makes the business and its login in one step. The business's own Durable
  Object then fills itself in one transaction.
- **Stay.** A banner shows the time left, a link to the Demo outbox, and **Start over**. The visitor is
  signed in to their own demo and no other business.
- **End.** An alarm, set before anything is stored, deletes the demo's R2 files, its directory entries
  (business, login, sessions) and its whole database. If a step fails, it tries again a minute later.
  **Start over** and signing out do the same right away. A visitor who comes back sees "This demo has
  ended" and can start another.

An expired demo frees its place at once. Starting over frees the place too, but still counts toward the
visitor's daily limit. IP addresses are stored only as a hash, for the daily count.

## What's off

The server refuses these, whatever the app shows (`src/server/demo/policy.ts`):

| Feature                                                                           | In the demo                              |
| --------------------------------------------------------------------------------- | ---------------------------------------- |
| Sending email                                                                     | Kept in the **Demo outbox** page instead |
| AI categorization and receipt scanning                                            | Off                                      |
| FreshBooks import, webhooks, backups, bank feeds, single sign-on, MCP, API tokens | Off                                      |
| Stripe and PayPal                                                                 | Test keys and PayPal's sandbox only      |
| Uploads                                                                           | 2 MB a file, 20 MB a demo                |
| More businesses, team invites, changing the sign-in email or password             | Off                                      |

As a second lock, the demo Worker has no email or AI binding, and its outbound requests can only reach
Turnstile, Stripe, PayPal's sandbox and your own Sentry, if you set one (`src/server/demo/egress.ts`).

## Try it locally

Put `DEMO_MODE=1` in `.dev.vars` and start with an empty database:

```sh
FRESHBOS_PERSIST_DIR=/tmp/freshbos-demo pnpm run dev
```

Local development uses Turnstile's always-pass test keys. A deployed demo refuses those keys.

`pnpm run e2e:demo` tests the demo in a browser against a production build.
