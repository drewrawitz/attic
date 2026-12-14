import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { isObject, type JsonObject } from "./output.ts";
import { SHAPES } from "./records.ts";
import { insertRow, updatedNow, updateRow, type SaveStep } from "./save.ts";
import { ToolError } from "./tool.ts";
import { factsIn, sameJson, sourceAgrees, type vehicleWith } from "./vehicle.ts";
import { Ids } from "./write.ts";

type Vehicle = Effect.Success<ReturnType<typeof vehicleWith>>;

// Read each source Work once. Its date can settle a replacement only if the
// original snapshot and links still agree with the Item, just as for undo.
const sourcesFor = Effect.fnUntraced(function* (item: Vehicle, work: string, keys: string[]) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    work_id: string;
    date: string | null;
    recap: string | null;
    ids: string;
  }>`
    SELECT s.work_id, w.date, w.data -> '$.vehicle_service' AS recap, json_group_object(s.fact, s.id) AS ids
      FROM vehicle_fact_sources s LEFT JOIN work w ON w.id = s.work_id
       AND EXISTS (SELECT 1 FROM work_items WHERE work_id = w.id AND item_id = s.item_id)
       AND NOT EXISTS (SELECT 1 FROM work_items WHERE work_id = w.id AND item_id <> s.item_id)
     WHERE s.item_id = ${item.id}
       AND (s.work_id = ${work} OR s.fact IN (SELECT value FROM json_each(${JSON.stringify(keys)})))
     GROUP BY s.work_id`;
  const sources = new Map<string, { id: string; work_id: string; date: string | null }>();
  const supplied: string[] = [];
  for (const { work_id, date, recap, ids } of rows) {
    const facts = factsIn(recap && JSON.parse(recap));
    for (const [fact, id] of Object.entries(JSON.parse(ids) as Record<string, string>)) {
      const reliable = sourceAgrees(fact, item.data, facts);
      if (work_id === work) {
        if (!reliable) return yield* conflict(work, fact, "the source disagrees with the Item");
        supplied.push(fact);
      }
      sources.set(fact, { id, work_id, date: reliable ? date : null });
    }
  }
  return { sources, supplied };
});

// ISO periods overlap exactly when one date is a prefix of the other.
const later = (a: string | null, b: string | null) =>
  a !== null && b !== null && a > b && !a.startsWith(b);

const conflict = (work: string, fact: string, why: string) =>
  new ToolError({
    message: `Work ${work}: ${why} for ${fact}. Correct the original Work without changing which visit is current, or undo its Change first.`,
  });

// Moving the source itself back in time must not put it before another installation.
// Only a date correction needs this look through history. Return one row per affected fact.
const latestOthers = Effect.fnUntraced(function* (vehicle: string, work: string, facts: string[]) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ fact: string; date: string }>`
    WITH others AS (
      SELECT date, data FROM work WHERE id <> ${work} AND date IS NOT NULL
        AND id IN (SELECT work_id FROM work_items WHERE item_id = ${vehicle})
    ), events AS (
      SELECT date, 'registration_expires' AS fact FROM others
       WHERE data ->> '$.vehicle_service.registration_expires' IS NOT NULL
      UNION ALL
      SELECT date, 'part:' || (entry.value ->> '$.installed_part.slug')
        FROM others, json_each(data, '$.vehicle_service.services') AS entry
       WHERE entry.type = 'object'
    )
    SELECT fact, max(date) AS date FROM events
     WHERE fact IN (SELECT value FROM json_each(${JSON.stringify(facts)})) GROUP BY fact`;
  return new Map(rows.map(({ fact, date }) => [fact, date]));
});

export const planVehicleFacts = Effect.fnUntraced(function* (
  item: Vehicle,
  work: string,
  before: { date: string | null; data: JsonObject } | undefined,
  { date, recap }: { date: string | null; recap: JsonObject },
  resolutions: readonly { fact: string; use_new: boolean }[] = [],
) {
  const prior = new Map(factsIn(before?.data.vehicle_service));
  const next = new Map(factsIn(recap));
  if (!before && !next.size && !resolutions.length) return { steps: [] };

  const { sources, supplied } = yield* sourcesFor(item, work, [...next.keys()]);
  for (const fact of supplied) {
    if (!next.has(fact)) return yield* conflict(work, fact, "cannot remove the current value");
  }
  const redated = before && before.date !== date;
  if (redated && supplied.length && date) {
    const others = yield* latestOthers(item.id, work, supplied);
    for (const [fact, other] of others) {
      if (later(other, date)) return yield* conflict(work, fact, `date would precede ${other}`);
    }
  }

  const parts = isObject(item.data.parts) ? item.data.parts : {};
  const decisions = new Map<string, boolean | undefined>();
  for (const fact of next.keys()) {
    const source = sources.get(fact);
    if (source?.work_id === work) {
      decisions.set(fact, true);
    } else if (prior.has(fact)) {
      // A correction preserves a previous choice, even for two same-day visits.
      if (redated && source && later(date, source.date)) {
        return yield* conflict(work, fact, `date would follow current Work ${source.work_id}`);
      }
      decisions.set(fact, false);
    } else if (source) {
      if (later(date, source.date)) decisions.set(fact, true);
      else if (later(source.date, date)) decisions.set(fact, false);
      else decisions.set(fact, undefined);
    } else {
      const present =
        fact === "registration_expires"
          ? item.data.registration_expires != null
          : Object.hasOwn(parts, fact.slice("part:".length));
      decisions.set(fact, date && !present ? true : undefined);
    }
  }
  const invalid = resolutions.flatMap(({ fact, use_new }, at) => {
    if (!decisions.has(fact) || decisions.get(fact) !== undefined) {
      return [`resolve_current.${at}.fact: ${fact}`];
    }
    decisions.set(fact, use_new);
    return [];
  });
  if (invalid.length) {
    return yield* new ToolError({
      message: `Give only ambiguous facts once in resolve_current. Remove ${invalid.join(", ")}.`,
    });
  }
  const undecided = [...decisions].filter(([, use]) => use === undefined).map(([fact]) => fact);
  if (undecided.length) {
    return yield* new ToolError({
      message: `Nothing saved. Ask which is current for ${undecided.join(", ")}. Retry with resolve_current for each fact, with use_new true for this Work or false to keep it historical.`,
    });
  }

  const facts = { current: [] as string[], historical: [] as string[] };
  const changed: Record<string, unknown> = {};
  const replacements: Record<string, JsonObject> = {};
  const steps: SaveStep[] = [];
  const sql = yield* SqlClient.SqlClient;
  const ids = yield* Ids;
  for (const [fact, value] of next) {
    if (!decisions.get(fact)) {
      facts.historical.push(fact);
      continue;
    }
    facts.current.push(fact);
    const source = sources.get(fact);
    if (source?.work_id !== work) {
      const row = {
        type: "vehicle_fact_source",
        id: source?.id ?? (yield* ids.next),
        name: fact,
      } as const;
      steps.push(
        source
          ? updateRow(sql, row, { work_id: work })
          : insertRow(sql, row, { item_id: item.id, work_id: work, fact }),
      );
    }
    if (typeof value === "string") {
      if (item.data.registration_expires !== value) changed.registration_expires = value;
    } else {
      const slug = fact.slice("part:".length);
      if (!sameJson(parts[slug], value)) replacements[slug] = value;
    }
  }
  if (Object.keys(replacements).length) {
    if (item.data.parts != null && !isObject(item.data.parts)) {
      return yield* new ToolError({
        message:
          "Use save_item to organize the existing data.parts by slug before replacing a Part.",
      });
    }
    changed.parts = { ...parts, ...replacements };
  }
  // Replace whole Part values. A merge patch would inherit an old part number or benefit.
  const fields = Object.keys(changed);
  if (fields.length) {
    const sets = [
      `data = json_set(data, ${fields.map(() => "?, json(?)").join(", ")})`,
      ...updatedNow(SHAPES.item),
    ];
    steps.unshift({
      type: "item",
      id: item.id,
      name: item.name,
      created: false,
      statement: sql.unsafe(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`, [
        ...fields.flatMap((key) => [`$.${key}`, JSON.stringify(changed[key])]),
        item.id,
      ]),
    });
  }
  return { steps, facts };
});
