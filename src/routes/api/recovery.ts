import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import {
  apiHandlers,
  jsonResponse,
  readJson,
  requestMeta,
  requestStub,
  restartWithRestore,
} from "../../server/rpc";
import type { RecoveryInput, RecoveryResponse } from "../../server/backups/recovery";

/** The Durable Object's recovery RPC (its answer is plain JSON data). */
async function recoveryRequest(
  request: Request,
  input: RecoveryInput | null,
): Promise<{ res: RecoveryResponse; doName: string | null }> {
  const target = await requestStub(request);
  if (!target)
    return { res: { status: 404, body: { ok: false, error: "Unknown business" } }, doName: null };
  const res = (await target.stub.recoveryRequest(input, {
    clientIp: requestMeta(request).clientIp,
  })) as unknown as RecoveryResponse;
  return { res, doName: target.doName };
}

const RecoveryBody = z.object({
  action: z.enum(["status", "restore", "retry"]),
  code: z.string().max(500).optional(),
});

/**
 * /api/recovery: the only thing that works when the database couldn't start after an update
 * (src/server/backups/recovery.ts). GET: is it in recovery mode? POST `{ action, code }` with the
 * SETUP_TOKEN or the one-time code from the log: the error and the pre-update restore point
 * (`status`), restore it (`restore`), or try the update again (`retry`).
 */
export const Route = createFileRoute("/api/recovery")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) => {
        const { res } = await recoveryRequest(request, null);
        return jsonResponse(res.body, { status: res.status });
      },
      POST: async ({ request }) => {
        const input = await readJson(request, RecoveryBody);
        const { res, doName } = await recoveryRequest(request, input);
        // The object that answered, not one worked out from the request again.
        if (res.restart && doName) await restartWithRestore({ doName }, res.carry ?? null);
        return jsonResponse(res.body, { status: res.status });
      },
    }),
  },
});
