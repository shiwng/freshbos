import { createFileRoute } from "@tanstack/react-router";
import { RestorePointInput } from "../../../../server/ops/backups";
import {
  apiHandlers,
  businessOfResult,
  callOp,
  jsonResponse,
  opResponse,
  readJson,
  restartWithRestore,
} from "../../../../server/rpc";

/**
 * POST /api/backups/restore-points/restore `{ id, password, code? }`: restores the database to a
 * restore point (Cloudflare point-in-time recovery). The op checks the owner and sets the bookmark;
 * then the database object restarts, which applies it, and the restarted object gets the restore
 * points list back and logs the restore.
 */
export const Route = createFileRoute("/api/backups/restore-points/restore")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) => {
        const result = await callOp(
          request,
          "backups.restorePoint",
          await readJson(request, RestorePointInput),
        );
        if (!result.ok) return opResponse(result);
        await restartWithRestore(businessOfResult(result), result.data.carry);
        return jsonResponse({ ok: true, restorePointId: result.data.restorePointId });
      },
    }),
  },
});
