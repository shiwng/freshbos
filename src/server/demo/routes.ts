/**
 * The Worker side of the public demo: POST /api/demo/start, POST /api/demo/end and
 * GET /api/demo/status (src/routes/api/demo). On an install that isn't the demo these paths answer
 * as any unknown one does.
 */
import { env } from "cloudflare:workers";
import { z } from "zod";
import { DEMO_OWNER } from "../../shared/demo-data";
import { BUSINESS_COOKIE, CLEAR_BUSINESS_COOKIE, isBusinessId } from "../business-id";
import { forgetTarget, workerDirectory } from "../business-routing";
import { rateLimitIp } from "../client-ip";
import { callDb, databaseStub, errorResponse, jsonResponse, readJson, requestMeta } from "../rpc";
import { loadRuntimeConfig } from "../runtime/env";
import { SESSION_COOKIE_NAME } from "../services/auth-store";
import type { DemoConfig } from "./config";
import { demoBusinessName } from "./names";
import { verifyTurnstile } from "./turnstile";

/** Remembers which demo this browser had, to say that it ended. Holds nothing secret. */
export const DEMO_COOKIE = "freshbos_demo";
const DEMO_COOKIE_DAYS = 7;

const StartInput = z.object({ token: z.string().max(4096).default("") });

function config(): DemoConfig | null {
  return loadRuntimeConfig(env).runtimeEnv.demo ?? null;
}

function cookieOf(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** The demo the browser is signed in to, or null. */
async function currentDemo(request: Request) {
  const directory = workerDirectory();
  const meta = requestMeta(request);
  if (!meta.cookie) return null;
  const who = await directory.whoIs(meta);
  return who ? directory.demoOfUser(who.userId) : null;
}

function secureFlag(request: Request): string {
  const { appUrl } = loadRuntimeConfig(env).runtimeEnv;
  const https =
    new URL(request.url).protocol === "https:" ||
    appUrl?.startsWith("https://") ||
    requestMeta(request).forwardedProto === "https";
  return https ? "; Secure" : "";
}

/** GET /api/demo/status: what the landing page shows. */
export async function demoStatusResponse(request: Request): Promise<Response> {
  const demo = config();
  if (!demo) return callDb(request, "system.notFound");
  const directory = workerDirectory();
  const last = cookieOf(request, DEMO_COOKIE);
  const [running, room] = await Promise.all([
    isBusinessId(last) ? directory.demoOf(last) : null,
    directory.demoHasRoom(demo.maxActive),
  ]);
  return jsonResponse({
    ok: true,
    ended: isBusinessId(last) && (!running || running.expiresAt <= Date.now()),
    available: demo.turnstile !== null,
    busy: !room,
    siteKey: demo.turnstile?.siteKey ?? null,
    hours: demo.ttlMs / (60 * 60 * 1000),
  });
}

/** POST /api/demo/start: a business of the visitor's own, filled and signed in to. */
export async function demoStartResponse(request: Request): Promise<Response> {
  const demo = config();
  if (!demo) return callDb(request, "system.notFound");
  if (!demo.turnstile)
    return errorResponse(503, "The demo isn't set up yet: its Turnstile keys are missing.");
  const { token } = await readJson(request, StartInput);
  const meta = requestMeta(request);
  const verified = await verifyTurnstile({
    secretKey: demo.turnstile.secretKey,
    token,
    clientIp: meta.clientIp,
  });
  if (verified === "unavailable")
    return errorResponse(503, "We couldn't check that you're human just now. Try again shortly.");
  if (verified === "failed")
    return errorResponse(403, "The human check didn't pass. Try it once more.");

  const directory = workerDirectory();
  const limited = {
    businessName: demoBusinessName(),
    ...DEMO_OWNER,
    ipKey: rateLimitIp(meta.clientIp),
    userAgent: meta.userAgent,
    ttlMs: demo.ttlMs,
    maxActive: demo.maxActive,
    maxPerIpPerDay: demo.maxPerIpPerDay,
  };
  // One demo per browser: the one it had ends once it has another, or to make room for it.
  let previous = await currentDemo(request);
  let started = await directory.startDemo(limited);
  if (!started.ok && started.reason === "busy" && previous) {
    await endAt(previous);
    previous = null;
    started = await directory.startDemo(limited);
  }
  if (!started.ok) {
    if (started.reason === "busy")
      return jsonResponse(
        { ok: false, demo: "busy", error: "The demo is busy right now. Try again soon." },
        { status: 503, headers: { "Retry-After": "300" } },
      );
    return jsonResponse(
      {
        ok: false,
        demo: "ip_limit",
        error: "You've started several demos today. Try again tomorrow.",
      },
      {
        status: 429,
        headers: { "Retry-After": String(Math.max(1, Math.ceil(started.retryAfterMs / 1000))) },
      },
    );
  }

  const { businessId, doName, expiresAt } = started;
  const stub = databaseStub(doName);
  try {
    await stub.startDemo({
      doName,
      businessName: started.businessName,
      owner: { ...DEMO_OWNER, userId: started.userId, email: started.email },
      expiresAt,
    });
  } catch (err) {
    console.error("[demo] A demo couldn't be filled:", err);
    await endAt(started).catch(() => undefined);
    return errorResponse(503, "The demo couldn't be set up. Try again shortly.");
  }

  if (previous)
    await endAt(previous).catch((err) => console.error("[demo] Ending the old demo failed:", err));

  const secure = secureFlag(request);
  const maxAge = Math.ceil(demo.ttlMs / 1000);
  const headers = new Headers();
  headers.append(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(started.signed)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`,
  );
  headers.append(
    "Set-Cookie",
    `${BUSINESS_COOKIE}=${businessId}; Path=/; SameSite=Lax; Max-Age=${maxAge}`,
  );
  headers.append(
    "Set-Cookie",
    `${DEMO_COOKIE}=${businessId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DEMO_COOKIE_DAYS * 86_400}${secure}`,
  );
  return jsonResponse({ ok: true, businessId, expiresAt }, { status: 201, headers });
}

/** POST /api/demo/end: deletes the visitor's own demo now ("Start over", or signing out). */
export async function demoEndResponse(request: Request): Promise<Response> {
  if (!config()) return callDb(request, "system.notFound");
  const running = await currentDemo(request);
  if (running) await endAt(running);
  const headers = new Headers();
  headers.append(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
  );
  headers.append("Set-Cookie", CLEAR_BUSINESS_COOKIE);
  headers.append("Set-Cookie", `${DEMO_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  return jsonResponse({ ok: true }, { headers });
}

async function endAt(demo: { businessId: string; doName: string }): Promise<void> {
  await databaseStub(demo.doName).endDemo();
  // The object does this too; this also covers one that never started.
  await workerDirectory().endDemo(demo.businessId);
  forgetTarget(demo.businessId);
}
