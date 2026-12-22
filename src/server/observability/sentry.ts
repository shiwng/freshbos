/**
 * Optional Sentry error tracking for the Worker and the database Durable Object (docs/configuration.md,
 * "Error tracking (Sentry)"). Off unless the operator sets SENTRY_DSN: without it the handler and the
 * Durable Object class are exported unwrapped, so the SDK never starts and sends nothing.
 *
 * What's captured: anything logged with console.error (every unexpected server error is: ops,
 * API routes, the alarm's background steps, webhooks, MCP, emailed receipts), plus uncaught errors.
 * Each event is tagged with the runtime, the API route pattern and the op name, and scrubbed by
 * scrubEvent() (src/shared/error-scrub.ts) before it leaves.
 */
import * as Sentry from "@sentry/cloudflare";
import type { CloudflareOptions, ExhaustiveDataCollection } from "@sentry/cloudflare";
import { SAFE_HEADERS, scrubBreadcrumb, scrubEvent, scrubSpan } from "../../shared/error-scrub";
import { errorTrackingConfig } from "../../shared/error-tracking";
import type { ErrorTrackingConfig } from "../../shared/error-tracking";

export type ServerRuntime = "worker" | "durable-object";

/**
 * What the SDK collects by itself: as little as it can. Listing every category (the type requires
 * it) means an SDK update that adds one fails the build instead of turning it on.
 */
export const DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: { allow: SAFE_HEADERS }, response: false },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 5,
} satisfies ExhaustiveDataCollection;

/** SDK options for one runtime. */
export function serverSentryOptions(
  config: ErrorTrackingConfig,
  runtime: ServerRuntime,
): CloudflareOptions {
  return {
    dsn: config.dsn,
    environment: config.environment,
    release: config.release,
    sampleRate: config.sampleRate,
    tracesSampleRate: config.tracesSampleRate,
    dataCollection: DATA_COLLECTION,
    // Every unexpected server error is logged with console.error; capture those as events.
    integrations: (defaults) => [
      ...defaults,
      Sentry.captureConsoleIntegration({ levels: ["error"] }),
    ],
    initialScope: { tags: { runtime } },
    beforeSend: (event) => scrubEvent(event),
    beforeSendTransaction: (event) => scrubEvent(event),
    beforeSendSpan: (span) => scrubSpan(span),
    beforeBreadcrumb: (crumb) => scrubBreadcrumb(crumb),
  };
}

/**
 * The Worker's handler, wrapped with Sentry when SENTRY_DSN is set; otherwise the handler itself,
 * untouched. `env` is the Worker env at start-up (`cloudflare:workers`); changing a secret
 * deploys a new version, which starts again.
 */
export function withErrorTracking<T extends object>(
  env: Record<string, unknown> | undefined,
  handler: T,
): T {
  const config = errorTrackingConfig(env);
  if (!config) return handler;
  const options = serverSentryOptions(config, "worker");
  return Sentry.withSentry(() => options, handler as ExportedHandler) as T;
}

/** The database Durable Object class, instrumented when SENTRY_DSN is set (alarm, RPC calls). */
export function instrumentDurableObject<C extends new (state: DurableObjectState, env: any) => any>(
  env: Record<string, unknown> | undefined,
  DurableObjectClass: C,
): C {
  const config = errorTrackingConfig(env);
  if (!config) return DurableObjectClass;
  const options = serverSentryOptions(config, "durable-object");
  return Sentry.instrumentDurableObjectWithSentry(() => options, DurableObjectClass);
}

/** True when this isolate is sending errors to Sentry. */
export function errorTrackingEnabled(): boolean {
  return Sentry.isEnabled();
}

/**
 * Tags the errors the current request, RPC call or alarm reports (op name, route pattern). The SDK
 * gives each invocation its own isolation scope, so tags don't leak between requests. A no-op when
 * error tracking is off. Pass a function when the tags take work to build (scrubbing a URL): it's
 * called only when error tracking is on.
 */
export function tagErrors(tags: Record<string, string> | (() => Record<string, string>)): void {
  if (!Sentry.isEnabled()) return;
  if (typeof tags === "function") tags = tags();
  const scope = Sentry.getIsolationScope();
  scope.setTags(tags);
  scope.setTransactionName(tags.op ?? tags.route);
}

/** Sends a test error (Settings → Send test error) and waits for it to go out. Null when off. */
export async function sendTestError(): Promise<string | null> {
  if (!Sentry.isEnabled()) return null;
  const eventId = Sentry.captureException(
    // A new message each time, so the SDK never drops a repeat as a duplicate.
    new Error(`Freshbos test error (server, ${new Date().toISOString()}). Error tracking works.`),
    { tags: { test: "true" } },
  );
  await Sentry.flush(5000);
  return eventId;
}
