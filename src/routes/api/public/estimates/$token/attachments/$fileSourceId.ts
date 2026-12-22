import { createFileRoute } from "@tanstack/react-router";
import { storedFileResponse } from "../../../../../../server/project-file-upload";
import { apiHandlers, callOp } from "../../../../../../server/rpc";

/**
 * GET /api/public/estimates/:token/attachments/:fileSourceId: one of the estimate's attachments, for the
 * client. Only reachable with the share token. Streamed from R2 in the Worker; the op sends the
 * bytes only when the file is kept in the database.
 */
export const Route = createFileRoute("/api/public/estimates/$token/attachments/$fileSourceId")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request, params }) => {
        const ref = { token: params.token, fileSourceId: params.fileSourceId };
        return storedFileResponse(
          request,
          await callOp(request, "public.estimateAttachmentLocate", ref),
          () => callOp(request, "public.estimateAttachment", ref),
          { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
        );
      },
    }),
  },
});
