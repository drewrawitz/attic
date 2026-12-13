import { Effect, Exit, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { isObject } from "./output.ts";
import { savedRecords, SAVE_ANNOTATIONS, type SaveStep } from "./save.ts";
import { defineTool, optional, ToolError, type ToolServices } from "./tool.ts";
import { readRecord } from "./tools/get-record.ts";
import { Write, type AtomicBatch } from "./write.ts";

const idempotency_key = optional(
  Schema.String.check(
    Schema.isPattern(/\S/, { message: "Expected a nonblank idempotency_key." }),
    Schema.isMaxLength(128),
  ).annotate({
    description:
      "A unique, nonblank client key for this save. Send it on the first attempt and reuse it only to retry the same input. One key covers the whole call. Without it, a retry can save twice.",
  }),
);

// Fingerprint the checked input before resolving names, today's date or generated ids.
// The order of fields (including in data) is immaterial. The order of list entries matters.
const fingerprint = (input: object) =>
  Effect.promise(async () => {
    const text = JSON.stringify(input, (_, value: unknown) =>
      isObject(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    );
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return btoa(String.fromCharCode(...new Uint8Array(hash)));
  });

const replay = Effect.fnUntraced(function* (tool: string, key: string, hash: string) {
  const sql = yield* SqlClient.SqlClient;
  const [saved] = yield* sql<{
    id: string;
    tool: string;
    request_hash: string;
    save_result: string;
  }>`
    SELECT id, tool, request_hash, save_result FROM changes WHERE idempotency_key = ${key}`;
  if (!saved) return;
  if (saved.tool !== tool || saved.request_hash !== hash) {
    return yield* new ToolError({
      message: `This idempotency_key already belongs to ${saved.tool} Change ${saved.id}. Retry with the original tool and input. Use a new key only for a separate save.`,
    });
  }
  return {
    change_id: saved.id,
    ...(JSON.parse(saved.save_result) as object),
    replayed: true,
    note: "This is the original Change. Nothing was saved again. The records may have changed or been undone since.",
  };
});

interface Plan {
  readonly steps: ReadonlyArray<SaveStep>;
  readonly orders?: ReadonlyArray<{ readonly id: string; readonly dish_id: string }>;
  readonly show?:
    | {
        readonly type: Parameters<typeof readRecord>[0];
        readonly id: string;
        readonly as?: "project";
      }
    | {
        readonly type: "category";
        readonly id: string;
        readonly read: Effect.Effect<object, SqlError | ToolError, SqlClient.SqlClient>;
      }
    | undefined;
}

// Once the batch succeeds the save is final, even if reading back its details fails.
const commit = Effect.fnUntraced(function* (
  name: string,
  { steps, show, orders }: Plan,
  retry?: { key: string; hash: string },
) {
  const write = yield* Write;
  const result = { ...savedRecords(steps), orders };
  // A Quote's Project need not be among the records written. Keep the lookup id too.
  const lookupId = show && { [`${show.type}_id`]: show.id };
  const change_id = yield* write.run(
    steps,
    retry && {
      ...retry,
      result: JSON.stringify({ ...result, ...lookupId }),
    },
  );
  const saved = { change_id, ...result };
  if (!show) return saved;
  const { type, id } = show;
  const details = yield* Effect.exit(
    show.type === "category" ? show.read : readRecord(show.type, id),
  );
  if (Exit.isSuccess(details)) {
    return show.type !== "category" && show.as === "project"
      ? { ...saved, project: details.value }
      : { ...saved, record: details.value };
  }
  yield* Effect.logError(`${name} saved but could not read the ${type}.`, details.cause);
  const lookup =
    type === "category"
      ? `get_schema for Category "${id}"`
      : `get_record with type "${type}" and id "${id}"`;
  return {
    ...saved,
    ...lookupId,
    note: `Attic saved this Change but could not read its details. Do not repeat ${name}. Use ${lookup}.`,
  };
});

/** The key belongs to the call, never to a record or an entry of a list. */
export const defineSave = <Fields extends Record<string, Schema.ConstraintDecoder<unknown>>>({
  name,
  description,
  input,
  plan,
}: {
  readonly name: string;
  readonly description: string;
  readonly input: Schema.Struct<Fields>;
  readonly plan: (
    input: Schema.Struct.Type<Fields>,
  ) => Effect.Effect<Plan, ToolError | SqlError, Exclude<ToolServices, AtomicBatch>>;
}) =>
  defineTool({
    name,
    description: `${description}\n\nWith idempotency_key, retrying the same save returns the original Change and ids with replayed: true, without saving again or returning current details.`,
    input: Schema.Struct({ ...input.fields, idempotency_key }),
    annotations: SAVE_ANNOTATIONS,
    run: (given) =>
      Effect.gen(function* () {
        const {
          idempotency_key: key,
          ...fields
        }: { idempotency_key?: string; [name: string]: unknown } = given;
        const save = plan(fields as Schema.Struct.Type<Fields>);
        if (key === undefined) return yield* commit(name, yield* save);
        const hash = yield* fingerprint(fields);
        const prior = replay(name, key, hash);
        const found = yield* prior;
        if (found) return found;

        // Another call can win the key while this one is planning or submitting its batch.
        const attempt = yield* Effect.result(
          Effect.flatMap(save, (planned) => commit(name, planned, { key, hash })),
        );
        if (Result.isSuccess(attempt)) return attempt.success;
        return (yield* prior) ?? (yield* Effect.fail(attempt.failure));
      }),
  });
