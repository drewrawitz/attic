import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { onTheCalendar, today } from "../dates.ts";
import { notGone } from "../item.ts";
import { compact, rowsIn } from "../sql.ts";
import { defineTool, optional } from "../tool.ts";

// A Schedule has one target. Work can name several Items, directly or through a Schedule.
// Use its Property only when it names no Items: a move doesn't lose an Item's history,
// and the old address of a Gone Item doesn't keep its maintenance on the list.
const TARGET = `json_object('type', target.type, 'id', target.id, 'name', target.name)`;
const DUE = compact(`
  WITH places AS (
    SELECT id, name, data FROM properties
     WHERE end_on IS NULL OR end_on >= substr(?1, 1, length(end_on))
  ),
  eligible(type, id, name, data) AS (
    SELECT 'property', id, name, data FROM places
    UNION ALL
    SELECT 'item', item.id, item.name, item.data FROM items AS item
     WHERE ${notGone("item.status")}
       AND (item.scope = 'belonging' OR item.property_id IN (SELECT id FROM places))
  ),
  linked(work_id, item_id) AS (
    SELECT work_id, item_id FROM work_items
    UNION
    SELECT work.id, schedule.item_id FROM work
      JOIN maintenance_schedules AS schedule ON schedule.id = work.schedule_id
     WHERE schedule.item_id IS NOT NULL
  ),
  entries(section, type, id, name, reason, date, part_slug, targets) AS (
    SELECT 'schedules', 'schedule', schedule.id, schedule.title, 'next_due_on',
           schedule.next_due_on, NULL, json_array(${TARGET})
      FROM maintenance_schedules AS schedule
      JOIN eligible AS target ON target.type = iif(schedule.item_id IS NULL, 'property', 'item')
       AND target.id = coalesce(schedule.item_id, schedule.property_id)
     WHERE schedule.active = 1
    UNION ALL
    SELECT 'deadlines', source.type, source.id, source.name, fact.key, fact.value, NULL, NULL
      FROM eligible AS source, json_each(source.data) AS fact
     WHERE fact.type = 'text' AND fact.value >= substr(?1, 1, length(fact.value))
       AND ((source.type = 'property' AND fact.key = 'lease_until')
         OR (source.type = 'item' AND fact.key IN
             ('warranty_until', 'return_until', 'applecare_add_until', 'registration_expires')))
    UNION ALL
    SELECT 'hints', 'item', item.id, item.name, 'next_due',
           CASE WHEN part.type = 'object' THEN part.value ->> 'next_due' END, part.key, NULL
      FROM eligible AS item, json_each(item.data, '$.parts') AS part
     WHERE item.type = 'item' AND json_type(item.data, '$.parts') = 'object'
    UNION ALL
    SELECT 'hints', 'work', work.id, work.title, 'next_due', work.data ->> 'next_due', NULL,
           json_group_array(${TARGET} ORDER BY target.name, target.id)
      FROM work LEFT JOIN linked ON linked.work_id = work.id
      JOIN eligible AS target ON target.type = iif(linked.item_id IS NULL, 'property', 'item')
       AND target.id = coalesce(linked.item_id, work.property_id)
     WHERE json_type(work.data, '$.next_due') = 'text'
     GROUP BY work.id
  )
  SELECT * FROM entries WHERE date <= ?2
   ORDER BY date, name COLLATE NOCASE, type, id, reason, part_slug`);

interface Entry {
  readonly section: "schedules" | "deadlines" | "hints";
  readonly type: string;
  readonly id: string;
  readonly name: string;
  readonly reason: string;
  readonly date: string;
  readonly part_slug: string | null;
  readonly targets: string | null;
}

export const due = defineTool({
  name: "due",
  description: `Lists maintenance and recorded deadlines across all Current properties and Items the User still has, including Belongings at no Property. Only active Schedules can be overdue. Deadlines cover warranties, leases, returns, AppleCare enrollment and registration from today through the last day inclusive.

Hints are explicit next_due dates on Work and Parts through that same day, including past reports. Keep conflicting sources visible. A hint does not confirm another task. An approximate date is known only to the month or year. Use get_record with the source type and id for details.`,
  input: Schema.Struct({
    days: optional(
      Schema.Finite.annotate({
        description: "Calendar days ahead, inclusive. Defaults to 30. Use 0 to stop at today.",
      }).check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    ),
  }),
  annotations: { readOnlyHint: true },
  run: ({ days = 30 }) =>
    Effect.gen(function* () {
      const day = yield* today;
      // Count calendar days from the local date, independent of daylight saving time.
      // No stored date can fall beyond the last four-digit year.
      const end = Math.min(Date.parse(day) + days * 86_400_000, Date.parse("9999-12-31"));
      const through = new Date(end).toISOString().slice(0, 10);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql.unsafe<Entry>(DUE, [day, through]);
      const lists: Record<Entry["section"], object[]> = { schedules: [], deadlines: [], hints: [] };
      for (const { section, part_slug, targets, ...source } of rows) {
        // Unlike a date field, data accepts arbitrary JSON, including prose and impossible dates.
        if (typeof source.date !== "string" || !onTheCalendar(source.date)) continue;
        lists[section].push({
          ...source,
          ...(targets !== null ? { targets: rowsIn(targets) } : {}),
          ...(part_slug !== null ? { part_slug } : {}),
          ...(source.date.length < 10 ? { approximate: true } : {}),
          ...(section === "schedules" ? { overdue: source.date < day } : {}),
        });
      }
      return { today: day, through, ...lists };
    }),
});
