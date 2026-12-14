import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { due } from "../../src/tools/due.ts";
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
      ('a', 'p', 'Replace 2026-02-15', 'repair', '{"vehicle_service":{"registration_expires":"2026-02"}}'),
      ('b', 'p', 'Inspect', 'inspection', '{"next_due":"2026-02"}')`;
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
