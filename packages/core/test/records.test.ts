import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
  RECORD_TYPES,
  SHAPES,
  snapshot,
  typesPointedAt,
  type RecordShape,
} from "../src/records.ts";
import { checkList, refusal, TestDatabase } from "./TestDatabase.ts";

// A Change's snapshot is the whole record, and a record is put back from it. A column that a
// later migration adds and nobody lists here would be missing from both, and this catches it.
it.effect("each type lists every column of its table that can be written, with the id first", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const [type, shape] of Object.entries<RecordShape>(SHAPES)) {
      // A generated column is hidden, and cannot be written.
      const writable = yield* sql<{ name: string }>`
          SELECT name FROM pragma_table_xinfo(${shape.table}) WHERE hidden = 0 ORDER BY name`;
      expect([...shape.columns].sort(), type).toEqual(writable.map(({ name }) => name));
      expect(shape.columns[0], type).toBe("id");
    }
  }).pipe(Effect.provide(TestDatabase)),
);

// The table each type is kept in.
const typeOf = new Map(
  Object.entries<RecordShape>(SHAPES).map(([type, { table }]) => [table, type]),
);

// The columns of a table that point at a table some type is kept in, with that type. A column
// that points at a table no type is kept in yet is left out.
const pointing = Effect.fnUntraced(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  const keys = yield* sql<{ from: string; table: string }>`
    SELECT "from", "table" FROM pragma_foreign_key_list(${table})`;
  return Object.fromEntries(
    keys.flatMap((key) => {
      const type = typeOf.get(key.table);
      return type === undefined ? [] : [[key.from, type]];
    }),
  );
});

// `undo` asks what points at a record before it takes one out, and goes by the pointer columns
// and the link sets each type lists. A foreign key nobody lists here would let a record go
// while a row still points at it, or let the database empty that row with no Change to say so.
// A set of several types has no foreign key to the records in it. Its table says which types
// by a CHECK list, as a Note's does.
it.effect("each type lists its pointer columns and link sets, as its foreign keys have them", () =>
  Effect.gen(function* () {
    for (const [type, shape] of Object.entries<RecordShape>(SHAPES)) {
      expect(yield* pointing(shape.table), type).toEqual(shape.pointerColumns);
      for (const set of shape.links) {
        if (set.typeColumn === undefined) {
          expect(set.of, set.name).toHaveLength(1);
          expect(yield* pointing(set.table), set.name).toEqual({
            [set.from]: type,
            [set.to]: set.of[0],
          });
        } else {
          expect(yield* pointing(set.table), set.name).toEqual({ [set.from]: type });
          const allowed = yield* checkList(set.table, set.typeColumn);
          expect([...set.of].sort(), set.name).toEqual(allowed.sort());
        }
      }
    }
  }).pipe(Effect.provide(TestDatabase)),
);

// A Note points at its record by type and id, and the table says which types by a CHECK list.
it.effect("a type that is attached by type and id says which types, as its table has it", () =>
  Effect.gen(function* () {
    for (const [type, { table, attachedBy }] of Object.entries<RecordShape>(SHAPES)) {
      if (attachedBy === undefined) continue;
      const allowed = yield* checkList(table, attachedBy.typeColumn);
      // A type no tool writes yet is left out, as a column that points at one is.
      const written = allowed.filter((each) => Object.hasOwn(SHAPES, each ?? ""));
      expect([...attachedBy.of].sort(), type).toEqual(written.sort());
    }
  }).pipe(Effect.provide(TestDatabase)),
);

// `undo` asks whether a record it would move has a Note that would stay behind, and goes by the
// column a Note follows its record in. The schema has no word for that rule, which a save
// keeps. What it can say is that the column points at one type in both tables.
it.effect("a column a type follows what it is attached to in points at one type in both", () =>
  Effect.gen(function* () {
    for (const [type, { table, attachedBy }] of Object.entries<RecordShape>(SHAPES)) {
      if (attachedBy?.follows === undefined) continue;
      const pointsAt = (yield* pointing(table))[attachedBy.follows];
      expect(pointsAt, type).toBeDefined();
      // A type that has no such column has nothing to follow: a Vendor is at no Property.
      const followed: string[] = [];
      for (const on of attachedBy.of) {
        const there = (yield* pointing(SHAPES[on].table))[attachedBy.follows];
        if (there === undefined) continue;
        expect(there, `${type} on ${on}`).toBe(pointsAt);
        followed.push(on);
      }
      expect(followed, type).not.toEqual([]);
    }
  }).pipe(Effect.provide(TestDatabase)),
);

// The tables that point at a record of some type and are not a type's own table or a link
// set's. `undo` does not ask about these, so a row in one would be deleted or emptied with the
// record it points at, and no Change would say so. No tool writes them yet. A tool that does
// adds its type to `SHAPES`, which takes its table off this list.
const NOT_WRITTEN_YET = ["maintenance_schedules"];

it.effect("a table undo does not ask about is one no tool writes yet", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const asked = new Set(
      Object.values<RecordShape>(SHAPES).flatMap(({ table, links }) => [
        table,
        ...links.map((set) => set.table),
      ]),
    );
    const tables = yield* sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`;
    const unasked: string[] = [];
    for (const { name } of tables) {
      if (asked.has(name)) continue;
      if (Object.keys(yield* pointing(name)).length > 0) unasked.push(name);
    }
    expect(unasked).toEqual(NOT_WRITTEN_YET);
  }).pipe(Effect.provide(TestDatabase)),
);

// `undo` asks whether a name is still free before it gives one back. A unique index nobody
// lists here would refuse that batch with no word on which record has the name.
it.effect("each type says which columns no two records can share, as its table has it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const [type, shape] of Object.entries<RecordShape>(SHAPES)) {
      // The indexes a UNIQUE in the table's definition made. The one on its id is not among them.
      const indexes = yield* sql<{ columns: string }>`
        SELECT (SELECT json_group_array(name)
                  FROM (SELECT name FROM pragma_index_info(made.name) ORDER BY seqno)) AS columns
          FROM pragma_index_list(${shape.table}) AS made
         WHERE made.origin = 'u'`;
      const keys = [...(shape.unique ?? [])];
      if (shape.uniqueFlag !== undefined) keys.push([shape.uniqueFlag]);
      expect(indexes.map(({ columns }) => columns).sort(), type).toEqual(
        keys.map((columns) => JSON.stringify(columns)).sort(),
      );
    }
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a vehicle fact has one source per Item and neither pointer cascades", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO items (id, name) VALUES ('car', 'Coupe')`;
    yield* sql`INSERT INTO work (id, kind, title) VALUES
      ('first', 'maintenance', 'Installed tires'), ('second', 'maintenance', 'Replaced tires')`;
    const source = (id: string, work: string, fact: string) => sql`
      INSERT INTO vehicle_fact_sources (id, item_id, work_id, fact)
      VALUES (${id}, 'car', ${work}, ${fact})`;
    yield* source("current", "first", "part:rear-tires");
    expect(yield* refusal(source("other", "second", "part:rear-tires"))).toBe("UNIQUE");
    for (const fact of ["tires", "part:", "part:Rear", "part:a.b", "part:a--b", "part:a-"]) {
      expect(yield* refusal(source("bad", "second", fact)), fact).toBe("CHECK");
    }
    expect(yield* refusal(sql`DELETE FROM items WHERE id = 'car'`)).toBe("FOREIGN KEY");
    expect(yield* refusal(sql`DELETE FROM work WHERE id = 'first'`)).toBe("FOREIGN KEY");
  }).pipe(Effect.provide(TestDatabase)),
);

// `undo` puts rows back in the order of the types, and takes them out in the other. A Category
// points at the Category it is under, which is the one type that points at itself.
it("each type comes after the types it points at, whichever way it points", () => {
  const types: ReadonlyArray<string> = RECORD_TYPES;
  expect(Object.keys(SHAPES)).toEqual(types);
  for (const [type, shape] of Object.entries<RecordShape>(SHAPES)) {
    const at = types.indexOf(type);
    for (const other of typesPointedAt(shape)) {
      expect(types.indexOf(other), `${type} points at ${other}`).toBeLessThanOrEqual(at);
    }
  }
});

// A Document has a set of several types, the records it is attached to, and more fields than
// one call to json_object takes on D1. A column that is empty is in the snapshot all the same,
// so a record is put back with it empty.
it.effect(
  "a snapshot has a set of several types as a list of types and ids, and every column",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO vendors (id, name) VALUES ('vendor-store', 'Corner Store')`;
      yield* sql`
      INSERT INTO items (id, name, category_id) VALUES ('item-kettle', 'Kettle', 'other')`;
      yield* sql`
      INSERT INTO documents (id, kind, title, r2_key, mime_type, sha256, data)
      VALUES ('doc-receipt', 'receipt', 'Kettle receipt', 'key', 'image/png', 'abc', '{"page":1}')`;
      yield* sql`
      INSERT INTO document_links (document_id, entity_type, entity_id) VALUES
        ('doc-receipt', 'vendor', 'vendor-store'), ('doc-receipt', 'item', 'item-kettle')`;

      const [row] = yield* sql.unsafe<{ snapshot: string }>(
        `SELECT ${snapshot(SHAPES.document)} AS snapshot FROM documents AS record`,
      );
      const taken = JSON.parse(row!.snapshot);
      expect(Object.keys(taken).sort()).toEqual([...SHAPES.document.columns, "attached_to"].sort());
      expect(taken).toEqual(
        expect.objectContaining({
          id: "doc-receipt",
          title: "Kettle receipt",
          vendor_id: null,
          text: null,
          data: { page: 1 },
          attached_to: [
            { type: "item", id: "item-kettle" },
            { type: "vendor", id: "vendor-store" },
          ],
        }),
      );
    }).pipe(Effect.provide(TestDatabase)),
);

// An Item has a link set: its extra Categories.
it.effect("a snapshot has each link set as a list of ids, in a fixed order", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO items (id, name, category_id, data) VALUES
        ('item-watch', 'Running watch', 'electronics', '{"brand":"Garmin"}'),
        ('item-couch', 'Sectional couch', 'furniture', '{}')`;
    yield* sql`
      INSERT INTO item_categories (item_id, category_id) VALUES
        ('item-watch', 'sports'), ('item-watch', 'fitness')`;

    const rows = yield* sql.unsafe<{ snapshot: string }>(
      `SELECT ${snapshot(SHAPES.item)} AS snapshot FROM items AS record ORDER BY record.id`,
    );
    // An Item's snapshot has every column of its row. These are the three this is about.
    const snapshots = rows.map((row) => {
      const { id, data, extra_categories } = JSON.parse(row.snapshot);
      return { id, data, extra_categories };
    });
    expect(snapshots).toEqual([
      { id: "item-couch", data: {}, extra_categories: [] },
      { id: "item-watch", data: { brand: "Garmin" }, extra_categories: ["fitness", "sports"] },
    ]);
  }).pipe(Effect.provide(TestDatabase)),
);
