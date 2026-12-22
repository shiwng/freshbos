#!/usr/bin/env node
/**
 * Fills a FRESH Freshbos install with fictional demo data, for screenshots, demos and trying the app.
 * Everything goes through the public HTTP API (first-run setup, then the normal endpoints), exactly
 * like the web app; nothing writes to the database directly.
 *
 *   pnpm run seed:demo http://localhost:5173
 *   SEED_DEMO_PASSWORD=choose-a-password pnpm run seed:demo http://localhost:5173
 *
 * It refuses to run unless the install still needs first-run setup, so it never mixes demo data
 * into real books. Start from an empty database, e.g.
 *   FRESHBOS_PERSIST_DIR=/tmp/fb-demo pnpm run dev
 *
 * All names, companies and addresses are made up; emails use the reserved example.com domain.
 */
import {
  DEMO_BUSINESS,
  DEMO_OWNER,
  DEMO_TEAM_MEMBER,
  demoPlan,
  demoToday,
} from "../src/shared/demo-data.ts";

const base = (process.argv[2] ?? process.env.SEED_BASE_URL ?? "http://localhost:5173").replace(
  /\/$/,
  "",
);
const origin = new URL(base).origin;
const ownerEmail = process.env.SEED_DEMO_EMAIL ?? "demo@example.com";
const password = process.env.SEED_DEMO_PASSWORD ?? `demo-${crypto.randomUUID().slice(0, 8)}`;
const setupCode = process.env.SETUP_TOKEN ?? process.env.SEED_SETUP_CODE;
let cookie = "";

async function api(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    redirect: "manual",
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      // The API's CSRF check wants a matching Origin on writes, like a browser sends.
      ...(method !== "GET" ? { Origin: origin } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const pair = c.split(";")[0];
    if (pair.startsWith("freshbos_session=")) cookie = pair.endsWith("=") ? "" : pair;
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  if (res.status >= 400) {
    throw new Error(`${method} ${path} failed with ${res.status}: ${text.slice(0, 500)}`);
  }
  return json;
}

console.log(`Seeding demo data into ${base}\n`);

// 1. Refuse to touch an install that is already set up.
const status = await api("GET", "/api/setup/status");
if (status?.needsSetup !== true) {
  console.error(
    "✗ This install is already set up. The demo seed only runs on a fresh, empty install.",
  );
  console.error("  Start one with: FRESHBOS_PERSIST_DIR=/tmp/fb-demo pnpm run dev");
  process.exit(1);
}
if (status.setupCodeRequired && !setupCode) {
  console.error(
    "✗ This install asks for a setup code. Set SETUP_TOKEN (or SEED_SETUP_CODE) and run again.",
  );
  process.exit(1);
}

// 2. First-run setup: the business and the owner.
await api("POST", "/api/setup", {
  ...(setupCode ? { setupCode } : {}),
  business: DEMO_BUSINESS,
  owner: { ...DEMO_OWNER, email: ownerEmail, password },
});
console.log(`✓ business "${DEMO_BUSINESS.name}" and owner account`);

// 3. Clients, invoices, expenses and the rest: the same records as the public demo.
async function run(step) {
  if (step.do === "create")
    return (await api("POST", `/api/resources/${step.resource}`, step.body)).data;
  if (step.do === "expenseCategories")
    return (await api("GET", "/api/resources/expenseCategories")).data;
  // The client accepts through the client portal.
  const share = await api("GET", `/api/estimates/${step.sourceId}/share-link`);
  return api("POST", `/api/public/estimates/${share.token}/accept`, {
    signerName: step.signerName,
  });
}
const created = {};
const plan = demoPlan(demoToday());
for (let next = plan.next(); !next.done;) {
  const step = next.value;
  const result = await run(step);
  if (step.do === "create") created[step.resource] = (created[step.resource] ?? 0) + 1;
  next = plan.next(result);
}
for (const [resource, count] of Object.entries(created)) console.log(`✓ ${count} ${resource}`);

// 4. Invite a team member (email may not be configured; the invite link still works).
const invite = await api("POST", "/api/team-members", DEMO_TEAM_MEMBER);
console.log(
  `✓ invited a team member (${invite.emailSent ? "email sent" : "invite link created; email is not configured"})`,
);

console.log(
  `\nDone. Sign in at ${base}/login with:\n  email:    ${ownerEmail}\n  password: ${password}`,
);
