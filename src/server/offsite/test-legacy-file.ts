/**
 * Tests only: writes a backup file in format version 1 ("FBOSENC1", no label), as versions before
 * labels did, in one chunk. See encryption.ts for the format.
 */
import { deriveBackupKey, PBKDF2_ITERATIONS } from "./encryption";

const u32 = (n: number) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
};

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

export async function encryptBytesV1(passphrase: string, plain: Uint8Array): Promise<Uint8Array> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prefix = crypto.getRandomValues(new Uint8Array(8));
  const key = await deriveBackupKey(passphrase, salt, PBKDF2_ITERATIONS);
  const chunkBytes = Math.max(plain.byteLength, 1);
  const header = concat([
    new TextEncoder().encode("FBOSENC1"),
    u32(PBKDF2_ITERATIONS),
    salt,
    prefix,
    u32(chunkBytes),
  ]);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: concat([prefix, u32(0)]) as Uint8Array<ArrayBuffer>,
        additionalData: concat([header, u32(0), new Uint8Array([1])]) as Uint8Array<ArrayBuffer>,
      },
      key,
      plain as Uint8Array<ArrayBuffer>,
    ),
  );
  return concat([header, u32(sealed.byteLength), sealed]);
}
