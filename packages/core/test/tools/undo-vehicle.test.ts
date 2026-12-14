import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { undo } from "../../src/tools/undo.ts";
import { Write, type Step } from "../../src/write.ts";
import { answer, callAsClient } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

// Use the normal batch and snapshots, without relying on any particular writer.
const change = (...steps: Step[]) =>
  Effect.flatMap(Write, (write) => write.run(steps)).pipe(Effect.provide(Write.layer("example")));

const undoing = (change_id: string) =>
  callAsClient(undo, { change_id }).pipe(Effect.map(answer<{ change_id: string }>));

const tires = (model: string) => ({ name: "Tires", model, data: { ratings: [1, 2] } });
const installed = (model: string) => ({
  vehicle_service: {
    services: [
      { slug: "inspection" },
      // The Part's slug, not the service's, identifies the fact. Key order differs on the Item.
      {
        slug: "installation",
        installed_part: { slug: "tires", model, name: "Tires", data: { ratings: [1, 2] } },
      },
    ],
    registration_expires: "2027-06",
  },
});

const vehicle = (model: string) => ({
  parts: { tires: tires(model) },
  registration_expires: "2027-06",
});

const car = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO items (id, name, data) VALUES ('car', 'Coupe', ${JSON.stringify(vehicle("A"))})`;
  yield* sql`INSERT INTO work (id, kind, title, data) VALUES ('first', 'maintenance', 'First set', ${JSON.stringify(installed("A"))})`;
  yield* sql`INSERT INTO work_items VALUES ('first', 'car')`;
  return sql;
});

const sourcing = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* change({
    type: "vehicle_fact_source",
    id: "tires",
    statement: sql`INSERT INTO vehicle_fact_sources (id, item_id, work_id, fact)
                   VALUES ('tires', 'car', 'first', 'part:tires')`,
  });
});

const replacement = Effect.gen(function* () {
  const sql = yield* car;
  yield* sourcing;
  yield* sql`INSERT INTO vehicle_fact_sources (id, item_id, work_id, fact)
             VALUES ('renewal', 'car', 'first', 'registration_expires')`;
  return yield* change(
    {
      type: "work",
      id: "second",
      statement: sql`INSERT INTO work (id, kind, title, data)
      VALUES ('second', 'maintenance', 'New set', ${JSON.stringify(installed("B"))})`,
    },
    { type: "work", id: "second", statement: sql`INSERT INTO work_items VALUES ('second', 'car')` },
    {
      type: "item",
      id: "car",
      statement: sql`UPDATE items SET data = ${JSON.stringify(vehicle("B"))} WHERE id = 'car'`,
    },
    {
      type: "vehicle_fact_source",
      id: "tires",
      statement: sql`UPDATE vehicle_fact_sources SET work_id = 'second' WHERE id = 'tires'`,
    },
  );
});

it.effect(
  "undoing a replacement checks today's older Work, not just the replacement's snapshots",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const replaced = yield* replacement;
      const correction = yield* change({
        type: "work",
        id: "first",
        statement: sql`UPDATE work SET data = ${JSON.stringify(installed("Corrected"))} WHERE id = 'first'`,
      });
      const renamed = yield* change({
        type: "work",
        id: "first",
        statement: sql`UPDATE work SET title = 'First set of tires',
          data = json_set(data, '$.vehicle_service.services[0].description', 'Safety inspection')
          WHERE id = 'first'`,
      });

      const { refused } = yield* undoing(replaced);
      expect(refused).toContain("part:tires");
      expect(refused).toContain("First set of tires");
      expect(refused).toContain(correction);
      expect(refused).not.toContain(renamed);
      expect(refused).not.toContain("registration_expires");
      expect(yield* sql`SELECT count(*) AS total FROM changes`).toEqual([{ total: 4 }]);
      expect(yield* sql`SELECT title FROM work WHERE id = 'second'`).toEqual([
        { title: "New set" },
      ]);
      expect(yield* sql`SELECT data FROM items`).toEqual([{ data: JSON.stringify(vehicle("B")) }]);

      expect((yield* undoing(renamed)).change_id).toBeDefined();
      expect((yield* undoing(replaced)).refused).toContain(correction);
      expect((yield* undoing(correction)).change_id).toBeDefined();
      const undone = yield* undoing(replaced);
      expect(undone.change_id).toBeDefined();
      expect(yield* sql`SELECT work_id FROM vehicle_fact_sources`).toEqual([
        { work_id: "first" },
        { work_id: "first" },
      ]);
      expect(yield* sql`SELECT data FROM items`).toEqual([{ data: JSON.stringify(vehicle("A")) }]);
      expect((yield* undoing(undone.change_id!)).change_id).toBeDefined();
      expect(yield* sql`SELECT id, work_id FROM vehicle_fact_sources ORDER BY id`).toEqual([
        { id: "renewal", work_id: "first" },
        { id: "tires", work_id: "second" },
      ]);
      expect(yield* sql`SELECT data FROM items`).toEqual([{ data: JSON.stringify(vehicle("B")) }]);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("undoing a historical correction now conflicts with the live source and Item", () =>
  Effect.gen(function* () {
    const sql = yield* car;
    yield* sql`UPDATE work SET data = json_set(data, '$.vehicle_service.services[1].installed_part.data.ratings', json('[2,1]'))`;
    const correction = yield* change({
      type: "work",
      id: "first",
      statement: sql`UPDATE work SET data = ${JSON.stringify(installed("A"))}`,
    });
    const sourced = yield* sourcing;
    const { refused } = yield* undoing(correction);
    expect(refused).toContain("part:tires");
    expect(refused).toContain("First set");
    expect(refused).toContain(sourced);
    const removed = yield* undoing(sourced);
    expect((yield* undoing(correction)).change_id).toBeDefined();
    expect((yield* undoing(removed.change_id!)).refused).toContain("part:tires");
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "undo cannot return a sourced Item to a Fixture, but can restore unsourced legacy data",
  () =>
    Effect.gen(function* () {
      const sql = yield* car;
      yield* sql`INSERT INTO properties (id, name, tenure) VALUES ('home', 'Maple Street', 'own')`;
      yield* sql`UPDATE items SET scope = 'fixture', property_id = 'home'`;
      const moved = yield* change({
        type: "item",
        id: "car",
        statement: sql`UPDATE items SET scope = 'belonging'`,
      });
      const sourced = yield* sourcing;
      const { refused } = yield* undoing(moved);
      expect(refused).toContain("Belonging");
      expect(refused).toContain("First set");
      expect((yield* undoing(sourced)).change_id).toBeDefined();
      expect((yield* undoing(moved)).change_id).toBeDefined();
      expect(yield* sql`SELECT scope, data FROM items`).toEqual([
        { scope: "fixture", data: JSON.stringify(vehicle("A")) },
      ]);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("undo checks an Item's earlier registration expiry against untouched Work", () =>
  Effect.gen(function* () {
    const sql = yield* car;
    yield* sql`UPDATE items SET data = json_set(data, '$.registration_expires', '2027')`;
    const corrected = yield* change({
      type: "item",
      id: "car",
      statement: sql`UPDATE items SET data = ${JSON.stringify(vehicle("A"))}`,
    });
    yield* sql`INSERT INTO vehicle_fact_sources (id, item_id, work_id, fact)
               VALUES ('renewal', 'car', 'first', 'registration_expires')`;
    expect((yield* undoing(corrected)).refused).toContain("registration_expires");
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a restored Work link set must name just the sourced vehicle", () =>
  Effect.gen(function* () {
    const sql = yield* car;
    yield* sql`INSERT INTO items (id, name) VALUES ('other', 'Sedan')`;
    yield* sql`INSERT INTO work_items VALUES ('first', 'other')`;
    const unshared = yield* change({
      type: "work",
      id: "first",
      statement: sql`DELETE FROM work_items WHERE item_id = 'other'`,
    });
    yield* sourcing;
    expect((yield* undoing(unshared)).refused).toContain("part:tires");
    expect(yield* sql`SELECT item_id FROM work_items`).toEqual([{ item_id: "car" }]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("undoing a source removal checks its Work still exists and still has the Part", () =>
  Effect.gen(function* () {
    const sql = yield* car;
    const removed = yield* undoing(yield* sourcing);
    yield* sql`UPDATE work SET data = '{}'`;
    expect((yield* undoing(removed.change_id!)).refused).toContain("part:tires");
    const deleted = yield* change({
      type: "work",
      id: "first",
      statement: sql`DELETE FROM work WHERE id = 'first'`,
    });
    const { refused } = yield* undoing(removed.change_id!);
    expect(refused).toContain('Work with the id "first"');
    expect(refused).toContain(deleted);
    expect(yield* sql`SELECT * FROM vehicle_fact_sources`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("an old unsourced Item can be restored despite a missing source Work elsewhere", () =>
  Effect.gen(function* () {
    const sql = yield* car;
    yield* sql`INSERT INTO items (id, name) VALUES ('other', 'Sedan')`;
    const edited = yield* change({
      type: "item",
      id: "other",
      statement: sql`UPDATE items SET data = ${JSON.stringify(vehicle("A"))} WHERE id = 'other'`,
    });
    const renamed = yield* change({
      type: "item",
      id: "car",
      statement: sql`UPDATE items SET name = 'Red coupe' WHERE id = 'car'`,
    });
    yield* sourcing;
    yield* sql`PRAGMA foreign_keys = OFF`;
    yield* sql`DELETE FROM work WHERE id = 'first'`;
    expect((yield* undoing(renamed)).refused).toContain("part:tires");
    expect((yield* undoing(edited)).change_id).toBeDefined();
    expect(yield* sql`SELECT data FROM items WHERE id = 'other'`).toEqual([{ data: "{}" }]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("the same Item and fact cannot regain a second source even for identical Parts", () =>
  Effect.gen(function* () {
    const sql = yield* car;
    const removed = yield* undoing(yield* sourcing);
    yield* sql`INSERT INTO vehicle_fact_sources (id, item_id, work_id, fact)
               VALUES ('newer', 'car', 'first', 'part:tires')`;
    const { refused } = yield* undoing(removed.change_id!);
    expect(refused).toContain("part:tires");
    expect(refused).toContain("newer");
    expect(refused).toContain("Undo the Change that established the newer source");
    expect(refused).not.toContain("Rename");
    expect(yield* sql`SELECT id FROM vehicle_fact_sources`).toEqual([{ id: "newer" }]);
  }).pipe(Effect.provide(TestDatabase)),
);
