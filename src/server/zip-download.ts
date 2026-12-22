/**
 * Streamed ZIP downloads, built in the Worker (route side, never in the Durable Object). A
 * Durable Object result is capped at 32 MiB, so ops that make a ZIP return only the list of what
 * goes in it; the route reads each file (from R2, or with one small op call per file) and streams
 * the archive, holding one file at a time. Used by Export Expense Receipts and the client portal's
 * bulk download.
 */
import { env } from "cloudflare:workers";
import { ApiError, resultBucketKey } from "./rpc";
import { createZipStream } from "./services/zip";
import type { ZipEntry } from "./services/zip";
import type { OpResult } from "./ops/types";

/**
 * A stored file's bytes, read by the Worker straight from the FILES R2 bucket. Null when there's
 * no bucket or the object isn't in it (an install without R2 keeps files in the database): the
 * caller then asks the Durable Object for that one file. Keys always come from the database, read
 * by the op `listed` (from callOp).
 */
export async function readFromBucket(
  listed: OpResult<unknown>,
  key: string,
): Promise<Uint8Array | null> {
  const bucket = (env as { FILES?: R2Bucket }).FILES;
  if (!bucket || !key) return null;
  // The business of the op that listed the key, which is where it was checked.
  const obj = await bucket.get(resultBucketKey(listed, key));
  return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
}

/** The bytes of an op result, null for a 404 (skipped), or an ApiError with the op's message. */
export function bytesOf(result: OpResult<{ bytes: Uint8Array }>): Uint8Array | null {
  if (result.ok) return result.data.bytes;
  if (result.status === 404) return null;
  throw new ApiError(result.status, result.error);
}

/**
 * Streams `items` as one ZIP attachment named `<prefix>-<date>.zip`. `load` gives each item's
 * entry, or null to leave it out (a file missing from storage). The first entry is read before
 * the response starts, so "nothing to download" (every file missing) or an error on the first
 * file still answers with a JSON error; a later failure ends the stream.
 */
export async function zipDownloadResponse<T>(
  prefix: string,
  items: T[],
  load: (item: T) => Promise<ZipEntry | null>,
  emptyError: string,
): Promise<Response> {
  let index = 0;
  let first: ZipEntry | null = null;
  while (!first && index < items.length) first = await load(items[index++]!);
  if (!first) throw new ApiError(404, emptyError);
  const head = first;
  async function* entries(): AsyncGenerator<ZipEntry> {
    yield head;
    while (index < items.length) {
      const entry = await load(items[index++]!);
      if (entry) yield entry;
    }
  }
  const day = new Date().toISOString().slice(0, 10);
  const name = prefix.replaceAll(/[^A-Za-z0-9-]/g, "") || "Documents";
  return new Response(createZipStream(entries()), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${name}-${day}.zip"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
