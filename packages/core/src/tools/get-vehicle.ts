import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { formatRow, isObject, type JsonObject } from "../output.ts";
import { compact, jsonRows } from "../sql.ts";
import { defineTool, optional } from "../tool.ts";
import { vehicleWith } from "../vehicle.ts";
import { cutLists, MOST_ENTRIES } from "./get-record.ts";

// Limit Documents separately from their links. A single file can be on both the Item
// and several pieces of Work. As in get_record, Work can name the Item through a Schedule.
const DOCUMENTS = compact(`
  WITH links AS (
    SELECT document_id, entity_type AS type, entity_id AS id, ?2 AS name
      FROM document_links WHERE entity_type = 'item' AND entity_id = ?1
    UNION ALL
    SELECT link.document_id, link.entity_type, work.id, work.title
      FROM document_links AS link JOIN work ON work.id = link.entity_id
     WHERE link.entity_type = 'work'
       AND (work.id IN (SELECT work_id FROM work_items WHERE item_id = ?1)
            OR work.schedule_id IN (SELECT id FROM maintenance_schedules WHERE item_id = ?1))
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
  description: `Recalls a vehicle's specifications, current Parts, registration expiry or Documents by Item id. Find the Belonging with search first. Filter by family_member for an owner and use include_gone for a sold vehicle. If several match, ask which one.

Reference keeps vehicle_specs separate from installed parts. Report disagreements. A reported fact or installed Part is not a manufacturer's specification. If a fact is missing, research only on request, cite the source for this configuration and offer to save it. On approval use save_item with data.vehicle_specs keyed by slug, with value, source (text citation, not a record id), applies_to and checked_on when known.

The documents section lists each file once with its links to the Item and its Work. An attachment alone does not prove purchase. Use get_document_link with the Document id to open it, or get_record for a full record.`,
  input: Schema.Struct({
    vehicle: Schema.String.annotate({ description: "The vehicle's Item id, not its name." }),
    section: optional(
      Schema.Literals(["reference", "documents"]).annotate({
        description: "Reference (default) or Documents on the Item and its Work.",
      }),
    ),
  }),
  annotations: { readOnlyHint: true },
  run: ({ vehicle, section = "reference" }) =>
    Effect.gen(function* () {
      const { data, ...item } = yield* vehicleWith(vehicle);
      const sql = yield* SqlClient.SqlClient;
      if (section === "documents") {
        const documents = yield* sql.unsafe<object>(DOCUMENTS, [item.id, item.name]);
        return cutLists({ ...item, documents: documents.map((row) => cutLists(formatRow(row))) });
      }

      const owners = yield* sql<{ id: string; name: string }>`
        SELECT id, name FROM family_members
         WHERE id IN (SELECT family_member_id FROM item_owners WHERE item_id = ${item.id})
         ORDER BY name, id LIMIT ${MOST_ENTRIES + 1}`;
      const page = cutLists({
        owners,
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
