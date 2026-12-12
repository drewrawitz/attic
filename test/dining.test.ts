import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { RECORD_TYPES } from "../packages/core/src/records.ts";
import { onDatabase } from "./support/database.ts";
import { test } from "./support/harness.ts";
import {
  asClientWith,
  householdCommand,
  ULID,
  type Fields,
  type Listed,
} from "./support/household.ts";

// Keep these names even across deletes and undos so the next run can find our Changes.
const OURS = "LIKE 'Testplate %'";
const asClient = asClientWith(
  onDatabase(
    `DELETE FROM changes WHERE id IN (
     SELECT change_id FROM change_records
      WHERE json_extract(coalesce(after, before), '$.name') ${OURS})`,
    `DELETE FROM restaurants WHERE name ${OURS}`,
    `DELETE FROM diners WHERE name ${OURS}`,
    `DELETE FROM vendors WHERE name ${OURS}`,
  ),
);

const made = (reply: Fields) => {
  expect(reply).toMatchObject({
    change_id: expect.stringMatching(ULID),
    created: [{ id: expect.stringMatching(ULID) }],
  });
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
        expect(
          (yield* call("query", { sql: "SELECT count(*) AS n FROM properties" })).rows,
        ).toEqual([{ n: withProperty ? 2 : 0 }]);
        const vendor = made(yield* call("save_vendor", { name, role: "store" }));
        const id = made(yield* call("save_restaurant", north));
        const other = made(yield* call("save_restaurant", south));
        const again = yield* call("save_restaurant", {
          name: "  TESTPLATE cafe ",
          address: " test BLOCK north ",
          wishlist: true,
          reason: "Try the polenta",
        });
        const branch = { type: "restaurant", id };
        expect(again).toMatchObject({ created: [], updated: [{ ...branch, name }] });
        expect(yield* call("get_record", branch)).toEqual(again.record);
        expect(yield* call("search", { words: "Testplate", types: ["restaurant"] })).toMatchObject({
          results: [
            { ...north, id, wishlist: 1, property: null },
            { ...south, id: other, wishlist: 0, property: null },
          ],
        });
        expect(yield* call("search", { words: "north polenta" })).toMatchObject({
          results: [{ ...branch, ...north }],
        });
        const move = yield* call("save_restaurant", { id, address: "Test block East" });
        expect(move.record).toMatchObject({ address: "Test block East", wishlist: 1 });
        expect(yield* call("undo", { change_id: move.change_id })).toMatchObject({
          restored: [branch],
        });
        expect((yield* call("save_restaurant", { id, address: south.address })).refused).toContain(
          other,
        );
        expect(yield* call("get_record", branch)).toMatchObject(north);
        expect(yield* call("get_record", { ...branch, id: other })).toMatchObject(south);
        const ambiguous = yield* call("save_restaurant", { name, closed: true });
        expect(ambiguous.refused).toContain(north.address);
        expect(ambiguous.refused).toContain(south.address);
        const neighbor = { ...south, name: "Testplate Caffe" };
        expect((yield* call("save_restaurant", neighbor)).refused).toContain(other);
        const distinct = made(
          yield* call("save_restaurant", { ...neighbor, confirm_distinct: true }),
        );
        expect(distinct).not.toBe(other);

        // D1 must compare both columns against the snapshot, with the table's collation.
        const removed = yield* call("delete_record", branch);
        const replacement = made(
          yield* call("save_restaurant", { name, address: north.address.toUpperCase() }),
        );
        const blocked = yield* call("undo", { change_id: removed.change_id });
        expect(blocked.refused).toContain("same name and address");
        expect(blocked.refused).toContain(replacement);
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
  "the Worker resolves first person and shared aliases and checks both Diner keys on undo",
  asClient((call) =>
    Effect.gen(function* () {
      yield* householdCommand("remove");
      const data = {
        likes: { herbs: "fresh", rice: "crispy" },
        preparation: { dressing: "on the side" },
      };
      const id = made(
        yield* call("save_diner", {
          name: "Testplate One",
          is_user: true,
          data,
          aliases: ["Regular"],
        }),
      );
      const other = made(
        yield* call("save_diner", { name: "Testplate Six", aliases: [" regular ", "Teammate"] }),
      );
      const diner = { type: "diner", id };
      const find = (words: string) => call("search", { words, types: ["diner"] });
      expect(yield* find("I")).toMatchObject({ results: [{ id, is_user: 1 }] });
      expect(yield* find("teammate")).toMatchObject({
        results: [{ id: other, matched: { aliases: ["Teammate"] } }],
      });
      expect(yield* find("REGULAR")).toMatchObject({ results: [{ id }, { id: other }] });
      expect((yield* call("save_diner", { name: "Regular", data })).refused).toContain(other);
      const edit = yield* call("save_diner", {
        name: " testplate ONE ",
        data: { likes: { rice: null } },
      });
      expect((edit.record as Fields).data).toEqual({ ...data, likes: { herbs: "fresh" } });
      expect(yield* call("undo", { change_id: edit.change_id })).toMatchObject({
        restored: [diner],
      });
      expect(yield* call("get_record", diner)).toMatchObject({
        data,
        aliases: ["Regular"],
        is_user: 1,
      });
      expect((yield* call("save_diner", { id: other, is_user: true })).refused).toContain(id);
      const removed = yield* call("delete_record", diner);
      const switchTo = yield* call("save_diner", { id: other, is_user: true });
      const restore = call("undo", { change_id: removed.change_id });
      expect((yield* restore).refused).toContain("two Diners would represent the User");
      expect(yield* find("I")).toMatchObject({ results: [{ id: other }] });
      yield* call("undo", { change_id: switchTo.change_id });
      expect(yield* restore).toMatchObject({ put_back: [diner] });
      expect(yield* find("I")).toMatchObject({ results: [{ id }] });
      yield* householdCommand("load");
      expect(
        yield* call("search", {
          words: "Regular",
          property: "Maple Street house",
          types: ["diner"],
        }),
      ).toEqual({ results: [] });
    }),
  ),
);

// No one tool creates and updates every type. Give undo just enough of each snapshot to
// exercise every check on D1. A Diner in a later group must still block the whole undo.
test(
  "D1 can check every kind of undo conflict and name the Diner who already represents the User",
  asClient((call) =>
    Effect.gen(function* () {
      const holder = made(yield* call("save_diner", { name: "Testplate Holder", is_user: true }));
      const change = "testplate-all-types";
      yield* onDatabase(
        `INSERT INTO changes (id, tool) VALUES ('${change}', 'test')`,
        ...RECORD_TYPES.map((type) => {
          const label = `Testplate ${type}`;
          const snapshot = JSON.stringify({
            name: label,
            title: label,
            body: label,
            is_user: type === "diner" ? 1 : undefined,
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
