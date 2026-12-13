import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { unzipSync } from "fflate";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { crc32 } from "node:zlib";
import type { Manifest } from "./backup.ts";
import { createFile } from "./restore-file.ts";

const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const tables = `SELECT name FROM sqlite_master WHERE type = 'table'
  AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name`;
const history = "SELECT name, hash FROM __alchemy_migrations ORDER BY id";
const categories = `SELECT json_group_array(json_array(id, name, parent_id, data)) AS seeds
  FROM (SELECT * FROM categories ORDER BY id)`;

// fflate inflates without checking CRCs. Attic writes classic ZIPs without a comment,
// so the last 22 bytes locate the central directory, including for streamed entries.
const checkedEntries = (zip: Buffer) => {
  const end = zip.length - 22;
  const invalid = new Error("Invalid backup zip directory or CRC. Use an intact copy.");
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) throw invalid;
  const entries = unzipSync(zip);
  const remaining = new Set(Object.keys(entries));
  let offset = zip.readUInt32LE(end + 16);
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    if (offset + 46 > end || zip.readUInt32LE(offset) !== 0x02014b50) throw invalid;
    const start = offset + 46;
    const afterName = start + zip.readUInt16LE(offset + 28);
    const name = zip.toString("utf8", start, afterName);
    if (!remaining.delete(name) || crc32(entries[name]!) !== zip.readUInt32LE(offset + 16)) {
      throw invalid;
    }
    offset = afterName + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  if (remaining.size || offset !== end) throw invalid;
  return entries;
};

// Replay only migrations that the destination already ran, on the in-memory copy alone.
const upgrade = (db: DatabaseSync, applied: { name: string; hash: string }[]) => {
  const original = db.prepare(history).all();
  const folder = join(import.meta.dirname, "../migrations");
  const names = readdirSync(folder)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const incompatible = new Error(
    "The stage and backup have incompatible migrations. Check the Attic version.",
  );
  if (!original.length || original.length > applied.length || applied.length !== names.length)
    throw incompatible;
  const fresh = new DatabaseSync(":memory:");
  try {
    for (const [i, name] of names.entries()) {
      const sql = readFileSync(join(folder, name), "utf8");
      const hash = createHash("sha256").update(sql).digest("hex");
      if (
        applied[i]?.name !== name ||
        applied[i]?.hash !== hash ||
        (original[i] && (original[i].name !== name || original[i].hash !== hash))
      )
        throw incompatible;
      fresh.exec(sql);
      if (i < original.length) continue;
      if (
        name === "0007_remove_dish_interests.sql" &&
        db.prepare("SELECT 1 FROM dish_interests LIMIT 1").get()
      ) {
        throw new Error(
          "Migration 0007 would discard dish_interests. Keep the backup and recover those rows separately.",
        );
      }
      db.exec(sql);
    }
    return String(fresh.prepare(categories).get()!.seeds);
  } finally {
    fresh.close();
  }
};

// Run the trusted export only in memory. A deployed stage already has its own schema,
// indexes, views, generated columns, seed Categories and migration history.
const openBackup = (path: string, applied: { name: string; hash: string }[]) => {
  const entries = checkedEntries(readFileSync(path));
  const sql = entries["database.sql"];
  if (!sql || !entries["manifest.json"]) throw new Error("Expected an Attic backup zip.");
  const decode = new TextDecoder("utf-8", { fatal: true });
  const manifest: Manifest = JSON.parse(decode.decode(entries["manifest.json"]));
  if (manifest.database.file !== "database.sql" || sql.length !== manifest.database.bytes) {
    throw new Error("The database export size does not match the manifest.");
  }
  const keys = new Set<string>();
  const files = manifest.files.map(({ file, key, bytes, type, md5: expected }) => {
    const body = entries[file];
    if (
      !key ||
      keys.has(key) ||
      !file.startsWith("files/") ||
      !body ||
      body.length !== bytes ||
      md5(body) !== expected
    ) {
      throw new Error(
        "A file is missing, duplicated or does not match its size and MD5 in the manifest.",
      );
    }
    keys.add(key);
    return { key, body, type, expected };
  });
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(decode.decode(sql));
    if (db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error("The export has broken references.");
    }
    const tableNames = () =>
      db
        .prepare(tables)
        .all()
        .map(({ name }) => String(name));
    const names = tableNames();
    const counts = manifest.database.rows;
    if (
      names.length !== Object.keys(counts).length ||
      !names.includes("__alchemy_migrations") ||
      !names.includes("changes") ||
      !names.includes("properties")
    ) {
      throw new Error("The exported tables do not match an Attic manifest.");
    }
    for (const name of names) {
      if (db.prepare(`SELECT count(*) AS n FROM ${quote(name)}`).get()?.n !== counts[name]) {
        throw new Error(`The row count for ${name} does not match the manifest.`);
      }
    }
    const missing = db
      .prepare("SELECT id, r2_key FROM documents")
      .all()
      .filter(({ r2_key }) => !keys.has(String(r2_key)));
    const listed = new Set(manifest.documents_without_a_file.map(({ id }) => id));
    if (missing.length !== listed.size || missing.some(({ id }) => !listed.has(String(id)))) {
      throw new Error("The Documents missing files do not match the manifest.");
    }
    const seeds = upgrade(db, applied);
    const records = tableNames()
      .filter((name) => name !== "__alchemy_migrations")
      .map((name) => {
        // table_info leaves out generated columns. Read in rowid order to keep tied Changes in order.
        const columns = db
          .prepare(`PRAGMA table_info(${quote(name)})`)
          .all()
          .map((row) => quote(String(row.name)));
        const fields = columns.join(", ");
        const rows = db.prepare(`SELECT ${fields} FROM ${quote(name)} ORDER BY rowid`).all();
        const insert = `INSERT INTO ${quote(name)} (${fields}) VALUES (${columns.map(() => "?").join(", ")})`;
        return { name, insert, rows };
      });
    return { records, seeds, files, missing: missing.length };
  } finally {
    db.close();
  }
};

export const restore = Effect.fnUntraced(function* (
  path: string,
  db: Cloudflare.D1.QueryDatabaseClient,
  bucket: Cloudflare.R2.ReadWriteBucketClient,
  destination: { bucketName: string; accountId: string },
) {
  const applied = (yield* db.prepare(history).all<{ name: string; hash: string }>()).results;
  const { records, seeds, files, missing } = openBackup(path, applied);
  const names = (yield* db.prepare(tables).all<{ name: string }>()).results
    .map(({ name }) => name)
    .filter((name) => name !== "__alchemy_migrations");
  if (names.length !== records.length || records.some(({ name }, i) => names[i] !== name)) {
    throw new Error("The stage and backup have incompatible migrations. Check the Attic version.");
  }
  const empty = names
    .map((name) =>
      name === "categories" ? `(${categories}) = ?` : `NOT EXISTS (SELECT 1 FROM ${quote(name)})`,
    )
    .join(" AND ");
  if (!(yield* db.prepare(`SELECT ${empty} AS fresh`).bind(seeds).first<number>("fresh"))) {
    throw new Error(
      "Restore needs a fresh stage. Its database must contain only the original starter Categories.",
    );
  }
  if ((yield* bucket.list({ limit: 1 })).objects.length) {
    throw new Error("Restore needs a fresh stage. Its R2 bucket already has files.");
  }

  // R2 and D1 cannot share a transaction. Publish no records until all their files read back.
  for (const { key, body, type, expected } of files) {
    yield* createFile(bucket, destination, { key, body, type });
    const stored = yield* bucket.get(key);
    if (
      !stored ||
      (type && stored.httpMetadata?.contentType !== type) ||
      md5(new Uint8Array(yield* stored.arrayBuffer())) !== expected
    ) {
      throw new Error(
        "A restored R2 file failed its type or MD5 check. The database was not loaded.",
      );
    }
  }

  // Check freshness again inside the same batch that replaces the seed Categories. A write
  // while files were copying must stop this batch, even if it used an unrelated id.
  const counts = records
    .map(({ name, rows }) => `(SELECT count(*) FROM ${quote(name)}) = ${rows.length}`)
    .join(" AND ");
  const results = yield* db.batch([
    db.prepare("PRAGMA defer_foreign_keys = ON"),
    db.prepare("CREATE TABLE restore_check (ok INTEGER NOT NULL CHECK (ok = 1))"),
    db.prepare(`INSERT INTO restore_check SELECT ${empty}`).bind(seeds),
    db.prepare("DELETE FROM categories"),
    ...records.flatMap(({ insert, rows }) =>
      rows.map((row) => db.prepare(insert).bind(...Object.values(row))),
    ),
    db.prepare(`INSERT INTO restore_check SELECT ${counts}`),
    db.prepare("DROP TABLE restore_check"),
  ]);
  if (
    results.some((result) => !result.success) ||
    !(yield* db.prepare(`SELECT ${counts} AS matched`).first<number>("matched"))
  ) {
    throw new Error("The restored row counts did not match the manifest. Do not use this stage.");
  }
  return {
    tablesChecked: records.length,
    filesChecked: files.length,
    documentsWithoutFile: missing,
  };
});
