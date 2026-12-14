import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { deleteRecord } from "../../src/tools/delete-record.ts";
import { getDiningHistory } from "../../src/tools/get-dining-history.ts";
import { logVisit } from "../../src/tools/log-visit.ts";
import { saveFamilyMember } from "../../src/tools/save-family-member.ts";
import { answer, callAsClient } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

const restaurant = { name: "The Kite", address: "West Plaza" };
const history = (input: unknown) => callAsClient(getDiningHistory, input).pipe(Effect.map(answer));
const meal = (date: string, details = {}) =>
  callAsClient(logVisit, { restaurant, date, ...details }).pipe(Effect.map(answer));
const dining = { preparation: { dressing: "on the side" } };
const user = callAsClient(saveFamilyMember, {
  name: "Max",
  is_user: true,
  aliases: ["Captain"],
  data: { dining, birthday: "1999" },
});
const mine = { name: "Soup", ordered_by: ["I"] };

it.effect("no menu entry, Family member or deleted meal implies a Visit", () =>
  Effect.gen(function* () {
    expect(getDiningHistory.annotations).toEqual({ readOnlyHint: true });
    expect((yield* history({ family_member: "I" })).refused).toContain("No Family member");
    expect((yield* history({ restaurant })).refused).toContain("No matching Restaurant");
    expect((yield* history({ dish: "missing" })).refused).toContain("no Dish");
    expect((yield* history({ property: "home" })).refused).toContain("property");
    for (const offset of [-1, 0.5])
      expect((yield* history({ offset })).refused).toContain("offset");

    const { record } = yield* meal("2023", { orders: [{ name: "Pie" }] });
    const { id, orders } = record as { id: string; orders: { dish_id: string }[] };
    expect(yield* history({ dish: orders[0].dish_id })).toMatchObject({
      last_order: null,
      visits: [{ id, date: "2023" }],
    });
    yield* callAsClient(deleteRecord, { type: "visit", id });
    yield* user;
    const before = yield* history({ family_member: "me", restaurant });
    expect(before).toMatchObject({
      visits: [],
      last_visit: { candidates: [] },
      last_order: { candidates: [] },
      note: expect.stringContaining("no recorded Visits"),
    });
    expect(before.family_members).toEqual([
      { name: "Max", id: expect.any(String), is_user: 1, dining },
    ]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "same-day and overlapping Partial dates stay unresolved across pages, separately for Orders",
  () =>
    Effect.gen(function* () {
      yield* user;
      for (const date of ["2025-04-20", "2025-04", "2025-04-20", "2025-04-19", "2025-03", "2025"]) {
        yield* meal(date, { orders: [mine] });
      }
      const personal = {
        ambiguous: true,
        candidates: [
          { date: "2025-04-20" },
          { date: "2025-04-20" },
          { date: "2025-04" },
          { date: "2025" },
        ],
      };
      expect(yield* history({ restaurant })).toMatchObject({
        last_visit: personal,
        last_order: personal,
      });
      const notes = '["I want the special next time"]';
      yield* meal("2026-01", { notes });
      const first = yield* history({ restaurant });
      expect(first).toMatchObject({
        last_visit: { ambiguous: false, candidates: [{ date: "2026-01" }] },
        last_order: personal,
        next_offset: 5,
        note: expect.stringContaining("offset"),
      });
      expect(first.visits).toHaveLength(5);
      expect((first.visits as object[])[0]).toMatchObject({ notes, orders: [], reviews: [] });
      const next = yield* history({ restaurant, offset: first.next_offset });
      expect(next).toMatchObject({
        visits: [{ date: "2025-03" }, { date: "2025" }],
        last_order: personal,
        last_visit: first.last_visit,
      });
      expect(next).not.toHaveProperty("next_offset");

      for (let n = 0; n < 6; n++) yield* meal("2026-02-01");
      expect(yield* history({ restaurant })).toMatchObject({
        last_visit: { ambiguous: true, note: expect.stringContaining("query") },
        last_order: personal,
      });
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("only ordering counts toward last_order, even with a Review or a seat at the table", () =>
  Effect.gen(function* () {
    yield* user;
    const { record } = yield* meal("2024", { orders: [mine] });
    const [{ dish_id: dish }] = (record as { orders: { dish_id: string }[] }).orders;
    yield* meal("2025-01", { orders: [{ dish, tasted_by: ["me"] }] });
    yield* meal("2025-02", { orders: [{ dish, reviews: [{ family_member: "I", repeat: "no" }] }] });
    yield* meal("2025-03", { attendees: ["I"], orders: [{ dish }] });
    yield* meal("2025-04", { reviews: [{ family_member: "I", rating: 5 }] });
    yield* meal("2025-05", { orders: [{ dish }, { name: "Bread", ordered_by: ["I"] }] });
    yield* meal("2025-06", {
      restaurant: { ...restaurant, address: "East Plaza" },
      orders: [mine],
    });

    const sql = yield* SqlClient.SqlClient;
    const count = sql`SELECT count(*) FROM changes`;
    const before = yield* count;
    expect(yield* history({ family_member: "I" })).toMatchObject({
      last_order: { candidates: [{ date: "2025-06", address: "East Plaza" }] },
    });
    expect(yield* history({ restaurant, family_member: "I" })).toMatchObject({
      last_order: { candidates: [{ date: "2025-05" }] },
      visits: ["2025-05", "2025-04", "2025-03", "2025-02", "2025-01"].map((date) => ({ date })),
    });
    expect(yield* history({ restaurant: "the kite", dish, family_member: "I" })).toMatchObject({
      last_visit: { candidates: [{ date: "2025-05", address: restaurant.address }] },
      last_order: { ambiguous: false, candidates: [{ date: "2024" }] },
      visits: [
        {
          date: "2025-02",
          orders: [{ name: null, description: null, reviews: [{ rating: null, repeat: "no" }] }],
        },
        { date: "2025-01", orders: [{ tasted_by: [{ name: "Max" }] }] },
        { date: "2024", orders: [{ name: "Soup" }] },
      ],
    });
    expect(
      (yield* history({ restaurant: { ...restaurant, address: "East Plaza" }, dish })).refused,
    ).toContain("Dish");
    expect(yield* count).toEqual(before);
  }).pipe(Effect.provide(TestDatabase)),
);
