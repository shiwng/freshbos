/** What the public demo refuses, on the server (docs/demo.md). */
import { describe, expect, it, vi } from "vite-plus/test";
import { ops } from "../ops/index";
import { DemoEgressError, guardedFetch } from "./egress";
import { DEMO_BLOCKED, assertDemoAllows, demoBlockedFeature } from "./policy";

const names = Object.keys(ops);
const session = { member: { email: "demo-1@example.com" } } as Parameters<
  typeof assertDemoAllows
>[2];

/** Names that sound like they call out, or open another way in. */
const SOUNDS_OUTWARD =
  /offsite|oidc|plaid|simplefin|mcp|oauth|webhook|\bai\b|aiCategory|scan|import|admin|backup|push|token|password|invit|\bsync|connect|smtp|errorTracking/i;

/** Sounds like it, and stays inside the demo. */
const HARMLESS = new Set<string>([
  // Read-only status, empty or "not set up".
  "backups.status",
  "backups.offsite.get",
  "backups.offsite.health",
  "auth.oidc.status",
  "auth.oidc.linkStatus",
  "settings.oidc.get",
  "auth.tokens.list",
  "auth.push.status",
  "oauth.apps.list",
  "import.freshbooks.status",
  "webhooks.list",
  "webhooks.deliveries",
  "expenses.scanReceiptStatus",
  "expenses.ai.status",
  "expenses.ai.suggestions",
  "expenses.ai.decide",
  // Test-mode payments: signed with the visitor's own test webhook secret.
  "stripe.webhook",
  "paypal.webhook",
  // Client portal invitations are emails, so they go to the Demo outbox.
  "clients.portalInvite",
  "portal.teamInvite",
  // Turning things off, and reading a bank statement file.
  "auth.tokens.revoke",
  "auth.push.unsubscribe",
  "business.declineInvitation",
  "banking.disconnect",
  "banking.removeConnection",
  "banking.importStatement",
]);

describe("the demo's blocked ops", () => {
  it("covers every op that sounds like it reaches outside", () => {
    const undecided = names.filter(
      (op) => SOUNDS_OUTWARD.test(op) && !demoBlockedFeature(op) && !HARMLESS.has(op),
    );
    expect(undecided).toEqual([]);
  });

  it("names only ops that exist", () => {
    const stale = Object.keys(DEMO_BLOCKED).filter((rule) =>
      rule.endsWith(".*")
        ? !names.some((op) => op.startsWith(rule.slice(0, -1)))
        : !names.includes(rule),
    );
    expect(stale).toEqual([]);
    expect([...HARMLESS].filter((op) => !names.includes(op))).toEqual([]);
  });

  it.each(names.filter((op) => demoBlockedFeature(op)))("refuses %s", (op) => {
    expect(() => assertDemoAllows(op, {}, session)).toThrow(/isn't available in the demo/);
  });
});

describe("the demo's limits on allowed ops", () => {
  it("keeps the sign-in email and password", () => {
    const update = (body: unknown) => () => assertDemoAllows("auth.updateProfile", body, session);
    expect(update({ firstName: "Sam", email: "demo-1@example.com" })).not.toThrow();
    expect(update({ email: "sam@example.com" })).toThrow(/sign-in email/);
    expect(update({ newPassword: "x" })).toThrow(/password/);
    expect(() =>
      assertDemoAllows("team.update", { body: { email: "sam@example.com" } }, session),
    ).toThrow(/team member's email/);
  });

  it("takes Stripe test keys and PayPal's sandbox only", () => {
    const save = (body: unknown) => () =>
      assertDemoAllows("settings.updateSection", { section: "payments", body }, session);
    expect(save({ stripeSecretKey: "sk_test_abc" })).not.toThrow();
    expect(save({ stripeSecretKey: "sk_live_abc" })).toThrow(/test keys/);
    expect(save({ stripeSecretKey: "rk_live_abc" })).toThrow(/test keys/);
    expect(save({ stripePublishableKey: "pk_live_abc" })).toThrow(/test keys/);
    expect(save({ paypal: true, paypalSandbox: false })).toThrow(/sandbox/);
  });
});

describe("the demo's outbound requests", () => {
  it("reach only Turnstile, Stripe and PayPal's sandbox", async () => {
    const original = vi.fn(async (_input: unknown, _init?: RequestInit) => new Response("ok"));
    const guarded = guardedFetch(original as unknown as typeof fetch, ["errors.example.com"]);
    for (const url of [
      "https://api.stripe.com/v1/charges",
      "https://api-m.sandbox.paypal.com/v2",
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      "https://errors.example.com/1",
    ])
      expect((await guarded(url)).status).toBe(200);
    expect(original.mock.calls.every(([, init]) => init?.redirect === "manual")).toBe(true);
    original.mockClear();
    for (const url of [
      "https://example.com/hook",
      "https://api-m.paypal.com/v2",
      "https://api.stripe.com.example.com/",
      new Request("https://api.openai.com/v1"),
    ])
      await expect(guarded(url)).rejects.toBeInstanceOf(DemoEgressError);
    expect(original).not.toHaveBeenCalled();
  });
});
