import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { isObject, type JsonObject } from "./output.ts";
import { SHAPES, snapshot } from "./records.ts";
import { compact } from "./sql.ts";
import { sameJson } from "./vehicle.ts";

// Check the sources that would survive the undo. A source the Change touched comes
// from its before snapshot alone. A source outside it can still be affected from
// either end: the Change might restore its Item, or a correction to its Work.
// Read each Item and Work once even when one installation supplied several Parts.
const AFFECTED = compact(`
  WITH touched AS (
    SELECT entity_type AS type, entity_id AS id, before
      FROM change_records WHERE change_id = ?1
  ), sources (id, item_id, work_id) AS (
    SELECT id, json_extract(before, '$.item_id'), json_extract(before, '$.work_id')
      FROM touched WHERE type = 'vehicle_fact_source' AND before IS NOT NULL
    UNION ALL
    SELECT id, item_id, work_id FROM vehicle_fact_sources
     WHERE (item_id IN (SELECT id FROM touched WHERE type = 'item')
         OR work_id IN (SELECT id FROM touched WHERE type = 'work'))
       AND id NOT IN (SELECT id FROM touched WHERE type = 'vehicle_fact_source')
  ), needed (type, id) AS (
    SELECT 'vehicle_fact_source', id FROM sources
    UNION SELECT 'item', item_id FROM sources
    UNION SELECT 'work', work_id FROM sources
  )
  SELECT needed.type, needed.id,
         CASE WHEN touched.id IS NOT NULL THEN touched.before
              WHEN needed.type = 'item' THEN
                (SELECT ${snapshot(SHAPES.item)} FROM items AS record WHERE record.id = needed.id)
              WHEN needed.type = 'work' THEN
                (SELECT ${snapshot(SHAPES.work)} FROM work AS record WHERE record.id = needed.id)
              ELSE (SELECT ${snapshot(SHAPES.vehicle_fact_source)} FROM vehicle_fact_sources AS record WHERE record.id = needed.id)
          END AS state
    FROM needed LEFT JOIN touched USING (type, id)`);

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
           CASE WHEN value ->> 'fact' = 'registration_expires' THEN '$.data.registration_expires'
                ELSE '$.data.parts.' || substr(value ->> 'fact', 6) END AS path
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
              OR other.before -> path IS NOT other.after -> path))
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

// A missing fact on both sides is not a match. A service's own slug says what
// was done, not which Part was installed.
const agrees = (fact: string, item: JsonObject, work: JsonObject) => {
  const service = work.vehicle_service;
  if (!isObject(service)) return false;
  if (fact === "registration_expires") {
    return typeof item[fact] === "string" && item[fact] === service[fact];
  }
  if (!isObject(item.parts) || !Array.isArray(service.services)) return false;
  const slug = fact.slice("part:".length);
  let found = false;
  for (const entry of service.services) {
    if (!isObject(entry) || !isObject(entry.installed_part)) continue;
    if (entry.installed_part.slug !== slug) continue;
    const { slug: _, ...part } = entry.installed_part;
    if (found || !sameJson(item.parts[slug], part)) return false;
    found = true;
  }
  return found;
};

/** What would no longer agree with the Work that supplied a current vehicle fact. */
export const vehicleConflicts = Effect.fnUntraced(function* (change: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{
    type: "vehicle_fact_source" | "item" | "work";
    id: string;
    state: string | null;
  }>(AFFECTED, [change]);
  const items = new Map<string, { name: string; scope: string; data: JsonObject }>();
  const work = new Map<string, { title: string; items: string[]; data: JsonObject }>();
  const sources: Source[] = [];
  for (const { type, id, state } of rows) {
    if (state === null) continue;
    if (type === "item") items.set(id, JSON.parse(state));
    else if (type === "work") work.set(id, JSON.parse(state));
    else sources.push(JSON.parse(state));
  }
  const conflicts = sources.flatMap((row) => {
    const { item_id, work_id, fact } = row;
    const item = items.get(item_id);
    const source = work.get(work_id);
    let problem: string;
    if (!item || !source) problem = "the Item or Work would be missing";
    else if (item.scope !== "belonging") problem = "the Item must stay a Belonging";
    else if (source.items?.length !== 1 || source.items[0] !== item_id) {
      problem = "the Work must be linked to this Item alone";
    } else if (!agrees(fact, item.data, source.data)) {
      problem = "the value would not match the Work";
    } else return [];

    const message = `${fact} on Item "${item?.name ?? item_id}" (${item_id}), from Work "${source?.title ?? work_id}" (${work_id}): ${problem}.`;
    return [{ row, message }];
  });
  if (conflicts.length === 0) return [];
  const corrections = yield* sql.unsafe<{ source_id: string; changed_by: string | null }>(
    CORRECTIONS,
    [change, JSON.stringify(conflicts.map(({ row }) => row))],
  );
  const later = new Map(corrections.map(({ source_id, changed_by }) => [source_id, changed_by]));
  return conflicts.map(({ row, message }) => {
    const correction = later.get(row.id);
    return correction ? `${message} Check the later Change "${correction}".` : message;
  });
});
