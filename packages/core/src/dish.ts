import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { amount, inCents } from "./money.ts";
import {
  dataPatch,
  definedColumns,
  insertRow,
  nameKey,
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

interface Dish {
  readonly id: string;
  readonly restaurant_id: string;
  readonly name: string;
  readonly description: string | null;
  readonly price_cents: number | null;
}

// Read all the Dishes a call names at once, including ids from other branches so the
// error can name them. A save by id alone gets its Restaurant from that Dish.
export const dishesFor = Effect.fnUntraced(function* (
  restaurant: string | undefined,
  ids: readonly string[],
  names: readonly string[],
) {
  const sql = yield* SqlClient.SqlClient;
  const rows =
    ids.length + names.length === 0
      ? []
      : yield* sql<Dish>`
    SELECT id, restaurant_id, name, description, price_cents FROM dishes
     WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
        OR (restaurant_id = coalesce(${restaurant ?? null}, (SELECT restaurant_id FROM dishes WHERE id = ${ids[0] ?? null}))
            AND name IN (SELECT value FROM json_each(${JSON.stringify(names)})))`;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const branch = restaurant ?? byId.get(ids[0])?.restaurant_id;
  const byName = new Map(
    rows.filter((row) => row.restaurant_id === branch).map((row) => [nameKey(row.name), row]),
  );
  return {
    branch,
    named: (name: string | undefined) =>
      name === undefined ? undefined : byName.get(nameKey(name)),
    withId: Effect.fnUntraced(function* (id: string) {
      const found = byId.get(id);
      if (!found) return yield* noRecord("dish", id);
      if (branch !== found.restaurant_id) {
        return yield* new ToolError({
          message: `Dish "${found.name}" (${id}) belongs to Restaurant "${found.restaurant_id}" and cannot move. Check the branch and use a Dish there.`,
        });
      }
      return found;
    }),
  };
});

// The caller resolves the branch. It may be new in the same batch as the Dish.
// A name without an id looks up a Dish without changing the spelling on its menu.
export const planDish = Effect.fnUntraced(function* (
  menu: Effect.Success<ReturnType<typeof dishesFor>>,
  given: typeof dishFields.Type,
) {
  const sql = yield* SqlClient.SqlClient;
  const { id, name, price, description, data, clear = [] } = given;
  yield* refuseGivenAndCleared(given, clear);
  const byId = id === undefined ? undefined : yield* menu.withId(id);
  const { branch } = menu;
  const menuName = name ?? byId?.name;
  if (branch === undefined || menuName === undefined) {
    return yield* new ToolError({
      message: "Give a Restaurant id and a Dish name, or the id of an existing Dish.",
    });
  }
  const byName = menu.named(name);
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
