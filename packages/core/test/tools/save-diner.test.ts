import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { deleteRecord } from "../../src/tools/delete-record.ts";
import { getRecord } from "../../src/tools/get-record.ts";
import { saveDiner } from "../../src/tools/save-diner.ts";
import { search } from "../../src/tools/search.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient } from "../call.ts";
import { refusal, TestDatabase } from "../TestDatabase.ts";

const saving = (input: unknown) => callAsClient(saveDiner, input).pipe(Effect.map(answer));
const getting = (id: string) =>
  callAsClient(getRecord, { type: "diner", id }).pipe(Effect.map(answer));
const undoing = (change_id: unknown) => callAsClient(undo, { change_id }).pipe(Effect.map(answer));
const find = (words: string) =>
  callAsClient(search, { words, types: ["diner"] }).pipe(Effect.map(answer));
const one = { type: "diner", id: "id-0001", name: "Seat One" };
const two = { type: "diner", id: "id-0003", name: "Seat Six" };

it.effect("first use needs only a name, and first person resolves to the User alone", () =>
  Effect.gen(function* () {
    expect((yield* saving({ name: "I" })).refused).toContain("is_user");
    expect(yield* saving({ name: "  Seat One " })).toMatchObject({
      created: [one],
      record: { aliases: [], is_user: null },
    });
    expect(yield* saving({ name: two.name })).toMatchObject({ created: [two] });
    expect(yield* find("I")).toEqual({ results: [] });
    const marked = yield* saving({ name: " SEAT one ", is_user: true });
    expect(marked).toMatchObject({ created: [], updated: [one] });
    expect(yield* find(" I ")).toEqual({ results: [{ ...one, is_user: 1, property: null }] });
    expect(yield* find("Seat Six")).toMatchObject({ results: [two] });
    expect((yield* saving({ name: "me", data: { likes: { mint: true } } })).updated).toEqual([one]);
    expect((yield* saving({ id: two.id, name: " seat ONE " })).refused).toContain("already");
    expect((yield* saving({ id: two.id, name: "Seat Seven" })).updated).toEqual([
      { ...two, name: "Seat Seven" },
    ]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("one stated preference can change or go without replacing the rest", () =>
  Effect.gen(function* () {
    const data = {
      likes: { herbs: "fresh", citrus: "lemon" },
      dislikes: { peas: true },
      preparation: { sauce: "on the side" },
    };
    const saved = yield* saving({ name: one.name, aliases: ["  Teammate "], data });
    expect(saved.record).toEqual(yield* getting(one.id));
    expect(saved.record).toMatchObject({
      ...one,
      aliases: ["Teammate"],
      changes: [{ before: null, after: { data, aliases: ["Teammate"] } }],
    });
    const changed = yield* saving({
      name: "teamMATE",
      aliases: null,
      data: { likes: { citrus: null }, preparation: { sauce: "extra" } },
    });
    expect(changed.updated).toEqual([one]);
    expect((changed.record as { data: unknown }).data).toEqual({
      ...data,
      likes: { herbs: "fresh" },
      preparation: { sauce: "extra" },
    });
    expect((yield* undoing(changed.change_id)).restored).toEqual([one]);
    expect(yield* getting(one.id)).toMatchObject({ data, aliases: ["Teammate"] });
    const cleared = yield* saving({ id: one.id, aliases: [] });
    expect(yield* find("Teammate")).toEqual({ results: [] });
    yield* undoing(cleared.change_id);
    expect(yield* find("Teammate")).toMatchObject({
      results: [{ ...one, matched: { aliases: ["Teammate"] } }],
    });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect(
  "a shared alias or an alias matching a name lists both candidates and saves nothing",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const before = yield* saving({ name: one.name, aliases: ["Regular"] });
      const other = yield* saving({ name: two.name, aliases: [" REGULAR ", "seat one"] });
      for (const name of [" regular ", "Seat One"]) {
        expect(yield* find(name)).toMatchObject({ results: [one, two] });
        const rejected = yield* saving({ name, data: { likes: { soup: true } } });
        expect(rejected.refused).toMatch(/Seat One.*id-0001.*Seat Six.*id-0003/);
      }
      expect(yield* getting(one.id)).toEqual(before.record);
      expect(yield* getting(two.id)).toEqual(other.record);
      expect(yield* sql`SELECT count(*) AS n FROM diners`).toEqual([{ n: 2 }]);
      expect((yield* saving({ id: one.id, data: { likes: { soup: true } } })).updated).toEqual([
        one,
      ]);
    }).pipe(Effect.provide(TestDatabase)),
);

it.effect("pronouns, a missing id and unknown fields cannot create a Diner", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const name of [" he ", "SHE", "They", "we", "you"]) {
      expect((yield* saving({ name })).refused).toContain("pronoun");
    }
    expect((yield* saving({ name: one.name, aliases: ["them"] })).refused).toContain("pronoun");
    expect((yield* saving({ name: one.name, aliases: ["  "] })).refused).toContain("aliases");
    const aliases = Array.from({ length: 51 }, (_, i) => `Seat ${i}`);
    expect((yield* saving({ name: one.name, aliases })).refused).toContain("aliases");
    expect((yield* saving({ id: "absent", name: one.name })).refused).toContain("no Diner");
    expect((yield* saving({ name: one.name, property: "test" })).refused).toContain("property");
    expect(yield* sql`SELECT id FROM changes`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("neither a save nor undo can mark a second Diner as the User", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* saving({ name: one.name, is_user: true });
    expect((yield* saving({ name: two.name, is_user: true })).refused).toContain(one.id);
    // Even two concurrent saves that both saw no User cannot both commit.
    expect(
      yield* refusal(sql`INSERT INTO diners (id, name, is_user) VALUES ('other', 'Another', 1)`),
    ).toBe("UNIQUE");
    yield* saving({ name: two.name });
    const unmarked = yield* saving({ id: one.id, is_user: false });
    const marked = yield* saving({ id: two.id, is_user: true });
    expect((yield* undoing(unmarked.change_id)).refused).toMatch(/Seat One.*is_user.*Seat Six/);
    expect(yield* find("I")).toMatchObject({ results: [two] });
    yield* undoing(marked.change_id);
    expect((yield* undoing(unmarked.change_id)).restored).toEqual([one]);
    expect(yield* find("I")).toMatchObject({ results: [one] });
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("undo also checks a deleted Diner's name independently of the User mark", () =>
  Effect.gen(function* () {
    yield* saving({ name: one.name, is_user: true });
    const deleted = answer(yield* callAsClient(deleteRecord, { type: one.type, id: one.id }));
    expect(deleted.removed).toEqual([one]);
    const replacement = yield* saving({ name: "seat one" });
    expect((yield* undoing(deleted.change_id)).refused).toMatch(/Seat One.*seat one/);
    yield* undoing(replacement.change_id);
    expect((yield* undoing(deleted.change_id)).put_back).toEqual([one]);
    expect(yield* find("I")).toMatchObject({ results: [one] });
  }).pipe(Effect.provide(TestDatabase)),
);
