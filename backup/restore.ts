import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { unzipSync } from "fflate";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Manifest } from "./backup.ts";

const md5 = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const tables = `SELECT name FROM sqlite_master WHERE type = 'table'
  AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name`;
const history = "SELECT name, hash FROM __alchemy_migrations ORDER BY id";

// Run the trusted export only in memory. A deployed stage already has its own schema,
// indexes, views, generated columns, seed Categories and migration history.
const openBackup = (path: string) => {
  const entries = unzipSync(readFileSync(path));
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
    const names = db
      .prepare(tables)
      .all()
      .map(({ name }) => String(name));
    const counts = manifest.database.rows;
    if (
      names.length !== Object.keys(counts).length ||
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
    const migrations = names.includes("__alchemy_migrations") ? db.prepare(history).all() : [];
    const records = names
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
    return { records, migrations, files, missing: missing.length };
  } finally {
    db.close();
  }
};

export const restore = Effect.fnUntraced(function* (
  path: string,
  db: Cloudflare.D1.QueryDatabaseClient,
  bucket: Cloudflare.R2.ReadWriteBucketClient,
) {
  const { records, migrations, files, missing } = openBackup(path);
  const names = (yield* db.prepare(tables).all<{ name: string }>()).results
    .map(({ name }) => name)
    .filter((name) => name !== "__alchemy_migrations");
  const applied = (yield* db.prepare(history).all<{ name: string; hash: string }>()).results;
  if (
    names.length !== records.length ||
    records.some(({ name }, i) => names[i] !== name) ||
    migrations.some(({ name, hash }, i) => applied[i]?.name !== name || applied[i]?.hash !== hash)
  ) {
    throw new Error("The stage and backup have incompatible migrations. Check the Attic version.");
  }
  const empty = names
    .filter((name) => name !== "categories")
    .map((name) => `NOT EXISTS (SELECT 1 FROM ${quote(name)})`)
    .join(" AND ");
  if (!(yield* db.prepare(`SELECT ${empty} AS fresh`).first<number>("fresh"))) {
    throw new Error(
      "Restore needs a fresh stage. This database already has a Property, Change or other records.",
    );
  }
  if ((yield* bucket.list({ limit: 1 })).objects.length) {
    throw new Error("Restore needs a fresh stage. Its R2 bucket already has files.");
  }

  // R2 and D1 cannot share a transaction. Publish no records until all their files read back.
  for (const { key, body, type, expected } of files) {
    yield* bucket.put(key, body, type ? { httpMetadata: { contentType: type } } : {});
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
    db.prepare(`INSERT INTO restore_check SELECT ${empty}`),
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
