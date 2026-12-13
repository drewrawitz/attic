import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { onDatabase } from "./support/database.ts";
import { test } from "./support/harness.ts";
import { asClientWith, type Fields, type Listed } from "./support/household.ts";

const OURS = "LIKE 'Testloft %'";
const asClient = asClientWith(
  onDatabase(
    `DELETE FROM changes WHERE id IN (
     SELECT change_id FROM change_records
      WHERE json_extract(coalesce(after, before), '$.name') ${OURS})`,
    `DELETE FROM items WHERE name ${OURS}`,
    `DELETE FROM spaces WHERE name ${OURS}`,
    `DELETE FROM family_members WHERE name ${OURS}`,
  ),
);

const made = (reply: Fields) => {
  expect(reply.created).toHaveLength(1);
  return (reply.created as [Listed])[0].id;
};

test(
  "the Worker keeps Space use and ownership separate across Properties and counts shared Items once",
  asClient((call) =>
    Effect.gen(function* () {
      const first = yield* call("save_family_member", {
        name: "Testloft Ash",
        aliases: ["Testloft Ace"],
        is_user: true,
        data: { dining: { likes: { plum: true } } },
      });
      const id = made(first);
      const other = made(yield* call("save_family_member", { name: "Testloft Kit" }));
      const both = [id, other];
      const room = "Testloft Studio";
      const there = "Elm Court apartment";
      const studio = made(
        yield* call("save_space", { name: room, data: { paint: { walls: { color: "Moss" } } } }),
      );
      const bike = { name: "Testloft Bike", space: room, price: 312.07, owners: [...both, id] };
      const lamp = { name: "Testloft Lamp", space: room };
      const bad = yield* call("save_item", { items: [bike, { ...lamp, owners: ["unknown"] }] });
      expect(bad.refused).toMatch(/items\.1: .*Family member.*unknown/);
      const saved = yield* call("save_item", { items: [bike, lamp] });
      const [shared, unassigned] = saved.created as [Listed, Listed];
      const linked = yield* call("save_space", { id: studio, family_members: both });
      expect(linked.record).toMatchObject({
        data: { paint: { walls: { color: "Moss" } } },
        from_property: { paint: { trim: { color: "Pure White" } } },
        family_members: [{ id }, { id: other }],
        items: [{ id: shared.id }, { id: unassigned.id }],
      });
      expect((yield* call("get_record", { type: "item", id: unassigned.id })).owners).toEqual([]);
      expect(yield* call("get_record", { type: "family_member", id })).toEqual(first.record);
      expect(
        yield* call("query", {
          sql: `SELECT count(*) AS n, sum(price_cents) AS paid FROM inventory
             WHERE id IN (SELECT item_id FROM item_owners WHERE family_member_id IN ('${id}', '${other}'))`,
        }),
      ).toEqual({ rows: [{ n: 1, paid: 31207 }] });
      const second = made(
        yield* call("save_space", { name: room, property: there, family_members: [id] }),
      );
      const moved = yield* call("save_item", { id: shared.id, property: there });
      expect(moved.record).toMatchObject({ space: null, owners: [{ id }, { id: other }] });
      expect((yield* call("search", { family_member: id, property: there })).results).toMatchObject(
        [
          { id: shared.id, property: there },
          { id: second, property: there },
        ],
      );
      expect(
        (yield* call("search", {
          family_member: other,
          words: "Testloft",
          property: "Maple Street house",
        })).results,
      ).toMatchObject([{ id: studio }]);
      expect((yield* call("get_schema", {})).family_links).toMatch(
        /item_owners.*space_family_members/,
      );
    }),
  ),
);

test(
  "D1 refuses to remove a referenced Family member and restores both link sets on undo",
  asClient((call) =>
    Effect.gen(function* () {
      const first = yield* call("save_family_member", { name: "Testloft Robin" });
      const id = made(first);
      const member = { type: "family_member", id };
      const item = {
        type: "item",
        id: made(yield* call("save_item", { name: "Testloft Desk", owners: [id] })),
      };
      const space = {
        type: "space",
        id: made(yield* call("save_space", { name: "Testloft Office", family_members: [id] })),
      };
      for (const blocked of [
        yield* call("delete_record", member),
        yield* call("undo", { change_id: first.change_id }),
      ]) {
        expect(blocked.refused).toContain("Testloft Office");
        expect(blocked.refused).toContain("Testloft Desk");
      }
      const gone = yield* call("delete_record", item);
      const removed = yield* call("delete_record", space);
      expect(yield* call("search", { family_member: id })).toEqual({ results: [] });
      const renamed = { id, name: "Testloft Ren" };
      yield* call("save_family_member", renamed);
      yield* call("undo", { change_id: gone.change_id });
      yield* call("undo", { change_id: removed.change_id });
      expect((yield* call("get_record", item)).owners).toEqual([renamed]);
      expect((yield* call("get_record", space)).family_members).toEqual([renamed]);
      expect((yield* call("search", { family_member: id })).results).toMatchObject([item, space]);
    }),
  ),
);
