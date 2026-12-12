import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { firstPerson, pronoun } from "../person.ts";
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

const DESCRIPTION = `Saves a Person, such as the User or another household member. A name is enough. No Property or meal is needed. This grants no access to Attic.

Without an id, an exact name or alias match updates that Person, ignoring case for a to z. If several match, check the candidates with the User and give an id. With an id, a name renames that Person. Mark the User once with is_user: true. In later conversations, search with types ["person"] and words "I" to find them.

Leave out a field or send null to keep it. Save only stated tastes in data.dining, never guesses from Reviews. To remove just one like, send data: {"dining":{"likes":{"citrus":null}}}. The reply includes the Change id and the Person as get_record returns it.`;

interface Person {
  readonly id: string;
  readonly name: string;
  readonly is_user: 1 | null;
}

const candidate = (person: Person) => `"${person.name}" (${person.id})`;

export const savePerson = defineTool({
  name: "save_person",
  description: DESCRIPTION,
  input: Schema.Struct({
    id: optional(Schema.String.annotate({ description: "The id of the Person to update." })),
    name: optional(
      nameText(
        "A name for a new Person, or an existing Person's name or alias. With an id, the new name.",
      ),
    ),
    aliases: optional(
      Schema.Array(nameText("Another name or relationship the User gives for this Person."))
        .annotate({
          description:
            "Replaces all aliases. Send [] to remove them all. A pronoun alone is not an alias.",
        })
        .check(Schema.isMaxLength(MOST_IN_ONE_CALL)),
    ),
    is_user: optional(
      Schema.Boolean.annotate({
        description:
          "True only for the Person who represents the User. To switch, first set it to false on the previous Person.",
      }),
    ),
    data: optional(
      dataPatch(
        "Facts about this Person. Under dining, use likes, dislikes and preparation, each an object keyed by slug.",
      ),
    ),
  }),
  annotations: SAVE_ANNOTATIONS,
  run: ({ id, name, aliases, is_user, data }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (name === undefined && id === undefined) {
        return yield* new ToolError({
          message: "Give a name to create a Person, or the id of the Person to update.",
        });
      }
      const self = id === undefined && name !== undefined && firstPerson(name);
      if (aliases?.some(pronoun) || (!self && name !== undefined && pronoun(name))) {
        return yield* new ToolError({
          message: "A pronoun alone cannot name a Person. Give a name or use the Person's id.",
        });
      }

      // A name can also be someone else's alias. Check both before choosing anyone.
      const user = sql<Person>`SELECT id, name, is_user FROM people WHERE is_user = 1`;
      const matches = self
        ? yield* user
        : yield* sql<Person>`
            SELECT id, name, is_user FROM people
             WHERE id = ${id ?? null} OR name = ${name ?? null}
                OR (${id ?? null} IS NULL AND EXISTS (
                  SELECT 1 FROM json_each(people.aliases) WHERE value = ${name ?? null} COLLATE NOCASE))
             ORDER BY name`;
      const was = id === undefined ? matches[0] : matches.find((row) => row.id === id);
      if (id !== undefined && !was) return yield* noRecord("person", id);
      if (self && !was) {
        return yield* new ToolError({
          message: "No Person represents the User yet. Give a name with is_user: true first.",
        });
      }
      if (matches.length > 1) {
        return yield* new ToolError({
          message:
            id === undefined
              ? `"${name}" could mean several People: ${matches.map(candidate).join(", ")}. Check which one and give its id.`
              : `Another Person already has the name "${name}". Choose another name.`,
        });
      }
      if (is_user && !was?.is_user) {
        const [other] = yield* user;
        if (other) {
          return yield* new ToolError({
            message: `Person ${candidate(other)} already represents the User. To switch, set is_user to false on that Person first.`,
          });
        }
      }

      const newName = was && id === undefined ? undefined : name;
      const record = {
        type: "person",
        id: was?.id ?? (yield* (yield* Ids).next),
        name: newName ?? was!.name,
      } as const;
      const columns = definedColumns({
        name: newName,
        aliases: JSON.stringify(aliases),
        is_user: is_user === undefined ? undefined : is_user ? 1 : null,
      });
      const save = was ? updateRow : insertRow;
      const reply = yield* runSave([save(sql, record, columns, data)]);
      return { ...reply, record: yield* readRecord(record.type, record.id) };
    }),
});
