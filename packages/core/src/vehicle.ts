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
