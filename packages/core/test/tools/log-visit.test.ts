import { expect, it } from "@effect/vitest";
import { DateTime, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { deleteRecord } from "../../src/tools/delete-record.ts";
import { getRecord } from "../../src/tools/get-record.ts";
import { logVisit } from "../../src/tools/log-visit.ts";
import { saveDish } from "../../src/tools/save-dish.ts";
import { search } from "../../src/tools/search.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient, todayIs } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

const log = (input: unknown) => callAsClient(logVisit, input).pipe(Effect.map(answer));
const get = (type: string, id: string) =>
  callAsClient(getRecord, { type, id }).pipe(Effect.map(answer));
const remove = (type: string, id: string) =>
  callAsClient(deleteRecord, { type, id }).pipe(Effect.map(answer));
const reverse = (change_id: unknown) => callAsClient(undo, { change_id }).pipe(Effect.map(answer));
const restaurant = { name: "Fork and Kite", address: "Sample plaza West" };
const notes = "I want the ravioli next time for the sage sauce. Kit wants the bisque.";

it.effect("each meal counts, including two on the same local day, even with no Orders", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* TestClock.setTime(Date.parse("2026-05-12T02:00:00Z"));
    const local = Layer.orDie(DateTime.layerCurrentZoneNamed("America/New_York"));
    const first = yield* log({ restaurant }).pipe(Effect.provide(local));
    const branch = { type: "restaurant", id: "id-0001" };
    const meal = { type: "visit", id: "id-0002" };
    expect(first).toMatchObject({
      created: [branch, meal],
      record: { ...meal, date: "2026-05-11", orders: [], attendees: [] },
    });
    const later = yield* log({
      restaurant: { name: " FORK AND kite ", address: " sample PLAZA west " },
      kind: "takeout",
      date: "2026-05-11",
      orders: [],
    });
    expect(later.record).toMatchObject({ restaurant_id: branch.id, kind: "takeout" });
    expect((yield* get("restaurant", branch.id)).visits).toHaveLength(2);
    expect((yield* reverse(first.change_id)).refused).toContain("Visit");
    const east = yield* log({ restaurant: { ...restaurant, address: "East" }, date: "2023" });
    expect(east.created).toHaveLength(2);
    expect((yield* reverse(east.change_id)).taken_out).toHaveLength(2);
    const other = { ...restaurant, name: "Fork and Kit" };
    expect((yield* log({ restaurant: other })).refused).toMatch(
      /Fork and Kite.*id-0001.*save_restaurant.*confirm_distinct/,
    );
    expect((yield* log({ restaurant: other, confirm_distinct: true })).created).toHaveLength(2);
    expect((yield* log({ restaurant })).created).toHaveLength(1);
    expect(yield* sql`SELECT id FROM restaurants`).toHaveLength(2);
  }).pipe(Effect.provide(TestDatabase)),
);

const family = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO family_members (id, name, is_user) VALUES
    ('kit', 'Kit', NULL), ('user', 'Max', 1), ('guest', 'Sam', NULL)`;
});
const plate = { name: "Calamari", description: "  Crispy,\n  with lemon. ", price: 12.3 };
const kit = { id: "kit", name: "Kit" };
const user = { id: "user", name: "Max" };

it.effect("one recap keeps the shared plate, two servings, a taste and future ideas distinct", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* family;
    yield* todayIs("2026-03-01");
    const data = { occasion: "Birthday", service: "Quick" };
    const saved = yield* log({
      restaurant,
      notes,
      data,
      kind: "dine_in",
      attendees: ["guest"],
      orders: [
        { ...plate, ordered_by: ["I", "kit", "user"] },
        {
          name: "Salmon",
          description: "Wild caught",
          ordered_by: ["kit"],
          tasted_by: ["I"],
          modifications: "No salt",
        },
        { name: " salmon ", price: 0, description: "Half portion" },
      ],
    });
    expect(saved.created).toHaveLength(7);
    expect(yield* sql`SELECT name, price_cents FROM dishes ORDER BY name`).toEqual([
      { name: "Calamari", price_cents: 1230 },
      { name: "Salmon", price_cents: 0 },
    ]);
    expect(yield* sql`SELECT tool FROM changes`).toEqual([{ tool: "log_visit" }]);
    expect(yield* sql`SELECT id FROM family_members WHERE data <> '{}'`).toEqual([]);
    const [shared, one, two] = saved.orders as { id: string; dish_id: string }[];
    expect(one.id).not.toBe(two.id);
    expect(one.dish_id).toBe(two.dish_id);
    expect(yield* get("dish", one.dish_id)).toMatchObject({ description: "Wild caught", price: 0 });
    expect(saved.record).toMatchObject({
      notes,
      data,
      attendees: [{ id: "guest" }],
      orders: [
        { ...shared, ...plate, ordered_by: [kit, user], tasted_by: [] },
        {
          ...one,
          price: null,
          description: "Wild caught",
          ordered_by: [kit],
          tasted_by: [user],
          modifications: "No salt",
        },
        { ...two, price: 0, description: "Half portion", ordered_by: [], tasted_by: [] },
      ],
    });
    const meal = yield* get("visit", "id-0002");
    expect(meal).toEqual(saved.record);
    const again = yield* log({
      restaurant: meal.restaurant_id,
      orders: [{ name: "Ravioli" }, { dish: shared.dish_id }],
    });
    expect(again.record).toMatchObject({ orders: [{ name: "Ravioli" }, plate] });
    const edit = answer(
      yield* callAsClient(saveDish, {
        id: shared.dish_id,
        name: "Squid",
        description: "Grilled",
        price: 15,
      }),
    );
    expect(edit.record).toMatchObject({ name: "Squid" });
    expect(yield* get("visit", "id-0002")).toMatchObject({
      notes,
      orders: [{ ...plate, dish: "Squid" }, one, two],
    });
    expect(yield* get("order", shared.id)).toMatchObject({
      ...plate,
      ordered_by: [kit, user],
      changes: [{ id: saved.change_id }],
    });
    const older = yield* log({
      restaurant,
      date: "2021-02",
      orders: [{ dish: shared.dish_id }, { name: "Squid", price: 3 }],
    });
    expect(older.record).toMatchObject({
      date: "2021-02",
      orders: [
        { name: null, description: null, price: null },
        { name: "Squid", description: null, price: 3 },
      ],
    });
    expect(yield* get("dish", shared.dish_id)).toEqual(edit.record);
    expect(answer(yield* callAsClient(search, { words: "bisque west" }))).toMatchObject({
      results: [{ type: "visit", matched: { notes } }],
    });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a correction by name selects or creates a Dish unless the Order gives a Dish id", () =>
  Effect.gen(function* () {
    const saved = yield* log({ restaurant, orders: [{ name: "Soup", price: 4 }, { name: "Tea" }] });
    const [soup, tea] = saved.orders as { id: string; dish_id: string }[];
    const correct = (fields: object) =>
      log({ id: "id-0002", orders: [{ id: soup.id, ...fields }] });
    const existing = yield* correct({ name: " tea " });
    expect(existing.orders).toEqual([{ id: soup.id, dish_id: tea.dish_id }]);
    expect(yield* get("order", soup.id)).toMatchObject({ name: "tea", dish: "Tea", price: 4 });
    const wording = yield* correct({ dish: tea.dish_id, name: "Breakfast tea" });
    expect(wording.orders).toEqual(existing.orders);
    expect(yield* get("order", soup.id)).toMatchObject({ name: "Breakfast tea", dish: "Tea" });
    const fresh = yield* correct({ name: "Coffee" });
    expect(fresh.created).toMatchObject([{ type: "dish", name: "Coffee" }]);
    expect(yield* get("order", soup.id)).toMatchObject({ name: "Coffee", dish: "Coffee" });
    expect((yield* reverse(fresh.change_id)).taken_out).toEqual(fresh.created);
    expect(yield* get("order", soup.id)).toMatchObject({
      name: "Breakfast tea",
      dish_id: tea.dish_id,
    });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "a correction patches only named Orders and undo restores notes and both sets after edits or deletes",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* family;
      const original = yield* log({
        restaurant,
        notes,
        attendees: ["guest"],
        orders: [
          { ...plate, ordered_by: ["kit"], tasted_by: ["I"], modifications: "Extra lemon" },
          { name: "Tea" },
        ],
      });
      const id = "id-0002";
      const [first, second] = original.orders as { id: string; dish_id: string }[];
      const visit = () => get("visit", id);
      const before = yield* visit();
      expect((yield* remove("dish", first.dish_id)).refused).toContain(first.id);
      expect((yield* remove("family_member", "user")).refused).toContain(first.id);
      expect((yield* remove("family_member", "guest")).refused).toContain(id);
      expect((yield* remove("restaurant", "id-0001")).refused).toContain(id);
      expect(
        (yield* log({ id, orders: [{ id: first.id, ordered_by: ["user"] }] })).refused,
      ).toContain("both");
      expect((yield* log({ id, orders: [{ id: first.id }, { id: first.id }] })).refused).toContain(
        "orders.1",
      );
      expect((yield* log({ restaurant, orders: [{ id: first.id }] })).refused).toContain(id);
      expect(yield* visit()).toEqual(before);
      const edit = yield* log({
        id,
        notes: '["Kit wants tea"]',
        attendees: [],
        orders: [
          { id: first.id, price: null, ordered_by: ["I"], tasted_by: [], clear: ["modifications"] },
        ],
      });
      expect(edit.record).toMatchObject({
        notes: '["Kit wants tea"]',
        attendees: [],
        orders: [
          { ...first, ...plate, ordered_by: [user], tasted_by: [], modifications: null },
          second,
        ],
      });
      expect((yield* reverse(edit.change_id)).restored).toHaveLength(2);
      const restored = { notes, attendees: before.attendees, orders: before.orders };
      expect(yield* visit()).toMatchObject(restored);
      const single = yield* remove("order", first.id);
      expect((yield* visit()).orders).toMatchObject([second]);
      yield* reverse(single.change_id);
      yield* sql`PRAGMA foreign_keys = OFF`;
      const deleted = yield* remove("visit", id);
      expect(deleted.removed).toHaveLength(3);
      for (const table of [
        "orders",
        "order_members",
        "order_tasters",
        "visits",
        "visit_attendees",
      ]) {
        expect(yield* sql`SELECT * FROM ${sql(table)}`).toEqual([]);
      }
      yield* sql`PRAGMA foreign_keys = ON`;
      expect(yield* sql`SELECT id FROM dishes`).toHaveLength(2);
      expect(yield* sql`SELECT id FROM family_members`).toHaveLength(3);
      expect((yield* reverse(deleted.change_id)).put_back).toHaveLength(3);
      expect(yield* visit()).toMatchObject(restored);
      expect((yield* reverse(original.change_id)).taken_out).toHaveLength(6);
      expect(yield* sql`SELECT id FROM restaurants`).toEqual([]);
      expect((yield* reverse(deleted.change_id)).refused).toBeDefined();
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("indexed errors leave no new branch, meal, menu or Change", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO restaurants (id, name, address) VALUES ('east', 'Fork and Kite', 'East')`;
    yield* sql`INSERT INTO dishes (id, restaurant_id, name) VALUES ('soup', 'east', 'Soup')`;
    const attempt = (orders: unknown[]) => log({ restaurant, notes, orders });
    const bad = yield* attempt([
      plate,
      { name: "Tea", ordered_by: ["unknown"] },
      { name: "Toast", tasted_by: ["I"] },
      { dish: "soup" },
    ]);
    expect(bad.refused).toMatch(/orders\.1:.*unknown/);
    expect(bad.refused).toMatch(/orders\.2:.*is_user/);
    expect(bad.refused).toMatch(/orders\.3:.*east/);
    expect((yield* attempt([plate, { ...plate, price: 1.234 }])).refused).toContain(
      "orders.1.price",
    );
    expect((yield* attempt([plate, { ...plate, rating: 9 }])).refused).toContain("orders.1.rating");
    expect((yield* attempt(Array(51).fill(plate))).refused).toContain("50");
    expect((yield* log({ restaurant, date: "2025-02-29" })).refused).toContain("2023-06");
    expect((yield* log({ restaurant: "missing" })).refused).toContain("no Restaurant");
    expect((yield* log({ id: "missing" })).refused).toContain("no Visit");
    expect(yield* sql`SELECT id FROM visits`).toEqual([]);
    expect(yield* sql`SELECT id FROM orders`).toEqual([]);
    expect(yield* sql`SELECT id FROM restaurants`).toEqual([{ id: "east" }]);
    expect(yield* sql`SELECT id FROM dishes`).toEqual([{ id: "soup" }]);
    expect(yield* sql`SELECT id FROM changes`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);
