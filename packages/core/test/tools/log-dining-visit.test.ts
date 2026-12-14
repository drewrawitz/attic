import { expect, it } from "@effect/vitest";
import { Arbitrary, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { deleteRecord } from "../../src/tools/delete-record.ts";
import { getRecord } from "../../src/tools/get-record.ts";
import { logDiningVisit } from "../../src/tools/log-dining-visit.ts";
import { saveDish } from "../../src/tools/save-dish.ts";
import { search } from "../../src/tools/search.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient, readingLog, todayIs, UNEXPECTED } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

const log = (input: unknown) => callAsClient(logDiningVisit, input).pipe(Effect.map(answer));
const get = (type: string, id: string) =>
  callAsClient(getRecord, { type, id }).pipe(Effect.map(answer));
const remove = (type: string, id: string) =>
  callAsClient(deleteRecord, { type, id }).pipe(Effect.map(answer));
const reverse = (change_id: unknown) => callAsClient(undo, { change_id }).pipe(Effect.map(answer));
const restaurant = { name: "Fork and Kite", address: "Sample plaza West" };
const notes = "I want the ravioli next time for the sage sauce. Kit wants the bisque.";

it.effect("each meal counts, including two on the same local day, even with no Orders", () =>
  Effect.gen(function* () {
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
  }).pipe(Effect.provide(TestDatabase)),
);

const family = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO family_members (id, name, is_user) VALUES
    ('kit', 'Kit', NULL), ('user', 'Max', 1), ('guest', 'Sam', NULL)`;
});
const plate = { name: "Calamari", description: "  Crispy,\n  with lemon. " };
const kit = { id: "kit", name: "Kit" };
const user = { id: "user", name: "Max" };

it.effect("each rating is optional and exact to a tenth on either kind of Review", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* family;
    const attempt = (rating: unknown, overall: boolean) => {
      const reviews = [
        { family_member: "kit", repeat: "maybe" },
        { family_member: "me", rating },
      ];
      return log({
        restaurant,
        orders: [plate, { name: "Tea", ...(!overall && { reviews }) }],
        ...(overall && { reviews }),
      });
    };
    for (const rating of [0.9, 3.41, 3.4000000000000004, 5.1, Infinity, NaN, "3.4"]) {
      expect((yield* attempt(rating, false)).refused).toContain("orders.1.reviews.1.rating");
      expect((yield* attempt(rating, true)).refused).toContain("reviews.1.rating");
    }
    const invalid = yield* log({
      restaurant,
      orders: [
        plate,
        {
          name: "Tea",
          reviews: [
            { family_member: "I", rating: 4 },
            { family_member: "user", rating: 1 },
            { family_member: "unknown", repeat: "no" },
            { family_member: "kit" },
          ],
        },
      ],
    });
    expect(invalid.refused).toContain("orders.1");
    expect(invalid.refused).toMatch(/reviews\.1:.*Max.*Tea/);
    expect(invalid.refused).toMatch(/reviews\.2:.*unknown/);
    expect(invalid.refused).toMatch(/reviews\.3:.*rating.*Kit/);
    expect(
      (yield* log({ restaurant, reviews: [{ family_member: "I", score: 5 }] })).refused,
    ).toContain("reviews.0.score");
    expect(
      (yield* log({ restaurant, reviews: [{ family_member: "I", observations: "  " }] })).refused,
    ).toContain("observations");
    for (const table of [
      "restaurants",
      "dining_visits",
      "dishes",
      "dining_orders",
      "dining_reviews",
      "changes",
    ]) {
      expect(yield* sql`SELECT * FROM ${sql(table)}`).toEqual([]);
    }
    for (const rating of [1, 3.4, 5]) {
      const reviews = [
        { family_member_id: "kit", repeat: "maybe", rating: null },
        { family_member_id: "user", rating, repeat: null },
      ];
      expect((yield* attempt(rating, false)).record).toMatchObject({
        reviews: [],
        orders: [{ reviews: [] }, { reviews }],
      });
      expect((yield* attempt(rating, true)).record).toMatchObject({
        reviews,
        orders: [{ reviews: [] }, { reviews: [] }],
      });
    }
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "corrections preserve the other reviewer, other servings, later meals and stated tastes",
  () =>
    Effect.gen(function* () {
      yield* family;
      const before = yield* get("family_member", "user");
      const observations = '  Loved it!\n"Extra crispy"  ';
      const shared = {
        ...plate,
        ordered_by: ["I", "kit"],
        reviews: [
          { family_member: "I", observations, rating: 5, repeat: "no" },
          { family_member: "kit", rating: 3.5 },
        ],
      };
      const original = yield* log({
        restaurant,
        orders: [shared, shared],
        reviews: [{ family_member: "guest", repeat: "yes" }],
      });
      const id = "id-0002";
      const [first, second] = original.orders as { id: string }[];
      const later = yield* log({ restaurant, orders: [shared] });
      const one = yield* get("order", first.id);
      const [other, mine] = one.reviews as { id: string }[];
      const correct = (review: object) =>
        log({ id, orders: [{ id: first.id, reviews: [review] }] });
      expect(
        (yield* correct({ id: other.id, family_member: "me", repeat: "yes" })).refused,
      ).toContain("Kit");
      expect((yield* log({ id, reviews: [{ id: mine.id, rating: 4 }] })).refused).toContain(
        first.id,
      );
      expect((yield* correct({ id: "missing", rating: 4 })).refused).toContain("no Review");
      expect((yield* correct({ id: mine.id, rating: 4, clear: ["rating"] })).refused).toContain(
        "both",
      );
      expect((yield* correct({ id: other.id, clear: ["rating"] })).refused).toContain(
        "delete_record",
      );
      expect(yield* get("order", first.id)).toEqual(one);
      const edit = yield* correct({
        family_member: "user",
        observations: null,
        rating: 4.5,
        clear: ["repeat"],
      });
      expect(edit.created).toEqual([]);
      expect(edit.record).toMatchObject({
        reviews: [{ family_member: "Sam", repeat: "yes", rating: null }],
        orders: [
          {
            id: first.id,
            reviews: [
              other,
              { id: mine.id, family_member: "Max", rating: 4.5, observations, repeat: null },
            ],
          },
          { id: second.id, reviews: [{ rating: 3.5 }, { rating: 5, repeat: "no" }] },
        ],
      });
      const byId = yield* correct({ id: mine.id, repeat: "maybe" });
      expect(yield* get("review", mine.id)).toMatchObject({
        order_id: first.id,
        visit_id: null,
        family_member_id: "user",
        repeat: "maybe",
        changes: [{ id: byId.change_id }, { id: edit.change_id }, { id: original.change_id }],
      });
      yield* reverse(byId.change_id);
      yield* reverse(edit.change_id);
      expect((yield* get("order", first.id)).reviews).toEqual(one.reviews);
      expect(yield* get("visit", (later.record as { id: string }).id)).toEqual(later.record);
      expect(yield* get("family_member", "user")).toEqual(before);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "a Review protects its Family member and undo refuses a missing target or a second Review",
  () =>
    Effect.gen(function* () {
      yield* family;
      const reviews = [{ family_member: "I", observations: "loved it" }];
      const saved = yield* log({ restaurant, orders: [{ ...plate, reviews }], reviews });
      const id = "id-0002";
      const [order] = saved.orders as { id: string }[];
      for (const target of ["visit", "order"]) {
        const targetId = target === "visit" ? id : order.id;
        const [review] = (yield* get(target, targetId)).reviews as { id: string }[];
        expect((yield* remove("family_member", "user")).refused).toContain(review.id);
        const deleted = yield* remove("review", review.id);
        expect(deleted.removed).toEqual([{ type: "review", id: review.id, name: "Max" }]);
        const gone = yield* remove(target, targetId);
        expect((yield* reverse(deleted.change_id)).refused).toContain(targetId);
        yield* reverse(gone.change_id);
        const other = yield* log(
          target === "visit" ? { id, reviews } : { id, orders: [{ id: order.id, reviews }] },
        );
        const conflict = yield* reverse(deleted.change_id);
        expect(conflict.refused).toContain(review.id);
        expect(conflict.refused).toContain((other.created as { id: string }[])[0].id);
        yield* reverse(other.change_id);
        expect((yield* reverse(deleted.change_id)).put_back).toEqual(deleted.removed);
      }
      expect((yield* reverse(saved.change_id)).taken_out).toHaveLength(6);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "a failed read after saving a meal sends the ids to get it without logging it again",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Only the read of the whole Visit needs Family members for a meal with nobody named.
      yield* sql`CREATE TEMP VIEW family_members AS SELECT * FROM unavailable_roster`;
      const { result, logged } = yield* readingLog(log({ restaurant, orders: [plate] }));
      yield* sql`DROP VIEW temp.family_members`;

      expect(yield* sql`SELECT id FROM changes`).toEqual([{ id: "id-0005" }]);
      expect(result).toMatchObject({
        change_id: "id-0005",
        visit_id: "id-0002",
        created: [
          { type: "restaurant", id: "id-0001" },
          { type: "visit", id: "id-0002" },
          { type: "dish", id: "id-0003" },
          { type: "order", id: "id-0004" },
        ],
        updated: [],
        orders: [{ id: "id-0004", dish_id: "id-0003" }],
      });
      expect(result).not.toHaveProperty("record");
      expect(result.note).toMatch(/saved.*Do not repeat log_dining_visit.*get_record/);
      expect(JSON.stringify(result)).not.toContain("unavailable_roster");
      expect(logged).toEqual([expect.stringContaining("unavailable_roster")]);

      expect(yield* get("visit", result.visit_id as string)).toMatchObject({
        orders: [{ ...plate, id: "id-0004" }],
        changes: [{ id: result.change_id }],
      });
      expect(yield* sql`SELECT id FROM dining_visits`).toEqual([{ id: result.visit_id }]);
      expect((yield* reverse(result.change_id)).taken_out).toHaveLength(4);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a rejected Order fails the save and leaves no Visit or Change", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TRIGGER refuse_order BEFORE INSERT ON dining_orders
      BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`;
    const { result } = yield* readingLog(log({ restaurant, orders: [plate] }));
    expect(result).toEqual({ refused: UNEXPECTED.text });
    expect(yield* sql`SELECT id FROM dining_visits`).toEqual([]);
    expect(yield* sql`SELECT id FROM changes`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);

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
        { name: " salmon ", description: "Half portion" },
      ],
    });
    expect(saved.created).toHaveLength(7);
    expect(yield* sql`SELECT tool FROM changes`).toEqual([{ tool: "log_dining_visit" }]);
    expect(yield* sql`SELECT id FROM family_members WHERE data <> '{}'`).toEqual([]);
    const [shared, one, two] = saved.orders as { id: string; dish_id: string }[];
    expect(one.id).not.toBe(two.id);
    expect(one.dish_id).toBe(two.dish_id);
    expect(yield* get("dish", one.dish_id)).toMatchObject({
      name: "Salmon",
      description: "Wild caught",
    });
    expect(saved.record).not.toHaveProperty("orders.0.price");
    expect(yield* get("order", shared.id)).not.toHaveProperty("price");
    expect(saved.record).toMatchObject({
      notes,
      data,
      attendees: [{ id: "guest" }],
      orders: [
        { ...shared, ...plate, ordered_by: [kit, user], tasted_by: [] },
        {
          ...one,
          description: "Wild caught",
          ordered_by: [kit],
          tasted_by: [user],
          modifications: "No salt",
        },
        { ...two, description: "Half portion", ordered_by: [], tasted_by: [] },
      ],
    });
    const again = yield* log({
      restaurant: "id-0001",
      orders: [{ name: "Ravioli" }, { dish: shared.dish_id }],
    });
    expect(again.record).toMatchObject({ orders: [{ name: "Ravioli" }, plate] });
    const edit = answer(
      yield* callAsClient(saveDish, {
        id: shared.dish_id,
        name: "Squid",
        description: "Grilled",
      }),
    );
    expect(yield* get("visit", "id-0002")).toMatchObject({
      notes,
      orders: [{ ...plate, dish: "Squid" }, one, two],
    });
    const older = yield* log({
      restaurant,
      date: "2021-02",
      orders: [{ dish: shared.dish_id }, { name: "Squid" }],
    });
    expect(older.record).toMatchObject({
      date: "2021-02",
      orders: [
        { name: null, description: null },
        { name: "Squid", description: null },
      ],
    });
    expect(yield* get("dish", shared.dish_id)).toEqual(edit.record);
    expect(answer(yield* callAsClient(search, { words: "bisque west" }))).toMatchObject({
      results: [{ type: "visit", matched: { notes } }],
    });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a backdated recap saves the menu and the meal in one Change", () =>
  Effect.gen(function* () {
    yield* todayIs("2026-03-01");
    const biscuits = { description: "Buttermilk biscuits with sausage gravy" };
    const pancakes = { description: "Cinnamon swirl,\n  cream cheese icing" };
    const saved = yield* log({
      restaurant,
      date: "2025-12",
      orders: [
        { name: "Biscuits & Gravy", ...biscuits, menu: biscuits },
        { name: "Cinnamon Roll Pancakes", ...pancakes, menu: pancakes },
      ],
    });
    expect(saved.refused).toBeUndefined();
    const [one, two] = saved.orders as { dish_id: string }[];
    expect(yield* get("dish", one.dish_id)).toMatchObject({
      name: "Biscuits & Gravy",
      ...biscuits,
      changes: [{ id: saved.change_id }],
    });
    expect(yield* get("dish", two.dish_id)).toMatchObject({
      name: "Cinnamon Roll Pancakes",
      ...pancakes,
    });
    expect(saved.record).toMatchObject({ orders: [biscuits, pancakes] });
    expect((yield* reverse(saved.change_id)).taken_out).toHaveLength(6);
    for (const { dish_id } of [one, two]) {
      expect((yield* get("dish", dish_id)).refused).toContain("no Dish");
    }
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("correcting the menu leaves past Orders, Reviews and other branches alone", () =>
  Effect.gen(function* () {
    yield* family;
    const menu = { description: "Espresso with steamed milk" };
    const latte = { name: "Latte", description: "Oat latte", modifications: "Oat milk" };
    const reviews = [{ family_member: "I", rating: 4 }];
    const saved = yield* log({
      restaurant,
      reviews,
      orders: [
        { ...latte, menu, reviews },
        { name: "Tea", menu: { description: "Black" } },
      ],
    });
    expect(saved.refused).toBeUndefined();
    const [coffee, tea] = saved.orders as { id: string; dish_id: string }[];
    const dish = () => get("dish", coffee.dish_id);
    expect(yield* dish()).toMatchObject(menu);
    expect(yield* get("order", coffee.id)).toMatchObject(latte);
    expect(yield* get("dish", tea.dish_id)).toMatchObject({ description: "Black" });
    const east = yield* log({
      restaurant: { ...restaurant, address: "East" },
      orders: [{ name: "Latte", menu: { description: "Single shot" } }],
    });
    const [other] = east.orders as { dish_id: string }[];
    const id = "id-0002";
    const before = yield* get("visit", id);
    const edit = yield* log({
      id,
      orders: [{ id: coffee.id, menu: { description: "Double espresso" } }],
    });
    expect(yield* dish()).toMatchObject({ description: "Double espresso" });
    expect(yield* get("visit", id)).toMatchObject({
      orders: before.orders,
      reviews: before.reviews,
    });
    yield* reverse(edit.change_id);
    expect(yield* dish()).toMatchObject(menu);

    const next = yield* log({
      restaurant,
      orders: [{ name: " LATTE ", menu: { description: "Double espresso" } }],
    });
    expect(next.updated).toEqual([{ type: "dish", id: coffee.dish_id, name: "Latte" }]);
    const updated = yield* dish();
    expect(updated).toMatchObject({ description: "Double espresso" });
    expect(yield* get("dish", other.dish_id)).toMatchObject({ description: "Single shot" });
    const corrected = yield* log({
      id,
      orders: [{ id: coffee.id, description: "Large latte", modifications: "Extra shot" }],
    });
    expect(corrected.record).toMatchObject({
      orders: [{ description: "Large latte", modifications: "Extra shot" }, tea],
    });
    expect(yield* dish()).toEqual(updated);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("all servings share one menu entry, even when only a later Order gives it", () =>
  Effect.gen(function* () {
    const saved = yield* log({
      restaurant,
      orders: [
        { name: "Tea", description: "Large" },
        { name: "tea", menu: { description: "Earl Grey" } },
        { name: "Toast", description: "Extra dark", menu: {} },
      ],
    });
    const [first, second, toast] = saved.orders as { dish_id: string }[];
    expect(first.dish_id).toBe(second.dish_id);
    const dish = first.dish_id;
    expect(yield* get("dish", dish)).toMatchObject({ description: "Earl Grey" });
    expect(yield* get("dish", toast.dish_id)).toMatchObject({ description: null });
    const refill = { dish, name: "Refill", menu: { description: "Black" } };
    const conflict = yield* log({
      restaurant,
      orders: [refill, { name: "Tea", menu: { description: "Green" } }],
    });
    expect(conflict.refused).toMatch(/orders\.0.*orders\.1.*Tea/);
    expect(yield* get("dish", dish)).toMatchObject({ description: "Earl Grey" });
    const next = yield* log({
      restaurant,
      orders: [refill, { name: "Tea", menu: { description: "Black" } }],
    });
    expect(next.updated).toEqual([{ type: "dish", id: dish, name: "Tea" }]);
    expect(yield* get("dish", dish)).toMatchObject({ name: "Tea", description: "Black" });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a correction by name selects or creates a Dish unless the Order gives a Dish id", () =>
  Effect.gen(function* () {
    const saved = yield* log({
      restaurant,
      orders: [{ name: "Soup", modifications: "Large" }, { name: "Tea" }],
    });
    const [soup, tea] = saved.orders as { id: string; dish_id: string }[];
    const correct = (fields: object) =>
      log({ id: "id-0002", orders: [{ id: soup.id, ...fields }] });
    const existing = yield* correct({ name: " tea " });
    expect(existing.orders).toEqual([{ id: soup.id, dish_id: tea.dish_id }]);
    expect(yield* get("order", soup.id)).toMatchObject({
      name: "tea",
      dish: "Tea",
      modifications: "Large",
    });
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
          {
            id: first.id,
            description: null,
            ordered_by: ["I"],
            tasted_by: [],
            clear: ["modifications"],
          },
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
        "dining_orders",
        "dining_order_members",
        "dining_order_tasters",
        "dining_visits",
        "dining_visit_attendees",
      ]) {
        expect(yield* sql`SELECT * FROM ${sql(table)}`).toEqual([]);
      }
      yield* sql`PRAGMA foreign_keys = ON`;
      expect(yield* sql`SELECT id FROM dishes`).toHaveLength(2);
      expect(yield* sql`SELECT id FROM family_members`).toHaveLength(3);
      expect((yield* reverse(deleted.change_id)).put_back).toHaveLength(3);
      expect(yield* visit()).toMatchObject(restored);
      expect((yield* reverse(original.change_id)).taken_out).toHaveLength(6);
    }).pipe(Effect.provide(TestDatabase)),
);

const step = Arbitrary.schema(
  Schema.Literals(["share", "swap", "Kit ordered", "rate", "delete", "undo", "redo", "retry"]),
);

it.effect.prop(
  "a Visit matches its model after every correction, deletion, undo and retry",
  { steps: Arbitrary.array(step, { minLength: 1, maxLength: 12 }) },
  ({ steps }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* family;
      const meal = {
        restaurant,
        idempotency_key: "lunch",
        orders: [{ ...plate, ordered_by: ["kit"], tasted_by: ["I"] }, plate],
      };
      const original = yield* log(meal);
      const { id } = original.record as { id: string };
      const [first, second] = original.orders as { id: string }[];

      // Only the first serving changes. The model keeps its own history, never Attic's snapshots.
      type Serving = { ordered_by: (typeof kit)[]; tasted_by: (typeof kit)[]; rating?: number };
      type Move = { change: string; before: Serving | null };
      let serving: Serving | null = { ordered_by: [kit], tasted_by: [user] };
      const past: Move[] = [{ change: original.change_id as string, before: null }];
      const future: Move[] = [];
      let changes = 1;
      for (const action of steps) {
        if (action === "retry") {
          expect(yield* log(meal)).toMatchObject({ replayed: true, change_id: original.change_id });
        } else if (action === "undo" || action === "redo") {
          // Redo means undoing the undo. Only choose a target that exists in this history.
          const [from, to] = action === "undo" ? [past, future] : [future, past];
          const move = from.pop();
          if (!move) continue;
          const result = yield* reverse(move.change);
          expect(result.refused).toBeUndefined();
          to.push({ change: result.change_id as string, before: serving });
          serving = move.before;
          changes++;
        } else {
          const edit = (fields: object) => log({ id, orders: [{ id: first.id, ...fields }] });
          const result = yield* {
            share: edit({ ordered_by: ["I", "kit"], tasted_by: [] }),
            swap: edit({ ordered_by: ["I"], tasted_by: ["kit"] }),
            "Kit ordered": edit({ ordered_by: ["kit"] }),
            rate: edit({ reviews: [{ family_member: "kit", rating: 4.5 }] }),
            delete: remove("visit", id),
          }[action];
          if (!serving) {
            expect(result.refused).toContain("no Visit");
          } else if (action === "Kit ordered" && serving.tasted_by.includes(kit)) {
            expect(result.refused).toContain("both ordered_by and tasted_by");
          } else {
            expect(result.refused).toBeUndefined();
            past.push({ change: result.change_id as string, before: serving });
            future.length = 0;
            changes++;
            serving = {
              share: { ...serving, ordered_by: [kit, user], tasted_by: [] },
              swap: { ...serving, ordered_by: [user], tasted_by: [kit] },
              "Kit ordered": { ...serving, ordered_by: [kit] },
              rate: { ...serving, rating: 4.5 },
              delete: null,
            }[action];
          }
        }

        const visit = yield* get("visit", id);
        if (serving) {
          const { rating, ...roles } = serving;
          expect(visit.orders).toMatchObject([
            {
              id: first.id,
              ...roles,
              reviews: rating ? [{ family_member_id: "kit", rating }] : [],
            },
            { id: second.id, ordered_by: [], tasted_by: [], reviews: [] },
          ]);
        } else {
          expect(visit.refused).toContain("no Visit");
        }
        // A replay must not create a second meal, even if the original is gone.
        expect(
          yield* sql`SELECT (SELECT count(*) FROM changes) AS changes,
          (SELECT count(*) FROM dining_visits) AS visits, (SELECT count(*) FROM dining_orders) AS orders,
          (SELECT count(*) FROM dining_reviews) AS reviews`,
        ).toEqual([
          {
            changes,
            visits: serving ? 1 : 0,
            orders: serving ? 2 : 0,
            reviews: serving?.rating ? 1 : 0,
          },
        ]);
      }
    }).pipe(Effect.provide(TestDatabase)),
  { arbitrary: { runs: 100, seed: "visit", size: 50 }, timeout: 30_000 },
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
    expect((yield* attempt([plate, { ...plate, price: 12 }])).refused).toContain("orders.1.price");
    expect((yield* attempt([plate, { ...plate, menu: { price: 12 } }])).refused).toContain(
      "orders.1.menu.price",
    );
    expect((yield* attempt([{ ...plate, clear: ["price"] }])).refused).toContain("orders.0.clear");
    expect((yield* attempt([{ ...plate, menu: { name: "Squid" } }])).refused).toContain(
      "orders.0.menu.name",
    );
    expect((yield* attempt([plate, { ...plate, rating: 9 }])).refused).toContain("orders.1.rating");
    expect((yield* attempt(Array(51).fill(plate))).refused).toContain("50");
    expect((yield* log({ restaurant: "missing" })).refused).toContain("no Restaurant");
    expect((yield* log({ id: "missing" })).refused).toContain("no Visit");
    expect(yield* sql`SELECT id FROM dining_visits`).toEqual([]);
    expect(yield* sql`SELECT id FROM dining_orders`).toEqual([]);
    expect(yield* sql`SELECT id FROM restaurants`).toEqual([{ id: "east" }]);
    expect(yield* sql`SELECT id FROM dishes`).toEqual([{ id: "soup" }]);
    expect(yield* sql`SELECT id FROM changes`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);
