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

// Changes retain the name the client called. Only retry lookup uses its replacement.
const RENAMED = new Map([
  ["log_visit", "log_dining_visit"],
  ["save_project", "save_property_project"],
  ["save_quote", "save_project_quote"],
  ["save_category", "save_item_category"],
]);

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
  const current = RENAMED.get(saved.tool) ?? saved.tool;
  if (current !== tool || saved.request_hash !== hash) {
    return yield* new ToolError({
      message: `This idempotency_key already belongs to Change ${saved.id}. Retry with ${current} and the original input. Use a new key only for a separate save.`,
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
  readonly facts?: { readonly current: readonly string[]; readonly historical: readonly string[] };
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
  { steps, show, orders, facts }: Plan,
  nextRow: number,
  retry?: { key: string; hash: string },
) {
  const write = yield* Write;
  const result = { ...savedRecords(steps), orders, facts };
  // A Quote's Project need not be among the records written. Keep the lookup id too.
  const lookupId = show && { [`${show.type}_id`]: show.id };
  const change_id = yield* write.run(steps, {
    nextRow,
    retry: retry && { ...retry, result: JSON.stringify({ ...result, ...lookupId }) },
  });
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
        const retry = key === undefined ? undefined : { key, hash: yield* fingerprint(fields) };
        const prior = retry ? replay(name, retry.key, retry.hash) : Effect.succeed(undefined);
        const found = yield* prior;
        if (found) return found;

        const sql = yield* SqlClient.SqlClient;
        const [log] = yield* sql<{
          nextRow: number;
        }>`SELECT coalesce(max(rowid), 0) + 1 AS nextRow FROM changes`;
        const nextRow = log!.nextRow;
        const save = plan(fields as Schema.Struct.Type<Fields>);
        const attempt = yield* Effect.result(
          Effect.flatMap(save, (planned) => commit(name, planned, nextRow, retry)),
        );
        if (Result.isSuccess(attempt)) return attempt.success;
        // A matching winner takes precedence over a stale plan or a lost acknowledgement.
        const winner = yield* prior;
        if (winner) return winner;
        if (attempt.failure._tag === "SqlError") {
          const [other] = yield* sql<{
            id: string;
          }>`SELECT id FROM changes WHERE rowid = ${nextRow}`;
          if (other) {
            return yield* new ToolError({
              message: `Change "${other.id}" was recorded during ${name}. Check the latest records. Try again only if the save is still needed${retry ? ", using the same key and input" : ""}.`,
            });
          }
        }
        return yield* Effect.fail(attempt.failure);
      }),
  });
