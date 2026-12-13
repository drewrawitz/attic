import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { MOST_IN_ONE_CALL, replaceLinks, type SaveStep } from "./save.ts";
import { noRecord, optional } from "./tool.ts";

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
export const familyLinksFor = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
  const sql = yield* SqlClient.SqlClient;
  const found =
    ids.length === 0
      ? []
      : yield* sql<{ id: string }>`
    SELECT id FROM family_members WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
  const known = new Set(found.map(({ id }) => id));
  return Effect.fnUntraced(function* (
    step: SaveStep,
    name: "owners" | "family_members",
    given: ReadonlyArray<string> | undefined,
  ) {
    if (given === undefined) return [];
    const members = [...new Set(given)];
    for (const id of members) if (!known.has(id)) return yield* noRecord("family_member", id);
    return replaceLinks(sql, step, name, members);
  });
});
