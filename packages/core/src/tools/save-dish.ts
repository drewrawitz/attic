import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { dishFields, dishInterest, planDish, planInterest } from "../dish.ts";
import { runSave, SAVE_ANNOTATIONS, updateRow } from "../save.ts";
import { defineTool, noRecord, optional } from "../tool.ts";
import { readRecord } from "./get-record.ts";

export const saveDish = defineTool({
  name: "save_dish",
  description: `Saves a Dish, including a drink or special, or one Family member's interest in trying it. This records no Visit, Order, Review or preference. Use search to find the existing Restaurant by name and street address. Give its id and the Dish name to create or update a Dish there, ignoring case. Give a Dish id to correct its name. A Dish cannot change branches.

Copy only legible menu wording and known prices. Omit a field or send null to keep it. Name it in clear to empty it. For “I want to try the ravioli here”, give the branch id, name "Ravioli" and interest: {"family_member":"I"}. To withdraw just that request, give the Dish id and interest: {"family_member":"I","withdraw":true}. A new request after withdrawal keeps the old one in history. Returns the Change id, records written and the Dish as get_record returns it.`,
  input: Schema.Struct({
    restaurant: optional(
      Schema.String.annotate({
        description: "An existing Restaurant id. Required without a Dish id.",
      }),
    ),
    ...dishFields.fields,
    interest: optional(dishInterest),
  }),
  annotations: SAVE_ANNOTATIONS,
  run: ({ restaurant, interest, ...given }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (restaurant !== undefined && given.id === undefined) {
        const [branch] = yield* sql`SELECT id FROM restaurants WHERE id = ${restaurant}`;
        if (!branch) return yield* noRecord("restaurant", restaurant);
      }
      const dish = yield* planDish(restaurant, given);
      const steps = [...dish.steps];
      if (interest) steps.push(yield* planInterest(dish, interest));
      if (!steps.length) steps.push(updateRow(sql, dish, {}));
      const reply = yield* runSave(steps);
      return { ...reply, record: yield* readRecord("dish", dish.id) };
    }),
});
