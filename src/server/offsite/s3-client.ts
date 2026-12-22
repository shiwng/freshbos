/**
 * A small client for S3-compatible storage (#911): the few calls an off-site backup needs, signed
 * with SigV4 (./sigv4.ts) and sent with `fetch`. Path-style URLs (`<endpoint>/<bucket>/<key>`),
 * which AWS S3, Cloudflare R2, Backblaze B2, Wasabi and MinIO all take.
 */
import {
  BodyTooLargeError,
  readBodyPrefix,
  readLimitedBytes,
  readLimitedText,
} from "../request-body";
import { isIpv4, publicHostProblem, resolvedHostProblem } from "../webhooks/destination";
import type { HostResolver } from "../webhooks/destination";
import { OffsiteStorageError } from "./destination";
import type { OffsiteDestination, OffsiteUploadWriter } from "./destination";
import { sha256Hex, signRequest, uriEncode } from "./sigv4";

export type S3Config = {
  /** `https://<account>.r2.cloudflarestorage.com`, `https://s3.us-west-004.backblazeb2.com`, ... */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** An error answered by the storage provider (or the network), with its S3 error code when known. */
export class S3Error extends OffsiteStorageError {
  override name = "S3Error";
  constructor(message: string, status: number, code: string | null = null) {
    super(message, status, code);
  }
}

/** One request may take this long before it's given up (a part is at most PART_BYTES). */
const REQUEST_TIMEOUT_MS = 120_000;

/**
 * Multipart part size. R2 wants every part but the last to be the same size; S3 and B2 want at
 * least 5 MiB. One part is held in memory at a time.
 */
export const PART_BYTES = 8 * 1024 * 1024;

/** The most of an answer read (a page of keys is about 1 MB); a bigger one is refused. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** The most of a short answer read (starting or finishing an upload): a few hundred bytes in practice. */
export const MAX_SMALL_RESPONSE_BYTES = 64 * 1024;
/** Most keys one listing keeps, all pages together; a storage that lists more is refused. */
export const MAX_LISTED_KEYS = 100_000;
/** How much of an error answer is read, for its code and message. */
const ERROR_BODY_BYTES = 16 * 1024;

/** An S3 error code: letters and digits only (AccessDenied, InvalidAccessKeyId), else none. */
const safeCode = (code: string | undefined) =>
  code && /^[A-Za-z0-9.]{1,64}$/.test(code) ? code : null;
/** A provider's error message, as one short line of plain text. */
const safeMessage = (message: string | undefined) =>
  (message ?? "")
    .replaceAll(/<[^>]*>/g, "")
    .replaceAll(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 200);

/** Where the client may connect: public addresses only, unless `allowLocal` (development). */
export type S3ClientOptions = {
  /** Resolves the endpoint's host name, so one that points at a private address is refused. */
  resolve?: HostResolver;
  /** An http://localhost endpoint in development (MinIO): skips the public-address checks. */
  allowLocal?: boolean;
};

const xmlDecode = (s: string) =>
  s
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replaceAll(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replaceAll("&amp;", "&");
const xmlEncode = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * The raw text inside each `<tag>…</tag>`, in order. Found with indexOf, and it stops at the first
 * opening tag with no closing one after it: a lazy regular expression would scan to the end from
 * every unclosed opening tag (quadratic on a hostile answer).
 */
export function xmlBlocks(xml: string, tag: string): string[] {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const start = xml.indexOf(open, at);
    if (start < 0) break;
    const end = xml.indexOf(close, start + open.length);
    if (end < 0) break;
    out.push(xml.slice(start + open.length, end));
    at = end + close.length;
  }
  return out;
}

function xmlValues(xml: string, tag: string): string[] {
  return xmlBlocks(xml, tag).map(xmlDecode);
}

/** Encodes a key for a URL path, keeping its slashes. */
const keyPath = (key: string) => key.split("/").map(uriEncode).join("/");

export function createS3Client(
  config: S3Config,
  fetchImpl: Fetch = (input, init) => fetch(input, init),
  options: S3ClientOptions = {},
) {
  const base = config.endpoint.replace(/\/+$/, "");
  const host = new URL(base).hostname;

  /** The endpoint must be a public address (as webhooks must), checked once per client. */
  let hostChecked: Promise<void> | null = null;
  const checkHost = () =>
    (hostChecked ??= (async () => {
      if (options.allowLocal) return;
      const problem = publicHostProblem(host);
      if (problem) throw new S3Error(`The endpoint isn't allowed: ${problem}`, 0);
      if (!options.resolve || host.startsWith("[") || isIpv4(host)) return;
      let resolved: Awaited<ReturnType<typeof resolvedHostProblem>>;
      try {
        resolved = await resolvedHostProblem(host.replace(/\.$/, ""), options.resolve);
      } catch (err) {
        hostChecked = null;
        throw new S3Error(
          `Couldn't look up ${host}: ${err instanceof Error ? err.message : String(err)}`,
          0,
        );
      }
      if (resolved) {
        hostChecked = null;
        throw new S3Error(`The endpoint isn't allowed: ${resolved.error}`, 0);
      }
    })());

  /** The answer's text, refusing one bigger than `maxBytes`. */
  async function textOf(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
    try {
      return await readLimitedText(res, maxBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError)
        throw new S3Error("The storage's answer was too large", res.status);
      throw err;
    }
  }

  async function send(
    method: string,
    key: string,
    options: {
      query?: Record<string, string>;
      body?: Uint8Array;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    await checkHost();
    const url = new URL(`${base}/${uriEncode(config.bucket)}/${keyPath(key)}`);
    for (const [k, v] of Object.entries(options.query ?? {})) url.searchParams.set(k, v);
    const body = options.body ?? new Uint8Array();
    const headers = await signRequest({
      method,
      url,
      headers: options.headers,
      payloadHash: await sha256Hex(body),
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      region: config.region,
    });
    let res: Response;
    try {
      res = await fetchImpl(url.toString(), {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : (body as BodyInit),
        // Never followed: a redirect could send the signed request (and the backup) elsewhere.
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new S3Error(`Couldn't reach ${new URL(base).host}: ${reason}`, 0);
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => undefined);
      throw new S3Error(
        `${method} ${key || "/"} failed: the storage answered with a redirect (${res.status || "3xx"}), which isn't followed. Use the storage's own endpoint.`,
        res.status,
      );
    }
    if (!res.ok) {
      // Only a short code and message from the answer: never the provider's raw text.
      const text = await readBodyPrefix(res, ERROR_BODY_BYTES);
      const code = safeCode(xmlValues(text, "Code")[0]);
      const message = safeMessage(xmlValues(text, "Message")[0]);
      throw new S3Error(
        `${method} ${key || "/"} failed: ${res.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
        res.status,
        code,
      );
    }
    return res;
  }

  const client = {
    provider: "s3" as const,
    async getObject(key: string): Promise<Uint8Array> {
      const res = await send("GET", key);
      try {
        return await readLimitedBytes(res, MAX_RESPONSE_BYTES);
      } catch (err) {
        if (err instanceof BodyTooLargeError)
          throw new S3Error("The storage's answer was too large", res.status);
        throw err;
      }
    },
    /** Streams an object's body (for database.sql.enc and large files), enforcing the same checks. */
    async getObjectStream(key: string): Promise<ReadableStream<Uint8Array>> {
      const res = await send("GET", key);
      return (
        res.body ??
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        })
      );
    },
    async putObject(key: string, body: Uint8Array): Promise<void> {
      await (await send("PUT", key, { body })).body?.cancel();
    },
    async deleteObject(key: string): Promise<void> {
      await (await send("DELETE", key)).body?.cancel();
    },
    async createMultipartUpload(key: string): Promise<string> {
      const text = await textOf(
        await send("POST", key, { query: { uploads: "" } }),
        MAX_SMALL_RESPONSE_BYTES,
      );
      const id = xmlValues(text, "UploadId")[0];
      if (!id) throw new S3Error("The storage didn't start the upload (no UploadId)", 200);
      return id;
    },
    async uploadPart(key: string, uploadId: string, partNumber: number, body: Uint8Array) {
      const res = await send("PUT", key, {
        query: { partNumber: String(partNumber), uploadId },
        body,
      });
      await res.body?.cancel();
      const etag = res.headers.get("etag");
      if (!etag) throw new S3Error("The storage didn't confirm a part (no ETag)", res.status);
      return etag;
    },
    async completeMultipartUpload(
      key: string,
      uploadId: string,
      parts: Array<{ partNumber: number; etag: string }>,
    ): Promise<void> {
      const xml = `<CompleteMultipartUpload>${parts
        .map(
          (p) =>
            `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${xmlEncode(p.etag)}</ETag></Part>`,
        )
        .join("")}</CompleteMultipartUpload>`;
      const text = await textOf(
        await send("POST", key, {
          query: { uploadId },
          body: new TextEncoder().encode(xml),
          headers: { "content-type": "application/xml" },
        }),
        MAX_SMALL_RESPONSE_BYTES,
      );
      // S3 can answer 200 with an error in the body.
      const code =
        safeCode(xmlValues(text, "Code")[0]) ?? (text.includes("<Error>") ? "Error" : null);
      if (text.includes("<Error>") && code)
        throw new S3Error(`Finishing the upload failed: ${code}`, 200, code);
    },
    async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
      await (await send("DELETE", key, { query: { uploadId } })).body?.cancel();
    },
    /** One page of keys under `prefix` (with `delimiter`, the "folders" too). */
    async listObjects(
      prefix: string,
      options: { delimiter?: string; continuationToken?: string; maxKeys?: number } = {},
    ) {
      const query: Record<string, string> = { "list-type": "2", prefix };
      if (options.delimiter) query.delimiter = options.delimiter;
      if (options.continuationToken) query["continuation-token"] = options.continuationToken;
      if (options.maxKeys) query["max-keys"] = String(options.maxKeys);
      const text = await textOf(await send("GET", "", { query }));
      const contents = xmlBlocks(text, "Contents");
      const prefixes = xmlBlocks(text, "CommonPrefixes").map(
        (block) => xmlValues(block, "Prefix")[0] ?? "",
      );
      const truncated = xmlValues(text, "IsTruncated")[0] === "true";
      return {
        keys: contents.map((c) => xmlValues(c, "Key")[0] ?? "").filter(Boolean),
        prefixes: prefixes.filter(Boolean),
        nextToken: truncated ? (xmlValues(text, "NextContinuationToken")[0] ?? null) : null,
      };
    },
    /** Every key (or, with a delimiter, every folder) under `prefix`. */
    async listAll(prefix: string, delimiter?: string): Promise<string[]> {
      const out: string[] = [];
      const seenTokens = new Set<string>();
      let token: string | undefined;
      for (let page = 0; page < 1000; page++) {
        const res = await this.listObjects(prefix, { delimiter, continuationToken: token });
        for (const key of delimiter ? res.prefixes : res.keys) {
          if (out.length >= MAX_LISTED_KEYS)
            throw new S3Error(`The storage listed more than ${MAX_LISTED_KEYS} keys`, 200);
          out.push(key);
        }
        if (!res.nextToken) break;
        // A storage that sends the same page again would never finish.
        if (seenTokens.has(res.nextToken))
          throw new S3Error("The storage repeated a page of its listing", 200);
        seenTokens.add(res.nextToken);
        token = res.nextToken;
      }
      return out;
    },
    async putBytes(key: string, body: Uint8Array): Promise<void> {
      await this.putObject(key, body);
    },
    putStream(key: string, partBytes = PART_BYTES): OffsiteUploadWriter {
      return new S3UploadWriter(client, key, partBytes);
    },
    async list(prefix: string, delimiter?: string): Promise<string[]> {
      return this.listAll(prefix, delimiter);
    },
    async delete(key: string): Promise<void> {
      await this.deleteObject(key);
    },
    async deleteFolder(folderPrefix: string): Promise<void> {
      for (const key of await this.listAll(folderPrefix)) await this.deleteObject(key);
    },
    async testConnection(prefix: string): Promise<void> {
      const key = `${prefix}.freshbos-connection-test`;
      await this.putObject(key, new TextEncoder().encode("Freshbos connection test\n"));
      await this.listObjects(prefix, { maxKeys: 1 });
      await this.deleteObject(key);
    },
  };
  return client satisfies OffsiteDestination;
}

export type S3Client = ReturnType<typeof createS3Client>;

/**
 * Uploads one object as it is written, holding one part at a time: small objects go up in one
 * PUT, bigger ones as a multipart upload of PART_BYTES parts. `abort` cancels an unfinished one.
 */
export class S3UploadWriter {
  private buffer = new Uint8Array(PART_BYTES);
  private filled = 0;
  private uploadId: string | null = null;
  private parts: Array<{ partNumber: number; etag: string }> = [];
  /** Bytes written so far. */
  bytes = 0;

  constructor(
    private readonly client: S3Client,
    readonly key: string,
    private readonly partBytes = PART_BYTES,
  ) {
    if (partBytes !== PART_BYTES) this.buffer = new Uint8Array(partBytes);
  }

  async write(data: Uint8Array): Promise<void> {
    let at = 0;
    this.bytes += data.byteLength;
    while (at < data.byteLength) {
      const take = Math.min(this.partBytes - this.filled, data.byteLength - at);
      this.buffer.set(data.subarray(at, at + take), this.filled);
      this.filled += take;
      at += take;
      if (this.filled === this.partBytes) await this.flushPart();
    }
  }

  private async flushPart(): Promise<void> {
    this.uploadId ??= await this.client.createMultipartUpload(this.key);
    const partNumber = this.parts.length + 1;
    const etag = await this.client.uploadPart(
      this.key,
      this.uploadId,
      partNumber,
      this.buffer.subarray(0, this.filled),
    );
    this.parts.push({ partNumber, etag });
    this.filled = 0;
  }

  async close(): Promise<void> {
    if (!this.uploadId) {
      await this.client.putObject(this.key, this.buffer.slice(0, this.filled));
    } else {
      if (this.filled > 0) await this.flushPart();
      await this.client.completeMultipartUpload(this.key, this.uploadId, this.parts);
    }
    this.buffer = new Uint8Array();
  }

  async abort(): Promise<void> {
    this.buffer = new Uint8Array();
    if (!this.uploadId) return;
    await this.client.abortMultipartUpload(this.key, this.uploadId).catch(() => undefined);
  }
}
