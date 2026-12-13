import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { nameKey } from "./save.ts";
import { ToolError } from "./tool.ts";

// A correction excludes its own id. An exact match wins even at a shared address.
export const branchAt = Effect.fnUntraced(function* (
  name: string,
  address: string,
  confirmed: boolean,
  except?: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const others = yield* sql<{ id: string; name: string }>`
    SELECT id, name FROM restaurants WHERE address = ${address} AND id IS NOT ${except ?? null}`;
  const match = others.find((row) => nameKey(row.name) === nameKey(name));
  if (!match && others.length && !confirmed) {
    const candidates = others.map((row) => `"${row.name}" (${row.id})`).join(", ");
    return yield* new ToolError({
      message: `Already at "${address}": ${candidates}. Check the spelling. Correct an existing branch with save_restaurant by id. If this is a different Restaurant, send confirm_distinct: true.`,
    });
  }
  return match;
});
