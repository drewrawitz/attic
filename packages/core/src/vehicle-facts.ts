import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { isObject, type JsonObject } from "./output.ts";
import { SHAPES } from "./records.ts";
import { insertRow, updatedNow, updateRow, type SaveStep } from "./save.ts";
import { ToolError } from "./tool.ts";
import {
  EXPIRY_PATH,
  factsIn,
  later,
  registrationExpiry,
  registrationsOf,
  sameJson,
  sourceAgrees,
  VEHICLE_EVENTS,
  type vehicleWith,
} from "./vehicle.ts";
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

const conflict = (work: string, fact: string, why: string) =>
  new ToolError({
    message: `Work ${work}: ${why} for ${fact}. Correct the original Work without changing which visit is current, or undo its Change first.`,
  });

const latestOthers = Effect.fnUntraced(function* (vehicle: string, work: string, facts: string[]) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ fact: string; date: string }>`
    WITH visits AS (
      SELECT item_id, work_id, date, data FROM work JOIN work_items ON work.id = work_id
       WHERE item_id = ${vehicle} AND work_id <> ${work} AND date IS NOT NULL
    ), events AS (${sql.literal(VEHICLE_EVENTS)})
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
  const parts = isObject(item.data.parts) ? item.data.parts : {};
  const decisions = new Map<string, boolean | undefined>();
  for (const fact of next.keys()) {
    const source = sources.get(fact);
    // A backfilled renewal can belong to an older plate even if no other Work
    // has supplied an expiration yet.
    if (fact === "registration_expires") {
      const registrations = registrationsOf(item.data);
      const [plate] = registrations;
      const issued =
        isObject(plate) && typeof plate.issued_on === "string" ? plate.issued_on : null;
      if (later(issued, date)) {
        if (source?.work_id === work)
          return yield* conflict(work, fact, "date would precede the current registration");
        decisions.set(fact, false);
        continue;
      }
      if (!source && !prior.has(fact) && registrations.length > 1 && !later(date, issued)) {
        decisions.set(fact, undefined);
        continue;
      }
    }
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
          ? registrationExpiry(item.data) != null
          : Object.hasOwn(parts, fact.slice("part:".length));
      decisions.set(fact, date && !present ? true : undefined);
    }
  }
  // Even when the chosen source only says 2025, a known December installation
  // rules out a March backfill. Check before offering a choice or moving a source.
  const check = [...next.keys()].filter((fact) =>
    sources.get(fact)?.work_id === work
      ? redated
      : !sources.has(fact) || decisions.get(fact) === undefined,
  );
  if (date && check.length) {
    const others = yield* latestOthers(item.id, work, check);
    for (const [fact, other] of others) {
      if (!later(other, date)) continue;
      if (sources.get(fact)?.work_id === work) {
        return yield* conflict(work, fact, `date would precede ${other}`);
      }
      decisions.set(fact, false);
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
      const { vehicle } = item.data;
      const list = isObject(vehicle) ? vehicle.registrations : undefined;
      if (
        (vehicle !== undefined && !isObject(vehicle)) ||
        (list !== undefined && (!Array.isArray(list) || (list.length && !isObject(list[0]))))
      ) {
        return yield* new ToolError({
          message:
            "Use save_item to organize data.vehicle.registrations as a list of objects before renewing.",
        });
      }
      if (registrationExpiry(item.data) !== value || item.data.registration_expires !== undefined) {
        changed[EXPIRY_PATH] = value;
      }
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
    changed["$.parts"] = { ...parts, ...replacements };
  }
  // Replace whole Part values. A merge patch would inherit an old part number or benefit.
  const fields = Object.keys(changed);
  if (fields.length) {
    const data = Object.hasOwn(changed, EXPIRY_PATH)
      ? "json_remove(data, '$.registration_expires')"
      : "data";
    const sets = [
      `data = json_set(${data}, ${fields.map(() => "?, json(?)").join(", ")})`,
      ...updatedNow(SHAPES.item),
    ];
    steps.unshift({
      type: "item",
      id: item.id,
      name: item.name,
      created: false,
      statement: sql.unsafe(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`, [
        ...fields.flatMap((path) => [path, JSON.stringify(changed[path])]),
        item.id,
      ]),
    });
  }
  return { steps, facts };
});
