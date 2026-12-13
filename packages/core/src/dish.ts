import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { amount, inCents } from "./money.ts";
import {
  dataPatch,
  definedColumns,
  insertRow,
  nameText,
  refuseGivenAndCleared,
  updateRow,
  valueOrCleared,
} from "./save.ts";
import { noRecord, optional, ToolError } from "./tool.ts";
import { Ids } from "./write.ts";

export const dishFields = Schema.Struct({
  id: optional(Schema.String.annotate({ description: "The id of an existing Dish." })),
  name: optional(nameText("The name on the menu. With an id, the corrected name.")),
  description: optional(Schema.String.annotate({ description: "The menu description, verbatim." })),
  price: optional(amount("The menu price. Omit if unknown.")),
  data: optional(dataPatch("Details of this Dish, such as course.")),
  clear: optional(Schema.Array(Schema.Literals(["description", "price"]))),
});

// The caller resolves the branch. It may be new in the same batch as the Dish.
// A name without an id looks up a Dish without changing the spelling on its menu.
export const planDish = Effect.fnUntraced(function* (
  restaurant: string | undefined,
  given: typeof dishFields.Type,
) {
  const sql = yield* SqlClient.SqlClient;
  const { id, name, price, description, data, clear = [] } = given;
  yield* refuseGivenAndCleared(given, clear);
  const [byId] =
    id === undefined
      ? []
      : yield* sql<{ restaurant_id: string; name: string }>`
    SELECT restaurant_id, name FROM dishes WHERE id = ${id}`;
  if (id !== undefined && !byId) return yield* noRecord("dish", id);
  if (byId && restaurant !== undefined && restaurant !== byId.restaurant_id) {
    return yield* new ToolError({
      message: `Dish "${byId.name}" (${id}) belongs to Restaurant "${byId.restaurant_id}" and cannot move. Check the branch and use a Dish there.`,
    });
  }
  const branch = restaurant ?? byId?.restaurant_id;
  const menuName = name ?? byId?.name;
  if (branch === undefined || menuName === undefined) {
    return yield* new ToolError({
      message: "Give a Restaurant id and a Dish name, or the id of an existing Dish.",
    });
  }
  const [byName] =
    name === undefined
      ? []
      : yield* sql<{ id: string; name: string }>`
    SELECT id, name FROM dishes WHERE restaurant_id = ${branch} AND name = ${name}`;
  if (id !== undefined && byName && byName.id !== id) {
    return yield* new ToolError({
      message: `This Restaurant already has a Dish named "${byName.name}" (${byName.id}). Use that id or give this Dish a different name.`,
    });
  }
  const existing = id ?? byName?.id;
  const dish = {
    type: "dish",
    id: existing ?? (yield* (yield* Ids).next),
    name: id === undefined && byName ? byName.name : menuName,
  } as const;
  const wanted = valueOrCleared(clear);
  const columns = definedColumns({
    description: wanted("description", description),
    price_cents: wanted("price", price === undefined ? undefined : inCents(price)),
  });
  if (existing === undefined) {
    return insertRow(sql, dish, { restaurant_id: branch, name: dish.name, ...columns }, data);
  }
  if (byId && name !== undefined && name !== byId.name) columns.name = name;
  return updateRow(sql, dish, columns, data);
});
