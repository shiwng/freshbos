import { createFileRoute } from "@tanstack/react-router";
import { demoStatusResponse } from "../../../server/demo/routes";
import { apiHandlers } from "../../../server/rpc";

/** GET /api/demo/status: the public demo only (docs/demo.md). */
export const Route = createFileRoute("/api/demo/status")({
  server: {
    handlers: apiHandlers({ GET: ({ request }) => demoStatusResponse(request) }),
  },
});
