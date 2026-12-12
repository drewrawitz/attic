import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { firstPerson, pronoun } from "../diner.ts";
import {
  dataPatch,
  definedColumns,
  insertRow,
  MOST_IN_ONE_CALL,
  nameText,
  runSave,
  SAVE_ANNOTATIONS,
  updateRow,
} from "../save.ts";
import { defineTool, noRecord, optional, ToolError } from "../tool.ts";
import { Ids } from "../write.ts";
import { readRecord } from "./get-record.ts";

const DESCRIPTION = `Saves a Diner to say whose tastes or opinions they are. Give a name on first use. No roster or Property is needed. This grants no access to Attic.

Without an id, an exact name or alias match updates that Diner, ignoring case for a to z. If several match, check the candidates with the User and give an id. With an id, a name renames that Diner. Mark the User's own Diner once with is_user: true. In later conversations, search with types ["diner"] and words "I" to find them.

Save only stated tastes, never guesses from Reviews. Leave out a field or send null to keep it. To remove just one like, send data: {"likes":{"citrus":null}}. The reply includes the Change id and the Diner as get_record returns it.`;

interface Diner {
  readonly id: string;
  readonly name: string;
  readonly is_user: 1 | null;
}

const candidate = (diner: Diner) => `"${diner.name}" (${diner.id})`;

export const saveDiner = defineTool({
  name: "save_diner",
  description: DESCRIPTION,
  input: Schema.Struct({
    id: optional(Schema.String.annotate({ description: "The id of the Diner to update." })),
    name: optional(
      nameText(
        "A name for a new Diner, or an existing Diner's name or alias. With an id, the new name.",
      ),
    ),
    aliases: optional(
      Schema.Array(nameText("Another name or relationship the User gives for this Diner."))
        .annotate({
          description:
            "Replaces all aliases. Send [] to remove them all. A pronoun alone is not an alias.",
        })
        .check(Schema.isMaxLength(MOST_IN_ONE_CALL)),
    ),
    is_user: optional(
      Schema.Boolean.annotate({
        description:
          "True for the User's Diner only. To switch, first set it to false on the previous Diner.",
      }),
    ),
    data: optional(
      dataPatch(
        "Stated likes, dislikes and preparation preferences, each an object keyed by slug.",
      ),
    ),
  }),
  annotations: SAVE_ANNOTATIONS,
  run: ({ id, name, aliases, is_user, data }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (name === undefined && id === undefined) {
        return yield* new ToolError({
          message: "Give a name to create a Diner, or the id of the Diner to update.",
        });
      }
      const self = name !== undefined && firstPerson(name);
      if (
        aliases?.some(pronoun) ||
        (name !== undefined && pronoun(name) && (id !== undefined || !self))
      ) {
        return yield* new ToolError({
          message: "A pronoun alone cannot name a Diner. Give a name or use the Diner's id.",
        });
      }

      // A name can also be someone else's alias. Check both before choosing anyone.
      const matches = self
        ? yield* sql<Diner>`SELECT id, name, is_user FROM diners WHERE is_user = 1`
        : yield* sql<Diner>`
            SELECT id, name, is_user FROM diners
             WHERE id = ${id ?? null} OR name = ${name ?? null}
                OR (${id ?? null} IS NULL AND EXISTS (
                  SELECT 1 FROM json_each(diners.aliases) WHERE value = ${name ?? null} COLLATE NOCASE))
             ORDER BY name`;
      const was = id === undefined ? matches[0] : matches.find((row) => row.id === id);
      if (id !== undefined && was === undefined) return yield* noRecord("diner", id);
      if (self && was === undefined) {
        return yield* new ToolError({
          message: "No Diner represents the User yet. Give a name with is_user: true first.",
        });
      }
      if (matches.length > 1) {
        return yield* new ToolError({
          message:
            id === undefined
              ? `"${name}" could mean several Diners: ${matches.map(candidate).join(", ")}. Check which one and give its id.`
              : `Another Diner already has the name "${name}". Choose another name.`,
        });
      }
      if (is_user && !was?.is_user) {
        const [other] = yield* sql<Diner>`SELECT id, name, is_user FROM diners WHERE is_user = 1`;
        if (other !== undefined) {
          return yield* new ToolError({
            message: `Diner ${candidate(other)} already represents the User. To switch, set is_user to false on that Diner first.`,
          });
        }
      }

      const newName = was !== undefined && id === undefined ? undefined : name;
      const record = {
        type: "diner",
        id: was?.id ?? (yield* (yield* Ids).next),
        name: newName ?? was!.name,
      } as const;
      const columns = definedColumns({
        name: newName,
        aliases: aliases === undefined ? undefined : JSON.stringify(aliases),
        is_user: is_user === undefined ? undefined : is_user ? 1 : null,
      });
      const save = was === undefined ? insertRow : updateRow;
      const reply = yield* runSave([save(sql, record, columns, data)]);
      return { ...reply, record: yield* readRecord(record.type, record.id) };
    }),
});
