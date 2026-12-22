/**
 * What the public demo refuses (docs/demo.md): everything that costs money, reaches outside the
 * Worker, or opens another way in. Checked in executeOp, before the op runs and whoever asks, so
 * hiding a button in the app is only a courtesy. src/server/demo/egress.ts is the second lock: an
 * op missed here still can't call out.
 *
 * `policy.test.ts` fails when an op whose name sounds like one of these is neither refused
 * here nor listed there as harmless.
 */
import { isRecord } from "../app-helpers";
import { OpError } from "../ops/types";
import type { AuthInfo } from "../app-context";

/** Op name, or `prefix.*`, and what to call it in the refusal. Exact names win over prefixes. */
export const DEMO_BLOCKED: Readonly<Record<string, string>> = {
  // First-run setup, and the install's admin doors.
  "setup.complete": "Setting up a business",
  "setup.offsiteList": "Off-site backups",
  "setup.offsiteRestore": "Off-site backups",
  "admin.*": "The admin API",
  "system.runAlarm": "Running background work",
  "system.errorTrackingTest": "Error tracking",
  // Another business, or another person.
  "business.create": "Creating another business",
  "business.initialize": "Creating another business",
  "business.acceptInvitation": "Joining another business",
  "business.leave": "Leaving the business",
  "team.create": "Inviting team members",
  "team.invite": "Inviting team members",
  "team.sendPasswordReset": "Password resets",
  // The sign-in: the demo has a session and no password.
  "auth.login": "Signing in with a password",
  "auth.changePassword": "Changing the password",
  "auth.adminSetPassword": "Changing the password",
  "auth.forgotPassword": "Password resets",
  "auth.resetPassword": "Password resets",
  "auth.checkResetToken": "Password resets",
  "auth.sendEmailVerification": "Changing the sign-in email",
  "auth.confirmEmailVerification": "Changing the sign-in email",
  "auth.syncProfile": "Changing the sign-in email",
  "auth.tokens.create": "API tokens",
  "auth.push.subscribe": "Push notifications",
  "auth.push.test": "Push notifications",
  "auth.oidc.*": "Single sign-on",
  "settings.oidc.*": "Single sign-on",
  // AI assistants and connected apps.
  "mcp.*": "AI assistants (MCP)",
  "oauth.*": "Connected apps",
  // Money, imports and everything that calls out.
  "import.*": "The FreshBooks import",
  "webhooks.*": "Webhooks",
  "backups.*": "Backups",
  "plaid.*": "Bank feeds",
  "banking.sync": "Bank feeds",
  "banking.simplefinConnect": "Bank feeds",
  "banking.addPlaidAccounts": "Bank feeds",
  "banking.newPlaidAccounts": "Bank feeds",
  "banking.plaidItemAccounts": "Bank feeds",
  "banking.plaidLinkToken": "Bank feeds",
  "banking.plaidExchange": "Bank feeds",
  "banking.plaidSandboxConnect": "Bank feeds",
  "banking.transactions.aiCategory": "AI",
  "expenses.ai.run": "AI",
  "expenses.ai.test": "AI",
  "expenses.scanReceipt": "AI receipt scanning",
  "bills.scan": "AI receipt scanning",
  "apps.expenseCategorizer.run": "AI",
  "apps.expenseCategorizer.test": "AI",
};

/** Pages that only read these still open (empty, or saying it isn't set up). */
const ALLOWED = new Set([
  "auth.oidc.status",
  "auth.oidc.linkStatus",
  "settings.oidc.get",
  "oauth.apps.list",
  "import.freshbooks.status",
  "webhooks.list",
  "webhooks.deliveries",
  "backups.status",
  "backups.offsite.get",
  "backups.offsite.health",
]);

/** What a refused op is about ("Webhooks"), or null when the demo allows it. */
export function demoBlockedFeature(op: string): string | null {
  if (ALLOWED.has(op)) return null;
  if (Object.hasOwn(DEMO_BLOCKED, op)) return DEMO_BLOCKED[op]!;
  const parts = op.split(".");
  for (let n = parts.length - 1; n > 0; n--) {
    const prefix = `${parts.slice(0, n).join(".")}.*`;
    if (Object.hasOwn(DEMO_BLOCKED, prefix)) return DEMO_BLOCKED[prefix]!;
  }
  return null;
}

export function demoOff(feature: string): OpError {
  return new OpError(403, `${feature} isn't available in the demo.`, { demo: "off" });
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Throws when the demo refuses `op`, or this input to it. Run with the session resolved. */
export function assertDemoAllows(op: string, input: unknown, session: AuthInfo | null): void {
  const feature = demoBlockedFeature(op);
  if (feature) throw demoOff(feature);
  const given = isRecord(input) ? input : {};
  const body = isRecord(given.body) ? given.body : given;
  if (op === "auth.updateProfile") {
    const email = text(body.email).toLowerCase();
    if (email && email !== session?.member.email.toLowerCase())
      throw demoOff("Changing the sign-in email");
    if (body.password || body.newPassword) throw demoOff("Changing the password");
  }
  if (op === "team.update" && (body.email !== undefined || body.password !== undefined)) {
    // The form sends every field: only the visitor's own, unchanged address passes.
    const own = text(body.email).toLowerCase() === session?.member.email.toLowerCase();
    if (!own || body.password) throw demoOff("Changing a team member's email or password");
  }
  if (op === "settings.updateSection") assertTestKeysOnly(body);
}

/** Stripe and PayPal in test mode only: a live key is never saved. */
function assertTestKeysOnly(body: Record<string, unknown>): void {
  for (const field of ["stripeSecretKey", "stripePublishableKey"]) {
    const key = text(body[field]);
    if (key && !isStripeTestKey(key))
      throw new OpError(400, "The demo only takes Stripe test keys (sk_test_…, pk_test_…).", {
        demo: "test-mode",
      });
  }
  if (body.paypalSandbox === false && (body.paypal === true || text(body.paypalClientId)))
    throw new OpError(400, "The demo only works with PayPal's sandbox.", { demo: "test-mode" });
}

export function isStripeTestKey(key: string | null | undefined): boolean {
  return /^(?:sk|rk|pk)_test_/.test(key ?? "");
}
