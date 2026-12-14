import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { dishFields, dishesFor } from "../dish.ts";
import { familyFor } from "../family-member.ts";
import { formatJson, type JsonObject } from "../output.ts";
import { nameText } from "../save.ts";
import { compact, jsonList, jsonRows, rowsIn } from "../sql.ts";
import { defineTool, optional, ToolError } from "../tool.ts";
import { cutLists, formatVisit, MOST_ENTRIES, visitFields } from "./get-record.ts";

const PAGE = 5;

const Restaurant = Schema.Union([
  nameText("Restaurant id or exact name."),
  Schema.Struct({ name: nameText("Restaurant name."), address: nameText("Street address.") }),
]);

const branchFor = Effect.fnUntraced(function* (given?: typeof Restaurant.Type, dish?: string) {
  const sql = yield* SqlClient.SqlClient;
  if (given === undefined && dish === undefined) return;
  const menu = yield* dishesFor(undefined, dish === undefined ? [] : [dish], []);
  const at = dish === undefined ? null : (yield* menu.withId(dish)).restaurant_id;
  const name = typeof given === "string" ? given : given?.name;
  const address = typeof given === "object" ? given.address : null;
  const branches = yield* sql<{ id: string; name: string; address: string }>`
    SELECT id, name, address FROM restaurants
     WHERE (${at} IS NULL OR id = ${at})
       AND (${name ?? null} IS NULL OR name = ${name ?? null} OR id = ${typeof given === "string" ? given : null})
       AND (${address} IS NULL OR address = ${address})
     ORDER BY name, address LIMIT ${MOST_ENTRIES + 1}`;
  if (branches.length === 0) {
    return yield* new ToolError({
      message: `No matching Restaurant${dish ? " for this Dish" : ""}. Check the branch name and street address with search.`,
    });
  }
  if (branches.length > 1) {
    const choices = branches
      .slice(0, MOST_ENTRIES)
      .map(({ id, name, address }) => `${name}, ${address} (${id})`);
    return yield* new ToolError({
      message: `Which Restaurant? ${choices.join("; ")}. ${branches.length > MOST_ENTRIES ? "More branches match. " : ""}Give its id or name and street address together.`,
    });
  }
  return branches[0];
});

// ISO dates are nested periods. The latest possible meals are exactly those whose dates
// are prefixes of the greatest date: e.g. 2025, 2025-04 and both meals on 2025-04-20,
// but not 2025-04-19. Check the full set before paging. Id only stabilizes the page.
const latest = (source: "meals" | "personal") =>
  jsonRows(
    [
      "visit_id",
      "date",
      "restaurant_id",
      "restaurant",
      "address",
      ...(source === "personal" ? ["order_ids"] : []),
    ],
    `SELECT *, id AS visit_id FROM ${source}
      WHERE date = substr((SELECT max(date) FROM ${source}), 1, length(date))
      ORDER BY date DESC, id LIMIT ${PAGE + 1}`,
    ["order_ids"],
  );

const orderedBy = (order: string, person: string) =>
  `EXISTS (SELECT 1 FROM dining_order_members WHERE order_id = ${order} AND family_member_id = ${person})`;
const tastedOrReviewedBy = (order: string, person: string) =>
  `EXISTS (SELECT 1 FROM dining_order_tasters WHERE order_id = ${order} AND family_member_id = ${person})
   OR EXISTS (SELECT 1 FROM dining_reviews WHERE order_id = ${order} AND family_member_id = ${person})`;

// ?1 is the branch, ?2 the Dish, ?3 the person for last_order (the User by default).
// Only an explicit family_member (?4) narrows the page. With a Dish, the person has
// to be linked to that serving, not just present at the same meal.
const HISTORY = compact(`
  WITH meals AS (
    SELECT v.id, v.date, v.restaurant_id, r.name AS restaurant, r.address
      FROM dining_visits v JOIN restaurants r ON r.id = v.restaurant_id
     WHERE ?1 IS NULL OR v.restaurant_id = ?1
  ), servings AS (
    SELECT o.id, o.visit_id, ${orderedBy("o.id", "?3")} AS ordered
      FROM dining_orders o WHERE ?2 IS NULL OR o.dish_id = ?2
  ), personal AS (
    SELECT meals.*, ${jsonList("id", `SELECT id FROM servings WHERE visit_id = meals.id AND ordered ORDER BY id LIMIT ${MOST_ENTRIES + 1}`)} AS order_ids
      FROM meals WHERE id IN (SELECT visit_id FROM servings WHERE ordered)
  ), matching AS (
    SELECT id, date FROM meals
     WHERE (?2 IS NULL AND (?4 IS NULL
            OR id IN (SELECT visit_id FROM dining_visit_attendees WHERE family_member_id = ?4)
            OR id IN (SELECT visit_id FROM dining_reviews WHERE family_member_id = ?4)))
        OR id IN (SELECT s.visit_id FROM servings s
                   WHERE ?4 IS NULL OR s.ordered OR ${tastedOrReviewedBy("s.id", "?4")})
  )
  SELECT ${latest("meals")} AS last_visit, ${latest("personal")} AS last_order,
         ${jsonList("id", `SELECT id FROM matching ORDER BY date DESC, id LIMIT ${PAGE + 1} OFFSET ?5`)} AS page`);

const VISITS = compact(`
  SELECT ${visitFields(
    "(?2 IS NULL OR serving.dish_id = ?2)",
    `?3 IS NOT NULL AND (${orderedBy("serving.id", "?3")} OR ${tastedOrReviewedBy("serving.id", "?3")})`,
  )}
    FROM dining_visits AS record JOIN restaurants AS branch ON branch.id = record.restaurant_id
   WHERE record.id IN (SELECT value FROM json_each(?1)) ORDER BY record.date DESC, record.id`);

// Only project dining facts. Include the person asked about even before their first meal.
const FAMILY = compact(`
  WITH page AS (SELECT value FROM json_each(?1)),
       plates AS (SELECT id FROM dining_orders WHERE visit_id IN page AND (?2 IS NULL OR dish_id = ?2))
  SELECT max(rowid) AS latest, ${jsonRows(
    ["id", "name", "is_user", "dining"],
    `SELECT id, name, is_user, data -> 'dining' AS dining FROM family_members
      WHERE id = ?3 OR id IN (
        SELECT family_member_id FROM dining_visit_attendees WHERE visit_id IN page
        UNION SELECT family_member_id FROM dining_order_members WHERE order_id IN plates
        UNION SELECT family_member_id FROM dining_order_tasters WHERE order_id IN plates
        UNION SELECT family_member_id FROM dining_reviews WHERE visit_id IN page OR order_id IN plates
      ) ORDER BY id = ?3 DESC, name LIMIT ${MOST_ENTRIES + 1}`,
    ["dining"],
  )} AS members FROM changes`);

const last = (json: string) => {
  const candidates = rowsIn<JsonObject>(json);
  return {
    ambiguous: candidates.length > 1,
    candidates: candidates.slice(0, PAGE).map(cutLists),
    ...(candidates.length > PAGE
      ? { note: `More meals could be last. Use query to see all matching dates.` }
      : {}),
  };
};

export const getDiningHistory = defineTool({
  name: "get_dining_history",
  description: `Recalls meals, personal Reviews and what to try next. Give a Restaurant, Family member or Dish, alone or together. For the whole table and all notes, give just the branch, e.g. {"restaurant":{"name":"The Kite","address":"12 Main St"}}. A Dish selects its branch and narrows Orders to that Dish.

last_visit checks all recorded Visits at the branch, or across branches if none was selected. last_order lists only Orders the selected person (default: the User) ordered or shared, never just tasted. Both check the full history before paging. If ambiguous, dates cannot settle which meal came last. Never infer sequence from page order for same-day meals or overlapping Partial dates. Use get_record by visit_id or an id from order_ids for details outside the page.

Each Visit has its own notes and overall Reviews. Quote next-time remarks with their date and speaker. Compare with later ordered_by, not tasted_by. On an Order, dish is today's label, name and description are from that meal. Open photos by Document id with get_document_link. Ratings are 1 to 5. Null means unstated. Keep each person's Reviews separate from their stated tastes in family_members[].dining.`,
  input: Schema.Struct({
    restaurant: optional(Restaurant),
    family_member: optional(
      nameText(
        'Family member id or "I". Only meals they attended, reviewed, ordered from or tasted. With dish, only meals where they ordered, tasted or reviewed it. Omit for everyone.',
      ),
    ),
    dish: dishFields.fields.id,
    offset: optional(
      Schema.Finite.annotate({
        description: "For the next page, pass next_offset from the previous reply.",
      }).check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
    ),
  }),
  annotations: { readOnlyHint: true },
  run: ({ restaurant, family_member, dish, offset = 0 }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Every write appends a Change. Compare with the final read so a correction
      // cannot leave last_order and the Orders on the page disagreeing.
      const [before] = yield* sql<{
        latest: number | null;
      }>`SELECT max(rowid) AS latest FROM changes`;
      const branch = yield* branchFor(restaurant, dish);
      const person =
        family_member === undefined
          ? (yield* sql<{ id: string }>`SELECT id FROM family_members WHERE is_user = 1`)[0]
          : yield* (yield* familyFor([family_member], "id or first person")).member(family_member);
      const selected = family_member === undefined ? null : person!.id;
      const [history] = yield* sql.unsafe<{ last_visit: string; last_order: string; page: string }>(
        HISTORY,
        [branch?.id ?? null, dish ?? null, person?.id ?? null, selected, offset],
      );
      const page = rowsIn<string>(history.page);
      const ids = JSON.stringify(page.slice(0, PAGE));
      const visits = yield* sql.unsafe<object>(VISITS, [ids, dish ?? null, selected]);
      const [after] = yield* sql.unsafe<{ latest: number | null; members: string }>(FAMILY, [
        ids,
        dish ?? null,
        person?.id ?? null,
      ]);
      if (before.latest !== after.latest) {
        return yield* new ToolError({
          message:
            "A Change was recorded while reading dining history. Try again with the same filters.",
        });
      }
      const family = formatJson(after.members) as JsonObject[];
      const last_visit = last(history.last_visit);
      const notes = [];
      if (!last_visit.candidates.length) notes.push("There are no recorded Visits.");
      else if (!page.length && !offset) notes.push("No recorded Visits match these filters.");
      if (page.length > PAGE) notes.push("For more Visits, repeat with offset set to next_offset.");
      if (family.length > MOST_ENTRIES)
        notes.push(`Only ${MOST_ENTRIES} Family members are shown. Request another by id.`);
      return {
        restaurant: branch,
        last_visit,
        last_order: person ? { family_member_id: person.id, ...last(history.last_order) } : null,
        family_members: family.slice(0, MOST_ENTRIES),
        visits: visits.map(formatVisit),
        ...(page.length > PAGE ? { next_offset: offset + PAGE } : {}),
        ...(notes.length ? { note: notes.join(" ") } : {}),
      };
    }),
});
