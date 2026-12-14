import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { SHAPES, snapshot } from "../packages/core/src/records.ts";
import { onDatabase } from "./support/database.ts";
import { aFile, stored } from "./support/files.ts";
import { test } from "./support/harness.ts";
import { asClientWith, type Fields, type Listed } from "./support/household.ts";

const OURS = "LIKE 'Testroad %'";
const asClient = asClientWith(
  onDatabase(
    `DELETE FROM changes WHERE id = 'testroad-replacement' OR id IN (
       SELECT change_id FROM change_records
        WHERE json_extract(coalesce(after, before), '$.name') ${OURS}
           OR json_extract(coalesce(after, before), '$.title') ${OURS}
           OR entity_id LIKE 'testroad-%')`,
    `DELETE FROM documents WHERE title ${OURS}`,
    `DELETE FROM upload_requests WHERE json_extract(request, '$.title') ${OURS}`,
    `DELETE FROM vehicle_fact_sources WHERE id LIKE 'testroad-%'`,
    `DELETE FROM notes WHERE entity_type = 'item' AND entity_id IN (SELECT id FROM items WHERE name ${OURS})`,
    `DELETE FROM work WHERE title ${OURS}`,
    `DELETE FROM items WHERE name ${OURS}`,
    `DELETE FROM family_members WHERE name ${OURS}`,
    `DELETE FROM vendors WHERE name ${OURS}`,
  ),
);

test(
  "a client finds the right vehicle, logs one visit and opens its one Receipt from either link",
  asClient((call) =>
    Effect.gen(function* () {
      const name = "Testroad Wagon";
      const owner = (yield* call("save_family_member", { name: "Testroad Lee" })).record as Fields;
      const parts = { "driver-wiper": { name: "Wiper", size: "22 in" } };
      const cars = yield* call("save_item", {
        items: [{ name }, { name, owners: [owner.id], data: { parts, serial: "PRIVATE-CAR" } }],
      });
      const [, { id: vehicle }] = cars.created as [Listed, Listed];
      const item = { type: "item", id: vehicle };
      expect(
        (yield* call("search", { words: name, family_member: owner.id })).results,
      ).toMatchObject([item]);
      const spec = {
        value: "24 in",
        source: "Manual p. 8",
        applies_to: "LX",
        checked_on: "2026-05",
      };
      const vehicle_specs = { "driver-wiper": spec };
      yield* call("save_item", { id: vehicle, data: { vehicle_specs } });
      const services = [{ slug: "oil-change" }, { slug: "tire-rotation" }, { slug: "inspection" }];
      const recap = {
        vehicle,
        kind: "maintenance",
        title: "Testroad Spring visit",
        services,
        date: "2026-04",
        cost: 850,
        vendor: "Testroad Shop",
        odometer_miles: 0,
        idempotency_key: "testroad-spring",
      };
      const bad = yield* call("log_vehicle_service", {
        ...recap,
        services: [...services, { slug: "brakes", cost: 5 }],
      });
      expect(bad.refused).toContain("services.3.cost");
      const visit = yield* call("log_vehicle_service", recap);
      expect(visit.created).toMatchObject([{ type: "vendor" }, { type: "work" }]);
      expect(visit.updated).toEqual([]);
      expect(visit.record).toMatchObject({
        property_id: null,
        cost: 850,
        items: [{ id: vehicle }],
        data: { odometer_miles: 0, vehicle_service: { purpose: "service", services } },
      });
      const id = (visit.record as Fields).id;
      const work = { type: "work", id };
      expect(yield* call("log_vehicle_service", recap)).toMatchObject({
        change_id: visit.change_id,
        replayed: true,
      });
      for (const { slug } of services) {
        expect((yield* call("search", { words: slug, types: ["work"] })).results).toContainEqual(
          expect.objectContaining(work),
        );
      }
      expect((yield* call("log_work", { id, date: "2025" })).refused).toContain(
        "log_vehicle_service",
      );
      const checks = Array.from({ length: 50 }, (_, i) => ({ slug: `check-${i}` }));
      const corrected = yield* call("log_vehicle_service", {
        id,
        vehicle,
        odometer_miles: 20000,
        services: checks,
      });
      expect(corrected.record).toMatchObject({
        data: { odometer_miles: 20000, vehicle_service: { services: checks } },
      });
      expect(yield* call("undo", { change_id: corrected.change_id })).toMatchObject({
        restored: [work],
      });
      expect(yield* call("get_record", work)).toMatchObject({
        data: { odometer_miles: 0, vehicle_service: { services } },
      });

      const bytes = aFile("Testroad receipt");
      const receipt = yield* stored(call, bytes, {
        title: "Testroad Receipt",
        date: recap.date,
        text: "PRIVATE-TEXT",
        attach_to: [item, work],
      });
      const moved = yield* call("save_item", {
        id: vehicle,
        property: "Elm Court apartment",
        status: "sold",
      });
      expect(moved.record).toMatchObject({ property: "Elm Court apartment", status: "sold" });
      const reference = yield* call("get_vehicle", { vehicle });
      expect(reference).toMatchObject({
        id: vehicle,
        name,
        status: "sold",
        owners: [{ id: owner.id }],
        vehicle_specs,
        parts,
      });
      const evidence = yield* call("get_vehicle", { vehicle, section: "documents" });
      expect(evidence).toMatchObject({
        id: vehicle,
        status: "sold",
        documents: [
          { id: receipt, kind: "receipt", doc_date: recap.date, attached_to: [item, work] },
        ],
      });
      expect(JSON.stringify([reference, evidence])).not.toMatch(/PRIVATE|changes|https?:/);
      const { link } = yield* call("get_document_link", { id: receipt });
      const opened = yield* Effect.promise(async () => (await fetch(link as string)).arrayBuffer());
      expect(Buffer.from(opened)).toEqual(bytes);
    }),
  ),
);

test(
  "D1 checks the precise source even across identical purchases, Item deletion and undo",
  asClient((call) =>
    Effect.gen(function* () {
      const vehicle = "testroad-car";
      const item = { type: "item", id: vehicle };
      const tires = { name: "Road", model: "T1" };
      const data = { parts: { tires }, registration_expires: "2027-06" };
      const services = [{ slug: "tires", installed_part: { slug: "tires", ...tires } }];
      const installation = JSON.stringify({ vehicle_service: { services, purpose: "service" } });
      const source = snapshot(SHAPES.vehicle_fact_source);
      // Two installations of the same model. The second changes only the tire source.
      yield* onDatabase(
        `INSERT INTO items (id, name, scope, data) VALUES ('${vehicle}', 'Testroad Sedan', 'belonging', '${JSON.stringify(data)}')`,
        `INSERT INTO work (id, kind, title, data) VALUES
          ('testroad-a', 'maintenance', 'Testroad First', '${installation}'),
          ('testroad-b', 'maintenance', 'Testroad Second', json_set('${installation}', '$.vehicle_service.registration_expires', '2027-06'))`,
        `INSERT INTO work_items (work_id,item_id) VALUES ('testroad-a','${vehicle}'), ('testroad-b','${vehicle}')`,
        `INSERT INTO vehicle_fact_sources (id, item_id, work_id, fact) VALUES
          ('testroad-part', '${vehicle}', 'testroad-a', 'part:tires'),
          ('testroad-reg', '${vehicle}', 'testroad-b', 'registration_expires')`,
        `INSERT INTO changes (id,tool) VALUES ('testroad-replacement','test')`,
        `INSERT INTO change_records (change_id,entity_type,entity_id,before,after)
          SELECT 'testroad-replacement','vehicle_fact_source',id,${source},json_set(${source},'$.work_id','testroad-b')
          FROM vehicle_fact_sources AS record WHERE id = 'testroad-part'`,
        `UPDATE vehicle_fact_sources SET work_id = 'testroad-b' WHERE id = 'testroad-part'`,
      );
      const sources = [
        { id: "testroad-part", fact: "part:tires", work_id: "testroad-b" },
        { id: "testroad-reg", fact: "registration_expires", work_id: "testroad-b" },
      ];
      expect((yield* call("get_record", item)).vehicle_fact_sources).toEqual(sources);
      expect((yield* call("save_item", { id: vehicle, data: { parts: null } })).refused).toContain(
        "testroad-b",
      );
      expect((yield* call("delete_record", { type: "work", id: "testroad-b" })).refused).toContain(
        "undo",
      );
      const edit = yield* call("log_vehicle_service", { id: "testroad-a", vehicle, services: [] });
      const paperwork = yield* call("log_vehicle_service", {
        id: "testroad-a",
        vehicle,
        purpose: "paperwork",
      });
      const replacement = { change_id: "testroad-replacement" };
      const blocked = yield* call("undo", replacement);
      expect(blocked.refused).toContain("testroad-a");
      expect(blocked.refused).toContain(edit.change_id);
      expect(blocked.refused).not.toContain(paperwork.change_id);
      expect((yield* call("get_record", item)).vehicle_fact_sources).toEqual(sources);
      yield* call("undo", { change_id: paperwork.change_id });
      yield* call("undo", { change_id: edit.change_id });
      expect(yield* call("undo", replacement)).toMatchObject({
        restored: [{ id: "testroad-part" }],
      });
      const removed = yield* call("delete_record", item);
      expect(removed.removed).toHaveLength(5);
      expect((yield* call("undo", { change_id: removed.change_id })).put_back).toHaveLength(5);
      expect(yield* call("get_record", item)).toMatchObject({
        data,
        vehicle_fact_sources: [{ ...sources[0], work_id: "testroad-a" }, sources[1]],
      });
    }),
  ),
);
