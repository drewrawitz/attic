import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { onTheCalendar, today } from "../dates.ts";
import { notGone } from "../item.ts";
import type { JsonObject } from "../output.ts";
import { compact, rowsIn } from "../sql.ts";
import { defineTool, optional } from "../tool.ts";
import { expiryIn } from "../vehicle.ts";
import { ADVICE_EVENTS, assessedRecommendation, MATCHES } from "../vehicle-advice.ts";
import { MOST_ENTRIES } from "./get-record.ts";

// A Schedule has one target. Work can name several Items, directly or through a Schedule.
// Use its Property only when it names no Items: a move doesn't lose an Item's history,
// and the old address of a Gone Item doesn't keep its maintenance on the list.
const TARGET = `json_object('type', target.type, 'id', target.id, 'name', target.name)`;
const DUE = compact(`
  WITH places AS (
    SELECT id, name, data FROM properties
     WHERE end_on IS NULL OR end_on >= substr(?1, 1, length(end_on))
  ),
  eligible(type, id, name, data, scope) AS (
    SELECT 'property', id, name, data, NULL FROM places
    UNION ALL
    SELECT 'item', item.id, item.name, item.data, item.scope FROM items AS item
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
  visits AS (
    SELECT work_id AS id, item_id, count(*) OVER (PARTITION BY work_id) > 1 AS shared FROM linked
  ), ${ADVICE_EVENTS},
  dated AS MATERIALIZED (
    SELECT r.*, 'recommendation' AS kind, entry ->> 'next_due' AS next_due, target.name, ${TARGET} AS target
      FROM recommendations r JOIN eligible target ON target.id = r.item_id AND target.scope = 'belonging'
     WHERE json_type(entry, '$.next_due') = 'text' AND entry ->> 'next_due' <= ?2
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
     WHERE fact.type = 'text'
       AND ((source.type = 'property' AND fact.key = 'lease_until')
         OR (source.type = 'item' AND fact.key IN
             ('warranty_until', 'return_until', 'applecare_add_until')))
    UNION ALL
    SELECT 'deadlines', 'item', id, name, 'registration_expires', ${expiryIn("data")}, NULL, NULL
      FROM eligible WHERE type = 'item'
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
       AND NOT EXISTS (SELECT 1 FROM dated WHERE work_id = work.id AND next_due = work.data ->> 'next_due')
     GROUP BY work.id
  )
  SELECT *, NULL AS position, NULL AS entry, NULL AS work_date, NULL AS shared, NULL AS matches
    FROM entries WHERE date <= ?2 AND (section <> 'deadlines' OR date >= substr(?1, 1, length(date)))
  UNION ALL
  SELECT 'hints', 'work', work.id, work.title, 'next_due', page.next_due, NULL,
         json_group_array(json(page.target) ORDER BY page.name, page.item_id),
         page.position, page.entry, page.date, page.shared, CASE WHEN page.shared THEN '[]' ELSE ${MATCHES} END
    FROM dated page JOIN work ON work.id = page.work_id
   GROUP BY page.work_id, page.position
   ORDER BY date, name COLLATE NOCASE, type, id, reason, part_slug, position`);

type Entry = {
  readonly section: "schedules" | "deadlines" | "hints";
  readonly type: string;
  readonly id: string;
  readonly name: string;
  readonly reason: string;
  readonly date: string;
  readonly part_slug: string | null;
  readonly targets: string | null;
} & (
  | { entry: null }
  | { entry: string; position: number; work_date: string | null; shared: number; matches: string }
);

export const due = defineTool({
  name: "due",
  description: `Lists maintenance and recorded deadlines across all Current properties and Items the User still has, including Belongings at no Property. Only active Schedules can be overdue. Deadlines cover warranties, leases, returns, AppleCare enrollment and registration from today through the last day inclusive.

Hints are explicit next_due dates on Work, Parts and up to ${MOST_ENTRIES} open or uncertain vehicle recommendations through that same day, including past reports. Keep conflicting sources, uncertainty and declined advice visible. A hint does not confirm another task. Never turn mileage into a date. An approximate date is known only to the month or year. Use get_record for the source or get_vehicle section advice for all recommendations.`,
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
      const seen = new Set<string>();
      for (const row of rows) {
        const { section, type, id, name, reason, date, part_slug, targets } = row;
        // Unlike a date field, data accepts arbitrary JSON, including prose and impossible dates.
        if (typeof date !== "string" || !onTheCalendar(date)) continue;
        const report = {
          type,
          id,
          name,
          reason,
          date,
          ...(targets !== null ? { targets: rowsIn(targets) } : {}),
          ...(part_slug !== null ? { part_slug } : {}),
          ...(date.length < 10 ? { approximate: true } : {}),
          ...(section === "schedules" ? { overdue: date < day } : {}),
        };
        if (row.entry === null) {
          lists[section].push(report);
          continue;
        }
        const { next_due, ...tip } = assessedRecommendation(JSON.parse(row.entry) as JsonObject, {
          date: row.work_date,
          shared: row.shared,
          matches: row.matches,
        });
        if (tip.status === "satisfied" || tip.status === "superseded") continue;
        // Compare the reported conditions, not their position or JSON key order.
        const key = JSON.stringify([id, next_due, tip]);
        if (seen.has(key)) continue;
        seen.add(key);
        if (seen.size <= MOST_ENTRIES)
          lists.hints.push({
            ...report,
            work_date: row.work_date,
            recommendation_index: row.position,
            ...tip,
          });
      }
      return {
        today: day,
        through,
        ...lists,
        ...(seen.size > MOST_ENTRIES && {
          note: `Only the first ${MOST_ENTRIES} of ${seen.size} vehicle recommendations are shown. Use get_vehicle section advice for each vehicle.`,
        }),
      };
    }),
});
