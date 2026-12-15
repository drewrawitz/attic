import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vite-plus/test";
import { aFile, posting } from "./support/files.ts";
import { stack, test } from "./support/harness.ts";
import { callOnWorker, mcp } from "./support/mcp-client.ts";
import { backup, client, migrationHistory, restore } from "./support/restore.ts";
import { ALLOWED_ACCOUNT, tokenFor } from "./support/sign-in.ts";

// Restore needs an empty database and bucket, even on a second run.
vi.hoisted(() => vi.stubEnv("ALCHEMY_TEST_STAGE", `vehicles_${Date.now()}`));

const invoice = aFile("Summit Tire: rotations included for the life of this set");
const fit = {
  value: "205/55 R16",
  source: "Wagon manual, p. 42",
  applies_to: "2021 LX",
  checked_on: "2025-03",
};
const tires = { name: "Touring", model: "Road 2", size: "205/55 R16" };
const benefit = {
  service: "tire-rotation",
  description: "Rotations included for the life of this set.",
};
const rotation = {
  service: "tire-rotation",
  description: "Rotate in 5,000 miles or in March, whichever comes first.",
  in_miles: 5000,
  next_due: "2026-03",
  whichever_first: true,
};

// No token, record ids or save results cross into this client.
const findWagon = async (url: string) => {
  const token = await tokenFor(url, ALLOWED_ACCOUNT);
  const call = client(url, token);
  const { message } = await mcp(url, { method: "tools/list" }, token);
  const { result } = message as {
    result: { tools: { name: string; inputSchema: { properties: object } }[] };
  };
  const schema = await call("get_schema", {});
  for (const [tool, guidance, fields] of [
    ["get_vehicle", schema.vehicles, ["vehicle", "section", "service", "since_work"]],
    [
      "log_vehicle_service",
      schema.data_keys.work.vehicle_service,
      ["services", "recommendations", "resolve_current", "registration_expires"],
    ],
    ["save_item", schema.data_keys.item.vehicle_specs, []],
  ] as const) {
    const listed = result.tools.find(({ name }) => name === tool);
    expect(listed).toBeDefined();
    expect(guidance).toContain(tool);
    for (const field of fields) {
      expect(guidance).toContain(field);
      expect(listed?.inputSchema.properties).toHaveProperty(field);
    }
  }

  const owner = await call("search", { words: "I", types: ["family_member"] });
  expect(owner.results).toMatchObject([{ name: "Lee", is_user: 1 }]);
  const cars = await call("search", {
    words: "Blue wagon",
    types: ["item"],
    family_member: owner.results[0].id,
  });
  expect(cars.results).toMatchObject([{ name: "Blue wagon", property: "River House" }]);
  const vehicle = cars.results[0].id;
  const reference = await call("get_vehicle", { vehicle });
  return { call, vehicle, reference };
};

// Follow the Item to the installation, then the shop's terms to the original file.
const recall = async (url: string) => {
  const { call, vehicle, reference } = await findWagon(url);
  const since_work = reference.parts.tires.source_work_id;
  expect(reference).toMatchObject({
    owners: [{ name: "Lee" }, { name: "Sam" }],
    year: 2021,
    trim: "LX",
    vehicle_specs: { tires: fit },
    mileage: { last: { title: "Safety check", date: "2025-10-14", miles: 23500 } },
  });
  expect(reference.parts.tires).toEqual({ ...tires, source_work_id: expect.any(String) });
  const inspection = await call("get_record", { type: "work", id: reference.mileage.last.id });
  expect(inspection).toMatchObject({
    property_id: null,
    data: { odometer: 23500, odometer_unit: "mi" },
    documents: [{ title: "Safety invoice" }, { title: "Safety payment" }],
  });

  const history = await call("get_vehicle", { vehicle, section: "history", since_work });
  expect(history).toMatchObject({
    mileage: {
      last: reference.mileage.last,
      baseline: { id: since_work, date: "2025-03", miles: 20000 },
      distance_miles: 3500,
      through: "2025-10-14",
    },
    totals: [
      { shared: false, known_cost: 1495, unknown_costs: 1 },
      { shared: true, known_cost: 40, work_count: 1 },
    ],
    work: [
      { shared: true, cost: 40 },
      { id: inspection.id, cost: 45 },
      {
        id: since_work,
        cost: 850,
        services: [
          { slug: "mount-tires", installed_part: tires, benefits: [benefit] },
          { slug: "alignment" },
          { slug: "oil-change" },
        ],
      },
      { date: "2023-06", services: [{ benefits: [{ description: "First rotation only." }] }] },
      { date: "2022-06", odometer_miles: 8000 },
    ],
  });
  const { advice } = await call("get_vehicle", {
    vehicle,
    section: "advice",
    service: "tire-rotation",
  });
  expect(advice).toMatchObject([
    {
      kind: "benefit",
      ...benefit,
      work_id: since_work,
      vendor: "Summit Tire",
      documents: [{ kind: "receipt" }],
    },
    {
      kind: "recommendation",
      ...rotation,
      work_id: since_work,
      status: "open",
      threshold_miles: 25000,
    },
  ]);
  // Today's dashboard reading stays in the conversation.
  expect(24100 - history.mileage.baseline.miles).toBe(4100);
  expect(advice[1].threshold_miles - 24100).toBe(900);

  const receipt = advice[0].documents[0].id;
  const evidence = await call("get_vehicle", { vehicle, section: "documents" });
  expect(evidence.documents).toMatchObject([
    { id: inspection.documents[0].id, attached_to: [{ id: vehicle }, { id: inspection.id }] },
    { id: inspection.documents[1].id, attached_to: [{ id: inspection.id }] },
    { id: receipt, attached_to: [{ id: vehicle }, { id: since_work }] },
  ]);
  for (const [id, bytes] of [
    [receipt, invoice],
    [inspection.documents[0].id, Buffer.from("Safety invoice")],
    [inspection.documents[1].id, Buffer.from("Safety payment")],
  ]) {
    const { link } = await call("get_document_link", { id });
    const file = await fetch(link);
    expect(file.status).toBe(200);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(bytes);
  }
  return { vehicle, work: since_work, receipt };
};

test(
  "a fresh client traces the current tires and their Receipt through migration, a move and undo",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const { sql } = migrationHistory().find(({ name }) => name === "0013_qualified_names.sql")!;
    const source = sql + readFileSync("test/support/before-0014.sql", "utf8");
    const { path } = yield* Effect.promise(() =>
      backup(source, [
        { key: "invoice", body: Buffer.from("Safety invoice"), type: "application/pdf" },
        { key: "slip", body: Buffer.from("Safety payment"), type: "application/pdf" },
      ]),
    );
    expect(yield* restore(path)).toMatchObject({ filesChecked: 2, documentsWithoutFile: 0 });

    yield* Effect.promise(async () => {
      const token = await tokenFor(url!, ALLOWED_ACCOUNT);
      const call = client(url!, token);
      const query = async (sql: string) => (await call("query", { sql })).rows;
      const refused = async (tool: string, input: unknown) => {
        const { result } = await callOnWorker(url!, token, tool, input);
        expect(result?.isError).toBe(true);
        return result!.content[0].text;
      };
      const undo = (change_id: string) => call("undo", { change_id });
      const vehicle = "id-0001";
      const item = { type: "item", id: vehicle };
      const original = await call("get_record", item);
      expect(original.vehicle_fact_sources).toEqual([]);
      expect((await call("get_vehicle", { vehicle })).parts).toEqual(original.data.parts);
      const replay = await call("log_work", {
        id: "check",
        data: { odometer: 23500 },
        idempotency_key: "correct-reading",
      });
      expect(replay).toMatchObject({ change_id: "id-0003", replayed: true, work_id: "check" });

      // Compare raw JSON and snapshots, not just what the curated tools show.
      const before = new DatabaseSync(":memory:");
      try {
        before.exec(source);
        for (const table of [
          "items",
          "item_owners",
          "work",
          "work_items",
          "documents",
          "document_links",
          "changes",
          "change_records",
        ]) {
          const select = `SELECT * FROM ${table} ORDER BY rowid`;
          expect(await query(select), table).toEqual(before.prepare(select).all());
        }
      } finally {
        before.close();
      }
      expect(await query("SELECT * FROM vehicle_fact_sources")).toEqual([]);
      const controls = async () => ({
        canoe: await call("get_record", { type: "item", id: "canoe" }),
        other: await call("get_record", { type: "item", id: "other" }),
        shared: await call("get_record", { type: "work", id: "shared" }),
      });
      const untouched = await controls();

      // The client has the User's approval to keep the manual's specification.
      await call("save_item", { id: vehicle, data: { vehicle_specs: { tires: fit } } });
      const mount = { slug: "mount-tires", installed_part: { slug: "tires", ...tires } };
      const visit = {
        vehicle,
        kind: "maintenance",
        title: "Spring service",
        vendor: "Summit Tire",
        date: "2025-03",
        odometer_miles: 20000,
        cost: 850,
        services: [
          { ...mount, benefits: [benefit] },
          { slug: "alignment" },
          { slug: "oil-change" },
        ],
        recommendations: [rotation],
        idempotency_key: "spring-service",
      };
      const changes = async () => (await query("SELECT count(*) AS n FROM changes"))[0].n;
      const prior = await changes();
      expect(await refused("log_vehicle_service", visit)).toMatch(/part:tires.*resolve_current/);
      expect(await changes()).toBe(prior);
      const confirmed = { ...visit, resolve_current: [{ fact: "part:tires", use_new: true }] };
      const installed = await call("log_vehicle_service", confirmed);
      expect(installed.record.property_id).toBeNull();
      expect(await call("log_vehicle_service", confirmed)).toMatchObject({
        change_id: installed.change_id,
        replayed: true,
      });
      expect(await changes()).toBe(prior + 1);
      const older = await call("log_vehicle_service", {
        vehicle,
        kind: "maintenance",
        title: "Prior set",
        date: "2023-06",
        vendor: "Valley Tire",
        services: [{ ...mount, benefits: [{ ...benefit, description: "First rotation only." }] }],
      });
      const moved = await call("save_item", { id: vehicle, property: "River House" });
      const work = { type: "work", id: installed.record.id };
      const { link } = await call("request_upload_link", {
        title: "Spring invoice",
        kind: "receipt",
        date: visit.date,
        attach_to: [item, work],
      });
      const posted = await posting(link, invoice);
      expect(posted.status).toBe(200);
      const { document_id, change_id } = posted.body as { document_id: string; change_id: string };
      const state = async () => ({
        count: await changes(),
        item: await call("get_record", item),
        work: await call("get_record", work),
      });
      const checkRecall = async () => {
        const saved = await state();
        expect(await recall(url!)).toEqual({ vehicle, work: work.id, receipt: document_id });
        expect(await state()).toEqual(saved);
        expect(await controls()).toEqual(untouched);
      };
      await checkRecall();

      // Remove the later Item edit first. The Receipt alone must still block undo.
      const blockedBy = async (id: string) => {
        const current = await state();
        expect(await refused("undo", { change_id: installed.change_id })).toContain(id);
        expect(await state()).toEqual(current);
      };
      await blockedBy(moved.change_id);
      const moveBack = await undo(moved.change_id);
      const forgetOlder = await undo(older.change_id);
      await blockedBy(document_id);
      const detached = await undo(change_id);
      const reversed = await undo(installed.change_id);
      const restored = await call("get_record", item);
      expect(restored.data).toEqual({ ...original.data, vehicle_specs: { tires: fit } });
      expect(restored).toMatchObject({
        property_id: original.property_id,
        owners: original.owners,
        work: original.work,
        documents: original.documents,
        vehicle_fact_sources: [],
        price: 12000,
        acquired_on: "2021",
      });
      expect((await call("get_vehicle", { vehicle, section: "advice" })).advice).toEqual([]);
      expect(await controls()).toEqual(untouched);
      await undo(reversed.change_id);
      await undo(forgetOlder.change_id);
      await undo(moveBack.change_id);
      await undo(detached.change_id);

      // The pre-migration correction still changes the answer through the same Work.
      const oldReading = await undo(replay.change_id);
      const history = await call("get_vehicle", {
        vehicle,
        section: "history",
        since_work: work.id,
      });
      expect(history.mileage).toMatchObject({
        last: { id: "check", miles: 23400 },
        distance_miles: 3400,
      });
      await undo(oldReading.change_id);
      await checkRecall();

      const renewal = await call("log_vehicle_service", {
        vehicle,
        title: "Renewal",
        kind: "other",
        purpose: "paperwork",
        date: "2026-06",
        registration_expires: "2027-06",
      });
      const id = renewal.record.id;
      const corrected = await call("log_vehicle_service", {
        vehicle,
        id,
        registration_expires: "2028-06",
      });
      const checkExpiry = async (registration_expires: string) => {
        const { call: read, reference } = await findWagon(url!);
        expect(reference).toMatchObject({
          registration_expires,
          registration_expires_work_id: id,
          parts: { tires: { source_work_id: work.id } },
        });
        expect(
          await read("get_record", { type: "work", id: reference.registration_expires_work_id }),
        ).toMatchObject({
          data: { vehicle_service: { registration_expires } },
        });
      };
      await checkExpiry("2028-06");
      await undo(corrected.change_id);
      await checkExpiry("2027-06");
      expect(await controls()).toEqual(untouched);
      expect(await query("SELECT * FROM pragma_foreign_key_check")).toEqual([]);
    });
  }),
  { timeout: 30_000 },
);
