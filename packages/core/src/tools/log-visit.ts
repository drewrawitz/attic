import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { partialDate, today } from "../dates.ts";
import { dishesFor, dishFields, planDish } from "../dish.ts";
import { familyFor, familyMemberIds } from "../family-member.ts";
import { inCents } from "../money.ts";
import { branchAt } from "../restaurant.ts";
import {
  columnsToSet,
  dataPatch,
  definedColumns,
  entriesOf,
  insertRow,
  MOST_IN_ONE_CALL,
  nameKey,
  nameText,
  planEvery,
  referredOnce,
  refuseGivenAndCleared,
  replaceLinks,
  runSave,
  SAVE_ANNOTATIONS,
  updateRow,
  valueOrCleared,
} from "../save.ts";
import { rowsIn } from "../sql.ts";
import { defineTool, noRecord, optional, ToolError } from "../tool.ts";
import { Ids } from "../write.ts";
import { readRecord } from "./get-record.ts";

const DESCRIPTION = `Logs one meal in one undoable Change. Give a Restaurant id or its name and street address together. A new branch is created with its first Visit. No lookup or roster is required. Each call without a Visit id adds a meal, even on the same date.

Give one Order per serving. For one shared plate put everyone who shared it in ordered_by. Put someone who only tried a bite in tasted_by instead. Use Family member ids or "I" for the User. Keep future ideas only in notes, for example "I want the ravioli next time because I liked the sauce. Kit wants the bisque."

To correct a Visit, give its id and the id of each Order to correct. A new name selects or creates the Dish at this branch. To correct only the wording, include the current Dish id in dish. Entries without ids add Orders. Omitted Orders stay. Leave out a field or send null to keep it. Use clear to empty a field. Returns the Change id, the Visit as get_record shows it and Order and Dish ids in input order.`;

const Branch = Schema.Struct({
  name: nameText("Restaurant name."),
  address: nameText("Street address of this branch."),
});
const Order = Schema.Struct({
  id: optional(Schema.String.annotate({ description: "Id of an Order on this Visit to correct." })),
  dish: dishFields.fields.id,
  name: optional(
    nameText(
      "Menu name at the time. Without dish, this identifies the Dish and is required for a new Order. With dish, this is only the Order's wording.",
    ),
  ),
  description: dishFields.fields.description,
  price: dishFields.fields.price,
  modifications: optional(
    Schema.String.annotate({
      description: "Changes requested for this serving, such as sauce on the side.",
    }),
  ),
  ordered_by: familyMemberIds("ordered or shared this serving"),
  tasted_by: familyMemberIds("only tasted this serving"),
  clear: optional(Schema.Array(Schema.Literals(["name", "description", "price", "modifications"]))),
});
type Order = typeof Order.Type;

const restaurantFor = Effect.fnUntraced(function* (
  given: string | typeof Branch.Type | undefined,
  confirmed: boolean,
  previous?: string,
) {
  const sql = yield* SqlClient.SqlClient;
  if (given === undefined) {
    if (previous) return { id: previous, steps: [] };
    return yield* new ToolError({
      message: "Give the Restaurant id or its name and street address together.",
    });
  }
  const found =
    typeof given === "string"
      ? (yield* sql<{ id: string }>`SELECT id FROM restaurants WHERE id = ${given}`)[0]
      : yield* branchAt(given.name, given.address, confirmed);
  if (previous && found?.id !== previous) {
    return yield* new ToolError({
      message: `This Visit belongs to Restaurant "${previous}". Leave restaurant out to correct the meal. Use save_restaurant by id to correct the branch.`,
    });
  }
  if (found) return { id: found.id, steps: [] };
  if (typeof given === "string") return yield* noRecord("restaurant", given);
  const id = yield* (yield* Ids).next;
  return { id, steps: [insertRow(sql, { type: "restaurant", id, name: given.name }, given)] };
});

// Read both sets even if the correction replaces just one. A taster must not also be
// among the people who ordered the same serving after the correction.
interface Existing {
  readonly id: string;
  readonly visit_id: string;
  readonly dish_id: string;
  readonly ordered_by: string;
  readonly tasted_by: string;
}

const ordersNow = Effect.fnUntraced(function* (ids: readonly string[]) {
  const sql = yield* SqlClient.SqlClient;
  const rows =
    ids.length === 0
      ? []
      : yield* sql<Existing>`
    SELECT id, visit_id, dish_id,
           (SELECT json_group_array(family_member_id) FROM order_members WHERE order_id = orders.id) AS ordered_by,
           (SELECT json_group_array(family_member_id) FROM order_tasters WHERE order_id = orders.id) AS tasted_by
      FROM orders WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
  return new Map(rows.map((row) => [row.id, row]));
});

const planOrders = Effect.fnUntraced(function* (
  visit: string,
  restaurant: string,
  isToday: boolean,
  orders: readonly Order[],
  resolve: Effect.Success<ReturnType<typeof familyFor>>,
) {
  const sql = yield* SqlClient.SqlClient;
  const entries = yield* entriesOf<Order>(
    { field: "orders", singular: "Order", plural: "Orders" },
    {},
    orders,
  );
  const existing = yield* ordersNow(entries.ids);
  const menu = yield* dishesFor(
    restaurant,
    [
      ...orders.flatMap(({ dish }) => dish ?? []),
      ...Array.from(existing.values(), (row) => row.dish_id),
    ],
    orders.flatMap(({ name }) => name ?? []),
  );
  // Each menu detail can first appear on a different serving. An explicit Dish id
  // makes the name historical wording only, even if it matches another Dish.
  const details = new Map<string, { price?: number; description?: string }>();
  if (isToday) {
    for (const { dish, name, price, description } of orders) {
      if (dish !== undefined || name === undefined) continue;
      const key = nameKey(name);
      const first = details.get(key);
      details.set(key, {
        price: first?.price ?? price,
        description: first?.description ?? description,
      });
    }
  }
  const newDish = referredOnce(
    Effect.fnUntraced(function* (name: string) {
      const step = yield* planDish(menu, { name, ...details.get(nameKey(name)) });
      return { type: step.type, id: step.id, name: step.name, steps: [step] };
    }),
    nameKey,
  );
  return yield* planEvery(entries, (entry) =>
    Effect.gen(function* () {
      const { id, name, price, description, modifications, clear = [] } = entry;
      const was = id === undefined ? undefined : existing.get(id);
      if (id !== undefined && !was) return yield* noRecord("order", id);
      if (was && was.visit_id !== visit) {
        return yield* new ToolError({
          message: `Order "${id}" belongs to Visit "${was.visit_id}". Correct it on that Visit.`,
        });
      }
      yield* refuseGivenAndCleared(entry, clear);
      const dishId = entry.dish ?? (name === undefined ? was?.dish_id : undefined);
      const found = dishId !== undefined ? yield* menu.withId(dishId) : menu.named(name);
      const dish = found ?? (name === undefined ? undefined : yield* newDish(name));
      if (!dish) return yield* new ToolError({ message: "Give a Dish id or its menu name." });
      const current = !was && isToday ? found : undefined;
      const wanted = valueOrCleared(clear);
      const columns = definedColumns({
        dish_id: dish.id,
        name: wanted("name", name ?? current?.name),
        description: wanted("description", description ?? current?.description),
        price_cents: wanted("price", price === undefined ? current?.price_cents : inCents(price)),
        modifications: wanted("modifications", modifications),
      });
      const record = {
        type: "order",
        id: id ?? (yield* (yield* Ids).next),
        name: dish.name,
      } as const;
      const row = was
        ? updateRow(sql, record, columns)
        : insertRow(sql, record, { visit_id: visit, ...columns });
      const ordered =
        entry.ordered_by === undefined
          ? rowsIn<string>(was?.ordered_by)
          : yield* resolve(entry.ordered_by);
      const tasted =
        entry.tasted_by === undefined
          ? rowsIn<string>(was?.tasted_by)
          : yield* resolve(entry.tasted_by);
      const both = ordered.find((member) => tasted.includes(member));
      if (both !== undefined) {
        return yield* new ToolError({
          message: `Family member "${both}" cannot be in both ordered_by and tasted_by. Give both lists to move someone between them.`,
        });
      }
      return {
        order: { id: row.id, dish_id: dish.id },
        steps: [
          ...("steps" in dish ? dish.steps : []),
          row,
          ...(entry.ordered_by === undefined ? [] : replaceLinks(sql, row, "ordered_by", ordered)),
          ...(entry.tasted_by === undefined ? [] : replaceLinks(sql, row, "tasted_by", tasted)),
        ],
      };
    }),
  );
});

export const logVisit = defineTool({
  name: "log_visit",
  description: DESCRIPTION,
  input: Schema.Struct({
    restaurant: optional(
      Schema.Union([Schema.String, Branch]).annotate({
        description: "Restaurant id or branch details. Omit when correcting a Visit.",
      }),
    ),
    confirm_distinct: optional(
      Schema.Boolean.annotate({
        description: "True only after confirming a different Restaurant at the same address.",
      }),
    ),
    id: optional(
      Schema.String.annotate({ description: "Id of a Visit to correct or add Orders to." }),
    ),
    date: optional(partialDate("Meal date. Defaults to today in the configured timezone.")),
    kind: optional(Schema.Literals(["dine_in", "takeout"])),
    attendees: familyMemberIds("were present, whether or not they ordered"),
    notes: optional(
      Schema.String.annotate({
        description:
          "Plain text for this Visit. Include who wanted to try what next time and why, if known.",
      }),
    ),
    data: optional(dataPatch("Observations such as occasion or service.")),
    clear: optional(Schema.Array(Schema.Literals(["kind", "notes"]))),
    orders: optional(Schema.Array(Order).check(Schema.isMaxLength(MOST_IN_ONE_CALL))),
  }),
  annotations: SAVE_ANNOTATIONS,
  run: ({
    id,
    restaurant,
    confirm_distinct = false,
    attendees,
    orders = [],
    data,
    clear,
    ...given
  }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [was] =
        id === undefined
          ? []
          : yield* sql<{ restaurant_id: string; date: string }>`
        SELECT restaurant_id, date FROM visits WHERE id = ${id}`;
      if (id !== undefined && !was) return yield* noRecord("visit", id);
      const branch = yield* restaurantFor(restaurant, confirm_distinct, was?.restaurant_id);
      const now = yield* today;
      const date = given.date ?? was?.date ?? now;
      const visit = { type: "visit", id: id ?? (yield* (yield* Ids).next), name: date } as const;
      const columns = yield* columnsToSet(given, clear);
      const row = was
        ? updateRow(sql, visit, columns, data)
        : insertRow(sql, visit, { restaurant_id: branch.id, date, ...columns }, data);
      const resolve = yield* familyFor(
        [
          ...(attendees ?? []),
          ...orders.flatMap(({ ordered_by = [], tasted_by = [] }) => [...ordered_by, ...tasted_by]),
        ],
        "id or first person",
      );
      const attendance =
        attendees === undefined
          ? []
          : replaceLinks(sql, row, "attendees", yield* resolve(attendees));
      const planned = yield* planOrders(visit.id, branch.id, date === now, orders, resolve);
      const reply = yield* runSave([
        ...branch.steps,
        row,
        ...attendance,
        ...planned.flatMap(({ steps }) => steps),
      ]);
      return {
        ...reply,
        record: yield* readRecord("visit", visit.id),
        orders: planned.map(({ order }) => order),
      };
    }),
});
