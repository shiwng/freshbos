/**
 * Project file uploads and stored-file downloads, done in the Worker (route side). A Durable Object
 * call carries at most 32 MiB and project files go up to 50 MB, so the bytes never pass through
 * one:
 *
 * - Upload: the browser sends the raw file as the request body (`X-Filename` names it). The route
 *   reads the first few KB, asks the op whether this caller may add this file (size, type, the
 *   project's limit) and gets a storage key, streams the body into the FILES R2 bucket with its
 *   declared length, then asks the op to record it (it checks the stored size). A refused or
 *   failed upload leaves nothing behind. Multipart and JSON bodies (and installs without R2, whose
 *   files live in the database) still send the bytes in one call, up to 10 MB.
 * - Download: the op checks access and answers where the file is; the Worker streams it from R2.
 *   Files kept in the database come from the op as before.
 */
import { env } from "cloudflare:workers";
import {
  fileResponseHeaders,
  MAX_PROJECT_FILE_BYTES,
  MAX_UPLOAD_BYTES,
  SNIFF_BYTES,
} from "./file-storage";
import { fileResponse, isMultipart, readBodyBytes, readUpload } from "./ops/domain-http";
import { PROJECT_FILE_TOO_LARGE } from "./ops/project-file-uploads";
import type { StoredFileLocation } from "./ops/project-file-uploads";
import type { OpResult } from "./ops/types";
import { ApiError, opResponse, resultBucketKey } from "./rpc";

type Bucket = Pick<R2Bucket, "put" | "get" | "delete">;

function bucket(): Bucket | null {
  return (env as { FILES?: Bucket }).FILES ?? null;
}

const NEEDS_R2 =
  "Files over 10 MB need R2 file storage. Add the FILES R2 bucket (docs/deploy-cloudflare.md), or upload a smaller file.";

/** The file's name from `X-Filename` (URI-encoded) or `?filename=`. */
function rawFilename(request: Request): string {
  const header = request.headers.get("x-filename");
  let name = header ?? new URL(request.url).searchParams.get("filename") ?? "upload";
  if (header) {
    try {
      name = decodeURIComponent(header);
    } catch {
      // Not encoded: use it as sent.
    }
  }
  return name.slice(0, 500) || "upload";
}

function isRawUpload(request: Request): boolean {
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  return !isMultipart(request) && !type.includes("application/json");
}

/** Reads until at least SNIFF_BYTES (or the end), keeping what was read. */
async function readHead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ chunks: Uint8Array[]; head: Uint8Array<ArrayBuffer>; done: boolean }> {
  const chunks: Uint8Array[] = [];
  let have = 0;
  let done = false;
  while (have < SNIFF_BYTES) {
    const r = await reader.read();
    if (r.done) {
      done = true;
      break;
    }
    chunks.push(r.value);
    have += r.value.byteLength;
  }
  const joined = new Uint8Array(have);
  let offset = 0;
  for (const c of chunks) {
    joined.set(c, offset);
    offset += c.byteLength;
  }
  return { chunks, head: joined.subarray(0, SNIFF_BYTES), done };
}

/** The body again (what was read, then the rest), failing if it isn't exactly `length` bytes. */
function replayBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunks: Uint8Array[],
  doneAlready: boolean,
  length: number,
): ReadableStream<Uint8Array> {
  let sent = 0;
  const sizeError = () => new Error("The upload's size doesn't match its Content-Length");
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        sent += c.byteLength;
        controller.enqueue(c);
      }
      if (sent > length) controller.error(sizeError());
      else if (doneAlready) {
        if (sent === length) controller.close();
        else controller.error(sizeError());
      }
    },
    async pull(controller) {
      const r = await reader.read();
      if (r.done) {
        if (sent === length) controller.close();
        else controller.error(sizeError());
        return;
      }
      sent += r.value.byteLength;
      if (sent > length) {
        controller.error(sizeError());
        await reader.cancel().catch(() => undefined);
        return;
      }
      controller.enqueue(r.value);
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

/** A stream R2 accepts: its length known up front (FixedLengthStream in workerd). */
function withKnownLength(body: ReadableStream<Uint8Array>, length: number): ReadableStream {
  const Fixed = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream })
    .FixedLengthStream;
  if (!Fixed) return body;
  const fixed = new Fixed(length);
  body.pipeTo(fixed.writable).catch(() => undefined);
  return fixed.readable;
}

export type ProjectUploadSteps = {
  /** One call with the bytes: multipart/JSON bodies, and installs without R2 (10 MB). */
  bytes: (upload: { filename: string; bytes: Uint8Array<ArrayBuffer> }) => Promise<Response>;
  start: (input: {
    filename: string;
    byteLength: number;
    head: Uint8Array<ArrayBuffer>;
  }) => Promise<OpResult<{ key: string; mediaType: string }>>;
  finish: (input: {
    filename: string;
    byteLength: number;
    key: string;
    mediaType: string;
  }) => Promise<OpResult>;
};

/** POST …/files for a project (staff or client portal). See the top of this file. */
export async function projectFileUploadResponse(
  request: Request,
  steps: ProjectUploadSteps,
): Promise<Response> {
  if (!isRawUpload(request)) {
    const { filename, bytes } = await readUpload(request);
    return steps.bytes({ filename, bytes: bytes as Uint8Array<ArrayBuffer> });
  }
  const filename = rawFilename(request);
  const declared = request.headers.get("content-length");
  const length = declared === null ? Number.NaN : Number(declared);
  if (!Number.isInteger(length) || length < 0)
    throw new ApiError(411, "Send the file with a Content-Length.");
  if (length === 0 || !request.body) throw new ApiError(400, "No file payload provided");
  if (length > MAX_PROJECT_FILE_BYTES) throw new ApiError(413, PROJECT_FILE_TOO_LARGE);

  const files = bucket();
  if (!files) {
    if (length > MAX_UPLOAD_BYTES) throw new ApiError(413, NEEDS_R2);
    const bytes = await readBodyBytes(request, MAX_UPLOAD_BYTES, "File is too large (max 10 MB)");
    return steps.bytes({ filename, bytes: bytes as Uint8Array<ArrayBuffer> });
  }

  const reader = request.body.getReader();
  const { chunks, head, done } = await readHead(reader);
  const started = await steps.start({ filename, byteLength: length, head });
  if (!started.ok) {
    await reader.cancel().catch(() => undefined);
    return opResponse(started);
  }
  const { mediaType } = started.data;
  // The business's own place in R2 (src/server/file-storage.ts businessBucketKey).
  const key = resultBucketKey(started, started.data.key);
  try {
    await files.put(key, withKnownLength(replayBody(reader, chunks, done, length), length), {
      httpMetadata: { contentType: mediaType, cacheControl: "private, max-age=300" },
    });
  } catch {
    await files.delete(key).catch(() => undefined);
    throw new ApiError(400, "The upload didn't finish. Try again.");
  }
  const finished = await steps
    .finish({ filename, byteLength: length, key: started.data.key, mediaType })
    .catch(async (err: unknown) => {
      await files.delete(key).catch(() => undefined);
      throw err;
    });
  if (!finished.ok) await files.delete(key).catch(() => undefined);
  return opResponse(finished);
}

/**
 * A stored file: access checked by `locate` (which answers where it is), then streamed from R2 in
 * the Worker. When there's no bucket or the object isn't in it (files kept in the database), the
 * op sends the bytes (`fallback`). `extraHeaders` for the client portal (no-store, no referrer).
 */
export async function storedFileResponse(
  request: Request,
  located: OpResult<StoredFileLocation>,
  fallback: () => Promise<OpResult<{ bytes: Uint8Array; mediaType: string; filename: string }>>,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  if (!located.ok) return opResponse(located);
  const files = bucket();
  const obj =
    files && located.data.key ? await files.get(resultBucketKey(located, located.data.key)) : null;
  if (obj && "body" in obj) {
    const headers = {
      ...fileResponseHeaders(located.data.mediaType, located.data.filename, obj.size),
      ...extraHeaders,
    };
    return new Response(obj.body, { status: 200, headers });
  }
  const res = fileResponse(await fallback());
  for (const [name, value] of Object.entries(extraHeaders)) res.headers.set(name, value);
  return res;
}
