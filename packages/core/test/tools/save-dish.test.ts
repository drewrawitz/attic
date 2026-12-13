import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { deleteRecord } from "../../src/tools/delete-record.ts";
import { getRecord } from "../../src/tools/get-record.ts";
import { saveDish } from "../../src/tools/save-dish.ts";
import { search } from "../../src/tools/search.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

const saving = (input: unknown) => callAsClient(saveDish, input).pipe(Effect.map(answer));
const getting = (type: string, id: string) =>
  callAsClient(getRecord, { type, id }).pipe(Effect.map(answer));
const deleting = (type: string, id: string) =>
  callAsClient(deleteRecord, { type, id }).pipe(Effect.map(answer));
const undoing = (change_id: unknown) => callAsClient(undo, { change_id }).pipe(Effect.map(answer));

const branches = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO restaurants (id, name, address) VALUES
    ('west', 'Fork and Kite', 'Sample plaza West'), ('east', 'Fork and Kite', 'Sample plaza East')`;
});
const menu = { restaurant: "west", name: "Ravioli" };

it.effect("the same menu name at another branch is a different Dish, even after a correction", () =>
  Effect.gen(function* () {
    yield* branches;
    const sql = yield* SqlClient.SqlClient;
    const deleted = yield* deleting("restaurant", "west");
    const putBack = yield* undoing(deleted.change_id);
    const description = "  Pumpkin & sage,\n  brown butter.  ";
    const data = { course: "specials" };
    const saved = yield* saving({ ...menu, description, data, price: 12.3 });
    const dish = { type: "dish", id: "id-0003", name: menu.name };
    expect(saved).toMatchObject({
      created: [dish],
      record: { ...dish, description, data, price: 12.3 },
    });
    expect(yield* sql`SELECT price_cents FROM dishes`).toEqual([{ price_cents: 1230 }]);
    expect((yield* undoing(putBack.change_id)).refused).toContain("Ravioli");
    const other = yield* saving({ ...menu, restaurant: "east" });
    expect(other.record).toMatchObject({ id: "id-0005", price: null, description: null });
    const free = yield* saving({
      restaurant: "west",
      name: " RAVIOLI ",
      description: null,
      price: 0,
    });
    expect(free).toMatchObject({
      created: [],
      updated: [dish],
      record: { ...dish, description, price: 0, data },
    });
    const edit = yield* saving({
      id: dish.id,
      name: "Zucca Ravioli",
      description: "Squash",
      clear: ["price"],
    });
    expect(edit.record).toMatchObject({
      id: dish.id,
      name: "Zucca Ravioli",
      price: null,
      description: "Squash",
      data,
    });
    expect(yield* getting("dish", "id-0005")).toEqual(other.record);
    expect(
      answer(yield* callAsClient(search, { types: ["dish"], words: "WEST squash specials" })),
    ).toMatchObject({
      results: [
        { id: dish.id, address: "Sample plaza West", matched: { description: "Squash", data } },
      ],
    });
    expect((yield* saving({ id: dish.id, restaurant: "east" })).refused).toContain("cannot move");
    const tea = yield* saving({ ...menu, name: "Mint tea" });
    expect((yield* saving({ id: dish.id, name: "mint TEA" })).refused).toContain("Mint tea");
    expect(yield* getting("dish", dish.id)).toEqual(edit.record);
    yield* saving(menu);
    expect((yield* undoing(edit.change_id)).refused).toContain("Ravioli");
    expect((yield* undoing(tea.change_id)).taken_out).toEqual(tea.created);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a Dish keeps its Restaurant in use until deleted, and undo restores the menu", () =>
  Effect.gen(function* () {
    yield* branches;
    const saved = yield* saving({ ...menu, description: "Handmade", price: 12.3 });
    expect((yield* deleting("restaurant", "west")).refused).toContain("Ravioli");
    const removed = yield* deleting("dish", "id-0001");
    expect(removed.removed).toEqual(saved.created);
    expect(yield* getting("restaurant", "west")).toMatchObject({ dishes: [] });
    const branch = yield* deleting("restaurant", "west");
    expect((yield* undoing(removed.change_id)).refused).toContain("west");
    yield* undoing(branch.change_id);
    expect((yield* undoing(removed.change_id)).put_back).toEqual(saved.created);
    expect(yield* getting("restaurant", "west")).toMatchObject({
      dishes: [{ id: "id-0001", name: menu.name, description: "Handmade", price: 12.3 }],
    });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("bad menu details leave no Dish, Restaurant, Family member or Change behind", () =>
  Effect.gen(function* () {
    yield* branches;
    const sql = yield* SqlClient.SqlClient;
    expect((yield* saving({ name: "Tea" })).refused).toContain("Restaurant");
    expect((yield* saving({ ...menu, restaurant: "absent" })).refused).toContain("no Restaurant");
    expect((yield* saving({ ...menu, id: "absent" })).refused).toContain("no Dish");
    expect((yield* saving({ ...menu, price: 12.301 })).refused).toContain("two decimal places");
    expect((yield* saving({ ...menu, price: -1 })).refused).toContain("below zero");
    expect((yield* saving({ ...menu, price: 0, clear: ["price"] })).refused).toContain("both");
    expect((yield* saving({ ...menu, interest: { family_member: "I" } })).refused).toContain(
      "interest",
    );
    expect(yield* sql`SELECT id FROM changes`).toEqual([]);
    expect(yield* sql`SELECT id FROM dishes`).toEqual([]);
    expect(yield* sql`SELECT id FROM family_members`).toEqual([]);
    expect(yield* sql`SELECT id FROM restaurants`).toHaveLength(2);
  }).pipe(Effect.provide(TestDatabase)),
);
