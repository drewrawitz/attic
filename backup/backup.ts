import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream, rmSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { Encrypter } from "age-encryption";
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { FILE_TYPES } from "../packages/core/src/document.ts";

// A backup taken by hand (ADR 0018): the database and every file in R2, checked, in one zip,
// encrypted with age when it is given a recipient.

/** Where a backup comes from and where it goes. */
export interface BackupOptions {
  /** Cloudflare's API, as `https://api.cloudflare.com/client/v4`. */
  readonly apiUrl: string;
  /** A Cloudflare API token that can export the database and read the bucket. */
  readonly token: string;
  readonly accountId: string;
  readonly databaseId: string;
  readonly bucket: string;
  /** The folder the zip goes in. It is made if it is not there. */
  readonly folder: string;
  /**
   * An age public key (`age1...`). The zip is encrypted to it, and only its private key opens
   * it. With none, the zip is written as it is.
   */
  readonly recipient?: string;
  /** When the backup is taken. It names the zip. */
  readonly takenAt: Date;
  /** How long to wait before asking again whether an export is done. */
  readonly exportWaitMs?: number;
  /** What the backup says it is doing, one line at a time. */
  readonly say?: (line: string) => void;
}

/** A backup that stopped, and why. It left no zip. */
export class BackupFailure extends Error {
  override readonly name = "BackupFailure";
}

/** A file in the zip, as `manifest.json` lists it. */
export interface FileEntry {
  /** Its name in the zip. */
  readonly file: string;
  /** Its key in R2, which is what to put it back under. */
  readonly key: string;
  readonly bytes: number;
  readonly type: string | null;
  readonly uploaded: string;
  readonly md5: string;
  /** The Document that has the file, or null for a file no Document has. */
  readonly document: DocumentEntry | null;
}

interface DocumentEntry {
  readonly id: string;
  readonly title: string | null;
  readonly kind: string;
  readonly status: string;
}

/** What `manifest.json` in the zip says. */
export interface Manifest {
  readonly taken_at: string;
  readonly database: {
    readonly id: string;
    readonly file: "database.sql";
    readonly bytes: number;
    /** How many rows each table has, leaving out SQLite's own and Cloudflare's. */
    readonly rows: Readonly<Record<string, number>>;
  };
  readonly bucket: string;
  readonly files: ReadonlyArray<FileEntry>;
  /** Documents whose file was not in R2 when the backup was taken. */
  readonly documents_without_a_file: ReadonlyArray<DocumentEntry>;
}

/** What a backup that got to the end did. */
export interface BackupResult {
  readonly path: string;
  readonly bytes: number;
  readonly encrypted: boolean;
  readonly manifest: Manifest;
}

/** How many times to ask whether an export is done before giving up: ten minutes at a second. */
const MOST_EXPORT_CHECKS = 600;

/** What a call to Cloudflare's API sends besides the token. */
interface Call {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

interface Answer<A> {
  readonly success: boolean;
  readonly errors?: ReadonlyArray<{ readonly code?: number; readonly message?: string }>;
  readonly result: A;
  readonly result_info?: { readonly cursor?: string; readonly is_truncated?: boolean };
}

interface ExportState {
  readonly status?: string;
  readonly at_bookmark?: string;
  readonly error?: string;
  readonly result?: { readonly signed_url?: string };
}

interface ListedObject {
  readonly key: string;
  readonly size: number;
  readonly etag: string;
  readonly last_modified: string;
  readonly http_metadata?: { readonly contentType?: string };
}

/**
 * Takes a backup: an export of the database and every object in the bucket, checked, and
 * written as `attic-backup-<date>-<time>.zip` in the folder, or as `.zip.age` when it is
 * encrypted. The zip is made in a folder of its own under the system's temporary folder, so an
 * unencrypted copy never reaches the folder a sync client watches. It goes into the folder
 * under another name and is renamed once it is whole, so a sync client never picks up half of
 * one. A backup that fails, or is stopped, leaves nothing behind.
 */
export const takeBackup = async (options: BackupOptions): Promise<BackupResult> => {
  const say = options.say ?? (() => {});
  // The token is never in what the backup says, even when an answer has it in it.
  const hide = (text: string) => text.replaceAll(options.token, "[hidden]");
  const fail = (message: string): never => {
    throw new BackupFailure(hide(message));
  };

  // A recipient that is not one stops the backup before anything is asked of Cloudflare.
  let encrypter: Encrypter | undefined;
  if (options.recipient !== undefined) {
    encrypter = new Encrypter();
    try {
      encrypter.addRecipient(options.recipient);
    } catch (error) {
      fail(`The recipient is not an age public key: ${String(error)}`);
    }
  }

  const account = `${options.apiUrl}/accounts/${encodeURIComponent(options.accountId)}`;
  const bucketPath = `${account}/r2/buckets/${encodeURIComponent(options.bucket)}/objects`;
  const ask = async (what: string, url: string, call: Call = {}) => {
    try {
      return await fetch(url, {
        ...call,
        headers: { authorization: `Bearer ${options.token}`, ...call.headers },
      });
    } catch (error) {
      return fail(`The call for ${what} got no answer: ${String(error)}`);
    }
  };
  const askJson = async <A>(what: string, url: string, call?: Call) => {
    const response = await ask(what, url, call);
    const text = await response.text();
    let answer: Answer<A> | undefined;
    try {
      answer = JSON.parse(text) as Answer<A>;
    } catch {
      answer = undefined;
    }
    if (!response.ok || answer?.success !== true) {
      fail(`Cloudflare answered the call for ${what} with ${response.status}: ${text}`);
    }
    return answer!;
  };

  // The database. Cloudflare makes the export, and says where to download it from once it is
  // done.
  say("Exporting the database...");
  let bookmark: string | undefined;
  let signedUrl: string | undefined;
  for (let check = 0; signedUrl === undefined; check++) {
    if (check === MOST_EXPORT_CHECKS) fail("The export of the database did not finish in time.");
    const { result } = await askJson<ExportState>(
      "an export of the database",
      `${account}/d1/database/${encodeURIComponent(options.databaseId)}/export`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          output_format: "polling",
          ...(bookmark === undefined ? {} : { current_bookmark: bookmark }),
        }),
      },
    );
    if (result.status === "error") fail(`The export of the database failed: ${result.error}`);
    if (result.status === "complete") {
      signedUrl = result.result?.signed_url ?? fail("The export finished with no address.");
    } else {
      bookmark = result.at_bookmark ?? bookmark;
      if (bookmark === undefined) fail("The export started with no bookmark to ask after it.");
      await new Promise((resolve) => setTimeout(resolve, options.exportWaitMs ?? 1000));
    }
  }
  // The signed address holds its own permission, so it is read with no token.
  const download = await fetch(signedUrl).catch((error: unknown) =>
    fail(`The download of the export got no answer: ${String(error)}`),
  );
  if (!download.ok) fail(`The download of the export was answered with ${download.status}.`);
  const sql = new Uint8Array(await download.arrayBuffer());

  // An export that SQLite cannot load is no backup.
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(new TextDecoder().decode(sql));
  } catch (error) {
    fail(`The export of the database does not load into SQLite: ${String(error)}`);
  }
  const rows: Record<string, number> = {};
  const documents = new Map<string, DocumentEntry>();
  try {
    const tables = database
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
      )
      .all();
    for (const { name } of tables) {
      const table = String(name);
      const counted = database
        .prepare(`SELECT count(*) AS count FROM "${table.replaceAll('"', '""')}"`)
        .get();
      rows[table] = Number(counted?.count);
    }
    const documentRows = database
      .prepare("SELECT id, r2_key, title, kind, status FROM documents")
      .all();
    for (const row of documentRows) {
      documents.set(String(row.r2_key), {
        id: String(row.id),
        title: row.title === null ? null : String(row.title),
        kind: String(row.kind),
        status: String(row.status),
      });
    }
  } catch (error) {
    fail(`The export of the database cannot be read: ${String(error)}`);
  } finally {
    database.close();
  }
  say(`Exported the database: ${sql.length} bytes, ${documents.size} Documents.`);

  // The files. The list comes a page at a time.
  const objects: ListedObject[] = [];
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ per_page: "1000" });
    if (cursor !== undefined) query.set("cursor", cursor);
    const page = await askJson<ListedObject[]>(
      "the list of files",
      `${bucketPath}?${query.toString()}`,
    );
    objects.push(...page.result);
    cursor = page.result_info?.is_truncated === true ? page.result_info.cursor : undefined;
  } while (cursor !== undefined);
  say(`Downloading ${objects.length} files...`);

  // The zip is written as it is made, one file at a time, in a folder only this user can read.
  await mkdir(options.folder, { recursive: true });
  const name = `attic-backup-${stamp(options.takenAt)}.zip${encrypter === undefined ? "" : ".age"}`;
  const path = join(options.folder, name);
  const partial = `${path}.partial`;
  const work = await mkdtemp(join(tmpdir(), "attic-backup-"));
  const made = join(work, "backup.zip");
  const out = createWriteStream(made, { mode: 0o600 });
  let zipError: Error | null = null;
  const zip = new Zip((error, chunk, final) => {
    if (error !== null) {
      zipError = error;
      return;
    }
    out.write(chunk);
    if (final) out.end();
  });
  const add = async (file: string, data: Uint8Array, compress: boolean, modified: Date) => {
    // Photos and PDFs are compressed already, so they go in as they are.
    const entry = compress ? new ZipDeflate(file, { level: 6 }) : new ZipPassThrough(file);
    entry.mtime = modified;
    zip.add(entry);
    entry.push(data, true);
    if (zipError !== null) throw zipError;
    if (out.writableNeedDrain) await once(out, "drain");
  };

  // A backup that is stopped with Ctrl-C takes what it wrote with it too, or a sync client
  // would upload half of a zip.
  const interrupted = (signal: NodeJS.Signals) => {
    out.destroy();
    rmSync(work, { recursive: true, force: true });
    rmSync(partial, { force: true });
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);

  try {
    await add("database.sql", sql, true, options.takenAt);

    const files: FileEntry[] = [];
    for (const [index, object] of objects.entries()) {
      const response = await ask(
        `the file ${object.key}`,
        `${bucketPath}/${encodeURIComponent(object.key)}`,
      );
      if (!response.ok) {
        fail(`The download of the file ${object.key} was answered with ${response.status}.`);
      }
      const data = new Uint8Array(await response.arrayBuffer());
      const md5 = createHash("md5").update(data).digest("hex");
      if (data.length !== object.size) {
        fail(`The file ${object.key} came down as ${data.length} bytes, not ${object.size}.`);
      }
      // A file uploaded in parts has an ETag that is not its MD5, and ends in the count of parts.
      if (!object.etag.includes("-") && md5 !== object.etag) {
        fail(`The file ${object.key} does not match the MD5 R2 has for it.`);
      }
      const type = object.http_metadata?.contentType ?? null;
      const ending = type === null ? undefined : FILE_TYPES[type]?.[0];
      const file = `files/${object.key}${ending === undefined ? "" : `.${ending}`}`;
      await add(file, data, false, new Date(object.last_modified));
      files.push({
        file,
        key: object.key,
        bytes: data.length,
        type,
        uploaded: object.last_modified,
        md5,
        document: documents.get(object.key) ?? null,
      });
      if ((index + 1) % 25 === 0) say(`  ${index + 1} of ${objects.length}`);
    }

    const keys = new Set(objects.map((object) => object.key));
    const manifest: Manifest = {
      taken_at: options.takenAt.toISOString(),
      database: { id: options.databaseId, file: "database.sql", bytes: sql.length, rows },
      bucket: options.bucket,
      files,
      documents_without_a_file: [...documents]
        .filter(([key]) => !keys.has(key))
        .map(([, document]) => document),
    };
    const encoded = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
    await add("manifest.json", encoded, true, options.takenAt);
    zip.end();
    await finished(out);
    if (zipError !== null) throw zipError;

    // Into the folder, encrypted on the way when there is a recipient.
    const destination = createWriteStream(partial, { mode: 0o600 });
    if (encrypter === undefined) {
      await pipeline(createReadStream(made), destination);
    } else {
      const plain = Readable.toWeb(createReadStream(made)) as ReadableStream<Uint8Array>;
      const sealed = await encrypter.encrypt(plain);
      await pipeline(Readable.fromWeb(sealed as NodeReadableStream<Uint8Array>), destination);
    }
    await rename(partial, path);
    return {
      path,
      bytes: (await stat(path)).size,
      encrypted: encrypter !== undefined,
      manifest,
    };
  } catch (error) {
    out.destroy();
    await rm(partial, { force: true });
    throw error instanceof BackupFailure ? error : new BackupFailure(hide(String(error)));
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    await rm(work, { recursive: true, force: true });
  }
};

// `2026-12-12-194425`, in the time of the machine the backup is taken on.
const stamp = (at: Date) => {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
};
