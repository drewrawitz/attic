import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  columnsToSet,
  dataPatch,
  definedColumns,
  insertRow,
  nameKey,
  nameText,
  runSave,
  SAVE_ANNOTATIONS,
  updateRow,
} from "../save.ts";
import { defineTool, noRecord, optional, ToolError } from "../tool.ts";
import { Ids } from "../write.ts";
import { readRecord } from "./get-record.ts";

const DESCRIPTION = `Saves one Restaurant at one street address. To look it up without writing, use search with types ["restaurant"] and words from its name and address. Neither lookup nor saving records a Visit. A Restaurant needs no Property and creates no Vendor.

Give the name and address together. A match on both, ignoring case for a to z, updates that location. Use its id for corrections, moves and renames. If another name is at the same address, check which Restaurant it is before confirming a distinct one.

Mark wishlist only at the User's request. Leave out a field or send null to keep it. The reply includes the Change id and the Restaurant as get_record returns it.`;

interface Location {
  readonly id: string;
  readonly name: string;
  readonly address: string;
}

const locations = (rows: ReadonlyArray<Location>) =>
  rows.map(({ id, name, address }) => `"${name}" at "${address}" (${id})`).join(", ");

export const saveRestaurant = defineTool({
  name: "save_restaurant",
  description: DESCRIPTION,
  input: Schema.Struct({
    id: optional(Schema.String.annotate({ description: "The id of the Restaurant to update." })),
    name: optional(nameText("The Restaurant's name. Required without an id.")),
    address: optional(nameText("The street address of this branch. Required without an id.")),
    confirm_distinct: optional(
      Schema.Boolean.annotate({
        description:
          "True only after confirming that different names at this address are distinct Restaurants.",
      }),
    ),
    wishlist: optional(
      Schema.Boolean.annotate({
        description: "Whether the User wants to try it. Defaults to false.",
      }),
    ),
    reason: optional(
      Schema.String.annotate({
        description: "Why try it, or who recommended it. This alone does not mark the wishlist.",
      }),
    ),
    closed: optional(
      Schema.Boolean.annotate({
        description: "True if this location has closed. Defaults to false.",
      }),
    ),
    data: optional(dataPatch("Verified facts such as cuisine, neighborhood and menu_url.")),
    clear: optional(
      Schema.Array(Schema.Literal("reason")).annotate({
        description: "Name reason here to remove it.",
      }),
    ),
  }),
  annotations: SAVE_ANNOTATIONS,
  run: ({ id, name, address, confirm_distinct, wishlist, closed, data, clear, ...given }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const columns = yield* columnsToSet(given, clear);
      const [was] =
        id === undefined
          ? []
          : yield* sql<Location>`
        SELECT id, name, address FROM restaurants WHERE id = ${id}`;
      if (id !== undefined && was === undefined) return yield* noRecord("restaurant", id);

      const branch = name ?? was?.name;
      const street = address ?? was?.address;
      if (branch === undefined || street === undefined) {
        const candidates =
          branch === undefined
            ? []
            : yield* sql<Location>`
          SELECT id, name, address FROM restaurants WHERE name = ${branch} ORDER BY address`;
        return yield* new ToolError({
          message: `Give both name and address, or the id of the Restaurant to update.${candidates.length ? ` Found: ${locations(candidates)}.` : ""}`,
        });
      }

      const here = yield* sql<Location>`
        SELECT id, name, address FROM restaurants WHERE address = ${street} ORDER BY name`;
      const match = here.find((row) => nameKey(row.name) === nameKey(branch));
      if (was !== undefined && match !== undefined && match.id !== was.id) {
        return yield* new ToolError({
          message: `Another Restaurant already has that name and address: ${locations([match])}. Check the branch and use its id.`,
        });
      }
      // An id settles a rename in place. A move to an occupied address still needs a check.
      if (
        match === undefined &&
        here.length &&
        !here.some((row) => row.id === id) &&
        !confirm_distinct
      ) {
        return yield* new ToolError({
          message: `Already at this address: ${locations(here)}. Check the spelling and use the id for a correction. If this is a different Restaurant, send confirm_distinct: true.`,
        });
      }

      const existing = was ?? match;
      const byName = id === undefined && match !== undefined;
      const record = {
        type: "restaurant",
        id: existing?.id ?? (yield* (yield* Ids).next),
        name: byName ? match.name : branch,
      } as const;
      const values = definedColumns({
        ...columns,
        name: byName ? undefined : name,
        address: byName ? undefined : address,
        wishlist: wishlist === undefined ? undefined : Number(wishlist),
        closed: closed === undefined ? undefined : Number(closed),
      });
      const save = existing === undefined ? insertRow : updateRow;
      const reply = yield* runSave([save(sql, record, values, data)]);
      return { ...reply, record: yield* readRecord(record.type, record.id) };
    }),
});
