import { describe, expect, it } from "vite-plus/test";
import {
  BackupDecryptError,
  BackupEncryptor,
  backupFileLabel,
  backupFileLabelForPath,
  decryptBytes,
  decryptChunks,
  deriveBackupKey,
  encryptBytes,
  HEADER_BYTES,
  newBackupKey,
} from "./encryption";
import { encryptBytesV1 } from "./test-legacy-file";

const PASS = "correct horse battery staple";

function bytes(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = x & 0xff;
  }
  return out;
}

async function encryptInPieces(plain: Uint8Array, pieceBytes: number, chunkBytes: number) {
  const key = await newBackupKey(PASS);
  const enc = new BackupEncryptor(key, chunkBytes);
  const out: Uint8Array[] = [];
  for (let at = 0; at < plain.byteLength; at += pieceBytes)
    out.push(await enc.write(plain.subarray(at, at + pieceBytes)));
  out.push(await enc.finish());
  const total = out.reduce((n, p) => n + p.byteLength, 0);
  const file = new Uint8Array(total);
  let at = 0;
  for (const p of out) {
    file.set(p, at);
    at += p.byteLength;
  }
  return file;
}

describe("backup encryption", () => {
  it("round-trips an empty file, a small one and one of many chunks", async () => {
    const key = await newBackupKey(PASS);
    for (const plain of [
      new Uint8Array(),
      new TextEncoder().encode("hello"),
      bytes(3 * 1024 + 7),
    ]) {
      const file = await encryptBytes(key, plain);
      expect(await decryptBytes(PASS, file)).toEqual(plain);
    }
    // Written in uneven pieces, with small chunks: many chunks, an exact multiple too.
    for (const size of [4096, 4096 * 3, 4096 * 3 + 1]) {
      const plain = bytes(size, size);
      const file = await encryptInPieces(plain, 1000, 4096);
      expect(await decryptBytes(PASS, file)).toEqual(plain);
    }
  });

  it("doesn't hold the file: ciphertext comes out as chunks fill", async () => {
    const enc = new BackupEncryptor(await newBackupKey(PASS), 4096);
    // The header, with its (empty) label's length.
    expect((await enc.write(bytes(100))).byteLength).toBe(HEADER_BYTES + 2);
    expect((await enc.write(bytes(5000))).byteLength).toBe(4 + 4096 + 16);
  });

  it("decrypts as it reads, in any piece sizes", async () => {
    const plain = bytes(20_000, 3);
    const file = await encryptInPieces(plain, 777, 4096);
    async function* pieces() {
      for (let at = 0; at < file.byteLength; at += 333) yield file.subarray(at, at + 333);
    }
    const parts: Uint8Array[] = [];
    for await (const p of decryptChunks(pieces(), (salt, it) => deriveBackupKey(PASS, salt, it)))
      parts.push(p);
    expect(parts.length).toBeGreaterThan(1);
    expect(Buffer.concat(parts)).toEqual(Buffer.from(plain));
  });

  it("refuses a wrong passphrase, a cut-off, damaged or reordered file", async () => {
    const plain = bytes(10_000, 5);
    const file = await encryptInPieces(plain, 10_000, 4096);
    await expect(decryptBytes("not the passphrase", file)).rejects.toThrow(/passphrase is wrong/);
    // Cut off after a whole chunk: the last chunk is missing.
    const firstChunkEnd = HEADER_BYTES + 4 + 4096 + 16;
    await expect(decryptBytes(PASS, file.slice(0, firstChunkEnd))).rejects.toThrow(
      BackupDecryptError,
    );
    await expect(decryptBytes(PASS, file.slice(0, file.byteLength - 5))).rejects.toThrow(/cut off/);
    const flipped = file.slice();
    flipped[flipped.byteLength - 20] ^= 1;
    await expect(decryptBytes(PASS, flipped)).rejects.toThrow(BackupDecryptError);
    await expect(decryptBytes(PASS, new TextEncoder().encode("-- plain SQL"))).rejects.toThrow(
      /isn't an encrypted Freshbos backup/,
    );
    // Extra data after the last chunk.
    const extra = new Uint8Array(file.byteLength + 30);
    extra.set(file);
    await expect(decryptBytes(PASS, extra)).rejects.toThrow(BackupDecryptError);
  });

  it("never repeats a nonce: two encryptions of the same bytes differ", async () => {
    const key = await newBackupKey(PASS);
    const plain = bytes(100);
    const a = await encryptBytes(key, plain);
    const b = await encryptBytes(key, plain);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });
});

describe("where a backup file belongs", () => {
  it("refuses a file made for another place, and names its own", async () => {
    const key = await newBackupKey(PASS);
    const plain = new TextEncoder().encode("-- database");
    const database = backupFileLabel({ kind: "database", folder: "freshbos-2026-12-20" });
    const file = await encryptBytes(key, plain, database);
    expect(await decryptBytes(PASS, file, { expect: database })).toEqual(plain);
    let seen = "";
    await decryptBytes(PASS, file, { onLabel: (label) => (seen = label) });
    expect(seen).toBe(database);
    // In a stored file's place, or another backup folder's.
    await expect(
      decryptBytes(PASS, file, { expect: backupFileLabel({ kind: "file", key: "logo.png" }) }),
    ).rejects.toThrow(/belongs elsewhere/);
    await expect(
      decryptBytes(PASS, file, {
        expect: backupFileLabel({ kind: "database", folder: "freshbos-2026-12-21" }),
      }),
    ).rejects.toThrow(/belongs elsewhere/);
    // A header edited to name another place no longer decrypts.
    const edited = await encryptBytes(key, plain, database.replace("20", "21"));
    const forged = file.slice();
    forged.set(edited.subarray(HEADER_BYTES, HEADER_BYTES + 2 + database.length), HEADER_BYTES);
    await expect(
      decryptBytes(PASS, forged, { expect: database.replace("20", "21") }),
    ).rejects.toThrow(BackupDecryptError);
  });

  it("still opens a file from before labels, and says so, unless the backup has them", async () => {
    const plain = new TextEncoder().encode("older");
    const file = await encryptBytesV1(PASS, plain);
    let legacy = false;
    expect(
      await decryptBytes(PASS, file, {
        expect: backupFileLabel({ kind: "file", key: "logo.png" }),
        onLegacy: () => (legacy = true),
      }),
    ).toEqual(plain);
    expect(legacy).toBe(true);
    await expect(decryptBytes(PASS, file, { current: true })).rejects.toThrow(/older format/);
  });

  it("reads a file's place from the downloaded layout", () => {
    expect(backupFileLabelForPath("freshbos/backups/freshbos-1/database.sql.enc")).toBe(
      "database:freshbos-1",
    );
    expect(backupFileLabelForPath("backups/freshbos-1/manifest.json.enc")).toBe(
      "manifest:freshbos-1",
    );
    expect(backupFileLabelForPath("freshbos/files/receipts/a.pdf.enc")).toBe("file:receipts/a.pdf");
    expect(backupFileLabelForPath("database.sql.enc")).toBeUndefined();
  });
});
