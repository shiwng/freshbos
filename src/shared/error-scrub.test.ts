import { describe, expect, it } from "vite-plus/test";
import {
  ANONYMOUS_USER,
  NO_IP_INFERENCE,
  routePattern,
  scrubBreadcrumb,
  scrubEvent,
  scrubSpan,
  scrubText,
  scrubUrl,
} from "./error-scrub";

describe("scrubEvent", () => {
  const event = {
    event_id: "abc",
    message: "Payment of $1,250.00 from jane@example.com failed",
    transaction: "GET /api/public/invoices/Xy7Qp2LmN8rT4vWz9aBc",
    server_name: "worker-host",
    user: { email: "jane@example.com", ip_address: "203.0.113.9", id: "user_1" },
    request: {
      method: "POST",
      url: "https://books.example.com/api/invoices/123/pay?token=secret123&amount=99.95#frag",
      data: '{"amount":"99.95","card":"4242424242424242"}',
      cookies: { freshbos_session: "s3cr3t" },
      query_string: "token=secret123",
      env: { REMOTE_ADDR: "203.0.113.9" },
      headers: {
        Cookie: "freshbos_session=s3cr3t",
        Authorization: "Bearer abc",
        "CF-Connecting-IP": "203.0.113.9",
        Referer: "https://books.example.com/clients/42",
        "Content-Type": "application/json",
        "cf-ray": "8a1b2c3d4e5f6a7b-YYZ",
      },
    },
    exception: {
      values: [
        {
          type: "Error",
          value: "Invoice total CAD 4,500.10 doesn't match 4500.11 for bob@example.org",
          stacktrace: {
            frames: [{ filename: "app.js", lineno: 3, vars: { amount: "4500.10", email: "x" } }],
          },
        },
      ],
    },
    breadcrumbs: [
      {
        category: "console",
        message: "Charging jane@example.com €20",
        data: { arguments: ["jane@example.com", 20], logger: "console" },
      },
      {
        category: "fetch",
        data: { method: "GET", url: "/api/clients/77?search=jane", status_code: 200 },
      },
    ],
    extra: { arguments: ["Refund of 15.00 to jane@example.com"], nested: { note: "$3" } },
    contexts: {
      runtime: { name: "cloudflare" },
      response: { headers: { "set-cookie": "freshbos_session=s3cr3t" } },
    },
    tags: { route: "POST /api/invoices/$invoiceId/pay", op: "invoices.pay" },
  };

  const scrubbed = scrubEvent(event);
  const json = JSON.stringify(scrubbed);

  it("drops the user, server name, body, cookies, query string and unsafe headers", () => {
    expect(scrubbed.user).toEqual({ ip_address: null, geo: {} });
    expect(scrubbed).not.toHaveProperty("server_name");
    expect(scrubbed.request).toEqual({
      method: "POST",
      url: "https://books.example.com/api/invoices/:id/pay",
      headers: { "Content-Type": "application/json", "cf-ray": "8a1b2c3d4e5f6a7b-YYZ" },
    });
    expect(json).not.toContain("s3cr3t");
    expect(json).not.toContain("secret123");
    expect(json).not.toContain("203.0.113.9");
    expect(json).not.toContain("Bearer");
    expect(json).not.toContain("4242424242424242");
  });

  it("tells Sentry never to infer the IP address (and geo) from the connection", () => {
    expect(scrubbed.user).toEqual({ ip_address: null, geo: {} });
    expect((scrubbed as { sdk?: unknown }).sdk).toMatchObject({ settings: { infer_ip: "never" } });
    // Keeps the SDK's own name and settings, and overrides an "auto" setting.
    const withSdk = scrubEvent({
      sdk: { name: "sentry.javascript.cloudflare", settings: { infer_ip: "auto", other: 1 } },
    });
    expect(withSdk.sdk).toEqual({
      name: "sentry.javascript.cloudflare",
      settings: { infer_ip: "never", other: 1 },
    });
    // A transaction gets the same marker.
    const transaction = scrubEvent({ type: "transaction", transaction: "invoices.list" });
    expect(transaction).toMatchObject({
      user: ANONYMOUS_USER,
      sdk: { settings: NO_IP_INFERENCE },
    });
  });

  it("removes emails and money amounts everywhere", () => {
    expect(json).not.toMatch(/@example\.(com|org)/);
    for (const amount of ["1,250.00", "4,500.10", "4500.11", "99.95", "15.00", "€20", "$3"])
      expect(json).not.toContain(amount);
    expect(scrubbed.message).toBe("Payment of [amount] from [email] failed");
    expect(scrubbed.exception.values[0]?.value).toBe(
      "Invoice total [amount] doesn't match [amount] for [email]",
    );
  });

  it("keeps stack frames without their variables, and drops console arguments", () => {
    expect(scrubbed.exception.values[0]?.stacktrace.frames[0]).toEqual({
      filename: "app.js",
      lineno: 3,
    });
    expect(scrubbed.breadcrumbs[0]).toEqual({
      category: "console",
      message: "Charging [email] [amount]",
      data: {},
    });
    expect(scrubbed.breadcrumbs[1]?.data).toEqual({
      method: "GET",
      url: "/api/clients/:id",
      status_code: 200,
    });
  });

  it("keeps runtime context and tags, drops response context and token-like path segments", () => {
    expect(scrubbed.contexts).toEqual({ runtime: { name: "cloudflare" } });
    expect(scrubbed.tags).toEqual(event.tags);
    expect(scrubbed.transaction).toBe("GET /api/public/invoices/:id");
  });

  it("keeps op names as the transaction", () => {
    expect(scrubEvent({ transaction: "system.errorTrackingTest" }).transaction).toBe(
      "system.errorTrackingTest",
    );
  });

  it("does not change the original event", () => {
    expect(event.user.email).toBe("jane@example.com");
  });
});

describe("scrubText and scrubUrl", () => {
  it("leaves version numbers, ordinary words and short numbers alone", () => {
    expect(scrubText("Freshbos 0.5.2 failed after 3 tries")).toBe(
      "Freshbos 0.5.2 failed after 3 tries",
    );
  });

  it("masks account-like numbers", () => {
    expect(scrubText("account 000123456789")).toBe("account [number]");
  });

  it("keeps route words and drops ids", () => {
    expect(scrubUrl("/api/system/error-tracking-test")).toBe("/api/system/error-tracking-test");
    expect(scrubUrl("/api/resources/expenseCategories")).toBe("/api/resources/expenseCategories");
    expect(scrubUrl("/portal/AbCdEfGhIjKlMnOpQrStUvWxYz")).toBe("/portal/:id");
    expect(scrubUrl("/portal/3f2b8c1e-1d2a-4b5c-9e8f-0a1b2c3d4e5f?x=1")).toBe("/portal/:id");
  });

  it("replaces an overlong path segment without scanning it", () => {
    expect(scrubUrl(`/api/${"a".repeat(16_000)}`)).toBe("/api/:id");
  });

  it("scrubs long text without an @ in linear time", () => {
    // An unbounded email pattern scans to the end from every start: seconds for this input.
    const text = "a".repeat(50_000);
    const started = performance.now();
    expect(scrubText(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(500);
    expect(scrubText(`write to jane@example.com, ${"b".repeat(200)}`)).toBe(
      `write to [email], ${"b".repeat(200)}`,
    );
  });
});

describe("scrubBreadcrumb", () => {
  it("keeps only safe data keys", () => {
    expect(
      scrubBreadcrumb({ category: "ui.click", message: "button.btn", data: { text: "Pay $5" } }),
    ).toEqual({ category: "ui.click", message: "button.btn", data: {} });
  });
});

describe("routePattern", () => {
  it("replaces param values with their names", () => {
    expect(routePattern("/api/invoices/123/pay", { invoiceId: "123" })).toBe(
      "/api/invoices/$invoiceId/pay",
    );
    expect(routePattern("/api/public/invoices/tok%20en", { token: "tok en" })).toBe(
      "/api/public/invoices/$token",
    );
    expect(routePattern("/api/unknown/a/b", { _splat: "unknown/a/b" })).toBe("/api/$");
    expect(routePattern("/api/health")).toBe("/api/health");
  });
});

describe("scrubSpan", () => {
  it("drops user, header, body and query attributes and scrubs the rest", () => {
    const span = scrubSpan({
      name: "GET /api/invoices/123",
      attributes: {
        "user.email": "jane@example.com",
        "client.address": "203.0.113.9",
        "http.request.header.cookie": "s=1",
        "url.query": "?q=jane",
        "http.route": "/api/invoices/$invoiceId",
        note: "Paid $40.00",
      },
    });
    expect(span).toEqual({
      name: "GET /api/invoices/:id",
      attributes: { "http.route": "/api/invoices/$invoiceId", note: "Paid [amount]" },
    });
  });
});
