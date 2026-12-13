import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { ATTIC, DATABASE, stageState } from "../stage.ts";
import { restore } from "./restore.ts";

// Only counts go into Alchemy's state, never the contents of the archive.
export const restoreStack = (path: string) =>
  Alchemy.Stack(
    "attic-restore",
    { providers: Cloudflare.providers(), state: stageState },
    Effect.gen(function* () {
      const database = yield* Cloudflare.D1.Database.ref(DATABASE, { stack: ATTIC });
      const bucket = yield* Cloudflare.R2.Bucket.ref("FILES", { stack: ATTIC });
      const Restore = Alchemy.Action(
        "Restore",
        Effect.gen(function* () {
          const db = yield* Cloudflare.D1.QueryDatabase(database);
          const files = yield* Cloudflare.R2.ReadWriteBucket(bucket);
          const bucketName = yield* bucket.bucketName;
          const accountId = yield* bucket.accountId;
          return Effect.fnUntraced(function* () {
            return yield* restore(path, db, files, {
              bucketName: yield* bucketName,
              accountId: yield* accountId,
            });
          });
        }).pipe(
          Effect.provide(Cloudflare.D1.QueryDatabaseLocal),
          Effect.provide(Cloudflare.R2.ReadWriteBucketLocal),
        ),
      );
      return yield* Restore({});
    }),
  );

export default restoreStack(process.env.ATTIC_RESTORE_ZIP ?? "");
