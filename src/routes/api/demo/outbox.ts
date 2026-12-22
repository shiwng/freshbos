import { createFileRoute } from "@tanstack/react-router";
import { apiHandlers, callDb } from "../../../server/rpc";

/** GET /api/demo/outbox: the emails this demo would have sent (docs/demo.md). */
export const Route = createFileRoute("/api/demo/outbox")({
  server: {
    handlers: apiHandlers({ GET: ({ request }) => callDb(request, "demo.outbox") }),
  },
});
