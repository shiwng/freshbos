import { createFileRoute } from "@tanstack/react-router";
import { demoEndResponse } from "../../../server/demo/routes";
import { apiHandlers } from "../../../server/rpc";

/** POST /api/demo/end: the public demo only (docs/demo.md). */
export const Route = createFileRoute("/api/demo/end")({
  server: {
    handlers: apiHandlers({ POST: ({ request }) => demoEndResponse(request) }),
  },
});
