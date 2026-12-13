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
         OR (entity_type = 'dish_interest' AND json_extract(coalesce(after, before), '$.family_member_id')
             IN (SELECT id FROM family_members WHERE name ${OURS})))`,
    `DELETE FROM dish_interests WHERE family_member_id IN (SELECT id FROM family_members WHERE name ${OURS})`,
    `DELETE FROM dishes WHERE name ${OURS}`,
    `DELETE FROM restaurants WHERE name ${OURS}`,
    `DELETE FROM items WHERE name ${OURS}`,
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
  "the Worker keeps one branch's menu and each person's request separate, even on undo",
  asClient((call) =>
    Effect.gen(function* () {
      yield* householdCommand("remove");
      const restaurant = "testplate-north";
      const other = "testplate-south";
      yield* onDatabase(`INSERT INTO restaurants (id, name, address) VALUES
        ('${restaurant}', '${name}', '${north.address}'), ('${other}', '${name}', '${south.address}')`);
      const data = { dining: { preparation: { sauce: "on the side" } } };
      const user = yield* call("save_family_member", {
        name: "Testplate One",
        is_user: true,
        data,
      });
      const member = { type: "family_member", id: made(user) };
      const second = made(yield* call("save_family_member", { name: "Testplate Two" }));
      const menu = {
        restaurant,
        name: "Testplate Ravioli",
        description: "Ricotta,  sage\n& lemon",
      };
      const mine = { family_member: "I", requested_on: "2026-01", reason: "seasonal" };
      const saved = yield* call("save_dish", { ...menu, price: 12.3, interest: mine });
      expect(saved.created).toMatchObject([{ type: "dish" }, { type: "dish_interest" }]);
      const [dish, request] = saved.created as [Listed, Listed];
      const ref = { type: dish.type, id: dish.id };
      const first = {
        id: request.id,
        family_member_id: member.id,
        active: 1,
        requested_on: mine.requested_on,
        reason: mine.reason,
      };
      expect(saved.record).toMatchObject({
        ...dish,
        description: menu.description,
        price: 12.3,
        interests: [first],
      });
      const theirs = { family_member: second, requested_on: "2026-02-01", reason: "house special" };
      const added = yield* call("save_dish", {
        restaurant,
        name: menu.name.toLowerCase(),
        interest: theirs,
      });
      const next = { id: made(added), family_member_id: second, active: 1, reason: theirs.reason };
      expect(added.updated).toEqual([]);
      const branch = { type: "restaurant", id: restaurant };
      expect(yield* call("get_record", branch)).toMatchObject({
        dishes: [{ id: dish.id, price: 12.3, description: menu.description }],
        interests: [next, first],
      });
      expect((yield* call("delete_record", branch)).refused).toContain(dish.id);
      expect((yield* call("delete_record", member)).refused).toContain(request.id);
      expect((yield* call("undo", { change_id: user.change_id })).refused).toContain(request.id);
      expect((yield* call("undo", { change_id: saved.change_id })).refused).toContain(next.id);
      const withdrew = yield* call("save_dish", {
        id: dish.id,
        interest: { family_member: "I", withdraw: true },
      });
      expect(withdrew).toMatchObject({
        updated: [request],
        record: { interests: [next, { ...first, active: null }] },
      });
      expect(yield* call("get_record", { type: request.type, id: request.id })).toMatchObject({
        ...first,
        active: null,
        changes: [{ id: withdrew.change_id }, { id: saved.change_id }],
      });
      expect(yield* call("search", { words: "seasonal north ravioli" })).toMatchObject({
        results: [{ ...request, active: null, dish_id: dish.id, address: north.address }],
      });
      expect(yield* call("undo", { change_id: withdrew.change_id })).toMatchObject({
        restored: [request],
      });
      expect(yield* call("get_record", ref)).toEqual(added.record);
      const southDish = yield* call("save_dish", { restaurant: other, name: menu.name });
      expect(southDish.record).toMatchObject({ price: null, description: null, interests: [] });
      expect((yield* call("save_dish", { id: dish.id, restaurant: other })).refused).toContain(
        "cannot move",
      );
      expect((yield* call("save_dish", { id: dish.id, price: 12.301 })).refused).toContain(
        "two decimal places",
      );
      expect(
        (yield* call("save_dish", { id: dish.id, price: 0, description: "Fresh sage" })).record,
      ).toMatchObject({ ...dish, price: 0, interests: [next, first] });
      expect(yield* call("get_record", member)).toMatchObject({ data, interests: [first] });
      expect(yield* call("get_record", { type: "dish", id: made(southDish) })).toEqual(
        southDish.record,
      );
      yield* householdCommand("load");
      expect(yield* call("search", { words: "fresh north", types: ["dish"] })).toMatchObject({
        results: [{ ...dish, address: north.address }],
      });
      expect(yield* call("search", { words: "ravioli", property: "Maple Street house" })).toEqual({
        results: [],
      });
      expect(yield* call("search", { words: "fridge", types: ["item"] })).toMatchObject({
        results: [{ id: "seed-item-fridge" }],
      });

      const owned = yield* call("save_item", { name: "Testplate Mixer", owners: [member.id] });
      const mixer = { type: "item", id: made(owned) };
      expect(yield* call("search", { family_member: member.id })).toMatchObject({
        results: [mixer],
      });
      const blocked = yield* call("delete_record", member);
      expect(blocked.refused).toContain(mixer.id);
      expect(blocked.refused).toContain(request.id);
      expect(yield* call("undo", { change_id: owned.change_id })).toMatchObject({
        taken_out: [mixer],
      });
      expect(yield* call("get_record", member)).toMatchObject({ data, interests: [first] });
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
