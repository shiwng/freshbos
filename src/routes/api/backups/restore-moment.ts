import { createFileRoute } from "@tanstack/react-router";
import { RestoreMomentInput } from "../../../server/ops/backups";
import {
  apiHandlers,
  businessOfResult,
  callOp,
  jsonResponse,
  opResponse,
  readJson,
  restartWithRestore,
} from "../../../server/rpc";

/**
 * POST /api/backups/restore-moment `{ at, password, code? }`: restores this business's database to
 * any moment in the last 30 days (Cloudflare point-in-time recovery). The op checks the owner and
 * sets the bookmark; then the database object restarts, which applies it, and the restarted
 * object gets the restore points list back (with an undo point) and logs the restore.
 */
export const Route = createFileRoute("/api/backups/restore-moment")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) => {
        const result = await callOp(
          request,
          "backups.restoreMoment",
          await readJson(request, RestoreMomentInput),
        );
        if (!result.ok) return opResponse(result);
        await restartWithRestore(businessOfResult(result), result.data.carry);
        return jsonResponse({ ok: true, moment: result.data.moment });
      },
    }),
  },
});
