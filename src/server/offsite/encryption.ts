/**
 * Encryption of off-site backup copies (#911), with Web Crypto only, so the same code runs in the
 * Durable Object (encrypting) and in `pnpm run decrypt-backup` on the owner's computer.
 *
 * The key is derived from the backup passphrase the owner sets (PBKDF2-SHA256), so the storage
 * provider, or anyone who gets the bucket, can't read the copies; and a copy can be restored
 * without the Cloudflare account or its SETTINGS_ENCRYPTION_KEY.
 *
 * File format (version 1), streamed in chunks so a large file never has to be held in memory:
 *
 *   header  "FBOSENC1" | iterations (u32 BE) | salt (16) | nonce prefix (8) | chunk size (u32 BE)
 *   chunks  ciphertext length (u32 BE) | AES-256-GCM ciphertext and tag
 *
 * Chunk n is encrypted with the IV nonce prefix | n (u32 BE) and the additional data
 * header | n (u32 BE) | 1 for the last chunk, 0 otherwise. So chunks can't be reordered, dropped,
 * moved between files or cut off at the end without decryption failing. Every file has at least
 * one (possibly empty) last chunk.
 */

const MAGIC = new TextEncoder().encode("FBOSENC1");
export const HEADER_BYTES = MAGIC.length + 4 + 16 + 8 + 4;
/** Plaintext bytes per chunk. */
export const CHUNK_BYTES = 1024 * 1024;
const TAG_BYTES = 16;
/**
 * PBKDF2 rounds. Cloudflare Workers refuse more than 100,000, so the passphrase must carry the
 * rest (at least 12 characters, Settings → Backups).
 */
export const PBKDF2_ITERATIONS = 100_000;
/**
 * The most PBKDF2 rounds a backup file's header may ask for when it's decrypted (other tools may
 * write more than PBKDF2_ITERATIONS). A damaged or hand-made header can't make the key take hours.
 */
export const MAX_PBKDF2_ITERATIONS = 10_000_000;
export const MIN_PASSPHRASE_LENGTH = 12;

export class BackupDecryptError extends Error {
  override name = "BackupDecryptError";
}

const u32 = (n: number) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
};
const readU32 = (bytes: Uint8Array, at: number) =>
  new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

export function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

/** The AES-256-GCM key for a passphrase and salt. */
export async function deriveBackupKey(
  passphrase: string,
  salt: Uint8Array,
  iterations = PBKDF2_ITERATIONS,
): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase.normalize("NFC")),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as Uint8Array<ArrayBuffer>, iterations },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** A derived key with what its files' headers need. */
export type BackupKey = { key: CryptoKey; salt: Uint8Array; iterations: number };

export async function newBackupKey(passphrase: string, salt = randomBytes(16)): Promise<BackupKey> {
  return { key: await deriveBackupKey(passphrase, salt), salt, iterations: PBKDF2_ITERATIONS };
}

const aad = (header: Uint8Array, index: number, last: boolean) =>
  concat([header, u32(index), new Uint8Array([last ? 1 : 0])]);
const iv = (prefix: Uint8Array, index: number) => concat([prefix, u32(index)]);

/**
 * Encrypts one file as it is written: `write` plaintext, get back ciphertext to send on; `finish`
 * gives the rest. Holds at most one chunk of plaintext.
 */
export class BackupEncryptor {
  private readonly header: Uint8Array;
  private readonly noncePrefix = randomBytes(8);
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private index = 0;
  private started = false;
  private done = false;

  constructor(
    private readonly backupKey: BackupKey,
    private readonly chunkBytes = CHUNK_BYTES,
  ) {
    this.header = concat([
      MAGIC,
      u32(backupKey.iterations),
      backupKey.salt,
      this.noncePrefix,
      u32(chunkBytes),
    ]);
  }

  private async seal(plain: Uint8Array, last: boolean): Promise<Uint8Array> {
    const index = this.index++;
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: iv(this.noncePrefix, index) as Uint8Array<ArrayBuffer>,
          additionalData: aad(this.header, index, last) as Uint8Array<ArrayBuffer>,
        },
        this.backupKey.key,
        plain as Uint8Array<ArrayBuffer>,
      ),
    );
    return concat([u32(sealed.byteLength), sealed]);
  }

  /** Ciphertext for `bytes` (empty until a whole chunk is waiting and more follows). */
  async write(bytes: Uint8Array): Promise<Uint8Array> {
    if (this.done) throw new Error("The encryptor is finished");
    const out: Uint8Array[] = [];
    if (!this.started) {
      out.push(this.header);
      this.started = true;
    }
    this.pending.push(bytes);
    this.pendingBytes += bytes.byteLength;
    // A chunk goes out only once more follows it: the last chunk is marked as last.
    if (this.pendingBytes > this.chunkBytes) {
      const all = concat(this.pending);
      let at = 0;
      while (all.byteLength - at > this.chunkBytes) {
        out.push(await this.seal(all.subarray(at, at + this.chunkBytes), false));
        at += this.chunkBytes;
      }
      const rest = all.slice(at);
      this.pending = [rest];
      this.pendingBytes = rest.byteLength;
    }
    return concat(out);
  }

  /** The last chunk. */
  async finish(): Promise<Uint8Array> {
    if (this.done) throw new Error("The encryptor is finished");
    const head = this.started ? new Uint8Array() : this.header;
    this.started = true;
    this.done = true;
    const last = await this.seal(concat(this.pending), true);
    this.pending = [];
    return concat([head, last]);
  }
}

/** Encrypts a whole buffer (small files, tests). */
export async function encryptBytes(backupKey: BackupKey, plain: Uint8Array): Promise<Uint8Array> {
  const enc = new BackupEncryptor(backupKey);
  return concat([await enc.write(plain), await enc.finish()]);
}

/**
 * Decrypts a backup file as it is read, yielding the plaintext chunk by chunk. `keyFor` derives the
 * key for a header's salt (callers cache it: a backup's files share one salt). Throws
 * BackupDecryptError for a wrong passphrase, a damaged or cut-off file, or not a backup file.
 */
export async function* decryptChunks(
  source: AsyncIterable<Uint8Array>,
  keyFor: (salt: Uint8Array, iterations: number) => Promise<CryptoKey>,
): AsyncGenerator<Uint8Array> {
  // What has arrived and isn't used yet, as the pieces it came in: copied once, when a header or
  // a chunk is taken out, never once per piece received.
  const pieces: Uint8Array[] = [];
  let buffered = 0;
  let header: Uint8Array | null = null;
  let key: CryptoKey | null = null;
  let prefix: Uint8Array | null = null;
  let chunkBytes = 0;
  let index = 0;
  let sawLast = false;
  const iterator = source[Symbol.asyncIterator]();
  let ended = false;
  const fill = async (need: number) => {
    while (buffered < need && !ended) {
      const next = await iterator.next();
      if (next.done) ended = true;
      else if (next.value.byteLength) {
        pieces.push(next.value);
        buffered += next.value.byteLength;
      }
    }
    return buffered >= need;
  };
  /** The next `n` buffered bytes (`n` at most `buffered`), removed from the buffer. */
  const take = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      const first = pieces[0]!;
      const used = Math.min(first.byteLength, n - at);
      out.set(first.subarray(0, used), at);
      at += used;
      if (used === first.byteLength) pieces.shift();
      else pieces[0] = first.subarray(used);
    }
    buffered -= n;
    return out;
  };
  /** The next 4 buffered bytes as a big-endian length, left in the buffer. */
  const peekU32 = (): number => {
    const four = new Uint8Array(4);
    let at = 0;
    for (const piece of pieces) {
      const used = Math.min(piece.byteLength, 4 - at);
      four.set(piece.subarray(0, used), at);
      at += used;
      if (at === 4) break;
    }
    return readU32(four, 0);
  };
  if (!(await fill(HEADER_BYTES)))
    throw new BackupDecryptError("This isn't an encrypted Freshbos backup file (it's too short).");
  header = take(HEADER_BYTES);
  if (!MAGIC.every((b, i) => header![i] === b))
    throw new BackupDecryptError("This isn't an encrypted Freshbos backup file.");
  const iterations = readU32(header, MAGIC.length);
  const salt = header.slice(MAGIC.length + 4, MAGIC.length + 20);
  prefix = header.slice(MAGIC.length + 20, MAGIC.length + 28);
  chunkBytes = readU32(header, MAGIC.length + 28);
  // Read before anything is authenticated: no bigger than the chunks Freshbos writes.
  if (
    chunkBytes < 1 ||
    chunkBytes > CHUNK_BYTES ||
    iterations < 1 ||
    iterations > MAX_PBKDF2_ITERATIONS
  )
    throw new BackupDecryptError("This backup file's header is damaged.");
  key = await keyFor(salt, iterations);
  for (;;) {
    if (!(await fill(4))) {
      if (buffered === 0 && sawLast) return;
      throw new BackupDecryptError("This backup file is cut off: it ends before its last part.");
    }
    if (sawLast) throw new BackupDecryptError("This backup file has data after its last part.");
    const length = peekU32();
    if (length < TAG_BYTES || length > chunkBytes + TAG_BYTES)
      throw new BackupDecryptError("This backup file is damaged.");
    if (!(await fill(4 + length)))
      throw new BackupDecryptError("This backup file is cut off: it ends before its last part.");
    take(4);
    const sealed = take(length);
    // The last chunk is the one nothing follows.
    await fill(1);
    const last = buffered === 0 && ended;
    let plain: ArrayBuffer;
    try {
      plain = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: iv(prefix, index) as Uint8Array<ArrayBuffer>,
          additionalData: aad(header, index, last) as Uint8Array<ArrayBuffer>,
        },
        key,
        sealed as Uint8Array<ArrayBuffer>,
      );
    } catch {
      throw new BackupDecryptError(
        index === 0
          ? "The passphrase is wrong, or this backup file is damaged."
          : last
            ? "This backup file is damaged or cut off."
            : "This backup file is damaged.",
      );
    }
    index++;
    if (last) sawLast = true;
    yield new Uint8Array(plain);
  }
}

/** Decrypts a whole buffer (small files, tests). */
export async function decryptBytes(passphrase: string, file: Uint8Array): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  async function* one() {
    yield file;
  }
  for await (const part of decryptChunks(one(), (salt, iterations) =>
    deriveBackupKey(passphrase, salt, iterations),
  ))
    parts.push(part);
  return concat(parts);
}
