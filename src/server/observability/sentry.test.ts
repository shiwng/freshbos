import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// Spy on the SDK entry points while keeping the real module.
vi.mock("@sentry/cloudflare", async (importOriginal) => {
  const real = await importOriginal<typeof import("@sentry/cloudflare")>();
  return {
    ...real,
    withSentry: vi.fn((_options: unknown, handler: unknown) => handler),
    instrumentDurableObjectWithSentry: vi.fn((_options: unknown, cls: unknown) => cls),
    captureException: vi.fn(real.captureException),
  };
});

import * as Sentry from "@sentry/cloudflare";
import { errorTrackingMetaTag, withErrorTrackingMeta } from "./browser-config";
import {
  DATA_COLLECTION,
  instrumentDurableObject,
  sendTestError,
  serverSentryOptions,
  tagErrors,
  withErrorTracking,
} from "./sentry";

const DSN = "https://0123456789abcdef@o123.ingest.example.com/456";

class FakeDatabaseObject {
  constructor(
    readonly state: unknown,
    readonly env: unknown,
  ) {}
}

describe("without SENTRY_DSN", () => {
  const fetchSpy = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("starts nothing, wraps nothing and sends nothing", async () => {
    const handler = { fetch: async () => new Response("ok") };
    const env = { ENVIRONMENT: "production" };

    expect(withErrorTracking(env, handler)).toBe(handler);
    expect(instrumentDurableObject(env, FakeDatabaseObject)).toBe(FakeDatabaseObject);
    tagErrors({ op: "invoices.list" });
    expect(await sendTestError()).toBeNull();
    console.error(new Error("an unexpected error"));

    expect(Sentry.withSentry).not.toHaveBeenCalled();
    expect(Sentry.instrumentDurableObjectWithSentry).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.isEnabled()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("doesn't build lazy tags (no URL scrubbing) while error tracking is off", () => {
    const build = vi.fn(() => ({ route: "GET /api/x" }));
    tagErrors(build);
    expect(build).not.toHaveBeenCalled();
  });

  it("leaves HTML pages without the browser config", async () => {
    const page = new Response("<html><head></head></html>", {
      headers: { "content-type": "text/html" },
    });
    expect(withErrorTrackingMeta(page, {})).toBe(page);
  });
});

describe("with SENTRY_DSN", () => {
  afterEach(() => vi.clearAllMocks());

  it("wraps the Worker and the Durable Object with the operator's DSN", () => {
    const handler = { fetch: async () => new Response("ok") };
    withErrorTracking({ SENTRY_DSN: DSN }, handler);
    instrumentDurableObject({ SENTRY_DSN: DSN }, FakeDatabaseObject);
    const workerOptions = vi.mocked(Sentry.withSentry).mock.calls[0]?.[0] as () => unknown;
    const doOptions = vi.mocked(Sentry.instrumentDurableObjectWithSentry).mock
      .calls[0]?.[0] as () => unknown;
    expect(workerOptions()).toMatchObject({
      dsn: DSN,
      initialScope: { tags: { runtime: "worker" } },
    });
    expect(doOptions()).toMatchObject({
      dsn: DSN,
      initialScope: { tags: { runtime: "durable-object" } },
    });
  });

  it("collects as little as possible and scrubs every event", () => {
    const options = serverSentryOptions(
      {
        dsn: DSN,
        environment: "production",
        release: "freshbos@1.0.0+abc1234",
        sampleRate: 1,
        tracesSampleRate: 0,
      },
      "worker",
    );
    expect(options.dataCollection).toBe(DATA_COLLECTION);
    expect(DATA_COLLECTION).toMatchObject({
      userInfo: false,
      cookies: false,
      httpBodies: [],
      urlQueryParams: false,
      stackFrameVariables: false,
    });
    expect(options.tracesSampleRate).toBe(0);
    const sent = options.beforeSend?.(
      {
        type: undefined,
        message: "Charge for jane@example.com",
        user: { email: "jane@example.com" },
      },
      {},
    ) as { message?: string; user?: unknown; sdk?: unknown };
    expect(sent.message).toBe("Charge for [email]");
    expect(sent.user).toEqual({ ip_address: null, geo: {} });
    expect(sent.sdk).toMatchObject({ settings: { infer_ip: "never" } });
    const transaction = options.beforeSendTransaction?.(
      { type: "transaction", transaction: "invoices.list" },
      {},
    ) as { user?: unknown; sdk?: unknown };
    expect(transaction.user).toEqual({ ip_address: null, geo: {} });
    expect(transaction.sdk).toMatchObject({ settings: { infer_ip: "never" } });
  });

  it("puts an escaped config in the browser meta tag", () => {
    const tag = errorTrackingMetaTag({
      dsn: DSN,
      environment: "production",
      release: 'freshbos@1.0.0+"<x>',
      sampleRate: 1,
      tracesSampleRate: 0,
    });
    expect(tag).toMatch(/^<meta name="freshbos-error-tracking" content="[^"<>]+">$/);
  });
});
