/**
 * Worker entry (`entrypoint` in cloudflare.config.ts). TanStack Start serves the app shell and every API route
 * (src/routes/api/**). This module also exports the database Durable Object, which rpc.ts reaches through `exports`,
 * and handles receipts emailed in through Cloudflare Email Routing (docs/receipts.md).
 *
 * Both are wrapped with Sentry only when the operator set SENTRY_DSN (src/server/observability/sentry.ts).
 */
import handler from "@tanstack/react-start/server-entry";
import { env } from "cloudflare:workers";

import { createCspNonce, withDocumentHeaders } from "./server/document-headers";
import { guardDemoEgress } from "./server/demo/egress";
import { handleWellKnown } from "./server/auth/forward";
import { instrumentDurableObject, withErrorTracking } from "./server/observability/sentry";
import { withErrorTrackingMeta } from "./server/observability/browser-config";
import { handleReceiptEmail } from "./server/receipts/email-handler";
import type { IncomingEmail } from "./server/receipts/email-handler";
import { databaseStub } from "./server/rpc";
import { targetOf } from "./server/business-routing";
import { FreshbosDatabaseDO as DatabaseDO } from "./server/runtime/database-do";
import { FreshbosDirectoryDO as DirectoryDO } from "./server/directory/directory-do";

const workerEnv = env as unknown as Record<string, unknown>;

// The public demo only (DEMO_MODE): outbound requests go to a short list of hosts (docs/demo.md).
guardDemoEgress(workerEnv);

export const FreshbosDatabaseDO = instrumentDurableObject(workerEnv, DatabaseDO);
export const FreshbosDirectoryDO = instrumentDurableObject(workerEnv, DirectoryDO);

export default withErrorTracking(workerEnv, {
  async fetch(request: Request): Promise<Response> {
    // OAuth discovery for the MCP endpoint lives at the site root, outside the /api routes.
    const wellKnown = handleWellKnown(request);
    if (wellKnown) return wellKnown;
    // A fresh script nonce for this response: the router puts it on the page's scripts
    // (src/router.tsx) and the CSP header allows only those (src/server/document-headers.ts).
    const nonce = createCspNonce();
    const response = await handler.fetch(request, { context: { nonce } });
    return withErrorTrackingMeta(withDocumentHeaders(response, request, nonce), workerEnv);
  },

  /** Cloudflare Email Routing: a receipt sent to the inbox address becomes a draft expense. */
  async email(message: IncomingEmail, env: Cloudflare.Env): Promise<void> {
    await handleReceiptEmail(message, {
      deliver: async (email, businessId) => {
        const target = businessId ? await targetOf(businessId) : null;
        if (businessId && !target) return { ok: false, reason: "Unknown recipient." };
        return databaseStub(target?.doName).receiveReceiptEmail(email);
      },
      inboxAddress: env.RECEIPTS_EMAIL ?? null,
      // `cf dev` simulates incoming mail without Email Routing's Authentication-Results header.
      skipDmarc: env.ENVIRONMENT === "development",
    });
  },
});
