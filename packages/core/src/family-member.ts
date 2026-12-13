import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { MOST_IN_ONE_CALL, replaceLinks, type SaveStep } from "./save.ts";
import { noRecord, optional, ToolError } from "./tool.ts";

/** First-person references identify only the Family member marked as the User. */
export const firstPerson = (text: string) => /^(i|me|my|mine|myself)$/i.test(text);

/** A pronoun alone cannot name a Family member or serve as a lasting alias. */
export const pronoun = (text: string) =>
  firstPerson(text) ||
  /^(we|us|our|ours|ourselves|you|your|yours|yourself|yourselves|he|him|his|himself|she|her|hers|herself|they|them|their|theirs|themself|themselves|it|its|itself)$/i.test(
    text,
  );

export const familyMemberIds = (who: string) =>
  optional(
    Schema.Array(Schema.String)
      .annotate({
        description: `Ids of the Family members who ${who}. Resolve names and aliases with search first. The list replaces the whole set. Send [] to clear it.`,
      })
      .check(Schema.isMaxLength(MOST_IN_ONE_CALL)),
  );

// Read the ids once for the call, then check each set in its own entry so an error names it.
export const familyFor = Effect.fnUntraced(function* (
  ids: ReadonlyArray<string>,
  by: "id" | "id or first person",
) {
  const sql = yield* SqlClient.SqlClient;
  const found =
    ids.length === 0
      ? []
      : yield* sql<{ id: string; name: string; is_user: 1 | null }>`
    SELECT id, name, is_user FROM family_members WHERE is_user = 1 OR id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
  const known = new Map(found.map((row) => [row.id, row]));
  const user = found.find((row) => row.is_user)?.id;
  const member = Effect.fnUntraced(function* (ref: string) {
    const id = by === "id or first person" && firstPerson(ref) ? user : ref;
    if (id === undefined) {
      return yield* new ToolError({
        message:
          "No Family member represents the User yet. Give a name with is_user: true to save_family_member first.",
      });
    }
    const row = known.get(id);
    if (!row) return yield* noRecord("family_member", id);
    return row;
  });
  const resolve = Effect.fnUntraced(function* (given: readonly string[]) {
    const members = new Set<string>();
    for (const ref of given) members.add((yield* member(ref)).id);
    return [...members];
  });
  return { member, resolve };
});

export const familyLinksFor = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
  const sql = yield* SqlClient.SqlClient;
  const { resolve } = yield* familyFor(ids, "id");
  return Effect.fnUntraced(function* (
    step: SaveStep,
    name: "owners" | "family_members",
    given: ReadonlyArray<string> | undefined,
  ) {
    if (given === undefined) return [];
    return replaceLinks(sql, step, name, yield* resolve(given));
  });
});
