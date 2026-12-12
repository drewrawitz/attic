import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { deleteRecord } from "../../src/tools/delete-record.ts";
import { getRecord } from "../../src/tools/get-record.ts";
import { saveRestaurant } from "../../src/tools/save-restaurant.ts";
import { saveVendor } from "../../src/tools/save-vendor.ts";
import { search } from "../../src/tools/search.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient } from "../call.ts";
import { loadHousehold } from "../household.ts";
import { TestDatabase } from "../TestDatabase.ts";

const saving = (input: unknown) => callAsClient(saveRestaurant, input).pipe(Effect.map(answer));
const getting = (id: string) =>
  callAsClient(getRecord, { type: "restaurant", id }).pipe(Effect.map(answer));
const undoing = (change_id: unknown) => callAsClient(undo, { change_id }).pipe(Effect.map(answer));
const name = "Fork and Kite";
const west = { name, address: "Sample plaza West" };
const east = { name, address: "Sample plaza East" };

for (const withProperty of [false, true]) {
  it.effect(
    `a Restaurant is one branch, ${withProperty ? "with a Current property" : "without a Property"}`,
    () =>
      Effect.gen(function* () {
        if (withProperty) yield* loadHousehold;
        const sql = yield* SqlClient.SqlClient;
        const vendor = answer(yield* callAsClient(saveVendor, { name, role: "shop" }));
        const first = yield* saving({ ...west, data: { cuisine: "coastal" } });
        const second = yield* saving(east);
        const id = "id-0003";
        expect(first.record).toEqual(yield* getting(id));
        expect(second.record).toMatchObject({ ...east, wishlist: 0, closed: 0, reason: null });
        const again = yield* saving({
          name: " FORK and kite ",
          address: " sample plaza WEST ",
          wishlist: true,
          reason: "Try the chowder",
        });
        expect(again).toMatchObject({
          created: [],
          updated: [{ type: "restaurant", id, name }],
          record: {
            ...west,
            wishlist: 1,
            data: { cuisine: "coastal" },
            changes: [
              { id: again.change_id, before: { wishlist: 0 }, after: { wishlist: 1 } },
              { id: first.change_id, before: null },
            ],
          },
        });
        expect((yield* saving({ name, closed: true })).refused).toMatch(
          /East.*id-0005.*West.*id-0003/,
        );
        const find = (words: string) =>
          callAsClient(search, { words, types: ["restaurant"] }).pipe(Effect.map(answer));
        expect(yield* find(name)).toMatchObject({
          results: [
            { ...west, property: null, wishlist: 1 },
            { ...east, property: null, wishlist: 0 },
          ],
        });
        expect(yield* find("Kite west chowder")).toMatchObject({
          results: [{ ...west, matched: { reason: "Try the chowder" } }],
        });
        // Looking up either branch has made no Change, and neither branch has touched the Vendor.
        expect(yield* sql`SELECT entity_type FROM change_records ORDER BY change_id`).toEqual(
          ["vendor", "restaurant", "restaurant", "restaurant"].map((entity_type) => ({
            entity_type,
          })),
        );
        expect(answer(yield* callAsClient(getRecord, { type: "vendor", id: "id-0001" }))).toEqual(
          vendor.record,
        );
        expect(yield* getting("id-0005")).toEqual(second.record);

        const correction = yield* saving({
          id,
          address: "Sample plaza North",
          closed: true,
          clear: ["reason"],
        });
        expect(correction.record).toMatchObject({
          address: "Sample plaza North",
          closed: 1,
          reason: null,
        });
        expect(yield* undoing(correction.change_id)).toMatchObject({ restored: [{ id }] });
        const before = yield* getting(id);
        expect(before).toMatchObject({ ...west, closed: 0, reason: "Try the chowder" });
        expect(
          (yield* saving({ id, address: east.address.toUpperCase(), confirm_distinct: true }))
            .refused,
        ).toContain("id-0005");
        expect(yield* getting(id)).toEqual(before);
        expect(yield* getting("id-0005")).toEqual(second.record);
        expect(yield* sql`SELECT count(*) AS n FROM restaurants`).toEqual([{ n: 2 }]);
      }).pipe(Effect.provide(TestDatabase)),
  );
}

it.effect(
  "a second name at one address needs confirmation, and a spelling correction needs the id",
  () =>
    Effect.gen(function* () {
      const original = yield* saving(west);
      const variant = { address: west.address.toUpperCase(), name: "Fork & Kite" };
      expect((yield* saving(variant)).refused).toMatch(/Fork and Kite.*id-0001.*confirm_distinct/);
      expect(yield* getting("id-0001")).toEqual(original.record);
      expect((yield* saving({ id: "id-0001", name: variant.name })).record).toMatchObject({
        ...west,
        name: variant.name,
      });
      const another = yield* saving({ ...west, name: "Tea Stand", confirm_distinct: true });
      expect(another.created).toEqual([{ type: "restaurant", id: "id-0004", name: "Tea Stand" }]);
      expect((yield* saving(variant)).updated).toEqual([
        { type: "restaurant", id: "id-0001", name: variant.name },
      ]);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("undo puts back a deleted branch only while its name and address are free", () =>
  Effect.gen(function* () {
    yield* saving(west);
    const record = { type: "restaurant", id: "id-0001" };
    const deleted = answer(yield* callAsClient(deleteRecord, record));
    expect(deleted.removed).toEqual([{ ...record, name }]);
    const newBranch = yield* saving({
      name: name.toUpperCase(),
      address: west.address.toLowerCase(),
    });
    expect((yield* undoing(deleted.change_id)).refused).toMatch(
      /id-0001.*same name and address.*id-0004/,
    );
    yield* undoing(newBranch.change_id);
    expect((yield* undoing(deleted.change_id)).put_back).toEqual([{ ...record, name }]);
    expect(yield* getting(record.id)).toMatchObject(west);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("invalid locations and conflicting instructions write nothing", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    expect((yield* saving({ ...west, address: "  " })).refused).toContain("address");
    expect((yield* saving({ ...west, id: "absent" })).refused).toContain("no Restaurant");
    expect((yield* saving({ ...west, property: "test" })).refused).toContain("property");
    expect((yield* saving({ ...west, reason: "soups", clear: ["reason"] })).refused).toContain(
      "Both",
    );
    expect(yield* sql`SELECT id FROM changes`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);
