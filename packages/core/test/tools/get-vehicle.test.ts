import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { getVehicle } from "../../src/tools/get-vehicle.ts";
import { saveItem } from "../../src/tools/save-item.ts";
import { search } from "../../src/tools/search.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

const getting = (input: unknown) => callAsClient(getVehicle, input).pipe(Effect.map(answer));
const saving = (input: unknown) => callAsClient(saveItem, input).pipe(Effect.map(answer));

it.effect(
  "an owner distinguishes same-named cars, and the Item id survives a move and a sale",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO properties (id, name) VALUES ('old', 'Creek'), ('new', 'Cove')`;
      yield* sql`INSERT INTO family_members (id, name) VALUES ('a', 'Ada'), ('b', 'Bo')`;
      yield* sql`INSERT INTO items (id, name, property_id) VALUES ('one', 'Comet', 'old'), ('two', 'Comet', 'old')`;
      yield* sql`INSERT INTO item_owners VALUES ('one', 'a'), ('two', 'b')`;
      const found = yield* callAsClient(search, {
        words: "Comet",
        family_member: "a",
        types: ["item"],
      });
      expect(answer(found)).toMatchObject({ results: [{ id: "one" }] });
      expect((yield* getting({ vehicle: "Comet" })).refused).toContain("search");
      expect((yield* getting({ vehicle: "two" })).owners).toEqual([{ id: "b", name: "Bo" }]);
      expect(yield* saving({ id: "one", property: "new" })).toMatchObject({
        record: { property_id: "new" },
      });
      expect(yield* saving({ id: "one", status: "sold" })).toHaveProperty("change_id");
      expect(yield* getting({ vehicle: "one" })).toEqual({
        id: "one",
        name: "Comet",
        status: "sold",
        owners: [{ id: "a", name: "Ada" }],
        mileage: { last: null },
        brand: null,
        model: null,
        year: null,
        trim: null,
        registration_expires: null,
        parts: {},
        vehicle_specs: {},
      });
      expect(yield* getting({ vehicle: "one", section: "documents" })).toEqual({
        id: "one",
        name: "Comet",
        status: "sold",
        documents: [],
      });
      expect(yield* sql`SELECT count(*) AS n FROM changes`).toEqual([{ n: 2 }]);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "a sourced specification and a different installed Part survive another save and undo",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const vehicle = "car";
      const configuration = {
        brand: "Kite",
        model: "Comet",
        year: 2023,
        trim: "Tour",
        registration_expires: "2027-06",
      };
      const parts = {
        "driver-wiper": { name: "Blade", size: "22 in", part_number: "BK22" },
        tires: { name: "Snow tires", part_number: "P215/55R17 94H" },
        spare: { name: "Spare tire", part_number: "215/60HR16" },
        adapter: { part_number: "215/60XR16" },
      };
      const data = {
        ...configuration,
        parts: { ...parts, tires: { ...parts.tires, serial: "PRIVATE-tires" } },
        serial: "PRIVATE-serial",
        vin: "PRIVATE-vin",
        claim_number: "PRIVATE-claim",
      };
      yield* sql`INSERT INTO items (id, name, data) VALUES ('car', 'Comet', ${JSON.stringify(data)})`;
      const manual = {
        value: "24 in",
        source: "Kite handbook p. 7",
        applies_to: "2023 Tour",
        checked_on: "2026-06-02",
      };
      const vehicle_specs = { "driver-wiper": manual };
      expect(yield* saving({ id: vehicle, data: { vehicle_specs } })).toHaveProperty("change_id");
      const second = yield* saving({
        id: vehicle,
        data: { vehicle_specs: { oil: { value: "0W-20", source: "User", vin: "PRIVATE-oil" } } },
      });
      expect((yield* getting({ vehicle })).vehicle_specs).toEqual({
        ...vehicle_specs,
        oil: { value: "0W-20", source: "User" },
      });
      const undone = yield* callAsClient(undo, { change_id: second.change_id });
      expect(answer(undone)).toHaveProperty("change_id");
      const reference = yield* getting({ vehicle, section: "reference" });
      expect(reference).toEqual({
        id: vehicle,
        name: "Comet",
        status: "active",
        owners: [],
        mileage: { last: null },
        ...configuration,
        parts,
        vehicle_specs,
        warnings: [
          expect.stringMatching(/tires.*tire size.*unverified/i),
          expect.stringMatching(/spare.*tire size.*unverified/i),
        ],
      });
      expect(JSON.stringify(reference)).not.toContain("PRIVATE");
      const [stored] = yield* sql<{ data: string }>`SELECT data FROM items WHERE id = 'car'`;
      expect(JSON.parse(stored.data)).toEqual({ ...data, vehicle_specs });
      expect(yield* sql`SELECT count(*) AS n FROM changes`).toEqual([{ n: 3 }]);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("paperwork keeps independent histories without Work or identifiers in reference", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const previous = { state: "OR", plate: "PRIVATE-old", expires_on: "2031" };
    const current = { state: "WA", plate: "PRIVATE-new" };
    const first = { state: "OR", number: "PRIVATE-first" };
    const title = {
      state: "WA",
      number: "PRIVATE-second",
      issued_on: "2026-02",
      received: false,
      liens: 0,
      odometer_miles: 9876,
    };
    const vehicle = "car";
    const paperwork = getting({ vehicle, section: "paperwork" });
    yield* sql`INSERT INTO items (id, name, data) VALUES ('car', 'Comet', '{"serial":"PRIVATE-vin"}')`;
    const save = (details: object) => saving({ id: vehicle, data: { vehicle: details } });
    yield* save({ registrations: [previous], titles: [first] });
    const registrations = [current, previous];
    yield* save({ registrations, titles: [title, first] });
    const received = { ...title, received: true };
    const correction = yield* save({ titles: [received, first] });
    expect(yield* paperwork).toEqual({
      id: vehicle,
      name: "Comet",
      status: "active",
      registrations,
      titles: [received, first],
    });
    const reference = yield* getting({ vehicle });
    expect(reference).toMatchObject({ registration_expires: null, mileage: { last: null } });
    expect(JSON.stringify(reference)).not.toContain("PRIVATE");
    yield* callAsClient(undo, { change_id: correction.change_id });
    expect(yield* paperwork).toMatchObject({ registrations, titles: [title, first] });
    const renewed = { ...current, expires_on: "2028-02" };
    expect((yield* save({ registrations: [renewed, current, previous] })).refused).toContain(
      "renewal",
    );
    expect((yield* save({ titles: [{ issued_on: "2026-02-29" }] })).refused).toContain("issued_on");
    yield* save({ registrations: [renewed, previous] });
    expect(yield* paperwork).toMatchObject({
      registrations: [renewed, previous],
      titles: [title, first],
    });
    expect((yield* getting({ vehicle })).registration_expires).toBe("2028-02");
    expect(yield* sql`SELECT id FROM work`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("Documents list each original once and only its links to this Item and its Work", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO items (id, name, data) VALUES ('car', 'Comet', '{"vin":"PRIVATE-vin"}'), ('other', 'Comet', '{}')`;
    yield* sql`INSERT INTO work (id, title, kind, description) VALUES
      ('fit', 'Fit tires', 'maintenance', 'PRIVATE-plate'), ('test', 'Road test', 'inspection', NULL),
      ('unrelated', 'PRIVATE-work', 'other', NULL)`;
    yield* sql`INSERT INTO work_items VALUES ('fit','car'), ('fit','other'), ('test','car'), ('unrelated','other')`;
    yield* sql`INSERT INTO documents (id, title, kind, doc_date, r2_key, mime_type, sha256, text) VALUES
      ('slip', 'Invoice', 'receipt', '2025-03', 'PRIVATE-key', 'application/pdf', 'PRIVATE-hash', 'PRIVATE-text'),
      ('report', 'Inspection', 'other', '2024', 'k2', 'application/pdf', 'h2', NULL),
      ('manual', 'Handbook', 'manual', NULL, 'k3', 'application/pdf', 'h3', NULL),
      ('unrelated', 'PRIVATE-file', 'photo', NULL, 'k4', 'image/png', 'h4', NULL)`;
    yield* sql`INSERT INTO document_links VALUES ('slip','item','car'), ('slip','item','other'),
      ('slip','work','fit'), ('slip','work','test'), ('slip','work','unrelated'),
      ('report','work','test'), ('manual','item','car'), ('unrelated','work','unrelated')`;
    const item = { type: "item", id: "car", name: "Comet" };
    const test = { type: "work", id: "test", name: "Road test" };
    const result = yield* getting({ vehicle: "car", section: "documents" });
    expect(result).toEqual({
      id: "car",
      name: "Comet",
      status: "active",
      documents: [
        {
          id: "slip",
          title: "Invoice",
          kind: "receipt",
          doc_date: "2025-03",
          attached_to: [item, { type: "work", id: "fit", name: "Fit tires" }, test],
        },
        { id: "report", title: "Inspection", kind: "other", doc_date: "2024", attached_to: [test] },
        { id: "manual", title: "Handbook", kind: "manual", doc_date: null, attached_to: [item] },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    expect(yield* sql`SELECT * FROM changes`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("cuts long lists of owners, facts, Documents and attachments independently", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const numbers = JSON.stringify(Array.from({ length: 51 }, (_, i) => String(i)));
    yield* sql`INSERT INTO items (id, name, data) SELECT 'car', 'Comet',
      json_object('vehicle_specs', json_group_object(value, json_object('value',value))) FROM json_each(${numbers})`;
    yield* sql`INSERT INTO family_members (id, name) SELECT value, value FROM json_each(${numbers})`;
    yield* sql`INSERT INTO item_owners SELECT 'car', id FROM family_members`;
    yield* sql`INSERT INTO work (id, title, kind) SELECT value, value, 'other' FROM json_each(${numbers})`;
    yield* sql`INSERT INTO work_items SELECT id, 'car' FROM work`;
    yield* sql`INSERT INTO documents (id, title, r2_key, mime_type, sha256)
      SELECT value, value, value, 'application/pdf', value FROM json_each(${numbers})`;
    yield* sql`INSERT INTO document_links SELECT id, 'item', 'car' FROM documents`;
    yield* sql`INSERT INTO document_links SELECT '0', 'work', id FROM work`;
    const reference = yield* getting({ vehicle: "car" });
    expect(reference.owners).toHaveLength(50);
    expect(Object.keys(reference.vehicle_specs as object)).toHaveLength(50);
    expect(reference.lists_cut).toMatch(/owners.*vehicle_specs.*query/);
    const result = yield* getting({ vehicle: "car", section: "documents" });
    expect(result.documents).toHaveLength(50);
    expect(result.lists_cut).toMatch(/documents.*query/);
    const [first] = result.documents as Record<string, unknown>[];
    expect(first.id).toBe("0");
    expect(first.attached_to).toHaveLength(50);
    expect(first.lists_cut).toMatch(/attached_to.*query/);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("requires a Belonging id and rejects unknown fields and sections", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO properties (id, name) VALUES ('p', 'Creek')`;
    yield* sql`INSERT INTO items (id, name, scope, property_id) VALUES ('f', 'Lift', 'fixture', 'p')`;
    expect(getVehicle.annotations).toEqual({ readOnlyHint: true });
    expect((yield* getting({})).refused).toContain("vehicle");
    expect((yield* getting({ vehicle: "f", section: "documents" })).refused).toMatch(
      /Fixture.*search/,
    );
    expect((yield* getting({ vehicle: "missing" })).refused).toMatch(/missing.*search/);
    expect((yield* getting({ vehicle: "f", section: "unknown" })).refused).toContain("section");
    expect((yield* getting({ vehicle: "f", property: "p" })).refused).toMatch(
      /property.*vehicle.*section/,
    );
  }).pipe(Effect.provide(TestDatabase)),
);
