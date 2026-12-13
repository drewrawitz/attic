import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeEach, expect, it } from "@effect/vitest";
import { Decrypter, generateHybridIdentity, identityToRecipient } from "age-encryption";
import { unzipSync } from "fflate";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackupFailure, takeBackup } from "../backup/backup.ts";
import { startFakeCloudflare, type StoredFile } from "./support/fake-cloudflare.ts";

// A backup taken by hand (ADR 0018), against a stand-in for Cloudflare's API. It runs no stack.

const TOKEN = "test-backup-token";
const cloudflare = await startFakeCloudflare(TOKEN);
afterAll(() => cloudflare.close());

// The export is the schema every deploy applies, so the backup reads the tables it really will,
// with two Documents: one whose file is in the bucket and one whose file is not.
const SCHEMA = readdirSync("migrations")
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(join("migrations", name), "utf8"))
  .join("\n");
const SQL = `PRAGMA defer_foreign_keys=TRUE;
${SCHEMA}
INSERT INTO documents (id, kind, title, r2_key, mime_type, sha256, status)
  VALUES ('doc-fridge', 'receipt', 'Fridge receipt', 'doc-fridge', 'image/png', 'sha-1', 'filed');
INSERT INTO documents (id, kind, title, r2_key, mime_type, sha256, status)
  VALUES ('doc-lost', 'photo', 'Lost photo', 'doc-lost', 'image/jpeg', 'sha-2', 'filed');
`;

const bytes = (text: string) => new TextEncoder().encode(text);
const FRIDGE: StoredFile = {
  key: "doc-fridge",
  body: bytes("a PNG of a receipt"),
  type: "image/png",
};
// A file no Document has, as one whose Document was deleted and is kept for an undo.
const KEPT: StoredFile = { key: "doc-kept", body: bytes("a deleted receipt") };

const TAKEN_AT = new Date(2026, 11, 12, 19, 44, 25);
let folder = "";
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "attic-backup-test-"));
  cloudflare.exportsWill({ sql: SQL });
  cloudflare.bucketWill({ files: [FRIDGE, KEPT] });
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const backup = (recipient?: string) =>
  takeBackup({
    recipient,
    apiUrl: cloudflare.apiUrl,
    token: TOKEN,
    accountId: "test-account",
    databaseId: "test-database",
    bucket: "test-files",
    folder,
    takenAt: TAKEN_AT,
    exportWaitMs: 1,
  });

// What a backup that stopped left in the folder: nothing, not even half a zip.
const expectNothingLeft = () => expect(readdirSync(folder)).toEqual([]);

const opened = (path: string) => {
  const entries = unzipSync(readFileSync(path));
  const text = (name: string) => new TextDecoder().decode(entries[name]);
  return { names: Object.keys(entries).sort(), entries, text };
};

it("takes the database and every file, checked, in one zip named by when it was taken", async () => {
  const { path, manifest } = await backup();

  expect(readdirSync(folder)).toEqual(["attic-backup-2026-12-12-194425.zip"]);
  expect(path).toBe(join(folder, "attic-backup-2026-12-12-194425.zip"));
  const zip = opened(path);
  expect(zip.names).toEqual([
    "database.sql",
    "files/doc-fridge.png",
    "files/doc-kept",
    "manifest.json",
  ]);
  expect(zip.text("database.sql")).toBe(SQL);
  expect(zip.entries["files/doc-fridge.png"]).toEqual(FRIDGE.body);
  expect(zip.entries["files/doc-kept"]).toEqual(KEPT.body);
  expect(JSON.parse(zip.text("manifest.json"))).toEqual(manifest);
  expect(cloudflare.buckets.every((bucket) => bucket === "test-files")).toBe(true);
});

it("lists each file with the Document it belongs to, and each Document with no file", async () => {
  const { manifest } = await backup();

  expect(manifest).toMatchObject({
    taken_at: TAKEN_AT.toISOString(),
    database: { id: "test-database", file: "database.sql", bytes: bytes(SQL).length },
    bucket: "test-files",
  });
  expect(manifest.database.rows).toMatchObject({ documents: 2, categories: 23 });
  expect(manifest.files).toEqual([
    {
      file: "files/doc-fridge.png",
      key: "doc-fridge",
      bytes: FRIDGE.body.length,
      type: "image/png",
      uploaded: "2026-11-05T04:05:41.596Z",
      md5: expect.stringMatching(/^[0-9a-f]{32}$/),
      document: { id: "doc-fridge", title: "Fridge receipt", kind: "receipt", status: "filed" },
    },
    expect.objectContaining({
      file: "files/doc-kept",
      key: "doc-kept",
      type: null,
      document: null,
    }),
  ]);
  expect(manifest.documents_without_a_file).toEqual([
    { id: "doc-lost", title: "Lost photo", kind: "photo", status: "filed" },
  ]);
});

it("waits for an export that takes a while", async () => {
  cloudflare.exportsWill({ sql: SQL, notYet: 3 });
  const { path } = await backup();
  expect(opened(path).text("database.sql")).toBe(SQL);
  expect(cloudflare.calls).toHaveLength(4);
});

it("reads a list of files that runs to more than one page", async () => {
  const files = Array.from({ length: 5 }, (_, n) => ({ key: `file-${n}`, body: bytes(`#${n}`) }));
  cloudflare.bucketWill({ files, pageSize: 2 });
  const { path, manifest } = await backup();
  expect(manifest.files.map((file) => file.key)).toEqual(files.map((file) => file.key));
  expect(opened(path).names.filter((name) => name.startsWith("files/"))).toHaveLength(5);
});

it("checks a file uploaded in parts by its size, since its ETag is not its MD5", async () => {
  cloudflare.bucketWill({ files: [{ ...FRIDGE, etag: "0123456789abcdef-3" }] });
  const { manifest } = await backup();
  expect(manifest.files.map((file) => file.key)).toEqual(["doc-fridge"]);
});

it("stops, and leaves no zip, when a file does not match the MD5 R2 has for it", async () => {
  cloudflare.bucketWill({ files: [KEPT, FRIDGE], damaged: "doc-fridge" });
  await expect(backup()).rejects.toThrow(
    new BackupFailure("The file doc-fridge does not match the MD5 R2 has for it."),
  );
  expectNothingLeft();
});

it("stops, and leaves no zip, when the export fails", async () => {
  cloudflare.exportsWill({ sql: SQL, error: "D1 is having a bad day" });
  await expect(backup()).rejects.toThrow(
    "The export of the database failed: D1 is having a bad day",
  );
  expectNothingLeft();
});

it("stops when the export does not load into SQLite", async () => {
  cloudflare.exportsWill({ sql: "this is not SQL" });
  await expect(backup()).rejects.toThrow("The export of the database does not load into SQLite");
  expectNothingLeft();
});

it("never says the token, even when Cloudflare's answer has it in it", async () => {
  cloudflare.exportsWill({ sql: SQL, refusesToken: true });
  const failure = await backup().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(BackupFailure);
  expect(String(failure)).toContain("answered the call for an export of the database with 403");
  expect(String(failure)).toContain("[hidden]");
  expect(String(failure)).not.toContain(TOKEN);
  expectNothingLeft();
});

// The folders the backup makes its zip in, before it goes where it belongs.
const workFolders = () =>
  readdirSync(tmpdir()).filter(
    (name) => name.startsWith("attic-backup-") && !name.startsWith("attic-backup-test-"),
  );

it("encrypts the zip to the recipient, so only its private key opens it", async () => {
  const identity = await generateHybridIdentity();
  const before = workFolders();
  const { path, encrypted, manifest } = await backup(await identityToRecipient(identity));

  expect(encrypted).toBe(true);
  expect(readdirSync(folder)).toEqual(["attic-backup-2026-12-12-194425.zip.age"]);
  const sealed = readFileSync(path);
  expect(sealed.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
  expect(sealed.includes(Buffer.from("database.sql"))).toBe(false);

  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  const entries = unzipSync(await decrypter.decrypt(new Uint8Array(sealed)));
  expect(new TextDecoder().decode(entries["database.sql"])).toBe(SQL);
  expect(entries["files/doc-fridge.png"]).toEqual(FRIDGE.body);
  expect(JSON.parse(new TextDecoder().decode(entries["manifest.json"]))).toEqual(manifest);
  // The zip as it was made, before it was encrypted, is gone.
  expect(workFolders()).toEqual(before);
});

it("opens with no other key", async () => {
  const { path } = await backup(await identityToRecipient(await generateHybridIdentity()));
  const decrypter = new Decrypter();
  decrypter.addIdentity(await generateHybridIdentity());
  await expect(decrypter.decrypt(new Uint8Array(readFileSync(path)))).rejects.toThrow();
});

it("refuses a recipient that is not an age public key before it asks Cloudflare anything", async () => {
  await expect(backup("not-a-key")).rejects.toThrow("The recipient is not an age public key");
  expect(cloudflare.calls).toHaveLength(0);
  expectNothingLeft();
});

it("leaves no zip as it was made behind, when it stops", async () => {
  const before = workFolders();
  cloudflare.bucketWill({ files: [KEPT, FRIDGE], damaged: "doc-fridge" });
  await expect(backup()).rejects.toThrow(BackupFailure);
  expect(workFolders()).toEqual(before);
});

it("stops before it calls anything when its token is a 1Password reference", () => {
  // As `vp run backup` runs when .env holds a reference and the command is not run under
  // `op run`. The reference is in the environment, which the command reads before .env.
  const run = spawnSync(process.execPath, ["backup/run.ts"], {
    env: {
      ...process.env,
      CLOUDFLARE_API_TOKEN: "op://Private/Attic/cloudflare-token",
      ATTIC_BACKUP_DIR: folder,
    },
    encoding: "utf8",
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("CLOUDFLARE_API_TOKEN is a 1Password reference, not its value");
  expectNothingLeft();
});
