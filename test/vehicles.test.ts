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
    `DROP TRIGGER IF EXISTS refuse_testroad`,
    `DELETE FROM changes WHERE id = 'testroad-replacement' OR id IN (
       SELECT change_id FROM change_records
        WHERE json_extract(coalesce(after, before), '$.name') ${OURS}
           OR json_extract(coalesce(after, before), '$.title') ${OURS}
           OR entity_id LIKE 'testroad-%')`,
    `DELETE FROM documents WHERE title ${OURS}`,
    `DELETE FROM upload_requests WHERE json_extract(request, '$.title') ${OURS}`,
    `DELETE FROM vehicle_fact_sources WHERE item_id IN (SELECT id FROM items WHERE name ${OURS})`,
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
  "a rotation finds the entire visit after a move, with one Cost across four services and two Receipts",
  asClient((call) =>
    Effect.gen(function* () {
      const cars = yield* call("save_item", {
        items: [{ name: "Testroad Blue", price: 12000 }, { name: "Testroad Green" }],
      });
      const [{ id: vehicle }, { id: other }] = cars.created as Listed[];
      const battery = { slug: "battery", name: "Starter", model: "Arc" };
      const services = [
        { slug: "oil-change" },
        { slug: "tire-rotation", description: "  Rotate all four. " },
        { slug: "battery-replacement", installed_part: battery },
        { slug: "inspection" },
      ];
      const visit = yield* call("log_vehicle_service", {
        vehicle,
        services,
        title: "Testroad Four services",
        vendor: "Testroad Garage",
        date: "2025-03",
        kind: "maintenance",
        cost: 850,
      });
      expect(visit.facts).toEqual({ current: ["part:battery"], historical: [] });
      const id = (visit.record as Fields).id;
      const receipts = yield* Effect.forEach(["A", "B"], (letter) =>
        stored(call, aFile(`Testroad ${letter}`), {
          title: `Testroad Invoice ${letter}`,
          total: 850,
          text: "PRIVATE-TEXT",
          attach_to: [{ type: "work", id }],
        }),
      );
      const inspection = {
        title: "Testroad Safety check",
        kind: "inspection",
        item_ids: [vehicle],
        date: "2026-01-08",
      };
      const logged = yield* call("log_work", {
        work: [
          ...Array.from({ length: 6 }, (_, i) => ({ ...inspection, cost: i === 0 ? 0 : null })),
          { ...inspection, date: "2026" },
          { ...inspection, date: null, item_ids: [vehicle, other], cost: 40 },
          { ...inspection, item_ids: [other], cost: 40 },
        ],
      });
      expect(logged.created).toHaveLength(9);
      const moved = yield* call("save_item", { id: vehicle, property: "Elm Court apartment" });
      expect(moved.record).toMatchObject({
        property: "Elm Court apartment",
        data: { parts: { battery: { model: "Arc" } } },
      });
      const changes = call("query", { sql: "SELECT count(*) AS n FROM changes" });
      const before = yield* changes;
      const history = { vehicle, section: "history" };
      const filtered = yield* call("get_vehicle", { ...history, service: "tire-rotation" });
      expect(filtered).toMatchObject({
        work_count: 1,
        last_work: { ambiguous: false, dated_candidates: [{ work_id: id, date: "2025-03" }] },
        work: [
          {
            id,
            cost: 850,
            shared: false,
            vendor: "Testroad Garage",
            services: services.map(({ slug, description }) => ({
              slug,
              description: description ?? null,
            })),
            documents: receipts.map((id) => ({ id, kind: "receipt" })),
          },
        ],
      });
      expect(JSON.stringify(filtered)).not.toMatch(/PRIVATE|changes|totals/);
      const first = yield* call("get_vehicle", history);
      expect(first).toMatchObject({
        work_count: 9,
        next_offset: 5,
        last_work: {
          ambiguous: true,
          same_day_tie: true,
          overlapping_partial_dates: true,
          dated_count: 7,
          undated_count: 1,
        },
        totals: [
          { purpose: "service", shared: false, known_cost: 850, unknown_costs: 6 },
          { purpose: "service", shared: true, known_cost: 40, unknown_costs: 0 },
        ],
      });
      const second = yield* call("get_vehicle", { ...history, offset: first.next_offset });
      expect(second.work).toHaveLength(4);
      expect(second.last_work).toEqual(first.last_work);
      expect(second.totals).toEqual(first.totals);
      const example = (yield* call("get_schema", {})).vehicle_costs as { sql: string };
      const sql = example.sql.replaceAll("id1", vehicle).replaceAll("id2", other);
      expect((yield* call("query", { sql })).rows).toEqual([
        { known_cost_cents: 93000, unknown_costs: 6 },
      ]);
      expect(yield* changes).toEqual(before);
    }),
  ),
);

test(
  "distance follows the installation and last dated mileage across pages, a correction and undo",
  asClient((call) =>
    Effect.gen(function* () {
      const cars = yield* call("save_item", {
        items: [{ name: "Testroad Pearl" }, { name: "Testroad Onyx" }],
      });
      const [{ id: vehicle }, { id: other }] = cars.created as Listed[];
      const rotation = {
        service: "tire-rotation",
        description: "Rotate in 5,000 miles",
        in_miles: 5000,
      };
      const installation = yield* call("log_vehicle_service", {
        vehicle,
        title: "Testroad Tires",
        kind: "maintenance",
        services: [{ slug: "mount-tires", installed_part: { slug: "tires", name: "Touring" } }],
        recommendations: [rotation],
        date: "2024-02",
        odometer_miles: 20000,
      });
      const since_work = (installation.record as Listed).id;
      const history = { vehicle, section: "history", since_work };
      const read = call("get_vehicle", history);
      const advice = call("get_vehicle", { vehicle, section: "advice", service: rotation.service });
      expect((yield* read).mileage).toMatchObject({ reason: expect.stringMatching(/No later/) });
      const inspection = yield* call("log_vehicle_service", {
        vehicle,
        title: "Testroad Safety",
        kind: "inspection",
        services: [{ slug: "inspection" }],
        date: "2025-03-11",
        vendor: "Testroad Auto",
        odometer_miles: 23500,
      });
      const last = {
        id: (inspection.record as Listed).id,
        title: "Testroad Safety",
        vendor: "Testroad Auto",
        date: "2025-03-11",
        miles: 23500,
      };
      const visit = { title: "Testroad Check", kind: "inspection", item_ids: [vehicle] };
      const saved = yield* call("log_work", {
        work: [
          ...Array.from({ length: 5 }, (_, i) => ({ ...visit, date: `2025-0${4 + i}` })),
          { ...visit, date: "2023", data: { odometer: 19000, odometer_unit: "mi" } },
          {
            ...visit,
            date: "2025-09",
            item_ids: [vehicle, other],
            data: { odometer_miles: 32000 },
          },
          { ...visit, date: "2025-10", data: { odometer: 40000, odometer_unit: "km" } },
        ],
      });
      expect(saved.created).toHaveLength(8);
      const changes = call("query", { sql: "SELECT count(*) AS n FROM changes" });
      const before = yield* changes;
      const expected = {
        baseline: { id: since_work, title: "Testroad Tires", date: "2024-02", miles: 20000 },
        last,
        distance_miles: 3500,
        through: last.date,
        excluded: [
          { issue: expect.stringMatching(/unit/) },
          { issue: expect.stringMatching(/Shared/) },
        ],
      };
      const first = yield* read;
      expect(first).toMatchObject({ next_offset: 5, mileage: expected });
      const filtered = yield* call("get_vehicle", { ...history, service: "mount-tires" });
      expect(filtered).toMatchObject({
        work: [{ id: since_work, odometer_miles: 20000, recommendations: [rotation] }],
        mileage: expected,
      });
      expect(yield* call("get_vehicle", { ...history, offset: first.next_offset })).toMatchObject({
        work: [{}, {}, { id: last.id }, { id: since_work }, { odometer_miles: 19000 }],
        mileage: expected,
      });
      expect(yield* call("get_vehicle", { vehicle })).toMatchObject({
        mileage: { last },
        parts: { tires: { source_work_id: since_work } },
      });
      const terms = yield* advice;
      expect(terms.advice).toMatchObject([
        { work_id: since_work, baseline_miles: 20000, threshold_miles: 25000 },
      ]);
      expect((yield* call("get_vehicle", { ...history, vehicle: other })).refused).toContain(
        "since_work",
      );
      const { baseline } = first.mileage as { baseline: { miles: number } };
      expect(24100 - baseline.miles).toBe(4100);
      expect(yield* changes).toEqual(before);
      const correction = yield* call("log_vehicle_service", {
        vehicle,
        id: since_work,
        odometer_miles: 20100,
      });
      expect((yield* read).mileage).toMatchObject({ distance_miles: 3400 });
      expect((yield* advice).advice).toMatchObject([
        { baseline_miles: 20100, threshold_miles: 25100 },
      ]);
      yield* call("undo", { change_id: correction.change_id });
      expect((yield* read).mileage).toEqual(first.mileage);
      expect(yield* advice).toEqual(terms);
    }),
  ),
);

test(
  "D1 saves a backfill and a renewal by event date, and replays only the original decisions after undo",
  asClient((call) =>
    Effect.gen(function* () {
      const car = yield* call("save_item", { name: "Testroad Coupe" });
      const vehicle = (car.record as Fields).id;
      const visit = { vehicle, title: "Testroad Install", kind: "maintenance" };
      const tires = { slug: "tires", name: "Road", size: "205/55 R16" };
      const fit = (model: string) => ({ slug: "mount", installed_part: { ...tires, model } });
      const march = yield* call("log_vehicle_service", {
        ...visit,
        date: "2025-03",
        services: [fit("B")],
      });
      const id = (march.record as Fields).id;
      const backfill = {
        ...visit,
        date: "2022-06",
        services: [
          fit("A"),
          { slug: "replace", installed_part: { slug: "battery", name: "Starter" } },
        ],
        idempotency_key: "testroad-2022",
      };
      const old = yield* call("log_vehicle_service", backfill);
      expect(old.facts).toEqual({ current: ["part:battery"], historical: ["part:tires"] });
      expect((yield* call("log_vehicle_service", { vehicle, id, date: "2021" })).refused).toContain(
        "part:tires",
      );
      const correction = yield* call("log_vehicle_service", { vehicle, id, services: [fit("B2")] });
      expect(yield* call("get_vehicle", { vehicle })).toMatchObject({
        parts: { tires: { model: "B2" }, battery: { name: "Starter" } },
      });
      const mounts = { vehicle, section: "history", service: "mount" };
      expect(yield* call("get_vehicle", mounts)).toMatchObject({
        work: [{ id }, { date: "2022-06" }],
      });
      expect((yield* call("undo", { change_id: old.change_id })).refused).toContain(
        correction.change_id,
      );
      yield* call("undo", { change_id: correction.change_id });
      yield* call("undo", { change_id: old.change_id });
      const replay = yield* call("log_vehicle_service", backfill);
      expect(replay).toMatchObject({ change_id: old.change_id, facts: old.facts, replayed: true });
      expect(replay).not.toHaveProperty("record");
      expect((yield* call("get_vehicle", mounts)).work_count).toBe(1);
      const renewal = {
        ...visit,
        purpose: "paperwork",
        date: "2026",
        registration_expires: "2027-06",
      };
      yield* call("log_vehicle_service", renewal);
      const next = { ...renewal, date: "2027-01", registration_expires: "2028-06" };
      const saved = yield* call("log_vehicle_service", next);
      const item = call("get_record", { type: "item", id: vehicle });
      expect((yield* item).data).toEqual({
        parts: { tires: { name: tires.name, size: tires.size, model: "B" } },
        vehicle: { registrations: [{ expires_on: "2028-06" }] },
      });
      const expiry = "vehicle.registrations.0.expires_on";
      const undone = yield* call("undo", { change_id: saved.change_id });
      expect((yield* item).data).toHaveProperty(expiry, "2027-06");
      yield* call("undo", { change_id: undone.change_id });
      const renewalId = (saved.record as Fields).id;
      expect(yield* call("get_vehicle", { vehicle })).toMatchObject({
        registration_expires: "2028-06",
        registration_expires_work_id: renewalId,
        parts: { tires: { source_work_id: id } },
      });
      expect((yield* call("get_vehicle", { vehicle, section: "history" })).work).toMatchObject([
        { id: renewalId, registration_expires: "2028-06" },
        { registration_expires: "2027-06" },
        { id, services: [fit("B")] },
      ]);
      const overlap = { ...renewal, date: "2027-01-25", registration_expires: "2028-03" };
      expect((yield* call("log_vehicle_service", overlap)).refused).toContain("resolve_current");
      const resolved = yield* call("log_vehicle_service", {
        ...overlap,
        resolve_current: [{ fact: "registration_expires", use_new: true }],
      });
      expect(resolved.facts).toEqual({ current: ["registration_expires"], historical: [] });
      expect((yield* item).data).toHaveProperty(expiry, "2028-03");
    }),
  ),
);

test(
  "advice follows the original Work and only the current set's rotation terms survive a replacement",
  asClient((call) =>
    Effect.gen(function* () {
      const car = yield* call("save_item", { name: "Testroad Touring" });
      const vehicle = (car.record as Fields).id;
      const visit = { vehicle, kind: "maintenance", title: "Testroad Tires" };
      const installed_part = { slug: "tires", name: "Touring", size: "205/55 R16" };
      const service = "tire-rotation";
      const fit = (description: string) => ({
        slug: "mount-tires",
        installed_part,
        benefits: [{ service, description }],
      });
      const original = fit("  Rotations included for the life of this set. ");
      const oil = { service: "oil-change", description: "Change in 5k", in_miles: 5000 };
      const recap = {
        ...visit,
        vendor: "Testroad West",
        date: "2024-01",
        odometer_miles: 48250,
        services: [original],
        recommendations: [oil],
        idempotency_key: "testroad-terms",
      };
      const state = call("query", {
        sql: `SELECT count(*) AS changes,
        (SELECT count(*) FROM work) AS visits, (SELECT count(*) FROM vendors) AS vendors,
        (SELECT count(*) FROM vehicle_fact_sources) AS sources FROM changes`,
      });
      const before = yield* state;
      expect(before.rows).toHaveLength(1);
      const bad = yield* call("log_vehicle_service", {
        ...recap,
        recommendations: [...Array.from({ length: 49 }, () => oil), { ...oil, at_miles: 53250 }],
      });
      expect(bad.refused).toContain("recommendations.49.in_miles");
      expect(yield* state).toEqual(before);
      const first = yield* call("log_vehicle_service", recap);
      const id = (first.record as Fields).id;
      expect(yield* call("log_vehicle_service", recap)).toMatchObject({
        change_id: first.change_id,
        replayed: true,
      });
      const receipt = yield* stored(call, aFile("Testroad tire purchase"), {
        title: "Testroad Terms",
        text: "PRIVATE-INVOICE",
        attach_to: [{ type: "work", id }],
      });
      const advice = { vehicle, section: "advice" };
      const leads = call("get_vehicle", { ...advice, service });
      const initial = yield* leads;
      expect(initial.advice).toMatchObject([
        {
          ...original.benefits[0],
          kind: "benefit",
          part_slug: "tires",
          work_id: id,
          vendor: recap.vendor,
          documents: [{ id: receipt, kind: "receipt" }],
        },
      ]);
      expect(initial.note).toContain("eligibility");
      expect(JSON.stringify(initial)).not.toContain("PRIVATE");
      expect(
        (yield* call("get_vehicle", { vehicle, section: "history", service })).work_count,
      ).toBe(0);
      const second = fit("First rotation only");
      const replacement = yield* call("log_vehicle_service", {
        ...visit,
        vendor: "Testroad East",
        date: "2025",
        services: [second, { slug: oil.service }],
        recommendations: [{ ...oil, description: "Return in 5k" }],
      });
      const next = (replacement.record as Fields).id;
      expect((yield* leads).advice).toMatchObject([
        {
          ...second.benefits[0],
          vendor: "Testroad East",
          work_id: next,
          documents: [],
        },
      ]);
      const reference = call("get_vehicle", { vehicle });
      expect((yield* reference).parts).toEqual({
        tires: { name: "Touring", size: installed_part.size, source_work_id: next },
      });
      const history = yield* call("get_vehicle", { vehicle, section: "history" });
      expect(history.work).toMatchObject([
        { id: next, services: [second, { slug: oil.service }] },
        { id, services: [original], recommendations: [oil], documents: [{ id: receipt }] },
      ]);
      const oils = call("get_vehicle", { ...advice, service: oil.service });
      expect((yield* oils).advice).toMatchObject([
        { status: "open", mileage_issue: expect.any(String) },
        { status: "satisfied", threshold_miles: 53250, work_id: id },
      ]);
      yield* call("undo", { change_id: replacement.change_id });
      expect(yield* leads).toEqual(initial);
      expect((yield* reference).parts).toMatchObject({ tires: { source_work_id: id } });
      expect((yield* oils).advice).toMatchObject([{ status: "open", threshold_miles: 53250 }]);
    }),
  ),
);

test(
  "due follows the current renewal through backfill, blocked undo and restoration",
  asClient((call) =>
    Effect.gen(function* () {
      const due = call("due", { days: 800 });
      const year = Number(String((yield* due).today).slice(0, 4));
      const prior = { state: "OR", plate: "OLD", expires_on: `${year + 1}-04` };
      const plate = { state: "WA", plate: "NEW", issued_on: `${year - 4}-09` };
      const titles = [{ state: "WA", number: "PRIVATE", received: true }];
      const car = yield* call("save_item", {
        name: "Testroad Sedan",
        data: { vehicle: { registrations: [plate, prior], titles } },
      });
      const vehicle = (car.record as Fields).id;
      const paperwork = call("get_vehicle", { vehicle, section: "paperwork" });
      const renew = (date: string, registration_expires: string) =>
        call("log_vehicle_service", {
          vehicle,
          title: "Testroad Renewal",
          kind: "other",
          purpose: "paperwork",
          date,
          registration_expires,
        });
      const deadlines = due.pipe(
        Effect.map(({ deadlines }) => (deadlines as Listed[]).filter(({ id }) => id === vehicle)),
      );
      const expiry = (date: string) => [
        { id: vehicle, reason: "registration_expires", date, approximate: true },
      ];
      const first = `${year + 1}-06`;
      const current = `${year + 1}-03`;
      const former = yield* renew(`${year - 4}-08`, prior.expires_on);
      expect(former.facts).toMatchObject({ historical: ["registration_expires"] });
      expect(yield* deadlines).toEqual([]);
      yield* renew(`${year - 3}`, first);
      const latest = yield* renew(`${year - 1}`, current);
      const old = yield* renew(`${year - 2}`, `${year + 1}-09`);
      expect(old.facts).toMatchObject({ historical: ["registration_expires"] });
      expect(yield* paperwork).toMatchObject({
        registrations: [{ ...plate, expires_on: current }, prior],
        titles,
      });
      expect(yield* deadlines).toMatchObject(expiry(current));
      expect((yield* call("undo", { change_id: latest.change_id })).refused).toContain(
        "registration_expires",
      );
      expect(yield* deadlines).toMatchObject(expiry(current));
      yield* call("undo", { change_id: old.change_id });
      yield* call("undo", { change_id: latest.change_id });
      expect(yield* deadlines).toMatchObject(expiry(first));
      expect(yield* paperwork).toMatchObject({
        registrations: [{ ...plate, expires_on: first }, prior],
        titles,
      });
      const replacement = yield* call("save_item", {
        id: vehicle,
        data: {
          vehicle: {
            registrations: [
              { state: "WA", plate: "OTHER" },
              { ...plate, expires_on: first },
              prior,
            ],
          },
        },
      });
      expect(replacement.removed).toMatchObject([{ type: "vehicle_fact_source" }]);
      expect(yield* deadlines).toEqual([]);
      yield* call("undo", { change_id: replacement.change_id });
      expect(yield* deadlines).toMatchObject(expiry(first));
    }),
  ),
);

test(
  "shop hints and registration follow the car independently through a move, undo and sale",
  asClient((call) =>
    Effect.gen(function* () {
      const name = "Testroad Coupe";
      const car = yield* call("save_item", { name, clear: ["property"] });
      expect(car.record).toMatchObject({ property_id: null });
      const vehicle = (car.record as Listed).id;
      const due = call("due", { days: 90 });
      const { today, through } = yield* due;
      const month = String(through).slice(0, 7);
      const year = Number(String(today).slice(0, 4));
      const renew = (date: string, registration_expires: string) =>
        call("log_vehicle_service", {
          vehicle,
          title: "Testroad Renewal",
          kind: "other",
          purpose: "paperwork",
          date,
          registration_expires,
        });
      yield* renew(`${year - 2}`, month);
      const oil = {
        service: "oil",
        description: "Oil or 53,250 miles",
        at_miles: 53250,
        whichever_first: true,
      };
      const filter = { service: "filter", description: "Replace cabin filter", declined: true };
      const visit = { vehicle, title: "Testroad Inspection", kind: "inspection" };
      const saved = yield* call("log_vehicle_service", {
        ...visit,
        date: `${year - 1}`,
        recommendations: [
          { ...oil, next_due: month },
          { service: "rotation", description: "Rotate in 5,000 miles", in_miles: 5000 },
          { ...filter, next_due: month },
        ],
      });
      const id = (saved.record as Listed).id;
      const dates = due.pipe(
        Effect.map(({ hints, deadlines }) => ({
          hints: (hints as Listed[]).filter((hint) => hint.id === id),
          deadlines: (deadlines as Listed[]).filter((deadline) => deadline.id === vehicle),
        })),
      );
      const coupe = { type: "item", id: vehicle, name };
      const hint = {
        type: "work",
        id,
        name: visit.title,
        targets: [coupe],
        reason: "next_due",
        work_date: `${year - 1}`,
        date: month,
        approximate: true,
        status: "open",
        matches: [],
      };
      const hints = [
        { ...hint, ...oil, recommendation_index: 0 },
        { ...hint, ...filter, recommendation_index: 2 },
      ];
      const deadlines = [
        { ...coupe, reason: "registration_expires", date: month, approximate: true },
      ];
      expect(yield* dates).toEqual({ hints, deadlines });
      const moved = yield* call("save_item", { id: vehicle, property: "Elm Court apartment" });
      expect(moved.record).toMatchObject({ property: "Elm Court apartment" });
      expect(yield* dates).toEqual({ hints, deadlines });
      const done = yield* call("log_vehicle_service", {
        ...visit,
        date: today,
        services: [{ slug: "oil" }],
      });
      expect(yield* dates).toEqual({ hints: [hints[1]], deadlines });
      const renewal = yield* renew(String(today), `${year + 2}-06`);
      expect(yield* dates).toEqual({ hints: [hints[1]], deadlines: [] });
      yield* call("undo", { change_id: done.change_id });
      expect(yield* dates).toEqual({ hints, deadlines: [] });
      yield* call("undo", { change_id: renewal.change_id });
      expect(yield* dates).toEqual({ hints, deadlines });
      yield* call("save_item", { id: vehicle, status: "sold" });
      expect(yield* dates).toEqual({ hints: [], deadlines: [] });
    }),
  ),
);

test(
  "D1 rolls back the whole visit at the Item and final source writes, then saves and undoes 50 Parts",
  asClient((call) =>
    Effect.gen(function* () {
      const car = yield* call("save_item", { name: "Testroad Van" });
      const vehicle = (car.record as Fields).id;
      const recap = {
        vehicle,
        title: "Testroad Refit",
        vendor: "Testroad Works",
        kind: "repair",
        date: "2026",
        idempotency_key: "testroad-refit",
        services: Array.from({ length: 50 }, (_, i) => ({
          slug: `fit-${i}`,
          installed_part: { slug: `part-${i}`, name: `Part ${i}` },
        })),
      };
      const state = call("query", {
        sql: `SELECT data, (SELECT count(*) FROM work) AS work_count,
                     (SELECT count(*) FROM vendors) AS vendors,
                     (SELECT count(*) FROM vehicle_fact_sources) AS sources,
                     (SELECT count(*) FROM changes) AS changes,
                     (SELECT count(*) FROM change_records) AS records
                FROM items WHERE name = 'Testroad Van'`,
      });
      const before = yield* state;
      expect(before.rows).toMatchObject([{ data: "{}" }]);
      for (const failure of [
        "BEFORE UPDATE ON items",
        "BEFORE INSERT ON vehicle_fact_sources WHEN NEW.fact = 'part:part-49'",
      ]) {
        yield* onDatabase(`CREATE TRIGGER refuse_testroad ${failure}
          BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`);
        expect((yield* call("log_vehicle_service", recap)).refused).toContain("did not expect");
        expect(yield* state).toEqual(before);
        yield* onDatabase("DROP TRIGGER refuse_testroad");
      }
      const saved = yield* call("log_vehicle_service", recap);
      expect(saved.created).toHaveLength(52);
      expect(saved.updated).toMatchObject([{ type: "item", id: vehicle }]);
      const reversed = yield* call("undo", { change_id: saved.change_id });
      expect(reversed.taken_out).toHaveLength(52);
      expect(yield* call("get_record", { type: "item", id: vehicle })).toMatchObject({
        work: [],
        vehicle_fact_sources: [],
        data: {},
      });
      // Restoring all 50 pointers checks the Item and its source Work together.
      expect((yield* call("undo", { change_id: reversed.change_id })).put_back).toHaveLength(52);
      const source_work_id = (saved.record as Listed).id;
      expect((yield* call("get_vehicle", { vehicle })).parts).toEqual(
        Object.fromEntries(
          recap.services.map(({ installed_part: { slug, name } }) => [
            slug,
            { name, source_work_id },
          ]),
        ),
      );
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
