import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { deleteRecord } from "../../src/tools/delete-record.ts";
import { getRecord } from "../../src/tools/get-record.ts";
import { saveDish } from "../../src/tools/save-dish.ts";
import { saveFamilyMember } from "../../src/tools/save-family-member.ts";
import { search } from "../../src/tools/search.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient, todayIs } from "../call.ts";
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
const mine = { family_member: "I", reason: "The hand-rolled pasta" };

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
      record: { ...dish, description, data, price: 12.3, interests: [] },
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

it.effect(
  "only the named person's request changes, independently of menu edits and stated tastes",
  () =>
    Effect.gen(function* () {
      yield* branches;
      yield* todayIs("2026-07-02");
      const data = { dining: { likes: { mint: true } } };
      const user = answer(
        yield* callAsClient(saveFamilyMember, { name: "Seat One", is_user: true, data }),
      );
      yield* callAsClient(saveFamilyMember, { name: "Seat Two" });
      const first = yield* saving({ ...menu, interest: mine });
      const dish = { type: "dish", id: "id-0005", name: "Ravioli" };
      const request = { type: "dish_interest", id: "id-0006", name: "Seat One for Ravioli" };
      const one = {
        id: request.id,
        family_member_id: "id-0001",
        requested_on: "2026-07-02",
        reason: mine.reason,
        active: 1,
      };
      expect(first).toMatchObject({
        created: [dish, request],
        record: { ...dish, price: null, interests: [one] },
      });
      const two = {
        family_member_id: "id-0003",
        requested_on: "2025",
        reason: "Recommended",
        active: 1,
      };
      const added = yield* saving({
        ...menu,
        name: "ravioli",
        interest: {
          family_member: two.family_member_id,
          requested_on: two.requested_on,
          reason: two.reason,
        },
      });
      expect(added).toMatchObject({ updated: [], record: { ...dish, interests: [one, two] } });
      expect((yield* undoing(first.change_id)).refused).toContain("Seat Two for Ravioli");
      expect((yield* deleting("restaurant", "west")).refused).toContain("Ravioli");
      const withdrew = yield* saving({
        id: dish.id,
        interest: { family_member: "me", withdraw: true },
      });
      expect(withdrew).toMatchObject({
        updated: [request],
        record: { interests: [{ ...one, active: null }, two] },
      });
      expect((yield* deleting("family_member", one.family_member_id)).refused).toContain(
        request.name,
      );
      expect((yield* undoing(user.change_id)).refused).toContain(request.name);
      const edit = yield* saving({ id: dish.id, description: "Handmade" });
      expect((yield* undoing(withdrew.change_id)).restored).toEqual([request]);
      expect(yield* getting("restaurant", "west")).toMatchObject({
        dishes: [{ id: dish.id, description: "Handmade" }],
        interests: [one, two],
      });
      expect(yield* getting("family_member", one.family_member_id)).toMatchObject({
        data,
        interests: [one],
        changes: [{ id: user.change_id }],
      });
      expect((yield* undoing(edit.change_id)).restored).toEqual([dish]);
      expect((yield* undoing(added.change_id)).taken_out).toEqual(added.created);
      const removed = yield* undoing(first.change_id);
      expect(removed.taken_out).toEqual(expect.arrayContaining([dish, request]));
      expect((yield* undoing(removed.change_id)).put_back).toEqual(
        expect.arrayContaining([dish, request]),
      );
      expect(yield* getting("dish", dish.id)).toMatchObject({ interests: [one] });
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a renewed request keeps the withdrawn request and blocks reactivating both", () =>
  Effect.gen(function* () {
    yield* branches;
    yield* todayIs("2026-06-12");
    yield* callAsClient(saveFamilyMember, { name: "Seat One", is_user: true });
    yield* saving({ ...menu, interest: { ...mine, requested_on: "2026-02" } });
    const id = "id-0003";
    const first = { id: "id-0004", requested_on: "2026-02", reason: mine.reason };
    const repeated = yield* saving({ id, interest: { family_member: "I" } });
    expect(repeated.record).toMatchObject({ interests: [first] });
    const withdraw = { id, interest: { family_member: "I", withdraw: true } };
    const closed = yield* saving(withdraw);
    expect((yield* saving(withdraw)).refused).toContain("no active request");
    const renewed = yield* saving({ id, interest: { family_member: "I" } });
    expect(renewed.record).toMatchObject({
      interests: [
        { requested_on: "2026-06-12", reason: null, active: 1 },
        { ...first, active: null },
      ],
    });
    expect((yield* undoing(closed.change_id)).refused).toContain("two active requests");
    yield* undoing(renewed.change_id);
    expect((yield* deleting("dish", id)).refused).toContain(first.id);
    const deleted = yield* deleting("dish_interest", first.id);
    const removed = yield* deleting("dish", id);
    expect((yield* undoing(deleted.change_id)).refused).toContain(id);
    yield* undoing(removed.change_id);
    yield* undoing(deleted.change_id);
    expect(yield* getting("dish_interest", first.id)).toMatchObject({ ...first, active: null });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "bad menu or interest details leave no Dish, Restaurant, Family member or Change behind",
  () =>
    Effect.gen(function* () {
      yield* branches;
      const sql = yield* SqlClient.SqlClient;
      expect((yield* saving({ name: "Tea" })).refused).toContain("Restaurant");
      expect((yield* saving({ ...menu, restaurant: "absent" })).refused).toContain("no Restaurant");
      expect((yield* saving({ ...menu, id: "absent" })).refused).toContain("no Dish");
      expect((yield* saving({ ...menu, price: 12.301 })).refused).toContain("two decimal places");
      expect((yield* saving({ ...menu, price: -1 })).refused).toContain("below zero");
      expect((yield* saving({ ...menu, price: 0, clear: ["price"] })).refused).toContain("both");
      expect((yield* saving({ ...menu, interest: mine })).refused).toContain("is_user");
      expect((yield* saving({ ...menu, interest: { family_member: "absent" } })).refused).toContain(
        "no Family member",
      );
      expect(
        (yield* saving({ ...menu, interest: { ...mine, requested_on: "2025-02-29" } })).refused,
      ).toContain("requested_on");
      expect((yield* saving({ ...menu, interest: { ...mine, score: 10 } })).refused).toContain(
        "score",
      );
      expect(yield* sql`SELECT id FROM changes`).toEqual([]);
      expect(yield* sql`SELECT id FROM dishes`).toEqual([]);
      expect(yield* sql`SELECT id FROM family_members`).toEqual([]);
      expect(yield* sql`SELECT id FROM restaurants`).toHaveLength(2);
    }).pipe(Effect.provide(TestDatabase)),
);
