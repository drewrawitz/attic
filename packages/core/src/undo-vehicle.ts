import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { JsonObject } from "./output.ts";
import { SHAPES, snapshot } from "./records.ts";
import { compact } from "./sql.ts";
import { expiryIn, factsIn, later, sourceAgrees, VEHICLE_EVENTS } from "./vehicle.ts";

// Check the sources that would survive the undo. A source the Change touched comes
// from its before snapshot alone. A source outside it can still be affected from
// either end: the Change might restore its Item, or a correction to its Work.
// Read each Item and Work once even when one installation supplied several Parts.
const AFFECTED = compact(`
  WITH touched AS (
    SELECT entity_type AS type, entity_id AS id, before
      FROM change_records WHERE change_id = ?1
  ), restored AS (
    SELECT item.value AS item_id, touched.id AS work_id, before ->> 'date' AS date,
           before -> 'data' AS data
      FROM touched, json_each(before, '$.items') AS item
     WHERE touched.type = 'work' AND before -> '$.data.vehicle_service' IS NOT NULL
  ), sources (id, item_id, work_id, fact) AS (
    SELECT id, before ->> 'item_id', before ->> 'work_id', before ->> 'fact'
      FROM touched WHERE type = 'vehicle_fact_source' AND before IS NOT NULL
    UNION ALL
    SELECT id, item_id, work_id, fact FROM vehicle_fact_sources
     WHERE (item_id IN (SELECT id FROM touched WHERE type = 'item')
         OR item_id IN (SELECT item_id FROM restored)
         OR work_id IN (SELECT id FROM touched WHERE type = 'work'))
       AND id NOT IN (SELECT id FROM touched WHERE type = 'vehicle_fact_source')
  ), visits AS (
    SELECT * FROM restored WHERE date IS NOT NULL
    UNION ALL
    SELECT item_id, work_id, date, data FROM work JOIN work_items ON work.id = work_id
     WHERE item_id IN (SELECT item_id FROM sources) AND date IS NOT NULL
       AND work_id NOT IN (SELECT id FROM touched WHERE type = 'work')
  ), events AS (${VEHICLE_EVENTS}), latest AS (
    SELECT item_id, fact, work_id, max(date) AS date FROM events GROUP BY item_id, fact
  ), needed (type, id) AS (
    SELECT 'vehicle_fact_source', id FROM sources
    UNION SELECT 'item', item_id FROM sources
    UNION SELECT 'work', work_id FROM sources
  )
  SELECT needed.type, needed.id, latest.date, latest.work_id,
         CASE WHEN touched.id IS NOT NULL THEN touched.before
              WHEN needed.type = 'item' THEN
                (SELECT ${snapshot(SHAPES.item)} FROM items AS record WHERE record.id = needed.id)
              WHEN needed.type = 'work' THEN
                (SELECT ${snapshot(SHAPES.work)} FROM work AS record WHERE record.id = needed.id)
              ELSE (SELECT ${snapshot(SHAPES.vehicle_fact_source)} FROM vehicle_fact_sources AS record WHERE record.id = needed.id)
          END AS state
    FROM needed LEFT JOIN touched USING (type, id)
    LEFT JOIN sources ON needed.type = 'vehicle_fact_source' AND sources.id = needed.id
    LEFT JOIN latest ON latest.item_id = sources.item_id AND latest.fact = sources.fact`);

// Only look through history on refusal. A later edit to another service on the
// same Work must not hide the correction to this particular Part.
const installed = (side: "before" | "after") => `
  (SELECT json_group_array(entry.value -> '$.installed_part')
     FROM json_each(other.${side}, '$.data.vehicle_service.services') AS entry
    WHERE entry.type = 'object' AND entry.value ->> '$.installed_part.slug' = substr(fact, 6))`;

const CORRECTIONS = compact(`
  WITH conflicts AS (
    SELECT value ->> 'id' AS source_id, value ->> 'item_id' AS item_id,
           value ->> 'work_id' AS work_id, value ->> 'fact' AS fact,
           '$.data.parts.' || substr(value ->> 'fact', 6) AS path
      FROM json_each(?2)
  )
  SELECT source_id, (SELECT later.id FROM change_records AS other
    JOIN changes AS later ON later.id = other.change_id
    WHERE later.rowid > (SELECT rowid FROM changes WHERE id = ?1)
      AND NOT EXISTS (SELECT 1 FROM change_records AS touched WHERE touched.change_id = ?1
                       AND touched.entity_type = other.entity_type AND touched.entity_id = other.entity_id)
      AND ((other.entity_type = 'vehicle_fact_source' AND other.entity_id = source_id)
        OR (other.entity_type = 'item' AND other.entity_id = item_id AND (
              other.before -> '$.scope' IS NOT other.after -> '$.scope'
              OR CASE WHEN fact = 'registration_expires' THEN
                   ${expiryIn("(other.before -> 'data')")} IS NOT ${expiryIn("(other.after -> 'data')")}
                 ELSE other.before -> path IS NOT other.after -> path END))
        OR (other.entity_type = 'work' AND other.entity_id = work_id AND (
              other.before -> '$.items' IS NOT other.after -> '$.items'
              OR CASE WHEN fact = 'registration_expires' THEN
                   other.before -> '$.data.vehicle_service.registration_expires' IS NOT
                   other.after -> '$.data.vehicle_service.registration_expires'
                 ELSE ${installed("before")} IS NOT ${installed("after")} END)))
    ORDER BY later.rowid DESC LIMIT 1) AS changed_by
  FROM conflicts`);

interface Source {
  readonly id: string;
  readonly item_id: string;
  readonly work_id: string;
  readonly fact: string;
}

/** What would no longer agree with the Work that supplied a current vehicle fact. */
export const vehicleConflicts = Effect.fnUntraced(function* (change: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{
    type: "vehicle_fact_source" | "item" | "work";
    id: string;
    state: string | null;
    date: string | null;
    work_id: string | null;
  }>(AFFECTED, [change]);
  const items = new Map<string, { name: string; scope: string; data: JsonObject }>();
  const work = new Map<
    string,
    { title: string; items: string[]; date: string | null; facts: ReturnType<typeof factsIn> }
  >();
  const sources: { row: Source; latest: string | null; date: string | null }[] = [];
  for (const { type, id, state, date, work_id } of rows) {
    if (state === null) continue;
    if (type === "item") items.set(id, JSON.parse(state));
    else if (type === "work") {
      const { title, items, data, date } = JSON.parse(state);
      work.set(id, { title, items, date, facts: factsIn(data.vehicle_service) });
    } else sources.push({ row: JSON.parse(state), latest: work_id, date });
  }
  const conflicts = sources.flatMap(({ row, latest, date }) => {
    const { item_id, work_id, fact } = row;
    const item = items.get(item_id);
    const source = work.get(work_id);
    let problem: string;
    if (!item || !source) problem = "the Item or Work would be missing";
    else if (item.scope !== "belonging") problem = "the Item must stay a Belonging";
    else if (source.items?.length !== 1 || source.items[0] !== item_id) {
      problem = "the Work must be linked to this Item alone";
    } else if (!sourceAgrees(fact, item.data, source.facts)) {
      problem = "the value would not match the Work";
    } else if (later(date, source.date)) {
      problem = `the source would predate Work ${latest} (${date})`;
    } else return [];

    const message = `${fact} on Item "${item?.name ?? item_id}" (${item_id}), from Work "${source?.title ?? work_id}" (${work_id}): ${problem}.`;
    return [{ row, message }];
  });
  if (conflicts.length === 0) return [];
  const corrections = yield* sql.unsafe<{ source_id: string; changed_by: string | null }>(
    CORRECTIONS,
    [change, JSON.stringify(conflicts.map(({ row }) => row))],
  );
  const changes = new Map(corrections.map(({ source_id, changed_by }) => [source_id, changed_by]));
  return conflicts.map(({ row, message }) => {
    const correction = changes.get(row.id);
    return correction ? `${message} Check the later Change "${correction}".` : message;
  });
});
