import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Tool } from "../../src/tool.ts";
import { getRecord } from "../../src/tools/get-record.ts";
import { logVehicleService } from "../../src/tools/log-vehicle-service.ts";
import { logWork } from "../../src/tools/log-work.ts";
import { search } from "../../src/tools/search.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

const call = (tool: Tool, input: unknown) => callAsClient(tool, input).pipe(Effect.map(answer));
const log = (input: unknown) => call(logVehicleService, input);
const vehicle = "car";
const service = { vehicle, kind: "maintenance", title: "Shop visit" };
const services = [
  { slug: "oil-change", description: "  Drain & refill\n  synthetic oil. " },
  { slug: "tire-rotation" },
  { slug: "front-brake-inspection" },
];
const garage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO properties (id, name) VALUES ('home', 'Oak Lane')`;
  yield* sql`INSERT INTO items (id, name, scope, property_id, data) VALUES
    ('car', 'Blue hatchback', 'belonging', 'home', '{"odometer_miles":12000}'),
    ('van', 'White van', 'belonging', 'home', '{}'),
    ('door', 'Garage door', 'fixture', 'home', '{}')`;
  return sql;
});

it.effect("three services share one off-site Work, Cost, Vendor and Change", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    const visit = {
      ...service,
      title: "Shpo visit",
      services,
      vendor: "Oak Auto",
      cost: 850,
      date: "2025-06-04",
      odometer_miles: 9500,
      note: "Keep the invoice.",
      idempotency_key: "shop",
    };
    const saved = yield* log(visit);
    const work = { type: "work", id: "id-0002" };
    const vehicle_service = { purpose: "service", services };
    expect(saved).toMatchObject({
      created: [{ type: "vendor", name: visit.vendor }, work, { type: "note" }],
      updated: [],
      record: {
        ...work,
        property_id: null,
        items: [{ id: vehicle }],
        spaces: [],
        cost: 850,
        vendor: visit.vendor,
        notes: [{ body: visit.note }],
        data: { odometer_miles: 9500, vehicle_service },
        changes: [{ id: saved.change_id, tool: "log_vehicle_service" }],
      },
    });
    expect(yield* call(getRecord, work)).toEqual(saved.record);
    for (const { slug } of services) {
      expect((yield* call(search, { words: slug })).results).toMatchObject([work]);
    }
    expect(yield* log(visit)).toMatchObject({ replayed: true, change_id: saved.change_id });
    expect(yield* sql`SELECT cost_cents FROM work`).toEqual([{ cost_cents: 85000 }]);
    expect(yield* sql`SELECT tool FROM changes`).toEqual([{ tool: "log_vehicle_service" }]);
    expect(yield* sql`SELECT entity_type FROM change_records WHERE entity_type = 'item'`).toEqual(
      [],
    );

    const correction = {
      vehicle,
      id: work.id,
      title: service.title,
      odometer_miles: 9500.5,
      date: null,
      services: null,
      idempotency_key: "typo",
    };
    const corrected = yield* log(correction);
    expect(corrected).toMatchObject({
      created: [],
      updated: [work],
      record: {
        title: service.title,
        date: visit.date,
        cost: 850,
        data: { odometer_miles: 9500.5, vehicle_service },
      },
    });
    expect(yield* log(correction)).toMatchObject({
      replayed: true,
      change_id: corrected.change_id,
    });
    yield* call(undo, { change_id: corrected.change_id });
    expect(yield* call(getRecord, work)).toMatchObject({
      title: visit.title,
      data: { odometer_miles: 9500, vehicle_service },
    });
    expect((yield* call(undo, { change_id: saved.change_id })).taken_out).toHaveLength(3);
    for (const input of [visit, correction]) {
      expect(yield* log(input)).toMatchObject({ replayed: true, work_id: work.id });
    }
    expect(yield* sql`SELECT * FROM work`).toEqual([]);
    expect(yield* sql`SELECT * FROM vendors`).toEqual([]);
    expect(yield* sql`SELECT data FROM items WHERE id = 'car'`).toEqual([
      { data: '{"odometer_miles":12000}' },
    ]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("each visit stands alone, without a default date or mileage", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    yield* sql`UPDATE properties SET end_on = '1969'`;
    const bare = yield* log(service);
    expect(bare.record).toMatchObject({ date: null, property_id: null, diy: 0 });
    const empty = { vehicle_service: { purpose: "service", services: [] } };
    expect(bare.record).toHaveProperty("data", empty);
    const visit = { ...service, date: "2025-06-04" };
    const first = yield* log(visit);
    const next = yield* log(visit);
    expect(first.record).toHaveProperty("data", empty);
    expect(next.record).toHaveProperty("data", empty);
    expect(first.change_id).not.toEqual(next.change_id);
    expect(yield* sql`SELECT id FROM work WHERE date = ${visit.date}`).toHaveLength(2);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("purpose is independent of kind and only a supplied list replaces services", () =>
  Effect.gen(function* () {
    yield* garage;
    const first = yield* log({
      ...service,
      kind: "inspection",
      purpose: "paperwork",
      services,
      description: "Renewal inspection",
      vendor: "Oak Auto",
      cost: 40.25,
    });
    const piece = { vehicle, id: "id-0002" };
    expect(first.record).toMatchObject({
      id: piece.id,
      kind: "inspection",
      data: { vehicle_service: { purpose: "paperwork", services } },
    });
    const replacement = [{ slug: "emissions-test" }];
    const updated = yield* log({
      ...piece,
      purpose: null,
      services: replacement,
      clear: ["description", "cost", "vendor"],
      diy: true,
    });
    expect(updated.record).toMatchObject({
      description: null,
      cost: null,
      vendor: null,
      diy: 1,
      data: { vehicle_service: { purpose: "paperwork", services: replacement } },
    });
    expect((yield* log({ ...piece, services: [], purpose: "service" })).record).toHaveProperty(
      "data.vehicle_service",
      { purpose: "service", services: [] },
    );
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("mileage, including zero, needs a date after the correction", () =>
  Effect.gen(function* () {
    yield* garage;
    expect((yield* log({ ...service, odometer_miles: 0 })).refused).toContain("date");
    const first = yield* log({ ...service, date: "2025-02", odometer_miles: 0 });
    expect(first.record).toMatchObject({ date: "2025-02", data: { odometer_miles: 0 } });
    const piece = { vehicle, id: "id-0001" };
    const preserved = yield* log({ ...piece, date: "2025", odometer_miles: null });
    expect(preserved.record).toMatchObject({ date: "2025", data: { odometer_miles: 0 } });
    expect((yield* log({ ...piece, clear: ["date"] })).refused).toContain("odometer_miles");
    expect((yield* log({ ...piece, odometer_miles: 4, clear: ["date"] })).refused).toContain(
      "date",
    );
    expect(
      (yield* log({ ...piece, odometer_miles: 0, clear: ["odometer_miles"] })).refused,
    ).toContain("odometer_miles");
    const cleared = yield* log({ ...piece, clear: ["date", "odometer_miles"] });
    expect(cleared.record).toMatchObject({ date: null });
    expect(cleared.record).not.toHaveProperty("data.odometer_miles");
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("adopting old off-site Work preserves ambiguous mileage until explicitly corrected", () =>
  Effect.gen(function* () {
    yield* garage;
    const data = { odometer: 12500, odometer_unit: "km", invoice: { number: "AT-7" } };
    const old = yield* call(logWork, {
      item_ids: [vehicle],
      clear: ["property"],
      kind: "repair",
      title: "Shop visit",
      date: "2022",
      data,
    });
    const piece = { vehicle, id: "id-0001" };
    expect(old.record).toHaveProperty("data", data);
    const adopted = yield* log({ ...piece, services });
    const vehicle_service = { purpose: "service", services };
    expect(adopted.record).toHaveProperty("data", { ...data, vehicle_service });
    expect((yield* log({ ...piece, clear: ["date"] })).refused).toContain("odometer_miles");
    const corrected = yield* log({ ...piece, odometer_miles: 7700 });
    expect(corrected.record).toHaveProperty("data", {
      invoice: data.invoice,
      odometer_miles: 7700,
      vehicle_service,
    });
    yield* call(undo, { change_id: corrected.change_id });
    expect(yield* call(getRecord, { type: "work", id: piece.id })).toHaveProperty("data", {
      ...data,
      vehicle_service,
    });
    const cleared = yield* log({ ...piece, clear: ["date", "odometer_miles"] });
    expect(cleared.record).toHaveProperty("data", { invoice: data.invoice, vehicle_service });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a legacy vehicle_service note stays editable without becoming a recap", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    yield* sql`INSERT INTO work (id, kind, title, data) VALUES
      ('old', 'inspection', 'Check', '{"vehicle_service":"Passed"}')`;
    yield* sql`INSERT INTO work_items VALUES ('old', 'car')`;
    const result = yield* log({ vehicle, id: "old", cost: 35 });
    expect(result.refused).toContain("log_work");
    const corrected = yield* call(logWork, { id: "old", cost: 35 });
    expect(corrected.record).toMatchObject({ cost: 35, data: { vehicle_service: "Passed" } });
    expect(yield* sql`SELECT tool FROM changes`).toEqual([{ tool: "log_work" }]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "a correction to older paperwork needs its purpose and replaces stale mileage units",
  () =>
    Effect.gen(function* () {
      yield* garage;
      yield* call(logWork, {
        item_ids: [vehicle],
        clear: ["property"],
        kind: "other",
        title: "Registration",
        date: "2025",
        data: { odometer_miles: 2000, odometer_unit: "km" },
      });
      const piece = { vehicle, id: "id-0001", cost: 35 };
      expect((yield* log(piece)).refused).toContain("purpose");
      const adopted = yield* log({ ...piece, purpose: "paperwork" });
      expect(adopted.record).toHaveProperty("data.odometer_unit", "km");
      const corrected = yield* log({ ...piece, odometer_miles: 1243 });
      expect(corrected.record).toHaveProperty("data", {
        odometer_miles: 1243,
        vehicle_service: { purpose: "paperwork", services: [] },
      });
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("an invalid recap leaves no Work, Vendor or Change, even at the last service", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    const visit = { ...service, date: "2025", vendor: "Oak Auto" };
    const fifty = Array.from({ length: 50 }, (_, i) => ({ slug: `service-${i}` }));
    const invalid = (patch: object) =>
      log({ ...visit, ...patch }).pipe(Effect.map(({ refused }) => refused));
    for (const odometer_miles of [-1, NaN, Infinity, "1000"]) {
      expect(yield* invalid({ odometer_miles })).toContain("odometer_miles");
    }
    expect(yield* invalid({ vehicle: "Blue hatchback" })).toContain("Blue hatchback");
    expect(yield* invalid({ vehicle: "door" })).toContain("Fixture");
    expect(yield* invalid({ vehicle: "missing" })).toContain("Item");
    expect(yield* invalid({ id: "missing" })).toContain("Work");
    for (const patch of [
      { kind: null },
      { title: null },
      { purpose: "repair" },
      { date: "2025-02-29" },
      { cost: 2.345 },
      { clear: ["property"] },
      { property: "home" },
      { data: {} },
      { parts: {} },
      { registration_expires: "2026" },
    ]) {
      expect(yield* invalid(patch)).toContain(Object.keys(patch)[0]);
    }
    const bad = ["Oil", "-oil", "oil-", "oil--change", "oil_change", "oil change", ""].map(
      (slug) => ({ slug }),
    );
    const reasons = yield* invalid({ services: bad });
    for (const at of bad.keys()) expect(reasons).toContain(`services.${at}.slug`);
    const duplicate = yield* invalid({ services: [...services, ...services] });
    for (const at of services.keys()) {
      expect(duplicate).toContain(`services.${at + 3}.slug`);
      expect(duplicate).toContain(`services.${at}`);
    }
    expect(
      yield* invalid({ services: [...fifty.slice(1), { slug: "oil-change", cost: 10 }] }),
    ).toContain("services.49.cost");
    expect(yield* invalid({ services: [...fifty, { slug: "extra" }] })).toContain("50");
    expect(yield* sql`SELECT * FROM work`).toEqual([]);
    expect(yield* sql`SELECT * FROM vendors`).toEqual([]);
    expect(yield* sql`SELECT * FROM changes`).toEqual([]);
    const full = yield* log({ ...visit, services: fifty });
    expect(full.record).toHaveProperty("data.vehicle_service.services", fifty);
    expect((yield* call(undo, { change_id: full.change_id })).taken_out).toHaveLength(2);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("corrections cannot reassign Work or detach it from another record", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    yield* sql`INSERT INTO maintenance_schedules (id, item_id, title, interval_days, next_due_on)
      VALUES ('schedule', 'car', 'Inspection', 365, '2026-01-01')`;
    yield* sql`INSERT INTO work (id, kind, title, property_id, schedule_id) VALUES
      ('shared', 'repair', 'Shared expense', NULL, NULL),
      ('other', 'repair', 'Other vehicle', NULL, NULL),
      ('here', 'repair', 'At home', 'home', NULL),
      ('scheduled', 'inspection', 'Scheduled', NULL, 'schedule')`;
    yield* sql`INSERT INTO work_items (work_id, item_id) VALUES
      ('shared', 'car'), ('shared', 'van'), ('other', 'van'), ('here', 'car'), ('scheduled', 'car')`;
    for (const id of ["shared", "other", "here", "scheduled"]) {
      expect((yield* log({ vehicle, id, vendor: "Oak Auto" })).refused).toContain(id);
    }
    expect(yield* sql`SELECT * FROM vendors`).toEqual([]);
    expect(yield* sql`SELECT * FROM changes`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);
