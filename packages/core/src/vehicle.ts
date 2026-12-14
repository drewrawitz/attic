import { Effect, Equal } from "effect";
import { SqlClient } from "effect/sql";
import { storedObject } from "./output.ts";
import { noRecord, ToolError } from "./tool.ts";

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
