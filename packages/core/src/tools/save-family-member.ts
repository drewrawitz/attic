import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { firstPerson, pronoun } from "../family-member.ts";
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

const DESCRIPTION = `Saves the User or another Family member by name. Use save_vendor for contractors and other service providers. A Family member needs no Property or meal. Saving one grants no access to Attic.

Without an id, an exact name or alias match updates that Family member, ignoring case for a to z. If several match, check the candidates with the User and give an id. A name that matches no one creates a new Family member, so before saving someone by a relationship such as "my daughter", search with types ["family_member"]. If that finds the person, add the relationship to their aliases by id. With an id, a name renames that Family member. Mark the User once with is_user: true. In later conversations, search with types ["family_member"] and words "I" to find them.

Leave out a field or send null to keep it. Save only stated tastes in data.dining, never guesses from Reviews. To remove just one like, send data: {"dining":{"likes":{"citrus":null}}}. The reply includes the Change id and the Family member as get_record returns it.`;

interface FamilyMember {
  readonly id: string;
  readonly name: string;
  readonly is_user: 1 | null;
}

const candidate = (member: FamilyMember) => `"${member.name}" (${member.id})`;

export const saveFamilyMember = defineTool({
  name: "save_family_member",
  description: DESCRIPTION,
  input: Schema.Struct({
    id: optional(Schema.String.annotate({ description: "The id of the Family member to update." })),
    name: optional(
      nameText(
        "A name for a new Family member, or an existing Family member's name or alias. With an id, the new name.",
      ),
    ),
    aliases: optional(
      Schema.Array(nameText("Another name or relationship the User gives for this Family member."))
        .annotate({
          description:
            "Replaces all aliases. Send [] to remove them all. A pronoun alone is not an alias.",
        })
        .check(Schema.isMaxLength(MOST_IN_ONE_CALL)),
    ),
    is_user: optional(
      Schema.Boolean.annotate({
        description:
          "True only for the Family member who represents the User. To switch, first set it to false on the previous Family member.",
      }),
    ),
    data: optional(
      dataPatch(
        "Facts about this Family member. Under dining, use likes, dislikes and preparation, each an object keyed by slug.",
      ),
    ),
  }),
  annotations: SAVE_ANNOTATIONS,
  run: ({ id, name, aliases, is_user, data }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (name === undefined && id === undefined) {
        return yield* new ToolError({
          message:
            "Give a name to create a Family member, or the id of the Family member to update.",
        });
      }
      const self = id === undefined && name !== undefined && firstPerson(name);
      if (aliases?.some(pronoun) || (!self && name !== undefined && pronoun(name))) {
        return yield* new ToolError({
          message:
            "A pronoun alone cannot name a Family member. Give a name or use the Family member's id.",
        });
      }

      // A name can also be someone else's alias. Check both before choosing anyone.
      const user = sql<FamilyMember>`SELECT id, name, is_user FROM family_members WHERE is_user = 1`;
      const matches = self
        ? yield* user
        : yield* sql<FamilyMember>`
            SELECT id, name, is_user FROM family_members
             WHERE id = ${id ?? null} OR name = ${name ?? null}
                OR (${id ?? null} IS NULL AND EXISTS (
                  SELECT 1 FROM json_each(family_members.aliases) WHERE value = ${name ?? null} COLLATE NOCASE))
             ORDER BY name`;
      const was = id === undefined ? matches[0] : matches.find((row) => row.id === id);
      if (id !== undefined && !was) return yield* noRecord("family_member", id);
      if (self && !was) {
        return yield* new ToolError({
          message:
            "No Family member represents the User yet. Give a name with is_user: true first.",
        });
      }
      if (matches.length > 1) {
        return yield* new ToolError({
          message:
            id === undefined
              ? `"${name}" could mean several Family members: ${matches.map(candidate).join(", ")}. Check which one and give its id.`
              : `Another Family member already has the name "${name}". Choose another name.`,
        });
      }
      if (is_user && !was?.is_user) {
        const [other] = yield* user;
        if (other) {
          return yield* new ToolError({
            message: `Family member ${candidate(other)} already represents the User. To switch, set is_user to false on that Family member first.`,
          });
        }
      }

      const newName = was && id === undefined ? undefined : name;
      const record = {
        type: "family_member",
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
