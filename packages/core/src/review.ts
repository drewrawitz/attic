import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { familyFor } from "./family-member.ts";
import { named } from "./records.ts";
import {
  columnsToSet,
  entriesOf,
  insertRow,
  MOST_IN_ONE_CALL,
  planEvery,
  updateRow,
} from "./save.ts";
import { noRecord, optional, ToolError } from "./tool.ts";
import { Ids } from "./write.ts";

const Review = Schema.Struct({
  family_member: optional(
    Schema.String.annotate({
      description: 'Family member id or "I". Required unless correcting by Review id.',
    }),
  ),
  id: optional(
    Schema.String.annotate({
      description: "Review id to correct on this Order or Visit. The reviewer cannot change.",
    }),
  ),
  rating: optional(
    Schema.Finite.annotate({
      description: "Explicit rating from 1 to 5 with at most one decimal place, such as 3.4.",
    }).check(
      Schema.isBetween(
        { minimum: 1, maximum: 5 },
        { message: "Expected a rating from 1 through 5." },
      ),
      Schema.makeFilter((n) => Math.trunc(n * 10) / 10 === n, {
        message: "Expected a rating with at most one decimal place.",
      }),
    ),
  ),
  observations: optional(
    Schema.String.annotate({ description: "The Family member's own words, verbatim." }).check(
      Schema.makeFilter((text) => text.trim().length > 0, {
        message: "Give their words or omit observations.",
      }),
    ),
  ),
  repeat: optional(
    Schema.Literals(["yes", "no", "maybe"]).annotate({
      description: "Would they order this again (Order) or return (Visit)? Omit if unstated.",
    }),
  ),
  clear: optional(Schema.Array(Schema.Literals(["rating", "observations", "repeat"]))),
});
type Review = typeof Review.Type;
export const reviews = optional(Schema.Array(Review).check(Schema.isMaxLength(MOST_IN_ONE_CALL)));

interface Existing {
  readonly id: string;
  readonly order_id: string | null;
  readonly visit_id: string | null;
  readonly family_member_id: string;
  readonly rating: number | null;
  readonly observations: string | null;
  readonly repeat: string | null;
}

// Read once for the recap. Include ids from other meals so a mistaken correction
// can say which Order or Visit the Review actually belongs to.
export const reviewsFor = Effect.fnUntraced(function* (
  visit: string | undefined,
  orders: readonly string[],
  given: readonly Review[],
) {
  const sql = yield* SqlClient.SqlClient;
  const ids = given.flatMap(({ id }) => id ?? []);
  const rows =
    given.length === 0 || (visit === undefined && ids.length === 0)
      ? []
      : yield* sql<Existing>`
    SELECT id, family_member_id, order_id, visit_id, rating, observations, repeat FROM dining_reviews
     WHERE visit_id = ${visit ?? null}
        OR order_id IN (SELECT value FROM json_each(${JSON.stringify(orders)}))
        OR id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const onTarget = Map.groupBy(rows, (row) => row.order_id ?? row.visit_id);
  return {
    members: [
      ...given.flatMap(({ family_member }) => family_member ?? []),
      ...rows.map((row) => row.family_member_id),
    ],
    plan: Effect.fnUntraced(function* (
      target: { type: "order" | "visit"; id: string; name: string },
      member: Effect.Success<ReturnType<typeof familyFor>>["member"],
      list: readonly Review[] = [],
    ) {
      if (list.length === 0) return [];
      const entries = yield* entriesOf<Review>(
        { field: "reviews", singular: "Review", plural: "Reviews" },
        {},
        list,
      );
      const column = target.type === "order" ? "order_id" : "visit_id";
      const seen = new Set<string>();
      return yield* planEvery(entries, ({ id, family_member, clear, ...fields }) =>
        Effect.gen(function* () {
          const previous = id === undefined ? undefined : byId.get(id);
          if (id !== undefined && !previous) return yield* noRecord("review", id);
          const ref = family_member ?? previous?.family_member_id;
          if (ref === undefined) {
            return yield* new ToolError({
              message: "Give the Family member id or the Review id to correct.",
            });
          }
          const reviewer = yield* member(ref);
          if (
            previous &&
            (previous[column] !== target.id || previous.family_member_id !== reviewer.id)
          ) {
            const author = yield* member(previous.family_member_id);
            const on = previous.order_id
              ? `Order "${previous.order_id}"`
              : `Visit "${previous.visit_id}"`;
            return yield* new ToolError({
              message: `Review "${id}" belongs to ${author.name} (${author.id}) on ${on}. Correct it there or omit the Review id.`,
            });
          }
          if (seen.has(reviewer.id)) {
            return yield* new ToolError({
              message: `Give only one Review by ${reviewer.name} (${reviewer.id}) on the ${named(target)}.`,
            });
          }
          seen.add(reviewer.id);
          const was =
            previous ??
            onTarget
              .get(target.id)
              ?.find((row) => row[column] === target.id && row.family_member_id === reviewer.id);
          const columns = yield* columnsToSet(fields, clear);
          const after = { ...was, ...columns };
          if (after.rating == null && after.observations == null && after.repeat == null) {
            return yield* new ToolError({
              message: `Give a rating, observations or repeat for ${reviewer.name}. To remove the whole Review use delete_record.`,
            });
          }
          const record = {
            type: "review",
            id: was?.id ?? (yield* (yield* Ids).next),
            name: reviewer.name,
          } as const;
          return was
            ? updateRow(sql, record, columns)
            : insertRow(sql, record, {
                [column]: target.id,
                family_member_id: reviewer.id,
                ...columns,
              });
        }),
      );
    }),
  };
});
