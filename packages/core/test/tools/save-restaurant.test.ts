import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { getRecord } from "../../src/tools/get-record.ts";
import { saveRestaurant } from "../../src/tools/save-restaurant.ts";
import { search } from "../../src/tools/search.ts";
import { undo } from "../../src/tools/undo.ts";
import { answer, callAsClient } from "../call.ts";
import { TestDatabase } from "../TestDatabase.ts";

const saving = (input: unknown) => callAsClient(saveRestaurant, input).pipe(Effect.map(answer));

it.effect("neither lookup nor save_restaurant creates a Restaurant", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const branch = { name: "Fork and Kite", address: "Sample plaza West" };
    expect(answer(yield* callAsClient(search, { words: branch.name }))).toEqual({ results: [] });
    expect((yield* saving(branch)).refused).toContain("id");
    expect((yield* saving({ ...branch, id: "absent" })).refused).toContain("no Restaurant");
    expect(yield* sql`SELECT id FROM restaurants`).toEqual([]);
    expect(yield* sql`SELECT id FROM changes`).toEqual([]);
  }).pipe(Effect.provide(TestDatabase)),
);

it.effect("a move to a shared address needs confirmation and cannot duplicate a branch", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO restaurants (id, name, address) VALUES
      ('west', 'Fork and Kite', 'Sample plaza West'), ('east', 'Tea Stand', 'Sample plaza East')`;
    const move = { id: "west", address: "  Sample plaza EAST  " };
    expect((yield* saving(move)).refused).toMatch(/Tea Stand.*east.*confirm_distinct/);
    const saved = yield* saving({ ...move, confirm_distinct: true, data: { cuisine: "coastal" } });
    const branch = { type: "restaurant", id: "west" };
    expect(saved).toMatchObject({
      created: [],
      updated: [{ ...branch, name: "Fork and Kite" }],
      record: {
        address: "Sample plaza EAST",
        data: { cuisine: "coastal" },
        changes: [{ id: saved.change_id, before: { address: "Sample plaza West" } }],
      },
    });
    expect(
      (yield* saving({ id: "west", name: " tea stand ", confirm_distinct: true })).refused,
    ).toContain("east");
    expect(answer(yield* callAsClient(getRecord, branch))).toEqual(saved.record);
    expect(answer(yield* callAsClient(undo, { change_id: saved.change_id }))).toMatchObject({
      restored: [branch],
    });
    expect(answer(yield* callAsClient(getRecord, branch))).toMatchObject({
      address: "Sample plaza West",
      data: {},
    });
  }).pipe(Effect.provide(TestDatabase)),
);
