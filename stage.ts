import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { State } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

// Names from alchemy.run.ts, shared by the commands that use an existing stage.
export const ATTIC = "attic";
export const DATABASE = "DB";

// Dev and test stages have local state and need no Cloudflare account (ADR 0013).
export const stageState = Layer.unwrap(
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const local = Alchemy.localState();
    const onThisMachine = yield* State.pipe(
      Effect.flatten,
      Effect.flatMap((store) => store.listStages(ATTIC)),
      Effect.provide(local),
      Effect.orDie,
    );
    return onThisMachine.includes(stage) ? local : Cloudflare.state();
  }),
);
