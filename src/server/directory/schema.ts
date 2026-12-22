/**
 * The directory Durable Object's database (src/server/directory/directory-do.ts): who people are and
 * which businesses they belong to. Its own numbered migrations, separate from the books'
 * (src/db/migrations.ts).
 *
 * The identity tables have the same names and columns as in a business database (Better Auth's
 * `auth_*` and `oauth_*` tables, migration 17 and later, and `auth_api_tokens`, `auth_tokens`), so
 * Better Auth and the helpers in src/server/services/auth-store.ts work on either, and a business's
 * rows copy over unchanged (src/server/directory/identity-sync.ts). `directory-schema.test.ts` checks
 * the columns still match. `auth_api_tokens` gains `business_id`: a personal access token works in one
 * business only.
 */
import type { SqlLike } from "../services/auth-store";

export type DirectoryMigration = { id: number; name: string; sql: string[] };

/**
 * Grants for consents that have none (apps connected before grants per business): business #1, or
 * the business whose endpoint the consent names. Also run when a business's sign-in data is copied
 * in (./service.ts finishIdentityImport).
 */
export const BACKFILL_MCP_GRANTS = `INSERT OR IGNORE INTO mcp_grants (user_id, client_id, business_id, created_at)
       SELECT c.user_id, c.client_id, b.id, COALESCE(datetime(c.created_at / 1000, 'unixepoch'), datetime('now'))
       FROM oauth_consent c JOIN businesses b
         ON (b.do_name = 'primary' AND (c.resources IS NULL OR c.resources NOT LIKE '%/api/mcp/biz_%'))
         OR (b.do_name != 'primary' AND c.resources LIKE '%/api/mcp/' || b.id || '%')
       WHERE c.user_id IS NOT NULL`;

export const DIRECTORY_MIGRATIONS: DirectoryMigration[] = [
  {
    id: 1,
    name: "identity, businesses and memberships",
    sql: [
      `CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)`,
      `CREATE TABLE IF NOT EXISTS auth_rate_limits (
        key_hash TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        reset_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS businesses (
        id TEXT PRIMARY KEY,
        do_name TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        identity_imported_at TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS business_memberships (
        user_id TEXT NOT NULL,
        business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'active',
        role_label TEXT,
        last_used_at TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, business_id)
      )`,
      `CREATE INDEX IF NOT EXISTS business_memberships_business_idx ON business_memberships (business_id)`,
      `CREATE TABLE IF NOT EXISTS auth_user (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        email_verified INTEGER NOT NULL DEFAULT 0,
        image TEXT,
        two_factor_enabled INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS auth_session (
        id TEXT PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        ip_address TEXT,
        user_agent TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS auth_session_user_idx ON auth_session (user_id)`,
      `CREATE TABLE IF NOT EXISTS auth_account (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
        access_token TEXT,
        refresh_token TEXT,
        id_token TEXT,
        access_token_expires_at INTEGER,
        refresh_token_expires_at INTEGER,
        scope TEXT,
        password TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS auth_account_user_idx ON auth_account (user_id)`,
      `CREATE TABLE IF NOT EXISTS auth_verification (
        id TEXT PRIMARY KEY,
        identifier TEXT NOT NULL,
        value TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS auth_verification_identifier_idx ON auth_verification (identifier)`,
      `CREATE TABLE IF NOT EXISTS auth_jwks (
        id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        private_key TEXT NOT NULL,
        alg TEXT,
        crv TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS auth_two_factor (
        id TEXT PRIMARY KEY,
        secret TEXT NOT NULL,
        backup_codes TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
        verified INTEGER DEFAULT 1,
        failed_verification_count INTEGER DEFAULT 0,
        locked_until INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS auth_two_factor_user_idx ON auth_two_factor (user_id)`,
      `CREATE INDEX IF NOT EXISTS auth_two_factor_secret_idx ON auth_two_factor (secret)`,
      `CREATE TABLE IF NOT EXISTS oauth_client (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL UNIQUE,
        client_secret TEXT,
        client_discovery_id TEXT,
        disabled INTEGER DEFAULT 0,
        skip_consent INTEGER,
        enable_end_session INTEGER,
        subject_type TEXT,
        scopes TEXT,
        client_credentials_scopes TEXT,
        user_id TEXT REFERENCES auth_user(id),
        created_at INTEGER,
        updated_at INTEGER,
        name TEXT,
        uri TEXT,
        icon TEXT,
        contacts TEXT,
        tos TEXT,
        policy TEXT,
        software_id TEXT,
        software_version TEXT,
        software_statement TEXT,
        redirect_uris TEXT NOT NULL,
        post_logout_redirect_uris TEXT,
        backchannel_logout_uri TEXT,
        backchannel_logout_session_required INTEGER,
        token_endpoint_auth_method TEXT,
        application_type TEXT,
        jwks TEXT,
        jwks_uri TEXT,
        grant_types TEXT,
        response_types TEXT,
        require_pkce INTEGER,
        dpop_bound_access_tokens INTEGER DEFAULT 0,
        reference_id TEXT,
        metadata TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS oauth_client_user_idx ON oauth_client (user_id)`,
      `CREATE TABLE IF NOT EXISTS oauth_resource (
        id TEXT PRIMARY KEY,
        identifier TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        access_token_ttl INTEGER,
        refresh_token_ttl INTEGER,
        signing_algorithm TEXT,
        signing_key_id TEXT,
        allowed_scopes TEXT,
        custom_claims TEXT,
        dpop_bound_access_tokens_required INTEGER DEFAULT 0,
        disabled INTEGER DEFAULT 0,
        created_at INTEGER,
        updated_at INTEGER,
        policy_version INTEGER DEFAULT 1,
        metadata TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS oauth_client_resource (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL REFERENCES oauth_client(client_id) ON DELETE CASCADE,
        resource_id TEXT NOT NULL REFERENCES oauth_resource(identifier) ON DELETE CASCADE,
        metadata TEXT,
        created_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS oauth_client_resource_client_idx ON oauth_client_resource (client_id)`,
      `CREATE INDEX IF NOT EXISTS oauth_client_resource_resource_idx ON oauth_client_resource (resource_id)`,
      `CREATE TABLE IF NOT EXISTS oauth_consent (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL REFERENCES oauth_client(client_id),
        user_id TEXT REFERENCES auth_user(id),
        reference_id TEXT,
        resources TEXT,
        requested_user_info_claims TEXT,
        scopes TEXT NOT NULL,
        created_at INTEGER,
        updated_at INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS oauth_consent_client_idx ON oauth_consent (client_id)`,
      `CREATE INDEX IF NOT EXISTS oauth_consent_user_idx ON oauth_consent (user_id)`,
      `CREATE TABLE IF NOT EXISTS oauth_refresh_token (
        id TEXT PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        client_id TEXT NOT NULL REFERENCES oauth_client(client_id),
        session_id TEXT REFERENCES auth_session(id) ON DELETE SET NULL,
        user_id TEXT NOT NULL REFERENCES auth_user(id),
        reference_id TEXT,
        authorization_code_id TEXT,
        resources TEXT,
        requested_user_info_claims TEXT,
        expires_at INTEGER,
        created_at INTEGER,
        revoked INTEGER,
        rotated_at INTEGER,
        rotation_replay_response TEXT,
        rotation_replay_expires_at INTEGER,
        auth_time INTEGER,
        confirmation TEXT,
        scopes TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS oauth_refresh_token_client_idx ON oauth_refresh_token (client_id)`,
      `CREATE INDEX IF NOT EXISTS oauth_refresh_token_session_idx ON oauth_refresh_token (session_id)`,
      `CREATE INDEX IF NOT EXISTS oauth_refresh_token_user_idx ON oauth_refresh_token (user_id)`,
      `CREATE INDEX IF NOT EXISTS oauth_refresh_token_code_idx ON oauth_refresh_token (authorization_code_id)`,
      `CREATE TABLE IF NOT EXISTS oauth_access_token (
        id TEXT PRIMARY KEY,
        token TEXT UNIQUE,
        client_id TEXT NOT NULL REFERENCES oauth_client(client_id),
        session_id TEXT REFERENCES auth_session(id) ON DELETE SET NULL,
        user_id TEXT REFERENCES auth_user(id),
        reference_id TEXT,
        authorization_code_id TEXT,
        resources TEXT,
        requested_user_info_claims TEXT,
        refresh_id TEXT REFERENCES oauth_refresh_token(id),
        expires_at INTEGER,
        created_at INTEGER,
        revoked INTEGER,
        confirmation TEXT,
        scopes TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS oauth_access_token_client_idx ON oauth_access_token (client_id)`,
      `CREATE INDEX IF NOT EXISTS oauth_access_token_session_idx ON oauth_access_token (session_id)`,
      `CREATE INDEX IF NOT EXISTS oauth_access_token_user_idx ON oauth_access_token (user_id)`,
      `CREATE INDEX IF NOT EXISTS oauth_access_token_code_idx ON oauth_access_token (authorization_code_id)`,
      `CREATE INDEX IF NOT EXISTS oauth_access_token_refresh_idx ON oauth_access_token (refresh_id)`,
      `CREATE TABLE IF NOT EXISTS oauth_client_assertion (
        id TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS auth_api_tokens (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        token_prefix TEXT NOT NULL,
        user_source_id TEXT NOT NULL,
        name TEXT NOT NULL,
        read_only INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        expires_at TEXT,
        revoked_at TEXT,
        business_id TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS auth_api_tokens_user_idx ON auth_api_tokens (user_source_id)`,
      `CREATE TABLE IF NOT EXISTS auth_tokens (
        token_hash TEXT PRIMARY KEY,
        user_source_id TEXT NOT NULL,
        purpose TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS auth_tokens_user_idx ON auth_tokens (user_source_id)`,
    ],
  },
  {
    id: 2,
    name: "personal profile (#729)",
    sql: [
      // Name, phone and time zone a person keeps across their businesses (email: auth_user).
      `CREATE TABLE IF NOT EXISTS user_profiles (
        user_id TEXT PRIMARY KEY REFERENCES auth_user(id) ON DELETE CASCADE,
        first_name TEXT NOT NULL DEFAULT '',
        last_name TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        timezone TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    id: 3,
    name: "language in the personal profile",
    sql: [
      // NULL: saved before the language was part of the profile (leave each business's as it is).
      `ALTER TABLE user_profiles ADD COLUMN language TEXT`,
    ],
  },
  {
    id: 4,
    name: "connected app last used (#755)",
    sql: [
      // When a connected app's access token last reached an MCP endpoint (Unix ms). Its JWTs aren't
      // stored, so this is the only record of use between token refreshes.
      `CREATE TABLE IF NOT EXISTS oauth_app_usage (
        user_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        last_used_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, client_id)
      )`,
    ],
  },
  {
    id: 5,
    name: "connected apps per business",
    sql: [
      // Which business's MCP endpoint a person connected an app to (Better Auth keeps one consent
      // per person and app): disconnecting in one business leaves the others connected.
      `CREATE TABLE IF NOT EXISTS mcp_grants (
        user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL,
        business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, client_id, business_id)
      )`,
      // Apps connected before: to business #1, or the business their consent names.
      BACKFILL_MCP_GRANTS,
    ],
  },
  {
    id: 6,
    name: "verified sign-in emails",
    sql: [
      // The sign-in addresses a person proved they receive mail at (an emailed link): needed to
      // join another business with a login.
      `CREATE TABLE IF NOT EXISTS email_verifications (
        user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        verified_at TEXT NOT NULL,
        PRIMARY KEY (user_id, email)
      )`,
      `CREATE TABLE IF NOT EXISTS email_verification_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
    ],
  },
  {
    id: 7,
    name: "sign-in email changes",
    sql: [
      // A new sign-in email waits here until the link emailed to it is opened (My Account).
      `CREATE TABLE IF NOT EXISTS email_change_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
        new_email TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
    ],
  },
  {
    id: 8,
    name: "where a sign-in email was confirmed",
    sql: [
      // Whose mail carried the link that confirmed an address: a business id, or "install" (the
      // install's own email, or mail no business can read). Joining a business needs an address
      // confirmed by that business or the install: a business that reads its own mail can't vouch
      // for an address to the others. Addresses confirmed before this have no row here.
      `CREATE TABLE IF NOT EXISTS email_confirmations (
        user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        confirmed_by TEXT NOT NULL,
        confirmed_at TEXT NOT NULL,
        PRIMARY KEY (user_id, email, confirmed_by)
      )`,
      `ALTER TABLE email_verification_tokens ADD COLUMN sent_by TEXT`,
      `ALTER TABLE email_change_tokens ADD COLUMN sent_by TEXT`,
    ],
  },
  {
    id: 9,
    name: "OIDC single sign-on (#1114)",
    sql: [
      `CREATE TABLE IF NOT EXISTS oidc_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 0,
        provider_name TEXT NOT NULL DEFAULT 'SSO',
        issuer_url TEXT NOT NULL DEFAULT '',
        client_id TEXT NOT NULL DEFAULT '',
        client_secret TEXT NOT NULL DEFAULT '',
        auto_provision INTEGER NOT NULL DEFAULT 0,
        default_role TEXT NOT NULL DEFAULT 'employee',
        default_business_id TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS oidc_links (
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
        email TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        PRIMARY KEY (issuer, subject)
      )`,
      `CREATE INDEX IF NOT EXISTS oidc_links_user_idx ON oidc_links (user_id)`,
      `CREATE TABLE IF NOT EXISTS oidc_states (
        state_hash TEXT PRIMARY KEY,
        nonce TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        binding_hash TEXT NOT NULL,
        mode TEXT NOT NULL,
        user_id TEXT,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS oidc_finalize (
        token_hash TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    id: 10,
    name: "SSO provisioning limits, and joining a business only after the two-factor code",
    sql: [
      `ALTER TABLE oidc_config ADD COLUMN allowed_domains TEXT NOT NULL DEFAULT ''`,
      // A member deleted from a business isn't provisioned there again by SSO: by their provider
      // identity (issuer, subject) or their sign-in email. An owner can still invite them.
      `CREATE TABLE IF NOT EXISTS oidc_removed (
        business_id TEXT NOT NULL,
        issuer TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        email TEXT NOT NULL DEFAULT '',
        removed_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS oidc_removed_identity_idx ON oidc_removed (business_id, issuer, subject)`,
      `CREATE INDEX IF NOT EXISTS oidc_removed_email_idx ON oidc_removed (business_id, email)`,
      // A password sign-in that still needs its two-factor code joins the business it was invited
      // to only once the code is right.
      `CREATE TABLE IF NOT EXISTS pending_joins (
        user_id TEXT NOT NULL,
        business_id TEXT NOT NULL,
        role_label TEXT,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, business_id)
      )`,
    ],
  },
  {
    id: 11,
    name: "one id per invited address, whichever business invites it",
    sql: [
      // An address invited before it has a login gets one id, kept here per inviting business,
      // so every business that invites it gets the same id, as it would if a login existed. The
      // rows go once a login is set up for the id (other businesses' become pending invitations).
      `CREATE TABLE IF NOT EXISTS invitee_ids (
        email TEXT NOT NULL,
        business_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role_label TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (email, business_id)
      )`,
      `CREATE INDEX IF NOT EXISTS invitee_ids_user_idx ON invitee_ids (user_id)`,
    ],
  },
];

/**
 * Identity tables copied from a business database, in an order that satisfies their foreign keys
 * (users first; OAuth clients and resources before what references them).
 */
export const IDENTITY_TABLES = [
  "auth_user",
  "auth_account",
  "auth_two_factor",
  "auth_jwks",
  "auth_session",
  "auth_verification",
  "oauth_client",
  "oauth_resource",
  "oauth_client_resource",
  "oauth_consent",
  "oauth_refresh_token",
  "oauth_access_token",
  "oauth_client_assertion",
  "auth_api_tokens",
  "auth_tokens",
] as const;
export type IdentityTable = (typeof IDENTITY_TABLES)[number];

/** Runs the directory's pending migrations. Idempotent. */
export function migrateDirectory(sqlite: SqlLike): void {
  sqlite.exec(
    `CREATE TABLE IF NOT EXISTS directory_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`,
  );
  const done = new Set(
    (sqlite.prepare("SELECT id FROM directory_migrations").all() as Array<{ id: number }>).map(
      (r) => Number(r.id),
    ),
  );
  for (const migration of DIRECTORY_MIGRATIONS) {
    if (done.has(migration.id)) continue;
    for (const statement of migration.sql) sqlite.exec(statement);
    sqlite
      .prepare("INSERT INTO directory_migrations (id, name, applied_at) VALUES (?, ?, ?)")
      .run(migration.id, migration.name, new Date().toISOString());
  }
}
