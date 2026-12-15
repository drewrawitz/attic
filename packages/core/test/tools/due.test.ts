import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Layer } from "effect";
import { SqlClient, Statement } from "effect/sql";
import { TestClock } from "effect/testing";
import { due } from "../../src/tools/due.ts";
import { logVehicleService } from "../../src/tools/log-vehicle-service.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient, todayIs } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

const asking = (input: unknown = {}) => callAsClient(due, input).pipe(Effect.map(answer));

it.effect("due accepts zero or more whole days and needs no Property", () =>
  Effect.gen(function* () {
    yield* todayIs("2028-02-01");
    expect(yield* asking()).toEqual({
      today: "2028-02-01",
      through: "2028-03-02",
      schedules: [],
      deadlines: [],
      hints: [],
    });
    expect((yield* asking({ days: 90 })).through).toBe("2028-05-01");
    for (const days of [-1, 1.5, "30", Infinity]) {
      expect((yield* asking({ days })).refused).toContain("days");
    }
    expect((yield* asking({ property: "Oak Lane" })).refused).toContain("The fields are: days.");
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a zero-day window changes at local midnight, even when UTC is already tomorrow", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO properties (id, name, end_on, data) VALUES
      ('oak', 'Oak Lane', '2026-10', '{"lease_until":"2026-10"}')`;
    yield* sql`INSERT INTO items (id, name, data) VALUES
      ('car', 'Wagon', '{"registration_expires":"2026-11-01","return_until":"2026-10-31"}')`;
    yield* sql`INSERT INTO maintenance_schedules (id, item_id, title, interval_days, next_due_on)
      VALUES ('oil', 'car', 'Change oil', 180, '2026-10-31')`;
    const local = Layer.orDie(DateTime.layerCurrentZoneNamed("America/New_York"));
    const now = asking({ days: 0 }).pipe(Effect.provide(local));
    const car = { type: "item", id: "car", name: "Wagon" };
    const oil = {
      type: "schedule",
      id: "oil",
      name: "Change oil",
      targets: [car],
      reason: "next_due_on",
      date: "2026-10-31",
    };

    yield* TestClock.setTime(Date.parse("2026-11-01T03:59:59Z"));
    expect(yield* now).toEqual({
      today: "2026-10-31",
      through: "2026-10-31",
      schedules: [{ ...oil, overdue: false }],
      deadlines: [
        {
          type: "property",
          id: "oak",
          name: "Oak Lane",
          reason: "lease_until",
          date: "2026-10",
          approximate: true,
        },
        { ...car, reason: "return_until", date: "2026-10-31" },
      ],
      hints: [],
    });
    yield* TestClock.adjust("1 second");
    expect(yield* now).toEqual({
      today: "2026-11-01",
      through: "2026-11-01",
      schedules: [{ ...oil, overdue: true }],
      deadlines: [{ ...car, reason: "registration_expires", date: "2026-11-01" }],
      hints: [],
    });
    expect((yield* asking({ days: 1 }).pipe(Effect.provide(local))).through).toBe("2026-11-02");
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("includes the last day and overlapping months and years, never expired windows", () =>
  Effect.gen(function* () {
    yield* todayIs("2026-05-12");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO properties (id, name, data) VALUES
      ('oak', 'Oak Lane', '{"lease_until":"2026-06"}'),
      ('elm', 'Elm Court', '{"lease_until":"2026-06-12"}')`;
    yield* sql`INSERT INTO items (id, name, property_id, data) VALUES
      ('phone', 'Phone', 'elm', '{"warranty_until":"2026","applecare_add_until":"2026-06-11","return_until":"2026-05-12"}'),
      ('watch', 'Watch', 'oak', '{"warranty_until":"2026-04","return_until":"2026-05-11","applecare_add_until":"2026-07"}')`;
    yield* sql`INSERT INTO maintenance_schedules (id, property_id, title, interval_days, next_due_on, active) VALUES
      ('first', 'elm', 'Inspect roof', 90, '2026-05-12', 1),
      ('last', 'oak', 'Inspect roof', 90, '2026-06-11', 1),
      ('later', 'oak', 'Clean gutters', 90, '2026-06-12', 1),
      ('paused', 'elm', 'Clean gutters', 90, '2026-04-01', 0)`;
    const oak = { type: "property", id: "oak", name: "Oak Lane" };
    const elm = { type: "property", id: "elm", name: "Elm Court" };
    const phone = { type: "item", id: "phone", name: "Phone" };
    const roof = { type: "schedule", name: "Inspect roof", reason: "next_due_on", overdue: false };
    yield* sql`PRAGMA query_only = ON`;
    expect(yield* asking()).toEqual({
      today: "2026-05-12",
      through: "2026-06-11",
      schedules: [
        { ...roof, id: "first", date: "2026-05-12", targets: [elm] },
        { ...roof, id: "last", date: "2026-06-11", targets: [oak] },
      ],
      deadlines: [
        { ...phone, reason: "warranty_until", date: "2026", approximate: true },
        { ...phone, reason: "return_until", date: "2026-05-12" },
        { ...oak, reason: "lease_until", date: "2026-06", approximate: true },
        { ...phone, reason: "applecare_add_until", date: "2026-06-11" },
      ],
      hints: [],
    });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "keeps each Part and each Work report, even if dates agree or conflict with a Schedule",
  () =>
    Effect.gen(function* () {
      yield* todayIs("2026-05-12");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO properties (id, name, end_on) VALUES ('old', 'Hill Road', '2024')`;
      yield* sql`INSERT INTO items (id, name, property_id, status, data) VALUES
      ('unit', 'Purifier', 'old', 'listed', '{"parts":{"front":{"next_due":"2026-05"},"rear":{"next_due":"2026-05"},"motor":{"next_due":"2026-06-12"}}}'),
      ('fan', 'Fan', NULL, 'active', '{}')`;
      yield* sql`INSERT INTO maintenance_schedules (id, item_id, title, interval_days, next_due_on)
      VALUES ('filters', 'unit', 'Filters', 60, '2026-06-11')`;
      yield* sql`INSERT INTO work (id, property_id, schedule_id, kind, title, data) VALUES
      ('a', 'old', 'filters', 'maintenance', 'Cleaned', '{"next_due":"2026-06-11"}'),
      ('b', 'old', NULL, 'maintenance', 'Cleaned', '{"next_due":"2026-05-11"}'),
      ('c', 'old', NULL, 'maintenance', 'Cleaned', '{"next_due":"2026-06-12"}')`;
      yield* sql`INSERT INTO work_items (work_id, item_id) VALUES
      ('a', 'unit'), ('a', 'fan'), ('b', 'unit'), ('c', 'unit')`;
      const unit = { type: "item", id: "unit", name: "Purifier" };
      const fan = { type: "item", id: "fan", name: "Fan" };
      const part = { ...unit, reason: "next_due", date: "2026-05", approximate: true };
      const work = { type: "work", name: "Cleaned", reason: "next_due" };
      const result = yield* asking();
      expect(result.schedules).toMatchObject([{ id: "filters", targets: [unit] }]);
      expect(result.hints).toEqual([
        { ...part, part_slug: "front" },
        { ...part, part_slug: "rear" },
        { ...work, id: "b", date: "2026-05-11", targets: [unit] },
        { ...work, id: "a", date: "2026-06-11", targets: [fan, unit] },
      ]);
      yield* sql`UPDATE items SET property_id = NULL WHERE id = 'unit'`;
      expect(yield* asking()).toEqual(result);
    }).pipe(Effect.provide(TestDatabase)),
);

const visit = (fields: object) =>
  callAsClient(logVehicleService, {
    vehicle: "car",
    title: "Inspection",
    kind: "inspection",
    date: "2026-04",
    ...fields,
  }).pipe(Effect.map(answer));

it.effect("only explicit shop dates through the local horizon are hints, once per suggestion", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO items (id, name) VALUES ('car', 'Wagon')`;
    const oil = {
      description: "Oil by June or 53,250 miles",
      service: "oil-change",
      at_miles: 53250,
      whichever_first: true,
    };
    const filter = { description: "Replace filter", service: "filter", declined: true };
    const saved = yield* visit({
      recommendations: [
        { ...oil, next_due: "2026-06" },
        { description: "Rotate tires", service: "rotation", in_miles: 5000 },
        { description: "Next time, around 2026-05-20" },
        { ...filter, next_due: "2026-06" },
        { next_due: "2026-06", ...oil },
        { description: "Check belts", service: "belts", next_due: "2026-05-12" },
        { description: "Check noise", next_due: "2026-06-11", in_miles: 1000 },
        { description: "Check paint", next_due: "2026-06-12" },
        { description: "Check pads", service: "pads", next_due: "2026-05-11" },
      ],
    });
    const id = (saved.record as { id: string }).id;
    const source = {
      type: "work",
      id,
      name: "Inspection",
      reason: "next_due",
      work_date: "2026-04",
      targets: [{ type: "item", id: "car", name: "Wagon" }],
      status: "open",
      matches: [],
    };
    const june = { ...source, date: "2026-06", approximate: true };
    const past = {
      ...source,
      date: "2026-05-11",
      recommendation_index: 8,
      description: "Check pads",
      service: "pads",
    };
    const today = {
      ...source,
      date: "2026-05-12",
      recommendation_index: 5,
      description: "Check belts",
      service: "belts",
    };
    yield* sql`PRAGMA query_only = ON`;
    yield* TestClock.setTime(Date.parse("2026-05-13T03:59:59Z"));
    const local = Layer.orDie(DateTime.layerCurrentZoneNamed("America/New_York"));
    expect((yield* asking({ days: 0 }).pipe(Effect.provide(local))).hints).toEqual([past, today]);
    let reads = 0;
    const result = yield* asking().pipe(
      Effect.provide(local),
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        reads++;
        return Effect.succeed(statement);
      }),
    );
    expect(reads).toBe(1);
    expect(result).toEqual({
      today: "2026-05-12",
      through: "2026-06-11",
      schedules: [],
      deadlines: [],
      hints: [
        past,
        today,
        { ...june, ...oil, recommendation_index: 0 },
        { ...june, ...filter, recommendation_index: 3 },
        {
          ...source,
          date: "2026-06-11",
          recommendation_index: 6,
          description: "Check noise",
          in_miles: 1000,
          status: "uncertain",
          uncertainty: "Missing service slug.",
        },
      ],
    });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("checks all visits on the right vehicle, including advice outside the horizon", () =>
  Effect.gen(function* () {
    yield* todayIs("2026-05-12");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO items (id, name) VALUES ('car', 'Wagon'), ('other', 'Wagon')`;
    const oil = { service: "oil", description: "Change oil", next_due: "2026-05" };
    const brakes = { service: "front-brakes", description: "Check fronts", next_due: "2026-05" };
    const first = yield* visit({ recommendations: [oil, brakes] });
    const second = yield* visit({
      date: "2026-04-15",
      recommendations: [{ ...oil, at_miles: 55000 }],
    });
    const a = (first.record as { id: string }).id;
    const b = (second.record as { id: string }).id;
    yield* visit({ vehicle: "other", date: "2026-05", services: [{ slug: "oil" }] });
    yield* visit({ date: "2026-05", services: [{ slug: "rear-brakes" }] });
    const initial = yield* asking();
    expect(initial.hints).toMatchObject([
      { id: a, status: "uncertain", matches: [{ work_id: b, outcome: "overlap" }] },
      { id: a, status: "open", service: "front-brakes" },
      { id: b, status: "uncertain", matches: [{ work_id: a, outcome: "overlap" }] },
    ]);
    const future = yield* visit({
      date: "2026-05-01",
      recommendations: [
        { ...oil, next_due: "2027" },
        ...Array.from({ length: 6 }, () => ({ description: "Next time" })),
      ],
    });
    expect((yield* asking()).hints).toMatchObject([{ id: a, service: "front-brakes" }]);
    const done = yield* visit({ date: "2026-05-02", services: [{ slug: "front-brakes" }] });
    expect((yield* asking()).hints).toEqual([]);
    yield* callAsClient(undo, { change_id: done.change_id });
    yield* callAsClient(undo, { change_id: future.change_id });
    expect(yield* asking()).toEqual(initial);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a shared report stays uncertain even if only one vehicle remains", () =>
  Effect.gen(function* () {
    yield* todayIs("2026-05-12");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO items (id, name) VALUES ('car', 'Coupe'), ('other', 'Van')`;
    const oil = { service: "oil", description: "Change oil", next_due: "2026-06" };
    const saved = yield* visit({ recommendations: [oil, { ...oil, in_miles: 5000 }] });
    const id = (saved.record as { id: string }).id;
    // Older Work may also carry a copy of the reported date at the top level.
    yield* sql`UPDATE work SET data = json_set(data, '$.next_due', '2026-06') WHERE id = ${id}`;
    yield* sql`INSERT INTO work_items VALUES (${id}, 'other')`;
    yield* visit({ date: "2026-05", services: [{ slug: "oil" }] });
    const hint = { id, status: "uncertain", uncertainty: "Shared Work." };
    const targets = [{ id: "car" }, { id: "other" }];
    expect((yield* asking()).hints).toMatchObject([
      { ...hint, targets, recommendation_index: 0 },
      { ...hint, targets, recommendation_index: 1, in_miles: 5000 },
    ]);
    yield* sql`UPDATE items SET status = 'sold' WHERE id = 'other'`;
    expect((yield* asking()).hints).toMatchObject([
      { ...hint, targets: [{ id: "car" }] },
      { ...hint, targets: [{ id: "car" }] },
    ]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("limits vehicle hints only after checking completions and duplicates", () =>
  Effect.gen(function* () {
    yield* todayIs("2026-05-12");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO items (id, name) VALUES ('car', 'Coupe')`;
    const recommendations = Array.from({ length: 50 }, (_, i) => ({
      description: `Check ${i}`,
      service: `check-${i}`,
      next_due: "2026-05",
    }));
    yield* visit({ recommendations });
    const last = { description: "Last", service: "last", next_due: "2026-06" };
    yield* visit({ recommendations: [last, last] });
    const result = yield* asking();
    expect(result.hints).toHaveLength(50);
    expect(result.note).toMatch(/50 of 51.*get_vehicle/);
    yield* visit({ date: "2026-05", services: [{ slug: "check-0" }] });
    const all = yield* asking();
    expect(all.hints).toHaveLength(50);
    expect(all.hints).toContainEqual(expect.objectContaining({ service: "last" }));
    expect(all).not.toHaveProperty("note");
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("an ended Property, its Fixtures and Gone Items drop out of all three lists", () =>
  Effect.gen(function* () {
    yield* todayIs("2026-05-12");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO properties (id, name, end_on, data) VALUES
      ('old', 'Old', '2026-05-11', '{"lease_until":"2026-06"}'), ('new', 'New', NULL, '{}')`;
    yield* sql`INSERT INTO items (id, name, property_id, scope, status) VALUES
      ('heater', 'Heater', 'old', 'fixture', 'active'), ('car', 'Car', 'new', 'belonging', 'sold')`;
    yield* sql`UPDATE items SET data = '{"warranty_until":"2026-05","parts":{"filter":{"next_due":"2026-05"}}}'`;
    yield* sql`INSERT INTO maintenance_schedules (id, property_id, item_id, title, interval_days, next_due_on) VALUES
      ('a', 'old', NULL, 'Roof', 90, '2026-05-01'), ('b', NULL, 'heater', 'Filter', 90, '2026-05-01'),
      ('c', NULL, 'car', 'Oil', 90, '2026-05-01')`;
    yield* sql`INSERT INTO work (id, property_id, schedule_id, title, kind, data) VALUES
      ('x', 'old', NULL, 'Roof', 'repair', '{"next_due":"2026-05"}'),
      ('y', 'new', 'c', 'Oil', 'maintenance', '{"next_due":"2026-05"}'),
      ('z', 'new', NULL, 'Filter', 'maintenance', '{"next_due":"2026-05"}')`;
    yield* sql`INSERT INTO work_items (work_id, item_id) VALUES ('z', 'heater')`;
    expect(yield* asking()).toMatchObject({ schedules: [], deadlines: [], hints: [] });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("ignores prose, impossible dates, malformed Parts and unrelated nested dates", () =>
  Effect.gen(function* () {
    yield* todayIs("2026-02-01");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO properties (id, name) VALUES ('p', 'Oak Lane')`;
    yield* sql`INSERT INTO items (id, name, data) VALUES
      ('a', 'A', '{"return_until":"2026-02-29","warranty_until":"2026-02-15 maybe","parts":{"a":"2026-02","b":{"next_due":2026}}}'),
      ('b', 'B', '{"parts":[{"next_due":"2026-02-05"}]}')`;
    yield* sql`INSERT INTO work (id, property_id, title, kind, data) VALUES
      ('a', 'p', 'Replace 2026-02-15', 'repair', '{"vehicle_service":{"registration_expires":"2026-02","recommendations":["soon",{"description":"Check","next_due":"2026-02-29"},{"description":"Check","next_due":2026}]}}'),
      ('b', 'p', 'Inspect', 'inspection', '{"next_due":"2026-02"}')`;
    yield* sql`INSERT INTO work_items VALUES ('a', 'a')`;
    expect(yield* asking()).toMatchObject({
      schedules: [],
      deadlines: [],
      hints: [
        {
          id: "b",
          type: "work",
          date: "2026-02",
          approximate: true,
          targets: [{ type: "property", id: "p" }],
        },
      ],
    });
  }).pipe(Effect.provide(TestDatabase)),
);
