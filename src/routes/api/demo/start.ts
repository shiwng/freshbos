import { createFileRoute } from "@tanstack/react-router";
import { demoStartResponse } from "../../../server/demo/routes";
import { apiHandlers } from "../../../server/rpc";

/** POST /api/demo/start: the public demo only (docs/demo.md). */
export const Route = createFileRoute("/api/demo/start")({
  server: {
    handlers: apiHandlers({ POST: ({ request }) => demoStartResponse(request) }),
  },
});
