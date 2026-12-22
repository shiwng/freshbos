import { createFileRoute } from "@tanstack/react-router";
import { ExportReceiptsInput } from "../../../server/ops/domain-expenses";
import { apiHandlers, callOp, opResponse, readJson } from "../../../server/rpc";
import { bytesOf, readFromBucket, zipDownloadResponse } from "../../../server/zip-download";

/**
 * POST /api/expenses/receipts-export { start, end, currency, includeArchived }: the receipts of the
 * expenses in that range as one ZIP (Expenses → More Actions → Export Expense Receipts). The
 * Durable Object lists them; each file is read here in the Worker (from R2, or one call per file
 * when it's kept in the database) and the ZIP is streamed, so it can pass 32 MiB.
 */
export const Route = createFileRoute("/api/expenses/receipts-export")({
  server: {
    handlers: apiHandlers({
      POST: async ({ request }) => {
        const listed = await callOp(
          request,
          "expenses.exportReceipts",
          await readJson(request, ExportReceiptsInput),
        );
        if (!listed.ok) return opResponse(listed);
        return zipDownloadResponse(
          listed.data.filenamePrefix,
          listed.data.entries,
          async (entry) => {
            const data =
              (await readFromBucket(listed, entry.key)) ??
              bytesOf(
                await callOp(request, "expenses.exportReceiptFile", {
                  fileSourceId: entry.fileSourceId,
                }),
              );
            return data ? { name: entry.name, data } : null;
          },
          "The receipt files are missing from storage.",
        );
      },
    }),
  },
});
