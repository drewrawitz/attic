import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { DatabaseSync } from "node:sqlite";
import { checkList, migrations, refusal, TestDatabase } from "../TestDatabase.ts";

it("upgrading a household keeps every Document link, the lookup index and the constraints", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(migrations[0]!);
    db.exec(`INSERT INTO documents (id, r2_key, sha256, mime_type) VALUES
      ('one', 'a', 'a', 'image/png'), ('two', 'b', 'b', 'image/png');
      INSERT INTO document_links VALUES ('two', 'item', 'same')`);
    for (const type of ["work", "item", "vendor", "property", "space", "project"]) {
      db.prepare("INSERT INTO document_links VALUES ('one', ?, 'same')").run(type);
    }
    const links = () =>
      db
        .prepare(`SELECT * FROM document_links INDEXED BY document_links_entity
                                     ORDER BY entity_type, entity_id, document_id`)
        .all();
    const before = links();
    for (const migration of migrations.slice(1)) db.exec(migration);
    expect(links()).toEqual(before);
    expect(() => db.exec("INSERT INTO document_links VALUES ('one', 'work', 'same')")).toThrow(
      /UNIQUE/,
    );
    expect(() => db.exec("INSERT INTO document_links VALUES ('one', 'restaurant', 'new')")).toThrow(
      /CHECK/,
    );
    expect(() => db.exec("INSERT INTO document_links VALUES ('none', 'visit', 'new')")).toThrow(
      /FOREIGN KEY/,
    );
    db.exec("DELETE FROM documents WHERE id = 'one'");
    expect(links()).toEqual([{ document_id: "two", entity_type: "item", entity_id: "same" }]);
  } finally {
    db.close();
  }
});

it.effect("a Document's kind is photo, receipt, quote, manual, warranty, or other", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const kinds = ["photo", "receipt", "quote", "manual", "warranty", "other"];
    expect(yield* checkList("documents", "kind")).toEqual(kinds);
    for (const kind of kinds) {
      yield* sql`INSERT INTO documents (id, kind, r2_key, mime_type, sha256)
                 VALUES (${kind}, ${kind}, ${`files/${kind}`}, 'application/pdf', ${`hash-${kind}`})`;
    }
    expect(yield* sql`SELECT count(*) AS n FROM documents`).toEqual([{ n: 6 }]);

    // An invoice is a Receipt, not a kind of its own.
    const refused = yield* refusal(
      sql`INSERT INTO documents (id, kind, r2_key, mime_type, sha256)
          VALUES ('d7', 'invoice', 'files/d7', 'application/pdf', 'hash-d7')`,
    );
    expect(refused).toBe("CHECK");
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("two Documents cannot share a file hash", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO documents (id, r2_key, mime_type, sha256)
               VALUES ('d1', 'files/d1', 'image/jpeg', 'hash-1')`;

    const refused = yield* refusal(
      sql`INSERT INTO documents (id, r2_key, mime_type, sha256)
          VALUES ('d2', 'files/d2', 'image/jpeg', 'hash-1')`,
    );
    expect(refused).toBe("UNIQUE");
  }).pipe(Effect.provide(TestDatabase)),
);
