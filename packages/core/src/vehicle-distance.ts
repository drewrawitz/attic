import { jsonRows, rowsIn } from "./sql.ts";
import { VEHICLE_MILEAGE } from "./vehicle-mileage.ts";
import { later } from "./vehicle.ts";

// ?2 is the selected Work id, or null. Never restrict the readings to the
// services or page being displayed. A prefix of the latest ISO date could be
// just as recent. Any earlier, higher reading contradicts that endpoint too.
export const MILEAGE_TABLES = `
  mileage AS (${VEHICLE_MILEAGE}),
  baseline AS (SELECT * FROM mileage WHERE id = ?2),
  readings AS (SELECT id, date, miles FROM mileage WHERE miles IS NOT NULL),
  newest AS (SELECT * FROM readings ORDER BY date DESC, id LIMIT 1),
  competing AS (
    SELECT r.* FROM readings r CROSS JOIN newest n
     WHERE r.date = substr(n.date, 1, length(r.date)) OR r.miles > n.miles
  ),
  span AS (
    SELECT r.*, lag(r.id) OVER chronology AS prior_id,
           lag(r.date) OVER chronology AS prior_date, lag(r.miles) OVER chronology AS prior_miles
      FROM baseline b CROSS JOIN readings r
     WHERE b.miles IS NOT NULL AND (r.date >= b.date OR r.date = substr(b.date, 1, length(r.date))
                                    OR r.miles > b.miles)
    WINDOW chronology AS (ORDER BY r.date, r.id)
  )`;

// In ISO order any overlap includes adjacent entries. So does any decrease,
// even if the odometer later catches up. Check before limiting the evidence.
const LIMIT = 5;
const sources = (filter: string) =>
  jsonRows(
    ["id", "date", "title", "vendor_id", "vendor", "miles", "issue"],
    `SELECT m.*, w.title, w.vendor_id, v.name AS vendor
       FROM mileage m JOIN work w ON w.id = m.id LEFT JOIN vendors v ON v.id = w.vendor_id
      WHERE ${filter}
      ORDER BY m.date DESC, m.id LIMIT ${LIMIT + 1}`,
  );

export const MILEAGE_COLUMNS = `
  ${sources("m.id = ?2")} AS baseline_work,
  ${sources("m.id IN (SELECT id FROM competing)")} AS candidates,
  ${sources("m.issue IS NOT NULL")} AS excluded,
  ${jsonRows(
    ["prior_id", "prior_date", "prior_miles", "id", "date", "miles"],
    `SELECT * FROM span WHERE prior_date = substr(date, 1, length(prior_date)) OR prior_miles > miles
      ORDER BY date DESC, id LIMIT ${LIMIT + 1}`,
  )} AS conflicts`;

export type MileageRow = {
  baseline_work: string;
  candidates: string;
  excluded: string;
  conflicts: string;
};

type Reading = { id: string; date: string; miles: number };

const conflictReason = (date: string, prior: string) =>
  date === prior
    ? "Mileage readings tie on the same date."
    : later(date, prior)
      ? "The odometer decreased between readings."
      : "Mileage dates overlap.";

export const mileageFrom = (row: MileageRow) => {
  const [baseline] = rowsIn<{ id: string; miles: number | null; issue: string | null }>(
    row.baseline_work,
  );
  const candidates = rowsIn<Reading>(row.candidates);
  const excluded = rowsIn(row.excluded);
  const conflicts = rowsIn<{ date: string; prior_date: string }>(row.conflicts);
  const [latest, other] = candidates;
  const last = latest && !other ? latest : null;
  const cut = [candidates, excluded, conflicts].some((list) => list.length > LIMIT);
  const result = {
    last,
    ...(baseline && { baseline }),
    ...(other && { candidates: candidates.slice(0, LIMIT) }),
    ...(excluded.length && { excluded: excluded.slice(0, LIMIT) }),
    ...(conflicts.length && { conflicts: conflicts.slice(0, LIMIT) }),
    ...(cut && {
      lists_cut: `Only the first ${LIMIT} entries per mileage list are shown. Page through unfiltered history or use query for the rest.`,
    }),
  };
  if (baseline?.miles === null) {
    return { ...result, reason: baseline.issue ?? "No mileage was recorded on the baseline Work." };
  }
  if (other) return { ...result, reason: conflictReason(latest.date, other.date) };
  if (!baseline || !last) return result;
  if (conflicts.length) {
    return { ...result, reason: conflictReason(conflicts[0].date, conflicts[0].prior_date) };
  }
  if (baseline.id === last.id) return { ...result, reason: "No later dated mileage observation." };
  return { ...result, distance_miles: last.miles - baseline.miles, through: last.date };
};
