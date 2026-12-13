import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { ATTIC, DATABASE, stageState } from "../stage.ts";
import { insertStatements, removeStatements } from "./records.ts";

/** What a command does with the made-up household. */
export type Operation = "load" | "remove";

/**
 * A stack whose one job is to put the made-up household into a stage's database, or to take it
 * out. It declares no resource of its own: it finds the database the `attic` stack made for
 * the same stage and runs one atomic batch on it, through Alchemy's own D1 client. That client
 * reaches a local database through the simulator and a deployed one over Cloudflare's API.
 *
 * It says how many rows went each way. A load first removes any earlier copy, so `removed` is
 * zero the first time.
 */
export const householdStack = (operation: Operation) =>
  Alchemy.Stack(
    "attic-household",
    { providers: Cloudflare.providers(), state: stageState },
    Effect.gen(function* () {
      const database = yield* Cloudflare.D1.Database.ref(DATABASE, { stack: ATTIC });

      const Household = Alchemy.Action(
        "Household",
        Effect.gen(function* () {
          const db = yield* Cloudflare.D1.QueryDatabase(database);
          return (input: { operation: Operation }) =>
            Effect.gen(function* () {
              // A load is the DELETEs and then the INSERTs. A remove is the DELETEs alone.
              const inserts = input.operation === "load" ? insertStatements : [];
              const results = yield* db.batch(
                [...removeStatements, ...inserts].map(({ sql, params }) =>
                  db.prepare(sql).bind(...params),
                ),
              );
              const rowsChanged = (part: typeof results) =>
                part.reduce((sum, result) => sum + result.meta.changes, 0);
              return {
                removed: rowsChanged(results.slice(0, removeStatements.length)),
                loaded: rowsChanged(results.slice(removeStatements.length)),
              };
            });
        }).pipe(Effect.provide(Cloudflare.D1.QueryDatabaseLocal)),
      );

      return yield* Household({ operation });
    }),
  );
