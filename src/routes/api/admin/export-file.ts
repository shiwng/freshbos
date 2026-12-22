import { createFileRoute } from "@tanstack/react-router";
import { env } from "cloudflare:workers";
import { ApiError, apiHandlers, callOp, opResponse, resultBucketKey } from "../../../server/rpc";

/**
 * GET /api/admin/export-file?key=<key>: one stored file, for `pnpm run backup` (#911). Needs the
 * ADMIN_SEED_TOKEN or BACKUP_TOKEN bearer token. The Durable Object checks the token and that a
 * record of this business names the key (`admin.exportFile`); a file in R2 is then streamed
 * from the FILES bucket under the business's own prefix, so its size isn't limited by the 32 MiB a
 * Durable Object call may return.
 */
export const Route = createFileRoute("/api/admin/export-file")({
  server: {
    handlers: apiHandlers({
      GET: async ({ request }) => {
        const key = new URL(request.url).searchParams.get("key") ?? "";
        const result = await callOp(request, "admin.exportFile", { key });
        if (!result.ok) return opResponse(result);
        const headers = {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        };
        const file = result.data;
        if (file.storedIn === "database")
          return new Response(file.bytes as Uint8Array<ArrayBuffer>, {
            headers: { ...headers, "Content-Length": String(file.bytes.byteLength) },
          });
        const bucket = (env as { FILES?: R2Bucket }).FILES;
        let bucketKey: string;
        try {
          bucketKey = resultBucketKey(result, file.key);
        } catch {
          throw new ApiError(404, "No stored file has that key");
        }
        const object = bucket ? await bucket.get(bucketKey) : null;
        if (!object) throw new ApiError(404, "The file isn't in the R2 bucket");
        return new Response(object.body, {
          headers: { ...headers, "Content-Length": String(object.size) },
        });
      },
    }),
  },
});
