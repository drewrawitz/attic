import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient, Statement } from "effect/sql";
import { getRecord } from "../../src/tools/get-record.ts";
import { getVehicle } from "../../src/tools/get-vehicle.ts";
import { logVehicleService } from "../../src/tools/log-vehicle-service.ts";
import { saveItem } from "../../src/tools/save-item.ts";
import { search } from "../../src/tools/search.ts";
import { answer, callAsClient } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

const history = (filters = {}) =>
  callAsClient(getVehicle, { vehicle: "car", section: "history", ...filters }).pipe(
    Effect.map(answer),
  );
const garage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO properties (id, name) VALUES ('old','Creek'), ('new','Cove')`;
  yield* sql`INSERT INTO items (id, name, property_id, price_cents, data) VALUES
    ('car','Comet','old',900000,'{"vin":"PRIVATE-vin"}'), ('other','Comet','old',NULL,'{}')`;
  return sql;
});

it.effect("a performed slug finds the whole visit and both Receipts behind six newer visits", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    const services = [
      { slug: "oil-change", description: "  Drain & refill\n synthetic. " },
      { slug: "tire-rotation", description: "Rotate all four" },
      { slug: "battery-replacement" },
      { slug: "inspection" },
    ];
    const visit = {
      title: "Shop visit",
      kind: "maintenance",
      date: "2023-06-12",
      vendor: "Kite Auto",
      cost: 850,
    };
    const saved = answer(
      yield* callAsClient(logVehicleService, {
        vehicle: "car",
        ...visit,
        services,
        note: "PRIVATE-note",
      }),
    );
    const { id, vendor_id } = saved.record as { id: string; vendor_id: string };
    yield* sql`INSERT INTO documents (id, kind, title, total_cents, text, r2_key, mime_type, sha256) VALUES
      ('a','receipt','Invoice',85000,'PRIVATE-text','k1','application/pdf','h1'),
      ('b','receipt','Payment',85000,'PRIVATE-text','k2','application/pdf','h2')`;
    yield* sql`INSERT INTO document_links VALUES ('a','work',${id}), ('b','work',${id}), ('a','item','car')`;
    yield* sql`INSERT INTO work (id, title, kind, date, cost_cents, data)
      SELECT value, 'Check', 'inspection', '2024-0' || value, CASE WHEN value = 1 THEN 4000 ELSE 0 END,
             '{"vehicle_service":{"services":[{"slug":"inspection"}],"recommendations":[{"slug":"tire-rotation"}]}}'
        FROM json_each('[1,2,3,4,5,6]')`;
    yield* sql`INSERT INTO work_items SELECT id, 'car' FROM work WHERE id <> ${id}`;
    yield* sql`INSERT INTO work (id, title, kind, date, cost_cents) VALUES ('separate','Check','inspection','2024-01',4000)`;
    yield* sql`INSERT INTO work_items VALUES ('1','other'), ('separate','other')`;
    const changes = sql`SELECT count(*) AS n FROM changes`;
    const before = yield* changes;
    const first = yield* history();
    expect(first).toMatchObject({
      work_count: 7,
      page_size: 5,
      offset: 0,
      next_offset: 5,
      work: ["6", "5", "4", "3", "2"].map((id) => ({ id })),
      totals: [
        { purpose: "service", shared: false, work_count: 6, known_cost: 850, unknown_costs: 0 },
        { purpose: "service", shared: true, work_count: 1, known_cost: 40, unknown_costs: 0 },
      ],
    });
    const next = yield* history({ offset: first.next_offset });
    expect(next).toMatchObject({
      work_count: 7,
      offset: 5,
      work: [{ id: "1", shared: true, cost: 40 }, { id }],
      totals: first.totals,
    });
    expect(next).not.toHaveProperty("next_offset");
    const other = yield* history({ vehicle: "other" });
    const costs = new Map<string, number>();
    for (const page of [first, next, other]) {
      for (const work of page.work as { id: string; cost: number }[]) costs.set(work.id, work.cost);
    }
    expect([...costs.values()].reduce((sum, cost) => sum + cost, 0)).toBe(930);

    const match = yield* history({ service: "tire-rotation" });
    expect(match).toMatchObject({
      id: "car",
      name: "Comet",
      status: "active",
      service: "tire-rotation",
      work_count: 1,
      last_work: {
        ambiguous: false,
        dated_candidates: [{ work_id: id, date: visit.date }],
        undated_count: 0,
      },
      note: expect.stringMatching(/whole visit/),
    });
    expect(match.work).toEqual([
      {
        ...visit,
        id,
        vendor_id,
        purpose: "service",
        shared: false,
        services: services.map(({ slug, description }) => ({
          slug,
          description: description ?? null,
        })),
        documents: [
          { id: "a", kind: "receipt", title: "Invoice" },
          { id: "b", kind: "receipt", title: "Payment" },
        ],
      },
    ]);
    expect(match).not.toHaveProperty("totals");
    expect(JSON.stringify(match)).not.toContain("PRIVATE");
    expect(yield* history({ service: "rotation" })).toMatchObject({
      work: [],
      work_count: 0,
      note: expect.stringMatching(/No structured match.*search.*get_record/),
    });
    expect(yield* changes).toEqual(before);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a move preserves legacy Work, including a Schedule, without counting an id twice", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    yield* sql`INSERT INTO maintenance_schedules (id, item_id, title, interval_days, next_due_on)
      VALUES ('check','car','Check',365,'2027-01-01')`;
    yield* sql`INSERT INTO work (id, title, kind, date, cost_cents, property_id, schedule_id, data) VALUES
      ('both','Routine check','maintenance','2025',0,'old','check','{"vehicle_service":"old"}'),
      ('only','Service','repair','2024',NULL,'old','check','{}'),
      ('shared','Inspection','inspection','2023',4000,NULL,'check','{}'),
      ('legacy','Renewal','other','2022',NULL,'old',NULL,'{"vehicle_service":{"services":["tire-rotation"]}}'),
      ('fee','Fee','inspection',NULL,1234,NULL,NULL,'{"vehicle_service":{"purpose":"paperwork","services":[]}}'),
      ('independent','Inspection','inspection','2024',4000,NULL,NULL,'{}')`;
    yield* sql`INSERT INTO work_items VALUES ('both','car'), ('shared','other'), ('legacy','car'), ('fee','car'), ('independent','other')`;
    expect(answer(yield* callAsClient(saveItem, { id: "car", property: "new" }))).toHaveProperty(
      "change_id",
    );
    const car = yield* history();
    expect(car).toMatchObject({
      work_count: 5,
      work: [
        { id: "both", shared: false, cost: 0, purpose: "service", services: [] },
        { id: "only", shared: false, cost: null, purpose: "service" },
        { id: "shared", shared: true, cost: 40 },
        { id: "legacy", purpose: "unclassified", services: [] },
        { id: "fee", purpose: "paperwork", date: null, cost: 12.34 },
      ],
      totals: [
        { purpose: "paperwork", shared: false, work_count: 1, known_cost: 12.34, unknown_costs: 0 },
        { purpose: "service", shared: false, work_count: 2, known_cost: 0, unknown_costs: 1 },
        { purpose: "service", shared: true, work_count: 1, known_cost: 40, unknown_costs: 0 },
        {
          purpose: "unclassified",
          shared: false,
          work_count: 1,
          known_cost: null,
          unknown_costs: 1,
        },
      ],
      last_work: {
        ambiguous: true,
        dated_candidates: [{ work_id: "both", date: "2025" }],
        undated_count: 1,
        undated_work_ids: ["fee"],
      },
    });
    expect(yield* history({ vehicle: "other" })).toMatchObject({
      work: [
        { id: "independent", shared: false },
        { id: "shared", shared: true },
      ],
      totals: [
        { shared: false, known_cost: 40 },
        { shared: true, known_cost: 40 },
      ],
    });
    expect((yield* history({ service: "tire-rotation" })).work_count).toBe(0);
    expect(
      answer(yield* callAsClient(search, { types: ["work"], words: "Renewal" })).results,
    ).toMatchObject([{ id: "legacy" }]);
    expect(answer(yield* callAsClient(getRecord, { type: "work", id: "legacy" }))).toMatchObject({
      title: "Renewal",
    });
    expect(yield* sql`SELECT count(*) AS n FROM changes`).toEqual([{ n: 1 }]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "candidate dates overlap across pages, with same-day ties and undated Work separate",
  () =>
    Effect.gen(function* () {
      const sql = yield* garage;
      const dates = ["2025-04-20", "2025-04-20", "2025-04-19", "2025-04", "2025-03", "2025", null];
      yield* sql`INSERT INTO work (id, title, kind, date, data)
      SELECT key, 'Check', 'other', value, '{"vehicle_service":{"services":[{"slug":"check"}]}}'
      FROM json_each(${JSON.stringify(dates)})`;
      yield* sql`INSERT INTO work_items SELECT id,'car' FROM work`;
      const last_work = {
        ambiguous: true,
        same_day_tie: true,
        overlapping_partial_dates: true,
        dated_count: 4,
        dated_candidates: [0, 1, 3, 5].map((at) => ({ work_id: String(at), date: dates[at] })),
        undated_count: 1,
        undated_work_ids: ["6"],
      };
      const first = yield* history({ service: "check" });
      expect(first.last_work).toEqual(last_work);
      expect(yield* history({ service: "check", offset: first.next_offset })).toMatchObject({
        last_work,
        work: [{ id: "5" }, { id: "6" }],
        work_count: 7,
      });
      yield* sql`UPDATE work SET date = '2026-05-07' WHERE date IS NOT NULL`;
      const tied = yield* history();
      expect(tied).toMatchObject({
        last_work: {
          ambiguous: true,
          same_day_tie: true,
          overlapping_partial_dates: false,
          dated_count: 6,
          dated_candidates: ["0", "1", "2", "3", "4"].map((work_id) => ({ work_id })),
        },
        note: expect.stringMatching(/query.*offset/),
      });
      yield* sql`UPDATE work SET date = NULL`;
      expect(yield* history({ offset: 8 })).toMatchObject({
        work: [],
        work_count: 7,
        last_work: {
          ambiguous: true,
          dated_candidates: [],
          undated_count: 7,
          undated_work_ids: ["0", "1", "2", "3", "4"],
        },
      });
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("one page of Work and all its evidence take a fixed number of reads", () =>
  Effect.gen(function* () {
    const sql = yield* garage;
    const ids = JSON.stringify(Array.from({ length: 51 }, (_, i) => String(i)));
    yield* sql`INSERT INTO work (id, title, kind) SELECT value, value, 'other' FROM json_each(${ids})`;
    yield* sql`INSERT INTO work_items SELECT id,'car' FROM work`;
    yield* sql`INSERT INTO documents (id, title, r2_key, mime_type, sha256)
      SELECT id, id, id, 'application/pdf', id FROM work`;
    yield* sql`INSERT INTO document_links SELECT documents.id, 'work', work.id FROM documents CROSS JOIN work`;
    for (const offset of [0, 50]) {
      let reads = 0;
      const result = yield* history({ offset }).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          reads++;
          return Effect.succeed(statement);
        }),
      );
      expect(reads).toBe(2);
      expect(result.work_count).toBe(51);
      expect(result.work).toHaveLength(offset === 0 ? 5 : 1);
      for (const piece of result.work as Record<string, unknown>[]) {
        expect(piece.documents).toHaveLength(50);
        expect(piece.lists_cut).toMatch(/documents.*query/);
      }
    }
    expect(yield* sql`SELECT * FROM changes`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("history alone accepts a performed slug and a nonnegative integer offset", () =>
  Effect.gen(function* () {
    yield* garage;
    for (const service of ["Tire-rotation", "rotation ", "", "oil--change"]) {
      expect((yield* history({ service })).refused).toContain("service");
    }
    for (const offset of [-1, 0.5])
      expect((yield* history({ offset })).refused).toContain("offset");
    for (const section of [undefined, "reference", "documents"]) {
      for (const field of [{ service: "check" }, { offset: 0 }]) {
        expect(
          answer(
            yield* callAsClient(getVehicle, {
              vehicle: "car",
              ...(section ? { section } : {}),
              ...field,
            }),
          ).refused,
        ).toMatch(/service.*offset.*history/);
      }
    }
    expect(yield* history({ service: null, offset: null })).toMatchObject({
      work_count: 0,
      offset: 0,
      work: [],
      totals: [],
    });
  }).pipe(Effect.provide(TestDatabase)),
);
