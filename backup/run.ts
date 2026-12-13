import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isReference, unresolvedReference } from "../one-password.ts";
import { BackupFailure, takeBackup } from "./backup.ts";

// `vp run backup`: a backup of the stage `vp run deploy` deploys, into ATTIC_BACKUP_DIR
// (ADR 0018).

const STAGE = "prod";
const ROOT = resolve(import.meta.dirname, "..");

const stop = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const env = join(ROOT, ".env");
if (existsSync(env)) process.loadEnvFile(env);

// A setting that is a 1Password reference means the command was not run under `op run`.
for (const name of ["CLOUDFLARE_API_TOKEN", "ATTIC_BACKUP_DIR", "ATTIC_BACKUP_RECIPIENT"]) {
  if (isReference(process.env[name] ?? "")) stop(unresolvedReference(name));
}

const folderSetting = process.env.ATTIC_BACKUP_DIR?.trim() ?? "";
if (folderSetting === "") {
  stop(
    "Set ATTIC_BACKUP_DIR in .env to the folder a backup goes in, such as ~/attic-backups. " +
      "A folder that Google Drive for desktop or another sync client watches puts each backup " +
      "off this machine.",
  );
}
const folder = folderSetting.startsWith("~/")
  ? join(homedir(), folderSetting.slice(2))
  : resolve(ROOT, folderSetting);

// The age public key a backup is encrypted to. Its private key opens the backup, and is kept
// somewhere else, such as a password manager. Without one, the zip is not encrypted.
const recipient = process.env.ATTIC_BACKUP_RECIPIENT?.trim() || undefined;

const token = process.env.CLOUDFLARE_API_TOKEN?.trim() ?? "";
if (token === "") stop("Set CLOUDFLARE_API_TOKEN in .env, the token `vp run deploy` uses.");

// The database and the bucket as Alchemy recorded them when it deployed the stage, so they are
// never guessed from their names.
const deployed = (resource: string) => {
  const read = spawnSync(
    join(ROOT, "node_modules", ".bin", "alchemy"),
    ["state", "read", `attic/${STAGE}/${resource}`, "--no-input", "--log-level", "none"],
    { cwd: ROOT, encoding: "utf8" },
  );
  try {
    if (read.status !== 0) throw new Error(read.stderr);
    return (JSON.parse(read.stdout) as { attr: Record<string, string> }).attr;
  } catch {
    return stop(
      `Alchemy has no record of ${resource} in the stage ${STAGE}. Has it been deployed?\n` +
        `${read.stderr || read.stdout}`.trim(),
    );
  }
};
const database = deployed("DB");
const bucket = deployed("FILES");

try {
  const { path, bytes, encrypted, manifest } = await takeBackup({
    apiUrl: "https://api.cloudflare.com/client/v4",
    token,
    accountId: database.accountId!,
    databaseId: database.databaseId!,
    bucket: bucket.bucketName!,
    folder,
    recipient,
    takenAt: new Date(),
    say: (line) => console.log(line),
  });
  const megabytes = (bytes / 1024 / 1024).toFixed(1);
  console.log(`\nBacked up to ${path} (${megabytes} MB).`);
  console.log(
    encrypted
      ? "It is encrypted. Only the private key of ATTIC_BACKUP_RECIPIENT opens it."
      : "It is not encrypted. `vp run backup:keygen` makes a key to encrypt backups with.",
  );
  console.log(
    `${manifest.database.rows.documents ?? 0} Documents, ${manifest.files.length} files.`,
  );
  const missing = manifest.documents_without_a_file;
  if (missing.length > 0) {
    console.log(
      `\n${missing.length} Documents have no file in R2, so the backup has none for them:\n` +
        missing.map((document) => `  ${document.id} ${document.title ?? ""}`).join("\n"),
    );
  }
} catch (error) {
  stop(error instanceof BackupFailure ? `The backup stopped. ${error.message}` : String(error));
}
