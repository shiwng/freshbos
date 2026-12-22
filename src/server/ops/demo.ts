/** Ops of the public demo (docs/demo.md). On any other install they answer 404. */
import { listDemoOutbox } from "../demo/outbox";
import { defineOp, OpError } from "./types";

/** GET /api/demo/outbox: the emails the demo kept instead of sending, newest first. */
export const outbox = defineOp({
  access: "session",
  run: (ctx) => {
    if (!ctx.env.demo) throw new OpError(404, "Not found");
    return { ok: true as const, data: listDemoOutbox(ctx.sqlite) };
  },
});
