import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { formatRow, isObject, type JsonObject } from "../output.ts";
import { compact, jsonList, jsonRows, rowsIn } from "../sql.ts";
import { defineTool, optional, ToolError } from "../tool.ts";
import {
  ADVICE_EVENTS,
  type AdviceSource,
  adviceFor,
  MATCHES,
  PERFORMED,
  RECOMMENDED,
  recommendation,
} from "../vehicle-advice.ts";
import {
  MILEAGE_COLUMNS,
  MILEAGE_TABLES,
  mileageFrom,
  type MileageRow,
} from "../vehicle-distance.ts";
import { ON_VEHICLE, VEHICLE_MILEAGE } from "../vehicle-mileage.ts";
import { registrationExpiry, registrationsOf, vehicleSlug, vehicleWith } from "../vehicle.ts";
import { cutLists, MOST_ENTRIES } from "./get-record.ts";

const REFERENCE = compact(`
  WITH ${MILEAGE_TABLES}
  SELECT ${MILEAGE_COLUMNS},
         (SELECT json_group_object(fact, work_id) FROM vehicle_fact_sources WHERE item_id = ?1
           AND fact IN (SELECT value FROM json_each(?3))) AS sources,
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

const WORK_DOCUMENTS = jsonRows(
  ["id", "kind", "title"],
  `SELECT d.id, d.kind, d.title FROM document_links AS link
     JOIN documents AS d ON d.id = link.document_id
    WHERE link.entity_type = 'work' AND link.entity_id = work.id
    ORDER BY d.doc_date DESC, d.title COLLATE NOCASE, d.id LIMIT ${MOST_ENTRIES + 1}`,
);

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
     WHERE ?3 IS NULL OR EXISTS (SELECT 1 FROM ${PERFORMED} AND service.value ->> 'slug' = ?3)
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
             "recommendations",
             "registration_expires",
             "documents",
           ],
           `SELECT page.*, work.title, work.kind, work.vendor_id, vendor.name AS vendor,
                   ${jsonList("json(value)", `SELECT service.value FROM ${PERFORMED} ORDER BY service.key LIMIT ${MOST_ENTRIES + 1}`)} AS services,
                   ${jsonList("json(value)", `SELECT tip.value FROM ${RECOMMENDED} ORDER BY tip.key LIMIT ${MOST_ENTRIES + 1}`)} AS recommendations,
                   CASE WHEN json_type(work.data, '$.vehicle_service.registration_expires') = 'text'
                        THEN work.data ->> '$.vehicle_service.registration_expires' END AS registration_expires,
                   ${WORK_DOCUMENTS} AS documents
              FROM page JOIN work ON work.id = page.id LEFT JOIN vendors AS vendor ON vendor.id = work.vendor_id
             ORDER BY page.date DESC, page.id`,
           ["services", "recommendations", "documents"],
         )} AS work
    FROM latest`);

const historyRows = (json: string) =>
  rowsIn<JsonObject>(json).map((row) => formatRow({ ...row, shared: Boolean(row.shared) }));

const PART_FIELDS = ["name", "brand", "model", "size", "part_number"];
const performedService = ({ slug, description, installed_part, benefits }: JsonObject) =>
  cutLists({
    slug,
    description: typeof description === "string" ? description : null,
    ...(isObject(installed_part) && {
      installed_part: selected(installed_part, ["slug", ...PART_FIELDS]),
    }),
    ...(Array.isArray(benefits) && {
      benefits: benefits
        .filter(isObject)
        .map((entry) => selected(entry, ["service", "description"])),
    }),
  });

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
    work: historyRows(row.work).map(
      ({ services, recommendations, registration_expires, ...work }) =>
        cutLists({
          ...work,
          services: (services as JsonObject[]).map(performedService),
          ...((recommendations as JsonObject[]).length > 0 && {
            recommendations: (recommendations as JsonObject[]).map(recommendation),
          }),
          ...(registration_expires !== null && { registration_expires }),
        }),
    ),
    ...(notes.length ? { note: notes.join(" ") } : {}),
  };
});

// Page individual suggestions and current leads, not visits. The same Part
// model can have entirely different terms on another invoice.
const ADVICE = compact(`
  WITH visits AS (SELECT ?1 AS item_id, * FROM (${VEHICLE_MILEAGE})), ${ADVICE_EVENTS},
  entries AS (
    SELECT item_id, work_id, date, shared, service, entry, 'recommendation' AS kind,
           position, NULL AS benefit_index, NULL AS part_slug
      FROM recommendations
    UNION ALL
    SELECT p.item_id, p.work_id, p.date, p.shared, benefit.value ->> 'service', benefit.value,
           'benefit', p.position, benefit.key, p.entry ->> '$.installed_part.slug'
      FROM performed p JOIN vehicle_fact_sources s ON s.item_id = ?1 AND s.work_id = p.work_id
       AND s.fact = 'part:' || (p.entry ->> '$.installed_part.slug'), json_each(p.entry, '$.benefits') benefit
     WHERE typeof(benefit.key) = 'integer' AND benefit.type = 'object'
       AND json_type(benefit.value, '$.description') = 'text' AND json_type(benefit.value, '$.service') = 'text'
  ), page AS (
    SELECT * FROM entries WHERE ?2 IS NULL OR service = ?2
     ORDER BY date DESC, work_id, kind, position, benefit_index LIMIT ${PAGE + 1} OFFSET ?3
  )
  SELECT page.work_id, page.date, page.shared, page.entry, page.kind, page.position,
         page.benefit_index, page.part_slug, work.title, work.vendor_id, vendor.name AS vendor,
         visits.miles, visits.issue, ${MATCHES} AS matches, ${WORK_DOCUMENTS} AS documents
    FROM page JOIN work ON work.id = page.work_id JOIN visits ON visits.id = work.id
    LEFT JOIN vendors AS vendor ON vendor.id = work.vendor_id
   ORDER BY page.date DESC, page.work_id, page.kind, page.position, page.benefit_index`);

const advice = Effect.fnUntraced(function* (vehicle: string, service?: string, offset = 0) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<
    AdviceSource & {
      kind: "recommendation" | "benefit";
      work_id: string;
      title: string;
      vendor: string | null;
      vendor_id: string | null;
      position: number;
      benefit_index: number | null;
      part_slug: string | null;
      entry: string;
      documents: string;
    }
  >(ADVICE, [vehicle, service ?? null, offset]);
  return {
    service,
    offset,
    page_size: PAGE,
    ...(rows.length > PAGE && { next_offset: offset + PAGE }),
    advice: rows.slice(0, PAGE).map((row) => {
      const { kind, work_id, title, date, vendor, vendor_id, position, part_slug, benefit_index } =
        row;
      const original = JSON.parse(row.entry) as JsonObject;
      const evidence = {
        kind,
        work_id,
        title,
        date,
        vendor,
        vendor_id,
        documents: rowsIn(row.documents),
      };
      if (kind === "benefit") {
        return cutLists({
          ...evidence,
          ...selected(original, ["service", "description"]),
          part_slug,
          service_index: position,
          benefit_index,
        });
      }
      return cutLists({ ...evidence, recommendation_index: position, ...adviceFor(original, row) });
    }),
    note: "Benefits are recorded terms for current Parts. Confirm eligibility with the Vendor. For older terms or prose, check history, search and get_record on the original Work.",
  };
});

// Only show reference fields, not arbitrary identifiers or notes inside data.
const scalar = (value: unknown) => (typeof value === "object" ? null : (value ?? null));
const entries = (value: unknown) => (isObject(value) ? Object.entries(value) : []);
const selected = (fact: JsonObject, fields: string[]) =>
  Object.fromEntries(
    fields.filter((key) => Object.hasOwn(fact, key)).map((key) => [key, scalar(fact[key])]),
  );
const paperwork = (list: unknown, fields: string[]) =>
  Array.isArray(list)
    ? list
        .slice(0, MOST_ENTRIES + 1)
        .map((entry) => (isObject(entry) ? selected(entry, fields) : null))
    : [];
const bySlug = (pairs: unknown, fields: string[]): Record<string, unknown> =>
  Object.fromEntries(
    (pairs as [string, unknown][]).map(([slug, fact]) => [
      slug,
      isObject(fact) ? selected(fact, fields) : scalar(fact),
    ]),
  );

// A familiar size pattern is a reason for caution, not proof of what fits.
// The speed rating can precede the radial R, as in 215/60HR16.
const TIRE_SIZE =
  /\d{3}\s*\/\s*\d{2,3}\s*[HLMNPQRSTUVWYZ]?R\s*\d{2}|\d{2}\s*x\s*\d{1,2}(?:\.\d+)?\s*R\s*\d{2}/i;

export const getVehicle = defineTool({
  name: "get_vehicle",
  description: `Recalls a vehicle's specifications, current Parts, registration expiry, Work history, shop advice or Documents by Item id. Find the Belonging with search first. Filter by family_member for an owner and use include_gone for a sold vehicle. If several match, ask which one.

Reference keeps vehicle_specs separate from installed parts. Report disagreements. A reported fact or installed Part is not a manufacturer's specification. If a fact is missing, research only on request, cite the source for this configuration and offer to save it. On approval use save_item with data.vehicle_specs keyed by slug, with value, source (text citation, not a record id), applies_to and checked_on when known.

Use paperwork only for questions about registrations, plates or titles. The first entry of each list is current. Use reference for just the expiration. Title mileage is not a service reading.

History shows ${PAGE} pieces of Work per page, newest dates first, undated last. last_work checks all matches. If ambiguous, qualify the answer: same-day ties, overlapping Partial dates or undated Work prevent a definite sequence. Use get_record by Work id for details. Unfiltered totals cover the full history by purpose. Shared Costs are whole, not split. Across vehicles count each Work id once.

Reference and history show mileage.last across all Work. Report distance_miles only through its date. Check excluded readings with get_record. For distance today, ask for the dashboard reading only if needed. Subtract a sound baseline in conversation. Flag a reading below recorded mileage or unresolved conflicts instead of guessing. Never save the dashboard number or extrapolate.

Advice shows ${PAGE} recommendations or current Part benefits per page. Matches show one example per outcome across all visits. Report declined separately. Only strictly later Work with the same service slug can satisfy or supersede advice. Compare a dashboard reading supplied in conversation with at_miles or the calculated threshold_miles. Keep any date condition separate. Never predict a date or repeat an interval.

The documents section lists each file once with its links to the Item and its Work. An attachment alone does not prove purchase. Use get_document_link with the Document id to open it, or get_record for a full record.`,
  input: Schema.Struct({
    vehicle: Schema.String.annotate({ description: "The vehicle's Item id, not its name." }),
    section: optional(
      Schema.Literals(["reference", "paperwork", "documents", "history", "advice"]).annotate({
        description:
          "Reference (default), registration and title paperwork, Documents, Work history or shop advice.",
      }),
    ),
    service: optional(
      vehicleSlug.annotate({
        description:
          "Exact slug such as tire-rotation. History matches performed services and returns whole visits. Advice matches recommendation or benefit targets. Omit for unstructured Work or advice without a slug.",
      }),
    ),
    offset: optional(
      Schema.Finite.annotate({
        description:
          "History or advice. Starts at 0. For the next page, pass next_offset with the same filters.",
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
        (since_work !== undefined ||
          (section !== "advice" && (service !== undefined || offset !== undefined)))
      ) {
        return yield* new ToolError({
          message:
            "Use service and offset with history or advice. Use since_work only with history.",
        });
      }
      const { data, ...item } = yield* vehicleWith(vehicle);
      if (section === "paperwork") {
        return cutLists({
          ...item,
          registrations: paperwork(registrationsOf(data), [
            "state",
            "plate",
            "issued_on",
            "expires_on",
          ]),
          titles: paperwork(isObject(data.vehicle) && data.vehicle.titles, [
            "state",
            "number",
            "issued_on",
            "received",
            "liens",
            "odometer_miles",
          ]),
        });
      }
      if (section === "history")
        return { ...item, ...(yield* history(item.id, service, offset, since_work)) };
      if (section === "advice") return { ...item, ...(yield* advice(item.id, service, offset)) };
      const sql = yield* SqlClient.SqlClient;
      if (section === "documents") {
        const documents = yield* sql.unsafe<object>(DOCUMENTS, [item.id, item.name]);
        return cutLists({ ...item, documents: documents.map((row) => cutLists(formatRow(row))) });
      }

      const partEntries = entries(data.parts);
      const facts = [
        "registration_expires",
        ...partEntries.slice(0, MOST_ENTRIES).map(([slug]) => `part:${slug}`),
      ];
      const [reference] = yield* sql.unsafe<MileageRow & { owners: string; sources: string }>(
        REFERENCE,
        [item.id, null, JSON.stringify(facts)],
      );
      const page = cutLists({
        owners: rowsIn(reference.owners),
        vehicle_specs: entries(data.vehicle_specs),
        parts: partEntries,
      });
      const parts = bySlug(page.parts, PART_FIELDS);
      const sources = JSON.parse(reference.sources) as Record<string, string>;
      for (const [slug, part] of Object.entries(parts)) {
        const source = sources[`part:${slug}`];
        if (source && isObject(part)) parts[slug] = { ...part, source_work_id: source };
      }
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
        registration_expires: scalar(registrationExpiry(data)),
        registration_expires_work_id: sources.registration_expires,
        vehicle_specs: bySlug(page.vehicle_specs, ["value", "source", "applies_to", "checked_on"]),
        parts,
        ...(warnings.length ? { warnings } : {}),
      };
    }),
});
