import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Tool } from "../../src/tool.ts";
import { getRecord } from "../../src/tools/get-record.ts";
import { logVehicleService } from "../../src/tools/log-vehicle-service.ts";
import { logWork } from "../../src/tools/log-work.ts";
import { search } from "../../src/tools/search.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient, type Answer } from "../call.ts";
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
    const benefit = { service: "oil-change", description: "First refill free" };
    const list = fifty.map(() => benefit);
    const withBenefits = (benefits: object[]) => ({ services: [{ slug: "check", benefits }] });
    expect(yield* invalid(withBenefits([...list, benefit]))).toContain("50");
    expect(yield* invalid({ recommendations: [...list, benefit] })).toContain("50");
    expect(yield* invalid(withBenefits([...list.slice(1), { ...benefit, cost: 0 }]))).toContain(
      "services.0.benefits.49.cost",
    );
    for (const [patch, field] of [
      [{ description: "  " }, "description"],
      [{ service: "Oil" }, "service"],
      [{ installed_part: {} }, "installed_part"],
      [{ next_due: "2025-02-29" }, "next_due"],
      [{ at_miles: -1 }, "at_miles"],
      [{ in_miles: Infinity }, "in_miles"],
      [{ at_miles: 0, in_miles: 0 }, "in_miles"],
      [{ at_miles: 0, whichever_first: true }, "whichever_first"],
      [{ next_due: "2027", whichever_first: true }, "whichever_first"],
    ] as const) {
      expect(
        yield* invalid({ recommendations: [...list.slice(1), { ...benefit, ...patch }] }),
      ).toContain(`recommendations.49.${field}`);
    }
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

const item = call(getRecord, { type: "item", id: vehicle });
const workId = (saved: Answer) => {
  expect(saved.refused).toBeUndefined();
  return (saved.record as { id: string }).id;
};
const reverse = (change_id: unknown) => call(undo, { change_id });
const tires = { name: "Tires", brand: "Cloudline", model: "Rain", size: "205/55 R16" };
const oldTires = { ...tires, model: "Mist", part_number: "CL-4", data: { free_rotations: true } };
const fit = (part: object) => ({
  slug: "mount-and-balance",
  description: "  Mount & balance FOUR tires. ",
  installed_part: { slug: "tires", ...part },
});
const battery = { name: "Starter battery", model: "Spark", data: { group: "B24" } };
const replaceBattery = {
  slug: "battery-replacement",
  installed_part: { slug: "battery", ...battery },
};
const installation = { ...service, date: "2025-03", services: [fit(tires)] };

it.effect(
  "one visit establishes two Parts, then a replacement drops the old number and terms",
  () =>
    Effect.gen(function* () {
      const sql = yield* garage;
      yield* sql`INSERT INTO family_members (id, name) VALUES ('owner', 'Sam')`;
      yield* sql`INSERT INTO item_owners (item_id, family_member_id) VALUES ('car', 'owner')`;
      yield* sql`UPDATE items SET price_cents = 900000 WHERE id = 'car'`;
      const both = [fit(oldTires), replaceBattery];
      const first = yield* log({ ...service, date: "2022-06", services: both, cost: 850 });
      const id = workId(first);
      expect(first.record).toHaveProperty("data.vehicle_service.services", both);
      expect(first.facts).toEqual({
        current: expect.arrayContaining(["part:tires", "part:battery"]),
        historical: [],
      });
      expect(first.updated).toMatchObject([{ type: "item", id: vehicle }]);
      const original = yield* item;
      expect(original).toMatchObject({
        vehicle_fact_sources: [
          { fact: "part:battery", work_id: id },
          { fact: "part:tires", work_id: id },
        ],
        changes: [{ id: first.change_id }],
      });
      expect(original.data).toEqual({ odometer_miles: 12000, parts: { tires: oldTires, battery } });

      const next = yield* log(installation);
      const current = yield* item;
      expect(current).toMatchObject({
        id: vehicle,
        owners: [{ id: "owner" }],
        property_id: "home",
        price: 9000,
        work: [{ id: workId(next) }, { id, cost: 850 }],
        vehicle_fact_sources: [
          { fact: "part:battery", work_id: id },
          { fact: "part:tires", work_id: workId(next) },
        ],
      });
      expect(current.data).toEqual({ odometer_miles: 12000, parts: { tires, battery } });
      expect((yield* call(getRecord, { type: "work", id })).data).toEqual({
        vehicle_service: { purpose: "service", services: both },
      });
      expect((yield* reverse(next.change_id)).change_id).toBeDefined();
      expect(yield* item).toMatchObject({
        data: original.data,
        vehicle_fact_sources: original.vehicle_fact_sources,
        work: [{ id }],
      });
      expect((yield* reverse(first.change_id)).change_id).toBeDefined();
      expect((yield* item).data).toEqual({ odometer_miles: 12000 });
      expect((yield* item).vehicle_fact_sources).toEqual([]);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("one backfill is historical for tires but current for the battery, even on replay", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    const first = yield* log({ ...service, date: "2021", services: [replaceBattery] });
    const latest = yield* log({ ...installation, odometer_miles: 20000 });
    const before = yield* item;
    const newerBattery = { ...battery, model: "Spark Plus" };
    const backfill = {
      ...service,
      date: "2022-06",
      odometer_miles: 23000,
      services: [
        fit(oldTires),
        { ...replaceBattery, installed_part: { slug: "battery", ...newerBattery } },
      ],
      idempotency_key: "found-receipt",
    };
    const saved = yield* log(backfill);
    const id = workId(saved);
    expect(saved.facts).toEqual({ current: ["part:battery"], historical: ["part:tires"] });
    expect(saved.record).toHaveProperty("data.vehicle_service.services", backfill.services);
    expect(yield* item).toMatchObject({
      data: { parts: { tires, battery: newerBattery } },
      vehicle_fact_sources: [
        { fact: "part:battery", work_id: id },
        { fact: "part:tires", work_id: workId(latest) },
      ],
    });
    const undone = yield* reverse(saved.change_id);
    expect(undone.change_id).toBeDefined();
    const replay = yield* log(backfill);
    expect(replay).toMatchObject({
      replayed: true,
      change_id: saved.change_id,
      work_id: id,
      facts: saved.facts,
    });
    expect(replay).not.toHaveProperty("record");
    expect(yield* item).toMatchObject({
      work: [{ id: workId(latest) }, { id: workId(first) }],
      vehicle_fact_sources: before.vehicle_fact_sources,
      data: before.data,
    });
    expect(yield* sql`SELECT id FROM changes`).toHaveLength(4);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("an old installation entered last and its correction touch only history", () =>
  Effect.gen(function* () {
    yield* garage;
    const current = yield* log(installation);
    const earlier = yield* log({ ...service, date: "2022-06", services: [fit(oldTires)] });
    const id = workId(earlier);
    const facts = { current: [], historical: ["part:tires"] };
    expect(earlier).toMatchObject({ facts, updated: [], created: [{ type: "work", id }] });
    const corrected = [fit({ ...oldTires, model: "Mist II" })];
    const edit = yield* log({ vehicle, id, services: corrected });
    expect(edit).toMatchObject({ facts, updated: [{ type: "work", id }] });
    expect(edit.record).toHaveProperty("data.vehicle_service.services", corrected);
    expect((yield* reverse(edit.change_id)).change_id).toBeDefined();
    expect((yield* reverse(earlier.change_id)).change_id).toBeDefined();
    expect(yield* item).toMatchObject({
      changes: [{ id: current.change_id }],
      work: [{ id: workId(current) }],
      data: { parts: { tires } },
    });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("identical purchases move the same source and a historical correction blocks undo", () =>
  Effect.gen(function* () {
    yield* garage;
    const first = yield* log({ ...installation, date: "2022" });
    const sources = (yield* item).vehicle_fact_sources as { id: string; work_id: string }[];
    const second = yield* log(installation);
    const current = [{ ...sources[0], work_id: workId(second) }];
    expect(second.facts).toEqual({ current: ["part:tires"], historical: [] });
    expect((yield* item).vehicle_fact_sources).toEqual(current);
    const edit = yield* log({ vehicle, id: workId(first), services: [fit(oldTires)] });
    expect(edit.updated).toMatchObject([{ type: "work", id: workId(first) }]);
    const blocked = yield* reverse(second.change_id);
    expect(blocked.refused).toContain("part:tires");
    expect(blocked.refused).toContain(edit.change_id);
    expect((yield* item).vehicle_fact_sources).toEqual(current);
    expect((yield* reverse(edit.change_id)).change_id).toBeDefined();
    const undone = yield* reverse(second.change_id);
    expect((yield* item).vehicle_fact_sources).toEqual(sources);
    expect((yield* reverse(undone.change_id)).change_id).toBeDefined();
    expect((yield* item).vehicle_fact_sources).toEqual(current);
    expect((yield* call(getRecord, { type: "work", id: workId(second) })).data).toEqual({
      vehicle_service: { purpose: "service", services: installation.services },
    });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "correcting a current model updates both records but cannot drop or reorder the fact",
  () =>
    Effect.gen(function* () {
      const sql = yield* garage;
      const older = yield* log({ ...installation, date: "2022-06" });
      const latest = yield* log(installation);
      const id = workId(latest);
      const corrected = { ...tires, model: "Rain II" };
      const edit = yield* log({ vehicle, id, services: [fit(corrected)] });
      expect(edit.facts).toEqual({ current: ["part:tires"], historical: [] });
      expect(edit.record).toMatchObject({
        date: installation.date,
        data: { vehicle_service: { services: [fit(corrected)] } },
      });
      expect((yield* item).data).toEqual({ odometer_miles: 12000, parts: { tires: corrected } });
      expect((yield* reverse(edit.change_id)).change_id).toBeDefined();
      const renamed = yield* log({ vehicle, id, title: "Four tires" });
      expect(renamed.record).toHaveProperty("data.vehicle_service.services", installation.services);
      for (const patch of [
        { id, services: [] },
        { id, services: [{ slug: "mount-and-balance" }] },
        { id, date: "2021" },
        { id: workId(older), date: "2026" },
      ]) {
        const { refused } = yield* log({ vehicle, ...patch });
        expect(refused).toContain("part:tires");
        expect(refused).toMatch(/correct|undo/i);
      }
      expect(yield* sql`SELECT id FROM changes`).toHaveLength(5);
      expect((yield* item).data).toEqual({ odometer_miles: 12000, parts: { tires } });
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("an overlapping month and an unsourced Part each need their own decision", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    yield* sql`UPDATE items SET data = '{"parts":{"battery":{"name":"Original"}}}' WHERE id = 'car'`;
    const first = yield* log(installation);
    const visit = {
      ...service,
      date: "2025-03-31",
      services: [fit(oldTires), replaceBattery],
      vendor: "Maple Auto",
    };
    const keep = { fact: "part:tires", use_new: false };
    const replace = { fact: "part:battery", use_new: true };
    const { refused } = yield* log(visit);
    expect(refused).toContain(keep.fact);
    expect(refused).toContain(replace.fact);
    expect(refused).toContain("resolve_current");
    const partial = yield* log({ ...visit, resolve_current: [keep] });
    expect(partial.refused).toContain(replace.fact);
    expect(yield* sql`SELECT id FROM vendors`).toEqual([]);
    expect(yield* sql`SELECT id FROM changes`).toEqual([{ id: first.change_id }]);
    expect(yield* sql`SELECT id FROM work`).toEqual([{ id: workId(first) }]);

    const saved = yield* log({ ...visit, resolve_current: [replace, keep] });
    expect(saved.facts).toEqual({ current: [replace.fact], historical: [keep.fact] });
    expect(saved.record).toHaveProperty("data.vehicle_service.services", visit.services);
    expect(yield* item).toMatchObject({
      data: { parts: { tires, battery } },
      vehicle_fact_sources: [
        { fact: replace.fact, work_id: workId(saved) },
        { fact: keep.fact, work_id: workId(first) },
      ],
    });
    expect((yield* reverse(saved.change_id)).change_id).toBeDefined();
    expect((yield* item).data).toEqual({ parts: { tires, battery: { name: "Original" } } });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a stale source cannot settle a replacement by date", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    const id = workId(yield* log(installation));
    const next = { ...installation, date: "2026", services: [fit(oldTires)] };
    yield* sql`UPDATE items SET data = json_set(data, '$.parts.tires.model', 'Other') WHERE id = ${vehicle}`;
    expect((yield* log(next)).refused).toMatch(/part:tires.*resolve_current/);
    yield* sql`UPDATE items SET data = json_set(data, '$.parts.tires.model', ${tires.model}) WHERE id = ${vehicle}`;
    yield* sql`INSERT INTO work_items VALUES (${id}, 'van')`;
    expect((yield* log(next)).refused).toMatch(/part:tires.*resolve_current/);
    expect(yield* sql`SELECT work_id FROM vehicle_fact_sources`).toEqual([{ work_id: id }]);
    expect(yield* sql`SELECT id FROM changes`).toHaveLength(1);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a decision resolves a tie, overlapping year or missing date, not a known order", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    const fact = "part:tires";
    const replace = { fact, use_new: true };
    expect((yield* log({ ...service, services: [fit(tires)] })).refused).toContain(fact);
    const first = yield* log({ ...installation, date: "2025-12-31" });
    for (const date of ["2025-12-31", "2025", null]) {
      const visit = { ...installation, date };
      expect((yield* log(visit)).refused).toContain(fact);
      const resolved = yield* log({ ...visit, resolve_current: [replace] });
      expect(resolved.facts).toEqual({ current: [fact], historical: [] });
      expect((yield* item).vehicle_fact_sources).toMatchObject([
        { fact, work_id: workId(resolved) },
      ]);
      if (date === null)
        expect((yield* log({ ...installation, date: "2026" })).refused).toContain(fact);
      expect((yield* reverse(resolved.change_id)).change_id).toBeDefined();
    }
    for (const patch of [
      { date: "2024", resolve_current: [replace] },
      { date: "2026", resolve_current: [{ fact, use_new: false }] },
      { date: "2025", resolve_current: [replace, { fact: "part:battery", use_new: true }] },
      { date: "2025", resolve_current: [replace, { fact, use_new: false }] },
    ]) {
      expect((yield* log({ ...installation, ...patch })).refused).toMatch(/resolve_current|part:/);
    }
    expect(yield* sql`SELECT id FROM work`).toEqual([{ id: workId(first) }]);
    expect((yield* item).vehicle_fact_sources).toMatchObject([{ fact, work_id: workId(first) }]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("an overlapping source cannot promote an installation older than known history", () =>
  Effect.gen(function* () {
    yield* garage;
    yield* log({ ...installation, date: "2025-12" });
    const resolve_current = [{ fact: "part:tires", use_new: true }];
    const chosen = yield* log({ ...installation, date: "2025", resolve_current });
    expect((yield* log({ ...installation, resolve_current })).refused).toContain("part:tires");
    expect((yield* log(installation)).facts).toEqual({ current: [], historical: ["part:tires"] });
    expect((yield* item).vehicle_fact_sources).toMatchObject([{ work_id: workId(chosen) }]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("undo cannot restore a source older than a backfill or bring back later history", () =>
  Effect.gen(function* () {
    yield* garage;
    const first = yield* log({ ...installation, date: "2022" });
    const latest = yield* log(installation);
    const backfill = yield* log({ ...installation, date: "2024" });
    const blocked = yield* reverse(latest.change_id);
    expect(blocked.refused).toContain("part:tires");
    expect(blocked.refused).toContain(workId(backfill));
    expect((yield* item).vehicle_fact_sources).toMatchObject([{ work_id: workId(latest) }]);
    const removed = yield* reverse(backfill.change_id);
    expect((yield* reverse(latest.change_id)).change_id).toBeDefined();
    expect((yield* reverse(removed.change_id)).refused).toContain("part:tires");
    expect((yield* item).vehicle_fact_sources).toMatchObject([{ work_id: workId(first) }]);
  }).pipe(Effect.provide(TestDatabase)),
);

const renewal = { ...service, kind: "other", title: "Registration", purpose: "paperwork" };
const expiryPath = "vehicle.registrations.0.expires_on";

it.effect(
  "a receipt that could belong to either plate needs a choice before setting an expiry",
  () =>
    Effect.gen(function* () {
      const sql = yield* garage;
      const receipt = { ...renewal, date: "2026-02", registration_expires: "2027-02" };
      const fact = "registration_expires";
      for (const issued_on of [undefined, "2026"]) {
        const data = {
          vehicle: {
            registrations: [
              { state: "WA", plate: "NEW", issued_on },
              { state: "WA", plate: "OLD", expires_on: "2027-02" },
            ],
          },
        };
        yield* sql`UPDATE items SET data = ${JSON.stringify(data)} WHERE id = 'car'`;
        expect((yield* log(receipt)).refused).toContain("resolve_current");
        expect(yield* sql`SELECT id FROM changes`).toEqual([]);
      }
      const historical = yield* log({ ...receipt, resolve_current: [{ fact, use_new: false }] });
      expect(historical.facts).toEqual({ current: [], historical: [fact] });
      expect((yield* item).data).not.toHaveProperty(expiryPath);
      const current = yield* log({ ...receipt, resolve_current: [{ fact, use_new: true }] });
      expect(current.facts).toEqual({ current: [fact], historical: [] });
      expect((yield* item).data).toHaveProperty(expiryPath, "2027-02");
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a renewal moves a flat expiration once and undo restores its original shape", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    const legacy = { registration_expires: "2027", vehicle: { titles: [{ received: false }] } };
    yield* sql`UPDATE items SET data = ${JSON.stringify(legacy)} WHERE id = 'car'`;
    const input = {
      ...renewal,
      date: "2026-05",
      registration_expires: "2028-03",
      resolve_current: [{ fact: "registration_expires", use_new: true }],
      idempotency_key: "renew",
    };
    const first = yield* log(input);
    expect((yield* item).data).toEqual({
      vehicle: { ...legacy.vehicle, registrations: [{ expires_on: "2028-03" }] },
    });
    yield* reverse(first.change_id);
    expect(yield* log(input)).toMatchObject({ replayed: true, change_id: first.change_id });
    expect((yield* item).data).toEqual(legacy);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("the renewal date, not the longer expiration, determines current registration", () =>
  Effect.gen(function* () {
    yield* garage;
    const first = yield* log({ ...renewal, date: "2026-06", registration_expires: "2027-06" });
    const next = yield* log({ ...renewal, date: "2027-05", registration_expires: "2028-06" });
    const fact = "registration_expires";
    const id = workId(next);
    expect(next.facts).toEqual({ current: [fact], historical: [] });
    expect(next.record).toHaveProperty("data.vehicle_service.registration_expires", "2028-06");
    expect(yield* item).toMatchObject({
      data: { vehicle: { registrations: [{ expires_on: "2028-06" }] } },
      vehicle_fact_sources: [{ fact, work_id: id }],
    });
    expect((yield* log({ vehicle, id, purpose: "service" })).refused).toContain(fact);
    const edit = yield* log({ vehicle, id, registration_expires: "2028-06-30" });
    expect(edit.record).toHaveProperty("data.vehicle_service.registration_expires", "2028-06-30");
    expect((yield* item).data).toHaveProperty(expiryPath, "2028-06-30");
    expect((yield* reverse(edit.change_id)).change_id).toBeDefined();
    const short = yield* log({ ...renewal, date: "2027-06", registration_expires: "2028-01-31" });
    expect((yield* item).data).toHaveProperty(expiryPath, "2028-01-31");
    const old = yield* log({ ...renewal, date: "2025", registration_expires: "2029" });
    expect(old).toMatchObject({ facts: { current: [], historical: [fact] }, updated: [] });
    expect(old.record).toHaveProperty("data.vehicle_service.registration_expires", "2029");
    expect((yield* item).data).toHaveProperty(expiryPath, "2028-01-31");
    const clear = [fact];
    const cleared = yield* log({ vehicle, id: workId(old), clear });
    expect(cleared.record).toHaveProperty("data.vehicle_service", {
      purpose: "paperwork",
      services: [],
    });
    const blocked = yield* log({ vehicle, id: workId(short), clear });
    expect(blocked.refused).toContain(fact);
    expect(blocked.refused).toMatch(/correct|undo/i);
    expect((yield* reverse(short.change_id)).change_id).toBeDefined();
    expect((yield* item).data).toHaveProperty(expiryPath, "2028-06");
    expect((yield* reverse(next.change_id)).change_id).toBeDefined();
    expect(yield* item).toMatchObject({
      data: { vehicle: { registrations: [{ expires_on: "2027-06" }] } },
      vehicle_fact_sources: [{ fact, work_id: workId(first) }],
    });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("invalid Parts, decisions and expirations are refused before any write", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    const invalid = (patch: object) =>
      log({ ...installation, ...patch }).pipe(Effect.map(({ refused }) => refused));
    const duplicate = yield* invalid({
      services: [fit(tires), { ...fit(oldTires), slug: "rear-pair" }],
    });
    expect(duplicate).toContain("services.1.installed_part.slug");
    for (const [part, key] of [
      [{ name: "Tires", slug: "Bad Slug" }, "slug"],
      [{ slug: "tires" }, "name"],
      [{ ...tires, slug: "tires", number: "CL-4" }, "number"],
    ] as const) {
      const reason = yield* invalid({ services: [{ slug: "installation", installed_part: part }] });
      expect(reason).toContain(`services.0.installed_part.${key}`);
    }
    const choice = { fact: "part:tires", use_new: true };
    expect(yield* invalid({ resolve_current: [{ ...choice, extra: 1 }] })).toContain(
      "resolve_current.0.extra",
    );
    expect(yield* invalid({ resolve_current: [{ ...choice, use_new: 1 }] })).toContain(
      "resolve_current.0.use_new",
    );
    expect(yield* invalid({ ...renewal, registration_expires: "2027-02-29" })).toContain(
      "registration_expires",
    );
    expect(
      yield* invalid({ ...renewal, registration_expires: "2027", clear: ["registration_expires"] }),
    ).toContain("registration_expires");
    yield* sql`UPDATE items SET data = '{"vehicle":{"registrations":["old plate"]}}' WHERE id = 'car'`;
    expect(yield* invalid({ ...renewal, date: "2026", registration_expires: "2027" })).toContain(
      "registrations",
    );
    expect(yield* sql`SELECT id FROM changes`).toEqual([]);
    expect(yield* sql`SELECT id FROM work`).toEqual([]);
    expect((yield* item).vehicle_fact_sources).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);
