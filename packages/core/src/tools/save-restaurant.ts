import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { dataPatch, nameKey, nameText, runSave, SAVE_ANNOTATIONS, updateRow } from "../save.ts";
import { defineTool, noRecord, optional, ToolError } from "../tool.ts";
import { readRecord } from "./get-record.ts";

export const saveRestaurant = defineTool({
  name: "save_restaurant",
  description: `Corrects an existing Restaurant or adds verified details. Use search to find the branch by name and street address. Omit a field or send null to keep it.`,
  input: Schema.Struct({
    id: Schema.String.annotate({ description: "The id of the Restaurant to update." }),
    name: optional(nameText("The corrected name of the Restaurant.")),
    address: optional(nameText("The corrected street address of this branch.")),
    confirm_distinct: optional(
      Schema.Boolean.annotate({
        description:
          "True only after confirming that another Restaurant at the new address is distinct.",
      }),
    ),
    data: optional(dataPatch("Verified facts such as cuisine, neighborhood and menu_url.")),
  }),
  annotations: SAVE_ANNOTATIONS,
  run: ({ id, confirm_distinct, data, ...given }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [was] = yield* sql<{ name: string; address: string }>`
        SELECT name, address FROM restaurants WHERE id = ${id}`;
      if (!was) return yield* noRecord("restaurant", id);
      const name = given.name ?? was.name;
      if (given.name || given.address) {
        const address = given.address ?? was.address;
        const others = yield* sql<{ id: string; name: string }>`
          SELECT id, name FROM restaurants WHERE address = ${address} AND id <> ${id}`;
        const match = others.find((row) => nameKey(row.name) === nameKey(name));
        if (match) {
          return yield* new ToolError({
            message: `Another Restaurant already has that name and address: "${match.name}" at "${address}" (${match.id}). Check the branch and use its id.`,
          });
        }
        if (others.length && !confirm_distinct && nameKey(address) !== nameKey(was.address)) {
          const candidates = others.map((row) => `"${row.name}" (${row.id})`).join(", ");
          return yield* new ToolError({
            message: `Already at "${address}": ${candidates}. Check the spelling. If this is a different Restaurant, send confirm_distinct: true.`,
          });
        }
      }
      const record = { type: "restaurant", id, name } as const;
      const reply = yield* runSave([updateRow(sql, record, given, data)]);
      return { ...reply, record: yield* readRecord(record.type, id) };
    }),
});
