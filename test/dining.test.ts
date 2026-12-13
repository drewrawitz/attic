import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { RECORD_TYPES } from "../packages/core/src/records.ts";
import { onDatabase } from "./support/database.ts";
import { test } from "./support/harness.ts";
import { asClientWith, householdCommand, type Fields, type Listed } from "./support/household.ts";

// Keep these names even across deletes and undos so the next run can find our Changes.
const OURS = "LIKE 'Testplate %'";
const asClient = asClientWith(
  onDatabase(
    `DELETE FROM changes WHERE id IN (
     SELECT change_id FROM change_records
      WHERE json_extract(coalesce(after, before), '$.name') ${OURS}
         OR json_extract(coalesce(after, before), '$.family_member_id') IN (SELECT id FROM family_members WHERE name ${OURS})
         OR json_extract(coalesce(after, before), '$.notes') ${OURS})`,
    `DELETE FROM reviews WHERE family_member_id IN (SELECT id FROM family_members WHERE name ${OURS})`,
    `DELETE FROM orders WHERE visit_id IN (SELECT id FROM visits WHERE notes ${OURS})`,
    `DELETE FROM visits WHERE notes ${OURS}`,
    `DELETE FROM dishes WHERE name ${OURS}`,
    `DELETE FROM restaurants WHERE name ${OURS}`,
    `DELETE FROM family_members WHERE name ${OURS}`,
    `DELETE FROM vendors WHERE name ${OURS}`,
  ),
);

const made = (reply: Fields) => {
  expect(reply.created).toHaveLength(1);
  return (reply.created as [Listed])[0].id;
};

const name = "Testplate Cafe";
const north = { name, address: "Test block North" };
const south = { name, address: "Test block South" };

test(
  "two concurrent retries through MCP share one meal, one Order and one Change on D1",
  asClient((call) =>
    Effect.gen(function* () {
      const recap = {
        restaurant: north,
        notes: "Testplate lunch",
        orders: [{ name: "Testplate Soup" }],
        idempotency_key: "testplate-lunch",
      };
      const log = call("log_visit", recap);
      const replies = yield* Effect.all([log, log], { concurrency: 2 });
      const first = replies.find((reply) => !reply.replayed)!;
      expect(first.record).toMatchObject({ orders: [{ name: "Testplate Soup" }] });
      expect(replies.find((reply) => reply.replayed)).toMatchObject({
        change_id: first.change_id,
        created: first.created,
        orders: first.orders,
      });
      const { id, restaurant_id } = first.record as Fields;
      expect(yield* call("get_record", { type: "restaurant", id: restaurant_id })).toMatchObject({
        visits: [{ id }],
      });
      expect(yield* call("get_record", { type: "visit", id })).toMatchObject({
        changes: [{ id: first.change_id }],
        orders: [{ name: "Testplate Soup" }],
      });
      expect((yield* call("log_visit", { ...recap, kind: "takeout" })).refused).toContain(
        "idempotency_key",
      );
    }),
  ),
);

for (const withProperty of [false, true]) {
  test(
    `a location is independent of a Vendor on D1 ${withProperty ? "with a Current property" : "without any Property"}`,
    asClient((call) =>
      Effect.gen(function* () {
        yield* householdCommand(withProperty ? "load" : "remove");
        const vendor = made(yield* call("save_vendor", { name, role: "store" }));
        const id = "testplate-north";
        const other = "testplate-south";
        yield* onDatabase(`INSERT INTO restaurants (id, name, address) VALUES
          ('${id}', '${name}', '${north.address}'), ('${other}', '${name}', '${south.address}')`);
        const branch = { type: "restaurant", id };
        expect(yield* call("search", { words: "Testplate", types: ["restaurant"] })).toMatchObject({
          results: [
            { ...north, id, property: null },
            { ...south, id: other, property: null },
          ],
        });
        expect(yield* call("search", { words: "CAFE north" })).toMatchObject({
          results: [{ ...branch, ...north }],
        });
        expect(yield* call("get_record", branch)).toMatchObject({ changes: [] });
        const move = yield* call("save_restaurant", { id, address: "Test block East" });
        expect(move.record).toMatchObject({ ...branch, address: "Test block East" });
        expect(yield* call("undo", { change_id: move.change_id })).toMatchObject({
          restored: [branch],
        });
        expect((yield* call("save_restaurant", { id, address: south.address })).refused).toContain(
          other,
        );
        expect(yield* call("get_record", branch)).toMatchObject(north);
        expect(yield* call("get_record", { ...branch, id: other })).toMatchObject(south);

        // D1 must compare both columns against the snapshot, with the table's collation.
        const removed = yield* call("delete_record", branch);
        const replacement = yield* call("save_restaurant", {
          id: other,
          address: north.address.toUpperCase(),
        });
        const blocked = yield* call("undo", { change_id: removed.change_id });
        expect(blocked.refused).toContain("same name and address");
        expect(blocked.refused).toContain(other);
        yield* call("undo", { change_id: replacement.change_id });
        expect(yield* call("undo", { change_id: removed.change_id })).toMatchObject({
          put_back: [branch],
        });
        expect(yield* call("get_record", { type: "vendor", id: vendor })).toMatchObject({
          name,
          role: "store",
          changes: [{ tool: "save_vendor" }],
        });
        if (withProperty) {
          expect(
            yield* call("search", { words: "Testplate", property: "Maple Street house" }),
          ).toEqual({ results: [] });
          expect(yield* call("search", { words: "fridge", types: ["item"] })).toMatchObject({
            results: [{ id: "seed-item-fridge" }],
          });
        }
      }),
    ),
  );
}

test(
  "the Worker resolves first person and shared aliases and refuses a second User on undo",
  asClient((call) =>
    Effect.gen(function* () {
      yield* householdCommand("remove");
      const dining = {
        likes: { herbs: "fresh", rice: "crispy" },
        preparation: { dressing: "on the side" },
      };
      const data = { dining };
      const vendor = made(yield* call("save_vendor", { name: "Testplate One", role: "plumber" }));
      const id = made(
        yield* call("save_family_member", {
          name: "Testplate One",
          is_user: true,
          data,
          aliases: ["Regular"],
        }),
      );
      const other = made(
        yield* call("save_family_member", {
          name: "Testplate Six",
          aliases: [" regular ", "Teammate"],
        }),
      );
      const member = { type: "family_member", id };
      const find = (words: string) => call("search", { words, types: ["family_member"] });
      expect(yield* find("Testplate One")).toMatchObject({ results: [member] });
      expect(yield* find("I")).toMatchObject({ results: [{ id, is_user: 1 }] });
      expect(yield* find("teammate")).toMatchObject({
        results: [{ id: other, matched: { aliases: ["Teammate"] } }],
      });
      expect(yield* find("REGULAR")).toMatchObject({ results: [{ id }, { id: other }] });
      expect((yield* call("save_family_member", { name: "Regular", data })).refused).toContain(
        other,
      );
      const edit = yield* call("save_family_member", {
        name: " testplate ONE ",
        data: { dining: { likes: { rice: null } } },
      });
      expect((edit.record as Fields).data).toEqual({
        dining: { ...dining, likes: { herbs: "fresh" } },
      });
      expect(yield* call("undo", { change_id: edit.change_id })).toMatchObject({
        restored: [member],
      });
      expect(yield* call("get_record", member)).toMatchObject({
        data,
        aliases: ["Regular"],
        is_user: 1,
      });
      const removed = yield* call("delete_record", member);
      expect(yield* call("get_record", { type: "vendor", id: vendor })).toMatchObject({
        name: "Testplate One",
        role: "plumber",
        changes: [{ tool: "save_vendor" }],
      });
      const switchTo = yield* call("save_family_member", { id: other, is_user: true });
      const restore = call("undo", { change_id: removed.change_id });
      expect((yield* restore).refused).toContain("two Family members would represent the User");
      yield* call("undo", { change_id: switchTo.change_id });
      expect(yield* restore).toMatchObject({ put_back: [member] });
      expect(yield* find("I")).toMatchObject({ results: [{ id }] });
      yield* householdCommand("load");
      expect(
        yield* call("search", {
          words: "Regular",
          property: "Maple Street house",
          types: ["family_member"],
        }),
      ).toEqual({ results: [] });
    }),
  ),
);

test(
  "the Worker keeps each branch's menu separate through edits and undo",
  asClient((call) =>
    Effect.gen(function* () {
      yield* householdCommand("remove");
      const restaurant = "testplate-north";
      const other = "testplate-south";
      yield* onDatabase(`INSERT INTO restaurants (id, name, address) VALUES
        ('${restaurant}', '${name}', '${north.address}'), ('${other}', '${name}', '${south.address}')`);
      const menu = {
        restaurant,
        name: "Testplate Ravioli",
        description: "Ricotta,  sage\n& lemon",
      };
      const saved = yield* call("save_dish", { ...menu, price: 12.3 });
      const dish = { type: "dish", id: made(saved) };
      expect(saved.record).toMatchObject({
        ...dish,
        description: menu.description,
        price: 12.3,
      });
      const branch = { type: "restaurant", id: restaurant };
      expect(yield* call("get_record", branch)).toMatchObject({
        dishes: [{ id: dish.id, price: 12.3, description: menu.description }],
      });
      expect((yield* call("delete_record", branch)).refused).toContain(dish.id);
      const southDish = yield* call("save_dish", { restaurant: other, name: menu.name });
      expect(southDish.record).toMatchObject({ price: null, description: null });
      expect((yield* call("save_dish", { id: dish.id, restaurant: other })).refused).toContain(
        "cannot move",
      );
      const edit = yield* call("save_dish", {
        restaurant,
        name: menu.name.toLowerCase(),
        price: 0,
        description: "Fresh sage",
      });
      expect(edit.record).toMatchObject({ ...dish, name: menu.name, price: 0 });
      expect(yield* call("get_record", { type: "dish", id: made(southDish) })).toEqual(
        southDish.record,
      );
      yield* householdCommand("load");
      expect(yield* call("search", { words: "fresh north", types: ["dish"] })).toMatchObject({
        results: [{ ...dish, address: north.address }],
      });
      expect(yield* call("undo", { change_id: edit.change_id })).toMatchObject({
        restored: [dish],
      });
      expect(yield* call("get_record", dish)).toMatchObject({
        ...dish,
        name: menu.name,
        description: menu.description,
        price: 12.3,
        changes: [{ undoes: edit.change_id }, { id: edit.change_id }, { id: saved.change_id }],
      });
      expect(yield* call("search", { words: "ravioli", property: "Maple Street house" })).toEqual({
        results: [],
      });
      expect(yield* call("search", { words: "fridge", types: ["item"] })).toMatchObject({
        results: [{ id: "seed-item-fridge" }],
      });
    }),
  ),
);

test(
  "a full recap on local D1 saves 50 Dishes and Orders together, with or without a household",
  asClient((call) =>
    Effect.gen(function* () {
      yield* householdCommand("remove");
      const user = made(
        yield* call("save_family_member", { name: "Testplate Max", is_user: true }),
      );
      const kit = made(yield* call("save_family_member", { name: "Testplate Kit" }));
      const notes =
        "Testplate dinner. I want the ravioli next time for the sage. Kit wants the bisque.";
      const orders = Array.from({ length: 50 }, (_, index) => ({
        name: `Testplate Dish ${index}`,
        description: `Course ${index}\n  with herbs`,
        price: 12.3,
        ordered_by: [kit],
        tasted_by: ["I"],
      }));
      const recap = { restaurant: north, notes, attendees: ["I", kit], orders };
      const last = (bad: Fields) =>
        call("log_visit", {
          ...recap,
          orders: [...orders.slice(0, -1), { ...orders[49], ...bad }],
        });
      expect((yield* last({ price: 3.001 })).refused).toContain("orders.49.price");
      expect((yield* last({ tasted_by: ["missing"] })).refused).toMatch(/orders\.49:.*missing/);
      expect(
        yield* call("search", {
          words: "Testplate",
          types: ["restaurant", "visit", "dish", "order"],
        }),
      ).toEqual({ results: [] });

      const saved = yield* call("log_visit", recap);
      expect(saved.created).toHaveLength(102);
      const record = saved.record as Fields;
      const visit = { type: "visit", id: record.id };
      const branch = { type: "restaurant", id: record.restaurant_id };
      expect(record.orders).toHaveLength(50);
      const links = saved.orders as { id: string; dish_id: string }[];
      expect(new Set(links.map((link) => link.dish_id)).size).toBe(50);
      for (const [at, link] of links.entries()) {
        expect(record.orders).toContainEqual(
          expect.objectContaining({
            ...link,
            ...orders[at],
            ordered_by: [{ id: kit, name: "Testplate Kit" }],
            tasted_by: [{ id: user, name: "Testplate Max" }],
          }),
        );
      }
      const { id, dish_id } = links[49];
      const order = { type: "order", id };
      const dish = { type: "dish", id: dish_id };
      expect(yield* call("get_record", order)).toMatchObject({
        visit_id: visit.id,
        changes: [{ id: saved.change_id }],
      });
      const wrongBranch = yield* call("log_visit", {
        restaurant: south,
        notes,
        orders: [{ name: "Testplate Tea" }, { dish: dish_id }],
      });
      expect(wrongBranch.refused).toMatch(/orders\.1:.*cannot move/);
      const later = yield* call("log_visit", {
        restaurant: { name: " TESTPLATE CAFE ", address: " test block NORTH " },
        date: "2022-01",
        kind: "takeout",
        notes: "Testplate takeout",
        orders: [{ dish: dish_id }],
      });
      expect(later.record).toMatchObject({
        restaurant_id: branch.id,
        orders: [{ dish_id, name: null, description: null, price: null }],
      });
      const matches = yield* call("search", { words: orders[49].name, types: ["order"] });
      expect(matches.results).toMatchObject([
        { id, name: orders[49].name },
        { date: "2022-01", name: orders[49].name, name_source: "dish" },
      ]);
      expect((matches.results as Fields[])[0]).not.toHaveProperty("name_source");
      expect((yield* call("delete_record", { type: "family_member", id: user })).refused).toContain(
        "Order",
      );
      yield* householdCommand("load");
      expect(yield* call("search", { words: "Testplate", property: "Maple Street house" })).toEqual(
        { results: [] },
      );
      const vendor = yield* call("save_vendor", { name: "Testplate Service" });
      expect((yield* call("undo", { change_id: vendor.change_id })).taken_out).toEqual(
        vendor.created,
      );
      expect(yield* call("get_record", visit)).toEqual(record);

      const menu = { description: "Testplate house special", price: 11.95 };
      const selected = { type: "dish", id: links[0].dish_id };
      const edit = yield* call("log_visit", {
        id: visit.id,
        notes: "Testplate corrected",
        orders: [{ id, name: orders[0].name, menu, ordered_by: [kit, "I"], tasted_by: [] }],
      });
      expect(yield* call("get_record", selected)).toMatchObject(menu);
      expect(yield* call("get_record", order)).toMatchObject({
        dish_id: links[0].dish_id,
        ordered_by: [{ id: kit }, { id: user }],
        tasted_by: [],
        price: 12.3,
      });
      expect((yield* call("undo", { change_id: edit.change_id })).restored).toHaveLength(3);
      expect(yield* call("get_record", selected)).toMatchObject({
        price: orders[0].price,
        description: orders[0].description,
      });
      const removed = yield* call("delete_record", visit);
      expect(removed.removed).toHaveLength(51);
      expect(yield* call("get_record", dish)).toMatchObject(dish);
      expect((yield* call("undo", { change_id: removed.change_id })).put_back).toHaveLength(51);
      expect(yield* call("get_record", visit)).toMatchObject({
        notes,
        orders: record.orders,
        attendees: record.attendees,
      });
      expect((yield* call("undo", { change_id: saved.change_id })).refused).toContain("Visit");
      expect(yield* call("get_record", branch)).toMatchObject({
        visits: [{ notes }, { notes: "Testplate takeout" }],
      });
      expect((yield* call("undo", { change_id: later.change_id })).taken_out).toHaveLength(2);
      const undone = yield* call("undo", { change_id: saved.change_id });
      expect(undone.taken_out).toHaveLength(102);
      expect((yield* call("get_record", branch)).refused).toContain("no Restaurant");
      expect((yield* call("undo", { change_id: undone.change_id })).put_back).toHaveLength(102);
      expect(yield* call("get_record", visit)).toMatchObject({ notes, orders: record.orders });
    }),
  ),
);

test(
  "one D1 recap keeps each person's Review on the serving or Visit through correction, deletion and undo",
  asClient((call) =>
    Effect.gen(function* () {
      yield* householdCommand("remove");
      const max = yield* call("save_family_member", {
        name: "Testplate Max",
        is_user: true,
        data: { dining: { likes: { herbs: "fresh" } } },
      });
      const user = made(max);
      const kit = made(yield* call("save_family_member", { name: "Testplate Kit" }));
      const notes = "Testplate dinner. I want the ravioli next time because I loved my taste.";
      const recap = {
        restaurant: north,
        notes,
        orders: [
          {
            name: "Testplate Salmon",
            ordered_by: ["I"],
            reviews: [{ family_member: "I", rating: 3.4, observations: "a little dry" }],
          },
          {
            name: "Testplate Ravioli",
            menu: { description: "Pumpkin ravioli with sage butter" },
            ordered_by: [kit],
            tasted_by: ["I"],
            reviews: [{ family_member: "I", observations: "loved it" }],
          },
          {
            name: "Testplate Calamari",
            ordered_by: ["I", kit],
            reviews: [
              { family_member: "I", rating: 4.5 },
              { family_member: kit, rating: 3.5 },
            ],
          },
        ],
        reviews: [{ family_member: "I", rating: 5, repeat: "no" }],
      };
      for (const rating of [0.9, 3.41, 5.1]) {
        const bad = yield* call("log_visit", {
          ...recap,
          reviews: [
            { family_member: kit, rating: 1 },
            { family_member: "I", rating },
          ],
        });
        expect(bad.refused).toContain("reviews.1.rating");
      }
      expect(
        (yield* call("search", {
          words: "Testplate",
          types: ["restaurant", "visit", "dish", "order", "review"],
        })).results,
      ).toEqual([]);
      const saved = yield* call("log_visit", recap);
      expect(saved.created).toHaveLength(13);
      const record = saved.record as Fields;
      const visit = { type: "visit", id: record.id };
      const [salmon, ravioli, calamari] = saved.orders as { id: string; dish_id: string }[];
      expect(yield* call("get_record", { type: "dish", id: ravioli.dish_id })).toMatchObject({
        description: "Pumpkin ravioli with sage butter",
        price: null,
      });
      const mine = { family_member_id: user, family_member: "Testplate Max" };
      expect(record.reviews).toMatchObject([{ ...mine, rating: 5, repeat: "no" }]);
      expect(record.orders).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: salmon.id,
            reviews: [
              expect.objectContaining({
                ...mine,
                rating: 3.4,
                observations: "a little dry",
                repeat: null,
              }),
            ],
          }),
          expect.objectContaining({
            id: ravioli.id,
            price: null,
            tasted_by: [{ id: user, name: mine.family_member }],
            reviews: [
              expect.objectContaining({
                ...mine,
                observations: "loved it",
                rating: null,
                repeat: null,
              }),
            ],
          }),
        ]),
      );
      const order = { type: "order", id: calamari.id };
      const shared = yield* call("get_record", order);
      expect(shared.reviews).toMatchObject([
        { family_member_id: kit, rating: 3.5 },
        { ...mine, rating: 4.5 },
      ]);
      const [theirs, ours] = shared.reviews as { id: string }[];
      const review = { type: "review", id: ours.id };
      expect(yield* call("get_record", review)).toMatchObject({
        ...mine,
        order_id: order.id,
        visit_id: null,
        changes: [{ id: saved.change_id }],
      });
      expect(
        (yield* call("search", { words: "Max loved", types: ["review"] })).results,
      ).toMatchObject([{ ...mine, order_id: ravioli.id, matched: { observations: "loved it" } }]);
      yield* householdCommand("load");
      expect(
        (yield* call("search", { words: "loved", property: "Maple Street house" })).results,
      ).toEqual([]);
      expect((yield* call("search", { words: "fridge", types: ["item"] })).results).toMatchObject([
        { id: "seed-item-fridge" },
      ]);
      const edit = yield* call("log_visit", {
        id: record.id,
        orders: [{ id: order.id, reviews: [{ family_member: user, rating: 1 }] }],
      });
      expect((yield* call("get_record", order)).reviews).toMatchObject([
        theirs,
        { id: ours.id, rating: 1 },
      ]);
      yield* call("undo", { change_id: edit.change_id });
      expect((yield* call("get_record", order)).reviews).toEqual(shared.reviews);
      for (const [target, count] of [
        [review, 1],
        [order, 3],
        [visit, 9],
      ] as const) {
        const deleted = yield* call("delete_record", target);
        expect(deleted.removed).toHaveLength(count);
        expect((yield* call("get_record", review)).refused).toContain("no Review");
        expect((yield* call("undo", { change_id: deleted.change_id })).put_back).toHaveLength(
          count,
        );
        expect(yield* call("get_record", visit)).toMatchObject({
          notes,
          orders: record.orders,
          reviews: record.reviews,
        });
      }
      const undone = yield* call("undo", { change_id: saved.change_id });
      expect(undone.taken_out).toHaveLength(13);
      expect((yield* call("get_record", review)).refused).toContain("no Review");
      expect((yield* call("undo", { change_id: undone.change_id })).put_back).toHaveLength(13);
      expect(yield* call("get_record", visit)).toMatchObject({
        notes,
        orders: record.orders,
        reviews: record.reviews,
      });
      expect(yield* call("get_record", { type: "family_member", id: user })).toEqual(max.record);
    }),
  ),
);

// No one tool creates and updates every type. Give undo just enough of each snapshot to
// exercise every check on D1. A Family member in a later group must still block the whole undo.
test(
  "D1 can check every kind of undo conflict and name the Family member who already represents the User",
  asClient((call) =>
    Effect.gen(function* () {
      const holder = made(
        yield* call("save_family_member", { name: "Testplate Holder", is_user: true }),
      );
      const change = "testplate-all-types";
      yield* onDatabase(
        `INSERT INTO changes (id, tool) VALUES ('${change}', 'test')`,
        ...RECORD_TYPES.map((type) => {
          const label = `Testplate ${type}`;
          const snapshot = JSON.stringify({
            name: label,
            title: label,
            body: label,
            is_user: type === "family_member" ? 1 : undefined,
          });
          return `INSERT INTO change_records (change_id, entity_type, entity_id, before, after) VALUES
            ('${change}', '${type}', 'testplate-new-${type}', NULL, '${snapshot}'),
            ('${change}', '${type}', 'testplate-old-${type}', '${snapshot}', '${snapshot}')`;
        }),
      );
      expect((yield* call("undo", { change_id: change })).refused).toContain(holder);
    }),
  ),
);
