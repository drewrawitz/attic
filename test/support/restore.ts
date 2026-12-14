import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vite-plus/test";
import { takeBackup } from "../../backup/backup.ts";
import { restoreStack } from "../../backup/restore.run.ts";
import { startFakeCloudflare, type StoredFile } from "./fake-cloudflare.ts";
import { afterAll, deploy } from "./harness.ts";
import { callOnWorker } from "./mcp-client.ts";

export const folder = mkdtempSync(join(tmpdir(), "attic-restore-"));
afterAll(
  Effect.sync(() => {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  }),
);

export const backup = async (sql: string, files: StoredFile[]) => {
  const token = "test-backup-token";
  const cloudflare = await startFakeCloudflare(token);
  try {
    cloudflare.exportsWill({ sql });
    cloudflare.bucketWill({ files });
    return await takeBackup({
      apiUrl: cloudflare.apiUrl,
      token,
      accountId: "test-account",
      databaseId: "source",
      bucket: "files",
      folder,
      takenAt: new Date(),
      exportWaitMs: 1,
    });
  } finally {
    await cloudflare.close();
  }
};

export const migrationHistory = () => {
  let sql = "CREATE TABLE __alchemy_migrations (id INTEGER PRIMARY KEY, name TEXT, hash TEXT);\n";
  return readdirSync("migrations")
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => {
      const migration = readFileSync(join("migrations", name), "utf8");
      const hash = createHash("sha256").update(migration).digest("hex");
      sql += `${migration}\nINSERT INTO __alchemy_migrations (name, hash) VALUES ('${name}', '${hash}');\n`;
      return { name, hash, sql };
    });
};

export const restore = (path: string) => deploy(restoreStack(path), { force: true });

export const client = (url: string, token: string) => async (tool: string, input: unknown) => {
  const { result } = await callOnWorker(url, token, tool, input);
  const text = result!.content[0].text;
  expect(result!.isError, text).not.toBe(true);
  return JSON.parse(text);
};
