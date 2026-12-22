/** How a visitor's demo is named, answered once it has ended, and cleaned out of R2. */
import { isBusinessId } from "../business-id";
import type { OpResult } from "../ops/types";

export const DEMO_ENDED_MESSAGE = "This demo has ended.";

/** The business id of a visitor's Durable Object (`business:<id>`), or null for any other object. */
export function demoBusinessId(doName: string): string | null {
  const id = /^business:(.+)$/.exec(doName)?.[1];
  return isBusinessId(id) ? id : null;
}

/** Every call to a demo that has ended. 410: gone, and not a sign-in problem. */
export function demoEndedResult(): Extract<OpResult, { ok: false }> {
  return {
    ok: false,
    status: 410,
    error: DEMO_ENDED_MESSAGE,
    details: { demo: "ended" },
    headers: [],
  };
}

/** Deletes a demo's R2 objects: everything under its own prefix, `b/<business id>/`. */
export async function deleteDemoFiles(
  bucket: Pick<R2Bucket, "list" | "delete"> | undefined,
  businessId: string,
): Promise<void> {
  if (!bucket) return;
  if (!isBusinessId(businessId)) throw new Error("Not a business id");
  const prefix = `b/${businessId}/`;
  for (;;) {
    // From the start each time: the page before is gone.
    const page = await bucket.list({ prefix });
    if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
    if (!page.truncated) return;
  }
}
