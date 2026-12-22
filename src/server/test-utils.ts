/** Helpers for running the API in-process against an in-memory SQLite database (tests only). */
import Database from "better-sqlite3";
import {
  createDatabase,
  createWorkerSqliteDatabase,
  migrateDatabase,
  WORKER_SCHEMA_DDL,
} from "../db/client";
import { fakeDurableObjectStorage } from "../db/test-durable-object-storage";
import { businessRuntimeEnv, createServices, prepareDatabase } from "./app-context";
import type { AppDeps, RuntimeEnv } from "./app-context";
import type { FileStorage } from "./file-storage";
import { configureSecretKey } from "./security/secret-box";
import { stopPush } from "./notifications/push";
import { configureEmailBinding, configureEmailRuntime } from "./services/email-service";
import { writeSettingsSection } from "./settings-store";
import { createSqliteFileStorage } from "./storage/sqlite-file-storage";
import { startFetch } from "./start-test-harness";
import type { StartBackend, TestWorld } from "./start-test-harness";
import { createTestDirectory } from "./directory/test-directory";
import { identityProfile, PRIMARY_DO_NAME } from "./directory/identity";
import type { TestDirectory } from "./directory/test-directory";
import { SESSION_COOKIE_NAME } from "./services/auth-store";

export function createMemoryStorage(): FileStorage & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async put(key, bytes) {
      objects.set(key, bytes);
    },
    async get(key) {
      const b = objects.get(key);
      return b ? { body: b, size: b.byteLength } : null;
    },
    async delete(key) {
      objects.delete(key);
    },
    async head(key) {
      const b = objects.get(key);
      return b ? { size: b.byteLength } : null;
    },
  };
}

/**
 * The API as the Worker serves it: every request goes through the TanStack Start route handlers
 * (src/routes/api/**) and the ops, run in-process (see ./start-test-harness.ts), with the same
 * startup steps as the Durable Object constructor (src/server/runtime/database-do.ts).
 */
export function createTestApp(
  envOverrides: Partial<RuntimeEnv> = {},
  options: {
    adminToken?: string | null;
    /** BACKUP_TOKEN: only the export ops accept it. */
    backupToken?: string | null;
    /** Fake outbound HTTP for integrations that run in the Durable Object (FreshBooks import). */
    fetch?: AppDeps["fetch"];
    /** Records alarm requests (the Durable Object would call ctx.storage.setAlarm). */
    scheduleAlarm?: AppDeps["scheduleAlarm"];
    /** Collects work an op left running after its response (the Durable Object's ctx.waitUntil). */
    defer?: AppDeps["defer"];
    /** "database": files go in the file_blobs table, like a Worker with no R2 bucket. */
    fileStorage?: "memory" | "database";
    /**
     * "durable-object" (the default): the Worker's driver (drizzle-orm/durable-sqlite over a
     * stand-in for ctx.storage), so tests see what production sees. "node": better-sqlite3.
     */
    driver?: "durable-object" | "node";
    /** The directory (sign-in identity) to use: another app's, to share one. Default: a new one. */
    directory?: TestDirectory;
    /**
     * Another app's install: this app becomes another business in it (same directory, routed by
     * the Worker). See createSecondBusiness.
     */
    world?: TestWorld;
    /** This business's id when it isn't business #1: its requests name it (X-Freshbos-Business). */
    businessId?: string;
    /**
     * An existing database to start on (another app's), as the Durable Object starts again on its
     * database after a deploy. With a new directory, that is the first start of a version with one.
     */
    database?: { db: AppDeps["db"]; sqlite: AppDeps["sqlite"] };
    /** The business's Durable Object name in the directory (two apps sharing a directory differ). */
    doName?: string;
  } = {},
) {
  const database =
    options.database ??
    ((options.driver ?? "durable-object") === "durable-object"
      ? createWorkerSqliteDatabase(fakeDurableObjectStorage(new Database(":memory:")))
      : createDatabase(":memory:"));
  database.sqlite.exec(WORKER_SCHEMA_DDL);
  // Same as the Durable Object: the versioned migrations add the tables newer than the baseline.
  migrateDatabase(database.sqlite);
  /** The in-memory file store (unused, and empty, with `fileStorage: "database"`). */
  const storage = createMemoryStorage();
  const fileStorage =
    options.fileStorage === "database" ? createSqliteFileStorage(database.sqlite) : storage;
  const env: RuntimeEnv = {
    runtime: "worker",
    appUrl: "https://books.example.com",
    production: true,
    allowedOrigins: [],
    stripeSecretKey: null,
    stripeWebhookSecret: null,
    stripePublishableKey: null,
    ...envOverrides,
  };
  const world: TestWorld = options.world ?? {
    directory: options.directory ?? createTestDirectory({ fetch: options.fetch }),
    backends: new Map(),
  };
  world.spawn ??= (name) =>
    createTestApp(envOverrides, {
      world,
      doName: name,
      businessId: name.replace(/^business:/, ""),
      fetch: options.fetch,
    }).backend;
  const directory = world.directory;
  const doName = options.doName ?? PRIMARY_DO_NAME;
  const deps: AppDeps = {
    db: database.db,
    sqlite: database.sqlite,
    storage: fileStorage,
    env: businessRuntimeEnv(env, doName === PRIMARY_DO_NAME),
    fetch: options.fetch,
    scheduleAlarm: options.scheduleAlarm,
    defer: options.defer,
    directory: directory.client,
    businessDoName: doName,
    stopPushIn: async (name, userSourceId, endpoint) =>
      stopPush(world.backends.get(name)!.services.db, userSourceId, endpoint),
  };
  configureEmailRuntime({ runtime: env.runtime, env: env.vars });
  // Process-wide, like the Durable Object's startup: an app without the key really has no encryption.
  configureSecretKey(
    typeof env.vars?.SETTINGS_ENCRYPTION_KEY === "string" ? env.vars.SETTINGS_ENCRYPTION_KEY : null,
  );
  prepareDatabase(deps);
  const services = createServices(deps);
  const vars: Record<string, string> = env.production ? {} : { ENVIRONMENT: "development" };
  if (env.appUrl) vars.APP_URL = env.appUrl;
  if (env.allowedOrigins.length) vars.ALLOWED_ORIGINS = env.allowedOrigins.join(",");
  if (env.demo) {
    const { ttlMs, maxActive, maxPerIpPerDay, turnstile } = env.demo;
    Object.assign(vars, {
      DEMO_MODE: "1",
      DEMO_TTL_HOURS: String(ttlMs / 3_600_000),
      DEMO_MAX_ACTIVE: String(maxActive),
      DEMO_MAX_PER_IP_PER_DAY: String(maxPerIpPerDay),
      ...(turnstile
        ? { TURNSTILE_SITE_KEY: turnstile.siteKey, TURNSTILE_SECRET_KEY: turnstile.secretKey }
        : {}),
    });
  }
  // The Worker reads the same secret (refuseWrongAdminToken) as the Durable Object.
  if (options.adminToken) vars.ADMIN_SEED_TOKEN = options.adminToken;
  const backend: StartBackend = {
    services,
    adminToken: options.adminToken ?? null,
    backupToken: options.backupToken ?? null,
    vars,
    world,
  };
  world.backends.set(doName, backend);
  /** `app.request(url, init)` for raw requests (non-JSON bodies, binary responses). */
  const app = {
    request: (url: string, init?: RequestInit) => startFetch(backend, new Request(url, init)),
  };

  let cookie = "";
  async function request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const res = await startFetch(
      backend,
      new Request(`https://books.example.com${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
          ...(options.businessId &&
          !Object.keys(headers).some((h) => h.toLowerCase() === "x-freshbos-business")
            ? { "X-Freshbos-Business": options.businessId }
            : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    // A small cookie jar: the session cookie, and Better Auth's other cookies (two-factor sign-in).
    for (const header of res.headers.getSetCookie()) {
      const [pair, ...attributes] = header.split(";");
      const eq = pair.indexOf("=");
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attributes.some((a) => /^\s*max-age=0\s*$/i.test(a));
      const jar = new Map(
        cookie
          .split(/;\s*/)
          .filter(Boolean)
          .map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)] as const),
      );
      if (!value || expired) jar.delete(name);
      else jar.set(name, value);
      cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    const json = (await res.json().catch(() => ({}))) as any;
    return { status: res.status, json, headers: res.headers };
  }

  /**
   * A `freshbos_session` cookie for a member, as if they had signed in (the member must exist in
   * the business's `users`). Synchronous: it talks to the in-process directory directly.
   */
  function sessionCookie(userSourceId: string): string {
    const { businessId } = directory.service.registerBusiness(doName, "");
    const { signed } = directory.service.startSession(
      businessId,
      userSourceId,
      identityProfile(database.db, userSourceId),
      null,
    );
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(signed)}`;
  }

  /**
   * Confirms `email` as its login's sign-in address, as the emailed link does (joining another
   * business with an existing login needs it).
   */
  function verifySignInEmail(email: string): void {
    const user = directory.service.findUserByEmail(email);
    if (!user) throw new Error(`No login for ${email}`);
    const started = directory.service.startEmailVerification(user.userId, "install");
    if (!started || !directory.service.confirmEmailVerification(started.token))
      throw new Error(`Couldn't confirm ${email}`);
  }

  return {
    app,
    /** What the fake Durable Object serves: set `recovery`, `hold`; read `restarts`. */
    backend,
    ...database,
    services,
    /** The directory this app signs in with (its own in-memory database). */
    directory,
    /** The install this app is a business of (see createSecondBusiness). */
    world,
    businessId: options.businessId ?? null,
    sessionCookie,
    verifySignInEmail,
    storage,
    request,
    setCookie(value: string) {
      cookie = value;
    },
    getCookie() {
      return cookie;
    },
    close() {
      if (!options.database) database.sqlite.close();
      world.backends.delete(doName);
      if (!options.directory && !options.world) directory.sqlite.close();
    },
  };
}

export const TEST_OWNER = {
  firstName: "Jane",
  lastName: "Doe",
  email: "jane@example.com",
  password: "correct-horse-battery",
};

export const TEST_BUSINESS = {
  name: "Acme Inc.",
  country: "US",
  currency: "USD",
  timezone: "America/New_York",
};

/**
 * Sends an agreement to one signer, who signs it: its id, and its signed PDF's storage key and
 * fingerprint. `app` is signed in as the owner. Email is set up in Settings for it, and nothing is sent.
 */
export async function signAgreement(app: ReturnType<typeof createTestApp>) {
  const ok = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(method, path, body);
    if (res.status >= 300) throw new Error(`${path}: ${res.status} ${JSON.stringify(res.json)}`);
    return res.json.data as Record<string, any>;
  };
  const owner = app.getCookie();
  writeSettingsSection(app.db, "emails", {
    provider: "cloudflare",
    smtpFrom: "billing@example.com",
  });
  let mail = "";
  configureEmailBinding({
    send: async (m) => {
      mail += String(m.text ?? "");
      return { messageId: "<m@example.com>" };
    },
  });
  try {
    const client = await ok("POST", "/api/resources/clients", {
      organization: "Globex Corp",
      email: "sam@example.com",
    });
    const { sourceId } = await ok("POST", "/api/agreements", {
      title: "Services agreement",
      bodyHtml: "<p>Please sign.</p>",
      clientSourceId: client.sourceId,
      signers: [{ name: "Sam Client", email: "sam@example.com" }],
    });
    await ok("POST", `/api/agreements/${sourceId}/send`, {});
    app.setCookie("");
    await ok("POST", `/api/public/agreements/${/\/sign\/([A-Za-z0-9_-]+)/.exec(mail)?.[1]}/sign`, {
      signature: { type: "typed", text: "Sam Client" },
      consent: true,
    });
    app.setCookie(owner);
    const { signedPdfHash } = await ok("GET", `/api/agreements/${sourceId}`);
    return {
      sourceId: String(sourceId),
      key: `agreements/${sourceId}/signed.pdf`,
      hash: String(signedPdfHash),
    };
  } finally {
    configureEmailBinding(null);
  }
}

/**
 * Another business in `app`'s install: created in the directory, with its own database, served by
 * the same Worker (requests name it with X-Freshbos-Business). Not yet set up.
 */
export function createSecondBusiness(
  app: ReturnType<typeof createTestApp>,
  name = "Globex Ltd.",
  envOverrides: Partial<RuntimeEnv> = {},
) {
  const { businessId, doName } = app.world.directory.service.createBusiness(name);
  return createTestApp(envOverrides, { world: app.world, doName, businessId });
}
