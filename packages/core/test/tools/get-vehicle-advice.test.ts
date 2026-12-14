import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient, Statement } from "effect/sql";
import { getVehicle } from "../../src/tools/get-vehicle.ts";
import { logVehicleService } from "../../src/tools/log-vehicle-service.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

const vehicle = "car";
const garage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO items (id, name) VALUES ('car','Comet'), ('other','Comet')`;
  return sql;
});
const visit = (fields: object) =>
  callAsClient(logVehicleService, {
    vehicle,
    title: "Shop visit",
    kind: "maintenance",
    ...fields,
  }).pipe(Effect.map(answer));
const read = (fields = {}) =>
  callAsClient(getVehicle, { vehicle, section: "advice", ...fields }).pipe(Effect.map(answer));
const reverse = (change_id: unknown) => callAsClient(undo, { change_id }).pipe(Effect.map(answer));
const workId = (save: Record<string, unknown>) => (save.record as { id: string }).id;
const oil = {
  service: "oil-change",
  description: "  Change at 53,250 or in March.\nWhichever comes first. ",
  next_due: "2026-03",
  at_miles: 53250,
  whichever_first: true,
};
const rotation = { service: "tire-rotation", description: "Rotate in 5k", in_miles: 5000 };

it.effect(
  "advice retains the exact conditions and never claims a recommended service was done",
  () =>
    Effect.gen(function* () {
      const sql = yield* garage;
      const recommendations = [
        oil,
        rotation,
        { service: "filter", description: "New cabin filter", declined: true },
        { service: "front-brakes", description: "Check front pads" },
        { description: "Watch the noise" },
      ];
      const recap = {
        date: "2025-12",
        vendor: "Hill Garage",
        odometer_miles: 48250,
        recommendations,
        idempotency_key: "shop",
      };
      const saved = yield* visit(recap);
      const id = workId(saved);
      expect(saved.record).toHaveProperty("data", {
        odometer_miles: 48250,
        vehicle_service: { purpose: "service", services: [], recommendations },
      });
      expect(saved.updated).toEqual([]);
      expect(yield* visit(recap)).toMatchObject({ replayed: true, change_id: saved.change_id });
      expect((yield* visit({ ...recap, recommendations: [] })).refused).toContain(
        "idempotency_key",
      );
      yield* visit({
        date: "2026-01",
        services: [{ slug: "rear-brakes" }],
        title: "front-brakes",
        odometer_miles: 51000,
      });
      yield* visit({ vehicle: "other", date: "2026", services: [{ slug: "front-brakes" }] });
      expect(yield* read({ section: "history", service: "oil-change" })).toMatchObject({
        work_count: 0,
      });
      const original = yield* read();
      expect(original).toMatchObject({
        advice: [
          { ...oil, work_id: id, vendor: recap.vendor, status: "open", recommendation_index: 0 },
          { ...rotation, baseline_miles: 48250, threshold_miles: 53250, status: "open" },
          { ...recommendations[2], status: "open" },
          { ...recommendations[3], status: "open" },
          {
            ...recommendations[4],
            status: "uncertain",
            uncertainty: expect.stringMatching(/slug/),
          },
        ],
      });
      expect(original).not.toHaveProperty("next_offset");
      expect(yield* sql`SELECT count(*) AS n FROM changes`).toEqual([{ n: 3 }]);
      const corrected = yield* visit({ id, services: [{ slug: "check" }], recommendations: null });
      expect(corrected.record).toHaveProperty(
        "data.vehicle_service.recommendations",
        recommendations,
      );
      const cleared = yield* visit({ id, recommendations: [] });
      expect((yield* read()).advice).toEqual([]);
      yield* reverse(cleared.change_id);
      expect(yield* read()).toEqual(original);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("only a strictly later match counts, across pages, backfill, corrections and undo", () =>
  Effect.gen(function* () {
    yield* garage;
    const first = yield* visit({ date: "2025-05", recommendations: [oil] });
    const later = yield* visit({
      date: "2026",
      recommendations: [oil, ...Array.from({ length: 5 }, () => rotation)],
    });
    const original = {
      work_id: workId(first),
      status: "superseded",
      matches: [{ work_id: workId(later), outcome: "superseded" }],
    };
    let reads = 0;
    const page = yield* read().pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        reads++;
        return Effect.succeed(statement);
      }),
    );
    expect(reads).toBe(2);
    expect(page.advice).toHaveLength(5);
    expect(page.next_offset).toBe(5);
    expect((yield* read({ offset: page.next_offset })).advice).toMatchObject([
      { recommendation_index: 5 },
      original,
    ]);
    const filter = { service: oil.service };
    const performed = yield* visit({
      date: "2025-06",
      services: [{ slug: oil.service }],
      recommendations: [oil],
    });
    const after = yield* read(filter);
    expect(after.advice).toMatchObject([
      { work_id: workId(later), status: "open" },
      { work_id: workId(performed), status: "superseded" },
      {
        work_id: workId(first),
        status: "satisfied",
        matches: [{ work_id: workId(performed), outcome: "satisfied" }, { outcome: "superseded" }],
      },
    ]);
    const edit = yield* visit({ id: workId(performed), date: "2025-04" });
    expect((yield* read(filter)).advice).toMatchObject([{}, original, { status: "superseded" }]);
    yield* reverse(edit.change_id);
    expect(yield* read(filter)).toEqual(after);
    yield* reverse(performed.change_id);
    expect((yield* read(filter)).advice).toMatchObject([{}, original]);
    yield* reverse(later.change_id);
    for (const [date, outcome] of [
      ["2025", "overlap"],
      ["2025-05-10", "overlap"],
      ["2025-05", "overlap"],
      [null, "undated"],
    ]) {
      const ambiguous = yield* visit({ date, services: [{ slug: oil.service }] });
      expect((yield* read(filter)).advice).toMatchObject([
        { status: "uncertain", matches: [{ work_id: workId(ambiguous), outcome }] },
      ]);
      yield* reverse(ambiguous.change_id);
    }
    const fresh = yield* visit({
      date: "2025-06",
      services: [{ slug: oil.service }],
      recommendations: [oil],
    });
    expect((yield* read(filter)).advice).toMatchObject([
      { work_id: workId(fresh), status: "open" },
      { status: "satisfied" },
    ]);
    yield* reverse(fresh.change_id);
    yield* visit({ date: "2025-06-01", services: [{ slug: oil.service }] });
    yield* visit({ date: "2025-06", recommendations: [oil] });
    expect((yield* read(filter)).advice).toMatchObject([
      { status: "uncertain", matches: [{ outcome: "overlap" }] },
      { status: "uncertain", uncertainty: expect.stringMatching(/order/) },
    ]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("same-day advice from a separate visit cannot be ordered by Work id", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    const first = yield* visit({ date: "2024", recommendations: [oil] });
    const recap = (performed: boolean) =>
      JSON.stringify({
        vehicle_service: {
          services: performed ? [{ slug: oil.service }] : [],
          recommendations: [oil],
        },
      });
    yield* sql`INSERT INTO work (id, title, kind, date) VALUES
      ('a', 'First shop', 'maintenance', '2025-01-01'),
      ('b', 'Second shop', 'maintenance', '2025-01-01')`;
    yield* sql`INSERT INTO work_items VALUES ('a','car'), ('b','car')`;
    for (const performed of ["a", "b"]) {
      yield* sql`UPDATE work SET data = CASE WHEN id = ${performed} THEN ${recap(true)} ELSE ${recap(false)} END
        WHERE id IN ('a','b')`;
      expect((yield* read({ service: oil.service })).advice).toMatchObject([
        {},
        {},
        {
          work_id: workId(first),
          status: "uncertain",
          uncertainty: expect.stringMatching(/order/),
        },
      ]);
    }
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "only the exact sourced Part supplies terms, even on a visit with two installations",
  () =>
    Effect.gen(function* () {
      const sql = yield* garage;
      const installed_part = { slug: "tires", name: "Snow tires", data: { serial: "PRIVATE" } };
      const benefits = Array.from({ length: 50 }, (_, i) => ({
        service: "check",
        description: `Term ${i}`,
      }));
      const mount = { slug: "mount", installed_part, benefits };
      const other = {
        slug: "starter",
        installed_part: { slug: "battery", name: "Starter" },
        benefits: [{ service: "check", description: "Battery check" }],
      };
      const first = yield* visit({ date: "2023", services: [mount, other] });
      const id = workId(first);
      const last = yield* read({ offset: 49 });
      expect(last.advice).toMatchObject([
        { ...benefits[49], part_slug: "tires", benefit_index: 49 },
        { ...other.benefits[0], part_slug: "battery" },
      ]);
      const [item] = yield* sql`SELECT data FROM items WHERE id = 'car'`;
      expect(item.data).not.toContain("benefits");
      const corrected = yield* visit({ id, services: [{ ...mount, benefits: [] }, other] });
      expect(corrected.updated).toMatchObject([{ type: "work", id }]);
      expect((yield* read()).advice).toMatchObject([{ part_slug: "battery" }]);
      yield* reverse(corrected.change_id);
      expect(yield* read({ offset: 49 })).toEqual(last);
      const replacement = yield* visit({
        date: "2024",
        services: [{ slug: "mount", installed_part }],
      });
      expect((yield* read()).advice).toMatchObject([{ part_slug: "battery" }]);
      const history = yield* read({ section: "history" });
      expect(history.work).toMatchObject([
        { id: workId(replacement) },
        { id, services: [{ benefits }, other] },
      ]);
      expect(JSON.stringify(history)).not.toContain("PRIVATE");
      yield* reverse(replacement.change_id);
      expect(yield* read({ offset: 49 })).toEqual(last);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "a relative interval stays on the Work that supplied it, even without a usable reading",
  () =>
    Effect.gen(function* () {
      const sql = yield* garage;
      const saved = yield* visit({ date: "2024", recommendations: [rotation] });
      yield* visit({ date: "2025", odometer_miles: 78000 });
      const [tip] = (yield* read()).advice as object[];
      expect(tip).toMatchObject({ ...rotation, mileage_issue: expect.stringMatching(/mileage/) });
      expect(tip).not.toHaveProperty("threshold_miles");
      const id = workId(saved);
      const corrected = yield* visit({ id, odometer_miles: 0 });
      expect((yield* read()).advice).toMatchObject([{ baseline_miles: 0, threshold_miles: 5000 }]);
      yield* reverse(corrected.change_id);
      expect((yield* read()).advice).toEqual([tip]);
      yield* sql`UPDATE work SET data = json_set(data, '$.odometer', 20000, '$.odometer_unit', 'mi') WHERE id = ${id}`;
      expect((yield* read()).advice).toMatchObject([
        { baseline_miles: 20000, threshold_miles: 25000 },
      ]);
      yield* sql`UPDATE work SET data = json_set(data, '$.odometer_miles', 20001) WHERE id = ${id}`;
      expect((yield* read()).advice).toMatchObject([
        { mileage_issue: expect.stringMatching(/conflict/i) },
      ]);
      yield* sql`UPDATE work SET data = json_remove(data, '$.odometer_miles', '$.odometer_unit') WHERE id = ${id}`;
      expect((yield* read()).advice).toMatchObject([
        { mileage_issue: expect.stringMatching(/unit/i) },
      ]);
      yield* sql`UPDATE work SET data = json_set(data, '$.odometer_unit', 'miles') WHERE id = ${id}`;
      yield* sql`INSERT INTO work_items VALUES (${id}, 'other')`;
      for (const car of [vehicle, "other"]) {
        const [shared] = (yield* read({ vehicle: car })).advice as object[];
        expect(shared).toMatchObject({
          status: "uncertain",
          mileage_issue: expect.stringMatching(/shared/i),
        });
        expect(shared).not.toHaveProperty("threshold_miles");
      }
    }).pipe(Effect.provide(TestDatabase)),
);
