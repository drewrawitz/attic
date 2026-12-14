import { Effect, Equal, Schema } from "effect";
import { SqlClient } from "effect/sql";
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
      ? item.registration_expires
      : isObject(item.parts) && item.parts[fact.slice("part:".length)];
  return sameJson(value, matches[0][1]);
};
