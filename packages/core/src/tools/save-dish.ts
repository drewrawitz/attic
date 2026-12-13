import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { dishesFor, dishFields, planDish } from "../dish.ts";
import { runSave, SAVE_ANNOTATIONS } from "../save.ts";
import { defineTool, noRecord, optional } from "../tool.ts";
import { readRecord } from "./get-record.ts";

export const saveDish = defineTool({
  name: "save_dish",
  description: `Saves a menu entry, including a drink or special. Use search to find the existing Restaurant by name and street address. Give its id and the Dish name to create or update a Dish there, ignoring case. Give a Dish id to correct its name. A Dish cannot change branches.

Copy only legible menu wording and known prices. Do not create a Dish just because someone wants to try it next time. Omit a field or send null to keep it. Name it in clear to empty it. Returns the Change id, records written and the Dish as get_record returns it.`,
  input: Schema.Struct({
    restaurant: optional(
      Schema.String.annotate({
        description: "An existing Restaurant id. Required without a Dish id.",
      }),
    ),
    ...dishFields.fields,
  }),
  annotations: SAVE_ANNOTATIONS,
  run: ({ restaurant, ...given }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (restaurant !== undefined && given.id === undefined) {
        const [branch] = yield* sql`SELECT id FROM restaurants WHERE id = ${restaurant}`;
        if (!branch) return yield* noRecord("restaurant", restaurant);
      }
      const menu = yield* dishesFor(
        restaurant,
        given.id === undefined ? [] : [given.id],
        given.name === undefined ? [] : [given.name],
      );
      const dish = yield* planDish(menu, given);
      const reply = yield* runSave([dish]);
      return { ...reply, record: yield* readRecord("dish", dish.id) };
    }),
});
