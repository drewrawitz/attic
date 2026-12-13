import { captureResourceLog } from "@alchemy.run/test/Core";
import { expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { nightlyCron, type WorkerEnv } from "../alchemy.run.ts";
import { fileSweep } from "../apps/server/src/file-sweep.ts";
import { onDatabase } from "./support/database.ts";
import { aFile, askFiles, stored, storedObject, ulidTime } from "./support/files.ts";
import { stack, test } from "./support/harness.ts";
import { asClientWith } from "./support/household.ts";

// A Cron Trigger is in UTC. The run is at 3 in the morning by the timezone's standard time,
// the time its clocks keep in winter, so that a deploy plans the same trigger whether or not
// the clocks have changed. Where they change, the run is at 4 in the summer.
test(
  "the nightly run is at 3 in the morning by the timezone's standard time",
  Effect.sync(() => {
    expect(nightlyCron("UTC", 2026)).toBe("0 3 * * *");
    // Five hours behind UTC in winter, and four in summer.
    expect(nightlyCron("America/New_York", 2026)).toBe("0 8 * * *");
    // South of the equator the summer is in January, and standard time is ten hours ahead,
    // not eleven. So the run is on the evening before in UTC.
    expect(nightlyCron("Australia/Sydney", 2026)).toBe("0 17 * * *");
    // Not every timezone is a whole number of hours from UTC.
    expect(nightlyCron("Asia/Kolkata", 2026)).toBe("30 21 * * *");
    expect(nightlyCron("Asia/Kathmandu", 2026)).toBe("15 21 * * *");
    expect(nightlyCron("America/St_Johns", 2026)).toBe("30 6 * * *");
    expect(nightlyCron("Pacific/Kiritimati", 2026)).toBe("0 13 * * *");
    // Morocco's clocks go back for Ramadan, which is not in the same months from year to year.
    // The run is by the time they keep then, in a year where Ramadan is over the new year and
    // in a year where it is not.
    expect(nightlyCron("Africa/Casablanca", 2026)).toBe("0 3 * * *");
    expect(nightlyCron("Africa/Casablanca", 2030)).toBe("0 3 * * *");
  }),
);

it("a failed second page leaves even an expired file alone and logs only the step, error name and code", async ({
  onTestFinished,
}) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const key = "private-file-key";
  const failure = Object.assign(new Error(`Could not list after ${key}`), {
    name: "R2Error",
    code: 10001,
  });
  const FILES = {
    list: vi
      .fn()
      .mockResolvedValueOnce({
        objects: [{ key, size: 123, uploaded: new Date(0) }],
        truncated: true,
        cursor: "next",
      })
      .mockRejectedValueOnce(failure),
    delete: vi.fn(),
  };
  // No Document or Change claims the file on the first page.
  const DB = {
    prepare: () => ({
      bind: () => ({ all: async () => ({ results: [{ key, last_change: null }] }) }),
    }),
  };

  await fileSweep({ DB, FILES } as unknown as WorkerEnv);

  expect(FILES.list).toHaveBeenCalledTimes(2);
  expect(FILES.delete).not.toHaveBeenCalled();
  expect(log.mock.calls).toEqual([["file sweep: failed while listing FILES: R2Error (10001)."]]);
});

// Local R2 is kept between runs, and no test empties it, so the counts in the line include
// files earlier runs left. What the sweep did to the files of this test is read from R2.
const SWEEP_OURS = `LIKE 'Sweep test%'`;
const sweepCleanUp = onDatabase(
  `DELETE FROM changes WHERE id IN (
     SELECT change_id FROM change_records
      WHERE json_extract(coalesce(after, before), '$.title') ${SWEEP_OURS})`,
  `DELETE FROM documents WHERE title ${SWEEP_OURS}`,
  `DELETE FROM upload_requests WHERE json_extract(request, '$.title') ${SWEEP_OURS}`,
);

test(
  "the sweep removes a file 30 days after its Document went and keeps every other file",
  asClientWith(sweepCleanUp)((call) =>
    Effect.gen(function* () {
      const { url } = yield* stack;
      const run = Date.now();
      const bytes = (name: string) => aFile(`sweep ${name} ${run}`);

      // Three Documents with a file each: one taken out 31 days ago, one taken out just now,
      // and one that stays.
      const [long, lately, kept] = yield* Effect.forEach(["long", "lately", "kept"], (name) =>
        stored(call, bytes(name), { title: `Sweep test ${name}` }),
      );
      for (const id of [long, lately]) {
        expect(yield* call("delete_record", { type: "document", id })).toMatchObject({
          removed: [{ type: "document", id }],
        });
      }
      yield* onDatabase(
        `UPDATE changes SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-31 days')
          WHERE id IN (SELECT change_id FROM change_records WHERE entity_id = '${long}')`,
      );
      // A file R2 took with no Document written after it, under a key that sorts as a new one.
      const unwritten = `${ulidTime(run)}SWEEPTEST0000000`;
      const put = yield* askFiles(`/${unwritten}`, { method: "PUT", body: bytes("unwritten") });
      expect(put.status).toBe(200);

      // Alchemy fires the scheduled handler once. Its log can arrive after the response.
      const readLog = yield* captureResourceLog("Worker");
      const fired = yield* Effect.promise(() =>
        fetch(`${url}/cdn-cgi/handler/scheduled?format=json`, { method: "POST" }),
      );
      expect(yield* Effect.promise(() => fired.json())).toMatchObject({ outcome: "ok" });
      const log = yield* Effect.repeat(readLog, {
        until: (text) => text.includes("file sweep:"),
        schedule: Schedule.spaced("20 millis"),
        times: 100,
      });
      expect(log).toMatch(
        /^file sweep: removed [1-9]\d* files?, \d+ bytes\. [1-9]\d* more (is|are) waiting out their 30 days\.$/m,
      );
      expect(yield* storedObject(long!)).toBe(404);
      for (const [key, name] of [
        [lately!, "lately"],
        [kept!, "kept"],
        [unwritten, "unwritten"],
      ] as const) {
        expect(yield* storedObject(key)).toEqual(bytes(name));
      }
    }).pipe(Effect.scoped),
  ),
);
