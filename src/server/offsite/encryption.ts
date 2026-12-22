/**
 * Encryption of off-site backup copies (#911), with Web Crypto only, so the same code runs in the
 * Durable Object (encrypting) and in `pnpm run decrypt-backup` on the owner's computer.
 *
 * The key is derived from the backup passphrase the owner sets (PBKDF2-SHA256), so the storage
 * provider, or anyone who gets the bucket, can't read the copies; and a copy can be restored
 * without the Cloudflare account or its SETTINGS_ENCRYPTION_KEY.
 *
 * File format (version 2), streamed in chunks so a large file never has to be held in memory:
 *
 *   header  "FBOSENC2" | iterations (u32 BE) | salt (16) | nonce prefix (8) | chunk size (u32 BE)
 *           | label length (u16 BE) | label (UTF-8)
 *   chunks  ciphertext length (u32 BE) | AES-256-GCM ciphertext and tag
 *
 * Chunk n is encrypted with the IV nonce prefix | n (u32 BE) and the additional data
 * header | n (u32 BE) | 1 for the last chunk, 0 otherwise. So chunks can't be reordered, dropped,
 * moved between files or cut off at the end without decryption failing. Every file has at least
 * one (possibly empty) last chunk.
 *
 * The label names what the file is and where it belongs (backupFileLabel): its kind, and its
 * backup folder or its stored file's key. It's part of the header, so it's authenticated with every
 * chunk, and a reader that knows what it asked for (`expect`) refuses a file made for another
 * place: one copy put in place of another under the same passphrase doesn't decrypt as it.
 *
 * Version 1 ("FBOSENC1") is the same without the label. Files written by earlier versions are
 * version 1 and still decrypt (`legacy` is reported), unless the reader asks for version 2.
 */

const MAGIC_V1 = new TextEncoder().encode("FBOSENC1");
const MAGIC = new TextEncoder().encode("FBOSENC2");
/** The header's fixed part (all of a version 1 header; a version 2 header adds its label). */
export const HEADER_BYTES = MAGIC.length + 4 + 16 + 8 + 4;
/** The longest label a header may carry. */
const MAX_LABEL_BYTES = 2048;

/**
 * What a backup file is and where it belongs, bound into its encryption: the database and manifest
 * of one backup folder (the folder's own name, as `freshbos-<time>`, without the path prefix or
 * slashes), or one stored file (its
 * storage key, the same in every backup that shares it).
 */
export function backupFileLabel(
  file:
    | { kind: "database"; folder: string }
    | { kind: "manifest"; folder: string }
    | { kind: "file"; key: string },
): string {
  if (file.kind === "file") return `file:${file.key}`;
  return `${file.kind}:${file.folder}`;
}

/**
 * What a file must be, from where it sits in the downloaded layout (`backups/<folder>/…`,
 * `files/<key>.enc`), or undefined when the path doesn't say (a single file on its own).
 */
export function backupFileLabelForPath(relative: string): string | undefined {
  const parts = relative.split(/[\\/]/).filter(Boolean);
  const backups = parts.lastIndexOf("backups");
  if (backups >= 0 && parts.length === backups + 3) {
    const [folder, name] = parts.slice(backups + 1);
    if (name === "database.sql.enc") return backupFileLabel({ kind: "database", folder });
    if (name === "manifest.json.enc") return backupFileLabel({ kind: "manifest", folder });
  }
  const files = parts.indexOf("files");
  if (files >= 0 && parts.length > files + 1 && relative.endsWith(".enc"))
    return backupFileLabel({
      kind: "file",
      key: parts
        .slice(files + 1)
        .join("/")
        .slice(0, -4),
    });
  return undefined;
}

/** A backup folder's own name (`freshbos-<time>`) from its path (`<prefix>backups/<name>/`). */
export function backupFolderName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? "";
}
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
    label = "",
  ) {
    const labelBytes = new TextEncoder().encode(label);
    if (labelBytes.byteLength > MAX_LABEL_BYTES)
      throw new Error("The backup file label is too long");
    const labelLength = new Uint8Array(2);
    new DataView(labelLength.buffer).setUint16(0, labelBytes.byteLength);
    this.header = concat([
      MAGIC,
      u32(backupKey.iterations),
      backupKey.salt,
      this.noncePrefix,
      u32(chunkBytes),
      labelLength,
      labelBytes,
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
export async function encryptBytes(
  backupKey: BackupKey,
  plain: Uint8Array,
  label = "",
): Promise<Uint8Array> {
  const enc = new BackupEncryptor(backupKey, CHUNK_BYTES, label);
  return concat([await enc.write(plain), await enc.finish()]);
}

export type DecryptOptions = {
  /**
   * The label the file must carry (backupFileLabel). A version 2 file with another label is
   * refused. A version 1 file has none: it decrypts, and `onLegacy` is called, unless `current`.
   */
  expect?: string;
  /** Refuse a version 1 file (one written before files carried their label). */
  current?: boolean;
  /** Called once when the file is version 1. */
  onLegacy?: () => void;
  /** Called with the label of a version 2 file. */
  onLabel?: (label: string) => void;
};

/**
 * Decrypts a backup file as it is read, yielding the plaintext chunk by chunk. `keyFor` derives the
 * key for a header's salt (callers cache it: a backup's files share one salt). Throws
 * BackupDecryptError for a wrong passphrase, a damaged or cut-off file, not a backup file, or one
 * made for another place in the backup (`options.expect`).
 */
export async function* decryptChunks(
  source: AsyncIterable<Uint8Array>,
  keyFor: (salt: Uint8Array, iterations: number) => Promise<CryptoKey>,
  options: DecryptOptions = {},
): AsyncGenerator<Uint8Array> {
  let buffer: Uint8Array = new Uint8Array();
  let header: Uint8Array | null = null;
  let key: CryptoKey | null = null;
  let prefix: Uint8Array | null = null;
  let chunkBytes = 0;
  let index = 0;
  let sawLast = false;
  const iterator = source[Symbol.asyncIterator]();
  let ended = false;
  const fill = async (need: number) => {
    while (buffer.byteLength < need && !ended) {
      const next = await iterator.next();
      if (next.done) ended = true;
      else buffer = concat([buffer, next.value]);
    }
    return buffer.byteLength >= need;
  };
  if (!(await fill(HEADER_BYTES)))
    throw new BackupDecryptError("This isn't an encrypted Freshbos backup file (it's too short).");
  header = buffer.slice(0, HEADER_BYTES);
  const v2 = MAGIC.every((b, i) => header![i] === b);
  if (!v2 && !MAGIC_V1.every((b, i) => header![i] === b))
    throw new BackupDecryptError("This isn't an encrypted Freshbos backup file.");
  let headerBytes = HEADER_BYTES;
  if (v2) {
    if (!(await fill(HEADER_BYTES + 2)))
      throw new BackupDecryptError("This backup file's header is damaged.");
    const labelBytes = new DataView(buffer.buffer, buffer.byteOffset + HEADER_BYTES, 2).getUint16(
      0,
    );
    if (labelBytes > MAX_LABEL_BYTES || !(await fill(HEADER_BYTES + 2 + labelBytes)))
      throw new BackupDecryptError("This backup file's header is damaged.");
    headerBytes = HEADER_BYTES + 2 + labelBytes;
    header = buffer.slice(0, headerBytes);
    const label = new TextDecoder().decode(header.subarray(HEADER_BYTES + 2));
    if (options.expect !== undefined && label !== options.expect)
      throw new BackupDecryptError(
        "This backup file belongs elsewhere in the backup: it was put in another file's place.",
      );
    options.onLabel?.(label);
  } else {
    if (options.current)
      throw new BackupDecryptError(
        "This backup file is in an older format than the rest of its backup: it was put in another file's place.",
      );
    options.onLegacy?.();
  }
  const iterations = readU32(header, MAGIC.length);
  const salt = header.slice(MAGIC.length + 4, MAGIC.length + 20);
  prefix = header.slice(MAGIC.length + 20, MAGIC.length + 28);
  chunkBytes = readU32(header, MAGIC.length + 28);
  if (
    chunkBytes < 1 ||
    chunkBytes > 64 * 1024 * 1024 ||
    iterations < 1 ||
    iterations > MAX_PBKDF2_ITERATIONS
  )
    throw new BackupDecryptError("This backup file's header is damaged.");
  key = await keyFor(salt, iterations);
  buffer = buffer.slice(headerBytes);
  for (;;) {
    if (!(await fill(4))) {
      if (buffer.byteLength === 0 && sawLast) return;
      throw new BackupDecryptError("This backup file is cut off: it ends before its last part.");
    }
    if (sawLast) throw new BackupDecryptError("This backup file has data after its last part.");
    const length = readU32(buffer, 0);
    if (length < TAG_BYTES || length > chunkBytes + TAG_BYTES)
      throw new BackupDecryptError("This backup file is damaged.");
    if (!(await fill(4 + length)))
      throw new BackupDecryptError("This backup file is cut off: it ends before its last part.");
    const sealed = buffer.slice(4, 4 + length);
    buffer = buffer.slice(4 + length);
    // The last chunk is the one nothing follows.
    await fill(1);
    const last = buffer.byteLength === 0 && ended;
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
export async function decryptBytes(
  passphrase: string,
  file: Uint8Array,
  options: DecryptOptions = {},
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  async function* one() {
    yield file;
  }
  for await (const part of decryptChunks(
    one(),
    (salt, iterations) => deriveBackupKey(passphrase, salt, iterations),
    options,
  ))
    parts.push(part);
  return concat(parts);
}
