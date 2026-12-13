import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { partialDate, today } from "../dates.ts";
import { dishesFor, dishFields, planDish } from "../dish.ts";
import { familyFor, familyMemberIds } from "../family-member.ts";
import { amount, inCents } from "../money.ts";
import { branchAt } from "../restaurant.ts";
import { reviews, reviewsFor } from "../review.ts";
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

const DESCRIPTION = `Logs a Visit in one undoable Change: when and where the meal happened, what each person tried and what they thought. Give a Restaurant id or its name and street address together. A new branch is created with its first Visit. No lookup or roster is required. Each call without a Visit id adds a meal, even on the same date.

Give one Order per serving. For one shared plate put everyone who shared it in ordered_by. Put someone who only tried a bite in tasted_by instead. Use Family member ids or "I" for the User. Keep future ideas only in notes, for example "I want the ravioli next time because I liked the sauce. Kit wants the bisque."

Put each person's reviews on the Order they tried, including a taste. Use top-level reviews only for explicit opinions of the whole Visit. Record any of rating, observations and repeat independently. Never average scores, infer a score or repeat intent, or turn a Review into a stated taste. The same Family member on the same Order or Visit updates just their Review. Omitted Reviews stay.

Don't ask for prices or a Receipt. From a menu screenshot, use menu.description and, if clear, menu.price to update this branch's Dish. Use the Order's own description, modifications and price for the wording at the meal, customizations and amount paid including add-ons. Give a detail in both places to save it on both records. With only a Receipt, send menu: {} to keep those details off a new Dish.

Save the recap first. For photos, menu pages or a Receipt the User wants to keep, pass the returned ids to request_upload_link in one files list. Each upload is a separate Change.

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
  description: optional(Schema.String.annotate({ description: "Verbatim wording at this meal." })),
  price: optional(amount("Price for this serving, including add-ons.")),
  menu: optional(
    Schema.Struct({
      description: dishFields.fields.description,
      price: dishFields.fields.price,
    }),
  ),
  modifications: optional(
    Schema.String.annotate({
      description: "Changes requested for this serving, such as sauce on the side.",
    }),
  ),
  ordered_by: familyMemberIds("ordered or shared this serving"),
  tasted_by: familyMemberIds("only tasted this serving"),
  reviews,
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

const planOrders = Effect.fnUntraced(function* (
  visit: string,
  restaurant: string,
  isToday: boolean,
  orders: readonly Order[],
  { resolve, member }: Effect.Success<ReturnType<typeof familyFor>>,
  planReviews: Effect.Success<ReturnType<typeof reviewsFor>>["plan"],
) {
  const sql = yield* SqlClient.SqlClient;
  const entries = yield* entriesOf<Order>(
    { field: "orders", singular: "Order", plural: "Orders" },
    {},
    orders,
  );
  const rows =
    entries.ids.length === 0
      ? []
      : yield* sql<Existing>`
    SELECT id, visit_id, dish_id,
           (SELECT json_group_array(family_member_id) FROM order_members WHERE order_id = orders.id) AS ordered_by,
           (SELECT json_group_array(family_member_id) FROM order_tasters WHERE order_id = orders.id) AS tasted_by
      FROM orders WHERE id IN (SELECT value FROM json_each(${JSON.stringify(entries.ids)}))`;
  const existing = new Map(rows.map((row) => [row.id, row]));
  const menu = yield* dishesFor(
    restaurant,
    [...orders.flatMap(({ dish }) => dish ?? []), ...rows.map((row) => row.dish_id)],
    orders.flatMap(({ name }) => name ?? []),
  );
  // A Dish can appear by id, by name or through an Order being corrected.
  const dishIdFor = ({ dish, name, id }: Order) => {
    if (dish !== undefined) return dish;
    if (name !== undefined) return menu.named(name)?.id;
    return id === undefined ? undefined : existing.get(id)?.dish_id;
  };
  const dishKey = (order: Order) => {
    const id = dishIdFor(order);
    return id === undefined ? `name:${nameKey(order.name ?? "")}` : `id:${id}`;
  };
  const byDish = Map.groupBy(orders, dishKey);
  const dishFor = referredOnce(
    Effect.fnUntraced(function* (entry: Order) {
      const id = dishIdFor(entry);
      const found = id === undefined ? undefined : yield* menu.withId(id);
      const name = found?.name ?? entry.name;
      if (name === undefined) {
        return yield* new ToolError({ message: "Give a Dish id or its menu name." });
      }
      const servings = byDish.get(dishKey(entry))!;
      const explicit = servings.flatMap((order) => order.menu ?? []);
      // With an explicit menu, no serving can fill in a missing base price or description.
      const sources = !found && isToday && explicit.length === 0 ? servings : explicit;
      const prices = new Set(sources.flatMap(({ price }) => price ?? []));
      const descriptions = new Set(sources.flatMap(({ description }) => description ?? []));
      if (explicit.length > 0 && (prices.size > 1 || descriptions.size > 1)) {
        return yield* new ToolError({
          message: `The menu details for "${name}" disagree. Omit uncertain fields and put differences between servings on the Orders.`,
        });
      }
      const [price] = prices;
      const [description] = descriptions;
      if (found && price === undefined && description === undefined) {
        return { type: "dish" as const, id: found.id, name, steps: [] };
      }
      const step = yield* planDish(menu, { name, price, description });
      return { ...step, steps: [step] };
    }),
    dishKey,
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
      const dish = yield* dishFor(entry);
      const current = !was && isToday ? menu.named(dish.name) : undefined;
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
      const { ordered_by, tasted_by } = entry;
      const ordered = ordered_by ? yield* resolve(ordered_by) : rowsIn<string>(was?.ordered_by);
      const tasted = tasted_by ? yield* resolve(tasted_by) : rowsIn<string>(was?.tasted_by);
      const both = ordered.find((member) => tasted.includes(member));
      if (both !== undefined) {
        return yield* new ToolError({
          message: `Family member "${both}" cannot be in both ordered_by and tasted_by. Give both lists to move someone between them.`,
        });
      }
      return {
        order: { id: row.id, dish_id: dish.id },
        steps: [
          ...dish.steps,
          row,
          ...(ordered_by ? replaceLinks(sql, row, "ordered_by", ordered) : []),
          ...(tasted_by ? replaceLinks(sql, row, "tasted_by", tasted) : []),
          ...(yield* planReviews(record, member, entry.reviews)),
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
    reviews,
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
    reviews: overall = [],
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
      const { members, plan } = yield* reviewsFor(
        id,
        orders.flatMap((order) => order.id ?? []),
        [...overall, ...orders.flatMap((order) => order.reviews ?? [])],
      );
      const family = yield* familyFor(
        [
          ...members,
          ...(attendees ?? []),
          ...orders.flatMap(({ ordered_by = [], tasted_by = [] }) => [...ordered_by, ...tasted_by]),
        ],
        "id or first person",
      );
      const attendance =
        attendees === undefined
          ? []
          : replaceLinks(sql, row, "attendees", yield* family.resolve(attendees));
      const planned = yield* planOrders(visit.id, branch.id, date === now, orders, family, plan);
      const reply = yield* runSave([
        ...branch.steps,
        row,
        ...attendance,
        ...planned.flatMap(({ steps }) => steps),
        ...(yield* plan(visit, family.member, overall)),
      ]);
      return {
        ...reply,
        record: yield* readRecord("visit", visit.id),
        orders: planned.map(({ order }) => order),
      };
    }),
});
