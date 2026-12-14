import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { tools } from "../src/index.ts";
import { AtomicBatch } from "../src/write.ts";
import { answer, callAsClient, readingLog, todayIs, UNEXPECTED } from "./call.ts";
import { TestDatabase } from "./TestDatabase.ts";

// callTool records the supplied name on the Change. Simulate a previous Worker
// without registering an old tool or rewriting a Change after the fact.
const call = (name: string, input: object, recordedAs = name) => {
  const tool = tools.find((tool) => tool.name === name)!;
  return callAsClient({ ...tool, name: recordedAs }, input).pipe(Effect.map(answer));
};

const meal = {
  restaurant: { name: "Fork and Kite", address: "West Plaza" },
  orders: [{ name: "Soup" }, { name: "Tea" }],
  idempotency_key: "lunch",
};

const twice = Effect.fnUntraced(function* (name: string, fields: object, recordedAs = name) {
  const input = { ...fields, idempotency_key: recordedAs };
  const first = yield* call(name, input, recordedAs);
  expect(first.refused, name).toBeUndefined();
  const { record, project, ...receipt } = first;
  const replay = yield* call(name, input);
  expect(replay).toMatchObject({ ...receipt, replayed: true });
  if (project) expect(replay.project_id).toBe((project as { id: string }).id);
  return (record ?? project) as { id: string; restaurant_id: string };
});

it.effect("each save returns its original Change on retry, including Notes and whole lists", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* twice("save_property", { name: "Hill Road" });
    yield* twice("save_space", { name: "Kitchen" });
    yield* twice("save_item_category", { id: "cups", name: "Cups" });
    yield* twice("save_vendor", { name: "Sparrow", note: "Cash only" });
    yield* twice("add_note", { body: "Painted in April" });
    yield* twice("save_item", { items: [{ name: "Mug" }, { name: "Kettle" }] });
    yield* twice("log_work", { work: [{ kind: "repair", title: "Fixed the tap" }] });
    const project = yield* twice("save_property_project", { title: "Lighting" });
    yield* twice("save_project_quote", { project: project.id, vendor: "Sparrow", amount: 12 });
    yield* twice("save_family_member", { name: "Kit" });
    const visit = yield* twice("log_dining_visit", meal);
    yield* twice("save_restaurant", { id: visit.restaurant_id, name: "Fork" });
    yield* twice("save_dish", { restaurant: visit.restaurant_id, name: "Bread" });
    expect(yield* sql`SELECT count(*) AS n FROM changes`).toEqual([{ n: 13 }]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("only the replacement tool can replay an old save with the same checked input", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* call("save_property", { name: "Hill Road" });
    const project = yield* twice("save_property_project", { title: "Lighting" }, "save_project");
    yield* twice("save_project_quote", { project: project.id, vendor: "Sparrow" }, "save_quote");
    yield* twice("log_dining_visit", meal, "log_visit");
    const category = { id: "cups", name: "Cups", idempotency_key: "save_category" };
    yield* twice("save_item_category", category, "save_category");
    expect((yield* call("save_vendor", category)).refused).toContain("save_item_category");
    expect((yield* call("save_item_category", { ...category, name: "Mugs" })).refused).toContain(
      "save_item_category",
    );
    expect(yield* sql`SELECT tool FROM changes ORDER BY rowid`).toEqual([
      { tool: "save_property" },
      { tool: "save_project" },
      { tool: "save_quote" },
      { tool: "log_visit" },
      { tool: "save_category" },
    ]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("retries survive a new day and undo, but another meal gets another key", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const first = yield* call("log_dining_visit", meal);
    expect(first.orders).toHaveLength(2);
    yield* todayIs("2026-05-18");
    expect((yield* call("undo", { change_id: first.change_id })).refused).toBeUndefined();
    expect(yield* call("log_dining_visit", meal)).toMatchObject({
      replayed: true,
      change_id: first.change_id,
      orders: first.orders,
    });
    expect(yield* sql`SELECT id FROM dining_visits`).toEqual([]);
    const second = yield* call("log_dining_visit", { ...meal, idempotency_key: "dinner" });
    expect(second.record).toMatchObject({ date: "2026-05-18" });
    expect(second.change_id).not.toBe(first.change_id);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "the same key accepts reordered fields but refuses changed data, reordered Orders or a different tool",
  () =>
    Effect.gen(function* () {
      const input = { ...meal, data: { a: 1, b: { c: null, d: 2 } } };
      const first = yield* call("log_dining_visit", input);
      expect(
        yield* call("log_dining_visit", {
          ...meal,
          notes: null,
          data: { b: { d: 2, c: null }, a: 1 },
        }),
      ).toMatchObject({
        replayed: true,
        change_id: first.change_id,
      });
      for (const changed of [
        { data: { a: 1, b: { d: 2 } } },
        { orders: [...meal.orders].reverse() },
      ]) {
        expect((yield* call("log_dining_visit", { ...input, ...changed })).refused).toContain(
          "idempotency_key",
        );
      }
      expect(
        (yield* call("save_vendor", { name: "Fork", idempotency_key: "lunch" })).refused,
      ).toContain("log_dining_visit");
      for (const idempotency_key of ["   ", "a".repeat(129)]) {
        expect((yield* call("log_dining_visit", { ...meal, idempotency_key })).refused).toContain(
          "idempotency_key",
        );
      }
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("two callers that both saw an unused key get the same Order ids", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const batch = yield* AtomicBatch;
    // The Restaurant and Dishes exist. No name constraint can prevent a duplicate meal.
    yield* call("log_dining_visit", { ...meal, idempotency_key: null });
    const save = call("log_dining_visit", meal);
    const winner = call("log_dining_visit", meal, "log_visit").pipe(
      Effect.provideService(AtomicBatch, batch),
    );
    const result = yield* save.pipe(
      Effect.provideService(AtomicBatch, {
        run: (statements) => Effect.andThen(winner, batch.run(statements)),
      }),
    );
    const [original] = yield* sql`SELECT id FROM changes WHERE idempotency_key = 'lunch'`;
    expect(result).toMatchObject({
      replayed: true,
      change_id: original!.id,
    });
    expect(result.orders).toEqual(
      yield* sql`
      SELECT id, dish_id FROM dining_orders WHERE visit_id = ${result.visit_id as string} ORDER BY id`,
    );
    expect(yield* sql`SELECT count(*) AS n FROM changes`).toEqual([{ n: 2 }]);
    expect(yield* sql`SELECT count(*) AS n FROM dining_orders`).toEqual([{ n: 4 }]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("an undo before a correction's batch invalidates the plan and leaves the key free", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const batch = yield* AtomicBatch;
    const member = yield* call("save_family_member", { name: "Kit" });
    const first = yield* call("log_dining_visit", meal);
    const id = (first.record as { id: string }).id;
    const [soup, tea] = first.orders as { id: string; dish_id: string }[];
    const edit = yield* call("log_dining_visit", {
      id,
      orders: [
        {
          id: soup.id,
          name: "Tea",
          dish: tea.dish_id,
          reviews: [{ family_member: (member.record as { id: string }).id, rating: 3 }],
        },
      ],
    });
    expect(edit.refused).toBeUndefined();
    const [review] = yield* sql`SELECT id FROM dining_reviews`;
    const correct = (fields: object, change_id: unknown) =>
      call("log_dining_visit", { id, ...fields }).pipe(
        Effect.provideService(AtomicBatch, {
          run: (statements) =>
            Effect.andThen(
              call("undo", { change_id }).pipe(Effect.provideService(AtomicBatch, batch)),
              batch.run(statements),
            ),
        }),
      );
    const correction = yield* correct(
      {
        orders: [{ id: soup.id, reviews: [{ id: review!.id, rating: 4 }] }],
        idempotency_key: "rating",
      },
      edit.change_id,
    );
    expect(yield* sql`SELECT name, dish_id FROM dining_orders WHERE id = ${soup.id}`).toEqual([
      { name: "Soup", dish_id: soup.dish_id },
    ]);
    expect(yield* sql`SELECT id FROM dining_reviews`).toEqual([]);
    expect(correction.refused).toContain("Try again");
    expect(yield* sql`SELECT id FROM changes WHERE idempotency_key = 'rating'`).toEqual([]);
    expect((yield* correct({ notes: "Too hot" }, first.change_id)).refused).toContain("Try again");
    expect(yield* sql`SELECT id FROM dining_visits`).toEqual([]);
    expect(yield* sql`SELECT count(*) AS n FROM changes`).toEqual([{ n: 5 }]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a failed batch leaves its key free, a failed read after a save does not", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const batch = yield* AtomicBatch;
    const save = call("save_vendor", {
      name: "Sparrow",
      note: "Cash only",
      idempotency_key: "plumber",
    });
    yield* sql`CREATE TRIGGER refuse_note BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT, 'stop'); END`;
    expect((yield* readingLog(save)).result.refused).toBe(UNEXPECTED.text);
    yield* sql`DROP TRIGGER refuse_note`;
    const { result, logged } = yield* readingLog(
      save.pipe(
        Effect.provideService(AtomicBatch, {
          run: (steps) =>
            Effect.andThen(
              batch.run(steps),
              Effect.asVoid(sql`ALTER TABLE notes RENAME TO unavailable_notes`),
            ),
        }),
      ),
    );
    expect(result).toMatchObject({
      vendor_id: expect.any(String),
      change_id: expect.any(String),
      note: expect.stringContaining("get_record"),
    });
    expect(logged).toHaveLength(1);
    expect(yield* save).toMatchObject({
      replayed: true,
      change_id: result.change_id,
      created: result.created,
    });
    expect(yield* sql`SELECT count(*) AS n FROM unavailable_notes`).toEqual([{ n: 1 }]);
  }).pipe(Effect.provide(TestDatabase)),
);
