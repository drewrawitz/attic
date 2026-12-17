import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { insertRow } from "../../src/save.ts";
import { deleteRecord } from "../../src/tools/delete-record.ts";
import { getVehicle } from "../../src/tools/get-vehicle.ts";
import { logWork } from "../../src/tools/log-work.ts";
import { saveItem } from "../../src/tools/save-item.ts";
import { undo } from "../../src/tools/undo.ts";
import { AtomicBatch, Write } from "../../src/write.ts";
import { answer, callAsClient } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

const tires = { name: "Tires", model: "Rain", data: { terms: [{ rotations: true, years: 3 }] } };
const current = { parts: { tires }, registration_expires: "2028-06" };
const service = {
  vehicle_service: {
    services: [{ slug: "installation", installed_part: { slug: "tires", ...tires } }],
    registration_expires: current.registration_expires,
  },
};

// Neither matching values nor a link to a single Item establish a source on their own.
const car = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO properties (id, name) VALUES ('home', 'Oak Street')`;
  yield* sql`INSERT INTO items (id, property_id, name, data)
             VALUES ('car', 'home', 'Coupe', ${JSON.stringify(current)})`;
  yield* sql`INSERT INTO work (id, kind, title, data)
             VALUES ('shop', 'maintenance', 'Shop visit', ${JSON.stringify(service)})`;
  yield* sql`INSERT INTO work_items (work_id, item_id) VALUES ('shop', 'car')`;
});

const withSources = Effect.gen(function* () {
  yield* car;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO vehicle_fact_sources (id, item_id, work_id, fact) VALUES
    ('installation', 'car', 'shop', 'part:tires'),
    ('renewal', 'car', 'shop', 'registration_expires')`;
});

const call = (tool: Parameters<typeof callAsClient>[0], input: object) =>
  callAsClient(tool, input).pipe(Effect.map(answer));

it.effect("save_item refuses edits to a sourced Part, its parent, expiry or scope", () =>
  Effect.gen(function* () {
    yield* withSources;
    const sql = yield* SqlClient.SqlClient;
    for (const parts of [
      { tires: { model: "Sun" } },
      { tires: { model: null } },
      { tires: { data: { terms: [{ rotations: 1, years: 3 }] } } },
      { tires: null },
      null,
      [],
      "unknown",
    ]) {
      const edit = yield* call(saveItem, { id: "car", data: { parts } });
      expect(edit.refused).toContain("part:tires");
      expect(edit.refused).toContain("shop");
    }
    for (const registration_expires of ["2029", null]) {
      const edit = yield* call(saveItem, { id: "car", data: { registration_expires } });
      expect(edit.refused).toContain("registration_expires");
      expect(edit.refused).toContain("shop");
    }
    const list = yield* call(saveItem, {
      items: [{ name: "Hat" }, { id: "car", scope: "fixture" }],
    });
    expect(list.refused).toContain("items.1");
    expect(list.refused).toContain("Belonging");
    expect(list.refused).toContain("shop");
    expect(yield* sql`SELECT id, data FROM items`).toEqual([
      { id: "car", data: JSON.stringify(current) },
    ]);
    expect(yield* sql`SELECT * FROM changes`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "a vehicle can move and save unrelated Parts when the effective values stay the same",
  () =>
    Effect.gen(function* () {
      yield* withSources;
      const battery = { name: "Battery" };
      const saved = yield* call(saveItem, {
        id: "car",
        clear: ["property"],
        data: {
          registration_expires: current.registration_expires,
          parts: {
            battery,
            tires: { data: { terms: [{ years: 3, rotations: true }] }, size: null },
          },
        },
      });
      expect(saved.record).toMatchObject({
        property_id: null,
        data: { ...current, parts: { tires, battery } },
        vehicle_fact_sources: [
          { id: "installation", fact: "part:tires", work_id: "shop" },
          { id: "renewal", fact: "registration_expires", work_id: "shop" },
        ],
      });
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a new plate retires only the old renewal source, even with the same expiry", () =>
  Effect.gen(function* () {
    yield* withSources;
    const reference = call(getVehicle, { vehicle: "car" });
    const paperwork = call(getVehicle, { vehicle: "car", section: "paperwork" });
    const expires_on = current.registration_expires;
    const old = { state: "OR", plate: "FIRST", expires_on };
    const sourced = { registration_expires: expires_on, registration_expires_work_id: "shop" };
    expect(yield* paperwork).toMatchObject({ registrations: [{ expires_on }], titles: [] });
    const save = (data: object) => call(saveItem, { id: "car", data });
    const organized = yield* save({
      registration_expires: null,
      vehicle: { registrations: [old] },
    });
    expect(yield* reference).toMatchObject(sourced);
    for (const vehicle of [
      null,
      { registrations: [] },
      { registrations: [{ ...old, expires_on: "2030" }] },
      {
        registrations: [
          { ...old, plate: "SECOND" },
          { state: "OR", plate: "FIRST" },
        ],
      },
    ]) {
      expect((yield* save({ vehicle })).refused).toContain("shop");
    }
    expect((yield* save({ registration_expires: "2030" })).refused).toContain("registrations");
    for (const plate of [
      { state: "WA", plate: "FIRST" },
      { ...old, plate: "SECOND" },
    ]) {
      const registrations = [plate, { ...old, issued_on: "2026" }];
      const changed = yield* save({ vehicle: { registrations } });
      expect(changed).toMatchObject({
        updated: [{ type: "item", id: "car" }],
        removed: [{ type: "vehicle_fact_source", id: "renewal", name: "registration_expires" }],
        record: { vehicle_fact_sources: [{ fact: "part:tires", work_id: "shop" }] },
      });
      expect(yield* paperwork).toMatchObject({ registrations });
      expect((yield* reference).registration_expires_work_id).toBeUndefined();
      yield* call(undo, { change_id: changed.change_id });
      expect(yield* reference).toMatchObject(sourced);
      expect(yield* paperwork).toMatchObject({ registrations: [old] });
    }
    yield* call(undo, { change_id: organized.change_id });
    expect(yield* reference).toMatchObject(sourced);
    expect(yield* paperwork).toMatchObject({ registrations: [{ expires_on }] });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("unsourced facts stay editable and undo does not infer sources", () =>
  Effect.gen(function* () {
    yield* car;
    const sql = yield* SqlClient.SqlClient;
    const edit = yield* call(saveItem, {
      id: "car",
      data: { parts: null, registration_expires: "2029" },
    });
    expect(edit.record).toMatchObject({ data: { registration_expires: "2029" } });
    expect((yield* call(undo, { change_id: edit.change_id })).refused).toBeUndefined();
    expect(yield* sql`SELECT data FROM items`).toEqual([{ data: JSON.stringify(current) }]);
    expect(yield* sql`SELECT * FROM vehicle_fact_sources`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a second identical visit can replace either source independently", () =>
  Effect.gen(function* () {
    yield* withSources;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO work (id, kind, title, data)
               VALUES ('later', 'maintenance', 'Same shop', ${JSON.stringify(service)})`;
    yield* sql`INSERT INTO work_items (work_id, item_id) VALUES ('later', 'car')`;
    yield* sql`UPDATE vehicle_fact_sources SET work_id = 'later' WHERE id = 'installation'`;
    const edit = yield* call(saveItem, { id: "car", data: { parts: null } });
    expect(edit.refused).toContain("later");
    const removing = call(deleteRecord, { type: "work", id: "shop" });
    const blocked = yield* removing;
    expect(blocked.refused).toContain("registration_expires");
    expect(blocked.refused).not.toContain("part:tires");
    expect(blocked.refused).toContain("undo");
    const ordinary = yield* call(logWork, { id: "shop", title: "Correction" });
    expect(ordinary.refused).toContain("registration_expires");
    const direct = yield* call(deleteRecord, { type: "vehicle_fact_source", id: "renewal" });
    expect(direct.refused).toContain("type");
    expect(yield* sql`SELECT * FROM changes`).toEqual([]);
    yield* sql`UPDATE vehicle_fact_sources SET work_id = 'later' WHERE id = 'renewal'`;
    expect((yield* removing).removed).toEqual([{ type: "work", id: "shop", name: "Shop visit" }]);
    expect(yield* sql`SELECT DISTINCT work_id FROM vehicle_fact_sources`).toEqual([
      { work_id: "later" },
    ]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a stale Work link cannot take a surviving Item's sources with another Item", () =>
  Effect.gen(function* () {
    yield* withSources;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO items (id, name) VALUES ('other', 'Van')`;
    yield* sql`UPDATE work_items SET item_id = 'other' WHERE work_id = 'shop'`;
    const result = yield* call(deleteRecord, { type: "item", id: "other" });
    expect(result.refused).toContain("part:tires");
    expect(yield* sql`SELECT * FROM changes`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);

for (const keys of ["on", "off"]) {
  it.effect(
    `deleting an Item takes each source once and undo restores it, foreign keys ${keys}`,
    () =>
      Effect.gen(function* () {
        yield* withSources;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO notes (id, entity_type, entity_id, body) VALUES ('n', 'work', 'shop', 'Balanced')`;
        yield* sql`INSERT INTO documents (id, status, title, r2_key, mime_type, sha256)
                 VALUES ('d', 'filed', 'Receipt', 'key', 'application/pdf', 'abc')`;
        yield* sql`INSERT INTO document_links (document_id, entity_type, entity_id)
                 VALUES ('d', 'work', 'shop'), ('d', 'item', 'car')`;
        yield* sql`INSERT INTO items (id, name) VALUES ('other', 'Van')`;
        yield* sql`INSERT INTO work (id, kind, title) VALUES ('shared', 'inspection', 'Inspections')`;
        yield* sql`INSERT INTO work_items (work_id, item_id) VALUES ('shared', 'car'), ('shared', 'other')`;
        const sources = sql`SELECT * FROM vehicle_fact_sources ORDER BY id`;
        const before = yield* sources;
        if (keys === "off") yield* sql`PRAGMA foreign_keys = OFF`;
        expect((yield* call(deleteRecord, { type: "work", id: "shop" })).refused).toContain(
          "part:tires",
        );
        const deleted = yield* call(deleteRecord, { type: "item", id: "car" });
        expect(deleted.removed).toEqual([
          { type: "item", id: "car", name: "Coupe" },
          { type: "document", id: "d", name: "Receipt" },
          { type: "work", id: "shop", name: "Shop visit" },
          { type: "vehicle_fact_source", id: "installation", name: "part:tires" },
          { type: "vehicle_fact_source", id: "renewal", name: "registration_expires" },
          { type: "note", id: "n", name: "Balanced" },
        ]);
        expect(deleted.updated).toEqual([{ type: "work", id: "shared", name: "Inspections" }]);
        expect(yield* sources).toEqual([]);
        expect(yield* sql`SELECT * FROM work_items`).toEqual([
          { work_id: "shared", item_id: "other" },
        ]);
        expect(
          yield* sql`SELECT entity_id, before ->> 'work_id' AS work_id, after FROM change_records
                        WHERE change_id = ${String(deleted.change_id)} AND entity_type = 'vehicle_fact_source'
                        ORDER BY entity_id`,
        ).toEqual([
          { entity_id: "installation", work_id: "shop", after: null },
          { entity_id: "renewal", work_id: "shop", after: null },
        ]);
        const restored = yield* call(undo, { change_id: deleted.change_id });
        expect(restored.refused).toBeUndefined();
        expect(yield* sources).toEqual(before);
        expect(
          yield* sql`SELECT work_id FROM work_items WHERE item_id = 'car' ORDER BY work_id`,
        ).toEqual([{ work_id: "shared" }, { work_id: "shop" }]);
        expect(yield* sql`PRAGMA foreign_key_check`).toEqual([]);
        expect((yield* call(undo, { change_id: restored.change_id })).refused).toBeUndefined();
        expect(yield* sources).toEqual([]);
        expect(yield* sql`PRAGMA foreign_key_check`).toEqual([]);
      }).pipe(Effect.provide(TestDatabase)),
  );
}

it.effect(
  "a new source between the Work deletion check and the batch wins even without foreign keys",
  () =>
    Effect.gen(function* () {
      yield* car;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = OFF`;
      const batch = yield* AtomicBatch;
      const writer = yield* Write.pipe(Effect.provide(Write.layer("test")));
      const source = insertRow(
        sql,
        { type: "vehicle_fact_source", id: "current", name: "part:tires" },
        { item_id: "car", work_id: "shop", fact: "part:tires" },
      );
      const result = yield* call(deleteRecord, { type: "work", id: "shop" }).pipe(
        Effect.provideService(AtomicBatch, {
          run: (statements) => Effect.andThen(writer.run([source]), batch.run(statements)),
        }),
      );
      expect(result.refused).toContain("Nothing was deleted");
      const changes = yield* sql<{ id: string; tool: string }>`SELECT id, tool FROM changes`;
      expect(changes.map(({ tool }) => tool)).toEqual(["test"]);
      expect(result.refused).toContain(changes[0]!.id);
      expect(yield* sql`SELECT work_id FROM vehicle_fact_sources`).toEqual([{ work_id: "shop" }]);
      expect(yield* sql`PRAGMA foreign_key_check`).toEqual([]);
    }).pipe(Effect.provide(TestDatabase)),
);
