/**
 * Decrypt an off-site backup (Settings → Backups → Off-site backups, #911) after downloading it
 * from the bucket.
 *
 *   pnpm run decrypt-backup --in ./downloaded --out ./restored
 *
 * `--in` is one `.enc` file or a folder (every `.enc` file under it is decrypted, keeping the
 * folders). Each is written to `--out` without the `.enc`. The passphrase is read from
 * BACKUP_PASSPHRASE, or asked for. Then restore `backups/freshbos-<time>/database.sql` with
 * `pnpm run restore`, and upload `files/` to the new R2 bucket (docs/offsite-backups.md).
 */
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import {
  BackupDecryptError,
  backupFileLabelForPath,
  decryptChunks,
  deriveBackupKey,
} from "../server/offsite/encryption";

function arg(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(`--${name}`);
  if (i >= 0) return args[i + 1];
  return args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function askPassphrase(): Promise<string> {
  const fromEnv = process.env.BACKUP_PASSPHRASE;
  if (fromEnv) return fromEnv;
  if (!process.stdin.isTTY) throw new Error("Set BACKUP_PASSPHRASE to the backup passphrase.");
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  process.stdout.write("Backup passphrase: ");
  // Don't echo what's typed.
  (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
  const [line] = (await once(rl, "line")) as [string];
  rl.close();
  process.stdout.write("\n");
  return line;
}

async function encryptedFiles(input: string): Promise<Array<{ file: string; relative: string }>> {
  const info = await stat(input);
  if (info.isFile()) return [{ file: input, relative: path.basename(input) }];
  const out: Array<{ file: string; relative: string }> = [];
  for (const entry of await readdir(input, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".enc")) continue;
    const file = path.join(entry.parentPath, entry.name);
    out.push({ file, relative: path.relative(input, file) });
  }
  return out.sort((a, b) => a.relative.localeCompare(b.relative));
}

async function main() {
  const input = arg("in");
  if (!input)
    throw new Error("Usage: pnpm run decrypt-backup --in <file or folder> --out <folder>");
  const outDir = path.resolve(arg("out") ?? "./decrypted");
  const passphrase = await askPassphrase();
  // A backup's files share a salt: derive each key once.
  const keys = new Map<string, Promise<CryptoKey>>();
  const keyFor = (salt: Uint8Array, iterations: number) => {
    const id = `${Buffer.from(salt).toString("hex")}:${iterations}`;
    if (!keys.has(id)) keys.set(id, deriveBackupKey(passphrase, salt, iterations));
    return keys.get(id)!;
  };
  const files = await encryptedFiles(path.resolve(input));
  if (!files.length) throw new Error(`No .enc files in ${input}`);
  let failed = 0;
  let legacy = 0;
  for (const { file, relative } of files) {
    const target = path.resolve(outDir, relative.replace(/\.enc$/, ""));
    if (!target.startsWith(`${outDir}${path.sep}`))
      throw new Error(`Refusing to write ${relative}`);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const partial = `${target}.partial`;
    const writer = createWriteStream(partial, { mode: 0o600 });
    try {
      for await (const chunk of decryptChunks(
        createReadStream(file) as AsyncIterable<Uint8Array>,
        keyFor,
        {
          expect: backupFileLabelForPath(relative),
          onLegacy: () => {
            legacy++;
          },
        },
      ))
        if (!writer.write(chunk)) await once(writer, "drain");
      writer.end();
      await once(writer, "finish");
      await rename(partial, target);
    } catch (err) {
      writer.destroy();
      await rm(partial, { force: true });
      if (!(err instanceof BackupDecryptError)) throw err;
      console.error(`${relative}: ${err.message}`);
      failed++;
    }
  }
  console.log(`Decrypted ${files.length - failed} of ${files.length} files into ${outDir}.`);
  if (legacy)
    console.warn(
      `${legacy} of them were written by an older version, which doesn't record where each file belongs: decrypt only copies from storage you trust.`,
    );
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(`Decrypting failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
