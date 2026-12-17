import { Effect, Equal, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { onTheCalendar } from "./dates.ts";
import { isObject, storedObject, type JsonObject } from "./output.ts";
import { noRecord, ToolError } from "./tool.ts";

export const vehicleSlug = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u, {
    message: "Expected a lowercase kebab-case slug, such as oil-change.",
  }),
);

// Neither a move nor a sale changes which vehicle a piece of Work belongs to.
export const vehicleWith = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  const [item] = yield* sql<{
    name: string;
    scope: string;
    status: string;
    data: string;
  }>`SELECT name, scope, status, data FROM items WHERE id = ${id}`;
  if (!item) return yield* noRecord("item", id);
  if (item.scope !== "belonging") {
    return yield* new ToolError({
      message: `"${item.name}" (${id}) is a Fixture. Use search to find the vehicle's Belonging Item id.`,
    });
  }
  return { id, name: item.name, status: item.status, data: storedObject(item.data) };
});

export const sameJson = Equal.equals;

// A plate without an expiration must not inherit a date from a previous plate.
// Old Item rows and Change snapshots can still have just the flat date.
export const registrationsOf = (data: JsonObject): unknown[] => {
  if (isObject(data.vehicle) && Object.hasOwn(data.vehicle, "registrations")) {
    const { registrations } = data.vehicle;
    return Array.isArray(registrations) ? registrations : [];
  }
  return data.registration_expires == null ? [] : [{ expires_on: data.registration_expires }];
};

export const registrationExpiry = (data: JsonObject) => {
  const [current] = registrationsOf(data);
  return isObject(current) ? current.expires_on : undefined;
};

export const EXPIRY_PATH = "$.vehicle.registrations[0].expires_on";
export const expiryIn = (data: string) => `CASE
  WHEN json_type(${data}, '$.vehicle.registrations') IS NULL THEN ${data} ->> '$.registration_expires'
  ELSE ${data} ->> '${EXPIRY_PATH}' END`;

const plateKey = ({ state, plate }: JsonObject) =>
  typeof state === "string" && typeof plate === "string"
    ? JSON.stringify([state.trim(), plate.trim()]).toUpperCase()
    : undefined;

// A replacement moves the old plate into history. Its other details can be
// filled in at the same time. A correction in place keeps the renewal source.
export const replacedPlate = (before: JsonObject, after: JsonObject) => {
  const [prior] = registrationsOf(before);
  const [current, ...history] = registrationsOf(after);
  if (!isObject(prior) || !isObject(current)) return;
  if (prior.state === current.state && prior.plate === current.plate) return;
  const key = plateKey(prior);
  return history.find(
    (entry): entry is JsonObject =>
      isObject(entry) && (key === undefined ? sameJson(entry, prior) : plateKey(entry) === key),
  );
};

export const checkPaperwork = Effect.fnUntraced(function* (
  { vehicle, registration_expires }: JsonObject,
  was?: { has_registrations: number; has_flat_expiry: number },
) {
  const registrations = isObject(vehicle) ? vehicle.registrations : undefined;
  if (
    (registration_expires != null && (was?.has_registrations || registrations != null)) ||
    (registrations != null && was?.has_flat_expiry && registration_expires !== null)
  ) {
    return yield* new ToolError({
      message:
        "Keep the expiration in data.vehicle.registrations on the matching plate. Send data.registration_expires as null to remove the old key in the same save.",
    });
  }
  if (!isObject(vehicle)) return;
  for (const key of ["registrations", "titles"]) {
    const list = vehicle[key];
    if (list == null) continue;
    if (!Array.isArray(list) || !list.every(isObject)) {
      return yield* new ToolError({
        message: `Give data.vehicle.${key} as a list of objects, current first.`,
      });
    }
    const plates = new Set<string>();
    for (const [at, entry] of list.entries()) {
      for (const field of ["issued_on", "expires_on"]) {
        const date = entry[field];
        if (date !== undefined && (typeof date !== "string" || !onTheCalendar(date))) {
          return yield* new ToolError({
            message: `Give data.vehicle.${key}.${at}.${field} as a date such as 2023, 2023-06, or 2023-06-12.`,
          });
        }
      }
      if (key !== "registrations") continue;
      const plate = plateKey(entry);
      if (plate === undefined) continue;
      if (plates.has(plate)) {
        return yield* new ToolError({
          message: `data.vehicle.registrations.${at} repeats a plate in the same state. For a renewal, update only the current expires_on.`,
        });
      }
      plates.add(plate);
    }
  }
});

// ISO periods overlap exactly when one date is a prefix of the other.
export const later = (a: string | null, b: string | null) =>
  a !== null && b !== null && a > b && !a.startsWith(b);

// A save checks the other visits. Undo checks the visits that would remain.
// The latest date can rule out a source, never choose one among overlapping dates.
export const VEHICLE_EVENTS = `
  SELECT item_id, work_id, date, 'registration_expires' AS fact FROM visits
   WHERE json_type(data, '$.vehicle_service.registration_expires') = 'text'
  UNION ALL
  SELECT item_id, work_id, date, 'part:' || (entry.value ->> '$.installed_part.slug')
    FROM visits, json_each(data, '$.vehicle_service.services') AS entry
   WHERE typeof(entry.key) = 'integer' AND entry.type = 'object'
     AND json_type(entry.value, '$.installed_part.slug') = 'text'`;

// The service slug says what was done. The Part slug identifies what was installed.
export const factsIn = (recap: unknown) => {
  const facts: [string, JsonObject | string][] = [];
  if (!isObject(recap)) return facts;
  if (Array.isArray(recap.services)) {
    for (const entry of recap.services) {
      if (!isObject(entry) || !isObject(entry.installed_part)) continue;
      const { slug, ...part } = entry.installed_part;
      if (typeof slug === "string") facts.push([`part:${slug}`, part]);
    }
  }
  if (typeof recap.registration_expires === "string") {
    facts.push(["registration_expires", recap.registration_expires]);
  }
  return facts;
};

// A missing fact on both sides or two installations of the same Part proves nothing.
export const sourceAgrees = (fact: string, item: JsonObject, facts: ReturnType<typeof factsIn>) => {
  const matches = facts.filter(([key]) => key === fact);
  if (matches.length !== 1) return false;
  const value =
    fact === "registration_expires"
      ? registrationExpiry(item)
      : isObject(item.parts) && item.parts[fact.slice("part:".length)];
  return sameJson(value, matches[0][1]);
};
