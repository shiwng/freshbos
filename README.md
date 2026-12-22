# Freshbos

Freshbos is open-source, self-hosted invoicing and accounting for freelancers
and small businesses. It runs on your own Cloudflare account (Workers, a
SQLite-backed Durable Object and R2), so your financial data stays in a
database that you own, and the free tier is enough for most small businesses.

If you are moving off FreshBooks, Freshbos can import your existing data. That
is optional: Freshbos works on its own from an empty database.

> **Status: feature complete, beta software.** Freshbos covers nearly everything
> FreshBooks does ([parity list](docs/freshbooks-parity.md)) and has been through
> several rounds of end-to-end testing. We're cautiously optimistic about its
> stability, but it's new: keep backups, and check the numbers before you rely
> on them. **Please try it and [send feedback](https://github.com/wesbos/freshbos/issues):**
> bugs, rough edges and missing features all help.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/wesbos/freshbos)

**Or have your AI agent install it.** Paste this into Claude Code, Codex, Cursor or any coding agent:

```text
Install Freshbos for me: https://github.com/wesbos/freshbos
Follow its AGENTS.md: deploy it to my Cloudflare account and walk me through setup.
If anything is unclear, broken or missing, draft an issue for that repo and
ask me before filing it (search first; never include keys, passwords or my
financial data).
```

![The Freshbos dashboard: outstanding invoices and a profit and loss chart](docs/screenshots/dashboard.png)

A short tour: create an invoice, share it, see what the client sees, then
check the profit and loss report ([MP4 version](docs/tour.mp4)).

![Tour: dashboard, new invoice, share link, client portal, reports](docs/tour.gif)

All screenshots use fictional demo data from `pnpm run seed:demo`.

## Features

- **Invoices and estimates:** taxes, discounts, deposits, partial payments, attachments, and a client portal where clients view, accept, comment and pay
- **Agreements** your clients e-sign, with templates, several signers, a countersignature and a signed PDF with an audit trail ([docs](docs/agreements.md))
- **Recurring invoices** issued and emailed on schedule, with automatic card charging ([docs](docs/recurring-invoices.md))
- **Reminders and late fees**, payment receipts and owner notifications
- **Payments** recorded by hand or through Stripe or PayPal, with refunds, AutoPay (cards and bank accounts) and Charge card
- **Expenses:** receipt scanning, emailed-in receipts, AI categorization and recurring expenses ([receipts](docs/receipts.md), [AI](docs/ai-categorization.md), [recurring](docs/recurring-expenses.md))
- **Time tracking, projects and retainers**
- **Reports, accounting and bank reconciliation**, with bank feeds through Plaid or SimpleFIN
- **Documents in 15 languages**, per client (all of FreshBooks' languages)
- **Team accounts** with roles and two-factor sign-in
- **[Several businesses](docs/multiple-businesses.md)** under one login, with a role in each (FreshBooks: the business menu)
- **[Connect your AI assistant](docs/mcp.md)** (Claude, ChatGPT, Codex, Cursor and more) over MCP to ask about your books, run reports and draft invoices
- **[Webhooks](docs/webhooks.md)** for Zapier, Make, n8n and your own apps
- **[Import from FreshBooks](docs/importing-from-freshbooks.md)**, including [your clients' saved cards from FreshBooks Payments](docs/moving-saved-cards-from-freshbooks.md), and [how Freshbos compares feature by feature](docs/freshbooks-parity.md)

Email, Stripe, PayPal and bank feeds stay off until you configure them.

## Screenshots

Click a thumbnail for the full-size image.

<table>
  <tr>
    <td align="center"><a href="docs/screenshots/onboarding.png"><img src="docs/screenshots/onboarding.png" width="260" alt="First-run setup"></a><br>First-run setup</td>
    <td align="center"><a href="docs/screenshots/dashboard.png"><img src="docs/screenshots/dashboard.png" width="260" alt="Dashboard"></a><br>Dashboard</td>
    <td align="center"><a href="docs/screenshots/invoices.png"><img src="docs/screenshots/invoices.png" width="260" alt="Invoices"></a><br>Invoices</td>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/invoice-detail.png"><img src="docs/screenshots/invoice-detail.png" width="260" alt="Invoice"></a><br>Invoice</td>
    <td align="center"><a href="docs/screenshots/client-portal.png"><img src="docs/screenshots/client-portal.png" width="260" alt="Client portal (what your client sees)"></a><br>Client portal (what your client sees)</td>
    <td align="center"><a href="docs/screenshots/estimates.png"><img src="docs/screenshots/estimates.png" width="260" alt="Estimates"></a><br>Estimates</td>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/expenses.png"><img src="docs/screenshots/expenses.png" width="260" alt="Expenses"></a><br>Expenses</td>
    <td align="center"><a href="docs/screenshots/time-tracking.png"><img src="docs/screenshots/time-tracking.png" width="260" alt="Time tracking"></a><br>Time tracking</td>
    <td align="center"><a href="docs/screenshots/project.png"><img src="docs/screenshots/project.png" width="260" alt="Projects"></a><br>Projects</td>
  </tr>
  <tr>
    <td align="center"><a href="docs/screenshots/report-profit-loss.png"><img src="docs/screenshots/report-profit-loss.png" width="260" alt="Profit and loss report"></a><br>Profit and loss report</td>
    <td align="center"><a href="docs/screenshots/settings.png"><img src="docs/screenshots/settings.png" width="260" alt="Settings"></a><br>Settings</td>
  </tr>
</table>

## Install

### One click

1. **New Cloudflare account?** Turn on R2 first (dashboard → **Storage & databases → R2**). It asks for a card, but Freshbos only stores uploaded receipts and attachments there, which fits in R2's free 10 GB for most businesses. [Details and cost examples](docs/deploy-cloudflare.md#new-or-free-cloudflare-account-turn-on-r2-first).
2. Click **Deploy to Cloudflare** above.
3. In the Cloudflare dashboard, open your Worker → **Settings → Variables and Secrets** and add two **Secrets**:
   - `SETTINGS_ENCRYPTION_KEY`: `openssl rand -base64 32` (keep a copy)
   - `SETUP_TOKEN`: `openssl rand -hex 16`
4. Open your `*.workers.dev` URL and finish setup with the `SETUP_TOKEN`.

### Command line

```sh
git clone https://github.com/wesbos/freshbos.git && cd freshbos
pnpm install
pnpm exec cf auth login
pnpm run deploy
```

Then set the secrets and `APP_URL`: see [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md).

### Run it locally

No Cloudflare account needed. Needs Node.js 22.23+, 24.22+ or 26.12+ and [pnpm](https://pnpm.io/installation) 11.28.4 or newer (older pnpm, such as 10.x from Homebrew, fails with `ENOEXEC`; run `pnpm self-update`).

```sh
git clone https://github.com/wesbos/freshbos.git && cd freshbos
pnpm install
pnpm run dev        # http://localhost:5173
pnpm run seed:demo  # optional: fill an empty install with fictional demo data
```

## Updating

Owners see a banner when a new release is out, and your copy gets a weekly **Update Freshbos** pull request: merge it to deploy. See [docs/updating.md](docs/updating.md).

## Docs

- [Deploying to Cloudflare](docs/deploy-cloudflare.md): free accounts, custom domains, backups
- [Configuration](docs/configuration.md): environment variables, email, Stripe, PayPal
- [Error tracking with Sentry](docs/configuration.md#error-tracking-sentry): optional, off unless you set your own `SENTRY_DSN`
- [Off-site backups](docs/offsite-backups.md): automatic, encrypted copies in Google Drive, R2 (another account), Backblaze B2 or AWS S3
- [Running a public demo](docs/demo.md): a separate Worker where every visitor gets a throwaway business
- [Updating](docs/updating.md)
- [Importing from FreshBooks](docs/importing-from-freshbooks.md) and [FreshBooks feature parity](docs/freshbooks-parity.md)
- [Multiple businesses](docs/multiple-businesses.md): creating, switching, inviting existing logins
- [Connecting AI assistants (MCP)](docs/mcp.md)
- [Agreements](docs/agreements.md) · [Recurring invoices](docs/recurring-invoices.md) · [Recurring expenses](docs/recurring-expenses.md) · [Receipts](docs/receipts.md) · [AI categorization](docs/ai-categorization.md)
- [API architecture](docs/api-architecture.md) and [Contributing](CONTRIBUTING.md)

Built with TanStack Start, Vite, Drizzle and SQLite on Cloudflare Workers.

## License

[MIT](LICENSE)
