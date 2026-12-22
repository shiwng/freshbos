# Single Sign-On (OIDC)

Freshbos supports optional OpenID Connect (OIDC) sign-in for team members — including [Pocket ID](https://pocket-id.org), Authentik, Keycloak, Authelia, Okta, Google Workspace, and any standard OIDC provider using **Authorization Code + PKCE (`S256`)**.

OIDC configuration is **install-level** (shared across all businesses on a multi-business install) and can only be viewed or changed by the **account owner** of the first business with a fresh password (and two-factor) check.

## Setup (Pocket ID or generic OIDC)

1. Sign in to Freshbos as the **account owner** and open **Settings → Single Sign-On (OIDC)** (`/settings/oidc`).
2. Copy the **Callback URL** shown at the top of the page:
   ```text
   https://<your-APP_URL>/api/auth/oidc/callback
   ```
   (Set `APP_URL` in your Worker configuration so the callback URL always uses your public HTTPS origin.)
3. In your identity provider (for example, Pocket ID → **OIDC Clients → Add OIDC Client**):
   - Register the Callback URL above as a Redirect URI.
   - Enable PKCE (`S256`). If your provider supports public PKCE clients (such as Pocket ID), a client secret is optional; otherwise copy the generated **Client Secret** too.
   - Copy the **Issuer URL** (e.g. `https://id.example.com`) and **Client ID**.
4. Back in Freshbos (**Settings → Single Sign-On (OIDC)**):
   - Enter a **Provider Name** (e.g. `Pocket ID`) — this is shown on the sign-in button (`Sign in with Pocket ID`).
   - Enter the **Issuer URL**, **Client ID**, and optional **Client Secret**.
   - Click **Test connection** to verify OIDC discovery (`/.well-known/openid-configuration`) and the provider's JWKS keys.
   - Turn on **Enable OIDC sign-in**.
   - Click **Save Single Sign-On settings** and confirm with your owner password (and 2FA code if enabled).

## Linking existing accounts

Existing Freshbos members — including the account owner — can link their OIDC identity from **My Account → Single Sign-On** (`/account`):

1. Sign in with your email and password.
2. Open **My Account**, click **Link \<Provider Name\>**, and confirm your password (and two-factor code if enabled).
3. Complete sign-in at your identity provider.

When an SSO identity is linked, Freshbos sends a confirmation email to your sign-in address and lists the link in the post-password-change access review.

Once linked, Freshbos recognizes you strictly by your provider's **`(issuer, sub)`** pair — never by matching email addresses. Even if your email later changes at the identity provider, your linked Freshbos account still signs in cleanly.

You can unlink your OIDC identity from **My Account** at any time, provided you have a local password set (OIDC-only accounts must set a password first so they cannot lock themselves out).

## Automatic user provisioning

By default, **Automatic user provisioning** is **off**: unknown OIDC accounts are refused until linked in My Account.

When you turn **Automatic user provisioning** on:

- On first sign-in from an unknown `(issuer, sub)`, Freshbos creates an active team member in your chosen **Default Business** with your chosen **Default Role** and the business's **Default Client Access** (Settings → Team), as for anyone invited without one.
- **Allowed email domains:** list your organization's domains (for example `example.com`) and only addresses in them are provisioned. This is **required** for providers anyone can sign up with: Google (`https://accounts.google.com`), Microsoft's multi-tenant endpoints (`common`, `organizations`, `consumers`), Apple and GitLab.com. Without it, any account there would become a member. With Google, the account must also belong to your Google Workspace domain (the `hd` claim), so a personal Gmail account that uses your domain's address isn't let in.
- **Non-owner roles only:** the default role can be `Employee`, `Contractor`, `Accountant`, `Manager`, or `Admin`. Freshbos strictly refuses to auto-provision the `Owner` role.
- **No silent account takeover:** if a Freshbos account with the same email already exists (such as the owner account), Freshbos refuses to auto-provision or sign into it automatically. That person must sign in with their password and explicitly link their OIDC identity in **My Account**.
- **Confirmed email only:** the identity provider must mark the email as confirmed (`email_verified: true` in the ID token or UserInfo). Providers that don't send `email_verified` can't auto-provision; invite those people instead and let them link in My Account.
- Auto-provisioned accounts have no local password until they set one in My Account (which requires a recent SSO sign-in within 10 minutes, or a password reset link from **Forgot password?** on `/login`).
- Suspended, archived, or deleted team members are refused on OIDC sign-in. A member deleted from a business isn't provisioned there again, by their provider identity or their sign-in email, even if the provider now gives a different email. To bring them back, invite them.

## Two-factor authentication

Signing in with your identity provider replaces your Freshbos password, not your Freshbos two-factor code. If you turned on two-factor authentication in My Account, Freshbos asks for your authenticator code (or a backup code) after the identity provider sends you back.

## Break-glass local login

Local email + password sign-in always stays available on `/login` alongside the OIDC button, so the account owner always has a break-glass way in if the identity provider is unreachable or misconfigured.

## Security notes

- **SSRF & HTTPS protection:** In production, the Issuer URL and all discovered endpoints (`authorization_endpoint`, `token_endpoint`, `jwks_uri`, `userinfo_endpoint`) must use `https://` on public hosts. Loopback, private/RFC 1918, link-local, internal hostnames, redirects, and Freshbos's own origin are refused.
- **Encrypted secrets:** When `SETTINGS_ENCRYPTION_KEY` is configured, the OIDC Client Secret is encrypted at rest (`AES-256-GCM`) and is never sent back to the browser.
- **Login CSRF & replay protection:** Every sign-in creates a short-lived (10-minute), single-use `state`, `nonce`, and PKCE `code_verifier` bound to an `HttpOnly; SameSite=Lax; Path=/api/auth/oidc` browser cookie.
- **Local development:** Set `ENVIRONMENT=development` and `OIDC_ALLOW_LOCALHOST=1` in `.dev.vars` to test against a local `http://localhost` OIDC provider. `OIDC_ALLOW_LOCALHOST` is rejected in production.
