import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { partialDate, today } from "./dates.ts";
import { firstPerson } from "./family-member.ts";
import { amount, inCents } from "./money.ts";
import { joinedName, SHAPES, type Listed } from "./records.ts";
import {
  columnsToSet,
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

export const dishInterest = Schema.Struct({
  family_member: nameText('An existing Family member id, or "I" for the User.'),
  requested_on: optional(
    partialDate("When they asked to try it. Defaults to today for a new request."),
  ),
  reason: optional(Schema.String.annotate({ description: "Their reason for wanting to try it." })),
  clear: optional(Schema.Array(Schema.Literal("reason"))),
  withdraw: optional(
    Schema.Boolean.annotate({
      description: "True to withdraw this person's request without changing its date or reason.",
    }),
  ),
});

export const dishFields = Schema.Struct({
  id: optional(Schema.String.annotate({ description: "The id of an existing Dish." })),
  name: optional(nameText("The name on the menu. With an id, the corrected name.")),
  description: optional(Schema.String.annotate({ description: "The menu description, verbatim." })),
  price: optional(amount("The menu price. Omit if unknown.")),
  data: optional(dataPatch("Details of this Dish, such as course.")),
  clear: optional(Schema.Array(Schema.Literals(["description", "price"]))),
});

// The caller resolves the branch. It may be new in the very batch these steps will join.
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
    const row = insertRow(sql, dish, { restaurant_id: branch, name: dish.name, ...columns }, data);
    return { ...dish, steps: [row] };
  }
  // Referring to a Dish alone must not put the menu in an interest's Change.
  if (byId && name !== undefined && name !== byId.name) columns.name = name;
  const steps = Object.keys(columns).length || data ? [updateRow(sql, dish, columns, data)] : [];
  return { ...dish, steps };
});

/** A withdrawal closes one request. A later request starts its own history. */
export const planInterest = Effect.fnUntraced(function* (
  dish: Listed,
  { family_member, withdraw, clear, ...details }: typeof dishInterest.Type,
) {
  const sql = yield* SqlClient.SqlClient;
  const self = firstPerson(family_member);
  const [member] = yield* sql<{ id: string; name: string; interest_id: string | null }>`
    SELECT member.id, member.name, interest.id AS interest_id
      FROM family_members AS member
      LEFT JOIN dish_interests AS interest ON interest.family_member_id = member.id
        AND interest.dish_id = ${dish.id} AND interest.active = 1
     WHERE ${self ? sql`member.is_user = 1` : sql`member.id = ${family_member}`}`;
  if (!member) {
    if (!self) return yield* noRecord("family_member", family_member);
    return yield* new ToolError({
      message:
        "No Family member represents the User yet. Use save_family_member with is_user: true first.",
    });
  }
  const columns = yield* columnsToSet(details, clear);
  if (withdraw && Object.keys(columns).length) {
    return yield* new ToolError({
      message:
        "To withdraw interest, give only family_member and withdraw: true. The original date and reason stay on record.",
    });
  }
  if (withdraw && !member.interest_id) {
    return yield* new ToolError({
      message: `There is no active request from "${member.name}" to try "${dish.name}". Check the Family member and Dish.`,
    });
  }
  const interest = {
    type: "dish_interest",
    id: member.interest_id ?? (yield* (yield* Ids).next),
    name: joinedName(SHAPES.dish_interest.namedBy, {
      family_member_id: member.name,
      dish_id: dish.name,
    }),
  } as const;
  return member.interest_id
    ? updateRow(sql, interest, withdraw ? { active: null } : columns)
    : insertRow(sql, interest, {
        dish_id: dish.id,
        family_member_id: member.id,
        ...columns,
        requested_on: details.requested_on ?? (yield* today),
      });
});
