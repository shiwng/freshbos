/**
 * The demo's second lock: the Worker's own `fetch` only reaches Turnstile, Stripe and PayPal's
 * sandbox. src/server/demo/policy.ts already refuses the features that call out; this holds for
 * whatever it misses. Bindings (R2, Durable Objects, static assets) don't go through `fetch`, and
 * the demo Worker has no EMAIL or AI binding (cloudflare.config.ts).
 */
import { isDemoMode } from "./config";

const ALLOWED_HOSTS = new Set([
  "challenges.cloudflare.com",
  "api.stripe.com",
  "api-m.sandbox.paypal.com",
]);

export class DemoEgressError extends Error {
  constructor(host: string) {
    super(`The demo doesn't connect to ${host}.`);
    this.name = "DemoEgressError";
  }
}

type Fetch = typeof fetch;

export function guardedFetch(original: Fetch, extraHosts: string[] = []): Fetch {
  const allowed = new Set([...ALLOWED_HOSTS, ...extraHosts]);
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!allowed.has(url.host)) throw new DemoEgressError(url.host);
    // An allowed host can't send the request on to another one.
    return original(input, { ...init, redirect: "manual" });
  };
}

/** Installs the guard for this isolate when the Worker is the demo. Called once, from src/server.ts. */
export function guardDemoEgress(env: Record<string, unknown>): void {
  if (!isDemoMode(env.DEMO_MODE)) return;
  const hosts: string[] = [];
  // The operator's error tracking, and the tests' fake Stripe (development only).
  for (const name of [
    "SENTRY_DSN",
    ...(env.ENVIRONMENT === "development" ? ["STRIPE_API_BASE_URL"] : []),
  ]) {
    const value = env[name];
    if (typeof value === "string" && URL.canParse(value)) hosts.push(new URL(value).host);
  }
  globalThis.fetch = guardedFetch(globalThis.fetch.bind(globalThis), hosts);
}
