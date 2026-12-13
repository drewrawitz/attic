import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Tool } from "../../src/tool.ts";
import { deleteRecord } from "../../src/tools/delete-record.ts";
import { getRecord } from "../../src/tools/get-record.ts";
import { saveFamilyMember } from "../../src/tools/save-family-member.ts";
import { saveItem } from "../../src/tools/save-item.ts";
import { saveSpace } from "../../src/tools/save-space.ts";
import { search } from "../../src/tools/search.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient, todayIs } from "../call.ts";
import { loadHousehold } from "../household.ts";
import { TestDatabase } from "../TestDatabase.ts";

const call = (tool: Tool, input: unknown) => callAsClient(tool, input).pipe(Effect.map(answer));
const reverse = (change_id: unknown) => call(undo, { change_id });
const one = { id: "id-0001", name: "Ash" };
const two = { id: "id-0003", name: "Kit" };
const both = [one.id, two.id];
const member = { type: "family_member", id: one.id };
const microwave = { type: "item", id: "seed-item-microwave" };
const kitchen = { type: "space", id: "seed-space-kitchen" };
const here = "Maple Street house";
const there = "Elm Court apartment";

const family = Effect.gen(function* () {
  yield* loadHousehold;
  yield* todayIs("2026-12-12");
  const first = yield* call(saveFamilyMember, {
    name: one.name,
    is_user: true,
    aliases: ["Ace"],
    data: { dining: { preparation: { sauce: "on the side" } } },
  });
  yield* call(saveFamilyMember, { name: two.name });
  return first;
});

it.effect("a shared Item has one Price, keeps its owners on a move and can be reassigned", () =>
  Effect.gen(function* () {
    const first = yield* family;
    const sql = yield* SqlClient.SqlClient;
    const id = microwave.id;
    expect((yield* call(getRecord, microwave)).owners).toEqual([]);
    expect((yield* call(saveItem, { id, owners: [one.id] })).record).toMatchObject({
      owners: [one],
    });
    const shared = yield* call(saveItem, { id, owners: [two.id, one.id, two.id] });
    expect(shared).toMatchObject({
      updated: [microwave],
      record: {
        owners: [one, two],
        price: 179.99,
        changes: [{ before: { owners: [one.id] }, after: { owners: both } }, {}],
      },
    });
    expect(
      yield* sql`SELECT count(*) AS n, sum(price_cents) AS paid FROM inventory
                        WHERE id IN (SELECT item_id FROM item_owners)`,
    ).toEqual([{ n: 1, paid: 17999 }]);
    expect(yield* call(getRecord, member)).toEqual(first.record);
    expect((yield* call(saveItem, { id, space: "Garage", owners: null })).record).toMatchObject({
      space: "Garage",
      owners: [one, two],
    });
    const renamed = { ...two, name: "Pip" };
    yield* call(saveFamilyMember, renamed);
    expect((yield* call(saveItem, { id, property: there })).record).toMatchObject({
      property: there,
      space: null,
      owners: [one, renamed],
    });
    expect((yield* call(saveItem, { id, owners: [two.id] })).record).toMatchObject({
      owners: [renamed],
    });
    const cleared = yield* call(saveItem, { id, owners: [] });
    expect(cleared.record).toMatchObject({ owners: [] });
    yield* reverse(cleared.change_id);
    expect((yield* call(getRecord, microwave)).owners).toEqual([renamed]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "Space use is explicit, independent of Items, and reversible without changing paint",
  () =>
    Effect.gen(function* () {
      yield* family;
      const id = "seed-space-living-room";
      const room = { type: "space", id };
      const before = yield* call(getRecord, room);
      expect(before.family_members).toEqual([]);
      expect((yield* call(saveSpace, { name: "Ash's room" })).record).toMatchObject({
        family_members: [],
      });
      const saved = yield* call(saveSpace, {
        name: "LIVING ROOM",
        family_members: [...both, one.id],
      });
      expect(saved.record).toMatchObject({
        id,
        family_members: [one, two],
        items: [{ id: "seed-item-couch" }],
        data: { paint: { walls: { color: "Agreeable Gray" } } },
        from_property: { paint: { trim: { color: "Pure White" } } },
        changes: [{ before: { family_members: [] }, after: { family_members: both } }],
      });
      expect((yield* call(getRecord, { type: "item", id: "seed-item-couch" })).owners).toEqual([]);
      const bad = yield* call(saveSpace, {
        id,
        family_members: [one.id, "Ace"],
        data: { paint: null },
      });
      expect(bad.refused).toContain('no Family member with the id "Ace"');
      expect(yield* call(getRecord, room)).toEqual(saved.record);
      const renamed = { ...one, name: "Bee" };
      yield* call(saveFamilyMember, renamed);
      for (const changes of [{ family_members: null }, { name: "Den" }]) {
        expect((yield* call(saveSpace, { id, ...changes })).record).toMatchObject({
          family_members: [renamed, two],
        });
      }
      const reduced = yield* call(saveSpace, { id, family_members: [two.id] });
      const cleared = yield* call(saveSpace, { id, family_members: [] });
      expect(cleared.record).toMatchObject({ family_members: [] });
      yield* reverse(cleared.change_id);
      expect((yield* call(getRecord, room)).family_members).toEqual([two]);
      yield* reverse(reduced.change_id);
      expect(yield* call(getRecord, room)).toMatchObject({
        family_members: [renamed, two],
        data: before.data,
        from_property: before.from_property,
        items: before.items,
      });
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("an owner missing from the last entry refuses the whole list, including new Spaces", () =>
  Effect.gen(function* () {
    yield* family;
    const sql = yield* SqlClient.SqlClient;
    const items = [
      { id: microwave.id, owners: both },
      { name: "Helmet", space: "Porch", owners: [one.id] },
    ];
    const refused = yield* call(saveItem, {
      items: [...items, { name: "Bike", owners: [one.id, "absent"] }],
    });
    expect(refused.refused).toMatch(/items\.2: .*Family member.*absent/);
    expect(yield* sql`SELECT id FROM spaces WHERE name = 'Porch'`).toEqual([]);
    expect(yield* sql`SELECT id FROM changes WHERE tool = 'save_item'`).toEqual([]);
    expect((yield* call(getRecord, microwave)).owners).toEqual([]);
    const saved = yield* call(saveItem, { items });
    expect((yield* call(search, { family_member: one.id })).results).toMatchObject([
      { name: "Helmet" },
      microwave,
    ]);
    yield* reverse(saved.change_id);
    expect(yield* call(search, { family_member: one.id })).toEqual({ results: [] });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("search filters explicit links by Property, words, type and Gone Item status", () =>
  Effect.gen(function* () {
    yield* family;
    const find = (filters = {}) => call(search, { family_member: one.id, ...filters });
    yield* call(saveSpace, { id: kitchen.id, family_members: both });
    yield* call(saveSpace, { name: "Kitchen", property: there, family_members: [one.id] });
    yield* call(saveItem, {
      items: [
        { id: "seed-item-ebike", owners: [one.id] },
        { id: microwave.id, owners: both },
        { id: "seed-item-fridge", owners: [two.id] },
      ],
    });
    const elm = { type: "space", id: "seed-space-elm-kitchen", property: there, name: "Kitchen" };
    const maple = { ...kitchen, property: here, name: "Kitchen" };
    expect((yield* find()).results).toMatchObject([microwave, elm, maple]);
    expect(yield* find({ types: ["space"], property: "seed-property-elm" })).toEqual({
      results: [elm],
    });
    expect((yield* find({ words: "kitchen panasonic", property: here })).results).toMatchObject([
      microwave,
    ]);
    expect((yield* find({ types: ["item"], include_gone: true })).results).toMatchObject([
      { name: "Electric bike", status: "stolen" },
      microwave,
    ]);
    const alias = { words: "Ace", types: ["family_member"] };
    expect((yield* call(search, alias)).results).toMatchObject([member]);
    expect(yield* call(search, { ...alias, property: here })).toEqual({ results: [] });
    expect((yield* call(saveItem, { id: "seed-item-fridge", property: there })).refused).toContain(
      "Fixture",
    );
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("delete and undo name the records still using a Family member in either direction", () =>
  Effect.gen(function* () {
    const first = yield* family;
    const studio = { type: "space", id: "id-0005" };
    yield* call(saveSpace, { name: "Studio", family_members: both });
    yield* call(saveItem, { id: microwave.id, owners: both });
    for (const result of [yield* call(deleteRecord, member), yield* reverse(first.change_id)]) {
      expect(result.refused).toContain("Studio");
      expect(result.refused).toContain("Microwave");
      expect(result.refused).not.toContain("replacement");
    }
    const itemGone = yield* call(deleteRecord, microwave);
    expect((yield* call(deleteRecord, member)).refused).toContain("Studio");
    const spaceGone = yield* call(deleteRecord, studio);
    expect(yield* call(getRecord, member)).toEqual(first.record);
    const removed = yield* call(deleteRecord, member);
    for (const gone of [itemGone, spaceGone]) {
      expect((yield* reverse(gone.change_id)).refused).toContain(one.id);
    }
    yield* reverse(removed.change_id);
    yield* reverse(itemGone.change_id);
    yield* reverse(spaceGone.change_id);
    expect((yield* call(getRecord, microwave)).owners).toEqual([one, two]);
    expect((yield* call(getRecord, studio)).family_members).toEqual([one, two]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "a Space merge carries Items with their owners but leaves each Space's assignments on it",
  () =>
    Effect.gen(function* () {
      yield* family;
      const duplicate = { type: "space", id: "id-0005" };
      yield* call(saveSpace, { name: "Galley", family_members: [one.id] });
      yield* call(saveSpace, { id: kitchen.id, family_members: [two.id] });
      yield* call(saveItem, { id: microwave.id, space: "Galley", owners: [one.id] });
      const merged = yield* call(deleteRecord, { ...duplicate, replacement: kitchen.id });
      expect(merged).toMatchObject({ updated: [microwave], removed: [duplicate] });
      expect((yield* call(getRecord, kitchen)).family_members).toEqual([two]);
      expect(yield* call(getRecord, microwave)).toMatchObject({ space: "Kitchen", owners: [one] });
      yield* reverse(merged.change_id);
      expect((yield* call(getRecord, duplicate)).family_members).toEqual([one]);
      expect(yield* call(getRecord, microwave)).toMatchObject({ space: "Galley", owners: [one] });
    }).pipe(Effect.provide(TestDatabase)),
);
