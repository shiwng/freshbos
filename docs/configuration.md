# Configuration

Everything is optional. Business details (name, address, currency, tax numbers, invoice defaults) are set in the app under Settings, not here.

## Environment variables and secrets

Configuration comes from the Worker's environment: plain settings as
`bindings.text()` entries under `env` in `cloudflare.config.ts`, secrets with
`pnpm exec cf workers secrets update NAME --type secret_text`, and `.dev.vars` for
local development (`pnpm run dev`). Every variable is optional and is validated
on the first request; an invalid value fails with a clear error in the Worker
logs (`pnpm exec cf observability tail --worker freshbos`).

| Variable                                                          | Kind   | Purpose                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_URL`                                                         | var    | Public URL, e.g. `https://books.example.com`. Used for links in emails, share links and Stripe redirects. Anything after the address is ignored                                                                                                                                             |
| `ENVIRONMENT`                                                     | var    | `development` locally (relaxes origin checks, shows error details). Anything else is production                                                                                                                                                                                             |
| `ALLOWED_ORIGINS`                                                 | var    | Extra origins allowed to call the API with credentials (comma separated)                                                                                                                                                                                                                    |
| `APP_EVENTS_RETENTION_DAYS`                                       | var    | Days to keep the activity log. Default 365, `0` keeps it forever. Changes to financial records, settings, banking and team members (the audit trail) are kept at least 7 years (2,562 days) whatever this says, and the log's 100,000-row cap never removes them                            |
| `SETTINGS_ENCRYPTION_KEY`                                         | secret | 32+ characters. Encrypts secrets saved in Settings (SMTP password, API keys), live bank credentials and the FreshBooks import's client secret and tokens. Required to connect a bank through SimpleFIN or Plaid, and to connect FreshBooks in production                                    |
| `EMAIL_PROVIDER`                                                  | var    | `smtp` (default), `cloudflare`, `resend` or `postmark`. Overrides the choice in Settings → Email                                                                                                                                                                                            |
| `EMAIL_API_KEY`                                                   | secret | Resend API key or Postmark server token                                                                                                                                                                                                                                                     |
| `RESEND_API_KEY`, `POSTMARK_SERVER_TOKEN`                         | secret | The Resend key or the Postmark token, used for that provider when `EMAIL_API_KEY` is unset. Either one is used instead of a key saved in Settings → Email                                                                                                                                   |
| `EMAIL_FROM` / `SMTP_FROM`                                        | var    | Sender address. Defaults to the business email in Settings                                                                                                                                                                                                                                  |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` | secret | SMTP server. Can also be set in Settings → Email                                                                                                                                                                                                                                            |
| `SMTP_ALLOW_INSECURE`                                             | var    | `1` or `true` sends mail, and the SMTP password, unencrypted when the server doesn't offer STARTTLS. For local test servers (`localhost`, `127.0.0.1` and `::1` are always allowed). It applies in production too                                                                           |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`                      | secret | Stripe Checkout ("Pay now") on the client portal, and charging saved cards for recurring invoices. Both are required, and Stripe must be switched on in Settings → Payments. Webhook: `/api/webhooks/stripe` (see [Stripe](#stripe) for the events). Can also be set in Settings → Payments |
| `STRIPE_PUBLISHABLE_KEY`                                          | var    | `pk_live_…` or `pk_test_…`. Turns on [Charge card](#charge-card-virtual-terminal). Not secret. Overrides the key in Settings → Payments, which then shows it read-only. Use the same mode (live or test) as the secret key                                                                  |
| `PLAID_CLIENT_ID`, `PLAID_SECRET`                                 | secret | Plaid bank feeds. Can also be set in Settings → Payments                                                                                                                                                                                                                                    |
| `PLAID_ENV`                                                       | var    | `sandbox` (default) or `production`                                                                                                                                                                                                                                                         |
| `PLAID_COUNTRY_CODES`                                             | var    | Countries for Plaid Link, comma separated (e.g. `US,CA`). Defaults to the business country                                                                                                                                                                                                  |
| `SIMPLEFIN_ALLOWED_HOSTS`                                         | var    | Hosts a SimpleFIN access URL may point at. Default `simplefin.org,*.simplefin.org`                                                                                                                                                                                                          |
| `FRESHBOS_ENCRYPTION_KEY`                                         | secret | Optional, 32+ characters. An older, separate key for bank credentials; when unset they use `SETTINGS_ENCRYPTION_KEY`                                                                                                                                                                        |
| `SETUP_TOKEN`                                                     | secret | 12+ characters. The first-run setup wizard asks for it. Without it, a deployed Worker asks for a one-time code printed to its log (`pnpm exec cf observability tail --worker freshbos`)                                                                                                     |
| `ADMIN_SEED_TOKEN`                                                | secret | 16+ characters. Enables `/api/admin/*`, used to load an imported database. Those endpoints don't exist without it                                                                                                                                                                           |
| `BACKUP_TOKEN`                                                    | secret | 16+ characters. Works only for `/api/admin/export` and `/api/admin/export-file` (`pnpm run backup`: the database and the stored files), so a [scheduled backup](deploy-cloudflare.md#scheduled-backups) can't restore, seed or set passwords                                                |
| `SENTRY_DSN`                                                      | var    | Optional [error tracking](#error-tracking-sentry) with your own Sentry project. Off when unset                                                                                                                                                                                              |
| `SENTRY_SAMPLE_RATE`, `SENTRY_TRACES_SAMPLE_RATE`                 | var    | Share of errors (default `1`) and of requests traced (default `0`, no tracing) sent to Sentry, from `0` to `1`                                                                                                                                                                              |
| `RECEIPTS_EMAIL`                                                  | var    | The address [receipts are emailed to](receipts.md#emailing-receipts-in). When set, mail to any other address is refused                                                                                                                                                                     |
| `FRESHBOS_REPOSITORY`                                             | var    | Your copy's GitHub repository (`owner/name`) for the update banner's links ([updating.md](updating.md)). When set, it's used instead of the repository found from the build                                                                                                                 |
| `UPDATE_CHECK`                                                    | var    | `off` (or `false`, `0`, `no`) stops the check for newer releases and the security release emails ([updating.md](updating.md))                                                                                                                                                               |
| `STRIPE_API_BASE_URL`                                             | var    | Development only (`ENVIRONMENT=development`): sends Stripe API calls to a mock server (see [Stripe](#stripe)). Anywhere else, any value but `https://api.stripe.com` is refused with an error                                                                                               |
| `FRESHBOOKS_API_BASE_URL`                                         | var    | Development only (`ENVIRONMENT=development`): sends every FreshBooks request (sign-in, API, files) to a [mock server](importing-from-freshbooks.md#trying-the-import-without-a-freshbooks-account-development). Ignored anywhere else                                                       |
| `OIDC_ALLOW_LOCALHOST`                                            | var    | Development only (`ENVIRONMENT=development`): allows `http://localhost` / `127.0.0.1` OIDC issuers and endpoints for local testing ([oidc.md](oidc.md)). Refused in production                                                                                                              |

## Audit trail retention

Every change to an invoice, estimate, payment, credit, expense, bill, bill payment, journal entry,
other income, tax payment or time entry is kept in the activity log with the values before and
after, who made it (a team member, or "System" / the integration for automatic changes) and when.
Changes to settings (lock dates included), the business profile, bank accounts, feeds and
transactions (manual and reconnect syncs too), and team members and their permissions are kept the
same way. These entries are kept for **at least 7 years** (2,562 days),
the longest of the CRA's six years and the IRS's seven years for business records. A larger
`APP_EVENTS_RETENTION_DAYS` keeps them longer, and `0` keeps them forever. Routine activity
(sign-ins, emails sent, automatic bank syncs) still follows `APP_EVENTS_RETENTION_DAYS` and the
100,000-row cap. Backups include the whole log.

## Single Sign-On (OIDC)

Freshbos supports optional OpenID Connect sign-in (Pocket ID or any standard OIDC provider) with
PKCE (`S256`), account linking in My Account, and opt-in automatic non-owner user provisioning.
Configure it in **Settings → Single Sign-On (OIDC)** as the account owner of the first business.
Local email and password sign-in always stays available as a break-glass fallback. See
[docs/oidc.md](oidc.md).

## Email

Choose a provider in Settings → Email (or with `EMAIL_PROVIDER`).

- **SMTP** works with almost any email provider (Gmail, Fastmail, Amazon SES,
  Mailgun, SendGrid, Postmark, Resend…). It runs on Workers through Cloudflare
  TCP sockets, on port 587 (STARTTLS) or 465 (TLS); Cloudflare blocks port 25.
- **Cloudflare Email Service** sends through the Worker's `EMAIL` binding, with
  no API key. Onboard your From address's domain in the Cloudflare dashboard
  under Email Service → Email Sending (it must use Cloudflare DNS). Sending to
  customers needs the Workers Paid plan.
- **Resend** or **Postmark** over their HTTP APIs, with `EMAIL_API_KEY` (or
  `RESEND_API_KEY` / `POSTMARK_SERVER_TOKEN`) or the key entered in Settings.

Without any email configuration, sending is disabled and the app says so;
nothing is marked as sent.

Only an **Owner** can change how a business sends email: the provider, the
SMTP server and its sign-in, the API key and the From address. Admins can
still edit the templates, reply-to address and signature.

### Several businesses: set up install-level email

On an install with more than one business, set up email for the whole install
with the Worker's variables: `EMAIL_PROVIDER` with `SMTP_HOST` / `SMTP_USER` /
`SMTP_PASS`, or `EMAIL_API_KEY` (Resend or Postmark), and `EMAIL_FROM`. Or use
Cloudflare Email Service (the Worker's `EMAIL` binding), which no business can
read either.

Why: a login is shared by every business its person belongs to, and a
password reset or sign-in email link acts on that login everywhere. A
business's own SMTP server or API key is its Owner's, who could read what goes
through it. So a business's own email sends these links only for people who
belong to that business alone. For anyone else, Freshbos sends them through:

1. the install's email (above), when it's set up;
2. otherwise the email of a business the person owns;
3. otherwise nothing. **Forgot password?** answers the same as always (so it
   never tells whether an address has an account), and no email arrives. The
   person can ask whoever runs the install to set up install-level email, or
   to reset it with `pnpm run auth:set-password`.

Changing the sign-in email (My Account) follows the same rule: someone who
belongs to several businesses changes it from a business they own, or once
the install has its own email.

Someone with a login who is invited to another business confirms their
sign-in email before they can accept, with a link the inviting business (or
the install) emails them. An address confirmed through one business's own
email doesn't count for another. Until the inviting business (or the install)
has email set up, they can't accept: Accept tells them to ask the owner to set
up email. See [multiple-businesses.md](multiple-businesses.md).

A single-business install works as before with the business's own email.

### Single Sign-On (OIDC)

Freshbos supports optional OpenID Connect sign-in (Pocket ID or any standard OIDC provider) with
PKCE (`S256`), account linking in My Account, and opt-in automatic non-owner user provisioning.
Configure it in **Settings → Single Sign-On (OIDC)** as the account owner of the first business.
Local email and password sign-in always stays available as a break-glass fallback. See
[docs/oidc.md](oidc.md).

## Email templates

Settings → Email → Email templates has a template for every email sent to
clients: invoices, estimates and proposals, statements, payment reminders,
payment receipts, credits, refunds, replies to client comments and client
account invites. Each has a subject, message, signature and reply-to, and lists
the merge fields it takes (`{{client_first_name}}`, `{{amount_paid}}`…).

- A subject or message left empty sends the built-in text, translated into the
  client's language. Text you write is sent as written.
- The signature and reply-to fall back to the ones at the top of Settings →
  Email (and the reply-to to the From address).
- Share links and sign-in links are put into the email when it's sent but left
  out of the copy kept in Sent Emails, so nobody can open a client's documents
  from the log.

Which notification emails go out (to you and to clients) is set in Settings →
Notifications. Credit and credit refund emails are sent when you tick "Email the
client" on them.

## Stripe

The Stripe and PayPal keys in Settings → Payments decide where clients' payments
go, so only the owner can change them, and saving a change asks for the owner's
password (and two-factor code, when it's on). Admins see the page with the
secrets masked and can turn payment methods on or off.

A sale through a checkout link is never added to a client you made or imported
just because the payer typed the same email: Stripe doesn't verify it. The sale
gets its own client, flagged on its page as a possible duplicate, so you can
merge it into yours (Clients → Merge).

Payments are recorded from Stripe's signed webhook. In the Stripe
dashboard, add a webhook endpoint at `<APP_URL>/api/webhooks/stripe` and send it
these events:

| Event                                      | Used for                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `checkout.session.completed`               | "Pay now" payments, and saving the card or bank account of clients on automatic billing (also when they add one without paying) |
| `setup_intent.succeeded`                   | A card or bank account added without paying, once Stripe has set it up (a bank account verified by micro-deposits days later)   |
| `setup_intent.setup_failed`                | A bank account added without paying that couldn't be verified                                                                   |
| `checkout.session.async_payment_succeeded` | "Pay now" payments that clear later (bank debits)                                                                               |
| `checkout.session.async_payment_failed`    | A "Pay now" bank debit that failed later: the owners and admins are told                                                        |
| `payment_intent.succeeded`                 | Saved cards and bank accounts charged for recurring invoices (bank debits clear later)                                          |
| `payment_intent.payment_failed`            | An automatic charge that failed after Stripe accepted it (starts the retry), and a card declined at "Pay now" (owners are told) |
| `payment_method.detached`                  | A saved card removed in Stripe, so Freshbos stops charging it                                                                   |
| `mandate.updated`                          | A client revoked a bank debit mandate, so Freshbos stops debiting the account                                                   |
| `charge.refunded`                          | Refunds, including ones made in the Stripe dashboard                                                                            |
| `refund.updated`                           | A refund that finishes, or fails, after it was started                                                                          |
| `charge.updated`                           | Stripe's processing fee on a payment, for Fee and Net in Online Payments                                                        |
| `account.updated`                          | Optional: re-reads the currencies your Stripe account can charge (otherwise read once a day)                                    |

Freshbos reads the currencies your Stripe account can charge (its country's supported payment
currencies) when Stripe is set up and once a day. Clients aren't offered card payment for invoices
in a currency outside that list ("Online payment isn't available for KWD invoices…"), AutoPay and
Charge card don't try them, and Settings → Payments lists the currencies of open invoices and
clients it can't charge. Until the list has been read, nothing is blocked.

In development, forward the same events with the Stripe CLI (use the signing
secret it prints as `STRIPE_WEBHOOK_SECRET`). This forwards to business #1; a
second business has its own URL, `/api/webhooks/stripe/<business id>`, so run one
more `stripe listen` for it (see [multiple-businesses.md](multiple-businesses.md#stripe-keys)):

```sh
stripe listen --forward-to localhost:5173/api/webhooks/stripe --events \
  checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,payment_intent.succeeded,payment_intent.payment_failed,payment_method.detached,mandate.updated,setup_intent.succeeded,setup_intent.setup_failed,charge.refunded,refund.updated,charge.updated,account.updated
```

To try payments without a Stripe account, run the fake Stripe the end-to-end tests use,
`node scripts/mock-stripe.mjs --webhook-url=http://localhost:5173/api/webhooks/stripe` (port 4392;
its header lists what it answers), and point a
development server at it in `.dev.vars` with `STRIPE_API_BASE_URL=http://localhost:4392`,
`STRIPE_SECRET_KEY=sk_test_mock` and `STRIPE_WEBHOOK_SECRET=whsec_e2e_mock_stripe`.
`STRIPE_API_BASE_URL` is refused unless `ENVIRONMENT=development`: a production Worker always talks
to `https://api.stripe.com`.

If a "Pay now" webhook is missed (the endpoint was down, the signing secret was
wrong, or `stripe listen` stopped in development), the invoice isn't left
waiting: Freshbos reads the Checkout Session from Stripe when the client comes
back to the invoice from Checkout (or opens it later), the next time someone
tries to pay the invoice, and in the background an hour after the Checkout
started and again when Stripe expires it (24 hours). A paid session is recorded
then, once; a late webhook for it is ignored as a duplicate. An expired session
no longer holds the invoice. Only a bank debit that is still clearing does.

A standard secret key (`sk_live_…`) can do everything. With a restricted key
(`rk_live_…`), give it **Write** on Checkout Sessions, Customers,
PaymentIntents, PaymentMethods, SetupIntents and Refunds, and **Read** on Charges (a saved
bank account's mandate is read from its payment's charge) and Balance (Stripe's
fee on each payment). "Pay now" alone needs only Checkout Sessions.

Stripe's processing fee is read from each payment's balance transaction after the
payment is recorded (and from `charge.updated`), so Online Payments shows Fee and
Net for Stripe payments as it does for PayPal. Stripe payments recorded in the
last 90 days without a fee are filled in the background, a few at a time. A fee
already set is never changed. When your Stripe account settles in another
currency than the payment's (a EUR payment on a USD account), the fee is
converted into the payment's currency at Stripe's exchange rate for that payment,
and marked approximate.

Settings → Payment Options → Processing Fees records each Stripe or PayPal fee as
an expense, from a date you choose. It is off until you switch it on.

Owners and admins can refund a Stripe payment, in full or in part, from the
invoice's payments or the Payments list (**Refund**). The payment's amount drops
by what was refunded and the invoice goes back to Partially Paid, Sent or
Overdue, as in FreshBooks.

A partial refund has to be an amount the gateway can refund exactly: Stripe
refunds KWD, BHD, JOD, OMR and TND in steps of 0.010 and UGX and ISK in whole
units, and PayPal refunds HUF and TWD in whole units. Other amounts are refused
before anything is sent. A full refund always returns what was charged. When a
charge was rounded up to the gateway's step (a KWD 24.696 balance charged
24.700), the extra was booked as Card Rounding income; a refund comes off the
payment first, and once it goes past the payment (a full refund) the Card
Rounding income drops to 0 too, as the client got it back.

A tip works the same way. A USD 100.00 invoice paid with a 10.00 tip is
charged 110.00 and recorded as a 100.00 payment plus 10.00 of Tips income. A
refund comes off the payment first, then any Card Rounding, then the tip: a
partial refund of 30.00 leaves the tip booked, and a full refund drops the Tips
income to 0.00 as well. A tip in locked books or a finished reconciliation
blocks a refund that would reach it, before anything is sent.

Saved cards and bank accounts stay in Stripe. Freshbos keeps Stripe's customer
and payment method IDs, plus the card brand and expiry or the bank's name, the
last 4 digits, and a bank account's mandate ID, so you can see what is on file.
A failed automatic charge is retried once, 24 hours later. See
[docs/recurring-invoices.md](recurring-invoices.md#charging-a-saved-card-or-bank-account-automatically).

### Card on file without a payment

As in FreshBooks Advanced Payments, a client's card or bank account can be put on
file before any invoice, for AutoPay (and Retry payment) to charge:

- In their client account, the account holder clicks **Add a payment method** (or
  **Update payment method**). That opens Stripe Checkout in setup mode: Stripe
  collects the details and nothing is charged. The new method becomes the
  client's method for AutoPay, and the one it replaces is removed from Stripe.
  Clicking again while that Stripe page is still open (within 30 minutes) goes back
  to the same page instead of starting another. Invited team members see the
  method but can't change it.
- Owners and admins click **Request card details** on the client's page, or on a
  recurring template with AutoPay on. The client is emailed a one-time link (7
  days) that signs them in to their client account at **Add a payment method**.
  The email is the **Payment details request** template in Settings → Email,
  translated into the client's language; the link is left out of the copy kept in
  Sent Emails. When the client already has a card or bank account on file the
  button reads **Ask for new card details**, and the built-in text asks them to
  update it rather than add one. A customised template is sent as written for
  both: use `{{saved_method}}` ("Visa ending 4242") for the method on file; a line
  with it is left out on a first request. Each new link replaces the one before, so at most one request is
  emailed per client a minute: clicking again sooner doesn't send another.
- Paying online while AutoPay is on saves the card too, with limits on who can
  change it: in the client account only the account holder's payment saves (and
  replaces) the method, and a payment through an invoice's share link saves one
  only when the client has none yet. A card saved with **Charge Card** and **Save
  this card** also replaces the saved one. A replaced method is removed from
  Stripe.
- Checkout offers what you turned on in the Stripe dashboard for the client's
  currency: cards, and bank accounts (ACH, Canadian PAD, SEPA Direct Debit) under a
  mandate the client accepts on Stripe's page. Without bank debits turned on it's
  cards only. A bank account verified by micro-deposits shows as being verified
  until `setup_intent.succeeded` arrives.
- The method is recorded from the `checkout.session.completed` or
  `setup_intent.succeeded` webhook, when the client comes back from Stripe, or, if
  the webhook was missed, by the background job an hour later (and when the
  Checkout expires), once whichever gets there first.

Business details (name, address, currency, timezone, tax numbers, invoice
defaults) are not environment variables. You set them in the app, under
Settings.

### Charge card (virtual terminal)

Like FreshBooks Advanced Payments, owners and admins can charge a card the client gave them from an
invoice (**More Actions → Charge Card**), and tick **Save this card** to use it for AutoPay. Add your
Stripe **publishable key** (`pk_live_…` or `pk_test_…`) in Settings → Payments, or set the
`STRIPE_PUBLISHABLE_KEY` variable (it wins over the setting), to turn it on. Use a key from the same
mode as the secret key: Settings → Payments warns when one is live and the other test. The card
is typed into Stripe's own field (Stripe Elements, loaded from `js.stripe.com`) and goes straight
to Stripe: Freshbos makes the PaymentIntent and records the payment once Stripe says it succeeded
(the `payment_intent.succeeded` webhook, or the confirmation right after the charge). With a
restricted key this uses the same permissions as above (PaymentIntents, Customers).

When the client has a card or bank account on file (AutoPay, or saved with **Request card
details**), Charge Card offers it first, with its brand, last 4 and expiry, and **Use a different
card** below it. The saved method is charged off-session; this needs no publishable key. A card
is recorded as soon as Stripe accepts it. A bank debit is processing for a few business days:
the invoice's pay link is off and it can't be charged again until the `payment_intent.succeeded`
(or `payment_failed`) webhook settles it. When the client's bank wants them to confirm the payment
(SCA), nothing is charged: the modal says so and offers to send the client the invoice to pay
online. A declined or expired card is shown in the modal. A double click is one charge (an
idempotency key per invoice, form and amount).

## PayPal

Clients can pay an invoice with PayPal as well as by card or bank account through Stripe. When both
are on, they choose on the invoice page. PayPal uses its Orders v2 REST API.

1. In the [PayPal Developer Dashboard](https://developer.paypal.com/dashboard/), under Apps &
   Credentials, create an app (or open yours) and copy its **client ID** and **secret**. Use the
   Sandbox tab for test payments and the Live tab for real ones.
2. In the app, add a webhook for `<APP_URL>/api/webhooks/paypal` and subscribe it to **all five of
   these events**. PayPal doesn't pick them for you, and Freshbos can't see which ones you chose:

| Event                       | Used for                                                                     | Without it                                                                                                                                                                                |
| --------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHECKOUT.ORDER.APPROVED`   | Capturing a payment the client approved but didn't come back to the page for | A client who approves at PayPal and then closes the tab is **never charged**: the order stays approved, the invoice stays unpaid. It's captured only if they open the invoice link again. |
| `PAYMENT.CAPTURE.COMPLETED` | Recording a payment, including one PayPal finished later (an eCheck)         | A payment that PayPal completes later (an eCheck) is never recorded.                                                                                                                      |
| `PAYMENT.CAPTURE.REFUNDED`  | Refunds made in PayPal                                                       | Refunds made in PayPal's dashboard show up only when you open the payment's **Refund** form, which re-reads them from PayPal.                                                             |
| `PAYMENT.CAPTURE.REVERSED`  | Payments PayPal took back                                                    | Freshbos isn't told when PayPal takes a payment back (a chargeback): the payment stays as recorded.                                                                                       |
| `PAYMENT.REFUND.FAILED`     | Refunds PayPal couldn't pay out after all                                    | A refund that fails after it went through (the bank couldn't pay it out) stays recorded until the next refund event or a look at the payment's **Refund** form.                           |

To check that events arrive, watch the Worker's log (`pnpm exec cf observability tail --worker freshbos`). Each PayPal webhook logs one line with its event type, its id and whether it was verified, for example `[webhook] paypal CHECKOUT.ORDER.APPROVED WH-… verified: processed`. Nothing from the payload is logged. In the Developer Dashboard, the app's webhook page can send a test event, and Webhooks Events lists each delivery.

3. In Freshbos, Settings → Payments → PayPal: turn it on and paste the client ID, the secret and the
   webhook's **ID**, and pick Sandbox or Live. The secret is write-only and is encrypted with
   `SETTINGS_ENCRYPTION_KEY`, like the Stripe key. PayPal is offered only when all three are set:
   every webhook is checked with PayPal's verify-webhook-signature API, which needs the webhook ID.

A PayPal payment is recorded as a **PayPal** payment, with PayPal's fee and net amount on its
online order. A tip goes to Other Income, as with Stripe. Owners and admins refund it from the
payment (**Refund**), in full or in part. A payment in a finished bank reconciliation or in locked
books can't be refunded, the same rule as Stripe.

Business details (name, address, currency, timezone, tax numbers, invoice
defaults) are not environment variables. You set them in the app, under
Settings.

## Plaid webhooks

Bank feeds refresh once a day and when you press **Sync now**. With Plaid, Freshbos can also
hear from Plaid as things happen, at:

```
https://<your APP_URL>/api/webhooks/plaid
```

Nothing to set up beyond `APP_URL` (a public `https` address): new Plaid logins are created with
this webhook URL, and logins connected earlier are pointed at it (`/item/webhook/update`) on their
next sync. Each webhook is verified before anything changes: the `Plaid-Verification` header must be
an ES256 JWT signed with Plaid's key (fetched with your Plaid client ID and secret from
`/webhook_verification_key/get`), issued in the last 5 minutes, whose `request_body_sha256` matches
the body ([Plaid's webhook verification](https://plaid.com/docs/api/webhooks/webhook-verification/)).

| Webhook                                                         | What Freshbos does                                                                                    |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `TRANSACTIONS` `SYNC_UPDATES_AVAILABLE`                         | Syncs the login's accounts right away (in the background, so Plaid gets its answer at once)           |
| `ITEM` `ERROR` (`ITEM_LOGIN_REQUIRED` and other sign-in errors) | Marks the accounts **Reconnect needed** and emails the owners, as a failed daily refresh does         |
| `ITEM` `USER_PERMISSION_REVOKED`                                | The same: access was revoked at the bank or in Plaid                                                  |
| `ITEM` `USER_ACCOUNT_REVOKED`                                   | The same, for the one account that was revoked                                                        |
| `ITEM` `PENDING_EXPIRATION`, `PENDING_DISCONNECT`               | The accounts keep syncing but show when consent ends, with **Reconnect**; the owners are emailed once |
| `ITEM` `LOGIN_REPAIRED`                                         | Clears the warning or error and syncs                                                                 |

Other webhooks are acknowledged and ignored. Each one leaves a line in the Worker log
(`[webhook] plaid ITEM.ERROR … verified: reconnect_needed`), without its payload. Without `APP_URL`
nothing changes: feeds still refresh daily and by hand.

## Install as an app and push notifications

Freshbos is a Progressive Web App: open it on a phone or computer and install it (iPhone and iPad: Share → Add to Home Screen; Chrome, Edge and Android: Install app). The app's service worker keeps only the app shell (scripts, styles, icons) on the device. API responses, client links and files are never cached.

Push notifications need nothing to set up. The first time someone opens Your account, Freshbos makes a VAPID key pair and keeps it in the database (the private key is encrypted with `SETTINGS_ENCRYPTION_KEY` when it's set). Each person turns notifications on per device under **Your account → Push notifications** and can send a test. The account owners' devices get the same events as the owner emails in **Settings → Notifications**, following each event's switch; they don't need email to be set up. On iPhone and iPad, push works only in the installed app (iOS 16.4 or later). `APP_URL` should be set so the push service has a contact address for this server.

Backups leave out the push keys and devices: after a restore, turn notifications on again on each device.

## Error tracking (Sentry)

Freshbos can send unexpected errors to **your own** [Sentry](https://sentry.io) project (or a
self-hosted Sentry). It's off by default: nothing is sent anywhere unless you set `SENTRY_DSN`, and
there is no built-in DSN, so no error from any install ever reaches the Freshbos project.

### Set it up

1. In Sentry, create a project (platform: **Cloudflare Workers** or **JavaScript**). Then, in the
   project's settings under **Security & Privacy**, add two server-side layers. Freshbos already sends
   no IP address and no location (see [What's sent](#whats-sent)); these make Sentry drop them on its
   side too, whatever an SDK sends:
   - turn on **Prevent Storing of IP Addresses**. It removes IP addresses, but **not** the location:
     Sentry looks the city and country up from the IP before it drops it
     ([Sentry docs: Geographic Information](https://docs.sentry.io/security-legal-pii/scrubbing/server-side-scrubbing/#geographic-information)).
   - under **Advanced Data Scrubbing**, add the rule **Remove** · **Anything** · from
     `$user.geo.**`. This is the setting that removes the location
     ([Sentry docs: Advanced Data Scrubbing](https://docs.sentry.io/security-legal-pii/scrubbing/advanced-datascrubbing/)).

2. Copy its DSN: **Project Settings → Client Keys (DSN)**. A DSN is public by design (the browser needs
   it), so it can be a plain variable or a secret:

   ```sh
   pnpm exec cf workers secrets update SENTRY_DSN --type secret_text
   ```

   With the Deploy button, add it under the Worker's **Settings → Variables and Secrets**. Locally, put
   it in `.dev.vars`.

3. Open the app as the account owner: **Settings** now says "Error tracking (Sentry) is on" at the
   bottom. Click **Send test error**. A server error and a browser error appear in your Sentry project
   within a minute.

Optional variables: `SENTRY_SAMPLE_RATE` (share of errors sent, default `1`) and
`SENTRY_TRACES_SAMPLE_RATE` (share of requests traced for performance, default `0`, so no tracing).
An invalid value fails with a clear error on the first request, like any other variable.

### Readable stack traces (source maps)

To see your source code in stack traces, let the build upload source maps to Sentry. Set these in the
environment where `pnpm run build` or `pnpm run deploy` runs (your shell, or Workers Builds → Build
variables), never in the repository:

| Variable            | Value                                                                                         |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `SENTRY_AUTH_TOKEN` | An organization token (Sentry → Settings → Auth Tokens) with permission to upload source maps |
| `SENTRY_ORG`        | Your organization slug                                                                        |
| `SENTRY_PROJECT`    | Your project slug                                                                             |

With all three set, the build uploads the browser's and the Worker's source maps under the release
`freshbos@<version>+<commit>` and leaves the browser's maps out of the deployed files. Without them
nothing is uploaded and the build is unchanged. A failed upload prints a warning; it never fails the
build. For a self-hosted Sentry, also set `SENTRY_URL`.

### What's sent

Only errors, unless you turn tracing on. Each event has:

- the error's type, message and stack trace (file, function, line, and a few lines of source code),
- `release` (`freshbos@<version>+<commit>`, the same as `/api/health`), `environment` (`production`, or
  `development` under `pnpm run dev`),
- tags: `runtime` (`worker`, `durable-object` or `browser`), `route` (method and route pattern such as
  `POST /api/invoices/$invoiceId/pay`, never the full URL) and `op` (the server operation, such as
  `invoices.pay`, or `alarm` for background work),
- the request's method and URL with the query string removed and ids and tokens in the path replaced by
  `:id`, and only the `Accept`, `Content-Type`, `Content-Length` and `CF-Ray` headers,
- breadcrumbs: the app's own API calls (method, path, status) and clicked elements (CSS selector, not
  their text), and in the browser the React version, language and timezone.

What's never sent:

- request and response bodies, cookies, query strings and every other header (`Authorization`,
  `Cookie`, `CF-Connecting-IP`, `Referer`, `User-Agent`…),
- the user: no id, email, name, IP address or location. Each event and transaction carries
  `user: { ip_address: null, geo: {} }` and `sdk.settings.infer_ip: "never"`. `infer_ip: "never"`
  stops Sentry from storing the IP address of the connection the event arrived on (see Sentry's
  [event SDK settings](https://develop.sentry.dev/sdk/data-model/event-payloads/sdk/)), but on its own
  Sentry still looks up a city, region and country from that IP. The empty `geo` stops that: Sentry's
  ingestion (Relay) skips the lookup when an event already has a `user.geo`, and drops the empty
  object, so the stored event has no user at all
  ([Relay source](https://github.com/getsentry/relay/blob/master/relay-event-normalization/src/client_ip.rs)).
  The `$user.geo.**` scrubbing rule in [Set it up](#set-it-up) is the server-side backstop,
- local variables in stack frames, console arguments and database query parameters,
- email addresses, money amounts (`$1,250.00`, `CAD 45.50`, `99.95`) and long account-like numbers in
  error messages and breadcrumbs: they're replaced with `[email]`, `[amount]` and `[number]` before the
  event leaves,
- no Session Replay, session tracking, user feedback widget or Sentry's own telemetry.

What's captured: on the server, every unexpected error the app logs (API routes, operations, webhooks,
MCP, receipts emailed in, and the background work: recurring invoices and expenses, reminders and late
fees, payment reconciliation, bank refreshes, webhook deliveries); in the browser, errors shown on the
"Something went wrong" page, uncaught errors and unhandled promise rejections. Expected server errors,
such as a form that doesn't validate or a 404, are not sent.

The scrubbing is done by `src/shared/error-scrub.ts` and the SDK options in
`src/server/observability/sentry.ts` and `src/client/lib/sentry-browser.ts`. The browser loads the Sentry
SDK (about 57 KB gzipped) in its own file, and only when `SENTRY_DSN` is set.
