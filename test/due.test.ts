import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { onDatabase } from "./support/database.ts";
import { test } from "./support/harness.ts";
import { asClientWith, householdClient, type Listed } from "./support/household.ts";
import { mcp } from "./support/mcp-client.ts";
import { dateIn } from "./support/timezones.ts";

test(
  "the Worker offers due as a read with one optional days field",
  Effect.gen(function* () {
    const { url, token } = yield* householdClient;
    const { message } = yield* Effect.promise(() => mcp(url, { method: "tools/list" }, token));
    const { result } = message as { result: { tools: { name: string }[] } };
    expect(result.tools.find(({ name }) => name === "due")).toMatchObject({
      annotations: { readOnlyHint: true },
      inputSchema: {
        additionalProperties: false,
        properties: { days: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] } },
      },
    });
  }),
);

const asClient = asClientWith(
  onDatabase(
    `DELETE FROM work WHERE id = 'due-service'`,
    `DELETE FROM items WHERE id = 'due-wagon'`,
  ),
);

// The Worker and local D1 both run in UTC. Keep the made-up household intact and
// check just the records dated relative to the Worker's clock.
const ours = (list: unknown) => (list as Listed[]).filter(({ id }) => id.startsWith("due-"));

test(
  "due reads Schedules, deadlines and distinct reports for a Belonging at no Property on D1",
  asClient((call) =>
    Effect.gen(function* () {
      const today = dateIn("UTC");
      const month = today.slice(0, 7);
      yield* onDatabase(
        `INSERT INTO items (id, name, data) VALUES ('due-wagon', 'Wagon', json_object(
          'registration_expires', date('${today}', '+30 days'), 'return_until', '${today}',
          'warranty_until', date('${today}', '-1 day'), 'applecare_add_until', date('${today}', '+31 days'),
          'parts', json_object('cabin', json_object('next_due', '${month}'), 'engine', json_object('next_due', '${month}'))))`,
        `INSERT INTO maintenance_schedules (id, item_id, title, interval_days, next_due_on, active) VALUES
          ('due-early', 'due-wagon', 'Check tires', 90, date('${today}', '-1 day'), 1),
          ('due-paused', 'due-wagon', 'Paused', 90, '${today}', 0),
          ('due-last', 'due-wagon', 'Change oil', 90, date('${today}', '+30 days'), 1)`,
        `INSERT INTO work (id, title, kind, data) VALUES
          ('due-service', 'Inspected', 'inspection', '{"next_due":"${today}"}')`,
        `INSERT INTO work_items (work_id, item_id) VALUES ('due-service', 'due-wagon')`,
      );
      const count = call("query", { sql: "SELECT count(*) AS n FROM changes" });
      const before = yield* count;
      const wagon = { type: "item", id: "due-wagon", name: "Wagon" };
      const now = yield* call("due", { days: 0 });
      expect(now).toMatchObject({ today, through: today });
      expect(ours(now.schedules)).toMatchObject([
        { id: "due-early", overdue: true, targets: [wagon] },
      ]);
      expect(ours(now.deadlines)).toEqual([{ ...wagon, reason: "return_until", date: today }]);
      const part = { ...wagon, date: month, reason: "next_due", approximate: true };
      expect(ours(now.hints)).toEqual([
        { ...part, part_slug: "cabin" },
        { ...part, part_slug: "engine" },
        {
          type: "work",
          id: "due-service",
          name: "Inspected",
          date: today,
          reason: "next_due",
          targets: [wagon],
        },
      ]);
      const next = yield* call("due", {});
      expect(ours(next.schedules)).toMatchObject([
        { id: "due-early", overdue: true },
        { id: "due-last", date: next.through, overdue: false },
      ]);
      expect(ours(next.deadlines)).toEqual([
        { ...wagon, reason: "return_until", date: today },
        { ...wagon, reason: "registration_expires", date: next.through },
      ]);
      expect((yield* call("due", { day: 3 })).refused).toContain("The fields are: days.");
      expect(yield* count).toEqual(before);
    }),
  ),
);
