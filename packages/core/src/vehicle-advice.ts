import type { JsonObject } from "./output.ts";
import { jsonRows, rowsIn } from "./sql.ts";
import { later } from "./vehicle.ts";

// Work predating the reserved namespace may have prose in place of a list.
export const PERFORMED = `json_each(work.data, '$.vehicle_service.services') AS service
                    WHERE typeof(service.key) = 'integer' AND service.type = 'object'
                      AND json_type(service.value, '$.slug') = 'text'`;
export const RECOMMENDED = `json_each(work.data, '$.vehicle_service.recommendations') AS tip
                    WHERE typeof(tip.key) = 'integer' AND tip.type = 'object'
                      AND json_type(tip.value, '$.description') = 'text'`;

// visits has one row per vehicle and Work, before paging or filtering by next_due.
// A service satisfies older advice. Fresh advice on that same invoice
// stays visible but must not hide a competing recommendation from another shop.
// Materialize events once so matching each hint doesn't reopen every service list.
export const ADVICE_EVENTS = `
  performed AS (
    SELECT visits.item_id, work.id AS work_id, work.date, visits.shared, service.key AS position,
           service.value AS entry, service.value ->> 'slug' AS service
      FROM visits JOIN work ON work.id = visits.id, ${PERFORMED}
  ), recommendations AS (
    SELECT visits.item_id, work.id AS work_id, work.date, visits.shared, tip.key AS position,
           tip.value AS entry, tip.value ->> 'service' AS service
      FROM visits JOIN work ON work.id = visits.id, ${RECOMMENDED}
  ), events AS MATERIALIZED (
    SELECT item_id, work_id, date, shared, service, 'performed' AS kind FROM performed
    UNION ALL
    SELECT item_id, work_id, date, shared, service, 'recommended' FROM recommendations r
     WHERE NOT EXISTS (SELECT 1 FROM performed p WHERE p.work_id = r.work_id AND p.service = r.service)
  )`;

// A period is strictly later only if it still sorts later at the precision of
// the original date. Give one example of each outcome, never an inferred order
// among same-day visits. Another suggestion on the same invoice stays separate.
export const MATCHES = jsonRows(
  ["work_id", "date", "kind", "outcome"],
  `SELECT work_id, date, kind, outcome FROM (
     SELECT *, row_number() OVER (PARTITION BY outcome ORDER BY date, work_id, kind) AS n FROM (
       SELECT e.work_id, e.date, e.kind, CASE
                WHEN e.shared OR page.shared THEN 'shared'
                WHEN e.date IS NULL OR page.date IS NULL THEN 'undated'
                WHEN substr(e.date, 1, length(page.date)) <= page.date THEN 'overlap'
                WHEN e.kind = 'performed' THEN 'satisfied'
                ELSE 'superseded' END AS outcome
         FROM events e WHERE page.kind = 'recommendation' AND e.item_id = page.item_id
          AND e.service = page.service AND e.work_id <> page.work_id
          AND (e.date IS NULL OR page.date IS NULL OR substr(page.date, 1, length(e.date)) <= e.date)
     )
   ) WHERE n = 1 ORDER BY date, work_id, kind`,
);

export const recommendation = (entry: JsonObject) => ({
  description: entry.description,
  ...(typeof entry.service === "string" && { service: entry.service }),
  ...(typeof entry.next_due === "string" && { next_due: entry.next_due }),
  ...(typeof entry.at_miles === "number" && { at_miles: entry.at_miles }),
  ...(typeof entry.in_miles === "number" && { in_miles: entry.in_miles }),
  ...(typeof entry.whichever_first === "boolean" && { whichever_first: entry.whichever_first }),
  ...(typeof entry.declined === "boolean" && { declined: entry.declined }),
});

interface Match {
  work_id: string;
  date: string | null;
  outcome: "satisfied" | "superseded" | "shared" | "undated" | "overlap";
}

interface Visit {
  date: string | null;
  shared: number;
  matches: string;
}

export interface AdviceSource extends Visit {
  miles: number | null;
  issue: string | null;
}

const assessment = (service: string | undefined, source: Visit, matches: Match[]) => {
  if (!service) return { status: "uncertain", uncertainty: "Missing service slug." };
  if (source.shared) return { status: "uncertain", uncertainty: "Shared Work." };
  if (!source.date) return { status: "uncertain", uncertainty: "Missing Work date." };
  if (!matches.length) return { status: "open" };
  const [first, second] = matches.filter(
    ({ outcome }) => outcome === "satisfied" || outcome === "superseded",
  );
  if (!first)
    return {
      status: "uncertain",
      uncertainty: "Cannot establish a later visit for this vehicle. See matches.",
    };
  if (second && !later(second.date, first.date)) {
    return {
      status: "uncertain",
      uncertainty: "The later service and newer recommendation overlap. Their order is unknown.",
    };
  }
  return { status: first.outcome };
};

const threshold = (interval: number | undefined, { miles, issue }: AdviceSource) => {
  if (interval === undefined) return {};
  if (miles === null) return { mileage_issue: issue ?? "No mileage on this Work." };
  if (!Number.isFinite(miles + interval))
    return { mileage_issue: "Threshold exceeds the numeric range." };
  return { baseline_miles: miles, threshold_miles: miles + interval };
};

export const assessedRecommendation = (entry: JsonObject, source: Visit) => {
  const tip = recommendation(entry);
  const matches = rowsIn<Match>(source.matches);
  return { ...tip, ...assessment(tip.service, source, matches), matches };
};

export const adviceFor = (entry: JsonObject, source: AdviceSource) => {
  const tip = assessedRecommendation(entry, source);
  return { ...tip, ...threshold(tip.in_miles, source) };
};
