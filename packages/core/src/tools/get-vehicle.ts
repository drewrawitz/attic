import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { formatRow, isObject, type JsonObject } from "../output.ts";
import { compact, jsonList, jsonRows, rowsIn } from "../sql.ts";
import { defineTool, optional, ToolError } from "../tool.ts";
import {
  MILEAGE_COLUMNS,
  MILEAGE_TABLES,
  mileageFrom,
  type MileageRow,
} from "../vehicle-distance.ts";
import { ON_VEHICLE } from "../vehicle-mileage.ts";
import { vehicleSlug, vehicleWith } from "../vehicle.ts";
import { cutLists, MOST_ENTRIES } from "./get-record.ts";

const REFERENCE = compact(`
  WITH ${MILEAGE_TABLES}
  SELECT ${MILEAGE_COLUMNS},
         ${jsonRows(
           ["id", "name"],
           `SELECT id, name FROM family_members
             WHERE id IN (SELECT family_member_id FROM item_owners WHERE item_id = ?1)
             ORDER BY name, id LIMIT ${MOST_ENTRIES + 1}`,
         )} AS owners`);

// Limit Documents separately from their links. A single file can be on both the Item
// and several pieces of Work.
const DOCUMENTS = compact(`
  WITH links AS (
    SELECT document_id, entity_type AS type, entity_id AS id, ?2 AS name
      FROM document_links WHERE entity_type = 'item' AND entity_id = ?1
    UNION ALL
    SELECT link.document_id, link.entity_type, work.id, work.title
      FROM document_links AS link JOIN work ON work.id = link.entity_id
     WHERE link.entity_type = 'work' AND ${ON_VEHICLE}
  )
  SELECT document.id, document.kind, document.title, document.doc_date,
         ${jsonRows(
           ["type", "id", "name"],
           `SELECT type, id, name FROM links WHERE document_id = document.id
            ORDER BY type, id LIMIT ${MOST_ENTRIES + 1}`,
         )} AS attached_to
    FROM documents AS document WHERE document.id IN (SELECT document_id FROM links)
   ORDER BY document.doc_date DESC, document.title COLLATE NOCASE, document.id
   LIMIT ${MOST_ENTRIES + 1}`);

const PAGE = 5;

// Older Work could use vehicle_service for unrelated data. Only read objects in
// the performed list, never recommendations, descriptions or other keys as slugs.
const PERFORMED = `FROM json_each(work.data, '$.vehicle_service.services') AS service
                    WHERE typeof(service.key) = 'integer' AND service.type = 'object'
                      AND json_type(service.value, '$.slug') = 'text'`;

// Count and sum before paging, with one row per Work id. As in dining history,
// every date that could be latest is a prefix of the greatest ISO date. A year
// can be a candidate even when months of earlier Work push it off the first page.
const HISTORY = compact(`
  WITH ${MILEAGE_TABLES}, matching AS (
    SELECT work.id, work.date, work.cost_cents,
           CASE work.data ->> '$.vehicle_service.purpose'
             WHEN 'service' THEN 'service' WHEN 'paperwork' THEN 'paperwork'
             ELSE CASE WHEN work.kind IN ('inspection', 'repair', 'maintenance')
                       THEN 'service' ELSE 'unclassified' END
           END AS purpose,
           mileage.shared, mileage.miles AS odometer_miles, mileage.issue AS mileage_issue
      FROM work JOIN mileage ON mileage.id = work.id
     WHERE ?3 IS NULL OR EXISTS (SELECT 1 ${PERFORMED} AND service.value ->> 'slug' = ?3)
  ), latest AS (
    SELECT id, date FROM matching
     WHERE date = substr((SELECT max(date) FROM matching), 1, length(date))
  ), page AS (
    SELECT * FROM matching ORDER BY date DESC, id LIMIT ${PAGE} OFFSET ?4
  )
  SELECT ${MILEAGE_COLUMNS}, (SELECT count(*) FROM matching) AS work_count,
         count(*) AS dated_count, count(*) FILTER (WHERE length(date) = 10) AS on_day,
         ${jsonRows(["work_id", "date"], `SELECT id AS work_id, date FROM latest ORDER BY date DESC, id LIMIT ${PAGE}`)} AS dated_candidates,
         (SELECT count(*) FROM matching WHERE date IS NULL) AS undated_count,
         ${jsonList("id", `SELECT id FROM matching WHERE date IS NULL ORDER BY id LIMIT ${PAGE}`)} AS undated_work_ids,
         ${jsonRows(
           ["purpose", "shared", "work_count", "known_cost_cents", "unknown_costs"],
           `SELECT purpose, shared, count(*) AS work_count, sum(cost_cents) AS known_cost_cents,
                   count(*) - count(cost_cents) AS unknown_costs
              FROM matching WHERE ?3 IS NULL GROUP BY purpose, shared ORDER BY purpose, shared`,
         )} AS totals,
         ${jsonRows(
           [
             "id",
             "title",
             "kind",
             "purpose",
             "date",
             "vendor_id",
             "vendor",
             "cost_cents",
             "shared",
             "odometer_miles",
             "mileage_issue",
             "services",
             "documents",
           ],
           `SELECT page.*, work.title, work.kind, work.vendor_id, vendor.name AS vendor,
                   ${jsonRows(
                     ["slug", "description"],
                     `SELECT service.value ->> 'slug' AS slug,
                             CASE WHEN json_type(service.value, '$.description') = 'text'
                                  THEN service.value ->> 'description' END AS description
                        ${PERFORMED} ORDER BY service.key LIMIT ${MOST_ENTRIES + 1}`,
                   )} AS services,
                   ${jsonRows(
                     ["id", "kind", "title"],
                     `SELECT d.id, d.kind, d.title FROM document_links AS link
                        JOIN documents AS d ON d.id = link.document_id
                       WHERE link.entity_type = 'work' AND link.entity_id = work.id
                       ORDER BY d.doc_date DESC, d.title COLLATE NOCASE, d.id LIMIT ${MOST_ENTRIES + 1}`,
                   )} AS documents
              FROM page JOIN work ON work.id = page.id LEFT JOIN vendors AS vendor ON vendor.id = work.vendor_id
             ORDER BY page.date DESC, page.id`,
           ["services", "documents"],
         )} AS work
    FROM latest`);

const historyRows = (json: string) =>
  rowsIn<JsonObject>(json).map((row) => formatRow({ ...row, shared: Boolean(row.shared) }));

const history = Effect.fnUntraced(function* (
  vehicle: string,
  service?: string,
  offset = 0,
  sinceWork?: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql.unsafe<
    MileageRow & {
      work_count: number;
      dated_count: number;
      on_day: number;
      dated_candidates: string;
      undated_count: number;
      undated_work_ids: string;
      totals: string;
      work: string;
    }
  >(HISTORY, [vehicle, sinceWork ?? null, service ?? null, offset]);
  const mileage = mileageFrom(row);
  if (sinceWork !== undefined && !mileage.baseline) {
    return yield* new ToolError({
      message: `No Work with id "${sinceWork}" belongs to this vehicle. Use a since_work id from its unfiltered history.`,
    });
  }
  const { work_count, dated_count, on_day, undated_count } = row;
  const more = offset + PAGE < work_count;
  const notes = [];
  if (!work_count) {
    notes.push(
      service
        ? "No structured match. Check unfiltered history, search or get_record for older wording."
        : "No Work is recorded for this vehicle.",
    );
  } else if (service) {
    notes.push("Each Cost covers the whole visit, not the selected service.");
  }
  if (dated_count > PAGE || undated_count > PAGE) {
    notes.push(
      `Only the first ${PAGE} ids in each last_work list are shown. Use query for the rest.`,
    );
  }
  if (more) notes.push("For more Work, repeat with offset set to next_offset.");
  return {
    mileage,
    work_count,
    offset,
    page_size: PAGE,
    ...(more ? { next_offset: offset + PAGE } : {}),
    last_work: {
      ambiguous: dated_count > 1 || undated_count > 0,
      same_day_tie: on_day > 1,
      overlapping_partial_dates: dated_count > 1 && dated_count > on_day,
      dated_count,
      dated_candidates: rowsIn(row.dated_candidates),
      undated_count,
      undated_work_ids: rowsIn(row.undated_work_ids),
    },
    ...(service ? { service } : { totals: historyRows(row.totals) }),
    work: historyRows(row.work).map(cutLists),
    ...(notes.length ? { note: notes.join(" ") } : {}),
  };
});

// Only show reference fields, not arbitrary identifiers or notes inside data.
const scalar = (value: unknown) => (typeof value === "object" ? null : (value ?? null));
const entries = (value: unknown) => (isObject(value) ? Object.entries(value) : []);
const bySlug = (pairs: unknown, fields: string[]): JsonObject =>
  Object.fromEntries(
    (pairs as [string, unknown][]).map(([slug, fact]) => [
      slug,
      isObject(fact)
        ? Object.fromEntries(
            fields.filter((key) => Object.hasOwn(fact, key)).map((key) => [key, scalar(fact[key])]),
          )
        : scalar(fact),
    ]),
  );

// A familiar size pattern is a reason for caution, not proof of what fits.
const TIRE_SIZE = /\d{3}\s*\/\s*\d{2,3}\s*Z?R\s*\d{2}|\d{2}\s*x\s*\d{1,2}(?:\.\d+)?\s*R\s*\d{2}/i;

export const getVehicle = defineTool({
  name: "get_vehicle",
  description: `Recalls a vehicle's specifications, current Parts, registration expiry, Work history or Documents by Item id. Find the Belonging with search first. Filter by family_member for an owner and use include_gone for a sold vehicle. If several match, ask which one.

Reference keeps vehicle_specs separate from installed parts. Report disagreements. A reported fact or installed Part is not a manufacturer's specification. If a fact is missing, research only on request, cite the source for this configuration and offer to save it. On approval use save_item with data.vehicle_specs keyed by slug, with value, source (text citation, not a record id), applies_to and checked_on when known.

History shows ${PAGE} pieces of Work per page, newest dates first, undated last. last_work checks all matches. If ambiguous, qualify the answer: same-day ties, overlapping Partial dates or undated Work prevent a definite sequence. Use get_record by Work id for details. Unfiltered totals cover the full history by purpose. Shared Costs are whole, not split. Across vehicles count each Work id once.

Reference and history show mileage.last across all Work. Report distance_miles only through its date. Check excluded readings with get_record. For distance today, ask for the dashboard reading only if needed. Subtract a sound baseline in conversation. Flag a reading below recorded mileage or unresolved conflicts instead of guessing. Never save the dashboard number or extrapolate.

The documents section lists each file once with its links to the Item and its Work. An attachment alone does not prove purchase. Use get_document_link with the Document id to open it, or get_record for a full record.`,
  input: Schema.Struct({
    vehicle: Schema.String.annotate({ description: "The vehicle's Item id, not its name." }),
    section: optional(
      Schema.Literals(["reference", "documents", "history"]).annotate({
        description: "Reference (default), Documents on the Item and its Work, or Work history.",
      }),
    ),
    service: optional(
      vehicleSlug.annotate({
        description:
          "History only. Exact lowercase kebab-case slug of a performed service, such as tire-rotation. Returns whole visits. Omit for all Work including unstructured records.",
      }),
    ),
    offset: optional(
      Schema.Finite.annotate({
        description:
          "History only. Starts at 0. For the next page, pass next_offset with the same filters.",
      }).check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    ),
    since_work: optional(
      Schema.String.annotate({
        description:
          "History only. Give this vehicle's Work id, such as a tire installation, for distance since that visit. Independent of service and offset.",
      }),
    ),
  }),
  annotations: { readOnlyHint: true },
  run: ({ vehicle, section = "reference", service, offset, since_work }) =>
    Effect.gen(function* () {
      if (
        section !== "history" &&
        (service !== undefined || offset !== undefined || since_work !== undefined)
      ) {
        return yield* new ToolError({
          message: "Use service, offset and since_work only with section: history.",
        });
      }
      const { data, ...item } = yield* vehicleWith(vehicle);
      if (section === "history")
        return { ...item, ...(yield* history(item.id, service, offset, since_work)) };
      const sql = yield* SqlClient.SqlClient;
      if (section === "documents") {
        const documents = yield* sql.unsafe<object>(DOCUMENTS, [item.id, item.name]);
        return cutLists({ ...item, documents: documents.map((row) => cutLists(formatRow(row))) });
      }

      const [reference] = yield* sql.unsafe<MileageRow & { owners: string }>(REFERENCE, [
        item.id,
        null,
      ]);
      const page = cutLists({
        owners: rowsIn(reference.owners),
        vehicle_specs: entries(data.vehicle_specs),
        parts: entries(data.parts),
      });
      const parts = bySlug(page.parts, ["name", "brand", "model", "size", "part_number"]);
      const warnings = Object.entries(parts).flatMap(([slug, part]) =>
        isObject(part) && typeof part.part_number === "string" && TIRE_SIZE.test(part.part_number)
          ? [
              `parts.${slug}.part_number looks like a tire size. The manufacturer part number is unverified.`,
            ]
          : [],
      );
      return {
        ...item,
        ...page,
        mileage: mileageFrom(reference),
        brand: scalar(data.brand),
        model: scalar(data.model),
        year: scalar(data.year),
        trim: scalar(data.trim),
        registration_expires: scalar(data.registration_expires),
        vehicle_specs: bySlug(page.vehicle_specs, ["value", "source", "applies_to", "checked_on"]),
        parts,
        ...(warnings.length ? { warnings } : {}),
      };
    }),
});
